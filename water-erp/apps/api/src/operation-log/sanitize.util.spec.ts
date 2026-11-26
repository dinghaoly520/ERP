import { bodyPreview, maskPiiForReader, sanitizeBody, sanitizeQueryString, truncateString } from './sanitize.util';

describe('sanitizeBody', () => {
  it('凭证类字段 → ***（password/token/secret/key 等）', () => {
    expect(sanitizeBody({ password: 'abc', token: 'xyz', apiKey: 'k', kmsSecret: 'm' })).toEqual({
      password: '***', token: '***', apiKey: '***', kmsSecret: '***',
    });
  });

  it('手机号 → 前3后4 掩码', () => {
    expect(sanitizeBody({ phone: '13812341234', mobile: '15800001111' }, undefined, { maskPii: true })).toEqual({
      phone: '138****1234', mobile: '158****1111',
    });
  });

  it('身份证 → 前6后4 掩码', () => {
    expect(sanitizeBody({ idCard: '510102199001011234' }, undefined, { maskPii: true })).toEqual({
      idCard: '510102********1234',
    });
  });

  it('银行卡 → 前4后4 掩码', () => {
    expect(sanitizeBody({ bankCard: '6222020200012345678' }, undefined, { maskPii: true })).toEqual({
      bankCard: '6222****5678',
    });
  });

  it('银行账号键（accountNo 扁平 / bankAccounts 整组）→ 不落明文', () => {
    // 扁平 accountNo 键（注册 2.0 DTO 子对象内层键名）：前4后4 掩码
    expect(sanitizeBody({ accountNo: '6222020200112233445' }, undefined, { maskPii: true })).toEqual({ accountNo: '6222****3445' });
    // 父键含 bankaccount 的整组值直接 ***（既有防泄漏语义：宁过度不遗漏）
    expect(sanitizeBody({ bankAccounts: [{ accountNo: '6222020200112233445' }] }, undefined, { maskPii: true })).toEqual({ bankAccounts: '***' });
  });

  it('邮箱 → 本地首字符+***+域名保留', () => {
    expect(sanitizeBody({ email: 'zhangsan@example.com' }, undefined, { maskPii: true })).toEqual({
      email: 'z***@example.com',
    });
  });

  it('长度不足掩码时回退 ***', () => {
    expect(sanitizeBody({ phone: '123' }, undefined, { maskPii: true })).toEqual({ phone: '***' });
  });

  it('递归脱敏嵌套对象与数组', () => {
    const out = sanitizeBody({ user: { password: 'p', contact: { mobile: '13812341234' } }, list: [{ token: 't' }] }, undefined, { maskPii: true });
    expect(out).toEqual({
      user: { password: '***', contact: { mobile: '138****1234' } },
      list: [{ token: '***' }],
    });
  });

  it('非敏感字段原样保留', () => {
    expect(sanitizeBody({ name: '张三', score: 90 })).toEqual({ name: '张三', score: 90 });
  });

  it('超 maxBytes → { _truncated, preview }', () => {
    const big = { data: 'x'.repeat(5000) };
    const out = sanitizeBody(big, 1024) as any;
    expect(out._truncated).toBe(true);
    expect(typeof out.preview).toBe('string');
    expect(out.preview.length).toBeLessThanOrEqual(1024);
  });

  it('null/undefined → null', () => {
    expect(sanitizeBody(null)).toBeNull();
    expect(sanitizeBody(undefined)).toBeNull();
  });

  it('循环引用 → null', () => {
    const o: any = { a: 1 }; o.self = o;
    expect(sanitizeBody(o)).toBeNull();
  });

  it('BigInt 不可序列化 → null', () => {
    expect(sanitizeBody({ x: 1n })).toBeNull();
  });
});

describe('truncateString', () => {
  it('未超长原样返回', () => {
    expect(truncateString('abc', 10)).toBe('abc');
  });
  it('超长截断并加标记', () => {
    expect(truncateString('abcdefghij', 5)).toBe('abcde…[截断]');
  });
});

describe('sanitizeQueryString', () => {
  it('token 被脱敏，keyword 保留', () => {
    expect(sanitizeQueryString('token=secret&keyword=foo')).toBe('token=***&keyword=foo');
  });

  it('多个凭证类 key 全部脱敏（password/apiKey/refresh_token）', () => {
    expect(sanitizeQueryString('password=p&apiKey=k&refresh_token=r')).toBe('password=***&apiKey=***&refresh_token=***');
  });

  it('无凭证 key 时原样返回', () => {
    expect(sanitizeQueryString('page=1&size=20')).toBe('page=1&size=20');
  });

  it('URL 编码的 key 也能识别（%74oken → token）', () => {
    expect(sanitizeQueryString('%74oken=x')).toBe('%74oken=***');
  });

  it('截断仍然生效', () => {
    const q = 'keyword=' + 'x'.repeat(3000);
    const out = sanitizeQueryString(q, 100);
    expect(out.length).toBeLessThanOrEqual(120); // 含截断标记
    expect(out).toContain('…[截断]');
  });
});

describe('明文开关与按路由敏感键（2026-11-26 日志完善）', () => {
  afterEach(() => { delete process.env.LOG_PII_MASK; });

  it('默认明文：手机号、身份证、银行卡、邮箱原样', () => {
    const clear = { phone: '13812341234', idCard: '510102199001011234', bankCard: '6222020200012345678', email: 'zhangsan@example.com' };
    expect(sanitizeBody(clear)).toEqual(clear);
  });

  it('环境变量与显式参数：显式 maskPii 优先于环境变量', () => {
    process.env.LOG_PII_MASK = 'true';
    expect(sanitizeBody({ phone: '13812341234' })).toEqual({ phone: '138****1234' });
    expect(sanitizeBody({ phone: '13812341234' }, 4096, { maskPii: false })).toEqual({ phone: '13812341234' });
    delete process.env.LOG_PII_MASK;
    expect(sanitizeBody({ phone: '13812341234' }, 4096, { maskPii: true })).toEqual({ phone: '138****1234' });
  });

  it('登记键恒为 ***，嵌套里也盖得住；未登记路由的 code 原样', () => {
    expect(sanitizeBody({ code: '654321', nested: { code: '654321' } }, 4096, { extraCredentialKeys: new Set(['code']) }))
      .toEqual({ code: '***', nested: { code: '***' } });
    expect(sanitizeBody({ code: 'SWHI-JJ-001' })).toEqual({ code: 'SWHI-JJ-001' });
  });

  it('查询串：登记键掩码，未登记时原样', () => {
    expect(sanitizeQueryString('t=secret-token-123&page=2', 2048, new Set(['t']))).toBe('t=***&page=2');
    expect(sanitizeQueryString('code=abc123')).toBe('code=abc123');
  });

  it('Buffer / 字符串 / 数组请求体：不抛异常且结果受限', () => {
    expect((sanitizeBody(Buffer.alloc(5000, 0x41), 1024) as any)._truncated).toBe(true);
    expect(sanitizeBody('x'.repeat(5000), 1024)).toMatchObject({ _truncated: true });
    expect(sanitizeBody([{ phone: '13812341234' }], 4096, { maskPii: true })).toEqual([{ phone: '138****1234' }]);
  });

  it('bodyPreview：普通体取 JSON、截断体只取预览文本、空体为 null', () => {
    expect(bodyPreview({ a: 1 }, 300)).toBe('{"a":1}');
    expect(bodyPreview({ _truncated: true, preview: 'x'.repeat(500) }, 300)).toBe('x'.repeat(300) + '…[截断]');
    expect(bodyPreview(null, 300)).toBeNull();
  });

  it('读端重新打码：明文打码，旧掩码值原样返回', () => {
    const clear = { phone: '13812341234', mobile: '02812345678', idCard: '510102199001011234', bankCard: '6222020200012345678', accountNo: '6222020200112233445', email: 'zhangsan@example.com', telephone: '123' };
    const once = maskPiiForReader(clear) as Record<string, unknown>;
    expect(once).toEqual({ phone: '138****1234', mobile: '028****5678', idCard: '510102********1234', bankCard: '6222****5678', accountNo: '6222****3445', email: 'z***@example.com', telephone: '***' });
    expect(maskPiiForReader(once)).toEqual(once);
  });

  it('读端重新打码：截断体的预览文本也盖得住，含值被截在一半的情况', () => {
    const preview = JSON.stringify({ phone: '13812341234', idCard: '510102199001011234' }).slice(0, 43);
    expect(preview).toBe('{"phone":"13812341234","idCard":"5101021990');
    expect((maskPiiForReader({ _truncated: true, preview }) as { preview: string }).preview).toBe('{"phone":"138****1234","idCard":"510102****1990');
    expect((maskPiiForReader({ _truncated: true, preview: '{"code":"654321","note":"x' }, new Set(['code'])) as { preview: string }).preview).toBe('{"code":"***","note":"x');
    expect((maskPiiForReader({ _truncated: true, preview: '{"code":654321,"note":"x' }, new Set(['code'])) as { preview: string }).preview).toBe('{"code":"***","note":"x');
    expect((maskPiiForReader({ _truncated: true, preview: '{"phone":13812341234}' }, new Set(['code'])) as { preview: string }).preview).toBe('{"phone":13812341234}');
  });
});
