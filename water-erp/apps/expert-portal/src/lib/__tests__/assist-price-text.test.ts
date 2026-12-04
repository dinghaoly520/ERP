import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PRICE_ANALYSIS_LABEL } from "@water-erp/shared";
import { assistItemLines } from "../assist-price-text.ts";

// 辅助评标「客观·公式」卡里价格评分项下面几行字（2026-12-02 用户裁定；2026-12-03 用户同意最低价类办法也不显示）。
// 价格分是程序按评标办法算的，模型对报价另写的那段话与算出来的分数没有对应关系：
// 配了价格公式、或没配公式但办法是最低价类时，不显示模型写的那几行，只留计算依据；
// 其余口径（估算、没有依据的旧结果）照常显示，但标明「报价分析（仅供参考）」。
// 哪些是模型写的由共享包的 priceItemText 判定，这里守的是专家门户这一侧的出字与接线。

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const bars = read("../../components/evaluate/assist/charts/score-breakdown-bars.tsx");
const scoring = read("../../components/evaluate/assist/scoring-layer.tsx");
const count = (source: string, fragment: string) => source.split(fragment).length - 1;

const MODEL_REASON = "本JSON按20分制模拟价格合理性评价";
const MODEL_EVIDENCE = "策略：合理报价（置信度 0.72）；偏离 -0.71%；基准价 154";
const priceAnalysis = { analysis: MODEL_REASON, deviation: "-0.71%" };
const formula = { kind: "project_formula", label: "最低评标价法", source: "项目配置的价格公式", note: "有效报价 3 家" };

test("配了公式：只出计算依据，模型写的理由与证据都不出", () => {
  assert.deepEqual(assistItemLines({ reason: MODEL_REASON, evidence: MODEL_EVIDENCE, priceAnalysis, priceBasis: formula }), {
    basis: "计算依据：最低评标价法（项目配置的价格公式）——有效报价 3 家",
    reason: null,
    evidence: null,
  });
});

test("没配公式、办法是最低价类：同样只出计算依据（来源写实际那一个），模型写的理由与证据都不出", () => {
  for (const source of ["项目的评标办法", "采购文件载明的评标办法"]) {
    const priceBasis = { ...formula, kind: "lowest_price_rule", source };
    assert.deepEqual(assistItemLines({ reason: MODEL_REASON, evidence: MODEL_EVIDENCE, priceAnalysis, priceBasis }), {
      basis: `计算依据：最低评标价法（${source}）——有效报价 3 家`,
      reason: null,
      evidence: null,
    }, source);
  }
});

test("其余口径（估算、没有依据的旧结果）：模型写的照常出，理由前面标明「报价分析（仅供参考）」，证据不带「证据」", () => {
  for (const priceBasis of [{ ...formula, kind: "mean_deviation" }, undefined]) {
    assert.deepEqual(assistItemLines({ reason: MODEL_REASON, evidence: MODEL_EVIDENCE, priceAnalysis, priceBasis }), {
      basis: priceBasis ? "计算依据：最低评标价法（项目配置的价格公式）——有效报价 3 家" : null,
      reason: `${PRICE_ANALYSIS_LABEL}：${MODEL_REASON}`,
      evidence: MODEL_EVIDENCE,
    });
  }
  assert.equal(PRICE_ANALYSIS_LABEL, "报价分析（仅供参考）");
});

test("程序写的理由（未计价格分）与普通评分项：与原来一样", () => {
  const notCounted = "开标记录里没有这家可识别的报价，未计价格分";
  assert.deepEqual(assistItemLines({ reason: notCounted, evidence: "", priceBasis: { ...formula, note: notCounted } }), {
    basis: `计算依据：最低评标价法（项目配置的价格公式）——${notCounted}`,
    reason: notCounted,
    evidence: null,
  });
  assert.deepEqual(assistItemLines({ reason: "工期满足要求", evidence: "响应函第 3 页" }), {
    basis: null,
    reason: "工期满足要求",
    evidence: "证据：响应函第 3 页",
  });
});

test("理由是程序写的、证据是模型写的：证据照旧带「证据」标题（与改造前一样），不接成裸的一行", () => {
  for (const priceBasis of [{ ...formula, kind: "mean_deviation" }, undefined]) {
    const lines = assistItemLines({ reason: "报价一致性冲突，该项 0 分", evidence: MODEL_EVIDENCE, priceAnalysis, priceBasis });
    assert.equal(lines.reason, "报价一致性冲突，该项 0 分");
    assert.equal(lines.evidence, `证据：${MODEL_EVIDENCE}`);
  }
  // 配了公式：模型写的那一行不显示，只剩程序结论
  assert.deepEqual(assistItemLines({ reason: "报价一致性冲突，该项 0 分", evidence: MODEL_EVIDENCE, priceAnalysis, priceBasis: formula }), {
    basis: "计算依据：最低评标价法（项目配置的价格公式）——有效报价 3 家",
    reason: "报价一致性冲突，该项 0 分",
    evidence: null,
  });
});

test("接线：评分条的三行字都取自这一个函数，不再自己拼「计算依据」「证据」", () => {
  assert.equal(count(bars, "assistItemLines("), 1);
  assert.equal(count(bars, "assistItemLines({ reason: comment, evidence, priceBasis, priceAnalysis })"), 1);
  // 三行字渲染的都是它的返回值（不是原始的 comment / evidence / priceBasis）——各恰好一处
  for (const rendered of ["{lines.basis && (", ">{lines.reason}<", ">{lines.evidence}<"]) {
    assert.equal(count(bars, rendered), 1, `「${rendered}」应恰好出现一处`);
  }
  assert.doesNotMatch(bars, /证据：\{evidence\}/);
  assert.doesNotMatch(bars, /计算依据：\{priceBasis\.label\}/);
  assert.doesNotMatch(bars, /\{comment && \(/);
});

test("接线：两处渲染评分条的地方都把结构化报价分析一起传进去（没有它认不出模型写的字）", () => {
  assert.equal(count(bars, "priceAnalysis={item.priceAnalysis}"), 2);
  assert.equal(count(bars, "priceBasis={item.priceBasis}"), 2);
});

test("接线：价格项照旧在「客观·公式」卡里出（平铺）", () => {
  assert.equal(count(scoring, "<ScoreBreakdownBars scoreItems={price} flat reasonLines={2} />"), 1);
});
