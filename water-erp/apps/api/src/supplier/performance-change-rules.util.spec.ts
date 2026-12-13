import {
  assertPerformanceChangeAcceptable,
  existingFromSnapshot,
  loadExistingPerformances,
  parsePerformanceChangeRows,
} from './performance-change-rules.util';

/**
 * 业绩变更的接口口径（2026-12-10 用户裁定「新增按注册口径，存量不强制」的接口侧）。
 * 页面（:3004 变更编辑器）早已按这套规则把关，此前直接调接口仍能提交简略的新增业绩。
 * 提交与审批共用这一把尺；「存量」= 变更提交那一刻已在库的业绩（提交时的原值快照）。
 */
const code = (e: any) => e?.response?.code;
const message = (e: any) => String(e?.response?.error ?? '');
/** 拒绝：断言响应里的错误码与文案（HttpException 的 message 是通用的「Bad Request Exception」，文案在 response.error） */
const rejected = (fn: () => unknown, errorPattern: RegExp) => {
  let caught: any;
  try { fn(); } catch (e) { caught = e; }
  expect(caught).toBeDefined();
  expect(code(caught)).toBe('INVALID_PERFORMANCES');
  expect(message(caught)).toMatch(errorPattern);
};
const file = (kind: string, n = 1) => ({ name: `${kind}${n}.pdf`, url: `/f/${kind}${n}`, ...(kind ? { kind } : {}) });
const fullRow = (projectName: string) => ({
  projectName, clientName: '业主', contractAmount: '100 万元', signDate: '2025-01-01', description: '供货',
  proofFiles: [file('contract_first'), file('contract_toc'), file('contract_sign'), file('payment')],
});
const existing = (...names: string[]) => ({ names: new Set(names), count: names.length });

describe('parsePerformanceChangeRows — 变更载荷解析', () => {
  it('JSON 数组 → 行；不是数组 / 坏 JSON → INVALID_PERFORMANCES', () => {
    expect(parsePerformanceChangeRows(JSON.stringify([{ projectName: '甲' }]))).toEqual([{ projectName: '甲' }]);
    for (const bad of ['not-json', '{}', 'null', '"x"']) {
      rejected(() => parsePerformanceChangeRows(bad as any), /业绩格式不正确/);
    }
    // 空载荷沿用既有行为：表示清空（随后由总数下限把关），不在解析处报错
    expect(parsePerformanceChangeRows('')).toEqual([]);
    expect(parsePerformanceChangeRows(null)).toEqual([]);
  });
});

describe('assertPerformanceChangeAcceptable — 每一行', () => {
  it('项目名称必填；证明材料至少一份且汇款凭证不算', () => {
    rejected(() => assertPerformanceChangeAcceptable([{ projectName: '  ', proofFiles: [file('proof')] }], existing('甲')), /^业绩项目名称必填$/);
    rejected(() => assertPerformanceChangeAcceptable([{ projectName: '甲', proofFiles: [] }], existing('甲')), /^业绩须包含证明材料$/);
    rejected(() => assertPerformanceChangeAcceptable([{ projectName: '甲', proofFiles: [file('payment')] }], existing('甲')), /银行汇款凭证不作为证明材料/);
    expect(() => assertPerformanceChangeAcceptable([{ projectName: '甲', proofFiles: [{ name: '旧合同.pdf', url: '/f/old' }] }], existing('甲'))).not.toThrow();
  });
});

describe('assertPerformanceChangeAcceptable — 新增业绩按注册口径，存量不强制', () => {
  it('存量行（名称在提交时的库里）：只做最小校验，缺字段、缺三张页都能提交', () => {
    expect(() => assertPerformanceChangeAcceptable([{ projectName: '存量项目', proofFiles: [file('proof')] }], existing('存量项目'))).not.toThrow();
  });

  it('新增行（名称不在库里）：全字段必填 + 三张必传页 + 汇款/发票，缺什么点名什么', () => {
    expect(() => assertPerformanceChangeAcceptable([fullRow('新增项目')], existing('存量项目'))).not.toThrow();
    try {
      assertPerformanceChangeAcceptable([{ projectName: '新增项目', proofFiles: [file('proof')] }], existing('存量项目'));
      throw new Error('应当拒绝');
    } catch (e) {
      expect(code(e)).toBe('INVALID_PERFORMANCES');
      expect(message(e)).toBe('新增业绩「新增项目」还缺：业主/客户、合同金额、签订日期、业绩描述、合同首页、目录页、盖章签字页、银行汇款凭证或发票');
    }
    try {
      assertPerformanceChangeAcceptable([{ ...fullRow('新增项目'), proofFiles: [file('contract_first'), file('payment')] }], existing());
      throw new Error('应当拒绝');
    } catch (e) {
      expect(message(e)).toBe('新增业绩「新增项目」还缺：目录页、盖章签字页');
    }
  });

  it('总数下限：提交后不少于 2 项；库里原有不足 2 项的不强制补、但不能再减少', () => {
    expect(() => assertPerformanceChangeAcceptable([fullRow('甲'), fullRow('乙')], existing())).not.toThrow();
    // 库里原有 2 项：删到只剩 1 项 → 拦
    rejected(() => assertPerformanceChangeAcceptable([fullRow('新增')], existing('存量甲', '存量乙')), /提交后须至少保留 2 项业绩/);
    // 库里原有 1 项（存量供应商）：不强制补到 2 项，但不能再减少
    expect(() => assertPerformanceChangeAcceptable([{ projectName: '独苗', proofFiles: [file('proof')] }], existing('独苗'))).not.toThrow();
    rejected(() => assertPerformanceChangeAcceptable([], existing('独苗')), /提交后须至少保留 1 项业绩/);
    // 库里原本 0 项：提交 1 项新增也放行（不强制补）
    expect(() => assertPerformanceChangeAcceptable([fullRow('甲')], existing())).not.toThrow();
    expect(() => assertPerformanceChangeAcceptable([], existing())).not.toThrow();
  });

  it('没有原值快照的老记录判不出哪些是新增：只做最小校验', () => {
    expect(() => assertPerformanceChangeAcceptable([{ projectName: '甲', proofFiles: [file('proof')] }], null)).not.toThrow();
    rejected(() => assertPerformanceChangeAcceptable([{ projectName: '甲', proofFiles: [] }], null), /^业绩须包含证明材料$/);
  });
});

describe('existingFromSnapshot / loadExistingPerformances — 「存量」的两个来源', () => {
  it('原值快照（captureChangeOldValue 的形态）→ 提交时点的库内业绩；没有快照或坏快照 → null', () => {
    const snapshot = JSON.stringify([
      { projectName: '存量甲', clientName: '', contractAmount: '', signDate: '', description: '', proofFiles: [] },
      { projectName: '存量乙' },
    ]);
    expect(existingFromSnapshot(snapshot)).toEqual({ names: new Set(['存量甲', '存量乙']), count: 2 });
    expect(existingFromSnapshot(null)).toBeNull();
    expect(existingFromSnapshot('not-json')).toBeNull();
    expect(existingFromSnapshot('{}')).toBeNull();
  });

  it('提交时点查库：只取自报业绩行', async () => {
    const findMany = jest.fn().mockResolvedValue([{ projectName: '存量甲' }]);
    const out = await loadExistingPerformances({ supplierPerformance: { findMany } } as any, 's1');
    expect(out).toEqual({ names: new Set(['存量甲']), count: 1 });
    expect(findMany).toHaveBeenCalledWith({ where: { supplierId: 's1', recordType: 'performance' }, select: { projectName: true } });
  });
});
