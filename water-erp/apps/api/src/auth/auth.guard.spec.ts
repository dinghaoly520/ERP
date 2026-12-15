import { UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from './auth.guard';
import { currentLogContext, runWithLogContext } from '../logging/request-context.storage';

const payload = { sub: 'u1', username: 'Swhi-CGZX-05', role: 'staff', sid: 'sid-old' };
const userRow = (over: Record<string, unknown> = {}) =>
  ({ isActive: true, isFrozen: false, isTempExpert: false, webSessionId: 'sid-old', passwordChangedAt: null, displayName: '彭强', role: 'staff', ...over });
function handler() {}
class Guarded {}

function setup(row: unknown, tokenOver: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const prisma = { user: { findUnique: jest.fn().mockResolvedValue(row) }, bidExpert: { count: jest.fn().mockResolvedValue(1) } };
  const jwt = { verifyAsync: jest.fn().mockResolvedValue({ ...payload, ...tokenOver }) };
  const guard = new AuthGuard(jwt as any, new Reflector(), prisma as any);
  const req: any = { method: 'GET', path: '/api/user-settings', headers: { 'x-web-token': 'tok', 'x-portal': 'web', ...headers }, cookies: {} };
  const ctx: any = { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => handler, getClass: () => Guarded };
  return { guard, req, ctx, prisma, jwt };
}
const inRequest = (fn: () => Promise<unknown>) => {
  const seen: Array<ReturnType<typeof currentLogContext>> = [];
  const run = runWithLogContext({ requestId: '4be10a77', kind: 'http', startedAt: 0 }, async () => { await fn(); seen.push(currentLogContext()); });
  return run.then(() => seen[0]);
};

describe('AuthGuard 记日志身份（设计稿 6.2）', () => {
  it('查到用户就记身份：被顶下线的 401 也看得出是谁；同一次查询带出姓名', async () => {
    const { guard, ctx, prisma } = setup(userRow({ webSessionId: 'sid-new' }));
    const seen = await inRequest(() => expect(guard.canActivate(ctx)).rejects.toMatchObject({ response: { code: 'SESSION_REPLACED' } }));
    expect(seen?.identity).toEqual({ userId: 'u1', username: 'Swhi-CGZX-05', role: 'staff', displayName: '彭强' });
    expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ displayName: true }) }));
  });

  it('验签失败不记身份', async () => {
    const { guard, ctx, jwt } = setup(userRow());
    jwt.verifyAsync.mockRejectedValue(new Error('bad token'));
    const seen = await inRequest(() => expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException));
    expect(seen?.identity).toBeUndefined();
  });

  it('校验通过：req.user 照旧挂载，身份同样记下', async () => {
    const { guard, req, ctx } = setup(userRow());
    const seen = await inRequest(() => expect(guard.canActivate(ctx)).resolves.toBe(true));
    expect(req.user).toEqual(payload);
    expect(seen?.identity).toMatchObject({ userId: 'u1', role: 'staff' });
  });
});

describe('AuthGuard 以库内角色覆盖令牌角色（审计第 6 处 P5-1）', () => {
  it('回查时多取 role；令牌 admin、库内已降为 staff → req.user.role 与日志身份都是 staff', async () => {
    const { guard, req, ctx, prisma } = setup(userRow({ role: 'staff' }), { role: 'admin' });
    const seen = await inRequest(() => expect(guard.canActivate(ctx)).resolves.toBe(true));
    expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ role: true }) }));
    expect(req.user).toEqual({ ...payload, role: 'staff' });
    expect(seen?.identity).toMatchObject({ userId: 'u1', role: 'staff' });
  });

  it('端口角色校验按库内角色：令牌 staff、库内改为 supplier、请求来自采购管理端 → 403 PORT_ROLE_MISMATCH', async () => {
    const { guard, ctx } = setup(userRow({ role: 'supplier' }), { role: 'staff' });
    const seen = await inRequest(() => expect(guard.canActivate(ctx)).rejects.toMatchObject({ response: { code: 'PORT_ROLE_MISMATCH' } }));
    expect(seen?.identity).toMatchObject({ userId: 'u1', role: 'supplier' });
  });

  it('角色变化但仍在该端口允许集内（staff → leader）→ 照常放行，挂的是库内角色', async () => {
    const { guard, req, ctx } = setup(userRow({ role: 'leader' }), { role: 'staff' });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.user.role).toBe('leader');
  });

  it('库内无此账号：沿用令牌角色记日志身份后照旧 401', async () => {
    const { guard, ctx } = setup(null);
    const seen = await inRequest(() => expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException));
    expect(seen?.identity).toMatchObject({ userId: 'u1', role: 'staff' });
  });
});
