import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { resolveProjectCreatorId } from '../bid/bid-project-notify.util';
import { NotificationService } from '../notification/notification.service';
import { ExpertAdminService } from '../expert/expert-admin.service';
import { BID_CONFIRM_TIMEOUT_AFTER_WINDOW_MS } from '@water-erp/shared';
import { AnnouncementService } from '../announcement/announcement.service';
import { parseScheduledPublishDate, isPendingScheduledDraft, scheduledDuplicateKey, SCHEDULED_DUPLICATE_PENDING_CODE } from '../announcement/scheduled-publish.util';
import { BidService } from '../bid/bid.service';
import { nudgeWindowOpen } from '../bid/opening-deadline.util';
import { BID_DEADLINE_BEFORE_OPENING_MS, renderNotificationPayload } from '@water-erp/shared';
import { formatLocalDate, formatLocalDateTime } from '../common/local-date-format.util';
import { MediamtxService } from '../site-monitor/mediamtx.service';

/** 资质到期扫描幂等窗口（天）：同资质 7 天内不重发（2026-11-04 堆积治理） */
const QUALIFICATION_NOTICE_SKIP_DAYS = 7;

export function buildExpiryNotification(input: { qualificationName: string; validTo: Date; daysLeft: number }) {
  const date = formatLocalDate(input.validTo);
  return {
    type: 'QUALIFICATION_EXPIRING',
    // 标题与手动维护通道（supplier.service notifyQualificationExpiry）统一为「资质到期提醒」
    // ——2026-10-29 文案治理：同类型双通道此前两标题、已漂移
    title: '资质到期提醒',
    content: `您的资质材料「${input.qualificationName}」将于 ${date} 到期（剩 ${input.daysLeft} 天），请及时更新以免影响投标资格。`,
    link: '/profile',
  };
}

/** 资质提醒幂等键：用户|资质名|到期日——见 scanExpiringQualifications 注释 */
export function qualificationNoticeKey(userId: string, qualificationName: string, validTo: Date): string {
  return `${userId}|${qualificationName}|${formatLocalDate(validTo)}`;
}

/** 从既有通知正文反解幂等键（手动/定时两通道文案同构：「名」将于/已于 YYYY-MM-DD 到期） */
export function parseQualificationNoticeKey(userId: string, content: string): string | null {
  const m = /「(.+?)」(?:将于|已于) (\d{4}-\d{2}-\d{2})/.exec(content);
  return m ? `${userId}|${m[1]}|${m[2]}` : null;
}

/** A-13（CTS）：供应商 CA 证书到期提醒文案——两态（即将到期/已过期），certSn 与剩余天数入文。 */
export function buildCertExpiryNotification(input: { certSn: string; expiresAt: Date; daysLeft: number; expired: boolean }) {
  const date = formatLocalDate(input.expiresAt);
  return input.expired
    ? {
        type: 'CERT_EXPIRY_REMINDER',
        title: 'CA 证书已过期',
        content: `您的 CA 证书（${input.certSn}）已于 ${date} 过期，投标签名不可用——请换发新证书并在「证书与U盾」页重新绑定。`,
        link: '/profile/ukey',
      }
    : {
        type: 'CERT_EXPIRY_REMINDER',
        title: 'CA 证书即将到期提醒',
        content: `您的 CA 证书（${input.certSn}）将于 ${date} 到期（剩 ${input.daysLeft} 天），逾期将无法投标签名，请及时换发并在「证书与U盾」页重新绑定。`,
        link: '/profile/ukey',
      };
}

/** 履约到期提醒覆盖的合同状态：已签署 / 履行中 / 已验收（草拟、内审、待签署、已终止不提醒） */
const PERFORMANCE_REMIND_CONTRACT_STATUSES = ['signed', 'performing', 'accepted'];

/** 本地日历日序号（自 1970-01-01 起的天数）：按宿主时区取年月日，再按 UTC 求差——按日历日算、不受夏令时影响。
 *  履约节点 dueDate 落库为 UTC 午夜（batchFulfillments 用 new Date('YYYY-MM-DD') 解析），宿主为北京时间或 UTC
 *  时本地日历日就是那个 YYYY-MM-DD（与合同步骤完成闸的「最近到期」同一前提）。 */
function localDayNumber(d: Date): number {
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
}

/** 合同履约到期提醒分档（2026-12-25）：diff = 本地日历日差（到期日 − 今天）。
 *  1 → pre（明天到期）、0 → due（今天到期）、负数 → overdue:<第 N 个 7 天>（已逾期 −diff 天，每满 7 天进一档）；
 *  其余（后天及更远）不提醒，返回 null。到期前那档错过不补（当日才扫到只发 due）；同档只发一条由调用方按 marker 去重。 */
export function contractPerformanceTier(dueDate: Date, now: Date = new Date()): { tier: string; text: string } | null {
  const diff = localDayNumber(dueDate) - localDayNumber(now);
  if (diff === 1) return { tier: 'pre', text: '明天到期' };
  if (diff === 0) return { tier: 'due', text: '今天到期' };
  if (diff < 0) return { tier: `overdue:${Math.floor(-diff / 7) + 1}`, text: `已逾期 ${-diff} 天` };
  return null;
}

@Injectable()
export class SchedulerService {
  private readonly logger = new Logger(SchedulerService.name);

  constructor(
    private prisma: PrismaService,
    private notification: NotificationService,
    private expertAdmin: ExpertAdminService,
    private announcementService: AnnouncementService,
    private bidService: BidService,
    // @Optional：桥服务由 SiteMonitorModule 导出（模块已全局注册），仅测试直构省参时可能缺省
    @Optional() private readonly mediamtx?: MediamtxService,
  ) {}

  /** 幽灵待办对账（2026-10-22）：每日 04:45。可操作类通知镜像底层 pending 状态，
   *  历史通知（种子快照/早期无消解钩子）在事项办结后未消解——角标显示有待审而
   *  队列为空。按四类镜像型逐一对账消解（stale-sweep.ts），幂等。 */
  @Cron('45 4 * * *')
  async sweepStaleNotifications() {
    const results = await this.notification.sweepStaleActionable();
    for (const r of results) {
      this.logger.log(`幽灵待办消解 ${r.type}（${r.rule}）：${r.resolved} 条`);
    }
    if (results.length === 0) this.logger.log('幽灵待办对账：无需消解');
  }

  /** #61回归A（2026-11-12）：唱标确认超时自动闭环扫描——每 10 分钟。OPENING 项目中
   *  解密窗口结束已超 BID_CONFIRM_TIMEOUT_AFTER_WINDOW_MS 的，把仍 PENDING 确认的参标家
   *  置 EXCEPTION（视同放弃确认）并触发 autoHandoverIfDone——全静默场景（供应商失联+
   *  主持人不在场）无需任何人操作即可固化开标移交。闭包本体在 BidService（惰性挂
   *  getOpeningNotReady 三路），此处只做扫描驱动。 */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async scanConfirmTimeouts() {
    const threshold = new Date(Date.now() - BID_CONFIRM_TIMEOUT_AFTER_WINDOW_MS);
    // status 过滤（P1-3）：open() 写入默认状态为「待开标」、completeOpening() 写入「开标完成」；
    // 旧值「进行中」从未被写入导致定时兜底静默空转，改为排除已完结「开标完成」以覆盖待开标及存量状态
    const sessions = await this.prisma.bidOpeningSession.findMany({
      where: { decryptWindowEnd: { lt: threshold }, status: { not: '开标完成' } },
      select: { projectId: true },
    });
    if (sessions.length === 0) return;
    const projects = await this.prisma.bidProject.findMany({
      where: { id: { in: sessions.map(s => s.projectId) }, stage: 'OPENING' },
      select: { id: true },
    });
    for (const p of projects) {
      try {
        await this.bidService.autoCloseExpiredConfirmations(p.id);
        await this.bidService.autoHandoverIfDone(p.id, '确认超时扫描');
      } catch (err) {
        this.logger.error(`确认超时扫描失败 ${p.id}`, err as Error);
      }
    }
    if (projects.length > 0) this.logger.log(`确认超时扫描：处理 ${projects.length} 个 OPENING 项目`);
  }

  /** 专家 AI 综合评价全量刷新（2026-11-04）：每月 1 日 00:00。聚合档案与履职数据
   *  （参评项目/评价等级/婉拒）由 LLM 生成评语写 ExpertProfile.aiEvaluation；
   *  无履职数据的专家跳过（前端显示占位），LLM 失败保留旧值。admin 可经
   *  POST /expert-admin/ai-evaluations/refresh 手动补跑。 */
  @Cron('0 0 1 * *')
  async refreshExpertAiEvaluations() {
    const stats = await this.expertAdmin.refreshAiEvaluations();
    this.logger.log(`专家 AI 综合评价月度刷新：共 ${stats.total} 人，生成 ${stats.generated}，跳过 ${stats.skipped}`);
  }

  /** D2 归档时限扫描（DA/T 103-2024 §8.2/§10.1）：每日 05:00。
   *  流程终结（定标/合同阶段有件）但迟迟未导出 ASIP 的卷 → 分级提醒：
   *  - 终结满 ARCHIVE_TRANSFER_DUE_DAYS（默认 270 天，对齐「不晚于次年 3 月 31 日」）→ 提醒经办（staff+leader）
   *  - 终结满 ARCHIVE_OVERDUE_DAYS（默认 365 天，对齐「不晚于次年 6 月」）→ 升级 leader+admin
   *  幂等：同卷同类型未消通知已存在则跳过；导出完成即 resolve（ArchiveFlowService）。
   */
  @Cron('0 5 * * *')
  async scanArchiveDeadlines() {
    const dueDays = Number(process.env.ARCHIVE_TRANSFER_DUE_DAYS) || 270;
    const overdueDays = Number(process.env.ARCHIVE_OVERDUE_DAYS) || 365;

    // 候选：未回收、未导出、定标/合同阶段已有件
    const candidates = await this.prisma.projectManagementItem.findMany({
      where: {
        status: { not: 'RECYCLED' },
        archiveExportedAt: null,
        stages: {
          some: {
            stageKey: { in: ['AWARD_DECISION', 'CONTRACT'] },
            attachments: { some: {} },
          },
        },
      },
      select: { companyId: true,
        id: true, title: true, projectCode: true,
        stages: {
          where: { stageKey: { in: ['AWARD_DECISION', 'CONTRACT'] }, attachments: { some: {} } },
          select: { attachments: { orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true } } },
        },
      },
      take: 500,
    });

    let reminded = 0;
    for (const item of candidates) {
      const terminalAt = item.stages
        .flatMap((st) => st.attachments.map((a) => a.createdAt?.getTime() ?? 0))
        .sort((a, b) => b - a)[0];
      if (!terminalAt) continue;
      const days = Math.floor((Date.now() - terminalAt) / 86400000);

      const type = days >= overdueDays ? 'ARCHIVE_OVERDUE' : days >= dueDays ? 'ARCHIVE_TRANSFER_DUE' : null;
      if (!type) continue;
      const link = `/procurements?archivePmi=${item.id}`; // 2026-09-30：归档页并入台账卡片
      // 幂等含旧链接存量（改链前生成的 pending），否则每个临期项目会重复插一条
      const pending = await this.prisma.notification.count({
        where: { type, link: { in: [link, `/archive?pmi=${item.id}`] }, resolvedAt: null },
      });
      if (pending > 0) continue; // 幂等

      const isOverdue = type === 'ARCHIVE_OVERDUE';
      const dto = {
        type,
        title: isOverdue ? '归档严重逾期' : '归档移交临期提醒',
        content: `「${item.title}」流程终结已 ${days} 天仍未导出归档信息包（DA/T 103-2024 §8.2 要求不晚于次年 3 月 31 日移交），请尽快完成四性检测与 ASIP 导出。`,
        link,
      };
      // 接收人=项目归属公司（2026-11-02 跨公司错发系统修复：全平台广播他司也收到
      // 项目归档提醒；公司有人不进 admin，无人/无归属兜底 admin）
      await this.notification
        .sendToCompanyRoles(item.companyId, isOverdue ? ['leader'] : ['staff', 'leader'], dto)
        .catch(() => {});
      reminded += 1;
    }
    if (reminded > 0) this.logger.warn(`[D2] 归档时限提醒已发 ${reminded} 卷`);
  }

  // R-4：每天扫描过期超 30 天的临时供应商，记录并通知采购端清理（不删数据，由管理员决定）
  @Cron('0 6 * * *')
  async cleanupExpiredTemporarySuppliers() {
    const cutoff = new Date(Date.now() - 30 * 86400000);
    const expired = await this.prisma.supplier.findMany({
      where: { isTemporary: true, temporaryExpiresAt: { lt: cutoff } },
      select: { id: true, name: true },
    });
    if (expired.length === 0) return;
    this.logger.warn(`[R-4] 发现 ${expired.length} 个过期临时供应商（超 30 天）：${expired.map(s => s.name).join('、')}`);
    const sample = expired.slice(0, 5).map(s => s.name).join('、');
    void this.notification.sendToRole('staff', {
      type: 'SUPPLIER_CLEANUP_DUE',
      title: '过期临时供应商待清理',
      content: `${expired.length} 个临时供应商已过期超过 30 天，建议清理或转正：${sample}${expired.length > 5 ? '…' : ''}`,
      link: '/supplier/repository',
    }).catch(() => {});
  }

  /** 每日 03:00 清理过期的自定义抽取影子项目：仅删 isExtractionOnly 且停留在 DOWNLOAD（从未真正开评标）、
   *  创建超过保留期（默认 90 天）的项目，避免 BidProject 表与各类计数持续膨胀。级联删除其 BidExpert/通知等。 */
  @Cron('0 3 * * *')
  async cleanupStaleExtractionProjects() {
    const retentionDays = Number(process.env.EXTRACTION_PROJECT_RETENTION_DAYS ?? 90);
    const cutoff = new Date(Date.now() - retentionDays * 86400000);
    const result = await this.prisma.bidProject.deleteMany({
      where: { isExtractionOnly: true, stage: 'DOWNLOAD', createdAt: { lt: cutoff } },
    });
    if (result.count > 0) {
      this.logger.log(`[影子项目清理] 已删除 ${result.count} 个超过 ${retentionDays} 天的自定义抽取影子项目`);
    }
  }

  /** 每日 09:00 扫描未来 N 天内到期且未通知的资质，向供应商发站内信（经多渠道分发）。
   *  7 天幂等（2026-11-04 堆积治理）：同一供应商同一资质（名+到期日）7 天内已提醒过则跳过
   *  ——此前同资质每日重发一条（8 月连续三日各 4 条实录）。换证/更新资质后 validTo 变化即新键照常提醒；
   *  手动维护通道（supplier notifyQualificationAlert）文案同构，同样纳入去重口径。 */
  @Cron('0 9 * * *')
  async scanExpiringQualifications() {
    const horizon = Number(process.env.QUALIFICATION_EXPIRY_DAYS ?? 30);
    const now = new Date();
    const cutoff = new Date(now.getTime() + horizon * 24 * 3600 * 1000);

    const expiring = await this.prisma.supplierQualification.findMany({
      where: { validTo: { gte: now, lte: cutoff }, status: '有效' },
      include: { supplier: { select: { userId: true, name: true } } },
    });

    const since = new Date(now.getTime() - QUALIFICATION_NOTICE_SKIP_DAYS * 24 * 3600 * 1000);
    const recent = await this.prisma.notification.findMany({
      where: { type: 'QUALIFICATION_EXPIRING', createdAt: { gte: since } },
      select: { userId: true, content: true },
    });
    const recentKeys = new Set<string>();
    for (const n of recent) {
      const key = parseQualificationNoticeKey(n.userId, n.content);
      if (key) recentKeys.add(key);
    }

    let sent = 0;
    let skipped = 0;
    for (const q of expiring) {
      if (recentKeys.has(qualificationNoticeKey(q.supplier.userId, q.name, q.validTo!))) {
        skipped++;
        continue;
      }
      const daysLeft = Math.ceil((q.validTo!.getTime() - now.getTime()) / (24 * 3600 * 1000));
      const dto = buildExpiryNotification({ qualificationName: q.name, validTo: q.validTo!, daysLeft });
      await this.notification.create({ userId: q.supplier.userId, ...dto });
      sent++;
    }

    this.logger.log(`资质到期扫描完成：通知 ${sent} 条，${QUALIFICATION_NOTICE_SKIP_DAYS} 天内已提醒跳过 ${skipped} 条`);
  }

  /** A-13（CTS）：供应商 CA 证书到期提醒——每日 08:15（避开 08:00/09:00 既有槽）。
   *  30 天/7 天两档 + 已过期补发；expiryNotifyStage 幂等推进（每证书最多 2 条通知）。
   *  expiresAt null（长期——存量介质/旧中间件实例证书）不入候选。
   *  换证重绑时 bindCert 会重置 expiryNotifyStage=0，新绑定生命周期重新起算。 */
  /** SCCA CA 双证到期扫描（阶段1 Task11）：签名证+加密证各自独立提醒，CaExpiryReminder 幂等 */
  @Cron('20 8 * * *') // 比旧扫描晚 5 分钟，避免同时跑
  async scanCaCertExpiry() {
    const DAY_MS = 24 * 3600 * 1000;
    const now = Date.now();
    // 查所有 ACTIVE SCCA 绑定的双证（分页）
    const PAGE_SIZE = 200;
    let skip = 0;
    let hasMore = true;
    let notified = 0;
    while (hasMore) {
      const bindings = await this.prisma.supplierCert.findMany({
        where: {
          bindingStatus: 'ACTIVE',
          credentialScheme: 'scca-pkcs7',
          signingCaCertificateId: { not: null },
        },
        select: {
          id: true, supplierId: true,
          signingCaCertificate: { select: { id: true, notAfter: true, subjectDisplay: true } },
          encryptionCaCertificate: { select: { id: true, notAfter: true, subjectDisplay: true } },
        },
        skip, take: PAGE_SIZE,
      });
      if (bindings.length < PAGE_SIZE) hasMore = false;
      skip += PAGE_SIZE;
      for (const b of bindings) {
        // 双证各自独立提醒
        for (const usage of ['signing', 'encryption'] as const) {
          const cert = usage === 'signing' ? b.signingCaCertificate : b.encryptionCaCertificate;
          if (!cert?.notAfter) continue;
          const daysLeft = Math.floor((cert.notAfter.getTime() - now) / DAY_MS);
          const stage = daysLeft <= 0 ? 3 : daysLeft <= 7 ? 2 : daysLeft <= 30 ? 1 : 0;
          if (stage === 0) continue; // 不需要提醒
          // CaExpiryReminder 幂等（唯一键 bindingId+certificateId+usage+stage）
          try {
            await this.prisma.caExpiryReminder.create({
              data: { bindingId: b.id, certificateId: cert.id, usage, stage },
            });
            // 唯一键冲突 = 已提醒过，跳过
          } catch { continue; }
          // 发通知
          const supplier = await this.prisma.supplier.findUnique({
            where: { id: b.supplierId },
            select: { userId: true, name: true },
          });
          if (supplier?.userId) {
            const label = usage === 'signing' ? '签名证书' : '加密证书';
            const msg = daysLeft <= 0
              ? '您的' + label + '已过期，请尽快联系四川CA更换'
              : '您的' + label + '将在 ' + daysLeft + ' 天后过期，请及时更换';
            void this.notification
              .sendToUser(supplier.userId, ['in_app'], {
                type: 'CA_CERT_EXPIRY',
                title: label + '到期提醒',
                content: msg,
                link: '/profile/ukey',
              })
              .catch(() => undefined);
            notified++;
          }
        }
      }
    }
    if (notified > 0) {
      console.log();
    }
  }

  @Cron('15 8 * * *')
  async scanSupplierCertExpiry() {
    const DAY_MS = 24 * 3600 * 1000;
    const now = Date.now();
    const certs = await this.prisma.supplierCert.findMany({
      where: { bindingStatus: 'ACTIVE', expiresAt: { not: null } },
      select: { id: true, supplierId: true, certSn: true, expiresAt: true, expiryNotifyStage: true },
      take: 500,
    });

    let sent = 0;
    for (const cert of certs) {
      const expiresAt = cert.expiresAt!.getTime();
      const daysLeft = Math.ceil((expiresAt - now) / DAY_MS);
      const targetStage = expiresAt <= now || daysLeft <= 7 ? 2 : daysLeft <= 30 ? 1 : 0;
      if (targetStage === 0 || targetStage <= cert.expiryNotifyStage) continue; // 幂等：档位只进不退

      const supplier = await this.prisma.supplier.findUnique({
        where: { id: cert.supplierId },
        select: { userId: true },
      });
      if (!supplier) continue; // 供应商行缺失（残留兜底）——不推档位，下轮重试

      const dto = buildCertExpiryNotification({
        certSn: cert.certSn,
        expiresAt: cert.expiresAt!,
        daysLeft: Math.max(daysLeft, 0),
        expired: expiresAt <= now,
      });
      await this.notification.create({ userId: supplier.userId, ...dto });
      await this.prisma.supplierCert.update({
        where: { id: cert.id },
        data: { expiryNotifyStage: targetStage },
      });
      sent += 1;
    }
    this.logger.log(`CA 证书到期扫描完成：本轮通知 ${sent} 条`);
  }

  /** C1（GB/T 43711 7.5.2.5）：每日 08:00 扫描公示期已满、尚未发布成交公告的预成交公示，
   *  提醒管理端确认发布。幂等：metadata.winnerConfirmRemindedAt 已置或已派生成交公告则跳过，避免每日重复打扰。 */
  @Cron('0 8 * * *')
  async remindConfirmableWinnerNotices() {
    const pres = await this.prisma.announcement.findMany({
      where: { type: 'PRE_WIN_NOTICE', status: 'PUBLISHED', publicityEnd: { lt: new Date() } },
      select: { id: true, title: true, relatedProjectCode: true, companyId: true, metadata: true },
      take: 50,
    });

    let reminded = 0;
    for (const pre of pres) {
      const meta = (pre.metadata as Record<string, any>) ?? {};
      if (meta.winnerConfirmRemindedAt) continue;
      if (pre.relatedProjectCode) {
        const win = await this.prisma.announcement.findFirst({
          where: { relatedProjectCode: pre.relatedProjectCode, type: 'WIN_NOTICE' },
          select: { id: true },
        });
        if (win) continue;
      }
      // 接收人=发布公告的公司（2026-11-02 跨公司错发系统修复；公司有人不进 admin）
      void this.notification.sendToCompanyRoles(pre.companyId, ['staff'], {
        type: 'PRE_WIN_CONFIRM_DUE',
        title: '预成交公示期满待确认',
        content: `「${pre.title}」公示期已满且无未决异议，请在公告管理中确认发布成交公告（GB/T 43711 7.5.2.5）`,
        link: '/notice',
      }).catch(() => {});
      await this.prisma.announcement.update({
        where: { id: pre.id },
        data: { metadata: { ...meta, winnerConfirmRemindedAt: new Date().toISOString() } },
      }).catch(() => {});
      reminded++;
    }
    if (reminded > 0) this.logger.log(`[C1] 预成交公示期满提醒已发 ${reminded} 条`);
  }

  /** D2（GB/T 43711 4.1.5.2/8.3）：每月 1 日 05:30 抽检已归档项目指纹链——漂移=高风险告警（不可更改要求）。
   *  复用 BidService.verifyArchiveIntegrity（其内部已写监督日志）；再定向通知经办。 */
  @Cron('30 5 1 * *')
  async verifyArchivedIntegrity() {
    const archived = await this.prisma.bidProject.findMany({
      where: { stage: 'ARCHIVED' },
      select: { id: true, name: true },
      orderBy: { updatedAt: 'desc' },
      take: 20,
    });
    let mismatches = 0;
    for (const p of archived) {
      try {
        const r = await this.bidService.verifyArchiveIntegrity(p.id);
        if (!r.valid) mismatches++;
      } catch { /* 单项目失败不阻塞抽检 */ }
    }
    if (mismatches > 0) {
      void this.notification.sendToRole('staff', {
        type: 'ARCHIVE_INTEGRITY_ALERT',
        title: '档案完整性抽检告警',
        content: `月度抽检发现 ${mismatches} 个归档项目指纹链不匹配（GB/T 43711 8.3 不可更改要求）——详情见各项目监督日志，请立即核查。`,
        link: '/procurements', // 2026-09-30：/archive 已并入采购台账
      }).catch(() => {});
      this.logger.warn(`[D2] 档案指纹抽检：${mismatches}/${archived.length} 项不匹配`);
    } else {
      this.logger.log(`[D2] 档案指纹抽检通过：${archived.length} 项`);
    }
  }

  // C4/A-105 响应担保逐家退还每日提醒已于 2026-12-21 用户裁定停发（「暂不设计投标保证金
  // 部分，不再需要这项通知」）——remindBondReturns 方法整体移除；定标即时通道（bid.service
  // deliverAwardLetter 内）同批移除。登记端点/台账不动，存量 BOND_REFUND_DUE 通知仍可办结。

  /** 合同履约到期提醒（2026-12-25，spec：docs/superpowers/specs/2026-12-25-contract-performance-design.md）：每日 08:35。
   *  扫描待办履约节点，按本地日历日差分档提醒项目创建人去「合同履约」逐条确认——到期前 1 天（pre）、
   *  到期当日（due）、逾期后每满 7 天一档（overdue:N），分档见 contractPerformanceTier。
   *  范围：节点 pending + dueDate 非空 + 合同 status ∈ {signed, performing, accepted} + 合同挂了项目管理项且其 ACTIVE
   *  （项目归档/终止/回收后不再提醒）。
   *  去重：同节点同档只发一次——SystemConfig marker `contract_perf_remind:<fid>:<档>`，发送成功后才写；
   *  发送失败不占坑，下一轮重试。消解在动作侧（节点确认完成 → contract.service 按合同维度 resolveActionable，
   *  深链精确匹配——这里的 link 不带页签参数，两侧须逐字一致）。 */
  @Cron('35 8 * * *')
  async remindContractPerformance() {
    const nodes = await this.prisma.contractFulfillment.findMany({
      where: { status: 'pending', dueDate: { not: null } },
      select: {
        id: true, dueDate: true, title: true, type: true,
        contract: { select: { id: true, projectManagementItemId: true, status: true, projectCode: true, supplierName: true } },
      },
      take: 500,
    });

    // 合同在履约期且挂了项目管理项的节点才提醒；没挂项目的不发（深链无处可去，消解也无从定位）
    const inScope = nodes.filter(
      (n) => PERFORMANCE_REMIND_CONTRACT_STATUSES.includes(n.contract.status) && n.contract.projectManagementItemId !== null,
    );
    const pmiIds = [...new Set(inScope.flatMap((n) => (n.contract.projectManagementItemId ? [n.contract.projectManagementItemId] : [])))];
    if (pmiIds.length === 0) return;

    // 项目管理项须在进行中（一次对账，同项目多节点不重复查）
    const activePmiIds = new Set(
      (await this.prisma.projectManagementItem.findMany({
        where: { id: { in: pmiIds }, status: 'ACTIVE' },
        select: { id: true },
      })).map((p) => p.id),
    );

    const now = new Date();
    let sent = 0;
    let skipped = 0;
    for (const n of inScope) {
      const { contract } = n;
      const pmiId = contract.projectManagementItemId;
      if (!pmiId || !activePmiIds.has(pmiId) || !n.dueDate) continue;
      const tier = contractPerformanceTier(n.dueDate, now);
      if (!tier) continue; // 不在提醒档（后天及更远）

      const markerKey = `contract_perf_remind:${n.id}:${tier.tier}`;
      try {
        if (await this.prisma.systemConfig.findUnique({ where: { key: markerKey } })) {
          skipped++;
          continue; // 同档已提醒
        }
        // 只发项目创建人（2026-10-09 串号修复口径：不回退角色广播）；解析失败不发送不占坑
        const creatorId = await resolveProjectCreatorId(this.prisma, pmiId).catch(() => null);
        if (!creatorId) continue;
        await this.notification.sendToUser(creatorId, ['in_app'], {
          type: 'CONTRACT_PERFORMANCE_DUE',
          title: `合同履约提醒：${n.title.slice(0, 30)}`,
          content: `项目 ${contract.projectCode} 的履约节点「${n.title}」${tier.text}，请到项目管理-合同步骤「合同履约」确认完成。`,
          link: `/projects?projectId=${pmiId}`,
        });
        await this.prisma.systemConfig.upsert({
          where: { key: markerKey },
          create: { key: markerKey, value: new Date().toISOString() },
          update: { value: new Date().toISOString() },
        });
        sent += 1;
      } catch (e) {
        // 单条失败不中断其余节点；没写上 marker 的下一轮重试
        this.logger.warn(`合同履约到期提醒处理失败 节点=${n.id} 项目=${pmiId}: ${(e as Error).message}`);
      }
    }
    if (sent > 0 || skipped > 0) this.logger.log(`合同履约到期提醒扫描：发送 ${sent} 条，同档已提醒跳过 ${skipped} 条`);
  }

  /** 每分钟扫描定时公告（status=DRAFT + metadata.scheduledPublishDate），到期发布。
   *  P0-2（2026-09-09 审查）：改走 announcementService.update 的发布转换——旧实现裸
   *  prisma.update 直改 PUBLISHED，绕过手动发布的全部闸门/联动（B-004/B-009 依法必招时限
   *  预检、GB 赋码强制闸、PRE_WIN/WIN_NOTICE publicityEnd 推导、BID_NOTICE 建项+招标文件
   *  联动）。最重后果：定时发布的预成交公示 publicityEnd 恒 null → 中标通知书永久死锁。
   *  update 内部已含发布通知（notifySuppliersOnPublish，按可见范围），cron 不再另发。
   *  发布失败（如时限/赋码闸拒绝）→ 失败原因持久化 metadata.scheduledPublishError 并通知
   *  创建人（2026-11-23 优化：管理端「定时未生效」从「请检查」变为显示实际原因；同错误
   *  不重复写库/打扰/打错误日志——每分钟重试的写放大与日志刷屏收敛到原因变化事件），保留
   *  DRAFT 下轮重扫（闸门解除即自愈发出，自愈成功清除失败标记）。
   *
   *  同键冲突兜底（2026-11-24 用户裁定）：同项目同类型（变更/补遗再带轮次）出现多条待发
   *  定时草稿时，系统无从判定哪条正确——一条都不发，全部写失败原因并通知经办人；经办人保留
   *  一条、隐藏其余后，保留的那条下一分钟自动发出。兜底不替经办人选择。未到点的草稿同样
   *  提前判冲突，给经办人留处理时间。生产实录：XCZY-XB-2026112302 两条定时草稿同刻到期
   *  各发一条、31 家供应商收两遍通知。
   *
   *  快照时效（2026-11-24 审查）：整分钟开头读到的草稿清单只是快照——循环逐条处理可能耗时
   *  数秒（建招标文件转 PDF、项目联动），期间某条可能已被经办人隐藏、被「替换」移入回收站、
   *  取消或改动了定时。所以发布前逐条复核最新状态，留痕一律取最新元数据并带状态条件写入，
   *  绝不拿快照去发或去覆盖。 */
  @Cron('0 * * * * *')
  async publishScheduledAnnouncements() {
    // 只取判定与留痕要用的列（每分钟一次全量草稿扫描，正文等大字段不必带出）
    const drafts = await this.prisma.announcement.findMany({
      where: { status: 'DRAFT' },
      select: { id: true, title: true, type: true, status: true, authorId: true, relatedProjectCode: true, metadata: true },
    });
    // 待发定时草稿按互斥键计数（键口径与发布互斥闸同源 scheduledDuplicateKey）
    const pendingCountByKey = new Map<string, number>();
    for (const a of drafts) {
      if (!isPendingScheduledDraft(a)) continue;
      const key = scheduledDuplicateKey(a);
      if (key) pendingCountByKey.set(key, (pendingCountByKey.get(key) ?? 0) + 1);
    }
    for (const a of drafts) {
      const meta = (a.metadata as Record<string, any>) || {};
      // 解析走 scheduled-publish.util（2026-10-29 审计 C）：无时区 datetime-local 值按
      //  东八区解释（裸 new Date 依赖服务器时区，生产容器跑 UTC 会整体晚 8 小时）；
      //  非法值返回 null 按「无定时」跳过（此前 NaN 比较恒 false，行为一致但不再依赖巧合）。
      const due = parseScheduledPublishDate(meta.scheduledPublishDate);
      if (!due) continue;
      const key = scheduledDuplicateKey(a);
      const duplicates = key ? (pendingCountByKey.get(key) ?? 0) - 1 : 0;
      if (duplicates > 0) {
        // 冲突的处理办法写在最前：管理端列表里原因只显示一行，经办人要先看到该做什么
        await this.markScheduledPublishBlocked(a.id, {
          code: SCHEDULED_DUPLICATE_PENDING_CODE,
          reason: `请保留正确的一条、隐藏其余同类公告：同项目同类型共有 ${duplicates + 1} 条定时待发公告，系统无法判定应发布哪一条，已暂停定时发布；处理后系统会自动发出保留的公告。`,
          notice: { title: '定时公告暂停发布，待处理', lead: '定时发布已暂停', advice: '' },
        });
        continue;
      }
      if (due > new Date()) {
        // 冲突已解除但还没到点：清掉残留的冲突标记（否则列表继续误标红）
        if (meta.scheduledPublishError?.code === SCHEDULED_DUPLICATE_PENDING_CODE) {
          await this.clearScheduledPublishError(a.id, 'DRAFT');
        }
        continue;
      }
      // 发布前复核：以库中最新状态为准（见方法头注「快照时效」）
      const fresh = await this.prisma.announcement.findUnique({
        where: { id: a.id },
        select: { status: true, metadata: true },
      });
      const freshMeta = (fresh?.metadata as Record<string, any> | null) || {};
      const freshDue = fresh?.status === 'DRAFT' ? parseScheduledPublishDate(freshMeta.scheduledPublishDate) : null;
      if (!freshDue) {
        this.logger.warn(`定时公告发布前复核：${a.id} 已不是待发定时草稿（${fresh?.status ?? '已删除'}），本次不发布`);
        continue;
      }
      if (freshDue > new Date()) continue; // 定时已被改到未来
      try {
        await this.announcementService.update(a.id, {
          status: 'PUBLISHED',
          publishDate: new Date().toISOString(),
        });
        this.logger.log(`定时公告发布: ${a.title} (${a.id})`);
        // 自愈收尾：曾失败后成功的，清残留失败标记（落在已发布的行上，仅动 metadata）
        if (meta.scheduledPublishError || freshMeta.scheduledPublishError) await this.clearScheduledPublishError(a.id, 'PUBLISHED');
      } catch (e) {
        const resp = (e as any)?.response;
        if (resp?.code === 'ANNOUNCEMENT_IN_RECYCLE') {
          // 复核与发布之间被移入回收站：已拦下，不发布也不留痕打扰
          this.logger.warn(`定时公告发布前复核：${a.id} 已入回收站，本次不发布`);
          continue;
        }
        if (resp?.code === 'SCHEDULED_ANNOUNCEMENT_EXISTS') {
          // 快照之后才出现的同键待发：不按「发布失败」留痕（那条建议会让经办人重新发布而被拒），
          // 下一轮快照会看到这一对，按冲突口径留痕通知
          this.logger.warn(`定时公告发布受阻：${a.title} (${a.id}) 快照之后出现同项目同类型待发草稿，下一轮按冲突处理`);
          continue;
        }
        const reason = resp?.error ?? (e as Error).message ?? '未知原因';
        await this.markScheduledPublishBlocked(a.id, {
          code: resp?.code ?? null,
          reason,
          notice: { title: '定时公告发布失败', lead: '定时发布未生效', advice: '请修正后重新发布，或切回立即发布。' },
        });
      }
    }
  }

  /** 发布被拦下的留痕：失败原因持久化到 metadata.scheduledPublishError 并通知创建人。
   *  取库中最新状态与元数据（不用循环开头的快照）：行已不是草稿（被隐藏/下架/发布/删除）即
   *  不留痕、不通知；同一原因不重复写库/通知/打错误日志（写放大与通知风暴 2026-11-23 收敛
   *  到原因变化事件；错误日志 2026-11-24 同口径——此前滞留件每分钟刷一条 ERROR）。
   *  status 不动：发布仍专属 announcementService.update（P0-2 旁路禁令）。 */
  private async markScheduledPublishBlocked(
    id: string,
    block: { code: string | null; reason: string; notice: { title: string; lead: string; advice: string } },
  ) {
    const fresh = await this.prisma.announcement.findUnique({
      where: { id },
      select: { title: true, authorId: true, status: true, metadata: true },
    });
    if (!fresh || fresh.status !== 'DRAFT') return;
    const meta = (fresh.metadata as Record<string, any>) || {};
    if (meta.scheduledPublishError?.message === block.reason) return;
    this.logger.error(`定时公告发布失败（保留草稿待修正）: ${fresh.title} (${id}): ${block.reason}`);
    const marked = { ...meta, scheduledPublishError: { message: block.reason, code: block.code, at: new Date().toISOString() } };
    await this.prisma.announcement.updateMany({ where: { id, status: 'DRAFT' }, data: { metadata: marked as any } })
      .catch((err) => this.logger.warn(`定时公告失败原因写入失败（不阻塞）: ${id}: ${(err as Error).message}`));
    if (fresh.authorId) {
      await this.notification.create({
        userId: fresh.authorId,
        type: 'SCHEDULED_PUBLISH_FAILED',
        title: block.notice.title,
        // 原因自带句号时不再补（此前会出现「。。」）
        content: `「${fresh.title}」${block.notice.lead}：${block.reason.replace(/[。．.]$/, '')}。${block.notice.advice}`,
        link: '/notice',
      }).catch((err) => this.logger.warn(`定时公告失败通知发送失败（不阻塞）: ${id}: ${(err as Error).message}`));
    }
  }

  /** 清除 metadata.scheduledPublishError（仅动 metadata，status 不碰）。以库中最新元数据为准并带
   *  状态条件写入：不拿快照覆盖别的写入（如发布联动写入的中标候选人、经办人中途的修改）。 */
  private async clearScheduledPublishError(id: string, status: 'DRAFT' | 'PUBLISHED') {
    const fresh = await this.prisma.announcement.findUnique({
      where: { id },
      select: { status: true, metadata: true },
    });
    if (!fresh || fresh.status !== status) return;
    const meta = (fresh.metadata as Record<string, any>) || {};
    if (!meta.scheduledPublishError) return;
    const cleaned = { ...meta };
    delete cleaned.scheduledPublishError;
    await this.prisma.announcement.updateMany({ where: { id, status }, data: { metadata: cleaned as any } })
      .catch((err) => this.logger.warn(`定时公告失败标记清除失败（不阻塞）: ${id}: ${(err as Error).message}`));
  }

  /** 每分钟扫描"催促未投递供应商"的定时任务（status=SCHEDULED 且 sendAt<=now，通常=开标前间隔常量）。
   *  到点重算"已回执参加 + 未投递"目标集合，逐家按所选渠道投递；原子抢占一次性额度（人工已发则跳过）。 */
  @Cron('0 * * * * *')
  async fireScheduledSupplierNudges() {
    const now = new Date();
    const due = await this.prisma.bidSupplierNudge.findMany({
      where: { status: 'SCHEDULED', sendAt: { lte: now } },
      select: { id: true, bidProjectId: true, channels: true, messages: true },
    });
    for (const nudge of due) {
      try {
        const messages = (nudge.messages as Record<string, { title: string; body: string }> | null) ?? {};
        const channels = (nudge.channels as string[] | null) ?? ['in_app', 'sms', 'phone'];
        // 窗口闸门（2026-09-01）：开标时间被提前改期后，原定时点可能落入开标前间隔常量内 →
        // 不再补发，撤销定时（保持"距开标不足间隔常量一律不催"的不变式）
        const proj = await this.prisma.bidProject.findUnique({
          where: { id: nudge.bidProjectId },
          select: { openTime: true },
        });
        if (!nudgeWindowOpen(proj?.openTime, now)) {
          await this.prisma.bidSupplierNudge.updateMany({
            where: { id: nudge.id, status: 'SCHEDULED' },
            data: { status: null, sendAt: null },
          });
          this.logger.warn(`定时催促被撤销（已进入开标临近窗口，距开标不足间隔常量）: bidProject=${nudge.bidProjectId}`);
          continue;
        }
        const targets = await this.computeNudgeTargetsLocal(nudge.bidProjectId);
        // 原子抢占：仅当仍为 SCHEDULED 时置 SENT，避免与人工发送竞态导致重复催促
        const claimed = await this.prisma.bidSupplierNudge.updateMany({
          where: { id: nudge.id, status: 'SCHEDULED' },
          data: { status: 'SENT', sentAt: new Date() },
        });
        if (claimed.count === 0) continue; // 已被人工发送/取消，跳过
        let sent = 0;
        for (const t of targets) {
          const msg = messages[t.supplierId];
          if (!msg || !msg.body?.trim()) continue; // 无对应文案者跳过
          if (!t.userId) continue;
          try {
            await this.notification.sendToUser(t.userId, channels, {
              // 带 projectId：开标推进后 stale-sweep 阶段窗口可精确消解
              type: 'BID_NUDGE_SUPPLIER', title: msg.title, content: msg.body, link: `/dashboard?projectId=${nudge.bidProjectId}`,
            });
            sent++;
          } catch (e) {
            this.logger.warn(`定时催促发送失败 supplier=${t.supplierId}: ${(e as Error).message}`);
          }
        }
        this.logger.log(`定时催促已发送: bidProject=${nudge.bidProjectId}, 收件 ${sent}/${targets.length}`);
      } catch (e) {
        this.logger.warn(`定时催促处理失败 nudge=${nudge.id}: ${(e as Error).message}`);
      }
    }
  }

  /** 与 BidService.computeNudgeTargets 同逻辑的本地副本（避免 Scheduler↔Bid 模块循环依赖）。 */
  private async computeNudgeTargetsLocal(
    bidProjectId: string,
  ): Promise<{ supplierId: string; userId: string | null }[]> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: bidProjectId },
      select: { id: true, projectManagementItemId: true },
    });
    if (!project) return [];
    const pmId = project.projectManagementItemId;
    const [roster, submissions, rsvps] = await Promise.all([
      this.prisma.bidSupplier.findMany({
        where: { projectId: bidProjectId },
        select: { supplierId: true, submitStatus: true, supplier: { select: { userId: true } } },
      }),
      this.prisma.supplierBidSubmission.findMany({
        where: { projectId: bidProjectId },
        select: { supplierId: true, status: true },
      }),
      this.prisma.invitationRsvp.findMany({
        where: { projectId: { in: pmId ? [bidProjectId, pmId] : [bidProjectId] }, status: 'ACCEPTED' },
        select: { supplierId: true },
      }),
    ]);
    const subMap = new Map(submissions.map(s => [s.supplierId, s]));
    const userMap = new Map<string, string | null>();
    for (const r of roster) if (r.supplierId) userMap.set(r.supplierId, r.supplier?.userId ?? null);
    const seen = new Set<string>();
    const out: { supplierId: string; userId: string | null }[] = [];
    for (const r of rsvps) {
      const sid = r.supplierId;
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      const submission = subMap.get(sid);
      const entry = roster.find(x => x.supplierId === sid);
      const submitted = submission?.status === 'submitted' || (!submission && entry?.submitStatus === '已提交');
      if (submitted) continue;
      out.push({ supplierId: sid, userId: userMap.get(sid) ?? null });
    }
    return out;
  }

  /** 每小时扫描：投标投递截止（开标前间隔常量，优先取 DB deadline）落在未来 1 小时窗口内的项目，自动催促未投递供应商 */
  @Cron('0 0 * * * *')
  async autoNudgePendingBidders() {
    const now = new Date();
    const windowEnd = new Date(now.getTime() + 60 * 60 * 1000);
    const projects = await this.prisma.bidProject.findMany({
      where: { stage: { in: ['DOWNLOAD', 'SUBMIT'] } },
      select: { id: true, name: true, openTime: true, deadline: true },
    });
    for (const p of projects) {
      // P0-2 第六写点：优先取 DB deadline（frozen 延时下 openTime 已后移，openTime−固定偏移会在真实截标已过后仍误催）；
      // 历史行 deadline 缺失时按常量派生 openTime − BID_DEADLINE_BEFORE_OPENING_MS
      const deadline = p.deadline ?? new Date(p.openTime.getTime() - BID_DEADLINE_BEFORE_OPENING_MS);
      if (deadline >= now && deadline <= windowEnd) {
        try {
          await this.sendBidDeadlineNudge(p.id, p.name, deadline);
          this.logger.log(`自动催促投标: ${p.name} (截止 ${deadline.toISOString()})`);
        } catch (e) {
          this.logger.warn(`自动催促投标失败 ${p.id}: ${(e as Error).message}`);
        }
      }
    }
  }

  /** 向未投递供应商发送投标截止提醒（站内信）*/
  private async sendBidDeadlineNudge(projectId: string, projectName: string, deadline: Date) {
    const suppliers = await this.prisma.bidSupplier.findMany({
      where: { projectId, submitStatus: { not: '已提交' } },
      include: { supplier: { select: { userId: true } } },
    });
    const pad = (n: number) => String(n).padStart(2, '0');
    const fmt = `${deadline.getFullYear()}-${pad(deadline.getMonth() + 1)}-${pad(deadline.getDate())} ${pad(deadline.getHours())}:${pad(deadline.getMinutes())}`;
    let sent = 0;
    for (const s of suppliers) {
      const userId = s.supplier?.userId;
      if (!userId) continue;
      try {
        const tpl = renderNotificationPayload('BID_DEADLINE_NUDGE', { projectName, deadline: fmt })!;
        // 带 projectId：截标窗口过后 stale-sweep 阶段窗口可精确消解
        await this.notification.create({ userId, type: 'BID_DEADLINE_NUDGE', ...tpl, link: `/dashboard?projectId=${projectId}` });
        sent += 1;
      } catch (e) {
        this.logger.warn(`催促通知失败 userId=${userId}: ${(e as Error).message}`);
      }
    }
    this.logger.log(`投标截止催促已发送: ${projectName}, 收件人 ${sent} 人`);
  }

  /** 开标临近提醒（2026-09-26 补齐）：每 5 分钟扫描 30 分钟内开标的项目，
   *  通知已投递供应商提前上线进入开标大厅并完成签到（与 :3004 大厅签到动作衔接）。
   *  幂等去重：同项目同日已发过 BID_OPENING_SOON 则跳过。 */
  @Cron('0 */5 * * * *')
  async scanUpcomingOpenings() {
    const now = new Date();
    const soon = new Date(now.getTime() + 30 * 60_000);
    const projects = await this.prisma.bidProject.findMany({
      where: {
        stage: { in: ['DOWNLOAD', 'SUBMIT'] },
        openTime: { gt: now, lte: soon },
      },
      select: { id: true, name: true, openTime: true },
    });
    const pad = (n: number) => String(n).padStart(2, '0');
    for (const p of projects) {
      const d = p.openTime!;
      const fmt = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      const link = `/my-bids/${p.id}/opening-hall`;
      const suppliers = await this.prisma.bidSupplier.findMany({
        where: { projectId: p.id, submitStatus: '已提交' },
        include: { supplier: { select: { userId: true } } },
      });
      let sent = 0;
      for (const s of suppliers) {
        const userId = s.supplier?.userId;
        if (!userId) continue;
        // 去重：当天已有同链接通知则跳过
        const dup = await this.prisma.notification.findFirst({
          where: { userId, type: 'BID_OPENING_SOON', link }, // 无界去重：开标时间唯一，跨午夜不双发
          select: { id: true },
        });
        if (dup) continue;
        try {
          const tpl = renderNotificationPayload('BID_OPENING_SOON', { projectName: p.name, openTime: fmt, projectId: p.id })!;
          await this.notification.create({ userId, type: 'BID_OPENING_SOON', ...tpl });
          sent += 1;
        } catch { /* 单个失败不阻断 */ }
      }
      if (sent > 0) this.logger.log(`开标临近提醒已发送: ${p.name}（${fmt}），收件人 ${sent} 人`);
    }
  }

  /** 解密窗口临关提醒（2026-09-26 补齐）：每分钟扫描解密窗口 5 分钟内关闭的开标会话，
   *  通知尚未解密成功的供应商（逾期未解密视为撤销/撤回投标，代价高须强提醒）。
   *  幂等去重：同供应商同窗口只提醒一次（查同类型同链接当日已存在）。 */
  @Cron('0 * * * * *')
  async scanClosingDecryptWindows() {
    const now = new Date();
    const soon = new Date(now.getTime() + 5 * 60_000);
    const sessions = await this.prisma.bidOpeningSession.findMany({
      where: { decryptWindowEnd: { gt: now, lte: soon } },
      select: { projectId: true, decryptWindowEnd: true },
    });
    const pad = (n: number) => String(n).padStart(2, '0');
    for (const session of sessions) {
      const project = await this.prisma.bidProject.findUnique({
        where: { id: session.projectId },
        select: { id: true, name: true, procurementMethod: true },
      });
      if (!project) continue;
      const d = session.decryptWindowEnd;
      const fmt = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      const link = `/my-bids/${project.id}/opening-hall`;
      const pending = await this.prisma.bidSupplier.findMany({
        where: { projectId: project.id, decryptStatus: { not: 'SUCCESS' } },
        include: { supplier: { select: { userId: true } } },
      });
      let sent = 0;
      for (const s of pending) {
        const userId = s.supplier?.userId;
        if (!userId) continue;
        const dup = await this.prisma.notification.findFirst({
          where: { userId, type: 'DECRYPT_WINDOW_CLOSING', link },
          select: { id: true },
        });
        if (dup) continue;
        try {
          const tpl = renderNotificationPayload('DECRYPT_WINDOW_CLOSING', {
            projectName: project.name,
            closesAt: fmt,
            projectId: project.id,
            procurementMethod: project.procurementMethod,
          })!;
          await this.notification.create({ userId, type: 'DECRYPT_WINDOW_CLOSING', ...tpl });
          sent += 1;
        } catch { /* 单个失败不阻断 */ }
      }
      if (sent > 0) this.logger.log(`解密窗口临关提醒已发送: ${project.name}（${fmt} 关窗），收件人 ${sent} 人`);
    }
  }

  /** E2: 每小时扫描评标超时项目——已过 evaluationDeadline 的 EVALUATING 项目写监督日志 + 通知 */
  @Cron('0 30 * * * *')
  async scanEvaluationDeadlines() {
    const now = new Date();
    const projects = await this.prisma.bidProject.findMany({
      where: { stage: 'EVALUATING', evaluationDeadline: { lt: now } },
      select: { id: true, name: true, evaluationDeadline: true, projectManagementItemId: true },
    });
    for (const p of projects) {
      // 去重：同一项目每天只通知一次（查当天是否已有超时日志）
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const existing = await this.prisma.bidSupervisionLog.findFirst({
        where: { projectId: p.id, action: '评标超时告警', time: { gte: todayStart } },
      });
      if (existing) continue;

      try {
        await this.prisma.bidSupervisionLog.create({
          data: {
            projectId: p.id,
            time: now,
            role: '系统',
            target: p.name,
            action: '评标超时告警',
            result: `评标截止时间 ${p.evaluationDeadline ? formatLocalDateTime(p.evaluationDeadline) : '未设置'} 已过`,
            riskFlag: '中',
          },
        });
        // 接收人=项目创建人（2026-11-02 跨公司错发同族修复：sendToRole('leader') 全平台
        // 广播，他司 leader 收到却点不开个人隔离的 /projects——与开标移交 2026-10-09
        // 串号修复同口径；解析失败不发送，宁缺勿滥）
        const creatorId = await resolveProjectCreatorId(this.prisma, p.projectManagementItemId).catch(() => null);
        if (creatorId) {
          await this.notification.sendToUser(creatorId, ['in_app'], {
            type: 'EVAL_DEADLINE_EXPIRED',
            title: `评标超时：${p.name}`,
            content: `项目「${p.name}」评标已超时（截止 ${p.evaluationDeadline ? formatLocalDateTime(p.evaluationDeadline) : '未设置'}），请及时跟进。`,
            // 带 projectId：项目终局后 stale-sweep 阶段窗口可精确消解
            link: `/projects?projectId=${p.id}`,
          }).catch(() => {});
        }
        this.logger.log(`评标超时告警: ${p.name}`);
      } catch (e) {
        this.logger.warn(`评标超时告警失败 ${p.id}: ${(e as Error).message}`);
      }
    }
  }

  /** 通知保留期清理（2026-09-27）：每日 03:30 删除「已办/已阅且超过保留期」的通知，
   *  避免通知表只增不减无限膨胀。保留期 env NOTIFICATION_RETENTION_DAYS（默认 180 天）。
   *  仅清已终态（resolvedAt 非空 或 isRead=true），未读/待办绝不删除。 */
  @Cron('0 30 3 * * *')
  async cleanupExpiredNotifications() {
    const days = Number(process.env.NOTIFICATION_RETENTION_DAYS ?? 180);
    const cutoff = new Date(Date.now() - days * 86400000);
    const deleted = await this.prisma.notification.deleteMany({
      where: {
        createdAt: { lt: cutoff },
        OR: [{ resolvedAt: { not: null } }, { isRead: true }],
      },
    });
    if (deleted.count > 0) this.logger.log(`通知保留期清理：删除 ${deleted.count} 条已终态过期通知（>${days} 天）`);
  }

  /** 现场监控桥路径定时回收（spec §12.2，2026-12-30 终审收口）：每 2 分钟。为何存在——mediamtx
   *  路径本身无 TTL，且 reconcileStale 此前只在新注册时顺带触发：无人再取流的安静期，已捕获
   *  whepUrl 的客户端可无限期续看，应急总闸对它不断流。Redis 台账键带 TTL、过期即判「无主」，
   *  本任务兜底回收——总闸/吊销后最迟 2 分钟断掉已捕获流名的路径。桥禁用（env 未设）整体跳过，
   *  不给缺省地址发请求；fire-and-forget，失败只告警不打断调度。 */
  @Cron('0 */2 * * * *')
  reconcileStaleMonitorPaths() {
    if (!this.mediamtx?.isEnabled()) return;
    void this.mediamtx.reconcileStale().catch((err: unknown) => {
      this.logger.warn(`监控桥路径回收失败：${err instanceof Error ? err.message : err}`);
    });
  }
}
