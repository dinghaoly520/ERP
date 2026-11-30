/**
 * 门户代理回源失败的文案与日志拆分。
 *
 * 回源失败时这里给出的文案会经页面级 toast 直接显示给访问者，所以只写中文分型说明；
 * 原始报错（fetch failed、connect ECONNREFUSED 127.0.0.1:4001 之类）只进服务端日志
 * （2026-11-30 报错直出用户检查清单 漏点 1）。
 *
 * apps/web/src/lib/upstream-failure.ts 是同一套判定的另一份副本（门户自包含约定，文案各自定义），
 * 改判定逻辑须两处同步。
 */

type ErrorLike = { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };

/** 连接建立失败的错误码：请求没有抵达后端（被拒、域名解析不出、路由不到、连接超时） */
const CONNECT_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** 请求是否没有抵达后端。Node fetch 的连接层失败固定是 TypeError('fetch failed')，原因挂在 cause.code */
export function isConnectFailure(err: unknown): boolean {
  const cause = (err as ErrorLike | null | undefined)?.cause;
  const code = (cause as ErrorLike | null | undefined)?.code;
  return typeof code === "string" && CONNECT_ERROR_CODES.has(code);
}

/** 回给页面的文案：连不上服务时说明原因，其余形态统一一句 */
export function upstreamFailureMessage(err: unknown): string {
  return isConnectFailure(err)
    ? "服务暂时不可用（无法连接服务），请稍后重试"
    : "服务暂时不可用，请稍后重试";
}

/** 只进服务端日志的原始报错：主消息加底层原因 */
export function upstreamFailureDetail(err: unknown): string {
  const e = err as ErrorLike | null | undefined;
  if (!e || typeof e !== "object") return String(err);
  const main = typeof e.message === "string" ? e.message : String(e);
  const causeMessage = (e.cause as ErrorLike | null | undefined)?.message;
  return typeof causeMessage === "string" ? `${main} / cause: ${causeMessage}` : main;
}
