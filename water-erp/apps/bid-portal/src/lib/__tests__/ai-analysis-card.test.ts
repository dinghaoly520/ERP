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

// ── 按钮颜色（2026-12-03 用户提出：进度卡上的三个按钮是同一个颜色）──
// 卡内按钮用的紧凑按钮类 .neu-btn-xs 是样式表里手写的类，不在类层里；类名里写的文字颜色工具类
// （text-[var(--danger)]、text-[oklch(…)]）在工具类层——层外的规则恒压过层内的。所以此前写的
// 「红字 / 蓝字」在页面上并不成立：按钮全是按钮类自带的灰色。颜色改走按钮类自带的变体类
// （红 is-danger、蓝 is-info）。这里守两件事：该红的是红、该蓝的是蓝；不再写压不住的颜色工具类。
const css = read("../../app/globals.css");
/** 写在按钮类名里压不过按钮类自带颜色的那些工具类（文字颜色、深色实心底、白字） */
const INERT_COLOUR_UTIL =
  /\b(?:text|bg)-\[(?:var\(--(?:danger|accent[\w-]*|success|warning)\)|oklch\()[^\]]*\]|\btext-white\b/;
const hasVariant = (cls: string, variant: "is-danger" | "is-info") =>
  cls.split(/\s+/).includes(variant);
/** 从某个位置起的那个按钮：类名与按钮里的文字 */
const buttonAt = (open: number): { cls: string; text: string } => {
  assert.ok(open >= 0, "应有这个按钮");
  const close = card.indexOf("</button>", open);
  assert.ok(close > open, "按钮应有结束标记");
  const body = card.slice(open, close);
  const cls = body.match(/\bclassName="([^"]*)"/)?.[1];
  assert.ok(cls, "按钮的类名应是写死的字符串");
  const text = body
    .replace(/<[^>]+>/g, "")
    .replace(/\{[^}]*\}/g, "")
    .replace(/\s+/g, "");
  return { cls, text };
};
/** 某个开关之后紧跟的那个按钮 */
const buttonAfter = (marker: string) => buttonAt(card.indexOf("<button", card.indexOf(marker)));

test("按钮颜色：只有报告没生成时的「重新生成报告」、异常时的「重新分析」是红色", () => {
  for (const [name, marker] of [
    ["重新生成报告", "{showRegenerateReport && ("],
    ["重新分析", "{showRerun && ("],
  ] as const) {
    const { cls, text } = buttonAfter(marker);
    assert.ok(text.includes(name), `这个按钮应是「${name}」，实际「${text}」`);
    assert.ok(hasVariant(cls, "is-danger"), `「${name}」应是红色变体，实际类名 ${cls}`);
  }
});

test("按钮颜色：「重试所选」与两个次级「重新分析」（完成态、没有分析任务时的补建入口）是蓝色", () => {
  for (const [name, marker] of [
    ["重试所选", "{showRetry && ("],
    ["重新分析", "{showQuietRerun && ("],
    ["重新分析", "{stage === 'EVALUATING' && ("],
  ] as const) {
    const { cls, text } = buttonAfter(marker);
    assert.ok(text.includes(name), `这个按钮应是「${name}」，实际「${text}」`);
    assert.ok(hasVariant(cls, "is-info"), `「${name}」应是蓝色变体，实际类名 ${cls}`);
  }
});

test("二次确认弹窗：「确认重新分析」是红色，「取消」保持默认色——两个按钮不再长得一样", () => {
  const confirm = buttonAt(card.lastIndexOf("<button", card.indexOf("确认重新分析</button>")));
  assert.ok(hasVariant(confirm.cls, "is-danger"), `「确认重新分析」应是红色变体，实际类名 ${confirm.cls}`);
  const cancel = buttonAt(card.lastIndexOf("<button", card.indexOf(">取消</button>")));
  assert.equal(cancel.cls, "neu-btn-xs text-[12px]");
});

test("卡里的按钮都不再写压不住的颜色工具类（文字颜色、深色实心底、白字）", () => {
  const classes = [...card.matchAll(/<button\b[\s\S]*?className="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(classes.length >= 7, `应数到卡里的全部按钮，实际 ${classes.length} 个`);
  for (const cls of classes) assert.doesNotMatch(cls, INERT_COLOUR_UTIL, `按钮类名「${cls}」`);
});

test("样式表前提：紧凑按钮类自带灰色；红、蓝变体类各带自己的颜色，排在悬浮规则之后、悬浮不改色", () => {
  const at = (selector: string) => {
    const i = css.indexOf(`\n${selector} {`);
    assert.ok(i >= 0, `样式表应有「${selector}」`);
    return i;
  };
  const body = (i: number) => css.slice(i, css.indexOf("}", i));
  const base = at(".neu-btn-xs");
  const hover = at(".neu-btn-xs:hover");
  const danger = at(".neu-btn-xs.is-danger");
  const dangerHover = at(".neu-btn-xs.is-danger:hover");
  const info = at(".neu-btn-xs.is-info");
  const infoHover = at(".neu-btn-xs.is-info:hover");
  // 按钮类自带文字颜色（所以类名里的文字颜色工具类不起作用）
  assert.match(body(base), /color:\s*var\(--muted-foreground\)/);
  // 悬浮规则与变体类权重相同、都改颜色——变体类排在后面才稳：鼠标移上去红色还是红色
  assert.ok(base < hover && hover < danger && danger < dangerHover && dangerHover < info && info < infoHover, "规则顺序应为：基类 → 悬浮 → 红变体 → 红悬浮 → 蓝变体 → 蓝悬浮");
  assert.match(body(danger), /color:\s*var\(--danger\)/);
  assert.match(body(info), /color:\s*var\(--accent-strong\)/);
  assert.doesNotMatch(body(dangerHover), /color:/);
  assert.doesNotMatch(body(infoHover), /color:/);
});
