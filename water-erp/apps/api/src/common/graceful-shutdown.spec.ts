import { readFileSync } from 'fs';
import { join } from 'path';
import { stripComments } from '../../test/helpers/strip-comments';
import {
  SHUTDOWN_GRACE_MS,
  createShutdownHandler,
  installGracefulShutdown,
} from './graceful-shutdown';

/**
 * 接口停机处理（2026-12-18 用户裁定「接口停机顺手修」，设计 2026-12-18-prod-backup-alerting-and-graceful-shutdown）。
 * 容器里的接口是 1 号进程：不接停机信号的话，docker stop 每次都要等满 10 秒宽限期再强杀（Exited 137）。
 * 这里只看处理本身的次序与退出码；真信号、真 Nest 应用的那一遍在计划 Task 1 Step 5 的冒烟里。
 */
type Deferred = { promise: Promise<void>; finish: () => void; fail: (e: Error) => void };

const deferredClose = (): Deferred => {
  let finish!: () => void;
  let fail!: (e: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { promise, finish, fail };
};

const mkDeps = (over: { close?: () => Promise<void>; graceMs?: number } = {}) => {
  const exit = jest.fn<void, [number]>();
  const logs: string[] = [];
  const logger = {
    log: (m: string) => void logs.push(`log ${m}`),
    warn: (m: string) => void logs.push(`warn ${m}`),
    error: (m: string) => void logs.push(`error ${m}`),
  };
  let timerFn: (() => void) | null = null;
  let timerMs = -1;
  let timerCancelled = false;
  const setTimer = jest.fn((fn: () => void, ms: number) => {
    timerFn = fn;
    timerMs = ms;
    return () => {
      timerCancelled = true;
    };
  });
  const close = jest.fn(over.close ?? (async () => {}));
  const handler = createShutdownHandler({ close, logger, exit, setTimer, graceMs: over.graceMs });
  return {
    handler,
    exit,
    logs,
    close,
    timerMs: () => timerMs,
    timerCancelled: () => timerCancelled,
    fireTimer: () => timerFn!(),
  };
};

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const exitCodes = (exit: jest.Mock) => exit.mock.calls.map((c) => c[0]);

describe('createShutdownHandler', () => {
  it('收到第一个信号：关服务，关完以 0 退出', async () => {
    const d = mkDeps();

    d.handler('SIGTERM');

    expect(d.close).toHaveBeenCalledTimes(1);
    expect(d.exit).not.toHaveBeenCalled(); // 还没关完不退
    expect(d.logs[0]).toContain('SIGTERM');
    expect(d.logs[0]).toContain('开始停止');
    await flush();

    expect(exitCodes(d.exit)).toEqual([0]);
    expect(d.timerCancelled()).toBe(true);
    expect(d.logs.join('\n')).toContain('已停止');
  });

  it('关的过程中再来信号不理', async () => {
    const pending = deferredClose();
    const d = mkDeps({ close: () => pending.promise });

    d.handler('SIGTERM');
    d.handler('SIGTERM');
    d.handler('SIGINT');
    expect(d.close).toHaveBeenCalledTimes(1);
    expect(d.logs.filter((l) => l.includes('开始停止'))).toHaveLength(1);

    pending.finish();
    await flush();
    expect(exitCodes(d.exit)).toEqual([0]);
  });

  it('超过时限还没关完：以 1 退出，之后关完了也不再退', async () => {
    const pending = deferredClose();
    const d = mkDeps({ close: () => pending.promise, graceMs: 300 });

    d.handler('SIGTERM');
    expect(d.timerMs()).toBe(300);
    d.fireTimer();

    expect(exitCodes(d.exit)).toEqual([1]);
    expect(d.logs.filter((l) => l.startsWith('warn') && l.includes('300 毫秒') && l.includes('直接退出'))).toHaveLength(1);

    pending.finish();
    await flush();
    expect(d.exit).toHaveBeenCalledTimes(1);
    expect(d.logs.join('\n')).not.toContain('已停止');
  });

  it('关的时候出错：记一行错误，以 1 退出', async () => {
    const pending = deferredClose();
    const d = mkDeps({ close: () => pending.promise });

    d.handler('SIGTERM');
    pending.fail(new Error('连接池关不上'));
    await flush();

    expect(exitCodes(d.exit)).toEqual([1]);
    expect(d.logs.filter((l) => l.startsWith('error') && l.includes('连接池关不上'))).toHaveLength(1);
    expect(d.timerCancelled()).toBe(true);
  });

  it('应用还没建出来就收到信号：直接以 0 退出', async () => {
    const d = mkDeps({ close: async () => {} });

    d.handler('SIGTERM');
    await flush();

    expect(d.close).toHaveBeenCalledTimes(1);
    expect(exitCodes(d.exit)).toEqual([0]);
  });

  it('缺省时限是 8 秒', () => {
    expect(SHUTDOWN_GRACE_MS).toBe(8000);
    const exit = jest.fn<void, [number]>();
    const setTimer = jest.fn((_fn: () => void, _ms: number) => () => {});
    const handler = createShutdownHandler({
      close: async () => {},
      logger: { log: () => {}, warn: () => {}, error: () => {} },
      exit,
      setTimer,
    });

    handler('SIGINT');

    expect(setTimer.mock.calls[0][1]).toBe(SHUTDOWN_GRACE_MS);
  });
});

describe('installGracefulShutdown', () => {
  it('两个信号各登记一次，用的是同一个处理', () => {
    const on = jest.fn();
    const handler = jest.fn();

    installGracefulShutdown({ on }, handler);

    expect(on.mock.calls).toEqual([
      ['SIGTERM', handler],
      ['SIGINT', handler],
    ]);
  });
});

describe('main.ts 的接线（读源码）', () => {
  const src = stripComments(readFileSync(join(__dirname, '..', 'main.ts'), 'utf8'));

  it('在创建应用之前就装上停机处理，关的是当前应用', () => {
    const installAt = src.indexOf('installGracefulShutdown(');
    const createAt = src.indexOf('NestFactory.create(');

    expect(installAt).toBeGreaterThan(-1);
    expect(createAt).toBeGreaterThan(installAt);
    expect(src).toContain('currentApp = app');
    expect(src).toContain('close: async () => { await currentApp?.close(); }');
  });

  it('不另起一套：main.ts 里没有手写的信号监听，也不用 Nest 自带的 enableShutdownHooks（1 号进程退不出来、没有超时兜底）', () => {
    expect(src).not.toMatch(/process\.on\(\s*['"]SIG/);
    expect(src).not.toContain('enableShutdownHooks');
  });
});
