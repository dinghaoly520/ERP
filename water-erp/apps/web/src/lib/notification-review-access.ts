/**
 * 通知页处理窗对一条待办给哪种界面（2026-12 审计第 6 处）。
 *
 * 资料变更申请只有 admin 能审（三个管理端审批口收为 `@Roles('admin')`），而规范要「通知收件人不变」——
 * 供应商申请人的这类通知照旧发给归属公司的 leader 与 staff。他们点开时不能出审批按钮（接口 403），
 * 也不该看到把 403 吞成空表之后的「可能已被其他审批人处理」：按「告知」显示，说明由谁审。
 */
export type NotificationReviewAccess = "review" | "admin-only" | "none";

/** 只有 admin 能审的待办类型 */
export const ADMIN_ONLY_REVIEW_TYPES: readonly string[] = ["PROFILE_CHANGE_PENDING"];

/** 处理窗里可以直接审批的待办类型——审批角色没有在这次收窄，各个角色照旧 */
export const REVIEWABLE_TYPES: readonly string[] = ["USER_REGISTRATION_PENDING", "SUPPLIER_PENDING"];

/** 告知件上的说明 */
export const ADMIN_ONLY_REVIEW_NOTE =
  "资料变更申请由平台管理员审批，这条通知只是告知，无需你处理；如不再需要保留，可标记已办。";

/**
 * @param type    通知类型
 * @param myRole  登录角色；还没取到时传 null/undefined
 */
export function notificationReviewAccess(
  type: string | null | undefined,
  myRole: string | null | undefined,
): NotificationReviewAccess {
  if (ADMIN_ONLY_REVIEW_TYPES.includes(type ?? "")) {
    // 角色还没取到也先不当审批件：等取到是 admin 再切到审批界面，免得先打一次注定 403 的列表接口
    return myRole === "admin" ? "review" : "admin-only";
  }
  return REVIEWABLE_TYPES.includes(type ?? "") ? "review" : "none";
}
