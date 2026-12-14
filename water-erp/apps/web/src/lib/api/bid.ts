import { api } from '../api';
import { BOND_STATUS_OPTIONS } from '@water-erp/shared';
import type { ScorePointSuggestion, ScorePointSuggestionGroup } from '@water-erp/shared';

export type { ScorePointSuggestion, ScorePointSuggestionGroup };

/* ── 开评标项目（:3005 项目管理 · BID_EVALUATION 开标确认面板用）──
   后端 /bid/projects/:id/... 已提供全部能力；此处仅做类型化封装。
   BidProject 与 ProjectManagementItem 通过 bidProjectId 关联（懒创建）。 */

export type BidStage = 'DOWNLOAD' | 'SUBMIT' | 'OPENING' | 'EVALUATING' | 'ARCHIVED' | 'ABORTED';
export type ScoreCategory = 'QUALIFICATION' | 'RESPONSIVE' | 'BUSINESS' | 'TECHNICAL' | 'PRICE';

export const BID_STAGE_LABELS: Record<BidStage, string> = {
  DOWNLOAD: '待开放投标',
  SUBMIT: '投标中',
  OPENING: '开标中',
  EVALUATING: '评标中',
  ARCHIVED: '已归档',
  ABORTED: '已流标',
};

export interface BidProjectRef {
  id: string;
  projectCode: string;
  name: string;
  stage: BidStage;
  procurementMethod: string;
  /** 评标办法（none=直接采购族·不评分，ref/ensure 返回体均下发）——评分标准卡信息态判定（none-eval spec §4.7） */
  evaluationMethod?: string | null;
  round?: number; // 多轮采购：所属轮次（再次采购递增）
  openTime: string;
  deadline: string;
  /** 关联招标公告的发布时间（投递起点），无公告时为 null */
  publishTime: string | null;
}

/** 确保 ProjectManagementItem 已关联 BidProject（按轮：无则建；round 缺省取 currentRound）*/
export function ensureBidProject(projectItemId: string, round?: number) {
  const qs = round != null ? `?round=${round}` : '';
  return api.get<BidProjectRef>(`/project-management/${projectItemId}/bid-project${qs}`);
}

/* ── 开标工作台（聚合：项目 + 供应商投递 + 专家确认 + stats）── */

export interface BidWorkspaceSupplier {
  id: string;
  supplierId: string | null;
  supplierName: string;
  industry?: string | null;
  tags?: string[] | null;
  downloadStatus: string;
  submitStatus: string;
  decryptStatus: string;
  /** CONFIRMED / PENDING / EXCEPTION / DISPUTED（C5 起随 workspace 返回） */
  confirmStatus: string;
  submission: {
    supplierId: string;
    status: string;
    submittedAt: string | null;
    bidPrice: string | null;
    deliveryPeriod: string | null;
  } | null;
  submitted: boolean;
  withdrawn: boolean;
  /** 参与意向确认时间（2026-11-12）；意向-only 补行（id=intent-*）恒有值 */
  intentConfirmedAt: string | null;
}

export interface BidWorkspaceExpert {
  id: string;
  /** BidExpert.userId（后端 workspace 原样返回 BidExpert 行；通知弹窗按用户发短信用）*/
  userId?: string;
  expertName: string;
  major: string;
  expertRole: string; // 正选 | 候补
  invitationStatus: string; // pending | confirmed | declined
  // ── 邀请作答留痕（2026-10-21 代为变更适配；workspace 原样返回 BidExpert 行）──
  invitationActorType?: 'EXPERT' | 'STAFF' | 'SYSTEM' | null; // 作答方（null=存量已答行按 EXPERT 兜底）
  invitationActorName?: string | null; // 代回应人姓名快照
  invitationReason?: string | null; // 工作人员代回应/变更理由
  expertRespondedAt?: string | null; // 专家自答快照时刻（代变更不覆盖）
  expertStatus?: 'confirmed' | 'declined' | null; // 专家自答原始选择
  rsvpRespondedAt?: string | null; // 当前生效状态的最后动作时刻（代变更后=变更时刻）
  title?: string | null; // 职称，来自 ExpertProfile
  isLead?: boolean; // 评审组长标记（专家抽取步骤第 5 步选定）
  isPurchaserRepresentative?: boolean; // 采购人代表（P1-7 不得任组长；组长替换时不可递补）
  signedIn: boolean;
  avoidanceConfirmed: boolean;
  progress: string;
  createdAt?: string;
  /** 名额来源标记（2026-12-03）：'RE_EXTRACT'=开标确认页补抽（显式落库，非时间推断） */
  source?: string | null;
  user?: { company?: string | null; expertProfile?: { title?: string | null; employer?: string | null } | null; department?: { name?: string | null } | null } | null; // company=User.company 展示快照（2026-11-26 专家名单第二列改公司）；department 面板内展示用
}

export interface BidWorkspace {
  project: {
    id: string;
    name: string;
    projectCode: string;
    procurementMethod: string;
    stage: BidStage;
    openTime: string;
    deadline: string;
  };
  suppliers: BidWorkspaceSupplier[];
  experts: BidWorkspaceExpert[];
  /** 已婉拒/无法到场专家（2026-12-03 补抽）：仅 :3005 面板「专家确认情况」表消费（无法到场角色+补抽入口）；ws.experts 维持名册除名口径 */
  departedExperts?: BidWorkspaceExpert[];
  /** 替换换出者 userId（2026-12-04 用户口径：换出即无法到场，替换弹窗候选排除） */
  swappedOutUserIds?: string[];
  stats: {
    supplierTotal: number;
    submitted: number;
    withdrawn: number;
    intentConfirmed: number;
    expertCount: number;
    expertSignedIn: number;
    /** 开标就绪度信号（C5）：解密成功 / 供应商已确认 / 待处理异议 / 已唱标记录数 */
    decryptedCount: number;
    confirmedCount: number;
    pendingDisputeCount: number;
    openingRecordedCount: number;
  };
}

/** 变更弹窗 BID 组现值（2026-11-11 变更体系）：资格要求/供货范围/质量要求取当前轮投标项目 */
export function getBidProjectFields(bidProjectId: string) {
  return api.get<Pick<BidProjectRef, 'id'> & { qualification: string | null; scope: string | null; qualityRequirement: string | null }>(`/bid/projects/${bidProjectId}`);
}

export function getBidWorkspace(bidProjectId: string) {
  return api.get<BidWorkspace>(`/bid/projects/${bidProjectId}/workspace`);
}

/* ── 评分标准 ── */

export interface BidScoreItem {
  id: string;
  projectId: string;
  category: ScoreCategory;
  name: string;
  maxScore: string; // Prisma Decimal 序列化为字符串
  scoringCriteria: string | null;
  evidenceHint: string | null;
  criteriaSource: string | null;
  points?: BidScorePoint[]; // listScoreItems 已 include points（seq 升序）
  createdAt: string;
}

export function listScoreItems(bidProjectId: string) {
  return api.get<BidScoreItem[]>(`/bid/projects/${bidProjectId}/score-items`);
}

export function createScoreItem(
  bidProjectId: string,
  data: {
    category: ScoreCategory;
    name: string;
    maxScore: number;
    scoringCriteria?: string | null;
    evidenceHint?: string | null;
  },
) {
  return api.post<BidScoreItem>(`/bid/projects/${bidProjectId}/score-items`, data);
}

export function updateScoreItem(
  bidProjectId: string,
  itemId: string,
  data: {
    category?: ScoreCategory;
    name?: string;
    maxScore?: number;
    /** null = 清空（空串会被后端 @EmptyAsUndefined 归一为「不修改」） */
    scoringCriteria?: string | null;
    evidenceHint?: string | null;
  },
) {
  return api.patch<BidScoreItem>(`/bid/projects/${bidProjectId}/score-items/${itemId}`, data);
}

export function deleteScoreItem(bidProjectId: string, itemId: string) {
  return api.delete<{ deleted?: boolean }>(`/bid/projects/${bidProjectId}/score-items/${itemId}`);
}

/** 应用标准评分模板（幂等）*/
export function applyScoreTemplate(bidProjectId: string) {
  return api.post<BidScoreItem[]>(`/bid/projects/${bidProjectId}/score-items/template`, {});
}

/* ── 得分点（评分细则，挂在分项下的子项）── */

export interface BidScorePoint {
  id: string;
  scoreItemId: string;
  name: string;
  fullScore: string; // Prisma Decimal → 字符串
  seq: number;
  evidenceHint: string | null;
  /** 得分点备注（2026-12-07 新增，非必填）——编写域自由备注 */
  remark: string | null;
  objective: boolean;
  createdAt: string;
  /** Phase 1：关联招标条款 requirementId 列表（N:M 指引） */
  linkedRequirementIds?: string[] | null;
}

export function createScorePoint(
  bidProjectId: string,
  itemId: string,
  data: { name: string; fullScore: number; evidenceHint?: string; remark?: string; objective?: boolean },
) {
  return api.post<BidScorePoint>(`/bid/projects/${bidProjectId}/score-items/${itemId}/points`, data);
}

export function updateScorePoint(
  bidProjectId: string,
  itemId: string,
  pointId: string,
  data: { name?: string; fullScore?: number; evidenceHint?: string; remark?: string; objective?: boolean; linkedRequirementIds?: string[] },
) {
  return api.patch<BidScorePoint>(`/bid/projects/${bidProjectId}/score-items/${itemId}/points/${pointId}`, data);
}

export function deleteScorePoint(bidProjectId: string, itemId: string, pointId: string) {
  return api.delete<{ deleted?: boolean }>(`/bid/projects/${bidProjectId}/score-items/${itemId}/points/${pointId}`);
}

/** 校验评分标准（2026-09-28 方案 A 重释义：原「发布」动作无任何下游消费/锁定效力，前端一律按
 *  「版本完整性校验」叙事——置 scoreStandardPublishedAt=最近一次校验通过时间戳；开标前仍可修改，
 *  修改即作废需重新校验）。后端校验打分类 Σ=100 且每项 ≥1 得分点，不满足 → 409；开标后锁定 → 409。
 *  端点路径/字段名维持原状（零后端改动）。 */
export function publishScoreStandard(bidProjectId: string) {
  return api.post<BidProjectDetail>(`/bid/projects/${bidProjectId}/score-items/publish`, {});
}

/** 评分标准与最近导出采购文件的一致性状态（2026-12-07 用户裁定：指纹落服务端）——
 *  exportedAt=null 未导出过；matches=null 未导出过；false=导出后已变更（琥珀提示 + 开标/启动评标硬闸）。 */
export function getScoringExportStatus(bidProjectId: string) {
  return api.get<{ exportedAt: string | null; matches: boolean | null }>(
    `/bid/projects/${bidProjectId}/scoring-export-status`);
}

/** AI 生成得分点建议（同步、不落库；120s 超时可经 options.signal 中断）。限流 3 次/分。
 *  2026-12-07 用户裁定融合：编写内容为主（context=草稿项目名+商务/技术要求），有文件则
 *  读文件综合生成——sourceAttachmentId 不传=自动取该轮「采购文件」步骤最新附件，无文件
 *  仅按编写内容与评分项信息生成；传=指定附件直读（完成向导=正式盖章版 OCR；
 *  「评分标准」按钮多文件时用户选定的源）。 */
export function extractScorePoints(
  bidProjectId: string,
  itemId: string,
  options?: RequestInit & { sourceAttachmentId?: string; context?: { projectName?: string; procurementDemand?: string } },
) {
  const { sourceAttachmentId, context, ...requestInit } = options ?? {};
  return api.post<ScorePointSuggestion[]>(
    `/bid/projects/${bidProjectId}/score-items/${itemId}/points/extract`,
    {
      ...(sourceAttachmentId ? { sourceAttachmentId } : {}),
      ...(context?.projectName || context?.procurementDemand ? { ...context } : {}),
    },
    requestInit,
  );
}

/** 批量导入得分点（AI 建议审核通过后）。多余的 selected/duplicate 等字段被后端 whitelist 剥掉。*/
export function batchCreateScorePoints(
  bidProjectId: string,
  itemId: string,
  points: Array<{
    name: string;
    fullScore: number;
    seq?: number;
    evidenceHint?: string;
    remark?: string;
    objective?: boolean;
    evidenceSection?: string;
    confidence?: number;
  }>,
) {
  return api.post<{ count: number }>(
    `/bid/projects/${bidProjectId}/score-items/${itemId}/points/batch`,
    { points },
  );
}

/** Phase 1：更新得分点↔招标条款映射（独立于发布锁；前置：clauseDeriveEnabled 已开启） */
export function updateLinkedRequirements(
  bidProjectId: string,
  itemId: string,
  pointId: string,
  linkedRequirementIds: string[],
) {
  return api.patch<BidScorePoint>(
    `/bid/projects/${bidProjectId}/score-items/${itemId}/points/${pointId}/linked-requirements`,
    { linkedRequirementIds },
  );
}

/** Phase 1：列出本项目招标条款（与条款响应核对同源），用于管理端映射多选 */
export function getTenderRequirements(bidProjectId: string) {
  return api.get<Array<{ requirementId: string; category: 'qualification' | 'technical' | 'commercial'; tenderContent: string; isStarred: boolean }>>(
    `/bid/projects/${bidProjectId}/tender-requirements`,
  );
}

/* ── 评分模板（整套评分标准 + 得分点的保存 / 复用）── */

export interface ScoreTemplateRef {
  id: string;
  name: string;
  createdById?: string | null; // null/缺省 = 公共模板；有值 = 创建者本人（后端按当前用户过滤，非空即「我的」）
  createdByName: string | null;
  createdAt: string;
  /** A-147 维度快照：保存时服务端自动从项目取；null = 通用模板（任何方式/类型可用） */
  procurementMethod?: string | null;
  projectCategory?: string | null;
  /** 整套模板载荷（Task 11 起列表随行返回）：local 草稿侧应用模板直接以 payload 合入，
   *  形状即保存侧快照（scoringCriteria/evidenceHint 为项级细则/要点） */
  payload?: {
    items: Array<{
      category: string;
      name: string;
      maxScore: number;
      scoringCriteria?: string;
      evidenceHint?: string;
      points?: Array<{ name: string; fullScore: number; evidenceHint?: string; remark?: string; objective?: boolean }>;
    }>;
  };
}

/** 列出模板（自己 + 公共）；传维度时后端放行「通用(null) + 精确匹配」，空参省略 */
export function listScoreTemplates(params?: { procurementMethod?: string; projectCategory?: string }) {
  const qs = new URLSearchParams();
  if (params?.procurementMethod) qs.set('procurementMethod', params.procurementMethod);
  if (params?.projectCategory) qs.set('projectCategory', params.projectCategory);
  const query = qs.toString();
  return api.get<ScoreTemplateRef[]>(`/bid/score-templates${query ? `?${query}` : ''}`);
}

/** 把当前项目的全部评分项 + 得分点存为命名模板 */
export function saveScoreTemplate(bidProjectId: string, name: string) {
  return api.post<ScoreTemplateRef>('/bid/score-templates', { projectId: bidProjectId, name });
}

/** 应用已保存的模板到项目（同名分项跳过，幂等）*/
export function applySavedScoreTemplate(bidProjectId: string, templateId: string) {
  return api.post<BidScoreItem[]>(`/bid/projects/${bidProjectId}/apply-score-template/${templateId}`, {});
}

export function deleteScoreTemplate(templateId: string) {
  return api.delete<{ deleted: boolean }>(`/bid/score-templates/${templateId}`);
}

/* ── 催促（多通道通知）── */

export function nudgeSuppliers(bidProjectId: string, onlyUnsubmitted = true) {
  return api.post<{ notified: number }>(`/bid/projects/${bidProjectId}/nudge-suppliers`, {
    onlyUnsubmitted,
  });
}

/* ── 催促未投递供应商 v2：逐家 AI 文案 + 自选渠道 + 一次性额度（人工/自动共用）── */

export interface SupplierNudgeStatus {
  status: string | null;          // null | SCHEDULED | SENT
  sendAt: string | null;
  sentAt: string | null;
  channels: string[];
  messageCount: number;
  canNudge: boolean;
  openTime: string | null;
  targets: { supplierId: string; name: string }[];
}
export type SupplierNudgeMessage = { title: string; body: string };

export function getSupplierNudgeStatus(bidProjectId: string) {
  return api.get<SupplierNudgeStatus>(`/bid/projects/${bidProjectId}/supplier-nudge`);
}
export function sendSupplierNudge(bidProjectId: string, data: { channels: string[]; messages: Record<string, SupplierNudgeMessage> }) {
  return api.post<{ sent: number; notFound: number }>(`/bid/projects/${bidProjectId}/supplier-nudge/send`, data);
}
export function scheduleSupplierNudge(bidProjectId: string, data: { sendAt: string; channels: string[]; messages: Record<string, SupplierNudgeMessage> }) {
  return api.post<{ sendAt: string }>(`/bid/projects/${bidProjectId}/supplier-nudge/schedule`, data);
}
export function cancelSupplierNudge(bidProjectId: string) {
  return api.post<{ ok: boolean }>(`/bid/projects/${bidProjectId}/supplier-nudge/cancel`, {});
}

/* ── 开标决策通知（按时/延时开标确认弹窗）：按配置渠道与文案通知供应商与专家 ── */

export interface OpeningDecisionNotifyPayload {
  decision: 'ONTIME' | 'DELAY';
  openTime: string;
  notifySuppliers?: boolean;
  supplierChannels?: string[]; // 'in_app' | 'sms'
  supplierTitle?: string;
  supplierContent?: string;
  notifyExperts?: boolean;
  expertChannels?: string[]; // 'in_app' | 'sms'
  expertTitle?: string;
  expertContent?: string;
}

export function notifyOpeningDecision(bidProjectId: string, payload: OpeningDecisionNotifyPayload) {
  return api.post<{ suppliers: number; experts: number; supplierNotFound: number; expertNotFound: number }>(
    `/bid/projects/${bidProjectId}/notify-opening-decision`,
    payload,
  );
}

/* ── 开标决策 ── */

/** 启动开标（SUBMIT → OPENING），可附带主持人/监督员/解密窗口 */
export function startOpening(
  bidProjectId: string,
  dto?: { host?: string; supervisor?: string; decryptWindowStart?: string; decryptWindowEnd?: string },
) {
  return api.post<{ stage: BidStage }>(`/bid/projects/${bidProjectId}/open`, dto ?? {});
}

/** 流标：将项目状态置为 ABORTED（B2: 支持流标原因） */
export function abortBidProject(bidProjectId: string, reason?: string) {
  return api.post<{ stage: BidStage }>(`/bid/projects/${bidProjectId}/abort`, reason ? { reason } : {});
}

/** A1: 公示状态查询 */
/** D2（4.1.5.2）：档案移交登记（清单快照+签收留痕） */
export function registerArchiveTransfer(projectId: string, data: { receivedByName: string; note?: string; confirm?: boolean }) {
  return api.post(`/bid/projects/${projectId}/archive-transfer`, data);
}

/** D3：监管数据包导出（JSON 下载） */
export function downloadRegulatoryExport(projectId: string) {
  return api.get<unknown>(`/bid/projects/${projectId}/regulatory-export`);
}

/** A1: 公示期状态——公示载体公告（预成交公示/成交公告/中标公告）+ 已确认中标候选人 */
export interface PublicityStatus {
  hasPublicity: boolean;
  publicityEnd: string | null;
  canIssueAward: boolean;
  /** 公示载体公告（未发布/无公示时为 null） */
  announcement: { id: string; title: string; type: string } | null;
  /** 已确认中标人（2026-12-08 多家中标：定标事实 winner 集合首位；缺失时为 null） */
  winner: { supplierName: string; bidPrice?: number } | null;
  /** 中标人全集（多家并列逐家发出通知书；单家=一行） */
  winners?: Array<{ supplierId: string; supplierName: string; bidPrice?: number }>;
}

export function getPublicityStatus(bidProjectId: string) {
  return api.get<PublicityStatus>(
    `/bid/projects/${bidProjectId}/publicity-status`,
  );
}

/** A3: 推送中标通知书 */
export type AwardLetterFileLike = Pick<File, 'name' | 'type' | 'size'>;
export type AwardLetterDeliveryUiState = 'initial' | 'reissue' | 'locked';
export interface AwardLetterStatus {
  id: string;
  supplierName: string;
  deliveredAt: string | null;
  receivedAt: string | null;
  signedAt: string | null;
  signedBy: string | null;
  signedByName: string | null;
  receiptNo: string;
  letterAssetId: string | null;
  letterAsset: {
    id: string;
    originalName: string;
    mimeType: string;
    size: number;
    sha256: string | null;
    createdAt: string;
  } | null;
}

export function awardLetterDeliveryUiState(
  delivery: { signedAt: string | null } | null | undefined,
): AwardLetterDeliveryUiState {
  if (!delivery) return 'initial';
  return delivery.signedAt ? 'locked' : 'reissue';
}

const AWARD_LETTER_MIME_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);
// 附件统一限制（2026-10-19）：通知书上限对齐 100MB（格式闸 PDF/DOC/DOCX 保持）
const AWARD_LETTER_MAX_BYTES = 100 * 1024 * 1024;

export function validateAwardLetterFile(file: AwardLetterFileLike | null): string | null {
  if (!file) return '请先选择中标通知书文件';
  const extensionAllowed = /\.(pdf|doc|docx)$/i.test(file.name);
  if (!AWARD_LETTER_MIME_TYPES.has(file.type) || !extensionAllowed) {
    return '仅支持 PDF、DOC 或 DOCX 格式的通知书';
  }
  if (file.size > AWARD_LETTER_MAX_BYTES) return '通知书文件不得超过 100 MB';
  return null;
}

export function deliverAwardLetter(bidProjectId: string, data: {
  winnerName: string;
  winnerSupplierId?: string;
  content?: Record<string, unknown>;
  letterAssetId: string;
  /** 随发阳光采购中标结果（SCM0005）——带即推送；不带则只发通知书 */
  sunshineResult?: SunshineAwardResultConfig;
}) {
  return api.post(`/bid/projects/${bidProjectId}/award-letter/deliver`, data);
}

/** 阳光采购平台中标结果（SCM0005，2026-12-07）推送配置——随中标通知书发出，或在中标通知书区块单独推送 */
export interface SunshineAwardResultConfig {
  /** 结果公示内容（必传，≤5000 字） */
  content: string;
  /** 发布人名称（必传，≤100 字；预填当前登录人） */
  issueUserName: string;
  /** 是否对外发布公示（1 是 / 0 否，预填 1） */
  isPublicityPublish: 0 | 1;
  /** 供应商唯一标识（必传；预填中标人统一社会信用代码） */
  companyUnique: string;
}

/** 最近一次中标结果推送留痕（后端 SunshineAwardResultRecord 镜像） */
export interface SunshineAwardResultRecord {
  at: string;
  baseUrl: string;
  ok: boolean;
  /** 推送未启用或未配置——未外发 */
  skipped?: boolean;
  /** 本地前置校验未过（信用代码/中标金额缺失）——未外发 */
  blocked?: boolean;
  config: { content: string; issueUserName: string; isPublicityPublish: 0 | 1 };
  results: Array<{ iface: string; path: string; status: number; message: string }>;
}

/** 招标基础信息（SCM0001）——本项目最近一次同步发布公告时确认过的一组值（标段级事实，不随公告类型变） */
export interface SunshineBaseInfo {
  planCode: string;
  planName: string;
  projectCode: string;
  projectName: string;
  /** 文档码值（1 公开招标 … 25 直接采购） */
  proctype: number;
  /** 文档码值（2 物资采购 … 12 服务采购） */
  type: number;
  /** 万元 */
  tenderAmount: number | null;
  centralized: 0 | 1;
  handUserName: string;
  handOrganizationName: string;
  contacts: string;
  phone: string;
  email: string;
  organizationCode: string;
  organizationName: string;
  organizationUnique: string;
  parentOrganization: string;
  /** 万元 */
  standardQuota: number | null;
  /** 万元 */
  publicQuota: number | null;
  procuringentity: string;
  packageName: string;
}

/** GET /bid/projects/:id/sunshine-award-result：区块预填数据（系统解析的定标事实）+ 最近一次推送留痕 */
export interface SunshineAwardResultStatus {
  /** 招标计划（标段）唯一标识（与首发公告推送的基础信息同键） */
  planUnique: string;
  packageName: string;
  winner: { supplierName: string; creditCode: string | null; winningAmount: number | null } | null;
  /** 中标人全集（2026-12-08 多家中标：winnings 数组一条推多家；单家=一行） */
  winners?: Array<{ supplierName: string; creditCode: string | null; winningAmount: number | null }> | null;
  /** 本项目的招标基础信息及出处——推送中标结果前随之一并重推（标段阶段落「招标完成」）；
   *  此前没有同步发布过公告 → null（只推中标结果） */
  baseInfo: { config: SunshineBaseInfo; issueType: 1 | 2; isExternal: 0 | 1; source: string; sourceAt: string } | null;
  record: SunshineAwardResultRecord | null;
}

export function getSunshineAwardResult(bidProjectId: string) {
  return api.get<SunshineAwardResultStatus>(
    `/bid/projects/${bidProjectId}/sunshine-award-result`,
  );
}

/** 中标结果推送/重新推送（须已发出中标通知书；配置随请求提交，结果同步返回） */
export function pushSunshineAwardResult(bidProjectId: string, config: SunshineAwardResultConfig) {
  return api.post<SunshineAwardResultRecord>(
    `/bid/projects/${bidProjectId}/sunshine-award-result/push`,
    config,
  );
}

/** A3: 中标通知书签收状态 */
export function getAwardLetterStatus(bidProjectId: string) {
  return api.get<AwardLetterStatus[]>(
    `/bid/projects/${bidProjectId}/award-letter/status`,
  );
}

/** P1: 设置价格分公式配置 */
export function updatePriceConfig(
  bidProjectId: string,
  data: { ceilingPrice?: number; evaluationMethod?: string; priceFormulaConfig?: Record<string, unknown> | null; scoreTrimEnabled?: boolean },
) {
  return api.patch(`/bid/projects/${bidProjectId}/price-config`, data);
}

/** 延时开标：修改 openTime / deadline */
export function updateBidProjectSchedule(
  bidProjectId: string,
  data: { openTime?: string; deadline?: string },
) {
  return api.patch<BidProjectRef>(`/bid/projects/${bidProjectId}`, data);
}

/* ── Phase 2：:3005 开评标指挥中心（项目详情 / 评标管理 / 澄清答疑 / 归档）── */

export interface BidOpeningSessionInfo {
  id: string;
  host: string;
  supervisor: string | null; // 选填（法律未强制）
  decryptWindowStart: string;
  decryptWindowEnd: string;
  remainingSeconds: number;
  status: string;
  exchangeControl?: string;
  /** T10：:3007 完成开标后回传的移交资料（T1 为 BidOpeningSession 新增 handoverAt / handoverAssetId 两列） */
  handoverAt: string | null;
  handoverAssetId: string | null;
  /** 暂停时刻（开标暂停/恢复端点写入；L6 状态派生消费，后端 getProject 全标量下发） */
  pausedAt: string | null;
}

export interface BidProjectExpertInfo {
  id: string;
  userId: string;
  expertName: string;
  major: string | null;
  expertRole: string; // 正选 / 候补
  invitationStatus: string; // pending / confirmed / declined
  signedIn: boolean;
  avoidanceConfirmed: boolean;
  progress: string;
  createdAt?: string;
  /** 名额来源标记（2026-12-03）：'RE_EXTRACT'=开标确认页补抽（显式落库，非时间推断） */
  source?: string | null;
  reportConfirmed: boolean;
  totalScore: number | null;
  scoreRecords: Array<{
    id: string;
    scoreItemId: string;
    supplierId: string;
    score: number;
    /** 通过性审查（资格/响应性）：是否通过 */
    passed?: boolean | null;
    reason?: string | null;
  }>;
}

export interface BidProjectSupplierInfo {
  id: string;
  supplierId: string | null;
  supplierName: string;
  submitStatus: string;
  decryptStatus: string;
  confirmStatus: string;
  bidValidity?: string | null;
}

export interface BidArchiveItemInfo {
  id: string;
  name: string;
  ownerRole: string;
  status: string; // PENDING_CONFIRM / ARCHIVED
  hashDigest: string | null;
  archivedAt: string | null;
}

/** GET /bid/projects/:id 全量子表详情（开评标指挥中心各区块共用数据源） */
export interface BidProjectDetail {
  id: string;
  projectCode: string;
  name: string;
  stage: BidStage;
  procurementMethod: string;
  openTime: string;
  deadline: string;
  riskNote?: string | null;
  /** 流标时刻显式标记（CR-10）：getProject include 全量下行本就携带，前端镜像判定消费 */
  abortedAt?: string | null;
  qualityRequirement?: string | null;
  scoreStandardPublishedAt?: string | null;
  evaluationDeadline?: string | null; // E2: 评标截止时间
  /** W3（盲区收口）：价格与评标办法（PATCH price-config；null=未设置） */
  ceilingPrice?: number | null;
  evaluationMethod?: string | null;
  priceFormulaConfig?: Record<string, unknown> | null;
  /** 去极值开关（2026-09-26）：true=≥5 专家去 1 高 1 低后均分（默认）；false=全额均分 */
  scoreTrimEnabled?: boolean;
  /** A-113：唱标字段动态配置（null = 内置默认四字段；OPENING 起锁定不可改） */
  openingFieldConfig?: { fields?: OpeningFieldDef[] } | null;
  suppliers: BidProjectSupplierInfo[];
  openingSession: BidOpeningSessionInfo | null;
  openingRecords: Array<{
    id: string;
    bidSupplierId: string;
    bidPrice?: string | null;
    deliveryPeriod?: string | null;
    status: string;
    objectionReason?: string | null;
  }>;
  experts: BidProjectExpertInfo[];
  scoreItems: Array<{
    id: string;
    name: string;
    category: ScoreCategory;
    maxScore: number;
    weight?: number | null;
  }>;
  archiveItems: BidArchiveItemInfo[];
  /** 评标结果汇总（A4 已补齐：getProject include 下发，生成前为空数组）——A1/A3 公示与中标通知书、
   *  开标确认面板「评标资料接收」区块候选人与金额表均消费；查询/生成入口在 :3007 评标管理 tab */
  evaluationResults?: BidEvaluationResultInfo[];
  // ── 开标主持人指派（R1 硬分流）──
  assignedHostUserId?: string | null;
  assignedHostUser?: { id: string; username: string; displayName: string } | null;
  supervisionLogs?: Array<{ time: string; role: string; target: string; action: string; result: string; riskFlag: string }>; // G2
  expertDisputes?: Array<{ // D2: 专家异议工单（采购端裁决用）
    id: string; expertName: string; type: string; // scoring | procedure | other
    title: string; content: string; status: string; // open | resolved | rejected
    response?: string | null; createdAt: string;
    resolvedAt?: string | null; resolvedBy?: string | null;
  }>;
}

export function getBidProjectDetail(bidProjectId: string) {
  return api.get<BidProjectDetail>(`/bid/projects/${bidProjectId}`);
}

/** 列出可指派的开标主持人（:3005 选择器用；2026-10-15 起候选=项目公司内 bid_host/leader/staff） */
export function listBidHosts(projectId?: string) {
  const q = new URLSearchParams();
  if (projectId) q.set('projectId', projectId);
  return api.get<Array<{ id: string; username: string; displayName: string; role: string }>>(
    `/bid/hosts${q.size ? `?${q}` : ''}`,
  );
}

/** 指派/改派/清除开标主持人。userId=null 清除指派 */
export function assignBidHost(projectId: string, userId: string | null) {
  return api.patch<{ id: string; assignedHostUser: { id: string; username: string; displayName: string } | null }>(
    `/bid/projects/${projectId}/assigned-host`,
    { userId },
  );
}

/** 评标结果（供 BidProjectDetail.evaluationResults 中标通知书/公示展示；
 *  查询/生成入口已迁 :3007 评标管理 tab，本端不再持有写操作） */
export interface BidEvaluationResultInfo {
  id: string;
  supplierId: string;
  supplierName: string;
  totalScore: string; // Decimal 序列化为字符串
  averageScore: string;
  rank: number;
  recommended: boolean;
  /** 定标事实（2026-12-08 多家中标）：中标人集合可多行；生成默认 rank1，并列经 :3007 标记 */
  winner?: boolean;
  disqualified: boolean;
  bidPrice?: string | null; // A4: 供应商报价（从评标结果流入）
  generatedAt: string;
}

/* ── 归档 ── */

/**
 * 一键归档。scope='opening'：开标归档（仅开标文件，流标/废标场景，终局）；
 * 'full'（默认）：完整归档（须已生成评标结果）。
 */
export function archiveAll(bidProjectId: string, scope: 'opening' | 'full' = 'full') {
  return api.post<BidProjectDetail>(`/bid/projects/${bidProjectId}/archive-all`, { scope });
}

/** 归档包导出直链（同源 rewrite，cookie 自动携带；CSV 走浏览器下载，JSON 可 fetch） */
export function archivePackageExportUrl(bidProjectId: string, format: 'json' | 'csv' = 'json') {
  return `/api/bid/projects/${bidProjectId}/archive-package/export?format=${format}`;
}

export function exportArchivePackageJson(bidProjectId: string) {
  return api.get<Record<string, unknown>>(archivePackageExportUrl(bidProjectId, 'json'));
}

/** 正选↔候补角色互换（开标确认页操作→替换） */
export function swapExpertRole(bidProjectId: string, fromExpertId: string, toExpertId: string) {
  return api.post<{ success: boolean }>(`/bid/projects/${bidProjectId}/swap-expert`, { fromExpertId, toExpertId });
}

/* ── 评标签字包（:3007 生成，:3005 归档闸门展示用，只读） ── */

export type SignStatusValue = 'PENDING' | 'SIGNED' | 'REFUSED_DISSENT' | 'DEEMED_AGREED';

export interface SignPacketExpertRow {
  expertId: string;
  name: string;
  major: string;
  role: string;
  /** 邀请状态（P3-27）：pending/declined 家不在签字闭环分母——前端警示名单过滤依据 */
  invitationStatus?: string;
  isLead: boolean;
  isPurchaserRepresentative: boolean;
  signStatus: SignStatusValue;
  signStatusAt: string | null;
  signScanUrl: string | null;
  dissentingOpinion: string | null;
  dissentingReason: string | null;
}

export interface SignPacketResponse {
  stage: string;
  resultsGenerated: boolean;
  canGenerate: boolean;
  packet: {
    id: string;
    sha256: string;
    generatedAt: string;
    downloadUrl: string;
    signPageScanUrl: string | null;
    closedAt: string | null;
    closed: boolean;
    handoverFileAssetId: string | null;
    handoverSha256: string | null;
    handoverDownloadUrl: string | null;
  } | null;
  experts: SignPacketExpertRow[];
  allClosed: boolean;
}

export function getSignPacket(bidProjectId: string) {
  return api.get<SignPacketResponse>(`/bid/projects/${bidProjectId}/sign-packet`);
}

/* ── C3 转非招标方式成交登记（A-199）：流标项目改用非招标方式后的成交结果 ── */

export type NonTenderDealRecord = {
  id: string; bidProjectId: string; pmItemId: string | null;
  method: string; winnerSupplierId: string | null; winnerName: string;
  dealAmount: string | null; fileAssetId: string | null; note: string | null;
  recordedAt: string; createdAt: string;
};

export async function registerNonTenderDeal(
  bidProjectId: string,
  body: { method: string; winnerName: string; winnerSupplierId?: string; dealAmount?: number; fileAssetId?: string; note?: string },
) {
  return api.post<NonTenderDealRecord>(`/bid/projects/${bidProjectId}/non-tender-deal`, body);
}

export async function getNonTenderDeal(bidProjectId: string) {
  return api.get<NonTenderDealRecord | null>(`/bid/projects/${bidProjectId}/non-tender-deal`);
}

/* ── A-113/A-115：唱标字段配置 + 开标记录模板库（:3005 开标确认面板「唱标字段配置」卡）── */

/**
 * 唱标字段定义——形状权威在后端 `apps/api/src/bid/opening-field-config.util.ts`（OpeningFieldDef），
 * 此处为前端镜像（两侧互指，改形状须同步）。法定不变量：amount/period/qualityTarget/bondStatus
 * 四法定键不可删、type 不可改（配置只能增列/调序/改标签）；label ≤20 字；select 须带非空 options。
 */
export type OpeningFieldType = 'text' | 'number' | 'select';
export type StatutoryOpeningKey = 'amount' | 'period' | 'qualityTarget' | 'bondStatus';

export const STATUTORY_OPENING_KEYS: readonly StatutoryOpeningKey[] = ['amount', 'period', 'qualityTarget', 'bondStatus'];

export interface OpeningFieldDef {
  /** 唯一键；法定四键不可删、type 固定 */
  key: string;
  /** 列/表单标签（非空，≤20 字） */
  label: string;
  type: OpeningFieldType;
  /** type=select 必填（非空选项集） */
  options?: string[];
  /** 默认 false；法定四字段恒 true */
  required?: boolean;
  /** 复用既有解密封预填（仅法定键——动态键无密封源） */
  prefillFrom?: StatutoryOpeningKey;
}

/** 内置默认四字段镜像（后端 DEFAULT_OPENING_FIELDS 权威；保证金下拉选项取 @water-erp/shared 枚举） */
export const DEFAULT_OPENING_FIELDS: readonly OpeningFieldDef[] = [
  { key: 'amount', label: '报价', type: 'text', required: true, prefillFrom: 'amount' },
  { key: 'period', label: '工期', type: 'text', required: true, prefillFrom: 'period' },
  { key: 'qualityTarget', label: '质量承诺', type: 'text', required: true, prefillFrom: 'qualityTarget' },
  { key: 'bondStatus', label: '保证金', type: 'select', options: [...BOND_STATUS_OPTIONS], required: true, prefillFrom: 'bondStatus' },
];

/** resolveOpeningFieldConfig 镜像（后端权威）：openingFieldConfig.fields 非空数组 → 用之，否则默认四字段 */
export function resolveOpeningFields(
  project: { openingFieldConfig?: { fields?: OpeningFieldDef[] } | null } | null | undefined,
): OpeningFieldDef[] {
  const fields = project?.openingFieldConfig?.fields;
  return Array.isArray(fields) && fields.length > 0
    ? fields.map((f) => ({ ...f }))
    : DEFAULT_OPENING_FIELDS.map((f) => ({ ...f, ...(f.options ? { options: [...f.options] } : {}) }));
}

/** A-113：配置项目唱标字段。{fields} 手工录入或 {fromTemplateId} 从模板应用（PUT 统一写径）；
 *  开标开始后 409 OPENING_FIELDS_LOCKED，形状非法 400 OPENING_FIELD_CONFIG_INVALID */
export function setOpeningFieldConfig(
  projectId: string,
  body: { fields: OpeningFieldDef[] } | { fromTemplateId: string },
) {
  return api.put<{ fields: OpeningFieldDef[] }>(`/bid/projects/${projectId}/opening-field-config`, body);
}

/** 开标记录模板导出列定义（与后端 bid.service.ts 监管 CSV 导出对齐） */
export interface OpeningExportColumn {
  key: string;
  label: string;
}

/** 通用工作模板（A-115）：kind=opening_record 开标记录（content.fields 唱标字段 + 既有 content.columns 导出列）｜evaluation 评标 */
export interface WorkTemplateRef {
  id: string;
  kind: string;
  name: string;
  content: { columns?: OpeningExportColumn[]; fields?: OpeningFieldDef[] };
  isActive: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 列某 kind 全部模板（后端按 isActive desc, updatedAt desc 排序） */
export function listWorkTemplates(kind: string) {
  return api.get<WorkTemplateRef[]>(`/work-templates/${kind}`);
}

/** 新建模板；同 kind 同名 → 400 TEMPLATE_DUPLICATE；opening_record 含 fields 时走形状校验 */
export function createWorkTemplate(body: { kind: string; name: string; content: { columns?: OpeningExportColumn[]; fields?: OpeningFieldDef[] } }) {
  return api.post<WorkTemplateRef>('/work-templates', body);
}

/** 修改模板（name/content；kind 不可改）。content 整体替换——保留既有 columns 须随 body 带回 */
export function updateWorkTemplate(id: string, body: { name?: string; content: { columns?: OpeningExportColumn[]; fields?: OpeningFieldDef[] } }) {
  return api.patch<WorkTemplateRef>(`/work-templates/${id}`, body);
}

/** 设为生效（同 kind 其余自动停用） */
export function activateWorkTemplate(id: string) {
  return api.post<WorkTemplateRef>(`/work-templates/${id}/activate`, {});
}

/** 删除模板；生效中禁删 → 400 TEMPLATE_ACTIVE_DELETE_FORBIDDEN（先启用其他模板） */
export function deleteWorkTemplate(id: string) {
  return api.delete<{ deleted: boolean }>(`/work-templates/${id}`);
}

/** 核验矩阵（2026-09-18 身份核验设计 §4.5 / R5 2026-09-20）——:3005 归档面板只读核验完成度 */
export interface ExpertVerificationRow {
  id: string; expertName: string; expertRole: string;
  signedIn: boolean; method: string | null; occlusion: string | null;
  photoAssetId: string | null; signedInAt: string | null;
  manualReason: string | null; confirmedByName: string | null;
}
export interface ExpertVerificationMatrix { projectId: string; mode: string; experts: ExpertVerificationRow[] }
export function getExpertVerification(projectId: string) {
  return api.get<ExpertVerificationMatrix>(`/bid/projects/${projectId}/expert-verification`);
}
