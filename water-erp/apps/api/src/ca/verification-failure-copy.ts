/**
 * 签名验证没通过时，告诉签名的人哪里不对、接下来怎么做。
 *
 * 供应商门户把接口说明原样显示。证书登录、绑定、投递、补传、回执、解密证明、开标确认、澄清答复
 * 这些出口验证签名失败后都从这里取话，别再各自拼失败码——「P7 验签失败: CA_CERT_EXPIRED」是
 * 协议名加内部标识，签名的人看不懂，也不知道该做什么。接口的 code 字段照旧带失败码，供程序判断。
 * 改这里的话之前先确认：前端没有按原文子串识别的地方（按 code 判断的不受影响）。
 */

/** 各失败原因对应的一句话（码的含义见 ca-verification.service 的 VerificationErrorCode） */
const FAILURE_TEXT: Record<string, string> = {
  CA_CERT_EXPIRED: '签名证书已过期——请换发新证书，并在「证书与U盾」页重新绑定后再试',
  CA_FINGERPRINT_MISMATCH: '签名用的证书与账号绑定的不一致——请换上绑定账号的那把 U盾 后重试',
  CA_CONTENT_MISMATCH: '签名的内容与本次操作不对应——请在当前页面重新发起本次操作',
  CA_SIGNER_COUNT: '签名里的签署者与预期不符——请用账号绑定的证书重新签名',
  CA_ALG_UNSUPPORTED: '证书的类型平台不支持——请联系证书发放机构确认后更换证书',
  CA_CERT_CHAIN: '证书未通过颁发机构校验——请确认 U盾 里的证书完整有效，仍有问题请联系证书发放机构',
  CA_GATEWAY_REJECTED: '这次签名未通过证书发放机构的验证——请重新签名，仍不通过请联系证书发放机构',
  CA_VERIFY_UNAVAILABLE: '证书验证服务暂时不可用——请稍后重试',
  CA_P7_MALFORMED: '签名数据不完整或已损坏——请重新签名后再提交',
};
const UNKNOWN_TEXT = '原因不明——请重新签名；仍不通过请联系平台管理员';

/** 失败原因一句话。没带原因或原因不在表里也有话，不会把内部标识给出去 */
export function verificationFailureText(code?: string): string {
  return (code && FAILURE_TEXT[code]) || UNKNOWN_TEXT;
}

/** 带动作的整句：哪个动作的签名没通过验证，原因与做法 */
export function verificationFailedMessage(action: string, code?: string): string {
  return `${action}未通过验证：${verificationFailureText(code)}`;
}
