import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

import {
  ADMIN_ONLY_REVIEW_NOTE,
  ADMIN_ONLY_REVIEW_TYPES,
  notificationReviewAccess,
} from "./notification-review-access";

// 2026-12 审计第 6 处：资料变更只有 admin 能审（三个管理端审批口收为 @Roles('admin')），
// 而规范要「通知收件人不变」——供应商申请人的这类通知照旧发给归属公司的 leader 与 staff。
// 他们的处理窗不能再出审批按钮（点了 403），也不能把列表接口的 403 吞成「可能已被其他审批人处理」。
test("profile-change requests are reviewed by admin only: everyone else gets an informational window", () => {
  assert.deepEqual(ADMIN_ONLY_REVIEW_TYPES, ["PROFILE_CHANGE_PENDING"]);
  assert.equal(notificationReviewAccess("PROFILE_CHANGE_PENDING", "admin"), "review");
  assert.equal(notificationReviewAccess("PROFILE_CHANGE_PENDING", "leader"), "admin-only");
  assert.equal(notificationReviewAccess("PROFILE_CHANGE_PENDING", "staff"), "admin-only");
  // 角色还没取到时也先不当审批件：否则会先打一次注定 403 的列表接口，再被吞成空表
  assert.equal(notificationReviewAccess("PROFILE_CHANGE_PENDING", null), "admin-only");
  assert.equal(notificationReviewAccess("PROFILE_CHANGE_PENDING", undefined), "admin-only");
  assert.match(ADMIN_ONLY_REVIEW_NOTE, /由平台管理员审批/);
});

test("registration and supplier approvals keep their window for every role; other types are not approvals", () => {
  for (const role of ["admin", "leader", "staff", null]) {
    assert.equal(notificationReviewAccess("USER_REGISTRATION_PENDING", role), "review");
    assert.equal(notificationReviewAccess("SUPPLIER_PENDING", role), "review");
  }
  assert.equal(notificationReviewAccess("PASSWORD_RESET_PENDING", "leader"), "none");
  assert.equal(notificationReviewAccess(undefined, "admin"), "none");
});

const flat = (source: string) => stripComments(source).replace(/\s+/g, " ");

function handleModalSegment(): string {
  const page = stripComments(readFileSync(new URL("../app/(main)/notifications/page.tsx", import.meta.url), "utf8"));
  const start = page.indexOf("function HandleModal(");
  const marker = page.indexOf("const TONE_VAR: Record<string, string> = {", start);
  assert.ok(start > 0, "在通知页源码里定位到处理窗组件");
  assert.ok(marker > start, "在通知页源码里定位到处理窗组件的结尾");
  return flat(page.slice(start, marker));
}

test("notification window decides its mode by the signed-in role, not by the notification type alone", () => {
  const modal = handleModalSegment();

  assert.ok(
    modal.includes("const access = notificationReviewAccess(item.type, myRole); const isApproval = access === 'review'; const adminOnly = access === 'admin-only';"),
    "是不是审批件由登录角色定",
  );
  assert.ok(
    !modal.includes("['PROFILE_CHANGE_PENDING', 'USER_REGISTRATION_PENDING', 'SUPPLIER_PENDING'].includes(item.type)"),
    "不再只按通知类型判审批件",
  );
  // 不是审批件就不去拉待审列表：leader/staff 点开资料变更通知时没有那一次 403
  assert.ok(modal.includes("useEffect(() => { if (!isApproval) return;"), "非审批件不拉列表");
});

test("notification window: admin-only requests show who reviews and never link to the admin-only page", () => {
  const page = stripComments(readFileSync(new URL("../app/(main)/notifications/page.tsx", import.meta.url), "utf8"));
  const modal = handleModalSegment();

  assert.ok(
    page.includes("<HandleModal item={handleItem} onClose={() => setHandleItem(null)} onDone={() => { setHandleItem(null); load(); }} myRole={myRole} />"),
    "处理窗拿到登录角色",
  );
  assert.ok(
    modal.includes("{adminOnly && ("),
    "告知说明包在「只有管理员能审」的条件里",
  );
  assert.ok(modal.includes("{ADMIN_ONLY_REVIEW_NOTE}"), "说明文字只有一处来源");
  // 通知 link 指向 admin 专属的 /admin/accounts：非 admin 不出跳转按钮
  assert.ok(
    modal.includes("{!adminOnly && resolveNotificationLink(item.link) && ("),
    "非审批件的「跳转页面」按钮对 admin 专属的待办不出",
  );
  // 告知件保留消解出口：与复核型待办同一个「标记已办」
  assert.ok(modal.includes("act(() => resolveNotification(item.id), '已标记为已办')"));
});
