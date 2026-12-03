import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// 评标管理的「AI 辅助评标进度」卡：报告没生成时要看得见、看得到原因（2026-12-02）。
// 收尾时报告出错，分析进程把原因落在任务行，进度聚合带出 anomaly.reportFailed / reportFailureReason；
// 此前分析进程只打一条告警，卡片照常显示「N/N 家 分析完成」，看不出报告没入库。
// 组件没有 DOM 测试环境，这里读源码守住接线行；真实页面另走浏览器走查。

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const card = read("../../components/workspace/ai-analysis-card.tsx");
const api = read("../api/bid.ts");
/** 含某片段的恰好一行（片段出现在多行或没有出现都算失败） */
const lineOf = (source: string, marker: string): string => {
  const lines = source.split("\n").filter((line) => line.includes(marker));
  assert.equal(lines.length, 1, `「${marker}」应恰好出现在一行，实际 ${lines.length} 行`);
  return lines[0];
};

test("接口类型：进度聚合的异常段带 reportFailed 与 reportFailureReason（旧版接口不返回时为空）", () => {
  assert.match(api, /reportFailed\?: boolean;/);
  assert.match(api, /reportFailureReason\?: string \| null;/);
});

test("报告没生成算异常：给「重新分析」入口", () => {
  assert.match(lineOf(card, "const showRerun = "), /anomaly\.reportFailed/);
});

test("状态文案：没有失败家、没有卡住家时，报告的原因顶替默认那一行「分析完成（部分失败）」", () => {
  const failedBranch = card.indexOf("anomaly.failedNames.length > 0 ? (");
  const stuckBranch = card.indexOf("anomaly.stuckNames.length > 0 ? (");
  const reportBranch = card.indexOf(": anomaly.reportFailed ? (");
  const defaultBranch = card.indexOf("TASK_STATUS_LABEL[taskStatus ?? '']");
  assert.ok(failedBranch > 0 && stuckBranch > failedBranch, "失败家、卡住家两个分支应还在，且失败家在前");
  assert.ok(reportBranch > stuckBranch && reportBranch < defaultBranch, "报告分支应排在卡住家之后、默认文案之前");
});

test("报告那一行显示的是任务行留下的原因；没有原因时兜底一句", () => {
  const line = lineOf(card, "const reportFailureText = ");
  assert.match(line, /anomaly\.reportFailureReason/);
  assert.match(line, /分析报告未生成/);
});

test("同时有失败家：失败家占第一行，报告的原因另起一行；并写明已完成的分析结果不受影响（页面上的一行，不是注释）", () => {
  assert.match(card, /anomaly\.failedNames\.length > 0 && reportFailureLine/);
  assert.match(lineOf(card, "已完成的分析结果不受影响"), /<div>已完成的分析结果不受影响<\/div>/);
  // 2026-12-03 用户提出：有失败家时「各投标单位的分析结果都不受影响」不准确——旧句子整份文件里不再出现，
  // 注释里也不留，免得日后照着抄回去
  assert.doesNotMatch(card, /各投标单位的分析结果不受影响/);
});
