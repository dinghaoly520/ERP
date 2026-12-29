import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerException, ThrottlerStorage } from '@nestjs/throttler';
import { SiteMonitorViewController, viewThrottleTracker } from './site-monitor-view.controller';
import { hashToken } from './monitor-token.service';

/**
 * 观看端限流按观看者计、不按 IP（2026-12-29 终审修复：办公室 NAT 下按 IP 第 3 位观看者必 429）。
 *
 * 两层证据：
 *  1. 路由元数据——读的是 @nestjs/throttler 的元数据键（常量 + 限流器名，v6 写法 'THROTTLER:TRACKERdefault'，
 *     与 ThrottlerGuard 取值同源），不是读源码文本；tracker 函数本身按请求形状选键。
 *  2. 真 ThrottlerGuard 跑一遍——app.module 的全局 APP_GUARD 就是用 @nestjs/throttler 的 ThrottlerGuard 类，
 *     这里直接构造同一个类（只换掉存储为计数桩），证明路由级 getTracker 被它采纳、不需要另挂守卫或 @SkipThrottle。
 */

const handlerOf = (name: 'getView' | 'getSnapshot') => SiteMonitorViewController.prototype[name];
const trackerOf = (name: 'getView' | 'getSnapshot') =>
  Reflect.getMetadata('THROTTLER:TRACKERdefault', handlerOf(name)) as ((req: Record<string, any>) => string) | undefined;

/** 最小 ExecutionContext 桩：处理器/控制器指向真实元数据所在的那个方法，请求按用例给 */
function ctxFor(req: Record<string, any>, name: 'getView' | 'getSnapshot' = 'getSnapshot'): ExecutionContext {
  return {
    getHandler: () => handlerOf(name),
    getClass: () => SiteMonitorViewController,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ header: () => undefined }) }),
  } as unknown as ExecutionContext;
}

/** 计数桩：按 key 计次，超过 limit 即判阻塞（不起定时器，不占 jest 进程） */
function makeGuard(limit: number) {
  const counts = new Map<string, number>();
  const storage: ThrottlerStorage = {
    increment: async (key: string, _ttl: number, lim: number) => {
      const totalHits = (counts.get(key) ?? 0) + 1;
      counts.set(key, totalHits);
      return { totalHits, timeToExpire: 60, isBlocked: totalHits > lim, timeToBlockExpire: 60 };
    },
  };
  const guard = new ThrottlerGuard([{ ttl: 60_000, limit }], storage, new Reflector());
  void guard.onModuleInit();
  return { guard, counts };
}

const OFFICE_IP = '10.0.0.9'; // 办公室 NAT 出口

describe('观看端限流 tracker（按观看者计、不按 IP）', () => {
  it('两个观看端点都挂了路由级 getTracker；额度按观看者计（view ≥60/分、快照 ≥240/分）', () => {
    for (const [name, floor] of [['getView', 60], ['getSnapshot', 240]] as const) {
      expect(typeof trackerOf(name)).toBe('function');
      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handlerOf(name))).toBeGreaterThanOrEqual(floor);
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', handlerOf(name))).toBe(60_000);
    }
  });

  it('带 t → sha256(t)（明文不进键）；登录态 → u:<sub>；都没有 → 回落 IP；数组形态的 t 不认', () => {
    const tracker = trackerOf('getSnapshot')!;
    expect(tracker({ query: { t: 'abc' }, ip: OFFICE_IP })).toBe(`t:${hashToken('abc')}`);
    expect(tracker({ query: { t: 'abc' }, ip: OFFICE_IP })).not.toContain('abc');
    // 两条不同的链接两个桶；同一条链接不论从哪个 IP 来都是同一个桶（办公室 NAT 不再互相挤占）
    expect(tracker({ query: { t: 'xyz' }, ip: OFFICE_IP })).not.toBe(tracker({ query: { t: 'abc' }, ip: OFFICE_IP }));
    expect(tracker({ query: { t: 'abc' }, ip: '10.0.0.10' })).toBe(tracker({ query: { t: 'abc' }, ip: OFFICE_IP }));
    expect(tracker({ query: { t: 'abc' }, ip: OFFICE_IP, user: { sub: 'u1' } })).toBe(`t:${hashToken('abc')}`); // t 优先于登录态
    expect(tracker({ query: {}, ip: OFFICE_IP, user: { sub: 'u1' } })).toBe('u:u1');
    expect(tracker({ query: {}, ip: OFFICE_IP })).toBe(OFFICE_IP);
    expect(tracker({ query: { t: ['a', 'b'] }, ip: OFFICE_IP })).toBe(OFFICE_IP);
    expect(tracker({ query: { t: ['a', 'b'] }, ip: OFFICE_IP, user: { sub: 'u1' } })).toBe('u:u1');
    // view 端点同一把
    expect(trackerOf('getView')!({ query: { t: 'abc' }, ip: OFFICE_IP })).toBe(`t:${hashToken('abc')}`);
    expect(viewThrottleTracker({ query: { t: 'abc' }, ip: OFFICE_IP })).toBe(`t:${hashToken('abc')}`);
  });

  it('真 ThrottlerGuard 采纳路由级 getTracker：同一 IP 下链接 A 用满 240 次后，链接 B / 内部登录仍放行；链接 A 换 IP 也仍被限', async () => {
    const { guard } = makeGuard(240);
    const hit = (req: Record<string, any>) => guard.canActivate(ctxFor(req));
    const tokenA = { query: { t: 'link-A' }, ip: OFFICE_IP };

    // 链接 A 的持有者：240 次/分用满
    for (let i = 0; i < 240; i++) expect(await hit(tokenA)).toBe(true);
    await expect(hit(tokenA)).rejects.toThrow(ThrottlerException);

    // 同一办公室 IP 的第二位观看者（自己的链接 B）：不受 A 影响——这就是修 NAT 的那一点
    expect(await hit({ query: { t: 'link-B' }, ip: OFFICE_IP })).toBe(true);
    // 同一 IP 上内部通道的登录同事：自己的桶
    expect(await hit({ query: {}, ip: OFFICE_IP, user: { sub: 'u-staff' } })).toBe(true);
    // 链接 A 换一个 IP 继续：仍被限——桶跟着链接走，不跟着 IP 走
    await expect(hit({ query: { t: 'link-A' }, ip: '10.0.0.10' })).rejects.toThrow(ThrottlerException);
    // 匿名探测没有身份：回落 IP，与链接 A 的桶互不相干
    expect(await hit({ query: {}, ip: OFFICE_IP })).toBe(true);
  });

  it('view 端点同样经真守卫按观看者分桶（上限 60）', async () => {
    const { guard } = makeGuard(60);
    const hit = (req: Record<string, any>) => guard.canActivate(ctxFor(req, 'getView'));
    for (let i = 0; i < 60; i++) expect(await hit({ query: { t: 'link-A' }, ip: OFFICE_IP })).toBe(true);
    await expect(hit({ query: { t: 'link-A' }, ip: OFFICE_IP })).rejects.toThrow(ThrottlerException);
    expect(await hit({ query: { t: 'link-B' }, ip: OFFICE_IP })).toBe(true);
  });
});
