import type { Request } from 'express';
import type { Socket } from 'socket.io';
import { getClientIp } from '../common/client-ip.util';
import { portalFromHandshake } from '../bid/bid.gateway';
import type { LogContext } from './request-context.storage';

/**
 * WS 连接上下文（设计稿 6.2）：一条 WebSocket 连接的日志行首 `[ws=连接号]` 段的数据来源。
 * 连接号取 socket.id 前 8 位；门户与 IP 来自握手（与 HTTP 侧同一条 portalFromHandshake /
 * getClientIp 判定链）。握手对象残缺（无 handshake、无地址等）时相应字段省略，不抛异常——
 * 连接日志不应因握手信息不全而让连接处理路径炸掉。
 */
export function wsLogContext(socket: Socket): LogContext {
  const ctx: LogContext = {
    requestId: (socket.id ?? '').slice(0, 8),
    kind: 'ws',
    startedAt: Date.now(),
  };
  try {
    const portal = portalFromHandshake(socket);
    if (portal) ctx.portal = portal;
  } catch {
    // handshake 缺失/畸形时门户取不到就省略
  }
  try {
    // 握手头（x-forwarded-for 等，反代场景）+ 握手地址合成最小请求形态，
    // 复用 getClientIp 的取值与归一链（IPv6 回环→127.0.0.1 等）
    const handshake = socket.handshake as
      | { headers?: Record<string, unknown>; address?: string }
      | undefined;
    const ip = getClientIp({
      headers: handshake?.headers ?? {},
      socket: { remoteAddress: handshake?.address },
    } as unknown as Request);
    if (ip) ctx.ip = ip;
  } catch {
    // 握手信息残缺时 IP 省略
  }
  return ctx;
}
