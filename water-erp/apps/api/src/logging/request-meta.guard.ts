import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { API_OPERATION_METADATA_KEY, resolveActionLabel } from './action-labels';
import { HandlerMeta, stampHandlerMeta } from './request-meta.util';

/**
 * 请求元信息守卫：恒放行，不是鉴权守卫。一进来就把「控制器.方法、路由模式、中文动作」
 * 挂到请求上（req.handlerMeta），供日志完成行与操作日志取动作名。
 *
 * 必须注册在全局守卫链最前：后面的守卫抛 401/403 时，日志也写得出这条请求在做什么
 * （否则「被顶下线」这类请求的行里只有身份、没有动作）。
 */
@Injectable()
export class RequestMetaGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request>();
    const handler = ctx.getHandler();
    const route: string | undefined = req.route?.path;
    const summary = this.reflector.get<{ summary?: string }>(
      API_OPERATION_METADATA_KEY,
      handler,
    )?.summary;
    // 三级来源（设计稿 6.6）：纠偏表 → 摘要 → 无。纠偏表在摘要之前——它存在的意义
    // 就是把英文/过长/技术化的摘要纠正成看日志要的中文动作名。
    const action = resolveActionLabel(req.method, route, summary);

    const meta: HandlerMeta = { handler: `${ctx.getClass()?.name}.${handler?.name}` };
    if (route) meta.route = route;
    if (action) meta.action = action;
    stampHandlerMeta(req, meta);
    return true;
  }
}
