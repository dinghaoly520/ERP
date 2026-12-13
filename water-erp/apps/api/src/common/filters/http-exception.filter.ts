import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  Logger,
} from '@nestjs/common';
import { Response, Request } from 'express';
import { renderErrorPage, wantsHtmlPage } from '@water-erp/config';
import { OperationLogService } from '../../operation-log/operation-log.service';
import { buildLogEntry } from '../../operation-log/log-entry.util';
import { DEFAULT_EXCLUDE_PATHS, parseExcludePaths, shouldExclude, shouldStoreOnly, type ExcludePattern } from '../../operation-log/operation-log.filter';
import { LogResourceService } from '../../operation-log/log-resource.service';
import { attachLogProject } from '../../operation-log/log-resource.util';
import type { LogProject, OperationLogEntry } from '../../operation-log/operation-log.types';
import { describeException } from './describe-exception.util';
import { currentLogContext } from '../../logging/request-context.storage';
import { httpAccessLogEnabled, printRequestLine } from '../../logging/request-line';

/**
 * 全量异常过滤器：对外把异常映射成标准响应（{ statusCode, code, error, timestamp, path, …附加键 }），
 * 映射逻辑已收敛到 describeException（任务 4 抄出的纯函数，任务 7 起过滤器与日志共用同一份，
 * 旧映射表与各分支的 logger.error/warn 一并删除）；
 * 浏览器页面导航请求（Accept 带 text/html）出错时改回一页中文说明（2026-11-30 漏点 3）；
 * 对内补记拦截器没打到的失败（guard 在拦截器之前拒绝、拦截器对排除表路径直接放行的异常）。
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);
  private readonly oplogEnabled: boolean;
  private readonly bodyMaxBytes: number;
  private readonly exclude: ExcludePattern[];

  constructor(private readonly operationLog: OperationLogService, private readonly resources: LogResourceService) {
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
    // 排除表路径只打一行（不带参数摘要）、不落库；耗时与拦截器同口径（进入时刻起算，无上下文为 0）。
    // storeOnly（2026-12-11 Q1/P7-3）：匿名公开读——控制台不打行（5xx 例外，与拦截器同口径），
    // OperationLog 照落。──
    if (!(request as any).__oplogRecorded) {
      const excluded = shouldExclude(request.method, request.path, this.exclude);
      const storeOnly = excluded && shouldStoreOnly(request.method, request.path, this.exclude);
      // 这一行落不落库：操作日志开着、且（不在排除表，或 storeOnly 且非 4xx——
      // 2026-12-13 评审跟进：storeOnly 的 4xx 是客户端噪音不落，成功与 5xx 照落）
      const store = this.oplogEnabled
        && (!excluded || (storeOnly && !(described.status >= 400 && described.status < 500)));
      // 打不打行：普通路径照打；storeOnly 成功/4xx 静默、5xx 照打（守卫链上罕见 500，口径与拦截器对齐）
      const print = !excluded || !storeOnly || described.status >= 500;
      try {
        const logCtx = currentLogContext();
        const entry = buildLogEntry(request, described.status, logCtx ? Date.now() - logCtx.startedAt : 0, exception, this.bodyMaxBytes);
        // 网址里带项目主键时查它的编号与名称（设计稿 2026-12-08-log-project-label 5.5）。这一行既不打也不存时不查
        const pending = store || (httpAccessLogEnabled() && print) ? this.resources.resolve(request) : null;
        if (pending) {
          // 要落库的话「这次请求已记过」现在就置上，不等解析；解析完（至多 300 毫秒）再打行与落库——
          // 响应不等它，下面照常发。解析器不该拒绝；真拒绝了也照常收尾
          if (store) (request as any).__oplogRecorded = true;
          void pending.then(
            (project) => this.writeLine(entry, project, exception, { params: !excluded, print }, store),
            () => this.writeLine(entry, null, exception, { params: !excluded, print }, store),
          );
        } else {
          this.writeLine(entry, null, exception, { params: !excluded, print }, store);
          if (store) (request as any).__oplogRecorded = true;
        }
      } catch (e) {
        this.logger.warn(`OperationLog(filter) 构建失败: ${e?.message ?? e}`);
      }
    }

    // 浏览器页面导航（门户里的下载、预览直链）出错：回一页能读的中文说明，而不是原始 JSON。
    // 接口调用（fetch / XHR）的 Accept 不含 text/html，照常回 JSON——两者靠 Accept 区分，
    // 判定规则与页面在 @water-erp/config 的 error-page（门户代理回源失败时用的是同一页）。
    // 「返回门户首页」按 Host 拼到门户根：域名部署时门户子域带 Cookie 才有效，指向 API 自身域名反而点不动。
    if (wantsHtmlPage(request.method, request.headers.accept)) {
      const host = request.headers.host;
      const homeHref = host && /^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(host) ? `//${host}/` : '/';
      response
        .status(described.status)
        .type('html')
        .send(renderErrorPage({ status: described.status, message: described.message, homeHref }));
      return;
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

  /**
   * 打这一行的请求完成行，要落库时落库（其内部按 HTTP_ACCESS_LOG 开关自判）。
   * 它会在解析完项目名之后的微任务里被调用——那时外面的 try 已经走了，所以自己兜错：只告警，绝不往外抛
   * （没人接的拒绝会让进程退出）。print=false 是 storeOnly（Q1/P7-3）：只落库、不打控制台行
   * （storeOnly 的 5xx 仍打——与拦截器同口径）。
   */
  private writeLine(entry: OperationLogEntry, project: LogProject | null, error: unknown, opts: { params: boolean; print: boolean }, store: boolean): void {
    try {
      attachLogProject(entry, project);
      if (opts.print) printRequestLine(entry, error, { params: opts.params });
      if (store) {
        this.operationLog.create(entry).catch((e) => this.logger.warn(`OperationLog(filter) 记录失败: ${e?.message ?? e}`));
      }
    } catch (e) {
      this.logger.warn(`OperationLog(filter) 输出失败: ${e?.message ?? e}`);
    }
  }
}
