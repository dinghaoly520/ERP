/**
 * 忘记密码重置申请是不是经账号预留手机验证过的（2026-12 审计第 6 处）。
 *
 * 2026-12-15 起验证码按账号发到预留手机、按账号核销，只有账号本人能提交。升级前提交、仍待审的申请
 * 照常可审（规范 §3.6-1），但那时验证码发在申请人自己填的号码上——申请留下的手机与账号预留手机对不上时，
 * 接口回 `reservedPhoneVerified: false`，两个审批面据此提示先核实申请人身份。
 */

export const LEGACY_RESET_BADGE = "升级前提交·未经预留手机验证";
export const LEGACY_RESET_BADGE_TITLE =
  "申请留下的手机与账号预留的手机对不上：验证码不是发到账号预留手机上核销的，批准前先核实申请人身份";
export const LEGACY_RESET_APPROVE_NOTE = "这条申请是升级前提交的，没有经过账号预留手机的验证，请先核实申请人身份。";

/** 接口没带这一项（旧接口）时不当作升级前提交的——只有明确为 false 才标 */
export function isLegacyResetRequest(
  request: { reservedPhoneVerified?: boolean | null } | null | undefined,
): boolean {
  return request?.reservedPhoneVerified === false;
}

/** 批准确认框的说明：升级前提交的在原说明前面加一句核实提醒 */
export function resetApproveDescription(
  base: string,
  request: { reservedPhoneVerified?: boolean | null } | null | undefined,
): string {
  return isLegacyResetRequest(request) ? `${LEGACY_RESET_APPROVE_NOTE}${base}` : base;
}
