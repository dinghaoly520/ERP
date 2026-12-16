import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ApiError } from "@water-erp/client";
import { stripComments } from "./__tests__/helpers/strip-comments";
import { ALREADY_REVIEWED_TEXT, approvedResetUsername, isAlreadyReviewed } from "./password-requests-review";
import {
  approvePasswordChangeRequest,
  approvePasswordResetRequest,
  approveProfileChange,
  rejectPasswordChangeRequest,
  rejectPasswordResetRequest,
  rejectProfileChange,
} from "./api/auth";

// 2026-12 评审修复（审计第 6 处）：接口对「已被别的审批人处理」的申请回 400 ALREADY_REVIEWED（终态写入带条件做闸，
// 两个审批人同刻各点一次只成一次）。工作台此前把它当普通失败：红字提示、这一行还留在待审列表里，再点还是失败。
// 另：批准重置的成功提示取回包里的账号名，旧接口不回这一项时显示成 undefined。

test("only the API's ALREADY_REVIEWED code counts as already reviewed", () => {
  assert.equal(isAlreadyReviewed(new ApiError(400, "ALREADY_REVIEWED", "该申请已处理")), true);
  assert.equal(isAlreadyReviewed(new ApiError(400, "NOT_FOUND", "申请不存在")), false);
  assert.equal(isAlreadyReviewed(new ApiError(403, "SELF_APPROVAL_FORBIDDEN", "不能审批自己账号的申请")), false);
  assert.equal(isAlreadyReviewed(new Error("网络或服务异常，请稍后重试")), false);
  assert.equal(isAlreadyReviewed(undefined), false);
});

test("the approve-reset toast takes the account from the response, falling back to the listed row", () => {
  assert.equal(approvedResetUsername({ requestedUsername: "回包里的" }, { requestedUsername: "列表里的" }), "回包里的");
  assert.equal(approvedResetUsername({}, { requestedUsername: "列表里的" }), "列表里的");
  assert.equal(approvedResetUsername({ requestedUsername: "" }, { requestedUsername: "列表里的" }), "列表里的");
  assert.equal(approvedResetUsername({ requestedUsername: null }, null), "未知");
  assert.equal(approvedResetUsername({}, undefined), "未知");
});

test("the already-reviewed notice says the request was handled and left the list, not that something failed", () => {
  assert.match(ALREADY_REVIEWED_TEXT, /已被处理/);
  assert.doesNotMatch(ALREADY_REVIEWED_TEXT, /失败|错误/);
});

const panel = stripComments(
  readFileSync(new URL("../components/admin/password-requests-panel.tsx", import.meta.url), "utf8"),
);

const HANDLERS: ReadonlyArray<readonly [handler: string, list: "Change" | "Reset" | "Profile"]> = [
  ["handleApproveChange", "Change"],
  ["handleRejectChange", "Change"],
  ["handleApproveReset", "Reset"],
  ["handleRejectReset", "Reset"],
  ["handleApproveProfile", "Profile"],
  ["handleRejectProfile", "Profile"],
];

/** 一个处理函数的正文：从定义处到它收尾的那一行 */
const handlerBody = (handler: string) => {
  const start = panel.indexOf(`const ${handler} = (`);
  assert.ok(start > -1, `面板里找不到 ${handler}`);
  return panel.slice(start, panel.indexOf("\n  };", start));
};

test("each review action drops the row when the API says it was already reviewed, before the failure toast", () => {
  for (const [handler, list] of HANDLERS) {
    const body = handlerBody(handler);
    const reviewedAt = body.indexOf(
      `dropIfReviewed(error, () => set${list}Requests((prev) => prev.filter((r) => r.id !== requestId)))`,
    );
    assert.ok(reviewedAt > -1, `${handler}：接口回「已处理」时没有把这一行移出待审列表`);
    assert.ok(reviewedAt < body.indexOf("toast.error("), `${handler}：先判「已处理」，其余才按失败提示`);
    // 成也好、已被别人办掉也好、失败也好，确认框都要关上
    assert.match(body.slice(body.indexOf("} catch (error) {")), /setConfirmState\(null\);/, `${handler}：确认框没有关`);
  }
});

test("the already-reviewed branch is one shared helper: it moves the row out, says so, and refreshes the todo badge", () => {
  const start = panel.indexOf("const dropIfReviewed = (");
  assert.ok(start > -1, "面板里没有 dropIfReviewed");
  const helper = panel.slice(start, panel.indexOf("\n  };", start));
  assert.match(helper, /isAlreadyReviewed\(error\)/);
  assert.match(helper, /drop\(\);/);
  assert.match(helper, /toast\.info\(ALREADY_REVIEWED_TEXT\)/);
  assert.match(helper, /onChanged\?\.\(\)/);
  // 业务码只在它里面判一次——各处理函数都调它（六个审批动作，外加本人撤回那一个），不各自去认业务码
  assert.equal(panel.split("isAlreadyReviewed(").length - 1, 1);
  assert.ok(panel.split("dropIfReviewed(").length - 1 > HANDLERS.length);
  assert.doesNotMatch(panel, /"ALREADY_REVIEWED"/);
});

test("the approve-reset toast names the account, taking it from the response and falling back to the listed row", () => {
  const body = handlerBody("handleApproveReset");
  assert.match(body, /approvedResetUsername\(result, resetRequest\)/);
  assert.doesNotMatch(body, /result\.requestedUsername/, "不许直接读回包里的账号名——旧接口不回这一项");
});


// ── 真实请求链路（2026-12-15 浏览器走查补）──
// 上面的用例拿手工造的 ApiError 试判法，拦不住「请求层把业务码弄丢」：面板的审批走 lib/api/auth 的请求通道，
// 它此前把所有报错包成不带业务码的普通 Error——判法永远是否，浏览器里两个人同时审批时后到的那个仍然红字报错、这一行留在待审列表里。
// 下面两段让真的请求函数去拿替换过的 fetch 回包，不替身请求层。

/** 让这一段里的请求都收到同一个接口回包 */
async function withApiReply(status: number, body: unknown, run: () => Promise<void>) {
  const saved = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    })) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = saved;
  }
}

/** 调一个请求函数，把它抛出的错交回来（没抛错时交回 null） */
const thrownBy = (call: () => Promise<unknown>) => call().then(() => null, (e: unknown) => e);

const REVIEW_CALLS: ReadonlyArray<readonly [name: string, call: () => Promise<unknown>]> = [
  ["批准重置", () => approvePasswordResetRequest("req-1")],
  ["拒绝重置", () => rejectPasswordResetRequest("req-1", "备注")],
  ["批准改密", () => approvePasswordChangeRequest("req-1")],
  ["拒绝改密", () => rejectPasswordChangeRequest("req-1", "备注")],
  ["通过资料变更", () => approveProfileChange("req-1")],
  ["拒绝资料变更", () => rejectProfileChange("req-1", "备注")],
];

test("the real request path keeps the API's code: a 400 ALREADY_REVIEWED is recognised on every review action", async () => {
  await withApiReply(400, { statusCode: 400, code: "ALREADY_REVIEWED", error: "该申请已处理" }, async () => {
    for (const [name, call] of REVIEW_CALLS) {
      const error = await thrownBy(call);
      assert.ok(error instanceof Error, `${name}：接口报错时应当抛错`);
      assert.equal(isAlreadyReviewed(error), true, `${name}：抛出的错上没有业务码（${error.constructor.name}）`);
      assert.equal(error.message, "该申请已处理", `${name}：提示应当是接口的那句话`);
    }
  });
});

test("the real request path: other business codes keep their code and are not already reviewed", async () => {
  await withApiReply(403, { statusCode: 403, code: "SELF_APPROVAL_FORBIDDEN", error: "不能审批自己账号的申请" }, async () => {
    const error = await thrownBy(() => approvePasswordResetRequest("req-1"));
    assert.ok(error instanceof Error);
    assert.equal(isAlreadyReviewed(error), false);
    assert.equal(error.message, "不能审批自己账号的申请");
    assert.equal((error as unknown as { code?: unknown }).code, "SELF_APPROVAL_FORBIDDEN");
  });
});

test("the real request path: a network error is not already reviewed and still reads as the Chinese unreachable message", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  try {
    const error = await thrownBy(() => approvePasswordResetRequest("req-1"));
    assert.ok(error instanceof Error);
    assert.equal(isAlreadyReviewed(error), false);
    assert.equal(error.message, "无法连接到系统服务，请稍后重试或联系管理员");
    assert.equal((error as unknown as { code?: unknown }).code, undefined);
  } finally {
    globalThis.fetch = saved;
  }
});

// ── 2026-12-16 评审遗留小项 ──

test("the approval panel is for admins only, like its three list endpoints and the page that mounts it", () => {
  // 列表：不是管理员一行都不拉（三个列表接口只有管理员能调）
  assert.match(panel, /if \(user\.role !== "admin"\) \{\s*setChangeRequests\(\[\]\);/);
  assert.doesNotMatch(panel, /user\.role !== "leader"/);
  // 渲染前的闸同理；无权限提示那句话不变
  assert.match(panel, /if \(role !== "admin"\) \{/);
  assert.doesNotMatch(panel, /role !== "leader"/);
  assert.ok(panel.includes("当前账号无密码审批权限，请使用管理员账号登录。"));
  // 父页面自己的闸还在——领导本来就到不了这个面板
  const parent = stripComments(readFileSync(new URL("../components/admin/account-management-panel.tsx", import.meta.url), "utf8"));
  assert.match(parent, /if \(currentUser !== "admin"\) \{/);
});

// ── 2026-12-16 评审遗留小项：通知页处理窗 ──

const page = stripComments(readFileSync(new URL("../app/(main)/notifications/page.tsx", import.meta.url), "utf8"));

test("the notification window treats an already-reviewed request like the panel does: the row leaves the window's list and it is not shown as a failure", () => {
  const start = page.indexOf("const act = async (");
  const act = page.slice(start, page.indexOf("\n  };", start));
  assert.match(act, /const act = async \(fn: \(\) => Promise<unknown>, okMsg: string, requestId\?: string\) => \{/);
  const reviewedAt = act.indexOf("if (requestId && isAlreadyReviewed(e)) {");
  assert.ok(reviewedAt > -1, "处理窗的动作没有按「已处理」分流");
  assert.match(act, /setRows\(\(prev\) => \(prev \? prev\.filter\(\(r\) => r\.id !== requestId\) : prev\)\);/);
  assert.match(act, /toast\.info\(ALREADY_REVIEWED_TEXT\);/);
  assert.ok(reviewedAt < act.indexOf("toast.error("), "先判「已处理」，其余才按失败提示");
  // 「已处理」不关窗——窗里别的待审项接着办
  assert.doesNotMatch(act.slice(act.indexOf("} catch (e: any) {")), /onDone\(\)/);
  // 业务码只在 act 里判一次；资料变更的三个动作把自己的申请编号传进去
  assert.equal(page.split("isAlreadyReviewed(").length - 1, 1);
  assert.doesNotMatch(page, /"ALREADY_REVIEWED"/);
  assert.ok(page.includes("act(() => approveProfileChange(cur.id), '已通过', cur.id)"));
  assert.ok(page.includes("act(() => rejectProfileChange(cur.id, reason.trim()), '已拒绝', cur.id)"));
  assert.ok(page.includes("act(() => rejectProfileChange(cur.id, WITHDRAW_NOTE), WITHDRAW_DONE, cur.id)"));
});
