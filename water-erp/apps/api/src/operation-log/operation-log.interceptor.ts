import { CallHandler, ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { Observable, catchError, tap, throwError } from 'rxjs';
import { Request } from 'express';
import { OperationLogService } from './operation-log.service';
import { buildLogEntry } from './log-entry.util';
import { DEFAULT_EXCLUDE_PATHS, parseExcludePaths, shouldExclude, shouldStoreOnly, type ExcludePattern } from './operation-log.filter';
import { isOplogDeferred, registerDeferredOplog } from './deferred-oplog';
import { currentLogContext } from '../logging/request-context.storage';
import { describeException } from '../common/filters/describe-exception.util';
import { httpAccessLogEnabled, printRequestLine } from '../logging/request-line';
import { LogResourceService } from './log-resource.service';
import { attachLogProject } from './log-resource.util';
import type { LogProject, OperationLogEntry } from './operation-log.types';

@Injectable()
export class OperationLogInterceptor {
  private readonly logger = new Logger(OperationLogInterceptor.name);
  private readonly enabled: boolean;
  private readonly bodyMaxBytes: number;
  private readonly exclude: ExcludePattern[];

  constructor(private readonly service: OperationLogService, private readonly resources: LogResourceService) {
    this.enabled = process.env.OPERATION_LOG_ENABLED !== 'false';
    this.bodyMaxBytes = (Number(process.env.OPERATION_LOG_BODY_MAX_KB) || 4) * 1024;
    this.exclude = [...DEFAULT_EXCLUDE_PATHS, ...parseExcludePaths(process.env.OPERATION_LOG_EXCLUDE)];
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    // 落库与完成行两个开关都关时整条链不参与；命中排除表的请求也直接放行——storeOnly 例外
    // （这类请求成功由本拦截器只落库不打行，失败见下方 5xx 规则；普通排除项的失败由过滤器打一行）
    if (!this.enabled && !httpAccessLogEnabled()) return next.handle();
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const excluded = shouldExclude(req.method, req.path, this.exclude);
    // storeOnly（2026-12-11 用户裁定，审计 Q1/P7-3）：匿名公开读——控制台照拦（12-02 降噪解决的
    // 刷屏继续压住），OperationLog 照常落库（平台后端完整记录，成败都记）。
    // 5xx 例外（2026-12-11 评审采纳）：服务端缺陷不能从控制台消失——成功与 4xx 静默（客户端噪音、
    // 爬虫刷错 id），5xx 照打一行（库里的行只有截断消息，没有堆栈）
    const storeOnly = excluded && shouldStoreOnly(req.method, req.path, this.exclude);
    if (excluded && !storeOnly) return next.handle();
    // storeOnly 且落库关：只剩「5xx 打行」一件事——访问日志也关了才整链放行
    if (storeOnly && !this.enabled && !httpAccessLogEnabled()) return next.handle();

    const start = Date.now();
    const record = (statusCode: number, error: unknown | null) => {
      const print = !storeOnly || statusCode >= 500;
      // storeOnly 落库面（2026-12-13 评审跟进）：成功与 5xx 照落（完整记录；5xx 罕见且是缺陷史），
      // 4xx 不落——爬虫刷错 id 的 400/404 与限流 429 是客户端噪音，落库只会淹没真实操作
      const store = this.enabled && (!storeOnly || statusCode < 400 || statusCode >= 500);
      try {
        const ctx = currentLogContext();
        // 耗时口径：从请求进入时刻（中间件 startedAt）起算；没有上下文（非 HTTP 路径）才退回拦截器自己记的起点
        const durationMs = ctx ? Date.now() - ctx.startedAt : Date.now() - start;
        const entry = buildLogEntry(req, statusCode, durationMs, error, this.bodyMaxBytes, ctx);
        // 网址里带项目主键时查它的编号与名称（设计稿 2026-12-08-log-project-label 5.5）。耗时在上面就算好了，不含查的时间。
        // 没有可查的参数时解析器同步返回 null，走原来的同步收尾，一步不变。
        // 既不打行也不落库（storeOnly 的 4xx、或落库关闭时的成功读）就不查——匿名公开读
        // 详情页的 id 形似主键，白查三次只是放大爬虫流量
        const pending = print || store ? this.resources.resolve(req) : null;
        if (pending) {
          // 等解析完（至多 300 毫秒）再打行与落库——响应不等它，早就走了。解析器不该拒绝；真拒绝了也照常收尾
          void pending.then(
            (project) => this.output(entry, project, error, { print, store }),
            () => this.output(entry, null, error, { print, store }),
          );
        } else {
          this.output(entry, null, error, { print, store });
        }
      } catch (e) {
        this.logger.warn(`OperationLog 构建失败: ${e?.message ?? e}`);
      } finally {
        // 无论打没打成、解析完没完：本次请求的完成行与补记职责已尽，过滤器不再重打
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

  /**
   * 打请求完成行（其内部按 HTTP_ACCESS_LOG 开关自判），落库开关开着才写 OperationLog。
   * 它会在解析完项目名之后的微任务里被调用——那时外面的 try 已经走了，所以自己兜错：只告警，绝不往外抛
   * （没人接的拒绝会让进程退出）。print=false 是 storeOnly（Q1/P7-3）：只落库、不打控制台行
   * （storeOnly 的 5xx 仍打——缺陷要从 docker logs 里看得见）；store=false 是 storeOnly 的 4xx
   * （2026-12-13：客户端噪音不落库）或落库总开关关闭。
   */
  private output(entry: OperationLogEntry, project: LogProject | null, error: unknown | null, opts: { print: boolean; store: boolean }): void {
    try {
      attachLogProject(entry, project);
      if (opts.print) printRequestLine(entry, error);
      if (opts.store) {
        this.service.create(entry).catch((e) => this.logger.warn(`OperationLog 记录失败: ${e?.message ?? e}`));
      }
    } catch (e) {
      this.logger.warn(`OperationLog 输出失败: ${e?.message ?? e}`);
    }
  }
}
