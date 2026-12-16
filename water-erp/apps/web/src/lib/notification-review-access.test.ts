import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

import {
  ADMIN_ONLY_REVIEW_NOTE,
  ADMIN_ONLY_REVIEW_TYPES,
  ROLE_FAILED_TEXT,
  ROLE_LOADING_TEXT,
  reviewWindowMode,
} from "./notification-review-access";

// 2026-12 审计第 6 处：资料变更只有 admin 能审（三个管理端审批口收为 @Roles('admin')），
// 而规范要「通知收件人不变」——供应商申请人的这类通知照旧发给归属公司的 leader 与 staff。
// 他们的处理窗不能再出审批按钮（点了 403），也不能把列表接口的 403 吞成「可能已被其他审批人处理」。
// 同日评审修复：登录角色没取到之前处理窗不定界面——此前角色晚于点开到达时，窗口切到审批界面却永远转圈；
// 角色取不到时管理员看到的是告知件，还能把待办标成已办。
const LOADING = { status: "loading" } as const;
const FAILED = { status: "failed" } as const;
const ready = (role: string) => ({ status: "ready", role, id: "u-1" }) as const;

test("profile-change requests are reviewed by admin only: everyone else gets an informational window", () => {
  assert.deepEqual(ADMIN_ONLY_REVIEW_TYPES, ["PROFILE_CHANGE_PENDING"]);
  assert.equal(reviewWindowMode("PROFILE_CHANGE_PENDING", ready("admin")), "review");
  assert.equal(reviewWindowMode("PROFILE_CHANGE_PENDING", ready("leader")), "admin-only");
  assert.equal(reviewWindowMode("PROFILE_CHANGE_PENDING", ready("staff")), "admin-only");
  assert.match(ADMIN_ONLY_REVIEW_NOTE, /由平台管理员审批/);
});

test("while the signed-in role is unknown, an admin-only request is neither a review window nor an informational one", () => {
  // 角色没取到时先不当审批件：否则会先打一次注定 403 的列表接口，再被吞成空表
  assert.equal(reviewWindowMode("PROFILE_CHANGE_PENDING", LOADING), "role-loading");
  assert.equal(reviewWindowMode("PROFILE_CHANGE_PENDING", FAILED), "role-failed");
  assert.match(ROLE_LOADING_TEXT, /稍候/);
  assert.match(ROLE_FAILED_TEXT, /刷新/);
});

test("registration and supplier approvals keep their window for every role state; other types are not approvals", () => {
  for (const state of [ready("admin"), ready("leader"), ready("staff"), LOADING, FAILED]) {
    assert.equal(reviewWindowMode("USER_REGISTRATION_PENDING", state), "review");
    assert.equal(reviewWindowMode("SUPPLIER_PENDING", state), "review");
  }
  assert.equal(reviewWindowMode("PASSWORD_RESET_PENDING", ready("leader")), "none");
  assert.equal(reviewWindowMode(undefined, ready("admin")), "none");
});

const pageSource = () => stripComments(readFileSync(new URL("../app/(main)/notifications/page.tsx", import.meta.url), "utf8"));
const flat = (source: string) => source.replace(/\s+/g, " ");

function handleModalSegment(): string {
  const page = pageSource();
  const start = page.indexOf("function HandleModal(");
  const marker = page.indexOf("const TONE_VAR: Record<string, string> = {", start);
  assert.ok(start > 0, "在通知页源码里定位到处理窗组件");
  assert.ok(marker > start, "在通知页源码里定位到处理窗组件的结尾");
  return flat(page.slice(start, marker));
}

test("notification window decides its mode from the signed-in role state, not by the notification type alone", () => {
  const modal = handleModalSegment();

  assert.ok(
    modal.includes(
      "const mode = reviewWindowMode(item.type, roleState); const isApproval = mode === 'review'; const adminOnly = mode === 'admin-only';",
    ),
    "给哪种界面由登录角色的状态定",
  );
  assert.ok(!modal.includes("notificationReviewAccess("), "不再按角色直接判是不是审批件");
  // 角色晚于点开到达：isApproval 由假变真时必须重新拉列表，否则窗口切到审批界面却永远转圈
  assert.ok(modal.includes("}, [item.type, supplierId, linkRequestId, isApproval]);"), "拉列表的 effect 依赖里有 isApproval");
  assert.ok(modal.includes("useEffect(() => { if (!isApproval) return;"), "非审批件不拉列表");
});

test("notification window: while the role is unknown there is nothing to click except close; on failure also a refresh button", () => {
  const modal = handleModalSegment();

  const unknownAt = modal.indexOf(") : roleUnknown ? (");
  assert.ok(unknownAt > 0, "底栏有「角色没定」这一支");
  const informationalAt = modal.indexOf(") : (", unknownAt + 1);
  assert.ok(informationalAt > unknownAt, "底栏有告知件这一支");
  const unknownBranch = modal.slice(unknownAt, informationalAt);
  assert.ok(unknownBranch.includes("onClick={onClose}>关闭</button>"), "角色没定时底栏有「关闭」");
  assert.ok(unknownBranch.includes("onClick={onReloadRole}"), "角色取不到时底栏多一个「刷新」");
  for (const action of ["doApprove", "doReject", "doReturn", "resolveNotification(item.id)", "标记已办", "跳转页面"]) {
    assert.ok(!unknownBranch.includes(action), `角色没定时底栏不出「${action}」`);
  }
  assert.ok(informationalAt < modal.indexOf("act(() => resolveNotification(item.id), '已标记为已办')"), "「标记已办」只留在告知件那一支");
  assert.ok(modal.includes("{ROLE_LOADING_TEXT}") && modal.includes("{ROLE_FAILED_TEXT}"), "正文按两种状态各说一句");
});

test("notification page tracks the role as loading / ready / failed and hands it to the window", () => {
  const page = flat(pageSource());

  assert.ok(
    page.includes(
      "<HandleModal item={handleItem} onClose={() => setHandleItem(null)} onDone={() => { setHandleItem(null); load(); }} roleState={roleState} onReloadRole={reloadRole} />",
    ),
    "处理窗拿到角色状态和「重新取角色」的入口",
  );
  assert.ok(page.includes("setRoleState({ status: 'failed' })"), "取角色失败落 failed，不再静默当成非管理员");
  assert.ok(
    page.includes("setRoleState({ status: 'ready', role: me.role, id: me.id })"),
    "取到角色落 ready，并带上账号 id",
  );
  assert.ok(
    page.includes("if (fromScratch) setRoleState({ status: 'loading' });") && page.includes("const reloadRole = () => loadRole(true);"),
    "点「刷新」时先回到 loading，再失败仍回到失败提示",
  );
  // 进页面那一次不在效果里同步置 loading（初始态就是 loading），免一条 set-state-in-effect 警告
  assert.ok(page.includes("useEffect(() => { void loadRole(false); }, [loadRole]);"), "进页面只取一次、不先置 loading");
  assert.ok(!page.includes("fetchCurrentUser().then(u => setMyRole(u.role)).catch(() => {})"), "取角色失败不再被吞掉");
});

test("notification window: admin-only requests show who reviews and never link to the admin-only page", () => {
  const modal = handleModalSegment();

  assert.ok(modal.includes("{adminOnly && ("), "告知说明包在「只有管理员能审」的条件里");
  assert.ok(modal.includes("{ADMIN_ONLY_REVIEW_NOTE}"), "说明文字只有一处来源");
  // 通知 link 指向 admin 专属的 /admin/accounts：非 admin 不出跳转按钮
  assert.ok(
    modal.includes("{!adminOnly && resolveNotificationLink(item.link) && ("),
    "非审批件的「跳转页面」按钮对 admin 专属的待办不出",
  );
  // 告知件保留消解出口：与复核型待办同一个「标记已办」
  assert.ok(modal.includes("act(() => resolveNotification(item.id), '已标记为已办')"));
});
