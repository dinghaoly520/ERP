import { Request } from 'express';

/**
 * 挂在请求上的元信息（由 `RequestMetaGuard` 一进来就写入）——日志完成行与
 * 操作日志从这取「哪个处理器的哪个动作」，不用各自再去翻路由表和装饰器。
 */
export interface HandlerMeta {
  /** 「控制器名.方法名」 */
  handler: string;
  /** 路由模式（Express 在进入路由前就挂好，带 /api 前缀），如 /api/user-settings */
  route?: string;
  /** 中文动作名（三级来源见 action-labels） */
  action?: string;
}

/** Express 的 Request 类型上没有这个键，读、写都经它收窄，不写全局类型扩展。 */
interface RequestWithHandlerMeta extends Request {
  handlerMeta?: HandlerMeta;
}

/** 把元信息写到请求上；由守卫在进入控制器前调用。 */
export function stampHandlerMeta(req: Request, meta: HandlerMeta): void {
  (req as RequestWithHandlerMeta).handlerMeta = meta;
}

/** 读回请求上的元信息；守卫没跑到（如挂在 Nest 之前的解析器已拒）时为 undefined。 */
export function getHandlerMeta(req: Request): HandlerMeta | undefined {
  return (req as RequestWithHandlerMeta).handlerMeta;
}
