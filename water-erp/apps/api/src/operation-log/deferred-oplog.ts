import { Request } from 'express';

/** 响应发出时交来的记录函数：就是操作日志拦截器里的闭包 record(statusCode, error) */
export type DeferredOplogRecord = (statusCode: number, error: unknown | null) => void;

/** 任务的最终结局：成功时 status 为 200、error 为 null；失败时 status 取异常自己的状态码（没有则 500）、error 是原始异常对象 */
export interface DeferredOplogSettlement {
  status: number;
  error: unknown | null;
}

interface DeferredOplogState {
  /** 响应已发出，记录函数已交来 */
  record?: DeferredOplogRecord;
  /** 任务已结束，结局已到 */
  settlement?: DeferredOplogSettlement;
  /** 最终结果已记：之后哪一边再来都忽略，一次请求只记一条 */
  recorded?: boolean;
}

/**
 * 转后台请求的操作日志握手（2026-11-25）。
 *
 * 请求限时等不到结果就转后台、先回 202，计算继续在后台跑。操作日志不能记这个 202——它看不到最终成败，
 * 而操作日志是法定留存——要等任务结束时补记最终结果。于是这一条日志由两件事共同促成：响应发出
 * （外层日志拦截器交来记录函数）与任务结束（结局到达）。两者的先后不确定，所以各存各的，
 * 后到的一方把两边凑齐后记，且只记一次。
 *
 * 状态以请求对象为键：请求对象被回收，状态随之回收。不往请求对象上挂属性——那条路上只有
 * `__oplogRecorded` 一个约定槽位（异常过滤器靠它防重复记录），不再增加。
 */
const states = new WeakMap<Request, DeferredOplogState>();

/**
 * 请求转后台：这次请求的操作日志不再随响应记，改在任务结束时记最终结果。
 * 必须赶在任务结束之前调用——没标记时到达的结局会被丢弃（见 settleDeferredOplog）。
 */
export function markOplogDeferred(req: Request): void {
  if (!states.has(req)) states.set(req, {});
}

/** 请求是否已标记转后台。最终结果记过之后状态仍留着，这个判断不会翻回 false */
export function isOplogDeferred(req: Request): boolean {
  return states.has(req);
}

/** 响应发出，交来记录函数。没标记转后台的请求直接丢弃：那次请求由外层照常记。 */
export function registerDeferredOplog(req: Request, record: DeferredOplogRecord): void {
  const state = states.get(req);
  if (!state || state.recorded) return;
  // 同一边只认第一次：重复登记不替换已经交来的记录函数
  state.record ??= record;
  tryRecord(req, state);
}

/**
 * 任务结束，结局到达。返回这次是否当场补记——另一边还没到时先存着，返回 false。
 * 没标记转后台的请求直接丢弃：等待上限内就结束的任务同样会走到这里，那次请求由外层照常记。
 */
export function settleDeferredOplog(req: Request, settlement: DeferredOplogSettlement): boolean {
  const state = states.get(req);
  if (!state || state.recorded) return false;
  // 同一边只认第一次：任务只结束一次，重复到达的结局不覆盖第一个
  state.settlement ??= settlement;
  return tryRecord(req, state);
}

/** 两边都到齐才记，返回这次有没有记。先置「已记」再调用：记录函数同步抛错或重入，同一个结局也不会被记第二次 */
function tryRecord(req: Request, state: DeferredOplogState): boolean {
  const { record, settlement } = state;
  if (!record || !settlement) return false;
  states.set(req, { recorded: true });
  record(settlement.status, settlement.error);
  return true;
}
