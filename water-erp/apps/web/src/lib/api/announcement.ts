import { api } from '../api';
import { toApiError } from '@water-erp/client';
import { apiFetch } from './api-fetch';
import { parseJsonResponse } from './auth';
import { resolvePending, type PendingPollOptions } from './pm-pending';

/* ── 信息发布中心视图模型 ── */

export type AnnouncementType = 'BID_NOTICE' | 'ADDENDUM' | 'PREQUAL_NOTICE' | 'PRE_WIN_NOTICE' | 'WIN_NOTICE' | 'CONTRACT_NOTICE' | 'PERFORMANCE_NOTICE' | 'POLICY' | 'PLATFORM' | 'FAILED_BID_NOTICE' | 'WIN_BID_NOTICE' | 'CLARIFY_NOTICE' | 'CHANGE_NOTICE';
export type AnnouncementStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED' | 'HIDDEN' | 'OFFLINE';

export interface AnnouncementAttachment {
  id: string;
  announcementId: string;
  fileAssetId: string;
  title: string;
  createdAt: string;
  fileAsset: { id: string; originalName: string; size: number; mimeType: string };
}

export interface AnnouncementListItem {
  id: string;
  title: string;
  content: string;
  type: AnnouncementType;
  status: AnnouncementStatus;
  summary?: string;
  aiSummary?: string;
  publishDate?: string;
  isTop: boolean;
  viewCount: number;
  relatedProjectCode?: string;
  /** 发布人（2026-12-08 编辑闸）：仅本人可编辑；null=系统链路/存量（仅 admin 可编辑） */
  authorId?: string | null;
  metadata?: Record<string, any>;
  /** C1：预成交公示截止时间（发布时自动 = publishDate + 3 日历日） */
  publicityEnd?: string;
  /** A2（表 B.1）：数据公开范围四级 */
  dataClass?: string;
  /** 归属公司名快照（admin 全部公司视图按公司分组） */
  companyName?: string | null;
  dataDomain?: string;
  createdAt: string;
  attachments?: AnnouncementAttachment[];
  bidDocument?: { id: string; title: string; accessScope: string | null; requirePayment: boolean; price: number | null; downloadCount: number } | null;
  /** 2026-11-23：待发布（草稿）公告带 selectedTenderObjectKey 指针时后端合成的展示标记——
   *  BidDocument 实体仍在发布时创建，此标记仅用于列表「附件/采购文件」列显示 */
  bidDocumentPending?: boolean;
  /** 发布人（2026-11-24 用户裁定）：管理端列表联查附名（displayName 优先、缺失回落 username）；
   *  仅管理端 list 返回——公开/供应商端不携带 */
  authorName?: string | null;
}

export interface BidDocumentAccess {
  supplierId: string;
  supplierName: string;
  eligible: boolean;
  paid: boolean;
  paidAt?: string;
  paymentRef?: string;
  downloadCount: number;
  lastDownloadAt?: string;
}

export interface BidDocumentManage {
  id: string;
  announcementId: string;
  title: string;
  accessScope: 'OPEN' | 'INVITED';
  requirePayment: boolean;
  price: number | null;
  bidProjectId: string | null;
  downloadCount: number;
  /** 下载方式（2026-11-05）：encrypted 时 downloadPassword 为管理端自设需线下告知供应商的密码 */
  downloadMode: 'free' | 'encrypted';
  downloadPassword: string | null;
  fileName: string;
  fileSize: number;
  allowedSupplierIds: string[];
  accesses: BidDocumentAccess[];
}

export interface AnnouncementListResponse {
  total: number;
  page: number;
  pageSize: number;
  items: AnnouncementListItem[];
}

/* 公告 CRUD */

/** 按公司分组全量计数（admin 全部公司视图分组标题；与列表同筛选，排除回收站） */
export function fetchAnnouncementCompanyCounts(params?: { type?: string; status?: string; search?: string }) {
  const q = new URLSearchParams();
  if (params?.type) q.set('type', params.type);
  if (params?.status) q.set('status', params.status);
  if (params?.search) q.set('search', params.search);
  return api.get<Array<{ name: string; count: number }>>(`/announcements/company-counts?${q.toString()}`);
}

export function listAnnouncements(params?: { type?: string; status?: string; search?: string; page?: number; pageSize?: number; sortBy?: string; sortOrder?: 'asc' | 'desc'; companyId?: string }) {
  const q = new URLSearchParams();
  if (params?.type) q.set('type', params.type);
  if (params?.status) q.set('status', params.status);
  if (params?.search) q.set('search', params.search);
  if (params?.page) q.set('page', String(params.page));
  if (params?.pageSize) q.set('pageSize', String(params.pageSize));
  if (params?.sortBy) q.set('sortBy', params.sortBy);
  if (params?.sortOrder) q.set('sortOrder', params.sortOrder);
  if (params?.companyId && params.companyId !== 'all') q.set('companyId', params.companyId);
  return api.get<AnnouncementListResponse>(`/announcements?${q.toString()}`);
}

export function getAnnouncement(id: string) {
  return api.get<AnnouncementListItem>(`/announcements/${id}`);
}

export function getAnnouncementStats(companyId?: string) {
  const qs = companyId && companyId !== 'all' ? `?companyId=${encodeURIComponent(companyId)}` : '';
  return api.get<{
    total: number; published: number; publicityEnded: number; bidNotice: number; winNotice: number; policy: number;
    drafts: number; publishedThisMonth: number; totalViews: number;
  }>(`/announcements/stats${qs}`);
}

export function generateSummary(id: string) {
  return api.post<{ aiSummary: string }>(`/announcements/${id}/generate-summary`, {});
}

/** AI 生成/优化结构化字段（2026-12-09）：currentValue 空=结合上下文生成、非空=优化润色。
 *  草稿态纯文本变换（无落库），结果由调用方回填表单；路径在 /ai/ 前缀下——web 门户
 *  proxy 慢档白名单已覆盖该前缀（UPSTREAM_SLOW_PATH_PREFIXES），勿挪到别的前缀。 */
export function aiGenerateAnnouncementField(payload: {
  fieldKey: string;
  fieldLabel: string;
  currentValue: string;
  context: { title: string; typeLabel: string; content: string; siblings: Record<string, string> };
}): Promise<{ content: string }> {
  return api.post('/ai/announcement-field-generate', payload);
}

/** AI 生成/优化/格式调整公告正文（2026-12-09）：mode generate=结合字段上下文生成、
 *  optimize=润色改写现有正文、format=排版规范化（低温度）。服务端要求 optimize/format
 *  时正文须有文字（前端按剥离标签后的空否自动选 mode）。路径在 /ai/ 前缀下——
 *  proxy 慢档白名单已覆盖该前缀（UPSTREAM_SLOW_PATH_PREFIXES），勿挪到别的前缀。 */
export function aiGenerateAnnouncementBody(payload: {
  mode: 'generate' | 'optimize' | 'format';
  title: string;
  typeLabel: string;
  currentValue: string;
  siblings: Record<string, string>;
  /** 发布单位名（2026-12-10 用户裁定）：非空时服务端补结尾右对齐落款（单位名+日期） */
  publisherName?: string;
  /** 发布日期 YYYY-MM-DD（落款日期；缺省服务端按北京时间当天） */
  publishDate?: string;
}): Promise<{ content: string }> {
  return api.post('/ai/announcement-body-generate', payload);
}

/* ── 公告操作历史（append-only，只读）── */

export type AnnouncementHistoryAction = 'CREATE' | 'PUBLISH' | 'UPDATE' | 'UNPUBLISH' | 'ARCHIVE' | 'DELETE' | 'HIDE' | 'OFFLINE' | 'RESTORE';

export interface AnnouncementHistoryItem {
  id: string;
  announcementId: string;
  action: AnnouncementHistoryAction;
  title: string;
  type: AnnouncementType | null;
  status: AnnouncementStatus | null;
  contentHash: string | null;
  contentLength: number | null;
  changedFields: string[];
  operatorId: string | null;
  operatorName: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
}

export function fetchAnnouncementHistory(id: string) {
  return api.get<AnnouncementHistoryItem[]>(`/announcements/${id}/history`);
}

export function fetchAllAnnouncementHistories(params?: { page?: number; pageSize?: number; dateFrom?: string; dateTo?: string; action?: string; search?: string; companyId?: string }) {
  const q = new URLSearchParams();
  if (params?.page) q.set('page', String(params.page));
  if (params?.pageSize) q.set('pageSize', String(params.pageSize));
  if (params?.dateFrom) q.set('dateFrom', params.dateFrom);
  if (params?.dateTo) q.set('dateTo', params.dateTo);
  if (params?.action) q.set('action', params.action);
  if (params?.search) q.set('search', params.search);
  // 公司隔离（2026-12-07）：admin 随公告管理页公司选择器切换；非 admin 由后端强制本公司、传参忽略
  if (params?.companyId && params.companyId !== 'all') q.set('companyId', params.companyId);
  return api.get<{ items: AnnouncementHistoryItem[]; total: number; page: number; pageSize: number }>(`/announcements/histories/all?${q.toString()}`);
}

/** 发布结果：checklistWarnings=采购公告要素缺失提醒；projectSyncWarning=发布联动
 *（建项/流标置 ABORTED）失败的服务端警示——前端须展示，否则联动失败对发布人静默
 *（2026-10-30 流标联动死代码修复的配套消费面） */
export type AnnouncementPublishResult = AnnouncementListItem & {
  checklistWarnings?: Array<{ item: string; clause: string; message: string }>;
  projectSyncWarning?: string;
  /** 被本次发布替换的待发定时公告（2026-11-24）：旧公告已移入回收站并拆定时 */
  supersededPendingScheduledIds?: string[];
};

export function createAnnouncement(data: {
  title: string; content: string; type: AnnouncementType;
  summary?: string; publishDate?: string; isTop?: boolean; relatedProjectCode?: string; metadata?: Record<string, any>; status?: AnnouncementStatus;
  /** 公示截止直供（2026-11-06）：流标/中标公告起止选择的止点 → 后端 publicityEnd（公开端显示窗口） */
  publicityEnd?: string;
  /** 经办人确认替换的待发定时公告（2026-11-24 用户裁定）：同项目同类型已有定时待发草稿时，
   *  后端默认 409 拒绝本次发布；发布向导弹窗确认后携这些 id 放行——旧公告移入回收站并拆定时 */
  supersedePendingScheduledIds?: string[];
  /** 资格条件条款确认稿（2026-12-11 资格条款流）：只有采购公告能带，发布落库后不可变 */
  qualificationClauses?: Array<{ content: string; origin: 'ai' | 'manual'; isEdited?: boolean; aiOriginalContent?: string; sourceExcerpt?: string; sourcePage?: number }>;
  qualificationClauseProvenance?: Record<string, unknown>;
}) {
  return api.post<AnnouncementPublishResult>('/announcements', data);
}

/** A3（GB/T 43711 7.2.2.5）：采购公告发布前要素预检（dry-run，警告不阻断；仅 BID_NOTICE，其余类型后端返回空） */
export function previewBidNoticeChecklist(payload: {
  type?: AnnouncementType; title: string; content: string; metadata?: Record<string, any>; relatedProjectCode?: string;
}) {
  return api.post<{ warnings: Array<{ item: string; clause: string; message: string }> }>('/announcements/bid-notice-checklist', payload);
}

/** C1（GB/T 43711 7.5.2.5）：预成交公示期满确认 → 发布成交公告 */
export function confirmWinnerNotice(id: string) {
  return api.post<{ winnerNotice: AnnouncementListItem; created: boolean }>(`/announcements/${id}/confirm-winner`, {});
}

export function updateAnnouncement(id: string, data: Partial<{
  title: string; content: string; type: AnnouncementType; summary: string; status: AnnouncementStatus;
  publishDate: string; isTop: boolean; relatedProjectCode: string; metadata: Record<string, any>;
}>) {
  return api.put<AnnouncementPublishResult>(`/announcements/${id}`, data);
}

/* ── 回收站（2026-11-16：「下架」UI 退役——隐藏/恢复/永久删除）── */

export function hideAnnouncement(id: string) {
  return api.post<AnnouncementListItem>(`/announcements/${id}/hide`, {});
}

export function restoreAnnouncement(id: string) {
  return api.post<AnnouncementListItem>(`/announcements/${id}/restore`, {});
}

/** 永久删除（回收站内）：走既有 DELETE 端点——BID_IN_PROGRESS 闸门在后端，历史留痕删前快照 */
export function deleteAnnouncement(id: string) {
  return api.delete<{ deleted: boolean }>(`/announcements/${id}`);
}

/** 招标公示投标情况：参与供应商 + 是否已投标（只读） */
export interface Participant {
  supplierName: string;
  tags?: string[];
  lastDownloadAt?: string | null;
  downloadCount: number;
  submitted: boolean;
  withdrawn: boolean;
  submittedAt?: string | null;
  /** 参与意向确认时间（2026-11-12；null=未确认） */
  intentConfirmedAt?: string | null;
  /** 最近一次下载采购文件的 IP（2026-12-07；null=未发生/存量无值——不渲染） */
  lastDownloadIp?: string | null;
  /** 首次确认意向的 IP（幂等确认不刷新，与 intentConfirmedAt 同口径；null 不渲染） */
  confirmedIp?: string | null;
  /** 最近一次递交的 IP（撤回后重投随 submittedAt 刷新；null 不渲染） */
  submittedIp?: string | null;
}
export interface ParticipantsResult {
  project: { name: string; projectCode: string; stage: string; deadline: string | null } | null;
  suppliers: Participant[];
  stats: { total: number; submitted: number; intentConfirmed: number };
  hasBidDocument: boolean;
}
export function getParticipants(id: string) {
  return api.get<ParticipantsResult>(`/announcements/${id}/participants`);
}

/** 按项目编号查询公告参与供应商（项目基本信息「供应商参与」数据源） */
export function getProjectParticipants(projectCode: string) {
  return api.get<{ announcementId: string | null } & Pick<ParticipantsResult, 'suppliers' | 'stats'>>(
    `/announcements/project/${encodeURIComponent(projectCode)}/participants`,
  );
}

/** 发布前查重：同标题或同项目同类型的已发布公告（命中由前端提示确认，不阻断）；
 *  pending = 同项目同类型尚在等定时发布的草稿（2026-11-24：继续发布会替换它，须经办人确认） */
export interface AnnouncementDuplicateMatch {
  id: string;
  title: string;
  type: string;
  status: string;
  publishDate: string | null;
  relatedProjectCode?: string | null;
  /** 2026-11-16：查重提示带公示起止——metadata.announcementStart/publicityEnd（或 publicityPeriod 文本） */
  metadata?: Record<string, unknown> | null;
}
/** 同键待发定时草稿（互斥键 = 项目编号 + 类型，变更/补遗再带轮次） */
export interface AnnouncementPendingScheduledMatch {
  id: string;
  title: string;
  type: string;
  status: string;
  relatedProjectCode?: string | null;
  scheduledPublishDate: string | null;
}
export function checkAnnouncementDuplicate(payload: { title: string; relatedProjectCode?: string; type?: string; changeRound?: string | number }) {
  // pending 可缺省：后端未升级时不误报（后端互斥闸仍会兜底 409）
  return api.post<{ matches: AnnouncementDuplicateMatch[]; pending?: AnnouncementPendingScheduledMatch[] }>('/announcements/check-duplicate', payload);
}

/* 普通附件 */

export function listAttachments(announcementId: string) {
  return api.get<AnnouncementAttachment[]>(`/announcements/${announcementId}/attachments`);
}
export function addAttachment(announcementId: string, fileAssetId: string, title?: string) {
  return api.post<AnnouncementAttachment>(`/announcements/${announcementId}/attachments`, { fileAssetId, title });
}
export function removeAttachment(attachmentId: string) {
  return api.delete<{ deleted: boolean }>(`/announcements/attachments/${attachmentId}`);
}

/** 上传文件（沿用既有 /upload；2026-11-06 换 XHR 轨带字节进度），返回 fileAsset 信息 */
export function uploadFile(
  file: File,
  category = 'announcement',
  opts?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal },
) {
  const fd = new FormData();
  fd.append('file', file);
  return api.upload<{ id: string; key: string; url: string; originalName: string; size: number; mimeType: string }>(`/upload?category=${category}`, fd, opts);
}

/* 招标文件（加密 + 受控分发） */

export function getBidDocument(announcementId: string) {
  return api.get<BidDocumentManage | null>(`/announcements/${announcementId}/bid-document`);
}

export function updateBidDocumentConfig(announcementId: string, data: {
  accessScope?: 'OPEN' | 'INVITED';
  requirePayment?: boolean;
  price?: number;
  bidProjectId?: string;
  title?: string;
  allowedSupplierIds?: string[];
  downloadMode?: 'free' | 'encrypted';
  downloadPassword?: string;
}) {
  return api.put<BidDocumentManage>(`/announcements/${announcementId}/bid-document`, data);
}

export function confirmBidDocPayment(announcementId: string, supplierId: string, paymentRef?: string) {
  return api.post<{ success: boolean }>(`/announcements/${announcementId}/bid-document/confirm-payment`, { supplierId, paymentRef });
}

export function removeBidDocument(announcementId: string) {
  return api.delete<{ deleted: boolean }>(`/announcements/${announcementId}/bid-document`);
}

/** 上传加密招标文件（multipart；2026-11-06 换 XHR 轨带字节进度——采购文件可达大文件） */
export function uploadBidDocument(announcementId: string, file: File, config: {
  title?: string; accessScope: 'OPEN' | 'INVITED';
  requirePayment: boolean; price?: number; bidProjectId?: string; allowedSupplierIds?: string[];
  downloadMode?: 'free' | 'encrypted'; downloadPassword?: string;
}, opts?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal }) {
  const fd = new FormData();
  fd.append('file', file);
  if (config.title) fd.append('title', config.title);
  fd.append('accessScope', config.accessScope);
  fd.append('requirePayment', String(config.requirePayment));
  if (config.price !== undefined) fd.append('price', String(config.price));
  if (config.bidProjectId) fd.append('bidProjectId', config.bidProjectId);
  if (config.allowedSupplierIds?.length) fd.append('allowedSupplierIds', config.allowedSupplierIds.join(','));
  if (config.downloadMode) {
    fd.append('downloadMode', config.downloadMode);
    if (config.downloadMode === 'encrypted' && config.downloadPassword) {
      fd.append('downloadPassword', config.downloadPassword);
    }
  }
  return api.upload<BidDocumentManage>(`/announcements/${announcementId}/bid-document`, fd, opts);
}
import type {
  AnnouncementCategory,
  AnnouncementDraft,
} from "@/lib/types/announcement";
import type { ReadyTenderDocumentType } from "@/lib/types/tender-write";

const API_BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? "/api";

function parseFileName(disposition: string | null) {
  if (!disposition) return null;
  const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match) return decodeURIComponent(utf8Match[1]);
  const basicMatch = disposition.match(/filename="?([^";]+)"?/i);
  return basicMatch?.[1] ?? null;
}

export async function exportAnnouncementDocument(payload: {
  tenderType: ReadyTenderDocumentType;
  category: AnnouncementCategory;
  draft: AnnouncementDraft;
  projectCode?: string;
  /** 项目绑定导出（2026-12-08）：落款（采购人）按 PMI 归属公司而非登录人公司（服务端已收，见 ExportAnnouncementDto） */
  pmiProjectId?: string;
}) {
  const response = await apiFetch(`${API_BASE}/tender-write/export-announcement`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw await toApiError(response, '导出公告文件失败，请稍后重试。');
  }

  return {
    blob: await response.blob(),
    fileName:
      parseFileName(response.headers.get("content-disposition")) ??
      "公告.docx",
  };
}

/** 生成公告 docx + 全文文本/正文 HTML（公告发布向导用：正文优先 contentHtml——表格保结构；
 *  textContent 供要素预检等纯文本消费方，旧后端无 contentHtml 时回退纯文本分段） */
export async function buildAnnouncement(payload: {
  tenderType: ReadyTenderDocumentType;
  category: AnnouncementCategory;
  draft: AnnouncementDraft;
  projectCode?: string;
  /** 项目绑定生成（2026-12-08）：落款（采购人）按 PMI 归属公司而非登录人公司（服务端已收，见 ExportAnnouncementDto） */
  pmiProjectId?: string;
}): Promise<{ blob: Blob; fileName: string; textContent: string; contentHtml?: string }> {
  const response = await apiFetch(`${API_BASE}/tender-write/build-announcement`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw await toApiError(response, '生成公告失败，请稍后重试。');
  }

  const { bufferBase64, fileName, textContent, contentHtml } = (await response.json()) as {
    bufferBase64: string;
    fileName: string;
    textContent: string;
    contentHtml?: string;
  };

  // base64 → Blob
  const binary = atob(bufferBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], {
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });

  return { blob, fileName, textContent, contentHtml };
}

export type WinningBidImporter = {
  name: string;
  price: string;
};

/** 公司列表（发布单位选择器用，2026-12-08）：admin 新建公告可选「/」或代任意公司发布 */
export async function listPublisherCompanies(): Promise<Array<{ id: string; name: string }>> {
  const response = await apiFetch(`${API_BASE}/companies`, { credentials: 'include' });
  if (!response.ok) {
    throw await toApiError(response, '公司列表加载失败，请稍后重试。');
  }
  return parseJsonResponse<Array<{ id: string; name: string }>>(response);
}

export async function importWinningBidFromPdf(
  file: File,
  opts?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal },
): Promise<
  WinningBidImporter[]
> {
  const formData = new FormData();
  formData.append("file", file);

  // api.upload XHR 轨（2026-11-06 上传进度条）：错误经 ApiError（后端 error 文案）同旧语义
  return api.upload<WinningBidImporter[]>('/tender-write/import-winning-bid', formData, opts);
}

// 中标通知书

export type NotificationExtractedData = {
  projectName: string;
  winnerName: string;
  winnerPrice: string;
  department: string;
  controlPrice: string;
  extractedText: string;
};

export type NotificationLetterDraft = {
  projectName: string;
  /** 项目编号（统一命名用，可选） */
  projectCode?: string;
  winnerName: string;
  winnerPrice: string;
  winnerPriceChinese: string;
  contactName: string;
  contactPhone: string;
  contactEmail: string;
  signatureDate: string;
  department: string;
  controlPrice: string;
  category: string;
  project: string;
  procurementMethod: string;
  remark: string;
};

// ── 直接采购备案表（集团采购管理办法 附件6，2026-09-28）：09 步骤「备案表编写」───

export type DirectFilingDraft = {
  projectCode: string;
  projectName: string;
  purchaserName: string;
  /** 备案时间（YYYY-MM-DD） */
  filingDate: string;
  /** 中标金额（元，小写） */
  amount: string;
  amountChinese: string;
  approvalsComplete: '是' | '否';
  hasNegotiationReport: '有' | '无';
  hasWinnerConfirmation: '有' | '无';
  hasNotificationLetter: '有' | '无';
  hasContract: '有' | '无';
  filingOpinion: '同意' | '不同意';
  signatory: string;
  remark: string;
};

/** 生成备案表 docx（后端模板渲染）——返回 blob 供上传到 DIRECT_PURCHASE_FILING 阶段 */
export async function buildDirectFiling(
  draft: DirectFilingDraft,
): Promise<{ blob: Blob; fileName: string }> {
  const response = await apiFetch(`${API_BASE}/tender-write/build-direct-filing`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(draft),
  });

  if (!response.ok) {
    throw await toApiError(response, '生成直接采购备案失败，请稍后重试。');
  }

  const { bufferBase64, fileName } = (await response.json()) as {
    bufferBase64: string;
    fileName: string;
  };

  const binary = atob(bufferBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return {
    blob: new Blob([bytes], {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    }),
    fileName,
  };
}

export async function extractNotificationData(
  file: File,
): Promise<NotificationExtractedData> {
  const formData = new FormData();
  formData.append("file", file);

  const response = await apiFetch(
    `${API_BASE}/tender-write/extract-notification-data`,
    {
      method: "POST",
      credentials: "include",
      body: formData,
    },
  );

  if (!response.ok) {
    throw await toApiError(response, '提取中标通知书数据失败，请稍后重试。');
  }

  return response.json();
}

/** opts.pmiProjectId：当前项目（项目管理项）的编号。带了，服务端才按项目归属公司出通知书的落款
 *  （采购人）——与制作弹窗的预览同口径；独立编制入口没有项目，不带。 */
export async function exportNotificationLetter(
  draft: NotificationLetterDraft,
  opts?: { pmiProjectId?: string },
) {
  const pmiProjectId = opts?.pmiProjectId?.trim() || undefined;
  const response = await apiFetch(
    `${API_BASE}/tender-write/export-notification`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      // 项目编号并进请求体（接口的数据契约收这个字段）；没有项目时不塞空键
      body: JSON.stringify(pmiProjectId ? { ...draft, pmiProjectId } : draft),
    },
  );

  if (!response.ok) {
    throw await toApiError(response, '导出中标通知书失败，请稍后重试。');
  }

  return {
    blob: await response.blob(),
    fileName:
      parseFileName(response.headers.get("content-disposition")) ??
      "中标通知书.docx",
  };
}

export async function exportNotificationLedger(
  draft: NotificationLetterDraft,
) {
  const response = await apiFetch(
    `${API_BASE}/tender-write/export-notification-ledger`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(draft),
    },
  );

  if (!response.ok) {
    throw await toApiError(response, '导出台账失败，请稍后重试。');
  }

  return {
    blob: await response.blob(),
    fileName:
      parseFileName(response.headers.get("content-disposition")) ??
      "中标通知书台账.xlsx",
  };
}

// ─── 台账管理 ───

export async function fetchNotificationLedger(): Promise<string[][]> {
  const response = await apiFetch(`${API_BASE}/tender-write/notification-ledger`, {
    credentials: "include",
    cache: "no-store",
  });

  if (!response.ok) {
    throw await toApiError(response, '加载中标台账失败，请稍后重试。');
  }

  return response.json();
}

export async function updateNotificationLedger(rows: unknown[][]) {
  const response = await apiFetch(`${API_BASE}/tender-write/notification-ledger`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rows }),
  });

  if (!response.ok) {
    throw await toApiError(response, '保存中标台账失败，请稍后重试。');
  }

  return {
    blob: await response.blob(),
    fileName:
      parseFileName(response.headers.get("content-disposition")) ??
      "中标通知书台账.xlsx",
  };
}

/** 解析项目 TENDER_DOCUMENT 阶段 .docx 文件，用 AI 提取公告字段；处理转后台时等到结果才返回（pm-pending.ts）。
 *  opts（取消信号、总时长上限）只作用于重取：首次请求发出后拦不住，转后台后的重取才停 */
export type ParsedAnnouncementFields = {
  fields: Record<string, string>;
  extractedText: string;
} | null;

export function parseAnnouncementFields(projectId: string, opts?: PendingPollOptions) {
  return api
    .post<ParsedAnnouncementFields>(
      `/project-management/${projectId}/parse-announcement-fields`,
      {},
    )
    .then((parsed) => resolvePending(parsed, opts));
}

/** 直接采购商谈报告草稿（2026-11-18，模板 直接采购评审报告模板.docx）：开标确认面板第三区块 */
export interface DirectTalkReportDraft {
  purchaserName?: string;
  coverDate?: string;
  projectOverview?: string;
  supplierName?: string;
  openingPlace?: string;
  openingTime?: string;
  expertMembers?: string;
  supervisors?: string;
  talkProcess?: string;
  finalQuote?: string;
  projectCode?: string;
  projectName?: string;
}

/** 生成《直接采购商谈报告》docx（开标后 10 分钟方可填写，上传「开标评标」步骤附件） */
export async function buildDirectTalkReport(
  draft: DirectTalkReportDraft,
): Promise<{ blob: Blob; fileName: string }> {
  const response = await apiFetch(`${API_BASE}/tender-write/build-direct-talk-report`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(draft),
  });

  if (!response.ok) {
    throw await toApiError(response, '生成直接采购商谈报告失败，请稍后重试。');
  }

  const { bufferBase64, fileName } = (await response.json()) as {
    bufferBase64: string;
    fileName: string;
  };

  const binary = atob(bufferBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { blob: new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), fileName };
}
