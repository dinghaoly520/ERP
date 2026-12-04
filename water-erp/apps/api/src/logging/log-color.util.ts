import type { LogLevel } from '@nestjs/common';

/**
 * 控制台日志着色（2026-12-02）。
 *
 * 只给「结构」上色，正文不着色：时间、进程、请求号、门户、IP 是次要信息，置灰；级别标签与模块名
 * 按级别上色；身份与正文保持终端默认色。请求完成行另按 HTTP 状态上色（request-line.util）。
 * 一行里带颜色的只有这几段，扫一眼就知道哪些是时间、哪些是人说的话。
 *
 * 着色的转义码只能出自本文件的 `paint`，而且只包已经净化过的文本——没净化过的内容里要是
 * 带着转义符，就能自己改颜色、把后面的字藏起来，看起来像系统打的。
 */

/** 色调；`bold` 是加粗，单独或与颜色叠加使用 */
export type LogTone = 'bold' | 'red' | 'green' | 'yellow' | 'magenta' | 'cyan' | 'gray';

/** 一个色调对应的 SGR 码：16 色是一段（如 31），256 色是三段（38;5;n） */
type ToneCode = number | readonly number[];

/**
 * 灰色不用 16 色的「亮黑」（90）：它多亮由看日志的那个终端的调色板决定，生产的网页运维终端里是暗灰，
 * 黑底上看不清（2026-12-04 实录）。改用 256 色的 245（#8a8a8a），不跟调色板走——档位是用户在那个终端上
 * 拿同一条日志对比四档后选定的。浅色底的终端里它会偏淡，要清楚就设 `LOG_COLOR=off` 回纯文本。
 */
const TONE_CODES: Record<LogTone, ToneCode> = {
  bold: 1,
  red: 31,
  green: 32,
  yellow: 33,
  magenta: 35,
  cyan: 36,
  gray: [38, 5, 245],
};

/**
 * 着色的唯一出口：开着时用转义码包住 `text`（多种色调叠成一个序列，结束后复位），
 * 关着时原样返回——一个转义码都不带。空文本不包（上下文段缺某一项时不留空包裹）。
 */
export function paint(on: boolean, tones: LogTone | LogTone[], text: string): string {
  if (!on || text === '') return text;
  // 一个色调可能对应多段码（256 色），按顺序原样展开，与其余色调拼进同一个序列
  const codes = (Array.isArray(tones) ? tones : [tones]).flatMap((tone) => {
    const code = TONE_CODES[tone];
    return Array.isArray(code) ? code : [code];
  });
  return `\u001b[${codes.join(';')}m${text}\u001b[0m`;
}

/** 级别标签的色调：加粗只留给它，一行里一个重心 */
const LEVEL_TONES: Record<LogLevel, LogTone[]> = {
  log: ['green'],
  warn: ['yellow'],
  error: ['bold', 'red'],
  fatal: ['bold', 'red'],
  debug: ['magenta'],
  verbose: ['cyan'],
};

/** 模块名的色调：跟级别同色、不加粗（加粗只留给级别标签，一行里一个重心） */
const CONTEXT_TONES: Record<LogLevel, LogTone[]> = {
  log: ['green'],
  warn: ['yellow'],
  error: ['red'],
  fatal: ['red'],
  debug: ['magenta'],
  verbose: ['cyan'],
};

/** 级别标签的色调 */
export function toneForLogLevel(level: LogLevel): LogTone[] {
  return LEVEL_TONES[level];
}

/** 模块名的色调 */
export function toneForContext(level: LogLevel): LogTone[] {
  return CONTEXT_TONES[level];
}

/** 请求完成行里 HTTP 状态的色调：2xx 绿、3xx 青、4xx 黄、5xx 红 */
export function toneForStatus(statusCode: number): LogTone {
  if (statusCode >= 500) return 'red';
  if (statusCode >= 400) return 'yellow';
  if (statusCode >= 300) return 'cyan';
  return 'green';
}

/** 请求耗时超过这个毫秒数算慢请求，完成行里标黄——与操作日志页面的黄色口径一致 */
export const SLOW_REQUEST_MS = 1000;

export type LogColorMode = 'auto' | 'on' | 'off';

const ON_VALUES = new Set(['on', '1', 'true', 'force']);
const OFF_VALUES = new Set(['off', '0', 'false', 'never']);

/**
 * 读 LOG_COLOR / NO_COLOR 定着色方式：
 * - `NO_COLOR` 非空：off（通用约定，优先级最高——这一处明确不要颜色，LOG_COLOR=on 也压不过；空串等于没设）；
 * - `LOG_COLOR` 是本服务自己的开关，认大小写、首尾空白与常见同义词；不认识的值按 auto（拼错不会全黑或全彩）。
 *
 * 只认这两个变量。别的工具通用的「强制着色」变量（FORCE_COLOR）不读：没人打开本服务的开关，
 * 管道里的日志就不能凭空多出转义码——开发守护进程、日志采集都指着这一点。
 */
export function resolveLogColorMode(env: NodeJS.ProcessEnv): LogColorMode {
  if (env.NO_COLOR) return 'off';
  const value = env.LOG_COLOR?.trim().toLowerCase() ?? '';
  if (ON_VALUES.has(value)) return 'on';
  if (OFF_VALUES.has(value)) return 'off';
  return 'auto';
}

/**
 * 控制台日志着不着色。auto（两个变量都没设）时看标准输出是不是终端：
 * 直接在终端里跑就着色；输出进管道就纯文本——API 的输出几乎总是被接管（开发链经 concurrently 汇总、
 * 生产是 docker 日志），要看到颜色得显式设 `LOG_COLOR=on`（根 package.json 的 dev:api / dev:ai-worker 已带）。
 *
 * 判定只依赖传入的两个值，不碰全局的 process.env 与 stdout：每次打印请求完成行时现算，
 * 开销是读两个环境变量；也便于测试把「是不是终端」直接传进来。
 */
export function isLogColorEnabled(input: { env?: NodeJS.ProcessEnv; isTTY?: boolean } = {}): boolean {
  const env = input.env ?? process.env;
  const mode = resolveLogColorMode(env);
  return mode === 'on' || (mode === 'auto' && Boolean(input.isTTY ?? process.stdout?.isTTY));
}
