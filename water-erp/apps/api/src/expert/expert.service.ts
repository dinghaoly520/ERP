import { Injectable, Optional, NotFoundException, ForbiddenException, BadRequestException, ConflictException, ServiceUnavailableException, Logger, Inject } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { readAttachmentBuffer } from '../common/attachment-object-store';
import { convertOfficeToPdf } from '../common/office-to-pdf.util';
import type Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { sealPii, openPii, blindIndexPii } from '../common/crypto/sm-field-crypto';
import { AiService } from '../ai/ai.service';
import { BidGateway } from '../bid/bid.gateway';
import { BidService } from '../bid/bid.service';
import { NotificationService } from '../notification/notification.service';
import { PlaintextFetcherService, BidderFileType } from '../ai-bid-analysis/services/plaintext-fetcher.service';
import { BatchScoreDto } from './dto/batch-score.dto';
import { UpdateExpertProfileDto } from './dto/update-profile.dto';
import { resolveIdentityVerifyMode } from './identity-verify-mode';
import {
  findOpenEvaluationWindows, notifyAdmins, assertRoomUnlocked as assertRoomUnlockedUtil,
  assertEvaluationStage, assertEvaluationStarted,
  isRoomVerified, ROOM_CODE_MAX_ATTEMPTS, ROOM_CODE_LOCK_MINUTES,
} from './expert-room.util';
import { mergeDraftSlots, stampDraftEntries, filterStaleCommittedEntries } from './score-draft-merge.util';
import { ConfirmContactDto } from './dto/confirm-contact.dto';
import { CreateExpertClarificationDto } from './dto/create-expert-clarification.dto';
import { UpsertRequirementReviewDto } from './dto/upsert-requirement-review.dto';
import { minioClient, MINIO_BUCKET } from '../upload/minio.client';
import { decryptBuffer, streamToBuffer } from '../announcement/bid-document.crypto';
import { unwrapKey, isWrappedKey } from '../common/crypto/envelope-crypto';
import { recomputeExpertProgress, recomputeItemFromDecisions, filterEvaluableSuppliers, recomputeAllExpertsProgress } from '../bid/score-recalculate.helper';
import { evaluateInvalidBid } from '../bid/evaluate-invalid-bid.helper';
import { parseConflictedIds } from '../common/scoring/expert.util';
import { isWaterProject, MIN_COMMITTEE_WATER, MIN_COMMITTEE_DEFAULT, MIN_COMMITTEE_SMALL } from '../bid/committee-composition.util';
import { resolveEnvelopeVersion } from '../supplier-portal/envelope-version.util';
import { checkScoreAnomaly, type ScoreRecordInput } from '../common/scoring/expert-deviation';
import { createIntegrityStamp } from '../common/crypto/integrity-stamp';
import { SignatureService } from '../common/crypto/signature.service';
import { ERR_PUBLIC_KEY_INVALID } from '../common/error-codes';
import { lockAndReassertStage } from '../bid/bid-state';
import { formatAmountWithUnit, resolveOpeningAmountUnitMap } from '../bid/opening-amount-unit.util';
import { parseAmountToWan, bidDocumentLabel, tenderDocumentLabel } from '@water-erp/shared';
import { closeSignLoopIfDone } from '../bid/sign-loop.util';
import { isNoneEvaluation } from '../bid/none-evaluation.util';
import { buildClarificationNotice } from '../bid/clarification-notify.util';
import { buildExpertEsignCanonical } from './expert-esign.util';
import { ExpertPairingRegistry } from '../auth/expert-pairing.registry';
import { buildOcrAttention } from '../ai-bid-analysis/utils/ocr-attention';
import type { ExpertEsignatureRecord } from './expert-esign.util';
import { BindExpertCertDto } from './dto/expert-cert.dto';
import { ExpertEsignDto } from './dto/expert-esign.dto';

/** 专家姓名/CN 归一化：去空白、全/半角括号与间隔符（人名精确一致，无企业形态后缀可剥） */
function normalizeExpertCn(s: string): string {
  return (s || '').replace(/[\s（）()·]/g, '');
}

/** .docx/.doc 的真实 Content-Type（bug#169 诚实降级用——按扩展名判，勿信上传时存的 mimeType）。 */
function wordMimeFor(fileName: string): string {
  return /\.docx$/i.test(fileName)
    ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    : 'application/msword';
}

/** 提取证书 DN 的 CN 段（到下一个逗号前，属性名大小写不敏感）；无 CN 段返回 null。 */
function extractDnCn(dn: string): string | null {
  const m = /(?:^|,)\s*cn\s*=\s*([^,]*)/i.exec(dn || '');
  return m ? m[1].trim() : null;
}

/** 专家核验缺失项 → 人话清单（顿号连接，供监督日志 result 用；判定与五项核验守卫同真值语义） */
export function verificationMissingList(expert: {
  signedIn: boolean;
  avoidanceConfirmed: boolean;
  aiConsentConfirmed: boolean;
  confidentialityAgreed: boolean;
  disciplineAgreed: boolean;
}): string {
  return [
    !expert.signedIn && '未签到',
    !expert.avoidanceConfirmed && '未完成回避确认',
    !expert.aiConsentConfirmed && '未确认 AI 辅助评标声明',
    !expert.confidentialityAgreed && '未同意保密承诺',
    !expert.disciplineAgreed && '未确认评标纪律',
  ]
    .filter(Boolean)
    .join('、');
}

@Injectable()
export class ExpertService {
  private readonly logger = new Logger(ExpertService.name);

  constructor(
    private prisma: PrismaService,
    private readonly signatureService: SignatureService,
    private aiService: AiService,
    private plaintextFetcher: PlaintextFetcherService,
    @Optional() private readonly gateway?: BidGateway,
    @Optional() private readonly notificationService?: NotificationService,
    @Optional() @Inject('REDIS_CLIENT') private readonly redis?: Redis,
    /** B5（2026-11-12）：废标复议推翻路径的结果失效联动（ExpertModule 已 import BidModule，单向无环） */
    @Optional() private readonly bidService?: BidService,
    /** TAB-SYNC-01 平板配对登记（ExpertModule 已 import ExpertPairingModule）：
     *  getPairing 查活动配对 / unpair 吊销——桌面端「已配对」徽章与解除按钮的数据面 */
    @Optional() private readonly pairingRegistry?: ExpertPairingRegistry,
  ) {}

  /* 个人资料 */

  async getProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        department: { select: { name: true } },
        expertProfile: {
          select: {
            specialty: true,
            title: true,
            employer: true,
            phone: true,
            idNumber: true,
            ethnicity: true,
            education: true,
            licenseNo: true,
            contactConfirmedAt: true,
          },
        },
      },
    });
    if (!user) throw new NotFoundException({ error: '用户不存在', code: 'USER_NOT_FOUND' });
    // 本人自视明文：专家档案密文列拆封（本人数据本人可见，不入揭示审计）
    if (user.expertProfile) {
      user.expertProfile = {
        ...user.expertProfile,
        phone: openPii(user.expertProfile.phone),
        idNumber: openPii(user.expertProfile.idNumber),
        licenseNo: openPii(user.expertProfile.licenseNo),
      };
    }
    const expertRecords = await this.prisma.bidExpert.findMany({
      where: {
        userId,
        project: { stage: { in: ['OPENING', 'EVALUATING', 'ARCHIVED'] } },
      },
      include: {
        project: { select: { id: true, projectCode: true, name: true, stage: true, openTime: true } },
        scoreRecords: { include: { scoreItem: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    // 只回本人资料：凭证与账号内部列一个都不带出去（2026-12-21 终审修复——
    // 口令副本、会话编号、会话元数据、手机盲索引与密码哈希同属账号行内部列）
    const { passwordHash, passwordVault, webSessionId, sessionMeta, phoneIdx, ...safeUser } = user;
    return {
      ...safeUser,
      email: openPii(safeUser.email),
      phone: openPii(safeUser.phone),
      assignments: expertRecords,
      averageScore: this.computeAverageScore(expertRecords),
    };
  }

  async updateProfile(userId: string, dto: UpdateExpertProfileDto) {
    const data: Record<string, string> = {};
    // DTO 使用 @IsNotEmpty 拒绝空 displayName，避免条件判断跳过空值却返回成功。
    // 显式 400；`!== undefined` 修正后仍放行 null（@IsOptional 只免校验不改值，null 直写非空列会 500）——
    // 收口为 typeof 守卫：字符串才写（空串已被 DTO 拒），null/undefined 一律跳过。
    if (typeof dto.displayName === 'string') data.displayName = dto.displayName;
    if (typeof dto.email === 'string') data.email = sealPii(dto.email) as string;

    // 2026-11-06 扩面（用户裁定：除工作单位外全字段可改）：手机/身份证号 PII 密封落
    // ExpertProfile，专业/职称明文列直写——与 :3005 专家详情同一份记录，改后即时同步
    const profileData: Record<string, string> = {};
    if (typeof dto.phone === 'string') profileData.phone = sealPii(dto.phone) as string;
    if (typeof dto.idNumber === 'string') profileData.idNumber = sealPii(dto.idNumber) as string;
    if (typeof dto.specialty === 'string') profileData.specialty = dto.specialty;
    if (typeof dto.title === 'string') profileData.title = dto.title;
    if (typeof dto.ethnicity === 'string') profileData.ethnicity = dto.ethnicity;
    if (typeof dto.education === 'string') profileData.education = dto.education;
    if (Object.keys(profileData).length > 0) {
      await this.prisma.expertProfile.updateMany({ where: { userId }, data: profileData });
    }

    // 部门（2026-11-06 用户裁定：部门也可自助修改）——按名匹配已有部门无则新建
    // （专家域 companyId=null 行，与 :3005 录入专家同口径）；空串清空归属
    if (typeof dto.departmentName === 'string') {
      const name = dto.departmentName.trim();
      let departmentId: string | null = null;
      if (name) {
        const existing = await this.prisma.department.findFirst({ where: { name }, select: { id: true } });
        departmentId = existing?.id ?? (await this.prisma.department.create({ data: { name } })).id;
      }
      await this.prisma.user.update({ where: { id: userId }, data: { departmentId } });
    }

    await this.prisma.user.update({
      where: { id: userId },
      data,
    });

    // major 同样按 typeof 收口——空串如实清写（不再假成功），null 跳过
    if (typeof dto.major === 'string') {
      await this.prisma.bidExpert.updateMany({
        where: { userId, signedIn: false },
        data: { major: dto.major },
      });
    }

    const updated = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!updated) return null;
    // 只回本人资料：凭证与账号内部列一个都不带出去（同 getProfile，2026-12-21 终审修复）
    const { passwordHash, passwordVault, webSessionId, sessionMeta, phoneIdx, ...safeUser } = updated;
    return { ...safeUser, email: openPii(safeUser.email), phone: openPii(safeUser.phone) };
  }

  /* 联系方式确认（首次登录弹窗） */

  async getContactCheck(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { displayName: true, phone: true, email: true },
    });
    if (!user) throw new NotFoundException({ error: '用户不存在', code: 'USER_NOT_FOUND' });
    const ep = await this.prisma.expertProfile.findUnique({
      where: { userId },
      select: { phone: true, contactConfirmedAt: true },
    });
    return {
      displayName: user.displayName,
      phone: openPii(ep?.phone ?? null) || openPii(user.phone) || '',
      email: openPii(user.email) || '',
      contactConfirmedAt: ep?.contactConfirmedAt || null,
    };
  }

  async confirmContact(userId: string, dto: ConfirmContactDto) {
    const now = new Date();
    // 联系方式国密密封入库（等保+密评）；User.phone 同步写盲索引
    const sealedPhone = sealPii(dto.phone) as string;
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: {
          phone: sealedPhone,
          phoneIdx: blindIndexPii(dto.phone) ?? null,
          ...(dto.email && { email: sealPii(dto.email) as string }),
        },
      }),
      this.prisma.expertProfile.upsert({
        where: { userId },
        update: { phone: sealedPhone, contactConfirmedAt: now },
        create: { userId, specialty: '综合', phone: sealedPhone, contactConfirmedAt: now },
      }),
    ]);
    return this.getContactCheck(userId);
  }

  /* 统计概览 */

  async getStatistics(userId: string) {
    const records = await this.prisma.bidExpert.findMany({
      where: {
        userId,
        project: { stage: { in: ['OPENING', 'EVALUATING', 'ARCHIVED'] } },
      },
      include: { scoreRecords: true, project: true },
    });

    const totalProjects = records.length;
    const completedProjects = records.filter(e => e.progress >= 100).length;
    const signedInProjects = records.filter(e => e.signedIn).length;
    const pendingProjects = records.filter(e => !e.signedIn).length;
    const averageScore = this.computeAverageScore(records);

    // EXP-P3-02（2026-09-29 审查）：recentActivity 查询已删——按姓名 contains 匹配监督日志
    // 会子串误命中他人（「王强」命中「王强斌」），且前端零消费，纯白查死载荷
    return { totalProjects, completedProjects, signedInProjects, pendingProjects, averageScore };
  }

  /** 平均得分 = 该专家对每位供应商的总评分（按 supplierId 聚合）取平均；无评分返回 0 */
  private computeAverageScore(
    records: ReadonlyArray<{ scoreRecords: ReadonlyArray<{ supplierId: string; score: Prisma.Decimal | number }> }>,
  ): number {
    const supplierScoreMap = new Map<string, number>();
    for (const e of records) {
      for (const r of e.scoreRecords) {
        supplierScoreMap.set(r.supplierId, (supplierScoreMap.get(r.supplierId) ?? 0) + Number(r.score));
      }
    }
    const totals = [...supplierScoreMap.values()];
    return totals.length > 0
      ? Math.round((totals.reduce((s, v) => s + v, 0) / totals.length) * 10) / 10
      : 0;
  }

  /* 项目列表 */

  async listProjects(userId: string, pairingScope?: { projectId: string }) {
    const records = await this.prisma.bidExpert.findMany({
      where: {
        userId,
        project: { stage: { in: ['OPENING', 'EVALUATING', 'ARCHIVED'] } },
      },
      include: {
        project: {
          // 2026-09-21 泄漏修复：显式 select 收口——include 全标量曾把 roomCode 明文
          // 返回给专家（冒名者一个 GET 绕过评标室口令全链）。新敏感列必须显式加入才会外泄。
          select: {
            id: true, projectCode: true, name: true, stage: true, openTime: true,
            suppliers: true,
            scoreItems: true,
            _count: { select: { clarifications: true } },
          },
        },
        scoreRecords: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    // TAB-SYNC-01：平板配对受限令牌的项目宇宙收口——scoped 会话裸列表（无 pid 参数、
    // PairingScopeGuard 天然豁免）在此过滤为仅配对项目；配对项目不在本人项目集 → 空（不回退全量）。
    const visible = pairingScope
      ? records.filter((p) => p.project?.id === pairingScope.projectId)
      : records;

    const stagePriority: Record<string, number> = { OPENING: 0, EVALUATING: 1 };
    return visible.sort((a, b) => {
      const pa = stagePriority[a.project.stage] ?? 2;
      const pb = stagePriority[b.project.stage] ?? 2;
      if (pa !== pb) return pa - pb;
      return 0; // preserve existing createdAt desc order
    });
  }

  /** 我的评审邀请（邀请确认链接落地页用）：返回项目基础信息 + 本人邀请状态 */
  async getMyInvitation(userId: string, projectId: string) {
    const record = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
      include: {
        project: {
          select: { id: true, name: true, projectCode: true, procurementMethod: true, openTime: true, deadline: true, stage: true, isExtractionOnly: true },
        },
      },
    });
    if (!record) throw new NotFoundException({ error: '未找到该项目的评标邀请', code: 'INVITATION_NOT_FOUND' });
    return {
      projectId: record.projectId,
      projectName: record.project.name,
      projectCode: record.project.projectCode,
      procurementMethod: record.project.procurementMethod,
      openTime: record.project.openTime,
      deadline: record.project.deadline,
      stage: record.project.stage,
      isExtractionOnly: record.project.isExtractionOnly,
      expertRole: record.expertRole,
      isPurchaserRepresentative: record.isPurchaserRepresentative,
      invitationStatus: record.invitationStatus,
      signedIn: record.signedIn,
    };
  }

  async getProject(userId: string, projectId: string, pairingScope?: { projectId: string }) {
    const expertRecord = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
      include: {
        user: { include: { expertProfile: true } },
      },
    });
    if (!expertRecord) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });

    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      include: {
        suppliers: true,
        openingSession: true,
        openingRecords: true,
        // P1-9（2026-09-21 审查）：聚合口径只算正选——候补未递补前非评标委员会成员（招标投标法第37条），
        // 否则有候补的项目 allMembersConfirmed/reportConfirmedCount===totalExperts 永假、组长末签按钮永不渲染
        // 已婉拒正选不计数（2026-10-27：婉拒即退出评审，与 :3005 面板/WS 门控同口径）
        experts: { where: { expertRole: '正选', invitationStatus: { not: 'declined' } }, select: { id: true, expertName: true, major: true, signedIn: true, avoidanceConfirmed: true, progress: true, reportConfirmed: true } },
        scoreItems: {
          orderBy: [{ category: 'asc' }, { createdAt: 'asc' }],
          include: { points: { orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }] } },
        },
        clarifications: { orderBy: { createdAt: 'desc' } },
        // 专家间可见性收口：专家端不再下发监督日志（逐条含他人评分/签到动作），
        // 监督日志归主持端（WS 也只发 host 房）——2026-08-14 审计
        // supervisionLogs: { orderBy: { time: 'desc' }, take: 20 },
      },
    });
    if (!project) throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });

    // 2026-10-22 排查收紧：OPENING 亦返回 restricted 壳——「启动前只能看到项目卡片」，
    // 供应商/唱标记录/评分项不下发（待命页仅需 name/code/stage/myExpertRecord，壳字段齐备）
    const isActive = project.stage === 'EVALUATING';

    // none（直接采购·不评分）轨道标志（2026-10-19 spec §4.4）：向导打分/核对步信息态分支（Task 7 前端消费）
    const noneEvaluation = isNoneEvaluation(project.evaluationMethod, project.procurementMethod);

    const phone = expertRecord.user?.expertProfile?.phone ?? null;
    const phoneMasked = phone
      ? phone.slice(0, 3) + '****' + phone.slice(-4)
      : null;

    // 查询该专家在本项目所有供应商的评分核对状态
    const scoreReviews = await this.prisma.bidScoreReview.findMany({
      where: { expertId: expertRecord.id, projectId },
      select: { supplierId: true, status: true, verifiedAt: true },
    });

    const myExpertRecord = {
      ...expertRecord,
      phoneMasked,
      user: undefined,
      scoreReviews: scoreReviews.map(r => ({
        supplierId: r.supplierId,
        status: r.status,
        verifiedAt: r.verifiedAt,
      })),
    };

    if (!isActive) {
      // Return restricted data for non-active projects — no suppliers, experts, scores, etc.
      return {
        id: project.id,
        projectCode: project.projectCode,
        name: project.name,
        stage: project.stage,
        openTime: project.openTime,
        deadline: project.deadline,
        procurementMethod: project.procurementMethod,
        budget: project.budget,
        scope: project.scope,
        qualification: project.qualification,
        contact: project.contact,
        riskNote: project.riskNote,
        _count: { suppliers: project.suppliers?.length ?? 0 },
        suppliers: [] as any[],
        openingSession: null,
        openingRecords: [] as any[],
        experts: [] as any[],
        scoreItems: [] as any[],
        clarifications: [] as any[],
        supervisionLogs: [] as any[],
        myExpertRecord,
        myScores: [] as any[],
        tenderDocument: null,
        noneEvaluation,
        restricted: true,
        // TAB-SYNC-02 ③：平板 scoped 核验死端——前端据此把核验三件套改「回桌面重核验」引导
        pairingScoped: !!pairingScope,
      };
    }

    const myScores = await this.prisma.bidScoreRecord.findMany({
      where: { expertId: expertRecord.id },
      include: { scoreItem: true },
    });

    // 招标文件元信息：通过 projectId 或公告链（OPEN 公告的 bidProjectId 为 null，但
    // announcement.relatedProjectCode 匹配当前 projectCode）查找。
    // 撞号安全（2026-09-10 实测）：relatedProjectCode 与 PMI 编码同空间，OR 分支可能命中
    // 他方项目公告（专家侧招标文件显示成空调项目文件）——优先 bidProjectId 直连。
    // 2026-10-20：谈判项目公告轨恒空时回退 Redis 谈判配置轨（SWHI-TP-2026102003 实录）。
    const tenderDoc = await this.findTenderDoc(projectId, project.projectCode);
    const tenderDocument = this.buildTenderDocumentMeta(tenderDoc, projectId)
      ?? await this.findNegotiationTenderMeta(projectId);
    return {
      ...project,
      // host 态（2026-09-20 spec §4.2）：专家端据此锁定/解锁第 1 步（自我态恒 self）
      identityMode: resolveIdentityVerifyMode(),
      // 评标室口令（2026-09-20 spec §4）：只暴露「是否启用/是否已验」——口令明文仅 :3007 主持人可见；
      // 与 assertRoomUnlocked 共用 isRoomVerified（roomCodeAt 空值加固口径单一来源，防手抄漂移）
      roomCode: undefined,
      roomCodeActive: !!project.roomCode && (project.stage === 'EVALUATING' || project.stage === 'ABORTED'),
      roomCodeVerified: !(!!project.roomCode && (project.stage === 'EVALUATING' || project.stage === 'ABORTED'))
        || isRoomVerified(project, expertRecord),
      // 专家间可见性收口：experts 数组只保留委员会公开信息（姓名/专业——评标报告本就载明成员名单）；
      // 逐人签到/回避/进度/报告确认改为聚合计数，对齐 WS broadcastAggregatePresence「只发计数」设计
      experts: project.experts.map(e => ({ id: e.id, expertName: e.expertName, major: e.major })),
      expertPresence: {
        totalExperts: project.experts.length,
        signedInCount: project.experts.filter(e => e.signedIn).length,
        avoidanceConfirmedCount: project.experts.filter(e => e.avoidanceConfirmed).length,
        reportConfirmedCount: project.experts.filter(e => e.reportConfirmed).length,
        averageProgressPercent: project.experts.length > 0
          ? Math.round(project.experts.reduce((s, e) => s + (e.progress ?? 0), 0) / project.experts.length)
          : 0,
      },
      myExpertRecord,
      myScores,
      noneEvaluation,
      restricted: false,
      pairingScoped: !!pairingScope,
      tenderDocument,
      // B6（2026-11-12）：组长兜底——未复议/表决中的过半废标清单（WS 推送只是加速器，刷新即恢复弹窗）
      ...(expertRecord.isLead ? { pendingInvalidReviews: await this.buildPendingInvalidReviews(projectId) } : {}),
    };
  }

  /** B6（2026-11-12）：组长待复议清单——仅通过性投票废标（source=passfail 且 scoreItemId 非空；
   *  manual/dispute 废标走主持人处置轨，不入组长复议）。收录：无动议 / voting 中（横幅态）/
   *  closed+tie_deadlock（可重发）；排除 closed 已终局（approved/rejected）。
   *  票面明细批量单查（getProject 每 10s 轮询，N+1 会放大——终审收尾 #9）。 */
  private async buildPendingInvalidReviews(projectId: string) {
    const invalids = await this.prisma.bidInvalidBid.findMany({
      where: { projectId, status: 'invalid', source: 'passfail', scoreItemId: { not: null } },
      include: {
        supplier: { select: { supplierName: true } },
        scoreItem: { select: { name: true, category: true } },
      },
    });
    if (invalids.length === 0) return [];
    const motionIds = invalids.map(i => i.motionId).filter((m): m is string => !!m);
    const motions = motionIds.length > 0
      ? await this.prisma.bidMotion.findMany({ where: { id: { in: motionIds } }, select: { id: true, status: true, result: true } })
      : [];
    const motionById = new Map(motions.map(m => [m.id, m]));

    // 第一遍：按动议状态分类过滤（不查库）
    const classified: Array<{ inv: typeof invalids[number]; hasOpenMotion: boolean; canRemotion: boolean }> = [];
    for (const inv of invalids) {
      let hasOpenMotion = false;
      let canRemotion = true;
      if (inv.motionId) {
        const m = motionById.get(inv.motionId);
        if (m?.status === 'voting') { hasOpenMotion = true; canRemotion = false; }
        else if (m?.status === 'closed' && m.result !== 'tie_deadlock') continue; // 已终局——排除
        // tie_deadlock → 可重发；motion 记录缺失（异常态）按可重发处理
      }
      classified.push({ inv, hasOpenMotion, canRemotion });
    }
    if (classified.length === 0) return [];

    // 第二遍：全部 (供应商, 评分项) 对的票面一次批量查（替代逐行 N+1）
    const voteRecords = await this.prisma.bidScoreRecord.findMany({
      where: {
        passed: { not: null },
        OR: classified.map(({ inv }) => ({ AND: [{ scoreItemId: inv.scoreItemId! }, { supplierId: inv.supplierId }] })),
      },
      select: { scoreItemId: true, supplierId: true, passed: true, reason: true, expert: { select: { expertName: true } } },
    });
    const votesByPair = new Map<string, Array<{ expertName: string; passed: boolean; reason: string | null }>>();
    for (const r of voteRecords) {
      const key = `${r.supplierId}:${r.scoreItemId}`;
      const arr = votesByPair.get(key) ?? [];
      arr.push({ expertName: r.expert?.expertName ?? '—', passed: r.passed === true, reason: r.reason ?? null });
      votesByPair.set(key, arr);
    }

    return classified.map(({ inv, hasOpenMotion, canRemotion }) => ({
      invalidBidId: inv.id,
      supplierId: inv.supplierId,
      supplierName: inv.supplier?.supplierName ?? inv.supplierId,
      scoreItemId: inv.scoreItemId ?? '',
      scoreItemName: inv.scoreItem?.name?.trim() || inv.scoreItemId?.slice(-8) || '通过性审查',
      category: (inv.scoreItem?.category === 'RESPONSIVE') ? 'RESPONSIVE' : 'QUALIFICATION',
      failCount: inv.failCount,
      totalCount: inv.totalCount,
      votes: votesByPair.get(`${inv.supplierId}:${inv.scoreItemId}`) ?? [],
      hasOpenMotion,
      canRemotion,
    }));
  }

  /* 身份核验 */

  /** 评标室口令闸（2026-09-20 spec §4）：roomCode 非空且阶段 EVALUATING 且本人未验（roomVerifiedAt >= roomCodeAt）→ 403。
   *  roomCode 为空（存量/未启用）恒放行——闸门 opt-in，启用权在主持人（:3007 矩阵生成/轮换）。 */
  
  private async assertRoomUnlocked(projectId: string, userId: string) {
    return assertRoomUnlockedUtil(this.prisma, projectId, userId);
  }

  /** 评标室口令校验（2026-09-20 spec §4）：成功记 roomVerifiedAt（>= roomCodeAt 即有效，轮换自动失效重验）；
   *  连错 3 次锁 10 分钟；每次失败监督日志高风险 + admin 站内通知——冒用企图当场暴露给主持人。 */
  async verifyRoomCode(userId: string, projectId: string, code: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, roomCode: true, name: true, projectCode: true },
    });
    if (!project || !['OPENING', 'EVALUATING', 'ABORTED'].includes(project.stage)) {
      throw new ForbiddenException({ error: '项目不在可评标阶段', code: 'PROJECT_NOT_ACTIVE' });
    }
    if (!project.roomCode) throw new BadRequestException({ error: '本项目未启用评标室口令', code: 'ROOM_CODE_NOT_ENABLED' });
    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
      select: { id: true, expertName: true, roomAttempts: true, roomLockedUntil: true },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });

    if (expert.roomLockedUntil && expert.roomLockedUntil > new Date()) {
      throw new ConflictException({
        error: `口令连续错误已达上限，锁定至 ${expert.roomLockedUntil.toLocaleTimeString('zh-CN')}，请联系主持人`,
        code: 'ROOM_CODE_LOCKED',
      });
    }
    if (code?.trim().toUpperCase() === project.roomCode) {
      await this.prisma.bidExpert.update({
        where: { id: expert.id },
        data: { roomVerifiedAt: new Date(), roomAttempts: 0, roomLockedUntil: null },
      });
      return { verified: true };
    }
    // 失败：计数 + 爆破锁定 + 高风险留痕（监督日志 + admin 通知）
    // C5（第四波）：锁定期已过 → 计数清零重新起算并清过期锁标记——旧实现从旧值累加，
    // 过期后再错 1 次即重锁，与「锁定 N 分钟」文案语义不符
    const lockExpired = !!expert.roomLockedUntil && expert.roomLockedUntil <= new Date();
    const attempts = (lockExpired ? 0 : expert.roomAttempts) + 1;
    const locked = attempts >= ROOM_CODE_MAX_ATTEMPTS;
    await this.prisma.bidExpert.update({
      where: { id: expert.id },
      data: {
        roomAttempts: attempts,
        ...(lockExpired && !locked ? { roomLockedUntil: null } : {}),
        ...(locked ? { roomLockedUntil: new Date(Date.now() + ROOM_CODE_LOCK_MINUTES * 60_000) } : {}),
      },
    });
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '评标专家', target: expert.expertName,
        action: '评标室口令校验失败',
        result: `第 ${attempts} 次错误${locked ? `，已锁定 ${ROOM_CODE_LOCK_MINUTES} 分钟` : ''}（项目 ${project.projectCode}）`,
        riskFlag: '高风险',
      },
    }).catch(() => {});
    await notifyAdmins(this.prisma, this.notificationService, {
      type: 'security',
      title: '评标室口令连续错误',
      content: `专家 ${expert.expertName} 在项目 ${project.name} 口令校验失败（第 ${attempts} 次）${locked ? '，已触发锁定' : ''}，请核实是否本人操作`,
      link: '/bid',
    }).catch(() => {});
    if (locked) {
      throw new ConflictException({ error: `口令连续错误 ${ROOM_CODE_MAX_ATTEMPTS} 次，已锁定 ${ROOM_CODE_LOCK_MINUTES} 分钟，请联系主持人`, code: 'ROOM_CODE_LOCKED' });
    }
    throw new BadRequestException({ error: `评标室口令错误（${ROOM_CODE_MAX_ATTEMPTS - attempts} 次机会后将锁定）`, code: 'ROOM_CODE_INVALID' });
  }

  /** 候补专家门控——正式递补（expertRole 置'正选'）前不可参与评标活动。
   * 依据《招标投标法》第37条：评标委员会成员须正式进入委员会；候补专家仅在正选
   * 缺席时经递补程序（swapExpertRole）进入。回避确认/协议签署等核验准备不拦（对递补有利）。 */
  private assertRegularExpert(expert: { expertRole: string }, action = '参与评标'): void {
    if (expert.expertRole !== '正选') {
      throw new ForbiddenException({ error: `您是候补专家，正式递补前不可${action}`, code: 'SUBSTITUTE_EXPERT' });
    }
  }

  // 已婉拒专家禁入（2026-10-27 用户裁定：已拒绝专家不得再进入该项目评审——签到/评分/报告全链拦）。
  // 三条婉拒路径（RSVP/超时/admin 代婉拒）只写 invitationStatus 不腾席不动角色，此前所有写闸
  // 只查 expertRole → declined 正选可照常签到评分。pending 放行（英雄项目种子=正选 pending+已签到，
  // 历史流不破坏；候补 pending 同理）。WS 房间门控（bid.gateway）同口径既有先例。
  private assertInvitationActive(expert: { invitationStatus?: string | null }, action = '参与评标'): void {
    if (expert.invitationStatus === 'declined') {
      throw new ForbiddenException({ error: `您已拒绝该项目的评标邀请，不可${action}`, code: 'EXPERT_DECLINED' });
    }
  }


  async signIn(
    userId: string,
    projectId: string,
    env?: { ip: string; userAgent: string | null },
    photoAssetId?: string,
    occlusion?: 'passed' | 'unchecked',
  ) {
    // 启动闸（2026-10-21 收紧口径）：身份核验五项须待主持人启动评标——启动前签到会开评标窗口
    // （闸4 登录锁），把主持人端设备管理拖进启动前阶段；OPENING 一律拦（用户裁定，推翻决策 9 后半）
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project || project.stage !== 'EVALUATING') {
      throw new ForbiddenException({ error: '评标尚未启动，请等待主持人启动评标后进行身份核验', code: 'EVALUATION_NOT_STARTED' });
    }

    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    this.assertRegularExpert(expert, '签到');
    this.assertInvitationActive(expert, '签到');
    // 闸2（2026-09-20 spec §3）：跨项目评标窗口冲突——签到即开窗，同时段双活跃在此硬拦。
    // 窗口=签到起→本人确认报告止；同日不同时段合法（上午标确认报告后即可签下午标）。
    // 拒绝同时落监督日志+admin 告警（spec §3 四路之一）。
    // 冲突优先于模式/照片闸（原行为——错误体直接指向冲突项目，无需先过拍照）。
    // 此处为预检；权威检查在写入事务内（User 行锁，防并发双开窗 TOCTOU）。
    const rejectWindowConflict = async (wins: Awaited<ReturnType<typeof findOpenEvaluationWindows>>): Promise<never> => {
      await this.prisma.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '评标专家', target: expert.expertName,
          action: '跨项目评标窗口冲突拦截',
          result: `签到被拒——其在【${wins.map(w => w.project.name).join('、')}】评标未结束（未确认报告）`,
          riskFlag: '关注',
        },
      }).catch(() => {});
      await notifyAdmins(this.prisma, this.notificationService, {
        type: 'security',
        title: '专家跨项目评标冲突拦截',
        content: `专家 ${expert.expertName} 尝试签到本项目时被拦截——其在其他项目评标尚未结束（同时段双活跃违规）`,
        link: '/bid',
      }).catch(() => {});
      throw new ConflictException({
        error: `您在项目【${wins.map(w => w.project.name).join('、')}】的评标尚未结束（未确认评标报告），不可同时参与本项目评标`,
        code: 'EXPERT_WINDOW_CONFLICT',
      });
    };
    const preWindows = await findOpenEvaluationWindows(this.prisma, userId, projectId);
    if (preWindows.length > 0) await rejectWindowConflict(preWindows);



    // 模式闸（spec §4.3）：self 默认 / host 强化（需主持人核验登记）/ off 应急
    const mode = resolveIdentityVerifyMode();
    // R4 host 态：签到前另需主持人在 :3007 登记人证核验（spec §4.2，拍照之前拦截）
    if (mode === 'host' && !expert.identityVerified) {
      throw new ForbiddenException({ error: '请先完成主持人现场身份核验', code: 'IDENTITY_NOT_VERIFIED' });
    }
    // R3 必拍留档照：self/host 态无照片拒签；off 应急态豁免
    if (mode !== 'off' && !photoAssetId) {
      throw new BadRequestException({ error: '签到需拍摄留档照（人脸遮挡检测），应急模式除外', code: 'PHOTO_REQUIRED' });
    }

    // 拍照留痕：校验照片资产归属当前专家本人，防止冒用他人上传
    if (photoAssetId) {
      const asset = await this.prisma.fileAsset.findUnique({ where: { id: photoAssetId } });
      if (!asset || asset.category !== 'expert_signin_photo' || asset.uploaderId !== userId) {
        throw new BadRequestException({ error: '签到照片无效，请重新拍摄上传', code: 'INVALID_SIGNIN_PHOTO' });
      }
    }

    const signInMeta: Prisma.InputJsonValue = {
      method: mode === 'off' ? 'off_mode' : 'self_password_photo', // 核验方式（签字包/矩阵读端用）
      timestamp: new Date().toISOString(),
      ...(occlusion ? { occlusion } : {}), // 遮挡检测结论：passed | unchecked（缺失=off 态或旧客户端）
      ...(photoAssetId ? { photoAssetId } : {}),
      ...(env ? { ip: env.ip, userAgent: env.userAgent } : {}),
    };



    // 权威复查与签到写入并入同一事务，先取 User 行锁——同一专家的并发
    // 签到串行化，后到者在锁内必见先到者刚开的窗（预检与写入分离存在 TOCTOU 双开窗竞态）。
    // 位置在模式/照片/资产闸与 signInMeta 之后（闸门拒绝不空耗行锁，事务内引用均已声明）。
    let txWindows: Awaited<ReturnType<typeof findOpenEvaluationWindows>> = [];
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
      // I4（2026-09-24 全链审计）：swap 锁 BidExpert 行、signIn 锁 User 行——锁域不相交，
      // 夹缝中被互换降为候补仍会写入签到（候补+signedIn=永不闭窗）。锁内重读角色堵死。
      const fresh = await tx.bidExpert.findUnique({ where: { id: expert.id }, select: { expertRole: true, invitationStatus: true } });
      if (!fresh || fresh.expertRole !== '正选') {
        throw new ForbiddenException({ error: '您是候补专家，正式递补前不可签到', code: 'SUBSTITUTE_EXPERT' });
      }
      // 预检后夹缝婉拒（admin 代婉拒并发）：锁内重读兜底，拒绝写入签到（婉拒专家不得开评标窗口）
      if (fresh.invitationStatus === 'declined') {
        throw new ForbiddenException({ error: '您已拒绝该项目的评标邀请，不可签到', code: 'EXPERT_DECLINED' });
      }
      txWindows = await findOpenEvaluationWindows(tx, userId, projectId);
      if (txWindows.length > 0) return null;
      return tx.bidExpert.update({
        where: { id: expert.id },
        data: {
          signedIn: true,
          signInIp: env?.ip ?? null,
          signInMeta,
        },
      });
    });
    if (txWindows.length > 0) await rejectWindowConflict(txWindows);
    if (!updated) throw new ConflictException({ error: '签到失败，请重试', code: 'SIGNIN_FAILED' }); // 类型收窄兜底

    // 签到监督日志
    let signInResult = '签到成功';
    try {
      const stamp = createIntegrityStamp(userId, 'SIGN_IN', projectId);
      signInResult = `签到成功 [integrity: ${stamp.ts}|${stamp.sig.substring(0, 8)}]`;
    } catch { /* 签名失败不阻塞签到 */ }
    await this.prisma.bidSupervisionLog.create({
      data: { projectId, time: new Date(), role: '评标专家', target: expert.expertName,
        action: '身份签到', result: signInResult, riskFlag: '无' },
    }).catch(() => {});
    this.gateway?.notifyExpertPresence(expert.projectId, {
      expertId: expert.id, expertName: expert.expertName, milestone: 'signed_in', progressPercent: updated.progress ?? 0,
    });
    return updated;
  }

  async confirmAvoidance(userId: string, projectId: string, conflictedSupplierIds?: string[]) {
    // 启动闸（2026-10-21 收紧口径）：身份核验五项须待主持人启动评标——启动前签到会开评标窗口
    // （闸4 登录锁），把主持人端设备管理拖进启动前阶段；OPENING 一律拦（用户裁定，推翻决策 9 后半）
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project || project.stage !== 'EVALUATING') {
      throw new ForbiddenException({ error: '评标尚未启动，请等待主持人启动评标后进行身份核验', code: 'EVALUATION_NOT_STARTED' });
    }

    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });

    // 回避只认专家手动申报——系统不自动检测/合并冲突（原 /D4「自动检测合并且
    // 不可清除」设计废止）。依据：招标投标法第37条回避系专家主动申报义务，系统不得代为申报；
    // 名称归一化自动匹配误判时会强制误回避（不可撤销），侵害评审独立与供应商权益。
    // conflictedSupplierIds 自此全量为专家手动勾选；存量含自动合并项的历史数据保持原样（申报时点证据）。
    const existingConflicts = parseConflictedIds(expert.conflictedSupplierIds);
    // P3-20（2026-11-20 全链路审查）：回避名单须属本项目名册——跨项目/伪造 id 只过滤空串直接
    // 落库，会污染自身评分阻断集与监督日志名称解析（裸 id 查名会命中他项目同名行）。
    let resolvedConflicts = conflictedSupplierIds !== undefined
      ? conflictedSupplierIds.filter((id): id is string => !!id)
      : existingConflicts;
    // P3-20 过滤与名称解析合并为单查询：名册命中行即最终回避名单（id+名称同源）
    const rosterRows = resolvedConflicts.length > 0
      ? await this.prisma.bidSupplier.findMany({
          where: { projectId, id: { in: resolvedConflicts } },
          select: { id: true, supplierName: true },
        })
      : [];
    const rosterIdName = new Map(rosterRows.map(r => [r.id, r.supplierName]));
    resolvedConflicts = [...rosterIdName.keys()];

    const updated = await this.prisma.bidExpert.update({
      where: { id: expert.id },
      // 显式传入（含空数组）→ 整体替换（可清空）；未传入 → 保留既有（向后兼容）
      data: { avoidanceConfirmed: true, conflictedSupplierIds: resolvedConflicts as any },
    });
    // 回避确认监督日志
    const conflictNames = resolvedConflicts.length > 0
      ? [...rosterIdName.values()].join('、')
      : '无';
    await this.prisma.bidSupervisionLog.create({
      data: { projectId, time: new Date(), role: '评标专家', target: expert.expertName,
        action: '确认利益回避', result: `回避供应商：${conflictNames}`, riskFlag: resolvedConflicts.length > 0 ? '中' : '无' },
    }).catch(() => {});
    // N5（2026-11-20b 复核轮）/F4（递延收口）：回避后该供应商的有效评审人数复核——低于本项目
    // 法定下限（committee-composition 单源：水利 7/默认 5，小项目恰 3 合法例外）高风险留痕。
    // 不硬拦：回避是专家法定申报义务，硬拦会造「既不能回避也不能继续」死锁；处置权在主持端。
    // F4 降额精确化：有效人数=回避者之外的 confirmed 正选 − 其他已对该供应商申报回避者
    //（其评分已被聚合层排除，P3-15——口径与聚合一致）。
    try {
      if (resolvedConflicts.length > 0) {
        const pmi = project.projectManagementItemId
          ? await this.prisma.projectManagementItem.findUnique({ where: { id: project.projectManagementItemId }, select: { procurementCategory: true } })
          : null;
        const minSize = isWaterProject(pmi, project.name) ? MIN_COMMITTEE_WATER : MIN_COMMITTEE_DEFAULT;
        const peers = await this.prisma.bidExpert.findMany({
          where: { projectId, expertRole: '正选', invitationStatus: 'confirmed', id: { not: expert.id } },
          select: { id: true, conflictedSupplierIds: true },
        });
        const avoidingCount = (sid: string) =>
          peers.filter(p => parseConflictedIds(p.conflictedSupplierIds).includes(sid)).length;
        // 小项目例外按「组建时规模」判（原 confirmed 正选总数，含申报者）：原即 ≤3 的小项目
        // 委员会不告警；原本 ≥5 人降到 4/3 人属组成失守须告警（回避后余数恰 3 ≠ 小项目委员会）
        const originalPanel = peers.length + 1;
        for (const sid of resolvedConflicts) {
          const activePanel = peers.length - avoidingCount(sid);
          if (activePanel < minSize && originalPanel > MIN_COMMITTEE_SMALL) {
            await this.prisma.bidSupervisionLog.create({
              data: { projectId, time: new Date(), role: '系统', target: rosterIdName.get(sid) ?? sid,
                action: '有效评审人数提示',
                result: `专家 ${expert.expertName} 回避后，该供应商有效评标专家降为 ${activePanel} 人（低于本项目评标委员会 ${minSize} 人以上单数口径${minSize === MIN_COMMITTEE_WATER ? '（水利工程）' : ''}），请开评标管理端评估委员会组成`,
                riskFlag: '高' },
            }).catch(() => {});
          }
        }
      }
    } catch { /* 人数复核失败不阻断回避申报 */ }
    // P1-5（中断审查）：回避申报改变可评集合 → 本专家 progress 即时重算（分母收缩），
    // 否则分母含回避家、评不出即永远 <100 → 报告确认死锁（不再依赖下次提交触发）
    try {
      const { progress, totalScore } = await recomputeExpertProgress(this.prisma, expert.id, projectId, resolvedConflicts);
      await this.prisma.bidExpert.update({ where: { id: expert.id }, data: { progress, totalScore } });
      updated.progress = progress;
      (updated as any).totalScore = totalScore; // 列为 Prisma Decimal，行内镜像赋值走 any
    } catch { /* 重算失败不阻塞回避确认（confirmReport 有活体重算自愈兜底） */ }
    this.gateway?.notifyExpertPresence(expert.projectId, {
      expertId: expert.id, expertName: expert.expertName, milestone: 'avoidance_confirmed', progressPercent: updated.progress ?? 0,
    });
    return updated;
  }

  async confirmAiConsent(userId: string, projectId: string) {
    // 启动闸（2026-10-21 收紧口径）：身份核验五项须待主持人启动评标——启动前签到会开评标窗口
    // （闸4 登录锁），把主持人端设备管理拖进启动前阶段；OPENING 一律拦（用户裁定，推翻决策 9 后半）
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project || project.stage !== 'EVALUATING') {
      throw new ForbiddenException({ error: '评标尚未启动，请等待主持人启动评标后进行身份核验', code: 'EVALUATION_NOT_STARTED' });
    }

    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });

    // 幂等：重复确认只刷新时间戳，不报错（与签到/回避一致）
    const updated = await this.prisma.bidExpert.update({
      where: { id: expert.id },
      data: { aiConsentConfirmed: true, aiConsentAt: new Date() },
    });
    // AI 辅助评标声明监督日志
    await this.prisma.bidSupervisionLog.create({
      data: { projectId, time: new Date(), role: '评标专家', target: expert.expertName,
        action: '确认AI辅助评标声明', result: '已确认', riskFlag: '无' },
    }).catch(() => {});
    return updated;
  }

  /** 保密承诺/评标纪律签署 — 持久化到 BidExpert,刷新不丢,涉诉可取证 */
  async updateAgreements(userId: string, projectId: string, dto: import('./dto/update-agreements.dto').UpdateAgreementsDto) {
    // 启动闸（2026-10-21 收紧口径）：保密承诺/评标纪律签署属身份核验族，须待启动评标（原无阶段门）
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project || project.stage !== 'EVALUATING') {
      throw new ForbiddenException({ error: '评标尚未启动，请等待主持人启动评标后进行身份核验', code: 'EVALUATION_NOT_STARTED' });
    }
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });

    const data: Record<string, unknown> = {};
    if (dto.confidentialityAgreed !== undefined) {
      data.confidentialityAgreed = dto.confidentialityAgreed;
      data.confidentialityAgreedAt = dto.confidentialityAgreed ? new Date() : null;
    }
    if (dto.disciplineAgreed !== undefined) {
      data.disciplineAgreed = dto.disciplineAgreed;
      data.disciplineAgreedAt = dto.disciplineAgreed ? new Date() : null;
    }
    const result = await this.prisma.bidExpert.update({ where: { id: expert.id }, data });
    // 协议签署监督日志
    const agreedItems: string[] = [];
    if (dto.confidentialityAgreed) agreedItems.push('保密承诺');
    if (dto.disciplineAgreed) agreedItems.push('评标纪律');
    if (agreedItems.length > 0) {
      await this.prisma.bidSupervisionLog.create({
        data: { projectId, time: new Date(), role: '评标专家', target: expert.expertName,
          action: '签署协议', result: `已签署：${agreedItems.join('、')}`, riskFlag: '无' },
      }).catch(() => {});
    }
    return result;
  }

  /* 标书解密获取 */

  async getDecryptedDocuments(userId: string, projectId: string, supplierId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    // 启动闸（2026-10-21）：解密标书须待主持人启动评标——旧 {OPENING, EVALUATING} 口径早于
    // 启动评标正式闸门（分工 v3），放行了启动前获取；ABORTED 放行镜像口令闸阶段集（P2-6 回看）
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project) throw new ForbiddenException({ error: '项目不在可获取文件阶段', code: 'PROJECT_NOT_ACTIVE' });
    assertEvaluationStage(project.stage);

    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    const bidDocLabel = bidDocumentLabel(project.procurementMethod);
    this.assertRegularExpert(expert, `获取${bidDocLabel}`);
    if (!expert.signedIn || !expert.avoidanceConfirmed || !expert.aiConsentConfirmed || !expert.confidentialityAgreed || !expert.disciplineAgreed) {
      // 审计：专家核验未完成即尝试访问（人话缺失清单替代 signedIn=true 调试串）
      this.prisma.bidSupervisionLog.create({
        data: { projectId, time: new Date(), role: '评标专家', target: expert.expertName,
          action: `尝试查看${bidDocLabel}（被拒：核验未完成）`, result: `核验未完成：${verificationMissingList(expert)}`, riskFlag: '无' },
      }).catch(() => {});
      throw new ForbiddenException({ error: '请先完成身份核验、回避确认、AI 辅助评标声明、保密承诺与评标纪律确认', code: 'VERIFICATION_REQUIRED' });
    }

    // 回避名单检查：与 downloadBidDocument / getAssistData 保持一致，避免向冲突专家泄露投标文件元数据
    const conflictedIds = parseConflictedIds(expert.conflictedSupplierIds);
    if (conflictedIds.includes(supplierId)) {
      // 审计：回避冲突访问
      this.prisma.bidSupervisionLog.create({
        data: { projectId, time: new Date(), role: '评标专家', target: expert.expertName,
          action: `尝试查看${bidDocLabel}（被拒：回避冲突）`, result: `supplierId=${supplierId}`, riskFlag: '中风险' },
      }).catch(() => {});
      throw new ForbiddenException({ error: '该供应商在您的回避名单中', code: 'CONFLICTED_SUPPLIER' });
    }

    const supplier = await this.prisma.bidSupplier.findFirst({
      where: { id: supplierId, projectId },
    });
    if (!supplier) throw new NotFoundException({ error: '供应商不存在', code: 'SUPPLIER_NOT_FOUND' });

    // 读取供应商真实提交的投标文件；未解密成功时不暴露下载地址与指纹
    const canView = supplier.decryptStatus === 'SUCCESS';
    const submission = supplier.supplierId
      ? await this.prisma.supplierBidSubmission.findUnique({
          where: { supplierId_projectId: { supplierId: supplier.supplierId, projectId } },
        })
      : null;

    // §5.4a 新轨分派：双信封（dual-v2/v3，阶段2 Task13 读端统一分派）且已写 decryptedAssets 时，
    // 文件列表取明文归属链（旧轨不变——下载 URL 必须指向 bid_decrypted 明文资产，而非 C_outer）。
    // decryptedAssets 缺失（供应商未完成解密上传）→ 回退旧轨三列形状，status 加密中。
    const dualRoleLabels: Record<string, string> = {
      technical: '技术方案', business: '商务文件', coverLetter: '投标函',
    };
    const decryptedRefs: Array<[string, string]> = [];
    if (submission && resolveEnvelopeVersion(submission) !== 'legacy' && submission.decryptedAssets) {
      for (const [role, id] of Object.entries(submission.decryptedAssets as Record<string, unknown>)) {
        if (dualRoleLabels[role] && id) decryptedRefs.push([dualRoleLabels[role], String(id)]);
      }
    }
    const assetRefs: Array<[string, string | undefined | null]> = decryptedRefs.length > 0
      ? decryptedRefs
      : [
          ['技术方案', submission?.technicalFileAssetId],
          ['商务文件', submission?.businessFileAssetId],
          ['投标函', submission?.coverLetterAssetId],
        ];
    const assetIds = assetRefs.map(([, id]) => id).filter((id): id is string => !!id);
    const assets = assetIds.length
      ? await this.prisma.fileAsset.findMany({ where: { id: { in: assetIds } } })
      : [];
    const assetMap = new Map(assets.map(a => [a.id, a]));

    const documents = assetRefs
      .filter(([, id]) => id)
      .map(([label, id]) => {
        const asset = assetMap.get(id!);
        return {
          name: label,
          originalName: asset?.originalName ?? label,
          type: asset?.mimeType ?? 'unknown',
          size: asset?.size ?? 0,
          status: canView ? '已解密' : '加密中',
          downloadUrl: canView && asset ? `/api/expert/projects/${projectId}/suppliers/${supplierId}/documents/${asset.id}/download` : undefined,
          sha256: canView ? asset?.sha256 : undefined,
        };
      });

    await this.prisma.auditLog.create({
      data: {
        userId,
        action: 'EXPERT_VIEW_DOCUMENTS_SUMMARY',
        resourceType: `BidSupplier:${supplierId}`,
        details: { projectId },
      },
    }).catch(() => {});

    return {
      supplier: { id: supplier.id, name: supplier.supplierName, decryptStatus: supplier.decryptStatus },
      documents,
      canView,
    };
  }

  /* 招标文件预览（专家独立核对原文） */

  /** 门控：评标已启动（assertEvaluationStage，2026-10-21 收紧——招标原文/谈判文件亦关，推翻决策 9 前半）
   *  + 调用者是该项目已签到 + 回避确认的专家。覆盖招标文件元信息/下载、谈判文件下载、投标文件解密下载。 */
  private async assertExpertActiveForProject(userId: string, projectId: string, actionLabel = '查阅文件') {
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project) throw new ForbiddenException({ error: '项目不在可获取文件阶段', code: 'PROJECT_NOT_ACTIVE' });
    assertEvaluationStage(project.stage);
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    this.assertRegularExpert(expert, actionLabel);
    if (!expert.signedIn || !expert.avoidanceConfirmed || !expert.aiConsentConfirmed || !expert.confidentialityAgreed || !expert.disciplineAgreed) {
      throw new ForbiddenException({ error: '请先完成身份核验、回避确认、AI 辅助评标声明、保密承诺与评标纪律确认', code: 'VERIFICATION_REQUIRED' });
    }
    return { expert, project };
  }

  /** 招标文件元信息（供前端「招标文件」卡片展示），无则 null。谈判项目回退 Redis 配置轨。 */
  async getTenderDocument(userId: string, projectId: string) {
    await this.assertExpertActiveForProject(userId, projectId);
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId }, select: { projectCode: true },
    });
    return this.resolveTenderDocumentMeta(projectId, project?.projectCode ?? '');
  }

  /** 招标文件查找：优先本项目 PUBLISHED 公告名下最新一份——同一 bidProject 名下会因公告重发
   *  挂多份 BidDocument（2026-10-20 实录 DMGY-XB-2026100901 名下 4 份、3 份挂 OFFLINE 历史公告），
   *  无序 findFirst 会捞走旧版文件；其次 bidProjectId 直连最新（公告已下架但评标仍需核对原文），
   *  最后回退公告链（relatedProjectCode）——避免编码空间撞号误读他方文件。 */
  private async findTenderDoc(projectId: string, projectCode: string) {
    const doc = await this.prisma.bidDocument.findFirst({
      where: { bidProjectId: projectId, announcement: { status: 'PUBLISHED' } },
      orderBy: { createdAt: 'desc' },
      include: { fileAsset: true },
    });
    if (doc) return doc;
    const anyDoc = await this.prisma.bidDocument.findFirst({
      where: { bidProjectId: projectId },
      orderBy: { createdAt: 'desc' },
      include: { fileAsset: true },
    });
    if (anyDoc) return anyDoc;
    return this.prisma.bidDocument.findFirst({
      where: { announcement: { relatedProjectCode: projectCode } },
      orderBy: { createdAt: 'desc' },
      include: { fileAsset: true },
    });
  }

  /** 把 BidDocument 行塑形为前端「招标文件」卡片所需的元信息；doc 为空返回 null。 */
  private buildTenderDocumentMeta(
    doc: { title: string; fileAsset: { originalName: string; size: number } } | null,
    projectId: string,
  ) {
    if (!doc) return null;
    return {
      title: doc.title,
      fileName: doc.fileAsset.originalName,
      fileSize: doc.fileAsset.size,
      downloadUrl: `/api/expert/projects/${projectId}/tender-document/download`,
    };
  }

  /** 谈判采购文件轨（2026-10-20，镜像供应商端修复 14f55c5f；2026-11-12 流程互换后
   *  归因更新）：谈判项目的采购文件不进 BidDocument（发公告后文件交付机制未变），
   *  经 Redis negotiation-config 交付——refFileKeys 主轨=PMI 阶段附件（本地 uploads/ 磁盘），
   *  attachFileIds/refFileKeys 兜底=FileAsset。公告轨 miss 时回退此轨，否则专家端
   *  「招标文件」卡恒空（SWHI-TP-2026102003 实录）。
   *  注意：不加供应商获取窗口闸——窗口面向供应商获取期，评标阶段（OPENING/EVALUATING）
   *  专家核对原文是法定评标需要，勿照搬 supplier-portal 的 assertNegotiationAccess。 */
  private async findNegotiationTenderMeta(projectId: string) {
    if (!this.redis) return null;
    let cfg: { refFileKeys?: string[]; attachFileIds?: string[] } | null = null;
    try {
      const raw = await this.redis.get(`negotiation-config:${projectId}`);
      if (raw) cfg = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!cfg) return null;

    const keys: string[] = cfg.refFileKeys || [];
    const ids: string[] = cfg.attachFileIds || [];
    if (keys.length === 0 && ids.length === 0) return null;
    const [attachments, byKey, byId] = await Promise.all([
      keys.length > 0
        ? this.prisma.attachment.findMany({ where: { objectKey: { in: keys } }, select: { id: true, fileName: true, fileSize: true, mimeType: true } })
        : Promise.resolve([]),
      keys.length > 0
        ? this.prisma.fileAsset.findMany({ where: { key: { in: keys } }, select: { id: true, originalName: true, size: true, mimeType: true } })
        : Promise.resolve([]),
      ids.length > 0
        ? this.prisma.fileAsset.findMany({ where: { id: { in: ids } }, select: { id: true, originalName: true, size: true, mimeType: true } })
        : Promise.resolve([]),
    ]);
    const files = [
      ...attachments.map(f => ({
        id: f.id, name: f.fileName, size: f.fileSize ?? 0, mimeType: f.mimeType ?? null,
        downloadUrl: `/api/expert/projects/${projectId}/negotiation-files/${f.id}/download`,
      })),
      ...[...byKey, ...byId]
        .filter((f, i, arr) => arr.findIndex(x => x.id === f.id) === i)
        .map(f => ({
          id: f.id, name: f.originalName, size: f.size, mimeType: f.mimeType ?? null,
          downloadUrl: `/api/expert/projects/${projectId}/negotiation-files/${f.id}/download`,
        })),
    ];
    if (files.length === 0) return null;
    return {
      title: '谈判采购文件',
      fileName: files[0].name,
      fileSize: files[0].size,
      downloadUrl: files[0].downloadUrl,
      source: 'negotiation' as const,
      files,
    };
  }

  /** 招标/采购文件元信息解析：BidDocument 公告轨优先，miss 回退谈判配置轨。 */
  private async resolveTenderDocumentMeta(projectId: string, projectCode: string) {
    const doc = await this.findTenderDoc(projectId, projectCode);
    return this.buildTenderDocumentMeta(doc, projectId) ?? await this.findNegotiationTenderMeta(projectId);
  }

  /** 解密下载招标文件明文 PDF，并写一条访问审计日志（不递增 downloadCount）。 */
  async downloadTenderDocument(userId: string, projectId: string): Promise<{ buffer: Buffer; fileName: string; mimeType: string }> {
    const { expert, project: activeProject } = await this.assertExpertActiveForProject(userId, projectId);
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { projectCode: true, procurementMethod: true } });
    const tenderDoc = tenderDocumentLabel(project?.procurementMethod ?? activeProject.procurementMethod);
    const doc = await this.findTenderDoc(projectId, project?.projectCode ?? '');
    if (!doc?.fileAsset) throw new NotFoundException({ error: `${tenderDoc}不存在`, code: 'NOT_FOUND' });

    // 与 BidDocumentService.downloadForSupplier 同款：全量 buffer 解密，兼容未被包裹的旧 key
    const objStream = await minioClient.getObject(MINIO_BUCKET, doc.fileAsset.key);
    const ciphertext = await streamToBuffer(objStream);
    const rawKey = isWrappedKey(doc.decryptKey)
      ? unwrapKey(doc.decryptKey, process.env.KMS_SECRET!)
      : doc.decryptKey;
    const plaintext = decryptBuffer(ciphertext, rawKey);

    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId,
        time: new Date(),
        role: '评标专家',
        target: expert.expertName,
        action: `访问${tenderDoc}`,
        result: doc.fileAsset.originalName,
        riskFlag: '无',
      },
    });

    return this.finalizeTenderDocPreview(plaintext, doc.fileAsset.originalName, 'application/pdf');
  }

  /** 谈判采购文件逐个下载（专家端，2026-10-20）：与清单端点同源解析（Attachment 主轨 +
   *  FileAsset 兼容轨），fileId 须命中本项目配置引用集，防跨项目附件越权读取
   *  （与供应商端 downloadNegotiationFile 同款 FILE_NOT_IN_CONFIG 闸）。
   *  闸门 = 评标室口令 + 专家身份核验（OPENING/EVALUATING + 签到/回避五项）；
   *  不加供应商获取窗口闸（评标阶段核对原文是法定需要，见 findNegotiationTenderMeta 注）。 */
  async downloadNegotiationFile(
    userId: string,
    projectId: string,
    fileId: string,
  ): Promise<{ buffer: Buffer; fileName: string; mimeType: string }> {
    await this.assertRoomUnlocked(projectId, userId);
    const { expert } = await this.assertExpertActiveForProject(userId, projectId);

    const raw = await this.redis?.get(`negotiation-config:${projectId}`).catch(() => null);
    const cfg = raw ? (JSON.parse(raw) as { refFileKeys?: string[]; attachFileIds?: string[] }) : null;
    if (!cfg) throw new NotFoundException({ error: '该项目暂无谈判配置', code: 'NOT_FOUND' });
    const keys: string[] = cfg.refFileKeys || [];
    const ids: string[] = cfg.attachFileIds || [];

    // 主轨：PMI 阶段附件（本地 uploads/ 磁盘）——objectKey 须命中引用集
    const attachment = await this.prisma.attachment.findUnique({
      where: { id: fileId },
      select: { fileName: true, objectKey: true, mimeType: true },
    });
    if (attachment) {
      if (!keys.includes(attachment.objectKey)) {
        throw new ForbiddenException({ error: '该文件不在本项目的采购文件清单内', code: 'FILE_NOT_IN_CONFIG' });
      }
      // 双轨（终审 I3）：本地 miss 回退 MinIO 副本——FileAsset 兼容轨只兜「行缺失」不兜「文件缺失」，
      // 此前容器重建后专家端同一文件裸 ENOENT 500 而供应商端已可经副本恢复
      const buffer = await readAttachmentBuffer(attachment.objectKey);
      if (!buffer) {
        throw new NotFoundException({
          error: '附件文件缺失（本地与对象存储均未找到）',
          code: 'ATTACHMENT_FILE_MISSING',
        });
      }
      return this.finishNegotiationDownload(buffer, attachment.fileName, attachment.mimeType, expert, projectId);
    }

    // 兼容轨：FileAsset（MinIO）——id ∈ attachFileIds 或 key ∈ refFileKeys
    // sealedPath/sealedKey 资产按 /upload streamFile 同口径解封（general 类目受
    // UPLOAD_SERVER_SEAL 密封，裸读 key 会吐密文）
    const asset = await this.prisma.fileAsset.findUnique({
      where: { id: fileId },
      select: { key: true, sealedPath: true, sealedKey: true, clientEncrypted: true, originalName: true, mimeType: true },
    });
    if (asset) {
      if (!ids.includes(fileId) && !keys.includes(asset.key)) {
        throw new ForbiddenException({ error: '该文件不在本项目的采购文件清单内', code: 'FILE_NOT_IN_CONFIG' });
      }
      let buffer = await streamToBuffer(await minioClient.getObject(MINIO_BUCKET, asset.sealedPath || asset.key));
      if (asset.sealedKey && !asset.clientEncrypted) {
        const rawKey = isWrappedKey(asset.sealedKey)
          ? unwrapKey(asset.sealedKey, process.env.KMS_SECRET!)
          : asset.sealedKey;
        buffer = decryptBuffer(buffer, rawKey);
      }
      return this.finishNegotiationDownload(buffer, asset.originalName, asset.mimeType, expert, projectId);
    }

    throw new NotFoundException({ error: '谈判采购文件不存在', code: 'NOT_FOUND' });
  }

  /** 谈判文件下载收尾：监督日志留痕 + docx/doc 统一转 PDF（预览口径与 downloadTenderDocument 一致）。 */
  private async finishNegotiationDownload(
    buffer: Buffer,
    fileName: string,
    mimeType: string | null,
    expert: { expertName: string },
    projectId: string,
  ): Promise<{ buffer: Buffer; fileName: string; mimeType: string }> {
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId,
        time: new Date(),
        role: '评标专家',
        target: expert.expertName,
        action: '访问谈判采购文件',
        result: fileName,
        riskFlag: '无',
      },
    });
    return this.finalizeTenderDocPreview(buffer, fileName, mimeType || 'application/octet-stream');
  }

  /** 采购/招标文件预览收口（bug#169 诚实 MIME）：docx/doc 转 PDF 成功 → .pdf 名 + application/pdf；
   *  转换失败（LibreOffice 不可用/未产出）→ 原名 + 真实 Word mime——inline 下浏览器自然转下载，
   *  专家仍能拿到原文，且响应不再说谎；此前 docx 字节贴 application/pdf 标签回发，Chrome 原生
   *  查看器只能报「未能加载PDF文档。」无从排障（生产缺 LibreOffice 时必现）。
   *  非 Word 文件 → 原名 + fallbackMime（公告轨 application/pdf；谈判轨存量 mimeType||octet-stream——均维持原行为）。 */
  private async finalizeTenderDocPreview(
    plaintext: Buffer,
    originalName: string,
    fallbackMime: string,
  ): Promise<{ buffer: Buffer; fileName: string; mimeType: string }> {
    const isWord = this.pdfFileName(originalName) !== originalName;
    const converted = await this.maybeConvertDocxToPdf(plaintext, originalName);
    return {
      buffer: converted ?? plaintext,
      fileName: converted ? this.pdfFileName(originalName) : originalName,
      mimeType: converted ? 'application/pdf' : isWord ? wordMimeFor(originalName) : fallbackMime,
    };
  }

  /** 如果 plaintext 是 .docx/.doc，则转成 PDF，返回转换产物字节；
   *  未转换（非 Word 文件 / LibreOffice 失败 / 未产出 pdf / 并发已满）返回 null——调用方（finalizeTenderDocPreview）
   *  据此诚实降级为原名+真实 Word mime，勿再以 PDF 标签回发 Word 字节（bug#169）。
   *  2026-11-25 审查：改为复用共享的异步转换（common/office-to-pdf.util）。此前这里是一份同步的
   *  execFileSync 副本——专家打开一个大 Word，整个 API（各门户的心跳、WS、上传）跟着卡住最长 60 秒；
   *  且不在并发闸与独立配置目录的覆盖内。文件名不进命令行与落盘路径的保证由共享转换提供。 */
  private async maybeConvertDocxToPdf(plaintext: Buffer, originalName: string): Promise<Buffer | null> {
    const mime = /\.docx$/i.test(originalName)
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : /\.doc$/i.test(originalName)
        ? 'application/msword'
        : null;
    if (!mime) return null;
    const converted = await convertOfficeToPdf(plaintext, mime, originalName);
    return converted?.buffer ?? null;
  }

  /** 把 .docx/.doc 文件名的扩展名替换为 .pdf；非 Word 文件保留原名。 */
  private pdfFileName(originalName: string): string {
    if (/\.docx?$/i.test(originalName)) {
      return originalName.replace(/\.docx?$/i, '.pdf');
    }
    return originalName;
  }

  /* 投标文件解密下载（专家预览投标人 PDF） */

  /** 公共门控与归属解析：口令闸 → 活跃专家+启动闸 → 回避名单 → 供应商与投递归属 → fileId→which 校验 */
  private async resolveBidDocumentAccess(
    userId: string,
    projectId: string,
    supplierId: string,
    fileId: string,
  ) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    const { expert, project } = await this.assertExpertActiveForProject(userId, projectId); // 含启动闸（2026-10-21 收紧口径）
    const bidDocLabel = bidDocumentLabel(project.procurementMethod);

    // 回避名单检查：与 getAssistData/resolveReviewContext 一致
    const conflictedIds = parseConflictedIds(expert.conflictedSupplierIds);
    if (conflictedIds.includes(supplierId)) {
      throw new ForbiddenException({ error: '该供应商在您的回避名单中', code: 'CONFLICTED_SUPPLIER' });
    }

    // 确认 supplier 属于该项目，并拿到 supplierId（系统账户）查 submission
    const supplier = await this.prisma.bidSupplier.findFirst({
      where: { id: supplierId, projectId },
    });
    if (!supplier) throw new NotFoundException({ error: '供应商不存在', code: 'SUPPLIER_NOT_FOUND' });
    if (!supplier.supplierId) {
      throw new NotFoundException({ error: '供应商未关联账户', code: 'NOT_FOUND' });
    }

    const submission = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId: supplier.supplierId, projectId } },
    });
    if (!submission) throw new NotFoundException({ error: `${bidDocLabel}不存在`, code: 'NOT_FOUND' });

    // fileId → which 映射（防越权：fileId 必须是三选一且归属本 supplier）
    let which: BidderFileType | null = null;
    let dualPlain = false; // §5.4a 新轨：fileId 是 decryptedAssets 明文资产 → 跳过旧轨 AES/KMS 通道
    if (submission.technicalFileAssetId === fileId) which = 'technical';
    else if (submission.businessFileAssetId === fileId) which = 'business';
    else if (submission.coverLetterAssetId === fileId) which = 'coverLetter';
    else if (resolveEnvelopeVersion(submission) !== 'legacy' && submission.decryptedAssets) {
      for (const [role, id] of Object.entries(submission.decryptedAssets as Record<string, unknown>)) {
        if (id === fileId && (role === 'technical' || role === 'business' || role === 'coverLetter')) {
          which = role;
          dualPlain = true;
          break;
        }
      }
    }
    if (!which) {
      throw new NotFoundException({ error: '文件不属于该供应商', code: 'NOT_FOUND' });
    }

    const asset = await this.prisma.fileAsset.findUnique({ where: { id: fileId } });
    const fileName = asset?.originalName ?? `${which}.pdf`;
    return { expert, supplier, which, dualPlain, asset, fileName };
  }

  /** ⑧ 10 分钟阅卷会话去重日志双写 */
  private async recordBidDocumentView(
    userId: string,
    projectId: string,
    supplierId: string,
    fileId: string,
    which: BidderFileType,
    expertName: string,
    supplierName: string,
    fileName: string,
  ): Promise<void> {
    const recentView = await this.prisma.auditLog.findFirst({
      where: {
        userId,
        action: 'EXPERT_VIEW_DOCUMENT',
        resourceId: fileId,
        createdAt: { gte: new Date(Date.now() - 10 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (recentView) return;

    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId,
        time: new Date(),
        role: '评审专家',
        target: expertName,
        action: `访问投标文件（${supplierName}）`,
        result: fileName,
        riskFlag: '无',
      },
    });

    await this.prisma.auditLog.create({
      data: {
        userId,
        action: 'EXPERT_VIEW_DOCUMENT',
        resourceType: `BidSupplier:${supplierId}:${which}`,
        resourceId: fileId,
        details: { projectId, supplierName, fileName },
      },
    }).catch(() => {});
  }

  /**
   * 专家端标书流式预览（P0-2d）：
   * - dual-v2/v3 明文资产（dualPlain=true）：直接透传 MinIO Readable 流，9 名专家并发预览 200MB 标书零整文件内存缓冲；
   * - 旧轨（dualPlain=false）：委托 plaintextFetcher 解密后包装为 Readable 流。
   * 对象先打开确认可读再写监督/审计日志；若写日志失败则销毁已开流防止 MinIO 连接泄漏。
   */
  async openBidDocumentStream(
    userId: string,
    projectId: string,
    supplierId: string,
    fileId: string,
  ): Promise<{ stream: Readable; size?: number; fileName: string; mimeType: string }> {
    const { expert, supplier, which, dualPlain, asset, fileName } =
      await this.resolveBidDocumentAccess(userId, projectId, supplierId, fileId);

    let stream: Readable;
    let size: number | undefined;
    if (dualPlain) {
      if (!asset) throw new NotFoundException({ error: '投标文件不存在', code: 'NOT_FOUND' });
      stream = (await minioClient.getObject(MINIO_BUCKET, asset.key)) as Readable;
      size = typeof asset.size === 'number' && asset.size > 0 ? asset.size : undefined;
    } else {
      const fetched = await this.plaintextFetcher.fetchBidderPlaintext(supplierId, which);
      if (!fetched) throw new NotFoundException({ error: '投标文件不存在', code: 'NOT_FOUND' });
      stream = Readable.from([fetched.buffer]);
      size = fetched.buffer.length;
    }

    // Important #5：recordBidDocumentView 涉及多次 DB 查询，期间暂挂 error 监听防止对象流早退触发 uncaughtException
    let earlyStreamErr: Error | null = null;
    const onEarlyError = (err: unknown) => {
      earlyStreamErr = err instanceof Error ? err : new Error(String(err));
    };
    if (typeof stream.on === 'function') stream.on('error', onEarlyError);
    try {
      await this.recordBidDocumentView(
        userId,
        projectId,
        supplierId,
        fileId,
        which,
        expert.expertName,
        supplier.supplierName,
        fileName,
      );
    } catch (err) {
      if (typeof stream.off === 'function') stream.off('error', onEarlyError);
      if (typeof stream.destroy === 'function') stream.destroy();
      throw err;
    }
    if (typeof stream.off === 'function') stream.off('error', onEarlyError);
    if (earlyStreamErr) {
      if (typeof stream.destroy === 'function') stream.destroy();
      throw earlyStreamErr;
    }

    return { stream, size, fileName, mimeType: 'application/pdf' };
  }

  /** 门控同 getDecryptedDocuments/resolveReviewContext：保留整 Buffer 接口兼容内部调用与既有单测。 */
  async downloadBidDocument(
    userId: string,
    projectId: string,
    supplierId: string,
    fileId: string,
  ): Promise<{ buffer: Buffer; fileName: string; mimeType: string }> {
    const { expert, supplier, which, dualPlain, asset, fileName } =
      await this.resolveBidDocumentAccess(userId, projectId, supplierId, fileId);

    let buffer: Buffer;
    if (dualPlain) {
      if (!asset) throw new NotFoundException({ error: '投标文件不存在', code: 'NOT_FOUND' });
      buffer = await streamToBuffer(await minioClient.getObject(MINIO_BUCKET, asset.key));
    } else {
      const fetched = await this.plaintextFetcher.fetchBidderPlaintext(supplierId, which);
      if (!fetched) throw new NotFoundException({ error: '投标文件不存在', code: 'NOT_FOUND' });
      buffer = fetched.buffer;
    }

    await this.recordBidDocumentView(
      userId,
      projectId,
      supplierId,
      fileId,
      which,
      expert.expertName,
      supplier.supplierName,
      fileName,
    );

    return { buffer, fileName, mimeType: 'application/pdf' };
  }

  /* 招标条款标注（本人 CRUD） */

  /** 门控：评标已启动（EVALUATING/ABORTED，2026-10-21 启动闸）+ 本项目已签到/回避确认的专家 + 非回避名单供应商 + 投标人 AI 分析已 COMPLETED。
   *  任一不满足即抛 403/404。返回解析后的 expert 与 bidderResult 供 upsert/list 复用。 */
  private async resolveReviewContext(userId: string, projectId: string, supplierId: string) {
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project) throw new ForbiddenException({ error: '项目不在可操作阶段', code: 'PROJECT_NOT_ACTIVE' });
    assertEvaluationStage(project.stage); // 启动闸（2026-10-21）：条款标注属评标工作流
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    this.assertRegularExpert(expert, '标注条款');
    // 回避名单检查先于签到/回避确认检查：回避名单本身即最终阻断信号，避免泄露后续状态细节
    const conflictedIds = parseConflictedIds(expert.conflictedSupplierIds);
    if (conflictedIds.includes(supplierId)) {
      throw new ForbiddenException({ error: '该供应商在您的回避名单中', code: 'CONFLICTED_SUPPLIER' });
    }
    if (!expert.signedIn || !expert.avoidanceConfirmed || !expert.aiConsentConfirmed || !expert.confidentialityAgreed || !expert.disciplineAgreed) {
      throw new ForbiddenException({ error: '请先完成身份核验、回避确认、AI 辅助评标声明、保密承诺与评标纪律确认', code: 'VERIFICATION_REQUIRED' });
    }
    const bidderResult = await this.prisma.aiBidderResult.findFirst({
      where: { bidSupplierId: supplierId, status: 'COMPLETED' },
      // 同一供应商可能存在多条 COMPLETED（历史重跑残留）：读标注/写标注/读辅助数据三处必须
      // 取同一条（最新），否则会出现「标注写入 A 行、读取 B 行」的串行丢失。与 getAssistData 保持一致。
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (!bidderResult) throw new NotFoundException({ error: '该供应商 AI 分析尚未完成', code: 'NOT_FOUND' });
    return { expert, bidderResult };
  }

  /** Upsert 本人针对某招标条款的标注。复合唯一键 projectId+bidderResultId+expertId+requirementId 保证幂等。 */
  async upsertRequirementReview(userId: string, projectId: string, supplierId: string, dto: UpsertRequirementReviewDto) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    const { expert, bidderResult } = await this.resolveReviewContext(userId, projectId, supplierId);
    // 报告确认锁（2026-10-19）：条款标注=个人评审工件（条款对比视图/留痕链证据），
    // 与评分/核对同口径——报告确认后不得再写，否则「已确认报告」不再覆盖当前标注集。
    if (expert.reportConfirmed) {
      throw new BadRequestException({ error: '评标报告已确认，评分已锁定', code: 'SCORE_LOCKED' });
    }
    return this.prisma.bidRequirementReview.upsert({
      where: {
        projectId_bidderResultId_expertId_requirementId: {
          projectId, bidderResultId: bidderResult.id, expertId: expert.id, requirementId: dto.requirementId,
        },
      },
      create: {
        projectId, bidderResultId: bidderResult.id, expertId: expert.id,
        requirementId: dto.requirementId, category: dto.category, verdict: dto.verdict, note: dto.note,
      },
      update: { verdict: dto.verdict, note: dto.note },
    });
  }

  /** 列出本人针对该投标人的全部条款标注（reviews 本人-only）。 */
  async listRequirementReviews(userId: string, projectId: string, supplierId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    const { expert, bidderResult } = await this.resolveReviewContext(userId, projectId, supplierId);
    return this.prisma.bidRequirementReview.findMany({
      where: { bidderResultId: bidderResult.id, expertId: expert.id },
    });
  }

  /* 辅助评标（AI引擎驱动） */

  async getAssistData(userId: string, projectId: string, supplierId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    // 启动闸（2026-10-21）：AI 辅助评标数据须待启动评标——旧 {OPENING, EVALUATING} 口径放行了启动前访问
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project) throw new ForbiddenException({ error: '项目不在可获取辅助数据阶段', code: 'PROJECT_NOT_ACTIVE' });
    assertEvaluationStage(project.stage);

    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    this.assertRegularExpert(expert, '查看 AI 辅助数据');

    // 身份核验/回避/AI声明门控——未完成前置步骤不可读 AI 分析（服务端强制，前端门控不可绕过）
    if (!expert.signedIn || !expert.avoidanceConfirmed || !expert.aiConsentConfirmed || !expert.confidentialityAgreed || !expert.disciplineAgreed) {
      throw new ForbiddenException({ error: '请先完成身份核验、回避确认、AI 辅助评标声明、保密承诺与评标纪律确认', code: 'VERIFICATION_REQUIRED' });
    }

    // 15.4: 专家回避屏蔽 — 回避名单中的供应商不可查看 AI 分析
    const conflictedIds = parseConflictedIds(expert.conflictedSupplierIds);
    if (conflictedIds.includes(supplierId)) {
      throw new ForbiddenException({ error: '该供应商在您的回避名单中', code: 'CONFLICTED_SUPPLIER' });
    }

    // C3+M11: 多轮报价项目——从 BidOpeningRecord 注入最终轮报价供专家参考
    let finalQuotePrice: string | null = null;
    if (project.roundMode) {
      const [openingRec, unitMap] = await Promise.all([
        this.prisma.bidOpeningRecord.findFirst({
          where: { projectId, bidSupplierId: supplierId },
          select: { amount: true, amountUnit: true },
        }),
        // 唱标金额单位：单位戳优先，回退轨道推导——裸数字会被专家/LLM 读成元
        resolveOpeningAmountUnitMap(this.prisma, projectId),
      ]);
      const unit = openingRec?.amountUnit ?? (unitMap.get(supplierId) ?? null);
      finalQuotePrice = openingRec?.amount
        ? formatAmountWithUnit(openingRec.amount, unit) || null
        : null;
    }

    // 4.5: 优先读 AiBidderResult（per-item LLM 结果），降级用规则引擎
    const bidderResult = await this.prisma.aiBidderResult.findFirst({
      where: { bidSupplierId: supplierId, status: 'COMPLETED' },
      // 多条 COMPLETED 时取最新——与 resolveReviewContext 的 findFirst 排序保持一致（读写同源）
      orderBy: { createdAt: 'desc' },
      include: {
        concordance: true,
        bidSupplier: { select: { supplierName: true } },
      },
    });
    if (bidderResult) {
      const task = await this.prisma.aiBidAnalysisTask.findUnique({
        where: { projectId },
        select: { id: true, requirements: true, tenderPages: true, aiProvenance: true },
      });
      // 本人针对该投标人的条款标注（BidRequirementReview）
      let myReviews: any[] = [];
      if (task) {
        myReviews = await this.prisma.bidRequirementReview.findMany({
          where: { bidderResultId: bidderResult.id, expertId: expert.id },
        });
      }
      const ocrAttention = buildOcrAttention({
        tenderPages: task?.tenderPages,
        aiProvenance: task?.aiProvenance,
        bidders: [
          {
            bidderResultId: bidderResult.id,
            supplierId,
            supplierName: bidderResult.bidSupplier.supplierName,
          },
        ],
      });
      return {
        source: 'ai_bidder_result',
        supplierName: bidderResult.bidSupplier.supplierName,
        finalQuotePrice, // C3: 多轮项目最终轮报价
        totalScore: bidderResult.totalScore,
        scoreItems: bidderResult.scoreItems,
        categoryTotals: bidderResult.categoryTotals,
        keyInfo: bidderResult.keyInfo,
        concordance: bidderResult.concordance?.checkedFields ?? null,
        concordanceStatus: bidderResult.concordance?.overallStatus ?? null,
        strengths: bidderResult.strengths,
        weaknesses: bidderResult.weaknesses,
        // ★ keyObservations 存在 competitiveAnalysis 里（bidder.processor 第一轮写入），
        //   历史被旧版 comparative-scoring 覆盖过的记录此处为 undefined → 兜底空数组。
        // 当前分析结果保留 keyObservations，供报告与专家端共同读取。
        keyObservations:
          (bidderResult.competitiveAnalysis as { keyObservations?: string[] } | null)?.keyObservations ?? [],
        overallComment: bidderResult.overallComment,
        qualificationStatus: bidderResult.qualificationStatus,
        riskLevel: bidderResult.riskLevel,
        starredResponse: (bidderResult.starredResponse as { allMet: boolean; unmet?: string[] } | null) ?? null,
        requirements: task?.requirements ?? null, // 招标条款（来自 AiBidAnalysisTask.requirements）
        requirementResponses: bidderResult.requirementResponses ?? [], // AI 条款响应定位
        reviews: myReviews, // 本人 BidRequirementReview 列表
        ocrAttention,
      };
    }
    // 降级：规则引擎（LLM/OCR 不可用或 bidderResult 未就绪时）
    return {
      source: 'rules_fallback',
      finalQuotePrice,
      ...(await this.aiService.analyzeBid(projectId, supplierId, expert.id)),
      // 这家为什么没有 AI 深度分析结果（没有原因时为空，前端照旧只说「尚未完成」）
      analysisFailureReason: await this.readAssistFailureReason(projectId, supplierId),
    };
  }

  /**
   * 兜底视图用的 AI 分析失败原因：任务行失败时的原因优先，其次该供应商最新一行本身是 FAILED 时的原因。
   * 最新一行不是 FAILED（重试中、重试成功后）就不取旧原因。原因只是补充说明——
   * 查不到、或查询出错，都记空，不影响兜底视图本身。
   */
  private async readAssistFailureReason(projectId: string, supplierId: string): Promise<string | null> {
    const none = () => null;
    const [task, latestRow] = await Promise.all([
      this.prisma.aiBidAnalysisTask
        .findUnique({ where: { projectId }, select: { status: true, failureReason: true } })
        .catch(none),
      this.prisma.aiBidderResult
        .findFirst({
          where: { bidSupplierId: supplierId },
          orderBy: { createdAt: 'desc' },
          select: { status: true, failureReason: true },
        })
        .catch(none),
    ]);
    const taskReason = task?.status === 'FAILED' ? task.failureReason : null;
    const rowReason = latestRow?.status === 'FAILED' ? latestRow.failureReason : null;
    return taskReason ?? rowReason;
  }

  /** 跨供应商对比概览 — 返回项目下所有已完成 AI 分析的供应商摘要 */
  async getAssistCompare(userId: string, projectId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    // 启动闸（2026-10-21）：跨供应商对比（含唱标价分布/串通检测）须待启动评标
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project) throw new ForbiddenException({ error: '项目不在可获取辅助数据阶段', code: 'PROJECT_NOT_ACTIVE' });
    assertEvaluationStage(project.stage);

    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    this.assertRegularExpert(expert, '查看 AI 对比分析');

    // 身份核验/回避/AI声明门控——未完成前置步骤不可读竞争态势（含 projectFraudSummary）
    if (!expert.signedIn || !expert.avoidanceConfirmed || !expert.aiConsentConfirmed || !expert.confidentialityAgreed || !expert.disciplineAgreed) {
      throw new ForbiddenException({ error: '请先完成身份核验、回避确认、AI 辅助评标声明、保密承诺与评标纪律确认', code: 'VERIFICATION_REQUIRED' });
    }

    const task = await this.prisma.aiBidAnalysisTask.findUnique({
      where: { projectId },
      select: { id: true, tenderPages: true, aiProvenance: true },
    });
    // 权威限价（元）→ 万元（合规性审查报价分布图限价线）；万元↔元桥接只准经 shared/format-bid
    const ceilingPriceWan = project.ceilingPrice != null ? parseAmountToWan(Number(project.ceilingPrice)) : null;
    if (!task) return { bidders: [], projectFraud: null, reportDocxUrl: null, ceilingPriceWan, ocrAttention: null };

    const [results, report, openingRecs, amountUnitMap] = await Promise.all([
      this.prisma.aiBidderResult.findMany({
        where: { taskId: task.id, status: 'COMPLETED' },
        include: { bidSupplier: { select: { supplierName: true } } },
      }),
      this.prisma.aiBidReport.findUnique({
        where: { taskId: task.id },
        select: { fraudIndicators: true, docxFileId: true },
      }),
      // 开标记录报价（权威源，同 bid.service 价格分批量口径）：万元直通报价分布对比图
      this.prisma.bidOpeningRecord.findMany({
        where: { projectId },
        select: { bidSupplierId: true, amount: true, amountUnit: true },
      }),
      resolveOpeningAmountUnitMap(this.prisma, projectId),
    ]);

    // 唱标金额单位：单位戳优先、无戳回退轨道推导（同 getAssistData C3 注入口径）
    const openingWanBySupplier = new Map<string, number>();
    for (const rec of openingRecs) {
      if (!rec.bidSupplierId || !rec.amount) continue;
      const unit = rec.amountUnit ?? amountUnitMap.get(rec.bidSupplierId) ?? null;
      const wan = parseAmountToWan(rec.amount, { unitHint: unit });
      if (wan != null) openingWanBySupplier.set(rec.bidSupplierId, wan);
    }

    // 合规性审查（串通检测）完整直通——:3006 辅助评标 tab 底部合规性审查卡（2026-09-28，
    // 旧 :3005 /bid-analysis fraud tab 已删且无任何管理端视图，此为唯一查看入口）
    const projectFraud = (report?.fraudIndicators as {
      riskLevel?: string;
      summary?: { highCount?: number; mediumCount?: number; lowCount?: number; totalCount?: number };
      overallAssessment?: string;
      indicators?: unknown[];
    } | null) ?? null;

    // bid_expert 无该 AI 报告 FileAsset 的访问权（canAccessFile 仅放行投标文件），
    // 返回 URL 恒为 403 死链且泄露内部 fileId → 置 null（前端按可空处理）。
    const reportDocxUrl = null;

    // P2-3（2026-11-20 全链路审查）：回避名单过滤——对比页含回避供应商的 AI 总分/唱标金额
    // 泄漏给应回避专家（单家 getAssistData 有拦、本端点漏拦，与 :2429 自述"四路均拦"不符）。
    const conflictedIds = parseConflictedIds(expert.conflictedSupplierIds);

    const visibleResults = results.filter((r) => !conflictedIds.includes(r.bidSupplierId));
    const ocrAttention = buildOcrAttention({
      tenderPages: task.tenderPages,
      aiProvenance: task.aiProvenance,
      bidders: visibleResults.map((r) => ({
        bidderResultId: r.id,
        supplierId: r.bidSupplierId,
        supplierName: r.bidSupplier.supplierName,
      })),
    });

    return {
      bidders: visibleResults.map((r) => ({
        supplierId: r.bidSupplierId,
        supplierName: r.bidSupplier.supplierName,
        totalScore: r.totalScore != null ? Number(r.totalScore) : 0,
        categoryTotals: (r.categoryTotals as Record<string, { score: number; max: number }>) ?? {},
        qualificationStatus: r.qualificationStatus ?? '待审查',
        riskLevel: r.riskLevel ?? 'low',
        openingAmountWan: openingWanBySupplier.get(r.bidSupplierId) ?? null,
      })),
      projectFraud,
      reportDocxUrl,
      ceilingPriceWan,
      ocrAttention,
    };
  }

  /** 多轮报价历史（专家只读）—— 仅返回 published/closed 轮次 + 供应商名 + 报价 */
  async getQuoteHistory(userId: string, projectId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project) throw new ForbiddenException({ error: '项目不存在', code: 'NOT_FOUND' });
    assertEvaluationStage(project.stage); // 启动闸（2026-10-21）：多轮报价历史属评标资料（轮次本就建于评标期，此闸补齐阶段缺口）
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    // P2-3：核验门+回避过滤——对照 getAssistCompare/getDecryptedDocuments 口径补齐
    //（原仅口令闸+启动闸+本人专家，回避供应商的各轮报价对回避专家全量可见）
    if (!expert.signedIn || !expert.avoidanceConfirmed || !expert.aiConsentConfirmed || !expert.confidentialityAgreed || !expert.disciplineAgreed) {
      throw new ForbiddenException({ error: '请先完成身份核验、回避确认、AI 辅助评标声明、保密承诺与评标纪律确认', code: 'VERIFICATION_REQUIRED' });
    }
    const conflictedIds = parseConflictedIds(expert.conflictedSupplierIds);

    const rounds = await this.prisma.bidRound.findMany({
      where: { projectId, status: { in: ['published', 'closed'] } },
      orderBy: { roundNo: 'asc' },
      include: { quotes: { orderBy: { quotePrice: 'asc' } } },
    });

    // 批量查供应商名
    const supplierIds = [...new Set(rounds.flatMap(r => r.quotes.map(q => q.bidSupplierId)))];
    const suppliers = await this.prisma.bidSupplier.findMany({
      where: { id: { in: supplierIds } },
      select: { id: true, supplierName: true },
    });
    const nameMap = new Map(suppliers.map(s => [s.id, s.supplierName]));

    return rounds.map(r => ({
      roundNo: r.roundNo,
      roundType: r.roundType,
      status: r.status,
      deadline: r.deadline,
      quotes: r.quotes
        .filter(q => !conflictedIds.includes(q.bidSupplierId)) // P2-3：回避供应商报价不下发
        .map(q => ({
          supplierName: nameMap.get(q.bidSupplierId) ?? '—',
          quotePrice: String(q.quotePrice),
        })),
    }));
  }

  /* 专家打分 */

  private async assertEvaluationNotOverdue(projectId: string): Promise<void> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, evaluationDeadline: true },
    });
    if (!project || project.stage !== 'EVALUATING' || !project.evaluationDeadline) return;
    if (new Date(project.evaluationDeadline).getTime() < Date.now()) {
      throw new ConflictException({
        error: '评标已超时，请联系主持人延长评标时限',
        code: 'EVALUATION_OVERDUE',
        deadline: project.evaluationDeadline,
      });
    }
  }

  async submitScores(userId: string, projectId: string, dto: BatchScoreDto) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    await this.assertEvaluationNotOverdue(projectId);
    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    this.assertRegularExpert(expert, '提交评分');
    this.assertInvitationActive(expert, '提交评分');
    if (expert.reportConfirmed) {
      throw new BadRequestException({ error: '评标报告已确认，评分已锁定', code: 'SCORE_LOCKED' });
    }
    if (!expert.signedIn || !expert.avoidanceConfirmed || !expert.aiConsentConfirmed || !expert.confidentialityAgreed || !expert.disciplineAgreed) {
      throw new ForbiddenException({ error: '请先完成身份核验、回避确认、AI 辅助评标声明、保密承诺与评标纪律确认', code: 'VERIFICATION_REQUIRED' });
    }
    // block scoring for suppliers the expert declared as conflicted
    // 防御性处理：Prisma Json 字段可能返回数组或字符串（seed 数据历史遗留）
    const expertConflicts = parseConflictedIds(expert.conflictedSupplierIds);
    const conflictSuppliers = dto.scores
      .map(s => s.supplierId)
      .filter(sid => expertConflicts.includes(sid));
    if (conflictSuppliers.length > 0) {
      throw new BadRequestException({
        error: '您已声明与部分供应商存在利益冲突，无法评分',
        code: 'AVOIDANCE_CONFLICT',
        conflictSupplierIds: [...new Set(conflictSuppliers)],
      });
    }
    if (!dto.scores || dto.scores.length === 0) {
      throw new BadRequestException({ error: '评分列表不能为空', code: 'SCORES_EMPTY' });
    }

    // Validate scores don't exceed maxScore — 限定当前项目防止跨项目注入
    const scoreItemIds = dto.scores.map(s => s.scoreItemId);
    const scoreItems = await this.prisma.bidScoreItem.findMany({
      where: { id: { in: scoreItemIds }, projectId },
      select: { id: true, maxScore: true, category: true, name: true },
    });
    if (scoreItems.length !== new Set(scoreItemIds).size) {
      throw new BadRequestException({ error: '评分项不属于当前项目', code: 'SCORE_ITEM_NOT_IN_PROJECT' });
    }
    // #142（2026-11-12）：itemMeta 增携 name——用户可见文案（校验报错/偏差告警标题）一律用评分项名称，
    // cuid 主键不再裸露（名称缺失才回退 cuid 尾 8 位）。
    const itemMeta = new Map(scoreItems.map(si => [si.id, { maxScore: Number(si.maxScore), category: si.category as string, name: (si as { name?: string }).name }]));

    // 加固（2026-09-26）：价格分公式激活时拒收 PRICE 项——专家端 UI 对公式 PRICE 项只读无入口，
    // 此处封"绕过前端直写"的洞：残留记录本被聚合层跳过（aggregate-supplier-scores 公式产出时
    // continue），但公式嗣后停用即复活计入排名。公式 null（专家手填模式）不受影响。
    if (scoreItems.some(si => si.category === 'PRICE')) {
      const proj = await this.prisma.bidProject.findUnique({
        where: { id: projectId },
        select: { priceFormulaConfig: true },
      });
      if (proj?.priceFormulaConfig) {
        throw new BadRequestException({ error: '价格分由系统公式自动计算，无需专家打分', code: 'PRICE_FORMULA_ACTIVE' });
      }
    }

    const supplierIds = Array.from(new Set(dto.scores.map(s => s.supplierId)));
    const bidSuppliers = await this.prisma.bidSupplier.findMany({
      where: { id: { in: supplierIds }, projectId },
      select: { id: true, supplierName: true, decryptStatus: true, submitStatus: true },
    });
    if (bidSuppliers.length !== supplierIds.length) {
      throw new BadRequestException({ error: '评分供应商不属于当前项目', code: 'SUPPLIER_NOT_IN_PROJECT' });
    }
    const invalidSupplier = bidSuppliers.find(s => s.decryptStatus !== 'SUCCESS' || s.submitStatus === '已撤回');
    if (invalidSupplier) {
      throw new BadRequestException({ error: '存在未解密成功或已撤回的供应商，无法评分', code: 'SUPPLIER_NOT_DECRYPTED' });
    }

    // 批量查所有相关 item 的 points（判断 item 有无 points + decision 校验）
    const allPoints = await this.prisma.bidScorePoint.findMany({
      where: { scoreItemId: { in: scoreItemIds } },
      select: { id: true, scoreItemId: true, objective: true, fullScore: true, name: true },
    });
    const pointsByItem = new Map<string, typeof allPoints>();
    for (const p of allPoints) {
      const arr = pointsByItem.get(p.scoreItemId) ?? [];
      arr.push(p); pointsByItem.set(p.scoreItemId, arr);
    }
    const pointMeta = new Map(allPoints.map(p => [p.id, p]));

    for (const item of dto.scores) {
      const meta = itemMeta.get(item.scoreItemId);
      if (!meta) continue;
      const hasPoints = (pointsByItem.get(item.scoreItemId)?.length ?? 0) > 0;
      if (hasPoints) {
        // checklist 模式：必须有 pointDecisions（含得分点的评分项不允许空 decisions，否则 recompute 会静默得 score=0/passed=false）
        const decisions = item.pointDecisions ?? [];
        if (decisions.length === 0) {
          throw new BadRequestException({
            error: `评分项 ${meta.name ?? item.scoreItemId.slice(-8)} 含得分点，必须提交得分点裁定`,
            code: 'DECISIONS_REQUIRED',
          });
        }
        for (const d of decisions) {
          const pm = pointMeta.get(d.pointId);
          if (!pm) {
            throw new BadRequestException({ error: `得分点 ${d.pointId.slice(-8)} 不属于该评分项`, code: 'POINT_NOT_IN_ITEM' });
          }
          if (Number(d.awardedScore) > Number(pm.fullScore)) {
            throw new BadRequestException({ error: `得分点 ${pm.name ?? d.pointId.slice(-8)} 分数 ${d.awardedScore} 超过满分 ${pm.fullScore}`, code: 'POINT_SCORE_EXCEEDS_MAX' });
          }
        }
        // 由 decisions 算 score/passed
        const decisionMap = new Map(decisions.map(d => [d.pointId, { checked: d.checked, awardedScore: Number(d.awardedScore) }]));
        const { score, passed } = recomputeItemFromDecisions({
          category: meta.category,
          points: (pointsByItem.get(item.scoreItemId) ?? []).map(p => ({ id: p.id, objective: p.objective, fullScore: Number(p.fullScore) })),
          decisions: decisionMap,
          maxScore: meta.maxScore, // 封顶，防止数据异常使单项分 > maxScore
        });
        item.score = score;
        item.passed = passed as boolean | undefined;
      } else {
        // 旧路径（无 points）：保留原直输校验
        if (meta.category === 'QUALIFICATION' || meta.category === 'RESPONSIVE') {
          // 通过性项：必须有 passed，忽略 score
          if (typeof item.passed !== 'boolean') {
            throw new BadRequestException({
              error: `通过性审查项 ${meta.name ?? item.scoreItemId.slice(-8)} 必须提供 passed（通过/不通过）`,
              code: 'PASS_FAIL_VERDICT_REQUIRED',
            });
          }
          item.score = 0; // 落库固定 0，不进总分
        } else {
          // 数值项：必须有 score 且 ≤ maxScore
          if (typeof item.score !== 'number') {
            throw new BadRequestException({
              error: `评分项 ${meta.name ?? item.scoreItemId.slice(-8)} 必须提供 score`,
              code: 'SCORE_REQUIRED',
            });
          }
          if (item.score > meta.maxScore) {
            throw new BadRequestException({
              error: `评分项 ${meta.name ?? item.scoreItemId.slice(-8)} 分数 ${item.score} 超过满分 ${meta.maxScore}`,
              code: 'SCORE_EXCEEDS_MAX',
            });
          }
          item.passed = null as unknown as undefined;
        }
      }
      // D1（2026-11-12）：通过性项判不通过必须附理由——此前仅前端闸（score-validation.ts），
      // 直写 API 可空理由落库；两条路径（有/无 pointDecisions）在上方分支已定出最终 passed，此处统一拦截
      if ((meta.category === 'QUALIFICATION' || meta.category === 'RESPONSIVE')
          && item.passed === false && !(item.reason ?? '').trim()) {
        throw new BadRequestException({
          error: `通过性审查项 ${meta.name ?? item.scoreItemId.slice(-8)} 判不通过必须填写理由`,
          code: 'FAIL_REASON_REQUIRED',
        });
      }
    }

    // B4（2026-11-12）：废标复议冻结闸——通过性项关联动议期间/之后拒收该项评分投票：
    //  voting=表决进行中暂停（防两套投票打架）；closed=已裁定终局锁（双向：维持防改票翻转裁定、
    //  推翻防再投票翻回）。只锁 (供应商, 通过性项) 精确对，数值项与其他供应商不受牵连。
    const passFailPairs = dto.scores
      .filter(s => { const m = itemMeta.get(s.scoreItemId); return m && (m.category === 'QUALIFICATION' || m.category === 'RESPONSIVE'); })
      .map(s => ({ supplierId: s.supplierId, scoreItemId: s.scoreItemId }));
    if (passFailPairs.length > 0) {
      const linked = await this.prisma.bidInvalidBid.findMany({
        where: {
          projectId, motionId: { not: null },
          OR: passFailPairs.map(p => ({ AND: [{ supplierId: p.supplierId }, { scoreItemId: p.scoreItemId }] })),
        },
        select: { supplierId: true, scoreItemId: true, motionId: true },
      });
      if (linked.length > 0) {
        const motions = await this.prisma.bidMotion.findMany({
          where: { id: { in: linked.map(l => l.motionId!).filter(Boolean) } },
          select: { id: true, status: true },
        });
        const voting = motions.some(m => m.status === 'voting');
        const first = linked[0];
        const firstItemId = first.scoreItemId ?? '';
        const label = itemMeta.get(firstItemId)?.name?.trim() || (firstItemId || '该项').slice(-8);
        throw new BadRequestException({
          error: voting
            ? `评分项 ${label} 废标复议表决进行中，该审查项暂停评分——请等待组长宣布表决结果`
            : `评分项 ${label} 已经委员会裁定，评分结果已定案`,
          code: voting ? 'RULING_IN_PROGRESS' : 'RULING_FINAL',
          scoreItemId: firstItemId || undefined,
          supplierId: first.supplierId,
        });
      }
    }

    // 查 AI 建议分（用于评分 delta 飞轮：专家 vs AI 差异）
    const aiResults = await this.prisma.aiBidderResult.findMany({
      where: { task: { projectId }, status: 'COMPLETED' },
      select: { bidSupplierId: true, scoreItems: true },
    });
    const aiScoreMap = new Map<string, { score: number; confidence: number | null }>();
    for (const r of aiResults) {
      for (const it of (r.scoreItems as any[]) ?? []) {
        aiScoreMap.set(`${r.bidSupplierId}:${it.scoreItemId}`, {
          score: Number(it.score ?? 0),
          confidence: it.confidence != null ? Number(it.confidence) : null,
        });
      }
    }

    // Wrap stage check + upsert + progress-recalc + supervision log in a single transaction
    // to prevent TOCTOU race conditions and ensure aggregate consistency.
    const result = await this.prisma.$transaction(async (tx) => {
      // Re-check stage inside transaction to close the TOCTOU window
      const currentProject = await tx.bidProject.findUnique({
        where: { id: projectId },
        select: { stage: true },
      });
      if (!currentProject) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
      if (currentProject.stage !== 'EVALUATING') {
        throw new BadRequestException({ error: '项目不在评标阶段', code: 'PROJECT_NOT_EVALUATING' });
      }

      // Re-check reportConfirmed inside transaction to close the TOCTOU window
      // （事务外已检查，但 confirmReport 可在进入事务前把 reportConfirmed 置 true → 报告确认后仍可改分）
      // 行锁 BidExpert，消除与 confirmReport 的 TOCTOU 竞态
      await tx.$queryRaw`SELECT id FROM "BidExpert" WHERE id = ${expert.id} FOR UPDATE`;
      const lockedExpert = await tx.bidExpert.findUnique({
        where: { id: expert.id },
        select: { reportConfirmed: true },
      });
      if (lockedExpert?.reportConfirmed) {
        throw new BadRequestException({ error: '评标报告已确认，评分已锁定', code: 'SCORE_LOCKED' });
      }

      // Batch upsert — unique composite index guarantees idempotency
      // checklist decisions upsert（有 points 的 item）
      for (const item of dto.scores) {
        if (!item.pointDecisions || item.pointDecisions.length === 0) continue;
        for (const d of item.pointDecisions) {
          await tx.bidScorePointDecision.upsert({
            where: { expertId_pointId_supplierId: { expertId: expert.id, pointId: d.pointId, supplierId: item.supplierId } },
            update: { checked: d.checked, awardedScore: d.awardedScore, note: d.note },
            create: { expertId: expert.id, pointId: d.pointId, supplierId: item.supplierId, checked: d.checked, awardedScore: d.awardedScore, note: d.note },
          });
        }
      }

      // 预读现有评分记录用于修订历史快照
      const existingScoreRecords = await tx.bidScoreRecord.findMany({
        where: {
          expertId: expert.id,
          scoreItemId: { in: dto.scores.map(i => i.scoreItemId) },
          supplierId: { in: [...new Set(dto.scores.map(i => i.supplierId))] },
        },
      });
      const existingScoreMap = new Map(existingScoreRecords.map(r => [`${r.scoreItemId}:${r.supplierId}`, r]));

      for (const item of dto.scores) {
        // 评分修订历史 — 覆盖前写入旧值快照
        const existing = existingScoreMap.get(`${item.scoreItemId}:${item.supplierId}`);
        if (existing) {
          const newScore = item.score ?? 0;
          const newPassed = item.passed ?? null;
          const scoreChanged = Number(existing.score) !== newScore;
          const passedChanged = (existing.passed ?? null) !== newPassed;
          const reasonChanged = (existing.reason ?? null) !== (item.reason ?? null);
          if (scoreChanged || passedChanged || reasonChanged) {
            await tx.bidScoreRecordHistory.create({
              data: {
                recordId: existing.id,
                expertId: expert.id,
                scoreItemId: item.scoreItemId,
                supplierId: item.supplierId,
                score: existing.score,
                passed: existing.passed,
                reason: existing.reason,
                action: 'update',
              },
            });
          }
        }
        await tx.bidScoreRecord.upsert({
          where: {
            expertId_scoreItemId_supplierId: {
              expertId: expert.id,
              scoreItemId: item.scoreItemId,
              supplierId: item.supplierId,
            },
          },
          update: { score: item.score ?? 0, passed: item.passed ?? null, reason: item.reason },
          create: {
            expertId: expert.id,
            scoreItemId: item.scoreItemId,
            supplierId: item.supplierId,
            score: item.score ?? 0,
            passed: item.passed ?? null,
            reason: item.reason,
          },
        });
      }

      // 评分 delta 飞轮（数值项 only，排除通过性项 QUALIFICATION/RESPONSIVE；无 AI 分析则跳过）
      for (const item of dto.scores) {
        const meta = itemMeta.get(item.scoreItemId);
        if (!meta || meta.category === 'QUALIFICATION' || meta.category === 'RESPONSIVE') continue;
        const ai = aiScoreMap.get(`${item.supplierId}:${item.scoreItemId}`);
        if (!ai) continue;
        const expertScore = item.score ?? 0;
        const delta = Math.round((expertScore - ai.score) * 10) / 10;
        const accepted = Math.abs(delta) <= meta.maxScore * 0.1;
        await tx.bidScoreDelta.upsert({
          where: { expertId_scoreItemId_supplierId: { expertId: expert.id, scoreItemId: item.scoreItemId, supplierId: item.supplierId } },
          update: { aiScore: ai.score, expertScore, delta, accepted, aiConfidence: ai.confidence },
          create: { projectId, expertId: expert.id, scoreItemId: item.scoreItemId, supplierId: item.supplierId, aiScore: ai.score, expertScore, delta, accepted, aiConfidence: ai.confidence },
        });
      }

      // Recalculate progress and totalScore within the same transaction
      // P1-5（中断审查）：分母排除本专家回避家（可评集合口径）
      const { progress, totalScore } = await recomputeExpertProgress(tx, expert.id, projectId, expertConflicts);
      await tx.bidExpert.update({
        where: { id: expert.id },
        data: { progress, totalScore },
      });

      // phase ③：为每个涉及的供应商 upsert draft review（已 verified 的，专家改分后重置为 draft 需重新核对）
      const reviewSupplierIds = Array.from(new Set(dto.scores.map(s => s.supplierId)));
      for (const sid of reviewSupplierIds) {
        await tx.bidScoreReview.upsert({
          where: { expertId_projectId_supplierId: { expertId: expert.id, projectId, supplierId: sid } },
          update: { status: 'draft', verifiedAt: null },
          create: { expertId: expert.id, projectId, supplierId: sid, status: 'draft' },
        });
      }

      // Supervision log
      let scoreResult = `共${dto.scores.length}项评分`;
      try {
        const stamp = createIntegrityStamp(userId, 'SUBMIT_SCORES', projectId);
        scoreResult = `共${dto.scores.length}项评分 [integrity: ${stamp.ts}|${stamp.sig.substring(0, 8)}]`;
      } catch { /* 签名失败不阻塞评分提交 */ }
      await tx.bidSupervisionLog.create({
        data: {
          projectId,
          time: new Date(),
          role: '评标专家',
          target: expert.expertName,
          action: `提交评分（供应商：${bidSuppliers.map(s => s.supplierName).join('、')}）`,
          result: scoreResult,
          riskFlag: '无',
        },
      });

      return { progress, totalScore };
    });

    // phase ④：实时废标判定（事务已提交，数据可读；放事务外避免长事务）
    let validityFlipped = false; // P1-6：废标状态翻转（新增/恢复）→ 触发全体专家 progress 重算
    try {
      const passFailTouched = dto.scores.filter(s => {
        const m = itemMeta.get(s.scoreItemId);
        return m && (m.category === 'QUALIFICATION' || m.category === 'RESPONSIVE');
      });
      // D2（2026-11-12）：广播载荷增强字段——supplierName 就近取自已载 bidSuppliers
      const supplierNameMap = new Map(bidSuppliers.map(b => [b.id, b.supplierName]));
      const validityEmit = (s: string, itemId: string, verdict: { failCount: number; totalCount: number }, status: 'invalid' | 'revoked') => {
        const m = itemMeta.get(itemId);
        this.gateway?.notifyBidValidity?.(projectId, {
          supplierId: s, failCount: verdict.failCount, totalCount: verdict.totalCount, status,
          supplierName: supplierNameMap.get(s),
          scoreItemId: itemId,
          scoreItemName: m?.name,
          category: (m?.category === 'QUALIFICATION' || m?.category === 'RESPONSIVE') ? m.category : undefined,
        });
      };
      for (const s of Array.from(new Set(passFailTouched.map(x => x.supplierId)))) {
        const items = passFailTouched.filter(x => x.supplierId === s).map(x => x.scoreItemId);
        for (const itemId of Array.from(new Set(items))) {
          const verdict = await evaluateInvalidBid(this.prisma, projectId, s, itemId);
          if (verdict.disqualified) {
            validityFlipped = true;
            // #1: 旧 unique 约束已移除 → findFirst + create/update
            const existingRec = await this.prisma.bidInvalidBid.findFirst({
              where: { projectId, supplierId: s, scoreItemId: itemId },
            });
            let writtenRow: { id: string; motionId: string | null } | null = existingRec ?? null;
            if (existingRec) {
              await this.prisma.bidInvalidBid.update({
                where: { id: existingRec.id },
                data: { failCount: verdict.failCount, totalCount: verdict.totalCount, status: 'invalid', revokedAt: null, revokedBy: null, reason: `通过性审查不通过票过半（${verdict.failCount}/${verdict.totalCount}）` },
              });
            } else {
              writtenRow = await this.prisma.bidInvalidBid.create({
                data: { projectId, supplierId: s, scoreItemId: itemId, source: 'passfail', failCount: verdict.failCount, totalCount: verdict.totalCount, status: 'invalid', reason: `通过性审查不通过票过半（${verdict.failCount}/${verdict.totalCount}）` },
              });
            }
            validityEmit(s, itemId, verdict, 'invalid');
            // B2（2026-11-12）：过半落库 → 组长复议召集（定向 WS；已有动议/推送失败均不阻塞）
            await this.suggestLeadReview(projectId, writtenRow, verdict, {
              supplierId: s,
              supplierName: supplierNameMap.get(s) ?? s,
              scoreItemId: itemId,
              scoreItemName: itemMeta.get(itemId)?.name ?? itemId.slice(-8),
              category: (itemMeta.get(itemId)?.category === 'RESPONSIVE') ? 'RESPONSIVE' : 'QUALIFICATION',
            });
          } else {
            // 不过半：若之前 invalid 现恢复（票数变化，决策 B 接受跳变）
            const existing = await this.prisma.bidInvalidBid.findFirst({ where: { projectId, supplierId: s, scoreItemId: itemId } });
            if (existing?.status === 'invalid') {
              validityFlipped = true;
              await this.prisma.bidInvalidBid.update({ where: { id: existing.id }, data: { status: 'revoked', revokedAt: new Date() } });
              validityEmit(s, itemId, verdict, 'revoked');
            }
          }
        }
        // 按供应商聚合判定 bidValidity——任一通过性项仍 invalid 即整单 invalid（每供应商仅 update 一次，不被其他项覆盖）
        const invalidCount = await this.prisma.bidInvalidBid.count({ where: { projectId, supplierId: s, status: 'invalid' } });
        await this.prisma.bidSupplier.update({ where: { id: s }, data: { bidValidity: invalidCount > 0 ? 'invalid' : 'valid' } });
      }
    } catch (e) {
      this.logger.error('实时废标判定失败（不阻塞评分主流程）', e instanceof Error ? e.message : String(e));
    }

    // P1-6（中断审查）：可评集合变化（废标翻转）→ 全体正选专家 progress 按新分母重算。
    // 否则尚未评分该家的专家 progress 永卡 N-1/N（提交按钮已被前端锁死、无从自行触发重算）
    // → confirmReport 死锁。含提交者本人（事务内重算先于判废，分母可能已变）。
    if (validityFlipped) {
      try {
        await recomputeAllExpertsProgress(this.prisma, projectId);
      } catch (e) {
        this.logger.error('废标翻转后全体专家进度重算失败（不阻塞评分主流程）', e instanceof Error ? e.message : String(e));
      }
    }

    // Emit WebSocket events after successful commit
    this.gateway?.notifyExpertPresence?.(projectId, {
      expertId: expert.id,
      expertName: expert.expertName,
      milestone: 'scoring_activity',
      progressPercent: result.progress,
    });
    this.gateway?.broadcastAggregatePresence?.(projectId);

    // 偏差检测（事务已提交，只读查询 + WS 广播，失败不阻塞）
    try {
      for (const item of dto.scores) {
        const meta = itemMeta.get(item.scoreItemId);
        if (!meta || meta.category === 'QUALIFICATION' || meta.category === 'RESPONSIVE') continue;
        const existingRows = await this.prisma.bidScoreRecord.findMany({
          where: { scoreItemId: item.scoreItemId, supplierId: item.supplierId, expertId: { not: expert.id } },
          select: { expertId: true, scoreItemId: true, supplierId: true, score: true },
        });
        const existingScores: ScoreRecordInput[] = existingRows.map(r => ({
          expertId: r.expertId, scoreItemId: r.scoreItemId, supplierId: r.supplierId, score: Number(r.score),
        }));
        const alert = checkScoreAnomaly(
          { expertId: expert.id, scoreItemId: item.scoreItemId, supplierId: item.supplierId, score: item.score ?? 0 },
          existingScores,
        );
        if (alert) {
          this.logger.warn(`[ScoreAnomaly] project=${projectId} expert=${expert.expertName} ${alert.detail}`);
          this.gateway?.notifyAnomaly(projectId, {
            type: 'score_deviation',
            supplierId: item.supplierId,
            supplierName: bidSuppliers.find(s => s.id === item.supplierId)?.supplierName ?? '',
            detail: alert.detail,
            severity: alert.severity,
          });

          // DANGER 级偏差自动创建异议工单（幂等：同 expert+item 的 open dispute 不重复）
          if (alert.severity === 'danger') {
            try {
              // #142（2026-11-12）：标题用评分项名称（cuid 不再裸露——测试报告的「英文」即尾缀）；
              // 幂等查重改双 token OR——名称（新格式）+ cuid 尾 8 位（存量格式标题），同时修复
              // 旧查重用全串 contains 对尾 8 位标题永不命中、重复提交会重复建单的缺陷。
              const itemTail = item.scoreItemId.slice(-8);
              // L1 加固（2026-11-12 评审）：名称可为空串（update DTO 缺 @IsNotEmpty），contains:'' 会
              // 编译为 LIKE '%%' 命中任意标题、把查重变成万能抑制器——空串/纯空白一律回退尾缀。
              const itemLabel = meta.name?.trim() ? meta.name.trim() : itemTail;
              const existing = await this.prisma.expertDispute.findFirst({
                where: {
                  projectId,
                  expertId: expert.id,
                  type: 'scoring',
                  status: 'open',
                  // L2/L3 已知权衡（2026-11-12 评审）：contains 式幂等键对子串（「价格评分」vs
                  // 「价格评分（附加）」）与 LIKE 通配符（%/ _）存在误命中、可能误抑制新告警；
                  // 根治=ExpertDispute 增 scoreItemId 列做真键（另票），此处以名称+尾缀双 token 过渡。
                  OR: [
                    { title: { contains: itemLabel } },
                    { title: { contains: itemTail } },
                  ],
                },
              });
              if (!existing) {
                await this.prisma.expertDispute.create({
                  data: {
                    projectId,
                    expertId: expert.id,
                    expertName: expert.expertName,
                    type: 'scoring',
                    title: `评分偏差告警（评分项 ${itemLabel}）`,
                    content: alert.detail,
                    status: 'open',
                  },
                });
              }
            } catch { /* 异议创建非关键路径 */ }
          }
        }
      }
    } catch (e) {
      this.logger.error('偏差检测失败（不阻塞评分主流程）', e instanceof Error ? e.message : String(e));
    }

    return result;
  }

  /** B2（2026-11-12）：过半废标落库 → 组长复议召集（定向 WS，轻量勿阻塞：任何失败仅告警）。
   *  motionId 非空 = 已有动议在途/已裁定，不重复打扰；组长实时查库（isLead 转移天然跟随）。 */
  private async suggestLeadReview(
    projectId: string,
    invalidBidRow: { id: string; motionId: string | null } | null,
    verdict: { failCount: number; totalCount: number },
    ctx: {
      supplierId: string; supplierName: string;
      scoreItemId: string; scoreItemName: string;
      category: 'QUALIFICATION' | 'RESPONSIVE';
    },
  ): Promise<void> {
    try {
      if (!invalidBidRow || invalidBidRow.motionId) return;
      const lead = await this.prisma.bidExpert.findFirst({
        where: { projectId, isLead: true, expertRole: '正选', invitationStatus: { not: 'declined' } },
        select: { id: true },
      });
      if (!lead) return;
      const records = await this.prisma.bidScoreRecord.findMany({
        where: { scoreItemId: ctx.scoreItemId, supplierId: ctx.supplierId, passed: { not: null } },
        select: { passed: true, reason: true, expert: { select: { expertName: true } } },
      });
      this.gateway?.notifyLeadReviewSuggested?.(projectId, lead.id, {
        projectId,
        invalidBidId: invalidBidRow.id,
        supplierId: ctx.supplierId,
        supplierName: ctx.supplierName,
        scoreItemId: ctx.scoreItemId,
        scoreItemName: ctx.scoreItemName,
        category: ctx.category,
        failCount: verdict.failCount,
        totalCount: verdict.totalCount,
        votes: records.map(r => ({ expertName: r.expert?.expertName ?? '—', passed: r.passed === true, reason: r.reason ?? null })),
      });
    } catch (e) {
      this.logger.warn(`组长复议召集推送失败（不阻塞评分主流程）：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async getMyScores(userId: string, projectId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    await assertEvaluationStarted(this.prisma, projectId); // 启动闸（2026-10-21）：评分回看属评标工作流
    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    if (!expert.signedIn || !expert.avoidanceConfirmed || !expert.aiConsentConfirmed || !expert.confidentialityAgreed || !expert.disciplineAgreed) {
      throw new ForbiddenException({ error: '请先完成身份核验、回避确认、AI 辅助评标声明、保密承诺与评标纪律确认', code: 'VERIFICATION_REQUIRED' });
    }

    const [records, reviews, pointDecisions, task] = await Promise.all([
      this.prisma.bidScoreRecord.findMany({
        where: { expertId: expert.id },
        include: { scoreItem: true },
      }),
      this.buildExpertReviews(projectId, expert.id, ['dispute', 'doubt']),
      this.prisma.bidScorePointDecision.findMany({
        where: { expertId: expert.id },
        select: { pointId: true, supplierId: true, checked: true, awardedScore: true, note: true },
      }),
      this.prisma.aiBidAnalysisTask.findUnique({
        where: { projectId },
        select: { requirements: true },
      }),
    ]);

    // ⑦：★号实质性条款（isStarred，仅 technicalRequirements 有此标记）在评分分组上
    // 额外属「响应性评审」（RESPONSIVE）——与前端 requirement-compare-panel 的展开规则同构
    // （starred → 原组 + RESPONSIVE）。若只按 UPPER 映射，★条款异议只落在 TECHNICAL，
    // 前端按 RESPONSIVE 组查询时软门/徽标/异议插入面板均不可见。
    const starredIds = new Set(
      (((task?.requirements as any)?.technicalRequirements as any[] | undefined) ?? [])
        .filter((r) => r?.isStarred === true && r.id)
        .map((r) => r.id),
    );

    const UPPER: Record<string, string> = {
      qualification: 'QUALIFICATION',
      technical: 'TECHNICAL',
      commercial: 'BUSINESS',
    };
    // disputeCategoriesBySupplier 仍 dispute-only（软门用）；disputesBySupplier 含 dispute+doubt
    const disputeCategoriesBySupplier: Record<string, string[]> = {};
    const disputesBySupplier: Record<string, Record<string, { requirementId: string; content: string; note: string; verdict: string }[]>> = {};
    for (const r of reviews) {
      const cat = UPPER[r.category];
      const cats = cat ? (starredIds.has(r.requirementId) ? [cat, 'RESPONSIVE'] : [cat]) : [];
      if (cats.length === 0) continue;
      if (r.verdict === 'dispute') {
        const catList = disputeCategoriesBySupplier[r.supplierId] ?? (disputeCategoriesBySupplier[r.supplierId] = []);
        for (const c of cats) {
          if (!catList.includes(c)) catList.push(c);
        }
      }
      const detailMap = disputesBySupplier[r.supplierId] ?? (disputesBySupplier[r.supplierId] = {});
      for (const c of cats) {
        const detailList = detailMap[c] ?? (detailMap[c] = []);
        detailList.push({ requirementId: r.requirementId, content: r.content, note: r.note, verdict: r.verdict });
      }
    }
    return { records, disputeCategoriesBySupplier, disputesBySupplier, pointDecisions };
  }

  /** 汇总本人条款核对（dispute/doubt）为扁平 review 列表，供 getMyScores 与 getReport 复用。
   *  反查 AiBidderResult.requirementResponses 取 tenderContent；丢弃无 supplier 关联的孤儿记录。 */
  private async buildExpertReviews(
    projectId: string,
    expertId: string,
    verdicts: ('dispute' | 'doubt')[],
  ) {
    const rows = await this.prisma.bidRequirementReview.findMany({
      where: { projectId, expertId, verdict: { in: verdicts } },
      select: {
        category: true, verdict: true, bidderResultId: true, requirementId: true, note: true,
        bidderResult: { select: { bidSupplier: { select: { id: true, supplierName: true } } } },
      },
    });
    const brIds = [...new Set(rows.map((r) => r.bidderResultId))];
    const brs = brIds.length
      ? await this.prisma.aiBidderResult.findMany({ where: { id: { in: brIds } } })
      : [];
    const contentMap = new Map<string, string>();
    for (const br of brs) {
      for (const r of ((br.requirementResponses as any[]) ?? [])) {
        contentMap.set(`${br.id}:${r.requirementId}`, r.tenderContent ?? '');
      }
    }
    return rows
      .map((d) => ({
        category: d.category,
        verdict: d.verdict,
        requirementId: d.requirementId,
        note: d.note ?? '',
        supplierId: d.bidderResult?.bidSupplier?.id ?? '',
        supplierName: d.bidderResult?.bidSupplier?.supplierName ?? '',
        content: contentMap.get(`${d.bidderResultId}:${d.requirementId}`) ?? '',
      }))
      // 防御：信任 query verdict 过滤，但兼容 mock/历史 Json 漂移
      .filter((r) => r.supplierId && (r.verdict === 'dispute' || r.verdict === 'doubt'));
  }

  /* 核对评分（draft → verified） */

  async verifyScoreReview(userId: string, projectId: string, supplierId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    // 阶段门控 — 仅评标阶段可核对
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project || project.stage !== 'EVALUATING') {
      throw new ForbiddenException({ error: '项目不在评标阶段，无法核对评分', code: 'PROJECT_NOT_EVALUATING' });
    }

    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    this.assertRegularExpert(expert, '核对评分');
    if (expert.reportConfirmed) throw new BadRequestException({ error: '评标报告已确认，评分已锁定', code: 'SCORE_LOCKED' });
    // 身份核验/回避/AI声明门控
    if (!expert.signedIn || !expert.avoidanceConfirmed || !expert.aiConsentConfirmed || !expert.confidentialityAgreed || !expert.disciplineAgreed) {
      throw new ForbiddenException({ error: '请先完成身份核验、回避确认、AI 辅助评标声明、保密承诺与评标纪律确认', code: 'VERIFICATION_REQUIRED' });
    }

    // 仅活跃供应商（解密成功且未撤回）可核对评分
    const activeSupplier = await this.prisma.bidSupplier.findFirst({
      where: { id: supplierId, projectId, decryptStatus: 'SUCCESS', submitStatus: { not: '已撤回' } },
    });
    if (!activeSupplier) throw new BadRequestException({ error: '该供应商未解密成功或已撤回，无法核对', code: 'SUPPLIER_NOT_ACTIVE' });

    // 必须先有评分记录
    const scores = await this.prisma.bidScoreRecord.findMany({ where: { expertId: expert.id, supplierId } });
    // none（直接采购·不评分）轨道（2026-10-19 spec §4.3，用户裁定 ①b）：核对语义转为「定性审查确认」——
    // 0 评分记录是设计态而非缺失，跳过两处 SCORING_INCOMPLETE 完整性闸门，正常落 verified 行（签名/留痕照常）。
    // confirmReport 的逐家 verified 闸（REVIEW_PENDING）不变——核对动作本身仍是显式确认。
    const noneEvaluation = isNoneEvaluation(project.evaluationMethod, project.procurementMethod);
    if (!noneEvaluation) {
      // 须评完该供应商全部评分项才能核对（防止漏评项被核对/确认）
      // PRICE 项由公式引擎出分、专家不写记录——同 recomputeExpertProgress 口径排除，
      // 否则竞价采购（仅通过性+PRICE）每家恒「尚 1 项未评」，核对/报告确认/末签全链死锁。
      // P3-18（2026-11-20 全链路审查）：完整性闸由「记录数比对」改为「逐项比对」——
      // 旧口径 scores.length 含 PRICE 残留记录与已删评分项的孤儿记录，可掩盖非 PRICE 项缺评
      //（多类目凑数过闸）。confirmReport 活体重算兜底仍在，此处提前按项收口。
      const requiredItems = await this.prisma.bidScoreItem.findMany({
        where: { projectId, category: { not: 'PRICE' } },
        select: { id: true },
      });
      // bug#140a 资格短路豁免（2026-11-18 验收实录）：该专家已判该供应商任一通过性项「不通过」→
      // 其非通过性项免评，完整性闸只要求通过性项——与 recomputeExpertProgress 分母/前端校验同口径。
      // 否则豁免家永远过不了核对 → allVerified 恒 false → canConfirm 恒 false → 报告确认新死锁。
      // passed===false 只会出现在通过性记录上（数值项落库恒 null），无需再按类目复核。
      const shortCircuited = scores.some(r => r.passed === false);
      let requiredIds = requiredItems.map(i => i.id);
      if (shortCircuited) {
        const passFailItems = await this.prisma.bidScoreItem.findMany({
          where: { projectId, category: { in: ['QUALIFICATION', 'RESPONSIVE'] } },
          select: { id: true },
        });
        requiredIds = passFailItems.map(i => i.id);
      }
      const scoredItemIds = new Set(scores.map(r => r.scoreItemId));
      const missingIds = requiredIds.filter(id => !scoredItemIds.has(id));
      const itemCount = requiredIds.length;
      // 0 记录拒收须 0 项感知（2026-10-20 终审对齐）：非 none 项目 0 个非 PRICE 项（如仅 PRICE 公式标）
      // 的 progress 已按真实比例算到 100，旧序先判 scores.length===0 → 恒 400 SCORING_INCOMPLETE
      // 的混合态——先取 itemCount 再判「有项且 0 记录」（scores.length < itemCount 对 0 项天然放行）。
      if (itemCount > 0 && scores.length === 0) {
        throw new BadRequestException({ error: '该供应商尚未评分，无法核对', code: 'SCORING_INCOMPLETE' });
      }
      if (missingIds.length > 0) {
        throw new BadRequestException({ error: `该供应商尚有 ${missingIds.length} 个评分项未评，无法核对`, code: 'SCORING_INCOMPLETE' });
      }
    }

    // 改 upsert——无 review 行（如管理端代评路径）也能核对，消除 P2025→500
    const updated = await this.prisma.bidScoreReview.upsert({
      where: { expertId_projectId_supplierId: { expertId: expert.id, projectId, supplierId } },
      update: { status: 'verified', verifiedAt: new Date() },
      create: { expertId: expert.id, projectId, supplierId, status: 'verified', verifiedAt: new Date() },
    });

    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId,
        time: new Date(),
        role: '评标专家',
        target: expert.expertName,
        action: '核对评分完成（供应商）',
        result: noneEvaluation ? '已核对（直接采购·定性审查确认）' : '已核对',
        riskFlag: '无',
      },
    });

    return updated;
  }

  /* 澄清答疑 */

  async listClarifications(userId: string, projectId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    await assertEvaluationStarted(this.prisma, projectId); // 启动闸（2026-10-21）：澄清问答属评标过程件（create 已是 EVALUATING 严闸）
    // Verify expert is assigned to this project
    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
      // EXP-P2-06：回避供应商的澄清问答对回避专家不可见（documents/assist/compare/reviews/
      // submitScores 四路均按 conflictedSupplierIds 拦截，唯澄清漏网——材料隔离一致性）
      select: { id: true, conflictedSupplierIds: true },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });

    // 回避名单存 BidSupplier 行 id（前端勾选 sup.id 提交），澄清 FK 是 Supplier.id——先换算
    const conflictedRowIds = parseConflictedIds(expert.conflictedSupplierIds);
    let excludedSupplierIds: string[] = [];
    if (conflictedRowIds.length > 0) {
      const rows = await this.prisma.bidSupplier.findMany({
        where: { projectId, id: { in: conflictedRowIds } },
        select: { supplierId: true },
      });
      excludedSupplierIds = rows.map(r => r.supplierId).filter((x): x is string => !!x);
    }

    // Lightweight query — only fetch clarifications, not the entire project
    return this.prisma.bidClarification.findMany({
      where: {
        projectId,
        ...(excludedSupplierIds.length > 0
          ? { supplierId: { notIn: excludedSupplierIds } }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // 澄清问题由专家手动填写并发起。

  async createClarification(userId: string, projectId: string, dto: CreateExpertClarificationDto) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    // 阶段门控 — 仅评标阶段可发起澄清（澄清答疑发生在评标期间）
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project || project.stage !== 'EVALUATING') {
      throw new ForbiddenException({ error: '项目不在评标阶段，无法发起澄清', code: 'PROJECT_NOT_EVALUATING' });
    }

    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });

    // 校验供应商属于本项目（防注入任意 supplierId 污染 QA 线程）。
    // F3：契约统一为行 id 入参；落库须转换为行上的 Supplier.id
    // （BidClarification.supplierId 是 FK→Supplier，直存行 id 会 FK 违约）。
    let clarSupplierId: string | null = null;
    if (dto.supplierId) {
      const supplier = await this.prisma.bidSupplier.findFirst({ where: { id: dto.supplierId, projectId } });
      if (!supplier) throw new BadRequestException({ error: '供应商不属于此项目', code: 'SUPPLIER_NOT_IN_PROJECT' });
      clarSupplierId = supplier.supplierId;
    }
    // A-143：supplierId 缺省时按 supplierName 在本项目投标人集合内回填（与主持端 createClarification 同语义；
    // 专家端澄清 type 恒为默认 'clarification'，无需 type 判别；寻址不到保持 null，供应商端不可见）
    if (!dto.supplierId && dto.supplierName) {
      const rowByName = await this.prisma.bidSupplier.findFirst({
        where: { projectId, supplierName: dto.supplierName },
      });
      if (rowByName) clarSupplierId = rowByName.supplierId;
    }

    // EXP-P2-06：回避屏蔽——回避供应商不可被点名发起澄清（按行 id 与按名称寻址两路同拦）。
    // clarSupplierId 已是 Supplier.id，回避名单（Json 列，经 parseConflictedIds 归一）存 BidSupplier
    // 行 id——经行表换算后比对。
    const conflictIds = parseConflictedIds(expert.conflictedSupplierIds);
    if (clarSupplierId && conflictIds.length > 0) {
      const conflictHit = await this.prisma.bidSupplier.findFirst({
        where: { projectId, supplierId: clarSupplierId, id: { in: conflictIds } },
        select: { id: true },
      });
      if (conflictHit) {
        throw new ForbiddenException({ error: '该供应商在您的回避名单中，不可对其发起澄清', code: 'CONFLICTED_SUPPLIER' });
      }
    }

    const created = await this.prisma.bidClarification.create({
      data: {
        projectId,
        question: dto.question,
        issuer: expert.expertName,
        supplierName: dto.supplierName,
        supplierId: clarSupplierId,
        status: '待回复',
      },
    });
    // 对齐主持端 createClarification 语义（2026-09-17 补缺）：此前专家端发澄清仅裸落库，
    // 供应商收不到任何提醒，只能自行刷新澄清答复页——评标澄清多由评委发起，恰是最需要
    // 提醒的路。三件套与 bid.service 逐一对齐：
    this.gateway?.notifyClarificationCreated(projectId, {
      id: created.id, issuer: expert.expertName, issuerRole: 'expert',
      supplierName: dto.supplierName ?? '', questionPreview: dto.question.slice(0, 60),
      type: 'clarification', // 网关按 clarification 走法定保密拓扑（host+experts 房+当事供应商定向）
      supplierId: clarSupplierId,
    });
    // F18 对齐：澄清发起是现场关键动作，补 AuditLog 留痕（try/catch 兜底不阻塞）
    this.prisma.auditLog?.create({
      data: {
        userId,
        action: 'BID_CLARIFICATION_CREATE',
        resourceType: `BidProject:${projectId}`,
        details: { clarificationId: created.id, type: 'clarification', supplierName: dto.supplierName, issuerRole: 'expert' },
      },
    }).catch(() => {});
    // 定向提醒被寻址供应商（寻址不到保持 null 则跳过——该澄清对供应商端本就不可见）
    if (clarSupplierId) {
      try {
        const supplier = await this.prisma.supplier.findUnique({
          where: { id: clarSupplierId },
          select: { userId: true },
        });
        if (supplier?.userId) {
          await this.notificationService?.sendToUser(supplier.userId, ['in_app'], {
            type: 'BID_CLARIFICATION_CREATED',
            ...buildClarificationNotice({
              projectName: project.name,
              issuerLabel: '评标委员会',
              evaluationDeadline: project.evaluationDeadline,
            }),
            link: `/bids/${projectId}/clarifications`,
          });
        }
      } catch { /* 通知失败不阻塞澄清发起 */ }
    }
    return created;
  }

  /* 评审报告 */

  async getReport(userId: string, projectId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    await assertEvaluationStarted(this.prisma, projectId); // 启动闸（2026-10-21）：评审报告属评标工作流
    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    if (!expert.signedIn || !expert.avoidanceConfirmed || !expert.aiConsentConfirmed || !expert.confidentialityAgreed || !expert.disciplineAgreed) {
      throw new ForbiddenException({ error: '请先完成身份核验、回避确认、AI 辅助评标声明、保密承诺与评标纪律确认', code: 'VERIFICATION_REQUIRED' });
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException({ error: '用户不存在', code: 'USER_NOT_FOUND' });

    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      include: {
        suppliers: true,
        scoreItems: { orderBy: [{ category: 'asc' }, { createdAt: 'asc' }] },
      },
    });
    if (!project) throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });

    // Query score records and group by supplierId
    const scoreRecords = await this.prisma.bidScoreRecord.findMany({
      where: { expertId: expert.id },
      include: { scoreItem: true },
    });

    const bySupplier = new Map<string, typeof scoreRecords>();
    for (const r of scoreRecords) {
      const key = r.supplierId || '__unassigned';
      if (!bySupplier.has(key)) bySupplier.set(key, []);
      bySupplier.get(key)!.push(r);
    }

    // C3+M9: 多轮项目查 BidOpeningRecord 金额供报告展示
    const openingRecMap = new Map<string, string>();
    const openingRecs = await this.prisma.bidOpeningRecord.findMany({
      where: { projectId, bidSupplierId: { in: project.suppliers.map(s => s.id) } },
      select: { bidSupplierId: true, amount: true },
    });
    for (const r of openingRecs) {
      if (r.bidSupplierId && r.amount) openingRecMap.set(r.bidSupplierId, r.amount);
    }

    // 2026-09-15 报价单位口径（铁律：读端唯一入口 resolveOpeningAmountUnitMap——戳优先、envelopeVersion 回退推导）
    const openingUnitMap = await resolveOpeningAmountUnitMap(this.prisma, projectId);

    // 查询该专家在本项目所有供应商的评分核对状态（供 report-step 核对徽章 + canConfirm 判定）
    const reviewRecords = await this.prisma.bidScoreReview.findMany({
      where: { expertId: expert.id, projectId },
      select: { supplierId: true, status: true, verifiedAt: true },
    });
    const reviewBySupplier = new Map(reviewRecords.map(r => [r.supplierId, r]));

    // P1-5/P1-6（终审补）：与 confirmReport gate 同口径——可评集合 = 活跃 − 本专家回避 − 废标。
    // 旧全活跃口径令回避/废标家未核对时 canConfirm 恒 false → 报告步确认按钮永不出现，
    // confirmReport 的活体自愈反因按钮不可达而失效——报告确认死锁的最后一环
    const activeSuppliers = project.suppliers.filter(
      s => s.decryptStatus === 'SUCCESS' && s.submitStatus !== '已撤回',
    );
    const conflictedIds = parseConflictedIds(expert.conflictedSupplierIds);
    const evaluableSuppliers = filterEvaluableSuppliers(activeSuppliers, conflictedIds);
    const allVerified = evaluableSuppliers.length > 0 && evaluableSuppliers.every(s => reviewBySupplier.get(s.id)?.status === 'verified');
    // 存量 progress 陈旧偏低（host 侧废标/回避申报后无提交动作触发重算的竞态）时活体重算供闸门——
    // GET 无副作用不落库（落库由写路径触发）
    let progressForGate = expert.progress ?? 0;
    if (progressForGate < 100) {
      progressForGate = (await recomputeExpertProgress(this.prisma, expert.id, projectId, conflictedIds)).progress;
    }

    // 证据链：查 pointDecisions + 得分点元数据，供报告展示逐点明细（复用 getMyScores 的查询模式）
    const [pointDecisions, scorePoints] = await Promise.all([
      this.prisma.bidScorePointDecision.findMany({
        where: { expertId: expert.id },
        select: { pointId: true, supplierId: true, checked: true, awardedScore: true, note: true },
      }),
      this.prisma.bidScorePoint.findMany({
        where: { scoreItemId: { in: project.scoreItems.map(i => i.id) } },
        select: { id: true, scoreItemId: true, name: true, fullScore: true, seq: true },
        orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }],
      }),
    ]);
    // pointId → 元数据（name/fullScore/scoreItemId）
    const pointMeta = new Map(scorePoints.map(p => [p.id, p]));
    // `${supplierId}:${scoreItemId}` → 得分点明细（按 seq 排序）
    const decisionsByItem = new Map<string, { name: string; checked: boolean; awardedScore: number; fullScore: number; note?: string }[]>();
    for (const d of pointDecisions) {
      const meta = pointMeta.get(d.pointId);
      if (!meta) continue; // 防御：孤儿 decision（point 已删）
      const key = `${d.supplierId}:${meta.scoreItemId}`;
      const arr = decisionsByItem.get(key) ?? [];
      arr.push({ name: meta.name, checked: d.checked, awardedScore: Number(d.awardedScore), fullScore: Number(meta.fullScore), note: d.note || undefined });
      decisionsByItem.set(key, arr);
    }

    // none（直接采购·不评分）轨道标志（2026-10-19 spec §4.2）：0 评分项的 perSupplierComplete
    // 视为完成（0 项是设计态而非缺失），payload 同时下发供前端信息态分支（Task 7 消费）
    const noneEvaluation = isNoneEvaluation(project.evaluationMethod, project.procurementMethod);

    // 按供应商分组汇总评分
    const supplierScores = project.suppliers.map(supplier => {
      const records = bySupplier.get(supplier.id) || [];
      const totalScore = records.reduce((sum, r) => sum + Number(r.score), 0);
      const categoryScores: Record<string, { total: number; max: number; items: { name: string; score: number; maxScore: number; passed?: boolean; reason?: string; points?: { name: string; checked: boolean; awardedScore: number; fullScore: number; note?: string }[] }[] }> = {};

      for (const record of records) {
        const cat = record.scoreItem.category;
        if (!categoryScores[cat]) categoryScores[cat] = { total: 0, max: 0, items: [] };
        categoryScores[cat].total += Number(record.score);
        categoryScores[cat].max += Number(record.scoreItem.maxScore);
        categoryScores[cat].items.push({
          name: record.scoreItem.name,
          score: Number(record.score),
          maxScore: Number(record.scoreItem.maxScore),
          passed: (record as any).passed ?? undefined,
          reason: record.reason || undefined,
          points: decisionsByItem.get(`${supplier.id}:${record.scoreItem.id}`),
        });
      }

      return {
        supplierName: supplier.supplierName,
        totalScore,
        invalid: supplier.bidValidity === 'invalid', // （UI审计）：报告页废标标记——与评分页 bidValidity 同口径
        bidPrice: openingRecMap.get(supplier.id) ?? undefined, // C3+M9: 最终报价
        bidPriceUnit: openingUnitMap.get(supplier.id) ?? null, // 2026-09-15 dual-v2 万元口径戳，前端按 unitHint 渲染
        categoryScores,
        // none 轨道：0 评分项 → true（0 项=完成；非 none 项目 0 项属数据异常，同样宽容放行）
        // bug#140a：资格短路豁免家只要求通过性项已评（passed=false 只会出现在通过性记录上）——
        // 否则报告步「评分完整」徽章对豁免家永不显示
        perSupplierComplete: project.scoreItems.length === 0
          || records.length >= ((records as any[]).some(r => r.passed === false)
            ? project.scoreItems.filter(i => i.category === 'QUALIFICATION' || i.category === 'RESPONSIVE').length
            : project.scoreItems.length),
        scoreReview: reviewBySupplier.has(supplier.id)
          ? { status: reviewBySupplier.get(supplier.id)!.status, verifiedAt: reviewBySupplier.get(supplier.id)!.verifiedAt }
          : null,
      };
    });

    // 披露本人异议条款（评审报告维度，非 AI docx — 异议产生于专家评标阶段，晚于 AI 报告）
    // 过滤 verdict='dispute'，跨 supplier；supplierName 来自 bidderResult.bidSupplier，
    // tenderContent 来自 bidderResult.requirementResponses 反查（缺失 fallback 空串）
    const disputedReviews = await this.buildExpertReviews(projectId, expert.id, ['dispute']);
    const myDisputedReviews = disputedReviews.map((r) => ({
      supplierId: r.supplierId,
      supplierName: r.supplierName,
      requirementId: r.requirementId,
      category: r.category,
      tenderContent: r.content,
      note: r.note,
    }));

    return {
      projectName: project.name,
      projectCode: project.projectCode,
      expertName: expert.expertName,
      expertProgress: expert.progress,
      signedIn: expert.signedIn,
      avoidanceConfirmed: expert.avoidanceConfirmed,
      supplierScores,
      scoreItems: project.scoreItems,
      noneEvaluation,
      // 已确认报告不可再确认——缺此闸门则前端按钮永续可点、重复确认
      canConfirm: !expert.reportConfirmed && progressForGate >= 100 && allVerified,
      overallComplete: progressForGate >= 100,
      // 第三波：可评集合空诊断标志（前端报告步显示处置指引，替代笼统的「未完成评分」表象）
      evaluableEmpty: evaluableSuppliers.length === 0 && activeSuppliers.length > 0,
      myDisputedReviews,
    };
  }

  async confirmReport(userId: string, projectId: string, comment?: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    await this.assertEvaluationNotOverdue(projectId);

    // 阶段门控 — 仅在评标阶段可确认报告
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project || project.stage !== 'EVALUATING') {
      throw new ForbiddenException({ error: '项目不在评标阶段，无法确认报告', code: 'PROJECT_NOT_EVALUATING' });
    }

    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    this.assertRegularExpert(expert, '确认评标报告');
    this.assertInvitationActive(expert, '确认评标报告');
    if (!expert.signedIn || !expert.avoidanceConfirmed || !expert.aiConsentConfirmed || !expert.confidentialityAgreed || !expert.disciplineAgreed) {
      throw new ForbiddenException({ error: '请先完成身份核验、回避确认、AI 辅助评标声明、保密承诺与评标纪律确认', code: 'VERIFICATION_REQUIRED' });
    }
    // 报告确认幂等闸（2026-10-19）：重复确认此前会重盖 reportConfirmedAt + 重复监督日志
    // （证据噪音）；「已完成评审」窗口=只读，二次调用直接拒绝。
    if (expert.reportConfirmed) {
      throw new ConflictException({ error: '评标报告已确认，无需重复确认', code: 'REPORT_ALREADY_CONFIRMED' });
    }
    // P1-5/P1-6（中断审查）：存量 progress 偏低不再一票否决——回避申报/废标翻转后分母已收缩
    // 但重算触发点竞态时会陈旧；事务内按可评集合活体重算自愈，活体仍 <100 才是真实未评完
    const storedProgressShort = (expert.progress ?? 0) < 100;

    // 事务化——事务内重读核对状态并原子确认，消除与 submitScores（重置 review 为 draft）的 TOCTOU
    const updated = await this.prisma.$transaction(async (tx) => {
      // 行锁 BidExpert，消除与 submitScores 的 TOCTOU 竞态
      await tx.$queryRaw`SELECT id FROM "BidExpert" WHERE id = ${expert.id} FOR UPDATE`;

      // P1-5/P1-6：可评集合 = 活跃 − 本专家回避 − 废标（filterEvaluableSuppliers 单一口径）——
      // 回避家无评分记录无从核对、废标家已置后不参与排名，均不再强制核对
      const conflictedIds = parseConflictedIds(expert.conflictedSupplierIds);
      const activeSuppliers = await tx.bidSupplier.findMany({
        where: { projectId, decryptStatus: 'SUCCESS', submitStatus: { not: '已撤回' } },
        select: { id: true, bidValidity: true },
      });
      const evaluableSuppliers = filterEvaluableSuppliers(activeSuppliers, conflictedIds);

      // 第三波：可评集合为空（全部被回避/废标）→ 明确诊断码，不再伪装 SCORING_INCOMPLETE 死锁表象。
      // 出口=调整回避申报 / 流标 / 补选通道（P2-1 设计中）
      if (evaluableSuppliers.length === 0 && activeSuppliers.length > 0) {
        throw new BadRequestException({
          error: '全部活跃供应商均被您回避或已废标，无可评对象——请核对回避申报是否有误，或联系主持人按流标/补选程序处置',
          code: 'EVALUABLE_SET_EMPTY',
        });
      }

      if (storedProgressShort) {
        const { progress } = await recomputeExpertProgress(tx, expert.id, projectId, conflictedIds);
        if (progress < 100) {
          throw new ForbiddenException({ error: '评分未完成，无法确认报告', code: 'SCORING_INCOMPLETE' });
        }
      }

      const verifiedReviews = await tx.bidScoreReview.findMany({
        where: { expertId: expert.id, projectId, status: 'verified' },
        select: { supplierId: true },
      });
      const verifiedSet = new Set(verifiedReviews.map(r => r.supplierId));
      const unverified = evaluableSuppliers.filter(s => !verifiedSet.has(s.id));
      if (unverified.length > 0) {
        throw new BadRequestException({ error: `有 ${unverified.length} 个供应商评分未核对`, code: 'REVIEW_PENDING' });
      }

      // 先更新确认状态，再记监督日志（同事务，避免孤儿「已确认」日志）
      // 确认时顺带清空草稿槽——锁定后不再有草稿写入，遗留草稿只会误导横幅。
      const upd = await tx.bidExpert.update({
        where: { id: expert.id },
        data: { progress: 100, reportConfirmed: true, reportConfirmedAt: new Date(), scoreDraft: {} },
      });
      let reportResult = comment || '确认完成';
      try {
        const stamp = createIntegrityStamp(userId, 'CONFIRM_REPORT', projectId);
        reportResult = `${comment || '确认完成'} [integrity: ${stamp.ts}|${stamp.sig.substring(0, 8)}]`;
      } catch { /* 签名失败不阻塞报告确认 */ }
      await tx.bidSupervisionLog.create({
        data: {
          projectId,
          time: new Date(),
          role: '评标专家',
          target: expert.expertName,
          action: '确认评标报告',
          result: reportResult,
          riskFlag: '无',
        },
      });
      // 报告确认后，该专家本项目的 delta 标记为已确认（仅统计已确认报告的）
      await tx.bidScoreDelta.updateMany({
        where: { expertId: expert.id, projectId },
        data: { expertReportConfirmed: true },
      }).catch(() => {});
      return upd;
    });

    this.gateway?.notifyExpertPresence(expert.projectId, {
      expertId: expert.id, expertName: expert.expertName, milestone: 'report_confirmed', progressPercent: 100,
    });
    return updated;
  }

  /** G3: 保存/加载评分草稿(服务端持久化,防 localStorage 丢失)。
   *  按 device 分槽存储，避免平板与桌面互相覆盖。 */
  async saveScoreDraft(
    userId: string,
    projectId: string,
    draft: Record<string, unknown>,
    device?: 'tablet' | 'desktop',
    pairingScope?: { projectId: string },
  ) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    await assertEvaluationStarted(this.prisma, projectId); // 启动闸（2026-10-21）：启动前不得预写评分草稿
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '不是项目评标专家', code: 'NOT_PROJECT_EXPERT' });
    // 报告确认后评分锁定，但「丢弃草稿」的空清载荷（scores 缺失或空对象）
    // 必须放行——否则确认前遗留的草稿永远无法清除（前端丢弃/自动清空均走本端点）。
    const scoresObj = (draft as any)?.scores;
    const isEmptyClear =
      !scoresObj ||
      (typeof scoresObj === 'object' && !Array.isArray(scoresObj) && Object.keys(scoresObj).length === 0);
    if (expert.reportConfirmed && !isEmptyClear) {
      throw new BadRequestException({ error: '评标报告已确认，评分已锁定', code: 'SCORE_LOCKED' });
    }
    // TAB-SYNC-01：scoped（平板配对）客户端恒写 tablet 槽——纵深防御，伪报 device=desktop
    // 也不得覆盖桌面槽（controller 已强制 'tablet'，此处双保险直落库层）
    const deviceSlot = pairingScope ? 'tablet' : (device === 'tablet' ? 'tablet' : 'desktop');
    // 兼容旧扁平格式：若 scoreDraft 不含 device 分槽，初始化为空对象
    const existing = (expert.scoreDraft as any) ?? {};
    // TAB-SYNC-02 ④：落槽前逐键打服务端钟——内容未变键保留原时戳（回声无害），变更/新键
    // 重打（客户端 Date.now 只是建议值；空清载荷 scores={} 打点为空操作）
    const stamped = stampDraftEntries((draft as any)?.scores ?? {}, existing[deviceSlot]);
    const stampedDraft = { ...(draft as any), scores: stamped, savedAt: Date.now() };
    const merged = typeof existing.tablet === 'object' || typeof existing.desktop === 'object'
      ? { ...existing, [deviceSlot]: stampedDraft }
      : { desktop: existing, [deviceSlot]: stampedDraft };
    return this.prisma.bidExpert.update({ where: { id: expert.id }, data: { scoreDraft: merged as any } });
  }

  async getScoreDraft(
    userId: string,
    projectId: string,
    device?: 'tablet' | 'desktop',
    pairingScope?: { projectId: string },
  ) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    await assertEvaluationStarted(this.prisma, projectId); // 启动闸（2026-10-21）
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId }, select: { id: true, scoreDraft: true } });
    // TAB-SYNC-01 §4.1：合并语义抽到纯函数 mergeDraftSlots——逐键取最新 savedAt
    // （旧「本设备槽整槽优先」× 回声 = 同键双端再编辑静默分叉，已废弃）
    // TAB-SYNC-01：scoped 读同槽强制 tablet（读无害，与写同口径——配对平板 tiebreak 本槽优先）
    const merged = mergeDraftSlots(expert?.scoreDraft, pairingScope ? 'tablet' : device);
    if (!merged || !expert) return merged;
    // TAB-SYNC-02 ②：陈旧 committed 过滤——提交时刻（服务端钟）之前的草稿条目剔除，
    // 恢复横幅/pull 合并不再回显提交前旧值（提交后新编辑 savedAt>updatedAt 保留）。
    // ④ 打点后草稿时戳同为服务端钟，比较自洽；记录查询失败 fail-open 原样返回（过滤是
    // 净化面不是安全面）。
    try {
      const records = await this.prisma.bidScoreRecord.findMany({
        where: { expertId: expert.id },
        select: { supplierId: true, scoreItemId: true, updatedAt: true },
      });
      if (records.length > 0) {
        const committedAt: Record<string, number> = {};
        for (const r of records) committedAt[`${r.supplierId}:${r.scoreItemId}`] = new Date(r.updatedAt).getTime();
        return { ...merged, scores: filterStaleCommittedEntries(merged.scores, committedAt, merged.savedAt).kept };
      }
    } catch { /* 过滤失败原样返回 */ }
    return merged;
  }

  /** 评分历史：已提交值 + 修改快照 + 草稿值 + 未评分项，按 scoreItemId 分组 */
  async getScoreHistory(userId: string, projectId: string, supplierId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    await assertEvaluationStarted(this.prisma, projectId); // 启动闸（2026-10-21）
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });

    const [scoreItems, records, history] = await Promise.all([
      // 全部评分项（含 name + category，用于展示未评分项）
      this.prisma.bidScoreItem.findMany({
        where: { projectId },
        select: { id: true, name: true, category: true },
      }),
      // 已提交的当前值
      this.prisma.bidScoreRecord.findMany({
        where: { expertId: expert.id, supplierId },
      }),
      // 修改历史快照
      this.prisma.bidScoreRecordHistory.findMany({
        where: { expertId: expert.id, supplierId },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    // 草稿：mergeDraftSlots 双槽逐键取新 + TAB-SYNC-02 ② 陈旧 committed 过滤（B2 2026-11-19
    // 残留收口，与 getScoreDraft 同构）。原 {...tablet, ...desktop} 盲 spread 是 TAB-SYNC-01 §4.1
    // 已废弃的「desktop 恒赢」语义在此残留，且无过滤 → 草稿列回显提交前旧值。committedAt 表
    // 由上方已查出的 records（本供应商）构建，零额外查询；提交后新编辑 savedAt>updatedAt 保留。
    let draftScores: Record<string, any> = {};
    const mergedDraft = mergeDraftSlots(expert.scoreDraft);
    if (mergedDraft) {
      const committedAt: Record<string, number> = {};
      for (const r of records) committedAt[`${supplierId}:${r.scoreItemId}`] = new Date(r.updatedAt).getTime();
      draftScores = filterStaleCommittedEntries(mergedDraft.scores, committedAt, mergedDraft.savedAt).kept;
    }
    const draftForSupplier: Record<string, any> = {};
    for (const [key, val] of Object.entries(draftScores)) {
      if (key.startsWith(`${supplierId}:`)) {
        const scoreItemId = key.split(':')[1];
        draftForSupplier[scoreItemId] = val;
      }
    }

    type Item = {
      scoreItemId: string;
      scoreItemName: string;
      category: string;
      current: { score: number; passed: boolean | null; reason: string | null; updatedAt: string };
      draft: { score: number; passed: boolean | null; reason: string | null } | null;
      history: Array<{ score: number; passed: boolean | null; reason: string | null; action: string; createdAt: string }>;
    };

    const byItemId = new Map<string, Item>();

    // 1. 初始化全部评分项（包括未评分的）
    for (const si of scoreItems) {
      byItemId.set(si.id, {
        scoreItemId: si.id,
        scoreItemName: si.name,
        category: si.category,
        current: { score: 0, passed: null, reason: null, updatedAt: '' },
        draft: null,
        history: [],
      });
    }

    // 2. 放历史快照
    for (const h of history) {
      const item = byItemId.get(h.scoreItemId);
      if (item) {
        item.history.push({
          score: Number(h.score),
          passed: h.passed,
          reason: h.reason,
          action: h.action,
          createdAt: h.createdAt.toISOString(),
        });
      }
    }

    // 3. 放已提交的当前值
    for (const r of records) {
      const item = byItemId.get(r.scoreItemId);
      if (item) {
        item.current = {
          score: Number(r.score),
          passed: r.passed,
          reason: r.reason,
          updatedAt: r.updatedAt.toISOString(),
        };
      }
    }

    // 4. 放草稿值（标记未提交的打分）
    for (const [scoreItemId, draftVal] of Object.entries(draftForSupplier)) {
      const item = byItemId.get(scoreItemId);
      if (item && !item.current.updatedAt) {
        item.draft = {
          score: draftVal.score ?? 0,
          passed: draftVal.passed ?? null,
          reason: draftVal.reason ?? null,
        };
      }
    }

    return Array.from(byItemId.values());
  }

  /** E：桌面端「去打分平板」跨设备联动——写入 focus hint（Redis，TTL 120s）。 */
  async setFocusHint(userId: string, projectId: string, body: { supplierId: string; scoreItemId?: string; pointId?: string }) {
    if (!this.redis) throw new BadRequestException({ error: '暂时无法同步到平板，请稍后重试或联系系统维护人员', code: 'REDIS_UNAVAILABLE' });
    await assertEvaluationStarted(this.prisma, projectId); // 启动闸（2026-10-21）：打分定位联动属评分工作流（写端）
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId }, select: { id: true } });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    const key = `expert:focus:${expert.id}:${projectId}`;
    const seqKey = `expert:focus:seq:${expert.id}:${projectId}`;
    // seq 计数器刻意不设 TTL：一旦 expire 归零重启计数，平板端「seq > lastSeq」守卫会误判旧
    // hint 为新（重复聚焦/滚动）。计数器单调递增即可，无清理需求（单专家单项目仅一个键）。
    // hint 值 key 保留 120s 过期——陈旧提示照常消失。
    const seq = await this.redis!.incr(seqKey);
    await this.redis!.set(key, JSON.stringify({ ...body, seq, at: Date.now() }), 'EX', 120);
    return { ok: true, seq };
  }

  /** E：平板端轮询读取 focus hint（无则 null）。 */
  async getFocusHint(userId: string, projectId: string) {
    if (!this.redis) return null;
    const redis = this.redis;
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId }, select: { id: true } });
    if (!expert) return null;
    const raw = await redis.get(`expert:focus:${expert.id}:${projectId}`);
    if (!raw) return null;
    try {
      const hint = JSON.parse(raw);
      // ACK：平板已成功读取本 seq 的 hint（幂等，多次轮询重复写同一 key 无副作用）
      await redis.set(`expert:focus:ack:${expert.id}:${projectId}:${hint.seq}`, '1', 'EX', 30);
      return hint;
    } catch { return null; }
  }

  /** 桌面端查询平板是否已接收 focus hint（ACK 回执）。 */
  async getFocusHintAck(userId: string, projectId: string, seq: number) {
    if (!this.redis) return { acked: false };
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId }, select: { id: true } });
    if (!expert) return { acked: false };
    const ack = await this.redis.get(`expert:focus:ack:${expert.id}:${projectId}:${seq}`);
    return { acked: !!ack };
  }

  /** D2: 创建异议工单（仅组长） */
  async createDispute(userId: string, projectId: string, dto: { type: string; title: string; content: string }) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '不是项目评标专家', code: 'NOT_PROJECT_EXPERT' });
    if (!expert.isLead) throw new ForbiddenException({ error: '仅评标组长可提交异议', code: 'NOT_LEAD' });
    return this.prisma.expertDispute.create({
      data: { projectId, expertId: expert.id, expertName: expert.expertName, type: dto.type, title: dto.title, content: dto.content },
    });
  }

  /** D2: 查询项目异议工单（收口：仅本人工单——偏差工单 content 含组均值，
   * 全量下发等于向所有专家泄露组均分；主持端经 /bid/projects/:id 照见全量） */
  async listDisputes(userId: string, projectId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '不是项目评标专家', code: 'NOT_PROJECT_EXPERT' });
    return this.prisma.expertDispute.findMany(
      { where: { projectId, expertId: expert.id }, orderBy: { createdAt: 'desc' } },
    );
  }

  /** C2: 组长末签 — 所有专家确认报告后,组长执行最终末签 */
  async leaderCoSign(userId: string, projectId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });

    // 阶段门控 — 仅在评标阶段可末签
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true },
    });
    if (!project || project.stage !== 'EVALUATING') {
      throw new ForbiddenException({ error: '项目不在评标阶段，无法末签', code: 'PROJECT_NOT_EVALUATING' });
    }

    // 组长身份核验门控（与 confirmReport 对齐）
    if (!expert.signedIn || !expert.avoidanceConfirmed || !expert.aiConsentConfirmed
        || !expert.confidentialityAgreed || !expert.disciplineAgreed) {
      throw new ForbiddenException({ error: '请先完成身份核验、回避确认、AI 辅助评标声明、保密承诺与评标纪律确认', code: 'VERIFICATION_REQUIRED' });
    }

    if (!expert.isLead) throw new ForbiddenException({ error: '仅评标组长可末签', code: 'NOT_LEADER' });
    if (!expert.reportConfirmed) throw new BadRequestException({ error: '组长须先确认自己的评标报告', code: 'REPORT_NOT_CONFIRMED' });

    // 所有正选专家必须已确认报告（候补不参与评标，不阻塞末签）
    // C1（2026-09-24 全链审计）：与 startEvaluation 计数同口径——declined/pending 正选不占席，
    // 否则婉拒/过期残留行永久卡死末签（decline 路径只写 invitationStatus 不腾席）。
    const unconfirmed = await this.prisma.bidExpert.count({
      where: { projectId, expertRole: '正选', invitationStatus: 'confirmed', reportConfirmed: false },
    });
    if (unconfirmed > 0) throw new BadRequestException({
      error: `还有 ${unconfirmed} 位专家未确认报告，无法末签`, code: 'MEMBERS_NOT_CONFIRMED',
    });

    const updated = await this.prisma.bidProject.update({
      where: { id: projectId },
      data: { leaderCoSigned: true, leaderCoSignedAt: new Date() },
      select: { id: true, leaderCoSigned: true, leaderCoSignedAt: true },
    });

    await this.prisma.bidSupervisionLog.create({
      data: { projectId, time: new Date(), role: '评标组长', target: expert.expertName,
        action: '组长末签', result: '评标报告经组长末签，可生成评标结果', riskFlag: '无' },
    }).catch(() => {});

    return updated;
  }

  // C1: 投票/合议/决议

  /** 发起表决(仅组长) */
  /** B3（2026-11-12）：组长发起废标复议动议——事务建 type='invalid_bid' 动议并回写
   *  BidInvalidBid.motionId（占位防并发双发：非空即锁，后到者按状态闸 409）。
   *  平票死锁（closed+tie_deadlock）允许重发：motionId 改指新动议。 */
  async createInvalidBidReviewMotion(userId: string, projectId: string, dto: { invalidBidId: string; description?: string }) {
    await this.assertRoomUnlocked(projectId, userId);
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '不是项目评标专家', code: 'NOT_PROJECT_EXPERT' });
    if (!expert.isLead) throw new ForbiddenException({ error: '仅评标组长可发起废标复议表决', code: 'NOT_LEAD' });

    const invalidBid = await this.prisma.bidInvalidBid.findFirst({
      // Final-Minor①（终审）：与 B6 兜底同口径——复议召集只对通过性投票废标开放，
      // manual/dispute 废标走主持人处置轨（rejected 若能撤销主持轨废标属越权）
      where: { id: dto.invalidBidId, projectId, source: 'passfail' },
      include: { supplier: { select: { supplierName: true } }, scoreItem: { select: { name: true, category: true } } },
    });
    if (!invalidBid) throw new BadRequestException({ error: '废标记录不存在或不属于当前项目', code: 'NOT_FOUND' });
    if (invalidBid.status !== 'invalid') {
      throw new ConflictException({ error: '该废标已被撤销，无可复议事项', code: 'NOT_INVALID' });
    }
    if (invalidBid.motionId) {
      const linked = await this.prisma.bidMotion.findUnique({ where: { id: invalidBid.motionId } });
      if (linked?.status === 'voting') {
        throw new ConflictException({ error: '该项复议表决已在进行中，不可重复发起', code: 'RULING_ALREADY_OPEN' });
      }
      if (linked?.status === 'closed' && linked.result !== 'tie_deadlock') {
        throw new ConflictException({ error: '该项已经委员会裁定，定案后不可再次发起复议', code: 'RULING_FINAL' });
      }
      // closed+tie_deadlock → 平票死锁，允许重发（下方新动议接管 motionId）
    }

    const itemName = invalidBid.scoreItem?.name?.trim() || invalidBid.scoreItemId?.slice(-8) || '通过性审查';
    const supplierName = invalidBid.supplier.supplierName;
    const title = `废标复议表决：${supplierName}·${itemName}（不通过 ${invalidBid.failCount}/${invalidBid.totalCount}）`;
    const customDesc = dto.description?.trim();
    const description = customDesc || `通过性审查不通过票 ${invalidBid.failCount}/${invalidBid.totalCount}（严格过半），提交委员会复议裁定。`;

    const motion = await this.prisma.$transaction(async (tx) => {
      const created = await tx.bidMotion.create({
        data: { projectId, type: 'invalid_bid', title, description, createdBy: expert.id, status: 'voting' },
      });
      // Final 修复①（终审评审）：并发占位改条件写——外层判重在事务外，READ COMMITTED 下
      // 双发两请求可同读 motionId=null 双过闸；此处带期望旧值条件写，后提交者 count=0
      // 抛 409 回滚（含刚建动议），真正防双发。tie_deadlock 重发路径同防线（期望旧动议 id）。
      const claimed = await tx.bidInvalidBid.updateMany({
        where: { id: invalidBid.id, motionId: invalidBid.motionId },
        data: { motionId: created.id },
      });
      if (claimed.count === 0) {
        throw new ConflictException({ error: '该项复议表决已在进行中，不可重复发起', code: 'RULING_ALREADY_OPEN' });
      }
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '评标组长', target: supplierName,
          action: '发起废标复议表决',
          result: `${itemName} 不通过 ${invalidBid.failCount}/${invalidBid.totalCount} 票${customDesc ? `——组长说明：${customDesc}` : '（票数过半自动触发）'}`,
          riskFlag: '高',
        },
      });
      return created;
    });

    this.gateway?.notifyMotionCreated?.(projectId, { projectId, motionId: motion.id, type: 'invalid_bid', title });
    return motion;
  }

  async createMotion(userId: string, projectId: string, dto: { type: string; title: string; description?: string }) {
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令闸（2026-09-20 spec §4）：roomCode 启用且未验 → 403 ROOM_CODE_REQUIRED
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '不是项目评标专家', code: 'NOT_PROJECT_EXPERT' });
    if (!expert.isLead) throw new ForbiddenException({ error: '仅评标组长可发起表决', code: 'NOT_LEAD' });

    const motion = await this.prisma.bidMotion.create({
      data: { projectId, type: dto.type, title: dto.title, description: dto.description, createdBy: expert.id, status: 'voting' },
    });
    return motion;
  }

  /** 投票(一票制,不可改投) */
  async castVote(userId: string, motionId: string, vote: string, reason?: string) {
    const VALID_VOTES = ['approve', 'reject', 'abstain'];
    if (!VALID_VOTES.includes(vote)) {
      throw new BadRequestException({ error: '无效的投票值', code: 'INVALID_VOTE' });
    }

    // 先查 motion 获取 projectId，再以此限定 BidExpert 查询，防止跨项目投票
    const motion = await this.prisma.bidMotion.findUnique({ where: { id: motionId } });
    if (!motion) throw new BadRequestException({ error: '动议不存在', code: 'NOT_FOUND' });
    if (motion.status !== 'voting') throw new BadRequestException({ error: '动议不在投票阶段', code: 'MOTION_NOT_VOTING' });

    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId: motion.projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '不是该项目评标专家', code: 'NOT_PROJECT_EXPERT' });
    // 成员闸 A（2026-11-12 终审收尾）：与签到/评分/报告确认同构——候补递补前、
    // 已婉拒正选均非评标委员会成员，其票不得进入法定表决（pending 维持既有宽容口径）
    this.assertRegularExpert(expert, '参与表决');
    this.assertInvitationActive(expert, '参与表决');
    await this.assertRoomUnlocked(motion.projectId, userId); // 动议表决属评标过程写操作，口令闸不可绕过

    const existing = await this.prisma.bidVote.findUnique({ where: { motionId_expertId: { motionId, expertId: expert.id } } });
    if (existing) throw new BadRequestException({ error: '您已投过票，不可重复投票', code: 'ALREADY_VOTED' });

    return this.prisma.bidVote.create({
      data: { motionId, expertId: expert.id, vote, reason },
    });
  }

  /** 结束投票并统计结果(仅组长或动议发起人) */
  async closeMotion(userId: string, motionId: string) {
    // 先查 motion 获取 projectId，再以此限定 BidExpert 查询，防止跨项目操作
    const motion = await this.prisma.bidMotion.findUnique({
      where: { id: motionId },
      include: { votes: true, project: { select: { experts: {
        // 分母对齐（2026-11-12 终审收尾）：委员会投票权集合 = 正选 ∧ 未婉拒——
        // declined 正选不再占 quorum 分母（与 panelSize/expectedVoters 的 confirmed 口径同向），
        // 该集合同时是结算过滤 B 的有效票判定源
        where: { expertRole: '正选', invitationStatus: { not: 'declined' } },
        select: { id: true, isLead: true },
      } } } },
    });
    if (!motion) throw new BadRequestException({ error: '动议不存在', code: 'NOT_FOUND' });
    // Final-Minor②（终审）：重复 close 防线（镜像 castVote 的 MOTION_NOT_VOTING）——
    // 双击/陈旧标签页二次 close 会重复跑裁定分支（重复高风险留痕、二次清结果）
    if (motion.status !== 'voting') throw new BadRequestException({ error: '动议不在投票阶段', code: 'MOTION_NOT_VOTING' });

    const expert = await this.prisma.bidExpert.findFirst({
      where: { userId, projectId: motion.projectId },
    });
    if (!expert) throw new ForbiddenException({ error: '不是该项目评标专家', code: 'NOT_PROJECT_EXPERT' });
    await this.assertRoomUnlocked(motion.projectId, userId); // 动议表决属评标过程写操作，口令闸不可绕过
    if (!expert.isLead && motion.createdBy !== expert.id)
      throw new ForbiddenException({ error: '仅评标组长或动议发起人可结束投票', code: 'NOT_AUTHORIZED' });

    // 结算过滤 B（2026-11-12 终审收尾）：非正选/已婉拒专家的存量票不计入
    // quorum 与多数——其票面仍留档（BidVote 不删），但不得左右裁定结果
    const voterIds = new Set(motion.project.experts.map(e => e.id));
    const eligibleVotes = motion.votes.filter(v => voterIds.has(v.expertId));
    const approves = eligibleVotes.filter(v => v.vote === 'approve').length;
    const rejects = eligibleVotes.filter(v => v.vote === 'reject').length;
    const totalVoters = motion.project.experts.length;

    // 常量门槛——须过半数正选专家投票方可结束（防 1 票草率结案；按有效票计）
    const quorum = Math.floor(totalVoters / 2) + 1;
    if (eligibleVotes.length < quorum) {
      throw new BadRequestException({
        error: `投票人数不足（${eligibleVotes.length}/${totalVoters}），须至少 ${quorum} 人投票方可结束`,
        code: 'QUORUM_NOT_MET',
      });
    }

    let result: string;
    if (approves > rejects) result = 'approved';
    else if (rejects > approves) result = 'rejected';
    else {
      // 平票时组长投票作为决定票（评标实务：组长裁决权）
      const lead = motion.project.experts.find(e => e.isLead);
      const leadVote = motion.votes.find(v => v.expertId === lead?.id);
      if (leadVote?.vote === 'approve') result = 'approved';
      else if (leadVote?.vote === 'reject') result = 'rejected';
      else result = 'tie_deadlock'; // 组长未投票或弃权——保留平票，须人工介入
    }

    // B5（2026-11-12）：invalid_bid 动议——裁定联动废标状态（维持留痕 / 推翻恢复 / 平票维持现状）
    let invalidBid: {
      id: string; supplierId: string; scoreItemId: string | null; status: string; failCount: number; totalCount: number;
      supplier?: { supplierName: string } | null;
      scoreItem?: { name: string | null; category: string | null } | null;
    } | null = null;
    if (motion.type === 'invalid_bid') {
      invalidBid = await this.prisma.bidInvalidBid.findFirst({
        where: { motionId: motion.id },
        include: {
          supplier: { select: { supplierName: true } },
          // Final-Minor④（终审）：推翻路径 WS 载荷补 D2 增强字段（与实时翻转路径同口径）
          scoreItem: { select: { name: true, category: true } },
        },
      });
      if (invalidBid && result === 'rejected') {
        // 事务前预检：推翻废标撞已闭环签字包 → 整个裁定无法落地（spec §10 闭环不可更正）。
        // 文案转译：private helper 的 409 是从「废标清除结果」方向写的，此处是推翻方向。
        const packet = await this.prisma.bidSignPacket.findUnique({
          where: { projectId: motion.projectId },
          select: { closedAt: true },
        });
        if (packet?.closedAt) {
          throw new ConflictException({
            error: '推翻废标与已闭环签字包冲突——已签字的评标结果曾把该供应商排除在外；请走数据修正流程重开签字包后再行裁定',
            code: 'SIGN_PACKET_CLOSED',
          });
        }
      }
    }

    const abstains = eligibleVotes.filter(v => v.vote === 'abstain').length;
    const closedMotion = await this.prisma.$transaction(async (tx) => {
      if (invalidBid) {
        await this.applyInvalidBidRuling(tx, motion.projectId, result, invalidBid!, expert, { approves, rejects, abstains });
      }
      return tx.bidMotion.update({
        where: { id: motionId },
        data: { status: 'closed', result, closedAt: new Date() },
      });
    });

    // 推翻后置动作（事务已提交）：WS 广播 revoked + 全员进度分母恢复（镜像 submitScores revoke 路径）
    if (invalidBid && result === 'rejected') {
      try {
        this.gateway?.notifyBidValidity?.(motion.projectId, {
          supplierId: invalidBid.supplierId,
          supplierName: invalidBid.supplier?.supplierName,
          scoreItemId: invalidBid.scoreItemId ?? undefined,
          scoreItemName: invalidBid.scoreItem?.name ?? undefined,
          category: (invalidBid.scoreItem?.category === 'QUALIFICATION' || invalidBid.scoreItem?.category === 'RESPONSIVE')
            ? invalidBid.scoreItem.category
            : undefined,
          failCount: invalidBid.failCount,
          totalCount: invalidBid.totalCount,
          status: 'revoked',
        });
      } catch { /* 推送失败不影响裁定 */ }
      try {
        await recomputeAllExpertsProgress(this.prisma, motion.projectId);
      } catch (e) {
        this.logger.error('推翻废标后全体专家进度重算失败（不阻塞裁定主流程）', e instanceof Error ? e.message : String(e));
      }
    }
    return closedMotion;
  }

  /** B5（2026-11-12）：invalid_bid 裁定三路落地（closeMotion 事务内）：
   *  approved→维持废标仅留痕；rejected→复用 revoke 语义（H2 使权威重算自动不计该项失败票）
   *  +bidValidity 聚合重算 + 结果失效联动；tie_deadlock→维持现状留痕（组长可重发动议）。 */
  private async applyInvalidBidRuling(
    tx: { bidInvalidBid: { update: (a: any) => Promise<unknown>; count: (a: any) => Promise<number> }; bidSupplier: { update: (a: any) => Promise<unknown> }; bidSupervisionLog: { create: (a: any) => Promise<unknown> } },
    projectId: string,
    result: string,
    invalidBid: { id: string; supplierId: string; failCount: number; totalCount: number; supplier?: { supplierName: string } | null },
    operator: { userId: string },
    tally: { approves: number; rejects: number; abstains: number },
  ): Promise<void> {
    const counts = `赞成 ${tally.approves}/反对 ${tally.rejects}/弃权 ${tally.abstains}`;
    const supplierName = invalidBid.supplier?.supplierName ?? invalidBid.supplierId;
    if (result === 'approved') {
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '评标委员会', target: supplierName,
          action: '废标复议表决：维持废标', result: `${counts}——依据委员会表决，废标维持`, riskFlag: '高',
        },
      });
      return;
    }
    if (result === 'rejected') {
      await tx.bidInvalidBid.update({
        where: { id: invalidBid.id },
        data: { status: 'revoked', revokedAt: new Date(), revokedBy: operator.userId },
      });
      const otherInvalid = await tx.bidInvalidBid.count({
        where: { projectId, supplierId: invalidBid.supplierId, status: 'invalid', id: { not: invalidBid.id } },
      });
      await tx.bidSupplier.update({
        where: { id: invalidBid.supplierId },
        data: { bidValidity: otherInvalid > 0 ? 'invalid' : 'valid' },
      });
      // 已生成的评标结果曾把该供应商排除——作废重生成（无结果时 helper no-op；
      // 未闭环签字包一并失效重置，闭环包已被上方预检 409 挡住）
      if (this.bidService?.invalidateResultsForRuling) {
        await this.bidService.invalidateResultsForRuling(tx, projectId, supplierName);
      }
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '评标委员会', target: supplierName,
          action: '废标复议表决：推翻废标，恢复参评资格', result: `${counts}——已恢复该供应商参评资格；如评标结果此前已生成将一并作废，请重新生成`, riskFlag: '高',
        },
      });
      return;
    }
    // tie_deadlock：无状态写，维持废标现状（安全网在），须组长重新召集表决（B3 允许重发）
    await tx.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '评标委员会', target: supplierName,
        action: '废标复议表决平票未决', result: `${counts}——组长未投票或弃权，维持废标现状，须重新召集表决`, riskFlag: '高',
      },
    });
  }

  /** 查询项目动议列表（收口：非组长不见逐人投票明细） */
  async listMotions(userId: string, projectId: string) {
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '不是项目评标专家', code: 'NOT_PROJECT_EXPERT' });
    const motions = await this.prisma.bidMotion.findMany({
      where: { projectId },
      include: { votes: true },
      orderBy: { createdAt: 'desc' },
    });
    // 合格投票权集合（正选∧未婉拒）——votedCount 分子与 quorum 同源
    const eligible = await this.prisma.bidExpert.findMany({
      where: { projectId, expertRole: '正选', invitationStatus: { not: 'declined' } },
      select: { id: true },
    });
    const eligibleIds = new Set(eligible.map(e => e.id));
    return motions.map(m => this.stripMotionVotesForExpert(m, expert.id, !!expert.isLead, eligibleIds));
  }

  /** 专家间可见性收口：非组长不返回逐人投票明细（votes）。
   * voting 期仅本人票 + 已投人数（防从众引导）；closed 后公布三向计数与结果（记名表决结果披露）。
   * 组长保留 votes（催促未投/主持表决需要）。派生字段（myVote/votedCount/计数）两组长均返回，前端统一消费。 */
  private stripMotionVotesForExpert<
    T extends { status: string; votes: Array<{ expertId: string; vote: string }> },
  >(motion: T, expertId: string, isLead: boolean, eligibleVoterIds?: Set<string>) {
    const { votes, ...rest } = motion;
    const derived = {
      myVote: votes.find(v => v.expertId === expertId)?.vote ?? null,
      // 分子口径对齐（终审收尾 #6）：votedCount 只计合格票（正选∧未婉拒，与 closeMotion
      // quorum 同谓词）——候补/婉拒存量票不凑「已投」数，防仪表盘看似达标而后端 400
      votedCount: eligibleVoterIds ? votes.filter(v => eligibleVoterIds.has(v.expertId)).length : votes.length,
      ...(rest.status === 'voting'
        ? {}
        : {
            approveCount: votes.filter(v => v.vote === 'approve').length,
            rejectCount: votes.filter(v => v.vote === 'reject').length,
            abstainCount: votes.filter(v => v.vote === 'abstain').length,
          }),
    };
    return isLead ? { ...motion, ...derived } : { ...rest, ...derived };
  }

  // 评审待办：跨项目聚合

  /** 汇总当前专家所有活跃项目的动议(投票中)与异议工单 */
  async getMyTasks(userId: string) {
    const records = await this.prisma.bidExpert.findMany({
      where: { userId, project: { stage: { in: ['OPENING', 'EVALUATING'] } } },
      select: { id: true, expertName: true, isLead: true, projectId: true, expertRole: true, invitationStatus: true, project: { select: { name: true, stage: true } } },
    });
    if (records.length === 0) return { motions: [], disputes: [], projects: [] };

    const projectIds = [...new Set(records.map(r => r.projectId))];
    const expertIds = records.map(r => r.id);

    // 每个项目的正选委员总数（用于表决进度「已投/应投」）——
    // 分母口径与 closeMotion quorum 同源：剔除已婉拒正选（终审收尾 #3，避免展示口径与后端闸门分叉）
    const voterCounts = await this.prisma.bidExpert.groupBy({
      by: ['projectId'],
      where: { projectId: { in: projectIds }, expertRole: '正选', invitationStatus: { not: 'declined' } },
      _count: { _all: true },
    });
    // 合格投票权集合（分子 votedCount 同源谓词，终审收尾 #6）
    const eligibleRows = await this.prisma.bidExpert.findMany({
      where: { projectId: { in: projectIds }, expertRole: '正选', invitationStatus: { not: 'declined' } },
      select: { id: true, projectId: true },
    });
    const eligibleByProject = new Map<string, Set<string>>();
    for (const row of eligibleRows) {
      const set = eligibleByProject.get(row.projectId) ?? new Set<string>();
      set.add(row.id);
      eligibleByProject.set(row.projectId, set);
    }
    const projectMap = new Map(records.map(r => [r.projectId, {
      name: r.project.name,
      stage: r.project.stage,
      totalVoters: voterCounts.find(v => v.projectId === r.projectId)?._count._all ?? 0,
    }]));

    const [motions, disputes] = await Promise.all([
      this.prisma.bidMotion.findMany({
        where: { projectId: { in: projectIds }, status: { in: ['voting', 'closed'] } },
        include: { votes: true },
        orderBy: { createdAt: 'desc' },
      }),
      // 收口：待办只聚合本人工单（偏差组均值不可跨专家可见）
      this.prisma.expertDispute.findMany({
        where: { projectId: { in: projectIds }, expertId: { in: expertIds } },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    // 收口：非组长剥离逐人 votes（per-project 专家身份不同）
    const recByProject = new Map(records.map(r => [r.projectId, r]));

    return {
      projects: records.map(r => ({
        projectId: r.projectId,
        projectName: r.project.name,
        stage: r.project.stage,
        myExpertId: r.id,
        isLead: r.isLead,
      })),
      motions: motions.map(m => ({
        ...this.stripMotionVotesForExpert(m, recByProject.get(m.projectId)!.id, !!recByProject.get(m.projectId)!.isLead, eligibleByProject.get(m.projectId)),
        projectName: projectMap.get(m.projectId)?.name ?? '',
        projectStage: projectMap.get(m.projectId)?.stage ?? '',
        totalVoters: projectMap.get(m.projectId)?.totalVoters ?? 0,
        // 表决入口收口（2026-11-12 终审）：与 castVote 成员闸同口径——候补递补前/已婉拒正选
        // 不渲染投票按钮（后端仍硬拦，此处是 UX 面；旁听可见投票进度）
        canVote: (() => { const r = recByProject.get(m.projectId)!; return r.expertRole === '正选' && r.invitationStatus !== 'declined'; })(),
      })),
      disputes: disputes.map(d => ({
        ...d,
        projectName: projectMap.get(d.projectId)?.name ?? '',
        projectStage: projectMap.get(d.projectId)?.stage ?? '',
      })),
    };
  }

  /* 数字证书与评标报告电子签名（A-152：专家=企业内部人员，平台自签 SM2 软证书） */

  /** 本人 ACTIVE 证书（U盾/软证书管理；无则 cert=null） */
  async getMyCert(userId: string) {
    const cert = await this.prisma.expertCert.findFirst({
      where: { userId, bindingStatus: 'ACTIVE' },
      orderBy: { boundAt: 'desc' },
    });
    return { cert: cert ?? null };
  }

  /**
   * 绑定专家数字证书（供应商 bindCert 范式复制）。
   * 校验链：公钥格式（04+128hex，与验签同一口径）→ DN 的 CN 归一化后须与专家姓名一致（人名精确相等，
   * 非企业名包含式）→ certSn 全局占用。成功事务：旧 ACTIVE 证书置 REVOKED（一证一 ACTIVE）→ 建/复用证书行。
   */
  async bindCert(userId: string, input: BindExpertCertDto) {
    const { certSn, certDn, publicKey, alg } = input;
    if (!certSn || !certDn || !publicKey) {
      throw new BadRequestException({ error: '请填写完整证书信息', code: 'MISSING_FIELDS' });
    }
    if (!this.signatureService.isValidPublicKey(publicKey)) {
      throw new BadRequestException({ error: 'SM2 公钥格式无效（须为 04 开头的 130 位十六进制）', code: ERR_PUBLIC_KEY_INVALID });
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { displayName: true, username: true },
    });
    const expertName = user?.displayName || user?.username || '';
    // B1：名源集合——displayName/username + 该专家历史评委名（BidExpert.expertName 任一）
    const aliasNames = await this.prisma.bidExpert.findMany({
      where: { userId }, select: { expertName: true }, distinct: ['expertName'], take: 20,
    }).then(rows => rows.map(r => r.expertName)).catch(() => [] as string[]);
    const cn = extractDnCn(certDn);
    const norm = normalizeExpertCn;
    const matched = !cn ? false
      : [expertName, ...aliasNames].some(n => n && norm(cn) === norm(n));
    if (!matched) throw new BadRequestException({ error: '证书主体(CN)与专家姓名不一致', code: 'CERT_DN_MISMATCH' });

    const existing = await this.prisma.expertCert.findUnique({ where: { certSn } });
    if (existing && (existing.bindingStatus === 'ACTIVE' || existing.userId !== userId)) {
      throw new ConflictException({ error: '该证书序列号已被绑定', code: 'CERT_SN_EXISTS' });
    }

    const now = new Date();
    try {
      const cert = await this.prisma.$transaction(async (tx) => {
        // 一证一 ACTIVE：旧 ACTIVE 证书先 REVOKED（同一专家）
        await tx.expertCert.updateMany({
          where: { userId, bindingStatus: 'ACTIVE' },
          data: { bindingStatus: 'REVOKED', revokedAt: now },
        });
        // certSn 列全局唯一：本人已撤销的同号证书复用原行置回 ACTIVE，否则新建
        return existing
          ? await tx.expertCert.update({
              where: { id: existing.id },
              data: { certDn, publicKey, alg: alg ?? 'SM2', bindingStatus: 'ACTIVE', boundAt: now, revokedAt: null },
            })
          : await tx.expertCert.create({
              data: { userId, certSn, certDn, publicKey, alg: alg ?? 'SM2' },
            });
      });
      return { cert };
    } catch (err: any) {
      // 并发竞态（镜像供应商 bindCert）：两请求双双越过 findUnique 前置检查后
      // 在 certSn @unique 上撞 P2002 → 转 409 锁定语义，杜绝裸 500
      if (err?.code === 'P2002') {
        throw new ConflictException({ error: '该证书序列号已被绑定', code: 'CERT_SN_EXISTS' });
      }
      throw err;
    }
  }

  /** 电子签名载荷：下发 canonical 串（专家对此串做 SM2 签名，验证期服务端重算比对） */
  async getEsignPayload(userId: string, projectId: string) {
    await this.assertRoomUnlocked(projectId, userId); // 报告电子签名属评标核心动作，口令闸不可绕过
    const { expert, packet } = await this.assertEsignable(userId, projectId);
    const payload = buildExpertEsignCanonical({
      purpose: 'report_esign',
      projectId,
      bidExpertId: expert.id,
      userId,
      expertName: expert.expertName,
      packetSha256: packet.sha256,
      packetGeneratedAt: packet.generatedAt.toISOString(),
    });
    return { payload, packetSha256: packet.sha256 };
  }

  /**
   * 提交评标报告电子签名：门控（本人正选 + 签字包已生成 + PENDING）→ ACTIVE 证书 SM2 验签
   * → 事务内原子抢占（PENDING→SIGNED，防并发双签）写 esignature/esignatureAt → 闭环判定（与主持端登记同闸）。
   */
  async esignReport(userId: string, projectId: string, dto: ExpertEsignDto) {
    await this.assertRoomUnlocked(projectId, userId); // 报告电子签名属评标核心动作，口令闸不可绕过
    const { expert, packet } = await this.assertEsignable(userId, projectId);

    const cert = await this.prisma.expertCert.findFirst({
      where: { userId, bindingStatus: 'ACTIVE' },
      orderBy: { boundAt: 'desc' },
    });
    if (!cert) {
      throw new BadRequestException({ error: '尚未绑定有效数字证书，请先绑定证书后重试', code: 'EXPERT_CERT_NOT_ACTIVE' });
    }

    // 验签对象 = 服务端重算 canonical（绑入签字包指纹，重生成即失效；不信任客户端自报载荷）
    const canonical = buildExpertEsignCanonical({
      purpose: 'report_esign',
      projectId,
      bidExpertId: expert.id,
      userId,
      expertName: expert.expertName,
      packetSha256: packet.sha256,
      packetGeneratedAt: packet.generatedAt.toISOString(),
    });
    if (!this.signatureService.verify(canonical, dto.signature, cert.publicKey)) {
      throw new BadRequestException({ error: '电子签名验证失败，请对最新载荷重新签名', code: 'EXPERT_ESIGN_INVALID' });
    }

    const now = new Date();
    const esignature: ExpertEsignatureRecord = {
      v: 1,
      payload: canonical,
      signature: dto.signature,
      algorithm: 'SM2/SM3',
      certSn: cert.certSn,
      verifiedAt: now.toISOString(),
    };
    await this.prisma.$transaction(async (tx) => {
      const project = await lockAndReassertStage(tx, projectId, 'EVALUATING');
      // TOCTOU 加固（评审 Important）：锁内重读签字包指纹——载荷/验签所用 sha256 若已被重生成替换，
      // 旧周期签名不得落进新包周期（新 PENDING 被旧签名满足）→ 作废重取
      const lockedPacket = await tx.bidSignPacket.findUnique({ where: { projectId }, select: { sha256: true } });
      if (!lockedPacket || lockedPacket.sha256 !== packet.sha256) {
        throw new BadRequestException({ error: '签字包已重新生成，请重新获取签署内容', code: 'ESIGN_PACKET_MISMATCH' });
      }
      // 原子抢占：仅 PENDING 可签署（与 register 登记同款），count=0 即已签/已登记 → 幂等 400
      const updated = await tx.bidExpert.updateMany({
        where: { id: expert.id, projectId, signStatus: 'PENDING' },
        data: {
          signStatus: 'SIGNED',
          signStatusAt: now,
          signRegisteredBy: userId,
          esignature: esignature as unknown as Prisma.InputJsonValue,
          esignatureAt: now,
        },
      });
      if (updated.count === 0) {
        throw new BadRequestException({ error: '当前签字状态不可电子签名（已登记或已闭环）', code: 'NOT_SIGNABLE' });
      }

      const stamp = createIntegrityStamp(userId, 'expert-report-esign', expert.id);
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: now, role: '评标专家', target: expert.expertName,
          action: '评标报告电子签名（专家本人）',
          result: `证书 SN：${cert.certSn}（签字包指纹 ${packet.sha256.slice(0, 16)}…，审计戳 ${stamp.sig.slice(0, 16)}…）`,
          riskFlag: '无',
          operatorId: userId, operatorRole: 'bid_expert',
        },
      });

      // 闭环判定与主持端登记同闸（共享 util；本路 operatorRole=bid_expert）
      await closeSignLoopIfDone(tx, projectId, userId, { projectName: project.name, operatorRole: 'bid_expert' });
    });

    const closedPacket = await this.prisma.bidSignPacket.findUnique({
      where: { projectId },
      select: { closedAt: true },
    });
    return {
      signed: true,
      signStatus: 'SIGNED' as const,
      signStatusAt: now.toISOString(),
      esignature: { algorithm: esignature.algorithm, certSn: esignature.certSn, verifiedAt: esignature.verifiedAt },
      closed: closedPacket?.closedAt != null,
    };
  }

  /** 私有：电子签名门控——本人正选 BidExpert + 签字包已生成 + signStatus=PENDING（载荷/提交同前置） */
  private async assertEsignable(userId: string, projectId: string) {
    const expert = await this.prisma.bidExpert.findFirst({ where: { userId, projectId } });
    if (!expert) throw new ForbiddenException({ error: '您不是该项目的评标专家', code: 'NOT_PROJECT_EXPERT' });
    if (expert.expertRole !== '正选') {
      throw new BadRequestException({ error: '候补专家不参与签字', code: 'SIGN_EXPERT_NOT_FORMAL' });
    }
    const packet = await this.prisma.bidSignPacket.findUnique({ where: { projectId } });
    if (!packet) {
      throw new ConflictException({ error: '签字包尚未生成，无法电子签名', code: 'SIGN_PACKET_NOT_GENERATED' });
    }
    if (expert.signStatus !== 'PENDING') {
      throw new BadRequestException({ error: '当前签字状态不可电子签名（已登记或已闭环）', code: 'NOT_SIGNABLE' });
    }
    return { expert, packet };
  }

  /* ══ 平板配对码（TAB-SYNC-01；2026-09-22 迁移制演进为配对制）：票据免闸4解锁 + 密码重证 + 留档照证据 ══
   * 语义：同人「双端并存」而非会话迁移——桌面保持唯一全量会话，claim 走
   * ExpertPairingRegistry 登记 + 受限 JWT（scope=tablet-pairing），不轮换 webSessionId、
   * 不经过 login 的 checkExpertSeatLock（闸4 评标期登录锁定）。设计评审结论（沿用迁移制）：
   * 纯票据是 bearer 凭证，两专家互扫即评分归因失真，故领取必须密码重证；
   * 留档照为检测级证据（检测≠识别），威慑与事后审计用，不作为身份闸。 */

  private readonly TRANSFER_TTL_SECONDS = 90;

  /** 签发配对码：核验全齐 + 口令已验 + 有活动会话；90s 单次，Redis 原子 */
  async issuePairingTicket(userId: string, projectId: string) {
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!project || project.stage !== 'EVALUATING') {
      throw new BadRequestException({ error: '项目不在评标中，不能配对平板', code: 'NOT_EVALUATING' });
    }
    const expert = await this.prisma.bidExpert.findFirst({
      where: { projectId, userId },
      select: { id: true, expertName: true, signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true },
    });
    if (!expert) throw new ForbiddenException({ error: '专家不在该项目', code: 'NOT_PROJECT_EXPERT' });
    if (!(expert.signedIn && expert.avoidanceConfirmed && expert.aiConsentConfirmed)) {
      throw new BadRequestException({ error: '身份核验未完成，不能配对平板', code: 'VERIFY_INCOMPLETE' });
    }
    await this.assertRoomUnlocked(projectId, userId); // 评标室口令已验（未启用口令的项目恒放行）
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { webSessionId: true } });
    if (!user?.webSessionId) throw new ConflictException({ error: '当前无活动会话，无法配对', code: 'NO_SESSION' });
    if (!this.redis) throw new ServiceUnavailableException('暂时无法生成配对码，请稍后重试或联系系统维护人员');
    const ticket = randomBytes(32).toString('base64url');
    const ticketId = randomBytes(8).toString('hex');
    const payload = JSON.stringify({ userId, expertId: expert.id, expertName: expert.expertName, projectId, sid: user.webSessionId, ticketId });
    await this.redis.set(`expert-transfer:${ticket}`, payload, 'EX', this.TRANSFER_TTL_SECONDS);
    await this.redis.set(`expert-transfer-status:${ticketId}`, JSON.stringify({ userId, status: 'pending' }), 'EX', 180);
    await this.prisma.bidSupervisionLog.create({
      data: { projectId, time: new Date(), role: '评标专家', target: expert.expertName, action: '平板配对码签发', result: `有效期 ${this.TRANSFER_TTL_SECONDS}s 单次使用；扫码领取需输入登录密码`, riskFlag: '无' },
    }).catch(() => {});
    return { ticket, ticketId, expiresInSeconds: this.TRANSFER_TTL_SECONDS };
  }

  /** 配对码状态（@Public 轮询：配对码单次且 90s 短时效——桌面 QR 弹窗轮询 pending→paired；
   *  配对制下桌面会话不亡，仍保留 @Public 免 token 形态与迁移制一致）
   *  ticketId 为 16 hex 随机且短时效，仅暴露 pending/paired/expired，无敏感信息。 */
  async pairingTicketStatus(ticketId: string) {
    if (!this.redis) throw new ServiceUnavailableException('暂时无法查询配对状态，请稍后重试或联系系统维护人员');
    const raw = await this.redis.get(`expert-transfer-status:${ticketId}`);
    if (!raw) return { status: 'expired' as const };
    const parsed = JSON.parse(raw) as { status: string };
    return { status: parsed.status as 'pending' | 'paired' | 'expired' };
  }

  /** 配对留档照登记（检测级证据；skipped=摄像头不可用跳过——如实留痕）
   *  严版（2026-09-23，迁移制沿用）：签到无留档照者（transferPhotoPendingAt 非空）skipped
   *  必须有主持人豁免（transferPhotoExemptAt），否则 403 PHOTO_REQUIRED_FOR_TRANSFER——
   *  服务端权威，前端隐藏只是 UX。
   *  2026-11-18 生产 bug 修复：照片三件套落 BidExpert（此前 photoAssetId 收下即丢——照片上传成
   *  孤儿 FileAsset，:3007 留档照区无处可显）。证据只增不灭：跳过/未拍不触碰旧照，仅新照片覆盖。 */
  async recordPairingPhoto(userId: string, projectId: string, dto: { photoAssetId?: string | null; occlusion?: 'passed' | 'unchecked' | null; skipped?: boolean }) {
    const expert = await this.prisma.bidExpert.findFirst({
      where: { projectId, userId },
      select: { id: true, expertName: true, transferPhotoPendingAt: true, transferPhotoExemptAt: true },
    });
    if (!expert) throw new ForbiddenException({ error: '专家不在该项目', code: 'NOT_PROJECT_EXPERT' });
    if (dto.skipped && expert.transferPhotoPendingAt && !expert.transferPhotoExemptAt) {
      throw new ForbiddenException({
        error: '您的签到未留档照，配对留档照不可跳过——请拍摄，或由主持人现场确认豁免',
        code: 'PHOTO_REQUIRED_FOR_TRANSFER',
      });
    }
    // 拍照留痕：镜像 signIn 路径三验（存在+类目+归属本人，2026-11-18 评审）——
    // 落库即成 :3007 核验矩阵权威证据，防塞他人资产/伪 id 污染证据面
    if (dto.photoAssetId) {
      const asset = await this.prisma.fileAsset.findUnique({ where: { id: dto.photoAssetId } });
      if (!asset || asset.category !== 'expert_signin_photo' || asset.uploaderId !== userId) {
        throw new BadRequestException({ error: '配对留档照无效，请重新拍摄上传', code: 'INVALID_PAIRING_PHOTO' });
      }
    }
    await this.prisma.bidExpert.update({
      where: { id: expert.id },
      data: {
        transferPhotoPendingAt: null,
        ...(dto.photoAssetId
          ? { transferPhotoAssetId: dto.photoAssetId, transferPhotoAt: new Date(), transferPhotoOcclusion: dto.occlusion ?? null }
          : {}),
      },
    });
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '评标专家', target: expert.expertName,
        action: '平板配对留档照',
        result: dto.skipped || !dto.photoAssetId
          ? `配对后未拍摄留档照（${dto.skipped ? '跳过' : '未提供'}${expert.transferPhotoExemptAt ? '——主持人已豁免' : ''}）`
          : `配对后留档照已拍摄（遮挡检测：${dto.occlusion === 'passed' ? '通过' : dto.occlusion === 'unchecked' ? '未运行' : '未记录'}）`,
        riskFlag: dto.skipped || !dto.photoAssetId ? '低' : '无',
      },
    }).catch(() => {});
    return { ok: true };
  }

  /** 配对留档照状态（严版 2026-09-23）：pair 页轮询豁免解锁 */
  async pairingPhotoStatus(userId: string, projectId: string) {
    const expert = await this.prisma.bidExpert.findFirst({
      where: { projectId, userId },
      select: { transferPhotoPendingAt: true, transferPhotoExemptAt: true },
    });
    if (!expert) throw new ForbiddenException({ error: '专家不在该项目', code: 'NOT_PROJECT_EXPERT' });
    return {
      photoRequired: !!expert.transferPhotoPendingAt,
      exempted: !!expert.transferPhotoExemptAt,
    };
  }

  /** 当前活动配对（桌面全量会话专用）：「已配对」徽章与解除按钮的数据源。
   *  registry.getActive 经反向索引 expert-pairing:active:{eid}:{pid} 取当前唯一活动配对；
   *  无配对 → { device: null, pairedAt: null }（与未配对态区分于 404——桌面轮询友好）。
   *  不入 PAIRING_ALLOWED 写面白名单：平板侧持 scoped 令牌不得改配对（解绑归桌面）。 */
  async getPairing(userId: string, projectId: string) {
    const expert = await this.prisma.bidExpert.findFirst({
      where: { projectId, userId },
      select: { id: true },
    });
    if (!expert) throw new ForbiddenException({ error: '专家不在该项目', code: 'NOT_PROJECT_EXPERT' });
    if (!this.pairingRegistry) throw new ServiceUnavailableException('暂时无法查询配对状态，请稍后重试或联系系统维护人员');
    const active = await this.pairingRegistry.getActive(expert.id, projectId);
    // TAB-SYNC-02 P2-3：聚合配对在线态（网关 scoped 连接表；WS pairing:presence 事件驱动 live
    // 更新）。无活动配对恒 false——吊销即踢连接（P2-2），true 只会是踢除竞态的瞬态假象
    if (!active) return { device: null, pairedAt: null, online: false };
    return { device: active.device, pairedAt: active.pairedAt, online: this.gateway?.isPairingOnline?.(expert.id) ?? false };
  }

  /** 桌面端主动解除配对：吊销活动配对（平板下一请求 401 PAIRING_REVOKED）+ 监督日志。
   *  无活动配对 → 幂等 { ok: true }（不写日志）；revoke 与 getActive 间的竞态窗内条目
   *  消失（TTL 到期）→ revoke 返回 null，同样静默幂等。桌面会话不受任何影响。 */
  async unpair(userId: string, projectId: string, reason?: string) {
    const expert = await this.prisma.bidExpert.findFirst({
      where: { projectId, userId },
      select: { id: true, expertName: true },
    });
    if (!expert) throw new ForbiddenException({ error: '专家不在该项目', code: 'NOT_PROJECT_EXPERT' });
    if (!this.pairingRegistry) throw new ServiceUnavailableException('暂时无法解除平板配对，请稍后重试或联系系统维护人员');
    const active = await this.pairingRegistry.getActive(expert.id, projectId);
    if (!active) return { ok: true };
    const revoked = await this.pairingRegistry.revoke(active.pairingId);
    if (revoked) {
      await this.prisma.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '评标专家', target: expert.expertName,
          action: '平板解除配对',
          result: reason?.trim() ? `桌面端主动解除配对（${reason.trim()}）` : '桌面端主动解除配对',
          riskFlag: '无',
        },
      }).catch(() => {});
      // TAB-SYNC-02 P2-2 接线：即时断连——项目房广播 pairing:revoked（平板收事件断开/
      // 回配对页）+ 直接踢除 scoped socket（主持端远程解绑 bid-pairing.service 同款）
      this.gateway?.notifyPairingRevoked?.(projectId, expert.id);
      this.gateway?.kickPairingSockets?.(expert.id);
    }
    return { ok: true };
  }
}
