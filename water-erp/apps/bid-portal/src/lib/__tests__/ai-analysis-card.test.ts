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

// 出哪些按钮（报告单独没生成 → 红字「重新生成报告」+ 蓝字「重新分析」；混合情形照旧）的规则在
// ai-card-actions.test.ts 里逐种情形守；这里只守接线：卡片的开关确实取自那份纯函数、按钮确实接到接口。
test("出哪些按钮只有一处规则：卡片的开关取自纯函数 aiCardActions，自己不再判", () => {
  const line = lineOf(card, "= aiCardActions(");
  for (const flag of ["retryable", "showRetry", "showRerun", "showQuietRerun", "showRegenerateReport"]) {
    assert.ok(line.includes(flag), `应从纯函数取 ${flag}`);
  }
  assert.doesNotMatch(card, /const (showRetry|showRerun|showQuietRerun|showRegenerateReport) = /);
  // 传给它的几样都来自进度快照（漏传一样，规则再对也判错）
  const call = card.slice(card.indexOf("aiCardActions("), card.indexOf("Date.now(),", card.indexOf("aiCardActions(")));
  for (const arg of ["stage,", "taskStatus: progress?.taskStatus,", "bidders: progress?.bidders", "anomaly: progress?.anomaly", "zeroStalled,"]) {
    assert.ok(call.includes(arg), `应传入 ${arg}`);
  }
});

test("卡住阈值与进行中状态集合只有纯函数模块一份（卡片从那里取，不另写一份）", () => {
  assert.match(lineOf(card, "from '@/lib/ai-card-actions'"), /STUCK_MS/);
  assert.doesNotMatch(card, /const STUCK_MS = /);
  assert.doesNotMatch(card, /const IN_PROGRESS_TASK_STATUSES/);
});

test("接口封装：重新生成报告 = POST /bid/projects/:id/regenerate-ai-report", () => {
  const start = api.indexOf("export function regenerateAiReport(projectId: string)");
  assert.ok(start >= 0, "应有 regenerateAiReport(projectId) 封装");
  const body = api.slice(start, api.indexOf("\n}", start));
  assert.match(body, /api\.post<[^\n]*`\/bid\/projects\/\$\{projectId\}\/regenerate-ai-report`/);
});

test("按钮：受 showRegenerateReport 控制、点它调 doRegenerateReport、忙时置灰转圈、沿用卡内紧凑按钮类；不写内联样式", () => {
  // 右侧按钮容器的开关里有它——漏掉的话，下面那块写得再对也渲染不出来
  assert.equal(
    lineOf(card, "showQuietRerun) && (").trim(),
    "{(showRetry || showRerun || showRegenerateReport || showQuietRerun) && (",
  );
  const gate = card.indexOf("{showRegenerateReport && (");
  assert.ok(gate >= 0, "应有 showRegenerateReport 控制的按钮块");
  assert.equal(lineOf(card, "{showRegenerateReport && (").trim(), "{showRegenerateReport && (");
  const open = card.indexOf("<button", gate);
  const close = card.indexOf("</button>", open);
  assert.ok(open > gate && close > open, "按钮应紧跟在开关之后");
  // 与红字「重新分析」平级：不嵌在它那一块里（只有报告没生成时红字不出，嵌进去就跟着不出）
  assert.ok(card.indexOf("{showRerun && (") > close, "「重新生成报告」应排在红字「重新分析」那一块之前、互不嵌套");
  assert.equal((card.match(/onClick=\{doRegenerateReport\}/g) ?? []).length, 1);
  const button = card.slice(open, close);
  assert.match(button, /onClick=\{doRegenerateReport\}/);
  assert.match(button, /disabled=\{busy !== null\}/);
  assert.match(button, /重新生成报告/);
  assert.match(button, /className="neu-btn-xs /);
  assert.match(button, /busy === 'regenerate' \? <Loader/);
  assert.doesNotMatch(button, /style=/);
});

test("点「重新生成报告」：等报告写完，成功提示、重拉进度并恢复轮询；失败只提示接口给的中文说明；不出二次确认（不动分析结果）", () => {
  const start = card.indexOf("const doRegenerateReport = async () => {");
  assert.ok(start >= 0, "应有 doRegenerateReport");
  const body = card.slice(start, card.indexOf("\n  };", start));
  assert.match(body, /setBusy\('regenerate'\)/);
  assert.match(body, /await regenerateAiReport\(projectId\)/);
  assert.match(body, /toast\.success\('分析报告已重新生成'\)/);
  assert.match(body, /await load\(\)/);
  assert.match(body, /setPollEpoch/);
  assert.match(body, /toast\.error\(userFacingMessage\(e, '重新生成失败'\)\)/);
  assert.match(body, /finally \{\s*setBusy\(null\);/);
  assert.doesNotMatch(body, /setRerunConfirm/);
  // 二次确认弹窗只有红字与蓝字两个「重新分析」入口会打开
  assert.equal((card.match(/setRerunConfirm\(true\)/g) ?? []).length, 2);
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
