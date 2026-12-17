/**
 * 取消 CA 证书绑定（2026-12-16）——「证书与U盾」页绑定面板上「取消绑定」那一步调的接口。
 *
 * 两步：先验登录密码（动作是「取消绑定」，服务端据此签发一次性凭据），再带着凭据取消这条绑定。
 * U 盾不在手边也能办：只要登录密码，不用 U 盾签名。
 * 有在途业务（已投递未开标的标书、未签的回执、未完成的开标确认）时服务端会拦下，
 * 页面照接口给的话显示原因。
 *
 * 接口层由调用方传入：这个文件不碰路由与请求，行为可以直接测。
 */
export interface CaUnbindApi {
  caReauth(data: { password: string; action: string; targetBindingId?: string; expectedActiveBindingId?: string }): Promise<{ credentialProofId: string }>;
  caRevokeCert(bindingId: string, credentialProofId: string): Promise<unknown>;
}

/** 确认取消绑定那一步上的后果说明。与同页「尚未绑定 CA 证书……」那句用的是同一对说法 */
export const UNBIND_CONSEQUENCE = '取消绑定后，不能使用 CA 证书登录供应商门户，也不能参与双信封投标；重新绑定后恢复。';

/**
 * 换证书走的是「先取消当前绑定，再绑定新证书」（2026-12-16 用户选定）：从「更换证书（换绑）」进确认一步时，
 * 开头先说这一句——不说的话，点的是「更换证书」、看到的却是「取消绑定后不能……」，对不上。
 */
export const REPLACE_LEAD_IN = '更换证书要先取消当前绑定，取消后再绑定新的 CA 证书。';

/** 为了换证书取消绑定成功之后的那一句：接下来做什么（新证书多半在另一把盾上，所以不自动跳进绑定流程） */
export const REPLACE_NEXT = '可以绑定新的 CA 证书了——请插入要绑定的 U盾，再点「开始绑定」。';

/**
 * 取消一条生效中的 CA 证书绑定。两步里任何一步没成功，错误原样抛出；密码没通过时不会发起取消绑定。
 * `bindingId`：要取消的那条绑定——面板上显示的那一条。
 */
export async function unbindCaBinding(api: CaUnbindApi, args: { bindingId: string; password: string }): Promise<void> {
  const proof = await api.caReauth({
    password: args.password,
    action: 'revoke',
    targetBindingId: args.bindingId,
    expectedActiveBindingId: args.bindingId,
  });
  await api.caRevokeCert(args.bindingId, proof.credentialProofId);
}
