import { Logger } from '@nestjs/common';
import { AppLogger, createAppLogger, redirectConsoleToLogger, resolveLogLevels } from './app-logger';
import { formatLogTimestamp } from './log-format.util';
import { runWithLogContext } from './request-context.storage';

// 时间段由任务 2 的 formatLogTimestamp 负责并已钉测试；这里只断言整行的拼装，所以期望值用它算出来，与机器时区无关
const NOW = Date.UTC(2026, 10, 26, 2, 29, 8, 412);
const FIXED = formatLogTimestamp(NOW);
const ORIGINALS = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug, trace: console.trace };

describe('AppLogger（2026-11-26 日志完善）', () => {
  let out: string[];
  const restore: Array<() => void> = [];
  // 着色开关读 LOG_COLOR / NO_COLOR：先清掉环境里可能带着的值，免得外面的设置串进用例
  const COLOR_KEYS = ['LOG_COLOR', 'NO_COLOR'] as const;
  let savedColorEnv: Record<string, string | undefined>;
  beforeEach(() => {
    out = [];
    savedColorEnv = Object.fromEntries(COLOR_KEYS.map((k) => [k, process.env[k]]));
    COLOR_KEYS.forEach((k) => { delete process.env[k]; });
    const w = (s: unknown) => { out.push(String(s)); return true; };
    const so = jest.spyOn(process.stdout, 'write').mockImplementation(w as any);
    const se = jest.spyOn(process.stderr, 'write').mockImplementation(w as any);
    const now = jest.spyOn(Date, 'now').mockReturnValue(NOW);
    restore.push(() => so.mockRestore(), () => se.mockRestore(), () => now.mockRestore());
  });
  afterEach(() => {
    restore.splice(0).forEach((fn) => fn());
    Object.assign(console, ORIGINALS);
    Logger.overrideLogger(false);
    delete process.env.LOG_NODE;
    COLOR_KEYS.forEach((k) => { if (savedColorEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedColorEnv[k]!; });
  });

  describe('着色（2026-12-02）', () => {
    const G = (s: string) => `\u001b[38;5;245m${s}\u001b[0m`;

    it('时间、进程、请求号、门户、IP 灰色；级别与模块名按级别上色；身份与正文保持终端默认色', () => {
      Logger.overrideLogger(new AppLogger({ processName: 'api', colors: true }));
      runWithLogContext({ requestId: '7f3a9c12', kind: 'http', startedAt: 0, identity: { userId: 'u1', username: 'Swhi-CGZX-05', role: 'staff', displayName: '王强' }, portal: 'web', ip: '10.60.3.17' }, () => new Logger('OcrService').warn('hello'));
      expect(out).toEqual([
        `${G(FIXED)} \u001b[33m WARN\u001b[0m ${G('api')} ${G('[req=7f3a9c12]')} 王强(Swhi-CGZX-05·员工)${G('@采购管理工作台')}${G(' 10.60.3.17')} \u001b[33m[OcrService]\u001b[0m hello\n`,
      ]);
    });

    it('INFO 不再把整条正文染绿：绿色只落在级别与模块名；ERROR 的级别标签红且加粗，模块名红不加粗', () => {
      const logger = new AppLogger({ processName: 'api', colors: true });
      logger.log('任务开始', 'TenderProcessor');
      logger.error('失败了', 'TenderProcessor');
      logger.debug('细节', 'TenderProcessor');
      expect(out).toEqual([
        `${G(FIXED)} \u001b[32m INFO\u001b[0m ${G('api')} \u001b[32m[TenderProcessor]\u001b[0m 任务开始\n`,
        `${G(FIXED)} \u001b[1;31mERROR\u001b[0m ${G('api')} \u001b[31m[TenderProcessor]\u001b[0m 失败了\n`,
        `${G(FIXED)} \u001b[35mDEBUG\u001b[0m ${G('api')} \u001b[35m[TenderProcessor]\u001b[0m 细节\n`,
      ]);
    });

    it('已带着色的请求完成行原样输出，不被二次处理；没有模块名时行首不多空格', () => {
      new AppLogger({ processName: 'api', colors: true }).log('\u001b[32m→\u001b[0m 读取 GET /api/x \u001b[32;1m200\u001b[0m \u001b[38;5;245m5ms\u001b[0m');
      expect(out).toEqual([`${G(FIXED)} \u001b[32m INFO\u001b[0m ${G('api')} \u001b[32m→\u001b[0m 读取 GET /api/x \u001b[32;1m200\u001b[0m \u001b[38;5;245m5ms\u001b[0m\n`]);
    });

    it('节点名跟着进程名一起置灰；fatal 的级别标签红且加粗', () => {
      process.env.LOG_NODE = '生产';
      const logger = new AppLogger({ processName: 'ai-worker', colors: true });
      logger.verbose('细', 'Queue');
      logger.fatal('完了', 'Queue');
      expect(out).toEqual([
        `${G(FIXED)} \u001b[36mVERBOSE\u001b[0m ${G('ai-worker@生产')} \u001b[36m[Queue]\u001b[0m 细\n`,
        `${G(FIXED)} \u001b[1;31mFATAL\u001b[0m ${G('ai-worker@生产')} \u001b[31m[Queue]\u001b[0m 完了\n`,
      ]);
    });

    it('对象消息不着色：基类在着色打开时会连对象里的字符串、数字也交给 util.inspect 上色，这里压掉——转义码只出自结构段', () => {
      new AppLogger({ processName: 'api', colors: true }).debug({ plain: '对象消息', n: 42 }, 'Queue');
      expect(out).toEqual([`${G(FIXED)} \u001b[35mDEBUG\u001b[0m ${G('api')} \u001b[35m[Queue]\u001b[0m Object(2) {\n  plain: '对象消息',\n  n: 42\n}\n`]);
    });

    it('默认着色跟着 LOG_COLOR 走：未设置时看是不是终端（测试与管道里不着色），LOG_COLOR=on 时管道里也着色，NO_COLOR 一票否决', () => {
      new AppLogger({ processName: 'api' }).log('x');
      expect(out.pop()).toBe(`${FIXED}  INFO api x\n`);
      process.env.LOG_COLOR = 'on';
      new AppLogger({ processName: 'api' }).log('x');
      expect(out.pop()).toBe(`${G(FIXED)} \u001b[32m INFO\u001b[0m ${G('api')} x\n`);
      process.env.NO_COLOR = '1';
      new AppLogger({ processName: 'api' }).log('x');
      expect(out.pop()).toBe(`${FIXED}  INFO api x\n`);
    });

    it('着色不放松净化：身份里的控制字符仍换成 ?，不会自己往行里塞转义码', () => {
      Logger.overrideLogger(new AppLogger({ processName: 'api', colors: true }));
      runWithLogContext({ requestId: '7f3a9c12', kind: 'http', startedAt: 0, identity: { userId: 'u1', username: '甲\u001b[32m', role: 'staff' } }, () => new Logger().warn('boom'));
      expect(out).toEqual([`${G(FIXED)} \u001b[33m WARN\u001b[0m ${G('api')} ${G('[req=7f3a9c12]')} 甲??32m·员工 boom\n`]);
    });
  });

  it('行格式：时间 级别 进程 [模块] 消息', () => {
    new AppLogger({ processName: 'api', colors: false }).warn('hello', 'OcrService');
    expect(out).toEqual([`${FIXED}  WARN api [OcrService] hello\n`]);
  });

  it('new Logger(模块名) 的调用经模块名送到同一实例', () => {
    const logger = new AppLogger({ processName: 'api', colors: false });
    Logger.overrideLogger(logger);
    new Logger('OcrService').warn('hello');
    expect(out).toEqual([`${FIXED}  WARN api [OcrService] hello\n`]);
  });

  it('请求上下文出现在行里；没有上下文就没有这一段', () => {
    const logger = new AppLogger({ processName: 'api', colors: false });
    Logger.overrideLogger(logger);
    runWithLogContext({ requestId: '7f3a9c12', kind: 'http', startedAt: 0, portal: 'public', ip: '10.60.3.17' }, () => new Logger().warn('boom'));
    new Logger().warn('plain');
    expect(out).toEqual([`${FIXED}  WARN api [req=7f3a9c12] 匿名@信息门户 10.60.3.17 boom\n`, `${FIXED}  WARN api plain\n`]);
  });

  it('级别列定宽 5：log 显示 INFO，其余取大写', () => {
    const logger = new AppLogger({ processName: 'api', colors: false });
    const cases = [['error', 'ERROR'], ['log', ' INFO'], ['debug', 'DEBUG'], ['verbose', 'VERBOSE'], ['fatal', 'FATAL']] as const;
    for (const [level, label] of cases) {
      logger[level]('x');
      expect(out.pop()).toBe(`${FIXED} ${label} api x\n`);
    }
  });

  it('LOG_NODE 带节点名', () => {
    process.env.LOG_NODE = '生产';
    new AppLogger({ processName: 'api', colors: false }).log('x');
    expect(out).toEqual([`${FIXED}  INFO api@生产 x\n`]);
  });

  it('级别：生产默认不出 DEBUG 与 VERBOSE，LOG_LEVELS 可覆盖，无效项忽略', () => {
    const saved = { env: process.env.NODE_ENV, levels: process.env.LOG_LEVELS };
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.LOG_LEVELS;
      expect(resolveLogLevels()).toEqual(['log', 'warn', 'error', 'fatal']);
      process.env.LOG_LEVELS = 'debug, nope ,error';
      expect(resolveLogLevels()).toEqual(['error', 'debug']);
      process.env.LOG_LEVELS = '   ';
      expect(resolveLogLevels()).toEqual(['log', 'warn', 'error', 'fatal']);
      process.env.NODE_ENV = 'development';
      expect(resolveLogLevels()).toEqual(['log', 'error', 'warn', 'debug', 'verbose', 'fatal']);
    } finally {
      if (saved.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.env;
      if (saved.levels === undefined) delete process.env.LOG_LEVELS; else process.env.LOG_LEVELS = saved.levels;
    }
  });

  it('裸 console 调用转交日志器：级别对应、请求内带上下文、空调用不出行', () => {
    Logger.overrideLogger(new AppLogger({ processName: 'api', colors: false }));
    redirectConsoleToLogger();
    try {
      console.error('上传失败', new Error('x'));
      console.log();
      console.warn('慢');
      runWithLogContext({ requestId: '7f3a9c12', kind: 'http', startedAt: 0, portal: 'web', ip: '127.0.0.1' }, () => console.info('请求里出错'));
    } finally {
      Object.assign(console, ORIGINALS);
    }
    expect(out).toHaveLength(3);
    expect(out[0].startsWith(`${FIXED} ERROR api 上传失败 Error: x\n`)).toBe(true);
    expect(out[1]).toBe(`${FIXED}  WARN api 慢\n`);
    expect(out[2]).toBe(`${FIXED}  INFO api [req=7f3a9c12] 匿名@采购管理工作台 127.0.0.1 请求里出错\n`);
  });

  it('LOG_LEVELS 全无效时回退环境默认级别并告警（笔误不能静默关掉全部级别）', () => {
    const saved = { env: process.env.NODE_ENV, levels: process.env.LOG_LEVELS };
    try {
      process.env.LOG_LEVELS = 'nope,alsonope';
      delete process.env.NODE_ENV;
      expect(resolveLogLevels()).toEqual(['log', 'error', 'warn', 'debug', 'verbose', 'fatal']);
      process.env.NODE_ENV = 'production';
      expect(resolveLogLevels()).toEqual(['log', 'warn', 'error', 'fatal']);
      expect(out).toEqual([
        '[AppLogger] WARN LOG_LEVELS 里没有有效级别（nope,alsonope）——回退环境默认级别\n',
        '[AppLogger] WARN LOG_LEVELS 里没有有效级别（nope,alsonope）——回退环境默认级别\n',
      ]);
    } finally {
      if (saved.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.env;
      if (saved.levels === undefined) delete process.env.LOG_LEVELS; else process.env.LOG_LEVELS = saved.levels;
    }
  });

  it('console.trace 经接管发 VERBOSE：实现与 Nest 级别语义对齐（生产两级别都关、无行为差）', () => {
    Logger.overrideLogger(new AppLogger({ processName: 'api', colors: false }));
    redirectConsoleToLogger();
    try {
      console.trace('追踪');
    } finally {
      Object.assign(console, ORIGINALS);
    }
    expect(out).toEqual([`${FIXED} VERBOSE api 追踪\n`]);
  });

  it('createAppLogger：api 与 ai-worker 两个进程名', () => {
    createAppLogger('ai-worker').log('任务开始', 'TenderProcessor');
    expect(out).toEqual([expect.stringMatching(/ INFO ai-worker \[TenderProcessor\] 任务开始\n$/)]);
  });

  it('createAppLogger 按级别过滤：生产默认不出 DEBUG，其余环境出', () => {
    const saved = { env: process.env.NODE_ENV, levels: process.env.LOG_LEVELS };
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.LOG_LEVELS;
      const prod = createAppLogger('api');
      prod.debug('hidden');
      prod.log('shown');
      process.env.NODE_ENV = 'test';
      createAppLogger('api').debug('dev shown');
    } finally {
      if (saved.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.env;
      if (saved.levels === undefined) delete process.env.LOG_LEVELS; else process.env.LOG_LEVELS = saved.levels;
    }
    expect(out).toEqual([expect.stringMatching(/ INFO api shown\n$/), expect.stringMatching(/DEBUG api dev shown\n$/)]);
  });
});
