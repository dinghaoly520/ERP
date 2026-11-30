import { buildLogEntry } from './log-entry.util';
import { runWithLogContext } from '../logging/request-context.storage';

const makeReq = (overrides: any = {}) =>
  ({
    method: 'POST',
    originalUrl: '/api/bid/score?x=1',
    path: '/api/bid/score',
    url: '/api/bid/score?x=1',
    headers: { 'user-agent': 'Mozilla/5.0', 'x-portal': 'expert' },
    body: { password: 'secret', score: 90 },
    socket: {},
    ...overrides,
  }) as any;

describe('buildLogEntry', () => {
  it('已登录：取 sub/username/role；body 脱敏', () => {
    const req = makeReq({ user: { sub: 'u1', username: '张三', role: 'bid_expert' } });
    const e = buildLogEntry(req, 200, 15, null, 4096);
    expect(e.userId).toBe('u1');
    expect(e.username).toBe('张三');
    expect(e.role).toBe('bid_expert');
    expect(e.portal).toBe('expert'); // X-Portal 头
    expect(e.method).toBe('POST');
    expect(e.path).toBe('/api/bid/score');
    expect(e.query).toBe('x=1');
    expect(e.body).toEqual({ password: '***', score: 90 });
    expect(e.statusCode).toBe(200);
    expect(e.durationMs).toBe(15);
    expect(e.userAgent).toBe('Mozilla/5.0');
    expect(e.error).toBeNull();
  });

  it('未登录：userId null、role anonymous', () => {
    const e = buildLogEntry(makeReq(), 401, 3, null, 4096);
    expect(e.userId).toBeNull();
    expect(e.role).toBe('anonymous');
    expect(e.statusCode).toBe(401);
  });

  it('异常：error 存 [错误码] 中文原因，5xx 追加原文', () => {
    const e = buildLogEntry(makeReq({ user: { sub: 'u1', username: 'a', role: 'admin' } }), 500, 8, new Error('boom'), 4096);
    expect(e.error).toBe('[INTERNAL_ERROR] 服务器内部错误，请稍后重试或联系管理员 | 原始: boom');
    expect(e.statusCode).toBe(500);
  });

  it('无 X-Portal/Referer 时 portal 为 null', () => {
    const req = makeReq({ headers: { 'user-agent': 'ua' }, user: { sub: 'u1', username: 'a', role: 'admin' } });
    expect(buildLogEntry(req, 200, 1, null, 4096).portal).toBeNull();
  });

  it('验签后被拒：req.user 为空，身份取上下文；meta 带请求号、处理器、动作', () => {
    const req = makeReq({ handlerMeta: { handler: 'X.y', route: '/api/bid/score', action: '评分' } });
    const e = runWithLogContext(
      { requestId: '4be10a77', kind: 'http', startedAt: 0, identity: { userId: 'u1', username: 'Swhi-CGZX-05', role: 'staff', displayName: '彭强' } },
      () => buildLogEntry(req, 401, 3, new Error('x'), 4096),
    );
    expect(e).toMatchObject({ userId: 'u1', username: 'Swhi-CGZX-05', role: 'staff', meta: { requestId: '4be10a77', handler: 'X.y', route: '/api/bid/score', action: '评分' } });
  });

  it('没有上下文：meta 只有处理器信息；来源头进 meta.source', () => {
    const req = makeReq({ handlerMeta: { handler: 'X.y', route: '/api/bid/score', action: '评分' } });
    expect(buildLogEntry(req, 200, 1, null, 4096).meta).toEqual({ handler: 'X.y', route: '/api/bid/score', action: '评分' });
    const sourced = runWithLogContext({ requestId: '4be10a77', kind: 'http', startedAt: 0, source: 'mobile-3011' }, () => buildLogEntry(makeReq(), 200, 1, null, 4096));
    expect(sourced.meta).toEqual({ requestId: '4be10a77', source: 'mobile-3011' });
  });

  it('按路由登记的敏感键：回执令牌在查询串是 ***；其他路由的 t 原样', () => {
    const rsvp = makeReq({ method: 'GET', originalUrl: '/api/supplier/rsvp/verify?t=secret', path: '/api/supplier/rsvp/verify', url: '/api/supplier/rsvp/verify?t=secret', route: { path: '/api/supplier/rsvp/verify' } });
    expect(buildLogEntry(rsvp, 200, 1, null, 4096).query).toBe('t=***');
    const other = makeReq({ method: 'GET', originalUrl: '/api/other?t=1', path: '/api/other', url: '/api/other?t=1', route: { path: '/api/other' } });
    expect(buildLogEntry(other, 200, 1, null, 4096).query).toBe('t=1');
  });
});
