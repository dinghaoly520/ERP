import { singleLineLogText, truncateLogText } from './log-format.util';

/** 参数摘要的字符上限（设计稿固定值 8）——与 sanitize.util 里 bodyPreview 的默认上限同值 */
export const PARAMS_PREVIEW_MAX = 300;

/** 路径与查询串合计的字符上限（设计稿固定值 8） */
const PATH_QUERY_MAX = 500;

/** 请求完成行的输入（printRequestLine 把日志载荷与异常信息拼好后交给本函数排版） */
export interface RequestLineInput {
  method: string;
  path: string;
  query: string | null;
  statusCode: number;
  durationMs: number;
  action: string | null;
  errorCode?: string | null;
  message?: string | null;
  paramsPreview?: string | null;
}

/**
 * 把一条请求排成完成行（设计稿 6.1）：`→ [动作 ]方法 路径[?查询串] 状态 耗时ms`，
 * 状态码不小于 400 再追加 `[错误码] 原因`，有参数摘要再追加 ` 参数=<摘要>`。
 *
 * 一行只记一个请求：行内每一段文本（动作名、路径与查询串、原因、参数摘要）都过
 * singleLineLogText——原因与查询串常嵌入调用方传入的内容，不能信它们是单行的。
 */
export function formatRequestLine(input: RequestLineInput): string {
  // 路径与查询串先合成一段，净化后再截断：两段合计至多 500 字
  const pathAndQuery = singleLineLogText(input.query ? `${input.path}?${input.query}` : input.path);
  let line =
    `→ ${input.action ? `${singleLineLogText(input.action)} ` : ''}${input.method} `
    + `${truncateLogText(pathAndQuery, PATH_QUERY_MAX)} ${input.statusCode} ${input.durationMs}ms`;
  if (input.statusCode >= 400) {
    const detail: string[] = [];
    if (input.errorCode) detail.push(`[${input.errorCode}]`);
    if (input.message) detail.push(singleLineLogText(input.message));
    if (detail.length > 0) line += ` ${detail.join(' ')}`;
    if (input.paramsPreview) line += ` 参数=${singleLineLogText(input.paramsPreview)}`;
  }
  return line;
}
