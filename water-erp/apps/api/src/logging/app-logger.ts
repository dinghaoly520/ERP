import { ConsoleLogger, Logger, LogLevel } from '@nestjs/common';
import * as util from 'node:util';
import type { LogTone } from './log-color.util';
import { isLogColorEnabled, paint, toneForContext, toneForLogLevel } from './log-color.util';
import { formatLogTimestamp, logContextParts } from './log-format.util';
import { currentLogContext } from './request-context.storage';

/** 两个进程入口的名字，行首「进程[@节点]」段的左半 */
export type LogProcessName = 'api' | 'ai-worker';

/** 级别全集，行规格的固定顺序：结果数组恒按这个顺序排，与 LOG_LEVELS 里的书写顺序无关 */
const ALL_LOG_LEVELS: LogLevel[] = ['log', 'error', 'warn', 'debug', 'verbose', 'fatal'];
/** 生产默认收敛到会有人看的那几级：debug/verbose 是开发期的细节噪音 */
const PRODUCTION_LOG_LEVELS: LogLevel[] = ['log', 'warn', 'error', 'fatal'];

/**
 * 读 LOG_LEVELS（逗号分隔，无效项忽略，输出按 ALL_LOG_LEVELS 的固定顺序）定输出级别。
 * 未设（含空白）时：生产 log,warn,error,fatal，其余环境六级全开。
 * 设了但一个有效级别都没有（如 LOG_LEVELS=errror 笔误）时：回退环境默认级别并写 stderr 告警，
 * 不能静默关掉全部级别——生产控制台全黑比回退更难排障。
 */
export function resolveLogLevels(): LogLevel[] {
  const raw = process.env.LOG_LEVELS;
  if (raw && raw.trim() !== '') {
    const requested = new Set(raw.split(',').map((s) => s.trim()));
    const levels = ALL_LOG_LEVELS.filter((level) => requested.has(level));
    if (levels.length > 0) return levels;
    // 设了却一个有效的都没有（如 LOG_LEVELS=errror 笔误）：不能静默关掉全部级别——生产控制台
    // 全黑比回退更难排障。回退环境默认级别并告警（此时接管链可能尚未就绪，直接写 stderr）
    process.stderr.write(`[AppLogger] WARN LOG_LEVELS 里没有有效级别（${raw}）——回退环境默认级别\n`);
  }
  return process.env.NODE_ENV === 'production' ? PRODUCTION_LOG_LEVELS : ALL_LOG_LEVELS;
}

/**
 * 统一行格式的日志器。排版由本类自己出——覆盖 formatMessage / formatContext / stringifyMessage
 * 三个纯排版方法，着色也是在这里逐段上（2026-12-02，色调见 log-color.util）；级别过滤、堆栈打印、
 * 写流选择仍沿用 Nest 自带的 ConsoleLogger。全库 554 处 `new Logger(…)` 经 `Logger.overrideLogger`
 * 落到同一个实例上，行首自动带上当前请求的上下文段（谁、哪个门户、什么 IP）。
 */
export class AppLogger extends ConsoleLogger {
  private readonly processName: string;
  /** 多机部署时区分日志来源（LOG_NODE）；未设不带 `@节点` 段 */
  private readonly nodeName?: string;

  constructor(options: { processName: string; logLevels?: LogLevel[]; colors?: boolean }) {
    super({
      logLevels: options.logLevels ?? resolveLogLevels(),
      // 显式给了 colors 才按调用方的来；没给时按 LOG_COLOR / NO_COLOR 与「输出是不是终端」定
      // （isLogColorEnabled）。Nest 11 的默认判断只看 NO_COLOR、不看 TTY，沿用它会连管道里也着色
      // （测试与 docker 日志都会带转义码）。
      ...(options.colors === undefined
        ? { colors: isLogColorEnabled() }
        : { colors: options.colors }),
    });
    this.processName = options.processName;
    const node = process.env.LOG_NODE?.trim();
    this.nodeName = node ? node : undefined;
  }

  /**
   * 模块名：`[模块] `，恒为纯文本。基类会把这一段染成固定的黄色、又拿不到当前级别——
   * 上色放到 formatMessage（那里有级别）。
   */
  protected formatContext(context: string): string {
    return context ? `[${context}] ` : '';
  }

  /**
   * 字符串正文原样输出。基类会按级别把整条正文染色（INFO 整行绿、ERROR 整行红），
   * 一屏日志就成了一个颜色；级别色只落在级别标签与模块名上，正文保持终端默认色。
   * 请求完成行带着自己的状态色进来（request-line.util），同样不能再包一层。
   * 非字符串（对象、数组等）照旧交给基类序列化。
   */
  protected stringifyMessage(message: unknown, logLevel: LogLevel): string {
    if (typeof message === 'string') return message;
    return super.stringifyMessage(message, logLevel);
  }

  /**
   * 对象、数组消息的序列化选项：恒不加色。基类在着色打开时会连对象里的字符串、数字也交给 util.inspect 上色，
   * 那样转义码就不是只出自 paint 了；折行长度同样定成不着色时的值，对象的排法不随开关变。
   * 基类构造函数里就会调到这里，此时 options 已就绪。
   */
  protected getInspectOptions() {
    return { ...super.getInspectOptions(), colors: false, breakLength: Infinity };
  }

  protected formatMessage(
    logLevel: LogLevel,
    message: unknown,
    _pidMessage: string,
    _formattedLogLevel: string,
    contextMessage: string,
    timestampDiff: string,
  ): string {
    // Nest 传来的 formattedLogLevel 是 7 字宽，行规格要 5 字（log 显示 INFO、比 5 宽的 verbose 不截断），只能从 logLevel 自己推
    const level = (logLevel === 'log' ? 'INFO' : logLevel.toUpperCase()).padStart(5, ' ');
    const color = this.options?.colors === true;
    const tone = (tones: LogTone | LogTone[], text: string) => paint(color, tones, text);
    const process = this.processName + (this.nodeName ? `@${this.nodeName}` : '');
    // 上下文段：请求号、门户、IP 置灰，身份保持默认色（读者要找的「谁」不能淹没在灰色里）。
    // 各片段进这里之前已净化（log-format.util），着色包的是干净文本
    const ctx = logContextParts(currentLogContext())
      .map((part) => (part.secondary ? tone('gray', part.text) : part.text))
      .join('');
    // 模块名跟级别同色；收尾的空格留在颜色外面。timestampDiff 非空时自带前导空格
    const module = contextMessage ? `${tone(toneForContext(logLevel), contextMessage.trimEnd())} ` : '';
    return (
      `${tone('gray', formatLogTimestamp(Date.now()))} ${tone(toneForLogLevel(logLevel), level)} ${tone('gray', process)}`
      + `${ctx ? ` ${ctx}` : ''} ${module}${this.stringifyMessage(message, logLevel)}${timestampDiff}\n`
    );
  }
}

/** 按当前环境构造进程日志器（级别取 resolveLogLevels，节点名取 LOG_NODE） */
export function createAppLogger(processName: LogProcessName): AppLogger {
  return new AppLogger({ processName, logLevels: resolveLogLevels() });
}

/** console 方法与日志级别的对应：info 并入 log，trace 归 verbose（最细的一级） */
const CONSOLE_REDIRECTS: ReadonlyArray<{
  method: 'log' | 'info' | 'warn' | 'error' | 'debug' | 'trace';
  level: LogLevel;
}> = [
  { method: 'log', level: 'log' },
  { method: 'info', level: 'log' },
  { method: 'warn', level: 'warn' },
  { method: 'error', level: 'error' },
  { method: 'debug', level: 'debug' },
  { method: 'trace', level: 'verbose' },
];

/**
 * 把裸 console.* 接管到统一日志器（两个进程入口各调用一次）。消息经 util.format 拼成一行，
 * 交给一个无模块名的 Logger，行为与 `new Logger().log(...)` 完全一致（含请求上下文段）。
 * 空调用不出行；「正在输出」标志防递归——logger 的 forceConsole 路径会走回 console.*。
 * 本函数与转发处理器内部都不再调用 console.*。
 */
export function redirectConsoleToLogger(): void {
  const logger = new Logger();
  const emit: Record<LogLevel, (message: string) => void> = {
    log: (m) => logger.log(m),
    error: (m) => logger.error(m),
    warn: (m) => logger.warn(m),
    debug: (m) => logger.debug(m),
    verbose: (m) => logger.verbose(m),
    fatal: (m) => logger.fatal(m),
  };
  let printing = false;
  for (const { method, level } of CONSOLE_REDIRECTS) {
    console[method] = (...args: unknown[]) => {
      if (args.length === 0 || printing) return;
      printing = true;
      try {
        emit[level](util.format(...args));
      } finally {
        printing = false;
      }
    };
  }
}
