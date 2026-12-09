import { Logger } from '@nestjs/common';
import type { OperationLogEntry } from '../operation-log/operation-log.types';
import { describeException } from '../common/filters/describe-exception.util';
import { bodyPreview } from '../operation-log/sanitize.util';
import { projectLineLabel } from '../operation-log/log-resource.util';
import { isLogColorEnabled, paint } from './log-color.util';
import { singleLineLogText } from './log-format.util';
import { formatRequestLine, PARAMS_PREVIEW_MAX } from './request-line.util';

/** 完成行专用日志器：无模块名（行首的上下文段已带请求身份），与 redirectConsoleToLogger 同款 */
const logger = new Logger();

/** 请求完成行总开关：HTTP_ACCESS_LOG === 'off' 时不打；运行期每次读，线上可临时开关 */
export function httpAccessLogEnabled(): boolean {
  return process.env.HTTP_ACCESS_LOG !== 'off';
}

/**
 * 每个请求结束打一行完成行（设计稿 6.3）：2xx INFO、4xx WARN、5xx ERROR（消息后换行接
 * `原始错误: …`，堆栈作第二个参数）。异常信息（日志码/中文原因/原文/堆栈）统一取
 * describeException；参数摘要取 bodyPreview（已脱敏体的预览文本，至多 PARAMS_PREVIEW_MAX 字）。
 * 完成行按 HTTP 状态着色（色调见 request-line.util），开关每次打印时现读——与总开关 HTTP_ACCESS_LOG 一样，
 * 不在进程启动时定死。任何一步出错只 warn 一次，绝不影响请求。
 */
export function printRequestLine(entry: OperationLogEntry, error?: unknown, opts?: { params?: boolean }): void {
  try {
    if (!httpAccessLogEnabled()) return;
    const color = isLogColorEnabled();
    let errorCode: string | null = null;
    let message: string | null = null;
    let rawMessage: string | null = null;
    let stack: string | undefined;
    if (entry.statusCode >= 400 && error) {
      const d = describeException(error);
      errorCode = d.logCode;
      message = d.message;
      rawMessage = d.rawMessage;
      stack = d.stack;
    }
    // 参数摘要只在 4xx 带（brief 测试钉死：401 行有、500 行没有）——5xx 行紧跟原始错误与堆栈，参数摘要无助于定位
    const paramsPreview =
      opts?.params === false || entry.statusCode < 400 || entry.statusCode >= 500
        ? undefined
        : bodyPreview(entry.body, PARAMS_PREVIEW_MAX);
    const line = formatRequestLine({
      method: entry.method,
      path: entry.path,
      query: entry.query,
      statusCode: entry.statusCode,
      durationMs: entry.durationMs,
      action: entry.meta?.action ?? null,
      // 行里显示的与库里存的是同一份：项目段只从 entry.meta.project 取
      project: projectLineLabel(entry.meta?.project),
      errorCode,
      message,
      paramsPreview,
    }, { color });
    if (entry.statusCode >= 500) {
      // 原文只在控制台露头；它本身也可能是多行的调用方内容，同样过单行净化。
      // 标签红且加粗：5xx 行后面还跟着堆栈，第二行从哪儿开始得一眼看清
      const withRaw = rawMessage ? `${line}\n${paint(color, ['bold', 'red'], '原始错误:')} ${singleLineLogText(rawMessage)}` : line;
      logger.error(withRaw, stack);
    } else if (entry.statusCode >= 400) {
      logger.warn(line);
    } else {
      logger.log(line);
    }
  } catch (e) {
    logger.warn(`请求完成行打印失败: ${e?.message ?? e}`);
  }
}
