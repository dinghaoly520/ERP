import { api } from '@/lib/api';
import type { BidProjectDetail } from '@/lib/types';

/* ── :3007 开评标现场执行终端 API 封装 ──
   分工 v3（2026-08-13）：评标/澄清/异议裁决/签字等现场操作在本端（evaluation.ts / sign-packet.ts）；
   项目管理 / 评分标准编制 / 完整归档触发等办公室工作归 :3005。
   此处保留：任务板、开标会话组建、解密、唱标、开标异议、监督批注、多轮报价。 */

/* ── 开标任务板 ── */

export interface DashboardProject {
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
  createdAt: string;
  updatedAt: string;
  supplierCount: number;
  supplierSubmitted: number;
  expertCount: number;
  expertSignedIn: number;
  /** 开标就绪度信号（C5）：解密成功 / 供应商已确认 / 待处理异议 / 已唱标记录数 */
  decryptedCount: number;
  confirmedCount: number;
  pendingDisputeCount: number;
  openingRecordedCount: number;
  readiness: 'ready' | 'partial' | 'not-ready' | 'archived';
}

export interface DashboardResponse {
  projects: DashboardProject[];
  stageDistribution: Record<string, number>;
  totalProjects: number;
  activeProjects: number;
}

export function getProjectsDashboard() {
  return api.get<DashboardResponse>('/bid/projects/dashboard');
}

/* ── 开标会话组建（:3005 已确定开标后，主持人在大厅同阶段幂等写入会话）── */

export function startOpening(projectId: string, body: {
  host: string; supervisor?: string; // 监督人选填（法律未强制）
  decryptWindowStart: string; decryptWindowEnd: string;
}) {
  return api.post<BidProjectDetail>(`/bid/projects/${projectId}/open`, body);
}

/* ── 双信封 v2：解外层 / 归因裁决（§5.2/§5.5；四内部角色 + AssignedHostGuard 按指派放行）── */

/** decrypt-outer 单家明细（单家路径直接返回该明细；批量路径以 details 数组聚合） */
export type DecryptOuterDetail =
  | { supplierId: string; supplierName: string; skipped: true }
  | { supplierId: string; supplierName: string; success: true; roles: string[]; innerAssets: Record<string, string> }
  | { supplierId: string; supplierName: string; success: false; error?: string; code?: string };

export type DecryptOuterResult =
  | DecryptOuterDetail
  | { total: number; success: number; skipped: number; failed: number; details: DecryptOuterDetail[] };

/** 管理方解外层（服务端执行，窗口门控）；supplierId 缺省 = 批量（逐家串行返回明细聚合）。 */
export function decryptOuter(projectId: string, supplierId?: string) {
  return api.post<DecryptOuterResult>(
    `/bid/projects/${projectId}/opening/decrypt-outer`,
    supplierId ? { supplierId } : {},
  );
}

export interface OpeningSignStatus {
  hasSession: boolean;
  host?: string; supervisor?: string | null; sessionStatus?: string;
  handoverReady?: boolean; hostScanUploaded?: boolean; supervisorScanUploaded?: boolean;
  registeredAt?: string | null;
}

export function getOpeningSignStatus(projectId: string) {
  return api.get<OpeningSignStatus>(`/bid/projects/${projectId}/opening/sign-status`);
}

export function generateOpeningSignPage(projectId: string) {
  return api.post<{ assetId: string; downloadUrl: string; sha256: string }>(
    `/bid/projects/${projectId}/opening/sign-page`, {},
  );
}

export function uploadOpeningSignScan(
  projectId: string,
  role: 'host' | 'supervisor',
  file: File,
  opts?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal },
) {
  const form = new FormData();
  form.append('file', file);
  // XHR 轨（2026-11-06 上传进度条）：签字扫描可达大文件
  return api.upload<{ assetId: string; sha256: string }>(
    `/bid/projects/${projectId}/opening/sign-scan?role=${role}`, form, opts,
  );
}

export function registerOpeningSign(projectId: string) {
  return api.post<{ registered: boolean; alreadyRegistered: boolean; registeredAt: string; packageSha256?: string }>(
    `/bid/projects/${projectId}/opening/sign-register`, {},
  );
}

export type DecryptAdjudgeAttribution = 'BIDDER' | 'PLATFORM' | 'RESET_PENDING';

/**
 * 解密失败归因裁决（§5.5）：UNKNOWN 家落 BIDDER/PLATFORM 终局（须填原因）；
 * BIDDER→PLATFORM 改判；RESET_PENDING 重置解密机会（窗口关时后端 409 DECRYPT_WINDOW_CLOSED）。
 */
export function decryptAdjudge(projectId: string, body: {
  supplierId: string;
  attribution: DecryptAdjudgeAttribution;
  reason: string;
}) {
  return api.post<{ adjudged: boolean; supplierId: string; supplierName: string; attribution: string }>(
    `/bid/projects/${projectId}/opening/decrypt-adjudge`,
    body,
  );
}

/* 管理方加密证书端点封装已随 :3007 加密管理迁移删除（2026-08-28）：
   管理入口在 :3005 系统管理·加密管理页（apps/web/src/lib/api/admin-cert.ts），
   后端 GET/POST 均已收口 @Roles('admin')。 */

/* ── 管理员一键重新封标（从系统内原始明文恢复，无需上传文件）── */

export interface ResealResult {
  recovered: string[];
  failed: Array<{ role: string; label: string; code: string; error: string }>;
  decrypted: boolean;
  message: string;
}

/* ── 唱标与异议 ── */

export function resolveOpeningDispute(projectId: string, recordId: string, body: {
  result: string; confirm: boolean;
}) {
  return api.post(`/bid/projects/${projectId}/opening-records/${recordId}/resolve-dispute`, body);
}

/* ── A-113：唱标字段动态配置（前端镜像）──
   权威形状在后端 apps/api/src/bid/opening-field-config.util.ts（OpeningFieldDef /
   resolveOpeningFieldConfig），此处仅作 :3007 消费侧类型镜像；两端形状同步改。 */

export type OpeningFieldType = 'text' | 'number' | 'select';

/** 法定四键：amount 报价 / period 工期 / qualityTarget 质量承诺 / bondStatus 保证金 */
export type StatutoryOpeningKey = 'amount' | 'period' | 'qualityTarget' | 'bondStatus';

export interface OpeningFieldDef {
  /** 唯一键；法定四键不可删、type 固定 */
  key: string;
  /** 列/表单标签 */
  label: string;
  type: OpeningFieldType;
  /** type=select 必填（非空选项集） */
  options?: string[];
  /** 默认 false；法定四字段恒 true */
  required?: boolean;
  /** 复用既有解密封预填（仅法定键——动态键无密封源） */
  prefillFrom?: StatutoryOpeningKey;
}

/** 主持人录入唱标信息（报价/工期/质量目标/保证金）→ 生成/更新开标记录供供应商确认。 */
export function enterOpeningRecord(projectId: string, body: {
  bidSupplierId: string; amount: string; period: string; qualityTarget: string; bondStatus: string;
  /** A-113：动态字段值集合（非法定键；服务端按配置净化——未定义键剥除、空值剥除） */
  customFields?: Record<string, string>;
  /** P1-4：录入价与密封报价不一致时的主持人显式确认（409 PRICE_MISMATCH 后回传） */
  confirmSealedPrice?: boolean;
  /** P1-4 同构：录入工期与投递工期不一致时的主持人显式确认（409 PERIOD_MISMATCH 后回传） */
  confirmSealedPeriod?: boolean;
}) {
  return api.post(`/bid/projects/${projectId}/opening-records`, body);
}

/** 唱标预填草稿（OPENING 阶段聚合报价/工期/质量目标/保证金凭证）。 */
export type OpeningDraftResult = {
  canView: boolean;
  amount: string | null;
  /** dual-v2 报价单位（万元）——预填值为万元裸数字，录入表单 label/占位符随此口径（2026-09-14） */
  amountUnit?: string | null;
  period: string | null;
  qualityTarget: string | null;
  bondStatus: string | null;
  bidBondAssetId: string | null;
  /** 项目不要求保证金（bondRequired=false）→ 前端保证金默认选「不适用」 */
  bondNotApplicable: boolean;
  /** A-104：到账台账自动比对结论（bondRequired=false 或早期守卫返回时 null；空 issues=相符） */
  bondCompliance?: { issues: { field: string; message: string }[] } | null;
  /** A-113：既有记录动态字段回读（重录草稿预填；无记录/无动态字段为 null） */
  customFields: Record<string, string> | null;
  /** 动态附加唱标项是否由供应商加密承诺提交（true = 开标大厅只读公布；false = 存量旧信封回退主持人人工录入） */
  customFieldsReadOnly?: boolean;
  /** A-113：本项目唱标字段配置（后端 resolve 后恒非空——null 配置=默认四字段） */
  fieldConfig: { fields: OpeningFieldDef[] };
};

/* ── 保证金到账台账（A-102 登记幂等/错登删除；A-104 比对徽标消费）── */

/** A-102：到账台账行（Prisma BidBondLedger；amount 为 Decimal → JSON 字符串，消费侧统一 Number()） */
export interface BondLedgerRow {
  id: string;
  projectId: string;
  supplierName: string;
  amount: string;
  arrivedAt: string;
  account: string;
  payMethod: string;
  note?: string | null;
  createdAt: string;
}

export function listBondLedger(projectId: string) {
  return api.get<BondLedgerRow[]>(`/bid/projects/${projectId}/bond-ledger`);
}

/** 登记保证金到账（一家一条，projectId+supplierName 幂等 upsert，重复登记覆盖更正；记监督日志） */
export function upsertBondLedger(projectId: string, body: {
  supplierName: string; amount: number; arrivedAt: string; account: string; payMethod: string; note?: string;
}) {
  return api.put<BondLedgerRow>(`/bid/projects/${projectId}/bond-ledger`, body);
}

/** 错登纠正（高风险留痕）；正常核对无误的记录不得删 */
export function removeBondLedger(projectId: string, ledgerId: string) {
  return api.delete<{ success: boolean }>(`/bid/projects/${projectId}/bond-ledger/${ledgerId}`);
}

export const getOpeningDraft = (projectId: string, supplierId: string) =>
  api.get<OpeningDraftResult>(`/bid/projects/${projectId}/suppliers/${supplierId}/opening-draft`);

/* ── 开标会话授时（倒计时以服务端时间为准）── */

export function getOpeningSessionTime(projectId: string) {
  return api.get<{ serverTime: number; remainingSeconds: number }>(`/bid/projects/${projectId}/opening-session/time`);
}

/* ── 监督批注（监督视图：关注/上报/批注持久化）── */

export interface SupervisionAnnotation {
  id: string; projectId: string; supplierId: string;
  status: string; notes?: string; createdBy?: string;
  createdAt: string; updatedAt: string;
}

export function getSupervisionAnnotations(projectId: string) {
  return api.get<SupervisionAnnotation[]>(`/bid/projects/${projectId}/supervision-annotations`);
}

export function upsertSupervisionAnnotation(projectId: string, body: {
  supplierId: string; status: string; notes?: string; createdBy?: string;
}) {
  return api.post<SupervisionAnnotation>(`/bid/projects/${projectId}/supervision-annotations`, body);
}

export function deleteSupervisionAnnotation(projectId: string, supplierId: string) {
  return api.delete(`/bid/projects/${projectId}/supervision-annotations/${supplierId}`);
}

/* ── 完成开标·资料移交（开标完成后主持人一键交回 :3005；幂等）── */

export interface HandoverResult {
  status: string;
  handoverAt: string | null;
  handoverAssetId: string | null;
  downloadUrl: string | null;
}

export function completeOpening(projectId: string) {
  return api.post<HandoverResult>(`/bid/projects/${projectId}/complete-opening`, {});
}

export function acceptSupplierDanger(projectId: string, supplierId: string, reason: string) {
  return api.post(`/bid/projects/${projectId}/suppliers/${supplierId}/accept-danger`, { reason });
}

/** P1-1（第三波）：缺席视为无异议确认——解密成功但拒不/无法确认唱标家的现场出口（admin/leader+书面理由+高风险留痕） */
export function overrideDispute(projectId: string, supplierId: string, reason: string, target: 'confirmed' | 'exception' = 'confirmed') {
  return api.post(`/bid/projects/${projectId}/suppliers/${supplierId}/override-dispute`, { reason, target });
}

export function pauseOpening(projectId: string, reason?: string) {
  return api.post(`/bid/projects/${projectId}/pause`, reason ? { reason } : {});
}

export function resumeOpening(projectId: string) {
  return api.post(`/bid/projects/${projectId}/resume`, {});
}

/* ── 工作区·AI 辅助评标进度与补救（评标管理 tab 顶部卡片）── */

export interface AiBidderProgressRow {
  id: string;             // AiBidderResult id
  bidSupplierId: string;
  name: string;           // 供应商名
  status: string;         // AiBidderStatus
  updatedAt: string;
}

export interface OcrAttentionDoc {
  label: string;
  supplierId?: string;
  supplierName?: string;
  pages: Array<{ page: number; note: string }>;
}

export interface OcrAttentionSummary {
  guide: string;
  documents: OcrAttentionDoc[];
}

export interface AiAnalysisProgress {
  exists: boolean;
  taskStatus: string | null;
  updatedAt: string | null;
  total: number;
  completed: number;
  failed: number;
  bidders: AiBidderProgressRow[];
  anomaly: {
    hasAnomaly: boolean;
    failedNames: string[];
    stuckNames: string[];
    taskFailed: boolean;
    allPending: boolean;
    /** F14：队列探测确认无人消费（即时，不等 30 分钟停摆兜底） */
    workerIdle?: boolean;
    /** 失败原因（给人看的中文）：任务级只在任务失败时有值；供应商级取失败家的原因，去重保序。旧版接口不返回 */
    taskFailureReason?: string | null;
    failedReasons?: string[];
    /** 收尾时报告没生成（2026-12-02）：任务已结束、报告那一步出错；原因是任务行留下的中文说明，已完成的分析结果不受影响。旧版接口不返回 */
    reportFailed?: boolean;
    reportFailureReason?: string | null;
  };
  /** 难页识别第三层（2026-12-04）：需要对照原件核对的页；无标记时为 null，不占位 */
  ocrAttention?: OcrAttentionSummary | null;
}

export function getAiAnalysisProgress(projectId: string) {
  return api.get<AiAnalysisProgress>(`/bid/projects/${projectId}/ai-analysis-progress`);
}

/**
 * 重新生成报告（2026-12-03）：只用已入库的分析结果重拼报告，不调模型、不动分析结果，专家开始打分后也能用。
 * 分析尚未结束、报告已生成、已完成的供应商不足 2 家时接口拒绝（提示里写明原因）。
 */
export function regenerateAiReport(projectId: string) {
  return api.post<{ taskId: string; docxFileId: string }>(`/bid/projects/${projectId}/regenerate-ai-report`, {});
}

export function retryAiBidders(projectId: string, bidderResultIds?: string[]) {
  return api.post<{ retried: Array<{ id: string; name: string }> }>(`/bid/projects/${projectId}/retry-ai-bidders`, { bidderResultIds });
}

export function rerunAiAnalysis(projectId: string) {
  return api.post(`/bid/projects/${projectId}/rerun-ai-analysis`, {});
}

/* ── 多轮报价（谈判/竞价采购）── */

export function listRounds(bidProjectId: string) {
  return api.get<Array<{ id: string; roundNo: number; roundType: string; status: string; deadline: string | null; quotes?: Array<{ id: string; bidSupplierId: string; quotePrice: string; status: string }> }>>(`/bid/projects/${bidProjectId}/rounds`);
}

export function createRound(bidProjectId: string, data: { roundType: string; deadline?: string; supplierIds?: string[] }) {
  return api.post(`/bid/projects/${bidProjectId}/rounds`, data);
}

export function sealRound(bidProjectId: string, roundId: string) {
  return api.post(`/bid/projects/${bidProjectId}/rounds/${roundId}/seal`, {});
}

export function publishRound(bidProjectId: string, roundId: string) {
  return api.post(`/bid/projects/${bidProjectId}/rounds/${roundId}/publish`, {});
}

export function closeRound(bidProjectId: string, roundId: string, proceedToEvaluation: boolean) {
  return api.post(`/bid/projects/${bidProjectId}/rounds/${roundId}/close`, { proceedToEvaluation });
}
