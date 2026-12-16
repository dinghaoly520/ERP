import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";
import { WITHDRAW_DONE, WITHDRAW_NOTE, WITHDRAW_TITLE, isOwnApplicant, isOwnPasswordRequest } from "./password-request-withdraw";

// 2026-12 评审修复（审计第 6 处）：规范 §3.6 的口径是「不能批准自己账号的申请」——撤回不是审批。
// 此前拒绝口也拦自审，管理员自己提的改密／资料变更／忘记密码申请只能等别的管理员来拒。
// 现在本人提交的申请自己那一行只出「撤回」：先过确认框，确认后走拒绝接口、带固定备注「本人撤回」。
// 入口两处：安全审批面板三段列表、通知页处理窗的资料变更列表；只有管理员有这个入口。

const panel = stripComments(
  readFileSync(new URL("../components/admin/password-requests-panel.tsx", import.meta.url), "utf8"),
);
const page = stripComments(
  readFileSync(new URL("../app/(main)/notifications/page.tsx", import.meta.url), "utf8"),
);

/** 三段列表各自的源码范围：从这一段的 tab 条件到下一段（最后一段到确认框渲染函数） */
const SECTION_MARKS = ['tab === "change" &&', 'tab === "reset" &&', 'tab === "profile" &&', "function renderConfirmDialog()"];
function listSection(index: number): string {
  const from = panel.indexOf(SECTION_MARKS[index]);
  const to = panel.indexOf(SECTION_MARKS[index + 1], from + 1);
  assert.ok(from > -1 && to > from, `定位不到第 ${index + 1} 段列表`);
  return panel.slice(from, to);
}
const handleModal = () =>
  page
    .slice(page.indexOf("function HandleModal("), page.indexOf("const TONE_VAR: Record<string, string> = {"))
    .replace(/\s+/g, " ");

// 每段：撤回、拒绝、批准各自在确认状态里的名字
const SECTIONS: ReadonlyArray<readonly [index: number, withdraw: string, reject: string, approve: string]> = [
  [0, "withdraw-change", "reject-change", "approve-change"],
  [1, "withdraw-reset", "reject-reset", "approve-reset"],
  [2, "withdraw-profile", "reject-profile", "approve-profile"],
];

test("in each of the three lists, the signed-in admin's own row offers only withdraw; other rows keep reject and approve", () => {
  for (const [index, withdraw, reject, approve] of SECTIONS) {
    const section = listSection(index);
    assert.ok(section.includes("isOwnPasswordRequest(request, myId)"), `第 ${index + 1} 段：按登录人判是不是本人提交的`);

    const ownAt = section.indexOf("own ? (");
    const othersAt = section.indexOf(") : (", ownAt);
    const endAt = section.indexOf("</tr>", ownAt);
    assert.ok(ownAt > -1 && othersAt > ownAt && endAt > othersAt, `第 ${index + 1} 段：自己那一行与别人的行是两个分支`);
    const ownBranch = section.slice(ownAt, othersAt);
    const othersBranch = section.slice(othersAt, endAt);

    assert.ok(ownBranch.includes(`type: "${withdraw}"`) && ownBranch.includes("撤回"), `第 ${index + 1} 段：自己那一行出「撤回」`);
    assert.ok(!ownBranch.includes(`type: "${reject}"`) && !ownBranch.includes(`type: "${approve}"`), `第 ${index + 1} 段：自己那一行不出批准与拒绝`);
    assert.ok(!ownBranch.includes("批准") && !ownBranch.includes("通过") && !ownBranch.includes("拒绝"), `第 ${index + 1} 段：自己那一行没有审批字样`);
    assert.ok(othersBranch.includes(`type: "${reject}"`) && othersBranch.includes(`type: "${approve}"`), `第 ${index + 1} 段：别人的行照旧`);
    assert.ok(!othersBranch.includes(`type: "${withdraw}"`), `第 ${index + 1} 段：别人的行没有撤回`);
  }
});

test("the panel remembers the signed-in admin's account id", () => {
  assert.ok(panel.includes("setMyId(user.id)"), "账号 id 从当前登录人取");
});

test("withdraw goes through the reject endpoints with the fixed note, behind a confirm dialog titled WITHDRAW_TITLE", () => {
  const handlerAt = panel.indexOf("const handleWithdraw = (");
  assert.ok(handlerAt > -1, "面板里没有 handleWithdraw");
  const handler = panel.slice(handlerAt, panel.indexOf("\n  };", handlerAt));
  for (const call of [
    "rejectPasswordChangeRequest(requestId, WITHDRAW_NOTE)",
    "rejectPasswordResetRequest(requestId, WITHDRAW_NOTE)",
    "rejectProfileChange(requestId, WITHDRAW_NOTE)",
  ]) {
    assert.ok(handler.includes(call), `撤回没有走 ${call}`);
  }
  assert.ok(handler.includes("toast.success(WITHDRAW_DONE)"), "撤回成功的提示用共用的那一句");
  assert.ok(handler.includes("dropIfReviewed("), "接口回「已处理」时同样把这一行移出列表");

  for (const kind of ["change", "reset", "profile"]) {
    const configAt = panel.indexOf(`"withdraw-${kind}": {`);
    assert.ok(configAt > -1, `确认框没有 withdraw-${kind} 这一种`);
    const config = panel.slice(configAt, panel.indexOf("},", configAt));
    assert.match(config, /title: WITHDRAW_TITLE,/, `withdraw-${kind}：标题用 WITHDRAW_TITLE`);
    assert.match(config, /showReason: false,/, `withdraw-${kind}：撤回不问理由`);
    assert.ok(config.includes(`onConfirm: () => handleWithdraw("${kind}", confirmState.id)`), `withdraw-${kind}：确认后调撤回`);
  }
});

test("notification window: profile rows carry the applicant, and the admin's own request offers only close and withdraw", () => {
  const modal = handleModal();

  assert.ok(modal.includes("userId: r.user?.id,"), "资料变更列表的行带申请人 id");
  assert.ok(modal.includes("const myId = roleState.status === 'ready' ? roleState.id : null;"), "登录人的账号 id 取自角色状态");
  assert.ok(modal.includes("isOwnApplicant(cur?.userId, myId)"), "选中的是不是本人提的，与面板同一个判法");

  const ownAt = modal.indexOf("{isApproval && ownRequest ? (");
  const normalAt = modal.indexOf(") : isApproval ? (", ownAt);
  assert.ok(ownAt > -1 && normalAt > ownAt, "底栏有「本人提交」这一支");
  const ownBranch = modal.slice(ownAt, normalAt);
  assert.equal(ownBranch.split("<button").length - 1, 2, "底栏只有两个按钮");
  assert.ok(ownBranch.includes("onClick={onClose}>关闭</button>"), "底栏有「关闭」");
  assert.ok(ownBranch.includes("撤回"), "底栏有「撤回」");
  for (const action of ["doApprove", "doReject", "前往审批中心", "退回补正"]) {
    assert.ok(!ownBranch.includes(action), `本人提交的那一支底栏不出「${action}」`);
  }

  assert.ok(modal.includes("{!ownRequest && ("), "本人提交的那一条不出「审批原因」输入框");
  // 撤回先过确认框，点了取消就不撤；确认后才走拒绝接口、带固定备注
  assert.ok(modal.includes("rejectProfileChange(cur.id, WITHDRAW_NOTE)"), "撤回走资料变更的拒绝接口、带固定备注");
  assert.ok(modal.includes("title: WITHDRAW_TITLE,"), "确认框标题用 WITHDRAW_TITLE");
  assert.ok(modal.includes("rejectProfileChange(cur.id, WITHDRAW_NOTE), WITHDRAW_DONE, cur.id)"), "撤回成功的提示用共用的那一句");
  const withdrawAt = modal.indexOf("const doWithdraw = async () => {");
  assert.ok(withdrawAt > -1, "处理窗里没有 doWithdraw");
  const doWithdraw = modal.slice(withdrawAt, modal.indexOf("\n  };", withdrawAt));
  const confirmAt = doWithdraw.indexOf("await confirm({");
  const gateAt = doWithdraw.indexOf("if (!ok) return;");
  const callAt = doWithdraw.indexOf("rejectProfileChange(cur.id, WITHDRAW_NOTE)");
  assert.ok(confirmAt > -1 && gateAt > confirmAt && callAt > gateAt, "先等确认框、取消就返回，确认后才调接口");
});

test("isOwnPasswordRequest reads the applicant from the right place in each list", () => {
  const me = "u-me";
  // 改密、资料变更两段：申请人挂在 user 上
  assert.equal(isOwnPasswordRequest({ user: { id: me } }, me), true);
  assert.equal(isOwnPasswordRequest({ user: { id: "u-other" } }, me), false);
  // 忘记密码那段：挂在匹配到的账号上
  assert.equal(isOwnPasswordRequest({ matchedUser: { id: me } }, me), true);
  assert.equal(isOwnPasswordRequest({ matchedUser: { id: "u-other" } }, me), false);
  // 没匹配到账号的申请、空行：不算本人
  assert.equal(isOwnPasswordRequest({ matchedUser: null }, me), false);
  assert.equal(isOwnPasswordRequest({ user: null, matchedUser: null }, me), false);
  assert.equal(isOwnPasswordRequest({}, me), false);
  // 登录人的账号 id 还没取到：一律不算本人（宁可不出撤回，也不把别人的行当成自己的）
  assert.equal(isOwnPasswordRequest({ user: { id: me } }, null), false);
  assert.equal(isOwnPasswordRequest({ user: { id: me } }, undefined), false);
  assert.equal(isOwnPasswordRequest({ user: { id: me } }, ""), false);
});

test("isOwnApplicant needs both ids, and withdraw wording says what happened", () => {
  assert.equal(isOwnApplicant("u-1", "u-1"), true);
  assert.equal(isOwnApplicant("u-1", "u-2"), false);
  assert.equal(isOwnApplicant(null, "u-1"), false);
  assert.equal(isOwnApplicant(undefined, undefined), false);
  assert.equal(WITHDRAW_NOTE, "本人撤回");
  assert.equal(WITHDRAW_TITLE, "撤回申请");
  assert.match(WITHDRAW_DONE, /已撤回/);
  assert.doesNotMatch(WITHDRAW_DONE, /拒绝|未通过/);
});
