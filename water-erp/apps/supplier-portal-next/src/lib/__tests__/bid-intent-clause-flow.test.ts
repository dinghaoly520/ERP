import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, afterEach, beforeEach } from "node:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { ApiError } from "../api";
import { bidApi, type QualificationClauseCheckResult } from "../api/bid";
import { CLAUSES_ENDPOINT_MISSING_STATUSES } from "../bid-intent-clauses";
import { BidIntentClauseStage, BidIntentDialog } from "../../components/bid-intent-dialog";
import { stripComments } from "./helpers/strip-comments";

/**
 * 拟参与两阶段确认的接线（2026-12-11 资格条款流）。弹窗带接口，用例里点不动，分三层守：
 *  - 接口封装按行为测：桩掉 fetch，看发出去的请求与接口层弹不弹全局提示；
 *  - 弹窗怎么流转读源码（先去注释，共用的那一份）：阶段一的文案与按钮没动、先读条款集再定走哪条路、
 *    检验失败一律降级、完成确认带勾选；
 *  - 阶段二的内容区按各状态渲染出来核对。
 * 纯判定另测（bid-intent-clauses.test.ts）；阶段一文案的逐字守卫在 bid-intent-cancel-wiring.test.ts。
 */

/* ── 接口封装 ─────────────────────────────────────────────────────────── */

const realFetch = globalThis.fetch;
const realWindow = (globalThis as { window?: unknown }).window;
const realToastError = toast.error;
const realToastWarning = toast.warning;
/** 接口层弹出的全局提示 */
const toasts: string[] = [];
/** 发出去的请求 */
const requests: Array<{ url: string; method: string | undefined; body: BodyInit | null | undefined }> = [];

beforeEach(() => {
  (globalThis as unknown as { window: unknown }).window = { sessionStorage: { getItem: () => null } };
  toasts.length = 0;
  requests.length = 0;
  toast.error = ((...args: unknown[]) => { toasts.push(`error:${String(args[0])}`); }) as typeof toast.error;
  toast.warning = ((...args: unknown[]) => { toasts.push(`warning:${String(args[0])}`); }) as typeof toast.warning;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  (globalThis as { window?: unknown }).window = realWindow;
  toast.error = realToastError;
  toast.warning = realToastWarning;
});

/** 桩掉 fetch：每个请求都记下来，再交给给定的应答 */
function stubFetch(respond: () => Response | Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method, body: init?.body });
    return respond();
  }) as typeof fetch;
}

/** 桩掉 fetch：按给定的状态码与内容应答（接口错误体 / 正常答复的形状） */
function stubRespond(status: number, body: unknown) {
  stubFetch(() => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
}

const CHECK_URL = "/api/supplier-portal/bid-projects/p1/qualification-clauses/check";

test("条款 AI 检验：传 silent 时，超频、服务端出错、断网、响应不成接口错误都不弹全局提示，错误照常抛给调用方", async () => {
  stubRespond(429, { statusCode: 429, code: "TOO_MANY_REQUESTS", error: "请求过于频繁" });
  await assert.rejects(bidApi.checkQualificationClauses("p1", { silent: true }));
  stubRespond(500, { statusCode: 500, code: "INTERNAL", error: "服务器错误" });
  await assert.rejects(bidApi.checkQualificationClauses("p1", { silent: true }));
  stubFetch(() => { throw new TypeError("fetch failed"); });
  await assert.rejects(
    bidApi.checkQualificationClauses("p1", { silent: true }),
    (e: unknown) => e instanceof ApiError && e.status === 0,
  );
  // 门户代理回源失败时回的那一页中文说明——不是接口错误体
  stubFetch(() =>
    new Response("<!doctype html><title>网关超时</title>", { status: 504, headers: { "Content-Type": "text/html" } }));
  await assert.rejects(
    bidApi.checkQualificationClauses("p1", { silent: true }),
    (e: unknown) => e instanceof ApiError && e.status === 504,
  );
  assert.deepEqual(toasts, [], "四种失败都不弹全局提示——由调用方按「自行逐条核对」处理");
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.url}`),
    Array.from({ length: 4 }, () => `POST ${CHECK_URL}`),
    "四次都打检验接口",
  );
});

test("条款 AI 检验：不传 silent 的调用照旧由接口层弹提示（静默是这个调用方自己要的）", async () => {
  stubRespond(500, { statusCode: 500, code: "INTERNAL", error: "服务器错误" });
  await assert.rejects(bidApi.checkQualificationClauses("p1"));
  assert.deepEqual(toasts, ["error:服务器错误，请稍后重试"]);
});

test("条款 AI 检验：模型不可用回 200 + degraded，原样交给调用方", async () => {
  const degraded: QualificationClauseCheckResult = { degraded: true, reason: "AI 检验暂不可用，请自行逐条核对" };
  stubRespond(200, degraded);
  assert.deepEqual(await bidApi.checkQualificationClauses("p1", { silent: true }), degraded);
  assert.deepEqual(toasts, []);
});

test("读条款集：接口没有这一项（404 / 405）而调用方声明了这两类不提示——不弹，错误照常抛，由它按没带条款走", async () => {
  for (const status of CLAUSES_ENDPOINT_MISSING_STATUSES) {
    stubRespond(status, { statusCode: status, message: `Cannot GET /api/supplier-portal/bid-projects/p1/qualification-clauses`, error: "Not Found" });
    await assert.rejects(
      bidApi.getQualificationClauses("p1", { silentStatuses: CLAUSES_ENDPOINT_MISSING_STATUSES }),
      (e: unknown) => e instanceof ApiError && e.status === status,
    );
  }
  assert.deepEqual(toasts, []);
});

test("读条款集：其余失败照旧由接口层提示——项目不可见给出后端的中文说明，服务端出错给通用说明", async () => {
  stubRespond(403, { statusCode: 403, code: "COMPANY_SCOPE_FORBIDDEN", error: "该项目不在贵司可参与的范围" });
  await assert.rejects(bidApi.getQualificationClauses("p1", { silentStatuses: CLAUSES_ENDPOINT_MISSING_STATUSES }));
  stubRespond(500, { statusCode: 500, error: "boom" });
  await assert.rejects(bidApi.getQualificationClauses("p1", { silentStatuses: CLAUSES_ENDPOINT_MISSING_STATUSES }));
  assert.deepEqual(toasts, ["error:该项目不在贵司可参与的范围", "error:服务器错误，请稍后重试"]);
});

test("读条款集：公告带了条款与没带（空数组）都原样返回", async () => {
  const withClauses = {
    announcementId: "ann-1",
    clauses: [{ id: "q1", content: "具备独立法人资格", orderIndex: 0 }],
  };
  stubRespond(200, withClauses);
  assert.deepEqual(await bidApi.getQualificationClauses("p1"), withClauses);
  stubRespond(200, { announcementId: null, clauses: [] });
  assert.deepEqual(await bidApi.getQualificationClauses("p1"), { announcementId: null, clauses: [] });
  assert.equal(requests[0]?.method, undefined, "读请求不带方法（就是 GET）");
  assert.ok(requests[0]?.url.endsWith("/api/supplier-portal/bid-projects/p1/qualification-clauses"));
});

test("确认参与意向：不带条款时请求不带请求体（与改动前一样）；带条款时请求体是 clauseAcks", async () => {
  const state = {
    intentConfirmable: false,
    intentCancellable: true,
    intentCancelDeadline: "2026-12-20T01:00:00.000Z",
    confirmed: true,
    confirmedAt: "2026-12-11T09:00:00.000Z",
  };
  stubRespond(200, state);
  await bidApi.confirmIntent("p1");
  await bidApi.confirmIntent("p1", []);
  await bidApi.confirmIntent("p1", [{ clauseId: "q1", checked: true, aiStatus: "不符合" }]);
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.url}`),
    Array.from({ length: 3 }, () => "POST /api/supplier-portal/bid-projects/p1/confirm-intent"),
  );
  assert.equal(requests[0]?.body, undefined, "不带条款：请求体与改动前一样（不带）");
  assert.equal(requests[1]?.body, undefined, "传了空数组也按不带条款");
  assert.deepEqual(JSON.parse(String(requests[2]?.body)), {
    clauseAcks: [{ clauseId: "q1", checked: true, aiStatus: "不符合" }],
  });
});

/* ── 弹窗怎么流转：读源码 ─────────────────────────────────────────────── */

/** 去掉注释（共用的那一份）、连续空白并成一个空格——断言不受缩进影响 */
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");
const dialogCode = flatOf(readFileSync(new URL("../../components/bid-intent-dialog.tsx", import.meta.url), "utf8"));
const apiCode = flatOf(readFileSync(new URL("../api/bid.ts", import.meta.url), "utf8"));

test("阶段一没动：三段警示与两个按钮原样在，警示文案里是现行口径", () => {
  for (const frag of [
    '<p className="sp-intent-warn">若多次确认参与却未参加，则可能会被移入黑名单。</p>',
    '<p className="sp-intent-warn">请确认本单位的营业范围是否与该项目匹配，若涉嫌非正常参与或投递{bidDoc}，将可能被移入黑名单。</p>',
    '<p className="sp-intent-note">开标前 24 小时前可随时取消参与，此后不可取消；确认参与后方可投递{bidDoc}。</p>',
    '<SpButton variant="soft" onClick={onClose}>取消</SpButton>',
    '<SpButton variant="primary" loading={busy} onClick={doConfirm}>确认参与</SpButton>',
    'title={stage === "warn" ? "确认参与" : "资格条件确认"}',
  ]) {
    assert.ok(dialogCode.includes(frag), `阶段一原样：${frag}`);
  }
});

test("先读条款集再定走哪条路：没带条款（含接口没有这一项）照旧直接确认，带了进阶段二；其余读不到留在这一步", () => {
  // 在阶段一「确认参与」的处理函数里：先读条款集，读到之后才可能直接确认
  const start = dialogCode.indexOf("async function doConfirm()");
  const read = dialogCode.indexOf("await loadIntentClauses(", start);
  assert.ok(start >= 0 && read > start, "阶段一的「确认参与」先读条款集");
  assert.ok(dialogCode.indexOf("await finalConfirm();", start) > read, "读到之后才决定要不要直接确认");
  // 读的时候声明「接口没有这一项」的两类状态码不弹提示；回空、按没带条款走是 loadIntentClauses 的行为，另按行为测
  assert.ok(
    dialogCode.includes("bidApi.getQualificationClauses(projectId, { silentStatuses: CLAUSES_ENDPOINT_MISSING_STATUSES })"),
    "读条款集的调用带着不提示的两类状态码",
  );
  assert.ok(dialogCode.includes("if (list.length === 0) { await finalConfirm(); return; }"), "没带条款：走原来的直接确认，不带勾选记录");
  assert.ok(dialogCode.includes("if (check === null) void runCheck();"), "带了条款：进阶段二并做一次 AI 检验（已有结论的不自动重跑）");
  assert.ok(dialogCode.includes('toast.success("已确认参与")'), "确认成功的提示没动");
});

test("AI 检验只作提示：任何失败一律按「暂不可用」处理、不走全局提示；一次只跑一个", () => {
  assert.ok(dialogCode.includes("bidApi.checkQualificationClauses(projectId, { silent: true })"), "检验调用带静默选项");
  assert.ok(dialogCode.includes("catch { setCheck({ degraded: true }); }"), "抛错（超时、超频、服务端出错）也按降级，不留界面卡在检验中");
  assert.ok(dialogCode.includes("if (checking) return;"), "上一次还没回来不叠加（接口每分钟只收三次）");
});

test("完成确认：全部勾选才可点，勾选记录逐条带齐", () => {
  assert.ok(dialogCode.includes("disabled={!allClausesChecked(clauses, checkedIds)}"), "确认按钮：每一条都勾了才亮");
  assert.ok(dialogCode.includes("await finalConfirm(buildClauseAcks(clauses, check));"), "确认请求带逐条勾选，有检验结论的带上");
});

test("阶段二：只有「不符合」标红，顶部提示句带「资料信息」链接（新开页），「重新检验」接的是同一个检验", () => {
  assert.ok(dialogCode.includes("clauseFlagClass(r?.status)"), "标红类只看检验结论");
  assert.ok(dialogCode.includes('r?.status === "不符合"'), "标红的那一行只认不符合");
  assert.ok(dialogCode.includes("若存在不满足的条件，可到"), "提示句：不满足可以去补材料");
  assert.ok(dialogCode.includes("中补充材料，否则可能存在资格审查不通过的情况。"), "提示句：不补的风险");
  assert.ok(
    dialogCode.includes('<a href="/profile" target="_blank" rel="noopener noreferrer" className="sp-clause-link">资料信息</a>'),
    "「资料信息」链到企业信息页，新开页——弹窗里的勾选不丢",
  );
  assert.ok(dialogCode.includes("onRecheck={() => void runCheck()}"), "「重新检验」再跑一次同一个检验");
  assert.ok(
    dialogCode.includes("firstCheckboxRef.current?.focus({ preventScroll: true });"),
    "进阶段二时焦点落到第一条条款的复选框上——底下的确认按钮这会儿是灰的，焦点会从它上面掉下去",
  );
});

test("接口封装：两个新地址，确认接口的返回类型没变", () => {
  assert.ok(apiCode.includes("/supplier-portal/bid-projects/${projectId}/qualification-clauses`"), "读条款集的地址");
  assert.ok(apiCode.includes("/supplier-portal/bid-projects/${projectId}/qualification-clauses/check`"), "检验的地址");
  assert.ok(
    apiCode.includes("api.post<BidIntentState & { confirmed: true; confirmedAt: string }>(`/supplier-portal/bid-projects/${projectId}/confirm-intent`, { clauseAcks })"),
    "带条款的确认：请求体是 clauseAcks",
  );
});

test("样式：标红走左侧色轨，红字的理由用警示红；待核实的说明用次要文字色", () => {
  const css = stripComments(readFileSync(new URL("../../styles/pages/bids.css", import.meta.url), "utf8")).replace(/\s+/g, " ");
  assert.ok(/\.sp-clause-item\.is-failed\s*\{[^}]*border-left-color:\s*var\(--danger\)/.test(css), "标红：左侧红色轨");
  assert.ok(/\.sp-clause-flag\s*\{[^}]*color:\s*var\(--danger\)/.test(css), "不符合的理由：警示红");
  assert.ok(/\.sp-clause-pending\s*\{[^}]*color:\s*var\(--muted-foreground\)/.test(css), "待核实：中性说明");
});

/* ── 阶段二的内容区：按状态渲染 ──────────────────────────────────────── */

const CLAUSES = [
  { id: "q1", content: "具备独立法人资格", orderIndex: 0 },
  { id: "q2", content: "持有有效的安全生产许可证", orderIndex: 1 },
  { id: "q3", content: "近三年有不少于两个类似业绩", orderIndex: 2 },
];

type StageProps = ComponentProps<typeof BidIntentClauseStage>;

function renderStage(props: Partial<StageProps> = {}) {
  return renderToStaticMarkup(
    createElement(BidIntentClauseStage, {
      clauses: CLAUSES,
      checkedIds: new Set<string>(),
      results: null,
      checking: false,
      degraded: false,
      onToggle: () => {},
      onRecheck: () => {},
      ...props,
    } as StageProps),
  );
}

const checkboxesOf = (html: string) => html.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? [];

test("三种结论各是什么样：不符合标红并给一句理由，待核实一句中性说明，符合什么都不加；三种都照常能勾", () => {
  const html = renderStage({
    results: new Map([
      ["q1", { clauseId: "q1", status: "符合", note: "营业执照在有效期内" }],
      ["q2", { clauseId: "q2", status: "不符合", note: "未提供安全生产许可证" }],
      ["q3", { clauseId: "q3", status: "待核实", note: "资料里看不到业绩" }],
    ]),
  });
  assert.equal((html.match(/<li class="sp-clause-item is-failed">/g) ?? []).length, 1, "只有一条标红");
  assert.equal((html.match(/<li class="sp-clause-item">/g) ?? []).length, 2, "另外两条不标");
  assert.ok(html.includes("AI 检验：不符合——未提供安全生产许可证"), "不符合：一句理由");
  assert.ok(html.includes("资料不足以判定，请自行核对或到资料信息补充材料"), "待核实：中性说明");
  assert.equal(html.split("未提供安全生产许可证").length - 1, 1, "理由只在不符合那一行");
  assert.ok(!html.includes("营业执照在有效期内") && !html.includes("资料里看不到业绩"), "符合、待核实不展示检验的原话");
  assert.ok(!html.includes("AI 检验：符合") && !html.includes("AI 检验：待核实"), "另外两种不加「AI 检验」字样");
  assert.equal(checkboxesOf(html).length, 3, "三条各一个复选框");
  for (const box of checkboxesOf(html)) assert.ok(!box.includes("disabled"), "标了红的也能勾（裁定 3）");
  assert.ok(html.indexOf("具备独立法人资格") < html.indexOf("持有有效的安全生产许可证"), "按公告条款的顺序列");
});

test("勾了哪几条，复选框就勾哪几条", () => {
  const html = renderStage({ checkedIds: new Set(["q2"]) });
  const boxes = checkboxesOf(html);
  assert.equal(boxes.length, 3);
  assert.deepEqual(boxes.map((b) => b.includes("checked")), [false, true, false]);
});

test("检验进行中：一行进行中的说明，没有红标，也没有「重新检验」", () => {
  const html = renderStage({ checking: true });
  assert.ok(html.includes("正在进行 AI 检验…"));
  assert.ok(!html.includes("is-failed"));
  assert.ok(!html.includes("重新检验"), "还在检验时不给重跑");
  assert.equal(checkboxesOf(html).length, 3, "检验进行中也能先勾");
});

test("检验没做成：一行说明加「重新检验」，没有红标，勾选照常可点", () => {
  const html = renderStage({ degraded: true });
  assert.ok(html.includes("AI 检验暂不可用，请自行逐条核对。"), "降级的说明");
  assert.ok(/<button[^>]*>重新检验<\/button>/.test(html), "「重新检验」是个按钮");
  assert.ok(html.includes('role="status"'), "检验状态的变化读屏听得到");
  assert.ok(!html.includes("is-failed"), "降级不标红（裁定 4）");
  for (const box of checkboxesOf(html)) assert.ok(!box.includes("disabled"));
});

test("检验有结论、也没降级：不出检验状态那一行", () => {
  const html = renderStage({ results: new Map([["q1", { clauseId: "q1", status: "符合", note: "" }]]) });
  assert.ok(!html.includes("sp-clause-ai"));
  assert.ok(!html.includes("重新检验"));
});

test("弹窗打开时先是阶段一；关着什么都不渲染", () => {
  const html = renderToStaticMarkup(
    createElement(BidIntentDialog, { open: true, projectId: "p1", projectName: "某项目", onClose: () => {}, onConfirmed: () => {} }),
  );
  assert.ok(html.includes("sp-intent-warn"), "阶段一的警示");
  assert.ok(html.includes("确认参与") && !html.includes("确认拟参与"), "阶段一的标题写「确认参与」（动词与按钮、状态名同词）");
  assert.ok(!html.includes("sp-clause-"), "没读条款集之前不出阶段二");
  const closed = renderToStaticMarkup(
    createElement(BidIntentDialog, { open: false, projectId: "p1", onClose: () => {}, onConfirmed: () => {} }),
  );
  assert.equal(closed, "");
});
