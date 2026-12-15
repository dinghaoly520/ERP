import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { VerificationService } from './verification.service';
import { SendRegistrationCodeDto } from './verification.controller';
import { RongyidaSmsProvider } from './sms-provider';

/**
 * 审计第 6 处 P6-1：忘记密码验证码按账号绑定（Redis 键 = 账号 id），
 * 发到账号预留手机；60 秒冷却 + 北京时间自然日 5 次上限；核销只认发码的那个账号。
 */

/** 带 TTL 与可控时钟的假 Redis；eval 只认「比较并删除」脚本（与真脚本语义一致） */
class FakeRedis {
  private store = new Map<string, { value: string; expiresAt: number | null }>();
  now = Date.UTC(2026, 11, 15, 2, 0, 0); // 北京时间 10:00

  private live(key: string) {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= this.now) {
      this.store.delete(key);
      return null;
    }
    return entry;
  }

  async get(key: string) { return this.live(key)?.value ?? null; }
  async set(key: string, value: string, ...rest: unknown[]) {
    const expiresAt = rest[0] === 'EX' ? this.now + Number(rest[1]) * 1000 : null;
    this.store.set(key, { value, expiresAt });
    return 'OK';
  }
  async del(...keys: string[]) {
    let n = 0;
    for (const k of keys) if (this.store.delete(k)) n += 1;
    return n;
  }
  async incr(key: string) { return this.bump(key, 1); }
  async decr(key: string) { return this.bump(key, -1); }
  private bump(key: string, delta: number) {
    const prev = this.live(key);
    const next = Number(prev?.value ?? 0) + delta;
    this.store.set(key, { value: String(next), expiresAt: prev?.expiresAt ?? null });
    return next;
  }
  async expire(key: string, seconds: number) {
    const entry = this.live(key);
    if (!entry) return 0;
    entry.expiresAt = this.now + seconds * 1000;
    return 1;
  }
  async ttl(key: string) {
    const entry = this.live(key);
    if (!entry) return -2;
    return entry.expiresAt === null ? -1 : Math.round((entry.expiresAt - this.now) / 1000);
  }
  async eval(_script: string, _numKeys: number, ...args: string[]) {
    const [key, expected] = args;
    const entry = this.live(key);
    if (entry && entry.value === expected) {
      this.store.delete(key);
      return 1;
    }
    return 0;
  }
  keysWith(prefix: string) {
    return [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

const USER_A = 'user-a';
const USER_B = 'user-b';
const PHONE_A = '13800138000';
const CODE_KEY = `verification:password-reset:${USER_A}`;
const DAILY_PREFIX = `verification:daily:password-reset:${USER_A}:`;

const savedBypass = process.env.SMS_DEBUG_BYPASS;
const savedProvider = process.env.SMS_PROVIDER;

const storedRecord = async (redis: FakeRedis) => JSON.parse((await redis.get(CODE_KEY)) ?? 'null') as { code: string; attempts: number } | null;

describe('VerificationService.sendPasswordResetCode（验证码按账号绑定）', () => {
  let redis: FakeRedis;
  let service: VerificationService;
  let sms: { send: jest.Mock };

  beforeEach(() => {
    delete process.env.SMS_DEBUG_BYPASS;
    process.env.SMS_PROVIDER = 'console';
    redis = new FakeRedis();
    jest.spyOn(Date, 'now').mockImplementation(() => redis.now);
    service = new VerificationService(redis as any);
    sms = { send: jest.fn().mockResolvedValue(undefined) };
    (service as any).sms = sms;
  });

  afterEach(() => {
    (Date.now as unknown as jest.Mock).mockRestore();
    if (savedBypass === undefined) delete process.env.SMS_DEBUG_BYPASS; else process.env.SMS_DEBUG_BYPASS = savedBypass;
    if (savedProvider === undefined) delete process.env.SMS_PROVIDER; else process.env.SMS_PROVIDER = savedProvider;
  });

  /** 冷却 61 秒后可再发 */
  const advancePastCooldown = () => { redis.now += 61_000; };

  it('发码：验证码按账号落 Redis（5 分钟）并设 60 秒冷却，短信发到预留手机（场景 password_reset）', async () => {
    const res = await service.sendPasswordResetCode(USER_A, PHONE_A);

    expect(res).toEqual({ sent: true });
    const record = await storedRecord(redis);
    expect(record?.code).toMatch(/^\d{6}$/);
    expect(await redis.ttl(CODE_KEY)).toBe(300);
    expect(await redis.ttl(`verification:cooldown:password-reset:${USER_A}`)).toBe(60);
    expect(sms.send).toHaveBeenCalledTimes(1);
    expect(sms.send).toHaveBeenCalledWith(PHONE_A, record?.code, 'password_reset');
  });

  it('冷却期内再次发码 → 不发短信、不覆盖在途验证码', async () => {
    await service.sendPasswordResetCode(USER_A, PHONE_A);
    const first = (await storedRecord(redis))?.code;

    const res = await service.sendPasswordResetCode(USER_A, PHONE_A);

    expect(res).toEqual({ sent: false, reason: 'cooldown' });
    expect(sms.send).toHaveBeenCalledTimes(1);
    expect((await storedRecord(redis))?.code).toBe(first);
  });

  it('冷却到期后可再次发码，新码替换旧码（旧码随即失效）', async () => {
    await service.sendPasswordResetCode(USER_A, PHONE_A);
    const oldCode = (await storedRecord(redis))?.code;
    advancePastCooldown();

    const res = await service.sendPasswordResetCode(USER_A, PHONE_A);

    expect(res).toEqual({ sent: true });
    const newCode = (await storedRecord(redis))?.code;
    expect(sms.send).toHaveBeenCalledTimes(2);
    await expect(service.verifyPasswordResetCode(USER_A, oldCode!)).rejects.toMatchObject({ response: { code: 'CODE_INVALID' } });
    await expect(service.verifyPasswordResetCode(USER_A, newCode!)).resolves.toEqual({ ok: true });
  });

  it('同一北京时间日内第 6 次 → 不发短信', async () => {
    for (let i = 0; i < 5; i += 1) {
      await service.sendPasswordResetCode(USER_A, PHONE_A);
      advancePastCooldown();
    }

    const res = await service.sendPasswordResetCode(USER_A, PHONE_A);

    expect(res).toEqual({ sent: false, reason: 'daily_limit' });
    expect(sms.send).toHaveBeenCalledTimes(5);
  });

  it('日计数按北京时间自然日：UTC 16:00 已是北京次日，计数重新开始', async () => {
    redis.now = Date.UTC(2026, 11, 15, 15, 50, 0); // 北京 12-15 23:50：当天还够发 5 次
    for (let i = 0; i < 5; i += 1) {
      await service.sendPasswordResetCode(USER_A, PHONE_A);
      advancePastCooldown();
    }
    expect(await service.sendPasswordResetCode(USER_A, PHONE_A)).toEqual({ sent: false, reason: 'daily_limit' });

    redis.now = Date.UTC(2026, 11, 15, 16, 1, 0); // 北京 12-16 00:01
    expect(await service.sendPasswordResetCode(USER_A, PHONE_A)).toEqual({ sent: true });
    expect(redis.keysWith(DAILY_PREFIX)).toEqual([`${DAILY_PREFIX}2026-12-15`, `${DAILY_PREFIX}2026-12-16`]);
  });

  it('日计数键过了当天就失效（不长期占着 Redis）', async () => {
    await service.sendPasswordResetCode(USER_A, PHONE_A);

    const ttl = await redis.ttl(`${DAILY_PREFIX}2026-12-15`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(24 * 3600 + 60);
  });

  it('短信发送失败 → 回滚验证码与日计数，并抛出短信服务错误', async () => {
    sms.send.mockRejectedValueOnce(new Error('网关超时'));

    await expect(service.sendPasswordResetCode(USER_A, PHONE_A)).rejects.toMatchObject({ response: { code: 'SMS_PROVIDER_FAILED' } });

    expect(await redis.get(CODE_KEY)).toBeNull();
    expect(await redis.get(`${DAILY_PREFIX}2026-12-15`)).toBeNull();
    // 失败这一次不占当日额度
    advancePastCooldown();
    expect(await service.sendPasswordResetCode(USER_A, PHONE_A)).toEqual({ sent: true });
  });
});

describe('VerificationService.verifyPasswordResetCode（按账号核销）', () => {
  let redis: FakeRedis;
  let service: VerificationService;
  let sms: { send: jest.Mock };

  beforeEach(() => {
    delete process.env.SMS_DEBUG_BYPASS;
    process.env.SMS_PROVIDER = 'console';
    redis = new FakeRedis();
    jest.spyOn(Date, 'now').mockImplementation(() => redis.now);
    service = new VerificationService(redis as any);
    sms = { send: jest.fn().mockResolvedValue(undefined) };
    (service as any).sms = sms;
  });

  afterEach(() => {
    (Date.now as unknown as jest.Mock).mockRestore();
    if (savedBypass === undefined) delete process.env.SMS_DEBUG_BYPASS; else process.env.SMS_DEBUG_BYPASS = savedBypass;
    if (savedProvider === undefined) delete process.env.SMS_PROVIDER; else process.env.SMS_PROVIDER = savedProvider;
  });

  it('正确账号 + 正确码：一次性消费，重放失败', async () => {
    await service.sendPasswordResetCode(USER_A, PHONE_A);
    const code = (await storedRecord(redis))?.code;

    await expect(service.verifyPasswordResetCode(USER_A, code!)).resolves.toEqual({ ok: true });
    await expect(service.verifyPasswordResetCode(USER_A, code!)).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
  });

  it('没有在途验证码的账号 → 验证码已过期', async () => {
    await expect(service.verifyPasswordResetCode(USER_B, '123456')).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
  });

  it('给 A 发的码不能用于 B', async () => {
    await service.sendPasswordResetCode(USER_A, PHONE_A);
    const code = (await storedRecord(redis))?.code;

    await expect(service.verifyPasswordResetCode(USER_B, code!)).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
    // A 的码没有被 B 的尝试碰到
    await expect(service.verifyPasswordResetCode(USER_A, code!)).resolves.toEqual({ ok: true });
  });

  it('连续输错 5 次 → 验证码作废，之后正确的码也失效', async () => {
    await service.sendPasswordResetCode(USER_A, PHONE_A);
    const code = (await storedRecord(redis))?.code;
    const wrong = code === '000000' ? '000001' : '000000';

    for (let i = 1; i <= 4; i += 1) {
      await expect(service.verifyPasswordResetCode(USER_A, wrong)).rejects.toMatchObject({ response: { code: 'CODE_INVALID' } });
    }
    await expect(service.verifyPasswordResetCode(USER_A, wrong)).rejects.toMatchObject({ response: { code: 'ATTEMPTS_EXCEEDED' } });
    await expect(service.verifyPasswordResetCode(USER_A, code!)).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
  });

  it('开发万能码也要先有该账号的在途验证码：未发码的账号一律不过', async () => {
    process.env.SMS_DEBUG_BYPASS = 'true';
    await service.sendPasswordResetCode(USER_A, PHONE_A);

    await expect(service.verifyPasswordResetCode(USER_B, '123456')).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
    await expect(service.verifyPasswordResetCode(USER_A, '123456')).resolves.toEqual({ ok: true });
    // 万能码同样一次性消费
    await expect(service.verifyPasswordResetCode(USER_A, '123456')).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
  });

  it('生产环境不认万能码：它就是一个普通验证码，走常规校验', async () => {
    const savedEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    process.env.SMS_DEBUG_BYPASS = 'true';
    try {
      // 没有在途验证码 → 与别的错码同一句「已过期」，不另抛带开关名的异常
      await expect(service.verifyPasswordResetCode(USER_B, '123456')).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });

      // 在途的真码是 654321：输万能码记一次输错，真码不受影响、仍可用
      await redis.set(CODE_KEY, JSON.stringify({ code: '654321', phone: PHONE_A, attempts: 0 }), 'EX', 300);
      await expect(service.verifyPasswordResetCode(USER_A, '123456')).rejects.toMatchObject({ response: { code: 'CODE_INVALID' } });
      expect((await storedRecord(redis))?.attempts).toBe(1);
      await expect(service.verifyPasswordResetCode(USER_A, '654321')).resolves.toEqual({ ok: true });
    } finally {
      if (savedEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedEnv;
    }
  });
});

describe('旧渠道收口：注册发码接口不再向任意手机发重置验证码', () => {
  it.each(['management_password_reset', 'supplier_password_reset'])(
    'SendRegistrationCodeDto 拒绝场景 %s',
    async (scene) => {
      const errors = await validate(plainToInstance(SendRegistrationCodeDto, { phone: '13800138000', scene }));
      expect(errors.some((e) => e.property === 'scene')).toBe(true);
    },
  );

  it.each([undefined, 'supplier_registration', 'management_registration'])(
    'SendRegistrationCodeDto 仍接受注册场景 %s',
    async (scene) => {
      const errors = await validate(plainToInstance(SendRegistrationCodeDto, { phone: '13800138000', scene }));
      expect(errors).toEqual([]);
    },
  );
});

describe('重置验证码短信文案（场景 password_reset）', () => {
  it('带验证码、时效与「如非本人操作」提示，且单条计费以内', () => {
    process.env.RYD_SIGN_NAME = '四川省水利发展集团';
    try {
      const msg = (new RongyidaSmsProvider() as any).renderMsg('246810', 'password_reset');
      expect(msg).toContain('246810');
      expect(msg).toContain('5分钟');
      expect(msg).toContain('如非本人操作请忽略');
      expect(msg.length).toBeLessThanOrEqual(70);
    } finally {
      delete process.env.RYD_SIGN_NAME;
    }
  });
});
