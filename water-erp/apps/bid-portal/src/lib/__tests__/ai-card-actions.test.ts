import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import）
import { aiCardActions, STUCK_MS } from "../ai-card-actions.ts";

// 评标管理的「AI 辅助评标」进度卡出哪些按钮（2026-12-03 抽成纯函数；此前写死在组件里，只能靠读源码守）。
// 报告没生成（收尾时报告出错）之后新增「重新生成报告」：报告失败是唯一的异常时，它替掉红字「重新分析」；
// 同时有失败或卡住的家、或别的异常时，照旧走红字「重新分析」与「重试所选」——那两条路会顺带重写报告。

const NOW = Date.parse("2026-12-03T12:00:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const bidder = (id: string, status: string, updatedMinAgo = 1) => ({ id, status, updatedAt: ago(updatedMinAgo) });
const done = (id: string) => bidder(id, "COMPLETED");
const clean = {
  hasAnomaly: false, failedNames: [], stuckNames: [], taskFailed: false, allPending: false, workerIdle: false,
  reportFailed: false, reportFailureReason: null,
};
const reportFailed = { ...clean, hasAnomaly: true, reportFailed: true, reportFailureReason: "分析报告生成未完成：系统出错，请稍后重试；持续失败请联系系统维护人员" };
const scene = (over: Record<string, unknown> = {}) => ({
  stage: "EVALUATING",
  taskStatus: "COMPLETED_WITH_ERRORS",
  bidders: [done("a"), done("b")],
  anomaly: reportFailed,
  zeroStalled: false,
  ...over,
});
const NONE = { showRetry: false, showRerun: false, showQuietRerun: false, showRegenerateReport: false };
const only = (actions: object, ...keys: Array<keyof typeof NONE>) => {
  const flags = actions as Record<string, unknown>;
  for (const key of Object.keys(NONE) as Array<keyof typeof NONE>) {
    assert.equal(flags[key], keys.includes(key), `${keys.join("+") || "（全不出）"}：${key}`);
  }
};

test("卡住阈值与后端同口径：30 分钟", () => {
  assert.equal(STUCK_MS, 30 * 60 * 1000);
});

test("只有报告没生成：红字「重新分析」换成「重新生成报告」；蓝字「重新分析」保留作全量入口；没有「重试所选」", () => {
  const actions = aiCardActions(scene(), NOW);
  only(actions, "showRegenerateReport", "showQuietRerun");
  assert.deepEqual(actions.retryable, []);
});

test("报告没生成 + 失败家：混合情形不变——出红字「重新分析」与「重试所选」，不出「重新生成报告」、不出蓝字", () => {
  const actions = aiCardActions(scene({ bidders: [done("a"), done("b"), bidder("c", "FAILED")] }), NOW);
  only(actions, "showRetry", "showRerun");
  assert.deepEqual(actions.retryable.map((b) => b.id), ["c"]);
});

test("报告没生成 + 卡住家：同失败家；卡住与否按 30 分钟阈值（刚满 30 分钟不算、超过才算，与后端同向）", () => {
  const boundary = aiCardActions(scene({ bidders: [done("a"), done("b"), bidder("c", "SCORING", 30)] }), NOW);
  only(boundary, "showRegenerateReport", "showQuietRerun");

  const stuck = aiCardActions(scene({ bidders: [done("a"), done("b"), bidder("c", "SCORING", 31)] }), NOW);
  only(stuck, "showRetry", "showRerun");
  assert.deepEqual(stuck.retryable.map((b) => b.id), ["c"]);
});

test("卡住家包括排队中停摆的（PENDING 超过阈值）——与后端可重试的口径一致", () => {
  const actions = aiCardActions(scene({ bidders: [done("a"), done("b"), bidder("c", "PENDING", 45)] }), NOW);
  only(actions, "showRetry", "showRerun");
});

test("两边的说法不一致时不算「只有报告没生成」：后端名单里有失败或卡住的家，卡片这边却算不出可重试的——出红字「重新分析」，不出蓝字与「重新生成报告」", () => {
  for (const anomaly of [
    { ...reportFailed, failedNames: ["丙公司"] },
    { ...reportFailed, stuckNames: ["丙公司"] },
  ]) {
    const actions = aiCardActions(scene({ anomaly }), NOW);
    only(actions, "showRerun");
    assert.deepEqual(actions.retryable, []);
  }
});

test("早就分析完的家（完成时间超过卡住阈值）不算可重试——只有报告没生成时照常出「重新生成报告」", () => {
  const actions = aiCardActions(scene({ bidders: [bidder("a", "COMPLETED", 600), bidder("b", "COMPLETED", 90)] }), NOW);
  only(actions, "showRegenerateReport", "showQuietRerun");
  assert.deepEqual(actions.retryable, []);
});

test("报告没生成 + 别的异常（任务失败、全部等待、无人消费、0 家停摆）：不出「重新生成报告」，出红字「重新分析」", () => {
  for (const over of [
    { anomaly: { ...reportFailed, taskFailed: true } },
    { anomaly: { ...reportFailed, allPending: true } },
    { anomaly: { ...reportFailed, workerIdle: true } },
    { zeroStalled: true },
  ]) {
    only(aiCardActions(scene(over), NOW), "showRerun");
  }
});

test("报告正常、任务干净完成：只出蓝字「重新分析」（完成态的静默入口）", () => {
  only(aiCardActions(scene({ taskStatus: "COMPLETED", anomaly: clean }), NOW), "showQuietRerun");
});

test("报告正常、有失败家：红字「重新分析」+「重试所选」，不出蓝字（与改造前一致）", () => {
  const actions = aiCardActions(
    scene({ bidders: [done("a"), done("b"), bidder("c", "FAILED")], anomaly: { ...clean, hasAnomaly: true, failedNames: ["丙公司"] } }),
    NOW,
  );
  only(actions, "showRetry", "showRerun");
});

test("非评标阶段（归档、流标后的回看）：全都不出", () => {
  for (const stage of ["ARCHIVED", "ABORTED", "OPENING", "DOWNLOAD", "SUBMIT"]) {
    only(aiCardActions(scene({ stage }), NOW));
    only(aiCardActions(scene({ stage, bidders: [done("a"), bidder("b", "FAILED")] }), NOW));
  }
});

test("其余异常入口照旧：任务失败 / 无人消费 / 全部等待 / 卡住家 / 0 家停摆 → 红字「重新分析」", () => {
  only(aiCardActions(scene({ taskStatus: "FAILED", anomaly: { ...clean, hasAnomaly: true, taskFailed: true } }), NOW), "showRerun");
  only(aiCardActions(scene({ taskStatus: "ANALYZING", anomaly: { ...clean, hasAnomaly: true, workerIdle: true } }), NOW), "showRerun");
  only(aiCardActions(scene({ taskStatus: "PENDING", anomaly: { ...clean, hasAnomaly: true, allPending: true } }), NOW), "showRerun");
  only(aiCardActions(scene({ taskStatus: "ANALYZING", bidders: [], anomaly: clean, zeroStalled: true }), NOW), "showRerun");
});

test("旧版接口不返回 reportFailed / workerIdle：当作没有，按其余异常判", () => {
  const legacyAnomaly = { hasAnomaly: false, failedNames: [], stuckNames: [], taskFailed: false, allPending: false };
  only(aiCardActions(scene({ taskStatus: "COMPLETED", anomaly: legacyAnomaly }), NOW), "showQuietRerun");
});
