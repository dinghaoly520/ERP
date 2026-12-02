/**
 * 「证书与U盾」页顶部那排卡上的文字（2026-12-02，本地票 136k 第二批）。
 *
 * 卡上的副行回答看这页的人的问题——这个状态对我意味着什么、我要做什么。
 * 不放技术细节：连接地址、修订号是给排查问题的人看的，供应商看不懂也用不上。
 * 绑没绑、证书过没过期都从 lib/ca-binding 的共用判据取（与提交页、绑定向导、补传卡同一处）。
 */
import dayjs from 'dayjs';
import { getActiveCaBinding, isSigningCertExpired } from './ca-binding';

/**
 * 「本机连接」卡的副行：检测中、在线、离线各说各的。
 * 「在线」只说明连上了本机的证书助手——探测只开一条到助手的连接，不查有没有插 U盾——
 * 所以不能说成「可以读取 U盾」，只说插好之后能做什么。
 */
export function connectionSub(online: boolean | null): string {
  if (online === null) return '正在检测本机的证书助手';
  return online ? '插好 U盾 即可读取证书并签名' : '请打开证书助手并插入 U盾';
}

/**
 * 「绑定状态」卡的副行与数值的颜色。
 * 绑定不会跟着证书过期而失效——证书过期后这里照样是「已绑定」，所以要看证书的失效时间：
 * 过期了就不能还标绿，副行要说出该做什么（与提交页「绑定的证书已过期」同一判据）。
 */
export function bindingStatusCard(caps: unknown, nowMs: number): { sub: string; tone?: 'success' | 'warning' } {
  const binding = getActiveCaBinding(caps);
  if (!binding) return { sub: '绑定后可用 CA 证书登录与投标' };
  // 做法分两步，与提交页、接口的提示用同一组词：先向证书发放机构换发新证书，再回这一页重新绑定
  if (isSigningCertExpired(binding, nowMs)) return { sub: '证书已过期，请换发新证书后重新绑定', tone: 'warning' };
  return { sub: '可用 CA 证书登录与投标', tone: 'success' };
}

/** 证书卡上的有效期文字：到哪天、还剩几天；过期了说哪天过期 */
export function certValidityText(notAfter: string | null | undefined, nowMs: number): { text: string; expired: boolean } {
  if (!notAfter) return { text: '绑定后显示', expired: false };
  const until = dayjs(notAfter);
  if (!until.isValid()) return { text: '有效期未知', expired: false };
  // 过没过期与 isSigningCertExpired 同口径：失效时间不晚于当前时间即算过期（不足一天按一天算）
  const msLeft = until.valueOf() - nowMs;
  if (msLeft <= 0) return { text: `已于 ${until.format('YYYY-MM-DD')} 过期`, expired: true };
  const daysLeft = Math.ceil(msLeft / 86400000);
  return { text: `有效期至 ${until.format('YYYY-MM-DD')}（剩 ${daysLeft} 天）`, expired: false };
}

/**
 * 「CA 证书绑定」面板在已绑定时的样子（同一页下面绑定向导的那块）。证书过期后绑定还在生效，
 * 这块不能还用绿色的「已绑定 CA 证书」配一个已经过去的「有效期至」——与上面那张「绑定状态」卡对着说。
 * 没有失效时间时不给有效期文字（照旧不显示）。
 */
export function boundPanel(
  notAfter: string | null | undefined,
  nowMs: number,
): { expired: boolean; title: string; validity: string | null } {
  if (!notAfter) return { expired: false, title: '已绑定 CA 证书', validity: null };
  const validity = certValidityText(notAfter, nowMs);
  return { expired: validity.expired, title: validity.expired ? '绑定的证书已过期' : '已绑定 CA 证书', validity: validity.text };
}
