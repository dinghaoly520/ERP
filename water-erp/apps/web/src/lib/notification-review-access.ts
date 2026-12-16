/**
 * 通知页处理窗对一条待办给哪种界面（2026-12 审计第 6 处；同日评审修复：登录角色没取到之前不定界面）。
 *
 * 资料变更申请只有 admin 能审（三个管理端审批口收为 `@Roles('admin')`），而规范要「通知收件人不变」——
 * 供应商申请人的这类通知照旧发给归属公司的 leader 与 staff。他们点开时不能出审批按钮（接口 403），
 * 也不该看到把 403 吞成空表之后的「可能已被其他审批人处理」：按「告知」显示，说明由谁审。
 *
 * 角色没取到之前不能先按告知件显示：角色晚于点开到达时，窗口切到审批界面却不会重新拉列表，永远转圈；
 * 角色取不到时管理员看到的还会是「无需你处理」，照样能把待办标成已办。所以多两种中间状态。
 */

/** 登录账号的角色状态；`id` 是账号 id（别的处理要判「这条申请是不是本人提的」） */
export type RoleState = { status: "loading" } | { status: "failed" } | { status: "ready"; role: string; id: string };

export type ReviewWindowMode = "review" | "admin-only" | "role-loading" | "role-failed" | "none";

/** 只有 admin 能审的待办类型 */
export const ADMIN_ONLY_REVIEW_TYPES: readonly string[] = ["PROFILE_CHANGE_PENDING"];

/** 处理窗里可以直接审批的待办类型——审批角色没有在这次收窄，各个角色照旧（不看登录角色） */
export const REVIEWABLE_TYPES: readonly string[] = ["USER_REGISTRATION_PENDING", "SUPPLIER_PENDING"];

/** 告知件上的说明 */
export const ADMIN_ONLY_REVIEW_NOTE =
  "资料变更申请由平台管理员审批，这条通知只是告知，无需你处理；如不再需要保留，可标记已办。";

/** 登录角色还在取 */
export const ROLE_LOADING_TEXT = "正在确认你的账号权限，请稍候…";

/** 登录角色没有取到 */
export const ROLE_FAILED_TEXT = "没有取到你的账号权限，暂时无法判断这条待办该由谁处理。可点「刷新」再试一次。";

/**
 * @param type       通知类型
 * @param roleState  登录角色的状态
 */
export function reviewWindowMode(type: string | null | undefined, roleState: RoleState): ReviewWindowMode {
  if (ADMIN_ONLY_REVIEW_TYPES.includes(type ?? "")) {
    // 角色没取到时既不当审批件、也不当告知件：先不定界面，取到再说
    if (roleState.status === "loading") return "role-loading";
    if (roleState.status === "failed") return "role-failed";
    return roleState.role === "admin" ? "review" : "admin-only";
  }
  return REVIEWABLE_TYPES.includes(type ?? "") ? "review" : "none";
}
