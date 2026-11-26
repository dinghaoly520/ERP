import { CallHandler, ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { Observable, catchError, tap, throwError } from 'rxjs';
import { Request } from 'express';
import { OperationLogService } from './operation-log.service';
import { buildLogEntry } from './log-entry.util';
import { DEFAULT_EXCLUDE_PATHS, parseExcludePaths, shouldExclude, type ExcludePattern } from './operation-log.filter';
import { isOplogDeferred, registerDeferredOplog } from './deferred-oplog';
import { currentLogContext } from '../logging/request-context.storage';
import { describeException } from '../common/filters/describe-exception.util';
import { httpAccessLogEnabled, printRequestLine } from '../logging/request-line';

@Injectable()
export class OperationLogInterceptor {
  private readonly logger = new Logger(OperationLogInterceptor.name);
  private readonly enabled: boolean;
  private readonly bodyMaxBytes: number;
  private readonly exclude: ExcludePattern[];

  constructor(private readonly service: OperationLogService) {
    this.enabled = process.env.OPERATION_LOG_ENABLED !== 'false';
    this.bodyMaxBytes = (Number(process.env.OPERATION_LOG_BODY_MAX_KB) || 4) * 1024;
    this.exclude = [...DEFAULT_EXCLUDE_PATHS, ...parseExcludePaths(process.env.OPERATION_LOG_EXCLUDE)];
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    // 落库与完成行两个开关都关时整条链不参与；命中排除表的请求也直接放行（这类请求失败由过滤器打一行）
    if (!this.enabled && !httpAccessLogEnabled()) return next.handle();
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    if (shouldExclude(req.method, req.path, this.exclude)) return next.handle();

    const start = Date.now();
    const record = (statusCode: number, error: unknown | null) => {
      try {
        const ctx = currentLogContext();
        // 耗时口径：从请求进入时刻（中间件 startedAt）起算；没有上下文（非 HTTP 路径）才退回拦截器自己记的起点
        const durationMs = ctx ? Date.now() - ctx.startedAt : Date.now() - start;
        const entry = buildLogEntry(req, statusCode, durationMs, error, this.bodyMaxBytes, ctx);
        // 先打请求完成行（其内部按 HTTP_ACCESS_LOG 开关自判），落库开关开着才写 OperationLog
        printRequestLine(entry, error);
        if (this.enabled) {
          this.service.create(entry).catch((e) => this.logger.warn(`OperationLog 记录失败: ${e?.message ?? e}`));
        }
      } catch (e) {
        this.logger.warn(`OperationLog 构建失败: ${e?.message ?? e}`);
      } finally {
        // 无论打没打成：本次请求的完成行与补记职责已尽，过滤器不再重打
        (req as any).__oplogRecorded = true;
      }
    };

    return next.handle().pipe(
      tap(() => {
        // 转后台的请求：这次的响应只表示「已受理」，看不到成败。把记录函数交给握手，
        // 由它在任务结束时补记最终结果；其余请求照旧随响应记
        if (isOplogDeferred(req)) {
          registerDeferredOplog(req, record);
          return;
        }
        record(http.getResponse<{ statusCode: number }>().statusCode, null);
      }),
      catchError((err) => {
        record(describeException(err).status, err);
        return throwError(() => err);
      }),
    );
  }
}
