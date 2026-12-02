// apps/api/src/ai-bid-analysis/utils/qualification.spec.ts
import { resolveQualification, collectGateFailures } from './qualification';

describe('resolveQualification', () => {
  it('无冲突且★条款全满足 → 通过 / low / 无附注', () => {
    const r = resolveQualification({
      qualConflict: false,
      starredResponse: { allMet: true, unmet: [] },
      concordanceConflictCount: 0,
      concordanceWarningCount: 0,
    });
    expect(r.qualificationStatus).toBe('通过');
    expect(r.riskLevel).toBe('low');
    expect(r.autoNote).toBeNull();
  });

  it('资质一致性冲突 → 不通过', () => {
    const r = resolveQualification({
      qualConflict: true,
      starredResponse: { allMet: true, unmet: [] },
      concordanceConflictCount: 0,
      concordanceWarningCount: 0,
    });
    expect(r.qualificationStatus).toBe('不通过');
  });

  it('★实质性条款未响应 → 不通过 / high / 附注列明条款', () => {
    const r = resolveQualification({
      qualConflict: false,
      starredResponse: { allMet: false, unmet: ['工期不超过365天', '项目经理甲级'] },
      concordanceConflictCount: 0,
      concordanceWarningCount: 0,
    });
    expect(r.qualificationStatus).toBe('不通过');
    expect(r.riskLevel).toBe('high');
    expect(r.autoNote).toBe('[自动] 存在未响应的 ★实质性条款：工期不超过365天、项目经理甲级');
  });

  it('★条款未响应即便 concordance 全干净也升级 high', () => {
    const r = resolveQualification({
      qualConflict: false,
      starredResponse: { allMet: false, unmet: ['某条款'] },
      concordanceConflictCount: 0,
      concordanceWarningCount: 0,
    });
    expect(r.riskLevel).toBe('high');
  });

  it('资质未冲突但其他字段有 conflict → 通过 / high', () => {
    const r = resolveQualification({
      qualConflict: false,
      starredResponse: { allMet: true, unmet: [] },
      concordanceConflictCount: 2,
      concordanceWarningCount: 0,
    });
    expect(r.qualificationStatus).toBe('通过');
    expect(r.riskLevel).toBe('high');
  });

  it('仅 warning → 通过 / medium', () => {
    const r = resolveQualification({
      qualConflict: false,
      starredResponse: { allMet: true, unmet: [] },
      concordanceConflictCount: 0,
      concordanceWarningCount: 3,
    });
    expect(r.qualificationStatus).toBe('通过');
    expect(r.riskLevel).toBe('medium');
  });

  it('starredResponse 为 null 时安全降级（视为无未响应）', () => {
    const r = resolveQualification({
      qualConflict: false,
      starredResponse: null,
      concordanceConflictCount: 0,
      concordanceWarningCount: 0,
    });
    expect(r.qualificationStatus).toBe('通过');
    expect(r.autoNote).toBeNull();
  });

  it('unmet 为 undefined 时安全降级', () => {
    const r = resolveQualification({
      qualConflict: false,
      starredResponse: { allMet: false },
      concordanceConflictCount: 0,
      concordanceWarningCount: 0,
    });
    expect(r.qualificationStatus).toBe('通过');
    expect(r.autoNote).toBeNull();
  });
});


describe('resolveQualification — 审查项判不通过（2026-12-02）', () => {
  const base = { qualConflict: false, starredResponse: { allMet: true, unmet: [] }, concordanceConflictCount: 0, concordanceWarningCount: 0 };

  it('资格类审查项判 false → 不通过 / high，附注写明是哪一项', () => {
    const r = resolveQualification({ ...base, gateFailures: [{ category: 'QUALIFICATION', name: '资格性审查', reason: '资质等级低于要求' }] });
    expect(r).toEqual({ qualificationStatus: '不通过', riskLevel: 'high', autoNote: '[自动] 审查项判不通过：资格性审查（资质等级低于要求）' });
  });

  it('响应类审查项判 false → 不通过；两类都有时都列出；没有理由就不带括号', () => {
    const r = resolveQualification({ ...base, gateFailures: [{ category: 'RESPONSIVE', name: '符合性审查' }, { category: 'QUALIFICATION', name: '资格性审查', reason: '缺证书' }] });
    expect(r.qualificationStatus).toBe('不通过');
    expect(r.autoNote).toBe('[自动] 审查项判不通过：符合性审查、资格性审查（缺证书）');
  });

  it('没有审查项判 false 时与原来一样：通过 / low / 无附注；返回的就是这三项', () => {
    expect(resolveQualification(base)).toEqual({ qualificationStatus: '通过', riskLevel: 'low', autoNote: null });
  });

  it('★ 未响应、资质一致性冲突照旧判不通过（原有的两条判断不变）', () => {
    expect(resolveQualification({ ...base, starredResponse: { allMet: false, unmet: ['某条款'] } }))
      .toEqual({ qualificationStatus: '不通过', riskLevel: 'high', autoNote: '[自动] 存在未响应的 ★实质性条款：某条款' });
    expect(resolveQualification({ ...base, qualConflict: true })).toEqual({ qualificationStatus: '不通过', riskLevel: 'low', autoNote: null });
  });

  it('★ 未响应与审查项判不通过同时出现 → 附注两段都写，原有那段文字不变', () => {
    const r = resolveQualification({ ...base, starredResponse: { allMet: false, unmet: ['某条款'] }, gateFailures: [{ category: 'RESPONSIVE', name: '符合性审查', reason: '响应有效期不足' }] });
    expect(r.autoNote).toBe('[自动] 存在未响应的 ★实质性条款：某条款；审查项判不通过：符合性审查（响应有效期不足）');
  });
});

describe('collectGateFailures', () => {
  type GateItem = { scoreItemId: string; category: string; name: string; score: number; maxScore: number; pass?: boolean | null; reason?: string | null };
  const item = (over: Partial<GateItem> = {}): GateItem => ({ scoreItemId: 'x', category: 'QUALIFICATION', name: '资格性审查', score: 0, maxScore: 0, ...over });

  it('只收资格、响应两类里 pass === false 的；待核对不算', () => {
    expect(collectGateFailures([
      item({ pass: false, reason: 'a' }),
      item({ scoreItemId: 'y', pass: null }),
      item({ scoreItemId: 'z', category: 'TECHNICAL', pass: false }),
    ])).toEqual([{ category: 'QUALIFICATION', name: '资格性审查', reason: 'a' }]);
  });

  it('有分值的评分项不算审查项：判 false 不收，也不拉低资格', () => {
    const scored = item({ scoreItemId: 'p', name: '类似业绩', score: 4, maxScore: 10, pass: false });
    expect(collectGateFailures([scored])).toEqual([]);
    expect(resolveQualification({ qualConflict: false, starredResponse: { allMet: true, unmet: [] }, concordanceConflictCount: 0, concordanceWarningCount: 0, gateFailures: collectGateFailures([scored]) }))
      .toEqual({ qualificationStatus: '通过', riskLevel: 'low', autoNote: null });
  });
});
