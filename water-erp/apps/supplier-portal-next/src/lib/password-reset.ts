// 忘记密码（登录页）：验证码由服务端发到账号预留的手机（2026-12 审计第 6 处）——
// 表单只收登录账号、验证码与新密码；申请人姓名与联系方式不再由调用方填写
export interface PasswordResetRequestInput {
  username: string;
  verificationCode: string;
  newPassword: string;
  confirmPassword: string;
}

/** 上送接口的申请：没有确认密码，也没有申请人两项 */
export type PasswordResetRequestPayload = Pick<PasswordResetRequestInput, "username" | "verificationCode" | "newPassword">;

import { isPasswordAcceptable, PASSWORD_POLICY_MESSAGE } from "@water-erp/shared";

export function validatePasswordResetRequest(input: PasswordResetRequestInput): string | null {
  if (!input.username.trim()) return "请输入需要重置的账号";
  if (!input.verificationCode.trim()) return "请输入短信验证码";
  if (!/^\d{6}$/.test(input.verificationCode.trim())) return "验证码应为6位数字";
  if (!input.newPassword.trim()) return "请输入新密码";
  // 2026-12-04 口令策略升级（shared 单源）：≥8 位且大写/小写/数字/特殊字符 ≥3 类
  if (!isPasswordAcceptable(input.newPassword)) return `新${PASSWORD_POLICY_MESSAGE}`;
  if (input.confirmPassword !== input.newPassword) return "两次输入的密码不一致";
  return null;
}

export function normalizePasswordResetRequest(input: PasswordResetRequestInput): PasswordResetRequestPayload {
  return {
    username: input.username.trim(),
    verificationCode: input.verificationCode.trim(),
    newPassword: input.newPassword.trim(),
  };
}
