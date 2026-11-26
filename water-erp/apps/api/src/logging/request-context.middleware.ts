import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { portalFromRequest } from '../auth/portal-cookie';
import { portalSourceOf } from '../common/portal-source.util';
import { getClientIp } from '../common/client-ip.util';
import { runWithLogContext } from './request-context.storage';

/**
 * 请求上下文中间件：为到达它的请求生成请求号、写响应头，并在上下文内放行——其后的守卫、
 * 拦截器、控制器与它们触发的业务日志都带着同一份请求号、门户、来源与 IP。
 *
 * 到不了这里的有两类，它们的日志没有请求上下文段：一是被挂在 Nest 之前的 json/urlencoded
 * 解析器直接拒掉的（400 JSON 格式错、413 超限）；二是全局前缀 /api 之外的路径
 * （挂载面见 AppModule.configure）。
 *
 * 请求号由服务端生成，不读入站的 `X-Request-Id`：它是把一次请求的日志串起来的依据，
 * 交给调用方指定就能冒用别的请求的号。
 */
export function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  // 4 字节 = 8 位十六进制
  const requestId = randomBytes(4).toString('hex');
  // 必须在放行前写：放行后响应可能已经发出，再写头会抛 ERR_HTTP_HEADERS_SENT
  res.setHeader('X-Request-Id', requestId);
  runWithLogContext(
    {
      requestId,
      kind: 'http',
      startedAt: Date.now(),
      portal: portalFromRequest(req),
      source: portalSourceOf(req),
      ip: getClientIp(req),
    },
    next,
  );
}
