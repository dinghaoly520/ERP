/**
 * 备份结果文件的判读（2026-12-18 用户裁定「备份失败告警：只做站内通知」；设计
 * docs/superpowers/specs/2026-12-18-prod-backup-alerting-and-graceful-shutdown-design.md 第四、五节）。
 *
 * 生产备份脚本 backend/backup-databak.sh 每跑一次写一个结果文件（键=值一行一个，时刻是世界时）：
 *   VERSION=1 / STATUS=RUNNING|OK|FAILED / STARTED_AT / FINISHED_AT / REASON / MINIO_OBJECTS / ATTACHMENT_FILES / SECONDS
 * 这里是纯函数：给定文件内容和「现在」，判成下面几种之一——
 *   OK，结束不超过 26 小时            → clear   办结两种告警里没办结的
 *   RUNNING，开始不超过 6 小时        → ignore  不动（上一轮失败的告警接着挂着，等这一轮的结果）
 *   FAILED                            → alert   「数据备份失败」，带时刻和原因
 *   RUNNING，开始超过 6 小时还没结束   → alert   「数据备份失败」，没跑完
 *   文件读不懂                        → alert   「数据备份失败」，结果读不出来
 *   OK 或 FAILED，结束超过 26 小时     → alert   「数据备份没有按时运行」
 * 只有成功才办结：新一轮开始跑不算。时刻一律按绝对时间算、按北京时间出字，不看进程时区。
 * 什么时候去读文件、发了以后怎么办在 backup-status-monitor.service.ts。
 */
import { createHash } from 'crypto';

/** 环境变量名：结果文件在容器里的路径；设成空串关闭 */
export const BACKUP_STATUS_FILE_ENV = 'BACKUP_STATUS_FILE';
/** 不设环境变量时的路径（生产由编排把宿主机 /var/lib/water-erp-backup 只读挂到 /backup-status） */
export const DEFAULT_BACKUP_STATUS_FILE = '/backup-status/last-run';
/** 结束超过这个时长没有新的备份，算没按时运行（每天 04:10 的任务，到第二天 06:10 还没见到结果） */
export const BACKUP_OK_MAX_AGE_MS = 26 * 60 * 60 * 1000;
/** 一次备份开始超过这个时长还没结束，算没跑完（到上午 10:10 还没跑完） */
export const BACKUP_RUNNING_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export const BACKUP_ALERT_TYPES = ['BACKUP_FAILED', 'BACKUP_OVERDUE'] as const;
export type BackupAlertType = (typeof BACKUP_ALERT_TYPES)[number];

export interface BackupAlert {
  type: BackupAlertType;
  title: string;
  content: string;
}

export type BackupVerdict =
  | { action: 'clear' }
  | { action: 'ignore' }
  | ({ action: 'alert' } & BackupAlert);

export interface BackupAssessment {
  /** 「动作｜内容」：同一份内容判两次键相同——只报一次靠它 */
  key: string;
  verdict: BackupVerdict;
}

const TAIL = '之后的备份成功后，这条待办会自动办结。';
const FAILED_TITLE = '数据备份失败';
const OVERDUE_TITLE = '数据备份没有按时运行';
const NO_REASON = '没有记下原因';

interface ParsedStatus {
  status: 'RUNNING' | 'OK' | 'FAILED';
  startedAt: number;
  /** 成功或失败的那份才有；缺了当它跟开始时刻同时结束 */
  finishedAt: number;
  reason: string;
}

function parseStatusFile(text: string): ParsedStatus | null {
  const kv = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    kv.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const status = kv.get('STATUS');
  if (status !== 'RUNNING' && status !== 'OK' && status !== 'FAILED') return null;
  const startedRaw = kv.get('STARTED_AT') ?? '';
  const startedAt = Date.parse(startedRaw);
  if (!startedRaw || Number.isNaN(startedAt)) return null;
  // 结束时刻写得不认识就不认这份结果（宁可报「读不出来」，也不拿错的时间去判有没有超时）
  const finishedRaw = kv.get('FINISHED_AT');
  const finishedAt = finishedRaw ? Date.parse(finishedRaw) : startedAt;
  if (Number.isNaN(finishedAt)) return null;
  return { status, startedAt, finishedAt, reason: kv.get('REASON') ?? '' };
}

const unreadable = (text: string): BackupAssessment => ({
  key: `unreadable｜${createHash('sha256').update(text).digest('hex').slice(0, 16)}`,
  verdict: {
    action: 'alert',
    type: 'BACKUP_FAILED',
    title: FAILED_TITLE,
    content: `读不出每日数据备份的结果，请系统维护人员查看服务器上的备份脚本；${TAIL}`,
  },
});

/** 北京时间「12月18日 04:10」——不看进程时区 */
export function formatBackupTime(ms: number): string {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('month')}月${get('day')}日 ${get('hour')}:${get('minute')}`;
}

/**
 * 判读一份结果文件。`text` 为空（文件不存在）回空。
 * 「比现在还晚」的时刻（机器时钟对不上）不算超时、也不算没跑完——那种情况另有人管，这里不拿它报故障。
 */
export function assessBackupStatus(text: string | null, nowMs: number): BackupAssessment | null {
  if (text === null) return null;

  const parsed = parseStatusFile(text);
  if (!parsed) return unreadable(text);

  if (parsed.status === 'RUNNING') {
    const runningFor = nowMs - parsed.startedAt;
    if (runningFor > BACKUP_RUNNING_MAX_AGE_MS) {
      return {
        key: `stuck｜${parsed.startedAt}`,
        verdict: {
          action: 'alert',
          type: 'BACKUP_FAILED',
          title: FAILED_TITLE,
          content: `${formatBackupTime(parsed.startedAt)} 开始的每日数据备份到现在还没有结束。请系统维护人员查看；${TAIL}`,
        },
      };
    }
    return { key: `running｜${parsed.startedAt}`, verdict: { action: 'ignore' } };
  }

  if (nowMs - parsed.finishedAt > BACKUP_OK_MAX_AGE_MS) {
    return {
      key: `overdue｜${parsed.finishedAt}`,
      verdict: {
        action: 'alert',
        type: 'BACKUP_OVERDUE',
        title: OVERDUE_TITLE,
        content: `最近一次每日数据备份是 ${formatBackupTime(parsed.finishedAt)}，之后超过一天没有新的备份。请系统维护人员检查服务器上的备份定时任务；备份恢复后，这条待办会自动办结。`,
      },
    };
  }

  if (parsed.status === 'OK') return { key: `ok｜${parsed.finishedAt}`, verdict: { action: 'clear' } };

  const reason = parsed.reason || NO_REASON;
  return {
    key: `failed｜${parsed.startedAt}｜${reason}`,
    verdict: {
      action: 'alert',
      type: 'BACKUP_FAILED',
      title: FAILED_TITLE,
      content: `${formatBackupTime(parsed.startedAt)} 的每日数据备份没有成功：${reason}。请系统维护人员处理；${TAIL}`,
    },
  };
}
