import { Injectable, BadRequestException, ConflictException, ForbiddenException, InternalServerErrorException, NotFoundException, Optional, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import * as crypto from 'crypto';
import { GB_ARCHIVE_CATEGORIES, BID_CONFIRM_TIMEOUT_AFTER_WINDOW_MS, BID_SUBMIT_STATUS_LABEL, parseAmountToYuan, renderNotificationPayload, tenderDocumentLabel, bidDocumentLabel } from '@water-erp/shared';
import { resolveOpeningAmountUnitMap, formatAmountWithUnit, DUAL_V2_AMOUNT_UNIT } from './opening-amount-unit.util';
import { STATUTORY_OPENING_KEYS, resolveOpeningFieldConfig } from './opening-field-config.util';
import { isNoneEvaluation } from './none-evaluation.util';
import { buildArchiveTemplate } from './archive-template';
import { aggregateSupplierScores } from './aggregate-supplier-scores';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { BidGateway } from './bid.gateway';
import { BidOpeningRecordService } from './bid-opening-record.service'; // 值导入：emitDecoratorMetadata 需运行时引用，import type 会退化为 Object 致 DI 失败
import { notifySupplierDecryptAttribution } from './decrypt-notify.util';
import { resolveIdentityVerifyMode } from '../expert/identity-verify-mode';
import { BidScoreStandardService } from './bid-score-standard.service';
import { sanitizeForBidHost } from './bid-sanitizer';
import { CreateBidProjectDto } from './dto/create-bid-project.dto';
import { UpdateBidProjectDto } from './dto/update-bid-project.dto';
import { CreateClarificationDto } from './dto/create-clarification.dto';
import { ReplyClarificationDto } from './dto/reply-clarification.dto';
import { StartOpeningDto } from './dto/start-opening.dto';
import { NotifyOpeningDecisionDto } from './dto/notify-opening-decision.dto';
import { CreateScoreItemDto } from './dto/create-score-item.dto';
import { UpdateScoreItemDto } from './dto/update-score-item.dto';
import { CreateScorePointDto } from './dto/create-score-point.dto';
import { UpdateScorePointDto } from './dto/update-score-point.dto';
import { BatchCreateScorePointsDto } from './dto/batch-create-score-points.dto';
import { UpsertSupervisionAnnotationDto } from './dto/upsert-supervision-annotation.dto';
import { ReportNotesDto, ReportNoteItemDto, REPORT_NOTE_SECTIONS } from './dto/report-notes.dto';
import { assertMinAcceptedInvitees } from './bid-timing-rules';
import { getMinBiddersForMethod } from './decrypt-quorum.util';
import { assertCommitteeComposition, isWaterProject, MIN_COMMITTEE_WATER } from './committee-composition.util';
import { sortSupplierRowsBySubmission } from './supplier-row-order.util';
import { stripOpeningConfirmSignature } from '../supplier-portal/opening-confirm-signature.util';
import { assertArchiveScopeStage, assertBidStageTransition, assertSignGateClosed, lockAndReassertStage, type BidStage } from './bid-state';
import { assertScoringMatchesLatestExport } from './scoring-export-fingerprint.util';
import { signLoopExpertScope } from './sign-loop.util';
import { resolveProjectCreatorId, resolveActiveUserId } from './bid-project-notify.util';
import { assertBidProjectNotPastRound } from './bid-past-round.util';
import { winnersOf } from './bid-winner.util';
import { computeArchiveChain, genesisHash as archiveGenesisHash } from './bid-archive.digest';
import { openField } from '../common/crypto/field-crypto';
import { parseFlexibleDate } from '../common/parse-date.util';
import { stripAnnouncementTitlePrefix } from '../common/announcement-title.util';
import { generateProjectCode, resolveHostedProjectCode } from '../common/project-code.util';
import { GbCodeService } from '../common/gb-code.service';
import { assertNudgeWindowOpen, assertOpeningDeadlineRelation, deriveDeadlineFromOpenTime, deriveOpenTimeFromDeadline } from './opening-deadline.util';
import { parseConflictedIds } from '../common/scoring/expert.util';
import { buildOcrAttention } from '../ai-bid-analysis/utils/ocr-attention';
import { checkScoreAnomaly, type ScoreRecordInput } from '../common/scoring/expert-deviation';
import { Prisma, AiBidderStatus, AnnouncementType } from '@prisma/client';
import { classifyUserAgent } from '../common/session-device.util';
import { pendingBondReturnWhere } from './bond-pending.util';
import { createIntegrityStamp } from '../common/crypto/integrity-stamp';
import { recomputeAllExpertsProgress } from './score-recalculate.helper';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { QUEUE_NAMES } from '../ai-bid-analysis/queues/queue.module';
import { buildArchiveAiUsage } from '../ai-bid-analysis/utils/archive-ai-usage';
import { reportFailureReasonFor } from '../ai-bid-analysis/utils/failure-reason';
// 值导入作 ModuleRef 的令牌（与 BidIntentOversightService 同一做法：投标模块不引分析模块）；另取出报告最少完成家数的常量
import { AiReportWriterService, AI_REPORT_MIN_COMPLETED_BIDDERS } from '../ai-bid-analysis/services/ai-report-writer.service';
import { ClarificationAiService } from './clarification-ai.service';
import { ScoreStandardValidator } from './score-standard-validator.service';
import { PriceFormulaService } from './price-formula.service';
import { getEvaluationDefault } from './evaluation-method.config';
import { StorageService } from '../storage/storage.service';
import { AdminKeyService } from '../common/crypto/admin-keystore.service';
import { DualEnvelopeService } from '../common/crypto/dual-envelope.service';
import { SignatureService } from '../common/crypto/signature.service';
import { buildClarificationReplyCanonical } from '../supplier-portal/clarification-reply.util';
import { buildClarificationNotice } from './clarification-notify.util';
import { findCrossWindowExperts, findOpenEvaluationWindows, generateRoomCode, notifyAdmins } from '../expert/expert-room.util';
import { BidIntentOversightService } from '../supplier/bid-intent-oversight.service';
import { ExpertPairingRegistry } from '../auth/expert-pairing.registry';
import { budgetNumberOrNull } from '../common/budget-number.util';
import {
  SunshinePushService,
  type SunshineAwardResultConfigDto,
  type SunshineAwardResultRecord,
  type SunshineBaseInfoConfig,
} from '../announcement/sunshine-push.service';
import JSZip = require('jszip');

/** AI 分析「卡住」判定阈值：bidder 处于中间态且 updatedAt 停摆超过该时长（单家 OCR+LLM 约 5-15 分钟，30 分钟留足余量） */
const AI_STUCK_THRESHOLD_MS = 30 * 60 * 1000;
const AI_BIDDER_TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED']);

/** 取项目 AI 任务与各投标分析行中最近一次推进时刻 */
function resolveLatestAiActivityMs(
  taskUpdatedAt: Date | null | undefined,
  bidders: ReadonlyArray<{ updatedAt: Date | null | undefined }>,
): number {
  let latest = taskUpdatedAt ? new Date(taskUpdatedAt).getTime() : 0;
  for (const b of bidders) {
    if (!b.updatedAt) continue;
    const t = new Date(b.updatedAt).getTime();
    if (t > latest) latest = t;
  }
  return latest;
}

/**
 * 判断单家投标分析行是否“卡住”（getAiAnalysisProgress 与 retryAiBidders 共用）：
 * - 终态（COMPLETED/FAILED）不算卡住；
 * - 中间处理态（OCR_PROCESSING/EXTRACTING/SCORING 等）看自身 updatedAt 超阈值即算卡住；
 * - PENDING 排队态仅在自身超时且全项目（任务行与所有家）均超阈值无推进时算卡住，
 *   避免 20 家并发分析正常排队时误报队尾卡住，同时保留 M1 混合死机态恢复入口。
 */
function isBidderStuck(
  bidder: { status: string; updatedAt: Date | null | undefined },
  latestActivityMs: number,
  nowMs: number,
): boolean {
  if (AI_BIDDER_TERMINAL_STATUSES.has(bidder.status)) return false;
  if (!bidder.updatedAt) return false;
  if (nowMs - new Date(bidder.updatedAt).getTime() <= AI_STUCK_THRESHOLD_MS) return false;
  if (bidder.status === 'PENDING') {
    return nowMs - latestActivityMs > AI_STUCK_THRESHOLD_MS;
  }
  return true;
}

/** F14：workerIdle 队列探测宽限窗——task 行先建、job 后 add 的入队竞态余量，超窗才探测 */
const AI_WORKER_IDLE_GRACE_MS = 30 * 1000;
/** 分析任务「已结束」的两种状态：收尾跑完了（报告生成了，或带着报告没生成的原因结束） */
const AI_TASK_ENDED_STATUSES = ['COMPLETED', 'COMPLETED_WITH_ERRORS'] as const;

/** 成交通知书交付附件边界：上传后的实际存储元数据必须仍是 PDF/Word，且不超过 20 MiB。 */
const AWARD_LETTER_MAX_ASSET_BYTES = 20 * 1024 * 1024;
const AWARD_LETTER_MIME_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

/** 阳光采购中标结果（SCM0005）溯源键：招标计划（标段）唯一标识 = 首发公告 SCM0001 的 unique
 *  （发布向导按项目管理项 id 推送）；无宿主项目管理项的存量项目回落投标项目编号 */
function sunshinePlanUnique(project: { projectManagementItemId: string | null; projectCode: string }): string {
  return project.projectManagementItemId || project.projectCode;
}

/** 评标结果中标价（元）→ 文档中标金额（万元，4 位小数，与发布弹窗候选单位口径一致）；缺失/非法 → null */
function sunshineWinningAmountWan(bidPrice: unknown): number | null {
  if (bidPrice == null) return null;
  const yuan = Number(bidPrice);
  return Number.isFinite(yuan) ? +(yuan / 10000).toFixed(4) : null;
}

/** 中标结果推送配置校验（文档字段长度；发布人留空由推送时回落操作人姓名，不在此拦） */
function assertSunshineResultConfig(config: SunshineAwardResultConfigDto): void {
  const fail = (error: string) => { throw new BadRequestException({ error, code: 'SUNSHINE_RESULT_CONFIG_INVALID' }); };
  if (!config?.content?.trim()) fail('请填写结果公示内容');
  if (config.content.trim().length > 5000) fail('结果公示内容不得超过 5000 字');
  if ((config.issueUserName?.trim().length ?? 0) > 100) fail('发布人名称不得超过 100 字');
  if (config.isPublicityPublish !== undefined && config.isPublicityPublish !== 0 && config.isPublicityPublish !== 1) {
    fail('是否对外发布公示取值有误');
  }
}

/** 留痕时间戳：本地时区可读格式（YYYY-MM-DD HH:mm）——裸 ISO 对用户即串码观感 */
function formatNoteTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

@Injectable()
export class BidService {
  /** P2-5（第四波）：开标主持人操作权 TTL——超时未刷新即可被他人接管（惰性判定） */

  constructor(
    private prisma: PrismaService,
    private gbCode: GbCodeService,
    private notificationService: NotificationService,
    private readonly scoreStandardValidator: ScoreStandardValidator,
    private readonly scoreStandard: BidScoreStandardService,
    private readonly priceFormula: PriceFormulaService,
    private readonly storage: StorageService,
    private readonly adminKey: AdminKeyService,
    private readonly dualEnvelope: DualEnvelopeService,
    private readonly signature: SignatureService,
    private readonly openingRecord: BidOpeningRecordService,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly clarificationAi?: ClarificationAiService,
    @Optional() private readonly gateway?: BidGateway,
    // TAB-SYNC-01（2026-11-12 spec §9.3）：主持端核验矩阵平板配对可见性——BidModule imports
    // ExpertPairingModule（Task 6）解析；@Optional 与 gateway 同款（单测直构/独立 worker 降级）
    @Optional() private readonly pairingRegistry?: ExpertPairingRegistry,
    @Optional()
    @InjectQueue(QUEUE_NAMES.TENDER_PROCESSING)
    private readonly tenderQueue?: Queue,
    @Optional()
    @InjectQueue(QUEUE_NAMES.BIDDER_PROCESSING)
    private readonly bidderQueue?: Queue,
    // 阳光采购中标结果（SCM0005）推送：BidModule 自带一份 SunshinePushService（无状态，与
    // AnnouncementModule 那份互不相干——两模块已互引，不走模块导入）；@Optional 同款（单测直构降级）
    @Optional() private readonly sunshinePush?: SunshinePushService,
  ) {}

  private readonly logger = new Logger(BidService.name);

  /** Task 7（2026-11-12）：阶段推进至 OPENING/EVALUATING/ARCHIVED 后即时履约扫描。
   *  fire-and-forget——解析或扫描失败一律静默，不影响阶段流转；漏扫由
   *  BidIntentOversightService 每日 04:20 Cron 兜底。经 ModuleRef 懒解析而非模块 imports：
   *  SupplierModule → ProjectManagementModule → BidModule 成环（直接 imports 在模块加载期即
   *  ReferenceError: Cannot access 'BidModule' before initialization，forwardRef 依 2026-11-12
   *  分工禁用），strict:false 跨模块检索（SupplierModule 随 AppModule 常驻，进程内必可解析）。 */
  private fireIntentSweep(projectId: string): void {
    try {
      void this.moduleRef.get(BidIntentOversightService, { strict: false }).sweepProject(projectId).catch(() => undefined);
    } catch { /* 上下文未注册（单元测试/独立 worker）静默——04:20 Cron 兜底 */ }
  }

  async getDashboardStats() {
    const [
      totalProjects,
      activeProjects,
      totalSuppliers,
      approvedSuppliers,
      totalExperts,
      totalAnnouncements,
      recentLogs,
    ] = await Promise.all([
      this.prisma.bidProject.count({ where: { isExtractionOnly: false } }),
      this.prisma.bidProject.count({ where: { stage: { in: ['OPENING', 'EVALUATING', 'SUBMIT'] }, isExtractionOnly: false } }),
      this.prisma.supplier.count(),
      this.prisma.supplier.count({ where: { status: 'APPROVED' } }),
      this.prisma.bidExpert.groupBy({ by: ['expertName'], _count: true }),
      this.prisma.announcement.count({ where: { status: 'PUBLISHED' } }),
      this.prisma.bidSupervisionLog.findMany({
        orderBy: { time: 'desc' },
        take: 8,
      }),
    ]);

    const stageCounts = await this.prisma.bidProject.groupBy({
      by: ['stage'],
      where: { isExtractionOnly: false },
      _count: { stage: true },
    });

    const stageDistribution: Record<string, number> = {};
    stageCounts.forEach(s => { stageDistribution[s.stage] = s._count.stage; });

    return {
      totalProjects,
      activeProjects,
      totalSuppliers,
      approvedSuppliers,
      totalExperts: totalExperts.length,
      totalAnnouncements,
      stageDistribution,
      recentLogs,
    };
  }

  /** 主持人候选角色集（2026-10-15 用户裁定）：项目公司内的内部员工 bid_host/leader/staff；
   *  admin 不入候选——全项目可见、无需指派，且属平台管理员而非公司员工。 */
  static readonly HOST_CANDIDATE_ROLES: readonly string[] = ['bid_host', 'leader', 'staff'];

  /** 列出可指派的开标主持人（:3005 选择器用）——项目公司内的内部员工（active 且未冻结）。
   *  公司基准：项目 companyId 优先，缺失（存量无归属）回退操作人公司；admin 跨公司放行，
   *  其余角色须与目标公司一致（与 :3005 面板公司隔离同口径）。 */
  async listHosts(projectId?: string, actor?: { id: string; role: string }) {
    let targetCompanyId: string | null = null;
    if (projectId) {
      const project = await this.prisma.bidProject.findUnique({
        where: { id: projectId },
        select: { companyId: true },
      });
      targetCompanyId = project?.companyId ?? null;
    }
    const me = actor
      ? await this.prisma.user.findUnique({ where: { id: actor.id }, select: { companyId: true } })
      : null;
    if (!targetCompanyId) targetCompanyId = me?.companyId ?? null;

    if (actor && actor.role !== 'admin') {
      if (!me?.companyId || me.companyId !== targetCompanyId) {
        throw new ForbiddenException({
          error: '无权查看其它公司的主持人候选',
          code: 'COMPANY_SCOPE_FORBIDDEN',
        });
      }
    }

    return this.prisma.user.findMany({
      where: {
        role: { in: [...BidService.HOST_CANDIDATE_ROLES] },
        isActive: true,
        isFrozen: false,
        companyId: targetCompanyId,
      },
      select: { id: true, username: true, displayName: true, role: true },
      orderBy: { displayName: 'asc' },
    });
  }

  /**
   * 指派/改派开标主持人（R1 硬分流 / R3 改派窗口）。
   * - leader/staff/admin 调用（角色守卫在 Controller 层；端点公司隔离由 BidCompanyScopeGuard 把关）
   * - OpeningSession 已存在 → 409 锁定
   * - 目标须为项目公司内的内部员工（bid_host/leader/staff，active 且未冻结）→ 否则 400 INVALID_HOST
   *   （2026-10-15 口径：主持人资格=公司归属而非 bid_host 角色；存量无归属项目回退操作人公司）
   * - userId=null 清除指派（项目回到 :3005 公开池，但 :3007 不可见）
   */
  async assignHost(projectId: string, userId: string | null, actorId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, companyId: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    await assertBidProjectNotPastRound(this.prisma, projectId); // 旧轮只读（2026-12-07）：不改派历史轮主持人（写历史行留痕）

    // R3: OpeningSession 存在则锁定改派
    const session = await this.prisma.bidOpeningSession.findUnique({ where: { projectId } });
    if (session) {
      throw new ConflictException({ error: '开标会话已组建，无法改派', code: 'OPENING_SESSION_LOCKED' });
    }

    // 校验目标用户：项目公司（存量无归属回退操作人公司）内的内部员工，active 且未冻结
    if (userId !== null) {
      let expectedCompanyId = project.companyId;
      if (!expectedCompanyId) {
        const actorUser = await this.prisma.user.findUnique({
          where: { id: actorId },
          select: { companyId: true },
        });
        expectedCompanyId = actorUser?.companyId ?? null;
      }
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, role: true, isActive: true, isFrozen: true, companyId: true },
      });
      if (
        !user || !user.isActive || user.isFrozen
        || !BidService.HOST_CANDIDATE_ROLES.includes(user.role)
        || user.companyId !== expectedCompanyId
      ) {
        throw new BadRequestException({ error: '目标用户不是本项目公司内的有效开标主持人', code: 'INVALID_HOST' });
      }
    }

    return this.prisma.bidProject.update({
      where: { id: projectId },
      data: {
        assignedHostUserId: userId,
        assignedAt: userId ? new Date() : null,
        assignedByUserId: userId ? actorId : null,
      },
      include: {
        assignedHostUser: { select: { id: true, username: true, displayName: true } },
      },
    });
  }

  async listProjects(stages?: string[], actor?: { id: string; role: string }, portal?: string) {
    const stageFilter = stages && stages.length > 0 ? { stage: { in: stages as BidStage[] } } : {};
    // 按端口过滤：bid portal（:3007）只看派给自己的项目；web portal（:3005）按公司隔离
    const actorFilter = portal === 'bid' && actor ? { assignedHostUserId: actor.id } : {};
    const companyFilter = await this.companyFilterFor(actor, portal);
    const where = { ...stageFilter, ...actorFilter, ...companyFilter, isExtractionOnly: false };

    // 当按阶段筛选时返回精简字段（用于搜索选择器）
    // 无筛选时返回完整字段（用于归档/仪表盘等向后兼容）
    if (stages && stages.length > 0) {
      const projects = await this.prisma.bidProject.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          projectCode: true,
          name: true,
          stage: true,
          projectManagementItemId: true,
        },
      });
      // 用源项目管理的 projectCode 覆盖 bid 自动生成的编号（如 BID-xxx → TP-xxx）
      return this.resolveDisplayCodes(projects);
    }

    const projects = await this.prisma.bidProject.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { suppliers: true } } },
    });
    // 同上：用源项目管理的 projectCode 覆盖
    return this.resolveDisplayCodes(projects);
  }

  /** 联查 ProjectManagementItem.projectCode，覆盖 BidProject 自身编号 */
  private async resolveDisplayCodes<T extends { projectManagementItemId?: string | null; projectCode?: string }>(
    projects: T[],
  ): Promise<T[]> {
    const pmIds = [...new Set(projects.map(p => p.projectManagementItemId).filter(Boolean))] as string[];
    if (pmIds.length === 0) return projects;
    const pmItems = await this.prisma.projectManagementItem.findMany({
      where: { id: { in: pmIds } },
      select: { id: true, projectCode: true },
    });
    const codeMap = new Map(pmItems.map(pm => [pm.id, pm.projectCode]));
    return projects.map(p => {
      const sourceCode = p.projectManagementItemId ? codeMap.get(p.projectManagementItemId) : undefined;
      return sourceCode ? { ...p, projectCode: sourceCode } : p;
    });
  }

  /** 公告 relatedProjectCode 的候选编号集合：业务编号（PMI.projectCode，公告实际存储值）∪ 内部编号（历史数据兜底）。
   *  公告查找必须同时尝试两者——公告存业务编号（ZJ-xxx），BidProject.projectCode 是内部 BID-时间戳，
   *  仅用内部编号查找会恒空（openSubmission 闸门误拒 / 中标公示重复生成 / 供应商端"暂无公告正文"）。 */
  private async resolveAnnouncementCodes(project: { projectManagementItemId?: string | null; projectCode: string }): Promise<string[]> {
    const codes = new Set<string>([project.projectCode]);
    if (project.projectManagementItemId) {
      const pm = await this.prisma.projectManagementItem.findUnique({
        where: { id: project.projectManagementItemId },
        select: { projectCode: true },
      });
      if (pm?.projectCode) codes.add(pm.projectCode);
    }
    return [...codes];
  }

  /**
   * Dashboard 聚合端点：一次返回项目列表 + 就绪状态 + 阶段分布。
   * 避免前端 N+1 次工作区查询，在表格中直接呈现供应商/专家就绪信号。
   */

  /** 公司隔离：web 等门户的内部角色（非 admin）仅看本公司项目；
   *  bid 门户（:3007）沿用"仅看指派"语义，不叠加公司过滤；admin 全量。 */
  private async companyFilterFor(actor?: { id: string; role: string }, portal?: string, portalSource?: string): Promise<Record<string, unknown>> {
    // :3011 总数据（2026-11-04 门户级）：开评标进行时卡走全库，不随登录人公司收窄
    if (portalSource === 'mobile-3011') return {};
    if (portal === 'bid' || !actor || actor.role === 'admin') return {};
    if (!['leader', 'staff', 'bid_host'].includes(actor.role)) return {};
    const me = await this.prisma.user.findUnique({ where: { id: actor.id }, select: { companyId: true } });
    return { companyId: me?.companyId ?? '__no_company__' };
  }

  /** 创建项目时的公司归属快照（写时口径与 CompanyScopeService.stampFor 一致：操作人所在公司） */
  private async operatorCompanyStamp(operator?: { sub: string; role: string }): Promise<{ companyId: string | null; companyName: string | null }> {
    if (!operator) return { companyId: null, companyName: null };
    // User 表公司名字段为 company（非 companyName）
    const me = await this.prisma.user.findUnique({
      where: { id: operator.sub },
      select: { companyId: true, company: true },
    });
    return { companyId: me?.companyId ?? null, companyName: me?.company ?? null };
  }

  async getProjectsDashboard(actor?: { id: string; role: string }, portal?: string, portalSource?: string) {
    // 按 portal 过滤：bid portal 只看派给自己的；web portal 按公司隔离
    // N1（2026-08-28，浏览器验证发现）：admin 豁免主持人过滤——:3007 是 admin 的默认落地
    // 门户（urls.ts role→portal），未被指派为主持人时任务板全空不可用；leader/staff 维持
    // 只看派给自己的（:3005 才是其工作面，:3007 仅现场协同，可经直链进入工作区）。
    const actorFilter = portal === 'bid' && actor && actor.role !== 'admin' ? { assignedHostUserId: actor.id } : {};
    const companyFilter = await this.companyFilterFor(actor, portal, portalSource);
    const projects = await this.prisma.bidProject.findMany({
      where: { ...actorFilter, ...companyFilter, isExtractionOnly: false },
      orderBy: { createdAt: 'desc' },
      include: {
        _count: { select: { suppliers: true } },
      },
    });

    const projectIds = projects.map(p => p.id);

    // 批量获取各项目的提交数/签到数/就绪度计数（单次 groupBy，避免 N+1）。计数口径收口
    // （2026-10-28，与开标大厅/评标管理同人口）：解密/确认/异议/唱标四计数限「已投递」供应商
    // （submitStatus=已提交——此前按全受邀名册计分子，任务板「解密 3/5」而大厅按 3/3 已完成）；
    // 专家签到分母=正选且未婉拒（2026-10-27 名册除名裁定，同 getWorkspace/签字包口径），
    // declined 与候补不入（此前 _count.experts 全名册计数）。
    type CountRow = { projectId: string; _count: { projectId: number } };
    const expertRosterFilter = { expertRole: '正选', invitationStatus: { not: 'declined' } };
    // 已投递供应商 id 集：供唱标记录按裸 FK bidSupplierId 过滤（BidOpeningRecord 无 Prisma 关系字段）
    const submittedSupplierRows = projectIds.length > 0
      ? await this.prisma.bidSupplier.findMany({
          where: { projectId: { in: projectIds }, submitStatus: '已提交' },
          select: { id: true },
        })
      : [];
    const submittedSupplierIds = submittedSupplierRows.map(r => r.id);
    const [submissionCounts, expertRosterCounts, expertSignInCounts, decryptedCounts, confirmedCounts, disputedCounts, openingRecordCounts] = await Promise.all([
      projectIds.length > 0
        ? this.prisma.supplierBidSubmission.groupBy({
            by: ['projectId'],
            where: { projectId: { in: projectIds }, status: 'submitted' },
            _count: { projectId: true },
          })
        : ([] as CountRow[]),
      projectIds.length > 0
        ? this.prisma.bidExpert.groupBy({
            by: ['projectId'],
            where: { projectId: { in: projectIds }, ...expertRosterFilter },
            _count: { projectId: true },
          })
        : ([] as CountRow[]),
      projectIds.length > 0
        ? this.prisma.bidExpert.groupBy({
            by: ['projectId'],
            where: { projectId: { in: projectIds }, ...expertRosterFilter, signedIn: true },
            _count: { projectId: true },
          })
        : ([] as CountRow[]),
      projectIds.length > 0
        ? this.prisma.bidSupplier.groupBy({
            by: ['projectId'],
            where: { projectId: { in: projectIds }, submitStatus: '已提交', decryptStatus: 'SUCCESS' },
            _count: { projectId: true },
          })
        : ([] as CountRow[]),
      projectIds.length > 0
        ? this.prisma.bidSupplier.groupBy({
            by: ['projectId'],
            where: { projectId: { in: projectIds }, submitStatus: '已提交', confirmStatus: 'CONFIRMED' },
            _count: { projectId: true },
          })
        : ([] as CountRow[]),
      projectIds.length > 0
        ? this.prisma.bidSupplier.groupBy({
            by: ['projectId'],
            where: { projectId: { in: projectIds }, submitStatus: '已提交', confirmStatus: 'DISPUTED' },
            _count: { projectId: true },
          })
        : ([] as CountRow[]),
      projectIds.length > 0
        ? this.prisma.bidOpeningRecord.groupBy({
            by: ['projectId'],
            // 唱标记录经裸 FK bidSupplierId 关联（无 Prisma 关系字段）——先取已投递供应商
            // id 集（submittedSupplierIds，见 Promise.all 后段）再过滤
            where: { projectId: { in: projectIds }, bidSupplierId: { in: submittedSupplierIds } },
            _count: { projectId: true },
          })
        : ([] as CountRow[]),
    ]);

    const submittedMap = new Map(submissionCounts.map(s => [s.projectId, s._count.projectId] as [string, number]));
    const expertRosterMap = new Map(expertRosterCounts.map(e => [e.projectId, e._count.projectId] as [string, number]));
    const signedInMap = new Map(expertSignInCounts.map(e => [e.projectId, e._count.projectId] as [string, number]));
    const decryptedMap = new Map(decryptedCounts.map(r => [r.projectId, r._count.projectId] as [string, number]));
    const confirmedMap = new Map(confirmedCounts.map(r => [r.projectId, r._count.projectId] as [string, number]));
    const disputedMap = new Map(disputedCounts.map(r => [r.projectId, r._count.projectId] as [string, number]));
    const openingRecordMap = new Map(openingRecordCounts.map(r => [r.projectId, r._count.projectId] as [string, number]));

    const projectRows = projects.map(p => {
      const supplierCount = p._count.suppliers;
      const supplierSubmitted = submittedMap.get(p.id) ?? 0;
      const expertCount = expertRosterMap.get(p.id) ?? 0;
      const expertSignedIn = signedInMap.get(p.id) ?? 0;

      let readiness: 'ready' | 'partial' | 'not-ready' | 'archived';
      if (p.stage === 'ARCHIVED') {
        readiness = 'archived';
      } else if (
        supplierCount > 0 &&
        supplierSubmitted === supplierCount &&
        expertCount > 0 &&
        expertSignedIn === expertCount
      ) {
        readiness = 'ready';
      } else if (supplierSubmitted > 0 || expertSignedIn > 0) {
        readiness = 'partial';
      } else {
        readiness = 'not-ready';
      }

      return {
        id: p.id,
        projectCode: p.projectCode,
        name: p.name,
        procurementMethod: p.procurementMethod,
        openTime: p.openTime,
        deadline: p.deadline,
        stage: p.stage,
        riskNote: p.riskNote,
        budget: p.budget,
        scope: p.scope,
        qualification: p.qualification,
        contact: p.contact,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        supplierCount,
        supplierSubmitted,
        expertCount,
        expertSignedIn,
        // 开标就绪度信号：驱动 :3007 开标任务板与「开标完成」判定
        decryptedCount: decryptedMap.get(p.id) ?? 0,
        confirmedCount: confirmedMap.get(p.id) ?? 0,
        pendingDisputeCount: disputedMap.get(p.id) ?? 0,
        openingRecordedCount: openingRecordMap.get(p.id) ?? 0,
        readiness,
      };
    });

    // N1：stageDistribution 原为另一笔无过滤 groupBy——与 projects 过滤集脱钩（admin 在
    // bid portal 曾得到 totalProjects=0 但 OPENING:4 的自相矛盾载荷），对 web portal
    // 公司隔离也违反「统计在隔离集上算」的既档口径。改为对过滤集直接计数（省一笔查询）。
    const stageDistribution: Record<string, number> = {};
    for (const row of projectRows) stageDistribution[row.stage] = (stageDistribution[row.stage] ?? 0) + 1;

    const totalProjects = projects.length;
    const activeProjects = projectRows.filter(
      p => p.stage === 'OPENING' || p.stage === 'EVALUATING' || p.stage === 'SUBMIT',
    ).length;

    return {
      projects: projectRows,
      stageDistribution,
      totalProjects,
      activeProjects,
    };
  }

  async getProject(id: string, actor?: { id: string; role: string }, portal?: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      include: {
        suppliers: true,
        openingSession: true,
        openingRecords: true,
        experts: { include: { scoreRecords: true }, orderBy: { id: 'asc' } },
        scoreItems: true,
        clarifications: true,
        supervisionLogs: { orderBy: { time: 'desc' } },
        expertDisputes: { orderBy: { createdAt: 'desc' } },
        archiveItems: true,
        bidRounds: { orderBy: { roundNo: 'asc' } },
        // A4 补齐：评标结果汇总随详情下发——:3005 开标确认面板候选人与金额展示、
        // A1/A3 公示倒计时与中标通知书推送均消费 detail.evaluationResults。
        // 结果生成前为空数组，评标进行中不泄露；生成后招标人（:3005 staff/leader）可见，
        // 服务第 54 条「3 日内公示中标候选人」的时限管理（回流包 generateHandover 同源携带）。
        evaluationResults: { orderBy: { rank: 'asc' } },
        assignedHostUser: { select: { id: true, username: true, displayName: true } },
      },
    });
    if (!project) return null;

    // T17（双信封 v2）：项目详情为供应商行派生下发新轨判别字段。envelopeVersion/outerDecryptedAt/
    // packageFetchedAt 存于 SupplierBidSubmission（BidSupplier 无这些列），dangerAttribution 已随
    // suppliers 全量下发（BidSupplier 标量列）。仅 status='submitted' 生效（草稿信封不参与开标判定）。
    const dualSubs = await this.prisma.supplierBidSubmission.findMany({
      where: { projectId: id },
      select: { supplierId: true, status: true, envelopeVersion: true, outerDecryptedAt: true, packageFetchedAt: true, submittedAt: true },
    });
    const dualSubMap = new Map(dualSubs.map(s => [s.supplierId, s]));
    // A-100：详情端点是 :3007 开标大厅供应商表的数据源——与 getWorkspace/
    // 开标文件包同口径按递交时间排序。submitted/withdrawn/submission 为排序临时键（util 要求
    // 顶层形状、与 BidSupplier 真实列无冲突），排序后剥离，响应形状不变仅行序变。
    project.suppliers = sortSupplierRowsBySubmission(
      (project.suppliers as any[]).map(s => {
        const sub = s.supplierId ? dualSubMap.get(s.supplierId) : undefined;
        const submitted = sub?.status === 'submitted';
        return {
          ...s,
          envelopeVersion: submitted ? (sub.envelopeVersion ?? null) : null,
          outerDecryptedAt: submitted ? (sub.outerDecryptedAt ?? null) : null,
          packageFetchedAt: submitted ? (sub.packageFetchedAt ?? null) : null,
          submitted,
          withdrawn: sub?.status === 'withdrawn',
          submission: sub ? { submittedAt: sub.submittedAt } : null,
        };
      }),
    ).map(({ submitted: _s, withdrawn: _w, submission: _sub, ...rest }) => rest) as typeof project.suppliers;

    // A-114：主持端/唱标总表视图剥壳——开标记录确认签名只下发摘要（algorithm/verifiedAt），
    // 完整签名证据仅本人视图（supplier-portal getMyOpeningRecord）与开标文件包/归档导出保留。
    project.openingRecords = project.openingRecords.map(
      (r) => ({ ...r, confirmSignature: stripOpeningConfirmSignature(r) }),
    ) as typeof project.openingRecords;

    // L6 数据级隔离：bid portal 只能看指派给自己的项目。
    // admin 豁免（N1，2026-08-28，浏览器验证发现）：:3007 是 admin 的默认落地门户且
    // 全模块 @Roles 均含 admin（解密/启动评标/归档皆可办），任务板已对 admin 放开
    // （getProjectsDashboard 同步豁免），此处不豁免会「看得到进不去」。
    if (portal === 'bid' && actor && actor.role !== 'admin' && project.assignedHostUserId !== actor.id) {
      throw new ForbiddenException('无权访问该项目（未指派给您）');
    }

    // 配置开关：评标期间对主持端匿名化专家身份（同 listScores）；默认开启（显式 =false 才关闭），
    // 匿名标签按 expertId 排序稳定编号（刷新不换号）。2026-08-17 方案 A（角色分层实名）：admin/
    // bid_host 现场组织需实名管理（点名/签到核对/签字/沟通）——expertName 保留实名并额外下发
    // anonLabel，评分矩阵/排名/偏差清单仍按 anonLabel（组织视图实名、评分视图匿名）；其余角色维持
    // 匿名。实名查看写监督日志留痕（logExpertRosterView）。
    const anonymize = process.env.EXPERT_SCORE_ANONYMIZED_DURING_EVAL !== 'false';
    if (anonymize) {
      const allConfirmed = project.experts.length > 0 && project.experts.every(e => e.reportConfirmed);
      if (project.stage === 'EVALUATING' && !allConfirmed) {
        const anonLabel = new Map(
          [...project.experts].map(e => e.id).sort().map((id, i) => [id, `专家 ${i + 1}`]),
        );
        const privileged = !!actor && (actor.role === 'admin' || actor.role === 'bid_host');
        project.experts = project.experts.map(e => ({
          ...e,
          // 评分视图匿名标签（矩阵等）——所有角色统一使用
          anonLabel: anonLabel.get(e.id) ?? '专家',
          // 组织视图：特权角色保留实名，其余角色匿名
          expertName: privileged ? e.expertName : (anonLabel.get(e.id) ?? '专家'),
          scoreRecords: e.scoreRecords.map(r => ({ ...r, expertId: null } as unknown as typeof r)),
        })) as typeof project.experts;
        if (privileged && actor) {
          void this.logExpertRosterView(project.id, actor);
        }
      }
    }

    // 用源项目管理的 projectCode 覆盖 bid 自动生成的编号
    if (project.projectManagementItemId) {
      const pm = await this.prisma.projectManagementItem.findUnique({
        where: { id: project.projectManagementItemId },
        select: { projectCode: true },
      });
      if (pm?.projectCode) {
        project.projectCode = pm.projectCode;
      }
    }

    // N4a：法定最少投标家数随详情下发（直接采购=1，其余=3）——前端流标建议按采购方式取数，不再硬编码 3
    // 2026-12-14：submittedBidCount 供前端唱标字段配置展示首投锁定态（与后端首投闸同口径：status='submitted'）
    const submittedBidCount = dualSubs.filter((s) => s.status === 'submitted').length;
    const enriched = { ...project, minBidders: this.getMinBidders(project.procurementMethod), submittedBidCount };
    // L6 字段去敏：bid portal 视角移除管理内部字段（minBidders 不在去敏清单）
    if (portal === 'bid') {
      return sanitizeForBidHost(enriched);
    }
    return enriched;
  }

  /** 方案 A 留痕：特权角色（admin/bid_host）评标期间查看专家实名名单写监督日志。
   *  按 operatorId+action 30 分钟去重，避免详情轮询刷屏。 */
  private async logExpertRosterView(
    projectId: string,
    actor: { id: string; role: string },
  ): Promise<void> {
    try {
      const windowStart = new Date(Date.now() - 30 * 60_000);
      const recent = await this.prisma.bidSupervisionLog.findFirst({
        where: {
          projectId,
          operatorId: actor.id,
          action: '查看专家实名名单',
          time: { gte: windowStart },
        },
        select: { id: true },
      });
      if (recent) return;
      await this.prisma.bidSupervisionLog.create({
        data: {
          projectId,
          time: new Date(),
          role: actor.role === 'admin' ? '管理员' : '开标主持人',
          target: '评标管理',
          action: '查看专家实名名单',
          result: '角色分层实名：现场组织者可见专家实名（评分矩阵与分数仍按编号匿名）',
          riskFlag: '低',
          operatorId: actor.id,
          operatorRole: actor.role,
        },
      });
    } catch (e) {
      this.logger.warn(`专家实名查看留痕失败: ${(e as Error).message}`);
    }
  }

  /** 项目工作台：聚合项目 + 供应商(含投标提交) + 专家组 + 统计，供采购管理端判断开标准备 */
  async getWorkspace(id: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: { id: true, name: true, projectCode: true, procurementMethod: true, stage: true, openTime: true, deadline: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });

    const [suppliers, experts, submissions, openingRecordCount, bidIntents] = await Promise.all([
      this.prisma.bidSupplier.findMany({
        where: { projectId: id },
        include: { supplier: { select: { id: true, name: true, tags: true, industry: true } } },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.bidExpert.findMany({
        // 名册除名口径（2026-10-27 用户裁定）：婉拒=不属于本项目评标专家——源头过滤，
        // :3007 全部视图（评标管理/核验矩阵/签字）与 :3005 面板拿到的名单里不再存在该行；
        // 留痕与恢复通道在专家抽取向导的确认表（expert-admin 域），不经本端点
        where: { projectId: id, invitationStatus: { not: 'declined' } },
        include: { user: { select: { company: true, department: { select: { name: true } }, expertProfile: { select: { title: true, employer: true } } } } },
        orderBy: [{ expertRole: 'desc' }, { createdAt: 'asc' }],
      }),
      this.prisma.supplierBidSubmission.findMany({
        where: { projectId: id },
        select: { supplierId: true, status: true, submittedAt: true, bidPrice: true, deliveryPeriod: true },
      }),
      this.prisma.bidOpeningRecord.count({ where: { projectId: id } }),
      // 供应商意向维度（2026-11-12）：公开项目确认参与——名册行并入 intentConfirmedAt、
      // 意向-only 供应商补行（未受邀/未下载）
      this.prisma.supplierBidIntent.findMany({
        where: { projectId: id },
        include: { supplier: { select: { id: true, name: true, tags: true, industry: true } } },
      }),
    ]);
    const subMap = new Map(submissions.map(s => [s.supplierId, s]));
    const intentMap = new Map(bidIntents.map((i) => [i.supplierId, i.confirmedAt] as const));

    const supplierRows = suppliers.map(s => {
      const submission = s.supplierId ? (subMap.get(s.supplierId) ?? null) : null;
      // 单一事实来源：有 SupplierBidSubmission 以其 status 为准；否则回退到 BidSupplier.submitStatus
      const submitted = submission?.status === 'submitted' || (!submission && s.submitStatus === '已提交');
      const withdrawn = submission?.status === 'withdrawn';
      // 报价/工期 = 密封入库；仅在解密成功后拆封返回（防采购管理人员开标解密前看到封存报价）。
      // 前端 bid-confirm-panel.tsx 仅消费 submission.submittedAt/bidPrice，其余字段一并透传保持兼容。
      const isUnsealed = s.decryptStatus === 'SUCCESS';
      const safeSubmission = submission
        ? {
          supplierId: submission.supplierId,
          status: submission.status,
          submittedAt: submission.submittedAt,
          bidPrice: isUnsealed && submission.bidPrice ? openField(submission.bidPrice, process.env.KMS_SECRET!) : null,
          deliveryPeriod: isUnsealed ? submission.deliveryPeriod : null,
        }
        : null;
      return {
        id: s.id,
        supplierId: s.supplierId,
        supplierName: s.supplierName,
        industry: s.supplier?.industry ?? null,
        tags: s.supplier?.tags ?? [],
        downloadStatus: s.downloadStatus,
        submitStatus: s.submitStatus,
        decryptStatus: s.decryptStatus,
        confirmStatus: s.confirmStatus,
        submission: safeSubmission,
        submitted,
        withdrawn,
        intentConfirmedAt: (s.supplierId ? intentMap.get(s.supplierId) : undefined) ?? null,
      };
    });
    // 意向-only 供应商（公开项目确认参与但未受邀/未下载）补行——开标确认面板「自主确认」
    const knownSupplierIds = new Set(supplierRows.map((r) => r.supplierId).filter(Boolean) as string[]);
    for (const it of bidIntents) {
      if (knownSupplierIds.has(it.supplierId)) continue;
      supplierRows.push({
        id: `intent-${it.id}`,
        supplierId: it.supplierId,
        supplierName: it.supplier.name,
        industry: it.supplier.industry ?? null,
        tags: it.supplier.tags ?? [],
        downloadStatus: '待下载',
        submitStatus: '待提交',
        decryptStatus: 'PENDING',
        confirmStatus: 'PENDING',
        submission: null,
        submitted: false,
        withdrawn: false,
        intentConfirmedAt: it.confirmedAt,
      });
    }
    // A-100：接收列表按接收时间排序——已递交(submittedAt 升序)在前、未递交(名册序)居中、已撤回殿后
    sortSupplierRowsBySubmission(supplierRows);

    // 替换换出者（2026-12-04 用户口径：换出即无法到场，不再可被替换/递补）：按邀请轨迹判定，
    // 每行末次 SWAP_* 动作为 SWAP_OUT 即换出态（换回则为 SWAP_IN）——替换弹窗候选据此排除
    const swapLogs = await this.prisma.expertInvitationLog.findMany({
      where: { projectId: id, action: { in: ['SWAP_OUT', 'SWAP_IN'] } },
      orderBy: { createdAt: 'asc' },
      select: { bidExpertId: true, action: true },
    }).catch(() => [] as Array<{ bidExpertId: string; action: string }>);
    const lastSwapByBe = new Map<string, string>();
    for (const l of swapLogs) lastSwapByBe.set(l.bidExpertId, l.action);
    const swappedOutUserIds = experts.filter(e => lastSwapByBe.get(e.id) === 'SWAP_OUT').map(e => e.userId!).filter(Boolean);

    // 已婉拒/无法到场专家（2026-12-03 补抽功能）：单独数组下发——ws.experts 维持名册除名口径
    // （2026-10-27 用户裁定，:3007 各视图不受扰），仅 :3005 开标确认面板「专家确认情况」表
    // 以「无法到场」角色展示并作为补抽入口
    const departedExperts = await this.prisma.bidExpert.findMany({
      where: { projectId: id, invitationStatus: 'declined' },
      include: { user: { select: { company: true, department: { select: { name: true } }, expertProfile: { select: { title: true, employer: true } } } } },
      orderBy: { createdAt: 'asc' },
    });

    return {
      project,
      suppliers: supplierRows,
      experts,
      departedExperts,
      swappedOutUserIds,
      stats: {
        supplierTotal: suppliers.length,
        submitted: supplierRows.filter(s => s.submitted).length,
        withdrawn: supplierRows.filter(s => s.withdrawn).length,
        expertCount: experts.length,
        expertSignedIn: experts.filter(e => e.signedIn).length,
        // 开标就绪度信号：驱动 :3005 开标进度区块与 :3007「开标完成」判定
        decryptedCount: supplierRows.filter(s => s.decryptStatus === 'SUCCESS').length,
        confirmedCount: supplierRows.filter(s => s.confirmStatus === 'CONFIRMED').length,
        pendingDisputeCount: supplierRows.filter(s => s.confirmStatus === 'DISPUTED').length,
        openingRecordedCount: openingRecordCount,
        // 意向维度（2026-11-12）：已确认参与的供应商数（名册内合并行 + 意向-only 补行）
        intentConfirmed: supplierRows.filter((s) => s.intentConfirmedAt).length,
      },
    };
  }

  async createProject(dto: CreateBidProjectDto, operator?: { sub: string; role: string }) {
    // 2026-10-19 编号统一：有 PMI 宿主继承其业务编号（同公告/立项口径），否则三段式公司码
    const companyStamp = await this.operatorCompanyStamp(operator);
    const hostPmi = dto.projectManagementItemId
      ? await this.prisma.projectManagementItem.findUnique({
          where: { id: dto.projectManagementItemId },
          select: { projectCode: true },
        })
      : null;
    const projectCode = hostPmi?.projectCode
      ? await resolveHostedProjectCode(this.prisma, { pmiCode: hostPmi.projectCode })
      : await generateProjectCode(this.prisma, dto.procurementMethod, 'bidProject', { companyId: companyStamp.companyId });
    // A1（B.4.3.3/4）：分配国标编码——有 PMI 宿主复用其 18 位基码，否则自立
    const host = dto.projectManagementItemId
      ? await this.prisma.projectManagementItem.findUnique({ where: { id: dto.projectManagementItemId }, select: { gbProjectCode: true } })
      : null;
    // 赋码失败降级不阻塞建项，但必须可见（静默教训：0/18 全空曾被 .catch(()=>null) 掩盖——真因种子直载）
    const gbCodes = await this.gbCode.allocateProcureCode(host?.gbProjectCode ?? null).catch((e) => {
      this.logger.warn(`国标采购编码分配失败（建项降级为无码，须回填）: ${(e as Error).message}`);
      return null;
    });
    // 截标↔开标间隔（共享常量 BID_DEADLINE_BEFORE_OPENING_MS，2026-10-16 起 10 分钟）：双字段提供 → align 校验；缺 deadline → 按规则派生
    // （DTO 层 openTime/deadline 均为必填，此分支为服务层防御；缺 openTime 保持原行为不动）
    const openTime = new Date(dto.openTime);
    let deadline: Date;
    if (dto.deadline != null) {
      deadline = new Date(dto.deadline);
      assertOpeningDeadlineRelation({ openTime, deadline, mode: 'align' });
    } else {
      deadline = deriveDeadlineFromOpenTime(openTime);
    }
    const project = await this.prisma.bidProject.create({
      data: {
        name: dto.name,
        projectCode,
        ...(gbCodes ?? {}),
        procurementMethod: dto.procurementMethod,
        evaluationMethod: getEvaluationDefault(dto.procurementMethod).evaluationMethod,
        roundMode: dto.procurementMethod === '谈判采购' ? 'negotiation'
                  : dto.procurementMethod === '竞价采购' ? 'sealed_auction'
                  : null,
        openTime,
        deadline,
        riskNote: dto.riskNote,
        qualityRequirement: dto.qualityRequirement,
        // （2026-09-09 补录入口）：依法必招标式落库——B-004/B-009 发布闸门据此强制（缺省 false）
        legalMandatory: dto.legalMandatory === true,
        bondRequired: dto.bondRequired ?? false,
        bondAmount: dto.bondAmount,
        // 公司归属快照自创建人（BidCompanyScopeGuard：非_admin 内部角色仅本公司项目可见）
        ...companyStamp,
      },
    });

    // 若提供了 announcementId，自动关联公告的 relatedProjectCode
    if (dto.announcementId) {
      await this.prisma.announcement.update({
        where: { id: dto.announcementId },
        data: { relatedProjectCode: project.projectCode },
      });
    }

    // BID_PUBLISHED 通知已移除（2026-09-26 场内矩阵）：发布知会不进 bid_host，
    // 主持人在「开标确认」阶段才介入（届时收 BID_OPENING_CONFIRMED）。

    return project;
  }

  /**
   * 从公告发布联动创建 BidProject。
   * 调用方负责幂等检查（公告 relatedProjectCode 已关联则跳过）。
   */
  async createFromAnnouncement(
    announcement: { id: string; title: string; publishDate: Date | null },
    metadata: Record<string, any>,
    companyStamp: { companyId?: string | null; companyName?: string | null } = {},
    hostPmi?: { id: string; projectCode: string | null } | null,
  ) {
    const procurementMethod = metadata.method || '公开招标';
    // 2026-10-19 编号统一：公告直建继承宿主 PMI 业务编号（公告 relatedProjectCode 同码），
    // 无宿主（历史直发公告）按三段式公司码生成——不再产出两段式孤儿编号
    const projectCode = hostPmi?.projectCode
      ? await resolveHostedProjectCode(this.prisma, { pmiCode: hostPmi.projectCode })
      : await generateProjectCode(this.prisma, procurementMethod, 'bidProject', { companyId: companyStamp.companyId });
    // A1（B.4.3.3/4）：国标采购项目编码 + 标段编码（宿主 PMI 的 18 位码优先复用）
    const host = metadata.projectManagementItemId
      ? await this.prisma.projectManagementItem.findUnique({ where: { id: metadata.projectManagementItemId }, select: { gbProjectCode: true } })
      : null;
    const gbCodes = await this.gbCode.allocateProcureCode(host?.gbProjectCode).catch((e) => {
      this.logger.warn(`国标采购编码分配失败（公告直建降级为无码，须回填）: ${(e as Error).message}`);
      return null;
    });
    const parsedOpen = parseFlexibleDate(metadata.openTime);
    const openTime = parsedOpen ?? (announcement.publishDate || new Date());
    // 截标↔开标间隔（共享常量）：metadata.deadline 缺省 → 派生（替换原 +7 天兜底）；提供 → align 校验。
    // 开标时间「另行通知」等不可解析时（parsedOpen 为空），截标作为独立值落库，不做间隔相对校验——
    // 否则兜底 openTime 与未来截标冲突抛异常，公告已发布但 BidProject 静默缺失（2026-09-10 实测）。
    const parsedDeadline = parseFlexibleDate(metadata.deadline);
    let deadline: Date;
    if (parsedDeadline) {
      if (parsedOpen) {
        assertOpeningDeadlineRelation({ openTime: parsedOpen, deadline: parsedDeadline, mode: 'align' });
      }
      deadline = parsedDeadline;
    } else {
      deadline = deriveDeadlineFromOpenTime(openTime);
    }
    // 采购文件下载截止时间（= 公告截止时间），超时不可下载
    const downloadDeadline = parseFlexibleDate(metadata.downloadDeadline);

    const project = await this.prisma.bidProject.create({
      data: {
        // 项目名剥离公告标题的类型前缀（「直接采购公告 — X」→「X」）：供应商门户「采购项目」
        // 列表/详情只应展示项目名，前缀属公告展示语义
        name: stripAnnouncementTitlePrefix(announcement.title),
        projectCode,
        procurementMethod,
        evaluationMethod: getEvaluationDefault(procurementMethod).evaluationMethod,
        roundMode: procurementMethod === '谈判采购' ? 'negotiation'
                  : procurementMethod === '竞价采购' ? 'sealed_auction'
                  : null,
        openTime,
        deadline,
        downloadDeadline,
        riskNote: '（来自公告自动创建）',
        ...(gbCodes ?? {}),
        budget: budgetNumberOrNull(metadata.budget), // 文字预算直显不入 Float 列（2026-12-03）
        scope: metadata.scope || null,
        qualification: metadata.qualification || null,
        // A3（7.2.2.3）：直接采购理由随公告建项落库，供公告/详情公示
        directSourcingReason: metadata.directSourcingReason || null,
        contact: metadata.contact || null,
        // （2026-09-09 补录入口）：公告直建持久化依法必招标式（guard 直建路径读 metadata，
        // 建项后随列存储——后续再发布以项目列为准）
        legalMandatory: metadata.legalMandatory === true,
        stage: 'DOWNLOAD',
        // 公司归属：跟随公告（admin 代发时项目归公告所属公司，而非操作人）
        companyId: companyStamp.companyId ?? null,
        companyName: companyStamp.companyName ?? null,
      },
    });

    this.logger.log(
      `公告联动创建项目: ${project.projectCode} (announcementId=${announcement.id})`,
    );

    return project;
  }

  /**
   * 已发布公告再次编辑时，同步更新 BidProject 的可编辑字段。
   * 不改变 projectCode 和 stage。
   */
  async syncFromAnnouncement(
    projectId: string,
    announcement: { title: string },
    metadata: Record<string, any>,
  ) {
    const existing = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, projectCode: true },
    });
    if (!existing) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });

    // （走查⑤）：时间合理性校验——AI 智能填入/字段提取可能产出「发布时刻」这类无效
    // 开标时间并随公告 sync 覆盖 ensureBidProject 的合理兜底值（走查实测 openTime 回退当日
    // 16:24 且早于投递截止，供应商门户显示时间矛盾）。无效值一律忽略、保留项目原值。
    const parsedOpen = parseFlexibleDate(metadata.openTime);
    const parsedDeadline = parseFlexibleDate(metadata.deadline);
    const openTime = parsedOpen && parsedOpen.getTime() > Date.now()
      ? parsedOpen
      : undefined;
    // 截标↔开标间隔（共享常量）：覆盖方向不变（parsedDeadline < openTime 才覆盖 / 无有效 openTime 时
    // 沿用 metadata deadline），但覆盖值改为按 openTime 派生（间隔常量），杜绝公告元数据把非规则间隔写回。
    const deadline = parsedDeadline
      && (!openTime || parsedDeadline.getTime() < openTime.getTime())
      ? (openTime ? deriveDeadlineFromOpenTime(openTime) : parsedDeadline)
      : undefined;
    const downloadDeadline = parseFlexibleDate(metadata.downloadDeadline) ?? undefined;

    const updated = await this.prisma.bidProject.update({
      where: { id: projectId },
      data: {
        name: announcement.title,
        ...(metadata.method !== undefined && {
          procurementMethod: metadata.method,
          roundMode: metadata.method === '谈判采购' ? 'negotiation'
                    : metadata.method === '竞价采购' ? 'sealed_auction'
                    : null,
        }),
        ...(openTime && { openTime }),
        ...(deadline && { deadline }),
        ...(downloadDeadline !== undefined && { downloadDeadline }),
        ...(metadata.budget !== undefined && { budget: budgetNumberOrNull(metadata.budget) }), // 文字预算取数不成落 null（镜像公告现值，2026-12-03）
        ...(metadata.scope !== undefined && { scope: metadata.scope }),
        ...(metadata.qualification !== undefined && { qualification: metadata.qualification }),
        ...(metadata.directSourcingReason !== undefined && { directSourcingReason: metadata.directSourcingReason }),
        ...(metadata.contact !== undefined && { contact: metadata.contact }),
        // metadata 显式携带时同步（未提供不覆盖既有值）
        ...(metadata.legalMandatory !== undefined && { legalMandatory: metadata.legalMandatory === true }),
      },
    });

    this.logger.log(`公告同步更新项目: ${updated.projectCode} (projectId=${projectId})`);
    return updated;
  }

  async updateProject(id: string, dto: UpdateBidProjectDto, actorId?: string) {
    // stage 流转不走此接口：曾允许 PATCH stage 绕过专用端点的前置校验/副作用/审计
    // （OPENING→EVALUATING 不建 AI task 致分析死锁，且无监督/审计日志）。
    // 阶段变更须走 openSubmission/startOpening/startEvaluation/archiveAll 等专用端点。

    // （2026-09-09 补录入口）：依法必招标式——开标启动前可录可改，OPENING 起锁定。
    // 标志决定 B-004/B-009 发布闸门是否强制，开标后翻标志无法追溯已发布流程，只允许前进期录入。
    if (dto.legalMandatory !== undefined) {
      const stageRow = await this.prisma.bidProject.findUnique({ where: { id }, select: { stage: true } });
      if (stageRow && !['DOWNLOAD', 'SUBMIT'].includes(stageRow.stage)) {
        throw new ConflictException({
          error: `开标已启动（${stageRow.stage}），依法必招标式不可变更；如需更正请走数据修正流程`,
          code: 'LEGAL_FLAG_LOCKED',
        });
      }
    }

    // 阶段锁——①定标语义字段（采购方式/资质要求/保证金）自 OPENING 起锁定：改 procurementMethod
    // 会漂移法定家数门槛 getMinBidders 口径（评标中改「直接采购」使 3→1 事后合法化家数不足），
    // 更正须走更正公告；②ARCHIVED 不可逆终局，任何字段不可再改（开标文件包/归档包/签字包记录
    // 归档时值，事后 PATCH 污染历史证据）。DOWNLOAD/SUBMIT/ABORTED 可编辑（流标重启前修正是
    // 正当窗口——reopenFromAborted 复制进新轮）。
    // null 判定（2026-12-07 审查 Important-3 修正）：按 !== undefined 判「提供」——写侧 spread
    // 同口径（null 会落库清列值），若按 != null 判则 {qualification:null} 类全 null PATCH 绕过
    // 本阶段锁与旧轮闸却仍清历史值（ARCHIVED 不可变锁同洞一并堵上）。时间字段的「null 视同
    // 未提供」语义只归下方 align 校验块（不写时间、不读 prev），与本判无关。
    const providedAnyField = [
      'name', 'procurementMethod', 'openTime', 'deadline', 'riskNote', 'budget', 'scope',
      'qualification', 'contact', 'qualityRequirement', 'bondRequired', 'bondAmount',
      'sectionNo', 'sectionName', 'legalMandatory',
    ].some(k => (dto as Record<string, unknown>)[k] !== undefined);
    if (providedAnyField) {
      // 旧轮写闸（2026-12-07）：ABORTED 可编辑是「流标重启前修正」的正当窗口——仅指当前轮；
      // 再采（reproc）后旧轮行再 PATCH 即污染历史（新轮快照/台账已按旧轮终值落档）
      await assertBidProjectNotPastRound(this.prisma, id);
      const stageRow = await this.prisma.bidProject.findUnique({ where: { id }, select: { stage: true } });
      if (stageRow) {
        if (stageRow.stage === 'ARCHIVED') {
          throw new ConflictException({
            error: '项目已归档（不可逆终局），项目信息不可再修改；如需更正请走数据修正流程',
            code: 'PROJECT_ARCHIVED_IMMUTABLE',
          });
        }
        const stageLocked = ['procurementMethod', 'qualification', 'bondRequired', 'bondAmount']
          .some(k => (dto as Record<string, unknown>)[k] != null);
        if (stageLocked && (stageRow.stage === 'OPENING' || stageRow.stage === 'EVALUATING')) {
          throw new ConflictException({
            error: `开标已启动（${stageRow.stage}），采购方式/资格要求/保证金等定标语义字段已锁定；如需更正请按法定程序办理（更正公告）`,
            code: 'STAGE_FIELD_LOCKED',
          });
        }
      }
    }

    // 截标↔开标间隔（共享常量）统一 align 语义（2026-11-18 用户裁定：截标恒随最新开标时间重算——
    // 推翻 2026-11-10 frozen「截止已过仅推迟开标、截止不动」分档）：仅传 openTime → deadline 派生；
    // 仅传 deadline → openTime 派生；双传 → align 校验。非时间字段更新不读 prev、不走校验（零回归）。
    let openTime: Date | undefined;
    let deadline: Date | undefined;
    let prevTime: { openTime: Date; deadline: Date } | undefined;
    // null 值校验：@IsOptional 放行显式 null，若按 !== undefined 判定会把 new Date(null)=epoch
    // 当「提供」反推 1969；null 一律视同未提供（不写时间字段、不进校验）
    if (dto.openTime != null || dto.deadline != null) {
      const prev = await this.prisma.bidProject.findUnique({
        where: { id },
        select: { openTime: true, deadline: true, stage: true },
      });
      if (prev?.openTime && prev?.deadline) {
        prevTime = { openTime: prev.openTime, deadline: prev.deadline };
        const newOpen = dto.openTime != null ? new Date(dto.openTime) : undefined;
        const newDeadline = dto.deadline != null ? new Date(dto.deadline) : undefined;
        if (newOpen && newDeadline) {
          assertOpeningDeadlineRelation({ openTime: newOpen, deadline: newDeadline, mode: 'align' });
          openTime = newOpen;
          deadline = newDeadline;
        } else if (newOpen) {
          openTime = newOpen;
          deadline = deriveDeadlineFromOpenTime(newOpen);
        } else if (newDeadline) {
          openTime = deriveOpenTimeFromDeadline(newDeadline);
          deadline = newDeadline;
        }
      } else {
        // 项目不存在或时间字段缺失的历史行：保持原行为（仅写入所传字段，由 update 抛 P2025/落库）
        openTime = dto.openTime != null ? new Date(dto.openTime) : undefined;
        deadline = dto.deadline != null ? new Date(dto.deadline) : undefined;
      }
    }
    const updated = await this.prisma.bidProject.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.procurementMethod !== undefined && { procurementMethod: dto.procurementMethod }),
        ...(openTime !== undefined && { openTime }),
        ...(deadline !== undefined && { deadline }),
        ...(dto.riskNote !== undefined && { riskNote: dto.riskNote }),
        ...(dto.budget !== undefined && { budget: dto.budget }),
        ...(dto.scope !== undefined && { scope: dto.scope }),
        ...(dto.qualification !== undefined && { qualification: dto.qualification }),
        ...(dto.contact !== undefined && { contact: dto.contact }),
        ...(dto.qualityRequirement !== undefined && { qualityRequirement: dto.qualityRequirement }),
        ...(dto.bondRequired !== undefined && { bondRequired: dto.bondRequired }),
        ...(dto.bondAmount !== undefined && { bondAmount: dto.bondAmount }),
        ...(dto.legalMandatory !== undefined && { legalMandatory: dto.legalMandatory === true }),
        ...(dto.sectionNo !== undefined && { sectionNo: dto.sectionNo }),
        ...(dto.sectionName !== undefined && { sectionName: dto.sectionName }),
      },
    });

    // 截标/开标时间修改留痕（监督日志 + 审计日志，含前后值；fire-and-forget 不阻塞主流程）
    if (openTime !== undefined || deadline !== undefined) {
      const detail = {
        prev: prevTime ? { openTime: prevTime.openTime.toISOString(), deadline: prevTime.deadline.toISOString() } : null,
        next: { openTime: openTime?.toISOString() ?? null, deadline: deadline?.toISOString() ?? null },
      };
      this.prisma.bidSupervisionLog.create({
        data: {
          projectId: id,
          time: new Date(),
          role: actorId ? '采购人员' : '系统',
          target: '开标／投标截止时间调整',
          action: '项目时间调整',
          result: JSON.stringify(detail),
          riskFlag: '中',
        },
      }).catch(() => {});
      if (actorId) {
        this.prisma.auditLog.create({
          data: {
            userId: actorId,
            action: 'BID_PROJECT_TIME_UPDATED',
            resourceType: `BidProject:${id}`,
            details: detail,
          },
        }).catch(() => {});
      }
      // 开标时间一处修改全局统一（2026-11-10 用户裁定）：BidProject 侧改开标时间（延时开标等）
      // 回写 PMI bidOpeningTime（唯一权威），:3005 基本信息/时间轴/公告制作三端保持一致。
      // 中文格式入库且固定 +08 墙钟（parseFlexibleDate 恒按北京时间解析——禁组件构造，
      // 服务器 UTC 容器下 getHours 会偏 8h，见 beijing-wallclock 裁定）；PMI→bp 同步有
      // 同值守卫不回环；失败不阻断。
      if (openTime && prevTime && openTime.getTime() !== prevTime.openTime.getTime() && updated.projectManagementItemId) {
        const p = (x: number) => String(x).padStart(2, '0');
        const bj = new Date(openTime.getTime() + 8 * 3600_000);
        const cn = `${bj.getUTCFullYear()}年${bj.getUTCMonth() + 1}月${bj.getUTCDate()}日 ${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}`;
        this.prisma.projectManagementItem
          .update({ where: { id: updated.projectManagementItemId }, data: { bidOpeningTime: cn } })
          .then(() => {
            this.logger.log(`开标时间回写 PMI：BidProject ${id} → PMI ${updated.projectManagementItemId}（${cn}）`);
          })
          .catch((e: Error) => {
            this.logger.warn(`开标时间回写 PMI 失败（不阻断）: ${e.message}`);
          });
      }
    }
    return updated;
  }

  listSuppliers(projectId: string) {
    return this.prisma.bidSupplier.findMany({ where: { projectId } });
  }

  startOpening(projectId: string, dto?: StartOpeningDto, userId?: string) {
    return this.startOpeningInternal(projectId, dto, userId);
  }

  /** #114（2026-11-17 用户裁定）：开标文件包 zip 人工通道——JSON 本体（机器通道不变，:3005
   *  fetch 直接消费）+ 校验指纹.txt 打包 attachment 落盘；镜像 #115 evidence-zip 模式
   *  （人只触达文件，不再新标签页直开 JSON 乱码页）。 */
  async buildOpeningHandoverZip(projectId: string): Promise<{ buffer: Buffer; fileName: string }> {
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { projectCode: true } });
    if (!project) throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });
    const session = await this.prisma.bidOpeningSession.findUnique({ where: { projectId } });
    if (!session?.handoverAssetId) throw new NotFoundException({ error: '开标文件包尚未生成', code: 'HANDOVER_NOT_GENERATED' });
    const asset = await this.prisma.fileAsset.findUnique({ where: { id: session.handoverAssetId } });
    if (!asset) throw new NotFoundException({ error: '开标文件包资产不存在', code: 'NOT_FOUND' });
    const jsonBuf = await this.storage.download(asset.key); // 已注入 StorageService（与 buildEvidenceZip 同轨，勿裸用 minioClient）
    const zip = new JSZip();
    zip.file((asset.originalName || `开标文件包-${project.projectCode}.json`).replace(/[/\\]/g, '_'), jsonBuf); // originalName 入库自由文本——剥路径分隔符（CR-06 同 #115）
    zip.file('校验指纹.txt', [
      `开标文件包 SHA-256：${asset.sha256 ?? '（未记录）'}`,
      `生成时间：${(session.handoverAt ?? asset.createdAt).toISOString()}`,
      '说明：本 zip 为人工交付通道；同内容 JSON 由采购管理工作台机器通道直接消费，二者指纹一致。',
    ].join('\n'));
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    return { buffer, fileName: `开标文件包-${project.projectCode}.zip` };
  }

  /**
   * 完成开标·资料移交（幂等，不改 stage）。
   * 开标执行端 :3007 在开标完成后调用：生成开标文件包（JSON + sha256）存 MinIO，
   * FileAsset 引用挂到 BidOpeningSession，WS 广播 opening:completed，
   * 并向 leader/staff 发站内信（深链直达 :3005 开标确认面板）。
   * 非闸门：:3005 启动评标不依赖本动作（H4 口径独立满足即可）。
   */
  async completeOpening(id: string, actorId?: string, opts?: { auto?: boolean; trigger?: string }) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: { id: true, projectCode: true, name: true, stage: true, procurementMethod: true, openTime: true, deadline: true, projectManagementItemId: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'OPENING') {
      throw new ConflictException({
        error: `当前阶段 ${project.stage}，仅开标阶段可完成开标移交`,
        code: 'OPENING_STAGE_REQUIRED',
      });
    }
    const existing = await this.prisma.bidOpeningSession.findUnique({ where: { projectId: id } });
    if (!existing) {
      throw new ConflictException({ error: '开标会话尚未组建', code: 'SESSION_NOT_FOUND' });
    }
    // 幂等：已移交直接返回既有产物
    if (existing.status === '开标完成') {
      return {
        status: existing.status,
        handoverAt: existing.handoverAt,
        handoverAssetId: existing.handoverAssetId,
        downloadUrl: existing.handoverAssetId ? `/api/upload/files/${existing.handoverAssetId}` : null,
      };
    }
    await this.assertOpeningDone(id, project.procurementMethod);

    // 异议超时检查（告警 + 可选自动裁决；不阻塞移交）
    await this.checkDisputeTimeout(id);

    // 文件包与上传放在事务之前：MinIO 失败 → 零数据库副作用，可安全重试
    const pkg = await this.buildHandoverPackage(project, existing);
    const buffer = Buffer.from(JSON.stringify(pkg, null, 2), 'utf8');
    const objectKey = `bid-opening-handover/${id}.json`;
    await this.storage.upload(objectKey, buffer, 'application/json');
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

    const session = await this.prisma.$transaction(async (tx) => {
      await lockAndReassertStage(tx, id, 'OPENING'); // 行锁复查：防并发归档/流标偷跑
      // TOCTOU 收窄：事务内复查 opening-done（防 check → tx 间隙异议插入）
      // assertOpeningDone 内部用 this.prisma（非 tx），在高隔离级别下读到的可能是事务前快照，
      // 故在此用 tx 内联同样的 notReady 判定。FOR UPDATE 锁住 BidProject 行不锁 BidSupplier 行，
      // 异议可并发修改 confirmStatus，须 tx 内重读。
      const txSuppliers = await tx.bidSupplier.findMany({
        where: { projectId: id, submitStatus: { not: '已撤回' } },
        select: { supplierName: true, supplierId: true, submitStatus: true, decryptStatus: true, confirmStatus: true },
      });
      // 事务内复查同口径排除未投递家（与 getOpeningNotReady 一致，防 check→tx 间隙口径分叉）
      const txSubMap = await this.loadSubmissionStatusMap(tx, id);
      const txNotReady = txSuppliers.filter(s => BidService.isSubmittedRow(s, txSubMap) && BidService.openingRowNotReady(s));
      if (txNotReady.length > 0) {
        throw new ConflictException({
          error: `事务内复查：开标尚未完成，${txNotReady.map(s => s.supplierName).join('、')} 未到终局态`,
          code: 'OPENING_NOT_DONE_TX',
        });
      }
      const fresh = await tx.bidOpeningSession.findUnique({ where: { projectId: id } });
      if (fresh?.status === '开标完成') return fresh; // 并发幂等：后提交方走既有产物
      const now = new Date();
      // upsert 而非裸 create——MinIO 上传在事务前且 payload 含 generatedAt，
      // 亚秒级并发下第二笔先覆盖 MinIO 再早退，若 DB 仍 create 会撞 key @unique（P2002）；
      // upsert 的 update 段同步刷新 size/sha256，DB 指纹不与 MinIO 内容分叉（N3/同款）
      const asset = await tx.fileAsset.upsert({
        where: { key: objectKey },
        create: {
          key: objectKey,
          originalName: `开标文件包-${project.projectCode}.json`,
          mimeType: 'application/json',
          size: buffer.length,
          sha256,
          category: 'bid_opening_handover',
          uploaderId: actorId ?? null,
        },
        update: { size: buffer.length, sha256, uploaderId: actorId ?? null },
      });
      const updated = await tx.bidOpeningSession.update({
        where: { projectId: id },
        data: { status: '开标完成', handoverAt: now, handoverAssetId: asset.id },
      });
      await tx.bidSupervisionLog.create({
        data: { projectId: id, time: now, role: existing.host, target: project.name, action: '完成开标·资料移交', result: `${opts?.auto ? `[自动固化·${opts.trigger ?? '终局'}] ` : ''}开标文件包已生成并移交采购管理工作台`, riskFlag: '无' },
      });
      if (actorId) {
        let integrityStamp: { ts: string; sig: string } | null = null;
        try {
          integrityStamp = createIntegrityStamp(actorId, 'COMPLETE_OPENING', id);
        } catch { /* 签名失败不阻塞开标移交 */ }
        await tx.auditLog.create({ data: { userId: actorId, action: 'BID_OPENING_HANDOVER', resourceType: `BidProject:${id}`, details: { assetId: asset.id, sha256, integrityStamp } } });
      }
      return updated;
    });

    // 事务后通知（失败不阻塞，同 abort 通知模式）
    this.gateway?.notifyOpeningCompleted(id, {
      handoverAt: (session.handoverAt ?? new Date()).toISOString(),
      handoverAssetId: session.handoverAssetId ?? '',
    });
    this.gateway?.notifySupervisionLog(id, { role: existing.host, action: '完成开标·资料移交', target: project.name, result: `${opts?.auto ? `[自动固化·${opts.trigger ?? '终局'}] ` : ''}开标文件包已生成并移交采购管理工作台`, riskFlag: '无' });
    // 2026-10-09 串号修复：只发项目创建人（原按 leader/staff 全平台广播，串到建设/投资公司账号；
    // 且 /projects 个人隔离，非创建人打不开链接）。解析失败不发送（用户裁定）。
    try {
      const creatorId = await resolveProjectCreatorId(this.prisma, project.projectManagementItemId);
      if (creatorId) {
        // 文案/链接走 shared 注册表模板（notification-registry）
        const tpl = renderNotificationPayload('BID_OPENING_HANDED_OVER', {
          projectName: project.name,
          auto: opts?.auto ? 1 : 0,
          trigger: opts?.trigger,
          projectManagementItemId: project.projectManagementItemId ?? undefined,
        })!;
        await this.notificationService.sendToUser(creatorId, ['in_app'], { type: 'BID_OPENING_HANDED_OVER', ...tpl });
      }
    } catch (e) {
      // 吞错但留痕——「创建人没收到移交通知」排障线索
      this.logger.warn(`开标移交通知发送失败 project=${id}: ${String(e)}`);
    }

    return {
      status: '开标完成',
      handoverAt: session.handoverAt,
      handoverAssetId: session.handoverAssetId,
      downloadUrl: `/api/upload/files/${session.handoverAssetId}`,
    };
  }

  /** 终局即固化（A）：全部供应商到终局态后自动生成开标文件包并移交 :3005。
   *  幂等、内部吞错仅告警——绝不阻塞触发它的业务路径；startEvaluation 另有兜底（B），
   *  3007 手动按钮保留为幂等补触。触发点：供应商确认唱标 / 供应商解密终局 / 主持端解密归因·裁决·接受 / 启动评标兜底。 */
  async autoHandoverIfDone(projectId: string, trigger: string, knownProject?: { stage: string; procurementMethod?: string | null }): Promise<void> {
    try {
      // knownProject：调用方已查得的项目行（如 startEvaluation 自身的前置读）——复用可少一次查询，
      // 也避免吞掉测试/上游精心排队的 findUnique mock 序列
      const [session, project] = await Promise.all([
        this.prisma.bidOpeningSession.findUnique({ where: { projectId }, select: { status: true } }),
        knownProject
          ? Promise.resolve(knownProject)
          : this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true, procurementMethod: true } }),
      ]);
      if (!session || session.status === '开标完成' || project?.stage !== 'OPENING') return;
      if ((await this.getOpeningNotReady(projectId, project?.procurementMethod)).length > 0) return;
      await this.completeOpening(projectId, undefined, { auto: true, trigger });
      this.logger.log(`开标文件包已自动固化移交（trigger=${trigger}）`);
    } catch (e: any) {
      this.logger.warn(`开标文件包自动固化失败（trigger=${trigger}，不阻塞业务）：${e?.message}`);
    }
  }

  /** 开标文件包：开标环节全部资料（会话/供应商/开标记录/监督日志）+ 内容指纹。 */
  private async buildHandoverPackage(
    project: { id: string; projectCode: string; name: string; procurementMethod: string; openTime: Date; deadline: Date; stage: string },
    session: { host: string; supervisor: string | null; decryptWindowStart: Date; decryptWindowEnd: Date; status: string },
  ) {
    // H9: 查询项目 roundMode，多轮项目包含报价历史；同时取 openingFieldConfig 随移交包存证
    const projectDetail = await this.prisma.bidProject.findUnique({
      where: { id: project.id },
      select: { roundMode: true, openingFieldConfig: true },
    });

    const [suppliers, submissions, records, logs, bidRounds, hallMessagesRaw] = await Promise.all([
      this.prisma.bidSupplier.findMany({
        where: { projectId: project.id },
        // §5.5：dangerAttribution 归因写入开标文件包（法定留痕）；A-111：decryptedAt 解密成功时间入包
        select: { id: true, supplierId: true, supplierName: true, receiptNo: true, encryptStatus: true, decryptStatus: true, confirmStatus: true, submitStatus: true, dangerAttribution: true, decryptedAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      // §5.5b：dual-v2 解密明文资产指纹入包（decryptedAssets → FileAsset.sha256）
      this.prisma.supplierBidSubmission.findMany({
        where: { projectId: project.id },
        select: { supplierId: true, envelopeVersion: true, decryptedAssets: true, status: true, submittedAt: true },
      }),
      this.prisma.bidOpeningRecord.findMany({
        where: { projectId: project.id },
        // A-114（SHOULD-FIX-1）：开标文件包为带 SHA-256 指纹的证据件——确认电子签名两列与附加唱标项完整入包（spec §一.4），
        // 不做 getProject/listOpeningRecords 式剥壳（主持端视图才剥摘要）。
        select: { bidSupplierId: true, supplierName: true, amount: true, amountUnit: true, period: true, qualityTarget: true, bondStatus: true, confirmStatus: true, confirmSignature: true, confirmSignedAt: true, customFields: true, objectionReason: true, handleResult: true },
      }),
      this.prisma.bidSupervisionLog.findMany({
        where: { projectId: project.id },
        select: { time: true, role: true, action: true, target: true, result: true, riskFlag: true },
        orderBy: { time: 'asc' },
      }),
      // H9: 多轮报价历史
      projectDetail?.roundMode ? this.prisma.bidRound.findMany({
        where: { projectId: project.id },
        include: { quotes: { select: { bidSupplierId: true, quotePrice: true, submittedAt: true, status: true } } },
        orderBy: { roundNo: 'asc' },
      }) : Promise.resolve([]),
      // P2-2（2026-09-22 用户裁定）：会场交流全量入包（公聊+私聊）——还原开标现场互动
      this.prisma.openingHallMessage.findMany({
        where: { projectId: project.id },
        orderBy: { createdAt: 'asc' },
        select: { roomType: true, supplierId: true, senderName: true, senderRole: true, type: true, content: true, fileAssetId: true, createdAt: true },
      }),
    ]);
    // 防御：jest mock 缺省（undefined）不炸——回退空列表（opening-amount-unit.util 同款）
    const hallMessages = Array.isArray(hallMessagesRaw) ? hallMessagesRaw : [];
    const active = suppliers.filter(s => s.submitStatus !== '已撤回');

    // §5.5b（Task 18）：dual-v2 解密明文资产指纹——submission.decryptedAssets 为 {role: assetId}，
    // 取各 FileAsset.sha256 输出角色→sha256 映射；未解密/旧轨家为 null。
    const submissionBySupplierId = new Map(submissions.map((s: any) => [s.supplierId, s]));

    // 唱标金额单位：dual-v2 投递以万元入库——文件包证据金额自含单位（纸面/下载件不再裸数字）
    const amountUnitByBsId = new Map(
      suppliers.map((s: any) => [
        s.id as string,
        submissionBySupplierId.get(s.supplierId)?.envelopeVersion === 'dual-v2' ? DUAL_V2_AMOUNT_UNIT : null,
      ]),
    );
    const recordsWithUnit = records.map((r: any) => {
      // 单位戳优先（amountUnit 列），回退轨道推导
      const unit = r.amountUnit ?? ((r.bidSupplierId ? amountUnitByBsId.get(r.bidSupplierId) : null) ?? null);
      return { ...r, amount: formatAmountWithUnit(r.amount, unit), amountUnit: unit };
    });
    const decryptedAssetIds = Array.from(new Set(
      submissions
        // I4（评审）：双信封双轨（v2|v3 解密上传同写 decryptedAssets）
        .filter((s: any) => (s.envelopeVersion === 'dual-v2' || s.envelopeVersion === 'dual-v3') && s.decryptedAssets && typeof s.decryptedAssets === 'object')
        .flatMap((s: any) =>
          Object.values(s.decryptedAssets as Record<string, unknown>).filter((v): v is string => typeof v === 'string'),
        ),
    ));
    const shaByAssetId = decryptedAssetIds.length > 0
      ? new Map((await this.prisma.fileAsset.findMany({
          where: { id: { in: decryptedAssetIds } },
          select: { id: true, sha256: true },
        })).map((a: { id: string; sha256: string }) => [a.id, a.sha256]))
      : new Map<string, string>();
    const suppliersWithFingerprints = suppliers.map((s: any) => {
      const submission = submissionBySupplierId.get(s.supplierId);
      const decryptedAssets = (submission && (submission.envelopeVersion === 'dual-v2' || submission.envelopeVersion === 'dual-v3')
        && submission.decryptedAssets && typeof submission.decryptedAssets === 'object')
        ? submission.decryptedAssets as Record<string, unknown>
        : null;
      const byRole: Record<string, string | null> = {};
      if (decryptedAssets) {
        for (const [role, assetId] of Object.entries(decryptedAssets)) {
          byRole[role] = typeof assetId === 'string' ? (shaByAssetId.get(assetId) ?? null) : null;
        }
      }
      return {
        ...s,
        decryptedFileSha256: decryptedAssets ? byRole : null,
        // A-100：排序用临时字段（submitted/withdrawn/submission）——排序后剥离，不入文件包输出
        submitted: submission?.status === 'submitted',
        withdrawn: submission?.status === 'withdrawn',
        submission: submission ? { submittedAt: submission.submittedAt } : null,
      };
    });
    // A-100：开标文件包供应商行同 getWorkspace 口径按接收时间排序（已递交升序→未投名册序→已撤回殿后）
    const orderedSuppliers = sortSupplierRowsBySubmission(suppliersWithFingerprints)
      .map(({ submitted: _submitted, withdrawn: _withdrawn, submission: _submission, ...rest }) => rest);

    // P2-2：会场交流私聊房间 supplierId（Supplier.id 域）→ 公司名
    const supplierNameBySupplierId = new Map(suppliers.map((s: any) => [s.supplierId as string, s.supplierName as string]));

    const summary = {
      supplierTotal: suppliers.length,
      active: active.length,
      decrypted: active.filter(s => s.decryptStatus === 'SUCCESS').length,
      decryptFailed: active.filter(s => s.decryptStatus === 'DANGER').length,
      recorded: records.length,
      confirmed: active.filter(s => s.confirmStatus === 'CONFIRMED').length,
      disputed: active.filter(s => s.confirmStatus === 'DISPUTED').length,
      withdrawn: suppliers.length - active.length,
    };
    const body = {
      packageType: 'BID_OPENING_HANDOVER',
      packageVersion: 2, // 2026-09-22：+hallMessages（会场交流全量，公聊+私聊）
      generatedAt: new Date().toISOString(),
      project: {
        id: project.id, projectCode: project.projectCode, name: project.name,
        procurementMethod: project.procurementMethod,
        openTime: project.openTime.toISOString(), deadline: project.deadline.toISOString(),
        stage: project.stage,
      },
      session: {
        host: session.host, supervisor: session.supervisor,
        decryptWindowStart: session.decryptWindowStart.toISOString(),
        decryptWindowEnd: session.decryptWindowEnd.toISOString(),
      },
      suppliers: orderedSuppliers,
      openingFieldConfig: resolveOpeningFieldConfig(projectDetail),
      openingRecords: recordsWithUnit,
      supervisionLogs: logs,
      bidRounds: bidRounds.length > 0 ? bidRounds.map(r => ({
        roundNo: r.roundNo, roundType: r.roundType, status: r.status,
        deadline: r.deadline?.toISOString() ?? null,
        quotes: r.quotes,
      })) : undefined,
      // P2-2（2026-09-22 用户裁定）：会场交流全量入包（公聊+私聊）——还原开标现场互动。
      // senderName 为发送时快照；PRIVATE 的 supplierId 解析为公司名（存证不依赖日后改名）。
      hallMessages: hallMessages.length > 0 ? hallMessages.map(m => ({
        room: m.roomType,
        supplierName: m.supplierId ? supplierNameBySupplierId.get(m.supplierId) ?? null : null,
        senderName: m.senderName, senderRole: m.senderRole, type: m.type, content: m.content,
        fileAssetId: m.fileAssetId, createdAt: m.createdAt.toISOString(),
      })) : undefined,
      summary,
    };
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
    return { ...body, fingerprint };
  }

  async openSubmission(id: string, actorId?: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: { stage: true, name: true, projectCode: true, projectManagementItemId: true, procurementMethod: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    assertBidStageTransition(project.stage, 'SUBMIT');

    // G3: 开放投递前必须已发布招标公示（供应商经 relatedProjectCode 获取招标文件）。
    // 公告存业务编号（ZJ-xxx）、项目内部是 BID-时间戳——两个编号都试，否则闸门恒误拒。
    const notice = await this.prisma.announcement.findFirst({
      where: { relatedProjectCode: { in: await this.resolveAnnouncementCodes(project) }, type: 'BID_NOTICE', status: 'PUBLISHED' },
      select: { id: true },
    });
    if (!notice) {
      throw new ConflictException({
        error: `尚未发布采购公告，供应商无法获取${tenderDocumentLabel(project.procurementMethod)}，请先在信息发布中心发布公告`,
        code: 'BID_NOTICE_REQUIRED',
      });
    }

    // W3/B-006：邀请类采购（邀请招标/谈判）须 ≥3 家已接受邀请方可开放投递
    if (['邀请招标', '谈判采购'].includes(project.procurementMethod)) {
      const accepted = await this.prisma.invitationRsvp.count({
        where: { projectId: id, status: 'ACCEPTED' },
      });
      assertMinAcceptedInvitees({ procurementMethod: project.procurementMethod, acceptedCount: accepted });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await lockAndReassertStage(tx, id, 'SUBMIT'); // C1: 事务内行锁后复查阶段
      const result = await tx.bidProject.update({
        where: { id },
        data: { stage: 'SUBMIT' },
      });

      await tx.bidSupervisionLog.create({
        data: { projectId: id, time: new Date(), role: '系统', target: project.name, action: `开放投递 (${project.stage}→SUBMIT)`, result: '阶段变更成功', riskFlag: '无' },
      });
      if (actorId) await tx.auditLog.create({ data: { userId: actorId, action: 'BID_STAGE_CHANGE', resourceType: `BidProject:${id}`, details: { from: project.stage, to: 'SUBMIT', stage: 'SUBMIT' } } });

      return result;
    });

    // Defer WebSocket notifications until after transaction commits
    this.gateway?.notifyStageChange(id, 'DOWNLOAD', 'SUBMIT', 'host');
    this.gateway?.notifySubmissionOpened(id);
    this.gateway?.notifySupervisionLog(id, { role: '系统', action: `开放投递 (${project.stage}→SUBMIT)`, target: project.name, result: '阶段变更成功', riskFlag: '无' });

    return updated;
  }

  /**
   * 流标：将项目标记为 ABORTED。
   * 允许从 SUBMIT 或 OPENING 阶段流转（开标确认后发现供应商不足）。
   * 直接委托（SINGLE_SOURCE）阈值 1，其余阈值 3。
   * 本接口不限流标时间（归档后除外）——:3005 按钮上的时间提示只是前端口径，与本接口无关。
   */
  /** 留痕用操作人姓名快照：displayName 优先、username 兜底；查无/未传返回 null（省略字段而非嵌 id） */
  private async resolveActorLabel(actorId?: string): Promise<string | null> {
    if (!actorId) return null;
    const u = await this.prisma.user.findUnique({
      where: { id: actorId },
      select: { displayName: true, username: true },
    });
    return u ? (u.displayName?.trim() || u.username) : null;
  }

  async abortBidProject(id: string, actorId?: string, reason?: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: { id: true, name: true, stage: true, procurementMethod: true, assignedHostUserId: true, projectManagementItemId: true, _count: { select: { suppliers: true } } },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });

    assertBidStageTransition(project.stage, 'ABORTED');

    // N4c：已生成官方评标结果仍可流标（定标前发现重大问题的合法出口），但必须书面理由并高风险留痕
    const resultCount = await this.prisma.bidEvaluationResult.count({ where: { projectId: id } });
    if (resultCount > 0 && !reason?.trim()) {
      throw new BadRequestException({ error: '本项目已生成官方评标结果，流标须填写书面理由（结果将作废并留痕）', code: 'ABORT_REASON_REQUIRED' });
    }

    // #16 流标业务留痕：riskNote 记录采购方式 + 投标供应商数 + 时间 + 操作人
    // （请求级留痕含操作人 userId 由全局 OperationLogInterceptor 自动记录）
    // 2026-10-27 串码修复：操作人此前嵌裸 userId（cuid），:3005 流标提示条直接显示
    // 24 位串码——改为姓名快照（displayName 优先）；时间戳同步改本地可读格式不再裸 ISO
    const supplierCount = project._count.suppliers;
    const actorLabel = await this.resolveActorLabel(actorId);
    const abortAt = formatNoteTime(new Date());
    const reasonPart = reason ? `，原因：${reason}` : '';
    const riskNote = `流标（${project.procurementMethod}，投标人 ${supplierCount} 家，${abortAt}${actorLabel ? `，操作人 ${actorLabel}` : ''}${reasonPart}）`;

    const updated = await this.prisma.$transaction(async (tx) => {
      await lockAndReassertStage(tx, id, 'ABORTED');
      const result = await tx.bidProject.update({
        where: { id },
        data: { stage: 'ABORTED', riskNote, abortedAt: new Date() },
        select: { id: true, stage: true },
      });
      // N6（2026-11-20b 复核轮）：强制关闭全部未关报价轮——流标后 open 轮次残留会让
      // 供应商侧报价入口看似仍可用（submitQuote 另有阶段闸兜底，此处收敛数据面）。
      const closedRounds = await tx.bidRound.updateMany({
        where: { projectId: id, status: { not: 'closed' } },
        data: { status: 'closed' },
      });
      await tx.bidSupervisionLog.create({
        data: { projectId: id, time: new Date(), role: '系统', target: project.name,
          action: '流标', result: `${riskNote}${resultCount > 0 ? '；注意：已存在官方评标结果，随流标作废' : ''}${closedRounds.count > 0 ? `；已强制关闭 ${closedRounds.count} 个未结束报价轮次` : ''}`, riskFlag: '高风险' },
      });
      return result;
    });

    // 通知该项目指派的主持人流标（2026-10-09 串号修复：原按 bid_host 全平台广播；
    // 开标前流标未指派主持人时无收件人，不发送——不回退广播。主持人停用同不发送）
    try {
      const hostId = await resolveActiveUserId(this.prisma, project.assignedHostUserId);
      if (hostId) {
        await this.notificationService.sendToUser(hostId, ['in_app'], {
          type: 'BID_ABORTED',
          title: `项目${project.name}已流标`,
          content: `采购方式：${project.procurementMethod}，投标人 ${supplierCount} 家`,
          link: `/bid/project/${id}`, // :3007 工作区直达（原 /bid?id= 落任务板不定位）
        });
      }
    } catch { /* 通知失败不阻塞流标 */ }

    // 通知已分配的评审专家（N9：仅已确认正选——候补/已婉拒/未确认不再收流标通知）
    try {
      const experts = await this.prisma.bidExpert.findMany({
        where: { projectId: id, expertRole: '正选', invitationStatus: 'confirmed' },
        select: { userId: true, expertName: true },
      });
      for (const e of experts) {
        if (!e.userId) continue;
        await this.notificationService.sendToUser(e.userId, ['in_app'], {
          type: 'BID_ABORTED',
          title: `项目${project.name}已流标`,
          content: '您被指派的评标项目已流标，无需继续评审。',
          link: '/',
        }).catch(() => {});
      }
    } catch { /* 通知失败不阻塞流标 */ }

    // F18：补审计——流标是高风险动作，旧实现仅监督日志、零 AuditLog
    //（对照阶段变更/裁决/延期均有审计；try/catch 兜底，审计失败不阻断流标结果）
    if (actorId) {
      try {
        await this.prisma.auditLog.create({
          data: { userId: actorId, action: 'BID_PROJECT_ABORT', resourceType: `BidProject:${id}`, details: { reason: riskNote ?? null, hadResults: resultCount > 0, fromStage: project.stage } },
        });
      } catch { /* 审计失败不阻断 */ }
    }

    // 流标=开标移交待办办结（即时消解，sweep 兜底存量）
    this.resolveHandoverTodo(project.projectManagementItemId);

    return updated;
  }

  /**
   * 从流标项目创建新采购项目（重新招标）。
   * 复制基础信息（名称/采购方式/预算/范围/资质等），重置阶段为 DOWNLOAD，递增轮次。
   * 原项目 riskNote 追加重启记录。
   */
  async reopenFromAborted(id: string, actorId?: string) {
    const original = await this.prisma.bidProject.findUnique({
      where: { id },
      select: {
        stage: true, name: true, projectCode: true, procurementMethod: true, budget: true,
        scope: true, qualification: true, contact: true, qualityRequirement: true,
        bondRequired: true, bondAmount: true, riskNote: true, round: true,
        projectManagementItemId: true, openTime: true, deadline: true, downloadDeadline: true,
        companyId: true, companyName: true,
      },
    });
    if (!original) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    // 旧轮写闸（2026-12-07 审查 Important-1）：此端点是 reproc 统一流（2026-10-23）前的旧重启
    // 路径、无前端调用方，但端点存活——旧轮 ABORTED 行穿「仅流标可重启」闸后会：建 round+1
    // 重复 BP 与 reproc 本轮撞轮、快照+清空 PMI 当前轮活字段（bidOpeningTime 等五列）、
    // 旧轮行写 riskNote。跨轮爆破半径最大，必须拦。
    await assertBidProjectNotPastRound(this.prisma, id);
    if (original.stage !== 'ABORTED') {
      throw new BadRequestException({ error: '仅流标项目可重启', code: 'PROJECT_NOT_ABORTED' });
    }

    // N5：原时间已随流标过期——重启项目给「截标 +3 天、开标 = 截标 +24h」兜底窗口，并在留痕中提示重新设定
    const fallbackDeadline = new Date(Date.now() + 3 * 24 * 3600 * 1000);
    const fallbackOpenTime = deriveOpenTimeFromDeadline(fallbackDeadline);
    // 2026-10-19 编号统一：重招继承宿主 PMI 业务编号（原项目持有基础码 → 新轮次 -Rn 后缀）；
    // 无 PMI 宿主按三段式公司码生成
    const reopenPmi = original.projectManagementItemId
      ? await this.prisma.projectManagementItem.findUnique({
          where: { id: original.projectManagementItemId },
          select: { projectCode: true, gbProjectCode: true },
        })
      : null;
    const newCode = reopenPmi?.projectCode
      ? await resolveHostedProjectCode(this.prisma, { pmiCode: reopenPmi.projectCode, preferredRound: (original.round ?? 1) + 1 })
      : await generateProjectCode(this.prisma, original.procurementMethod, 'bidProject', { companyId: original.companyId });
    // A1（B.4.3.3/4）国标采购编码（2026-10-20 缺码事故补齐：重启路径与 createProject 同口径——
    // 宿主 PMI 18 位基码复用；分配失败降级不阻塞重启，发布闸自愈兜底）
    const gbCodes = await this.gbCode.allocateProcureCode(reopenPmi?.gbProjectCode ?? null).catch((e) => {
      this.logger.warn(`国标采购编码分配失败（流标重启降级为无码，须回填）: ${(e as Error).message}`);
      return null;
    });
    const now = new Date();
    // 重启留痕操作人姓名快照（2026-10-27 串码修复：绝不嵌裸 userId/裸 ISO）
    const restartActorLabel = await this.resolveActorLabel(actorId);
    const newProject = await this.prisma.bidProject.create({
      data: {
        name: original.name,
        projectCode: newCode,
        ...(gbCodes ?? {}),
        procurementMethod: original.procurementMethod,
        openTime: fallbackOpenTime,
        deadline: fallbackDeadline,
        downloadDeadline: null,
        budget: original.budget,
        scope: original.scope,
        qualification: original.qualification,
        contact: original.contact,
        qualityRequirement: original.qualityRequirement,
        bondRequired: original.bondRequired,
        bondAmount: original.bondAmount,
        round: (original.round ?? 1) + 1,
        projectManagementItemId: original.projectManagementItemId,
        // 公司归属随原项目承继（重启不改变归属主体）
        companyId: original.companyId ?? null,
        companyName: original.companyName ?? null,
        stage: 'DOWNLOAD',
        riskNote: `（从流标项目 ${original.name} 重启，原项目编号 ${original.projectCode ?? id}，操作时间 ${formatNoteTime(now)}${restartActorLabel ? `，操作人 ${restartActorLabel}` : ''}；重启默认时间 投标截止 ${formatNoteTime(fallbackDeadline)} / 开标 ${formatNoteTime(fallbackOpenTime)}（请在项目编辑中重新设定））`,
      },
    });

    // 原项目 riskNote 追加重启记录
    await this.prisma.bidProject.update({
      where: { id },
      data: { riskNote: `${original.riskNote || ''}｜已于 ${formatNoteTime(now)} 由 ${(await this.resolveActorLabel(actorId)) ?? '系统'} 重启为新项目 ${newCode}` },
    });

    // 2026-10-28 二轮隔离（与 PMI reproc 同口径）：旧轮 PMI 层开标时间快照到旧轮项目行，
    // PMI 字段清空——新轮基本信息不带旧轮时间（历史轮展示改读快照列）。
    // 2026-10-30 类型闸修复（与 reproc 同源）：PMI 列是自由文本（String?），快照列是
    // DateTime?——直赋字符串必炸 PrismaClientValidationError。parseFlexibleDate 尽力解析。
    // 「文件获取时间」快照停写（2026-11-20 用户裁定字段退役；清空保留作存量治理）。
    if (original.projectManagementItemId) {
      const host = await this.prisma.projectManagementItem.findUnique({
        where: { id: original.projectManagementItemId },
        select: { bidOpeningTime: true },
      });
      if (host?.bidOpeningTime) {
        await this.prisma.bidProject.update({
          where: { id },
          data: {
            roundOpeningTime: parseFlexibleDate(host.bidOpeningTime),
          },
        });
        await this.prisma.projectManagementItem.update({
          where: { id: original.projectManagementItemId },
          data: {
            bidOpeningTime: null,
            documentAcquireTime: null,
            // 2026-10-30 用户裁定补齐（与 reproc 同口径）：轮次作用域三字段一并清空
            projectOverview: null,
            expertInfo: null,
            invitedSuppliers: null,
          },
        });
      }
    }

    await this.prisma.bidSupervisionLog.create({
      data: { projectId: id, time: now, role: '系统', target: original.name,
        action: '流标项目重启', result: `创建新项目 ${newCode}（第 ${(original.round ?? 1) + 1} 轮）`, riskFlag: '无' },
    });

    if (actorId) {
      await this.prisma.auditLog.create({
        data: { userId: actorId, action: 'BID_PROJECT_REOPEN', resourceType: `BidProject:${id}`, details: { newProjectId: newProject.id, newCode, round: (original.round ?? 1) + 1 } },
      }).catch(() => {});
    }

    this.logger.log(`流标项目重启: ${original.name} → ${newCode} (round ${(original.round ?? 1) + 1})`);
    return newProject;
  }

  /** 按采购方式返回法定最少投标家数。消费方：开标 checklist + 启动评标 */
  private getMinBidders(procurementMethod: string | null): number {
    // 谈判采购与其余方式（邀请招标/询比采购等）同为 3 家
    // （《采购管理办法》：谈判/询比应邀请不少于3家，与 stage-compliance-rules 供应商邀请检查同口径）
    return getMinBiddersForMethod(procurementMethod);
  }

  /**
   * E6: 评标完成闸门——谈判采购"先评标→再报价"。
   * 正选专家全部确认 + 组长末签 + 无未裁决异议，与 generateEvaluationResults 同口径。
   */
  private async assertEvaluationComplete(projectId: string): Promise<void> {
    // C1（2026-09-24 全链审计）：与 startEvaluation 计数同口径——declined/pending 正选不占席，
    // 否则婉拒/过期残留行永久卡死报价轮（decline 路径只写 invitationStatus 不腾席）。
    const experts = await this.prisma.bidExpert.findMany({
      where: { projectId, expertRole: '正选', invitationStatus: 'confirmed' },
      select: { reportConfirmed: true },
    });
    if (experts.some(e => !e.reportConfirmed)) {
      throw new BadRequestException({ error: '仍有正选专家未确认评标报告', code: 'EXPERT_REPORTS_NOT_CONFIRMED' });
    }
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { leaderCoSigned: true },
    });
    if (!project?.leaderCoSigned) {
      throw new BadRequestException({ error: '评标报告尚未经组长末签', code: 'LEADER_NOT_COSIGNED' });
    }
    const openDisputes = await this.prisma.expertDispute.count({ where: { projectId, status: 'open' } });
    if (openDisputes > 0) {
      throw new BadRequestException({ error: `有 ${openDisputes} 个专家异议待裁决，评标尚未完成`, code: 'OPEN_DISPUTES' });
    }
  }

  private async startOpeningInternal(id: string, dto?: StartOpeningDto, actorId?: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: { stage: true, name: true, deadline: true, openTime: true, projectManagementItemId: true, round: true, assignedHostUserId: true, procurementMethod: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    assertBidStageTransition(project.stage, 'OPENING');

    // 导出一致性硬闸（2026-12-07 用户裁定）：导出采购文件后评分标准又被改过 → 拦在进入开标前
    //（最后的干净补救窗口：此时评分还能改、03 还能重开；重导出即刷新指纹放行）
    await assertScoringMatchesLatestExport(this.prisma, id);

    // 整个阶段变更 + Session 创建用事务包裹，防止并发竞争
    const isTransitioning = project.stage !== 'OPENING';

    // R2: 指派前置闸门——阶段推进（确定开标）时必须已指派主持人
    // 同阶段调用（:3007 组建会话）不检查；与 DEADLINE_NOT_PASSED 语义一致
    if (isTransitioning && !project.assignedHostUserId) {
      throw new BadRequestException({
        error: '请先指派开标主持人',
        code: 'HOST_NOT_ASSIGNED',
      });
    }

    // 闸2·预警（2026-09-20 spec §3）：按时开标不阻断（开标时刻公告法定、专家尚未签到，
    // 冲突可在启动评标前化解）——但发现本项目专家有跨项目未闭合窗口时高风险预警
    if (isTransitioning) {
      const conflicts = await findCrossWindowExperts(this.prisma, id);
      if (conflicts.length > 0) {
        await this.prisma.bidSupervisionLog.create({
          data: {
            projectId: id, time: new Date(), role: '系统', target: '开标预警',
            action: '专家跨项目评标窗口冲突预警',
            result: conflicts.map(c => `${c.expertName}（${c.windows.map(w => w.name).join('、')}未确认报告）`).join('；') + '——启动评标前须化解',
            riskFlag: '关注',
          },
        }).catch(() => {});
        await notifyAdmins(this.prisma, this.notificationService, {
          type: 'security',
          title: '开标预警：专家跨项目评标冲突',
          content: `项目 ${project.name} 开标，但 ${conflicts.map(c => c.expertName).join('、')} 在其他项目评标尚未结束——启动评标前须化解，否则将阻断`,
          link: '/bid',
        }).catch(() => {});
      }
    }

    // 截标时间校验——仅阶段推进（确定开标）时要求投标截止已过；
    // 同阶段调用（:3007 组建/更新开标会话）不受 deadline 约束——
    // 否则 :3005 延期开标（updateProject 无阶段门控）后会话将永远建不出来
    if (isTransitioning && new Date() < new Date(project.deadline)) {
      throw new BadRequestException({
        error: '投标截止时间未到，无法启动开标',
        code: 'DEADLINE_NOT_PASSED',
      });
    }

    // E4: 开标准备 checklist(仅阶段推进时检查,同阶段调用不检查)
    if (isTransitioning) {
      const expertCount = await this.prisma.bidExpert.count({ where: { projectId: id } });
      // N4d：家数口径 = 已提交——候选池行数（受邀未投递）不再计入，与 startEvaluation 有效投标口径对齐
      const supplierCount = await this.prisma.bidSupplier.count({ where: { projectId: id, submitStatus: '已提交' } });
      // A-109b：法定硬闸（家数不足 force 不可绕过）与管理性软闸（force 可绕过+高风险留痕）分区
      const hardBlocking: string[] = [];
      const softBlocking: string[] = [];
      if (supplierCount < this.getMinBidders(project.procurementMethod)) {
        hardBlocking.push(`有效投标（已提交）仅 ${supplierCount} 家（法定最少 ${this.getMinBidders(project.procurementMethod)} 家，${project.procurementMethod ?? '未知方式'}）`);
      }
      if (expertCount === 0) softBlocking.push('尚有专家未分配');
      if (dto?.force && hardBlocking.length > 0) {
        await this.prisma.bidSupervisionLog.create({
          data: { projectId: id, time: new Date(), role: '系统', target: project.name,
            action: '强制开标被拒（法定家数不足）', result: hardBlocking.join('; '), riskFlag: '高风险' },
        }).catch(() => {});
      }
      if (hardBlocking.length > 0 || (softBlocking.length > 0 && !dto?.force)) {
        throw new BadRequestException({
          error: `开标准备未完成：${[...hardBlocking, ...softBlocking].join('；')}${hardBlocking.length > 0 ? '（有效投标家数不足为法定硬性条件，不可强制开标——请流标或调整采购方式后重新组织）' : ''}`,
          code: 'OPENING_CHECKLIST_FAILED',
          items: [...hardBlocking, ...softBlocking],
        });
      }
      if (softBlocking.length > 0 && dto?.force) {
        await this.prisma.bidSupervisionLog.create({
          data: { projectId: id, time: new Date(), role: '系统', target: project.name,
            action: '强制开标(忽略checklist)', result: softBlocking.join('; '), riskFlag: '高风险' },
        }).catch(() => {});
      }
    }

    // 会话必填三项（主持人+解密窗口起止）要么全给（组建/更新会话）要么全不给（仅推进阶段）；监督
    // 人选填——法律未强制具名监督人（《招标投标法》35/36 条开标程序不含；水利监督暂行规定第 8 条
    // 「可以派人」为裁量性），字段保留作登记/线上监督责任人。部分必填视为客户端错误，避免静默
    // 跳过建会话致开标流程卡死。
    const hasRequiredSessionFields = [dto?.host, dto?.decryptWindowStart, dto?.decryptWindowEnd].every(Boolean);
    const providedAnySessionField = Boolean(dto?.host || dto?.supervisor || dto?.decryptWindowStart || dto?.decryptWindowEnd);
    if (providedAnySessionField && !hasRequiredSessionFields) {
      throw new BadRequestException({
        error: '组建开标会话需提供主持人与解密窗口起止时间（监督人选填）',
        code: 'INCOMPLETE_SESSION_FIELDS',
      });
    }

    if (dto?.decryptWindowStart && dto?.decryptWindowEnd) {
      if (new Date(dto.decryptWindowEnd) <= new Date(dto.decryptWindowStart)) {
        throw new BadRequestException({
          error: '解密窗口结束时间必须晚于开始时间',
          code: 'INVALID_DECRYPT_WINDOW',
        });
      }
      // A-107/A-110（K-6 锚定缺口）：解密窗口不得早于开标时间——此前门控只锚定「阶段/截标」，
      // 截标后、openTime 前仍可组建会话=理论上提前开标。硬闸（延时开标的合法场景经修改 openTime 实现，无须 force 通道）。
      if (project.openTime && new Date(dto.decryptWindowStart) < new Date(project.openTime)) {
        throw new BadRequestException({
          error: '解密窗口开始时间不得早于开标时间（《招标投标法》第34条：开标应当在开标时间公开进行）',
          code: 'DECRYPT_BEFORE_OPEN_TIME',
        });
      }
      // 窗口结束须在未来——组建即已关闭的窗口等同提前终止供应商
      // 解密权；既有开放窗口不得缩短（缩短=中途剥夺解密权），只能延长或暂停/恢复；
      // 已过期窗口的重组=延长恢复通道，放行。
      if (new Date(dto.decryptWindowEnd).getTime() <= Date.now()) {
        throw new BadRequestException({ error: '解密窗口结束时间必须晚于当前时刻（不得组建即已关闭的窗口）', code: 'DECRYPT_WINDOW_IN_PAST' });
      }
      const priorSession = await this.prisma.bidOpeningSession.findUnique({
        where: { projectId: id },
        select: { decryptWindowEnd: true },
      });
      if (priorSession?.decryptWindowEnd
        && priorSession.decryptWindowEnd.getTime() > Date.now()
        && new Date(dto.decryptWindowEnd).getTime() < priorSession.decryptWindowEnd.getTime()) {
        throw new ConflictException({ error: '既有解密窗口仍在开放，不得缩短（将剥夺供应商解密权）；如需调整只能延长或暂停/恢复', code: 'DECRYPT_WINDOW_SHRINK' });
      }
    }

    const txResult = await this.prisma.$transaction(async (tx) => {
      await lockAndReassertStage(tx, id, 'OPENING'); // C1: 事务内行锁后复查阶段（同阶段 OPENING→OPENING 幂等放行）
      let sessionUpserted = false;
      if (hasRequiredSessionFields) {
        const existingSession = await tx.bidOpeningSession.findUnique({ where: { projectId: id } });
        const decryptWindowEnd = new Date(dto!.decryptWindowEnd!);
        const remainingSeconds = Math.max(0, Math.floor((decryptWindowEnd.getTime() - Date.now()) / 1000));
        const sessionData = {
          host: dto!.host!,
          supervisor: dto?.supervisor ?? null,
          decryptWindowStart: new Date(dto!.decryptWindowStart!),
          decryptWindowEnd,
          remainingSeconds,
          status: '待开标' as const,
        };
        if (existingSession) {
          await tx.bidOpeningSession.update({ where: { projectId: id }, data: sessionData });
        } else {
          await tx.bidOpeningSession.create({ data: { projectId: id, ...sessionData } });
        }
        sessionUpserted = true;
      }

      const updated = await tx.bidProject.update({
        where: { id },
        data: { stage: 'OPENING' },
      });

      const action = isTransitioning ? `确定开标 (${project.stage}→OPENING)` : '组建开标会话';
      const result = isTransitioning ? '阶段变更成功' : '开标会话已组建/更新';
      await tx.bidSupervisionLog.create({
        data: { projectId: id, time: new Date(), role: dto?.host || '系统', target: project.name, action, result, riskFlag: '无' },
      });
      if (actorId) await tx.auditLog.create({ data: { userId: actorId, action: 'BID_STAGE_CHANGE', resourceType: `BidProject:${id}`, details: { from: project.stage, to: 'OPENING', stage: 'OPENING', host: dto?.host, supervisor: dto?.supervisor, deadline: project.deadline } } });

      // 阶段联动：关联的 :3005 项目管理项「开标评标」阶段 → IN_PROGRESS（仅首次流转）
      if (isTransitioning) {
        await this.syncPmStage(tx, { projectManagementItemId: project.projectManagementItemId, round: project.round }, 'IN_PROGRESS');
      }

      // BID-P3-03（2026-09-29 审查修复）：WS 事件改在事务提交后发送（记录待发参数）——
      // 事务内发射在 syncPmStage 等后续步骤抛错回滚时已把假成功事件发给客户端
      // （bid-decrypt.service 同款反模式已修；completeOpening 亦为事务后通知模式）
      return { updated, wsMeta: { sessionUpserted, action, result } };
    });

    // 履约扫描（fire-and-forget，失败不影响流转；漏挂由每日 04:20 Cron 兜底）
    this.fireIntentSweep(id);

    // 事务已提交——在此发 WS（回滚不再产生假事件）
    {
      const { sessionUpserted, action, result } = txResult.wsMeta;
      this.gateway?.notifyStageChange(id, project.stage, 'OPENING', 'host');
      // 仅在真正 upsert 了会话时通知开标启动；裸推阶段（:3005 确定开标）不触发，
      // 否则 :3007 会收到 {host:'系统'} 事件误判会话已建（监督人选填，不再作为触发条件）
      if (sessionUpserted && dto?.host) {
        this.gateway?.notifyOpeningStarted(id, { host: dto.host, supervisor: dto.supervisor ?? null });
      }
      this.gateway?.notifySupervisionLog(id, { role: dto?.host || '系统', action, target: project.name, result, riskFlag: '无' });
    }

    const updated = txResult.updated;

    // 流入侧通知：仅阶段推进（:3005 按时开标）时发；:3007 组建会话的同阶段调用不重复发。
    // 2026-10-09 串号修复：只发该项目指派主持人（R2 闸门保证推进时必已指派；停用不发送），
    // 不再按 bid_host 全平台广播。
    if (isTransitioning) {
      try {
        const hostId = await resolveActiveUserId(this.prisma, project.assignedHostUserId);
        if (hostId) {
          const tpl = renderNotificationPayload('BID_OPENING_CONFIRMED', { projectName: project.name, projectId: id })!;
          await this.notificationService.sendToUser(hostId, ['in_app'], { type: 'BID_OPENING_CONFIRMED', ...tpl });
        }
      } catch { /* 通知失败不阻塞阶段流转 */ }

      // 通知所有已投递的供应商——开标已启动，请前往开标大厅
      try {
        const submittedSuppliers = await this.prisma.bidSupplier.findMany({
          where: { projectId: id, submitStatus: '已提交' },
          select: { supplierId: true },
        });
        const supplierIds = submittedSuppliers.map(s => s.supplierId).filter((id): id is string => !!id);
        if (supplierIds.length > 0) {
          const suppliers = await this.prisma.supplier.findMany({
            where: { id: { in: supplierIds } },
            select: { id: true, userId: true },
          });
          const userIdBySupplierId = new Map(suppliers.map(s => [s.id, s.userId]));
          for (const s of submittedSuppliers) {
            const userId = s.supplierId ? userIdBySupplierId.get(s.supplierId) : null;
            if (userId) {
              const tpl = renderNotificationPayload('BID_OPENING_STARTED', { projectName: project.name, projectId: id })!;
              await this.notificationService.sendToUser(userId, ['in_app'], { type: 'BID_OPENING_STARTED', ...tpl });
            }
          }
        }
      } catch { /* 通知失败不阻塞阶段流转 */ }
    }
    return updated;
  }

  /**
   * 阶段联动：BidProject 流转时同步关联 ProjectManagementItem 的「开标评标」(BID_EVALUATION) 阶段。
   * - IN_PROGRESS 仅从 NOT_STARTED 升级（幂等，不覆盖人工确认过的 COMPLETED）
   * - COMPLETED 带 completedAt；仅当 PM 指针正停在 BID_EVALUATION 时推进到下一阶段
   * - 不复用 ProjectManagementService.updateStage（其 currentStage 守卫与级联 AI 分析副作用不适用于程序化联动）
   * - 无关联（公告/手工创建的项目）→ no-op；置于流转事务末尾，与阶段变更同生共死
   */
  private async syncPmStage(
    tx: any,
    link: { projectManagementItemId: string | null; round: number },
    status: 'IN_PROGRESS' | 'COMPLETED',
  ) {
    if (!link.projectManagementItemId) return;
    await tx.projectManagementStage.updateMany({
      where: {
        projectManagementItemId: link.projectManagementItemId,
        stageKey: 'BID_EVALUATION',
        round: link.round,
        ...(status === 'IN_PROGRESS' ? { status: 'NOT_STARTED' } : {}),
      },
      data: status === 'COMPLETED' ? { status, completedAt: new Date() } : { status },
    });
    const item = await tx.projectManagementItem.findUnique({
      where: { id: link.projectManagementItemId },
      select: {
        currentStage: true,
        stages: { where: { round: link.round }, orderBy: { stageOrder: 'asc' }, select: { stageKey: true } },
      },
    });
    if (!item) return;
    const bidEvalIdx = item.stages.findIndex((s: { stageKey: string }) => s.stageKey === 'BID_EVALUATION');
    const currentIdx = item.stages.findIndex((s: { stageKey: string }) => s.stageKey === item.currentStage);
    if (status === 'IN_PROGRESS' && bidEvalIdx >= 0 && (currentIdx < 0 || currentIdx < bidEvalIdx)) {
      await tx.projectManagementItem.update({ where: { id: link.projectManagementItemId }, data: { currentStage: 'BID_EVALUATION' } });
    } else if (status === 'COMPLETED' && bidEvalIdx >= 0 && currentIdx === bidEvalIdx) {
      const next = item.stages[bidEvalIdx + 1];
      if (next) {
        await tx.projectManagementItem.update({ where: { id: link.projectManagementItemId }, data: { currentStage: next.stageKey } });
        // 推进指针的同时把下一阶段置 IN_PROGRESS——前端只认 IN_PROGRESS 为可操作状态，
        // 否则（定标）阶段卡在 NOT_STARTED 被锁死，中标通知书/中标公告入口永不可达
        await tx.projectManagementStage.updateMany({
          where: {
            projectManagementItemId: link.projectManagementItemId,
            stageKey: next.stageKey,
            round: link.round,
            status: 'NOT_STARTED',
          },
          data: { status: 'IN_PROGRESS' },
        });
      }
    }
  }

  /**
   * H4 共享守卫：开标完成度——未撤回供应商须全部到终局态
   * （SUCCESS+CONFIRMED/EXCEPTION 或 DANGER）。startEvaluation 与
   * completeOpening（开标移交）共用，保证两处永远同口径。
   * 不满足 → 409 OPENING_NOT_DONE（附未到终局态供应商名单）。
   * 入口首行惰性执行 §5.5 新轨解密失败归因矩阵（幂等）：
   * 归因 BIDDER 的家转终局态后自然放行；UNKNOWN 家仍 PENDING 继续阻塞。
   */
  /** H4 共享守卫（非抛错版）：返回未到终局态的供应商名单（空数组=开标已完成）——assertOpeningDone 与自动固化钩子共用 */
  /** #61回归A（2026-11-12）：唱标确认超时自动闭环（惰性，参照 checkDisputeTimeout 模式）——
   *  OPENING 项目参标家中解密 SUCCESS 且确认 PENDING、解密窗口结束已超
   *  BID_CONFIRM_TIMEOUT_AFTER_WINDOW_MS 的，置 confirmStatus='EXCEPTION'（视同放弃确认）
   *  + 监督日志高风险留痕。不抛错不阻塞——闭包后闸判定自然放行，开标可结束。 */
  async autoCloseExpiredConfirmations(projectId: string): Promise<void> {
    // 全防包装（同 checkDisputeTimeout 铁则）：惰性闭包绝不让异常上行阻塞调用流
    //（完成开标/启动评标/自动固化三路都是法定操作，闭环失败只留日志下次再试）。
    // 查序：session+过期先行——未过期/无会话零接触后续表（也避免在无会话语境多打 bidProject 查询）
    try {
      const session = await this.prisma.bidOpeningSession.findUnique({
        where: { projectId },
        select: { decryptWindowEnd: true },
      });
      if (!session?.decryptWindowEnd) return;
      if (new Date() <= new Date(session.decryptWindowEnd.getTime() + BID_CONFIRM_TIMEOUT_AFTER_WINDOW_MS)) return; // 未过缓冲

      const project = await this.prisma.bidProject.findUnique({
        where: { id: projectId },
        select: { stage: true },
      });
      if (project?.stage !== 'OPENING') return;

      const subBySupplier = await this.loadSubmissionStatusMap(this.prisma, projectId);
      const pending = (await this.prisma.bidSupplier.findMany({
        where: { projectId, submitStatus: { not: '已撤回' }, decryptStatus: 'SUCCESS', confirmStatus: 'PENDING' },
        select: { id: true, supplierName: true, supplierId: true, submitStatus: true },
      })).filter(s => BidService.isSubmittedRow(s, subBySupplier)); // 未投递家不参与开标完成度（同闸口径）
      if (pending.length === 0) return;

      const hours = Math.round(BID_CONFIRM_TIMEOUT_AFTER_WINDOW_MS / 3_600_000);
      // CAS 状态守卫（评审[中/高]，同 attributePendingDualSuppliers 先例）：where 带 confirmStatus='PENDING'
      // ——防窄窗口覆盖供应商迟来确认（CONFIRMED/DISPUTED 不动，证据件不自相矛盾）+双路径并发双写日志；
      // count 门只把真正闭环的家计入日志名单（消虚报）
      const closed: string[] = [];
      for (const s of pending) {
        const r = await this.prisma.bidSupplier.updateMany({
          where: { id: s.id, confirmStatus: 'PENDING' },
          data: { confirmStatus: 'EXCEPTION' },
        }).catch(err => {
          this.logger.error(`确认超时闭环失败 ${s.supplierName}`, err as Error);
          return { count: 0 };
        });
        if (r.count > 0) {
          closed.push(s.supplierName);
          // #61b：记录层终局性镜像——闭包翻供应商态的同时翻 BidOpeningRecord（纸面证据不自相矛盾）。
          // 镜像 overrideDispute exception 出口样式：中文终局态 + handleResult 前置标签 + handledAt；
          // 记录侧 CAS（仅待确认态可翻）——异议/终局态记录不覆盖，同供应商侧防窄窗口并发双写。
          await this.prisma.bidOpeningRecord.updateMany({
            where: {
              projectId, bidSupplierId: s.id,
              confirmStatus: { in: ['待供应商确认', '待确认'] },
            },
            data: {
              confirmStatus: '逾期未确认-异常',
              handleResult: `[确认超时闭环] 解密窗口结束已超 ${hours} 小时仍未确认唱标，视同放弃确认自动置异常`,
              handledAt: new Date(),
              handledBy: null,
            },
          }).catch(err => {
            this.logger.error(`确认超时闭环记录镜像失败 ${s.supplierName}`, err as Error);
          });
        }
      }
      if (closed.length === 0) return; // 全被并发路径处理（供应商刚确认/已闭）→ 零写零日志
      await this.prisma.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '系统', target: closed.join('、'),
          action: '唱标确认超时自动闭环', riskFlag: '高风险',
          result: `解密窗口结束已超 ${hours} 小时仍未确认唱标，视同放弃确认自动置异常（#61回归A）`,
        },
      }).catch(() => {});
      this.logger.warn(`[confirm-timeout] ${projectId} 自动闭环 ${closed.length} 家未确认唱标`);
    } catch (err) {
      this.logger.warn(`[confirm-timeout] ${projectId} 闭环检查异常（不阻塞调用流）: ${(err as Error).message}`);
    }
  }

  /** procurementMethod 由已加载项目的调用方带入（惰性归因的通知按方式取词）；拿不到就不传，归因按招标口径 */
  private async getOpeningNotReady(id: string, procurementMethod?: string | null): Promise<string[]> {
    await this.attributePendingDualSuppliers(id, procurementMethod);
    // #61回归A：唱标确认超时惰性闭环（先于闸判定）——三路触发全覆盖
    // （autoHandoverIfDone / assertOpeningDone→完成开标 / 启动评标兜底）；全静默场景由 Scheduler 扫描兜底
    await this.autoCloseExpiredConfirmations(id);
    const activeSuppliers = await this.prisma.bidSupplier.findMany({
      where: { projectId: id, submitStatus: { not: '已撤回' } },
      select: { supplierName: true, supplierId: true, submitStatus: true, decryptStatus: true, confirmStatus: true },
    });
    const subBySupplier = await this.loadSubmissionStatusMap(this.prisma, id);
    return activeSuppliers
      .filter(s => BidService.isSubmittedRow(s, subBySupplier)) // 未投递家不参与开标完成度
      .filter(s => BidService.openingRowNotReady(s))
      .map(s => s.supplierName);
  }

  /** 参标（已投递）判定——有 SupplierBidSubmission 以 status='submitted'
   *  为准（单一事实源，同 getWorkspace 口径），无提交记录回退 BidSupplier.submitStatus；
   *  supplierId 为空的名册行不可能有提交记录，按 submitStatus 兜底。未投递≠解密异常，
   *  不得进入开标完成度（旧口径令 H4 永久阻塞且只能靠「接受未解密」错位定性）。 */
  static isSubmittedRow(
    s: { supplierId: string | null; submitStatus: string | null },
    subBySupplier: Map<string, string>,
  ): boolean {
    if (!s.supplierId) return s.submitStatus === '已提交';
    const sub = subBySupplier.get(s.supplierId);
    return sub !== undefined ? sub === 'submitted' : s.submitStatus === '已提交';
  }

  /** H4 未到终局态判定（解密/确认/异议未结）——对参标家的既有口径，抽出共享。 */
  static openingRowNotReady(s: { decryptStatus: string; confirmStatus: string }): boolean {
    if (s.decryptStatus === 'DANGER') return false;                             // 解密异常已定性
    if (s.decryptStatus !== 'SUCCESS') return true;                             // PENDING/RUNNING 未解密
    return s.confirmStatus !== 'CONFIRMED' && s.confirmStatus !== 'EXCEPTION';  // 解密成功但确认未闭环
  }

  /** 项目提交记录状态表（supplierId → submission.status），H4 参标判定用。 */
  private async loadSubmissionStatusMap(db: any, id: string): Promise<Map<string, string>> {
    const rows = await db.supplierBidSubmission.findMany({
      where: { projectId: id },
      select: { supplierId: true, status: true },
    });
    return new Map(rows.filter((r: any) => r.supplierId).map((r: any) => [r.supplierId as string, r.status as string]));
  }

  private async assertOpeningDone(id: string, procurementMethod?: string | null): Promise<void> {
    const notReady = await this.getOpeningNotReady(id, procurementMethod);
    if (notReady.length > 0) {
      throw new ConflictException({
        error: `开标尚未完成，以下供应商未到终局态（解密/确认/异议未结）：${notReady.join('、')}`,
        code: 'OPENING_NOT_DONE',
      });
    }
  }

  /**
   * §5.5 解密失败归因（惰性执行，幂等）：解密窗口已过后，对「新轨 dual-v2 + 解密 PENDING + 未撤回」
   * 供应商逐家跑判定矩阵。窗口未过不动（供应商仍可自行解密）。
   *   行 1（outer 未解）/ 行 2（包未取）→ 只置 dangerAttribution='UNKNOWN'，不置终局态（守卫继续阻塞）；
   *   行 3（两者齐但未完成解密上传）→ DANGER+EXCEPTION+归因 BIDDER+解密失败通知（视为撤销）；
   *   行 4（双闸失败）由 decrypt-upload 落库时即时归因（T13），不在此重判。
   * 幂等：已有 dangerAttribution（含 UNKNOWN）的家不重算；BIDDER 终局经 updateMany 原子抢占防并发双写。
   */
  async attributePendingDualSuppliers(projectId: string, procurementMethod?: string | null): Promise<void> { /* F1d：BidDecryptService（adjudicateDecryptFault 惰性归因）跨域调用 */
    const session = await this.prisma.bidOpeningSession.findUnique({
      where: { projectId },
      select: { decryptWindowEnd: true },
    });
    // 文件称谓按采购方式取词（2026-12-16）：由已加载项目的调用方传入；没传（缺失或为空）按招标口径，这里不另查库——
    // 既有用例的 bidProject.findUnique 是 Once 链，多查一次会把后面的桩错位
    const bidLabel = procurementMethod ? bidDocumentLabel(procurementMethod) : '投标文件';
    const tenderLabel = procurementMethod ? tenderDocumentLabel(procurementMethod) : '招标文件';
    if (!session?.decryptWindowEnd) return;                            // 无窗口概念 → 旧流程，不动
    if (session.decryptWindowEnd.getTime() >= Date.now()) return;      // 窗口未过 → 供应商仍可自行解密

    const pending = await this.prisma.bidSupplier.findMany({
      where: { projectId, decryptStatus: 'PENDING', submitStatus: { not: '已撤回' }, dangerAttribution: null },
      select: { id: true, supplierId: true, supplierName: true },
    });
    if (pending.length === 0) return;

    const supplierIds = pending.map(s => s.supplierId).filter((v): v is string => !!v);
    const submissions = supplierIds.length > 0
      ? await this.prisma.supplierBidSubmission.findMany({
          where: { projectId, supplierId: { in: supplierIds } },
          select: { supplierId: true, envelopeVersion: true, outerDecryptedAt: true, packageFetchedAt: true },
        })
      : [];
    const subBySupplier = new Map(submissions.map(s => [s.supplierId, s]));

    for (const s of pending) {
      if (!s.supplierId) continue; // 未关联账户 → 无信封提交记录（守卫继续阻塞，主持人人工处置）
      const sub = subBySupplier.get(s.supplierId);
      // bug#126（2026-11-12）：dual- 家族全量入扫掠——原写死 !== 'dual-v2' 把 dual-v3 整体跳过，
      // v3 供应商永不落 UNKNOWN → 解密过点后点裁决恒 400「无待裁决归因」（与横幅指引矛盾）。
      // v3 与 v2 的 outerDecryptedAt/packageFetchedAt 语义同轨（bid-decrypt.service v3 叠加 fence 同字段）。
      if (!sub || !sub.envelopeVersion?.startsWith('dual-')) continue; // 旧轨沿用现行语义，不自动归因

      if (!sub.outerDecryptedAt || !sub.packageFetchedAt) {
        // 矩阵行 1/2：管理方未解外层 / 供应商未取包——无法区分原因，只置 UNKNOWN（非终局态）
        const marked = await this.prisma.bidSupplier.updateMany({
          where: { id: s.id, decryptStatus: 'PENDING', dangerAttribution: null },
          data: { dangerAttribution: 'UNKNOWN' },
        });
        if (marked.count > 0) {
          // count 门保持幂等：重复触发不重复写监督日志
          await this.prisma.bidSupervisionLog.create({
            data: {
              projectId, time: new Date(), role: '系统', target: s.supplierName,
              action: '解密失败归因', result: '解密窗口关闭未完成解密，归因 UNKNOWN 待主持人裁决', riskFlag: '高风险',
            },
          }).catch(() => {});
        }
        continue;
      }

      // 矩阵行 3：供应商已持有 C_inner+K_self（外层已解 + 已取包），窗口内未完成解密上传 → BIDDER
      const reason = '投标人未在解密窗口内完成解密';
      const claimed = await this.prisma.bidSupplier.updateMany({
        where: { id: s.id, decryptStatus: 'PENDING' },
        data: { decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION', decryptError: reason, dangerAttribution: 'BIDDER' },
      });
      if (claimed.count === 0) continue; // 并发/重复触发已被对手处置 → 幂等跳过
      await this.prisma.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '系统', target: s.supplierName,
          action: '解密失败归因', result: `归因判定：投标人责任——${reason}，视为撤销${bidLabel}，保证金依${tenderLabel}规定处理`, riskFlag: '高风险',
        },
      }).catch(() => {});
      this.gateway?.notifyDecryptStatus(projectId, s.id, s.supplierName, 'DANGER');
      notifySupplierDecryptAttribution(this.prisma, this.notificationService, s.supplierId, s.supplierName, projectId, 'BIDDER', procurementMethod);
    }
  }

  /**
   * 检查开标异议是否已超时。超时写监督日志 + 可选自动裁决。
   * 不抛异常——超时不阻塞 completeOpening/startEvaluation，由主持人决定是否强制裁决。
   */
  private async checkDisputeTimeout(projectId: string): Promise<void> {
    const session = await this.prisma.bidOpeningSession.findUnique({
      where: { projectId },
      select: { disputeTimeoutMinutes: true, disputedSince: true },
    });
    if (!session?.disputeTimeoutMinutes || !session?.disputedSince) return;

    const timeoutAt = new Date(session.disputedSince.getTime() + session.disputeTimeoutMinutes * 60 * 1000);
    if (new Date() <= timeoutAt) return; // 未超时

    const disputedSuppliers = await this.prisma.bidSupplier.findMany({
      where: { projectId, confirmStatus: 'DISPUTED', submitStatus: { not: '已撤回' } },
      select: { id: true, supplierName: true },
    });
    if (disputedSuppliers.length === 0) return;

    const names = disputedSuppliers.map(s => s.supplierName).join('、');
    const timeoutStr = `异议已超时 ${session.disputeTimeoutMinutes} 分钟（自 ${session.disputedSince.toISOString()}）`;

    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '系统', target: names,
        action: '异议超时告警', result: timeoutStr, riskFlag: '高风险',
      },
    }).catch(() => {});

    // 自动裁决开关（默认关闭，需显式开启）
    if (process.env.OPENING_DISPUTE_AUTO_RESOLVE === 'true') {
      for (const s of disputedSuppliers) {
        // 自动按 EXCEPTION 处理（每个供应商独立裁决，互不阻塞）
        await this.openingRecord.overrideDispute(projectId, s.id, `[自动裁决·超时] ${timeoutStr}`, undefined, 'exception')
          .catch(err => this.logger.error(`自动裁决 ${s.supplierName} 失败`, err));
      }
    }

    // 通知该项目指派的主持人（2026-10-09 串号修复：原按 bid_host 全平台广播；未指派/停用则不发送）
    try {
      const bp = await this.prisma.bidProject.findUnique({
        where: { id: projectId },
        select: { assignedHostUserId: true },
      });
      const hostId = await resolveActiveUserId(this.prisma, bp?.assignedHostUserId);
      if (hostId) {
        const disputeTpl = renderNotificationPayload('BID_DISPUTE_TIMEOUT', {
          names, timeoutMinutes: session.disputeTimeoutMinutes, projectId,
        })!;
        await this.notificationService.sendToUser(hostId, ['in_app'], { type: 'BID_DISPUTE_TIMEOUT', ...disputeTpl });
      }
    } catch { /* 通知失败不阻塞 */ }
  }

  async startEvaluation(id: string, actorId?: string, evaluationHours?: number) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: { stage: true, name: true, procurementMethod: true, evaluationMethod: true, roundMode: true, projectManagementItemId: true, priceFormulaConfig: true, ceilingPrice: true, committeeSeats: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    // F17：同阶段早退——阶段棘轮 EVALUATING→EVALUATING 幂等放行后旧实现会全流程重跑
    // （重验闸门、事务内重建 AI task/bidderResult、F7 remove-first 后重入队 tender job=真重跑分析、
    // 重通知全部专家、再写监督/审计日志）；双击/网络重试即触发。幂等早退零副作用。
    if (project.stage === 'EVALUATING') {
      return { id, stage: 'EVALUATING', alreadyStarted: true } as any;
    }
    // 移交兜底（B）：阶段离开 OPENING 前自动补齐开标文件包（幂等；失败仅告警——移交本非启动评标闸门）
    if (project.stage === 'OPENING') await this.autoHandoverIfDone(id, '启动评标兜底', project);
    assertBidStageTransition(project.stage, 'EVALUATING');

    // 导出一致性硬闸（2026-12-07 用户裁定）：专家打分依据是库内现行评分标准，供应商投标依据是
    // 导出文件内评分表——导出后评分标准又被改过则两者错位，启动评标前拦下（开标闸的兜底）
    await assertScoringMatchesLatestExport(this.prisma, id);

    // 闸2（2026-09-20 spec §3）：启动评标前检查本项目专家是否存在跨项目未闭合评标窗口
    //（签到起→报告确认止）——同时段双活跃硬拦（同日不同时段合法：冲突专家在开标后确认完
    // 上午标报告即可化解）。名单随 409 返回供主持人处置（延期/异议/流标）。
    const crossConflicts = await findCrossWindowExperts(this.prisma, id);
    if (crossConflicts.length > 0) {
      throw new ConflictException({
        error: `以下专家在其他项目评标尚未结束，无法启动评标：${crossConflicts.map(c => `${c.expertName}（${c.windows.map(w => w.name).join('、')}未确认报告）`).join('；')}`,
        code: 'EXPERT_WINDOW_CONFLICT',
        conflicts: crossConflicts,
      } as any);
    }

    // 多轮报价项目——价格同步在 generateEvaluationResults 中执行（评标完成后才报价）
    // 此处不做轮次守卫：谈判采购流程为 先评标 → 再多轮报价 → 最后生成结果

    // Prevent deadlock — ensure at least one expert is assigned
    // #15: 评标委员会组成法律合规校验（暂行规定第九条：5人以上单数）
    const confirmedExperts = await this.prisma.bidExpert.count({
      where: { projectId: id, invitationStatus: 'confirmed', expertRole: '正选' },
    });
    if (confirmedExperts === 0) {
      throw new BadRequestException({ error: '项目未分配已确认的评标专家，无法启动评标', code: 'NO_EXPERTS_ASSIGNED' });
    }
    const repCount = await this.prisma.bidExpert.count({
      where: { projectId: id, invitationStatus: 'confirmed', expertRole: '正选', isPurchaserRepresentative: true },
    });
    // W5（B-022）：水利工程建设项目委员会须 7 人以上单数（无小项目例外）；
    // 水利判定=PMI 采购类别含「水利」或项目名命中水利关键词（PMI 缺失/查询失败退默认口径）
    const hostPmi = project.projectManagementItemId
      ? await this.prisma.projectManagementItem
          .findUnique({ where: { id: project.projectManagementItemId }, select: { procurementCategory: true } })
          .catch(() => null)
      : null;
    assertCommitteeComposition(
      { confirmed: confirmedExperts, representatives: repCount },
      isWaterProject(hostPmi, project.name)
        ? { minSize: MIN_COMMITTEE_WATER, smallProjectExempt: false }
        : {},
    );

    // F8-2（2026-12-03）：超编断言——正选在册（非婉拒）超过核定席位时拒绝启动评标，
    // 须先经代为婉拒处置多余专家（committeeSeats=null 为存量未落值，放行）
    if (project.committeeSeats != null) {
      const nonDeclinedMain = await this.prisma.bidExpert.count({
        where: { projectId: id, expertRole: '正选', invitationStatus: { not: 'declined' } },
      });
      if (nonDeclinedMain > project.committeeSeats) {
        throw new ConflictException({
          error: `正选在册 ${nonDeclinedMain} 人，超过核定席位数 ${project.committeeSeats} 席——请先在专家确认中代为拒绝多余专家`,
          code: 'SEAT_OVERBOOKED',
        });
      }
    }

    // G4: 至少一个解密成功且未撤回的供应商，否则评标阶段无供应商可评（死局）
    const evaluableSupplierCount = await this.prisma.bidSupplier.count({
      where: { projectId: id, decryptStatus: 'SUCCESS', submitStatus: { not: '已撤回' } },
    });
    if (evaluableSupplierCount === 0) {
      throw new BadRequestException({
        error: '没有解密成功的有效供应商，无法启动评标',
        code: 'NO_EVALUABLE_SUPPLIERS',
      });
    }
    // 法定门槛——有效投标不足法定家数应当流标（招标投标法第二十八条）
    // 按采购方式区分：直接采购(1家)、其余(3家，含谈判采购)
    const minBidders = this.getMinBidders(project.procurementMethod);
    if (evaluableSupplierCount < minBidders) {
      throw new BadRequestException({
        error: `有效投标仅 ${evaluableSupplierCount} 家，不足 ${minBidders} 家`,
        code: 'INSUFFICIENT_BIDDERS',
        count: evaluableSupplierCount,
      });
    }

    // H4: 开标完成度守卫（抽共享方法，与 completeOpening 同口径）
    await this.assertOpeningDone(id, project.procurementMethod);

    // 异议超时检查（告警 + 可选自动裁决；不阻塞评标启动）
    await this.checkDisputeTimeout(id);

    // G9: 评分标准完整(打分类 Σ=100 + 每个打分类项 ≥1 得分点),否则专家无法打分
    // none-eval 豁免（spec 2026-10-19 §4.1）：直接采购族不评分，免评分标准（null 时按采购方式派生）
    if (!isNoneEvaluation(project.evaluationMethod, project.procurementMethod)) {
      await this.scoreStandardValidator.assertScoreStandardComplete(id);
    }

    // P1-2（第三波）：价格公式限价前置校验——与 generateEvaluationResults 的 CEILING_PRICE_REQUIRED
    // 同口径。旧实现不预检，专家全部评完点「生成评标结果」才炸 400，而 EVALUATING 期配置又已锁定
    // （改配置 409）= 死局；死局前移到启动评标，此时补设/改公式都还来得及
    {
      const config = project.priceFormulaConfig as { formulaType?: string } | null;
      const ceiling = project.ceilingPrice ? Number(project.ceilingPrice) : null;
      if ((config?.formulaType === 'benchmark_deviation' || config?.formulaType === 'ratio') && !(ceiling && ceiling > 0)) {
        throw new BadRequestException({
          error: '价格分公式为基准价偏离法/比例法，但项目未设置最高限价——启动评标前请先在采购管理工作台项目设置中补设最高限价，或将价格分公式改为最低评标价法',
          code: 'CEILING_PRICE_REQUIRED',
        });
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const fresh = await lockAndReassertStage(tx, id, 'EVALUATING'); // C1: 行锁后复查阶段（含 与评分标准编辑互斥的 FOR UPDATE）
      // P1-3：并发双击均通过外层 OPENING 检查进入事务时，先到者已提交 EVALUATING；
      // 棘轮允许 EVALUATING→EVALUATING，须在行锁内二次早退，防止重换口令、重复写日志/通知/入队 AI
      if (fresh.stage === 'EVALUATING') {
        return { alreadyStarted: true as const };
      }
      // 存量自愈：修复前已签到/回避确认的 none 项目专家 stored progress=0（spec §4.2；回避确认重算为第二道自然修复）。
      // 两因子（F-1 终审同口径，2026-10-20）：仅「none 且 0 评分项」才回填 100——none+已编评分项
      // （存量/误配，如 ZJ-2026101903 Σ=100）的专家须真打分，progress 保持真实比例；强设 100 会
      // 造成 confirmReport SCORING_INCOMPLETE 的假完成态（:3006 打分表已按同口径两因子渲染）。
      const noneNoScoring =
        isNoneEvaluation(project.evaluationMethod, project.procurementMethod)
        && (await tx.bidScoreItem.count({ where: { projectId: id } })) === 0;
      if (noneNoScoring) {
        await tx.bidExpert.updateMany({
          where: { projectId: id, expertRole: '正选', invitationStatus: 'confirmed', progress: { lt: 100 } },
          data: { progress: 100 },
        });
      }
      // E2: 评标时限可自定义（缺省 72h，上限 720h）——「自定义评标时长」；超时可经「评标延期审批」延长
      const hours = evaluationHours && evaluationHours > 0 ? Math.min(Math.floor(evaluationHours), 720) : 72;
      const result = await tx.bidProject.update({
        where: { id },
        data: { stage: 'EVALUATING', evaluationDeadline: new Date(Date.now() + hours * 60 * 60 * 1000), roomCode: generateRoomCode(), roomCodeAt: new Date() },
      });

      await tx.bidSupervisionLog.create({
        data: { projectId: id, time: new Date(), role: '系统', target: project.name, action: `启动评标 (${project.stage}→EVALUATING)`, result: `阶段变更成功（评标时限 ${hours}h）`, riskFlag: '无' },
      });
      if (actorId) await tx.auditLog.create({ data: { userId: actorId, action: 'BID_STAGE_CHANGE', resourceType: `BidProject:${id}`, details: { from: project.stage, to: 'EVALUATING', stage: 'EVALUATING' } } });

      // 4.3: 创建 AI 分析 task（1:1，upsert 幂等）+ 为解密成功供应商创建 bidderResult（数据准备）
      const aiTask = await tx.aiBidAnalysisTask.upsert({
        where: { projectId: id },
        create: { projectId: id, status: 'PENDING' },
        update: {},
      });
      const evaluableSuppliers = await tx.bidSupplier.findMany({
        where: { projectId: id, decryptStatus: 'SUCCESS', submitStatus: { not: '已撤回' } },
        select: { id: true },
      });
      if (evaluableSuppliers.length > 0) {
        await tx.aiBidderResult.createMany({
          data: evaluableSuppliers.map((s) => ({
            taskId: aiTask.id,
            bidSupplierId: s.id,
            status: 'PENDING',
          })),
          skipDuplicates: true, // @@unique([taskId, bidSupplierId]) 幂等
        });
      }
      return result;
    });

    if ('alreadyStarted' in updated && updated.alreadyStarted) {
      return { id, stage: 'EVALUATING', alreadyStarted: true } as any;
    }

    // R-2 + Important #8 + R2-I1：非阻塞提醒类扫描置于行锁早退之后，并各自隔离异常，
    // 防止瞬时 DB/解析错误中断评标启动后的 WS 广播、AI 入队与专家通知（重试时会命中 alreadyStarted 永久跳过）
    try {
      const expiredTemps = await this.prisma.bidSupplier.findMany({
        where: { projectId: id, submitStatus: { not: '已撤回' }, supplier: { isTemporary: true, temporaryExpiresAt: { lt: new Date() } } },
        select: { supplierName: true },
      });
      if (expiredTemps.length > 0) {
        console.warn(`[R-2] 启动评标 ${project.name} 时 ${expiredTemps.length} 个临时供应商已过期：${expiredTemps.map(s => s.supplierName).join('、')}`);
        await this.prisma.bidSupervisionLog.create({
          data: { projectId: id, time: new Date(), role: '系统', target: `临时过期供应商投标（${expiredTemps.map(s => s.supplierName).join('、')}）`, action: '评标启动时发现投标供应商临时权限已过期，请主持人确认是否排除', result: '待确认', riskFlag: '有' },
        }).catch(() => {});
      }
    } catch (err) {
      this.logger.warn(`启动评标后临时供应商过期检查失败（不阻塞后续通知与AI入队）: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 异常低价前置检测（评标启动时，让委员会在评分前知晓）
    try {
      const evaluableSupplierIds = await this.prisma.bidSupplier.findMany({
        where: { projectId: id, decryptStatus: 'SUCCESS', submitStatus: { not: '已撤回' } },
        select: { id: true },
      });
      await this.checkAbnormalLowPrices(id, evaluableSupplierIds.map(s => s.id));
    } catch (err) {
      this.logger.warn(`启动评标后异常低价检查失败（不阻塞后续通知与AI入队）: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 履约扫描（fire-and-forget，失败不影响流转；漏挂由每日 04:20 Cron 兜底）
    this.fireIntentSweep(id);

    // Defer WebSocket notifications until after transaction commits
    this.gateway?.notifyStageChange(id, project.stage, 'EVALUATING', 'host');
    this.gateway?.notifyEvaluationStarted(id);
    this.gateway?.notifySupervisionLog(id, { role: '系统', action: `启动评标 (${project.stage}→EVALUATING)`, target: project.name, result: '阶段变更成功', riskFlag: '无' });

    // 15.10: AI 分析启动监督日志
    await this.prisma.bidSupervisionLog.create({
      data: { projectId: id, time: new Date(), role: '系统', target: project.name, action: '启动AI辅助分析', result: `${evaluableSupplierCount}家供应商入队分析`, riskFlag: '无' },
    }).catch(() => {});
    this.gateway?.notifySupervisionLog(id, { role: '系统', action: '启动AI辅助分析', target: project.name, result: `${evaluableSupplierCount}家供应商入队`, riskFlag: '无' });

    // 4.3: 入队 AI 分析（tender 处理 → 触发 worker 端到端）
    // A-87：抽为 ensureTenderAnalysis，与公告发布钩子共用。此处 bidderResults 刚在事务内
    // 建为 PENDING，幂等闸（requirements 已提取且无待派发 bidder）天然放行，行为与旧内联实现一致
    await this.ensureTenderAnalysis(id);

    // 通知所有分配专家评标已启动（fire-and-forget，不阻塞）
    // N9：仅通知已确认正选——候补/已婉拒/未确认专家不在评审之列，不应收到启动通知
    try {
      const experts = await this.prisma.bidExpert.findMany({
        where: { projectId: id, expertRole: '正选', invitationStatus: 'confirmed' },
        select: { userId: true, expertName: true },
      });
      for (const expert of experts) {
        if (!expert.userId) continue;
        const evalTpl = renderNotificationPayload('BID_EVALUATION_STARTED', { projectName: project.name, projectId: id })!;
        await this.notificationService.sendToUser(expert.userId, ['in_app'], {
          type: 'BID_EVALUATION_STARTED', ...evalTpl,
        }).catch(() => {});
      }
    } catch { /* 通知失败不阻塞评标启动 */ }

    // 启动评标=开标移交待办办结（即时消解，sweep 兜底存量）
    this.resolveHandoverTodo(project.projectManagementItemId);

    return updated;
  }

  /**
   * A-87：确保项目存在 AI 招标要点提取任务并入队 tender 处理，三个调用点共用：
   * - 公告发布钩子（announcement.syncBidProject）——发布即提取，潜在投标人在 BID 阶段可见要点清单；
   * - startEvaluation——评标启动；
   * - rerunAiAnalysis——force=true。
   * 幂等闸：requirements 已提取且无 PENDING bidderResult → 跳过入队（同一项目重复发布不重复入队）。
   * 闸门不能只看 requirements：tender processor 收尾会把全部 PENDING bidderResult 批量入队 bidder
   * 分析，若发布时已提取、启动评标时被闸拦，则 bidder 分析永不入队——启动评标现场刚建 PENDING
   * bidderResult，闸门天然放行，行为与旧内联实现一致。
   * force=true（rerun 语义）：跳过幂等闸；入队失败抛 400 ENQUEUE_FAILED（非 force 仅标 FAILED 不抛，
   * 不阻塞发布/启动评标主流程）。返回 true=已入队，false=幂等跳过或队列不可用（非 force）。
   * force 入队的任务数据带 rerun=true：分析进程把采购文件重新识别一遍——上线前建的任务页上没有逐页来源，
   * 只有这条路能补出来（2026-12-04）；发布 / 启动评标的入队不带，那两处不重新识别。
   */
  async ensureTenderAnalysis(projectId: string, opts?: { force?: boolean }): Promise<boolean> {
    const tenderQueue = this.tenderQueue;
    if (!tenderQueue) {
      if (opts?.force) {
        // 与 rerunAiAnalysis 的 F7 前置闸同口径：force 路径已清空旧结果，必须有人消费，不可假成功
        throw new ServiceUnavailableException({ error: 'AI 分析任务暂时无法提交，请稍后重试或联系系统维护人员', code: 'QUEUE_UNAVAILABLE' });
      }
      this.logger.warn(`tenderQueue 不可用，跳过 AI 分析入队 (project=${projectId})`);
      return false;
    }
    let aiTask = await this.prisma.aiBidAnalysisTask.findUnique({ where: { projectId } });
    if (!aiTask) {
      // N8 同款补建：upsert（update 空分支）——并发双钩子双双 findUnique 落空时，后到方撞
      // projectId @unique 走 update 分支复用对手已建 task，不 P2002 裸 500
      aiTask = await this.prisma.aiBidAnalysisTask.upsert({
        where: { projectId },
        create: { projectId, status: 'PENDING' },
        update: {},
      });
    }
    if (!opts?.force && aiTask.requirements) {
      const pendingBidders = await this.prisma.aiBidderResult.count({
        where: { taskId: aiTask.id, status: 'PENDING' },
      });
      if (pendingBidders === 0) {
        this.logger.log(`AI 招标要点已提取且无待派发投标分析，幂等跳过入队 (project=${projectId}, task=${aiTask.id})`);
        return false;
      }
    }
    // F7：add 前强制 remove——BullMQ 对任意保留状态（含 7 天内 completed）的同 id job 静默去重，
    // 不 remove 的话同 taskId 二次入队会静默 no-op（假成功）。jobId 确定性（tender-<taskId>）
    // 使同一任务至多一个在途 job
    const tenderJobId = `tender-${aiTask.id}`;
    try {
      await tenderQueue.remove(tenderJobId).catch(() => {});
      await tenderQueue.add(
        'process',
        // force（重新分析）带 rerun：分析进程据此把采购文件重新识别一遍，补出逐页来源（条款不重提）
        { taskId: aiTask.id, ...(opts?.force ? { rerun: true } : {}) },
        {
          jobId: tenderJobId,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: { age: 7 * 24 * 3600 },
          removeOnFail: { age: 30 * 24 * 3600 },
        },
      );
      this.logger.log(`AI analysis task ${aiTask.id} enqueued for project ${projectId}`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to enqueue AI analysis task ${aiTask.id}: ${(err as Error).message}`);
      // 入队失败则将任务标记为 FAILED，避免永久 PENDING；原因一并写明（确定的结论，不带阶段）
      await this.prisma.aiBidAnalysisTask.update({
        where: { id: aiTask.id },
        data: { status: 'FAILED', failureReason: 'AI 分析任务未能提交，请重新分析' },
      }).catch(() => {});
      if (opts?.force) {
        throw new BadRequestException({ error: '入队失败，任务已标记为失败', code: 'ENQUEUE_FAILED' });
      }
      return false;
    }
  }

  /**
   * B8 (15.5): 重新触发 AI 分析 — 清除旧结果 → 重置 PENDING → 入队
   */
  async rerunAiAnalysis(projectId: string, actorId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, name: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'EVALUATING') {
      throw new BadRequestException({ error: '项目不在评标阶段，无法重新分析', code: 'PROJECT_NOT_EVALUATING' });
    }

    // 评标产出保护：全量重跑会删表重建 bidderResult（新 cuid），
    // BidRequirementReview 经 onDelete:Cascade 随之级联清空——专家条款标注属评审报告法定披露内容，
    // 不得静默损毁。故已有任何评标产出（条款标注/评分记录/得分点勾选）即禁止全量重跑；
    // 个别供应商分析异常请改用单家重试（retryAiBidders，原行原位重置不删行、不丢标注）。
    const [reviewCount, scoreCount, decisionCount] = await Promise.all([
      this.prisma.bidRequirementReview.count({ where: { projectId } }),
      this.prisma.bidScoreRecord.count({ where: { scoreItem: { projectId } } }),
      this.prisma.bidScorePointDecision.count({ where: { point: { scoreItem: { projectId } } } }),
    ]);
    if (reviewCount > 0 || scoreCount > 0 || decisionCount > 0) {
      throw new ConflictException({
        error: '专家已开始评分（存在条款标注/评分记录），禁止全量重跑 AI 分析；如仅个别供应商分析异常，请改用单家重试（未产生评标记录的供应商不受影响）',
        code: 'EVALUATION_IN_PROGRESS',
      });
    }

    // F7：队列不可用必须拦在清空旧结果之前——否则结果清完无人消费，任务永久 PENDING（假成功停摆）。
    // 旧实现 if (this.tenderQueue) 静默跳过入队并照常返回 { taskId }，属最坏路径
    const tenderQueue = this.tenderQueue;
    if (!tenderQueue) {
      throw new ServiceUnavailableException({ error: 'AI 分析任务暂时无法重新运行，请稍后重试或联系系统维护人员', code: 'QUEUE_UNAVAILABLE' });
    }

    let task = await this.prisma.aiBidAnalysisTask.findUnique({ where: { projectId } });
    // F15：进行中禁重跑——旧实现 PENDING/TENDER_PROCESSING/ANALYZING 照样清空重跑，在途分析被铲
    // （tender/bidder job 撞已删/非 PENDING 行被认领守卫跳过）。频控语义（F19 后终审核定）：worker
    // 存活时非终态闸兼作频控（job 被消费→probe active>0→409）；worker 已死（F19 豁免域）可重复触发，
    // 后果良性（确定性 jobId+remove-first 收敛单 job、认领守卫防双写，仅监督时间线逐次追加）。
    // 只判 findUnique 命中分支——N8 补建自建 task 即 PENDING 不能挡自己；补建竞态窗由认领守卫兜底。
    if (task && ['PENDING', 'TENDER_PROCESSING', 'ANALYZING'].includes(task.status)) {
      // F19（2026-10-28）：停摆豁免——全部 bidderResult PENDING（含 0 家）且队列探测确认无人消费
      // （F14 probeWorkerIdle 同款探测）= 无在途可铲，放行重跑；worker 死亡窗口内卡片「重新分析」
      // 不再被本闸 409 死锁。有 bidder 已启动（非 PENDING）不豁免；probe 异常保守 409。
      const rows = await this.prisma.aiBidderResult.findMany({
        where: { taskId: task.id },
        select: { id: true, status: true },
      });
      const provablyIdle = rows.every((r) => r.status === 'PENDING')
        && await this.probeWorkerIdle(task.status, task.id, rows[0]?.id ?? '');
      if (!provablyIdle) {
        // M2（2026-10-28）：0 家时无可重试家，文案不得引导「单家重试」——该分支=队列繁忙
        // （worker 忙别家，probe active>0），引导稍后再试
        throw new ConflictException({
          error: rows.length === 0
            ? '分析服务繁忙，请稍后再试；持续失败请联系管理员'
            : '分析正在进行，重新分析会清空已有结果；个别供应商异常请点单家重试',
          code: 'TASK_IN_PROGRESS',
        });
      }
    }
    if (!task) {
      // N8：存量项目（先于该特性创建）无任务——与 startEvaluation 同构补建，rerun 即恢复入口。
      // upsert（与 startEvaluation 完全同款）而非裸 create——并发双 rerun 双双
      // findUnique 落空时，后到方撞 projectId @unique 走 update 空分支复用对手已建 task，不 P2002 裸 500
      task = await this.prisma.aiBidAnalysisTask.upsert({
        where: { projectId },
        create: { projectId, status: 'PENDING' },
        update: {},
      });
      const evaluable = await this.prisma.bidSupplier.findMany({
        where: { projectId, decryptStatus: 'SUCCESS', submitStatus: { not: '已撤回' } },
        select: { id: true },
      });
      if (evaluable.length > 0) {
        await this.prisma.aiBidderResult.createMany({
          data: evaluable.map((s) => ({ taskId: task!.id, bidSupplierId: s.id, status: 'PENDING' })),
          skipDuplicates: true,
        });
      }
    }
    const taskId = task.id; // 补建后为非空；const 以便下方事务闭包内保持非空收窄

    // 清除旧结果：bidderResult + report + concordance（cascade 会处理部分）
    await this.prisma.$transaction(async (tx) => {
      await tx.aiBidReport.deleteMany({ where: { taskId } });
      await tx.aiConcordanceResult.deleteMany({ where: { taskId } });
      await tx.aiBidderResult.deleteMany({ where: { taskId } });
      // 重置 task 为 PENDING。只重置状态并清空失败原因——requirements、aiProvenance、llmUsage 都不动
      // （条款不重提，招标阶段的用量与提示词版本记录仍然对应现存条款）。
      // 采购文件的正文由分析进程重新识别后覆盖（入队带 rerun），tenderText / tenderPages 这里不动
      await tx.aiBidAnalysisTask.update({
        where: { id: taskId },
        data: { status: 'PENDING', completedAt: null, failureReason: null },
      });
      // 重新创建 evaluable bidderResult
      const evaluableSuppliers = await tx.bidSupplier.findMany({
        where: { projectId, decryptStatus: 'SUCCESS', submitStatus: { not: '已撤回' } },
        select: { id: true },
      });
      if (evaluableSuppliers.length > 0) {
        await tx.aiBidderResult.createMany({
          data: evaluableSuppliers.map((s) => ({
            taskId,
            bidSupplierId: s.id,
            status: 'PENDING',
          })),
          skipDuplicates: true,
        });
      }
    });

    // 入队 tender 处理（F7：jobId 与 startEvaluation 同源 `tender-${taskId}`——确定性 id 使同一
    // 任务至多一个在途 job；add 前强制 remove，否则 7 天内保留的 completed 同 id job 会让本次
    // add 静默去重——重跑假成功：旧结果已清空、新分析永不出队）
    // A-87：复用 ensureTenderAnalysis——force=true 跳过幂等闸并保留入队失败 400 语义
    await this.ensureTenderAnalysis(projectId, { force: true });

    // 监督日志
    await this.prisma.bidSupervisionLog.create({
      data: { projectId, time: new Date(), role: '系统', target: project.name, action: '重新启动AI辅助分析', result: '旧结果已清除，重新入队', riskFlag: '无' },
    }).catch(() => {});
    // F15：补审计（对齐 retry 的 BID_AI_RETRY_BIDDERS 模式——rerun 是破坏性操作，旧实现零审计）
    if (actorId) {
      await this.prisma.auditLog.create({
        data: { userId: actorId, action: 'BID_AI_RERUN_ANALYSIS', resourceType: `BidProject:${projectId}`, details: { taskId } },
      }).catch(() => {});
    }

    return { taskId };
  }

  /**
   * AI 单家重试：重置 FAILED / 中间态卡住的 bidderResult 并重入队（不清空其它已完成结果）。
   * 不传 bidderResultIds 时重试全部可重试家。worker 无需改动——bidder.processor 按
   * bidderResultId 全流程重跑，收尾 checkTaskCompletion 全部终态后重新生成报告并复位 task 终态。
   */
  async retryAiBidders(projectId: string, bidderResultIds: string[] | undefined, actorId?: string) {
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true, name: true } });
    if (!project) throw new BadRequestException({ error: '项目不存在', message: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'EVALUATING') {
      throw new BadRequestException({ error: '项目不在评标阶段，无法重试 AI 分析', message: '项目不在评标阶段，无法重试 AI 分析', code: 'PROJECT_NOT_EVALUATING' });
    }
    const task = await this.prisma.aiBidAnalysisTask.findUnique({
      where: { projectId },
      select: {
        id: true,
        status: true,
        updatedAt: true,
        completedAt: true,
        bidderResults: {
          select: {
            id: true,
            status: true,
            updatedAt: true,
            failureReason: true,
            bidSupplier: { select: { supplierName: true } },
          },
        },
      },
    });
    if (!task) throw new BadRequestException({ error: '未找到 AI 分析任务', message: '未找到 AI 分析任务', code: 'TASK_NOT_FOUND' });
    if (task.status !== 'ANALYZING' && task.status !== 'COMPLETED_WITH_ERRORS') {
      throw new ConflictException({ error: `当前任务状态（${task.status}）不支持单家重试`, message: `当前任务状态（${task.status}）不支持单家重试`, code: 'TASK_STATE_NOT_RETRYABLE' });
    }
    const nowMs = Date.now();
    const latestActivityMs = resolveLatestAiActivityMs(task.updatedAt, task.bidderResults);
    // M1 + P1-2：FAILED 与真正卡住的家（含全项目零推进的 PENDING，排除健康队列中仍在排队的 PENDING）可单家重试
    const retryable = task.bidderResults.filter(
      (b) => b.status === 'FAILED' || isBidderStuck(b, latestActivityMs, nowMs),
    );
    const targets = bidderResultIds && bidderResultIds.length > 0
      ? retryable.filter((b) => bidderResultIds.includes(b.id))
      : retryable;
    if (targets.length === 0) {
      throw new BadRequestException({ error: '没有可重试的供应商（仅失败或卡住的能重试）', message: '没有可重试的供应商（仅失败或卡住的能重试）', code: 'NO_RETRYABLE_BIDDERS' });
    }

    // F7：队列缺失显式 503——旧实现仅 warn 后照常返回成功，DB 已重置 PENDING/ANALYZING
    // 却无 job 消费，进度卡死在 allPending 停摆（假成功）
    const bidderQueue = this.bidderQueue;
    if (!bidderQueue) {
      throw new ServiceUnavailableException({ error: 'AI 分析任务暂时无法重试，请稍后重试或联系系统维护人员', code: 'QUEUE_UNAVAILABLE' });
    }

    // 顺序：先落库后入队——bidder.processor 认领守卫只认 PENDING 行，先入队会被 worker 抢跑看到
    // FAILED 直接跳过、随后落库的 PENDING 永久无人消费；落库后入队则 worker 拿到 job 时行必为 PENDING。
    await this.prisma.$transaction(async (tx) => {
      await tx.aiBidderResult.updateMany({
        where: { id: { in: targets.map((t) => t.id) } },
        data: { status: 'PENDING', processedAt: null, failureReason: null },
      });
      await tx.aiBidAnalysisTask.update({ where: { id: task.id }, data: { status: 'ANALYZING', completedAt: null } });
    });

    // F7：jobId 确定性化（`bidderResult-${id}`，与 tender.processor 同源）——同一行至多一个 job，
    // 旧时间戳 jobId 在并发重试下会双 job 双跑同一行；add 前强制 remove：BullMQ 对任意保留状态
    // （含 7 天内 completed）的同 id job 静默去重，不 remove 即假成功。入队失败回滚本次重置。
    try {
      for (const t of targets) {
        const jobId = `bidderResult-${t.id}`;
        await bidderQueue.remove(jobId).catch(() => {});
        await bidderQueue.add('process', { bidderResultId: t.id, taskId: task.id }, {
          jobId,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: { age: 7 * 24 * 3600 },
          removeOnFail: { age: 30 * 24 * 3600 },
        });
      }
    } catch (err) {
      this.logger.error(`Failed to enqueue retry for task ${task.id}: ${(err as Error).message}`);
      // 回滚：按「原状态 + 原失败原因」分组还原 targets + task（worker 未消费时 DB 完全复原；若有 job 在
      // remove/add 间隙被抢跑，其后续状态写入会覆盖回滚值，收敛到终态而非停摆）。
      // 上面的重置清掉了失败原因，回滚必须连原因一起还原，否则会留下「失败却没有原因」的行。
      const rollback = new Map<string, { status: AiBidderStatus; failureReason: string | null; ids: string[] }>();
      for (const t of targets) {
        const failureReason = t.failureReason ?? null;
        const key = `${t.status}\u0000${failureReason}`;
        const group = rollback.get(key) ?? { status: t.status, failureReason, ids: [] };
        group.ids.push(t.id);
        rollback.set(key, group);
      }
      for (const { status, failureReason, ids } of rollback.values()) {
        await this.prisma.aiBidderResult.updateMany({ where: { id: { in: ids } }, data: { status, failureReason } }).catch(() => {});
      }
      await this.prisma.aiBidAnalysisTask.update({
        where: { id: task.id },
        data: { status: task.status, completedAt: task.completedAt ?? null },
      }).catch(() => {});
      throw new BadRequestException({ error: '入队失败，请稍后重试', code: 'ENQUEUE_FAILED', message: '入队失败，请稍后重试' });
    }

    await this.prisma.bidSupervisionLog.create({
      data: { projectId, time: new Date(), role: '系统', target: project.name, action: '重试AI辅助分析', result: `${targets.length}家：${targets.map((t) => t.bidSupplier.supplierName).join('、')}`, riskFlag: '无' },
    }).catch(() => {});
    if (actorId) {
      await this.prisma.auditLog.create({
        data: { userId: actorId, action: 'BID_AI_RETRY_BIDDERS', resourceType: `BidProject:${projectId}`, details: { bidderResultIds: targets.map((t) => t.id) } },
      }).catch(() => {});
    }
    return { retried: targets.map((t) => ({ id: t.id, name: t.bidSupplier.supplierName })) };
  }

  /**
   * 重新生成 AI 辅助分析报告（2026-12-03）：收尾时报告那一步出错后的单独重做入口。
   * 只用各家已入库的分析结果重新拼报告文档——不调模型、不重读标书、不改任何一家的分析结果，
   * 所以不看专家有没有开始评标（「重新分析」清空重建才有那道闸），同步完成。
   * 写法与分析进程收尾共用 AiReportWriterService；经 ModuleRef 取（同 fireIntentSweep 的做法）。
   * 任务行的更新带「仍是结束态」的条件：与单家重试同时发生时不把已经回到进行中的任务改回结束态。
   */
  async regenerateAiReport(projectId: string, actorId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, name: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'EVALUATING') {
      throw new BadRequestException({ error: '项目不在评标阶段，无法重新生成报告', code: 'PROJECT_NOT_EVALUATING' });
    }

    const task = await this.prisma.aiBidAnalysisTask.findUnique({
      where: { projectId },
      include: { bidderResults: { select: { status: true } } },
    });
    if (!task) throw new BadRequestException({ error: '未找到 AI 分析任务', code: 'TASK_NOT_FOUND' });
    if (['PENDING', 'TENDER_PROCESSING', 'ANALYZING'].includes(task.status)) {
      throw new ConflictException({ error: '分析尚未结束，报告会在分析结束后自动生成', code: 'TASK_IN_PROGRESS' });
    }
    if (!AI_TASK_ENDED_STATUSES.includes(task.status as (typeof AI_TASK_ENDED_STATUSES)[number])) {
      // 招标文件那一步没过：没有可生成报告的分析结果，这句话不能说成「会在结束后自动生成」
      throw new ConflictException({ error: '分析任务没有完成，没有可生成报告的分析结果；请重新分析', code: 'AI_REPORT_NOT_GENERATABLE' });
    }
    const rows = task.bidderResults;
    const completed = rows.filter((r) => r.status === 'COMPLETED').length;
    const hasFailed = rows.some((r) => r.status === 'FAILED');
    if (rows.some((r) => r.status !== 'COMPLETED' && r.status !== 'FAILED')) {
      throw new ConflictException({ error: '仍有供应商的分析没有结束，报告会在全部分析结束后自动生成', code: 'TASK_IN_PROGRESS' });
    }
    const report = await this.prisma.aiBidReport.findUnique({
      where: { taskId: task.id },
      select: { docxFileId: true },
    });
    // 报告没生成的两种现场：任务行带着收尾留下的原因；或者任务行没有原因、报告行却没有文档编号（存量残缺）。
    // 以任务行的原因为准——单家重试途中收尾报告出错时，报告行还留着上一轮的文档编号
    if (!task.failureReason && report?.docxFileId) {
      throw new ConflictException({ error: '分析报告已生成，无需重新生成；如需重做请点重新分析', code: 'AI_REPORT_ALREADY_GENERATED' });
    }
    if (completed < AI_REPORT_MIN_COMPLETED_BIDDERS) {
      throw new BadRequestException({ error: '已完成的供应商不足 2 家，无法生成报告', code: 'AI_REPORT_NOT_GENERATABLE' });
    }

    const writer = this.moduleRef.get(AiReportWriterService, { strict: false });
    let fileAssetId: string;
    try {
      ({ fileAssetId } = await writer.writeReport(task.id));
      await this.prisma.aiBidAnalysisTask.updateMany({
        where: { id: task.id, status: { in: [...AI_TASK_ENDED_STATUSES] } },
        data: { status: hasFailed ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED', failureReason: null },
      });
    } catch (e) {
      // 报告还是没生成：原因写回任务行（进度卡带出；同样只改仍是结束态的任务），原始报错只进日志
      const reason = reportFailureReasonFor(e);
      this.logger.error(`AI 分析报告重新生成失败（任务 ${task.id}）: ${e instanceof Error ? e.stack : e}`);
      await this.prisma.aiBidAnalysisTask.updateMany({
        where: { id: task.id, status: { in: [...AI_TASK_ENDED_STATUSES] } },
        data: { status: 'COMPLETED_WITH_ERRORS', failureReason: reason },
      }).catch(() => undefined);
      await this.prisma.bidSupervisionLog.create({
        data: { projectId, time: new Date(), role: '系统', target: project.name, action: '重新生成AI辅助分析报告', result: `报告仍未生成（${reason}）`, riskFlag: '无', operatorId: actorId || null },
      }).catch(() => undefined);
      throw new InternalServerErrorException({ error: reason, code: 'AI_REPORT_REGENERATE_FAILED' });
    }

    await this.prisma.bidSupervisionLog.create({
      // 这一行的角色写「系统」是因为动作由系统替人完成；经手的是谁记在操作人上（没生成时审计不记，这一行就是唯一的经手人）
      data: { projectId, time: new Date(), role: '系统', target: project.name, action: '重新生成AI辅助分析报告', result: '分析结果未变动，报告已重新生成', riskFlag: '无', operatorId: actorId || null },
    }).catch(() => undefined);
    if (actorId) {
      await this.prisma.auditLog.create({
        data: { userId: actorId, action: 'BID_AI_REGENERATE_REPORT', resourceType: `BidProject:${projectId}`, details: { taskId: task.id } },
      }).catch(() => undefined);
    }
    return { taskId: task.id, docxFileId: fileAssetId };
  }

  /**
   * AI 辅助评标进度聚合（:3007 评标管理进度卡片轮询，3s）。
   * 异常判定在后端完成：FAILED / 中间态停摆 / task FAILED / workerIdle（队列探测：无人消费，
   * F14 即时判定）/ allPending（30 分钟停摆兜底，疑似 worker 未运行）/ 收尾时报告没生成（任务行带原因）。
   * `now` 可注入以便测试。
   */
  async getAiAnalysisProgress(projectId: string, now: Date = new Date()) {
    const emptyAnomaly = {
      hasAnomaly: false,
      failedNames: [] as string[],
      stuckNames: [] as string[],
      taskFailed: false,
      taskFailureReason: null as string | null,
      failedReasons: [] as string[],
      reportFailed: false,
      reportFailureReason: null as string | null,
      allPending: false,
      workerIdle: false,
    };
    const task = await this.prisma.aiBidAnalysisTask.findUnique({
      where: { projectId },
      select: {
        id: true,
        status: true,
        updatedAt: true,
        failureReason: true,
        tenderPages: true,
        aiProvenance: true,
        bidderResults: {
          select: {
            id: true,
            bidSupplierId: true,
            status: true,
            updatedAt: true,
            failureReason: true,
            bidSupplier: { select: { supplierName: true } },
          },
        },
      },
    });
    if (!task) {
      return { exists: false, taskStatus: null, updatedAt: null, total: 0, completed: 0, failed: 0, bidders: [], anomaly: emptyAnomaly, ocrAttention: null };
    }
    const nowMs = now.getTime();
    const isStuck = (d: Date | null) => !!d && nowMs - new Date(d).getTime() > AI_STUCK_THRESHOLD_MS;
    const latestActivityMs = resolveLatestAiActivityMs(task.updatedAt, task.bidderResults);
    const failed = task.bidderResults.filter((b) => b.status === 'FAILED');
    // M1 + P1-2：健康队列排队中的 PENDING 不误报卡住；中间态超时与全项目零推进的 M1 混合态仍报 stuckNames
    const stuck = task.bidderResults.filter((b) => isBidderStuck(b, latestActivityMs, nowMs));
    const taskFailed = task.status === 'FAILED';
    const completedRows = task.bidderResults.filter((b) => b.status === 'COMPLETED');
    const allPending = !taskFailed
      && ['PENDING', 'TENDER_PROCESSING', 'ANALYZING'].includes(task.status)
      && task.bidderResults.length > 0
      && task.bidderResults.every((b) => b.status === 'PENDING')
      && isStuck(task.updatedAt);
    // F14：workerIdle 即时判定——「task 非终态 && 全 bidder PENDING」且停摆超宽限窗
    // （30s，覆盖 task 行先建、job 后 add 的入队竞态）即探测队列，不再干等 30 分钟 allPending。
    // 30 分钟 allPending 口径原样保留作兜底（队列未注入/Redis 异常时的回退）。
    let workerIdle = false;
    const allBidderPending = task.bidderResults.length > 0 && task.bidderResults.every((b) => b.status === 'PENDING');
    if (!taskFailed
      && ['PENDING', 'TENDER_PROCESSING', 'ANALYZING'].includes(task.status)
      && allBidderPending
      && task.updatedAt
      && now.getTime() - new Date(task.updatedAt).getTime() > AI_WORKER_IDLE_GRACE_MS) {
      workerIdle = await this.probeWorkerIdle(task.status, task.id, task.bidderResults[0].id);
    }
    // 收尾时报告没生成：分析进程把原因落在任务行的 failureReason 列（2026-12-02 起）。只在结束态认——
    // 单家重试途中任务行还带着上一次的原因；任务本身失败（招标文件那一步）的原因走下面的 taskFailureReason
    const taskEnded = AI_TASK_ENDED_STATUSES.includes(task.status as (typeof AI_TASK_ENDED_STATUSES)[number]);
    const reportFailureReason = taskEnded ? task.failureReason ?? null : null;
    // 存量残缺（2026-12-02 之前收尾时报告出错只打告警、任务行不留原因）：任务已结束、完成满 2 家——收尾走到这一步
    // 本该出报告——报告行却没有文档。同样算报告没生成，原因留空（卡片另有一句兜底）；「重新生成报告」接口认这种现场。
    // 任务行有原因时不另查：那已经是报告没生成，原因以任务行为准
    let reportMissing = false;
    if (taskEnded && !reportFailureReason && completedRows.length >= AI_REPORT_MIN_COMPLETED_BIDDERS) {
      const report = await this.prisma.aiBidReport.findUnique({
        where: { taskId: task.id },
        select: { docxFileId: true },
      });
      reportMissing = !report?.docxFileId;
    }
    const reportFailed = reportFailureReason !== null || reportMissing;
    const anomaly = {
      hasAnomaly: failed.length > 0 || stuck.length > 0 || taskFailed || allPending || workerIdle || reportFailed,
      failedNames: failed.map((b) => b.bidSupplier.supplierName),
      stuckNames: stuck.map((b) => b.bidSupplier.supplierName),
      taskFailed,
      // 失败原因：任务级只在任务失败时带出；供应商级取失败家的原因，去重保序（没留下原因的家不占位）
      taskFailureReason: taskFailed ? task.failureReason ?? null : null,
      failedReasons: [...new Set(failed.map((b) => b.failureReason).filter((r): r is string => !!r))],
      // 报告没生成的原因（已完成的分析结果不受影响）；存量残缺没有原因可带，留空
      reportFailed,
      reportFailureReason,
      allPending,
      workerIdle,
    };
    const ocrAttention = buildOcrAttention({
      tenderPages: task.tenderPages,
      aiProvenance: task.aiProvenance,
      bidders: task.bidderResults
        .filter((b) => b.status !== 'FAILED')
        .map((b) => ({
          bidderResultId: b.id,
          supplierId: b.bidSupplierId,
          supplierName: b.bidSupplier.supplierName,
        })),
    });
    return {
      exists: true,
      taskStatus: task.status,
      updatedAt: task.updatedAt?.toISOString() ?? null,
      total: task.bidderResults.length,
      completed: completedRows.length,
      failed: failed.length,
      bidders: task.bidderResults.map((b) => ({
        id: b.id,
        bidSupplierId: b.bidSupplierId,
        name: b.bidSupplier.supplierName,
        status: b.status,
        updatedAt: b.updatedAt.toISOString(),
      })),
      anomaly,
      ocrAttention,
    };
  }

  /**
   * F14：探测本项目 AI job 是否无人消费（疑似 worker 未运行）——精确、即时、无跨项目误报。
   * 判定顺序（counts 先行：worker 忙别家时 active>0 属正常排队，不报；直接按本项目 job=waiting
   * 判会把「排队中」误报成「无 worker」）：
   * 1. `getJobCounts()`：active>0 → worker 活着（消费本项目或别家）→ 不报；
   *    active===0 且 waiting+delayed>0 → 全队列确无消费 → 报。
   * 2. 全队列空 → 查本项目确定性 jobId（F7 约定）：查不到 = 从未入队（无人会消费）→ 报；
   *    查到（completed/failed 保留期内）= 状态推进滞后 → 不报。
   * 队列未注入（@Optional，单测环境）或 Redis 异常 → false，由 30 分钟 allPending 口径兜底。
   */
  private async probeWorkerIdle(taskStatus: string, taskId: string, firstBidderResultId: string): Promise<boolean> {
    try {
      // PENDING/TENDER_PROCESSING：tender job 待消费；ANALYZING：tender 已完、bidder jobs 待消费
      const queue = taskStatus === 'ANALYZING' ? this.bidderQueue : this.tenderQueue;
      if (!queue) return false;
      const counts = await queue.getJobCounts();
      if ((counts?.active ?? 0) > 0) return false;
      if ((counts?.waiting ?? 0) + (counts?.delayed ?? 0) > 0) return true;
      const jobId = taskStatus === 'ANALYZING' ? `bidderResult-${firstBidderResultId}` : `tender-${taskId}`;
      const job = await queue.getJob(jobId);
      return !job;
    } catch {
      return false;
    }
  }

  /**
   * F12：官方口径实时排名预览——与 generateEvaluationResults 同一聚合纯函数
   * （aggregateSupplierScores），供前端排名区在结果未生成时按官方口径预览（去极值/公式价格分/
   * 废标置后），替代旧的「正选百分制原始均分」预览。只读、无副作用：
   * 不跑 syncMultiRoundPrices（写库）、不写异常低价监督日志；生成路径的 F11
   * CEILING_PRICE_REQUIRED 400 在此降级为响应字段 priceFormulaError（预览恰在最需指引时不能死）。
   * 与生成时刻的已知差异：passFail 动态判废（评分项通过性）不预判——只做超限价判废（同源
   * getOverCeilingSuppliers）与 invalid 过滤，评分仍在进行中本就无法终判。
   */
  async getLiveOfficialScores(projectId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      include: { suppliers: { select: { id: true, supplierName: true, decryptStatus: true, submitStatus: true, confirmStatus: true, bidValidity: true } } },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    const activeSuppliers = project.suppliers.filter(
      s => s.decryptStatus === 'SUCCESS' && s.submitStatus !== '已撤回' && s.confirmStatus === 'CONFIRMED' && s.bidValidity !== 'invalid',
    );

    // 价格块（与 generate 同源：PRICE 项 → 唱标/最终轮报价 → 公式分）
    const priceItems = await this.prisma.bidScoreItem.findMany({
      where: { projectId, category: 'PRICE' },
      select: { id: true, maxScore: true },
    });
    const priceItemIds = new Set(priceItems.map(pi => pi.id));
    // bug#140a：通过性项 id 集——聚合层按 (专家,供应商) 对排除资格短路豁免专家（与 generate 同口径）
    const passFailItemIds = new Set((await this.prisma.bidScoreItem.findMany({
      where: { projectId, category: { in: ['QUALIFICATION', 'RESPONSIVE'] } },
      select: { id: true },
    })).map(i => i.id));
    const [openingRecs, amountUnitMap] = await Promise.all([
      this.prisma.bidOpeningRecord.findMany({
        where: { projectId, bidSupplierId: { in: activeSuppliers.map(s => s.id) } },
        select: { bidSupplierId: true, amount: true },
      }),
      // 唱标金额单位：dual-v2 万元换算为元，与 ceilingPrice/公式元口径对齐（同 generateEvaluationResults）
      resolveOpeningAmountUnitMap(this.prisma, projectId),
    ]);
    const bidPrices = new Map<string, number>();
    for (const r of openingRecs) {
      if (r.amount) {
        const unit = (r.bidSupplierId ? amountUnitMap.get(r.bidSupplierId) : null) ?? null;
        const price = parseAmountToYuan(r.amount, { unitHint: unit })
          ?? parseFloat(String(r.amount).replace(/,/g, ''));
        if (!isNaN(price) && price >= 0) bidPrices.set(r.bidSupplierId!, price);
      }
    }
    const ceilingPrice = project.ceilingPrice ? Number(project.ceilingPrice) : null;
    let formulaPriceScores = new Map<string, number>();
    let priceFormulaError: string | null = null;
    if (priceItems.length > 0 && project.priceFormulaConfig) {
      const config = project.priceFormulaConfig as any;
      if ((config.formulaType === 'benchmark_deviation' || config.formulaType === 'ratio') && !(ceilingPrice && ceilingPrice > 0)) {
        priceFormulaError = '价格分公式为基准价偏离法/比例法，但项目未设置最高限价——价格分无法计算。请先在采购管理工作台设置最高限价，或将价格分公式改为最低评标价法';
      } else {
        const priceMaxTotal = priceItems.reduce((s, i) => s + Number(i.maxScore), 0);
        formulaPriceScores = this.priceFormula.calculate(config, bidPrices, ceilingPrice, priceMaxTotal);
      }
    }

    // 评分记录（正选专家，与 generate 同批查口径）
    const activeSupplierIds = activeSuppliers.map(s => s.id);
    const allScoreRecords = activeSupplierIds.length > 0
      ? await this.prisma.bidScoreRecord.findMany({
          where: { supplierId: { in: activeSupplierIds }, expert: { projectId, expertRole: '正选' } },
          select: { supplierId: true, expertId: true, scoreItemId: true, score: true, passed: true },
        })
      : [];
    const recordsBySupplier = new Map<string, { expertId: string; scoreItemId: string; score: any; passed?: boolean | null }[]>();
    for (const r of allScoreRecords) {
      const list = recordsBySupplier.get(r.supplierId) ?? [];
      list.push({ expertId: r.expertId, scoreItemId: r.scoreItemId, score: r.score, passed: r.passed });
      recordsBySupplier.set(r.supplierId, list);
    }

    // 超限价判废（与 generate 同源；passFail 动态判废不预判，见 doc 注）
    const passFailVerdicts = new Map<string, boolean>();
    if (ceilingPrice != null
        && ((priceItems.length > 0 && project.priceFormulaConfig) || project.procurementMethod === '谈判采购')) {
      for (const sid of this.priceFormula.getOverCeilingSuppliers(bidPrices, ceilingPrice)) {
        passFailVerdicts.set(sid, true);
      }
    }

    // P3-15：回避排除数据——对该供应商申报回避的专家不进聚合（可评集合=聚合集合）
    const conflictRows = await this.prisma.bidExpert.findMany({
      where: { projectId, expertRole: '正选', conflictedSupplierIds: { not: Prisma.DbNull } },
      select: { id: true, conflictedSupplierIds: true },
    });
    const expertConflicts = new Map<string, Set<string>>();
    for (const e of conflictRows) {
      const ids = parseConflictedIds(e.conflictedSupplierIds);
      if (ids.length > 0) expertConflicts.set(e.id, new Set(ids));
    }
    const ranked = aggregateSupplierScores({
      activeSuppliers,
      recordsBySupplier,
      formulaPriceScores,
      priceItemIds,
      passFailItemIds, // bug#140a：聚合层按 (专家,供应商) 对排除资格短路豁免专家
      expertConflicts, // P3-15：回避专家评分不进聚合（预览与正式结果同源）
      passFailVerdicts,
      bidPrices,
      isNegotiation: project.procurementMethod === '谈判采购',
      trimOutliers: project.scoreTrimEnabled ?? true,
    });
    return {
      results: ranked.map((r, index) => ({ ...r, rank: index + 1 })),
      priceFormulaError,
    };
  }

  async getOpeningSession(projectId: string) {
    return this.prisma.bidOpeningSession.findUnique({ where: { projectId } });
  }

  // P3-28（2026-11-20 用户裁定删除）：claimActiveHost/releaseActiveHost「主持人操作权互斥」
  // 机制整体移除——2026-07-29（892b64616）引入后前端从未接线、activeHostId 不被任何业务
  // 写路径检查（从不锁门的锁）；数据层并发防护（解密原子抢占/唱标 LOCKED/结果行锁）独立完备。
  // 未来若需主持端互斥提示，走 WS presence 方案，勿复活 DB 锁。

  /** 暂停开标：冻结解密窗口倒计时，暂停期间拒绝解密。 */
  async pauseOpening(projectId: string, actorId?: string, reason?: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId }, select: { stage: true, name: true, projectManagementItemId: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '仅开标阶段可暂停', code: 'PROJECT_NOT_OPENING' });
    }

    const session = await this.prisma.bidOpeningSession.findUnique({ where: { projectId } });
    if (!session) throw new BadRequestException({ error: '开标会话不存在', code: 'SESSION_NOT_FOUND' });
    if (session.pausedAt) throw new BadRequestException({ error: '开标已处于暂停状态', code: 'ALREADY_PAUSED' });

    const now = new Date();
    await this.prisma.bidOpeningSession.update({
      where: { projectId },
      data: { pausedAt: now, ...(reason ? { pauseReason: reason } : {}) },
    });

    const resultText = reason ? `暂停原因: ${reason}。解密窗口倒计时已冻结` : '解密窗口倒计时已冻结，解密操作被禁止';
    await this.prisma.bidSupervisionLog.create({
      data: { projectId, time: now, role: '开标主持人', target: project.name,
        action: '暂停开标', result: reason ? `暂停原因: ${reason}。解密窗口倒计时已冻结` : '解密窗口倒计时已冻结，解密操作被禁止', riskFlag: '中风险' },
    }).catch(() => {});
    if (actorId) {
      await this.prisma.auditLog.create({
        data: { userId: actorId, action: 'BID_OPENING_PAUSED', resourceType: `BidProject:${projectId}`, details: { pausedAt: now.toISOString(), reason } },
      }).catch(() => {});
    }

    this.gateway?.notifySupervisionLog(projectId, { role: '开标主持人', action: '暂停开标', target: project.name, result: resultText, riskFlag: '中风险' });

    // 2026-10-23 现场异常触达：暂停后通知 PMI 创建人（:3005 站内+WS 弹窗，深链开标确认面板）。
    // 口径同 2026-10-09 裁定：只发创建人，无宿主 PMI/创建人停用 → 宁可不发不回退；
    // 通知失败不阻塞暂停（吞错留痕，同 completeOpening 惯例）。
    try {
      const creatorId = await resolveProjectCreatorId(this.prisma, project.projectManagementItemId);
      if (creatorId) {
        const tpl = renderNotificationPayload('BID_OPENING_PAUSED', {
          projectName: project.name,
          reason,
          projectManagementItemId: project.projectManagementItemId ?? undefined,
        })!;
        await this.notificationService.sendToUser(creatorId, ['in_app'], { type: 'BID_OPENING_PAUSED', ...tpl });
      }
    } catch (e) {
      this.logger.warn(`暂停通知发送失败 project=${projectId}: ${String(e)}`);
    }

    return { paused: true, pausedAt: now.toISOString() };
  }

  /** 恢复开标：解冻解密窗口，补偿暂停时长到 decryptWindowEnd。 */
  async resumeOpening(projectId: string, actorId?: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId }, select: { stage: true, name: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '仅开标阶段可恢复', code: 'PROJECT_NOT_OPENING' });
    }

    const session = await this.prisma.bidOpeningSession.findUnique({ where: { projectId } });
    if (!session) throw new BadRequestException({ error: '开标会话不存在', code: 'SESSION_NOT_FOUND' });
    if (!session.pausedAt) throw new BadRequestException({ error: '开标未处于暂停状态', code: 'NOT_PAUSED' });

    const now = new Date();
    const pausedMs = now.getTime() - new Date(session.pausedAt).getTime();
    const newTotalPausedMs = (session.totalPausedMs ?? 0) + pausedMs;
    const newEnd = new Date(session.decryptWindowEnd.getTime() + pausedMs);

    await this.prisma.bidOpeningSession.update({
      where: { projectId },
      data: {
        pausedAt: null,
        totalPausedMs: newTotalPausedMs,
        decryptWindowEnd: newEnd,
        remainingSeconds: Math.max(0, Math.floor((newEnd.getTime() - now.getTime()) / 1000)),
      },
    });

    await this.prisma.bidSupervisionLog.create({
      data: { projectId, time: now, role: '开标主持人', target: project.name,
        action: '恢复开标', result: `暂停时长 ${Math.round(pausedMs / 1000)} 秒，窗口已补偿延长`, riskFlag: '中风险' },
    }).catch(() => {});
    if (actorId) {
      await this.prisma.auditLog.create({
        data: { userId: actorId, action: 'BID_OPENING_RESUMED', resourceType: `BidProject:${projectId}`, details: { pausedMs, totalPausedMs: newTotalPausedMs } },
      }).catch(() => {});
    }

    this.gateway?.notifySupervisionLog(projectId, { role: '开标主持人', action: '恢复开标', target: project.name, result: `暂停 ${Math.round(pausedMs / 1000)}s，窗口已补偿延长`, riskFlag: '中风险' });
    return { resumed: true, pausedMs, totalPausedMs: newTotalPausedMs, newDecryptWindowEnd: newEnd.toISOString() };
  }

  async listExperts(projectId: string, callerRole?: string) {
    // 评委名单保密（招标投标法第37条——名单在中标结果确定前保密）。
    // 评标启动前（DOWNLOAD/SUBMIT/OPENING）leader/staff 不得查看；admin/bid_host 与
    // EVALUATING 及以后放行。callerRole 缺省（内部直调）向后兼容放行。
    if (callerRole && ['leader', 'staff'].includes(callerRole)) {
      const project = await this.prisma.bidProject.findUnique({
        where: { id: projectId },
        select: { stage: true },
      });
      if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
      if (['DOWNLOAD', 'SUBMIT', 'OPENING'].includes(project.stage)) {
        throw new ForbiddenException({
          error: '启动评标前评标专家名单保密，启动评标后可查看',
          code: 'EXPERTS_CONFIDENTIAL',
        });
      }
    }
    // 名册除名口径（2026-10-27）：已婉拒专家不在本项目名册中，同 getBidProjectDetail 源头过滤
    return this.prisma.bidExpert.findMany({ where: { projectId, invitationStatus: { not: 'declined' } }, include: { scoreRecords: true } });
  }

  /**
   * 异常低价检测——在评标启动时执行（而非结果生成时），
   * 让评标委员会在评分前知晓异常报价，可要求供应商书面说明。
   * 触发条件：有效报价 >= 3 家；阈值：报价低于均值 70%（与 generateEvaluationResults 一致）。
   */
  private async checkAbnormalLowPrices(projectId: string, activeSupplierIds: string[]): Promise<void> {
    const [openingRecs, amountUnitMap] = await Promise.all([
      this.prisma.bidOpeningRecord.findMany({
        where: { projectId, bidSupplierId: { in: activeSupplierIds } },
        select: { bidSupplierId: true, amount: true },
      }),
      // 唱标金额单位：dual-v2 万元统一换算为元后求均值（混合轨道均值失真会误报/漏报异常低价）
      resolveOpeningAmountUnitMap(this.prisma, projectId),
    ]);
    const prices: { supplierId: string; price: number }[] = [];
    for (const r of openingRecs) {
      if (r.amount) {
        const unit = (r.bidSupplierId ? amountUnitMap.get(r.bidSupplierId) : null) ?? null;
        const price = parseAmountToYuan(r.amount, { unitHint: unit })
          ?? parseFloat(String(r.amount).replace(/,/g, ''));
        if (!isNaN(price) && price >= 0 && r.bidSupplierId) {
          prices.push({ supplierId: r.bidSupplierId, price });
        }
      }
    }
    if (prices.length < 3) return; // 与 generateEvaluationResults 既有门槛一致（validPrices.length >= 3）
    const avgPrice = prices.reduce((s, p) => s + p.price, 0) / prices.length;
    if (avgPrice <= 0) return;

    for (const { supplierId, price } of prices) {
      if (price < avgPrice * 0.7) {
        // 低于均值 30%
        const supplier = await this.prisma.bidSupplier.findUnique({
          where: { id: supplierId },
          select: { supplierName: true },
        });
        const supplierName = supplier?.supplierName ?? supplierId;
        await this.prisma.bidSupervisionLog
          .create({
            data: {
              projectId,
              time: new Date(),
              role: '系统',
              target: supplierName,
              action: '异常低价告警（启动评标）',
              result: `报价 ¥${price} 显著低于有效报价均值 ¥${avgPrice.toFixed(2)}（偏离 ${((1 - price / avgPrice) * 100).toFixed(1)}%），请评标委员会要求该供应商作出书面说明`,
              riskFlag: '高风险',
            },
          })
          .catch(() => {});
        this.gateway?.notifyAnomaly(projectId, {
          type: 'abnormal_low_price',
          supplierId,
          supplierName,
          detail: `报价 ¥${price} 低于均值 ¥${avgPrice.toFixed(2)} 共 ${((1 - price / avgPrice) * 100).toFixed(1)}%`,
          severity: 'warning',
        });
      }
    }
  }

  async listScores(projectId: string) {
    const records = await this.prisma.bidScoreRecord.findMany({
      where: { expert: { projectId } },
      include: { expert: true, scoreItem: true },
    });

    // 配置开关：评标期间对主持端匿名化专家身份。
    // 默认开启（显式 =false 才关闭）；标签按 expertId 排序稳定编号，与 getProject 口径一致。
    const anonymize = process.env.EXPERT_SCORE_ANONYMIZED_DURING_EVAL !== 'false';
    if (!anonymize) return records;

    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, experts: { select: { id: true, reportConfirmed: true } } },
    });
    const allConfirmed = project?.experts.every(e => e.reportConfirmed) ?? false;
    if (project?.stage === 'EVALUATING' && !allConfirmed) {
      const anonLabel = new Map(
        [...project.experts].map(e => e.id).sort().map((id, i) => [id, `专家 ${i + 1}`]),
      );
      return records.map(r => ({
        ...r,
        expertId: null,
        expert: { ...r.expert, expertName: anonLabel.get(r.expert.id) ?? '专家', id: null },
      }));
    }
    return records;
  }

  /** 评分修订历史（防篡改取证） */
  async getScoreHistory(projectId: string) {
    const experts = await this.prisma.bidExpert.findMany({
      where: { projectId },
      select: { id: true, expertName: true },
    });
    const expertMap = new Map(experts.map(e => [e.id, e.expertName]));
    const records = await this.prisma.bidScoreRecordHistory.findMany({
      where: { expertId: { in: experts.map(e => e.id) } },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    return records.map(r => ({
      ...r,
      expertName: expertMap.get(r.expertId) ?? r.expertId,
      score: Number(r.score),
    }));
  }

  listClarifications(projectId: string) {
    return this.prisma.bidClarification
      .findMany({ where: { projectId }, orderBy: { createdAt: 'asc' } })
      .then((rows) => rows.map((r) => this.stripClarificationSignature(r)));
  }

  /** A-143：列表响应只留签名摘要（algorithm/certSn/verifiedAt），不回传 payload 全串 */
  private stripClarificationSignature<T extends { replySignature: unknown }>(row: T) {
    const sig = row.replySignature as { algorithm?: string; certSn?: string; verifiedAt?: string } | null;
    return { ...row, replySignature: sig ? { algorithm: sig.algorithm, certSn: sig.certSn, verifiedAt: sig.verifiedAt } : null };
  }

  async replyClarification(projectId: string, cid: string, actorName: string, dto: ReplyClarificationDto) {
    // 阶段门控 — 归档后不可回复澄清
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (project?.stage === 'ARCHIVED') {
      throw new BadRequestException({ error: '项目已归档，无法回复澄清', code: 'PROJECT_ARCHIVED' });
    }
    // 归属校验：IDOR 防护（项目 A 路径不可回复项目 B 澄清）
    const existing = await this.prisma.bidClarification.findFirst({ where: { id: cid, projectId } });
    if (!existing) {
      throw new BadRequestException({ error: '澄清不存在或不属于此项目', code: 'CLARIFICATION_NOT_IN_PROJECT' });
    }

    if (existing.type === 'clarification') {
      // A-143：在线答复归供应商门户（SM2 签名）；主持端仅「离线答复登记」降级通道
      if (dto.channel !== 'offline' || !dto.offlineReason?.trim()) {
        throw new BadRequestException({
          error: '评标澄清答复已迁移供应商门户在线签名提交；线下书面/电话答复请走「离线答复登记」（channel=offline + offlineReason）',
          code: 'ONLINE_REPLY_SUPPLIER_ONLY',
        });
      }
      if (existing.replyChannel === 'online') {
        throw new ConflictException({ error: '供应商已在线签名答复，不可覆盖', code: 'ONLINE_REPLY_LOCKED' });
      }
    }
    // 按澄清类型分别构造写入数据，使联合类型与各分支字段约束一致。
    const data = existing.type === 'clarification'
      ? {
          reply: dto.reply,
          status: dto.status || '已回复',
          replyChannel: 'offline' as const,
          replySignature: Prisma.DbNull,
          replyByName: actorName,
          replyOfflineReason: dto.offlineReason!.trim(),
        }
      : { reply: dto.reply, status: dto.status || '已回复' };

    let result;
    if (existing.type === 'clarification') {
      // TOCTOU 防护：上方 existing 快照与写入之间供应商可能已
      // 在线签名答复——无条件 update 会用 DbNull 抹掉其 SM2 签名证据。条件 updateMany
      // 仅在尚无 online 答复（replyChannel null/offline）时可写，count=0 → 409。
      const written = await this.prisma.bidClarification.updateMany({
        where: { id: cid, OR: [{ replyChannel: null }, { replyChannel: 'offline' }] },
        data,
      });
      if (written.count === 0) {
        throw new ConflictException({ error: '供应商已在线签名答复，不可覆盖', code: 'ONLINE_REPLY_LOCKED' });
      }
      // updateMany 不回行——重取供返回
      result = await this.prisma.bidClarification.findUnique({ where: { id: cid } });
    } else {
      result = await this.prisma.bidClarification.update({ where: { id: cid }, data });
    }
    // emit real-time reply（host/experts 房定向，投标人不可见——见 gateway 注记）
    this.gateway?.notifyClarificationReplied(projectId, {
      id: cid,
      replier: existing.type === 'clarification' ? 'host-offline' : 'host',
      replyPreview: dto.reply.slice(0, 60),
    });
    return this.stripClarificationSignature(result!);
  }

  // 澄清问题手动发起；summarizeReply 保留回复摘要功能。

  /** AI 提炼回复要点 → 写入 BidClarification.aiSummary（供全体评委速读） */
  async summarizeClarification(projectId: string, cid: string) {
    const c = await this.prisma.bidClarification.findFirst({ where: { id: cid, projectId } });
    if (!c || !c.reply) {
      throw new BadRequestException({ error: '澄清不存在或尚未回复', code: 'NO_REPLY' });
    }
    const result = this.clarificationAi ? await this.clarificationAi.summarizeReply(c.question, c.reply) : null;
    if (!result) return { summary: null, keyPoints: [] };
    const aiSummary = `${result.summary}\n${result.keyPoints.map((k) => `· ${k}`).join('\n')}`;
    await this.prisma.bidClarification.update({ where: { id: cid }, data: { aiSummary } });
    return { ...result, aiSummary };
  }

  async createClarification(projectId: string, dto: CreateClarificationDto, actorId?: string) {
    // 阶段门控 — 归档后不可发起澄清
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (project?.stage === 'ARCHIVED') {
      throw new BadRequestException({ error: '项目已归档，无法发起澄清', code: 'PROJECT_ARCHIVED' });
    }

    // F3：前端契约统一传 BidSupplier.id（行 id）。校验归属本项目，
    // 并转换为行上的 Supplier.id 落库（BidClarification.supplierId 是 FK→Supplier，
    // 直接存行 id 会 FK 违约；AI 起草/专家端校验则按行 id）。
    let clarSupplierId: string | null = null;
    if (dto.supplierId) {
      const row = await this.prisma.bidSupplier.findFirst({ where: { id: dto.supplierId, projectId } });
      if (!row) {
        throw new BadRequestException({ error: '供应商不属于此项目', code: 'SUPPLIER_NOT_IN_PROJECT' });
      }
      clarSupplierId = row.supplierId;
    }
    // A-143：supplierId 缺省时按 supplierName 在本项目投标人集合内回填（寻址不到保持 null，供应商端不可见）
    if (!dto.supplierId && (dto.type || 'clarification') === 'clarification' && dto.supplierName) {
      const rowByName = await this.prisma.bidSupplier.findFirst({
        where: { projectId, supplierName: dto.supplierName },
      });
      if (rowByName) clarSupplierId = rowByName.supplierId;
    }

    // 幂等闸（2026-11-04）：同项目+同供应商+同问题 60 秒内重复提交 → 409 拒绝。
    // 实录（2026-10 演示期）：澄清台账与审计成对出现间隔 0.4-1s 的重复记录——前端
    // busy 防重在位、后端单请求单落库（实测），双发路径未能完全考古；不管前端从
    // 哪条缝漏进来的重放，法定澄清台账不应出现同文重复行，防线下沉到写入口。
    const dup = await this.prisma.bidClarification.findFirst({
      where: {
        projectId,
        supplierName: dto.supplierName,
        question: dto.question,
        type: dto.type || 'clarification',
        createdAt: { gte: new Date(Date.now() - 60_000) },
      },
      select: { id: true },
    });
    if (dup) {
      throw new ConflictException({ error: '疑似重复提交：60 秒内已向该供应商发起过相同内容的澄清，请勿重复发起', code: 'DUPLICATE_CLARIFICATION' });
    }
    const created = await this.prisma.bidClarification.create({
      data: { projectId, type: dto.type || 'clarification', question: dto.question, issuer: dto.issuer, supplierName: dto.supplierName, supplierId: clarSupplierId },
    });
    this.gateway?.notifyClarificationCreated(projectId, {
      id: created.id, issuer: dto.issuer, issuerRole: 'host',
      supplierName: dto.supplierName, questionPreview: dto.question.slice(0, 60),
      // 评标澄清定向投递（host/experts/当事供应商），答疑维持公开广播
      type: dto.type === 'question' ? 'question' : 'clarification',
      supplierId: clarSupplierId,
    });
    // F18：补审计——澄清发起是现场关键动作，旧实现零 AuditLog（try/catch 兜底）
    if (actorId) {
      this.prisma.auditLog?.create({
        data: { userId: actorId, action: 'BID_CLARIFICATION_CREATE', resourceType: `BidProject:${projectId}`, details: { clarificationId: created.id, type: dto.type || 'clarification', supplierName: dto.supplierName } },
      }).catch(() => {});
    }
    // 定向提醒被询问供应商；不广播给无关供应商，且链接直达答疑页。
    if (clarSupplierId && (dto.type || 'clarification') === 'clarification') {
      try {
        const supplier = await this.prisma.supplier.findUnique({
          where: { id: clarSupplierId },
          select: { userId: true },
        });
        if (supplier?.userId) {
          await this.notificationService.sendToUser(supplier.userId, ['in_app'], {
            type: 'BID_CLARIFICATION_CREATED',
            ...buildClarificationNotice({
              projectName: project?.name ?? dto.supplierName,
              issuerLabel: '采购人',
              evaluationDeadline: project?.evaluationDeadline,
            }),
            link: `/bids/${projectId}/clarifications`,
          });
        }
      } catch { /* 通知失败不阻塞澄清发起 */ }
    }
    return created;
  }

  /** 获取评标完整性快照信息（指纹 + 下载链接），供验证端点使用 */
  /** 核验矩阵（2026-09-18 身份核验设计 §4.5）：专家签到状态/留档照/遮挡检测结论/IP——:3007 被动展示 */
  async getExpertVerification(projectId: string) {
    const [experts, anomalyLogs] = await Promise.all([
      this.prisma.bidExpert.findMany({
        // 已婉拒专家不进核验矩阵（2026-10-27 用户裁定：拒绝的专家不属于本项目评标专家）
        where: { projectId, invitationStatus: { not: 'declined' } },
        orderBy: [{ signedIn: 'desc' }, { expertRole: 'asc' }, { expertName: 'asc' }],
        select: {
          id: true, userId: true, expertName: true, major: true, expertRole: true, isLead: true, isPurchaserRepresentative: true,
          signedIn: true, signInIp: true, signInMeta: true,
          identityVerified: true, identityVerifiedByName: true, identityDocType: true,
          transferPhotoPendingAt: true, transferPhotoExemptAt: true, transferPhotoExemptByName: true,
          // 配对留档照三件套（2026-11-18）：:3007 平板配对行缩略图 + 留档照列回退（严版补拍证据）
          transferPhotoAssetId: true, transferPhotoAt: true, transferPhotoOcclusion: true,
        },
      }),
      this.prisma.bidSupervisionLog.findMany({
        where: { projectId, action: { in: ['核验异常', '核验异常撤销'] } },
        select: { time: true, action: true, target: true, result: true },
        orderBy: { time: 'asc' },
      }),
    ]);
    // 当前会话设备（2026-09-22）：webSessionId 非空=有活动会话，sessionMeta 为登录时设备快照
    const sessionUsers = await this.prisma.user.findMany({
      where: { id: { in: experts.map((e) => e.userId) } },
      select: { id: true, webSessionId: true, sessionMeta: true },
    });
    const sessionByUser = new Map(sessionUsers.map((u) => [u.id, u]));
    // 异常登记状态（2026-09-20 闭环修复）：按时间序折叠——最后一条是「核验异常」= 生效中，是「撤销」= 已更正
    const anomalyByExpert = new Map<string, { active: boolean; at: string; result: string }>();
    for (const l of anomalyLogs) {
      anomalyByExpert.set(l.target, {
        active: l.action === '核验异常',
        at: l.time.toISOString(),
        result: l.result,
      });
    }
    // TAB-SYNC-01（2026-11-12 spec §9.3）：平板配对快照（Redis 登记键 expertId= BidExpert.id）。
    // 并行查（本端点 30s 轮询）；registry 抛错（Redis 挂）或未注入（单测直构）一律降级 null——
    // 配对可见性缺失不得连坐整个核验矩阵。
    const tabletPairedByExpert = new Map<
      string,
      { device: { uaSummary: string; ip?: string | null } | null; pairedAt: number | null } | null
    >(
      await Promise.all(
        experts.map(async (e) => {
          const active = await this.pairingRegistry?.getActive(e.id, projectId).catch(() => null);
          return [e.id, active ? { device: active.device, pairedAt: active.pairedAt } : null] as const;
        }),
      ),
    );
    return {
      projectId,
      mode: resolveIdentityVerifyMode(),
      experts: experts.map((e) => {
        const meta = (e.signInMeta ?? {}) as { timestamp?: string; method?: string; occlusion?: string; photoAssetId?: string; reason?: string; confirmedByName?: string; userAgent?: string };
        const an = anomalyByExpert.get(e.expertName);
        const su = sessionByUser.get(e.userId);
        const sm = (su?.sessionMeta ?? null) as { deviceClass?: string; uaSummary?: string; ip?: string; at?: string } | null;
        return {
          id: e.id, expertName: e.expertName, major: e.major, expertRole: e.expertRole,
          // 当前在线设备（null=无活动会话）；签到设备由 signInMeta.userAgent 即时分类
          onlineDevice: su?.webSessionId ? (sm ?? { deviceClass: 'unknown', uaSummary: '未记录' }) : null,
          // TAB-SYNC-01：当前活跃平板配对（null=未配对或登记不可用——监督侧双设备视图的第二行）
          tabletPaired: tabletPairedByExpert.get(e.id) ?? null,
          signInDevice: meta.userAgent ? classifyUserAgent(meta.userAgent) : null,
          isLead: e.isLead, isPurchaserRepresentative: e.isPurchaserRepresentative,
          signedIn: e.signedIn, signInIp: e.signInIp,
          signedInAt: meta.timestamp ?? null,
          method: meta.method ?? null,
          occlusion: meta.occlusion ?? null, // passed | unchecked | null（旧数据/off 态未携带）
          photoAssetId: meta.photoAssetId ?? null,
          manualReason: meta.reason ?? null, // R9：主持人手动确认理由（tooltip/披露）
          confirmedByName: meta.confirmedByName ?? null, // R9：确认人姓名快照
          anomaly: an?.active ? { at: an.at, result: an.result } : null, // 生效中的异常登记（供矩阵徽章/tooltip）
          identityVerified: e.identityVerified, // host 态字段（P3 启用，self 态恒 false）
          identityVerifiedByName: e.identityVerifiedByName,
          identityDocType: e.identityDocType,
          // 严版（2026-09-23）：迁移留档照待补拍/豁免态——矩阵按钮（主持人豁免）+ 展示徽章用
          transferPhotoPending: !!e.transferPhotoPendingAt,
          transferPhotoExempted: !!e.transferPhotoExemptAt,
          transferPhotoExemptByName: e.transferPhotoExemptByName,
          // 配对留档照（2026-11-18）：落库证据——平板配对行缩略图；解绑后 Redis 行消失此据仍在
          pairingPhoto: e.transferPhotoAssetId
            ? { assetId: e.transferPhotoAssetId, at: (e.transferPhotoAt as Date | null)?.toISOString() ?? null, occlusion: e.transferPhotoOcclusion ?? null }
            : null,
        };
      }),
    };
  }

  /** R9 主持人手动确认签到（2026-09-20 spec §4.6）：摄像头故障等现场降级——逐人、留痕、监督日志 */
  async manualConfirmExpertVerification(
    projectId: string,
    expertId: string,
    actor: { id: string; username: string },
    dto: { reason: string; docType?: string },
  ) {
    // 启动闸（2026-10-21 收紧口径）：手动确认签到写 signedIn=true——启动前操作会造出评标窗口
    // （闸4 登录锁）+锁死陷阱，与专家端 signIn 同口径拦截（OPENING 一律 403）
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!project || project.stage !== 'EVALUATING') {
      throw new ForbiddenException({ error: '评标尚未启动，请先启动评标再进行专家签到确认', code: 'EVALUATION_NOT_STARTED' });
    }
    const expert = await this.prisma.bidExpert.findFirst({
      where: { id: expertId, projectId },
      select: { id: true, expertName: true, expertRole: true, signedIn: true },
    });
    if (!expert) throw new ForbiddenException({ error: '专家不在该项目', code: 'NOT_PROJECT_EXPERT' });
    if (expert.expertRole !== '正选') {
      throw new ForbiddenException({ error: '候补专家需递补后方可确认签到', code: 'SUBSTITUTE_EXPERT' });
    }
    if (expert.signedIn) {
      // 幂等：已签到不重复写（重复确认不产生第二条监督日志）
      return { ok: true, already: true, expertId: expert.id, expertName: expert.expertName };
    }
    const actorName =
      (await this.prisma.user.findUnique({ where: { id: actor.id }, select: { displayName: true } }))?.displayName
      || actor.username;
    const signInMeta = {
      method: 'manual_confirm',
      timestamp: new Date().toISOString(),
      confirmedByName: actorName,
      reason: dto.reason,
      ...(dto.docType ? { docType: dto.docType } : {}),
    };
    await this.prisma.bidExpert.update({
      where: { id: expert.id },
      data: { signedIn: true, signInIp: null, signInMeta },
    });
    // FE-3（2026-09-24 全链审计）：手动确认签到此前零 WS 事件——:3005 开标确认面板专家签到态
    // 不实时刷新；与专家自助 signIn 同款广播 signed_in 里程碑
    this.gateway?.notifyExpertPresence(projectId, {
      expertId: expert.id, expertName: expert.expertName, milestone: 'signed_in', progressPercent: 0,
    });
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '评标专家', target: expert.expertName,
        action: '身份核验降级',
        result: `主持人手动确认签到（理由：${dto.reason}；确认人：${actorName}${dto.docType ? `；证件：${dto.docType}` : ''}）`,
        riskFlag: '关注',
      },
    }).catch(() => {});
    return { ok: true, expertId: expert.id, expertName: expert.expertName, signedInAt: signInMeta.timestamp };
  }

  /** 评标室口令生成/轮换（2026-09-20 spec §4）：主持人矩阵操作——存量 EVALUATING 项目补开、
   *  或评标中轮换（roomCodeAt 更新即全员失效重验）。归档时已自动清除。 */
  async rotateRoomCode(projectId: string, actor: { id: string; username: string }) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId }, select: { stage: true, name: true, projectCode: true },
    });
    if (!project || project.stage !== 'EVALUATING') {
      throw new ConflictException({ error: '仅评标中项目可启用/轮换评标室口令', code: 'NOT_EVALUATING' });
    }
    const roomCode = generateRoomCode();
    await this.prisma.bidProject.update({
      where: { id: projectId },
      data: { roomCode, roomCodeAt: new Date() },
    });
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '主持人', target: '评标室口令',
        action: project.name ? '评标室口令生成/轮换' : '评标室口令轮换',
        result: `操作人 ${actor.username}；轮换后所有专家下次进入工作区需重新验证`,
        riskFlag: '无',
      },
    }).catch(() => {});
    // P2-10（中断审查）：广播轮换里程碑（不含口令本体）——在场专家刷新后口令门 UI
    // 重现重验，不再只见 403 toast 须 F5；被锁者换新口令仍须等满锁定期（防爆破语义不变）
    this.gateway?.notifyRoomCodeRotated(projectId, { projectId, timestamp: Date.now() });
    return { roomCode, roomCodeAt: new Date().toISOString() };
  }

  /** 查询评标室口令（:3007 主持人矩阵展示用；不轮换只读） */
  async getRoomCode(projectId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId }, select: { stage: true, roomCode: true, roomCodeAt: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    return { roomCode: project.roomCode, roomCodeAt: project.roomCodeAt, stage: project.stage };
  }

  /** 解除登录锁定（2026-09-20 spec 闸4 阀门）：评标期间工位锁定拒绝了真专家的换设备登录，
   *  主持人现场核身后清 User.webSessionId 放行重新登录（旧会话随 sid 判空自然失效）。 */
  async releaseLoginLock(projectId: string, expertId: string, actor: { id: string; username: string }, reason: string) {
    if (!reason?.trim() || reason.trim().length > 200) {
      throw new BadRequestException({ error: '解除理由必填（≤200 字）', code: 'REASON_REQUIRED' });
    }
    const expert = await this.prisma.bidExpert.findFirst({
      where: { id: expertId, projectId },
      select: { id: true, expertName: true, userId: true },
    });
    if (!expert) throw new ForbiddenException({ error: '专家不在该项目', code: 'NOT_PROJECT_EXPERT' });
    const actorName =
      (await this.prisma.user.findUnique({ where: { id: actor.id }, select: { displayName: true } }))?.displayName
      || actor.username;
    // 解除即原会话作废：设备快照随 webSessionId 一并清空；留痕带上原会话设备（核身参考）
    const priorSession = await this.prisma.user.findUnique({
      where: { id: expert.userId },
      select: { sessionMeta: true },
    });
    const priorDevice = (priorSession?.sessionMeta ?? null) as { deviceClass?: string; uaSummary?: string } | null;
    await this.prisma.user.update({ where: { id: expert.userId }, data: { webSessionId: null, sessionMeta: Prisma.DbNull } });
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '主持人', target: expert.expertName,
        action: '解除专家登录锁定',
        result: `确认人 ${actorName}；理由：${reason.trim()}${priorDevice ? `；原会话设备：${priorDevice.uaSummary ?? priorDevice.deviceClass ?? '未记录'}` : '；原会话设备：未记录'}`,
        riskFlag: '无',
      },
    }).catch(() => {});
    return { ok: true, expertId: expert.id, expertName: expert.expertName };
  }

  /** 主持人确认配对留档照豁免（严版 2026-09-23；TAB-SYNC-01 配对制沿用——2026-11-12 随端点
   *  由迁移改名）：摄像头不可用等现场判定，理由必填+监督留痕（中风险） */
  async confirmPairingPhotoExemption(projectId: string, expertId: string, actor: { id: string; username: string }, reason: string) {
    if (!reason?.trim() || reason.trim().length > 200) {
      throw new BadRequestException({ error: '豁免理由必填（≤200 字）', code: 'REASON_REQUIRED' });
    }
    const expert = await this.prisma.bidExpert.findFirst({
      where: { id: expertId, projectId },
      select: { id: true, expertName: true, transferPhotoPendingAt: true },
    });
    if (!expert) throw new ForbiddenException({ error: '专家不在该项目', code: 'NOT_PROJECT_EXPERT' });
    const actorName =
      (await this.prisma.user.findUnique({ where: { id: actor.id }, select: { displayName: true } }))?.displayName
      || actor.username;
    await this.prisma.bidExpert.update({
      where: { id: expert.id },
      data: { transferPhotoExemptAt: new Date(), transferPhotoExemptByName: actorName },
    });
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '主持人', target: expert.expertName,
        action: '配对留档照豁免',
        result: `确认人 ${actorName}；理由：${reason.trim()}${expert.transferPhotoPendingAt ? '' : '（当前无待补拍配对照）'}`,
        riskFlag: '中',
      },
    }).catch(() => {});
    return { ok: true, expertId: expert.id, expertName: expert.expertName };
  }

  /** R5 核验异常登记（2026-09-20 spec §4.4）：主持人发现人证不符/照片异常/到场异常 → 监督日志异常事件（高风险） */
  async rejectExpertVerification(
    projectId: string,
    expertId: string,
    actor: { id: string; username: string },
    dto: { type: string; note?: string },
  ) {
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!project || (project.stage !== 'OPENING' && project.stage !== 'EVALUATING')) {
      throw new ForbiddenException({ error: '项目不在可登记异常阶段', code: 'PROJECT_NOT_ACTIVE' });
    }
    const expert = await this.prisma.bidExpert.findFirst({
      where: { id: expertId, projectId },
      select: { id: true, expertName: true },
    });
    if (!expert) throw new ForbiddenException({ error: '专家不在该项目', code: 'NOT_PROJECT_EXPERT' });
    // 幂等（2026-09-20 闭环修复）：同一专家存在未撤销的异常登记 → 不再重复写高风险记录
    const [lastAnomaly, lastRetraction] = await Promise.all([
      this.prisma.bidSupervisionLog.findFirst({ where: { projectId, target: expert.expertName, action: '核验异常' }, orderBy: { time: 'desc' }, select: { time: true } }),
      this.prisma.bidSupervisionLog.findFirst({ where: { projectId, target: expert.expertName, action: '核验异常撤销' }, orderBy: { time: 'desc' }, select: { time: true } }),
    ]);
    if (lastAnomaly && (!lastRetraction || lastAnomaly.time >= lastRetraction.time)) {
      return { ok: true, already: true, expertId: expert.id, expertName: expert.expertName };
    }
    const actorName =
      (await this.prisma.user.findUnique({ where: { id: actor.id }, select: { displayName: true } }))?.displayName
      || actor.username;
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '评标专家', target: expert.expertName,
        action: '核验异常',
        result: `${dto.type}${dto.note ? `：${dto.note}` : ''}（登记人：${actorName}）`,
        riskFlag: '高风险',
      },
    }).catch(() => {});
    return { ok: true, expertId: expert.id, expertName: expert.expertName, action: '核验异常', riskFlag: '高风险' };
  }

  /** R5 撤销异常登记（2026-09-20 闭环修复）：误报可更正——不删原记录，追加更正日志（核验异常撤销·关注），签字包两条并载 */
  async retractExpertVerification(
    projectId: string,
    expertId: string,
    actor: { id: string; username: string },
    dto: { reason: string },
  ) {
    const expert = await this.prisma.bidExpert.findFirst({
      where: { id: expertId, projectId },
      select: { id: true, expertName: true },
    });
    if (!expert) throw new ForbiddenException({ error: '专家不在该项目', code: 'NOT_PROJECT_EXPERT' });
    const [lastAnomaly, lastRetraction] = await Promise.all([
      this.prisma.bidSupervisionLog.findFirst({ where: { projectId, target: expert.expertName, action: '核验异常' }, orderBy: { time: 'desc' }, select: { time: true } }),
      this.prisma.bidSupervisionLog.findFirst({ where: { projectId, target: expert.expertName, action: '核验异常撤销' }, orderBy: { time: 'desc' }, select: { time: true } }),
    ]);
    // 幂等：无异常登记、或已撤销（撤销时间晚于最近一次登记）→ 无需再撤
    if (!lastAnomaly || (lastRetraction && lastRetraction.time >= lastAnomaly.time)) {
      return { ok: true, already: true, expertId: expert.id, expertName: expert.expertName };
    }
    const actorName =
      (await this.prisma.user.findUnique({ where: { id: actor.id }, select: { displayName: true } }))?.displayName
      || actor.username;
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '评标专家', target: expert.expertName,
        action: '核验异常撤销',
        result: `撤销异常登记（原因：${dto.reason}；操作人：${actorName}）`,
        riskFlag: '关注',
      },
    }).catch(() => {});
    return { ok: true, expertId: expert.id, expertName: expert.expertName };
  }

  /** host 态核验登记（2026-09-20 spec §4.2）：主持人核对 人↔证件↔名单 后登记——写 identity 六列 + 监督日志 */
  async verifyExpertIdentity(
    projectId: string,
    expertId: string,
    actor: { id: string; username: string },
    dto: { docType: string; note?: string },
  ) {
    // 启动闸（2026-10-21 收紧口径）：核验登记属身份核验族，须待启动评标（与专家端五项同口径）
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!project || project.stage !== 'EVALUATING') {
      throw new ForbiddenException({ error: '评标尚未启动，请先启动评标再进行身份核验登记', code: 'EVALUATION_NOT_STARTED' });
    }
    const expert = await this.prisma.bidExpert.findFirst({
      where: { id: expertId, projectId },
      select: { id: true, expertName: true, expertRole: true },
    });
    if (!expert) throw new ForbiddenException({ error: '专家不在该项目', code: 'NOT_PROJECT_EXPERT' });
    if (expert.expertRole !== '正选') {
      throw new ForbiddenException({ error: '候补专家需递补后方可核验登记', code: 'SUBSTITUTE_EXPERT' });
    }
    const actorName =
      (await this.prisma.user.findUnique({ where: { id: actor.id }, select: { displayName: true } }))?.displayName
      || actor.username;
    await this.prisma.bidExpert.update({
      where: { id: expert.id },
      data: {
        identityVerified: true,
        identityVerifiedAt: new Date(),
        identityVerifiedBy: actor.id,
        identityVerifiedByName: actorName,
        identityDocType: dto.docType,
        identityNote: dto.note ?? null,
      },
    });
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '评标专家', target: expert.expertName,
        action: '身份核验登记',
        result: `主持人核验登记（证件：${dto.docType}${dto.note ? `；备注：${dto.note}` : ''}；核验人：${actorName}）`,
        riskFlag: '无',
      },
    }).catch(() => {});
    return { ok: true, expertId: expert.id, expertName: expert.expertName, verifiedByName: actorName };
  }

  /** host 态撤销误登记（2026-09-20 spec §4.2）：仅未签到时可撤（已签到拒撤——防证据链被回退）；清 identity 列 + 监督日志 */
  async unverifyExpertIdentity(
    projectId: string,
    expertId: string,
    actor: { id: string; username: string },
    dto: { reason: string },
  ) {
    const expert = await this.prisma.bidExpert.findFirst({
      where: { id: expertId, projectId },
      select: { id: true, expertName: true, identityVerified: true, signedIn: true },
    });
    if (!expert) throw new ForbiddenException({ error: '专家不在该项目', code: 'NOT_PROJECT_EXPERT' });
    if (!expert.identityVerified) {
      return { ok: true, already: true, expertId: expert.id, expertName: expert.expertName }; // 幂等：未登记无需撤销
    }
    // 启动闸（2026-10-21 收紧口径）：登记已限 EVALUATING，撤销对称收口（启动前不可能有合法新登记）
    {
      const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
      if (!project || project.stage !== 'EVALUATING') {
        throw new ForbiddenException({ error: '评标尚未启动，身份核验登记须在启动评标后进行', code: 'EVALUATION_NOT_STARTED' });
      }
    }
    if (expert.signedIn) {
      throw new ConflictException({
        error: '专家已签到，不可撤销核验登记——如系误操作请联系系统管理员',
        code: 'VERIFY_LOCKED',
      });
    }
    const actorName =
      (await this.prisma.user.findUnique({ where: { id: actor.id }, select: { displayName: true } }))?.displayName
      || actor.username;
    await this.prisma.bidExpert.update({
      where: { id: expert.id },
      data: {
        identityVerified: false,
        identityVerifiedAt: null,
        identityVerifiedBy: null,
        identityVerifiedByName: null,
        identityDocType: null,
        identityNote: `撤销核验登记：${dto.reason}`,
      },
    });
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '评标专家', target: expert.expertName,
        action: '身份核验撤销',
        result: `撤销核验登记（原因：${dto.reason}；操作人：${actorName}）`,
        riskFlag: '关注',
      },
    }).catch(() => {});
    return { ok: true, expertId: expert.id, expertName: expert.expertName };
  }

  async getEvaluationHandover(projectId: string) {
    const asset = await this.prisma.fileAsset.findFirst({
      where: { category: 'bid_evaluation_handover',
        key: { startsWith: `bid-evaluation-handover/${projectId}` } },
      orderBy: { createdAt: 'desc' },
    });
    if (!asset) return null;
    return {
      id: asset.id,
      fileName: asset.originalName,
      fingerprint: asset.sha256,
      size: asset.size,
      createdAt: asset.createdAt,
      downloadUrl: `/api/upload/files/${asset.id}`,
    };
  }

  listArchives(projectId: string) {
    return this.prisma.bidArchiveItem.findMany({ where: { projectId } });
  }

  /** 独立验证归档哈希链完整性（只读）。对比存储 hashDigest 与重算值，返回逐项比对结果。 */
  async verifyArchiveIntegrity(projectId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, projectCode: true, name: true, stage: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'ARCHIVED') {
      throw new BadRequestException({ error: '项目未归档，无法验证', code: 'PROJECT_NOT_ARCHIVED' });
    }

    const archiveItems = await this.prisma.bidArchiveItem.findMany({
      where: { projectId, status: 'ARCHIVED' },
    });
    if (archiveItems.length === 0) {
      return { valid: true, checkedAt: new Date().toISOString(), totalItems: 0, mismatches: [] };
    }

    // 重算哈希链（与 archiveAll 同口径：status 视为 ARCHIVED；fileHashes 持久化列归一为 string[]）
    const chain = computeArchiveChain(
      { id: project.id, projectCode: project.projectCode, name: project.name, stage: 'ARCHIVED' },
      archiveItems.map(i => {
        const { fileHashes, ...rest } = i;
        return {
          ...rest,
          status: 'ARCHIVED' as const,
          ...(Array.isArray(fileHashes) ? { fileHashes: fileHashes as string[] } : {}),
        };
      }),
    );

    const mismatches: Array<{ itemId: string; itemName: string; stored: string; computed: string }> = [];
    for (const item of archiveItems) {
      const computed = chain.get(item.id);
      if (computed && computed !== item.hashDigest) {
        mismatches.push({
          itemId: item.id,
          itemName: item.name,
          stored: item.hashDigest ?? '',
          computed,
        });
      }
    }

    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '系统', target: project.name,
        action: '验证归档哈希链',
        result: mismatches.length === 0 ? `全部通过（${archiveItems.length} 项）` : `${mismatches.length}/${archiveItems.length} 项不匹配`,
        riskFlag: mismatches.length > 0 ? '高风险' : '无',
      },
    }).catch(() => {});

    return {
      valid: mismatches.length === 0,
      checkedAt: new Date().toISOString(),
      totalItems: archiveItems.length,
      mismatches,
    };
  }

  /** 一键归档前自动补齐标准归档材料清单（幂等：已存在则跳过） */
  /**
   * Ensure standard archive items exist for a project.
   * When called with a transaction client, uses it; otherwise uses this.prisma.
   */
  private async ensureArchiveItems(projectId: string, tx?: any, opts?: { skipEvaluation?: boolean }) {
    const db = tx ?? this.prisma;
    // §5.5b：项目含 dual-v2 提交时，标准清单追加「解密后投标文件」（解密明文须随案归档）
    const dualV2Submissions = await db.supplierBidSubmission.findMany({
      where: { projectId, envelopeVersion: 'dual-v2' },
      select: { id: true },
      take: 1,
    });
    const standards = [
      { name: '招标项目基础信息', ownerRole: '系统' },
      { name: '投标供应商名单', ownerRole: '开标主持人' },
      { name: '开标记录表', ownerRole: '开标主持人' },
      { name: '供应商确认/异议记录', ownerRole: '供应商' },
      ...(dualV2Submissions.length > 0 ? [{ name: '解密后投标文件', ownerRole: '供应商' }] : []),
      // 开标归档（scope=opening）不生成评分/评标两项材料
      ...(opts?.skipEvaluation ? [] : [
        { name: '专家评分明细', ownerRole: '评标专家' },
        { name: '评标结果汇总', ownerRole: '评标委员会' },
        { name: '评标签字包', ownerRole: '评标委员会' }, // 新增：签字包 PDF+签字页+各专家扫描+状态表
      ]),
      { name: '监督日志', ownerRole: '监督人' },
    ];
    // Use a single findMany + createMany to avoid N+1
    const names = standards.map(s => s.name);
    const existing: Array<{ name: string }> = await db.bidArchiveItem.findMany({
      where: { projectId, name: { in: names } },
      select: { name: true },
    });
    const existingNames = new Set(existing.map(e => e.name));
    const missing = standards.filter(s => !existingNames.has(s.name));
    if (missing.length > 0) {
      for (const item of missing) {
        await db.bidArchiveItem.create({
          data: { projectId, name: item.name, ownerRole: item.ownerRole, status: 'PENDING_CONFIRM' },
        });
      }
    }
  }

  /**
   * D2（GB/T 43711 4.1.5.2）：档案移交登记——清单快照（含指纹与保存期）+ 双方签收留痕。
   */
  async registerArchiveTransfer(
    projectId: string,
    dto: { receivedByName: string; note?: string; confirm?: boolean },
    operator: { userId: string; username: string },
  ) {
    await assertBidProjectNotPastRound(this.prisma, projectId); // 旧轮只读（2026-12-07）
    if (!dto.receivedByName?.trim()) throw new BadRequestException({ error: '请填写接收方', code: 'BAD_PARAMS' });
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, name: true, projectCode: true, stage: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'ARCHIVED') {
      throw new BadRequestException({ error: '项目归档后方可移交', code: 'NOT_ARCHIVED' });
    }
    const items = await this.prisma.bidArchiveItem.findMany({
      where: { projectId, status: 'ARCHIVED' },
      select: { id: true, name: true, hashDigest: true, retentionUntil: true },
    });
    if (items.length === 0) throw new BadRequestException({ error: '无已归档材料可移交', code: 'NO_ITEMS' });

    const transfer = await this.prisma.archiveTransfer.create({
      data: {
        projectId,
        transferredByName: operator.username,
        receivedByName: dto.receivedByName.trim(),
        itemCount: items.length,
        scope: items.map(i => ({
          itemId: i.id, name: i.name,
          hashDigest: i.hashDigest,
          retentionUntil: i.retentionUntil?.toISOString() ?? null,
        })) as any,
        confirmedAt: dto.confirm ? new Date() : null,
        note: dto.note?.trim() || null,
      },
    });
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: operator.username, target: project.name,
        action: '档案移交登记', result: `${items.length} 项 → ${dto.receivedByName.trim()}${dto.confirm ? '（已确认接收）' : '（待确认）'}`,
        riskFlag: '无',
      },
    }).catch(() => {});
    return transfer;
  }

  /** D2：移交确认（接收方二次确认制） */
  async confirmArchiveTransfer(transferId: string, operator: { userId: string; username: string }) {
    const transfer = await this.prisma.archiveTransfer.findUnique({ where: { id: transferId } });
    if (!transfer) throw new BadRequestException({ error: '移交记录不存在', code: 'NOT_FOUND' });
    if (transfer.confirmedAt) return transfer;
    return this.prisma.archiveTransfer.update({
      where: { id: transferId },
      data: { confirmedAt: new Date() },
    });
  }

  /**
   * D3（GB/T 43711 8.2/8.3）：监管数据时间线——按项目聚合 监督日志 + 审计日志 + 操作日志（事前/事中/事后追溯）。
   */
  async supervisionTimeline(projectId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, projectCode: true, name: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });

    const [logs, audits, operations] = await Promise.all([
      this.prisma.bidSupervisionLog.findMany({ where: { projectId }, orderBy: { time: 'desc' }, take: 200 }),
      this.prisma.auditLog.findMany({
        where: { OR: [{ resourceId: projectId }, { details: { path: ['$'], string_contains: projectId } } as any] },
        orderBy: { createdAt: 'desc' }, take: 100,
      }).catch(() => []),
      this.prisma.operationLog.findMany({
        where: { OR: [{ path: { contains: projectId } }, { query: { contains: projectId } }] },
        orderBy: { createdAt: 'desc' }, take: 150,
      }).catch(() => [] as any[]),
    ]);

    type Entry = { at: string; source: string; actor: string; action: string; detail: string; risk?: string };
    const entries: Entry[] = [
      ...logs.map(l => ({
        at: l.time.toISOString(), source: '监督日志', actor: l.role,
        action: l.action, detail: `${l.target ?? ''}：${l.result ?? ''}`.trim(), risk: l.riskFlag,
      })),
      ...audits.map(a => ({
        at: a.createdAt.toISOString(), source: '审计日志',
        actor: (a as any).user?.displayName ?? '—',
        action: a.action, detail: a.resourceType ?? '',
      })),
      ...operations.map(o => ({
        at: o.createdAt.toISOString(), source: '操作日志',
        actor: o.username ?? '—',
        action: `${o.method} ${o.path}`.slice(0, 80), detail: o.statusCode >= 400 ? `HTTP ${o.statusCode}${o.error ? ' ' + o.error.slice(0, 60) : ''}` : `HTTP ${o.statusCode} ${o.durationMs}ms`,
      })),
    ].sort((a, b) => b.at.localeCompare(a.at));

    return { project, entries, counts: { supervision: logs.length, audit: audits.length, operation: operations.length } };
  }

  /** D3：监管数据包导出（JSON——公告+档案对标+移交+时间线，事前预警/事后追溯一体） */
  async supervisionExport(projectId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, projectCode: true, gbProcureCode: true, name: true, procurementMethod: true, stage: true, createdAt: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });

    const [announcements, transfers, timeline, archiveItems] = await Promise.all([
      this.prisma.announcement.findMany({
        where: { relatedProjectCode: project.projectCode },
        select: { title: true, type: true, status: true, publishDate: true, dataClass: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.archiveTransfer.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' } }),
      this.supervisionTimeline(projectId),
      this.prisma.bidArchiveItem.findMany({
        where: { projectId },
        select: { name: true, status: true, hashDigest: true, archivedAt: true, retentionUntil: true, gbCategory: true },
        orderBy: { archivedAt: 'asc' },
      }),
    ]);

    return {
      exportedAt: new Date().toISOString(),
      standard: 'GB/T 43711—2024 第 8 章（8.2/8.3 事前预警、事中控制、事后追溯）',
      project,
      announcements,
      archive: { items: archiveItems, gbTemplate: await this.getArchiveTemplate(projectId) },
      transfers,
      supervisionTimeline: timeline,
    };
  }

  /**
   * D1（GB/T 43711 4.1.5.1）：档案清单对标——标准 13 类满足度（线上数据自动判定 + 人工登记缺口）。
   */
  async getArchiveTemplate(projectId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, projectCode: true, projectManagementItemId: true, procurementMethod: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    return buildArchiveTemplate(this.prisma as any, project);
  }

  /**
   * D1：人工登记档案材料（线下预审资料/争议文件等）——
   * 按 GB 类别建归档项（幂等：同类别已有未归档项则更新），附件走既有 /upload 后传 fileAssetId 引用。
   */
  async registerManualArchiveItem(
    projectId: string,
    dto: { categoryKey: string; fileAssetId?: string; note?: string },
    actor?: { userId: string; username: string },
  ) {
    await assertBidProjectNotPastRound(this.prisma, projectId); // 旧轮只读（2026-12-07）：ARCHIVED 旧轮亦不可补录
    const cat = GB_ARCHIVE_CATEGORIES.find(c => c.key === dto.categoryKey);
    if (!cat) throw new BadRequestException({ error: '档案类别不合法', code: 'BAD_CATEGORY' });
    // N8（2026-11-20b 终审 C8 语义修正）：流标死项目不可补录；ARCHIVED 保 :3005
    //「归档前后均可用」既有工作流（archive-template-card 头注释）放行——事后补登以
    // 监督日志留痕显影（解决材料集与归档时点指纹脱界的可追溯，而非禁止）。
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { id: true, name: true, stage: true } });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage === 'ABORTED') {
      throw new ConflictException({ error: `项目【${project.name}】已流标，归档材料补录通道已关闭`, code: 'PROJECT_TERMINAL' });
    }
    const lateArchive = project.stage === 'ARCHIVED';

    const existing = await this.prisma.bidArchiveItem.findFirst({
      where: { projectId, gbCategory: cat.key, status: { not: 'ARCHIVED' } },
      select: { id: true },
    });

    const name = `${cat.name}${dto.note ? `（${dto.note.trim().slice(0, 30)}）` : ''}`;
    const item = existing
      ? await this.prisma.bidArchiveItem.update({ where: { id: existing.id }, data: { name, ownerRole: '采购人' } })
      : await this.prisma.bidArchiveItem.create({
          data: { projectId, name, ownerRole: '采购人', gbCategory: cat.key, status: 'PENDING_CONFIRM' },
        });

    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: actor?.username ?? '采购人', target: project.name,
        action: '档案人工登记',
        result: `${lateArchive ? '【归档后补登】' : ''}${cat.name}${dto.fileAssetId ? '（附材料）' : ''}`,
        riskFlag: lateArchive ? '中' : '无',
      },
    }).catch(() => {});

    this.logger.log(`[D1] 档案人工登记：${project.name} / ${cat.name}`);
    return item;
  }

  /** 项目级 AI 建议采纳率（仅统计已确认报告的专家 delta；返回总体 + 按评分项） */
  async getAiAdoption(projectId: string) {
    const deltas = await this.prisma.bidScoreDelta.findMany({
      where: { projectId, expertReportConfirmed: true },
    });
    if (deltas.length === 0) return { total: 0, accepted: 0, adoptionRate: null, byItem: [] };
    const itemIds = [...new Set(deltas.map((d) => d.scoreItemId))];
    const items = await this.prisma.bidScoreItem.findMany({
      where: { id: { in: itemIds } },
      select: { id: true, name: true, category: true },
    });
    const itemMap = new Map(items.map((i) => [i.id, i]));
    const accepted = deltas.filter((d) => d.accepted).length;
    const byItem = itemIds.map((id) => {
      const ds = deltas.filter((d) => d.scoreItemId === id);
      const avgDelta = ds.reduce((s, d) => s + Number(d.delta), 0) / ds.length;
      return {
        scoreItemId: id,
        name: itemMap.get(id)?.name,
        category: itemMap.get(id)?.category,
        count: ds.length,
        avgDelta: Math.round(avgDelta * 10) / 10,
        accepted: ds.filter((d) => d.accepted).length,
      };
    });
    return {
      total: deltas.length,
      accepted,
      adoptionRate: Math.round((accepted / deltas.length) * 100) / 100,
      byItem,
    };
  }

  /** 归档项目汇总（单次聚合，避免前端逐项目拉详情的 N+1） */
  async getArchiveSummary() {
    const projects = await this.prisma.bidProject.findMany({
      where: { stage: 'ARCHIVED' },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        projectCode: true,
        name: true,
        createdAt: true,
        _count: { select: { archiveItems: true } },
      },
    });

    const ids = projects.map(p => p.id);
    // 批量聚合各项目的已归档项数 + 最后归档时间（单次 groupBy，避免 N+1）
    const archivedAgg = ids.length > 0
      ? await this.prisma.bidArchiveItem.groupBy({
          by: ['projectId'],
          where: { projectId: { in: ids }, status: 'ARCHIVED' },
          _count: { projectId: true },
          _max: { archivedAt: true },
        })
      : [];
    const aggMap = new Map(
      archivedAgg.map(a => [a.projectId, { archived: a._count.projectId, lastAt: a._max.archivedAt }]),
    );

    return projects.map(p => {
      const agg = aggMap.get(p.id);
      const totalItems = p._count.archiveItems;
      const archivedItems = agg?.archived ?? 0;
      return {
        id: p.id,
        projectCode: p.projectCode,
        name: p.name,
        totalItems,
        archivedItems,
        completionRate: totalItems > 0 ? Math.round((archivedItems / totalItems) * 100) : 0,
        lastArchivedAt: agg?.lastAt ?? null,
        createdAt: p.createdAt,
      };
    });
  }

  /**
   * 一键归档。
   * @param scope 'full'（默认）完整归档，要求评标结果；'opening' 开标归档——
   *   仅归档开标文件（5 项材料，跳过评分明细/评标汇总与评标结果守卫），
   *   用于流标/废标等开标后不进入评标的场景。**终局操作**：归档后 ARCHIVED 不可逆。
   */
  async archiveAll(id: string, actorId?: string, scope: 'opening' | 'full' = 'full') {
    await assertBidProjectNotPastRound(this.prisma, id); // 旧轮只读（2026-12-07）：流标收尾归档只在当前轮面板可达
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: { id: true, projectCode: true, stage: true, name: true, projectManagementItemId: true, round: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    assertBidStageTransition(project.stage, 'ARCHIVED');

    // 已归档项目幂等返回，不抛异常
    if (project.stage === 'ARCHIVED') {
      return this.prisma.bidProject.findUnique({
        where: { id },
        include: { archiveItems: true },
      });
    }

    // P1-1（2026-11-20 全链路审查，用户裁定）：scope×stage 严格匹配收口——
    // 旧「阶段下限」（stageAtLeast）只防误归未开标项目，放行了 EVALUATING+opening
    // （评标中项目绕过签字/回流/结果三闸直接终局）与 ABORTED+full（流标项目从已作废
    // 结果派生公示/定标）两条反向绕过。矩阵：opening∈{OPENING,ABORTED}、full∈{EVALUATING}。
    assertArchiveScopeStage(scope, project.stage);

    // Wrap ALL reads + writes in a single transaction to prevent race conditions.
    // The ensureArchiveItems, counts check, item fetch, and all updates happen atomically.
    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const locked = await lockAndReassertStage(tx, id, 'ARCHIVED'); // C1: 事务内行锁后复查阶段（同阶段 ARCHIVED 幂等放行）
      // P1-1：行锁后在锁内用新鲜阶段复查 scope×stage——外层检查与取锁之间 startEvaluation
      // （OPENING→EVALUATING）/abortBidProject（→ABORTED）可并发推进，陈旧读会放行错配组合
      //（ARCHIVED 由 assertArchiveScopeStage 幂等放行——并发第二笔归档不误炸）。
      assertArchiveScopeStage(scope, locked.stage);
      // 开标归档必须已完成移交（生成开标文件包），否则归档材料不完整。
      // P1-1 例外（2026-11-19 三门户审查）：ABORTED（流标收尾）免移交闸——开标前流标项目
      // 从未组建会话、completeOpening 又仅限 OPENING 态，移交包无生成路径 → 恒 409 死链
      // （实库 3 例：DMGY-YQ-2026103007 / DMGY-TP-2026103003 / DMGY-TP-2026103004，
      // :3005 AbortDialog 第二步必炸）。ARCHIVED 同免（曾以流标免闸归档的幂等重跑）。
      if (scope === 'opening') {
        const [session, fresh] = await Promise.all([
          tx.bidOpeningSession.findUnique({
            where: { projectId: id }, select: { handoverAssetId: true },
          }),
          tx.bidProject.findUnique({ where: { id }, select: { stage: true, name: true } }),
        ]);
        const waiveHandover = !session?.handoverAssetId && (fresh?.stage === 'ABORTED' || fresh?.stage === 'ARCHIVED');
        if (!session?.handoverAssetId && !waiveHandover) {
          throw new ConflictException({
            error: '请先执行「完成开标·资料移交」后再归档',
            code: 'OPENING_HANDOVER_REQUIRED',
          });
        }
        if (waiveHandover) {
          await tx.bidSupervisionLog.create({
            data: {
              projectId: id, time: new Date(), role: '系统', target: fresh?.name ?? id,
              action: '流标归档免移交', result: `项目阶段 ${fresh?.stage}，未生成开标文件包（开标前流标无会话/未完成移交）——按 P1-1 口径免闸归档`,
              riskFlag: '中',
            },
          }).catch(() => undefined); // 留痕失败不阻断归档
        }
      }
      // 防止”跳过评标”归档：存在已确认的可评供应商但未生成评标结果时阻断
      // G5: 已确认可评供应商必须有对应开标记录（主持人已补录唱标信息），保证归档材料完整
      // 合并 confirmableCount 与 confirmableSuppliers 为一次 findMany 查询（R1 去冗余）
      const [confirmableSuppliers, resultCount] = await Promise.all([
        tx.bidSupplier.findMany({
          where: { projectId: id, decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: { not: '已撤回' } },
          select: { id: true, supplierName: true },
        }),
        tx.bidEvaluationResult.count({ where: { projectId: id } }),
      ]);
      const confirmableCount = confirmableSuppliers.length;
      // scope=opening（开标归档）不进入评标，跳过评标结果守卫
      if (scope === 'full' && confirmableCount > 0 && resultCount === 0) {
        throw new ConflictException({
          error: '存在已确认的可评供应商，请先生成评标结果再归档',
          code: 'EVALUATION_RESULTS_REQUIRED',
        });
      }
      // 无有效供应商时记录原因（避免静默跳过评标结果检查）
      if (scope === 'full' && confirmableCount === 0) {
        await tx.bidSupervisionLog.create({
          data: { projectId: id, time: new Date(), role: '系统', target: project.name,
            action: '归档无有效供应商', result: '无解密成功且已确认的可评供应商，跳过评标结果检查', riskFlag: '无' },
        });
      }

      if (confirmableSuppliers.length > 0) {
        const confirmedSupplierIds = confirmableSuppliers.map(s => s.id);
        const records = await tx.bidOpeningRecord.findMany({
          where: { projectId: id, bidSupplierId: { in: confirmedSupplierIds } },
          select: { bidSupplierId: true },
        });
        const recordedIds = new Set(records.map(r => r.bidSupplierId));
        const missingNames = confirmableSuppliers.filter(s => !recordedIds.has(s.id)).map(s => s.supplierName);
        if (missingNames.length > 0) {
          throw new ConflictException({
            error: `以下供应商缺少开标记录（请补录唱标信息）：${missingNames.join('、')}`,
            code: 'OPENING_RECORDS_MISSING',
          });
        }
      }

      // 签字闸门（完整归档）：签字包已生成 + 全员正选闭环 + 回流包已生成（spec §7）
      if (scope === 'full') {
        const signPacket = await tx.bidSignPacket.findUnique({
          where: { projectId: id },
          select: { closedAt: true, handoverFileAssetId: true },
        });
        const pendingExperts = signPacket && !signPacket.closedAt
          ? await tx.bidExpert.findMany({
              // 名册除名口径（declined 2026-10-27 / pending P2-4 2026-11-20）：
              // 婉拒与从未确认邀请的正选不算未签字——否则归档闸永久卡死
              where: { ...signLoopExpertScope(id), signStatus: 'PENDING' },
              select: { expertName: true },
            })
          : [];
        assertSignGateClosed(scope, signPacket, pendingExperts.map(p => p.expertName));
      }

      // 自动补齐标准归档材料，避免”无可归档项”阻塞
      await this.ensureArchiveItems(id, tx, { skipEvaluation: scope === 'opening' });

      const archiveItems = await tx.bidArchiveItem.findMany({
        where: { projectId: id, status: { not: 'ARCHIVED' } },
      });

      if (archiveItems.length === 0) {
        throw new BadRequestException({ error: '没有可归档的项目', code: 'NO_ITEMS_TO_ARCHIVE' });
      }

      // 签字包归档项：把签字包/扫描件指纹 + 签字状态 JSON 指纹并入哈希链（spec §4.4）
      let signFileHashes: string[] | undefined;
      if (scope === 'full') {
        const signPacket = await tx.bidSignPacket.findUnique({ where: { projectId: id } });
        if (signPacket) {
          // A-152：电子签名专家无扫描件——有扫描件或电子签名者均入状态 JSON；
          // 旧数据无 esignature 时集合与原「仅扫描件」口径一致（verify/export 用持久化 fileHashes，不受此处影响）
          const expertScans = await tx.bidExpert.findMany({
            where: { projectId: id, OR: [{ signScanFileId: { not: null } }, { esignature: { not: Prisma.DbNull } }] },
            select: { expertName: true, signStatus: true, signScanFileId: true, esignature: true, esignatureAt: true },
          });
          const scanAssetIds = [signPacket.fileAssetId, signPacket.signPageScanFileId, ...expertScans.map(e => e.signScanFileId)]
            .filter((v): v is string => v != null);
          const scanAssets = await tx.fileAsset.findMany({ where: { id: { in: scanAssetIds } }, select: { sha256: true } });
          const statusJson = JSON.stringify(expertScans.map(e => ({
            expertName: e.expertName, signStatus: e.signStatus,
            esignature: e.esignature ?? null, esignatureAt: e.esignatureAt?.toISOString() ?? null,
          })));
          signFileHashes = [
            signPacket.sha256,
            // 回流包指纹入链——sign-packet.service.ts「回流包指纹已并入归档哈希链」注释此前与实现不符
            // （链不含 handoverSha256，回流包内容篡改不进链）。归档闸门已保证 full 时回流包非空，此处防御性判空。
            ...(signPacket.handoverSha256 ? [signPacket.handoverSha256] : []),
            ...scanAssets.map(a => a.sha256),
            crypto.createHash('sha256').update(statusJson, 'utf8').digest('hex'),
          ];
        }
      }
      // 逐项 SHA-256 哈希链 — 每个归档项拥有独立哈希，链式防篡改。
      // 归一化：算链时把各项 status 视作 ARCHIVED，与 exportArchivePackage 重算口径一致
      // （修预存 bug：此前按 PENDING_CONFIRM 算链，导出按 ARCHIVED 重算，两者永不匹配）
      const chain = computeArchiveChain(
        { id: project.id, projectCode: project.projectCode, name: project.name, stage: 'ARCHIVED' },
        archiveItems.map(i => {
          const { fileHashes: _persisted, ...rest } = i;
          return {
            ...rest,
            status: 'ARCHIVED' as const,
            ...(i.name === '评标签字包' && signFileHashes ? { fileHashes: signFileHashes } : {}),
          };
        }),
      );

      // 逐项归档更新（各自哈希）+ 项目状态变更 + 监督日志
      // D2（4.1.5.2）：保存期 = 归档日 + 15 年（期内不可销毁；到期由档案部门依规处置）
      const retentionUntil = new Date(now.getTime() + 15 * 365.25 * 24 * 3600 * 1000);
      for (const item of archiveItems) {
        await tx.bidArchiveItem.update({
          where: { id: item.id },
          data: {
            status: 'ARCHIVED',
            hashDigest: chain.get(item.id)!,
            // 签字包指纹链持久化——verify/export 重算经 spread 回读，修复恒 mismatch
            ...(item.name === '评标签字包' && signFileHashes ? { fileHashes: signFileHashes } : {}),
            archivedAt: now,
            retentionUntil,
          },
        });
      }
      await tx.bidProject.update({
        where: { id },
        data: { stage: 'ARCHIVED', roomCode: null, roomCodeAt: null }, // 归档清除评标室口令（防历史泄漏；roomVerifiedAt 保留作审计
      });
      const scopeLabel = scope === 'opening' ? '（开标归档）' : '';
      await tx.bidSupervisionLog.create({
        data: { projectId: id, time: new Date(), role: '系统', target: project.name, action: '一键归档', result: `归档 ${archiveItems.length} 项${scopeLabel}`, riskFlag: '无' },
      });
      if (actorId) {
        await tx.auditLog.create({
          data: { userId: actorId, action: 'BID_STAGE_CHANGE', resourceType: `BidProject:${id}`, details: { from: project.stage, to: 'ARCHIVED', stage: 'ARCHIVED', archiveItems: archiveItems.length, scope } },
        });
      }

      // 阶段联动：关联的 :3005 项目管理项「开标评标」阶段 → COMPLETED。
      // F5：仅完整归档推进 PM 指针；开标归档（scope=opening，流标/废标场景并未完成评标）
      // 不自动标 COMPLETED，PM 阶段留给人工处理（如流标后再采购 reproc）
      if (scope === 'full') {
        await this.syncPmStage(tx, { projectManagementItemId: project.projectManagementItemId, round: project.round }, 'COMPLETED');
      }

      return tx.bidProject.findUnique({
        where: { id },
        include: { archiveItems: true },
      });
    });

    // 履约扫描（fire-and-forget，失败不影响流转；漏挂由每日 04:20 Cron 兜底）
    this.fireIntentSweep(id);

    this.gateway?.notifyStageChange(id, project.stage, 'ARCHIVED', 'host');
    this.gateway?.notifySupervisionLog(id, { role: '系统', action: '一键归档', target: project.name, result: `归档 ${result?.archiveItems?.length ?? 0} 项${scope === 'opening' ? '（开标归档）' : ''}`, riskFlag: '无' });

    // G1 预成交公示草稿自动生成已删（2026-11-20 用户裁定：两段式弃用，定标公示唯一载体=
    // 发布向导「中标公告」WIN_BID_NOTICE）。公示闸（getPublicityStatus）对存量
    // PRE_WIN/WIN_NOTICE 的兼容查询保留；存量草稿清理见 scripts/cleanup-pre-win-drafts.ts

    // 归档=开标移交待办办结（即时消解，sweep 兜底存量）
    this.resolveHandoverTodo(project.projectManagementItemId);

    return result;
  }

  // ensureWinnerNotice（归档自动生成预成交公示草稿）与 getWinnerNotice 查询端点已删
  // （2026-11-20 用户裁定：两段式弃用，归档不再派生 PRE_WIN 草稿；公示状态统一走
  //  getPublicityStatus——其存量兼容查询本就覆盖 PRE_WIN/WIN/WIN_BID 三类载体）。

  /** A1: 公示状态——是否已公示、公示截止时间、是否可发中标通知书 */
  async getPublicityStatus(projectId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { projectCode: true, projectManagementItemId: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });

    // 公示载体（2026-10-19 收口）：实际载体是发布向导「中标公告」（WIN_BID_NOTICE）——发布即
    // 公告中标候选人（确认 rank1 推荐为中标人）。此前只认 PRE_WIN_NOTICE/WIN_NOTICE（两段式
    // 遗留、系统内并不产生）→「已发中标公告仍提示未公布」、中标通知书被 PUBLICITY_NOT_ENDED
    // 卡死。三类候选并行查询、仅取已发布者（草稿不遮蔽），本轮（最近评标结果之后）优先、无则回落全量。
    const codes = await this.resolveAnnouncementCodes(project);
    const latestResult = await this.prisma.bidEvaluationResult.findFirst({
      where: { projectId },
      orderBy: { generatedAt: 'desc' },
      select: { generatedAt: true },
    });
    const roundFilter = latestResult ? { createdAt: { gt: latestResult.generatedAt } } : {};
    const pick = (type: AnnouncementType, round: boolean) => this.prisma.announcement.findFirst({
      where: { relatedProjectCode: { in: codes }, type, ...(round ? roundFilter : {}) },
      orderBy: { createdAt: 'desc' },
      select: { id: true, title: true, type: true, status: true, publishDate: true, publicityEnd: true },
    });
    const carrierTypes: AnnouncementType[] = ['PRE_WIN_NOTICE', 'WIN_NOTICE', 'WIN_BID_NOTICE'];
    const firstPublished = async (round: boolean) => {
      const rows = await Promise.all(carrierTypes.map(t => pick(t, round)));
      return rows.find(r => r?.status === 'PUBLISHED') ?? null;
    };
    const notice = (await firstPublished(true)) ?? (await firstPublished(false));

    // 已确认中标人（2026-12-08 多家中标改口径：定标事实 winner 集合）——中标公告/预成交公示
    // 发布即确认，随状态返回供前端「公示载体 + 中标人」展示与核对（查询失败不阻塞状态判定）；
    // winner=首位（兼容既有单数消费面），winners=全集（每家一份通知书逐家发出）
    let winnerRows: Array<{ supplierId: string; supplierName: string; rank: number; bidPrice: number | null }> = [];
    try {
      winnerRows = await winnersOf(this.prisma, projectId);
    } catch { /* 候选人投影缺失不影响公示闸门判定 */ }
    const winnerProjection = winnerRows[0]
      ? { supplierName: winnerRows[0].supplierName, ...(winnerRows[0].bidPrice != null ? { bidPrice: winnerRows[0].bidPrice } : {}) }
      : null;
    const winnersProjection = winnerRows.map((w) => ({
      supplierName: w.supplierName,
      supplierId: w.supplierId,
      ...(w.bidPrice != null ? { bidPrice: w.bidPrice } : {}),
    }));

    if (!notice || notice.status !== 'PUBLISHED') {
      return { hasPublicity: false, publicityEnd: null, canIssueAward: false, announcement: null, winner: winnerProjection, winners: winnersProjection };
    }
    const now = new Date();
    // 中标公告（WIN_BID_NOTICE）2026-11-06 用户裁定已与采购公告同口径落库 publicityEnd
    // （编写侧起止选择直供、未直供兜底顺延 3 日，公开端期限内才显示内容）。此处的读时推导
    // 仅服务存量自愈：裁定前已发布的中标公告 publicityEnd 恒 null，按 publishDate+3 日补判，
    // 免迁移。其余载体维持「null 不放行」铁律（create/update 已兜底必设）。
    let publicityEnd = notice.publicityEnd;
    if (!publicityEnd && notice.type === 'WIN_BID_NOTICE' && notice.publishDate) {
      const derived = new Date(notice.publishDate);
      derived.setDate(derived.getDate() + 3);
      publicityEnd = derived;
    }
    // 公示期未设置（null）不再放行——create/update 路径已兜底必设；null 视为未满足（条例第54条）
    const canIssueAward = !!publicityEnd && now >= new Date(publicityEnd);
    return {
      hasPublicity: true,
      publicityEnd,
      canIssueAward,
      announcement: { id: notice.id, title: notice.title, type: notice.type },
      winner: winnerProjection,
      winners: winnersProjection,
    };
  }

  /** P1: 设置最高限价 + 价格分公式配置 + 评标办法 */
  async updatePriceConfig(
    projectId: string,
    dto: { ceilingPrice?: number; evaluationMethod?: string; priceFormulaConfig?: Record<string, unknown> | null; scoreTrimEnabled?: boolean },
    actorId?: string,
  ) {
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { id: true, stage: true, ceilingPrice: true } });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    // 旧轮写闸（2026-12-07 审查 Important-2）：PRICE_CONFIG_LOCKED 只锁 EVALUATING/ARCHIVED，
    // ABORTED 敞开是「流标重启前修正」窗口——仅指当前轮，旧轮同样拦
    await assertBidProjectNotPastRound(this.prisma, projectId);

    // P2-17（二轮审查收尾）：评标/归档阶段锁定价格与评标办法配置——评标办法在招标文件确定，
    // 评标中变更评标办法/最高限价/价格分公式会改变评分与排名口径（合规风险）；更正须走法定程序。
    // P1-2（第三波）窄口例外：EVALUATING 且现值缺失时允许【仅补设】ceilingPrice——修复
    // 「生成 400 引导补设 → 补设又 409」的三重死局；已有值调价/改公式仍锁（口径不变）
    const dtoKeys = Object.entries(dto).filter(([, v]) => v !== undefined).map(([k]) => k);
    const ceilingBackfillOnly = project.stage === 'EVALUATING'
      && dtoKeys.length === 1 && dtoKeys[0] === 'ceilingPrice'
      && (project.ceilingPrice === null || project.ceilingPrice === undefined);
    if (!ceilingBackfillOnly
      && (project.stage === 'EVALUATING' || project.stage === 'ARCHIVED')
      && (dto.evaluationMethod !== undefined || dto.ceilingPrice !== undefined || dto.priceFormulaConfig !== undefined || dto.scoreTrimEnabled !== undefined)) {
      throw new ConflictException({ error: '评标已开始，价格与评标办法配置已锁定；如需更正请按法定程序办理（仅允许补设此前缺失的最高限价）', code: 'PRICE_CONFIG_LOCKED' });
    }

    // 值校验（2026-09-26 价格分公式表单化设计 §3）：此前透传零校验——formulaType 拼错会在
    // 引擎 default 分支静默回退最低评标价法、K/penaltyRate 越界照收，错到生成评标结果才爆。
    if (dto.ceilingPrice !== undefined && (typeof dto.ceilingPrice !== 'number' || !Number.isFinite(dto.ceilingPrice) || dto.ceilingPrice < 0)) {
      throw new BadRequestException({ error: '最高限价须为非负数字', code: 'PRICE_CONFIG_INVALID' });
    }
    if (dto.scoreTrimEnabled !== undefined && typeof dto.scoreTrimEnabled !== 'boolean') {
      throw new BadRequestException({ error: '去极值开关须为布尔值', code: 'PRICE_CONFIG_INVALID' });
    }
    // 评标办法白名单（manual=专家评审手填，2026-09-26 增设；switch 消费点 default 落综合评估法类行为）
    if (dto.evaluationMethod !== undefined) {
      const legalMethods = ['comprehensive', 'lowest_price', 'qualified_lowest_price', 'none', 'manual'];
      if (typeof dto.evaluationMethod !== 'string' || !legalMethods.includes(dto.evaluationMethod)) {
        throw new BadRequestException({
          error: `评标办法非法（${String(dto.evaluationMethod)}）——合法值：${legalMethods.join(' / ')}`,
          code: 'PRICE_CONFIG_INVALID',
        });
      }
    }
    if (dto.priceFormulaConfig !== undefined && dto.priceFormulaConfig !== null) {
      const cfg: unknown = dto.priceFormulaConfig;
      if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) {
        throw new BadRequestException({ error: '价格分公式参数须为对象，或传 null 停用自动计算', code: 'PRICE_FORMULA_INVALID' });
      }
      const c = cfg as Record<string, unknown>;
      const legalTypes = ['lowest_price', 'benchmark_deviation', 'ratio'];
      if (typeof c.formulaType !== 'string' || !legalTypes.includes(c.formulaType)) {
        throw new BadRequestException({
          error: `价格分公式 formulaType 非法（${String(c.formulaType)}）——合法值：${legalTypes.join(' / ')}；停用请传 null`,
          code: 'PRICE_FORMULA_INVALID',
        });
      }
      // 数值参数（缺省=引擎默认，存在则须在合法区间）：K(0,1]、penaltyRate>0、noPenaltyRange≥0
      const numericRules: Array<[string, (n: number) => boolean, string]> = [
        ['K', (n) => n > 0 && n <= 1, '0 < K ≤ 1'],
        ['penaltyRate', (n) => n > 0, '> 0'],
        ['noPenaltyRange', (n) => n >= 0, '≥ 0'],
      ];
      for (const [key, ok, range] of numericRules) {
        const v = c[key];
        if (v === undefined) continue;
        if (typeof v !== 'number' || !Number.isFinite(v) || !ok(v)) {
          throw new BadRequestException({
            error: `价格分公式参数 ${key} 非法（${String(v)}）——合法区间 ${range}`,
            code: 'PRICE_FORMULA_INVALID',
          });
        }
      }
    }

    const data: Record<string, unknown> = {};
    if (dto.ceilingPrice !== undefined) data.ceilingPrice = dto.ceilingPrice;
    if (dto.evaluationMethod !== undefined) data.evaluationMethod = dto.evaluationMethod;
    if (dto.scoreTrimEnabled !== undefined) data.scoreTrimEnabled = dto.scoreTrimEnabled;
    if (dto.priceFormulaConfig !== undefined) {
      // null=停用公式：写 DbNull（SQL NULL，与建项默认「列空」同形态）——直接传 JS null
      // 会被 Prisma 记为 jsonb null 字面量（读回等价但存储形态与存量不一致）
      data.priceFormulaConfig = dto.priceFormulaConfig === null ? Prisma.DbNull : (dto.priceFormulaConfig as any);
    }

    return this.prisma.bidProject.update({ where: { id: projectId }, data, select: { id: true, ceilingPrice: true, evaluationMethod: true, priceFormulaConfig: true, scoreTrimEnabled: true } });
  }

  /** B3（GB/T 43711 7.2.3.6）：资格后审复核结果登记（登记制——评审线下完成，结果留痕） */
  /** N2/N3/N4/N8（2026-11-20b 复核轮）：终态写冻结——ARCHIVED/ABORTED 后写通道全关。
   *  bid 域新增写端点必须前置本闸（归档/流标数据的更正一律走数据修正流程）。 */
  private async assertProjectWritable(projectId: string): Promise<void> {
    const p = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true, name: true } });
    if (p?.stage === 'ARCHIVED' || p?.stage === 'ABORTED') {
      throw new ConflictException({
        error: `项目【${p.name}】已${p.stage === 'ARCHIVED' ? '归档' : '流标'}，该写通道已冻结；如需更正请走数据修正流程`,
        code: 'PROJECT_TERMINAL',
      });
    }
  }

  async registerQualificationReview(projectId: string, result: string) {
    if (!result?.trim()) throw new BadRequestException({ error: '请填写复核结果', code: 'RESULT_REQUIRED' });
    await this.assertProjectWritable(projectId); // N3：资格后审结论归档后不可扰动
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { id: true, name: true } });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    const updated = await this.prisma.bidProject.update({
      where: { id: projectId },
      data: { qualificationReviewResult: result.trim() },
      select: { id: true, qualificationReviewResult: true },
    });
    await this.prisma.bidSupervisionLog.create({
      data: { projectId, time: new Date(), role: '采购人', action: '资格后审复核登记', target: project.name, result: result.trim().slice(0, 200), riskFlag: '无' },
    }).catch(() => {});
    return updated;
  }

  /** A-151：评标报告章节附注（签字包生成前编辑，docx 渲染；重新生成取最新值） */
  async getReportNotes(projectId: string) {
    const p = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { reportNotes: true } });
    return { notes: (p?.reportNotes as ReportNoteItemDto[] | null) ?? [] };
  }
  async setReportNotes(projectId: string, dto: ReportNotesDto, actorId?: string) {
    await this.assertProjectWritable(projectId); // N4：终态冻结
    // N4：签字包闭环后附注与已签 PDF 分叉——闭环即锁（归档前窗口同护）
    const closedPacket = await this.prisma.bidSignPacket.findUnique({ where: { projectId }, select: { closedAt: true } });
    if (closedPacket?.closedAt) {
      throw new ConflictException({ error: '评标签字已闭环，报告附注不可再编辑；如需更正请走数据修正流程重开签字包', code: 'SIGN_PACKET_CLOSED' });
    }
    const p = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { name: true } });
    if (!p) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    // notes 缺省/null 归一空数组（@IsOptional 放行 body {}/{"notes":null}）——否则日志行 .map 在 create 参数求值阶段同步抛 TypeError（.catch 挂在返回的 Promise 上救不了）→ 500 且清空绕过留痕
    const notes = dto.notes ?? [];
    // service 硬校验与 DTO @IsIn 双保险（直调或白名单管道剥落时兜底）
    for (const n of notes) {
      if (!(REPORT_NOTE_SECTIONS as readonly string[]).includes(n.section)) {
        throw new BadRequestException({ error: `非法章节 ${n.section}（仅允许 一~十）`, code: 'INVALID_SECTION' });
      }
    }
    await this.prisma.bidProject.update({ where: { id: projectId }, data: { reportNotes: notes as any } });
    await this.prisma.bidSupervisionLog.create({ data: { projectId, time: new Date(), role: '系统', target: p.name,
      action: '评标报告附注编辑', result: notes.map(n => `第${n.section}节 ${n.content.length} 字`).join('；') || '清空附注', riskFlag: '无', operatorId: actorId ?? null } }).catch(e => this.logger.warn('监督日志写入失败(action=评标报告附注编辑): ' + String(e)));
    return { success: true };
  }

  /** A3: 推送中标通知书给中标供应商 */
  async deliverAwardLetter(
    projectId: string,
    dto: {
      winnerName: string; winnerSupplierId?: string; content?: Record<string, unknown>; letterAssetId?: string;
      /** 随发阳光采购中标结果（SCM0005）——带即推送；配置有误在落库前拒绝 */
      sunshineResult?: SunshineAwardResultConfigDto;
    },
    actorId?: string,
  ) {
    if (dto.sunshineResult) assertSunshineResultConfig(dto.sunshineResult);
    await assertBidProjectNotPastRound(this.prisma, projectId); // 旧轮只读（2026-12-07）
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { name: true, projectCode: true, projectManagementItemId: true, stage: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    // P3-25（2026-11-20 全链路审查）：归档前置——定标属完整归档后的收尾动作，原仅公示期+
    // 一致性闸（手工 API 可对 EVALUATING 项目发中标通知书=定标先于归档）。公告侧 WIN_BID_NOTICE
    // 发布的前置属公告域另行收口，此处把通知书出口钉在 ARCHIVED 之后。
    if (project.stage !== 'ARCHIVED') {
      throw new ConflictException({ error: '中标通知书须在项目完整归档后发出（当前阶段未归档）', code: 'AWARD_BEFORE_ARCHIVE' });
    }

    // 公示期硬闸——公示未发布或未期满不得发出中标通知书（实施条例第54条）
    const publicity = await this.getPublicityStatus(projectId);
    if (!publicity.canIssueAward) {
      throw new ConflictException({
        error: publicity.hasPublicity
          ? `中标候选人公示期未满（公示期至 ${new Date(publicity.publicityEnd!).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}），不得发出中标通知书`
          : '中标候选人公示未发布，不得发出中标通知书',
        code: 'PUBLICITY_NOT_ENDED',
      });
    }

    // 中标人一致性（2026-12-08 多家中标改口径）：以定标事实 winner 集合为准（生成默认 rank1，
    // 并列中标经 :3007 标记）——接收人须 ∈ 集合，防向任意供应商发通知书；每家各发一份
    const winnerSet = await winnersOf(this.prisma, projectId);
    if (winnerSet.length === 0) {
      throw new BadRequestException({ error: '缺少定标记录（中标人），无法发出通知书', code: 'WINNER_MISMATCH' });
    }
    const winnerResult =
      (dto.winnerSupplierId ? winnerSet.find((w) => w.supplierId === dto.winnerSupplierId) : undefined)
      ?? (dto.winnerName ? winnerSet.find((w) => w.supplierName === dto.winnerName) : undefined)
      ?? winnerSet[0];
    if (dto.winnerSupplierId && dto.winnerSupplierId !== winnerResult.supplierId) {
      throw new BadRequestException({ error: '中标通知书接收人与定标中标人不一致', code: 'WINNER_MISMATCH' });
    }
    if (dto.winnerName && dto.winnerName !== winnerResult.supplierName) {
      throw new BadRequestException({ error: '中标通知书中标人与定标中标人不一致', code: 'WINNER_MISMATCH' });
    }
    const supplierId = winnerResult.supplierId;
    const supplierName = winnerResult.supplierName;

    if (!dto.letterAssetId?.trim()) {
      throw new BadRequestException({ error: '请先上传中标通知书文件', code: 'AWARD_LETTER_ASSET_REQUIRED' });
    }
    if (!actorId) {
      throw new BadRequestException({ error: '无法核验通知书文件上传人', code: 'AWARD_LETTER_ASSET_INVALID' });
    }
    const letterAssetId = dto.letterAssetId.trim();
    const letterAsset = await this.prisma.fileAsset.findFirst({
      where: { id: letterAssetId, category: 'contract_document', uploaderId: actorId },
      select: { id: true, mimeType: true, size: true },
    });
    if (!letterAsset) {
      throw new BadRequestException({ error: '通知书文件不存在、分类不符或不属于当前账号', code: 'AWARD_LETTER_ASSET_INVALID' });
    }
    if (!AWARD_LETTER_MIME_TYPES.has(letterAsset.mimeType)) {
      throw new BadRequestException({
        error: '中标通知书仅支持可信的 PDF 或 Word 文件',
        code: 'AWARD_LETTER_ASSET_TYPE_INVALID',
      });
    }
    if (letterAsset.size > AWARD_LETTER_MAX_ASSET_BYTES) {
      throw new BadRequestException({
        error: '中标通知书文件不得超过 20 MiB',
        code: 'AWARD_LETTER_ASSET_TOO_LARGE',
      });
    }

    const delivery = await this.prisma.$transaction(async (tx) => {
      const deliveryKey = { projectId_supplierId: { projectId, supplierId } };
      const existing = await tx.awardLetterDelivery.findUnique({
        where: deliveryKey,
        select: { id: true, signedAt: true, deliveredAt: true },
      });

      if (existing?.signedAt) {
        throw new ConflictException({
          error: '中标通知书已签收，不可覆盖或重新交付',
          code: 'AWARD_LETTER_ALREADY_SIGNED',
        });
      }

      const [otherDeliveryBinding, contractBinding, fulfillmentBinding] = await Promise.all([
        tx.awardLetterDelivery.findFirst({
          where: {
            letterAssetId,
            NOT: { projectId, supplierId },
          },
          select: { id: true },
        }),
        tx.contract.findFirst({
          where: {
            OR: [
              { draftAssetId: letterAssetId },
              { signedAssetId: letterAssetId },
            ],
          },
          select: { id: true },
        }),
        tx.contractFulfillment.findFirst({
          where: { proofAssetId: letterAssetId },
          select: { id: true },
        }),
      ]);
      if (otherDeliveryBinding || contractBinding || fulfillmentBinding) {
        throw new ConflictException({
          error: '该中标通知书文件已绑定其他业务记录，不可重复使用',
          code: 'AWARD_LETTER_ASSET_ALREADY_BOUND',
        });
      }

      const nowMs = Date.now();
      const deliveredAt = new Date(existing?.deliveredAt
        ? Math.max(nowMs, existing.deliveredAt.getTime() + 1)
        : nowMs);

      if (!existing) {
        return tx.awardLetterDelivery.create({
          data: {
            projectId,
            supplierId,
            supplierName,
            content: (dto.content as any) ?? undefined,
            letterAssetId,
            deliveredAt,
          },
        });
      }

      // 未签收通知书可重发，但新文件不能继承旧文件的查看回执。
      // signedAt 条件是并发闸门：若供应商在读取后先完成签收，本更新必须零命中并拒绝。
      const updated = await tx.awardLetterDelivery.updateMany({
        where: { id: existing.id, signedAt: null, deliveredAt: existing.deliveredAt },
        data: {
          supplierName,
          content: (dto.content as any) ?? undefined,
          letterAssetId,
          deliveredAt,
          receivedAt: null,
          signedBy: null,
        },
      });
      if (updated.count !== 1) {
        const current = await tx.awardLetterDelivery.findUnique({
          where: { id: existing.id },
          select: { signedAt: true, deliveredAt: true },
        });
        if (current?.signedAt) {
          throw new ConflictException({
            error: '中标通知书已签收，不可覆盖或重新交付',
            code: 'AWARD_LETTER_ALREADY_SIGNED',
          });
        }
        throw new ConflictException({
          error: '中标通知书版本已变更，请刷新后重试',
          code: 'AWARD_LETTER_VERSION_CHANGED',
        });
      }

      const persisted = await tx.awardLetterDelivery.findUnique({ where: { id: existing.id } });
      if (!persisted) {
        throw new ConflictException({
          error: '中标通知书版本已变更，请刷新后重试',
          code: 'AWARD_LETTER_VERSION_CHANGED',
        });
      }
      return persisted;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    // CTS A-203：定标（发出中标通知书）即从交易链自动回写台账中标信息，
    // 替代手工维护 awardedSupplier 的双头不一致；管理端手工值仍可兜底覆盖（回写幂等，值一致则跳过）。
    try {
      // PMI.bidProjects（1:N）：通过 BidProject.projectManagementItemId 反查宿主台账项
      const pmi = await this.prisma.projectManagementItem.findFirst({
        where: { bidProjects: { some: { id: projectId } } },
        select: { id: true, awardedSupplier: true },
      });
      if (pmi && pmi.awardedSupplier !== supplierName) {
        await this.prisma.projectManagementItem.update({
          where: { id: pmi.id },
          data: { awardedSupplier: supplierName },
        });
      }
    } catch {
      // 回写失败不阻断通知书发出（台账可手工兜底）
    }

    // 定向通知中标供应商（不再广播全体供应商）
    try {
      // BidEvaluationResult.supplierId / AwardLetterDelivery.supplierId 均保存 BidSupplier.id，
      // 必须先沿 BidSupplier → Supplier → User 解析真实站内信接收人。
      const winner = await this.prisma.bidSupplier.findUnique({
        where: { id: supplierId },
        select: { supplier: { select: { userId: true } } },
      });
      if (winner?.supplier?.userId) {
        await this.notificationService.sendToUser(winner.supplier.userId, ['in_app'], {
          type: 'AWARD_LETTER',
          title: `中标通知书：${project.name}`,
          content: `恭喜贵公司中标${project.name}，请及时签收中标通知书。`,
          link: `/award-letters?deliveryId=${encodeURIComponent(delivery.id)}`,
        });
      } else {
        this.logger.warn(`中标通知书已生成，但供应商 ${supplierName} 无关联用户，跳过站内信`);
      }
    } catch { /* 通知失败不阻塞 */ }

    // A-105：定标联动——发出中标通知书即提醒经办逐家退还未中标供应商的响应担保
    //（实施条例第57条：合同签订后5日内向中标人和未中标人退还；GB/T 43711 7.5.4.4）。
    // 幂等：systemConfig marker bond_return_reminder_award:<projectId>（每项目只提醒一次，仅在发送成功后写入——
    // 失败不占坑，日调度 bond_return_reminded:* 第二通道兜底）；失败不阻塞通知书。
    try {
      const markerKey = `bond_return_reminder_award:${projectId}`;
      const reminded = await this.prisma.systemConfig.findUnique({ where: { key: markerKey } });
      if (!reminded) {
        const pending = await this.prisma.bidSupplier.findMany({
          // pending 谓词收口共享 util——补 submitStatus=已提交（hook 原漏）与
          // bondReturnReason=null（不予退还=终局，三处原都漏）；winner 排除保留（保守方向）
          where: pendingBondReturnWhere({ projectId, supplierName: { not: supplierName } }),
          select: { supplierName: true },
        });
        if (pending.length > 0) {
          const names = pending.slice(0, 5).map(s => s.supplierName).join('、');
          try {
            // 2026-10-09 串号修复：退还经办=项目创建人，定向提醒（原按 staff 全平台广播）。
            // 解析失败不发送也不占坑（marker 仅在成功发送后写入，同「失败不占坑」语义）
            const creatorId = await resolveProjectCreatorId(this.prisma, project.projectManagementItemId);
            if (creatorId) {
              await this.notificationService.sendToUser(creatorId, ['in_app'], {
                type: 'BOND_REFUND_DUE',
                // 标题与日调度扫描通道（scheduler scanBondReturns）统一为「响应担保待退还提醒」
                // ——2026-10-29 文案治理：双通道（定标即时+每日兜底）此前标题各一词、已漂移
                title: '投标保证金待退还提醒',
                content: `${project.name}已发出中标通知书，尚有 ${pending.length} 家未中标人的投标保证金未登记退还（实施条例第57条：合同签订后5日内退还）：${names}${pending.length > 5 ? '…' : ''}。请在项目管理-合同面板逐家登记退还。`,
                // 深链 ID 空间修正（2026-10-09 复核）：/projects?projectId= 按 PMI id 匹配，
                // 原传 BidProject id 面板永不定位（旧广播同病，现唯一收件人恰是点击人，必须修）
                link: project.projectManagementItemId ? `/projects?projectId=${project.projectManagementItemId}` : '/projects',
              });
              await this.prisma.systemConfig.upsert({
                where: { key: markerKey },
                update: { value: new Date().toISOString() },
                create: { key: markerKey, value: new Date().toISOString() },
              });
            }
          } catch (e) {
            this.logger.warn(`A-105 定标提醒发送失败 project=${projectId}: ${String(e)}`);
          }
        }
      }
    } catch { /* 逐家退还提醒失败不阻塞中标通知书 */ }

    // 定标即定向通知所有未中标投标人（《招标投标法》第45条；公开预成交公示不构成定向通知）。
    // 口径：已投递家（status='submitted'）排除中标人（BidSupplier.id→Supplier.id）；幂等：
    // systemConfig marker award_result_notified:<projectId>（成功后写、失败不占坑；未签收重发
    // 通知书不重复通知落标家）。响应担保退还另行通知（A-105）。
    try {
      const markerKey = `award_result_notified:${projectId}`;
      const alreadyNotified = await this.prisma.systemConfig.findUnique({ where: { key: markerKey } });
      if (!alreadyNotified) {
        const winnerRow = await this.prisma.bidSupplier.findUnique({
          where: { id: supplierId },
          select: { supplierId: true },
        });
        const winnerSupplierId = winnerRow?.supplierId ?? null;
        const submissions = await this.prisma.supplierBidSubmission.findMany({
          where: { projectId, status: 'submitted' },
          select: { supplierId: true },
        });
        const loserSupplierIds = [...new Set(
          submissions.map(x => x.supplierId).filter((v): v is string => !!v && v !== winnerSupplierId),
        )];
        if (loserSupplierIds.length > 0) {
          const loserUsers = await this.prisma.supplier.findMany({
            where: { id: { in: loserSupplierIds } },
            select: { userId: true },
          });
          const userIds = [...new Set(loserUsers.map(u => u.userId).filter((u): u is string => !!u))];
          for (const uid of userIds) {
            await this.notificationService.sendToUser(uid, ['in_app'], {
              type: 'BID_AWARD_RESULT',
              title: `定标结果通知：${project.name}`,
              content: `项目 ${project.projectCode}（${project.name}）已完成定标，中标人：${supplierName}。感谢贵公司参与本项目投标。投标保证金退还事宜将按《招标投标法实施条例》第57条另行通知安排。`,
              link: `/my-bids/${projectId}/opening-hall`,
            }).catch(() => {});
          }
          if (userIds.length > 0) {
            await this.prisma.systemConfig.upsert({
              where: { key: markerKey },
              update: { value: new Date().toISOString() },
              create: { key: markerKey, value: new Date().toISOString() },
            });
          }
        }
      }
    } catch { /* 落标通知失败不阻塞中标通知书（法45条义务由重发路径兜底） */ }

    // 阳光采购中标结果（SCM0005）随发：定标事实已由上面的交付落库，推送只读评标结果与供应商档案；
    // 同步等待（平台侧单次 15 秒超时上限），响应回来时留痕已落、区块即能显示推送结果。
    // 任何异常只告警——不改写已发出的通知书，事后可从区块手动补推
    if (dto.sunshineResult) {
      try {
        await this.doPushSunshineAwardResult(projectId, project, dto.sunshineResult, actorId);
      } catch (e) {
        this.logger.warn(`阳光采购中标结果随发推送异常 project=${projectId}: ${String(e)}`);
      }
    }

    return delivery;
  }

  /** 阳光采购中标结果（SCM0005）：区块预填数据 + 最近一次推送留痕（只读，无闸门） */
  async getSunshineAwardResult(projectId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { name: true, projectCode: true, projectManagementItemId: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    // 中标人与通知书出口同一查询（2026-12-08 多家中标：定标事实 winner 集合）——
    // 推送的就是收到通知书的那几家；winner=首位（兼容单数消费面），winners=全集
    const winnerRows = await winnersOf(this.prisma, projectId);
    const winnerEntries = await Promise.all(winnerRows.map(async (w) => ({
      supplierName: w.supplierName,
      creditCode: await this.resolveWinnerCreditCode(w.supplierId),
      winningAmount: sunshineWinningAmountWan(w.bidPrice),
      companyUnique: '',
    })));
    const winner = winnerEntries[0] ?? null;
    return {
      planUnique: sunshinePlanUnique(project),
      packageName: project.name,
      winner,
      winners: winnerEntries,
      // 本项目的招标基础信息（弹窗只读核对：中标结果推送前随之一并重推，标段阶段落「招标完成」）
      baseInfo: await this.resolveSunshineBaseInfo(project),
      record: (await this.sunshinePush?.getAwardResult(projectId)) ?? null,
    };
  }

  /** 阳光采购中标结果（SCM0005）手动推送/重新推送——须已发出中标通知书（定标事实已成立） */
  async pushSunshineAwardResult(projectId: string, config: SunshineAwardResultConfigDto, actorId?: string) {
    assertSunshineResultConfig(config);
    await assertBidProjectNotPastRound(this.prisma, projectId); // 旧轮只读（2026-12-07）
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { name: true, projectCode: true, projectManagementItemId: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    const delivered = await this.prisma.awardLetterDelivery.findFirst({ where: { projectId }, select: { id: true } });
    if (!delivered) {
      throw new ConflictException({ error: '请先发出中标通知书，再推送中标结果', code: 'AWARD_RESULT_BEFORE_LETTER' });
    }
    return this.doPushSunshineAwardResult(projectId, project, config, actorId);
  }

  /** 解析中标人信用代码/金额并交推送服务（随发与手动推送共用；发布人留空回落操作人姓名） */
  private async doPushSunshineAwardResult(
    projectId: string,
    project: { name: string; projectCode: string; projectManagementItemId: string | null },
    config: SunshineAwardResultConfigDto,
    actorId?: string,
  ): Promise<SunshineAwardResultRecord | null> {
    if (!this.sunshinePush) return null;
    // 2026-12-08 多家中标：定标事实 winner 集合逐家解析（信用代码/金额），winnings 数组一条推多家；
    // 任一家缺失由推送服务整条 blocked（具名提示）。单家时同样走 winners 数组（单元素）
    const winnerRows = await winnersOf(this.prisma, projectId);
    if (winnerRows.length === 0) {
      throw new BadRequestException({ error: '缺少定标记录（中标人），无法推送中标结果', code: 'WINNER_MISMATCH' });
    }
    const winnerList = await Promise.all(winnerRows.map(async (w) => {
      const code = await this.resolveWinnerCreditCode(w.supplierId);
      return {
        supplierName: w.supplierName,
        creditCode: code,
        winningAmount: sunshineWinningAmountWan(w.bidPrice),
        companyUnique: config.companyUnique?.trim() || code || '',
      };
    }));
    const creditCode = winnerList[0].creditCode;
    let issueUserName = config.issueUserName?.trim() ?? '';
    if (!issueUserName && actorId) {
      const actor = await this.prisma.user.findUnique({ where: { id: actorId }, select: { displayName: true, username: true } });
      issueUserName = actor?.displayName || actor?.username || '';
    }
    if (!issueUserName) {
      throw new BadRequestException({ error: '无法确定发布人，请填写发布人名称', code: 'SUNSHINE_RESULT_CONFIG_INVALID' });
    }
    return this.sunshinePush.onAwardResult({
      projectId,
      planUnique: sunshinePlanUnique(project),
      packageName: project.name,
      supplierName: winnerList[0].supplierName,
      creditCode,
      winningAmount: winnerList[0].winningAmount,
      companyUnique: winnerList[0].companyUnique,
      winners: winnerList,
      content: config.content.trim(),
      issueUserName,
      isPublicityPublish: config.isPublicityPublish ?? 1,
      baseInfo: await this.resolveSunshineBaseInfo(project),
    });
  }

  /** 本项目最近一次同步发布的招标基础信息（SCM0001）——中标结果推送前重推基础信息用。只认已发布
   *  且快照启用的公告（草稿里的配置从未推送过，平台侧没有这份基础信息）；溯源键须与本次推送的标段键
   *  一致（同项目多标段不串）。查不到或查询出错 → null（只推中标结果，不阻断） */
  private async resolveSunshineBaseInfo(
    project: { projectManagementItemId: string | null; projectCode: string },
  ): Promise<{
    config: SunshineBaseInfoConfig; issueType: 1 | 2; isExternal: 0 | 1; source: string; sourceAt: string;
  } | null> {
    try {
      const planUnique = sunshinePlanUnique(project);
      const codes = await this.resolveAnnouncementCodes(project);
      const rows = await this.prisma.announcement.findMany({
        where: { relatedProjectCode: { in: codes }, status: 'PUBLISHED' },
        orderBy: { createdAt: 'desc' },
        select: { title: true, publishDate: true, createdAt: true, metadata: true },
      });
      for (const row of rows) {
        const snap = ((row.metadata as Record<string, unknown> | null)?.sunshinePublish ?? undefined) as {
          enabled?: boolean; projectId?: string; issueType?: 1 | 2; isExternal?: 0 | 1; config?: SunshineBaseInfoConfig;
        } | undefined;
        if (!snap?.enabled || !snap.config?.planCode) continue;
        if ((snap.projectId || '') !== planUnique) continue;
        return {
          config: snap.config,
          issueType: snap.issueType === 2 ? 2 : 1,
          isExternal: snap.isExternal === 0 ? 0 : 1,
          // 出处时刻回 ISO、由页面按浏览器时区显示——服务端不按宿主时区拼墙上时间（宿主时区不保证是北京时间）
          source: row.title,
          sourceAt: new Date(row.publishDate ?? row.createdAt).toISOString(),
        };
      }
      return null;
    } catch (e) {
      this.logger.warn(`阳光采购招标基础信息查询失败 project=${project.projectCode}: ${String(e)}`);
      return null;
    }
  }

  /** 中标人统一社会信用代码（BidSupplier → Supplier.creditCode；未登记 → null，推送侧据此不外发） */
  private async resolveWinnerCreditCode(bidSupplierId: string): Promise<string | null> {
    const row = await this.prisma.bidSupplier.findUnique({
      where: { id: bidSupplierId },
      select: { supplier: { select: { creditCode: true } } },
    });
    return row?.supplier?.creditCode?.trim() || null;
  }

  /** A3: 查询中标通知书签收状态 */
  async getAwardLetterStatus(projectId: string) {
    const deliveries = await this.prisma.awardLetterDelivery.findMany({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
    });
    const assetIds = [...new Set(deliveries.map(item => item.letterAssetId).filter((id): id is string => Boolean(id)))];
    const signerIds = [...new Set(deliveries.map(item => item.signedBy).filter((id): id is string => Boolean(id)))];
    const [assets, signers] = await Promise.all([
      assetIds.length
        ? this.prisma.fileAsset.findMany({
            where: { id: { in: assetIds } },
            select: { id: true, originalName: true, mimeType: true, size: true, sha256: true, createdAt: true },
          })
        : [],
      signerIds.length
        ? this.prisma.user.findMany({
            where: { id: { in: signerIds } },
            select: { id: true, username: true, displayName: true },
          })
        : [],
    ]);
    const assetById = new Map<string, (typeof assets)[number]>();
    for (const asset of assets) assetById.set(asset.id, asset);
    const signerById = new Map<string, string>();
    for (const user of signers) signerById.set(user.id, user.displayName || user.username);

    return deliveries.map(delivery => ({
      ...delivery,
      receiptNo: `AL-${delivery.id.replace(/[^a-zA-Z0-9]/g, '').slice(-12).toUpperCase() || 'RECEIPT'}`,
      signedByName: delivery.signedBy ? signerById.get(delivery.signedBy) ?? null : null,
      letterAsset: delivery.letterAssetId ? assetById.get(delivery.letterAssetId) ?? null : null,
    }));
  }

  /** D2: 采购端裁决专家异议工单 */
  async resolveExpertDispute(projectId: string, disputeId: string, dto: { response: string; status: string; invalidateBidSupplierId?: string }, actorId?: string) {
    const dispute = await this.prisma.expertDispute.findUnique({ where: { id: disputeId } });
    if (!dispute || dispute.projectId !== projectId) throw new BadRequestException({ error: '异议不存在', code: 'NOT_FOUND' });
    if (dispute.status !== 'open') throw new BadRequestException({ error: '该异议已处理，不可重复裁决', code: 'DISPUTE_NOT_OPEN' });

    // 阶段门控 — 仅评标阶段可裁决（ARCHIVED 只读回看）
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'EVALUATING') {
      throw new BadRequestException({ error: '项目不在评标阶段，无法裁决异议', code: 'PROJECT_NOT_EVALUATING' });
    }

    // 废标联动：采纳时可同时把指定供应商置为 invalid（须属于本项目）
    let invalidateTarget: { id: string; supplierName: string } | null = null;
    if (dto.status === 'resolved' && dto.invalidateBidSupplierId) {
      const bs = await this.prisma.bidSupplier.findFirst({
        where: { id: dto.invalidateBidSupplierId, projectId },
        select: { id: true, supplierName: true },
      });
      if (!bs) throw new BadRequestException({ error: '废标供应商不属于本项目', code: 'SUPPLIER_NOT_IN_PROJECT' });
      invalidateTarget = bs;
    }

    const statusLabel = dto.status === 'resolved' ? '已采纳' : '已驳回';
    const now = new Date();

    // 事务：乐观锁 updateMany（防并发双裁）+ 监督日志 + 审计日志 + 废标联动
    const result = await this.prisma.$transaction(async (tx) => {
      const res = await tx.expertDispute.updateMany({
        where: { id: disputeId, status: 'open' },
        data: { status: dto.status, response: dto.response, resolvedBy: actorId, resolvedAt: now },
      });
      if (res.count === 0) throw new BadRequestException({ error: '该异议已被处理', code: 'DISPUTE_NOT_OPEN' });

      // 废标联动：同事务内置 invalid + 高风险监督日志 + B3 决议记录
      if (invalidateTarget) {
        await tx.bidSupplier.update({ where: { id: invalidateTarget.id }, data: { bidValidity: 'invalid' } });
        // #1: scoreItemId 可空 + 无 Prisma 管理 unique → findFirst + create/update
        const existingInv = await tx.bidInvalidBid.findFirst({
          where: { projectId, supplierId: invalidateTarget.id, source: 'dispute' },
        });
        if (existingInv) {
          await tx.bidInvalidBid.update({
            where: { id: existingInv.id },
            data: { reason: `异议裁决废标：${dto.response}`, actorId: actorId ?? null, status: 'invalid' },
          });
        } else {
          await tx.bidInvalidBid.create({
            data: { projectId, supplierId: invalidateTarget.id, source: 'dispute', failCount: 0, totalCount: 0, status: 'invalid', reason: `异议裁决废标：${dto.response}`, actorId: actorId ?? null },
          });
        }
        await tx.bidSupervisionLog.create({
          data: {
            projectId, time: now, role: '采购管理员', target: invalidateTarget.supplierName,
            action: '依专家异议裁决废标',
            result: `异议「${dispute.title}」采纳→废标：${dto.response}`, riskFlag: '高风险',
          },
        });
        // H6: 废标联动——清除已有评标结果，强制下次 generateEvaluationResults 重算
        // 与 manualMarkInvalidBid 共用同一口径（invalidateEvaluationResultsAndPacket）
        await this.invalidateEvaluationResultsAndPacket(tx, projectId, invalidateTarget.supplierName);
      }

      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: now, role: '采购管理员', target: dispute.expertName,
          action: `裁决专家异议·${statusLabel}`,
          result: `${dispute.title}：${dto.response}`,
          riskFlag: dto.status === 'resolved' ? '中风险' : '低风险',
        },
      });

      if (actorId) {
        await tx.auditLog.create({
          data: { userId: actorId, action: 'EXPERT_DISPUTE_RESOLVE', resourceType: `ExpertDispute:${disputeId}`, details: { projectId, status: dto.status, title: dispute.title, invalidateBidSupplierId: dto.invalidateBidSupplierId ?? null } },
        });
      }

      return tx.expertDispute.findUnique({ where: { id: disputeId } });
    });

    // 终审补（P1-6）：废标联动后口径收缩——全体专家 progress 重算 + WS 里程碑
    if (invalidateTarget) {
      await this.recomputeExpertsAfterValidityChange(projectId);
      this.gateway?.notifyBidValidity?.(projectId, { supplierId: invalidateTarget.id, failCount: 0, totalCount: 0, status: 'invalid' });
    }

    // 通知专家异议裁决结果（fire-and-forget）
    try {
      const expert = await this.prisma.bidExpert.findUnique({ where: { id: dispute.expertId }, select: { userId: true } });
      if (expert?.userId) {
        await this.notificationService.sendToUser(expert.userId, ['in_app'], {
          type: 'EXPERT_DISPUTE_RESOLVED',
          title: `异议${statusLabel}：${dispute.title}`,
          content: dto.response,
          link: `/evaluate/${projectId}`,
        });
      }
    } catch { /* 通知失败不阻塞裁决 */ }

    return result;
  }

  /** B5（2026-11-12）：废标复议推翻路径复用（ExpertService 经 DI 调用）——与异议裁决/手动废标同口径：
   *  无结果时 no-op；未闭环签字包随结果作废并重置签字状态；已闭环包 409 在调用方事务内回滚。 */
  async invalidateResultsForRuling(tx: any, projectId: string, targetName: string): Promise<void> {
    return this.invalidateEvaluationResultsAndPacket(tx, projectId, targetName);
  }

  /**
   * H6/废标联动——清除已有评标结果并失效未闭环签字包（事务内调用）。
   * resolveExpertDispute 与 manualMarkInvalidBid（及 B5 复议推翻路径经 invalidateResultsForRuling）共用同一口径：
   * 已有官方结果即清除、未闭环签字包删除并重置全员签字状态（快照与结果分叉）；闭环包抛 409
   * SIGN_PACKET_CLOSED（spec §10 闭环后不可更正，由外层事务回滚保证废标本身不生效）。无结果时不触碰结果/签字包。
   */
  private async invalidateEvaluationResultsAndPacket(tx: any, projectId: string, targetName: string): Promise<void> {
    const existingResults = await tx.bidEvaluationResult.count({ where: { projectId } });
    if (existingResults === 0) return;
    const closedPacket = await tx.bidSignPacket.findUnique({ where: { projectId }, select: { closedAt: true } });
    if (closedPacket?.closedAt) {
      throw new ConflictException({ error: '评标签字已闭环，废标将清除已签字的评标结果；如需更正请走数据修正流程重开签字包', code: 'SIGN_PACKET_CLOSED' });
    }
    await tx.bidEvaluationResult.deleteMany({ where: { projectId } });
    await tx.bidSupervisionLog.create({
      data: { projectId, time: new Date(), role: '系统', target: targetName, action: '废标联动·评标结果已清除', result: '请重新生成评标结果', riskFlag: '中' },
    });
    const stalePacket = await tx.bidSignPacket.findUnique({ where: { projectId } });
    if (stalePacket) {
      await tx.bidSignPacket.delete({ where: { projectId } });
      await tx.bidExpert.updateMany({
        where: { projectId, expertRole: '正选' },
        data: {
          signStatus: 'PENDING', signStatusAt: null, signRegisteredBy: null, signScanFileId: null,
          dissentingOpinion: null, dissentingReason: null,
        },
      });
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '系统', target: targetName,
          action: '废标联动·签字包已失效',
          result: `旧包指纹 ${stalePacket.sha256.slice(0, 16)}… 已作废，重算结果后须重新生成签字包`,
          riskFlag: '高',
        },
      });
    }
  }

  /** B1: 手动标记废标(围标/串标/资质造假等非通过性违规) */
  async manualMarkInvalidBid(projectId: string, supplierId: string, reason: string, actorId?: string) {
    const supplier = await this.prisma.bidSupplier.findFirst({ where: { id: supplierId, projectId } });
    if (!supplier) throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });

    // #23a: 阶段门控 — 仅评标阶段可手动废标
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'EVALUATING') {
      throw new BadRequestException({ error: '项目不在评标阶段，无法手动废标', code: 'PROJECT_NOT_EVALUATING' });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.bidSupplier.update({ where: { id: supplierId }, data: { bidValidity: 'invalid' } });
      // B3: 废标决议记录 — source='manual', findFirst+create/update 避免复合 unique 查 null
      const existingManual = await tx.bidInvalidBid.findFirst({
        where: { projectId, supplierId, source: 'manual' },
      });
      if (existingManual) {
        await tx.bidInvalidBid.update({
          where: { id: existingManual.id },
          data: { reason, actorId, status: 'invalid' },
        });
      } else {
        await tx.bidInvalidBid.create({
          data: { projectId, supplierId, source: 'manual', failCount: 0, totalCount: 0, status: 'invalid', reason, actorId },
        });
      }
      await tx.bidSupervisionLog.create({
        data: { projectId, time: new Date(), role: '采购管理员', target: supplier.supplierName,
          action: '手动废标', result: `原因: ${reason}`, riskFlag: '高风险' },
      });
      // 与撤销路径成对留审计（AuditLog 法定留存）：操作人缺省时（系统链路）不记
      if (actorId) {
        await tx.auditLog.create({
          data: {
            userId: actorId, action: 'BID_MANUAL_INVALID_BID_MARK',
            resourceType: `${supplier.supplierName}:${supplierId}`,
            details: { projectId, supplierId, reason },
          },
        });
      }
      // 与异议裁决废标同口径——已有官方评标结果时联动清除并
      // 失效未闭环签字包；闭环包 409 拦截（事务回滚，废标不生效）。旧实现仅置
      // bidValidity=invalid，已生成的官方结果/签字包仍把该供应商当有效候选人，
      // 形成「已签字的法定文件与废标事实并存」的矛盾并绕过 spec §10 闭环不可更正语义。
      await this.invalidateEvaluationResultsAndPacket(tx, projectId, supplier.supplierName);
    });
    // 终审补（P1-6）：host 侧废标写入后口径收缩——全体正选专家 progress 重算
    // （投票翻转路径在 ExpertService.submitScores 内同款）+ WS 里程碑（专家端置灰与进度即时更新）
    await this.recomputeExpertsAfterValidityChange(projectId);
    this.gateway?.notifyBidValidity?.(projectId, { supplierId, failCount: 0, totalCount: 0, status: 'invalid' });
    return { invalidated: true };
  }

  /** 终审补（P1-6）：废标状态变更（host 侧处置）后全体正选专家按可评集合重算 progress。
   *  不在此重算则未评分该家的专家存量 progress 永卡 N-1/N，报告确认闸（getReport/confirmReport）连锁卡死 */
  private async recomputeExpertsAfterValidityChange(projectId: string) {
    try {
      await recomputeAllExpertsProgress(this.prisma, projectId);
    } catch (e) {
      this.logger.error('废标状态变更后全体专家进度重算失败（不阻塞主流程）', e instanceof Error ? e.message : String(e));
    }
  }

  /** B1: 撤销手动废标（恢复 bidValidity='valid'） */
  async revokeManualInvalidBid(projectId: string, supplierId: string, actorId: string) {
    const anyConfirmed = await this.prisma.bidExpert.findFirst({
      where: { projectId, reportConfirmed: true },
    });
    if (anyConfirmed) {
      throw new BadRequestException({ error: '已有专家确认评标报告，废标不可撤销', code: 'LOCKED' });
    }

    const supplier = await this.prisma.bidSupplier.findFirst({ where: { id: supplierId, projectId } });
    if (!supplier) throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    if (supplier.bidValidity !== 'invalid') {
      throw new BadRequestException({ error: '该供应商未被判废标', code: 'NOT_INVALID' });
    }

    await this.prisma.$transaction(async (tx) => {
      // 先把本家的手动废标记录置 revoked，再查「是否还有别的有效废标记录」——
      // 旧实现在事务外查、且会命中自己那条 manual 记录，于是永远判成「仍有废标」、从不恢复有效
      const manualRec = await tx.bidInvalidBid.findFirst({
        where: { projectId, supplierId, source: 'manual', status: 'invalid' },
      });
      if (manualRec) {
        await tx.bidInvalidBid.update({
          where: { id: manualRec.id },
          data: { status: 'revoked', revokedAt: new Date(), revokedBy: actorId },
        });
      }
      const stillInvalid = await tx.bidInvalidBid.findFirst({
        where: { projectId, supplierId, status: 'invalid' },
      });
      if (!stillInvalid) {
        await tx.bidSupplier.update({ where: { id: supplierId }, data: { bidValidity: 'valid' } });
        // 与复核撤销废标同口径：已有官方评标结果时同步失效（闭环签字包 409 回滚，撤销不生效）
        await this.invalidateEvaluationResultsAndPacket(tx, projectId, supplier.supplierName);
      }
      await tx.bidSupervisionLog.create({
        data: { projectId, time: new Date(), role: '管理员', target: supplier.supplierName,
          action: '撤销手动废标', result: stillInvalid ? '仍有通过性废标记录，仅撤销手动标记' : '恢复有效', riskFlag: '中' },
      });
      await tx.auditLog.create({
        data: {
          userId: actorId, action: 'BID_MANUAL_INVALID_BID_REVOKE',
          resourceType: `${supplier.supplierName}:${supplierId}`,
          details: { projectId, supplierId, restored: !stillInvalid, manualRecordId: manualRec?.id ?? null },
        },
      });
    });

    this.gateway?.notifyBidValidity?.(projectId, {
      supplierId, failCount: 0, totalCount: 0, status: 'revoked',
    });
    // 终审补（P1-6）：恢复有效后口径扩回——专家分母回收该家，progress 重算
    await this.recomputeExpertsAfterValidityChange(projectId);

    return { revoked: true };
  }

  // P2c: 多轮报价(谈判/竞价)

  /** 查询项目的报价轮次 */
  listRounds(projectId: string) {
    return this.prisma.bidRound.findMany({
      where: { projectId },
      include: { quotes: true },
      orderBy: { roundNo: 'asc' },
    }).then(rounds => rounds.map(r => ({
      ...r,
      // 2c 脱敏：非 published/closed 状态的轮次，密封报价不暴露给前端
      quotes: ['published', 'closed'].includes(r.status)
        ? r.quotes
        : r.quotes.map(q => ({ ...q, quotePrice: null as string | null })),
    })));
  }

  /** 创建新报价轮次 */
  async createRound(projectId: string, roundType: string, deadline?: string, actorId?: string, supplierIds?: string[]) {
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true, roundMode: true, procurementMethod: true } });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (!project.roundMode) throw new BadRequestException({ error: '该项目不是多轮报价模式', code: 'NOT_MULTI_ROUND' });
    // E6: 谈判采购——先评标→再报价。评标未完成（正选未确认/组长未末签/有异议未裁决）禁止创建报价轮。
    // 竞价采购(sealed_auction)为形态B（先报价后评标），不受此闸门约束。
    if (project.procurementMethod === '谈判采购') {
      await this.assertEvaluationComplete(projectId);
    }
    // 阶段守卫——谈判采购的多轮报价在评标阶段进行（先评标→再报价→最后生成结果）
    if (project.stage !== 'OPENING' && project.stage !== 'EVALUATING') {
      throw new ConflictException({ error: '当前阶段不可创建报价轮次', code: 'STAGE_NOT_OPENING' });
    }
    // 结果冻结闸（2026-10-19）：评标结果已生成后不再开新轮——结果生成要求全部轮次 closed
    // （ROUNDS_NOT_CLOSED），事后新轮的报价永不同步（syncMultiRoundPrices 已跑）、且结果/
    // 签字链已定型；submitQuote 提交侧同闸（RESULTS_FROZEN）。数据修正流程清零结果后自然放行。
    const existingResults = await this.prisma.bidEvaluationResult.count({ where: { projectId } });
    if (existingResults > 0) {
      throw new ConflictException({ error: '评标结果已生成，不可再创建报价轮次；如需更正请走数据修正流程', code: 'RESULTS_FROZEN' });
    }
    // H5: 并发守卫——不允许同时存在多个 open 轮次
    const openRound = await this.prisma.bidRound.findFirst({ where: { projectId, status: 'open' } });
    if (openRound) throw new ConflictException({ error: `第${openRound.roundNo}轮仍在进行中，请先截止并公布`, code: 'ROUND_STILL_OPEN' });

    const lastRound = await this.prisma.bidRound.findFirst({ where: { projectId }, orderBy: { roundNo: 'desc' } });
    const roundNo = (lastRound?.roundNo ?? 0) + 1;

    // 确定本轮可参与的供应商
    let finalEligibleIds: string[];
    if (supplierIds && supplierIds.length > 0) {
      // 显式指定：校验都属于项目且未废标
      const specified = await this.prisma.bidSupplier.findMany({
        where: { id: { in: supplierIds }, projectId },
        select: { id: true, bidValidity: true, supplierName: true, decryptStatus: true, submitStatus: true },
      });
      const invalidOnes = specified.filter(s => s.bidValidity === 'invalid');
      if (invalidOnes.length > 0) {
        throw new BadRequestException({
          error: `以下供应商已废标，不可参与报价：${invalidOnes.map(s => s.supplierName).join('、')}`,
          code: 'SUPPLIER_DISQUALIFIED',
        });
      }
      // 未达参评状态（未解密/解密失败/已撤回）的家不可被点名进报价轮
      const notEvaluable = specified.filter(s => s.decryptStatus !== 'SUCCESS' || s.submitStatus === '已撤回');
      if (notEvaluable.length > 0) {
        throw new BadRequestException({
          error: `以下供应商未达参评状态（须解密成功且未撤回），不可参与报价：${notEvaluable.map(s => s.supplierName).join('、')}`,
          code: 'SUPPLIER_NOT_EVALUABLE',
        });
      }
      finalEligibleIds = specified.map(s => s.id);
    } else {
      // 默认：所有达参评状态的供应商——旧口径仅排除废标，
      // 已撤回/解密失败/未解密家照入轮（撤回家可继续报价、其报价经 syncMultiRoundPrices
      // 污染开标记录价格源）。收紧为解密成功 + 未撤回 + 未废标（谈判/竞价轮次在有效参卖家中组织）。
      const candidates = await this.prisma.bidSupplier.findMany({
        where: { projectId, bidValidity: { not: 'invalid' } },
        select: { id: true, decryptStatus: true, submitStatus: true },
      });
      finalEligibleIds = candidates
        .filter(s => s.decryptStatus === 'SUCCESS' && s.submitStatus !== '已撤回')
        .map(s => s.id);
    }

    const round = await this.prisma.bidRound.create({
      data: {
        projectId, roundNo, roundType,
        status: 'open',
        deadline: deadline ? new Date(deadline) : null,
        eligibleSupplierIds: finalEligibleIds,
      },
    });
    await this.prisma.bidProject.update({ where: { id: projectId }, data: { currentRoundNo: roundNo } });

    await this.prisma.bidSupervisionLog.create({
      // bug#43 同类出清（2026-11-12 评审发现）：roundType 英文枚举（negotiation/sealed_auction/final_quote）
      // 直出监督时间线——映射中文（镜像专家门户 quote-history ROUND_TYPE_LABEL）
      data: { projectId, time: new Date(), role: '开标主持人', target: `第${roundNo}轮报价`, action: '创建报价轮次', result: `类型: ${({ negotiation: '谈判轮', final_quote: '最终报价轮', sealed_auction: '竞价轮' } as Record<string, string>)[roundType] ?? roundType}`, riskFlag: '无' },
    }).catch(() => {});

    // 仅通知本轮被邀请供应商，避免向全体供应商泄露定向谈判/报价轮次。
    try {
      const eligibleAccounts = await this.prisma.bidSupplier.findMany({
        where: { id: { in: finalEligibleIds }, projectId },
        select: { supplier: { select: { userId: true } } },
      });
      const userIds = [...new Set(eligibleAccounts.map(row => row.supplier?.userId).filter((id): id is string => Boolean(id)))];
      for (const userId of userIds) {
        const roundTpl = renderNotificationPayload('BID_ROUND_OPEN', { roundNo, projectId })!;
        await this.notificationService.sendToUser(userId, ['in_app'], { type: 'BID_ROUND_OPEN', ...roundTpl });
      }
    } catch {}

    // H2: WS 广播轮次状态变更
    this.gateway?.notifyRoundStatusChange(projectId, { projectId, roundId: round.id, roundNo, status: 'open', timestamp: Date.now() });

    return round;
  }

  /**
   * 开标移交待办消解（2026-11-02 他端待办对账）：BID_OPENING_HANDED_OVER 产生于
   * completeOpening（:3007），办结动作=启动评标/归档/流标（stage 离开 OPENING）。
   * link 与创建点同源 render（带 PMI 精确到项目）；无 PMI 形态（/projects）跨项目
   * 不可精确归因，交给 stale-sweep 队列兜底（全库无开标中项目时清）。
   */
  private resolveHandoverTodo(projectManagementItemId: string | null | undefined) {
    if (!projectManagementItemId) return;
    try {
      const tpl = renderNotificationPayload('BID_OPENING_HANDED_OVER', {
        projectName: '',
        auto: 0,
        projectManagementItemId,
      });
      const link = (tpl as unknown as { link?: string } | undefined)?.link;
      if (link) {
        this.notificationService
          .resolveActionable('BID_OPENING_HANDED_OVER', link)
          .catch(() => {});
      }
    } catch (e) {
      // 消解失败不阻塞办结主流程（sweep 兜底）——但留痕供排障（同文件通知失败口径）
      this.logger.warn(`开标移交待办消解失败 pmi=${projectManagementItemId}: ${String(e)}`);
    }
  }

  /** 截止报价(密封) */
  async sealRound(projectId: string, roundId: string, actorId?: string) {
    const round = await this.prisma.bidRound.findUnique({ where: { id: roundId } });
    if (!round || round.projectId !== projectId) throw new BadRequestException({ error: '轮次不存在', code: 'NOT_FOUND' });
    if (round.status !== 'open') throw new ConflictException({ error: '轮次不在开放状态', code: 'ROUND_NOT_OPEN' });

    const updated = await this.prisma.bidRound.update({ where: { id: roundId }, data: { status: 'sealed' } });
    await this.notificationService.resolveActionable(
      'BID_ROUND_OPEN',
      `/bids/${projectId}/round-quote`,
    ).catch(() => {
      // 轮次已截止；通知清理失败不得把已生效的业务状态回滚。
    });
    this.gateway?.notifyRoundStatusChange(projectId, { projectId, roundId, roundNo: round.roundNo, status: 'sealed', timestamp: Date.now() });
    return updated;
  }

  /** 公布报价(开标) */
  async publishRound(projectId: string, roundId: string, actorId?: string) {
    const round = await this.prisma.bidRound.findUnique({ where: { id: roundId }, include: { quotes: true } });
    if (!round || round.projectId !== projectId) throw new BadRequestException({ error: '轮次不存在', code: 'NOT_FOUND' });
    if (round.status !== 'sealed') throw new ConflictException({ error: '轮次未截止', code: 'ROUND_NOT_SEALED' });

    // 开标: 所有 sealed 报价 → opened
    await this.prisma.bidQuote.updateMany({ where: { roundId, status: 'sealed' }, data: { status: 'opened' } });
    const updated = await this.prisma.bidRound.update({ where: { id: roundId }, data: { status: 'published' } });
    this.gateway?.notifyRoundStatusChange(projectId, { projectId, roundId, roundNo: round.roundNo, status: 'published', timestamp: Date.now() });
    return updated;
  }

  /**
   * H3+C1: 多轮报价项目——将最终轮（最后一轮 published/closed）报价
   * 同步写入 BidOpeningRecord.amount，供 generateEvaluationResults 使用。
   * 缺 record 时创建（C1 fix），全量操作在事务中（C2 fix）。
   */
  public async syncMultiRoundPrices(projectId: string): Promise<void> {
    const lastRound = await this.prisma.bidRound.findFirst({
      where: { projectId, status: { in: ['published', 'closed'] } },
      orderBy: { roundNo: 'desc' },
    });
    if (!lastRound) return; // 无已公布轮次，跳过

    const quotes = await this.prisma.bidQuote.findMany({ where: { roundId: lastRound.id } });
    if (quotes.length === 0) return;

    // 唱标金额单位：dual-v2 轨开标记录以万元入库（读端按 envelopeVersion 判单位），
    // 最终轮报价（元，主持端轮次面板口径）写入前换算回万元——直存元裸数字会被读端×10000 误读。
    const amountUnitMap = await resolveOpeningAmountUnitMap(this.prisma, projectId);
    const toRecordAmount = (bidSupplierId: string, quotePriceYuan: Prisma.Decimal | number | string): string => {
      if (amountUnitMap.get(bidSupplierId) !== '万元') return String(quotePriceYuan);
      // toFixed(6) 截浮点噪声再 Number 去尾零（1539500 → 153.95）
      return String(Number((Number(quotePriceYuan) / 10000).toFixed(6)));
    };

    await this.prisma.$transaction(async (tx) => {
      for (const q of quotes) {
        // N1b 收尾：check-then-act 在唯一索引 (projectId, bidSupplierId) 下并发补建会裸抛 P2002，
        // 与 decryptSupplier 同款 upsert（:1985）——update 只改价格，create 为缺 record 时补建（C1 fix）
        const sup = await tx.bidSupplier.findUnique({ where: { id: q.bidSupplierId }, select: { supplierName: true } });
        const amount = toRecordAmount(q.bidSupplierId, q.quotePrice);
        const amountUnit = amountUnitMap.get(q.bidSupplierId) ?? null;
        await tx.bidOpeningRecord.upsert({
          where: { projectId_bidSupplierId: { projectId, bidSupplierId: q.bidSupplierId } },
          create: {
            projectId, bidSupplierId: q.bidSupplierId,
            supplierName: sup?.supplierName ?? '—',
            amount,
            amountUnit,
            period: '', qualityTarget: '', bondStatus: '',
            // #61c（61b 评审 F3）：记录侧状态为中文文本域——对齐其余三方写点（主持唱标/解密即唱标/异议退回），
            // 英文双轨会漏出 61b 闭包镜像 CAS（in ['待供应商确认','待确认']）的覆盖面
            confirmStatus: '待供应商确认', decryptResult: '解密成功',
          },
          update: { amount, amountUnit },
        });
      }

      await tx.bidSupervisionLog.create({
        data: { projectId, time: new Date(), role: '系统', target: projectId, action: `多轮报价最终价格同步（R${lastRound.roundNo} → 开标记录）`, result: `${quotes.length}家报价已写入`, riskFlag: '低' },
      });
    });
  }

  /** 结束轮次(进入下一轮或结束报价) */
  async closeRound(projectId: string, roundId: string, proceedToEvaluation: boolean, actorId?: string) {
    // C1+C2: 事务化，防止部分失败导致数据不一致
    const result = await this.prisma.$transaction(async (tx) => {
      const round = await tx.bidRound.findUnique({ where: { id: roundId } });
      if (!round || round.projectId !== projectId) throw new BadRequestException({ error: '轮次不存在', code: 'NOT_FOUND' });
      if (round.status !== 'published') throw new ConflictException({ error: '轮次未公布', code: 'ROUND_NOT_PUBLISHED' });

      // H10: proceedToEvaluation 时校验为最后一轮
      if (proceedToEvaluation) {
        const lastRound = await tx.bidRound.findFirst({ where: { projectId }, orderBy: { roundNo: 'desc' } });
        if (lastRound && round.roundNo !== lastRound.roundNo) {
          throw new BadRequestException({ error: '只能从最后一轮结束报价', code: 'NOT_LAST_ROUND' });
        }
      }

      await tx.bidRound.update({ where: { id: roundId }, data: { status: 'closed' } });

      // H3: 不在此处写 BidOpeningRecord——价格写入移至 startEvaluation
      // （:3007 不持有阶段流转，closeRound 只关闭轮次）

      await tx.bidSupervisionLog.create({
        data: { projectId, time: new Date(), role: '开标主持人', target: `R${round.roundNo}`, action: `关闭报价轮次 R${round.roundNo}`, result: proceedToEvaluation ? '最终轮·报价结束' : '进入下一轮准备', riskFlag: '低' },
      });

      return { roundNo: round.roundNo };
    });

    // H2+L7: WS 广播 + 返回详情
    this.gateway?.notifyRoundStatusChange(projectId, { projectId, roundId, roundNo: result.roundNo, status: 'closed', timestamp: Date.now() });
    return { closed: true, proceedToEvaluation, roundNo: result.roundNo };
  }

  /** 供应商提交报价 */
  async submitQuote(projectId: string, roundId: string, bidSupplierId: string, quotePrice: number) {
    // F9（递延收口·标注）：供应商报价的**活路径**=supplier-portal.controller 内联实现
    //（2026-10-19 起自带阶段闸，错误码 PROJECT_NOT_ACTIVE）——本方法为纵深防御/单测锚，
    // 两路径同语义不同码（此处 STAGE_NOT_OPENING 与 createRound 同码）系历史并存，有意保留；
    // 若未来收敛单源，以 supplier-portal 侧为准收编此处。
    const round = await this.prisma.bidRound.findUnique({ where: { id: roundId } });
    if (!round || round.projectId !== projectId) throw new BadRequestException({ error: '轮次不存在', code: 'NOT_FOUND' });
    if (round.status !== 'open') throw new ConflictException({ error: '轮次不在开放状态', code: 'ROUND_NOT_OPEN' });
    if (round.deadline && new Date() > new Date(round.deadline)) {
      throw new BadRequestException({ error: '报价已截止', code: 'ROUND_DEADLINE_PASSED' });
    }
    // N6（2026-11-20b 复核轮）：项目阶段闸——镜像 createRound 的 STAGE_NOT_OPENING 口径。
    // 流标/归档不关轮次（abort 事务另有关轮收敛，此为兜底闸），防终态项目继续收报价。
    const quoteProject = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!quoteProject || (quoteProject.stage !== 'OPENING' && quoteProject.stage !== 'EVALUATING')) {
      throw new ConflictException({ error: '当前阶段不可提交报价（项目可能已流标或归档）', code: 'STAGE_NOT_OPENING' });
    }
    // P3-24（2026-11-20 全链路审查）：结果冻结直接闸——createRound 侧同闸早已存在（:5458-5461），
    // 本端点注释自述「提交侧同闸」但未实现（此前靠「结果生成要求全轮 closed」间接封死，
    // 数据修正流程清零结果与轮次重开之间的窗口内可迟报；补直接闸消除对间接闸的依赖）。
    const existingResults = await this.prisma.bidEvaluationResult.count({ where: { projectId } });
    if (existingResults > 0) {
      throw new ConflictException({ error: '评标结果已生成，报价通道已冻结；如需更正请走数据修正流程', code: 'RESULTS_FROZEN' });
    }

    // 验证供应商属于该项目
    const supplier = await this.prisma.bidSupplier.findFirst({ where: { id: bidSupplierId, projectId } });
    if (!supplier) throw new ForbiddenException({ error: '供应商不属于该项目', code: 'NOT_PROJECT_SUPPLIER' });

    // 校验供应商在轮次合格名单中（legacy 兼容：空数组=不限制）
    if (round.eligibleSupplierIds && round.eligibleSupplierIds.length > 0
        && !round.eligibleSupplierIds.includes(bidSupplierId)) {
      throw new ForbiddenException({ error: '该供应商不在本轮可参与名单中', code: 'NOT_ELIGIBLE_FOR_ROUND' });
    }
    // 废标供应商不可报价
    if (supplier.bidValidity === 'invalid') {
      throw new ForbiddenException({ error: '供应商已废标，不可报价', code: 'SUPPLIER_DISQUALIFIED' });
    }
    // 未达参评状态（未解密/已撤回）的家不可报价——与 createRound 名单口径一致
    if (supplier.decryptStatus !== 'SUCCESS' || supplier.submitStatus === '已撤回') {
      throw new ForbiddenException({ error: '供应商未达参评状态（须解密成功且未撤回），不可报价', code: 'SUPPLIER_NOT_EVALUABLE' });
    }

    // H4: 严格一报制——与供应商端一致，upsert 改为 create + P2002 catch
    try {
      const created = await this.prisma.bidQuote.create({ data: { roundId, bidSupplierId, quotePrice } });
      // 报价完成 → 该供应商本轮待办消音（与签收中标通知书/澄清答复同口径，2026-09-26 闭环补齐）
      if (supplier.supplierId) {
        const sup = await this.prisma.supplier?.findUnique({ where: { id: supplier.supplierId }, select: { userId: true } }).catch(() => null);
        if (sup?.userId) {
          await this.notificationService?.resolveActionableForUser?.(sup.userId, 'BID_ROUND_OPEN', `/bids/${projectId}/round-quote`).catch(() => {});
        }
      }
      return created;
    } catch (e: any) {
      if (e?.code === 'P2002') throw new BadRequestException({ error: '该供应商本轮已提交报价', code: 'ALREADY_QUOTED' });
      throw e;
    }
  }

  /** 获取轮次报价(仅 published 轮次对供应商可见) */
  async getRoundQuotes(projectId: string, roundId: string, requesterRole: string) {
    const round = await this.prisma.bidRound.findUnique({ where: { id: roundId } });
    if (!round || round.projectId !== projectId) throw new BadRequestException({ error: '轮次不存在', code: 'NOT_FOUND' });

    // 供应商只能看 published 轮次;管理端可看所有
    if (requesterRole === 'supplier' && round.status !== 'published') {
      return []; // 未公布的轮次不返回报价
    }
    return this.prisma.bidQuote.findMany({ where: { roundId }, orderBy: { quotePrice: 'asc' } });
  }

  async exportArchivePackage(projectId: string, format: 'json' | 'csv' = 'json', scope: 'full' | 'summary' = 'full') {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      include: {
        suppliers: true,
        openingSession: true,
        openingRecords: true,
        experts: { include: { scoreRecords: { include: { scoreItem: true } } }, orderBy: { id: 'asc' } },
        scoreItems: true,
        clarifications: true,
        supervisionLogs: { orderBy: { time: 'asc' } },
        archiveItems: true,
        evaluationResults: { orderBy: { rank: 'asc' } },
      },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });

    // 导出与 listScores/getProject 的评标期匿名化同口径——EVALUATING
    // 且未全员确认报告时 expertScores 以稳定编号（专家 N）脱敏，防止导出通道成为
    // EXPERT_SCORE_ANONYMIZED_DURING_EVAL 的旁路；全员确认/归档后证据文件自然实名。
    const anonymizeExport = process.env.EXPERT_SCORE_ANONYMIZED_DURING_EVAL !== 'false';
    const allConfirmedExport = project.experts.length > 0 && project.experts.every(e => e.reportConfirmed);
    const maskExport = anonymizeExport && project.stage === 'EVALUATING' && !allConfirmedExport;
    const anonLabelExport = new Map(
      [...project.experts].map(e => e.id).sort().map((id, i) => [id, `专家 ${i + 1}`]),
    );
    const displayExpertName = (e: { id: string; expertName: string }) =>
      maskExport ? (anonLabelExport.get(e.id) ?? '专家') : e.expertName;

    const hallMessages = await this.prisma.openingHallMessage.findMany({
      where: { projectId },
      orderBy: { createdAt: 'asc' },
    });

    // W11-①（A-101）：投标回执 SM2 签名存档段（有签署才导出）
    const submissionReceipts = await this.prisma.supplierBidSubmission.findMany({
      where: { projectId, receiptSignature: { not: Prisma.DbNull } },
      select: { id: true, supplierId: true, status: true, receiptSignature: true, receiptSignedAt: true },
    });
    // OpeningHallMessage 不存 supplierName（schema 仅 supplierId）；私聊归属经 BidSupplier 反查
    const hallSupplierNames = new Map(
      (await this.prisma.bidSupplier.findMany({ where: { projectId }, select: { supplierId: true, supplierName: true } }))
        .filter(s => s.supplierId)
        .map(s => [s.supplierId as string, s.supplierName] as const),
    );

    const chain = computeArchiveChain(
      { id: project.id, projectCode: project.projectCode, name: project.name, stage: project.stage },
      project.archiveItems.map((i: any) => {
        const { fileHashes, ...rest } = i;
        return { ...rest, ...(Array.isArray(fileHashes) ? { fileHashes: fileHashes as string[] } : {}) };
      }),
    );
    const genesis = project.archiveItems.length > 0
      ? archiveGenesisHash({ id: project.id, projectCode: project.projectCode, name: project.name, stage: project.stage })
      : '';

    // AI 辅助说明（模型/prompt 版本 + 每家供应商 AI 评分摘要）
    const aiTask = await this.prisma.aiBidAnalysisTask.findUnique({
      where: { projectId },
      select: {
        aiProvenance: true,
        bidderResults: {
          where: { status: 'COMPLETED' },
          select: { totalScore: true, scoreItems: true, bidSupplier: { select: { supplierName: true } } },
        },
      },
    });
    const aiUsage = aiTask ? buildArchiveAiUsage(aiTask.aiProvenance as any, aiTask.bidderResults as any) : null;

    // S2：存证 sections（大厅消息/监督日志/澄清答疑）纳入归档包防篡改覆盖。信任模型与
    // archiveItems 哈希链一致（导出包内防局部篡改；整体真伪由捕获/签章环节保证——既有设计边界）。
    // 算法同 bid-archive.digest.ts：sha256(JSON.stringify(...),'utf8')；摘要取自与 sections 相同
    // 的数组引用，复算口径一致。
    const sha256Json = (v: unknown) => crypto.createHash('sha256').update(JSON.stringify(v), 'utf8').digest('hex');
    const hallSection = hallMessages.map(m => ({
      id: m.id, roomType: m.roomType,
      supplierName: m.supplierId ? (hallSupplierNames.get(m.supplierId) ?? null) : null,
      senderRole: m.senderRole, senderName: m.senderName, content: m.content, createdAt: m.createdAt,
    }));
    const sectionDigests = {
      hallMessages: sha256Json(hallSection),
      supervisionLogs: sha256Json(project.supervisionLogs),
      clarifications: sha256Json(project.clarifications),
    };
    const sectionsRoot = sha256Json(sectionDigests);

    if (format === 'csv') {
      const BOM = '﻿';
      // RFC4180 转义 + CSV 公式注入中和：以 = + - @ \t \r 开头的值前置单引号，
      // 防 Excel/WPS 把用户输入（大厅消息/异议原因/澄清等）当公式求值（=HYPERLINK 钓鱼/外部引用）。
      const esc = (v: unknown) => {
        const s = String(v ?? '').replace(/"/g, '""');
        return `"${/^[=+\-@\t\r]/.test(s) ? `'${s}` : s}"`;
      };
      const lines: string[] = [];
      lines.push('=== 投标项目基础信息 ===');
      lines.push(['项目编号', '项目名称', '采购方式', '预算', '招标范围', '资格要求', '联系人', '阶段'].map(esc).join(','));
      lines.push([project.projectCode, project.name, project.procurementMethod, project.budget, project.scope, project.qualification, project.contact, project.stage].map(esc).join(','));
      lines.push('');
      lines.push('=== 投标人名单 ===');
      // 投递状态经共享包 BID_SUBMIT_STATUS_LABEL 出字（术语基线 3.5：库里原值「待提交／已提交／已撤回」
      // 只用于显示，判断仍比原值）；没登记的值回落原值
      lines.push(['供应商名称', '下载状态', '投递状态', '加密状态', '解密状态', '确认状态'].map(esc).join(','));
      project.suppliers.forEach(s => lines.push([s.supplierName, s.downloadStatus, BID_SUBMIT_STATUS_LABEL[s.submitStatus] ?? s.submitStatus, s.encryptStatus, s.decryptStatus, s.confirmStatus].map(esc).join(',')));
      lines.push('');
      lines.push('=== 开标记录表 ===');
      // 唱标金额单位：dual-v2 万元值——CSV 证据金额自含单位（双分支同口径）
      const csvAmountUnitMap = await resolveOpeningAmountUnitMap(this.prisma, project.id);
      const csvOpeningRecords = project.openingRecords.map(r => ({
        ...r,
        amount: formatAmountWithUnit(r.amount, r.amountUnit ?? ((r.bidSupplierId ? csvAmountUnitMap.get(r.bidSupplierId) : null) ?? null)),
      }));
      // W8（A-115）：有 active 开标记录模板则按模板列导出（columns 优先；无 columns 但有 fields 时自动派生列），否则回退内置列
      const openingTpl = await this.prisma.workTemplate.findFirst({ where: { kind: 'opening_record', isActive: true }, orderBy: { updatedAt: 'desc' } }).catch(() => null);
      const openingTplContent = openingTpl?.content as {
        columns?: Array<{ key: string; label: string }>;
        fields?: Array<{ key: string; label: string }>;
      } | null;
      const explicitCols = openingTplContent?.columns;
      const openingFields = openingTplContent?.fields;
      const statutoryKeySet = new Set<string>(STATUTORY_OPENING_KEYS);
      const openingCols: Array<{ key: string; label: string; source?: 'record' | 'custom' }> | undefined =
        explicitCols && explicitCols.length > 0
          ? explicitCols
          : openingFields && openingFields.length > 0
            ? [
                { key: 'supplierName', label: '供应商', source: 'record' },
                ...openingFields.map((f) => ({
                  key: f.key,
                  label: f.label,
                  source: (statutoryKeySet.has(f.key) ? 'record' : 'custom') as 'record' | 'custom',
                })),
                { key: 'decryptResult', label: '解密结果', source: 'record' },
                { key: 'confirmStatus', label: '确认状态', source: 'record' },
              ]
            : undefined;
      if (openingCols && openingCols.length > 0) {
        lines.push(openingCols.map(c => c.label).map(esc).join(','));
        // A-113：派生自定义列直取 customFields（避免与记录主列同名时被遮蔽）；显式 columns 保持主列优先、回退 customFields
        csvOpeningRecords.forEach(r =>
          lines.push(
            openingCols
              .map(c => {
                const rec = r as unknown as Record<string, unknown>;
                const custom = r.customFields as Record<string, string> | undefined;
                const val =
                  c.source === 'custom'
                    ? custom?.[c.key]
                    : c.source === 'record'
                      ? rec[c.key]
                      : (rec[c.key] ?? custom?.[c.key]);
                return String(val ?? '');
              })
              .map(esc)
              .join(','),
          ),
        );
      } else {
        lines.push(['供应商', '报价', '工期', '质量目标', '保证金', '解密结果', '确认状态'].map(esc).join(','));
        csvOpeningRecords.forEach(r => lines.push([r.supplierName, r.amount, r.period, r.qualityTarget, r.bondStatus, r.decryptResult, r.confirmStatus].map(esc).join(',')));
      }
      lines.push('');
      lines.push('=== 供应商确认/异议记录 ===');
      lines.push(['供应商', '确认状态', '异议原因'].map(esc).join(','));
      project.suppliers.filter(s => s.confirmStatus !== 'PENDING').forEach(s => lines.push([s.supplierName, s.confirmStatus, s.decryptError || ''].map(esc).join(',')));
      project.openingRecords.filter(r => r.objectionReason).forEach(r => lines.push([r.supplierName, r.confirmStatus, r.objectionReason || ''].map(esc).join(',')));
      lines.push('');
      lines.push('=== 专家评分明细 ===');
      lines.push(['专家', '供应商', '评分项', '分数', '评语'].map(esc).join(','));
      project.experts.forEach(e => e.scoreRecords.forEach(sr => lines.push([displayExpertName(e), project.suppliers.find(s => s.id === sr.supplierId)?.supplierName || '', sr.scoreItem?.name || '', sr.score, sr.reason].map(esc).join(','))));
      lines.push('');
      lines.push('=== 评标结果汇总 ===');
      lines.push(['排名', '供应商', '总分', '平均分', '推荐'].map(esc).join(','));
      project.evaluationResults.forEach(r => lines.push([String(r.rank), r.supplierName, r.totalScore, r.averageScore, r.recommended ? '是' : '否'].map(esc).join(',')));
      lines.push('');
      lines.push('=== 监督日志 ===');
      lines.push(['时间', '角色', '对象', '操作', '结果', '风险标识'].map(esc).join(','));
      project.supervisionLogs.forEach(l => lines.push([String(l.time), l.role, l.target, l.action, l.result, l.riskFlag].map(esc).join(',')));
      lines.push('');
      lines.push('=== 评标澄清记录 ===');
      lines.push(['类型', '发起人', '供应商', '问题', '状态', '回复'].map(esc).join(','));
      project.clarifications.forEach(c => lines.push([c.type, c.issuer, c.supplierName, c.question, c.status, c.reply || ''].map(esc).join(',')));
      lines.push('');
      // S3：开标大厅消息段（与 JSON 导出 sections.hallMessages 对齐）。
      // esc 统一双引号包裹 + 内部双引号加倍，内容含逗号/换行/引号亦为合法 CSV 字段。
      lines.push('=== 开标大厅消息 ===');
      lines.push(['时间', '类型', '供应商', '发送者角色', '发送者', '内容'].map(esc).join(','));
      hallSection.forEach(m => lines.push([
        m.createdAt.toISOString(),
        m.roomType === 'PUBLIC' ? '公聊' : '私聊',
        m.supplierName ?? '',
        m.senderRole === 'HOST' ? '主持人' : m.senderRole === 'SUPPLIER' ? '供应商' : '系统',
        m.senderName,
        m.content,
      ].map(esc).join(',')));
      lines.push('');
      lines.push('=== 档案哈希链验证摘要 ===');
      lines.push(['算法', 'SHA-256'].join(','));
      lines.push(['创世哈希', genesis].join(','));
      const chainArr = Array.from(chain.entries());
      chainArr.forEach(([itemId, hash], i) => {
        const item = project.archiveItems.find(a => a.id === itemId);
        lines.push([`#${i + 1} ${item?.name || itemId}`, hash].map(esc).join(','));
      });
      // S2：存证 sections 摘要（与 JSON 导出 hashChain.sectionDigests/sectionsRoot 同源）
      lines.push(['存证摘要-开标大厅消息', sectionDigests.hallMessages].join(','));
      lines.push(['存证摘要-监督日志', sectionDigests.supervisionLogs].join(','));
      lines.push(['存证摘要-评标澄清', sectionDigests.clarifications].join(','));
      if (submissionReceipts.length > 0) {
        lines.push('', '=== 投标回执 SM2 签名 ===');
        lines.push(['提交ID', '供应商', '签署时间', '算法'].map(esc).join(','));
        for (const r of submissionReceipts) {
          const rec = r.receiptSignature as { algorithm?: string } | null;
          lines.push([r.id, r.supplierId, r.receiptSignedAt?.toISOString() ?? '', rec?.algorithm ?? ''].map(esc).join(','));
        }
      }
      lines.push(['存证摘要根（sectionsRoot）', sectionsRoot].join(','));
      if (aiUsage) {
        lines.push('');
        lines.push('=== AI 辅助说明 ===');
        lines.push(['模型', aiUsage.model ?? ''].join(','));
        lines.push(['运行时间', aiUsage.ranAt ?? ''].join(','));
        lines.push(['供应商', 'AI建议评分项数', 'AI综合分'].join(','));
        aiUsage.suppliers.forEach(s => lines.push([s.name, s.aiScoredItemsCount, s.aiSuggestedTotal ?? ''].map(esc).join(',')));
      }
      return BOM + lines.join('\n');
    }

    // JSON format
    const base = {
      manifest: {
        exportedAt: new Date().toISOString(),
        projectId: project.id,
        projectCode: project.projectCode,
        format: 'application/json' as const,
        version: '1.0',
        scope,
      },
      projectInfo: {
        projectCode: project.projectCode,
        name: project.name,
        procurementMethod: project.procurementMethod,
        budget: project.budget,
        scope: project.scope,
        qualification: project.qualification,
        contact: project.contact,
        stage: project.stage,
      },
      submissionReceipts: submissionReceipts.map(r => ({
        submissionId: r.id,
        supplierId: r.supplierId,
        signedAt: r.receiptSignedAt?.toISOString() ?? null,
        receipt: r.receiptSignature as object,
      })),
      hashChain: {
        algorithm: 'SHA-256' as const,
        genesisHash: genesis,
        chain: Array.from(chain.entries()).map(([itemId, hash]) => {
          const item = project.archiveItems.find(a => a.id === itemId);
          return { itemId, name: item?.name, hash };
        }),
        sectionDigests,
        sectionsRoot,
      },
    };

    if (scope === 'summary') {
      return {
        ...base,
        verifierHtml: buildArchiveVerifierHtml(project.name, project.projectCode, genesis, Array.from(chain.entries()).map(([itemId, hash]) => {
          const item = project.archiveItems.find(a => a.id === itemId);
          return { itemId, name: item?.name ?? itemId, hash };
        })),
        evaluationSummary: project.evaluationResults.length > 0
          ? {
              totalCandidates: project.evaluationResults.length,
              recommendedCount: project.evaluationResults.filter(r => r.recommended).length,
              topSupplier: project.evaluationResults[0]?.supplierName ?? null,
              results: project.evaluationResults.map(r => ({
                rank: r.rank, supplierName: r.supplierName,
                totalScore: r.totalScore, averageScore: r.averageScore,
                recommended: r.recommended, disqualified: r.disqualified,
              })),
            }
          : null,
        archiveSummary: {
          totalItems: project.archiveItems.length,
          archivedItems: project.archiveItems.filter(i => i.status === 'ARCHIVED').length,
        },
      };
    }

    return {
      ...base,
      verifierHtml: buildArchiveVerifierHtml(project.name, project.projectCode, genesis, Array.from(chain.entries()).map(([itemId, hash]) => {
        const item = project.archiveItems.find(a => a.id === itemId);
        return { itemId, name: item?.name ?? itemId, hash };
      })),
      sections: {
        suppliers: project.suppliers.map(s => ({ supplierName: s.supplierName, downloadStatus: s.downloadStatus, submitStatus: s.submitStatus, encryptStatus: s.encryptStatus, decryptStatus: s.decryptStatus, confirmStatus: s.confirmStatus })),
        openingRecords: project.openingRecords,
        expertScores: project.experts.map(e => ({ expertName: displayExpertName(e), major: e.major, scores: e.scoreRecords.map(sr => ({ supplierId: sr.supplierId, scoreItemName: sr.scoreItem?.name, score: sr.score, reason: sr.reason })) })),
        evaluationResults: project.evaluationResults,
        supervisionLogs: project.supervisionLogs,
        clarifications: project.clarifications,
        hallMessages: hallSection,
        confirmationRecords: project.suppliers.filter(s => s.confirmStatus !== 'PENDING').map(s => ({ supplierName: s.supplierName, status: s.confirmStatus, error: s.decryptError })),
      },
      ...(aiUsage ? { aiUsage } : {}),
    };
  }

  /* 评分标准编制（评标办法）—— 委托到 BidScoreStandardService（2026-08 拆分） */

  listScoreItems(projectId: string) { return this.scoreStandard.listScoreItems(projectId); }
  async createScoreItem(projectId: string, dto: CreateScoreItemDto, actor: { userId: string; role: string }) { return this.scoreStandard.createScoreItem(projectId, dto, actor); }
  async updateScoreItem(projectId: string, itemId: string, dto: UpdateScoreItemDto, actor: { userId: string; role: string }) { return this.scoreStandard.updateScoreItem(projectId, itemId, dto, actor); }
  async deleteScoreItem(projectId: string, itemId: string, actor: { userId: string; role: string }) { return this.scoreStandard.deleteScoreItem(projectId, itemId, actor); }
  listScorePoints(projectId: string, itemId: string) { return this.scoreStandard.listScorePoints(projectId, itemId); }
  async createScorePoint(projectId: string, itemId: string, dto: CreateScorePointDto) { return this.scoreStandard.createScorePoint(projectId, itemId, dto); }
  async updateScorePoint(projectId: string, itemId: string, pointId: string, dto: UpdateScorePointDto) { return this.scoreStandard.updateScorePoint(projectId, itemId, pointId, dto); }
  async deleteScorePoint(projectId: string, itemId: string, pointId: string) { return this.scoreStandard.deleteScorePoint(projectId, itemId, pointId); }
  async batchCreateScorePoints(projectId: string, itemId: string, dto: BatchCreateScorePointsDto) { return this.scoreStandard.batchCreateScorePoints(projectId, itemId, dto); }
  async updateLinkedRequirements(projectId: string, itemId: string, pointId: string, linkedRequirementIds: string[]) { return this.scoreStandard.updateLinkedRequirements(projectId, itemId, pointId, linkedRequirementIds); }
  async getTenderRequirements(projectId: string) { return this.scoreStandard.getTenderRequirements(projectId); }
  async applyScoreItemTemplate(projectId: string, actor: { userId: string; role: string }) { return this.scoreStandard.applyScoreItemTemplate(projectId, actor); }
  async publishScoreStandard(projectId: string, actor: { userId: string; role: string; username: string }) { return this.scoreStandard.publishScoreStandard(projectId, actor); }
  async saveScoreTemplate(projectId: string, name: string, userId?: string, username?: string) { return this.scoreStandard.saveScoreTemplate(projectId, name, userId, username); }
  async listScoreTemplates(userId?: string, procurementMethod?: string, projectCategory?: string) { return this.scoreStandard.listScoreTemplates(userId, procurementMethod, projectCategory); }
  async applyScoreTemplateById(projectId: string, templateId: string, actor: { userId: string; role: string }) { return this.scoreStandard.applyScoreTemplateById(projectId, templateId, actor); }
  async deleteScoreTemplate(templateId: string, userId?: string, role?: string) { return this.scoreStandard.deleteScoreTemplate(templateId, userId, role); }

  // Supervision Annotations

  async upsertSupervisionAnnotation(projectId: string, dto: UpsertSupervisionAnnotationDto) {
    await this.assertProjectWritable(projectId); // N2：监督批注属证据材料，终态后不可增改
    // 归属校验：防止 supplierId 指向其它项目的 BidSupplier，写出 projectId=A、supplierId→B 的脏标注
    const bidSupplier = await this.prisma.bidSupplier.findFirst({
      where: { id: dto.supplierId, projectId },
    });
    if (!bidSupplier) {
      throw new BadRequestException({ error: '供应商不属于此项目', code: 'SUPPLIER_NOT_IN_PROJECT' });
    }
    // 2026-10-23 现场异常触达：旧值按 supplierId 唯一键另取（findFirst 是归属校验，不能顺带）
    const old = await this.prisma.bidSupervisionAnnotation.findUnique({
      where: { supplierId: dto.supplierId },
      select: { status: true },
    });
    const result = await this.prisma.bidSupervisionAnnotation.upsert({
      where: { supplierId: dto.supplierId },
      create: {
        projectId,
        supplierId: dto.supplierId,
        status: dto.status,
        notes: dto.notes,
        createdBy: dto.createdBy,
      },
      update: {
        status: dto.status,
        notes: dto.notes,
        createdBy: dto.createdBy,
      },
    });

    // 仅「迁移至 escalated」时通知创建人（重复保存/仅改注不重发）；
    // 口径同 2026-10-09：无宿主 PMI/创建人停用宁可不发；通知失败不阻塞落库
    if (dto.status === 'escalated' && old?.status !== 'escalated') {
      try {
        const project = await this.prisma.bidProject.findUnique({
          where: { id: projectId },
          select: { name: true, projectManagementItemId: true },
        });
        const creatorId = project
          ? await resolveProjectCreatorId(this.prisma, project.projectManagementItemId)
          : null;
        if (project && creatorId) {
          const tpl = renderNotificationPayload('BID_ANOMALY_ESCALATED', {
            projectName: project.name,
            supplierName: bidSupplier.supplierName,
            notes: dto.notes,
            projectManagementItemId: project.projectManagementItemId ?? undefined,
          })!;
          await this.notificationService.sendToUser(creatorId, ['in_app'], { type: 'BID_ANOMALY_ESCALATED', ...tpl });
        }
      } catch (e) {
        this.logger.warn(`监督上报通知发送失败 project=${projectId}: ${String(e)}`);
      }
    }
    return result;
  }

  async deleteSupervisionAnnotation(projectId: string, supplierId: string) {
    await this.assertProjectWritable(projectId); // N2：终态后不可删批注（证据链不可扰动）
    // 归属校验：原实现 where:{supplierId} 忽略 projectId（supplierId 为 @unique），
    // 可跨项目删除任意项目下该供应商的标注
    const existing = await this.prisma.bidSupervisionAnnotation.findFirst({
      where: { supplierId, projectId },
    });
    if (!existing) return null;
    return this.prisma.bidSupervisionAnnotation.delete({
      where: { id: existing.id },
    }).catch(() => null);
  }

  async listSupervisionAnnotations(projectId: string) {
    return this.prisma.bidSupervisionAnnotation.findMany({
      where: { projectId },
    });
  }

  // 催办（nudge）：向项目参与者发站内信 + Email 多通道
  // NotificationService.create 已内置多通道：写站内信 → 记 in_app 投递日志 → 异步分发 Email（SMS 待 User.phone 字段后生效）。

  /** 批量创建站内信（逐条调用以触发多通道异步分发）；空列表直接返回。 */
  private async notifyParticipants(
    userIds: string[],
    payload: { type: string; title: string; content: string; link?: string },
  ): Promise<void> {
    if (userIds.length === 0) return;
    await Promise.all(
      userIds.map(userId => this.notificationService.create({ userId, ...payload })),
    );
  }

  /**
   * 催促供应商投标/提交。
   * - onlyUnsubmitted=true：仅催未提交者（单一事实来源：SupplierBidSubmission.status，回退 BidSupplier.submitStatus）
   * - 对去重后的 userId 各发一条；写一条 AuditLog 记录催办行为。
   */
  async nudgeSuppliers(id: string, onlyUnsubmitted: boolean, actorId: string): Promise<{ reached: number }> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: { id: true, projectCode: true, name: true, openTime: true },
    });
    if (!project) {
      throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    }
    assertNudgeWindowOpen(project.openTime);

    const [roster, submissions] = await Promise.all([
      this.prisma.bidSupplier.findMany({
        where: { projectId: id },
        select: { supplierId: true, submitStatus: true, supplier: { select: { userId: true } } },
      }),
      this.prisma.supplierBidSubmission.findMany({
        where: { projectId: id },
        select: { supplierId: true, status: true },
      }),
    ]);

    const subMap = new Map(submissions.map(s => [s.supplierId, s]));
    const userIdSet = new Set<string>();
    for (const entry of roster) {
      const userId = entry.supplier?.userId;
      if (!userId) continue; // 跳过无关联供应商的 roster 项
      const submission = entry.supplierId ? subMap.get(entry.supplierId) : undefined;
      const submitted = submission?.status === 'submitted' || (!submission && entry.submitStatus === '已提交');
      if (onlyUnsubmitted && submitted) continue;
      userIdSet.add(userId);
    }
    const userIds = [...userIdSet];

    await this.notifyParticipants(userIds, {
      type: 'BID_NUDGE_SUPPLIER',
      title: `投标提醒：${project.name}`,
      content: `项目 ${project.projectCode}（${project.name}）正在进行中，请尽快完成投标提交。`,
      // 带 projectId：开标推进后 stale-sweep 阶段窗口可精确消解该催办待办
      link: `/dashboard?projectId=${project.id}`,
    });

    await this.prisma.auditLog.create({
      data: {
        userId: actorId,
        action: 'BID_NUDGE_SUPPLIERS',
        resourceType: project.projectCode,
        details: { projectId: id, reached: userIds.length, onlyUnsubmitted },
      },
    });

    return { reached: userIds.length };
  }

  // 催促未投递供应商（v2：逐家 AI 文案 + 自选渠道 + 一次性额度，人工/自动共用）
  // 目标集合 = 回执 ACCEPTED 且尚未投递的供应商；回执可能写在 PM-item id 或 BidProject id 两个空间，故都查。

  /** 计算"已回执参加 + 未投递"的供应商目标集合（含 supplierId/name/userId）。
   *  与是否已生成逐家文案无关——文案仅在发送时按 supplierId 取用。 */
  private async computeNudgeTargets(
    bidProjectId: string,
  ): Promise<{ supplierId: string; name: string; userId: string | null }[]> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: bidProjectId },
      select: { id: true, projectManagementItemId: true },
    });
    if (!project) return [];
    const pmId = project.projectManagementItemId;

    const [roster, submissions, rsvps] = await Promise.all([
      this.prisma.bidSupplier.findMany({
        where: { projectId: bidProjectId },
        select: { supplierId: true, supplierName: true, submitStatus: true, supplier: { select: { userId: true } } },
      }),
      this.prisma.supplierBidSubmission.findMany({
        where: { projectId: bidProjectId },
        select: { supplierId: true, status: true },
      }),
      this.prisma.invitationRsvp.findMany({
        where: { projectId: { in: pmId ? [bidProjectId, pmId] : [bidProjectId] }, status: 'ACCEPTED' },
        select: { supplierId: true, supplierName: true },
      }),
    ]);

    const subMap = new Map(submissions.map(s => [s.supplierId, s]));
    const nameMap = new Map<string, string>();
    for (const r of roster) if (r.supplierId) nameMap.set(r.supplierId, r.supplierName);
    for (const r of rsvps) if (r.supplierId) nameMap.set(r.supplierId, r.supplierName);
    const userMap = new Map<string, string | null>();
    for (const r of roster) if (r.supplierId) userMap.set(r.supplierId, r.supplier?.userId ?? null);

    const accepted = new Set(rsvps.map(r => r.supplierId));
    const seen = new Set<string>();
    const targets: { supplierId: string; name: string; userId: string | null }[] = [];
    for (const sid of accepted) {
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      const submission = subMap.get(sid);
      const entry = roster.find(r => r.supplierId === sid);
      const submitted = submission?.status === 'submitted' || (!submission && entry?.submitStatus === '已提交');
      if (submitted) continue;
      targets.push({ supplierId: sid, name: nameMap.get(sid) ?? sid, userId: userMap.get(sid) ?? null });
    }
    return targets;
  }

  /** 当前催促状态（供面板渲染：是否已发/已定时、定时点、目标名单、文案数）。 */
  async getNudgeStatus(bidProjectId: string): Promise<{
    status: string | null; sendAt: string | null; sentAt: string | null;
    channels: string[]; messageCount: number; canNudge: boolean; openTime: string | null;
    targets: { supplierId: string; name: string }[];
  }> {
    const project = await this.prisma.bidProject.findUnique({ where: { id: bidProjectId }, select: { openTime: true } });
    const nudge = await this.prisma.bidSupplierNudge.findUnique({ where: { bidProjectId } });
    const messages = (nudge?.messages as Record<string, { title: string; body: string }> | null) ?? {};
    const targets = await this.computeNudgeTargets(bidProjectId);
    return {
      status: nudge?.status ?? null,
      sendAt: nudge?.sendAt ? nudge.sendAt.toISOString() : null,
      sentAt: nudge?.sentAt ? nudge.sentAt.toISOString() : null,
      channels: (nudge?.channels as string[] | null) ?? [],
      messageCount: Object.keys(messages).length,
      canNudge: nudge?.status !== 'SENT',
      openTime: project?.openTime ? project.openTime.toISOString() : null,
      targets: targets.map(t => ({ supplierId: t.supplierId, name: t.name })),
    };
  }

  /** 人工立即发送：原子抢占一次额度（已发则 409），按当前目标集合逐家多渠道投递。 */
  async sendNudgeNow(
    bidProjectId: string,
    input: { channels: string[]; messages: Record<string, { title: string; body: string }> },
    actorId: string,
  ): Promise<{ sent: number; notFound: number }> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: bidProjectId },
      select: { id: true, projectCode: true, openTime: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    assertNudgeWindowOpen(project.openTime);

    const claimed = await this.prisma.bidSupplierNudge.updateMany({
      where: { bidProjectId, status: { not: 'SENT' } },
      data: { status: 'SENT', sentAt: new Date(), channels: input.channels as unknown as Prisma.InputJsonValue, messages: input.messages as unknown as Prisma.InputJsonValue },
    });
    if (claimed.count === 0) {
      const existing = await this.prisma.bidSupplierNudge.findUnique({ where: { bidProjectId }, select: { status: true } });
      if (existing?.status === 'SENT') throw new ConflictException({ error: '该项目已催促过，仅可催促一次', code: 'NUDGE_ALREADY_SENT' });
    }
    if (claimed.count === 0) {
      await this.prisma.bidSupplierNudge.upsert({
        where: { bidProjectId },
        create: { bidProjectId, status: 'SENT', sentAt: new Date(), channels: input.channels as unknown as Prisma.InputJsonValue, messages: input.messages as unknown as Prisma.InputJsonValue },
        update: { status: 'SENT', sentAt: new Date(), channels: input.channels as unknown as Prisma.InputJsonValue, messages: input.messages as unknown as Prisma.InputJsonValue },
      });
    }

    const targets = await this.computeNudgeTargets(bidProjectId);
    let sent = 0;
    let notFound = 0;
    for (const t of targets) {
      const msg = input.messages[t.supplierId];
      if (!msg || !msg.body?.trim()) continue; // 无对应文案者跳过（不催）
      if (!t.userId) { notFound++; continue; }
      try {
        await this.notificationService.sendToUser(t.userId, input.channels, {
          // 带 projectId：开标推进后 stale-sweep 阶段窗口可精确消解
          type: 'BID_NUDGE_SUPPLIER', title: msg.title, content: msg.body, link: `/dashboard?projectId=${bidProjectId}`,
        });
        sent++;
      } catch (e) {
        this.logger.warn(`催促发送失败 supplier=${t.supplierId}: ${(e as Error).message}`);
      }
    }
    await this.prisma.auditLog.create({
      data: { userId: actorId, action: 'BID_NUDGE_SUPPLIERS', resourceType: project.projectCode, details: { projectId: bidProjectId, mode: 'manual', sent, notFound } },
    }).catch(() => {});
    return { sent, notFound };
  }

  /** 定时发送（UI 默认定时点=开标前 2 小时，早于撤销闸边界）：写入 SCHEDULED；若已发则 409。重复定时以最新为准。 */
  async scheduleNudge(
    bidProjectId: string,
    input: { sendAt: string; channels: string[]; messages: Record<string, { title: string; body: string }> },
    actorId: string,
  ): Promise<{ sendAt: string }> {
    const project = await this.prisma.bidProject.findUnique({ where: { id: bidProjectId }, select: { id: true, projectCode: true, openTime: true } });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    assertNudgeWindowOpen(project.openTime);
    const sendAt = new Date(input.sendAt);
    if (Number.isNaN(sendAt.getTime()) || sendAt.getTime() <= Date.now()) {
      throw new BadRequestException({ error: '定时时间无效或已过期', code: 'INVALID_SCHEDULE' });
    }
    const existing = await this.prisma.bidSupplierNudge.findUnique({ where: { bidProjectId }, select: { status: true } });
    if (existing?.status === 'SENT') throw new ConflictException({ error: '该项目已催促过，无法再设定时', code: 'NUDGE_ALREADY_SENT' });

    await this.prisma.bidSupplierNudge.upsert({
      where: { bidProjectId },
      create: { bidProjectId, status: 'SCHEDULED', sendAt, channels: input.channels as unknown as Prisma.InputJsonValue, messages: input.messages as unknown as Prisma.InputJsonValue },
      update: { status: 'SCHEDULED', sendAt, channels: input.channels as unknown as Prisma.InputJsonValue, messages: input.messages as unknown as Prisma.InputJsonValue },
    });
    await this.prisma.auditLog.create({
      data: { userId: actorId, action: 'BID_NUDGE_SUPPLIERS', resourceType: project.projectCode, details: { projectId: bidProjectId, mode: 'scheduled', sendAt: sendAt.toISOString() } },
    }).catch(() => {});
    return { sendAt: sendAt.toISOString() };
  }

  /** 取消定时（仅 SCHEDULED 可取消；已发不可取消）。 */
  async cancelNudge(bidProjectId: string, actorId: string): Promise<{ ok: boolean }> {
    const res = await this.prisma.bidSupplierNudge.updateMany({
      where: { bidProjectId, status: 'SCHEDULED' },
      data: { status: null, sendAt: null },
    });
    if (res.count > 0) {
      const p = await this.prisma.bidProject.findUnique({ where: { id: bidProjectId }, select: { projectCode: true } });
      await this.prisma.auditLog.create({
        data: { userId: actorId, action: 'BID_NUDGE_SUPPLIERS', resourceType: p?.projectCode ?? bidProjectId, details: { projectId: bidProjectId, mode: 'cancelled' } },
      }).catch(() => {});
    }
    return { ok: true };
  }

  /**
   * 催促专家签到 / 评分。
   * - reason='signin'：仅催未签到者（signedIn=false）
   * - reason='score'：仅催评分未完成者（progress < 100）
   */
  async nudgeExperts(id: string, reason: 'signin' | 'score', actorId: string): Promise<{ reached: number }> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: { id: true, projectCode: true, name: true },
    });
    if (!project) {
      throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    }

    const experts = await this.prisma.bidExpert.findMany({
      // 已婉拒专家不催（2026-10-27）：婉拒即退出评审，催促名单与其无关
      where: { projectId: id, invitationStatus: { not: 'declined' } },
      select: { userId: true, signedIn: true, progress: true },
    });

    const userIds = experts
      .filter(e => (reason === 'signin' ? !e.signedIn : (e.progress ?? 0) < 100))
      .map(e => e.userId)
      .filter((u): u is string => !!u);

    const isSignin = reason === 'signin';
    const nudgeExpertTpl = renderNotificationPayload('BID_NUDGE_EXPERT', {
      kind: reason,
      projectName: project.name,
      content: isSignin
        ? `项目 ${project.projectCode}（${project.name}）开评标在即，请尽快登录专家门户完成身份核验与签到。`
        : `项目 ${project.projectCode}（${project.name}）评标进行中，您的评分尚未完成，请尽快登录专家门户完成评分。`,
      projectId: id,
    })!;
    await this.notifyParticipants(userIds, { type: 'BID_NUDGE_EXPERT', ...nudgeExpertTpl });

    await this.prisma.auditLog.create({
      data: {
        userId: actorId,
        action: 'BID_NUDGE_EXPERTS',
        resourceType: project.projectCode,
        details: { projectId: id, reached: userIds.length, reason },
      },
    });

    return { reached: userIds.length };
  }

  /** 通知开标时间变更：向全部投标供应商 + 评标专家发送变更通知 */
  async notifyScheduleChange(id: string, openTime: string, actorId?: string): Promise<{ reached: number }> {
    // 通知内容校验——openTime 须可解析且与项目当前值一致。
    // 实际变更须先经 updateProject（24h 规则闸 + 监督/审计留痕），通知不得脱离变更任意广播。
    const openTimeDate = new Date(openTime);
    if (Number.isNaN(openTimeDate.getTime())) {
      throw new BadRequestException({ error: '开标时间无法解析', code: 'INVALID_TIME' });
    }
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: { id: true, projectCode: true, name: true, openTime: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.openTime && Math.abs(openTimeDate.getTime() - new Date(project.openTime).getTime()) > 1000) {
      throw new BadRequestException({
        error: '通知中的开标时间与项目当前值不一致；请先通过项目编辑完成时间变更（含 24h 规则校验与留痕），再发送变更通知',
        code: 'SCHEDULE_MISMATCH',
      });
    }

    const [suppliers, experts, intents] = await Promise.all([
      this.prisma.bidSupplier.findMany({
        where: { projectId: id },
        select: { supplier: { select: { userId: true } } },
      }),
      this.prisma.bidExpert.findMany({
        where: { projectId: id },
        select: { userId: true },
      }),
      // P1-3 伴生（2026-11-19 三门户审查）：公开轨「已确认意向/已下载未投递」供应商无名册行——
      // 延时开标恒 align（2026-11-18 裁定：截标随最新开标重算）后，按旧截标踩点的未投递者
      // 恰是最需通知的群体；并入 SupplierBidIntent 确认者并与名册去重。
      this.prisma.supplierBidIntent.findMany({
        where: { projectId: id },
        select: { supplier: { select: { userId: true } } },
      }),
    ]);

    const supplierUserIds = Array.from(new Set(
      [
        ...suppliers.map(s => s.supplier?.userId),
        ...intents.map(i => i.supplier?.userId),
      ].filter((u): u is string => !!u),
    ));
    const expertUserIds = experts.map(e => e.userId).filter((u): u is string => !!u);

    const pad = (n: number) => String(n).padStart(2, '0');
    const d = new Date(openTime);
    const fmt = Number.isNaN(d.getTime())
      ? openTime
      : `${d.getFullYear()}年${pad(d.getMonth() + 1)}月${pad(d.getDate())}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;

    const schedTpl = renderNotificationPayload('BID_SCHEDULE_CHANGE', {
      projectName: project.name, projectCode: project.projectCode, openTime: fmt,
    })!;
    // 链接按收件端分流：供应商→:3004 工作台，专家→:3006 项目列表（同一文案，两个门户各有去处）
    await this.notifyParticipants(supplierUserIds, { type: 'BID_SCHEDULE_CHANGE', ...schedTpl, link: `/dashboard?projectId=${project.id}` });
    await this.notifyParticipants(expertUserIds, { type: 'BID_SCHEDULE_CHANGE', ...schedTpl, link: '/projects' });

    if (actorId) {
      await this.prisma.auditLog.create({
        data: {
          userId: actorId,
          action: 'BID_SCHEDULE_CHANGE_NOTIFY',
          resourceType: project.projectCode,
          details: { projectId: id, reached: supplierUserIds.length + expertUserIds.length, openTime: fmt },
        },
      });
    }

    return { reached: supplierUserIds.length + expertUserIds.length };
  }

  /**
   * 开标决策通知（按时开标/延时开标确认弹窗发送）：按弹窗配置的渠道与文案
   * 通知名册供应商（in_app=供应商门户站内信 + sms=主联系人手机）与评标专家
   * （sms=档案联系电话，排除已拒绝）。决策本身由 startOpening/updateProject
   * 先行完成；本端点只发通知——openTime 一致性校验沿用 P2-8 口径，防通知
   * 脱离实际变更任意广播。占位符逐人替换：供应商 {供应商名称} / 专家 {专家姓名}。
   */
  async notifyOpeningDecision(
    id: string,
    dto: NotifyOpeningDecisionDto,
    actorId?: string,
  ): Promise<{ suppliers: number; experts: number; supplierNotFound: number; expertNotFound: number }> {
    const openTimeDate = new Date(dto.openTime);
    if (Number.isNaN(openTimeDate.getTime())) {
      throw new BadRequestException({ error: '开标时间无法解析', code: 'INVALID_TIME' });
    }
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: { id: true, projectCode: true, name: true, openTime: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.openTime && Math.abs(openTimeDate.getTime() - new Date(project.openTime).getTime()) > 1000) {
      throw new BadRequestException({
        error: '通知中的开标时间与项目当前值不一致；请先完成开标时间变更（含 24h 规则校验与留痕），再发送通知',
        code: 'SCHEDULE_MISMATCH',
      });
    }

    const [roster, experts] = await Promise.all([
      this.prisma.bidSupplier.findMany({
        where: { projectId: id },
        select: { supplier: { select: { id: true, name: true, userId: true } } },
      }),
      this.prisma.bidExpert.findMany({
        where: { projectId: id, invitationStatus: { not: 'declined' } },
        select: { userId: true, expertName: true },
      }),
    ]);

    const pad = (n: number) => String(n).padStart(2, '0');
    const d = openTimeDate;
    const fmt = `${d.getFullYear()}年${pad(d.getMonth() + 1)}月${pad(d.getDate())}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;

    let supplierReached = 0;
    let supplierNotFound = 0;
    if (dto.notifySuppliers !== false) {
      const channels = dto.supplierChannels?.length ? dto.supplierChannels : ['in_app', 'sms'];
      const title = dto.supplierTitle?.trim() || `开标通知：${project.name}`;
      // 内容缺省回退口径与 notifyScheduleChange 一致（弹窗默认预填，正常不触发）
      // 缺省文案 ≤70 字（含签名 11 字）——融易达 >70 按 67 字/条分段计费，项目名由 title 携带不重复入正文
      const content = dto.supplierContent?.trim() || `项目${project.projectCode}开标时间：${fmt}，请留意最新安排。`;
      const targets = roster
        .map((r) => r.supplier)
        .filter((s): s is { id: string; name: string; userId: string } => !!s?.userId);
      supplierNotFound = roster.length - targets.length;
      await Promise.all(
        targets.map((s) =>
          this.notificationService.sendToUser(s.userId, channels, {
            type: 'BID_OPENING_DECISION',
            title: title.replace(/\{(供应商名称|name|supplierName)\}/g, s.name),
            content: content.replace(/\{(供应商名称|name|supplierName)\}/g, s.name),
            link: '/bids',
          }),
        ),
      );
      supplierReached = targets.length;
    }

    let expertReached = 0;
    let expertNotFound = 0;
    if (dto.notifyExperts !== false) {
      const channels = dto.expertChannels?.length ? dto.expertChannels : ['sms'];
      const title = dto.expertTitle?.trim() || `评标出席提醒：${project.name}`;
      const content = dto.expertContent?.trim() || `项目${project.projectCode}开标时间：${fmt}，请准时出席。`;
      // 专家侧占位符 {专家姓名} 逐人替换（同专家通知设计的 [[专家姓名]] 概念）
      const named = experts.map((e) => ({
        ...e,
        title: title.replace(/\{(专家姓名|expertName)\}/g, e.expertName),
        content: content.replace(/\{(专家姓名|expertName)\}/g, e.expertName),
      }));
      const targets = named.filter((e) => e.userId);
      expertNotFound = experts.length - targets.length;
      await Promise.all(
        targets.map((e) =>
          this.notificationService.sendToUser(e.userId, channels, {
            type: 'BID_OPENING_DECISION',
            title: e.title,
            content: e.content,
            link: '/',
          }),
        ),
      );
      expertReached = targets.length;
    }

    if (actorId) {
      await this.prisma.auditLog.create({
        data: {
          userId: actorId,
          action: 'BID_OPENING_DECISION_NOTIFY',
          resourceType: project.projectCode,
          details: {
            projectId: id,
            decision: dto.decision,
            openTime: fmt,
            suppliers: supplierReached,
            experts: expertReached,
            supplierChannels: dto.supplierChannels ?? ['in_app', 'sms'],
            expertChannels: dto.expertChannels ?? ['sms'],
          },
        },
      });
    }

    return { suppliers: supplierReached, experts: expertReached, supplierNotFound, expertNotFound };
  }

  /**
   * 邀请供应商加入项目名册（BidSupplier）——补齐邀请招标缺失的管理端写入路径。
   * - 仅 DOWNLOAD/SUBMIT 阶段可邀请（开标后名册锁定）
   * - 仅 APPROVED 供应商；已在名册的跳过（幂等）
   * - 给每位新邀供应商发邀请通知（站内信+Email 多通道）；写 AuditLog
   * 名册也是 INVITED 文档访问范围的判定依据，故被邀供应商在 scope=INVITED 时自动获得下载资格。
   */
  async inviteSuppliers(id: string, supplierIds: string[], actorId: string): Promise<{ added: number; skipped: number }> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: { id: true, projectCode: true, name: true, stage: true, companyId: true },
    });
    if (!project) {
      throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    }
    if (project.stage !== 'DOWNLOAD' && project.stage !== 'SUBMIT') {
      throw new ConflictException({
        error: `当前阶段（${project.stage}）不可邀请供应商，仅发标/投标期可邀请`,
        code: 'STAGE_LOCKED',
      });
    }

    const uniqIds = [...new Set(supplierIds)];
    if (uniqIds.length === 0) return { added: 0, skipped: 0 };

    const suppliers = await this.prisma.supplier.findMany({
      where: { id: { in: uniqIds }, status: 'APPROVED' },
      select: { id: true, name: true, userId: true },
    });
    const validIds = new Set(suppliers.map(s => s.id));

    // 跨公司邀请闸（2026-10-20 用户裁定）：不允许邀请非本公司库的供应商——
    // 被邀供应商须 APPROVED 归属项目公司（SupplierCompanyLink）；越界整单 400 列名拒绝。
    // 项目无公司归属（存量空）不设闸。
    if (project.companyId) {
      const linked = await this.prisma.supplierCompanyLink.findMany({
        where: { supplierId: { in: [...validIds] }, companyId: project.companyId, status: 'APPROVED' },
        select: { supplierId: true },
      });
      const linkedSet = new Set(linked.map(l => l.supplierId));
      const cross = suppliers.filter(s => !linkedSet.has(s.id));
      if (cross.length > 0) {
        throw new BadRequestException({
          error: `仅可邀请本公司库内供应商：${cross.map(s => s.name).join('、')} 未归属本公司，请先在供应商库完成入库审批`,
          code: 'CROSS_COMPANY_INVITE',
        });
      }
    }

    const existing = await this.prisma.bidSupplier.findMany({
      where: { projectId: id, supplierId: { in: [...validIds] } },
      select: { supplierId: true },
    });
    const existingSet = new Set(existing.map(e => e.supplierId));

    const toInvite = suppliers.filter(s => !existingSet.has(s.id));
    const skipped = uniqIds.length - toInvite.length;

    if (toInvite.length > 0) {
      await this.prisma.bidSupplier.createMany({
        data: toInvite.map(s => ({ projectId: id, supplierId: s.id, supplierName: s.name })),
        skipDuplicates: true,
      });
    }

    await this.notifyParticipants(
      toInvite.map(s => s.userId).filter((u): u is string => !!u),
      {
        type: 'BID_INVITED',
        title: `新采购项目邀请：${project.name}`,
        content: `您已被邀请参与采购项目 ${project.projectCode}（${project.name}），请尽快查看采购文件并投标。`,
        // 带 projectId：截标窗口过后 stale-sweep 阶段窗口可精确消解
        link: `/dashboard?projectId=${project.id}`,
      },
    );

    await this.prisma.auditLog.create({
      data: {
        userId: actorId,
        action: 'BID_INVITE_SUPPLIERS',
        resourceType: project.projectCode,
        details: { projectId: id, added: toInvite.length, skipped },
      },
    });

    return { added: toInvite.length, skipped };
  }

  // 废标复核撤销（决策 D：reportConfirmed 前可逆，之后锁定）

  async revokeInvalidBid(projectId: string, supplierId: string, scoreItemId: string, actorId: string) {
    // 锁定检查：任一专家 reportConfirmed=true 即不可撤销
    const anyConfirmed = await this.prisma.bidExpert.findFirst({
      where: { projectId, reportConfirmed: true },
    });
    if (anyConfirmed) {
      throw new BadRequestException({ error: '已有专家确认评标报告，废标不可撤销', code: 'LOCKED' });
    }

    // #1: 旧 unique 约束已移除 → findFirst 替代 findUnique
    const rec = await this.prisma.bidInvalidBid.findFirst({
      where: { projectId, supplierId, scoreItemId },
    });
    if (!rec || rec.status === 'revoked') {
      throw new BadRequestException({ error: '无有效废标记录', code: 'NOT_FOUND' });
    }
    // 失效联动的监督日志以投标人名称为对象（与另三条调用点同参数）；查不到名称时回退编号
    const supplier = await this.prisma.bidSupplier.findFirst({ where: { id: supplierId, projectId }, select: { supplierName: true } });
    const supplierName = supplier?.supplierName ?? supplierId;

    await this.prisma.$transaction(async (tx) => {
      await tx.bidInvalidBid.update({
        where: { id: rec.id },
        data: { status: 'revoked', revokedAt: new Date(), revokedBy: actorId },
      });
      // 仅当该供应商已无任何有效废标记录时才恢复为 valid（多 item 场景：另一 item 仍 invalid）
      const stillInvalid = await tx.bidInvalidBid.findFirst({
        where: { projectId, supplierId, status: 'invalid' },
      });
      if (!stillInvalid) {
        await tx.bidSupplier.update({
          where: { id: supplierId },
          data: { bidValidity: 'valid' },
        });
      }
      // 终审修复（2026-12-16）：撤销否决后同步清除已有评标结果——与异议裁决废标、手动废标、复议推翻
      // 三条失效联动路径同口径（invalidateEvaluationResultsAndPacket）。不清理时残留的 disqualified
      // 结果行会让该家带着旧原因留在评标签字包第五节、被第四节排除。已有结果才会触碰；未闭环签字包
      // 随结果失效，闭环包 409 回滚（撤销不生效）。「重开确认→撤销」窗口不受影响：reopenExpertScoring
      // 只解锁报告确认、不重建结果，此时库内是改分前的旧结果，清掉后照旧由专家重新确认再生成。
      await this.invalidateEvaluationResultsAndPacket(tx, projectId, supplierName);

      // 监督日志：复核撤销废标（与撤销同事务：失效联动被闭环包 409 拦下时不留「已撤销」的记录）；对象写供应商名称
      await tx.bidSupervisionLog.create({
        data: {
          projectId,
          time: new Date(),
          role: '管理员',
          target: supplierName,
          action: '复核撤销废标',
          result: '恢复有效',
          riskFlag: '中',
        },
      });
      await tx.auditLog.create({
        data: {
          userId: actorId, action: 'BID_INVALID_BID_REVOKE',
          resourceType: `${supplierName}:${supplierId}`,
          details: { projectId, supplierId, scoreItemId, invalidBidId: rec.id, source: rec.source },
        },
      });
    });

    // WS 广播：供应商废标状态恢复（专家端取消置灰）
    this.gateway?.notifyBidValidity?.(projectId, {
      supplierId,
      failCount: rec.failCount,
      totalCount: rec.totalCount,
      status: 'revoked',
    });
    // 终审补（P1-6）：恢复有效后口径扩回——专家分母回收该家，progress 重算
    await this.recomputeExpertsAfterValidityChange(projectId);

    return { revoked: true };
  }

  /** 正选↔候补角色互换（开标确认页 操作→替换） */
  async swapExpertRole(projectId: string, fromExpertId: string, toExpertId: string) {
    // backlog §6.2（原 ）：评标启动后互换评委 = 改变委员会组成，被换正选的已交评分
    // 会被聚合口径静默排除——须走重评/补选流程，不允许静默互换。评标前互换是正常递补，放行。
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, name: true, committeeSeats: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    // 复审 F3（2026-09-24）：ABORTED（流标）同样禁换——死项目上换专家=无意义委员会变动留痕
    if (project.stage === 'EVALUATING' || project.stage === 'ARCHIVED' || project.stage === 'ABORTED') {
      throw new ConflictException({
        error: '评标已启动，不可互换正选/候补专家（改变委员会组成）——如需更换请走异议裁决或重新评标流程',
        code: 'EXPERT_SWAP_LOCKED',
      });
    }
    const [e1, e2] = await Promise.all([
      this.prisma.bidExpert.findFirst({ where: { projectId, id: fromExpertId } }),
      this.prisma.bidExpert.findFirst({ where: { projectId, id: toExpertId } }),
    ]);
    if (!e1 || !e2) throw new BadRequestException({ error: '专家记录不存在', code: 'NOT_FOUND' });
    // 2026-09-23 方案 A：方向校验——此前任意两行互换无方向约束（API 层防呆，UI 只暴露合法组合）
    if (e1.expertRole !== '正选' || e2.expertRole !== '候补') {
      throw new BadRequestException({ error: '互换角色不匹配：被替换方须为正选、递补方须为候补', code: 'INVALID_SWAP_ROLES' });
    }
    // 2026-09-23 方案 A：已签到=已进场（评标委员会组成实际形成），换出会遗留 open window 与已交材料——禁止
    if (e1.signedIn) {
      throw new ConflictException({ error: `正选专家【${e1.expertName}】已签到进场，不可替换`, code: 'EXPERT_ALREADY_SIGNED_IN' });
    }
    // 2026-09-23 方案 A：婉拒候补不可递补（此前前端候选列表未过滤，可换入 declined 行卡死启动评标）
    if (e2.invitationStatus === 'declined') {
      throw new ConflictException({ error: `候补专家【${e2.expertName}】已拒绝邀请，不可递补`, code: 'ALTERNATE_DECLINED' });
    }
    // 2026-12-04 用户口径：替换换出者=无法到场，不可再被换入（末次 SWAP_* 动作判定；换回则 SWAP_IN 在后放行）
    const lastSwap = await this.prisma.expertInvitationLog.findFirst({
      where: { bidExpertId: e2.id, action: { in: ['SWAP_OUT', 'SWAP_IN'] } },
      orderBy: { createdAt: 'desc' },
      select: { action: true },
    });
    if (lastSwap?.action === 'SWAP_OUT') {
      throw new ConflictException({
        error: `候补专家【${e2.expertName}】系替换换出（已拒绝），不可再被递补`,
        code: 'ALTERNATE_SWAPPED_OUT',
      });
    }
    // 2026-09-23 方案 A：换出组长时递补者须接任组长（否则委员会失去组长，末签/异议/表决全链死锁）。
    // P1-7（#47）：采购人代表不得担任评审组长——此类情形须先走 PATCH /expert-admin/extract/leader 换组长再替换。
    if (e1.isLead && e2.isPurchaserRepresentative) {
      throw new BadRequestException({ error: '递补候补为需求方代表，不可接任组长——请先更换评标组长再替换', code: 'ALTERNATE_CANNOT_LEAD' });
    }
    // P2-4（2026-09-21）：进场（候补→正选）专家跨项目窗口复查——与抽取硬闸（闸1）同口径。
    // 派单在开标前、开窗可能在派单后——防止开窗专家经候补递补通道进场（signIn 硬闸的提前兜底）。
    const toWindows = await findOpenEvaluationWindows(this.prisma, e2.userId, projectId);
    if (toWindows.length > 0) {
      throw new ConflictException({
        error: `候补专家【${e2.expertName}】在项目【${toWindows.map(w => w.project.name).join('、')}】评标未结束（未确认报告），不可递补进场`,
        code: 'EXPERT_WINDOW_CONFLICT',
      });
    }
    // 复审 F1（2026-09-24）：并发防——镜像 P2-5 signIn 的 User 行锁模式，锁两行后在锁内重断言
    // 方向/签到/婉拒三闸。双管理员并发互换（A↔B 与 A↔C）后到者在锁内必见先到者已改的角色，
    // 杜绝双晋升静默胀委员会；夹缝签到同理在锁内可见（签到侧亦持 User 锁）。
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "BidExpert" WHERE id IN (${e1.id}, ${e2.id}) FOR UPDATE`;
      const r1 = await tx.bidExpert.findUnique({ where: { id: e1.id }, select: { expertRole: true, signedIn: true } });
      const r2 = await tx.bidExpert.findUnique({ where: { id: e2.id }, select: { expertRole: true, invitationStatus: true } });
      if (!r1 || !r2 || r1.expertRole !== '正选' || r2.expertRole !== '候补') {
        throw new ConflictException({ error: '专家角色已发生变化（可能存在并发替换），请刷新后重试', code: 'EXPERT_SWAP_CONFLICT' });
      }
      if (r1.signedIn) {
        throw new ConflictException({ error: `正选专家【${e1.expertName}】已签到进场，不可替换`, code: 'EXPERT_ALREADY_SIGNED_IN' });
      }
      if (r2.invitationStatus === 'declined') {
        throw new ConflictException({ error: `候补专家【${e2.expertName}】已拒绝邀请，不可递补`, code: 'ALTERNATE_DECLINED' });
      }
      // 换出组长时同步摘除其 isLead，防止组长标记残留在候补行。
      // F3（2026-12-03 用户裁定「候补专家无需回复状态」）：换出转候补时状态归一——
      // 原确认参加者回 pending（「确认参加」事实由下方 SWAP_OUT 轨迹留档）；已婉拒者保持 declined
      // （婉拒是专家本人的意思表示，不因角色流转而抹掉，且使其不再可被选为递补对象）；同时作废旧
      // 回执令牌（rsvpToken/rsvpExpiresAt 清空），防换出者经旧确认链接在候补身份上自答、重新打破口径。
      const demoteStatus = e1.invitationStatus === 'declined' ? 'declined' : 'pending';
      await tx.bidExpert.update({
        where: { id: e1.id },
        data: {
          expertRole: '候补',
          ...(e1.isLead ? { isLead: false } : {}),
          ...(demoteStatus === 'pending' ? {
            invitationStatus: 'pending',
            rsvpToken: null, rsvpExpiresAt: null, rsvpRespondedAt: null,
            invitationActorType: null, invitationActorName: null, invitationReason: null,
          } : {}),
        },
      });
      // N16（2026-11-20b 复核轮）：替换事实写监督日志——签字包核验事件表（verifyEvents）与
      // 监督视图的唯一披露源（被换出者经 signLoopExpertScope 不进名册/签字页，无此日志则
      // 委员会组成变更在法定报告零呈现）。
      // F3（递延收口）：显式原子——监督日志与互换同事务同成败（PG 交互式事务中失败即毒化
      // 整个事务，JS 层 catch 吞不掉回滚只会让后续语句报误导性错误；「互换+披露」原子正是
      // N16 证据链要的语义）。
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '系统', target: `${e1.expertName} → ${e2.expertName}`,
          action: '专家替换',
          result: `正选换出/候补递补（${e1.expertRole}→${e2.expertRole}）；签字包核验事件表据此披露委员会变更`,
          riskFlag: '中',
        },
      });
      // 替换留痕（2026-10-21 终检补齐）：SWAP_OUT/SWAP_IN 轨迹——角色流转是邀请状态机的
      // 一部分，缺失即审计断链（被换出正选的履历、候补转正的依据均不可溯）
      await tx.expertInvitationLog.create({
        data: {
          bidExpertId: e1.id, projectId, userId: e1.userId,
          action: 'SWAP_OUT', actorType: 'SYSTEM',
          fromStatus: e1.invitationStatus, fromRole: '正选', toRole: '候补',
          reason: '工作人员替换：正选换出转为候补',
        },
      });
      // 2026-09-23 方案 A：递补即确认进场——startEvaluation 委员会校验只数 confirmed 正选，
      // 不置 confirmed 则换掉 confirmed 正选后 confirmed 数悄悄跌破法定下限；换出组长则递补者接任组长
      await tx.bidExpert.update({
        where: { id: e2.id },
        data: {
          expertRole: '正选', invitationStatus: 'confirmed',
          // 作答方口径（终检补齐）：替换转正是系统/采购方动作——置 SYSTEM 使向导显示
          // 「递补转正」而非误显回执号（回执号=专家自答凭证）
          invitationActorType: 'SYSTEM', invitationReason: null,
          ...(e1.isLead ? { isLead: true } : {}),
        },
      });
      await tx.expertInvitationLog.create({
        data: {
          bidExpertId: e2.id, projectId, userId: e2.userId,
          action: 'SWAP_IN', actorType: 'SYSTEM',
          fromStatus: e2.invitationStatus, toStatus: 'confirmed', fromRole: '候补', toRole: '正选',
          reason: '工作人员替换：候补递补转正',
        },
      });
      // F8-2（2026-12-03）：互换净数不变，但并发补选可能与互换叠加超编——事务内顺带断言
      // （committeeSeats=null 为存量未落值，放行）
      if (project.committeeSeats != null) {
        const nonDeclinedMain = await tx.bidExpert.count({
          where: { projectId, expertRole: '正选', invitationStatus: { not: 'declined' } },
        });
        if (nonDeclinedMain > project.committeeSeats) {
          throw new ConflictException({
            error: `互换后正选在册 ${nonDeclinedMain} 人，超过核定席位数 ${project.committeeSeats} 席`,
            code: 'SEAT_OVERBOOKED',
          });
        }
      }
    });
    // PMI「专家信息」快照同步（2026-11-20 用户实录修复）：互换此前只改 BidExpert 两行，
    // 快照停留在旧名册——替换转正的专家从快照消失（显示 4正选1候补，库内实为 5正选1候补）。
    // 全量名册重建，与抽取确认回写同构（需求方代表/候补/正选·组长 角色标记；字段内换行折空格）。
    try {
      const bp = await this.prisma.bidProject.findUnique({
        where: { id: projectId },
        select: { projectManagementItemId: true },
      });
      if (bp?.projectManagementItemId) {
        const roster = await this.prisma.bidExpert.findMany({
          where: { projectId },
          select: {
            expertName: true, major: true, expertRole: true, isLead: true, isPurchaserRepresentative: true,
            user: { select: { department: { select: { name: true } }, expertProfile: { select: { title: true } } } },
          },
        });
        if (roster.length > 0) {
          const flat = (v: string | null | undefined) => (v ?? '').replace(/[\r\n]+/g, ' ').trim();
          const lines = roster.map((e) => [
            flat(e.expertName),
            flat(e.user?.department?.name),
            flat(e.major),
            flat(e.user?.expertProfile?.title),
            e.isPurchaserRepresentative ? '需求方代表' : e.expertRole === '候补' ? '候补' : e.isLead ? '正选·组长' : '正选',
          ].join('|'));
          await this.prisma.projectManagementItem.update({
            where: { id: bp.projectManagementItemId },
            data: { expertInfo: lines.join('\n') },
          });
        }
      }
    } catch (err) {
      this.logger?.warn?.(`互换后 expertInfo 快照同步失败（不阻塞互换）: ${err instanceof Error ? err.message : err}`);
    }
    // P3（2026-09-21 审查）：委员会组成变更必须留痕——此前零日志（与延期/核验/解锁/签字留痕口径不一）
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '采购管理工作台', target: '评标委员会组成',
        action: '正选候补互换',
        result: `正选【${e1.expertName}】⇄ 候补【${e2.expertName}】（${e2.expertName} 递补为正选${e1.isLead ? '并接任组长' : ''}）`,
        riskFlag: '中',
      },
    }).catch(() => {});
    // 复审 F4（2026-09-24）：递补即确认却零通知——被递补专家无感知（RSVP 同意流被绕过）。
    // 站内信 best-effort，失败不阻塞互换（与既有多渠道通知口径一致）。
    try {
      await this.notificationService.sendToUser(e2.userId, ['in_app'], {
        type: 'EXPERT_SWAP_PROMOTED',
        title: `您已递补为项目【${project.name}】的正选评标专家`,
        content: `因原正选专家临时变故，您已递补为正选评标专家${e1.isLead ? '并接任评标组长' : ''}，请按时到场完成签到并参与评标。`,
      });
    } catch { /* 通知失败不阻塞 */ }
    // FE-3（2026-09-24 全链审计）：角色变更广播——互换是委员会组成变更，:3005 已开面板
    // 监听 role_changed 后 refreshWorkspace（专家签到态/名单实时刷新）
    this.gateway?.notifyExpertPresence(projectId, {
      expertId: e2.id, expertName: e2.expertName, milestone: 'role_changed', progressPercent: e2.progress ?? 0,
    });
    // M7（2026-09-24 全链审计）：被换出的 confirmed 正选同样有知情权——静默降候补，到场才撞 SUBSTITUTE_EXPERT。
    try {
      await this.notificationService.sendToUser(e1.userId, ['in_app'], {
        type: 'EXPERT_SWAP_RELEASED',
        title: `项目【${project.name}】评标邀请变更`,
        content: `您已被调整为项目【${project.name}】的候补专家，原正选席位由【${e2.expertName}】递补${e1.isLead ? '并接任评标组长' : ''}。如需帮助请联系采购管理工作台。`,
      });
    } catch { /* 通知失败不阻塞互换 */ }
    return { success: true };
  }

  /** 审批延期评标——延长 evaluationDeadline，记录监督日志和审计日志 */
  async extendEvaluationDeadline(projectId: string, extendHours: number, reason: string, actorId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { evaluationDeadline: true, name: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    // F16：单次延期上限对齐启动评标 evaluationHours 的 720h 封顶——
    // 旧实现 DTO 仅 @Min(1) 可任意延长；service 硬校验防绕过 DTO 直调
    if (!Number.isFinite(extendHours) || extendHours < 1 || extendHours > 720) {
      throw new BadRequestException({ error: `延期时长须为 1~720 小时（收到 ${extendHours}）`, code: 'EXTEND_HOURS_OUT_OF_RANGE' });
    }
    const base = project.evaluationDeadline && new Date(project.evaluationDeadline) > new Date()
      ? new Date(project.evaluationDeadline)
      : new Date();
    const newDeadline = new Date(base.getTime() + extendHours * 60 * 60 * 1000);
    await this.prisma.bidProject.update({
      where: { id: projectId },
      data: { evaluationDeadline: newDeadline },
    });
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId,
        time: new Date(),
        role: '采购管理工作台',
        target: project.name,
        action: `延长评标时限 ${extendHours}h`,
        result: reason,
        riskFlag: '中风险',
      },
    });
    await this.prisma.auditLog.create({
      data: {
        userId: actorId,
        action: 'EVALUATION_EXTEND',
        resourceType: `BidProject:${projectId}`,
        details: { extendHours, reason, newDeadline },
      },
    }).catch(() => {});
    // P2-9（中断审查）：广播延期里程碑——专家端陈旧「已截止/已锁定」态据此重拉解锁
    // （事件只带时限，不带任何评审内容）
    this.gateway?.notifyEvaluationExtended(projectId, {
      projectId,
      evaluationDeadline: newDeadline.toISOString(),
      extendHours,
      timestamp: Date.now(),
    });
    return { evaluationDeadline: newDeadline };
  }

  /**
   * 重开专家评审确认（受控数据更正）：解锁已确认报告的专家评分（reportConfirmed→false），
   * 专家可修改评分后重新确认；全员正选重新确认后方可重新生成评标结果。
   * 合规要点：书面理由必填 + 高风险监督日志 + AuditLog + 通知受影响专家 +
   * 评分记录不删除（改分历史入 BidScoreRecordHistory）+ 仅评标阶段可重开
   * （ARCHIVED 终态证据不可动，与签字包重开同口径）；签字包已闭环须先走签字包重开（admin）。
   * expertId 缺省=全部已确认正选。
   */
  async reopenExpertScoring(projectId: string, reason: string, expertId: string | undefined, actorId: string) {
    const trimmed = (reason ?? '').trim();
    if (!trimmed) {
      throw new BadRequestException({ error: '重开评标报告确认须书面说明数据更正理由（入监督日志留痕）', code: 'REOPEN_REASON_REQUIRED' });
    }
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, name: true, stage: true, projectCode: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'EVALUATING') {
      throw new ConflictException({ error: '仅评标阶段可重开评标报告确认（已归档项目的评标记录是归档证据，不可再改动）', code: 'REOPEN_STAGE_REQUIRED' });
    }
    // 签字包已闭环=签字证据锁死：改分后重生成结果会被 SIGN_PACKET_CLOSED 拒收，
    // 须先由 admin 重开签字包（全员回 PENDING），避免签字与分数脱节。
    const packet = await this.prisma.bidSignPacket.findUnique({ where: { projectId }, select: { closedAt: true } });
    if (packet?.closedAt) {
      throw new ConflictException({ error: '签字包已闭环，重开评标报告确认前须先由系统管理员重开签字包（签字登记将全部回「待签」）', code: 'REOPEN_SIGN_PACKET_CLOSED' });
    }
    // 目标专家解析：指定=该专家须为正选且已确认；缺省=全部已确认正选
    let targets: { id: string; userId: string | null; expertName: string }[];
    if (expertId) {
      const expert = await this.prisma.bidExpert.findFirst({
        where: { id: expertId, projectId },
        select: { id: true, userId: true, expertName: true, expertRole: true, reportConfirmed: true },
      });
      if (!expert) throw new BadRequestException({ error: '专家不属于此项目', code: 'EXPERT_NOT_IN_PROJECT' });
      if (expert.expertRole !== '正选') throw new BadRequestException({ error: '候补专家不参与评标报告确认，无需重开', code: 'SIGN_EXPERT_NOT_FORMAL' });
      if (!expert.reportConfirmed) throw new ConflictException({ error: '该专家尚未确认评标报告，无需重开', code: 'EXPERT_NOT_CONFIRMED' });
      targets = [expert];
    } else {
      targets = await this.prisma.bidExpert.findMany({
        where: { projectId, expertRole: '正选', reportConfirmed: true },
        select: { id: true, userId: true, expertName: true },
      });
      if (targets.length === 0) throw new ConflictException({ error: '没有已确认报告的正选专家，无需重开', code: 'NO_CONFIRMED_EXPERTS' });
    }
    const names = targets.map(t => t.expertName).join('、');
    const actorRole = actorId
      ? await this.prisma.user.findUnique({ where: { id: actorId }, select: { role: true } }).catch(() => null)
      : null;

    await this.prisma.$transaction(async (tx) => {
      await lockAndReassertStage(tx, projectId, 'EVALUATING'); // 事务内行锁复查阶段（防并发归档偷跑）
      // P3-17（2026-11-20 全链路审查）：同步重置组长末签——旧末签是对改分前分数的背书，
      // 重开改分后仍有效会让新结果带着陈旧末签直接生成（专家侧撤销路径 expert-admin 会同步
      // 清 leaderCoSigned，主持侧此前漏了同款）。
      await tx.bidProject.updateMany({
        where: { id: projectId, leaderCoSigned: true },
        data: { leaderCoSigned: false, leaderCoSignedAt: null },
      });
      await tx.bidExpert.updateMany({
        where: { id: { in: targets.map(t => t.id) } },
        data: { reportConfirmed: false, reportConfirmedAt: null },
      });
      // 评分增量统计口径同步回退（confirmReport 置 true；重开后可重新统计）
      await tx.bidScoreDelta.updateMany({
        where: { expertId: { in: targets.map(t => t.id) }, projectId },
        data: { expertReportConfirmed: false },
      }).catch(() => {});
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '采购管理工作台', target: project.name,
          action: '重开评标报告确认（数据更正）',
          result: `理由：${trimmed}；${names} 的报告确认已解锁，可修改评分后重新确认（已提交评分完整保留，改分留痕）`,
          riskFlag: '高风险',
          operatorId: actorId, operatorRole: actorRole?.role ?? 'bid_host',
        },
      });
    });

    // 通知受影响专家（失败不阻塞重开）
    try {
      const tpl = renderNotificationPayload('EVALUATION_REOPEN', {
        projectId,
        projectName: project.name,
        content: `项目【${project.name}】的评标报告确认已被开评标管理端重开。您的评分记录已保留，可登录专家门户修改评分并重新确认报告。重开理由：${trimmed}`,
      })!;
      await this.notifyParticipants(
        targets.map(t => t.userId).filter((u): u is string => !!u),
        { type: 'EVALUATION_REOPEN', ...tpl },
      );
    } catch { /* 通知失败不阻塞重开 */ }

    try {
      await this.prisma.auditLog.create({
        data: {
          userId: actorId,
          action: 'EVALUATION_REOPEN',
          resourceType: `BidProject:${projectId}`,
          details: { reason: trimmed, expertIds: targets.map(t => t.id), expertNames: names },
        },
      });
    } catch { /* 审计失败不阻断 */ }

    // P2-11（中断审查）：广播重开里程碑——专家端陈旧「已确认/已锁定」态据此重拉解锁
    this.gateway?.notifyScoringReopened(projectId, {
      projectId,
      expertId: expertId ?? null,
      timestamp: Date.now(),
    });

    return { reopenedExpertIds: targets.map(t => t.id), reopenedExpertNames: names };
  }

  /** A-143：主持端核验供应商在线答复签名（重算 canonical + SM2 验签；验真刷新 verifiedAt） */
  async verifyClarificationReply(projectId: string, cid: string) {
    const clar = await this.prisma.bidClarification.findFirst({ where: { id: cid, projectId } });
    if (!clar) throw new BadRequestException({ error: '澄清不存在或不属于此项目', code: 'CLARIFICATION_NOT_IN_PROJECT' });
    const sig = clar.replySignature as
      | { payload?: string; signature?: string; certSn?: string; verifiedAt?: string }
      | null;
    if (clar.replyChannel !== 'online' || !sig?.signature || !sig.certSn || !clar.reply) {
      throw new BadRequestException({ error: '该澄清无在线签名答复', code: 'NO_ONLINE_REPLY' });
    }
    const attachments = ((clar.replyAttachmentIds ?? []) as { fileAssetId: string; sha256: string }[])
      .map((a) => ({ fileAssetId: a.fileAssetId, sha256: a.sha256 }));
    const canonical = buildClarificationReplyCanonical({
      clarificationId: clar.id, projectId, supplierId: clar.supplierId ?? '',
      reply: clar.reply, attachments, certSn: sig.certSn,
    });
    const cert = await this.prisma.supplierCert.findFirst({ where: { certSn: sig.certSn } });
    const valid = !!cert && this.signature.verify(canonical, sig.signature, cert.publicKey);
    // 完整性双保险：库内 payload 串须与重算 canonical 一致（防行内 payload 被篡改）
    const consistent = canonical === sig.payload;
    if (valid && consistent) {
      const refreshed = { ...sig, verifiedAt: new Date().toISOString() };
      await this.prisma.bidClarification.update({ where: { id: cid }, data: { replySignature: refreshed } });
      return { valid: true, certSn: sig.certSn, bindingStatus: cert!.bindingStatus, verifiedAt: refreshed.verifiedAt };
    }
    return {
      valid: valid && consistent,
      certSn: sig.certSn,
      bindingStatus: cert?.bindingStatus ?? 'NOT_FOUND',
      verifiedAt: sig.verifiedAt ?? null,
    };
  }
}

/** 构建归档哈希链自验证 HTML 页面（base64 编码，自包含） */
function buildArchiveVerifierHtml(
  projectName: string,
  projectCode: string,
  genesisHash: string,
  chainEntries: Array<{ itemId: string; name: string; hash: string }>,
): string {
  const chainJson = JSON.stringify(chainEntries);
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8"><title>归档验证 - ${projectCode}</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;background:#f5f7fa;color:#1a1a2e;padding:24px;max-width:960px;margin:0 auto}
  h1{font-size:20px;margin-bottom:4px} .code{font-family:monospace;font-size:12px;color:#666}
  .card{background:#fff;border-radius:12px;padding:16px;margin:12px 0;box-shadow:0 1px 3px rgba(0,0,0,.08)}
  .pass{border-left:3px solid #22c55e} .fail{border-left:3px solid #ef4444}
  .hash{font-family:monospace;font-size:11px;word-break:break-all;background:#f0f0f5;padding:4px 8px;border-radius:6px;margin:4px 0}
  .badge{display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600}
  .badge-ok{background:#dcfce7;color:#166534} .badge-fail{background:#fef2f2;color:#991b1b}
  button{padding:8px 20px;border:none;border-radius:8px;font-size:14px;cursor:pointer;background:#2563eb;color:#fff;margin-top:8px}
  button:hover{background:#1d4ed8}
</style></head>
<body>
<h1>归档哈希链验证报告</h1>
<p class="code">项目：${projectName}（${projectCode}）｜验证时间：<span id="time"></span></p>
<div class="card">
  <h3>创世哈希</h3>
  <div class="hash" id="genesis">${genesisHash}</div>
</div>
<div id="results"></div>
<div id="summary" style="margin-top:16px;font-weight:600"></div>
<button onclick="verify()">重新验证</button>
<script>
const chainData = ${chainJson};
const GENESIS = "${genesisHash}";
async function sha256(text) {
  const enc = new TextEncoder().encode(text);
  const buf = await crypto.subtle.digest("SHA-256", enc);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2,"0")).join("");
}
async function verify() {
  document.getElementById("time").textContent = new Date().toISOString();
  let prev = GENESIS;
  let pass = 0, fail = 0;
  const container = document.getElementById("results");
  container.innerHTML = "";
  for (const item of chainData) {
    const payload = JSON.stringify({prevHash:prev,id:item.itemId,name:item.name,ownerRole:"",status:"ARCHIVED"});
    const computed = "sha256:" + await sha256(payload);
    const ok = computed === item.hash;
    const card = document.createElement("div");
    card.className = "card " + (ok ? "pass" : "fail");
    card.innerHTML = '<strong>' + item.name + '</strong>' +
      '<span class="badge ' + (ok ? "badge-ok" : "badge-fail") + '" style="margin-left:8px">' + (ok ? "✓ 通过" : "✗ 不匹配") + '</span>' +
      '<div class="hash">存储：' + item.hash + '</div>' +
      '<div class="hash">重算：' + computed + '</div>';
    container.appendChild(card);
    if (ok) pass++; else fail++;
    prev = computed.replace("sha256:","");
  }
  document.getElementById("summary").innerHTML = fail === 0
    ? '<span class="badge badge-ok">全部通过 ✓</span> 共 ' + pass + ' 项'
    : '<span class="badge badge-fail">' + fail + '/' + (pass+fail) + ' 项不匹配 ✗</span>';
}
verify();
</script></body></html>`;
  return Buffer.from(html, 'utf-8').toString('base64');
}
