import { Injectable, Inject, BadRequestException, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { randomInt, randomBytes, createHash } from 'node:crypto';
import { SmsProvider, resolveSmsProvider } from './sms-provider';

interface VerificationRecord {
  code: string;
  phone: string;
  attempts: number;
}

const CODE_LENGTH = 6;
const CODE_TTL = 300;            // 5 minutes
const COOLDOWN_TTL = 60;         // 60 seconds
const MAX_ATTEMPTS = 5;
const IP_RATE_LIMIT = 10;        // per minute
// 注册会话 token（2026-10-09）：六步向导验证一次后凭 token 走完全程，30 分钟滑动续期。
// 5 分钟 CODE_TTL 只覆盖「输码时效」；向导全程长寿由会话承担（修复上传营业执照报验证码过期）。
const REGISTRATION_SESSION_TTL = 1800;

// Dev bypass: set SMS_DEBUG_BYPASS=true to accept "123456" for any verification
const DEBUG_BYPASS_CODE = '123456';
const COMPARE_AND_DELETE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

@Injectable()
export class VerificationService {
  private readonly logger: Logger = new Logger(VerificationService.name);
  private readonly sms: SmsProvider;

  constructor(
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
  ) {
    this.sms = resolveSmsProvider();
  }

  private ipKey(ip: string) {
    return `verification:ip:${ip}`;
  }

  private maskPhone(phone: string): string {
    if (phone.length < 7) return phone;
    return phone.slice(0, 3) + '****' + phone.slice(-4);
  }

  private generateCode(): string {
    const digits: number[] = [];
    for (let i = 0; i < CODE_LENGTH; i++) {
      digits.push(randomInt(0, 10)); // 密码学安全随机（Math.random 为 xorshift128+，可预测）
    }
    return digits.join('');
  }

  // ── 注册场景：手机号验证（无需登录，用于 /auth/register 前的号码验证）──

  private regCodeKey(phone: string) {
    return `verification:registration:${phone}`;
  }

  private regCooldownKey(phone: string) {
    return `verification:cooldown:registration:${phone}`;
  }

  async sendRegistrationCode(
    phone: string,
    clientIp: string,
    scene: 'supplier_registration' | 'management_registration' = 'supplier_registration',
  ) {
    // IP rate limit
    const ipCount = await this.redis.incr(this.ipKey(clientIp));
    if (ipCount === 1) await this.redis.expire(this.ipKey(clientIp), 60);
    if (ipCount > IP_RATE_LIMIT) {
      throw new BadRequestException({ code: 'IP_RATE_LIMITED', error: '请求过于频繁，请稍后再试' });
    }

    // Cooldown
    const cooldown = await this.redis.get(this.regCooldownKey(phone));
    if (cooldown) {
      const ttl = await this.redis.ttl(this.regCooldownKey(phone));
      throw new BadRequestException({ code: 'TOO_FREQUENT', error: `请${ttl}秒后再试` });
    }

    const code = this.generateCode();
    const record: VerificationRecord = { code, phone, attempts: 0 };
    await this.redis.set(this.regCodeKey(phone), JSON.stringify(record), 'EX', CODE_TTL);
    await this.redis.set(this.regCooldownKey(phone), '1', 'EX', COOLDOWN_TTL);

    // P1-13：真实发送通道（provider 失败回滚 Redis 记录，不再静默死链）
    try {
      await this.sms.send(phone, code, scene);
    } catch (err) {
      try { await this.redis.del(this.regCodeKey(phone)); } catch { /* 回滚尽力而为 */ }
      this.logger.error(`SMS 发送失败（scene=supplier_registration）：${(err as Error).message}`);
      throw new BadRequestException({
        code: 'SMS_PROVIDER_FAILED',
        error: '验证码发送失败，请稍后重试或联系管理员',
      });
    }

    return { maskedPhone: this.maskPhone(phone) };
  }

  private async validateRegistrationCode(phone: string, code: string, consume: boolean) {
    if (process.env.SMS_DEBUG_BYPASS === 'true' && code === DEBUG_BYPASS_CODE) {
      if (process.env.NODE_ENV === 'production') {
        throw new BadRequestException({ code: 'BYPASS_FORBIDDEN_IN_PRODUCTION', error: 'SMS_DEBUG_BYPASS 不可在生产环境使用' });
      }
      if (consume) await this.redis.del(this.regCodeKey(phone));
      return { ok: true };
    }

    const raw = await this.redis.get(this.regCodeKey(phone));
    if (!raw) {
      throw new BadRequestException({ code: 'CODE_EXPIRED', error: '验证码已过期，请重新获取' });
    }

    const record: VerificationRecord = JSON.parse(raw);

    if (record.code !== code) {
      record.attempts += 1;
      const remaining = MAX_ATTEMPTS - record.attempts;
      const ttl = await this.redis.ttl(this.regCodeKey(phone));
      await this.redis.set(this.regCodeKey(phone), JSON.stringify(record), 'EX', ttl > 0 ? ttl : CODE_TTL);
      if (remaining <= 0) {
        await this.redis.del(this.regCodeKey(phone));
        throw new BadRequestException({ code: 'ATTEMPTS_EXCEEDED', error: '尝试次数过多，请重新获取验证码' });
      }
      throw new BadRequestException({ code: 'CODE_INVALID', error: `验证码错误，剩余 ${remaining} 次尝试` });
    }

    if (consume) {
      const consumed = await this.redis.eval(
        COMPARE_AND_DELETE_SCRIPT,
        1,
        this.regCodeKey(phone),
        raw,
      );
      if (Number(consumed) !== 1) {
        throw new BadRequestException({
          code: 'CODE_EXPIRED',
          error: '验证码已使用或已过期，请重新获取',
        });
      }
    }
    return { ok: true };
  }

  // ── :3011 移动驾驶舱短信登录（2026-11-23 用户裁定：白名单判定在 auth 侧，本层只管码与投递）──

  private mobileCodeKey(phone: string) {
    return `verification:mobile-login:${phone}`;
  }

  private mobileCooldownKey(phone: string) {
    return `verification:cooldown:mobile-login:${phone}`;
  }

  /** 发送移动驾驶舱登录验证码（scene=mobile_login）；IP 限流 + 60s 冷却 + provider 失败回滚，与注册场景同构。 */
  async sendMobileLoginCode(phone: string, clientIp: string) {
    const ipCount = await this.redis.incr(this.ipKey(clientIp));
    if (ipCount === 1) await this.redis.expire(this.ipKey(clientIp), 60);
    if (ipCount > IP_RATE_LIMIT) {
      throw new BadRequestException({ code: 'IP_RATE_LIMITED', error: '请求过于频繁，请稍后再试' });
    }
    const cooldown = await this.redis.get(this.mobileCooldownKey(phone));
    if (cooldown) {
      const ttl = await this.redis.ttl(this.mobileCooldownKey(phone));
      throw new BadRequestException({ code: 'TOO_FREQUENT', error: `请${ttl}秒后再试` });
    }
    const code = this.generateCode();
    const record: VerificationRecord = { code, phone, attempts: 0 };
    await this.redis.set(this.mobileCodeKey(phone), JSON.stringify(record), 'EX', CODE_TTL);
    await this.redis.set(this.mobileCooldownKey(phone), '1', 'EX', COOLDOWN_TTL);
    try {
      await this.sms.send(phone, code, 'mobile_login');
    } catch (err) {
      try { await this.redis.del(this.mobileCodeKey(phone)); } catch { /* 回滚尽力而为 */ }
      this.logger.error(`SMS 发送失败（scene=mobile_login）：${(err as Error).message}`);
      throw new BadRequestException({
        code: 'SMS_PROVIDER_FAILED',
        error: '短信发送失败，请稍后重试或联系管理员',
      });
    }
    return { maskedPhone: this.maskPhone(phone) };
  }

  /** 校验并一次性消费移动驾驶舱登录验证码（attempts≤5、DEBUG_BYPASS 万能码同注册口径）。 */
  async validateMobileLoginCode(phone: string, code: string) {
    if (process.env.SMS_DEBUG_BYPASS === 'true' && code === DEBUG_BYPASS_CODE) {
      if (process.env.NODE_ENV === 'production') {
        throw new BadRequestException({ code: 'BYPASS_FORBIDDEN_IN_PRODUCTION', error: 'SMS_DEBUG_BYPASS 不可在生产环境使用' });
      }
      await this.redis.del(this.mobileCodeKey(phone));
      return { ok: true };
    }
    const raw = await this.redis.get(this.mobileCodeKey(phone));
    if (!raw) {
      throw new BadRequestException({ code: 'CODE_EXPIRED', error: '验证码已过期，请重新获取' });
    }
    const record: VerificationRecord = JSON.parse(raw);
    if (record.code !== code) {
      record.attempts += 1;
      const remaining = MAX_ATTEMPTS - record.attempts;
      const ttl = await this.redis.ttl(this.mobileCodeKey(phone));
      await this.redis.set(this.mobileCodeKey(phone), JSON.stringify(record), 'EX', ttl > 0 ? ttl : CODE_TTL);
      if (remaining <= 0) {
        await this.redis.del(this.mobileCodeKey(phone));
        throw new BadRequestException({ code: 'ATTEMPTS_EXCEEDED', error: '尝试次数过多，请重新获取验证码' });
      }
      throw new BadRequestException({ code: 'CODE_INVALID', error: `验证码错误，剩余 ${remaining} 次尝试` });
    }
    const consumed = await this.redis.eval(
      COMPARE_AND_DELETE_SCRIPT,
      1,
      this.mobileCodeKey(phone),
      raw,
    );
    if (Number(consumed) !== 1) {
      throw new BadRequestException({ code: 'CODE_EXPIRED', error: '验证码已使用或已过期，请重新获取' });
    }
    return { ok: true };
  }

  /** 注册附件上传只校验、不消费验证码；最终注册仍须再次校验并一次性消费。 */
  assertRegistrationCodeForUpload(phone: string, code: string) {
    return this.validateRegistrationCode(phone, code, false);
  }

  verifyRegistrationCode(phone: string, code: string) {
    return this.validateRegistrationCode(phone, code, true);
  }

  // ── 注册会话 token（2026-10-09）：验证一次即消费验证码，换发会话走完六步向导 ──

  private regSessionKey(tokenHash: string) {
    return `verification:registration:session:${tokenHash}`;
  }

  private regSessionByPhoneKey(phone: string) {
    return `verification:registration:session:by-phone:${phone}`;
  }

  private hashToken(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }

  private sessionExpiredError() {
    return new BadRequestException({
      code: 'REGISTRATION_SESSION_EXPIRED',
      error: '验证会话已失效，请返回第一步重新验证手机号',
    });
  }

  /** 步骤 0「下一步」时调用：消费短信码并签发 30 分钟注册会话 token。同手机号单活（重验吊销旧会话）。 */
  async verifyAndStartRegistrationSession(phone: string, code: string) {
    await this.validateRegistrationCode(phone, code, true);

    const token = randomBytes(32).toString('hex');
    const tokenHash = this.hashToken(token);

    const oldHash = await this.redis.get(this.regSessionByPhoneKey(phone));
    if (oldHash) {
      try { await this.redis.del(this.regSessionKey(oldHash)); } catch { /* 吊销尽力而为 */ }
    }

    await this.redis.set(this.regSessionKey(tokenHash), JSON.stringify({ phone }), 'EX', REGISTRATION_SESSION_TTL);
    await this.redis.set(this.regSessionByPhoneKey(phone), tokenHash, 'EX', REGISTRATION_SESSION_TTL);
    return { ok: true, token, expiresIn: REGISTRATION_SESSION_TTL };
  }

  /** 向导内上传/提交前置校验：有效则滑动续期，返回绑定手机号（namespace 等以会话手机号为准）。 */
  async assertRegistrationSession(token: string) {
    const tokenHash = this.hashToken(token);
    const raw = await this.redis.get(this.regSessionKey(tokenHash));
    if (!raw) throw this.sessionExpiredError();
    const { phone } = JSON.parse(raw) as { phone: string };
    await this.redis.expire(this.regSessionKey(tokenHash), REGISTRATION_SESSION_TTL);
    await this.redis.expire(this.regSessionByPhoneKey(phone), REGISTRATION_SESSION_TTL);
    return { phone };
  }

  /** 最终注册消费会话（一次性，注册成功路径上删除两键）。 */
  async consumeRegistrationSession(token: string) {
    const tokenHash = this.hashToken(token);
    const raw = await this.redis.get(this.regSessionKey(tokenHash));
    if (!raw) throw this.sessionExpiredError();
    const { phone } = JSON.parse(raw) as { phone: string };
    await this.redis.del(this.regSessionKey(tokenHash));
    await this.redis.del(this.regSessionByPhoneKey(phone));
    return { ok: true };
  }

  // ── 忘记密码验证码（审计第 6 处 P6-1）：按账号绑定，发到账号预留手机 ──

  /** 每个账号每个北京时间自然日最多发几次 */
  private static readonly RESET_DAILY_LIMIT = 5;
  /** 东八区偏移（毫秒）——不依赖宿主时区 */
  private static readonly BEIJING_OFFSET_MS = 8 * 3600_000;

  private resetCodeKey(userId: string) {
    return `verification:password-reset:${userId}`;
  }

  private resetCooldownKey(userId: string) {
    return `verification:cooldown:password-reset:${userId}`;
  }

  /** 北京时间自然日：日期串与距当日结束还剩多少秒（时间基准只取 Date.now()，不读宿主时区） */
  private beijingDay(nowMs: number = Date.now()) {
    const shifted = nowMs + VerificationService.BEIJING_OFFSET_MS;
    const day = new Date(shifted).toISOString().slice(0, 10);
    const dayEndMs = Date.parse(`${day}T00:00:00.000Z`) + 24 * 3600_000;
    return { day, secondsLeft: Math.ceil((dayEndMs - shifted) / 1000) };
  }

  /**
   * 向账号预留手机发送重置验证码。键按账号 id：验证码只认发码的那个账号，调用方填不了手机号，
   * 也就没法把码发到自己手里去重置别人的账号。
   * 冷却中或超过当日上限：不发短信，返回 sent=false（调用方对外响应保持一致，防账号枚举）。
   * 短信失败：回滚验证码与当日计数后抛出；冷却保留（与注册场景同口径，避免对网关的失败重试风暴）。
   */
  async sendPasswordResetCode(
    userId: string,
    phone: string,
  ): Promise<{ sent: boolean; reason?: 'cooldown' | 'daily_limit' }> {
    if (await this.redis.get(this.resetCooldownKey(userId))) {
      return { sent: false, reason: 'cooldown' };
    }
    const { day, secondsLeft } = this.beijingDay();
    const dailyKey = `verification:daily:password-reset:${userId}:${day}`;
    const sentToday = await this.redis.incr(dailyKey);
    if (sentToday === 1) await this.redis.expire(dailyKey, secondsLeft + 60);
    if (sentToday > VerificationService.RESET_DAILY_LIMIT) {
      return { sent: false, reason: 'daily_limit' };
    }

    const code = this.generateCode();
    const record: VerificationRecord = { code, phone, attempts: 0 };
    await this.redis.set(this.resetCodeKey(userId), JSON.stringify(record), 'EX', CODE_TTL);
    await this.redis.set(this.resetCooldownKey(userId), '1', 'EX', COOLDOWN_TTL);

    try {
      await this.sms.send(phone, code, 'password_reset');
    } catch (err) {
      try {
        await this.redis.del(this.resetCodeKey(userId));
        const left = await this.redis.decr(dailyKey);
        if (left <= 0) await this.redis.del(dailyKey);
      } catch { /* 回滚尽力而为 */ }
      this.logger.error(`SMS 发送失败（scene=password_reset）：${(err as Error).message}`);
      throw new BadRequestException({
        code: 'SMS_PROVIDER_FAILED',
        error: '验证码发送失败，请稍后重试或联系管理员',
      });
    }

    return { sent: true };
  }

  /**
   * 按账号核销重置验证码：一次性消费（比较并删除的原子脚本），连错 5 次作废。
   * 开发万能码（SMS_DEBUG_BYPASS）同样要求该账号有在途验证码——没发过码的账号（包括想借
   * 别人已发的码蹭万能码）一律不过；万能码也是一次性消费。
   */
  async verifyPasswordResetCode(userId: string, code: string): Promise<{ ok: true }> {
    const key = this.resetCodeKey(userId);
    const expired = () =>
      new BadRequestException({ code: 'CODE_EXPIRED', error: '验证码已过期，请重新获取' });

    if (process.env.SMS_DEBUG_BYPASS === 'true' && code === DEBUG_BYPASS_CODE) {
      if (process.env.NODE_ENV === 'production') {
        throw new BadRequestException({ code: 'BYPASS_FORBIDDEN_IN_PRODUCTION', error: 'SMS_DEBUG_BYPASS 不可在生产环境使用' });
      }
      if (!(await this.redis.get(key))) throw expired();
      await this.redis.del(key);
      return { ok: true };
    }

    const raw = await this.redis.get(key);
    if (!raw) throw expired();

    const record: VerificationRecord = JSON.parse(raw);
    if (record.code !== code) {
      record.attempts += 1;
      const remaining = MAX_ATTEMPTS - record.attempts;
      const ttl = await this.redis.ttl(key);
      await this.redis.set(key, JSON.stringify(record), 'EX', ttl > 0 ? ttl : CODE_TTL);
      if (remaining <= 0) {
        await this.redis.del(key);
        throw new BadRequestException({ code: 'ATTEMPTS_EXCEEDED', error: '尝试次数过多，请重新获取验证码' });
      }
      throw new BadRequestException({ code: 'CODE_INVALID', error: `验证码错误，剩余 ${remaining} 次尝试` });
    }

    const consumed = await this.redis.eval(COMPARE_AND_DELETE_SCRIPT, 1, key, raw);
    if (Number(consumed) !== 1) {
      throw new BadRequestException({ code: 'CODE_EXPIRED', error: '验证码已使用或已过期，请重新获取' });
    }
    return { ok: true };
  }

  /** 注册验证码预检（不消费）：前端输满 6 位即时反馈 ✓/✗ 用；沿用 attempts≤5 防爆破。 */
  checkRegistrationCode(phone: string, code: string) {
    return this.validateRegistrationCode(phone, code, false);
  }
}
