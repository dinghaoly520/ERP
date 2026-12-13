/* ============================================================================
   共享类型定义 — 所有门户应用的唯一类型来源
   ============================================================================ */

/* ── 用户 & 认证 ── */

export type SupplierStatus = 'PENDING' | 'RETURNED' | 'APPROVED' | 'REJECTED' | 'DISABLED' | 'BLACKLIST';
export type ChangeStatus = 'PENDING' | 'APPROVED' | 'REJECTED';
export type BidStage = 'DOWNLOAD' | 'SUBMIT' | 'OPENING' | 'EVALUATING' | 'ARCHIVED' | 'ABORTED';

/* ── AI 辅助评标 per-item（Phase 6）── */

/** 价格评分项的计算依据（程序按评标办法算分后写入；模型的报价分析在 reason 里，不知道公式） */
export interface AiPriceBasis {
  /** project_formula=项目配置的公式；lowest_price_rule=最低价类办法；mean_deviation=报价偏离平均价估算 */
  kind: 'project_formula' | 'lowest_price_rule' | 'mean_deviation';
  label: string;
  source: string;
  note: string;
}

/**
 * 价格评分项里模型写的结构化报价分析（仅 PRICE 项，分析进程写入；接口原样返回）。
 * 有它，这一项的证据就是模型写的；理由是不是模型写的，看它与这里的正文是否相同——显不显示由 priceItemText 按口径定（ai-price-item-text.ts）。
 * 这里只列门户用得到的正文一项，其余字段（偏离度、报价策略、价格风险等）不在门户显示。
 */
export interface AiPriceAnalysis {
  /** 模型写的报价分析正文（评分项的理由就是它） */
  analysis?: string | null;
  [key: string]: unknown;
}

export interface AiScoreItem {
  scoreItemId: string;
  category: string;
  name: string;
  score: number;
  maxScore: number;
  reason?: string;
  evidence?: string;
  confidence?: number;
  /** 审查项（资格、响应两类）的结论：true 通过、false 不通过、null 待核对；其它项可空 */
  pass?: boolean | null;
  /** A2：多次采样差值大，提示专家重点复核 */
  unstable?: boolean;
  /** per-item 正向事实（引用标书原文）；LLM 评分项产出，价格项为空 */
  strengths?: string[];
  /** per-item 需关注事项（引用原文或缺失说明） */
  weaknesses?: string[];
  /** 价格项的计算依据（仅 PRICE 项） */
  priceBasis?: AiPriceBasis;
  /** 价格项里模型写的结构化报价分析（仅 PRICE 项；未计价格分的项不带） */
  priceAnalysis?: AiPriceAnalysis | null;
}
/** ★实质性条款响应核查：allMet 由程序按 unmet 是否为空得出；pending=需人工核对 */
export interface AiStarredResponse {
  allMet: boolean;
  unmet?: string[];
  pending?: string[];
}
export interface RequirementResponse {
  requirementId: string;
  category: 'qualification' | 'technical' | 'commercial';
  tenderContent: string;
  isStarred: boolean;
  status: 'met' | 'partial' | 'unmet' | 'not_found';
  excerpt: string;
  location: { fileId: string; page: number } | null;
  confidence: number;
  /** excerpt 是否经原文校验（A1 防页码/摘录幻觉）；undefined=未校验 */
  verified?: boolean;
  /** AI 报错页码后是否修正为真实页（A1） */
  pageCorrected?: boolean;
}
export interface BidRequirementReview {
  requirementId: string;
  category: string;
  verdict: 'ack' | 'dispute' | 'doubt';
  note?: string | null;
}
export type AnnouncementType = 'BID_NOTICE' | 'WIN_NOTICE' | 'POLICY' | 'PLATFORM';
export type AnnouncementStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';

export interface User {
  id: string;
  username: string;
  displayName: string;
  email?: string;
  role: string;
  isActive: boolean;
  /** 临时需求方代表账号（2026-11-05）：仅项目存续期可登录专家门户，项目终态自动失效 */
  isTempExpert?: boolean;
}

/* ── 投标项目 ── */

export interface BidProject {
  id: string;
  projectCode: string;
  name: string;
  procurementMethod: string;
  openTime: string;
  deadline: string;
  stage: string;
  riskNote?: string;
  budget?: number;
  scope?: string;
  qualification?: string;
  contact?: string;
  roundMode?: string | null;
  currentRoundNo?: number;
  /** W3 价格与评标办法（PATCH price-config；getProject include 随详情下发，null=未设置）——
   *  :3007 生成规则文案/各端口径展示消费（summarizeEvaluationRules），口径见 evaluation-rules.ts */
  ceilingPrice?: number | string | null;
  evaluationMethod?: string | null;
  priceFormulaConfig?: Record<string, unknown> | null;
  /** 去极值开关（2026-09-26）：true=≥5 专家去 1 高 1 低后均分（默认）；false=全额均分 */
  scoreTrimEnabled?: boolean;
  /** 被指派的开标主持人（getProject include 随详情下发；2026-10-15 起候选=项目公司内 bid_host/leader/staff，
   *  :3007 现场执行权按此判定——前端 canHost= admin 或本人，不再按角色） */
  assignedHostUser?: { id: string; username: string; displayName: string } | null;
  _count?: { suppliers: number };
}

export interface BidSupplier {
  id: string;
  supplierId?: string;
  supplierName: string;
  downloadStatus: string;
  submitStatus: string;
  encryptStatus: string;
  receiptNo?: string;
  decryptStatus: string;
  decryptError?: string | null;
  confirmStatus: string;
  bidValidity?: string; // P2：废标有效性（'valid' | 'invalid'），后端 BidSupplier.bidValidity
  /** 双信封 v2（T15）：解密失败归因（BIDDER | PLATFORM | UNKNOWN）——后端 BidSupplier.dangerAttribution 列，随项目详情下发 */
  dangerAttribution?: string | null;
  /** 双信封 v2（T17）：'dual-v2' = 新轨（供应商自解），null/旧值 = 旧轨（主持端代解密）——后端由 SupplierBidSubmission 派生下发 */
  envelopeVersion?: string | null;
  /** 双信封 v2（T17）：管理方已解外层时间（SupplierBidSubmission.outerDecryptedAt 派生下发） */
  outerDecryptedAt?: string | null;
  decryptedAt?: string | null; // A-111：解密成功时间（BidSupplier 列，SUCCESS 终局事务写入）
  /** 双信封 v2（T17）：供应商首次领取解密包时间（§5.5 归因矩阵行 2/3 判定依据，SupplierBidSubmission.packageFetchedAt 派生下发） */
  packageFetchedAt?: string | null;
}

export interface BidExpert {
  id: string;
  expertName: string;
  major: string;
  /** 正选/候补（API myExpertRecord 全行展开实发；第四波 B8 平板候补待命卡判定用） */
  expertRole?: string;
  signedIn: boolean;
  phoneMasked?: string | null;
  avoidanceConfirmed: boolean;
  aiConsentConfirmed?: boolean;
  aiConsentAt?: string | null;
  // P3 host 态（2026-09-20 spec §4.2）：主持人核验登记字段（self 态恒 false/null）
  identityVerified?: boolean;
  identityVerifiedByName?: string | null;
  identityDocType?: string | null;
  identityNote?: string | null;
  signInMeta?: unknown;
  progress: number;
  totalScore: number;
  reportConfirmed?: boolean;
  conflictedSupplierIds?: string[];
  isLead?: boolean; // C2
  confidentialityAgreed?: boolean; // P4
  confidentialityAgreedAt?: string | null; // P4
  disciplineAgreed?: boolean; // P4
  disciplineAgreedAt?: string | null; // P4
  reportConfirmedAt?: string | null;
  /** 评标室口令通过时间（2026-09-20 spec §4；>= 项目 roomCodeAt 即有效） */
  roomVerifiedAt?: string | null;
}

export interface BidScorePoint {
  id: string;
  scoreItemId: string;
  name: string;
  fullScore: number | string;
  seq: number;
  evidenceHint: string | null;
  /** 招标文件章节名（AI 提取得分点时记录） */
  evidenceSection?: string | null;
  /** Phase 1：关联招标条款 requirementId 列表（N:M 指引；用于条款核对→打分草稿派生） */
  linkedRequirementIds?: string[] | null;
  objective: boolean;
  createdAt: string;
}

export interface BidScoreItem {
  id: string;
  category: string;
  name: string;
  maxScore: number;
  scoringCriteria?: string | null;
  evidenceHint?: string | null;
  criteriaSource?: string | null;
  points?: BidScorePoint[];
}

/** AI 提取得分点建议（extractScorePoints 返回，前端审核展示用） */
export interface ScorePointSuggestion {
  name: string;
  fullScore: number;
  evidenceHint: string;
  objective: boolean;
  evidenceSection?: string;   // 招标文件章节名
  confidence?: number;        // 0-1 信心分
  adjusted?: boolean;         // fullScore 被等比缩放
  duplicate?: boolean;        // 与已有得分点高度相似
}

/** 一键 AI 提取：按评分项分组的得分点建议（extract-all 端点返回） */
export interface ScorePointSuggestionGroup {
  itemId: string;
  itemName: string;
  category: string; // ScoreCategory 联合，与 BidScoreItem.category 保持一致用 string
  maxScore: number;
  suggestions: ScorePointSuggestion[];
}

export interface BidSupervisionLog {
  id: string;
  time: string;
  role: string;
  target: string;
  action: string;
  result: string;
  riskFlag: string;
}

export interface BidSupervisionAnnotation {
  id: string;
  projectId: string;
  supplierId: string;
  status: 'flagged' | 'escalated' | 'cleared';
  notes?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BidArchiveItem {
  id: string;
  name: string;
  ownerRole: string;
  status: string;
  hashDigest?: string;
  archivedAt?: string;
}

export interface BidClarification {
  id: string;
  type: string;
  question: string;
  issuer: string;
  supplierName: string;
  supplierId?: string;
  status: string;
  reply?: string;
  aiSummary?: string; // P1-F：LLM 提炼的回复要点（供全体评委速读）
  createdAt: string;
  updatedAt: string;
}

export interface BidProjectDetail extends BidProject {
  suppliers: BidSupplier[];
  openingSession?: { host: string; supervisor: string | null; status: string; decryptWindowStart: string; decryptWindowEnd: string; remainingSeconds: number; handoverAt?: string | null; handoverAssetId?: string | null; pausedAt?: string | null; totalPausedMs?: number };
  openingRecords: {
    id: string; supplierName: string; amount: string; period: string; qualityTarget: string;
    bondStatus: string; decryptResult: string; confirmStatus: string;
    bidSupplierId?: string | null; objectionReason?: string | null;
    confirmedAt?: string | null; handledAt?: string | null; handledBy?: string | null; handleResult?: string | null;
  }[];
  experts: BidExpert[];
  scoreItems: BidScoreItem[];
  clarifications: BidClarification[];
  supervisionLogs: BidSupervisionLog[];
  archiveItems: BidArchiveItem[];
  supervisionAnnotations?: BidSupervisionAnnotation[];
}

/* ── 专家端 ── */

export interface ExpertStatistics {
  totalProjects: number;
  completedProjects: number;
  signedInProjects: number;
  pendingProjects: number;
  averageScore: number;
  recentActivity: BidSupervisionLog[];
}

export interface ExpertProject {
  id: string;
  expertName: string;
  major: string;
  signedIn: boolean;
  isLead?: boolean;
  avoidanceConfirmed: boolean;
  progress: number;
  totalScore: number;
  /** 闸3（2026-09-20 spec）：已确认评审报告=本人评标窗口闭合，首页移「已完结待归档」 */
  reportConfirmed?: boolean;
  createdAt: string;
  project: {
    id: string;
    projectCode: string;
    name: string;
    stage: string;
    openTime: string;
    suppliers: BidSupplier[];
    scoreItems: BidScoreItem[];
    _count: { clarifications: number };
  };
  scoreRecords: { id: string; expertId: string; supplierId: string; scoreItemId: string; score: number; passed?: boolean | null; reason?: string; scoreItem: BidScoreItem }[];
}

export interface ExpertProjectDetail extends BidProjectDetail {
  /** 评标截止时间（BidProject.evaluationDeadline）——EVALUATING 阶段提交闸门：过期后 submitScores/confirmReport 409 EVALUATION_OVERDUE（P2-2 前端据此出预警横幅） */
  evaluationDeadline?: string | null;
  /** P3 host 态（2026-09-20 spec §4.2）：身份核验模式闸（self/host/off）——专家端第 1 步锁定/解锁依据 */
  identityMode?: 'self' | 'host' | 'off';
  /** 评标室口令（2026-09-20 spec §4）：是否启用（明文仅 :3007 主持人可见；EVALUATING 且 roomCode 非空） */
  roomCodeActive?: boolean;
  /** 评标室口令：本人是否已验（与后端 assertRoomUnlocked 同口径）——false 即渲染门页 */
  roomCodeVerified?: boolean;
  myExpertRecord: BidExpert & { id: string };
  myScores: { id: string; expertId: string; supplierId: string; scoreItemId: string; score: number; passed?: boolean | null; reason?: string; scoreItem: BidScoreItem }[];
  /** 招标/采购文件元信息（仅 OPENING/EVALUATING active 项目附带，否则 null）；供专家独立核对原文。
   *  谈判采购项目无 BidDocument 公告轨（采购邀请书替代公告），回退 Redis 谈判配置轨：
   *  source='negotiation' 且 files 携带全部文件（refFileKeys 主轨 + attachFileIds 兼容轨），
   *  前端按列表渲染；首四字段（单文件形态）保持向后兼容。 */
  tenderDocument?: {
    title: string;
    fileName: string;
    fileSize: number;
    downloadUrl: string;
    source?: 'bid_document' | 'negotiation';
    files?: { id: string; name: string; size: number; mimeType?: string | null; downloadUrl: string }[];
  } | null;
}

export interface DecryptedDocuments {
  supplier: { id: string; name: string; decryptStatus: string };
  documents: {
    name: string;
    originalName: string;
    type: string;
    size: number;
    status: string;
    downloadUrl?: string;
    sha256?: string;
  }[];
  canView: boolean;
}

/** 识别说明里的一页（说明文字由后端统一给出，门户不自己拼） */
export interface OcrAttentionPageView {
  page: number;
  note: string;
}

/** 识别说明里的一份文档：采购文件，或某家投标人的技术标 / 商务标（supplierId 只在标书文档上有） */
export interface OcrAttentionDoc {
  label: string;
  supplierId?: string;
  supplierName?: string;
  pages: OcrAttentionPageView[];
}

/** 识别说明：识别可能不完整、需要对照原件核对的页。没有这样的页时后端给 null，界面不占位 */
export interface OcrAttentionSummary {
  guide: string;
  documents: OcrAttentionDoc[];
}

export interface AssistData {
  source?: 'ai_bidder_result' | 'rules_fallback';
  supplierName: string;
  generatedAt?: string;
  model?: string;
  // ── ai_bidder_result（per-item，Phase 6 新增）──
  totalScore?: number;
  scoreItems?: AiScoreItem[];
  categoryTotals?: Record<string, { score: number; max: number }>;
  keyInfo?: Record<string, unknown>;
  concordance?: any;
  concordanceStatus?: string;
  strengths?: any;
  weaknesses?: any;
  overallComment?: string;
  keyObservations?: string[];
  starredResponse?: AiStarredResponse;
  qualificationStatus?: string;
  riskLevel?: string;
  // ── rules_fallback（旧规则引擎结构，降级时用）──
  overall?: { score: number; level: string; breakdown: { compliance: { weight: number; score: number }; risk: { weight: number; score: number }; scoring: { weight: number; score: number } } };
  complianceCheck: { overall: string; score?: number; items: { name: string; status: string; detail: string }[] };
  riskAnalysis: { level: string; category: string; content: string; confidence?: number }[];
  scoreSuggestion: { category: string; name: string; suggestedScore: number; minScore?: number; maxScore: number; reason: string; confidence?: number }[];
  keyPoints: string[];
  requirements?: any;
  requirementResponses?: RequirementResponse[];
  reviews?: BidRequirementReview[];
  /** 兜底（rules_fallback）时带出：这家为什么没有 AI 深度分析结果——任务级或该供应商最新一行的失败原因
   *  （给人看的中文）；没有原因、或不是兜底时为空 */
  analysisFailureReason?: string | null;
  /** 识别说明（2026-12-04 难页识别第三层）：采购文件与本投标单位里识别可能不完整的页；没有这样的页为 null */
  ocrAttention?: OcrAttentionSummary | null;
}

export interface EvaluationReport {
  /** 第三波：全部活跃供应商被回避/废标（可评集合空）——提示核对回避申报或走流标/补选 */
  evaluableEmpty?: boolean;
  projectName: string;
  projectCode: string;
  expertName: string;
  expertProgress: number;
  signedIn: boolean;
  avoidanceConfirmed: boolean;
  supplierScores: {
    supplierName: string;
    totalScore: number;
    bidPrice?: string;
    /** 报价单位（2026-09-15 P1-1）：dual-v2 万元口径='万元'（服务端 resolveOpeningAmountUnitMap 派生），null=旧轨元/自由文本 */
    bidPriceUnit?: string | null;
    /** P1-9（UI审计）：废标标记——服务端按供应商 bidValidity === 'invalid' 派生 */
    invalid?: boolean;
    perSupplierComplete: boolean;
    categoryScores: Record<string, { total: number; max: number; items: { name: string; score: number; maxScore: number; passed?: boolean; reason?: string; points?: { name: string; checked: boolean; awardedScore: number; fullScore: number; note?: string }[] }[] }>;
  }[];
  scoreItems: BidScoreItem[];
  canConfirm: boolean;
  overallComplete: boolean;
  myDisputedReviews?: Array<{ supplierId: string; supplierName: string; requirementId: string; category: string; tenderContent: string; note: string }>;
}

/* ── 专家手写备忘（Phase ⑤）── */

export interface ExpertMemo {
  id: string;
  expertId: string;
  projectId: string;
  supplierId?: string | null;
  scoreItemId?: string | null;
  scorePointId?: string | null;
  contentText?: string | null;
  inkFileId?: string | null;
  sourceDevice?: string | null;
  createdAt: string;
  updatedAt: string;
}

/* ── 供应商端 ── */

export interface Supplier {
  id: string;
  userId: string;
  name: string;
  /** 供应商编号（SUP-000001，PG 序列生成，全局唯一） */
  supplierNo: string;
  /** 展示编号（2026-10-22 重编）：{归属公司编码}-{同公司入库序号}（如 SWHI-0001），详情接口计算返回；
   *  多公司挂靠以主归属 companyId 为准；无归属公司为 null → 前端回退 supplierNo */
  companyNo?: string | null;
  /** 入库时间（2026-10-22）：首次审批通过时刻，无审批留痕回退注册提交时间；详情接口计算返回 */
  entryAt?: string | null;
  creditCode: string | null;
  enterpriseType: string;
  legalPerson: string;
  /** 法定代表人身份证号（注册必填，存量数据可空） */
  legalPersonIdCard?: string | null;
  registeredAddress: string;
  businessScope: string;
  status: SupplierStatus;
  /** 三级注册审批当前级（2026-09-29）：STAFF/LEADER/ADMIN；null=非注册审批流程（已入库/被拒/存量） */
  reviewStage?: string | null;
  /** 临时供应商（凭邀请码注册）；到期为时间态判定（status 不变），到期后登录导流续期、业务写操作拦截 */
  isTemporary?: boolean;
  /** 临时供应商有效期截止（取注册/续期邀请码的 expiresAt）；null=正式供应商 */
  temporaryExpiresAt?: string | null;
  classificationId?: string;
  rejectReason?: string;
  returnReason?: string;
  /** 停用/黑名单原因（B6：独立字段，恢复时清空）；在库供应商为 null */
  disableReason?: string | null;
  /** 归属 ERP 公司名快照（2026-09-14 供应商按公司分组；admin 全部公司视图分组用） */
  companyName?: string | null;
  createdAt: string;
  updatedAt: string;
  user?: { id: string; username: string; displayName: string; email?: string; role: string; isActive: boolean };
  classification?: SupplierClassification;
  contacts?: SupplierContact[];
  qualifications?: SupplierQualification[];
  _count?: { evaluations: number };
  /** 平均评价等级（取该供应商历史评价 finalGrade 的众数，A/B/C/D/E）；无评价时为 null。由 supplier.service attachAvgScores 附带。 */
  _avgGrade?: string | null;
  /** 最近一次评价等级（A/B/C/D/E）；无评价时为 null。由 supplier.service attachAvgScores 附带。 */
  _latestEvalLevel?: string | null;
  /** 业务标签（2~8 个，由规则引擎回填 / 人工维护），用于智能选取匹配与可解释性。 */
  tags?: string[];
  /* ── 注册 2.0 扩展字段（存量数据可空）── */
  /** 公司 logo */
  logoUrl?: string | null;
  /** 机构代码 */
  organizationCode?: string | null;
  /** 国别 */
  country?: string | null;
  /** 所属行政区域 */
  region?: string | null;
  /** 详细地址 */
  detailedAddress?: string | null;
  /** 注册资本 */
  registeredCapital?: string | null;
  /** 所属行业 */
  industry?: string | null;
  /** 法人联系电话 */
  legalPersonPhone?: string | null;
  /** 公司邮箱 */
  companyEmail?: string | null;
  /** 公司官网地址 */
  companyWebsite?: string | null;
  /** 企业注册成立日期（营业执照登记日期，2026-09-16 国资监管指标扩展） */
  establishedDate?: string | null;
  /** 企业简介（≤1000 字，2026-09-16 国资监管指标扩展） */
  companyProfile?: string | null;
  /** 社保参保人数（注册「企业信用」步必填，2026-12-10；存量供应商与 Excel 导入可空） */
  socialInsuranceHeadcount?: number | null;
  /** 银行账户（注册第 3 部分，可多项） */
  bankAccounts?: SupplierBankAccount[];
  /** 主体业绩（注册第 5 部分，可多项） */
  performances?: SupplierPerformance[];
}

export interface SupplierContact {
  id: string;
  supplierId: string;
  name: string;
  /** 性别（男/女，注册 2.0，存量数据可空） */
  gender?: string | null;
  phone: string;
  /** 联系人身份证号（注册必填，存量数据可空） */
  idCard?: string | null;
  email?: string;
  /** 联系人职务（后端 SupplierContact.position，可空） */
  position?: string | null;
  isPrimary: boolean;
}

/** 文件链接（名称 + url），用于资质附加材料 / 业绩证明材料 */
export interface FileLink {
  name: string;
  url: string;
  /** 材料类别（2026-09-29 注册业绩支撑材料）：payment=银行汇款凭证；缺省=证明材料（旧数据兼容） */
  kind?: string;
}

export interface SupplierQualification {
  id: string;
  supplierId: string;
  type: string;
  name: string;
  fileUrl: string;
  /** 附加材料 [{name,url}]（注册 2.0 支持多项上传，存量数据可空） */
  attachments?: FileLink[] | null;
  validFrom?: string;
  validTo?: string;
  status: string;
}

/** 供应商银行账户（注册 2.0，可多项） */
export interface SupplierBankAccount {
  id: string;
  supplierId?: string;
  /** 户名 */
  accountName: string;
  /** 开户银行 */
  bankName: string;
  /** 开户支行 */
  bankBranch?: string | null;
  /** 银行账号 */
  accountNo: string;
  isDefault: boolean;
  createdAt?: string;
  updatedAt?: string;
}

/** 供应商主体业绩（注册 2.0，可多项，每项含证明材料） */
export interface SupplierPerformance {
  id: string;
  supplierId?: string;
  /** 项目名称 */
  projectName: string;
  /** 业主/客户名称 */
  clientName?: string | null;
  /** 合同金额 */
  contractAmount?: string | null;
  /** 签订日期 */
  signDate?: string | null;
  /** 业绩描述 */
  description?: string | null;
  /** 证明材料 [{name,url}] */
  proofFiles?: FileLink[] | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface SupplierClassification {
  id: string;
  name: string;
  code: string;
  description?: string;
  _count?: { suppliers: number };
}

export interface SupplierEvaluation {
  id: string;
  supplierId: string;
  projectId?: string;
  evaluatorId: string;
  completenessGrade: string;
  responsivenessGrade: string;
  cooperationGrade: string;
  complianceGrade: string;
  comprehensiveGrade: string;
  finalGrade: string;
  comment?: string;
  createdAt: string;
  evaluator?: { id: string; displayName: string };
  /** 关联项目（裸列手工补齐：listEvaluations 附带；null=通用评价/项目已删） */
  project?: { id: string; name: string; stage?: string } | null;
}

export interface SupplierChangeRecord {
  id: string;
  supplierId: string;
  fieldName: string;
  fieldLabel: string;
  oldValue?: string;
  newValue?: string;
  reason?: string;
  status: ChangeStatus;
  reviewedBy?: string;
  reviewedAt?: string;
  rejectReason?: string;
  createdAt: string;
}

export interface SupplierListResponse {
  total: number;
  page: number;
  pageSize: number;
  items: Supplier[];
}

/* ── 公告 & 通知 ── */

export interface Announcement {
  id: string;
  title: string;
  content: string;
  type: AnnouncementType;
  status: AnnouncementStatus;
  summary?: string;
  publishDate?: string;
  isTop: boolean;
  viewCount: number;
  relatedProjectCode?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Notification {
  id: string;
  userId: string;
  type: string;
  title: string;
  content: string;
  isRead: boolean;
  link?: string;
  createdAt: string;
}

/* ── 辅助评标对比视图 ── */

/** 合规性审查（串通检测）证据明细 —— AiBidReport.fraudIndicators.indicators[].evidenceItems */
export interface FraudEvidenceItemView {
  type: string;
  label: string;
  value: string;
  bidders: string[];
  explanation: string;
}

/** 合规性审查风险指标 —— AiBidReport.fraudIndicators.indicators[]（2026-09-28 :3006 合规性审查卡） */
export interface FraudIndicatorDetail {
  type: string;
  ruleCode?: string;
  severity: 'low' | 'medium' | 'high' | string;
  confidence?: number;
  description: string;
  evidence: string;
  evidenceItems?: FraudEvidenceItemView[];
  affectedBidders: string[];
  involvedBidders?: Array<{ id: string; name: string }>;
  similarityScore?: number;
  recommendation: string;
  reviewAction?: string;
}

/** 项目级合规性审查（串通检测）—— AiBidReport.fraudIndicators 完整直通 */
export interface ProjectFraudDetail {
  riskLevel: 'low' | 'medium' | 'high' | string;
  summary?: { highCount?: number; mediumCount?: number; lowCount?: number; totalCount?: number };
  overallAssessment?: string;
  indicators?: FraudIndicatorDetail[];
}

export interface AssistCompareBidder {
  supplierId: string;
  supplierName: string;
  totalScore: number;
  categoryTotals: Record<string, { score: number; max: number }>;
  qualificationStatus: string;
  riskLevel: string;
  /** 开标记录报价（万元，权威源经 parseAmountToWan；无开标记录/不可解析为 null） */
  openingAmountWan: number | null;
}

export interface AssistCompareResponse {
  bidders: AssistCompareBidder[];
  projectFraud: ProjectFraudDetail | null;
  reportDocxUrl: string | null;
  /** 权威限价（万元，BidProject.ceilingPrice 换算；未设置为 null） */
  ceilingPriceWan: number | null;
  /** 识别说明：采购文件与全部可见投标单位里识别可能不完整的页（回避的供应商不在内）；没有这样的页为 null */
  ocrAttention?: OcrAttentionSummary | null;
}
