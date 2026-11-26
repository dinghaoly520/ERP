import type { Request, Response } from 'express';
import type { Socket } from 'socket.io';
import { currentLogContext, identityFromToken, noteLogIdentity, runWithLogContext } from './request-context.storage';
import { requestContextMiddleware } from './request-context.middleware';
import { wsLogContext } from './ws-context.util';
import type { LogContext } from './request-context.storage';

describe('请求上下文（2026-11-26 日志完善）', () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));

  it('runWithLogContext 内取得到、外取不到，跨 await 仍在', async () => {
    expect(currentLogContext()).toBeUndefined();
    await runWithLogContext({ requestId: 'aaaa1111', kind: 'http', startedAt: 1 }, async () => {
      await tick();
      expect(currentLogContext()?.requestId).toBe('aaaa1111');
    });
    expect(currentLogContext()).toBeUndefined();
  });

  it('并发请求互不串线', async () => {
    const seen: Record<string, string | undefined> = {};
    await Promise.all([
      runWithLogContext({ requestId: 'aaaa1111', kind: 'http', startedAt: 1 }, async () => { await tick(); await tick(); seen.a = currentLogContext()?.requestId; }),
      runWithLogContext({ requestId: 'bbbb2222', kind: 'http', startedAt: 1 }, async () => { await tick(); seen.b = currentLogContext()?.requestId; }),
    ]);
    expect(seen).toEqual({ a: 'aaaa1111', b: 'bbbb2222' });
  });

  it('noteLogIdentity 并入当前上下文；上下文外什么也不做', () => {
    const ctx: LogContext = { requestId: 'aaaa1111', kind: 'http' as const, startedAt: 1 };
    runWithLogContext(ctx, () => noteLogIdentity({ userId: 'u1', username: 'a', role: 'staff' }));
    expect(ctx.identity).toEqual({ userId: 'u1', username: 'a', role: 'staff' });
    expect(() => noteLogIdentity({ userId: 'u1', username: 'a', role: 'staff' })).not.toThrow();
  });

  it('identityFromToken：缺 sub 返回 undefined；缺 username 用 sub 顶替', () => {
    expect(identityFromToken(null)).toBeUndefined();
    expect(identityFromToken({ sub: 'u1' })).toEqual({ userId: 'u1', username: 'u1', role: null });
    expect(identityFromToken({ sub: 'u1', username: 'a', role: 'staff', displayName: '彭强' }))
      .toEqual({ userId: 'u1', username: 'a', role: 'staff', displayName: '彭强' });
  });

  it('中间件：写响应头，在上下文内放行（请求号 8 位十六进制、门户、来源、IP）', () => {
    const req = { headers: { 'x-portal': 'web', 'x-portal-source': 'mobile-3011', 'x-forwarded-for': '10.60.3.17, 10.0.0.1' }, socket: {} } as unknown as Request;
    const res = { setHeader: jest.fn() } as unknown as Response;
    let seen: ReturnType<typeof currentLogContext>;
    const before = Date.now();
    requestContextMiddleware(req, res, () => { seen = currentLogContext(); });
    expect(res.setHeader).toHaveBeenCalledTimes(1);
    const [header, value] = (res.setHeader as jest.Mock).mock.calls[0];
    expect(header).toBe('X-Request-Id');
    expect(value).toMatch(/^[0-9a-f]{8}$/);
    expect(seen).toMatchObject({ requestId: value, kind: 'http', portal: 'web', source: 'mobile-3011', ip: '10.60.3.17' });
    expect(seen!.startedAt).toBeGreaterThanOrEqual(before);
    expect(currentLogContext()).toBeUndefined();
  });

  it('中间件：不信任入站的 X-Request-Id', () => {
    const req = { headers: { 'x-request-id': 'deadbeef' }, socket: {} } as unknown as Request;
    const res = { setHeader: jest.fn() } as unknown as Response;
    requestContextMiddleware(req, res, () => undefined);
    expect((res.setHeader as jest.Mock).mock.calls[0][1]).not.toBe('deadbeef');
  });
});

describe('WS 连接上下文（设计稿 6.2）', () => {
  it('连接号取 socket.id 前 8 位，门户与地址来自握手', () => {
    const socket = { id: 'QP3Ddd94EfV5L5YYAAFN', handshake: { headers: { 'x-portal': 'web' }, address: '::1', query: {} } } as unknown as Socket;
    expect(wsLogContext(socket)).toMatchObject({ requestId: 'QP3Ddd94', kind: 'ws', portal: 'web', ip: '127.0.0.1' });
  });

  it('握手信息残缺时相应字段省略，不抛异常', () => {
    expect(wsLogContext({ id: 'sock-1' } as unknown as Socket)).toMatchObject({ requestId: 'sock-1', kind: 'ws' });
  });
});
