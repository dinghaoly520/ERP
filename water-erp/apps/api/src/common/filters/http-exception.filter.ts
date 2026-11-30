import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  Logger,
} from '@nestjs/common';
import { Response, Request } from 'express';
import { OperationLogService } from '../../operation-log/operation-log.service';
import { buildLogEntry } from '../../operation-log/log-entry.util';
import { DEFAULT_EXCLUDE_PATHS, parseExcludePaths, shouldExclude, type ExcludePattern } from '../../operation-log/operation-log.filter';
import { describeException } from './describe-exception.util';
import { currentLogContext } from '../../logging/request-context.storage';
import { printRequestLine } from '../../logging/request-line';

/**
 * 全量异常过滤器：对外把异常映射成标准响应（{ statusCode, code, error, timestamp, path, …附加键 }），
 * 映射逻辑已收敛到 describeException（任务 4 抄出的纯函数，任务 7 起过滤器与日志共用同一份，
 * 旧映射表与各分支的 logger.error/warn 一并删除）；
 * 对内补记拦截器没打到的失败（guard 在拦截器之前拒绝、拦截器对排除表路径直接放行的异常）。
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);
  private readonly oplogEnabled: boolean;
  private readonly bodyMaxBytes: number;
  private readonly exclude: ExcludePattern[];

  constructor(private readonly operationLog: OperationLogService) {
    this.oplogEnabled = process.env.OPERATION_LOG_ENABLED !== 'false';
    this.bodyMaxBytes = (Number(process.env.OPERATION_LOG_BODY_MAX_KB) || 4) * 1024;
    this.exclude = [...DEFAULT_EXCLUDE_PATHS, ...parseExcludePaths(process.env.OPERATION_LOG_EXCLUDE)];
  }

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const described = describeException(exception);

    // ── 补记条件改为「标志没设」（拦截器已打的失败不重打）：是否入库另看「操作日志开着且不在排除表」。
    // 排除表路径只打一行（不带参数摘要）、不落库；耗时与拦截器同口径（进入时刻起算，无上下文为 0）。──
    if (!(request as any).__oplogRecorded) {
      const excluded = shouldExclude(request.method, request.path, this.exclude);
      try {
        const logCtx = currentLogContext();
        const entry = buildLogEntry(request, described.status, logCtx ? Date.now() - logCtx.startedAt : 0, exception, this.bodyMaxBytes);
        printRequestLine(entry, exception, { params: !excluded });
        if (this.oplogEnabled && !excluded) {
          this.operationLog
            .create(entry)
            .catch((e) => this.logger.warn(`OperationLog(filter) 记录失败: ${e?.message ?? e}`));
          (request as any).__oplogRecorded = true;
        }
      } catch (e) {
        this.logger.warn(`OperationLog(filter) 构建失败: ${e?.message ?? e}`);
      }
    }

    response.status(described.status).json({
      statusCode: described.status,
      code: described.code,
      error: described.message,
      timestamp: new Date().toISOString(),
      // 只回显路由路径，不带查询串——查询串里可能有令牌、口令、验证码（2026-11-30 报错直出用户检查清单 漏点 8）
      path: request.path,
      ...described.extra,
    });
  }
}
