import 'reflect-metadata';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { ExecutionContext, Type } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerException, ThrottlerGuard, ThrottlerStorage } from '@nestjs/throttler';
import {
  IP_THROTTLE_LIMIT,
  IP_THROTTLER_NAME,
  SITE_MONITOR_IP_THROTTLER,
  SiteMonitorViewController,
  siteMonitorIpThrottleSkipIf,
  viewThrottleTracker,
} from './site-monitor-view.controller';
import { hashToken } from './monitor-token.service';

/**
 * 观看端限流两层（2026-12-29 终审修复 + 终审复审）：
 *  - default 按观看者计（带 t → sha256(t)、登录态 → u:<sub>、都没有 → IP）——修办公室 NAT 下按 IP 第 3 位必 429；
 *  - ip 按 IP 总上限 3600/分（不论 t 是否有效）——堵「轮换随机 t 值每请求换一个桶、无限打 tokens.validate 查库」的旁路。
 *
 * 两层证据：
 *  1. 路由元数据——读的是 @nestjs/throttler 的元数据键（常量 + 限流器名，v6 写法 'THROTTLER:TRACKERdefault' / 'THROTTLER:LIMITip'，
 *     与 ThrottlerGuard 取值同源），不是读源码文本；tracker 函数本身按请求形状选键。
 *  2. 真 ThrottlerGuard 跑一遍——app.module 的全局 APP_GUARD 就是用 @nestjs/throttler 的 ThrottlerGuard 类，
 *     这里直接构造同一个类（只换掉存储为计数桩），证明路由级 getTracker / 具名限流器 / skipIf 作用域都被它采纳，
 *     不需要另挂守卫或 @SkipThrottle。另有一条绊线钉住 app.module 确实注册了具名限流器（没注册=路由上的 ip 条目是空的）。
 */

const handlerOf = (name: 'getView' | 'getSnapshot') => SiteMonitorViewController.prototype[name];
const trackerOf = (name: 'getView' | 'getSnapshot') =>
  Reflect.getMetadata('THROTTLER:TRACKERdefault', handlerOf(name)) as ((req: Record<string, any>) => string) | undefined;

/** 最小 ExecutionContext 桩：处理器/控制器指向真实元数据所在的那个方法，请求按用例给；klass 用来演「别的控制器」 */
function ctxFor(req: Record<string, any>, name: 'getView' | 'getSnapshot' = 'getSnapshot', klass: Type<unknown> = SiteMonitorViewController): ExecutionContext {
  return {
    getHandler: () => handlerOf(name),
    getClass: () => klass,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ header: () => undefined }) }),
  } as unknown as ExecutionContext;
}

/** 计数桩：按 key 计次，超过 limit 即判阻塞（不起定时器，不占 jest 进程） */
function makeStorage() {
  const counts = new Map<string, number>();
  const storage: ThrottlerStorage = {
    increment: async (key: string, _ttl: number, lim: number) => {
      const totalHits = (counts.get(key) ?? 0) + 1;
      counts.set(key, totalHits);
      return { totalHits, timeToExpire: 60, isBlocked: totalHits > lim, timeToBlockExpire: 60 };
    },
  };
  return { storage, counts };
}

/** 只挂 default 一层的守卫（看按观看者那层的行为） */
function makeGuard(limit: number) {
  const { storage, counts } = makeStorage();
  const guard = new ThrottlerGuard([{ ttl: 60_000, limit }], storage, new Reflector());
  void guard.onModuleInit();
  return { guard, counts };
}

/** 与 app.module 同构的守卫：全局 default（120/分，被路由级覆盖）+ 具名 ip（SITE_MONITOR_IP_THROTTLER） */
function makeDualGuard() {
  const { storage, counts } = makeStorage();
  const guard = new ThrottlerGuard([{ ttl: 60_000, limit: 120 }, SITE_MONITOR_IP_THROTTLER], storage, new Reflector());
  void guard.onModuleInit();
  return { guard, counts };
}

const OFFICE_IP = '10.0.0.9'; // 办公室 NAT 出口
class SomeOtherController {}

describe('观看端限流 tracker（按观看者计、不按 IP）', () => {
  it('两个观看端点都挂了路由级 getTracker；额度按观看者计（view ≥60/分、快照 ≥240/分（提频后 1200/分））', () => {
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

  it('真 ThrottlerGuard 采纳路由级 getTracker：同一 IP 下链接 A 用满额度后，链接 B / 内部登录仍放行；链接 A 换 IP 也仍被限', async () => {
    const routeLimit = Reflect.getMetadata('THROTTLER:LIMITdefault', handlerOf('getSnapshot')) as number; // 提频后随路由走（1200/分）
    const { guard } = makeGuard(routeLimit);
    const hit = (req: Record<string, any>) => guard.canActivate(ctxFor(req));
    const tokenA = { query: { t: 'link-A' }, ip: OFFICE_IP };

    // 链接 A 的持有者：额度用满
    for (let i = 0; i < routeLimit; i++) expect(await hit(tokenA)).toBe(true);
    await expect(hit(tokenA)).rejects.toThrow(ThrottlerException);

    // 同一办公室 IP 的第二位观看者（自己的链接 B）：不受 A 影响——这就是修 NAT 的那一点
    expect(await hit({ query: { t: 'link-B' }, ip: OFFICE_IP })).toBe(true);
    // 同一 IP 上内部通道的登录同事：自己的桶
    expect(await hit({ query: {}, ip: OFFICE_IP, user: { sub: 'u-staff' } })).toBe(true);
    // 链接 A 换一个 IP 继续：仍被限——桶跟着链接走，不跟着 IP 走
    await expect(hit({ query: { t: 'link-A' }, ip: '10.0.0.10' })).rejects.toThrow(ThrottlerException);
    // 既无 t 又未登录：回落 IP，与链接 A 的桶互不相干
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

/**
 * 第二层 ip（终审复审）：按观看者计的那一层对「不带有效令牌、每请求换一个随机 t」的探测方是每请求一个新桶、没有上限，
 * 每个请求都让 tokens.validate 查一次库。ip 层不论 t 是否有效都按 IP 计 600/分，把这条路堵上。
 */
describe('观看端第二层限流：按 IP 总上限（不论 t 是否有效）', () => {
  it('两个观看端点的路由级 @Throttle 都引用了具名 ip 条目（3600/分、60 秒）', () => {
    for (const name of ['getView', 'getSnapshot'] as const) {
      expect(Reflect.getMetadata(`THROTTLER:LIMIT${IP_THROTTLER_NAME}`, handlerOf(name))).toBe(IP_THROTTLE_LIMIT);
      expect(Reflect.getMetadata(`THROTTLER:TTL${IP_THROTTLER_NAME}`, handlerOf(name))).toBe(60_000);
    }
  });

  it('具名限流器的定义：名字 ip、3600/分、tracker 恒为 IP；skipIf 只放行 SiteMonitorViewController 的上下文', () => {
    expect(SITE_MONITOR_IP_THROTTLER.name).toBe('ip');
    expect(SITE_MONITOR_IP_THROTTLER.limit).toBe(IP_THROTTLE_LIMIT);
    expect(SITE_MONITOR_IP_THROTTLER.ttl).toBe(60_000);
    const getTracker = SITE_MONITOR_IP_THROTTLER.getTracker!;
    expect(getTracker({ query: { t: 'abc' }, ip: OFFICE_IP, user: { sub: 'u1' } }, ctxFor({}))).toBe(OFFICE_IP); // 不看 t / 登录态
    expect(siteMonitorIpThrottleSkipIf(ctxFor({}))).toBe(false);
    expect(siteMonitorIpThrottleSkipIf(ctxFor({}, 'getView'))).toBe(false);
    expect(siteMonitorIpThrottleSkipIf(ctxFor({}, 'getSnapshot', SomeOtherController))).toBe(true);
  });

  it('app.module 的 ThrottlerModule.forRoot 注册了这个具名限流器（没注册=路由上的 ip 条目是空的）', () => {
    const source = readFileSync(resolve(__dirname, '../app.module.ts'), 'utf8');
    const forRoot = /ThrottlerModule\.forRoot\(\[([\s\S]*?)\]\)/.exec(source);
    expect(forRoot).not.toBeNull();
    expect(forRoot![1]).toContain('SITE_MONITOR_IP_THROTTLER');
  });

  it('对照：只有 default 一层时，同一 IP 轮换随机 t 值永远不会被限（每个请求一个新桶）——这就是复审指出的旁路', async () => {
    const { guard, counts } = makeGuard(240);
    for (let i = 0; i < 300; i++) {
      expect(await guard.canActivate(ctxFor({ query: { t: `guess-${i}` }, ip: OFFICE_IP }))).toBe(true);
    }
    expect(counts.size).toBe(300); // 300 个请求 = 300 个互不相干的桶，没有一个桶到过 240
  });

  it('真 ThrottlerGuard 双层：同一 IP 轮换满 IP 上限个随机 t 值都放行（每个各占一个观看者桶），再多一个仍被 IP 上限拦下', async () => {
    const { guard } = makeDualGuard();
    const hit = (req: Record<string, any>) => guard.canActivate(ctxFor(req));
    // 探测方：每请求一个新的随机 t——default 层每请求一个新桶、永远不会满；ip 层按 IP 累计
    for (let i = 0; i < IP_THROTTLE_LIMIT; i++) {
      expect(await hit({ query: { t: `guess-${i}` }, ip: OFFICE_IP })).toBe(true);
    }
    await expect(hit({ query: { t: 'guess-next' }, ip: OFFICE_IP })).rejects.toThrow(ThrottlerException);
    // 换一个 IP 又是另一个 ip 桶（上限按 IP 计）
    expect(await hit({ query: { t: 'guess-next' }, ip: '10.0.0.10' })).toBe(true);
  });

  it('真 ThrottlerGuard 双层：合法观看者照旧只受观看者额度约束——同一 IP 下链接 A 用满额度后被限、链接 B 仍放行（ip 层远未到）', async () => {
    const { guard } = makeDualGuard();
    const routeLimit = Reflect.getMetadata('THROTTLER:LIMITdefault', handlerOf('getSnapshot')) as number; // 提频后随路由走（1200/分）
    const hit = (req: Record<string, any>) => guard.canActivate(ctxFor(req));
    for (let i = 0; i < routeLimit; i++) expect(await hit({ query: { t: 'link-A' }, ip: OFFICE_IP })).toBe(true);
    await expect(hit({ query: { t: 'link-A' }, ip: OFFICE_IP })).rejects.toThrow(ThrottlerException);
    for (let i = 0; i < routeLimit; i++) expect(await hit({ query: { t: 'link-B' }, ip: OFFICE_IP })).toBe(true);
    await expect(hit({ query: { t: 'link-B' }, ip: OFFICE_IP })).rejects.toThrow(ThrottlerException);
    // 两位观看者 480 次 < 600：第三位仍可看
    expect(await hit({ query: { t: 'link-C' }, ip: OFFICE_IP })).toBe(true);
  });

  it('作用域：别的控制器上下文不落 ip 桶（skipIf 跳过、零额外计数），只有全局 default 一层', async () => {
    const { guard, counts } = makeDualGuard();
    expect(await guard.canActivate(ctxFor({ query: { t: 'x' }, ip: OFFICE_IP }, 'getSnapshot', SomeOtherController))).toBe(true);
    expect(counts.size).toBe(1); // 仅 default
    expect(await guard.canActivate(ctxFor({ query: { t: 'x' }, ip: OFFICE_IP }))).toBe(true);
    expect(counts.size).toBe(3); // default + ip 各一个新键（ip 键与 default 键不同）
  });
});
