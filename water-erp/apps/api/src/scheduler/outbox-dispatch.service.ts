/* =================================================================
   outbox-dispatch.service — Outbox 消费者（阶段2.5 T6）
   Cron 薄壳 + dispatchOnce 公共入口（测试直调）：
   findMany PENDING take20 → 逐条 CAS 抢占（PENDING→DISPATCHING）→
   topic registry 分发 → SENT（publishedAt）/ attempts+1 退避（≥5 FAILED）。
   幂等：CAS 抢占保证同事件单消费者；通知侧以状态 CAS 为准。
   ================================================================= */
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { bidDocumentLabel } from '@water-erp/shared';

const MAX_ATTEMPTS = 5;

@Injectable()
export class OutboxDispatchService {
  private readonly logger = new Logger(OutboxDispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationService: NotificationService,
  ) {}

  @Cron(CronExpression.EVERY_30_SECONDS)
  async cronDispatch(): Promise<void> {
    await this.dispatchOnce().catch((e) => this.logger.warn(`outbox dispatch 轮询失败: ${(e as Error).message}`));
  }

  async dispatchOnce(): Promise<{ sent: number; failed: number; skipped: number }> {
    const sent = 0, failed = 0, skipped = 0;
    const result = { sent, failed, skipped };
    // 终审 I-2：DISPATCHING 崩溃残留（claim 后进程死）>5min 可重占——at-least-once 语义
    const staleBefore = new Date(Date.now() - 5 * 60 * 1000);
    const pending = await this.prisma.outbox.findMany({
      where: {
        OR: [
          { status: 'PENDING' },
          { status: 'DISPATCHING', claimedAt: { lt: staleBefore } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
    for (const row of pending) {
      // CAS 抢占（PENDING→DISPATCHING）——并发第二笔 count=0 跳过
      const claim = await this.prisma.outbox.updateMany({
        where: row.status === 'DISPATCHING'
          ? { id: row.id, status: 'DISPATCHING', claimedAt: row.claimedAt } // 陈旧重占（CAS on claimedAt）
          : { id: row.id, status: 'PENDING' },
        data: { status: 'DISPATCHING', claimedAt: new Date() },
      });
      if (claim.count === 0) continue;
      try {
        const outcome = await this.dispatchTopic(row.topic, row.payload as Record<string, unknown>);
        await this.prisma.outbox.updateMany({
          where: { id: row.id, status: 'DISPATCHING' },
          data: { status: 'SENT', publishedAt: new Date(), claimedAt: null, lastError: outcome.skipped ? `skipped: ${outcome.skipped}` : null },
        });
        if (outcome.skipped) result.skipped++; else result.sent++;
      } catch (e) {
        const attempts = row.attempts + 1;
        // 永久性错误（no handler——重试无意义）立即封顶；瞬时错误走退避
        const permanent = (e as Error).message.includes('no handler');
        const terminal = permanent || attempts >= MAX_ATTEMPTS;
        await this.prisma.outbox.updateMany({
          where: { id: row.id, status: 'DISPATCHING' },
          data: terminal
            ? { status: 'FAILED', attempts, lastError: (e as Error).message.slice(0, 500) }
            : { status: 'PENDING', attempts },
        });
        result.failed++;
        this.logger.warn(`outbox ${row.id} 派发失败（第 ${attempts} 次${terminal ? '，封顶 FAILED' : ''}）: ${(e as Error).message}`);
      }
    }
    return result;
  }

  /** topic registry——新 topic 在此登记 handler */
  private async dispatchTopic(topic: string, payload: Record<string, unknown>): Promise<{ skipped?: string }> {
    if (topic === 'bid.submitted.v3') {
      const projectId = String(payload.projectId ?? '');
      const project = await this.prisma.bidProject.findUnique({
        where: { id: projectId },
        select: { name: true, assignedHostUserId: true, procurementMethod: true },
      });
      if (!project?.assignedHostUserId) return { skipped: 'no host' };
      // 文案口径（2026-10-29 治理）：通知中心对 title/content 原文透传，模板即用户所见——
      // 项目名替代裸主键、去 dual-v3/revision 黑话、带供应商名与版次让多次投递可区分
      const submission = payload.submissionId
        ? await this.prisma.supplierBidSubmission.findUnique({
            where: { id: String(payload.submissionId) },
            select: { supplier: { select: { name: true } } },
          })
        : null;
      const supplierName = submission?.supplier?.name;
      const revision = Number(payload.revision ?? 1) || 1;
      const docLabel = bidDocumentLabel(project.procurementMethod);
      await this.notificationService.sendToUser(project.assignedHostUserId, ['in_app'], {
        type: 'BID_SUBMITTED_V3',
        title: `新${docLabel}投递：${project.name}`,
        content: `您主持的项目「${project.name}」收到${supplierName ? `「${supplierName}」投递的${docLabel}` : `新的${docLabel}投递`}${revision >= 2 ? `（第 ${revision} 版）` : ''}，请进入开标任务板关注。`,
        link: '/bid',
      });
      return {};
    }
    throw new Error(`no handler for topic '${topic}'`);
  }
}
