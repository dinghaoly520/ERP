/**
 * 门户代理回源失败的文案与日志拆分（工作台）。
 *
 * 回源失败时这里给出的文案会经页面 toast 直接显示给操作人，所以只写中文；
 * 传输层原始报错（fetch failed、connect ECONNREFUSED 127.0.0.1:4001 之类）只进服务端日志
 * （2026-11-30 报错直出用户检查清单 漏点 2）。
 *
 * 文案口径沿用 2026-10-30 裁定「按真实原因分型、不得把超时报成后端服务未启动」：
 *  - 连不上（请求没有抵达后端）：如实说明后端服务未启动或不可达；
 *  - 其余：保持中性。这一支里除传输中断外，还可能是 fetch 自带的读超时（undici 默认 300 秒；
 *    按默认值推断，330 秒档位下它会先于代理计时器到点——未实测），不下结论才不会把超时串成
 *    别的原因；代理计时器到点的超时另有 504 分支。
 *
 * apps/supplier-portal-next/src/lib/upstream-failure.ts 是同一套判定的另一份副本（门户自包含约定，
 * 文案各自定义），改判定逻辑须两处同步。
 */

type ErrorLike = { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };

/** 连接建立失败的错误码：请求没有抵达后端（被拒、域名解析不出、路由不到、连接超时） */
const CONNECT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** 请求是否没有抵达后端。Node fetch 的连接层失败固定是 TypeError('fetch failed')，原因挂在 cause.code */
export function isConnectFailure(err: unknown): boolean {
  const cause = (err as ErrorLike | null | undefined)?.cause;
  const code = (cause as ErrorLike | null | undefined)?.code;
  return typeof code === 'string' && CONNECT_ERROR_CODES.has(code);
}

/** 回给页面的文案：连不上时说明原因，其余形态中性一句 */
export function upstreamFailureMessage(err: unknown): string {
  return isConnectFailure(err)
    ? '后端连接失败：后端服务未启动或不可达，请稍后重试或联系管理员'
    : '后端请求失败，请稍后重试';
}

/** 只进服务端日志的原始报错：主消息加底层原因 */
export function upstreamFailureDetail(err: unknown): string {
  const e = err as ErrorLike | null | undefined;
  if (!e || typeof e !== 'object') return String(err);
  const main = typeof e.message === 'string' ? e.message : String(e);
  const causeMessage = (e.cause as ErrorLike | null | undefined)?.message;
  return typeof causeMessage === 'string' ? `${main} / cause: ${causeMessage}` : main;
}
