/**
 * 每日备份结果的定时检查（2026-12-18 用户裁定「备份失败告警：只做站内通知」；设计
 * 2026-12-18-prod-backup-alerting-and-graceful-shutdown 第五节）。
 * 判读规则本体在 scheduler/backup-status.ts（有自己的单测）；这里只看：什么时候去读文件、读了以后发不发、
 * 办结不办结、出错怎么办。通知服务、读文件都是替身——不连库、不读盘（最后一条除外）。
 */
import { Test } from '@nestjs/testing';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { NotificationService } from '../notification/notification.service';
import { BACKUP_CHECK_FIRST_DELAY_MS, BackupStatusMonitorService } from './backup-status-monitor.service';

/** 北京时间 2026-12-18 10:00 */
const NOW = new Date('2026-12-18T02:00:00Z');

const file = (lines: Record<string, string | undefined>): string =>
  Object.entries(lines)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n') + '\n';
const failed = (started: string, reason: string) => file({ VERSION: '1', STATUS: 'FAILED', STARTED_AT: started, FINISHED_AT: started, REASON: reason });
const ok = () => file({ VERSION: '1', STATUS: 'OK', STARTED_AT: '2026-12-17T20:10:01Z', FINISHED_AT: '2026-12-17T20:10:02Z', MINIO_OBJECTS: '905', ATTACHMENT_FILES: '20', SECONDS: '1' });
const running = () => file({ VERSION: '1', STATUS: 'RUNNING', STARTED_AT: '2026-12-17T23:30:00Z' });

describe('BackupStatusMonitorService', () => {
  let service: BackupStatusMonitorService;
  let notifications: { sendInAppToRole: jest.Mock; resolveAllOfType: jest.Mock; countOpenOfType: jest.Mock };
  let readFile: jest.SpyInstance;
  let logger: { log: jest.SpyInstance; warn: jest.SpyInstance; error: jest.SpyInstance };
  let savedEnv: string | undefined;

  const build = async () => {
    const mod = await Test.createTestingModule({
      providers: [BackupStatusMonitorService, { provide: NotificationService, useValue: notifications }],
    }).compile();
    service = mod.get(BackupStatusMonitorService);
    readFile = jest.spyOn(service as any, 'readStatusFile').mockResolvedValue(null);
    const inner = (service as any).logger;
    logger = {
      log: jest.spyOn(inner, 'log').mockImplementation(() => {}),
      warn: jest.spyOn(inner, 'warn').mockImplementation(() => {}),
      error: jest.spyOn(inner, 'error').mockImplementation(() => {}),
    };
  };

  beforeAll(() => {
    savedEnv = process.env.BACKUP_STATUS_FILE;
    delete process.env.BACKUP_STATUS_FILE;
  });
  afterAll(() => {
    if (savedEnv === undefined) delete process.env.BACKUP_STATUS_FILE;
    else process.env.BACKUP_STATUS_FILE = savedEnv;
  });

  beforeEach(async () => {
    delete process.env.BACKUP_STATUS_FILE;
    notifications = {
      sendInAppToRole: jest.fn().mockResolvedValue([]),
      resolveAllOfType: jest.fn().mockResolvedValue({ count: 0 }),
      countOpenOfType: jest.fn().mockResolvedValue(0),
    };
    await build();
  });

  it('关着（环境变量是空串）：不读文件、什么都不发', async () => {
    delete process.env.BACKUP_STATUS_FILE;
    process.env.BACKUP_STATUS_FILE = '';
    await build();

    await expect(service.checkOnce(NOW)).resolves.toBe('off');

    expect(readFile).not.toHaveBeenCalled();
    expect(notifications.sendInAppToRole).not.toHaveBeenCalled();
    expect(notifications.resolveAllOfType).not.toHaveBeenCalled();
    expect(logger.log).not.toHaveBeenCalled();
  });

  it('没有结果文件：什么都不发、不办结、不打日志（开发机上就是这样）', async () => {
    await expect(service.checkOnce(NOW)).resolves.toBe('no-file');
    await expect(service.checkOnce(NOW)).resolves.toBe('no-file');

    expect(notifications.sendInAppToRole).not.toHaveBeenCalled();
    expect(notifications.resolveAllOfType).not.toHaveBeenCalled();
    expect(notifications.countOpenOfType).not.toHaveBeenCalled();
    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('失败的结果文件：给管理员发一条「数据备份失败」，只走站内、不带链接', async () => {
    readFile.mockResolvedValue(failed('2026-12-17T20:10:01Z', '备份盘 /data-bak 没挂上'));

    await expect(service.checkOnce(NOW)).resolves.toBe('alert');

    expect(notifications.sendInAppToRole).toHaveBeenCalledTimes(1);
    expect(notifications.sendInAppToRole).toHaveBeenCalledWith('admin', {
      type: 'BACKUP_FAILED',
      title: '数据备份失败',
      content: '12月18日 04:10 的每日数据备份没有成功：备份盘 /data-bak 没挂上。请系统维护人员处理；之后的备份成功后，这条待办会自动办结。',
      link: undefined, // 不带链接：DTO 不收 null，不传就是空
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0][0])).toContain('备份告警：数据备份失败');
  });

  it('同一份内容再查一次：不重发、不办结', async () => {
    readFile.mockResolvedValue(failed('2026-12-17T20:10:01Z', '备份盘 /data-bak 没挂上'));
    await service.checkOnce(NOW);
    // 报的那一次自己会去办结旧的（两种类型各一次）；下面只看「再查三次，什么都没再多做」
    const resolvedAfterAlert = notifications.resolveAllOfType.mock.calls.length;
    const countedAfterAlert = notifications.countOpenOfType.mock.calls.length;

    for (let i = 0; i < 3; i += 1) await expect(service.checkOnce(new Date(NOW.getTime() + (i + 1) * 5 * 60_000))).resolves.toBe('none');

    expect(notifications.sendInAppToRole).toHaveBeenCalledTimes(1);
    expect(notifications.resolveAllOfType.mock.calls.length).toBe(resolvedAfterAlert);
    expect(notifications.countOpenOfType.mock.calls.length).toBe(countedAfterAlert);
  });

  it('成功：把两种类型没办结的办结', async () => {
    readFile.mockResolvedValue(failed('2026-12-17T20:10:01Z', '复制附件目录出错'));
    await service.checkOnce(NOW);
    notifications.countOpenOfType.mockResolvedValue(1);
    notifications.resolveAllOfType.mockResolvedValue({ count: 2 });
    readFile.mockResolvedValue(ok());

    await expect(service.checkOnce(NOW)).resolves.toBe('clear');

    // 前两次是「报失败」时办结旧的（带时间界）；这两次才是恢复后的办结（不带时间界）
    expect(notifications.resolveAllOfType.mock.calls.slice(-2)).toEqual([['BACKUP_FAILED'], ['BACKUP_OVERDUE']]);
    expect(notifications.sendInAppToRole).toHaveBeenCalledTimes(1);
    expect(logger.log).toHaveBeenCalledWith('备份告警：备份已恢复，办结 4 条');
  });

  it('报新的之前先办结旧的：先发、后办结，只办结这次发送之前建的', async () => {
    readFile.mockResolvedValue(ok());
    await service.checkOnce(NOW);
    readFile.mockResolvedValue(failed('2026-12-17T20:10:01Z', '甲'));
    await service.checkOnce(NOW);
    readFile.mockResolvedValue(failed('2026-12-18T20:10:01Z', '乙'));
    const before = Date.now();

    await expect(service.checkOnce(new Date('2026-12-19T02:00:00Z'))).resolves.toBe('alert');

    expect(notifications.sendInAppToRole).toHaveBeenCalledTimes(2);
    // 第二次报（报「乙」）时的两次办结；第一轮成功、第二轮报「甲」各有过自己的
    expect(notifications.resolveAllOfType).toHaveBeenCalledTimes(4);
    const sentAt = notifications.sendInAppToRole.mock.invocationCallOrder[1];
    const thisRound = notifications.resolveAllOfType.mock.calls.slice(2);
    const thisRoundOrder = notifications.resolveAllOfType.mock.invocationCallOrder.slice(2);
    for (const call of thisRoundOrder) expect(call).toBeGreaterThan(sentAt);
    expect(thisRound.map((c) => c[0])).toEqual(['BACKUP_FAILED', 'BACKUP_OVERDUE']);
    for (const [, boundary] of thisRound) {
      expect(boundary).toBeInstanceOf(Date);
      expect(boundary.getTime()).toBeGreaterThanOrEqual(before);
    }
  });

  it('发送出错：不办结旧的，记一行错误，下一次照样重发', async () => {
    readFile.mockResolvedValue(failed('2026-12-17T20:10:01Z', '甲'));
    notifications.sendInAppToRole.mockRejectedValueOnce(new Error('数据库连不上'));

    await expect(service.cronCheck()).resolves.toBeUndefined(); // 不变成没人接的拒绝

    expect(notifications.resolveAllOfType).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(String(logger.error.mock.calls[0][0])).toContain('备份告警：这一轮检查出错：数据库连不上');

    await expect(service.checkOnce(NOW)).resolves.toBe('alert'); // 同一份内容，重来

    expect(notifications.sendInAppToRole).toHaveBeenCalledTimes(2);
    expect(notifications.resolveAllOfType).toHaveBeenCalledTimes(2);
  });

  it('新一轮开始跑：不动——不办结、不发（上一轮失败的告警接着挂着）', async () => {
    readFile.mockResolvedValue(failed('2026-12-17T20:10:01Z', '甲'));
    await service.checkOnce(NOW);
    notifications.resolveAllOfType.mockClear();

    readFile.mockResolvedValue(running());
    await expect(service.checkOnce(NOW)).resolves.toBe('none');

    expect(notifications.sendInAppToRole).toHaveBeenCalledTimes(1);
    expect(notifications.resolveAllOfType).not.toHaveBeenCalled();
    expect(notifications.countOpenOfType).not.toHaveBeenCalled();
  });

  it('文件不见了又回来：回来时按当时的状态重新判', async () => {
    readFile.mockResolvedValue(failed('2026-12-17T20:10:01Z', '甲'));
    await service.checkOnce(NOW);
    readFile.mockResolvedValue(null);
    await expect(service.checkOnce(NOW)).resolves.toBe('no-file');
    readFile.mockResolvedValue(failed('2026-12-17T20:10:01Z', '甲'));

    await expect(service.checkOnce(NOW)).resolves.toBe('alert');

    expect(notifications.sendInAppToRole).toHaveBeenCalledTimes(2);
  });

  it('第一次读到结果文件：记一行「开始盯」的日志，之后不再记', async () => {
    readFile.mockResolvedValue(ok());
    await service.checkOnce(NOW);
    await service.checkOnce(NOW);
    readFile.mockResolvedValue(failed('2026-12-17T20:10:01Z', '甲'));
    await service.checkOnce(NOW);

    const starts = logger.log.mock.calls.filter((c) => String(c[0]).includes('开始盯每日备份的结果'));
    expect(starts).toHaveLength(1);
    expect(String(starts[0][0])).toContain('/backup-status/last-run');
  });

  it('上一次检查还没结束：这一次直接跳过', async () => {
    let finish!: (text: string) => void;
    readFile.mockImplementation(() => new Promise<string | null>((resolve) => { finish = resolve; }));
    const first = service.checkOnce(NOW);

    await expect(service.checkOnce(NOW)).resolves.toBe('none');
    expect(readFile).toHaveBeenCalledTimes(1);

    finish(ok());
    await expect(first).resolves.toBe('clear');
  });

  it('定时任务每次调的是 checkOnce；里面出错记一行错误，不往外抛', async () => {
    const checkOnce = jest.spyOn(service, 'checkOnce').mockRejectedValueOnce(new Error('读盘出错'));

    await expect(service.cronCheck()).resolves.toBeUndefined();

    expect(checkOnce).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith('备份告警：这一轮检查出错：读盘出错');
  });

  it('启动 30 秒后查第一次（之后归定时任务）', async () => {
    jest.useFakeTimers();
    try {
      const checkOnce = jest.spyOn(service, 'checkOnce').mockResolvedValue('no-file');
      service.onModuleInit();
      expect(checkOnce).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(BACKUP_CHECK_FIRST_DELAY_MS - 1);
      expect(checkOnce).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);

      expect(checkOnce).toHaveBeenCalledTimes(1);
      expect(BACKUP_CHECK_FIRST_DELAY_MS).toBe(30_000);
    } finally {
      jest.useRealTimers();
    }
  });

  it('成功的那一轮：库里没有没办结的告警就不去办结（平时不写库）', async () => {
    readFile.mockResolvedValue(ok());

    await expect(service.checkOnce(NOW)).resolves.toBe('clear');

    expect(notifications.countOpenOfType.mock.calls).toEqual([['BACKUP_FAILED'], ['BACKUP_OVERDUE']]);
    expect(notifications.resolveAllOfType).not.toHaveBeenCalled();
    expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining('办结'));
  });

  it('成功的那一轮：有没办结的才办结', async () => {
    readFile.mockResolvedValue(ok());
    notifications.countOpenOfType.mockImplementation((type: string) => Promise.resolve(type === 'BACKUP_OVERDUE' ? 1 : 0));

    await service.checkOnce(NOW);

    expect(notifications.resolveAllOfType.mock.calls).toEqual([['BACKUP_OVERDUE']]);
  });

  it('读文件出错（不是「不存在」，比如挂错了、没权限）：按「读不出来」报一次，不抛错', async () => {
    // 真的去读一次盘：把一个目录当成结果文件
    const dir = mkdtempSync(join(tmpdir(), 'ba-monitor-'));
    mkdirSync(join(dir, 'last-run'));
    try {
      process.env.BACKUP_STATUS_FILE = join(dir, 'last-run');
      await build(); // 这一次不替换读文件的方法
      (service as any).readStatusFile.mockRestore?.();

      await expect(service.checkOnce(NOW)).resolves.toBe('alert');
      await expect(service.checkOnce(NOW)).resolves.toBe('none');

      expect(notifications.sendInAppToRole).toHaveBeenCalledTimes(1);
      expect(notifications.sendInAppToRole.mock.calls[0][1]).toEqual(
        expect.objectContaining({ type: 'BACKUP_FAILED', content: expect.stringContaining('读不出每日数据备份的结果') }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
