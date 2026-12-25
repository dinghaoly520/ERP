import {
  PERFORMANCE_NODES_MAX,
  coercePerformanceNodes,
  parseContractVerifyRecord,
  type ContractPerformanceProposal,
} from './contract-verify.util';

/**
 * 合同校验顺带的履约节点拆分提案（spec docs/superpowers/specs/2026-12-25-contract-performance-design.md
 * §AI 判定）：模型输出的收敛——相对期限以合同签订时间为锚换算、锚不明不编造、拆不出按 none/failed 降级。
 * 纯函数测试，不打桩模型；日期运算与宿主时区无关（TZ=UTC / Asia/Shanghai 下结果一致）。
 */

describe('coercePerformanceNodes 换算', () => {
  it('相对期限「合同签订后 N 天」以签订时间为锚换算成绝对日期', () => {
    expect(
      coercePerformanceNodes(
        [{ type: 'delivery', title: '合同签订后30日内交付全部货物', dueInDays: 30, evidence: '卖方应于合同签订后30日内交付全部货物' }],
        '2026-12-01',
      ),
    ).toEqual({
      nodes: [
        {
          type: 'delivery',
          title: '合同签订后30日内交付全部货物',
          dueDate: '2026-12-31',
          anchorKnown: true,
          evidence: '卖方应于合同签订后30日内交付全部货物',
        },
      ],
      split: 'ok',
    });
  });

  it('跨月、跨年、闰年都按日历走；0 天即当天', () => {
    expect(coercePerformanceNodes([{ title: 'a', dueInDays: 30 }], '2026-12-20').nodes[0].dueDate).toBe('2027-01-19');
    expect(coercePerformanceNodes([{ title: 'a', dueInDays: 1 }], '2028-02-28').nodes[0].dueDate).toBe('2028-02-29');
    expect(coercePerformanceNodes([{ title: 'a', dueInDays: 2 }], '2028-02-28').nodes[0].dueDate).toBe('2028-03-01');
    expect(coercePerformanceNodes([{ title: 'a', dueInDays: 2 }], '2026-02-28').nodes[0].dueDate).toBe('2026-03-02');
    expect(coercePerformanceNodes([{ title: 'a', dueInDays: 0 }], '2026-12-01').nodes[0].dueDate).toBe('2026-12-01');
  });

  it('模型直接给了绝对日期的：归一为 YYYY-MM-DD 直接用，不再按天数算；不是真实日历日的回 null', () => {
    expect(coercePerformanceNodes([{ title: 'a', dueDate: '2026年12月31日', dueInDays: 30 }], '2026-12-01').nodes[0]).toMatchObject({
      dueDate: '2026-12-31',
      anchorKnown: true,
    });
    expect(coercePerformanceNodes([{ title: 'a', dueDate: '验收合格后' }], '2026-12-01').nodes[0]).toMatchObject({ dueDate: null, anchorKnown: false });
    expect(coercePerformanceNodes([{ title: 'a', dueDate: '2026-02-30' }], '2026-12-01').nodes[0].dueDate).toBeNull();
  });

  it('锚不明条目（「验收合格后12个月」）：没有日期、anchorKnown=false 交人工补', () => {
    expect(coercePerformanceNodes([{ title: '验收合格后12个月内免费维保', dueInDays: null, anchor: '验收合格' }], '2026-12-01')).toEqual({
      nodes: [{ type: 'milestone', title: '验收合格后12个月内免费维保', dueDate: null, anchorKnown: false, evidence: '' }],
      split: 'ok',
    });
  });

  it('模型明说锚不明（anchorKnown:false）的，即使带了天数也不拿签订时间去算——无锚不编造', () => {
    expect(coercePerformanceNodes([{ title: '到货后30日内安装调试', dueInDays: 30, anchorKnown: false }], '2026-12-01').nodes[0]).toMatchObject({
      dueDate: null,
      anchorKnown: false,
    });
  });

  it('签订时间为 null 时条目带天数也算不出来：dueDate null、anchorKnown=false', () => {
    expect(coercePerformanceNodes([{ type: 'delivery', title: '合同签订后30日内交付全部货物', dueInDays: 30 }], null)).toEqual({
      nodes: [{ type: 'delivery', title: '合同签订后30日内交付全部货物', dueDate: null, anchorKnown: false, evidence: '' }],
      split: 'ok',
    });
    // 签订时间不是真实日历日同样当没有锚
    expect(coercePerformanceNodes([{ title: 'a', dueInDays: 30 }], '2026-02-30').nodes[0].dueDate).toBeNull();
    expect(coercePerformanceNodes([{ title: 'a', dueInDays: 30 }], '').nodes[0].dueDate).toBeNull();
  });

  it('无期限的节点（模型明说 anchorKnown:true、没给期限）：日期为空，不算「待补」', () => {
    expect(coercePerformanceNodes([{ title: '免费培训一次', anchorKnown: true }], '2026-12-01').nodes[0]).toMatchObject({ dueDate: null, anchorKnown: true });
  });

  it('天数不是非负有限数（负数、NaN、带字的串、超十年）不换算；数字串按数字认', () => {
    for (const bad of [-1, Number.NaN, '30日', 99999, {}]) {
      expect(coercePerformanceNodes([{ title: 'a', dueInDays: bad }], '2026-12-01').nodes[0].dueDate).toBeNull();
    }
    expect(coercePerformanceNodes([{ title: 'a', dueInDays: '30' }], '2026-12-01').nodes[0].dueDate).toBe('2026-12-31');
    expect(coercePerformanceNodes([{ title: 'a', dueInDays: 30.9 }], '2026-12-01').nodes[0].dueDate).toBe('2026-12-31');
  });
});

describe('coercePerformanceNodes 降级', () => {
  it('非数组 / 空数组 → none（无履约内容）', () => {
    for (const raw of [undefined, null, 'x', 42, { foo: 1 }, [], { nodes: [] }]) {
      expect(coercePerformanceNodes(raw, '2026-12-01')).toEqual({ nodes: [], split: 'none' });
    }
  });

  it('数组但全条目解析失败（没有可核对的内容）→ failed', () => {
    for (const raw of [[{}], ['x'], [null], [{ title: '   ' }], [[]]]) {
      expect(coercePerformanceNodes(raw, '2026-12-01')).toEqual({ nodes: [], split: 'failed' });
    }
  });

  it('部分条目失败：能解析的留下，仍为 ok', () => {
    expect(coercePerformanceNodes([{ title: '预付款 30%', type: 'payment' }, { nope: 1 }], null)).toEqual({
      nodes: [{ type: 'payment', title: '预付款 30%', dueDate: null, anchorKnown: false, evidence: '' }],
      split: 'ok',
    });
  });

  it('模型按提示词回 {"nodes":[…]} 的包装形态也认', () => {
    expect(coercePerformanceNodes({ nodes: [{ title: 'a' }] }, null)).toEqual({
      nodes: [{ type: 'milestone', title: 'a', dueDate: null, anchorKnown: false, evidence: '' }],
      split: 'ok',
    });
  });
});

describe('coercePerformanceNodes 条目归一', () => {
  it('type 归类：交付/delivery→delivery，付款/payment→payment，验收/acceptance→acceptance，其余（含缺失）→milestone；大小写与首尾空白不影响', () => {
    const types = ['交付', 'delivery', ' Delivery ', '付款', 'payment', '验收', 'acceptance', '质保', 'insurance', undefined, 1];
    expect(coercePerformanceNodes(types.map((type) => ({ title: 'x', type })), null).nodes.map((n) => n.type)).toEqual([
      'delivery',
      'delivery',
      'delivery',
      'payment',
      'payment',
      'acceptance',
      'acceptance',
      'milestone',
      'milestone',
      'milestone',
      'milestone',
    ]);
  });

  it('title 去空白截 120 字、evidence 截 80 字；缺 evidence 回空串', () => {
    const [n] = coercePerformanceNodes([{ title: `  ${'履'.repeat(200)}  `, evidence: '据'.repeat(100) }], null).nodes;
    expect(n.title).toHaveLength(120);
    expect(n.title.startsWith('履')).toBe(true);
    expect(n.evidence).toHaveLength(80);
    expect(coercePerformanceNodes([{ title: 'a' }], null).nodes[0].evidence).toBe('');
  });

  it('条数上限：超出的截掉，仍为 ok', () => {
    const r = coercePerformanceNodes(
      Array.from({ length: PERFORMANCE_NODES_MAX + 50 }, (_, i) => ({ title: `节点${i}` })),
      null,
    );
    expect(r.nodes).toHaveLength(PERFORMANCE_NODES_MAX);
    expect(r.split).toBe('ok');
  });
});

describe('parseContractVerifyRecord 履约两键兜底', () => {
  it('旧结论（没有这两键）：performanceNodes 回 []、performanceSplit 回 none，其余字段原样', () => {
    expect(parseContractVerifyRecord(JSON.stringify({ status: 'confirmed', round: 2, result: null }))).toMatchObject({
      status: 'confirmed',
      round: 2,
      performanceNodes: [],
      performanceSplit: 'none',
    });
  });

  it('新结论原样保留；形状不对的值（不是数组、不在三态里）按缺省', () => {
    const nodes: ContractPerformanceProposal[] = [
      { type: 'payment', title: '预付款 30%', dueDate: null, anchorKnown: false, evidence: '' },
    ];
    expect(
      parseContractVerifyRecord(JSON.stringify({ status: 'verified-pass', round: 1, performanceNodes: nodes, performanceSplit: 'ok' })),
    ).toMatchObject({ performanceNodes: nodes, performanceSplit: 'ok' });
    expect(
      parseContractVerifyRecord(JSON.stringify({ status: 'verified-pass', round: 1, performanceNodes: 'x', performanceSplit: 'oops' })),
    ).toMatchObject({ performanceNodes: [], performanceSplit: 'none' });
    expect(parseContractVerifyRecord(JSON.stringify({ status: 'verified-fail', round: 1, performanceSplit: 'failed' }))).toMatchObject({
      performanceNodes: [],
      performanceSplit: 'failed',
    });
  });
});
