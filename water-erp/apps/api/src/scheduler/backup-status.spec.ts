/**
 * 备份结果文件的判读（2026-12-18 用户裁定「备份失败告警：只做站内通知」；设计
 * 2026-12-18-prod-backup-alerting-and-graceful-shutdown 第四节、第五节）。
 * 文件是生产备份脚本 backend/backup-databak.sh 写的（键=值一行一个）；这里只看「给定文件内容和现在，判成什么、说什么」。
 * 什么时候去读文件、发了以后怎么办在 backup-status-monitor.service.spec.ts。
 */
import { createHash } from 'crypto';
import {
  BACKUP_ALERT_TYPES,
  BACKUP_OK_MAX_AGE_MS,
  BACKUP_RUNNING_MAX_AGE_MS,
  BACKUP_STATUS_FILE_ENV,
  DEFAULT_BACKUP_STATUS_FILE,
  assessBackupStatus,
  formatBackupTime,
} from './backup-status';

/** 北京时间 2026-12-18 10:00 */
const NOW = Date.parse('2026-12-18T02:00:00Z');
/** 北京时间 12-18 04:10:01 / 04:10:02 */
const START_TODAY = '2026-12-17T20:10:01Z';
const END_TODAY = '2026-12-17T20:10:02Z';
/** 北京时间 12-17 04:10:01 / 04:10:02 */
const START_YESTERDAY = '2026-12-16T20:10:01Z';
const END_YESTERDAY = '2026-12-16T20:10:02Z';

const H = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** 照脚本的写法拼一份结果文件（键=值一行一个，末尾有换行） */
const file = (lines: Record<string, string | undefined>): string =>
  Object.entries(lines)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n') + '\n';

const okFile = (started: string, finished: string) =>
  file({ VERSION: '1', STATUS: 'OK', STARTED_AT: started, FINISHED_AT: finished, MINIO_OBJECTS: '905', ATTACHMENT_FILES: '20', SECONDS: '1' });
const failedFile = (started: string, finished: string, reason?: string) =>
  file({ VERSION: '1', STATUS: 'FAILED', STARTED_AT: started, FINISHED_AT: finished, REASON: reason });
const runningFile = (started: string) => file({ VERSION: '1', STATUS: 'RUNNING', STARTED_AT: started });

const TAIL = '之后的备份成功后，这条待办会自动办结。';

describe('assessBackupStatus', () => {
  it('没有结果文件：回空', () => {
    expect(assessBackupStatus(null, NOW)).toBeNull();
  });

  it('成功且不到 26 小时：办结', () => {
    const r = assessBackupStatus(okFile(START_TODAY, END_TODAY), NOW);

    expect(r?.verdict).toEqual({ action: 'clear' });
    expect(r?.key).toBe(`ok｜${Date.parse(END_TODAY)}`);
  });

  it('成功但超过 26 小时：报没有按时运行（时刻取结束时刻）', () => {
    const r = assessBackupStatus(okFile(START_YESTERDAY, END_YESTERDAY), NOW);

    expect(r?.verdict).toEqual({
      action: 'alert',
      type: 'BACKUP_OVERDUE',
      title: '数据备份没有按时运行',
      content: `最近一次每日数据备份是 12月17日 04:10，之后超过一天没有新的备份。请系统维护人员检查服务器上的备份定时任务；备份恢复后，这条待办会自动办结。`,
    });
    expect(r?.key).toBe(`overdue｜${Date.parse(END_YESTERDAY)}`);
  });

  it('失败：报失败，带时刻和原因', () => {
    const r = assessBackupStatus(failedFile(START_TODAY, END_TODAY, '备份盘 /data-bak 没挂上'), NOW);

    expect(r?.verdict).toEqual({
      action: 'alert',
      type: 'BACKUP_FAILED',
      title: '数据备份失败',
      content: `12月18日 04:10 的每日数据备份没有成功：备份盘 /data-bak 没挂上。请系统维护人员处理；${TAIL}`,
    });
    expect(r?.key).toBe(`failed｜${Date.parse(START_TODAY)}｜备份盘 /data-bak 没挂上`);
  });

  it('失败但没记原因：正文里说「没有记下原因」', () => {
    const r = assessBackupStatus(failedFile(START_TODAY, END_TODAY), NOW);

    expect(r?.verdict).toEqual(
      expect.objectContaining({ action: 'alert', type: 'BACKUP_FAILED', content: `12月18日 04:10 的每日数据备份没有成功：没有记下原因。请系统维护人员处理；${TAIL}` }),
    );
  });

  it('失败之后超过 26 小时没有新的备份：报没有按时运行', () => {
    const r = assessBackupStatus(failedFile(START_YESTERDAY, END_YESTERDAY, '备份盘 /data-bak 没挂上'), NOW);

    expect(r?.verdict).toEqual(expect.objectContaining({ action: 'alert', type: 'BACKUP_OVERDUE' }));
    expect(r?.key).toBe(`overdue｜${Date.parse(END_YESTERDAY)}`);
  });

  it('正在跑、不到 6 小时：不动（上一轮失败的告警接着挂着）', () => {
    const r = assessBackupStatus(runningFile(iso(NOW - 2 * H - 30 * 60_000)), NOW);

    expect(r?.verdict).toEqual({ action: 'ignore' });
    expect(r?.key).toBe(`running｜${NOW - 2 * H - 30 * 60_000}`);
  });

  it('正在跑、超过 6 小时：报失败（没跑完）', () => {
    // 北京时间 12-18 03:00 开始，现在 10:00
    const r = assessBackupStatus(runningFile('2026-12-17T19:00:00Z'), NOW);

    expect(r?.verdict).toEqual({
      action: 'alert',
      type: 'BACKUP_FAILED',
      title: '数据备份失败',
      content: `12月18日 03:00 开始的每日数据备份到现在还没有结束。请系统维护人员查看；${TAIL}`,
    });
    expect(r?.key).toBe(`stuck｜${Date.parse('2026-12-17T19:00:00Z')}`);
  });

  it('读不出来：状态不认识、没有开始时间、开始时间不是时间、半截文件、空文件，都报「读不出来」，不抛错', () => {
    const unreadable = {
      content: `读不出每日数据备份的结果，请系统维护人员查看服务器上的备份脚本；${TAIL}`,
      type: 'BACKUP_FAILED',
      title: '数据备份失败',
      action: 'alert',
    };
    const samples = [
      file({ VERSION: '1', STATUS: 'WEIRD', STARTED_AT: START_TODAY }),
      file({ VERSION: '1', STATUS: 'FAILED', FINISHED_AT: END_TODAY, REASON: 'x' }), // 没有开始时间
      file({ VERSION: '1', STATUS: 'FAILED', STARTED_AT: '昨天凌晨', REASON: 'x' }), // 开始时间不是时间
      'STATUS=O', // 写到一半
      '', // 空文件
      '这不是结果文件\n',
    ];
    for (const text of samples) {
      const r = assessBackupStatus(text, NOW);
      expect(r?.verdict).toEqual(unreadable);
      expect(r?.key).toBe(`unreadable｜${createHash('sha256').update(text).digest('hex').slice(0, 16)}`);
    }
  });

  it('成功的那份缺结束时刻：当它跟开始时刻同时结束', () => {
    const r = assessBackupStatus(file({ VERSION: '1', STATUS: 'OK', STARTED_AT: START_TODAY }), NOW);

    expect(r?.verdict).toEqual({ action: 'clear' });
    expect(r?.key).toBe(`ok｜${Date.parse(START_TODAY)}`);
  });

  it('键：同一份内容两次相同；成功和失败之间、两次不同的失败之间不同', () => {
    const ok = okFile(START_TODAY, END_TODAY);
    expect(assessBackupStatus(ok, NOW)?.key).toBe(assessBackupStatus(ok, NOW + 60_000)?.key);
    const failA = failedFile(START_TODAY, END_TODAY, '甲');
    const failB = failedFile(START_TODAY, END_TODAY, '乙');
    const failC = failedFile(START_YESTERDAY, END_YESTERDAY, '甲');
    const keys = new Set([ok, failA, failB, failC].map((t) => assessBackupStatus(t, NOW)?.key));
    expect(keys.size).toBe(4);
    // 同一份失败隔一会儿再看：还是同一个键（只报一次靠它）
    expect(assessBackupStatus(failA, NOW)?.key).toBe(assessBackupStatus(failA, NOW + 5 * 60_000)?.key);
  });

  it('带回车、多出不认识的键、键值两边带空格：都读得出来', () => {
    const text = ['VERSION=1', 'STATUS=FAILED', `STARTED_AT=${START_TODAY}`, `FINISHED_AT=${END_TODAY}`, 'REASON=复制附件目录出错', 'SOMETHING_NEW=x', ''].join('\r\n');

    const r = assessBackupStatus(text, NOW);

    expect(r?.verdict).toEqual(
      expect.objectContaining({ action: 'alert', type: 'BACKUP_FAILED', content: `12月18日 04:10 的每日数据备份没有成功：复制附件目录出错。请系统维护人员处理；${TAIL}` }),
    );
  });

  it('正好 26 小时算按时，超过一毫秒才算超；正在跑的 6 小时同理', () => {
    const boundary = NOW - BACKUP_OK_MAX_AGE_MS;
    expect(assessBackupStatus(okFile(iso(boundary - 1000), iso(boundary)), NOW)?.verdict).toEqual({ action: 'clear' });
    expect(assessBackupStatus(okFile(iso(boundary - 1001), iso(boundary - 1)), NOW)?.verdict).toEqual(
      expect.objectContaining({ action: 'alert', type: 'BACKUP_OVERDUE' }),
    );
    expect(BACKUP_OK_MAX_AGE_MS).toBe(26 * H);

    const stuck = NOW - BACKUP_RUNNING_MAX_AGE_MS;
    expect(assessBackupStatus(runningFile(iso(stuck)), NOW)?.verdict).toEqual({ action: 'ignore' });
    expect(assessBackupStatus(runningFile(iso(stuck - 1)), NOW)?.verdict).toEqual(expect.objectContaining({ action: 'alert', type: 'BACKUP_FAILED' }));
    expect(BACKUP_RUNNING_MAX_AGE_MS).toBe(6 * H);
  });

  it('时刻比现在还晚（机器时钟对不上）：不当成超时，也不当成没跑完', () => {
    const future = iso(NOW + 2 * H);
    expect(assessBackupStatus(runningFile(future), NOW)?.verdict).toEqual({ action: 'ignore' });
    expect(assessBackupStatus(okFile(future, future), NOW)?.verdict).toEqual({ action: 'clear' });
  });
});

describe('formatBackupTime 与常量', () => {
  it('时刻按北京时间出字：不看进程时区', () => {
    expect(formatBackupTime(Date.parse('2026-12-17T20:10:01Z'))).toBe('12月18日 04:10');
    expect(formatBackupTime(Date.parse('2027-01-01T16:05:00Z'))).toBe('1月2日 00:05');
  });

  it('常量与设计一致', () => {
    expect([...BACKUP_ALERT_TYPES]).toEqual(['BACKUP_FAILED', 'BACKUP_OVERDUE']);
    expect(BACKUP_STATUS_FILE_ENV).toBe('BACKUP_STATUS_FILE');
    expect(DEFAULT_BACKUP_STATUS_FILE).toBe('/backup-status/last-run');
  });
});
