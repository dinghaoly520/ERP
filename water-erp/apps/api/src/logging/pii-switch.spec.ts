import { phoneForLog, piiMaskingEnabled } from './pii-switch';

describe('明文开关（2026-11-26 日志完善）', () => {
  afterEach(() => { delete process.env.LOG_PII_MASK; });

  it('只有字符串 true 才打码', () => {
    for (const v of [undefined, '', 'false', 'TRUE', '1']) {
      if (v === undefined) delete process.env.LOG_PII_MASK; else process.env.LOG_PII_MASK = v;
      expect(piiMaskingEnabled()).toBe(false);
    }
    process.env.LOG_PII_MASK = 'true';
    expect(piiMaskingEnabled()).toBe(true);
  });

  it('phoneForLog：默认明文；打码时前3后4，不足 7 位为 ***', () => {
    expect(phoneForLog('13812341234')).toBe('13812341234');
    process.env.LOG_PII_MASK = 'true';
    expect(phoneForLog('13812341234')).toBe('138****1234');
    expect(phoneForLog('123')).toBe('***');
  });
});
