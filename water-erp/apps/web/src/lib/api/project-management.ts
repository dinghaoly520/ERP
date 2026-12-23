import { toApiError } from '@water-erp/client';
import type {
  AttachmentRef,
  ExtractedAttachment,
  ProjectDeletionRecord,
  ProjectDetailAnalysis,
  ProjectManagementAttachment,
  ProjectManagementItem,
  ProjectWorkflowStageKey,
  ProcurementMethod,
  FieldCandidate,
  FieldComparison,
} from '@/lib/types/project-management';
import { apiFetch } from './api-fetch';
import { PM_PENDING_MAX_WAIT_MS, parseJsonWithPending, resolvePending, type PendingPollOptions } from './pm-pending';
import type { ContractVerifyRecord } from '../contract-verify';
import { trackStageExtraction } from './pmi-extraction-tracker';
import { api } from '../api';

// Use /api proxy by default so LAN clients do not resolve localhost on their own machine.
const API_BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? '/api';

export type ProjectAttribution = {
  name: string;
  contractNumber: string | null;
  usageCount: number;
};

export type DemandFields = {
  requesterName?: string;
  requesterDepartment?: string;
  procurementTitle?: string;
  procurementCategory?: string;
  budgetAmount?: number;
  projectReason?: string;
  supplierRequirements?: string;
  demandProject?: string;
  demandContractNumber?: string;
  initiationDate?: string;
  procurementOrganizationForm?: string;
  isAnnualBudget?: boolean;
};

export type InitiationFields = {
  requesterName: string;
  requesterDepartment: string;
  procurementTitle: string;
  procurementMethod: ProcurementMethod;
  procurementCategory: string;
  budgetAmount: number;
  /** 预算金额文字形态（2026-12-02）：填文字（如「详见采购文件」）时原文落本列、budgetAmount 置 0 */
  budgetAmountText?: string;
  projectReason: string;
  supplierRequirements: string;
  hasProcurementDemand: boolean;
  /** 附件是解析入口返回的暂存记录（带 id）；提交时由 buildProjectManagementCreatePayload 换成只带 attachmentId 的形状 */
  demandAttachment?: ExtractedAttachment;
  initiationAttachment?: ExtractedAttachment;
  /** 多文件（2026-11-11）：数组优先，单数字段向后兼容 */
  demandAttachments?: ExtractedAttachment[];
  initiationAttachments?: ExtractedAttachment[];
  demandProject?: string;
  demandContractNumber?: string;
  initiationDate?: string;
  procurementOrganizationForm?: string;
  isAnnualBudget?: boolean;
  // B1（GB/T 43711 7.2.1.2 采购方案要素，选填）
  implementerName?: string;
  contractPricingType?: string;
  sectionPlan?: string;
  activitySchedule?: string;
  riskMeasures?: string;
};

/**
 * 解析响应体。慢接口在等待上限内没跑完时回 `202 { pending: true, jobId }`，这里凭单号重取到结果
 * 才返回，调用方不用改（pm-pending.ts）；新增走 apiFetch 的封装一律用它解析。
 * opts（取消信号、总时长上限）只作用于重取：首次请求发出后拦不住，转后台后的重取才停。
 */
async function parseJsonResponse<T>(response: Response, opts?: PendingPollOptions): Promise<T> {
  return parseJsonWithPending<T>(response, opts);
}

/** 把页面手里的暂存附件换成提交用的引用：只带记录 id；有一件拿不到 id 就返回 null（不出载荷） */
function toAttachmentRefs(atts: ReadonlyArray<{ id?: string }> = []): AttachmentRef[] | null {
  const refs: AttachmentRef[] = [];
  for (const att of atts) {
    if (!att.id) return null;
    refs.push({ attachmentId: att.id });
  }
  return refs;
}

/**
 * 建项目载荷（2026-12 审计第 2 处）：附件只带解析入口登记的记录 id——存储键、文件名、类型、大小、上传人
 * 都由接口按登记的行取，创建人取登录态。有一件附件拿不到 id（页面与接口版本不齐）时抛出带中文说明的错误，
 * 不出载荷；调用方在 try 块里构造，错误会经 userFacingMessage 原样显示。
 */
export function buildProjectManagementCreatePayload(fields: InitiationFields) {
  const {
    demandProject, demandContractNumber,
    demandAttachment, initiationAttachment, demandAttachments, initiationAttachments,
    ...rest
  } = fields;
  const hasDemandMeta = demandProject != null || demandContractNumber != null;
  const demandRefs = toAttachmentRefs(demandAttachments?.length ? demandAttachments : demandAttachment ? [demandAttachment] : []);
  const initiationRefs = toAttachmentRefs(initiationAttachments?.length ? initiationAttachments : initiationAttachment ? [initiationAttachment] : []);
  if (demandRefs === null || initiationRefs === null) {
    throw new Error('附件信息已失效，请重新上传');
  }
  return {
    ...rest,
    ...(demandRefs.length > 0 ? { demandAttachments: demandRefs } : {}),
    ...(initiationRefs.length > 0 ? { initiationAttachments: initiationRefs } : {}),
    ...(hasDemandMeta
      ? { demandFields: { demandProject, demandContractNumber } }
      : {}),
  };
}

/** 预算展示/预填取值（2026-12-02 用户裁定）：预算支持填文字——文字列（budgetAmountText）
 *  优先，回落数值列；两列皆空回空串。公告预填/详情展示等消费面统一走本口，勿裸读数值列。 */
export function pmiBudgetDisplay(
  p: { budgetAmountText?: string | null; budgetAmount?: number | null } | null | undefined,
): string {
  const t = p?.budgetAmountText?.trim();
  if (t) return t;
  return p?.budgetAmount != null ? String(p.budgetAmount) : '';
}

export async function fetchProjectManagementList(
  status?: 'ACTIVE' | 'ARCHIVED' | 'RECYCLED' | 'TERMINATED',
  companyId?: string,
  mine?: boolean,
) {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (companyId && companyId !== 'all') params.set('companyId', companyId);
  if (mine) params.set('mine', 'true');
  const query = params.toString() ? `?${params.toString()}` : '';
  const response = await apiFetch(`${API_BASE}/project-management${query}`, {
    credentials: 'include',
    cache: 'no-store',
  });

  return parseJsonResponse<ProjectManagementItem[]>(response);
}

/** 流标后再次采购入参（spec 2026-10-23-abort-restart-unification §4.1）——键名对齐 PMI 列名 */
export interface ReprocBody {
  startStageKey: 'PROCUREMENT_DEMAND' | 'INITIATION' | 'TENDER_DOCUMENT';
  /** 不传 = 沿用当前方式 */
  procurementMethod?: string;
  /** 仅传有差异字段 */
  basicInfo?: Partial<{
    requesterName: string; requesterDepartment: string; title: string; procurementCategory: string;
    budgetAmount: number; projectReason: string; supplierRequirements: string;
    initiationDate: string; procurementOrganizationForm: string; isAnnualBudget: boolean;
  }>;
}

/** 流标后再次采购：删当前轮尾部、按（新）方式模板从起点截取插入新一轮（后端单事务） */
export async function reprocProject(projectId: string, body: ReprocBody) {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/reproc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'include',
  });
  return parseJsonResponse<{ round: number; inserted: number }>(response);
}

// （已删）CTS-EBS01 A-36/37 submitProjectForReview / reviewProjectSubmission——调用的
// /submit-review、/review 路由后端从未实现且无 UI 调用方（2026-09-28 审计死封装）；
// 送审流落地时按后端实际路由重建。

/** 从已上传的采购文件重新提取 projectOverview / bidOpeningTime */
export async function extractTenderFields(projectId: string, field?: string, timeoutMs = 150_000, dryRun = false) {
  const qs = [field ? `field=${field}` : '', dryRun ? 'dryRun=true' : ''].filter(Boolean).join('&');
  const qsPrefixed = qs ? `?${qs}` : '';
  // 兜底超时（2026-10-15）：LLM 调用后端已限 60s×1 重试，但连接悬死（如 dev watch 重启断流）
  // 时 fetch 永不落定、按钮无限转圈——AbortController 强制终止；150s > 后端最坏 120s，
  // 正常情况下后端结果/报错先到，abort 只是最后防线。
  // 转后台后（parseJsonResponse 见到 202 处理中）这个 controller 只挂在下面首个请求上：重取不挂在
  // 它上面，计时器到点时没有请求可掐，重取一直等到结果（总时长上限见 pm-pending-core.ts）；
  // finally 里的 clearTimeout 要等重取结束才执行。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await apiFetch(`${API_BASE}/project-management/${projectId}/extract-tender-fields${qsPrefixed}`, {
      method: 'POST',
      credentials: 'include',
      signal: controller.signal,
    });
    return await parseJsonResponse<Record<string, string | null>>(response);
  } finally {
    clearTimeout(timer);
  }
}

/** 重开已完成步骤：该步骤→进行中，后续步骤→待解锁；文件与分析内容保留。 */
export async function reopenProjectStage(projectId: string, stageKey: string, round?: number) {
  const qs = round ? `?round=${round}` : '';
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/stages/${stageKey}/reopen${qs}`, {
    method: 'POST',
    credentials: 'include',
  });
  return parseJsonResponse<{ success: boolean }>(response);
}

/** 直接采购供应商抽选：读取项目各阶段文档，AI 推荐 3-5 家供应商 */
export async function recommendSuppliersForProject(projectId: string) {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/recommend-suppliers`, {
    method: 'POST',
    credentials: 'include',
  });
  return parseJsonResponse<{ suppliers: Array<{ name: string; reason: string; matchScore: number }>; contextSummary?: string }>(response);
}

export async function extractInitiationFields(
  file: File,
  opts?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal },
) {
  const formData = new FormData();
  formData.append('file', file);

  const result = await api.upload<{
    fields: Omit<InitiationFields, 'initiationAttachment' | 'hasProcurementDemand' | 'demandAttachment' | 'procurementMethod'>;
    attachment: ExtractedAttachment;
    extractedText: string;
  }>('/project-management/extract-initiation', formData, opts);
  return resolvePending(result, { signal: opts?.signal });
}

export async function extractDemandFields(
  file: File,
  opts?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal },
) {
  const formData = new FormData();
  formData.append('file', file);

  const result = await api.upload<{
    fields: DemandFields;
    attachment: ExtractedAttachment;
    extractedText: string;
  }>('/project-management/extract-demand', formData, opts);
  return resolvePending(result, { signal: opts?.signal });
}

export interface QualificationClauseExtractResult {
  status: 'ok' | 'no_source' | 'not_found';
  sourceAttachmentId?: string;
  sourceFileName?: string;
  clauses?: Array<{ content: string; sourceExcerpt?: string; sourcePage?: number | null; verified: boolean }>;
  provenance?: { model: string | null; promptVersion: string; extractedAt: string };
}

/**
 * 从 03 步正式盖章版采购文件里提取资格条件条款（2026-12-11 资格条款流）：公告向导预览步的条款面板消费，不落库。
 * 慢接口——等待上限内没跑完时回 202，这里凭单号重取到结果才返回；轮询总上限显式设为 20 分钟（PM_PENDING_MAX_WAIT_MS），
 * 超限转失败态后自然放行发布（2026-12-14 用户裁定）；取消信号对首发和重取都生效，面板离开时据此中止。
 */
export async function extractQualificationClauses(
  projectId: string,
  sourceAttachmentId?: string,
  opts?: { signal?: AbortSignal; maxWaitMs?: number },
): Promise<QualificationClauseExtractResult> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/qualification-clauses/extract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(sourceAttachmentId ? { sourceAttachmentId } : {}),
    signal: opts?.signal,
  });
  const pollOpts: PendingPollOptions = { signal: opts?.signal, maxWaitMs: opts?.maxWaitMs ?? PM_PENDING_MAX_WAIT_MS };
  const result = await parseJsonResponse<QualificationClauseExtractResult>(response, pollOpts);
  return resolvePending(result, pollOpts);
}

// ── 合同校验（spec 2026-12-22-contract-verify-design §2.1）：四个端点，结论形状与判定见 lib/contract-verify.ts ──

/** 当前轮合同校验结论；没有结论（或载荷损坏）回 null */
export async function getContractVerify(projectId: string): Promise<ContractVerifyRecord | null> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/contract-verify`, {
    method: 'GET',
    credentials: 'include',
  });
  return parseJsonResponse<ContractVerifyRecord | null>(response);
}

/**
 * 发起校验：对所选合同正本做单次模型判定（60s×2，扫描件另有识别耗时）——慢接口，等待上限内没跑完时回 202，
 * 这里凭单号重取到结论才返回；轮询总上限显式设为 20 分钟（PM_PENDING_MAX_WAIT_MS，与资格条款提取同款）。
 * 取消信号对首发和重取都生效，弹窗关闭时据此中止等待（接口侧的判定不因此停下，结论照常落库）。
 */
export async function verifyContract(
  projectId: string,
  masterAttachmentId: string,
  opts?: { signal?: AbortSignal; maxWaitMs?: number },
): Promise<ContractVerifyRecord> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/contract-verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ masterAttachmentId }),
    signal: opts?.signal,
  });
  const pollOpts: PendingPollOptions = { signal: opts?.signal, maxWaitMs: opts?.maxWaitMs ?? PM_PENDING_MAX_WAIT_MS };
  const result = await parseJsonResponse<ContractVerifyRecord>(response, pollOpts);
  return resolvePending(result, pollOpts);
}

/** 确认写入的请求体：只写传了且非空的；金额是文本域原文（数字串由接口转数字），
 *  签订时间是 date 控件原文 YYYY-MM-DD（接口校验真实日历日、按北京零点落列），空串=不写 */
export interface ContractVerifyConfirmBody {
  contractNumber?: string;
  contractAmount?: number;
  paymentPerformance?: string;
  contractSignDate?: string;
}

/** 确认写入：前置本轮结论为判定通过（否则 409 CONTRACT_VERIFY_NOT_PASSED）；回置为 confirmed 的结论 */
export async function confirmContractVerify(projectId: string, body: ContractVerifyConfirmBody): Promise<ContractVerifyRecord> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/contract-verify/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(body),
  });
  return parseJsonResponse<ContractVerifyRecord>(response);
}

/** 人工确认通过（模型误判的兜底）：理由必填并进审计；回置为 manual-passed 的结论 */
export async function manualPassContractVerify(projectId: string, reason: string): Promise<ContractVerifyRecord> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/contract-verify/manual-pass`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ reason }),
  });
  return parseJsonResponse<ContractVerifyRecord>(response);
}

/** 历史数据导入（2026-11-30 台账向导）：识别文件（≤4 件）提取台账字段草稿。
 *  服务端只取文不落盘——正式持久化在向导终步经阶段附件端点进行。
 *  取文（含 OCR）+LLM 是分钟级长操作，同步请求穿 :3005 代理 15 秒时限必 504——
 *  客户端走「上传启动（202 返 taskId）+ 2s 轮询」两段式（2026-11-30 生产实录）。 */
export async function extractImportFields(
  files: File[],
  opts?: {
    onProgress?: (loaded: number, total: number) => void;
    /** 上传完成（任务已启动）、进入识别轮询阶段时回调——供调用方切换进度形态 */
    onUploaded?: () => void;
    signal?: AbortSignal;
  },
) {
  const formData = new FormData();
  for (const f of files) formData.append('files', f);

  const start = await api.upload<{ taskId: string }>(
    '/project-management/extract-import-fields',
    formData,
    opts,
  );
  opts?.onUploaded?.();

  const POLL_INTERVAL_MS = 2000;
  const POLL_DEADLINE_MS = 5 * 60 * 1000; // OCR 多页扫描件可达分钟级
  const deadline = Date.now() + POLL_DEADLINE_MS;
  for (;;) {
    if (opts?.signal?.aborted) throw new Error('已取消识别');
    if (Date.now() > deadline) throw new Error('识别超时，请稍后重试或人工填写');
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const response = await apiFetch(`${API_BASE}/project-management/import-extract/${start.taskId}`, {
      credentials: 'include',
      cache: 'no-store',
    });
    if (!response.ok) {
      throw await toApiError(response, '查询识别结果失败，请重试。');
    }
    const task = (await response.json()) as {
      status: 'running' | 'done' | 'failed';
      fields?: Record<string, unknown>;
      sources?: string[];
      error?: string;
    };
    if (task.status === 'done') return { fields: task.fields ?? {}, sources: task.sources ?? [] };
    if (task.status === 'failed') throw new Error(task.error || '识别失败，请人工填写');
  }
}

/** 历史数据导入终步字段回填：仅服务端 importedAt 标记项目放行（其余 403） */
export async function applyImportFields(projectId: string, payload: Record<string, unknown>) {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/import-fields`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  return parseJsonResponse<{ ok: boolean }>(response);
}

export async function aiIdentifyField(fieldName: string, documentText: string, topK?: number) {
  const response = await apiFetch(`${API_BASE}/project-management/ai-identify-field`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fieldName, documentText, topK }),
  });

  return parseJsonResponse<FieldCandidate[]>(response);
}

// AI 优化立项事由 / 供方要求 —— 基于已上传的需求表与立项表原文
export async function polishInitiationField(data: {
  field: 'projectReason' | 'supplierRequirements' | 'projectOverview' | 'talkProcess';
  text: string;
  demandDocText?: string;
  initiationDocText?: string;
  projectContext?: { title?: string; category?: string; method?: string };
}): Promise<{ polished: string }> {
  const response = await apiFetch(`${API_BASE}/ai/polish-initiation-field`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(data),
  });
  return parseJsonResponse<{ polished: string }>(response);
}

export function compareFields(
  demandFields: DemandFields,
  initiationFields: {
    requesterName?: string;
    requesterDepartment?: string;
    procurementTitle?: string;
    procurementCategory?: string;
    /** 2026-12-02 预算文字形态：手填文字（如「详见采购文件」）原样参与比对（字符串化口径不变） */
    budgetAmount?: number | string;
    projectReason?: string;
    supplierRequirements?: string;
    initiationDate?: string;
    demandProject?: string;
    demandContractNumber?: string;
  },
): FieldComparison[] {
  const comparisons: FieldComparison[] = [];

  const fieldMappings: Array<{ key: string; label: string }> = [
    { key: 'requesterName', label: '需求申请人' },
    { key: 'requesterDepartment', label: '需求部门' },
    { key: 'procurementTitle', label: '采购事项名称' },
    { key: 'procurementCategory', label: '采购类别' },
    { key: 'budgetAmount', label: '预算金额' },
    { key: 'projectReason', label: '立项事由' },
    { key: 'supplierRequirements', label: '对供方的主要要求' },
    { key: 'initiationDate', label: '立项时间' },
    { key: 'demandProject', label: '项目归属' },
  ];

  for (const { key, label } of fieldMappings) {
    const demandValue = String(demandFields[key as keyof DemandFields] ?? '');
    const initiationValue = String(initiationFields[key as keyof typeof initiationFields] ?? '');
    const hasConflict = Boolean(demandValue && initiationValue && demandValue !== initiationValue);

    comparisons.push({
      fieldName: key,
      label,
      demandValue: demandValue || undefined,
      initiationValue: initiationValue || undefined,
      selectedValue: initiationValue || demandValue,
      hasConflict,
    });
  }

  return comparisons;
}

export async function createProjectManagementItem(fields: InitiationFields) {
  const response = await apiFetch(`${API_BASE}/project-management`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildProjectManagementCreatePayload(fields)),
  });

  return parseJsonResponse<ProjectManagementItem>(response);
}

/** 历史数据导入·专用建项目口（2026-12-13）：importedAt 标记由服务端在此派生——
 *  普通新建不带（也不收）标记；向导（台账·历史导入）是唯一调用方 */
export async function createImportedProjectManagementItem(fields: InitiationFields) {
  const response = await apiFetch(`${API_BASE}/project-management/import`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildProjectManagementCreatePayload(fields)),
  });

  return parseJsonResponse<ProjectManagementItem>(response);
}

export async function updateProjectStage(
  projectId: string,
  stageKey: ProjectWorkflowStageKey,
  payload: { status: 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED'; round?: number; note?: string; confirmedThreshold?: number; waiveArchiveGate?: boolean; directOverview?: string; directOpeningTime?: string },
  opts?: PendingPollOptions,
) {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/stages/${stageKey}`, {
    method: 'PATCH',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    // 保留后端 code（如 ARCHIVE_GATE_MISSING）供调用方分支处理，而非只透出 message
    try {
      const body = (await response.json()) as { code?: string; message?: string; error?: string };
      const err = new Error(body.error || body.message || `更新阶段失败（${response.status}）`);
      (err as Error & { code?: string }).code = body.code;
      throw err;
    } catch (e) {
      if (e instanceof Error && 'code' in e) throw e;
      throw new Error(`更新阶段失败（${response.status}）`);
    }
  }
  return parseJsonResponse(response, opts);
}

export type ExtractedInfo = {
  initiationDate: string | null;
  expertInfo: string | null;
  biddingUnits: string | null;
  awardedSupplier: string | null;
  contractAmount: number | null;
  contractNumber: string | null;
  projectOverview: string | null;
  bidOpeningTime: string | null;
  invitedSuppliers: string | null;
  paymentPerformance: string | null;
};

export type UploadStageAttachmentResult = ProjectManagementAttachment & {
  extractedInfo: ExtractedInfo | null;
  /** 提取没在等待上限内完成：附件已建好、上传成功，文字识别在后台继续，凭 pendingJobId 重取；
   *  extractedFailed 是等待期内提取失败，上传同样算成功 */
  extractedPending?: boolean;
  extractedFailed?: boolean;
  pendingJobId?: string;
};

export async function uploadProjectStageAttachment(
  projectId: string,
  stageKey: ProjectWorkflowStageKey,
  file: File,
  /** 轮次（R6-1）：多轮项目每轮各有一行同 stageKey 阶段——不带 round 会错挂第一轮。
   *  缺省时后端按 currentRound 定位（兼容既有调用）。 */
  round?: number,
  /** 进度/取消（2026-11-06 上传进度条）：XHR 通道（api.upload），错误语义与原 apiFetch 版一致 */
  opts?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal },
) {
  const formData = new FormData();
  formData.append('file', file);
  if (typeof round === 'number') formData.append('round', String(round));

  const result = await api.upload<UploadStageAttachmentResult>(
    `/project-management/${projectId}/stages/${stageKey}/attachments`,
    formData,
    opts,
  );
  // 提取转了后台：在这里登记跟踪，向导与弹窗等不经上传队列的调用方同样覆盖；结局经事件通知订阅者。
  // 故意不传 opts?.signal：上传队列的 cancel/clear 会 abort 上一项已完成上传的 controller（队列还没
  // 前进的窗口）——signal 一挂上，健康的后台提取就被误杀成 AbortError，面板误报「文字识别失败」。
  // 后台提取是服务端事实，不因本地放弃而消失；本地放弃后轮询继续到任务结束，结果照常入库。
  if (result.extractedPending && result.pendingJobId) {
    trackStageExtraction(projectId, result.pendingJobId);
  }
  return result;
}

/** 同文件查重命中项（2026-11-26）：与已上传附件内容完全相同（sha256 比对，非名称） */
export type AttachmentDuplicateMatch = {
  id: string;
  fileName: string;
  stageKey: string | null;
  stageName: string | null;
  round: number | null;
  createdAt: string;
};

/** 全项目同文件查重（2026-11-26 用户需求）：上传前按内容指纹比对（跨步骤/轮次），
 *  命中由前端弹「文件相同」确认框（提示核对所属步骤）再继续 */
export async function checkAttachmentDuplicates(
  projectId: string,
  sha256s: string[],
): Promise<Array<{ sha256: string; duplicates: AttachmentDuplicateMatch[] }>> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/attachments/check-duplicate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sha256s }),
  });
  return parseJsonResponse<Array<{ sha256: string; duplicates: AttachmentDuplicateMatch[] }>>(response);
}

/** 标记正式盖章版采购文件（2026-09-26）：指针即真相（不限文件类型）——
 *  03 完成向导 Step1 选定即落指针（中途取消不丢，重进回显）；已完成阶段指针锁定不可改 */
export async function selectOfficialTender(
  projectId: string,
  stageKey: 'TENDER_DOCUMENT',
  payload: { attachmentId: string; round: number },
) {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/stages/${stageKey}/official-tender`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(payload),
  });

  return parseJsonResponse<{ stageId: string; round: number; officialTenderAttachmentId: string; fileName: string }>(response);
}

/** 项目终止（2026-09-20）：填终止原因，项目进入「已终止」只读列表并写入台账 CANCELLED 轮次；
 *  notify 由用户选择：none=不发送 | accepted=通知已确认参与的供应商 | all=通知全部受邀供应商。
 *  2026-11-12 §9：终止是唯一收尾入口，移除只发生在已终止卡片上（deleteProjectPermanently）。 */
export async function terminateProject(projectId: string, reason: string, notify: 'none' | 'accepted' = 'none') {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/terminate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ reason, notify }),
  });

  return parseJsonResponse<ProjectManagementItem & { notifiedCount?: number }>(response);
}

export async function deleteProjectPermanently(projectId: string) {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}`, {
    method: 'DELETE',
    credentials: 'include',
  });

  return parseJsonResponse<{ success: true }>(response);
}

/** 删除留痕列表（spec 2026-11-12 §4.5）：deletedAt 倒序最近 200 条，前端本地搜索 */
export async function fetchDeletionRecords(companyId?: string) {
  const params = new URLSearchParams();
  if (companyId && companyId !== 'all') params.set('companyId', companyId);
  const query = params.toString() ? `?${params.toString()}` : '';
  const response = await apiFetch(`${API_BASE}/project-management/deletion-records${query}`, {
    credentials: 'include',
    cache: 'no-store',
  });

  return parseJsonResponse<ProjectDeletionRecord[]>(response);
}

export async function analyzeProjectManagementItem(
  projectId: string,
  stageKey?: ProjectWorkflowStageKey,
  refresh = false,
) {
  const params = new URLSearchParams();
  if (stageKey) params.set('stageKey', stageKey);
  if (refresh) params.set('refresh', 'true');
  const search = params.toString();
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/analyze${search ? `?${search}` : ''}`, {
    method: 'POST',
    credentials: 'include',
  });

  return parseJsonResponse<ProjectDetailAnalysis>(response);
}

export async function completeProjectManagementItem(
  projectId: string,
  allowIncomplete?: boolean,
  /** 历史数据导入（2026-11-30）：成交/合同日期直传，仅 importedAt 标记项目生效 */
  procurementDate?: string,
) {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/complete`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      confirmedCompleted: true,
      allowIncomplete: !!allowIncomplete,
      ...(procurementDate ? { procurementDate } : {}),
    }),
  });

  return parseJsonResponse<ProjectManagementItem>(response);
}

export async function deleteProjectAttachment(
  projectId: string,
  attachmentId: string,
) {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/attachments/${attachmentId}`, {
    method: 'DELETE',
    credentials: 'include',
  });

  return parseJsonResponse<{ success: true }>(response);
}

export type ExtractedInfoPayload = {
  title?: string;
  initiationDate?: string;
  evaluationMethod?: string;
  expertInfo?: string;
  biddingUnits?: string;
  awardedSupplier?: string;
  contractAmount?: number;
  demandProject?: string;
  demandContractNumber?: string;
  contractNumber?: string;
  departmentNumber?: string;
  projectOverview?: string;
  bidOpeningTime?: string;
  invitedSuppliers?: string;
  paymentPerformance?: string;
  requesterName?: string;
  requesterDepartment?: string;
  procurementMethod?: string;
  procurementCategory?: string;
  budgetAmount?: number;
  projectReason?: string;
  supplierRequirements?: string;
};

/** 拟定供应商核对：重解析采购文件提取当前供应商名，与项目已存值比对（只读） */
export async function checkSupplierChange(projectId: string): Promise<{
  current: string;
  extracted: string | null;
  changed: boolean;
  reason?: string | null;
}> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/check-supplier-change`, {
    method: 'POST',
    credentials: 'include',
  });
  return parseJsonResponse(response);
}

export async function updateProjectExtractedInfo(
  projectId: string,
  payload: ExtractedInfoPayload,
) {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/extracted-info`, {
    method: 'PATCH',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  return parseJsonResponse<ProjectManagementItem>(response);
}

export async function refreshProjectSummary(projectId: string) {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/refresh-summary`, {
    method: 'POST',
    credentials: 'include',
  });

  return parseJsonResponse<{ summary: string }>(response);
}

/** 直接采购 03（谈判文件）完成前综合分析（2026-11-18）：需求/立项/谈判文件三步骤当轮
 *  全部附件 → AI 写项目概况+开标时间；只返回不落库，完成确认弹窗展示可改。 */
export async function analyzeDirectProcurement(
  projectId: string,
  round?: number,
  timeoutMs = 180_000,
  opts?: PendingPollOptions,
): Promise<{ projectOverview: string; bidOpeningTime: string; filesAnalyzed: string[]; filesFailed: string[]; cached?: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs); // 兜底Abort（同 extractTenderFields）
  // 转后台后同样掐不到重取，finally 等重取结束才清计时器（同 extractTenderFields）
  try {
    const qs = round != null ? `?round=${round}` : '';
    const response = await apiFetch(`${API_BASE}/project-management/${projectId}/analyze-direct-procurement${qs}`, {
      method: 'POST',
      credentials: 'include',
      signal: controller.signal,
    });
    return await parseJsonResponse(response, opts);
  } finally {
    clearTimeout(timer);
  }
}

export async function analyzeProjectStep(
  projectId: string,
  stageKey: string,
  refresh = false,
  /** 2026-10-28 二轮隔离：按选中轮取该轮步骤数据（缺省=当前轮） */
  round?: number,
): Promise<{ content: string; empty: boolean }> {
  const params = new URLSearchParams();
  params.set('stageKey', stageKey);
  if (refresh) params.set('refresh', 'true');
  if (round != null) params.set('round', String(round));
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/analyze-step?${params.toString()}`, {
    method: 'POST',
    credentials: 'include',
  });

  return parseJsonResponse<{ content: string; empty: boolean }>(response);
}

/** AI 提取并优化"申请立项事由 / 对供方的主要要求"，仅返回优化文本，不写库（由调用方填编辑态、用户确认后保存）。 */
export async function optimizeInitiationFields(
  projectId: string,
): Promise<{ projectReason: string; supplierRequirements: string }> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/optimize-initiation`, {
    method: 'POST',
    credentials: 'include',
  });

  return parseJsonResponse<{ projectReason: string; supplierRequirements: string }>(response);
}

export async function fetchProjectAttributions(): Promise<ProjectAttribution[]> {
  const response = await apiFetch(`${API_BASE}/project-management/project-attributions`, {
    credentials: 'include',
    cache: 'no-store',
  });

  return parseJsonResponse<ProjectAttribution[]>(response);
}

/** 根据项目管理项 ID 获取对应的开评标项目（用于专家抽取等场景直接锁定项目） */
export async function getPmBidProject(
  pmId: string,
  round?: number,
): Promise<{ id: string; projectCode: string; name: string; stage: string }> {
  const params = round != null ? `?round=${round}` : '';
  const response = await apiFetch(`${API_BASE}/project-management/${pmId}/bid-project${params}`, {
    credentials: 'include',
  });
  return parseJsonResponse(response);
}

/** 只读解析的项目 ↔ 开评标项目（按轮）——项目管理抽屉级展示专用。
 *  ⚠️ 与 getPmBidProject（ensure-or-create，无则建 SUBMIT 项目）不同：本端点只查不建，
 *  抽屉轮询误用 ensure 会在公告发布前批量误建幽灵项目（方案 v2 P0-1）。 */
export interface PmBidProjectRefItem {
  id: string;
  round: number;
  projectCode: string;
  name: string;
  stage: import('./bid').BidStage;
  procurementMethod: string;
  /** 评标办法（none=直接采购族·不评分）——评分标准卡信息态判定（none-eval spec §4.7） */
  evaluationMethod?: string | null;
  openTime: string;
  deadline: string;
  /** 2026-10-28 二轮隔离：该轮 PMI 层开标/获取时间快照（历史轮基本信息展示源） */
  roundOpeningTime?: string | null;
  roundDocAcquireTime?: string | null;
  /** 流标公告闸（2026-10-23 统一流）：该轮已发布流标公告——决策向导入口判定 */
  failedBidNoticePublished: boolean;
  /** 流标公告定时待发（2026-12-02）：该轮命中的待发定时草稿——流标先行路径公告发布前
   *  投标侧尚未流标、无收尾提示条判据，面板据此先亮「已定时待发」状态（errorMessage=定时被拦原因） */
  failedBidNoticeScheduled?: {
    id: string;
    title: string;
    publishAt: string | null;
    errorMessage?: string | null;
  } | null;
}

export async function fetchPmBidProjectRefs(pmId: string): Promise<PmBidProjectRefItem[]> {
  const response = await apiFetch(`${API_BASE}/project-management/${pmId}/bid-project-refs`, {
    credentials: 'include',
    cache: 'no-store',
  });
  return parseJsonResponse(response);
}

// ═══ 采购文件编写·项目草稿（跨设备同步，2026-09-09）═══
// 草稿以服务器为准（同账号任意设备一致），localStorage 仅作离线缓存；
// 详见 tender-write-modal.tsx 同步逻辑。

// 2026-10-28 二轮隔离：六端点带可选 round（缺省=当前轮）——新一轮编写不回读旧轮草稿
const roundQuery = (round?: number) => (round != null ? `?round=${round}` : '');

/** 服务器当前草稿；无记录时后端返回 null（body 为 "null"，parse 后亦为 null）。 */
export async function fetchProjectTenderDraft(
  projectId: string,
  round?: number,
): Promise<{ drafts: Record<string, unknown>; updatedAt: string } | null> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/tender-draft${roundQuery(round)}`, {
    credentials: 'include',
    cache: 'no-store',
  });
  if (response.status === 404) return null;
  return parseJsonResponse<{ drafts: Record<string, unknown>; updatedAt: string } | null>(response);
}

/** 保存（upsert）当前草稿——编辑期 debounce 推送，多设备 last-write-wins。 */
export async function saveProjectTenderDraft(
  projectId: string,
  drafts: Record<string, unknown>,
  round?: number,
): Promise<{ projectId: string; updatedAt: string }> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/tender-draft${roundQuery(round)}`, {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ drafts }),
  });
  return parseJsonResponse(response);
}

/** 一键清除：删除该轮服务器草稿与该轮全部历史版本。 */
export async function clearProjectTenderDraft(projectId: string, round?: number): Promise<void> {
  await apiFetch(`${API_BASE}/project-management/${projectId}/tender-draft${roundQuery(round)}`, {
    method: 'DELETE',
    credentials: 'include',
  });
}

/** 该轮历史版本列表（新→旧，含草稿全文供恢复）。 */
export async function fetchProjectTenderDraftVersions(
  projectId: string,
  round?: number,
): Promise<{ id: string; label: string; timestamp: string; drafts: Record<string, unknown> }[]> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/tender-draft/versions${roundQuery(round)}`, {
    credentials: 'include',
    cache: 'no-store',
  });
  return parseJsonResponse(response);
}

/** 「保存当前」产生一个历史版本（服务器侧裁剪至最近 20 条）。 */
export async function addProjectTenderDraftVersion(
  projectId: string,
  drafts: Record<string, unknown>,
  label?: string,
  round?: number,
): Promise<{ id: string; label: string; createdAt: string }> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/tender-draft/versions${roundQuery(round)}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ drafts, label }),
  });
  return parseJsonResponse(response);
}

/** 清空该轮历史版本（保留当前草稿）。 */
export async function clearProjectTenderDraftVersions(projectId: string, round?: number): Promise<void> {
  await apiFetch(`${API_BASE}/project-management/${projectId}/tender-draft/versions${roundQuery(round)}`, {
    method: 'DELETE',
    credentials: 'include',
  });
}

/** 删除该轮单条历史版本（幂等；「删除」按钮，2026-11-12）。 */
export async function deleteProjectTenderDraftVersion(
  projectId: string,
  versionId: string,
  round?: number,
): Promise<void> {
  await apiFetch(`${API_BASE}/project-management/${projectId}/tender-draft/versions/${versionId}${roundQuery(round)}`, {
    method: 'DELETE',
    credentials: 'include',
  });
}
