/**
 * 日志 PII 打码开关。
 * 用户裁定（2026-11-26 日志完善）：日志里的手机号等个人信息默认明文可见，
 * 只有 LOG_PII_MASK 恰好为字符串 'true' 才打码；凭证类字段恒为 *** 不服从本开关。
 * 运行期逐次读环境变量，便于运行中调整。
 */
export function piiMaskingEnabled(): boolean {
  return process.env.LOG_PII_MASK === 'true';
}

/** 手机号按开关处理：打码时前3后4（按数字计），不足 7 位整体 ***；开关关时原样返回 */
export function phoneForLog(phone: string): string {
  if (!piiMaskingEnabled()) return phone;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7) return '***';
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
}
