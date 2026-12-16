/**
 * 本人撤回自己提交的申请（2026-12 评审修复，审计第 6 处）：规范 §3.6 的口径是「不能批准自己账号的申请」，
 * 撤回不是审批——此前拒绝口也拦自审，管理员自己提的申请只能等别的管理员来拒。
 * 入口两处：安全审批面板三段列表、通知页处理窗的资料变更列表；只有管理员有这个入口。
 * 撤回走各自的拒绝接口、带固定备注「本人撤回」（接口侧本人拒绝时不给自己发通知）。
 */
export const WITHDRAW_NOTE = "本人撤回";
export const WITHDRAW_TITLE = "撤回申请";
export const WITHDRAW_DONE = "已撤回你提交的申请。";

/** 申请人是不是登录人本人；登录人的账号 id 还没取到时一律不算 */
export function isOwnApplicant(applicantId: string | null | undefined, myId: string | null | undefined): boolean {
  return Boolean(myId && applicantId && applicantId === myId);
}

/** 审批列表里的行：改密、资料变更两段的申请人挂在 user 上，忘记密码那段挂在匹配到的账号上 */
export type OwnableRequestRow = { user?: { id: string } | null; matchedUser?: { id: string } | null };

/** 这一行是不是登录人本人提交的申请 */
export function isOwnPasswordRequest(row: OwnableRequestRow, myId: string | null | undefined): boolean {
  return isOwnApplicant((row.user ?? row.matchedUser)?.id, myId);
}
