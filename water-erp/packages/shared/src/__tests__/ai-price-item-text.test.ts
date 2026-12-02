import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AiScoreItem } from '../types';
import { PRICE_ANALYSIS_LABEL, priceItemText } from '../ai-price-item-text';

// AI 辅助评标「价格评分项」下面几行字怎么出：报告文档（接口）与专家门户共用这一份。
// 2026-12-02 用户裁定：配了价格公式时不显示模型写的价格文字；其余情形照常显示，但标成「报价分析（仅供参考）」。
// 价格分是程序按评标办法算的，模型对报价另写的那段话和算出来的分数没有对应关系。

const MODEL_TEXT = '本JSON按用户指定20分制进行模拟价格合理性评价。';
const MODEL_EVIDENCE = '策略：合理报价（置信度 0.72）；偏离 -0.71%；基准价 153.99';
const MODEL_ANALYSIS = {
  analysis: MODEL_TEXT,
  deviation: '-0.71%',
  riskWarning: '报价贴近限价',
  strategyAssessment: { type: '合理报价', confidence: 0.72 },
};
const NOT_COUNTED = '开标记录里没有这家可识别的报价，未计价格分';
const basis = (kind: string, extra: Record<string, string> = {}) => ({
  kind,
  label: kind === 'mean_deviation' ? '报价偏离平均价估算' : '最低评标价法',
  source: '来源',
  note: '有效报价 3 家',
  ...extra,
});
/** 分析进程写出来的样子：模型写的理由、模型写的那一行策略、结构化报价分析，按口径带依据 */
const modelItem = (kind?: string) => ({
  reason: MODEL_TEXT,
  evidence: MODEL_EVIDENCE,
  priceAnalysis: MODEL_ANALYSIS,
  ...(kind ? { priceBasis: basis(kind) } : {}),
});

test('配了公式（依据是项目配置的价格公式）：模型写的都不显示，只留计算依据', () => {
  assert.deepEqual(priceItemText(modelItem('project_formula')), {
    basisLine: '计算依据：最低评标价法（来源）——有效报价 3 家',
    reason: null,
    evidence: null,
    showModelAnalysis: false,
  });
});

test('没配公式、按评标办法或采购文件推定的最低价办法：模型写的照常显示，标成「报价分析（仅供参考）」', () => {
  assert.deepEqual(priceItemText(modelItem('lowest_price_rule')), {
    basisLine: '计算依据：最低评标价法（来源）——有效报价 3 家',
    reason: { kind: 'analysis', text: MODEL_TEXT },
    evidence: { caption: false, text: MODEL_EVIDENCE },
    showModelAnalysis: true,
  });
});

test('估算口径（报价偏离平均价）：同样标成「报价分析（仅供参考）」', () => {
  assert.deepEqual(priceItemText(modelItem('mean_deviation')), {
    basisLine: '计算依据：报价偏离平均价估算（来源）——有效报价 3 家',
    reason: { kind: 'analysis', text: MODEL_TEXT },
    evidence: { caption: false, text: MODEL_EVIDENCE },
    showModelAnalysis: true,
  });
});

test('旧结果没有依据：不看口径，照常显示并标明；没有计算依据那一行', () => {
  assert.deepEqual(priceItemText(modelItem()), {
    basisLine: null,
    reason: { kind: 'analysis', text: MODEL_TEXT },
    evidence: { caption: false, text: MODEL_EVIDENCE },
    showModelAnalysis: true,
  });
});

test('程序写的理由不受影响：未计价格分照旧当「理由」出，没有证据、没有模型分析', () => {
  assert.deepEqual(
    priceItemText({ reason: NOT_COUNTED, evidence: '', priceAnalysis: undefined, priceBasis: basis('project_formula', { note: NOT_COUNTED }) }),
    {
      basisLine: `计算依据：最低评标价法（来源）——${NOT_COUNTED}`,
      reason: { kind: 'reason', text: NOT_COUNTED },
      evidence: null,
      showModelAnalysis: false,
    },
  );
});

test('程序写的理由 + 模型只给了结构化分析、没写正文：理由还是「理由」；配了公式时模型写的那一行证据不显示', () => {
  const programReason = '价格分按最低评标价法计算：有效报价 3 家';
  const item = { reason: programReason, evidence: MODEL_EVIDENCE, priceAnalysis: { deviation: '-0.71%' } };
  assert.deepEqual(priceItemText({ ...item, priceBasis: basis('project_formula') }), {
    basisLine: '计算依据：最低评标价法（来源）——有效报价 3 家',
    reason: { kind: 'reason', text: programReason },
    evidence: null,
    showModelAnalysis: false,
  });
  // 没配公式：模型写的那一行照常显示，但理由不是模型的分析正文，这一行没有标明过的那段可接——照旧带「证据」标题，
  // 与改造前逐字相同（不因出字规则改了样子）
  assert.deepEqual(priceItemText({ ...item, priceBasis: basis('mean_deviation') }), {
    basisLine: '计算依据：报价偏离平均价估算（来源）——有效报价 3 家',
    reason: { kind: 'reason', text: programReason },
    evidence: { caption: true, text: MODEL_EVIDENCE },
    showModelAnalysis: true,
  });
});

test('报价数据不足、报价一致性冲突这类程序结论：照旧出「理由」和带标题的「证据」', () => {
  assert.deepEqual(priceItemText({ reason: '报价数据不足，无法公式计算', evidence: '', priceBasis: null }), {
    basisLine: null,
    reason: { kind: 'reason', text: '报价数据不足，无法公式计算' },
    evidence: null,
    showModelAnalysis: false,
  });
  assert.deepEqual(priceItemText({ reason: '报价一致性冲突，该项 0 分', evidence: '公式计算（最低评标价法）' }), {
    basisLine: null,
    reason: { kind: 'reason', text: '报价一致性冲突，该项 0 分' },
    evidence: { caption: true, text: '公式计算（最低评标价法）' },
    showModelAnalysis: false,
  });
  // 存量结果里冲突项的实际形状（2026-12-02 之前冲突覆盖只改分数与理由，模型写的那一层原样留着、也没有计算依据）：
  // 理由是程序结论、证据是模型写的——显示与改造前逐字相同；新结果不再带模型那一层（分析进程已改）
  assert.deepEqual(priceItemText({ reason: '报价一致性冲突，该项 0 分', evidence: MODEL_EVIDENCE, priceAnalysis: MODEL_ANALYSIS }), {
    basisLine: null,
    reason: { kind: 'reason', text: '报价一致性冲突，该项 0 分' },
    evidence: { caption: true, text: MODEL_EVIDENCE },
    showModelAnalysis: true,
  });
});

test('非价格项（普通理由与证据）与原来一样：没有计算依据，理由是「理由」，证据带「证据」标题', () => {
  assert.deepEqual(priceItemText({ reason: '工期满足要求', evidence: '响应函第 3 页' }), {
    basisLine: null,
    reason: { kind: 'reason', text: '工期满足要求' },
    evidence: { caption: true, text: '响应函第 3 页' },
    showModelAnalysis: false,
  });
});

test('理由是空白、没有理由：不出理由那一行', () => {
  for (const reason of ['', '   ', null, undefined]) {
    assert.equal(priceItemText({ reason, priceBasis: basis('mean_deviation') }).reason, null);
  }
});

test('计算依据那一行：来源、备注缺哪个省哪个；没有依据名称（旧结果）整行不出', () => {
  assert.equal(priceItemText({ priceBasis: { kind: 'mean_deviation', label: '估算', note: '备注' } }).basisLine, '计算依据：估算——备注');
  assert.equal(priceItemText({ priceBasis: { kind: 'mean_deviation', label: '估算', source: '来源' } }).basisLine, '计算依据：估算（来源）');
  assert.equal(priceItemText({ priceBasis: { kind: 'mean_deviation', label: '估算' } }).basisLine, '计算依据：估算');
  assert.equal(priceItemText({ priceBasis: { kind: 'mean_deviation', note: '没有名称' } }).basisLine, null);
  assert.equal(priceItemText({}).basisLine, null);
});

test('接口原样返回的价格评分项（共享类型 AiScoreItem，带 priceBasis / priceAnalysis）可以直接交给它', () => {
  const item: AiScoreItem = {
    scoreItemId: 'si-1',
    category: 'PRICE',
    name: '价格评分',
    score: 20,
    maxScore: 20,
    reason: MODEL_TEXT,
    evidence: MODEL_EVIDENCE,
    priceBasis: { kind: 'project_formula', label: '最低评标价法', source: '来源', note: '有效报价 3 家' },
    priceAnalysis: MODEL_ANALYSIS,
  };
  assert.deepEqual(priceItemText(item), {
    basisLine: '计算依据：最低评标价法（来源）——有效报价 3 家',
    reason: null,
    evidence: null,
    showModelAnalysis: false,
  });
  assert.equal(priceItemText({ ...item, priceBasis: undefined }).reason?.kind, 'analysis');
  assert.equal(priceItemText({ ...item, priceAnalysis: null }).reason?.kind, 'reason');
});

test('标题常量就是用户裁定的那一句', () => {
  assert.equal(PRICE_ANALYSIS_LABEL, '报价分析（仅供参考）');
});
