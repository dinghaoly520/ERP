import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ApiError } from "@water-erp/client";
import { stripComments } from "./__tests__/helpers/strip-comments";
import { ALREADY_REVIEWED_TEXT, approvedResetUsername, isAlreadyReviewed } from "./password-requests-review";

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
