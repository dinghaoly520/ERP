/**
 * 版本分派统一（Task13）。
 * capabilities 的 v3 灰度开关单测原在此处：开关 2026-12-02 删除（平台已全面开放加密投递），
 * 「可投递方式」字段的用例移到 ca-binding.controller.spec.ts。
 */
import { BadRequestException } from '@nestjs/common';
import { resolveEnvelopeVersion } from '../supplier-portal/envelope-version.util';

describe('resolveEnvelopeVersion（Task13）', () => {
  test('legacy：无 envelope / 空 version → legacy', () => {
    expect(resolveEnvelopeVersion({ envelope: null, envelopeVersion: null } as any)).toBe('legacy');
    expect(resolveEnvelopeVersion({ envelopeVersion: '' } as any)).toBe('legacy');
  });

  test('dual-v2 / dual-v3 行正确分派', () => {
    expect(resolveEnvelopeVersion({ envelopeVersion: 'dual-v2' } as any)).toBe('dual-v2');
    expect(resolveEnvelopeVersion({ envelopeVersion: 'dual-v3' } as any)).toBe('dual-v3');
  });

  test('未知版本字符串 → 400 ENVELOPE_VERSION_UNKNOWN', () => {
    try {
      resolveEnvelopeVersion({ envelopeVersion: 'dual-v9' } as any);
      throw new Error('should have thrown');
    } catch (e: any) {
      expect(e).toBeInstanceOf(BadRequestException);
      expect((e.getResponse() as any).code).toBe('ENVELOPE_VERSION_UNKNOWN');
    }
  });
});
