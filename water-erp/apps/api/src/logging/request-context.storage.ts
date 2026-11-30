import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * 日志身份——这条日志行是「谁」发出的。取自已验签的令牌载荷（`identityFromToken`），
 * 只用于日志与操作日志留痕，不是鉴权依据：鉴权照旧走 `req.user` 与各守卫。
 */
export interface LogIdentity {
  userId: string;
  username: string;
  /** 令牌里没有角色时为 null */
  role: string | null;
  /** 没有姓名时没有这个键 */
  displayName?: string | null;
}

/**
 * 请求上下文——日志行里 `[req=请求号] 身份[@门户] [IP]` 段的唯一数据来源。
 * 同一请求内的业务日志都读它；各字段取不到就不带，由行格式决定省略哪一段。
 */
export interface LogContext {
  requestId: string;
  /** http：一次 HTTP 请求；ws：一条 WebSocket 连接（行首显示为连接号） */
  kind: 'http' | 'ws';
  /** 进入时刻（毫秒时间戳）；请求完成行的耗时从这里起算 */
  startedAt: number;
  /** 验签成功后才记下（`noteLogIdentity`），匿名请求没有 */
  identity?: LogIdentity;
  portal?: string;
  /** 来源标记，如移动驾驶舱的 `mobile-3011` */
  source?: string;
  ip?: string | null;
}

/**
 * 模块级存储：请求进来时由中间件 `run`，其后同一请求内的所有异步调用都取得到，
 * 并发请求各一份、互不串线。做成模块级全局量而不是 Nest 提供者：全局守卫、WS 网关
 * 这类调用方加构造依赖会牵动模块作用域。
 */
export const logContextStorage = new AsyncLocalStorage<LogContext>();

/** 在给定上下文内执行 `fn`。`ctx` 按引用存放：外面改动它的字段，内部跟着变。 */
export function runWithLogContext<T>(ctx: LogContext, fn: () => T): T {
  return logContextStorage.run(ctx, fn);
}

/** 当前请求（或 WS 连接）的上下文；启动阶段、定时任务等请求路径之外为 undefined。 */
export function currentLogContext(): LogContext | undefined {
  return logContextStorage.getStore();
}

/**
 * 把身份并入当前上下文。上下文外什么也不做，调用方不必先判断在不在请求里。
 * 存的是传入的那个对象本身（不拷贝）：调用方之后往上面补字段（如查库后补姓名），日志里跟着变。
 */
export function noteLogIdentity(identity: LogIdentity): void {
  const ctx = logContextStorage.getStore();
  if (!ctx) return;
  ctx.identity = identity;
}

/**
 * 由令牌载荷得出日志身份。`sub` 缺失就不是已认证的主体，返回 undefined 交给调用方处置；
 * `username` 缺失时用 `sub` 顶替，日志里始终定位得到账号。姓名为空不带 `displayName`
 * 键，角色为空记 null。
 */
export function identityFromToken(
  payload: { sub?: string; username?: string; role?: string; displayName?: string | null } | null | undefined,
): LogIdentity | undefined {
  if (!payload?.sub) return undefined;
  const displayName = payload.displayName;
  return {
    userId: payload.sub,
    username: payload.username || payload.sub,
    role: payload.role || null,
    ...(displayName ? { displayName } : {}),
  };
}
