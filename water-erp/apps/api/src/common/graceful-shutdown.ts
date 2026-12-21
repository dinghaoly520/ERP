/**
 * 接口停机处理（2026-12-18 用户裁定「接口停机顺手修」；设计 docs/superpowers/specs/2026-12-18-prod-backup-alerting-and-graceful-shutdown-design.md 第六节）。
 *
 * 容器里的接口是 1 号进程（镜像的 CMD 是 exec 形式），不接停机信号的话，`docker stop` 每次都要等满
 * 10 秒宽限期再强杀——`Exited (137)`，正在处理的请求被硬掐。这里做的只有三件事：
 *   - 收到第一个信号就关服务，关完以 0 退出；
 *   - 超过宽限还没关完，以 1 退出（比编排的 10 秒短，留出记日志的时间）；
 *   - 关的过程中再来的信号不理。
 * 不用 Nest 自带的 enableShutdownHooks：它收尾完是把收到的信号原样再发一次，1 号进程没有人接这个信号，
 * 内核直接丢掉，进程退不出来；它也没有超时兜底。
 * 用法见 main.ts：在创建应用**之前**就装上，启动途中被停也直接退出。
 */

/** 停机宽限（毫秒） */
export const SHUTDOWN_GRACE_MS = 8000;

/** 接哪些信号：docker stop 发 SIGTERM，开发时按 Ctrl+C 是 SIGINT */
export const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGINT'];

export interface ShutdownLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface ShutdownHandlerDeps {
  /** 关服务。应用还没建出来时应当直接结束 */
  close: () => Promise<void>;
  logger: ShutdownLogger;
  /** 缺省 SHUTDOWN_GRACE_MS */
  graceMs?: number;
  /** 缺省 process.exit */
  exit?: (code: number) => void;
  /** 缺省 setTimeout 的包装，返回取消函数；用例里换成自己记回调的版本，不用假时钟 */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

const defaultSetTimer = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

/** 造一个信号处理：同一个处理只认第一个信号，之后的不理 */
export function createShutdownHandler(deps: ShutdownHandlerDeps): (signal: string) => void {
  const graceMs = deps.graceMs ?? SHUTDOWN_GRACE_MS;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const setTimer = deps.setTimer ?? defaultSetTimer;
  const { logger } = deps;
  let stopping = false;

  return (signal: string): void => {
    if (stopping) return;
    stopping = true;
    const startedAt = Date.now();
    logger.log(`收到 ${signal}，接口开始停止`);

    let finished = false;
    let cancelTimer = (): void => {};
    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      cancelTimer();
      exit(code);
    };

    cancelTimer = setTimer(() => {
      logger.warn(`停止超过 ${graceMs} 毫秒还没完成，直接退出`);
      finish(1);
    }, graceMs);

    deps.close().then(
      () => {
        if (finished) return; // 已经超时退出了，不再说「已停止」
        logger.log(`接口已停止（用时 ${Date.now() - startedAt} 毫秒）`);
        finish(0);
      },
      (err: unknown) => {
        logger.error(`接口停止时出错：${(err as Error)?.message ?? String(err)}`);
        finish(1);
      },
    );
  };
}

/** 给目标（缺省是 process）的每个信号登记同一个处理 */
export function installGracefulShutdown(
  target: { on(event: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown },
  handler: (signal: string) => void,
  signals: readonly NodeJS.Signals[] = SHUTDOWN_SIGNALS,
): void {
  for (const signal of signals) target.on(signal, handler);
}
