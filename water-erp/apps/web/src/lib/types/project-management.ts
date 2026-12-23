import { PROJECT_MANAGEMENT_STATUS_LABEL as SHARED_PMI_STATUS_LABEL } from '@water-erp/shared';

export const PROCUREMENT_METHODS = [
  '谈判采购',
  '竞价采购',
  '直接采购',
  '邀请招标',
  '公开招标',
  '询比采购',
] as const;

export type ProcurementMethod = (typeof PROCUREMENT_METHODS)[number];

export const PROCUREMENT_CATEGORY_OPTIONS: string[] = [
  '生产技术类采购',
  'EPC项目采购',
  'EPC管理采购',
  '公用集中采购',
  '科技研发类采购',
  '信息化采购',
  '其他',
];

export type StageConfig = {
  key: string;
  label: string;
};

export const PROCUREMENT_METHOD_STAGES: Record<ProcurementMethod, StageConfig[]> = {
  '谈判采购': [
    { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
    { key: 'INITIATION', label: '采购立项' },
    { key: 'TENDER_DOCUMENT', label: '谈判文件' },
    { key: 'PUBLIC_ANNOUNCEMENT', label: '采购公告公示' },
    { key: 'EXPERT_SELECTION', label: '专家选取' },
    { key: 'BID_EVALUATION', label: '开标评标' },
    { key: 'AWARD_DECISION', label: '定标' },
    { key: 'CONTRACT', label: '合同' },
  ],
  '竞价采购': [
    { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
    { key: 'INITIATION', label: '采购立项' },
    { key: 'TENDER_DOCUMENT', label: '采购文件' },
    { key: 'PUBLIC_ANNOUNCEMENT', label: '采购公告公示' },
    { key: 'EXPERT_SELECTION', label: '专家抽取' },
    { key: 'BID_EVALUATION', label: '开标评标' },
    { key: 'AWARD_DECISION', label: '定标' },
    { key: 'CONTRACT', label: '合同' },
  ],
  '直接采购': [
    { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
    { key: 'INITIATION', label: '采购立项' },
    // 谈判文件（2026-11-18 用户裁定）：直接采购 03 步骤更名，与谈判采购同口径
    { key: 'TENDER_DOCUMENT', label: '谈判文件' },
    { key: 'SUPPLIER_INVITATION', label: '供应商邀请' },
    { key: 'EXPERT_SELECTION', label: '专家选取' },
    { key: 'BID_EVALUATION', label: '开标评标' },
    { key: 'AWARD_DECISION', label: '定标' },
    { key: 'CONTRACT', label: '合同' },
    // 09 直接采购备案表（2026-09-28，《集团采购管理办法》附件6）：合同后、归档前备案
    { key: 'DIRECT_PURCHASE_FILING', label: '直接采购备案表' },
  ],
  '邀请招标': [
    { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
    { key: 'INITIATION', label: '采购立项' },
    { key: 'TENDER_DOCUMENT', label: '招标文件' },
    { key: 'SUPPLIER_INVITATION', label: '供应商邀请' },
    { key: 'EXPERT_SELECTION', label: '专家抽取' },
    { key: 'BID_EVALUATION', label: '开标评标' },
    { key: 'AWARD_DECISION', label: '定标' },
    { key: 'CONTRACT', label: '合同' },
  ],
  '询比采购': [
    { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
    { key: 'INITIATION', label: '采购立项' },
    { key: 'TENDER_DOCUMENT', label: '采购文件' },
    { key: 'PUBLIC_ANNOUNCEMENT', label: '采购公告公示' },
    { key: 'EXPERT_SELECTION', label: '专家选取' },
    { key: 'BID_EVALUATION', label: '开标评标' },
    { key: 'AWARD_DECISION', label: '定标' },
    { key: 'CONTRACT', label: '合同' },
  ],
  // 公开招标（2026-11-20）：邀请招标同构，供应商邀请换招标公告公示（法定口吻：
  // 04 显「招标公告公示」、03 显法定名「招标文件」——邀请招标先例）
  '公开招标': [
    { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
    { key: 'INITIATION', label: '采购立项' },
    { key: 'TENDER_DOCUMENT', label: '招标文件' },
    { key: 'PUBLIC_ANNOUNCEMENT', label: '招标公告公示' },
    { key: 'EXPERT_SELECTION', label: '专家抽取' },
    { key: 'BID_EVALUATION', label: '开标评标' },
    { key: 'AWARD_DECISION', label: '定标' },
    { key: 'CONTRACT', label: '合同' },
  ],
};

export const PROJECT_WORKFLOW_STAGES_ALL: StageConfig[] = [
  { key: 'PROCUREMENT_DEMAND', label: '采购需求' },
  { key: 'INITIATION', label: '采购立项' },
  { key: 'TENDER_DOCUMENT', label: '采购文件' },
  { key: 'SUPPLIER_INVITATION', label: '供应商邀请' },
  { key: 'PUBLIC_ANNOUNCEMENT', label: '采购公告公示' },
  { key: 'EXPERT_SELECTION', label: '专家抽取' },
  { key: 'BID_EVALUATION', label: '开标评标' },
  { key: 'AWARD_DECISION', label: '定标' },
  { key: 'CONTRACT', label: '合同' },
  // 直接采购专属（09 备案表）：仅直接采购模板包含；放全集只为 StageKey 联合类型覆盖
  { key: 'DIRECT_PURCHASE_FILING', label: '直接采购备案表' },
];

export type ProjectWorkflowStageKey = (typeof PROJECT_WORKFLOW_STAGES_ALL)[number]['key'];

// Legacy stages for backward compatibility
export const PROJECT_WORKFLOW_STAGES = [
  { key: 'INITIATION', label: '采购立项' },
  { key: 'TENDER_DOCUMENT', label: '采购文件' },
  { key: 'PUBLIC_ANNOUNCEMENT', label: '采购公告公示' },
  { key: 'SUPPLIER_INVITATION', label: '供应商邀请' },
  { key: 'EXPERT_SELECTION', label: '专家抽取' },
  { key: 'BID_EVALUATION', label: '开标评标' },
  { key: 'AWARD_DECISION', label: '定标' },
  { key: 'CONTRACT', label: '合同' },
] as const;

export type ProjectStageStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED';

export const PROJECT_STAGE_STATUS_LABELS: Record<ProjectStageStatus, string> = {
  NOT_STARTED: '未开始',
  IN_PROGRESS: '进行中',
  COMPLETED: '已完成',
};

/** 待补充阶段（2026-11-09 用户裁定）：仅采购需求、采购立项。「跳过，手动填写」建项时
 *  不上传两表，这两阶段保持未开始且已被当前阶段越过；读侧据此显示「待补充」并开放
 *  补传与补录完成。状态不落库，仅当前轮生效。 */
export const PENDING_SUPPLEMENT_STAGE_KEYS = new Set<string>(['PROCUREMENT_DEMAND', 'INITIATION']);

/** 未开始的需求/立项，且同轮序号小于当前阶段行 */
export function isPendingSupplementStage(
  stage: { stageKey: string; status: ProjectStageStatus; stageOrder: number; round?: number | null },
  ctx: { stages: Array<{ stageKey: string; stageOrder: number; round?: number | null }>; currentStage: string | null; currentRound?: number | null },
): boolean {
  if (stage.status !== 'NOT_STARTED') return false;
  if (!PENDING_SUPPLEMENT_STAGE_KEYS.has(stage.stageKey)) return false;
  if ((stage.round ?? 1) !== (ctx.currentRound ?? 1)) return false;
  if (!ctx.currentStage) return false;
  const currentRow = ctx.stages.find(
    (s) => s.stageKey === ctx.currentStage && (s.round ?? 1) === (ctx.currentRound ?? 1),
  );
  return !!currentRow && stage.stageOrder < currentRow.stageOrder;
}

/** 需求/立项完成但未上传任何文件（2026-11-24 用户裁定）：项目管理/采购进度卡片的
 *  该步骤不显绿、按白色（未完成观感）呈现，提示材料缺位。兼容两种数据形状——
 *  项目管理列表带 attachments 数组，/progress/stats 带 attachmentCount 计数。 */
export function isCompletedEarlyStageWithoutFiles(
  stage: { stageKey: string; status: string; attachments?: unknown[] | null; attachmentCount?: number | null },
): boolean {
  if (stage.status !== 'COMPLETED') return false;
  if (!PENDING_SUPPLEMENT_STAGE_KEYS.has(stage.stageKey)) return false;
  const count = typeof stage.attachmentCount === 'number'
    ? stage.attachmentCount
    : Array.isArray(stage.attachments) ? stage.attachments.length : 0;
  return count === 0;
}

export type ProjectManagementAttachment = {
  id?: string;
  fileName: string;
  objectKey: string;
  mimeType: string;
  fileSize: number;
  uploadedById?: string;
  createdAt?: string;
};

/** 解析入口登记的暂存附件：只有记录 id 与展示字段，不带存储键（2026-12 审计第 2 处） */
export type ExtractedAttachment = { id: string; fileName: string; mimeType: string; fileSize: number };
/** 提交到接口的附件引用——只带解析入口返回的记录 id（`buildProjectManagementCreatePayload` 的返回里用它） */
export type AttachmentRef = { attachmentId: string };

export type ProjectManagementStage = {
  id: string;
  stageKey: ProjectWorkflowStageKey;
  stageName: string;
  stageOrder: number;
  round?: number | null;
  stageCode?: string | null; // 阶段唯一编号（<项目编号>-<阶段缩写>-R<轮次>，如 SWHI-TP-2026090901-GG-R1）
  status: ProjectStageStatus;
  note?: string | null;
  completedAt?: string | null;
  /** 正式盖章版采购文件指针（2026-09-26）：用户标记哪个附件是正式文件就认哪个（不限类型）。
   *  03 完成强制闸读此指针；附件被删/整体替换时后端 SetNull 自动回空 */
  officialTenderAttachmentId?: string | null;
  officialTenderConfirmedAt?: string | null;
  recycledAt?: string | null; // 移入回收站时间（3 年保留期起算点，恢复时清空）
  createdAt?: string;
  updatedAt?: string;
  attachments: ProjectManagementAttachment[];
};

export type ProjectManagementItemStatus = 'ACTIVE' | 'ARCHIVED' | 'RECYCLED' | 'TERMINATED';

/** 彻底删除留痕（墓碑）——spec 2026-11-12 §5。后端 deletedAt 倒序最近 200 条。 */
export interface ProjectDeletionRecord {
  id: string;
  projectId: string;
  title: string;
  projectCode?: string | null;
  requesterName: string;
  requesterDepartment: string;
  procurementMethod: string;
  budgetAmount?: number | null;
  companyId?: string | null;
  companyName?: string | null;
  terminatedAt?: string | null;
  terminationReason?: string | null;
  terminatedStage?: string | null;
  terminatedByName?: string | null;
  terminatedRoundNo?: number | null;
  /** 终止时项目简报快照（存量未终止移除的行为 null） */
  analysisSummary?: string | null;
  recycledAt?: string | null;
  deletedAt: string;
  deletedByName: string;
}

export const PROJECT_MANAGEMENT_STATUS_LABELS: Record<ProjectManagementItemStatus, string> = SHARED_PMI_STATUS_LABEL;

export type ProjectFileAnalysis = {
  objectKey: string;
  fileName: string;
  stageMatch: string;
  contentSummary: string;
};

export type ProjectDetailAnalysis = {
  summary: {
    stageMatch: string;
    contentSummary: string;
  };
  fileAnalyses: ProjectFileAnalysis[];
};

export type ProjectManagementItem = {
  id: string;
  title: string;
  requesterName: string;
  requesterDepartment: string;
  procurementMethod: ProcurementMethod;
  procurementCategory: string;
  /** 采购组织形式（后端实体必填列，列表/详情原样返回——此处从宽可选，存量快照兼容） */
  procurementOrganizationForm?: string | null;
  /** 年度预算内（同上，后端实体必填列） */
  isAnnualBudget?: boolean | null;
  budgetAmount: number;
  /** 预算金额文字形态（2026-12-02 用户裁定）：预算填文字（如「详见采购文件」）时原文落本列、
   *  budgetAmount 为 0——展示/公告预填优先本列（pmiBudgetDisplay），统计汇总读数值列 */
  budgetAmountText?: string | null;
  projectReason: string;
  supplierRequirements: string;
  currentStage: ProjectWorkflowStageKey;
  currentRound?: number | null;
  status: ProjectManagementItemStatus;
  archivedProcurementRoundId?: string | null;
  // 需求表独有字段
  demandProject?: string | null;
  demandContractNumber?: string | null;
  demandProcurementTitle?: string | null; // 采购需求标题（prefill-from-project 消费）
  contractNumber?: string | null;
  departmentNumber?: string | null;
  projectCode?: string | null;
  recycledAt?: string | null; // 移入回收站时间（3 年保留期起算点，回收站抽屉消费）
  // 提取的关键信息（分步骤展示）
  initiationDate?: string | null;
  projectOverview?: string | null;
  bidOpeningTime?: string | null;
  // 「采购文件获取时间」字段已删（2026-11-20 用户裁定，概念整体退役）
  // B1（GB/T 43711 7.2.1.2 采购方案要素，选填）
  implementerName?: string | null;
  contractPricingType?: string | null;
  sectionPlan?: string | null;
  activitySchedule?: string | null; // 采购活动时间安排（公告「工期及进度要求」直填来源）
  riskMeasures?: string | null;
  invitedSuppliers?: string | null;
  paymentPerformance?: string | null;
  expertInfo?: string | null;
  biddingUnits?: string | null;
  awardedSupplier?: string | null;
  contractAmount?: number | null;
  /** 合同签订时间（2026-12-22）：接口回 ISO（北京零点时刻）；展示按 +08 墙钟取 YYYY-MM-DD（contractVerify 库 isoToYmd） */
  contractSignDate?: string | null;
  archivedAt?: string | null;
  // 项目终止（2026-09-20）
  terminationReason?: string | null;
  terminatedAt?: string | null;
  terminatedStage?: string | null;
  terminatedProcurementRoundId?: string | null;
  terminatedById?: string | null;
  terminatedByName?: string | null;
  terminationSnapshot?: {
    stages?: Array<{
      stageKey: string;
      stageName: string;
      status: string;
      round: number;
      attachments: Array<{ fileName: string; objectKey: string; uploadedAt: string; uploadedBy: string | null }>;
    }>;
  } | null;
  createdById?: string | null;
  createdByName?: string | null;
  /** 公司归属（写时快照）：创建人所属公司；null=未归属（admin 公司视图「未归属」桶） */
  companyId?: string | null;
  companyName?: string | null;
  createdAt?: string;
  updatedAt?: string;
  stages: ProjectManagementStage[];
};

// Field comparison types
export type FieldComparison = {
  fieldName: string;
  label: string;
  initiationValue?: string;
  demandValue?: string;
  selectedValue?: string;
  hasConflict: boolean;
};

// AI identify field types
export type FieldCandidate = {
  value: string;
  confidence: number;
  location: string;
};

// Helper functions
export function getStagesForMethod(method: ProcurementMethod): StageConfig[] {
  return PROCUREMENT_METHOD_STAGES[method] || PROCUREMENT_METHOD_STAGES['谈判采购'];
}
