/**
 * CA 证书绑定状态的统一判据（能力接口 GET /api/ca/capabilities）。
 *
 * 绑定向导、U盾页、提交页、补传卡都从这里取，别再各自读接口字段。
 * 2026-12-02 之前提交页自己判：先看接口的「可投递方式」里有没有加密投递——那个字段要
 * 「已绑证书」且「开关开」才列，平台全面开放后它只会在没绑证书时为假，于是没绑证书的
 * 供应商全被说成「平台没开放」，真正该出现的「请先绑定」走不到。
 * 投递的硬前置只有一个：已绑定 CA 证书。
 */

/** 当前生效的绑定里，本门户用到的字段 */
export interface CaActiveBinding {
  id?: string;
  kind: 'ca' | 'legacy';
  signingCert?: { serialHex?: string; subject?: string; notAfter?: string; sha256Fingerprint?: string } | null;
  encryptionCert?: { serialHex?: string; subject?: string; notAfter?: string } | null;
}

/**
 * 当前生效的绑定是不是 CA 证书绑定。没绑、或还是旧的绑定方式，都返回 null。
 * 接口对 CA 证书绑定回 provider='scca' 且 kind='ca'，两个条件同真同假，一并核对。
 * 入参不设类型：这是对接口返回值的运行时判断，页面拿来就能用。
 */
export function getActiveCaBinding(caps: unknown): CaActiveBinding | null {
  const capsLike = caps as { provider?: unknown; activeBinding?: CaActiveBinding | null } | null | undefined;
  const binding = capsLike?.activeBinding;
  return capsLike?.provider === 'scca' && binding?.kind === 'ca' ? binding : null;
}

/** 签名证书指纹——提交、补传靠它选盾和组装信封；缺了、或不是字符串，返回 null */
export function getSigningCertFingerprint(binding: unknown): string | null {
  const fingerprint = (binding as CaActiveBinding | null | undefined)?.signingCert?.sha256Fingerprint;
  return typeof fingerprint === 'string' && fingerprint ? fingerprint : null;
}

/**
 * 签名证书是不是已经过了失效时间。
 * 绑定不会跟着证书过期而失效——证书过期后接口照样回「已绑定」，提交页、证书页要自己看这一条，否则
 * 供应商会看到「可以投」，填完、传完才被接口拒。
 * 接口那边有两道闸，边界不完全一样：新方式的投递、补传在验签服务里按服务器时间比，过了失效时间才拒；
 * 旧方式投递按绑定行上的失效时间拦——CA 绑定行不写那一列，实际不拦（旧方式仍在放行是本地票 136m）。
 * 这里取严的一头：失效时间不晚于当前时间即算过期。与验签服务只在恰好等于失效时间的那一毫秒上不同
 * （那时页面已说过期、接口还放行），早说一毫秒，不影响使用。
 * 没有失效时间、或读不出来，都不算过期——页面不替接口误拦，最终由接口把关。
 */
export function isSigningCertExpired(binding: unknown, nowMs: number): boolean {
  const raw = (binding as CaActiveBinding | null | undefined)?.signingCert?.notAfter;
  if (typeof raw !== 'string' || !raw) return false;
  const notAfter = new Date(raw).getTime();
  return !Number.isNaN(notAfter) && notAfter <= nowMs;
}
