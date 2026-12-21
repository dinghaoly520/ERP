import { Reflector } from '@nestjs/core';
import { AuthService } from './auth.service';
import { AuthGuard } from './auth.guard';
import { SESSION_IDLE_TIMEOUT_MS, parseIdleMs, idleRevokedKey, IDLE_REVOKED_TTL_SECONDS } from './session-idle-timeout';
import { runWithLogContext } from '../logging/request-context.storage';

describe('长时间未操作自动下线 · 常量与解析', () => {
  it('阈值为 3 小时（用户裁定，写死常量）', () => {
    expect(SESSION_IDLE_TIMEOUT_MS).toBe(3 * 60 * 60 * 1000);
  });

  it('吊销标记 TTL 为 24 小时，键按用户隔离', () => {
    expect(IDLE_REVOKED_TTL_SECONDS).toBe(24 * 60 * 60);
    expect(idleRevokedKey('u1')).toBe('auth:idle-revoked:u1');
  });

  it('合法数值原样解析（向下取整）', () => {
    expect(parseIdleMs('0')).toBe(0);
    expect(parseIdleMs('12345678')).toBe(12345678);
    expect(parseIdleMs(`${SESSION_IDLE_TIMEOUT_MS}`)).toBe(SESSION_IDLE_TIMEOUT_MS);
    expect(parseIdleMs('1000.9')).toBe(1000);
  });

  it('缺失/非数字/负数回 null——不判定，旧客户端行为不变', () => {
    expect(parseIdleMs(undefined)).toBeNull();
    expect(parseIdleMs(null)).toBeNull();
    expect(parseIdleMs('')).toBeNull();
    expect(parseIdleMs('abc')).toBeNull();
    expect(parseIdleMs('-1')).toBeNull();
    expect(parseIdleMs('NaN')).toBeNull();
    expect(parseIdleMs('Infinity')).toBeNull();
  });

  it('超封顶（30 天）钳到上限，防溢出与脏值', () => {
    expect(parseIdleMs(String(30 * 24 * 3600 * 1000 + 999))).toBe(30 * 24 * 3600 * 1000);
    expect(parseIdleMs('1e18')).toBe(30 * 24 * 3600 * 1000);
  });
});

describe('AuthService.revokeSessionForIdle 长时间未操作吊销（2026-12-21）', () => {
  const makeService = (over: { redis?: unknown; gateway?: { evictUser: jest.Mock }; auditRejects?: boolean } = {}) => {
    const prisma = {
      user: { update: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn(over.auditRejects ? () => Promise.reject(new Error('audit down')) : () => Promise.resolve({})) },
    };
    const svc = new AuthService(
      prisma as any,
      { sign: jest.fn().mockReturnValue('token') } as any,
      {} as any,
      over.redis as any,
      undefined,
      over.gateway as any,
    );
    return { svc, prisma, redis: over.redis as any, gateway: over.gateway };
  };

  it('清会话列 + 写 24h 标记 + 驱逐 WS 订阅 + 审计留痕（口径对齐登出）', async () => {
    const redis = { set: jest.fn().mockResolvedValue('OK') };
    const gateway = { evictUser: jest.fn() };
    const { svc, prisma } = makeService({ redis, gateway });
    await svc.revokeSessionForIdle('u1', { ip: '10.0.0.1', userAgent: 'jest' });
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { webSessionId: null } });
    expect(redis.set).toHaveBeenCalledWith(idleRevokedKey('u1'), expect.any(String), 'EX', IDLE_REVOKED_TTL_SECONDS);
    expect(gateway.evictUser).toHaveBeenCalledWith('u1');
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: 'u1', action: 'SESSION_IDLE_TIMEOUT', resourceType: 'auth', ipAddress: '10.0.0.1', userAgent: 'jest' }),
      }),
    );
  });

  it('Redis 未注入 → 跳过标记，吊销照常完成', async () => {
    const { svc, prisma } = makeService({});
    await expect(svc.revokeSessionForIdle('u1', { ip: null, userAgent: null })).resolves.toBeUndefined();
    expect(prisma.user.update).toHaveBeenCalledTimes(1);
  });

  it('标记写失败 / 审计写失败均 best-effort：不抛错，吊销已生效', async () => {
    const redis = { set: jest.fn().mockRejectedValue(new Error('redis down')) };
    const { svc } = makeService({ redis, auditRejects: true });
    await expect(svc.revokeSessionForIdle('u1', { ip: null, userAgent: null })).resolves.toBeUndefined();
  });
});

describe('AuthGuard 闲置吊销标记 → 401 文案区分（失败路径）', () => {
  const payload = { sub: 'u1', username: 'Swhi-CGZX-05', role: 'staff', sid: 'sid-old' };
  const userRow = (over: Record<string, unknown> = {}) =>
    ({ isActive: true, isFrozen: false, isTempExpert: false, webSessionId: null, passwordChangedAt: null, displayName: '彭强', role: 'staff', ...over });
  function handler() {}
  class Guarded {}
  const setup = (redisGet: jest.Mock | null) => {
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(userRow()) }, bidExpert: { count: jest.fn().mockResolvedValue(1) } };
    const jwt = { verifyAsync: jest.fn().mockResolvedValue({ ...payload }) };
    const redis = redisGet ? { get: redisGet } : undefined;
    const guard = new AuthGuard(jwt as any, new Reflector(), prisma as any, undefined, redis as any);
    const req: any = { method: 'GET', path: '/api/user-settings', headers: { 'x-web-token': 'tok', 'x-portal': 'web' }, cookies: {} };
    const ctx: any = { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => handler, getClass: () => Guarded };
    return { guard, ctx };
  };
  const run = (p: () => Promise<unknown>) => runWithLogContext({ requestId: 'idle1', kind: 'http', startedAt: 0 }, p);

  it('会话列已清且标记命中 → 401 SESSION_IDLE_TIMEOUT（中文文案）', async () => {
    const { guard, ctx } = setup(jest.fn().mockResolvedValue('2026-12-21T00:00:00.000Z'));
    await run(() => expect(guard.canActivate(ctx)).rejects.toMatchObject({
      response: { code: 'SESSION_IDLE_TIMEOUT', error: '您已长时间未操作，系统已自动退出登录' },
    }));
  });

  it('标记未命中（过期/未吊销）→ 回落通用 SESSION_REPLACED「登录已失效」', async () => {
    const { guard, ctx } = setup(jest.fn().mockResolvedValue(null));
    await run(() => expect(guard.canActivate(ctx)).rejects.toMatchObject({
      response: { code: 'SESSION_REPLACED', error: '登录已失效，请重新登录' },
    }));
  });

  it('Redis 故障 / 未注入 → 降级为通用文案，不影响 401 本身', async () => {
    const { guard, ctx } = setup(jest.fn().mockRejectedValue(new Error('redis down')));
    await run(() => expect(guard.canActivate(ctx)).rejects.toMatchObject({ response: { code: 'SESSION_REPLACED' } }));
    const noRedis = setup(null);
    await run(() => expect(noRedis.guard.canActivate(noRedis.ctx)).rejects.toMatchObject({ response: { code: 'SESSION_REPLACED' } }));
  });

  it('会话列非空（他处重登）→ 不查标记，照旧「其他设备登录」', async () => {
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue({ ...userRow(), webSessionId: 'sid-new' }) }, bidExpert: { count: jest.fn().mockResolvedValue(1) } };
    const jwt = { verifyAsync: jest.fn().mockResolvedValue({ ...payload }) };
    const redis = { get: jest.fn() };
    const guard = new AuthGuard(jwt as any, new Reflector(), prisma as any, undefined, redis as any);
    const req: any = { method: 'GET', path: '/api/user-settings', headers: { 'x-web-token': 'tok', 'x-portal': 'web' }, cookies: {} };
    const ctx: any = { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => handler, getClass: () => Guarded };
    await run(() => expect(guard.canActivate(ctx)).rejects.toMatchObject({ response: { code: 'SESSION_REPLACED', error: '该账号已在其他设备登录，请重新登录' } }));
    expect(redis.get).not.toHaveBeenCalled();
  });
});
