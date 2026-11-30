/** 项目管理结果型路由的限时等待（2026-11-25 spec §4.2）：标了 @PmiPending(label) 的处理函数整个转后台。
 *  等待上限内结束，响应与不转后台时一致；等不到就回 202 { pending: true, jobId }，处理函数继续在后台跑，
 *  前端凭单号重取（PmiPendingJobService.run）。操作日志不记这个 202，等任务结束时记最终结果
 *  （operation-log/deferred-oplog.ts 的握手）。 */
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  SetMetadata,
  UseInterceptors,
  applyDecorators,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { Observable, firstValueFrom, from } from 'rxjs';
import type { AuthenticatedUser } from '../auth/auth.types';
import { markOplogDeferred, settleDeferredOplog } from '../operation-log/deferred-oplog';
import { PmiPendingJobService } from './pmi-pending-job.service';

export const PMI_PENDING_LABEL = 'pmi:pending-label';

/** 标在结果型路由上，写在装饰器栈的最上面（@UseInterceptors(FileInterceptor(...)) 与 @Post 之上）。
 *  写得越靠上应用得越晚，排在拦截器元数据的越后面、越靠内层：文件拦截器先把请求体解析完，才开始计时。
 *  标了它的处理函数不能用 @Res()、不能发流式响应——转后台后响应先发，处理函数在响应之后继续跑。 */
export const PmiPending = (label: string) =>
  applyDecorators(SetMetadata(PMI_PENDING_LABEL, label), UseInterceptors(PmiPendingInterceptor));

@Injectable()
export class PmiPendingInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly jobs: PmiPendingJobService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const label = this.reflector.getAllAndOverride<string>(PMI_PENDING_LABEL, [context.getHandler(), context.getClass()]);
    if (!label) return next.handle();

    // 登录态由全局 AuthGuard 保证存在。到达时刻由请求到达打点中间件写，没打的请求无从扣减，取整段等待上限。
    // 下面标记转后台、结算任务用的都是这一个请求对象：操作日志的握手以请求对象为键，各取各的就对不上
    const req = context.switchToHttp().getRequest<Request & { user?: AuthenticatedUser; arrivedAt?: number }>();
    const res = context.switchToHttp().getResponse<Response>();

    // 入参是立即调用的 async 箭头函数的返回值：from 只收 ObservableInput，直接传函数会被拒。
    // 这样 run 在 intercept 被调用时就开始等待，不等有人订阅
    return from(
      (async () => {
        // 下游链惰性创建：这里订阅时才执行处理函数，且只订阅这一次
        const outcome = await this.jobs.run(req.user?.sub, label, () => firstValueFrom(next.handle()), {
          arrivedAt: req.arrivedAt,
          onSettled: (s) => settleDeferredOplog(req, { status: s.status, error: s.ok ? null : s.error }),
        });
        if (!outcome.pending) return outcome.result;

        // 转后台的标记必须紧跟着同步执行，中间不能有 await、不能让出宏任务：全局操作日志拦截器在最外层，
        // 它要等这里发出值才登记记录函数；任务随时可能结束，让出的间隙里任务恰好结束，结算就先到了，
        // 握手会因为请求尚未标记而丢弃它，这条操作日志就没了。
        markOplogDeferred(req);
        // 状态码在这里改才生效：默认状态码（POST 是 201）在拦截器执行之前就已设好，写响应时不再带状态码
        res.status(202);
        return { pending: true, jobId: outcome.jobId };
      })(),
    );
  }
}
