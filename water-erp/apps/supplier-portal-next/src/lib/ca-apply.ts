/**
 * 四川CA 在线办证入口（2026-12-18 用户裁定）。入口只放「证书与U盾」页的绑定面板，
 * 点开在浏览器新窗口打开；不内嵌、不转到自家域名。
 *
 * - 两个网址写死在这里、不做成配置：这是供应商要去付钱、交企业资料的页面，地址不能被改。
 * - `?p=SSYC` 是蜀水云采专属标记，决定网厅的专属外观，链接须原样带着。办证的入口只能是首页：
 *   「证书新办」要先登录网厅（网厅自己的账号），没有直达新办的网址。
 * - 证书助手下载页不用登录，在网厅「下载中心」左侧第三个页签。
 */
export const SCCA_APPLY_URL = 'https://bss.scca.com.cn:8092/?p=SSYC#/';
export const SCCA_HELPER_DOWNLOAD_URL = 'https://bss.scca.com.cn:8092/?p=SSYC#/download-center';

/** 没绑定时的办理指引 */
export const APPLY_GUIDE = {
  title: '还没有U盾？',
  // 两句合并成一段（2026-12-21 用户裁定「合并到一排」）：为什么办、办完之后要做什么连成一句
  lead: '投标须使用四川CA签发的CA证书（存于U盾）。尚未办理的，请先在线办理；办理完成后，打开证书助手、插入U盾，再返回本页绑定。',
  applyLabel: '前往四川CA在线办理',
  helperLabel: '证书助手下载',
} as const;

/** 已绑定但证书过期时的换发提示 */
export const RENEW_HINT = {
  text: '请先到四川CA办理「证书更新」，拿到新证书后回到本页点「更换证书（换绑）」。',
  linkLabel: '前往四川CA在线办理',
} as const;

export type CaApplyHint = 'guide' | 'renew' | 'none';

/**
 * 绑定面板上出不出提示。证书有效时什么都不出（用户裁定：证书有效时不放换发链接）。
 *
 * - `loading`：绑定状态还没取到——先不出，免得已绑定的人刚进页面闪一下「还没有U盾？」。
 * - 没绑定：刚进页面（idle）、绑定失败（failed）出办理指引；办绑定的过程中、为换证书取消绑定成功那一步
 *   （unbound）不出——那一句话与「开始绑定」之间不留东西。
 * - 已绑定且证书过期：出换发提示；确认取消（unbind）、提交取消（revoking）那两步不出来挡路。
 */
export function applyHintFor(input: { loading: boolean; bound: boolean; expired: boolean; step: string }): CaApplyHint {
  if (input.loading) return 'none';
  if (!input.bound) return input.step === 'idle' || input.step === 'failed' ? 'guide' : 'none';
  if (input.expired && input.step !== 'unbind' && input.step !== 'revoking') return 'renew';
  return 'none';
}
