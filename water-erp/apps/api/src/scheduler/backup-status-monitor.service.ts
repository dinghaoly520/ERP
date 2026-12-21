/**
 * 每日备份结果的定时检查（2026-12-18 用户裁定「备份失败告警：只做站内通知」；设计
 * docs/superpowers/specs/2026-12-18-prod-backup-alerting-and-graceful-shutdown-design.md 第五节）。
 *
 * 生产备份脚本 backend/backup-databak.sh 每跑一次写一个结果文件（宿主机 /var/lib/water-erp-backup/last-run，
 * 编排只读挂进接口容器的 /backup-status）。这里每 5 分钟读一次：
 *   - 判成「报」就给全部在用的管理员发一条站内待办（只建站内信、不走邮件短信），先发、再把旧的没办结的办结
 *     ——每种同时只有一条没办结的；发送失败就不办结旧的，下一个 5 分钟重来；
 *   - 判成「办结」（备份成功）就把两种告警里没办结的办结（先数一下，没有就不写库）；
 *   - 判成「不动」（新一轮开始跑）什么都不做。
 * 同一份内容只报一次：记下上一次的「动作｜内容」键。接口重启后记不得了，按当时的状态再判一次。
 * 环境变量 BACKUP_STATUS_FILE 设成空串关闭；文件不存在（开发机、还没装新脚本）时什么都不做、不打日志。
 * 判读规则本体在 backup-status.ts。单副本：只有接口进程跑它，分析进程不跑。
 */
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { promises as fs } from 'fs';
import { Cron } from '@nestjs/schedule';
import { NotificationService } from '../notification/notification.service';
import {
  BACKUP_ALERT_TYPES,
  BACKUP_STATUS_FILE_ENV,
  DEFAULT_BACKUP_STATUS_FILE,
  assessBackupStatus,
  type BackupAlert,
} from './backup-status';

/** 启动后隔多久查第一次（毫秒）：等库和连接池都就绪 */
export const BACKUP_CHECK_FIRST_DELAY_MS = 30_000;

export type BackupCheckResult = 'off' | 'no-file' | 'none' | 'clear' | 'alert';

@Injectable()
export class BackupStatusMonitorService implements OnModuleInit {
  private readonly logger = new Logger(BackupStatusMonitorService.name);
  /** 结果文件的路径；空串＝关闭 */
  private readonly statusFile: string;
  /** 上一次判定的键（见 assessBackupStatus）；文件不见了就忘掉 */
  private lastKey: string | null = null;
  /** 「开始盯」那一行只打一次 */
  private announced = false;
  private busy = false;

  constructor(private readonly notifications: NotificationService) {
    const raw = process.env[BACKUP_STATUS_FILE_ENV];
    this.statusFile = raw === undefined ? DEFAULT_BACKUP_STATUS_FILE : raw.trim();
  }

  onModuleInit(): void {
    if (!this.statusFile) return;
    const timer = setTimeout(() => void this.runSafely(), BACKUP_CHECK_FIRST_DELAY_MS);
    timer.unref?.();
  }

  @Cron('*/5 * * * *', { timeZone: 'Asia/Shanghai' })
  async cronCheck(): Promise<void> {
    await this.runSafely();
  }

  /** 查一次。出错往外抛（调用方记日志）；键只在动作做成之后才记——出错就等于没查，下一轮重来 */
  async checkOnce(now: Date = new Date()): Promise<BackupCheckResult> {
    if (!this.statusFile) return 'off';
    if (this.busy) return 'none';
    this.busy = true;
    try {
      const text = await this.readStatusFile();
      if (text === null) {
        this.lastKey = null; // 文件不在了，回来的时候按当时的状态重新判
        return 'no-file';
      }
      if (!this.announced) {
        this.announced = true;
        this.logger.log(`备份告警：开始盯每日备份的结果（读 ${this.statusFile}）`);
      }
      const assessment = assessBackupStatus(text, now.getTime());
      if (!assessment) return 'no-file';
      if (assessment.key === this.lastKey) return 'none';

      const { verdict } = assessment;
      let result: BackupCheckResult = 'none';
      if (verdict.action === 'alert') {
        await this.raise(verdict);
        result = 'alert';
      } else if (verdict.action === 'clear') {
        await this.clear();
        result = 'clear';
      }
      this.lastKey = assessment.key;
      return result;
    } finally {
      this.busy = false;
    }
  }

  private async runSafely(): Promise<void> {
    try {
      await this.checkOnce();
    } catch (err) {
      this.logger.error(`备份告警：这一轮检查出错：${(err as Error)?.message ?? String(err)}`);
    }
  }

  /** 发一条告警：先发，再把这次发送之前建的、没办结的旧告警办结 */
  private async raise(alert: BackupAlert): Promise<void> {
    const sentAt = new Date();
    // 不带链接（DTO 的 link 不收 null，不传就是空）：正文已经把时刻和原因写全
    await this.notifications.sendInAppToRole('admin', {
      type: alert.type,
      title: alert.title,
      content: alert.content,
    });
    for (const type of BACKUP_ALERT_TYPES) await this.notifications.resolveAllOfType(type, sentAt);
    this.logger.warn(`备份告警：${alert.title}｜${alert.content}`);
  }

  /** 备份成功：两种告警里没办结的办结。先数，没有就不写库 */
  private async clear(): Promise<void> {
    let cleared = 0;
    for (const type of BACKUP_ALERT_TYPES) {
      if ((await this.notifications.countOpenOfType(type)) === 0) continue;
      cleared += (await this.notifications.resolveAllOfType(type)).count;
    }
    if (cleared > 0) this.logger.log(`备份告警：备份已恢复，办结 ${cleared} 条`);
  }

  /**
   * 读结果文件。文件不存在回空；别的读错（挂错了、没权限）不抛——回一段占位文字，
   * 判读会按「读不出来」报一次。用例里替换它。
   */
  protected async readStatusFile(): Promise<string | null> {
    try {
      return await fs.readFile(this.statusFile, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      return `读结果文件出错：${(err as Error)?.message ?? String(err)}`;
    }
  }
}
