import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { VerificationService } from './verification.service';
import { SendRegistrationCodeDto } from './verification.controller';
import { RongyidaSmsProvider } from './sms-provider';
import { stripComments } from '../../test/helpers/strip-comments';

/**
 * 审计第 6 处 P6-1：忘记密码验证码按账号绑定（Redis 键 = 账号 id），
 * 发到账号预留手机；60 秒冷却 + 北京时间自然日 5 次上限；核销只认发码的那个账号。
 * 同日评审修复：核销与连错计数改成一段原子脚本、冷却先占位——同刻并发的错码、发码不再被漏计。
 */

/**
 * 带 TTL 与可控时钟的假 Redis。eval 按脚本里用到的 Redis 命令分三种模拟（与真脚本的返回值契约一致）：
 * 含 PTTL 的＝忘记密码核销脚本，含 EXISTS 的＝万能码占位脚本，其余＝比较并删除。
 * 每个方法一步到位——并发调用时各请求逐步交错推进，用来复现「同刻并发」的时序。
 * 模拟只是让单测能跑；脚本本身对不对由 e2e（真 Redis）证明。
 */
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
  /** 支撑三种写法：不带过期；`'EX' 秒`；`'EX' 秒 'NX'`／`'PX' 毫秒` */
  async set(key: string, value: string, ...rest: unknown[]) {
    const [unit, amount, flag] = rest as [string | undefined, number | undefined, string | undefined];
    if (flag === 'NX' && this.live(key)) return null;
    const expiresAt =
      unit === 'EX' ? this.now + Number(amount) * 1000 : unit === 'PX' ? this.now + Number(amount) : null;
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
  async eval(script: string, _numKeys: number, ...args: string[]) {
    if (script.includes('PTTL')) return this.evalResetCodeVerify(args[0], args[1], Number(args[2]));
    if (script.includes('EXISTS')) {
      if (!this.live(args[0])) return 0;
      this.store.delete(args[0]);
      return 1;
    }
    const [key, expected] = args;
    const entry = this.live(key);
    if (entry && entry.value === expected) {
      this.store.delete(key);
      return 1;
    }
    return 0;
  }
  /** 核销脚本的模拟（按脚本的返回值契约）：0 核销成功；正整数＝已错次数；-1 连错次数用完；
   *  -2 没有在途验证码（含记录读不出来、在途键没有有效期） */
  private evalResetCodeVerify(key: string, code: string, maxAttempts: number): number {
    const entry = this.live(key);
    if (!entry) return -2;
    let record: { code?: unknown; attempts?: unknown };
    try {
      record = JSON.parse(entry.value);
    } catch {
      this.store.delete(key);
      return -2;
    }
    if (!record || typeof record !== 'object') {
      this.store.delete(key);
      return -2;
    }
    if (entry.expiresAt === null) {
      this.store.delete(key);
      return -2;
    }
    if (record.code === code) {
      this.store.delete(key);
      return 0;
    }
    const attempts = Number(record.attempts ?? 0) + 1;
    if (attempts >= maxAttempts) {
      this.store.delete(key);
      return -1;
    }
    this.store.set(key, { value: JSON.stringify({ ...record, attempts }), expiresAt: entry.expiresAt });
    return attempts;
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

  // 冷却键名（发码与核销两段用例共用）
  const COOLDOWN_KEY = `verification:cooldown:password-reset:${USER_A}`;

  it('同一账号并发发码：只发一条短信、当日计数是 1，其余四次都落在冷却', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => service.sendPasswordResetCode(USER_A, PHONE_A)),
    );

    expect(results.filter((r) => r.sent)).toHaveLength(1);
    expect(results.filter((r) => !r.sent)).toEqual(Array.from({ length: 4 }, () => ({ sent: false, reason: 'cooldown' })));
    expect(sms.send).toHaveBeenCalledTimes(1);
    expect(await redis.get(`${DAILY_PREFIX}2026-12-15`)).toBe('1');
    expect(await redis.ttl(COOLDOWN_KEY)).toBe(60);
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
    // 冷却保留：占位在发短信之前，网关失败不撤占位（本人下一次仍要等冷却）
    expect(await redis.get(COOLDOWN_KEY)).toBe('1');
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

  const wrongOf = (code: string) => (code === '000000' ? '000001' : '000000');

  // 同日评审修复：此前连错计数是「读—加一—写回」，同刻并发的错码互相覆盖，只扣一两次
  it('同刻并发输错 5 次：验证码作废，之后正确的码也失效', async () => {
    await service.sendPasswordResetCode(USER_A, PHONE_A);
    const code = (await storedRecord(redis))?.code ?? '';

    const settled = await Promise.allSettled(
      Array.from({ length: 5 }, () => service.verifyPasswordResetCode(USER_A, wrongOf(code))),
    );

    expect(settled.every((r) => r.status === 'rejected')).toBe(true);
    await expect(service.verifyPasswordResetCode(USER_A, code)).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
  });

  it('输错之后验证码的剩余时间不变（不会被续回 5 分钟）', async () => {
    await service.sendPasswordResetCode(USER_A, PHONE_A);
    const code = (await storedRecord(redis))?.code ?? '';
    redis.now += 100_000;

    await expect(service.verifyPasswordResetCode(USER_A, wrongOf(code))).rejects.toMatchObject({ response: { code: 'CODE_INVALID' } });

    expect(await redis.ttl(CODE_KEY)).toBe(200);
  });

  // 此前错码那一路是「读记录—查剩余时间—写回」三步：中间验证码被别的请求核销掉，查到的剩余时间是 -2，
  // 写回时按 5 分钟续上，刚用掉的码又活了
  it('错码与核销同刻到达：核销之后验证码不会被写回', async () => {
    await service.sendPasswordResetCode(USER_A, PHONE_A);
    const code = (await storedRecord(redis))?.code ?? '';

    const settled = await Promise.allSettled([
      service.verifyPasswordResetCode(USER_A, wrongOf(code)),
      service.verifyPasswordResetCode(USER_A, code),
    ]);

    expect(settled[1]).toMatchObject({ status: 'fulfilled', value: { ok: true } });
    expect(await redis.get(CODE_KEY)).toBeNull();
  });

  it('记录读不出来：按已过期处理，不抛解析错误', async () => {
    await redis.set(CODE_KEY, 'not-json', 'EX', 300);

    await expect(service.verifyPasswordResetCode(USER_A, '123456')).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
    expect(await redis.get(CODE_KEY)).toBeNull();
  });

  // 假 Redis 只是按契约模拟（2026-12-16 评审遗留小项）：这一条过了不代表脚本对——脚本由 e2e 在真 Redis 上证明
  it('在途验证码没有有效期：输对的码也按已过期处理，记录清掉', async () => {
    await redis.set(CODE_KEY, JSON.stringify({ code: '135790', phone: PHONE_A, attempts: 0 })); // 故意不带过期时间

    await expect(service.verifyPasswordResetCode(USER_A, '135790')).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
    expect(await redis.get(CODE_KEY)).toBeNull();
  });

  // 万能码此前是「先查后删」两步，同刻并发提交两次都能过
  it('万能码并发提交两次：只成一次', async () => {
    process.env.SMS_DEBUG_BYPASS = 'true';
    await service.sendPasswordResetCode(USER_A, PHONE_A);

    const settled = await Promise.allSettled([
      service.verifyPasswordResetCode(USER_A, '123456'),
      service.verifyPasswordResetCode(USER_A, '123456'),
    ]);

    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(settled.find((r) => r.status === 'rejected')).toMatchObject({ reason: { response: { code: 'CODE_EXPIRED' } } });
    await expect(service.verifyPasswordResetCode(USER_A, '123456')).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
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

// 同日评审修复：发码的冷却占位、核销的原子脚本都是「只能有一种写法」的地方——读源码钉住，
// 免得以后有人在方法里再加一句读改写，把并发漏洞加回来
describe('忘记密码验证码的 Redis 写法（读源码）', () => {
  const source = stripComments(readFileSync(join(__dirname, 'verification.service.ts'), 'utf8'));
  const methodBody = (signature: string) => {
    const start = source.indexOf(signature);
    expect(start).toBeGreaterThan(-1);
    return source.slice(start, source.indexOf('\n  }', start));
  };

  it('发码：冷却键先占位，位置在动当日计数之前，不再先查冷却键', () => {
    const body = methodBody('async sendPasswordResetCode(');

    expect(body).toContain("this.redis.set(this.resetCooldownKey(userId), '1', 'EX', COOLDOWN_TTL, 'NX')");
    expect(body.indexOf("COOLDOWN_TTL, 'NX')")).toBeLessThan(body.indexOf('this.redis.incr(dailyKey)'));
    expect(body).not.toContain('this.redis.get(this.resetCooldownKey');
    expect(body.split('this.redis.set(this.resetCooldownKey(userId)').length - 1).toBe(1); // 冷却键只写这一次（占位）
  });

  it('核销：连错计数与消费只在一段原子脚本里，不再读改写', () => {
    const body = methodBody('async verifyPasswordResetCode(');

    expect(body).toContain('this.redis.eval(RESET_CODE_VERIFY_SCRIPT, 1, key, code, String(MAX_ATTEMPTS))');
    expect(body).toContain('this.redis.eval(EXISTS_AND_DELETE_SCRIPT, 1, key)');
    expect(body).not.toContain('attempts += 1');
    expect(body).not.toContain('this.redis.set(');
    expect(body).not.toContain('this.redis.get(');
    expect(body).not.toContain('JSON.parse');
  });

  // 2026-12-16 评审遗留小项：在途键没有有效期时归到「已过期」（-2），不归到「连错用完」（-1）
  it('核销脚本：在途验证码没有有效期时按过期处理（返回 -2），不归到「连错用完」', () => {
    const start = source.indexOf('const RESET_CODE_VERIFY_SCRIPT = `');
    const script = source.slice(start, source.indexOf('`;', start));
    expect(script.length).toBeGreaterThan(200); // 对照：真的切到了脚本正文

    expect(script).toContain("local ttl = redis.call('PTTL', KEYS[1])\nif ttl <= 0 then\n  redis.call('DEL', KEYS[1])\n  return -2\nend");
    expect(script.indexOf('if ttl <= 0 then')).toBeLessThan(script.indexOf('if record.code == ARGV[1] then'));
    expect(script).not.toContain('or ttl <= 0');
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
