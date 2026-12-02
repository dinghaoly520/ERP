/**
 * 签名验证没通过时，告诉签名的人哪里不对、接下来怎么做。
 *
 * 供应商门户把接口说明原样显示。证书登录、绑定、投递、补传、回执、解密证明、开标确认、澄清答复
 * 这些出口验证签名失败后都从这里取话，别再各自拼失败码——「P7 验签失败: CA_CERT_EXPIRED」是
 * 协议名加内部标识，签名的人看不懂，也不知道该做什么。接口的 code 字段照旧带失败码，供程序判断。
 * 改这里的话之前先确认：前端没有按原文子串识别的地方（按 code 判断的不受影响）。
 */

/**
 * 各出口验签时「要求签名证书是哪一张」不一样，说法跟着场景走：
 * - `account`（默认）：账号绑定的那张——投递、补传、回执、解密证明、开标确认、澄清答复
 * - `binding`：本次提交上来的签名证书——首次绑定时账号还没有绑定，不能说「账号绑定的」
 * - `login`：登录时选定的证书——U盾 里插着的可能就是对的，不能让人换 U盾
 */
export type VerificationScene = 'account' | 'binding' | 'login';

/** 默认场景（账号绑定的证书）：各失败原因对应的一句话（码的含义见 ca-verification.service 的 VerificationErrorCode） */
const ACCOUNT_TEXT: Record<string, string> = {
  CA_CERT_EXPIRED: '签名证书已过期——请换发新证书，并在「证书与U盾」页重新绑定后再试',
  // 「还没到生效时间」是验证服务拿服务器时钟比出来的，与供应商电脑的时钟无关——不能让人去查自己的电脑。
  // 多半是证书刚签发、时间还没对上，或是平台服务器的时间偏慢：先让人过几分钟再试，仍不通过找平台
  CA_CERT_NOT_YET_VALID: '签名证书还没到生效时间——请过几分钟再试；仍不通过请联系平台管理员',
  CA_FINGERPRINT_MISMATCH: '签名用的证书与账号绑定的不一致——请换上绑定账号的那把 U盾 后重试',
  CA_CONTENT_MISMATCH: '签名的内容与本次操作不对应——请在当前页面重新发起本次操作',
  CA_SIGNER_COUNT: '签名里的签署者与预期不符——请用账号绑定的证书重新签名',
  CA_ALG_UNSUPPORTED: '证书的类型平台不支持——请联系证书发放机构确认后更换证书',
  CA_CERT_CHAIN: '证书未通过颁发机构校验——请确认 U盾 里的证书完整有效，仍有问题请联系证书发放机构',
  CA_GATEWAY_REJECTED: '这次签名未通过证书发放机构的验证——请重新签名，仍不通过请联系证书发放机构',
  CA_VERIFY_UNAVAILABLE: '证书验证服务暂时不可用——请稍后重试',
  CA_P7_MALFORMED: '签名数据不完整或已损坏——请重新签名后再提交',
};
/** 绑定场景里说法不同的原因；其余原因照默认场景 */
const BINDING_TEXT: Record<string, string> = {
  CA_CERT_EXPIRED: '这张签名证书已过期——请换发新证书后重新绑定',
  CA_CERT_NOT_YET_VALID: '这张签名证书还没到生效时间——请过几分钟后再绑定',
  CA_FINGERPRINT_MISMATCH: '签名用的证书与本次提交的签名证书不一致——请确认 U盾 里选定的是这张签名证书后重新签名',
  CA_SIGNER_COUNT: '签名里的签署者与预期不符——请用本次提交的签名证书重新签名',
};
/** 证书登录场景里说法不同的原因；其余原因照默认场景 */
const LOGIN_TEXT: Record<string, string> = {
  CA_CERT_NOT_YET_VALID: '签名用的证书还没到生效时间——请过几分钟后再登录',
  CA_FINGERPRINT_MISMATCH: '签名用的证书与登录时选定的证书不一致——请重新选定证书后再登录',
  CA_SIGNER_COUNT: '签名里的签署者与预期不符——请用选定的证书重新签名',
};
const SCENE_TEXT: Record<VerificationScene, Record<string, string>> = {
  account: ACCOUNT_TEXT, binding: BINDING_TEXT, login: LOGIN_TEXT,
};
const UNKNOWN_TEXT = '原因不明——请重新签名；仍不通过请联系平台管理员';

/** 失败原因一句话。没带原因或原因不在表里也有话，不会把内部标识给出去 */
export function verificationFailureText(code?: string, scene: VerificationScene = 'account'): string {
  return (code && (SCENE_TEXT[scene][code] ?? ACCOUNT_TEXT[code])) || UNKNOWN_TEXT;
}

/** 带动作的整句：哪个动作的签名没通过验证，原因与做法 */
export function verificationFailedMessage(action: string, code?: string, scene: VerificationScene = 'account'): string {
  return `${action}未通过验证：${verificationFailureText(code, scene)}`;
}
