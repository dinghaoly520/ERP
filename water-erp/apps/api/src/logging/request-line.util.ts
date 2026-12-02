import type { LogTone } from './log-color.util';
import { paint, SLOW_REQUEST_MS, toneForStatus } from './log-color.util';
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
 * 着色开关（2026-12-02）。关着（默认）输出与着色前逐字一致、不带转义码；打开时只给结构段上色：
 * 箭头、状态码、错误码按 HTTP 状态上色，方法青色，查询串、耗时、参数摘要置灰（慢请求的耗时标黄），
 * 动作、路径、原因保持终端默认色。上色的都是净化之后的文本。
 */
export interface RequestLineOptions {
  color?: boolean;
}

/**
 * 把一条请求排成完成行（设计稿 6.1）：`→ [动作 ]方法 路径[?查询串] 状态 耗时ms`，
 * 状态码不小于 400 再追加 `[错误码] 原因`，有参数摘要再追加 ` 参数=<摘要>`。
 *
 * 一行只记一个请求：行内每一段文本（动作名、路径与查询串、原因、参数摘要）都过
 * singleLineLogText——原因与查询串常嵌入调用方传入的内容，不能信它们是单行的。
 */
export function formatRequestLine(input: RequestLineInput, opts: RequestLineOptions = {}): string {
  const color = opts.color === true;
  const tone = (tones: LogTone | LogTone[], text: string) => paint(color, tones, text);
  const statusTone = toneForStatus(input.statusCode);
  // 路径与查询串各自净化后合成一段再截断：两段合计至多 500 字。净化是逐字符替换，分开净化与合成后净化结果相同
  const path = singleLineLogText(input.path);
  const pathAndQuery = truncateLogText(input.query ? `${path}?${singleLineLogText(input.query)}` : path, PATH_QUERY_MAX);
  // 合成段里查询串（连同分隔的 ?）从净化后的路径之后开始；路径本身达到上限时整段都是路径（连同截断标记）、没有查询串——
  // 否则分界会落进「…[截断]」中间。分界按长度算、不按第一个 ? 找：路径里本来就可以带 ?，净化也会把控制字符换成 ?
  const queryStart = input.query && path.length < PATH_QUERY_MAX ? path.length : -1;
  const shownPath = queryStart < 0 ? pathAndQuery : pathAndQuery.slice(0, queryStart);
  const queryPart = queryStart < 0 ? '' : pathAndQuery.slice(queryStart);
  let line =
    `${tone(statusTone, '→')} ${input.action ? `${singleLineLogText(input.action)} ` : ''}${tone('cyan', input.method)} `
    + `${shownPath}${tone('gray', queryPart)} `
    + `${tone([statusTone, 'bold'], String(input.statusCode))} `
    + `${tone(input.durationMs > SLOW_REQUEST_MS ? 'yellow' : 'gray', `${input.durationMs}ms`)}`;
  if (input.statusCode >= 400) {
    const detail: string[] = [];
    if (input.errorCode) detail.push(tone([statusTone, 'bold'], `[${input.errorCode}]`));
    if (input.message) detail.push(singleLineLogText(input.message));
    if (detail.length > 0) line += ` ${detail.join(' ')}`;
    if (input.paramsPreview) line += ` ${tone('gray', `参数=${singleLineLogText(input.paramsPreview)}`)}`;
  }
  return line;
}
