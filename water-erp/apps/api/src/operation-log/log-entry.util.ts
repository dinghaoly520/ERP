import { Request } from 'express';
import type { OperationLogEntry, OperationLogMeta } from './operation-log.types';
import { getClientIp } from '../common/client-ip.util';
import { portalFromRequest } from '../auth/portal-cookie';
import { sanitizeBody, sanitizeQueryString, truncateString } from './sanitize.util';
import { describeException, formatErrorForLog } from '../common/filters/describe-exception.util';
import { sensitiveKeysFor } from './sensitive-routes';
import { currentLogContext, identityFromToken, type LogContext } from '../logging/request-context.storage';
import { getHandlerMeta } from '../logging/request-meta.util';

const UA_MAX = 512;
const QUERY_MAX = 2048;

/** 从请求 + 响应元信息构建日志载荷（纯函数，便于单测）。ctx 缺省取当前请求上下文（AsyncLocalStorage）。 */
export function buildLogEntry(
  req: Request,
  statusCode: number,
  durationMs: number,
  error: unknown | null,
  bodyMaxBytes: number,
  ctx?: LogContext,
): OperationLogEntry {
  const logCtx = ctx ?? currentLogContext();
  // 身份：上下文里的（验签后写入）优先；没有再从 req.user 令牌载荷转——guard 拒绝的请求也能归到人
  const identity = logCtx?.identity ?? identityFromToken((req as any).user);
  const ua = req.headers['user-agent'];
  const referer = req.headers['referer'];
  const [path, query = ''] = (req as any).originalUrl?.split('?') ?? [req.path, ''];
  // 路由模式：元信息（守卫）优先，没有时退回 Express 挂上的路由模式；按路由登记的敏感键只在命中的路由上生效
  const route = getHandlerMeta(req)?.route ?? (req as any).route?.path;
  const sensitive = sensitiveKeysFor(req.method, route);
  const hm = getHandlerMeta(req);
  // meta：请求号与来源来自上下文，处理器三项来自元信息；全是 undefined 就不带这个键
  const meta: OperationLogMeta = {};
  if (logCtx?.requestId) meta.requestId = logCtx.requestId;
  if (hm?.handler) meta.handler = hm.handler;
  if (hm?.route) meta.route = hm.route;
  if (hm?.action) meta.action = hm.action;
  if (logCtx?.source) meta.source = logCtx.source;
  return {
    userId: identity?.userId ?? null,
    username: identity?.username ?? null,
    role: identity?.role ?? 'anonymous',
    portal: portalFromRequest(req) ?? null,
    method: req.method,
    path,
    query: query ? sanitizeQueryString(query, QUERY_MAX, sensitive.query) : null,
    body: sanitizeBody((req as any).body, bodyMaxBytes, { extraCredentialKeys: sensitive.body }),
    statusCode,
    durationMs,
    ipAddress: getClientIp(req),
    userAgent: ua ? truncateString(String(ua), UA_MAX) : null,
    referer: referer ? truncateString(String(referer), QUERY_MAX) : null,
    // error 存 [错误码] 中文原因（5xx 追加原文）——截 1024 字在 formatErrorForLog 内完成
    error: error ? formatErrorForLog(describeException(error)) : null,
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
}
