import { AnnouncementType, ScoreCategory } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/**
 * 步骤分析·过程数据装配层（2026-12-07 用户裁定「全做」：分析不得浮于表面——
 * 每阶段按真实链路表实时装配「关键事实 / 过程时间线 / 名单 / 数据侧结论素材」，
 * 快照字段只在无链路数据时兜底）。
 *
 * 契约：analyzeStepInner 把这里的四类素材 + 材料摘要 + 合规要点交给 LLM，按固定
 * 四段式出字（过程综述→关键事实→结论与判断→核对与整改）。铁律：素材里没有的
 * 数字/名单/时间不得出现在分析里，无记录的事项由 LLM 如实写「无记录」。
 */

export interface StageSourceData {
  /** 关键事实行（第二段素材）：一行一个事实对象/结果，稳定有序 */
  facts: string[];
  /** 过程时间线行（第一段素材）：何时发生了什么（含操作人），时间正序 */
  timeline: string[];
  /** 名单类可读文本（第二段专用：专家名册等）；无名单类数据时省略 */
  roster?: string;
  /** 数据侧结论素材（第三段素材）：程序按过程数据直接得出的判断（流标事实、
   * 确认率、缺口计数等）；只从已有数据正向得出，不编「缺失结论」——缺项交给
   * LLM 第四段对照材料清单与合规要点核对 */
  conclusions: string[];
}

/** 步骤分析可见的 PMI 字段（宽松结构类型：服务端加载的整行直接传入） */
export interface StepPmiLike {
  procurementMethod?: string | null;
  projectCode?: string | null;
  evaluationMethod?: string | null;
  budgetAmount?: unknown;
  hasProcurementDemand?: boolean | null;
  demandProcurementTitle?: string | null;
  demandBudgetAmount?: unknown;
  demandSupplierReqs?: string | null;
  demandProjectReason?: string | null;
  demandRequesterName?: string | null;
  demandDepartment?: string | null;
  requesterName?: string | null;
  requesterDepartment?: string | null;
  projectReason?: string | null;
  supplierRequirements?: string | null;
  procurementOrganizationForm?: string | null;
  projectOverview?: string | null;
  bidOpeningTime?: string | null;
  invitedSuppliers?: string | null;
  expertInfo?: string | null;
  awardedSupplier?: string | null;
  biddingUnits?: string | null;
  contractAmount?: unknown;
  contractNumber?: string | null;
}

export interface AssembleStageCtx {
  projectId: string;
  stageKey: string;
  /** 已解析的实际轮次（analyzeStep 侧保证 ≥1） */
  round: number;
  project: StepPmiLike;
  /** 该阶段该轮的附件（含上传时间与操作人，供时间线） */
  attachments: Array<{
    fileName: string;
    createdAt?: Date | string | null;
    uploadedBy?: { displayName: string | null } | null;
  }>;
}

/** 本步骤装配所需的 Prisma 委托（结构类型：单测可整桩替换） */
type StepPrisma = Pick<
  PrismaService,
  | 'bidProject' | 'bidExpert' | 'expertInvitationLog' | 'auditLog'
  | 'invitationRsvp' | 'announcement' | 'announcementHistory'
  | 'bidSupplier' | 'bidEvaluationResult' | 'bidRound' | 'bidInvalidBid'
  | 'bidOpeningSession' | 'expertDispute' | 'bidClarification'
  | 'awardLetterDelivery' | 'contract' | 'bidScoreItem' | 'bidScorePoint'
>;

/**
 * 阶段应提供材料清单（P2 材料核对维）：与前端 project-detail-panel 的
 * STAGE_REQUIRED_MATERIALS 镜像——阶段清单调整时两处同步。
 */
export const STAGE_REQUIRED_MATERIALS: Record<string, string[]> = {
  PROCUREMENT_DEMAND: ['采购需求审批表', '业务部门需求说明', '市场调研情况'],
  INITIATION: ['采购立项申请表', '预算及资金来源证明', '采购方式论证意见（如适用）'],
  TENDER_DOCUMENT: ['采购文件（.docx）', '评分标准及评审办法'],
  SUPPLIER_INVITATION: ['供应商邀请名单', '邀请通知发送记录'],
  PUBLIC_ANNOUNCEMENT: ['采购公告发布稿', '公告附件（如有）'],
  EXPERT_SELECTION: ['专家抽取方案（专业配额）', '专家确认及回避声明记录'],
  BID_EVALUATION: ['开标记录', '评标报告及评标签字材料（回流包）'],
  AWARD_DECISION: ['评标报告', '定标审批表', '中标通知书'],
  CONTRACT: ['合同文件', '合同签署及履约资料'],
  DIRECT_PURCHASE_FILING: ['直接采购备案表', '备案佐证资料（商谈报告/确认单/通知书/合同书）'],
};

/* ── 标签映射（分析文案禁裸枚举：所有枚举值出字前必须过映射） ── */

const BP_STAGE_LABELS: Record<string, string> = {
  DOWNLOAD: '标书下载', SUBMIT: '投标递交', OPENING: '开标中',
  EVALUATING: '评标中', ARCHIVED: '已归档', ABORTED: '已流标',
};
const EXPERT_INVITE_LABELS: Record<string, string> = {
  pending: '待回复', confirmed: '已确认', declined: '已婉拒',
};
const EXTRACT_MODE_LABELS: Record<string, string> = {
  specialty_match: '专业匹配', random: '随机抽取', merit_best: '择优抽取',
};
const EXPERT_LOG_ACTION_LABELS: Record<string, string> = {
  NOTIFIED: '邀请通知已发送', RESPONDED: '回执', AUTO_DECLINED: '超时未回复自动弃权',
  STAFF_MARKED: '经办代变更', PROMOTED: '递补转正', SWAP_OUT: '替换换出', SWAP_IN: '替换换入',
};
const RSVP_STATUS_LABELS: Record<string, string> = {
  PENDING: '待确认', ACCEPTED: '已确认参加', DECLINED: '已放弃',
};
const ROUND_TYPE_LABELS: Record<string, string> = {
  negotiation: '谈判', final_quote: '最终报价', sealed_auction: '密封竞价',
};
const ROUND_STATUS_LABELS: Record<string, string> = {
  pending: '未开始', open: '进行中', sealed: '已密封', published: '已公布', closed: '已关闭',
};
const ANN_ACTION_LABELS: Record<string, string> = {
  CREATE: '创建', PUBLISH: '发布', UPDATE: '编辑', UNPUBLISH: '下架', ARCHIVE: '归档', DELETE: '删除',
};
const ANN_TYPE_LABELS: Record<string, string> = {
  BID_NOTICE: '招标公告', ADDENDUM: '补遗公告', PREQUAL_NOTICE: '资格预审公告', PRE_WIN_NOTICE: '预成交公示',
  WIN_NOTICE: '成交公告', CONTRACT_NOTICE: '合同公告', PERFORMANCE_NOTICE: '履约结果公告',
  FAILED_BID_NOTICE: '流标公告', WIN_BID_NOTICE: '中标公告', CLARIFY_NOTICE: '澄清修改公告',
};
const CONTRACT_STATUS_LABELS: Record<string, string> = {
  drafting: '起草中', internal_review: '内审中', approved_for_signing: '待签署',
  signed: '已签署', performing: '履行中', accepted: '已验收', terminated: '已终止',
};
/** 评标办法枚举 → 法定名（evaluation-method.config.ts 同口径；PMI 自由文本原样透传） */
const EVAL_METHOD_LABELS: Record<string, string> = {
  comprehensive: '综合评估法', lowest_price: '最低价法', qualified_lowest_price: '经评审的最低价法',
  manual: '人工评定', none: '不评分',
};
/** 不经公告公示环节的采购方式（2026-10-20 谈判口径：采购邀请书替代公告位） */
const NO_NOTICE_METHODS = ['谈判采购', '邀请招标', '直接采购'];
/** 评分标准配齐判定用的类别集合（与 ScoreStandardValidator 同口径） */
const PASS_FAIL_CATEGORIES = new Set<ScoreCategory>([ScoreCategory.QUALIFICATION, ScoreCategory.RESPONSIVE]);
const SCORING_CATEGORIES = new Set<ScoreCategory>([ScoreCategory.BUSINESS, ScoreCategory.TECHNICAL, ScoreCategory.PRICE]);

const fmt = (d: Date | string | null | undefined) =>
  d == null ? '' : new Date(d).toISOString().slice(0, 16).replace('T', ' ');
const num = (v: unknown): number | null => (v == null ? null : Number(v));
const yuan = (v: unknown): string | null => {
  const n = num(v);
  return n == null || Number.isNaN(n) ? null : n.toLocaleString('zh-CN');
};
const cell = (v: unknown) => String(v ?? '').replace(/[\r\n]+/g, '、').trim();

/**
 * 专家名册快照（PMI.expertInfo，`姓名|公司|专业|职称|角色` 每行一人）→ 可读文本。
 * 无链路数据（BidExpert）时的兜底名册；导出供分析指纹测试复用同一转换。
 */
export function formatExpertSnapshotRoster(raw: string): string {
  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const p = line.split('|');
      const [name, org, spec, title, role] = [p[0], p[1], p[2], p[3], p[4]].map((s) => (s ?? '').trim());
      const segs = [org, spec, title, role].filter(Boolean);
      return segs.length > 0 ? `${name}（${segs.join('/')}）` : name;
    })
    .join('、');
}

/** 该轮 BidProject（多行同轮取最新——流标重启旁路懒建语义） */
async function resolveRoundBp(prisma: StepPrisma, projectId: string, round: number) {
  return prisma.bidProject.findFirst({
    where: { projectManagementItemId: projectId, round },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
}

/* ─────────────────────── 各阶段装配 ─────────────────────── */

async function assembleExpertSelection(prisma: StepPrisma, ctx: AssembleStageCtx): Promise<StageSourceData> {
  const facts: string[] = [];
  const timeline: string[] = [];
  const conclusions: string[] = [];
  const bp = await resolveRoundBp(prisma, ctx.projectId, ctx.round);

  if (bp) {
    // 真实评委表（最终班子：角色/回执/签到全量透出——快照会冻结在抽取确认时刻，这里永远读实时值）
    const roster = await prisma.bidExpert.findMany({
      where: { projectId: bp.id },
      orderBy: { createdAt: 'asc' },
      select: {
        expertName: true, major: true, expertRole: true, isLead: true,
        isPurchaserRepresentative: true, invitationStatus: true, signedIn: true, source: true,
        user: { select: { company: true, department: { select: { name: true } }, expertProfile: { select: { title: true } } } },
      },
    });
    if (roster.length > 0) {
      const roleOf = (e: (typeof roster)[number]) =>
        e.isPurchaserRepresentative ? '需求方代表' : e.expertRole === '候补' ? '候补' : e.isLead ? '正选·组长' : '正选';
      const rank = (e: (typeof roster)[number]) => (e.isLead ? 0 : e.expertRole === '候补' ? 2 : 1);
      const ordered = [...roster].sort((a, b) => rank(a) - rank(b)); // 稳定排序保留组内先后
      const rosterText = ordered
        .map((e) => {
          const segs = [
            cell(e.user?.company || e.user?.department?.name),
            cell(e.major),
            cell(e.user?.expertProfile?.title),
            roleOf(e),
            EXPERT_INVITE_LABELS[e.invitationStatus] ?? e.invitationStatus,
            ...(e.signedIn ? ['已签到'] : []),
            ...(e.source === 'RE_EXTRACT' ? ['补抽'] : []),
          ].filter(Boolean);
          return `${cell(e.expertName)}（${segs.join('/')}）`;
        })
        .join('、');
      const byStatus = (s: string) => roster.filter((e) => e.invitationStatus === s).length;
      const countRole = (fn: (e: (typeof roster)[number]) => boolean) => roster.filter(fn).length;
      facts.push(`评委名册（实时，共 ${roster.length} 人）：${rosterText}`);
      conclusions.push(
        `最终评委会 ${roster.length} 人：组长 ${countRole((e) => e.isLead)} 人、正选 ${countRole((e) => e.expertRole === '正选' && !e.isPurchaserRepresentative)} 人、候补 ${countRole((e) => e.expertRole === '候补')} 人、需求方代表 ${countRole((e) => e.isPurchaserRepresentative)} 人`,
      );
      const confirmed = byStatus('confirmed');
      const declined = byStatus('declined');
      const pending = byStatus('pending');
      conclusions.push(
        `邀请回执：确认 ${confirmed} 人、婉拒 ${declined} 人、待回复 ${pending} 人${pending > 0 ? '（尚有待回复成员，组建未完毕）' : ''}`,
      );
      if (declined > 0) conclusions.push(`婉拒 ${declined} 人已按递补/替换处置或留空缺（见过程时间线）`);
      const signed = roster.filter((e) => e.signedIn).length;
      if (signed > 0) conclusions.push(`评标签到 ${signed}/${roster.length}`);
    }
    // 邀请轨迹：通知→自答→代变更→递补→替换 全程（时间正序）
    const logs = await prisma.expertInvitationLog.findMany({
      where: { projectId: bp.id },
      orderBy: { createdAt: 'asc' },
      select: {
        action: true, actorType: true, actorName: true, fromStatus: true, toStatus: true,
        fromRole: true, toRole: true, reason: true, createdAt: true,
        bidExpert: { select: { expertName: true } },
      },
    });
    for (const log of logs) {
      const name = cell(log.bidExpert?.expertName) || '专家';
      const actionLabel = EXPERT_LOG_ACTION_LABELS[log.action] ?? log.action;
      const transition =
        log.action === 'PROMOTED' && (log.fromRole || log.toRole)
          ? `（${log.fromRole ?? '?'}→${log.toRole ?? '?'}）`
          : log.fromStatus && log.toStatus
            ? `：${EXPERT_INVITE_LABELS[log.fromStatus] ?? log.fromStatus}→${EXPERT_INVITE_LABELS[log.toStatus] ?? log.toStatus}`
            : '';
      const actor = log.actorType === 'STAFF' && log.actorName ? `（经办：${cell(log.actorName)}）` : '';
      const reason = log.reason ? `，理由：${cell(log.reason).slice(0, 60)}` : '';
      timeline.push(`${fmt(log.createdAt)} ${name} ${actionLabel}${transition}${actor}${reason}`);
    }
    // 历次抽取确认留痕（审计快照含人名与方式——不再只取最近一条的计数）
    const audits = await prisma.auditLog.findMany({
      where: { action: 'EXPERT_EXTRACTION_CONFIRMED', resourceId: bp.id },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true, details: true },
    });
    for (const a of audits) {
      const d = (a.details ?? {}) as {
        extractMode?: string | null; poolUserIds?: unknown[]; drawnUserIds?: unknown[];
        experts?: Array<{ name?: string }>; outOfCompanyWhitelist?: unknown[];
      };
      const names = (d.experts ?? []).map((e) => cell(e?.name)).filter(Boolean);
      const mode = d.extractMode ? EXTRACT_MODE_LABELS[d.extractMode] ?? d.extractMode : '未记录方式';
      timeline.push(
        `${fmt(a.createdAt)} 抽取确认：${names.length > 0 ? names.join('、') : `${d.drawnUserIds?.length ?? 0} 人`}${names.length > 0 ? ` 等 ${d.drawnUserIds?.length ?? names.length} 人` : ''}（${mode}，候选池 ${d.poolUserIds?.length ?? 0} 人）`,
      );
      if (d.outOfCompanyWhitelist && d.outOfCompanyWhitelist.length > 0) {
        facts.push(`跨公司白名单外抽中 ${d.outOfCompanyWhitelist.length} 人（告警留痕放行）`);
      }
    }
    if (roster.length === 0 && audits.length > 0) {
      conclusions.push('有抽取确认留痕但评委表已无成员（整体重抽或数据被清理），以审计留痕为准');
    }
  }

  // 兜底：无链路数据时用基本信息快照名册（快照可能冻结在抽取确认时刻，仅供参照）
  const snapshot = (ctx.project.expertInfo ?? '').trim();
  if (facts.length === 0 && snapshot) {
    facts.push(`评委名册（基本信息快照，非实时）：${formatExpertSnapshotRoster(snapshot)}`);
    conclusions.push('本项目无投标侧评委链路数据，名册取自基本信息快照（生成时刻可能早于后续回执/递补变化）');
  }
  return { facts, timeline, conclusions };
}

async function assembleSupplierInvitation(prisma: StepPrisma, ctx: AssembleStageCtx): Promise<StageSourceData> {
  const facts: string[] = [];
  const timeline: string[] = [];
  const conclusions: string[] = [];
  const bp = await resolveRoundBp(prisma, ctx.projectId, ctx.round);
  // 双 id 空间（与分析旧口径一致）：第 1 轮并集 PMI id（存量回执行落 PMI 空间）；≥2 轮只认该轮 BP
  const rsvpWhere =
    bp && ctx.round > 1
      ? { projectId: bp.id }
      : bp
        ? { projectId: { in: [bp.id, ctx.projectId] } }
        : { projectId: ctx.projectId };
  const rsvps = await prisma.invitationRsvp.findMany({
    where: rsvpWhere,
    orderBy: { createdAt: 'asc' },
    select: {
      supplierName: true, status: true, note: true, notifiedAt: true, respondedAt: true,
      respondentType: true, respondedByName: true, staffReason: true,
    },
  });
  if (rsvps.length > 0) {
    facts.push(
      `邀请与回执（共 ${rsvps.length} 家）：${rsvps
        .map((r) => {
          const proxy = r.respondentType === 'STAFF' ? `·经办代回应${r.respondedByName ? `（${cell(r.respondedByName)}）` : ''}` : '';
          const note = r.note || r.staffReason ? `；备注：${cell(r.note || r.staffReason).slice(0, 60)}` : '';
          return `${cell(r.supplierName)}（${RSVP_STATUS_LABELS[r.status] ?? r.status}${proxy}${note}）`;
        })
        .join('、')}`,
    );
    for (const r of rsvps) {
      if (r.notifiedAt) timeline.push(`${fmt(r.notifiedAt)} 向${cell(r.supplierName)}发送邀请通知`);
      if (r.respondedAt) {
        const proxy = r.respondentType === 'STAFF' ? `（经办代回应）` : r.respondentType === 'SYSTEM' ? '（超时弃权）' : '';
        timeline.push(`${fmt(r.respondedAt)} ${cell(r.supplierName)}回执：${RSVP_STATUS_LABELS[r.status] ?? r.status}${proxy}`);
      }
    }
    const accepted = rsvps.filter((r) => r.status === 'ACCEPTED').length;
    const declined = rsvps.filter((r) => r.status === 'DECLINED').length;
    const pending = rsvps.filter((r) => r.status === 'PENDING').length;
    conclusions.push(`邀请 ${rsvps.length} 家：确认参加 ${accepted} 家、放弃 ${declined} 家、待确认 ${pending} 家`);
    if (ctx.project.procurementMethod === '邀请招标') {
      conclusions.push(
        `邀请招标确认参加 ${accepted} 家${accepted >= 3 ? '（满足三家要求）' : '（不足三家，不符合邀请招标家数要求）'}`,
      );
    }
  } else if (ctx.project.invitedSuppliers?.trim()) {
    facts.push(`邀请名单（快照）：${ctx.project.invitedSuppliers.trim().slice(0, 300)}`);
  }
  return { facts, timeline, conclusions };
}

async function assembleAnnouncementStage(prisma: StepPrisma, ctx: AssembleStageCtx): Promise<StageSourceData> {
  const facts: string[] = [];
  const timeline: string[] = [];
  const conclusions: string[] = [];
  const anns = ctx.project.projectCode
    ? await prisma.announcement.findMany({
        where: { relatedProjectCode: ctx.project.projectCode },
        orderBy: { createdAt: 'desc' },
        take: 8,
        select: { id: true, title: true, type: true, status: true, publishDate: true, publicityEnd: true },
      })
    : [];
  if (anns.length > 0) {
    facts.push(
      `关联公告（最近 ${anns.length} 条）：${anns
        .map((a) => {
          const type = ANN_TYPE_LABELS[a.type] ?? a.type;
          const pub = a.publishDate ? `，${fmt(a.publishDate)}发布` : '';
          const end = a.publicityEnd ? `，公示至${fmt(a.publicityEnd)}` : '';
          return `《${a.title}》（${type}/${a.status}${pub}${end}）`;
        })
        .join('；')}`,
    );
    const histories = await prisma.announcementHistory.findMany({
      where: { announcementId: { in: anns.map((a) => a.id) } },
      orderBy: { createdAt: 'asc' },
      select: { title: true, action: true, operatorName: true, createdAt: true },
      take: 40,
    });
    for (const h of histories) {
      const action = ANN_ACTION_LABELS[h.action] ?? h.action;
      timeline.push(`${fmt(h.createdAt)} 公告《${cell(h.title).slice(0, 40)}》${action}（${cell(h.operatorName) || '系统'}）`);
    }
    conclusions.push(`本阶段已形成公告 ${anns.length} 条（类型：${[...new Set(anns.map((a) => ANN_TYPE_LABELS[a.type] ?? a.type))].join('、')}）`);
  } else if (ctx.project.procurementMethod && NO_NOTICE_METHODS.includes(ctx.project.procurementMethod)) {
    facts.push(`按${ctx.project.procurementMethod}方式口径，不经公告公示环节发布采购公告（采购邀请书替代公告位）`);
  }
  if (ctx.project.invitedSuppliers?.trim()) facts.push(`登记的参与供应商：${ctx.project.invitedSuppliers.trim().slice(0, 300)}`);
  if (ctx.project.projectOverview) facts.push(`采购概况：${ctx.project.projectOverview.slice(0, 300)}`);
  return { facts, timeline, conclusions };
}

/** 开标评标 / 定标共用：投标侧全量过程数据（按轮解析 BidProject） */
async function assembleBidProcess(prisma: StepPrisma, ctx: AssembleStageCtx): Promise<StageSourceData> {
  const facts: string[] = [];
  const timeline: string[] = [];
  const conclusions: string[] = [];
  const bp = await prisma.bidProject.findFirst({
    where: { projectManagementItemId: ctx.projectId, round: ctx.round },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true, stage: true, openTime: true, deadline: true, evaluationMethod: true,
      riskNote: true, abortedAt: true, budget: true, ceilingPrice: true,
    },
  });
  if (!bp) return { facts, timeline, conclusions };

  facts.push(`投标项目状态：${BP_STAGE_LABELS[bp.stage] ?? bp.stage}`);
  if (bp.deadline) facts.push(`截标时间：${fmt(bp.deadline)}`);
  if (bp.openTime) facts.push(`开标时间：${fmt(bp.openTime)}`);
  const evalMethod = bp.evaluationMethod || ctx.project.evaluationMethod;
  if (evalMethod) facts.push(`评标办法：${EVAL_METHOD_LABELS[evalMethod] ?? evalMethod}`);
  if (bp.ceilingPrice != null) facts.push(`最高限价：${yuan(bp.ceilingPrice)} 元`);
  else if (bp.budget != null) facts.push(`预算金额：${yuan(bp.budget)} 元`);

  // 流标事实（2026-12-07 用户实录：流标项目分析必须写明原因与去向，不得只字不提）
  if (bp.stage === 'ABORTED' || bp.abortedAt || bp.riskNote) {
    const note = bp.riskNote?.trim();
    facts.push(`流标记录：${note || '（未填流标原因）'}${bp.abortedAt ? `（流标时间 ${fmt(bp.abortedAt)}）` : ''}`);
    conclusions.push(
      `本轮流标${note ? `（${note}）` : ''}，评审未产生成交结果；收尾路径为发布流标公告后继续采购（新轮重启）或终止项目`,
    );
  }

  const [bidSuppliers, evalResults, roundRows, invalidBids, session, disputes, clarifications, experts] = await Promise.all([
    prisma.bidSupplier.findMany({
      where: { projectId: bp.id },
      orderBy: { createdAt: 'asc' },
      select: { supplierName: true, submitStatus: true },
    }),
    prisma.bidEvaluationResult.findMany({
      where: { projectId: bp.id },
      orderBy: { totalScore: 'desc' },
      select: { supplierName: true, totalScore: true, averageScore: true, bidPrice: true, rank: true, recommended: true, winner: true, disqualified: true },
    }),
    prisma.bidRound.findMany({
      where: { projectId: bp.id },
      orderBy: { roundNo: 'asc' },
      include: { quotes: { include: { bidSupplier: { select: { supplierName: true } } } } },
    }),
    prisma.bidInvalidBid.findMany({
      where: { projectId: bp.id, status: 'invalid' },
      select: { reason: true, source: true, supplier: { select: { supplierName: true } } },
    }),
    prisma.bidOpeningSession.findUnique({ where: { projectId: bp.id } }),
    prisma.expertDispute.findMany({ where: { projectId: bp.id }, select: { id: true, status: true } }),
    prisma.bidClarification.findMany({ where: { projectId: bp.id }, select: { id: true } }),
    prisma.bidExpert.findMany({ where: { projectId: bp.id }, select: { signedIn: true } }),
  ]);

  if (bidSuppliers.length > 0) {
    facts.push(`参评供应商：${bidSuppliers.map((s) => cell(s.supplierName)).join('、')}`);
    const submitted = bidSuppliers.filter((s) => s.submitStatus === '已提交').length;
    conclusions.push(`登记供应商 ${bidSuppliers.length} 家，其中递交投标 ${submitted} 家`);
  }
  if (evalResults.length > 0) {
    facts.push(
      `评审结果（按总分降序）：${evalResults
        .map((r) => {
          const price = r.bidPrice != null ? `/报价${yuan(r.bidPrice)}元` : '';
          // 中标人判据＝winner 列（票 81a）：recommended 是候选人标记（默认办法前三名都有）
          const flag = r.disqualified ? '（不合格）' : r.winner ? '（中标人）' : r.recommended ? '（中标候选人）' : '';
          return `${cell(r.supplierName)} ${num(r.totalScore) ?? '—'}分${price}${flag}`;
        })
        .join('、')}`,
    );
    const winners = evalResults.filter((r) => r.winner && !r.disqualified).sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
    if (winners.length > 1) {
      conclusions.push(`中标人：${winners.map((w) => cell(w.supplierName)).join('、')}（并列中标）`);
    } else if (winners.length === 1) {
      conclusions.push(`中标人：${cell(winners[0].supplierName)}（报价 ${yuan(winners[0].bidPrice) ?? '—'} 元）`);
    } else {
      conclusions.push('评审结果未产生中标人（流标或未定标）');
    }
  }
  // 报价轮次全史（此前只取最近一轮——多轮谈判过程不可只看尾部）
  for (const r of roundRows) {
    const opened = r.quotes.filter((q) => q.status === 'opened');
    const quoteText =
      opened.length > 0
        ? opened.map((q) => `${cell(q.bidSupplier?.supplierName) ?? '—'} ${yuan(q.quotePrice) ?? '—'}元`).join('、')
        : '（无已开封报价）';
    facts.push(
      `报价轮次第${r.roundNo}轮（${ROUND_TYPE_LABELS[r.roundType] ?? r.roundType}/${ROUND_STATUS_LABELS[r.status] ?? r.status}）：${quoteText}`,
    );
  }
  if (roundRows.length > 1) conclusions.push(`报价共进行 ${roundRows.length} 轮（${roundRows.map((r) => `第${r.roundNo}轮${ROUND_STATUS_LABELS[r.status] ?? r.status}`).join('、')}）`);
  if (invalidBids.length > 0) {
    const sourceLabel: Record<string, string> = { passfail: '通过性审查', dispute: '表决', manual: '人工标记' };
    facts.push(`废标标记：${invalidBids.map((b) => `${cell(b.supplier?.supplierName) ?? '供应商'}（${b.reason ? cell(b.reason).slice(0, 60) : sourceLabel[b.source] ?? b.source}）`).join('、')}`);
    conclusions.push(`标记废标 ${invalidBids.length} 家，不参与基准与候选排序`);
  }
  if (disputes.length > 0 || clarifications.length > 0) {
    facts.push(`评审过程记录：异议工单 ${disputes.length} 件、澄清纪要 ${clarifications.length} 条`);
  }
  if (session) {
    timeline.push(`${fmt(session.decryptWindowStart)} 开标会话：主持人 ${cell(session.host)}${session.supervisor ? `、监督 ${cell(session.supervisor)}` : ''}，解密窗口至 ${fmt(session.decryptWindowEnd)}`);
    if (session.handoverAt) timeline.push(`${fmt(session.handoverAt)} 完成开标·资料移交（开标文件包已生成）`);
  }
  const signedIn = experts.filter((e) => e.signedIn).length;
  if (experts.length > 0) conclusions.push(`评标专家 ${experts.length} 人、签到 ${signedIn} 人`);
  if (bp.abortedAt) timeline.push(`${fmt(bp.abortedAt)} 投标侧流标`);

  // 定标阶段追加：中标通知书 + 成交公告（定标链条闭合性）
  if (ctx.stageKey === 'AWARD_DECISION') {
    const letters = await prisma.awardLetterDelivery.findMany({
      where: { projectId: bp.id },
      select: { supplierName: true, deliveredAt: true, signedAt: true },
    });
    for (const l of letters) {
      facts.push(`中标通知书：${cell(l.supplierName)}${l.deliveredAt ? ` 已发出（${fmt(l.deliveredAt)}）` : ' 未发出'}${l.signedAt ? `、已签收（${fmt(l.signedAt)}）` : ''}`);
    }
    const winAnn = ctx.project.projectCode
      ? await prisma.announcement.findFirst({
          where: { relatedProjectCode: ctx.project.projectCode, type: { in: [AnnouncementType.WIN_NOTICE, AnnouncementType.WIN_BID_NOTICE] } },
          orderBy: { createdAt: 'desc' },
          select: { title: true, publishDate: true },
        })
      : null;
    if (winAnn) facts.push(`成交公告：《${winAnn.title}》${winAnn.publishDate ? `（${fmt(winAnn.publishDate)}发布）` : ''}`);
    conclusions.push(
      letters.length > 0
        ? `定标链条：评审结果→中标通知书${letters.some((l) => l.signedAt) ? '（已签收）' : ''}${winAnn ? '→成交公告' : '（成交公告未见发布记录）'}`
        : '未见中标通知书发出记录',
    );
  }
  return { facts, timeline, conclusions };
}

/** 采购文件：评分标准配齐度（与 ScoreStandardValidator 同口径的只读摘要） */
async function assembleTenderDocument(prisma: StepPrisma, ctx: AssembleStageCtx): Promise<StageSourceData> {
  const facts: string[] = [];
  const conclusions: string[] = [];
  if (ctx.project.procurementOrganizationForm) facts.push(`采购组织形式：${ctx.project.procurementOrganizationForm}`);
  if (ctx.project.projectOverview) facts.push(`采购概况：${ctx.project.projectOverview.slice(0, 400)}`);
  if (ctx.project.bidOpeningTime) facts.push(`开标时间：${ctx.project.bidOpeningTime}`);
  const bp = await prisma.bidProject.findFirst({
    where: { projectManagementItemId: ctx.projectId, round: ctx.round },
    orderBy: { createdAt: 'desc' },
    select: { id: true, evaluationMethod: true },
  });
  if (bp) {
    if (bp.evaluationMethod === 'none') {
      facts.push('评标办法为不评分（通过性审查），免配评分标准');
    } else {
      const items = await prisma.bidScoreItem.findMany({
        where: { projectId: bp.id },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, category: true, maxScore: true, _count: { select: { points: true } } },
      });
      if (items.length > 0) {
        const scoring = items.filter((i) => SCORING_CATEGORIES.has(i.category));
        const passFail = items.filter((i) => PASS_FAIL_CATEGORIES.has(i.category));
        const sumMax = scoring.reduce((s, i) => s + Number(i.maxScore), 0);
        const points = await prisma.bidScorePoint.findMany({
          where: { scoreItemId: { in: scoring.map((i) => i.id) } },
          select: { scoreItemId: true, fullScore: true },
        });
        const sumByItem = new Map<string, number>();
        for (const p of points) sumByItem.set(p.scoreItemId, (sumByItem.get(p.scoreItemId) ?? 0) + Number(p.fullScore));
        const issues: string[] = [];
        if (Math.abs(sumMax - 100) > 0.05) issues.push(`打分类满分合计 ${sumMax}（应为 100）`);
        for (const i of scoring) {
          if (i._count.points === 0) issues.push(`「${i.name}」未设置得分点`);
          else if (Math.abs((sumByItem.get(i.id) ?? 0) - Number(i.maxScore)) > 0.05) issues.push(`「${i.name}」得分点未配满`);
        }
        facts.push(
          `评分标准：评分项 ${scoring.length} 项（另有通过性审查 ${passFail.length} 项），打分类满分合计 ${sumMax} 分${issues.length === 0 ? '，得分点已配齐' : `，未配齐（${issues.join('；')}）`}`,
        );
        conclusions.push(issues.length === 0 ? '评分标准已按口径配齐（打分类合计 100 分且得分点配满）' : `评分标准未配齐：${issues.join('；')}`);
      }
    }
  }
  return { facts, timeline: [], conclusions };
}

/** 立项：需求→立项要素承接对照 */
function assembleInitiation(ctx: AssembleStageCtx): StageSourceData {
  const facts: string[] = [];
  const conclusions: string[] = [];
  if (ctx.project.projectReason) facts.push(`立项事由：${ctx.project.projectReason.slice(0, 400)}`);
  if (ctx.project.supplierRequirements) facts.push(`供方要求：${ctx.project.supplierRequirements.slice(0, 300)}`);
  if (ctx.project.requesterName || ctx.project.requesterDepartment) {
    facts.push(`立项提出：${cell(ctx.project.requesterName)}${ctx.project.requesterDepartment ? `（${cell(ctx.project.requesterDepartment)}）` : ''}`);
  }
  if (ctx.project.hasProcurementDemand) {
    const diffs: string[] = [];
    const dTitle = ctx.project.demandProcurementTitle?.trim();
    if (dTitle && dTitle !== ctx.project.projectCode && dTitle !== (ctx.project as StepPmiLike & { title?: string | null }).title) {
      // 需求题名与立项不同属正常（立项可规范化命名），只列不判
      diffs.push(`需求题名「${dTitle.slice(0, 60)}」`);
    }
    const dBudget = num(ctx.project.demandBudgetAmount);
    const budget = num(ctx.project.budgetAmount);
    if (dBudget != null && budget != null && Math.abs(dBudget - budget) > 0.005) {
      diffs.push(`预算 ${yuan(dBudget)} → ${yuan(budget)} 元`);
    }
    if (ctx.project.demandSupplierReqs?.trim() && !ctx.project.supplierRequirements?.trim()) {
      diffs.push('需求供方要求未承接入立项');
    }
    if (diffs.length > 0) facts.push(`需求承接差异：${diffs.join('；')}`);
    conclusions.push(diffs.length === 0 ? '需求要素已完整承接入立项' : `需求与立项存在 ${diffs.length} 处差异（见关键事实）`);
  } else {
    conclusions.push('本阶段无独立采购需求记录，需求要素并入立项登记');
  }
  return { facts, timeline: [], conclusions };
}

/** 合同：结构化合同状态机 + 金额与预算一致性 */
async function assembleContract(prisma: StepPrisma, ctx: AssembleStageCtx): Promise<StageSourceData> {
  const facts: string[] = [];
  const conclusions: string[] = [];
  if (ctx.project.contractNumber) facts.push(`合同编号：${ctx.project.contractNumber}`);
  if (ctx.project.contractAmount != null) facts.push(`合同金额：${yuan(ctx.project.contractAmount)} 元`);
  if (ctx.project.awardedSupplier) facts.push(`签约供应商：${ctx.project.awardedSupplier}`);
  const contracts = await prisma.contract.findMany({
    where: { projectManagementItemId: ctx.projectId },
    orderBy: { createdAt: 'desc' },
    select: { contractCode: true, status: true, amount: true, signedAt: true, supplierName: true },
  });
  for (const c of contracts) {
    facts.push(
      `结构化合同 ${cell(c.contractCode)}（${cell(c.supplierName)}）：${CONTRACT_STATUS_LABELS[c.status] ?? c.status}${c.signedAt ? `，签署于 ${fmt(c.signedAt)}` : ''}${c.amount != null ? `，金额 ${yuan(c.amount)} 元` : ''}`,
    );
  }
  if (contracts.length > 0) {
    conclusions.push(`结构化合同 ${contracts.length} 份，最新状态：${CONTRACT_STATUS_LABELS[contracts[0].status] ?? contracts[0].status}`);
    const amount = num(contracts[0].amount) ?? num(ctx.project.contractAmount);
    const budget = num(ctx.project.budgetAmount);
    if (amount != null && budget != null && budget > 0) {
      conclusions.push(`合同金额为立项预算的 ${((amount / budget) * 100).toFixed(1)}%（${yuan(amount)}/${yuan(budget)} 元）`);
    }
  } else {
    conclusions.push('未见结构化合同记录（合同以阶段材料形式归档）');
  }
  return { facts, timeline: [], conclusions };
}

function assembleDemand(ctx: AssembleStageCtx): StageSourceData {
  const facts: string[] = [];
  if (ctx.project.demandProcurementTitle) facts.push(`需求事项：${ctx.project.demandProcurementTitle}`);
  if (ctx.project.demandRequesterName || ctx.project.demandDepartment) {
    facts.push(`需求提出：${cell(ctx.project.demandRequesterName)}${ctx.project.demandDepartment ? `（${cell(ctx.project.demandDepartment)}）` : ''}`);
  }
  if (ctx.project.demandBudgetAmount != null) facts.push(`需求预算：${yuan(ctx.project.demandBudgetAmount)} 元`);
  if (ctx.project.demandProjectReason) facts.push(`需求说明：${ctx.project.demandProjectReason.slice(0, 400)}`);
  const conclusions =
    facts.length === 0 && !ctx.project.hasProcurementDemand
      ? ['未见独立采购需求记录（需求要素可能并入立项阶段一并登记）']
      : [];
  return { facts, timeline: [], conclusions };
}

/* ─────────────────────── 汇总入口 ─────────────────────── */

export async function assembleStageSources(prisma: StepPrisma, ctx: AssembleStageCtx): Promise<StageSourceData> {
  let data: StageSourceData = { facts: [], timeline: [], conclusions: [] };
  switch (ctx.stageKey) {
    case 'EXPERT_SELECTION':
      data = await assembleExpertSelection(prisma, ctx);
      break;
    case 'SUPPLIER_INVITATION':
      data = await assembleSupplierInvitation(prisma, ctx);
      break;
    case 'PUBLIC_ANNOUNCEMENT':
      data = await assembleAnnouncementStage(prisma, ctx);
      break;
    case 'BID_EVALUATION':
    case 'AWARD_DECISION':
      data = await assembleBidProcess(prisma, ctx);
      break;
    case 'TENDER_DOCUMENT':
      data = await assembleTenderDocument(prisma, ctx);
      break;
    case 'INITIATION':
      data = assembleInitiation(ctx);
      break;
    case 'CONTRACT':
      data = await assembleContract(prisma, ctx);
      break;
    case 'PROCUREMENT_DEMAND':
      data = assembleDemand(ctx);
      break;
    case 'DIRECT_PURCHASE_FILING': {
      const bp = await prisma.bidProject.findFirst({
        where: { projectManagementItemId: ctx.projectId, round: ctx.round },
        orderBy: { createdAt: 'desc' },
        select: { directSourcingReason: true },
      });
      const reason = bp?.directSourcingReason?.trim();
      const facts = reason ? [`直接采购理由：${reason.slice(0, 300)}`] : [];
      data = { facts, timeline: [], conclusions: reason ? ['直接采购理由已登记（见关键事实）'] : [] };
      break;
    }
    default:
      break;
  }

  // 公共时间线：阶段附件上传轨迹（操作人 + 时间）
  const uploads = [...ctx.attachments]
    .filter((a) => a.createdAt)
    .sort((a, b) => new Date(a.createdAt as Date | string).getTime() - new Date(b.createdAt as Date | string).getTime());
  for (const a of uploads) {
    const who = a.uploadedBy?.displayName ? `（${cell(a.uploadedBy.displayName)}）` : '';
    data.timeline.push(`${fmt(a.createdAt)} 上传材料「${cell(a.fileName)}」${who}`);
  }
  return data;
}
