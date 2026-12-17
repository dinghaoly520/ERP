import { api, type ReqOpts } from "../api";
import type { OpeningFieldDef } from "../opening-fields";

// ── 上传 XHR 超时/停滞看门狗（Task8：500MB 广域网上传可达）──
// 旧状：caDecryptUpload / caUploadEncryptedOuter 硬编码 timeout=180s——500MB 级密文在
// 真实供应商上行带宽下 180s 内几乎必然跑不完 → XHR 确定性 abort。
// 新契约：≤50MB 维持 180s 硬超时；>50MB 禁用硬超时、改走停滞判活——60s 内无任何上传
// 进度才 abort（慢而活的链路不误杀；真断网 60s 内可感知，并给出可行动文案）。
const LARGE_UPLOAD_BYTES = 50 * 1024 * 1024;
const UPLOAD_HARD_TIMEOUT_MS = 180_000;
const UPLOAD_STALL_WATCHDOG_MS = 60_000;
const UPLOAD_STALL_MESSAGE = "上传中断（网络停滞超过 60 秒），请检查网络后重试";
const UPLOAD_TIMEOUT_MESSAGE = "上传超时，请检查网络后重试";

/** 已被看门狗 abort 的 XHR——onerror/onabort 据此给停滞文案而非泛化网络异常（abort 事件在个别浏览器派发为 error） */
const stallAbortedXhrs = new WeakSet<XMLHttpRequest>();

/** 上传硬超时：>50MB 返回 0（禁用硬超时，走停滞判活），否则 180s（维持现状） */
export function xhrTimeoutMs(bytes: number): number {
  return bytes > LARGE_UPLOAD_BYTES ? 0 : UPLOAD_HARD_TIMEOUT_MS;
}

/**
 * 停滞看门狗：任何上传进度事件复位计时；ms 内无进度 → xhr.abort()。
 * 复位/解除走 addEventListener——与任意 on* handler 赋值并存、先后顺序不敏感
 * （勿用 defineProperty 拦截 on*：浏览器事件派发读的是原型 setter 写入的内部注册表，
 *  实例遮蔽属性不会被调用，评审实测 Chrome 上监听器彻底失联）。
 * 解除时机：上传体完成（upload 的 loadend）或请求终态（xhr 的 loadend）——此后不再有
 * 上传进度，防成功后残留 60s 计时器；下载/服务端处理阶段停滞也不误杀已传完的请求。
 */
export function attachStallWatchdog(xhr: XMLHttpRequest, ms = UPLOAD_STALL_WATCHDOG_MS): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let finished = false;
  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const disarm = () => {
    finished = true;
    clearTimer();
  };
  const arm = () => {
    clearTimer();
    if (finished) return;
    timer = setTimeout(() => {
      stallAbortedXhrs.add(xhr);
      xhr.abort();
    }, ms);
  };
  xhr.upload.addEventListener("progress", () => arm());
  xhr.upload.addEventListener("loadend", disarm);
  xhr.addEventListener("loadend", disarm);
  arm();
}

/** FormData 内各 Blob/File 尺寸求和（FormData 无总长 API；字符串字段不计）——大文件判活阈值输入 */
function formDataBlobBytes(fd: FormData): number {
  let total = 0;
  for (const [, value] of fd.entries()) {
    if (typeof (value as File).size === "number") total += (value as File).size;
  }
  return total;
}

/** 公开唱标行（大厅脱敏视图：不含异议裁决过程字段） */
export interface OpeningRecordRow {
  id: string;
  bidSupplierId: string;
  supplierName: string;
  amount: string | null;
  /** dual-v2 报价单位（万元）——裸数字勿按「元」渲染 */
  amountUnit?: string | null;
  period: string | null;
  qualityTarget: string | null;
  bondStatus: string | null;
  /** A-113：动态唱标字段值（{ [key]: string }） */
  customFields?: Record<string, string> | null;
  decryptResult: string | null;
  confirmStatus: string;
  confirmedAt: string | null;
}

/** A-113：公开唱标表响应——records + 项目级字段配置（列表端点附带，null 配置由后端解析为默认四字段） */
export interface OpeningRecordsResponse {
  fieldConfig: { fields: OpeningFieldDef[] };
  records: OpeningRecordRow[];
}

export const supplierApi = {
  // Profile
  getProfile() {
    return api.get<any>("/supplier-portal/profile");
  },
  getStatus() {
    return api.get<any>("/supplier-portal/status", { silent: true });
  },
  getDashboardStats() {
    return api.get<any>("/supplier-portal/dashboard-stats");
  },

  // ── CA 证书（「证书与U盾」页与投递共用）──
  /** 平台加密证书。调用方要自己说明取不到的原因时（如提交页）传 { silent: true }，不弹接口原话 */
  getAdminCert(opts?: ReqOpts) {
    return api.get<any>("/supplier-portal/admin-cert", opts);
  },
  listMyCerts() {
    return api.get<any[]>("/supplier-portal/profile/cert");
  },
  /** 绑定 PoP 挑战：一次性 nonce（Redis 300s TTL），客户端 adapter.sign 后随绑定提交 */
  certBindChallenge() {
    return api.get<{ nonce: string; expiresIn: number }>("/supplier-portal/profile/cert/challenge");
  },
  bindCert(data: { certSn?: string; certDn?: string; publicKey?: string; alg?: string; notBefore?: string; expiresAt?: string; rawCert?: string; popNonce?: string; popSignature?: string }) {
    return api.post<any>("/supplier-portal/profile/cert", data);
  },
  /** 旧方式绑定行的撤销。CA 证书绑定不在这里撤（接口会拒绝）——走下面的 caRevokeCert */
  revokeCert(certId: string) {
    return api.delete<any>(`/supplier-portal/profile/cert/${certId}`);
  },

  // ── SCCA CA 绑定链（阶段1：/api/auth/ca + /api/ca）──
  caReauth(data: { password: string; action: string; targetBindingId?: string; expectedActiveBindingId?: string }) {
    return api.post<{ credentialProofId: string; operationDigest: string; expiresAt: string }>('/auth/ca/reauth', data);
  },
  caBindChallenge(credentialProofId: string, signCertPem: string, encCertPem: string) {
    return api.post<{ challengeId: string; operationId: string; toSign: string; expiresAt: string; purpose: string; expectedActiveBindingId: string | null }>(
      '/ca/bind-challenge', { credentialProofId, signCertPem, encCertPem });
  },
  caBind(data: { credentialScheme: string; challengeId: string; signP7: string; credentialProofId: string; signCertPem: string; encCertPem: string; expectedActiveBindingId?: string | null }) {
    return api.post<any>('/ca/bind', data);
  },
  /** 取消 CA 证书绑定（2026-12-16）：先经 caReauth（action='revoke'）拿到一次性凭据证明再调 */
  caRevokeCert(bindingId: string, credentialProofId: string) {
    return api.post<{ cert: { id: string; bindingStatus: string }; caCredentialRevision: number }>(
      `/supplier-portal/profile/cert/${encodeURIComponent(bindingId)}/revoke`, { credentialProofId });
  },
  caCapabilities() {
    return api.get<any>('/ca/capabilities', { silent: true });
  },

  // ── SCCA dual-v3 投递链（阶段2 Task11：prepare → signing-payload → submit）──
  caPrepare(projectId: string, action: string, baseRevision?: number) {
    return api.post<{ operationId: string; canonical: string; expiresAt: string }>(
      `/supplier-portal/bid-submissions/${projectId}/operations/prepare`,
      { action, ...(baseRevision !== undefined ? { baseRevision } : {}) },
    );
  },
  caSigningPayload(projectId: string, operationId: string, envelope: unknown) {
    return api.post<{ canonical: string; canonicalSha256: string; signatureFormat: 'scca-pkcs7-base64' }>(
      `/supplier-portal/bid-submissions/${projectId}/operations/${operationId}/signing-payload`,
      { envelope },
    );
  },
  /** dual-v3 补传锚点（阶段2.5 T1）：roles 明文哈希+sealedFields 自版本快照 */
  getReuploadContext(projectId: string) {
    return api.get<any>(`/supplier-portal/bid-submissions/${projectId}/reupload-context`);
  },
  /** dual-v3 补传（阶段2.5 T2）：六闸+CAS 版本推进 */
  reuploadV3(projectId: string, body: { operationId: string; signatureFormat: string; signP7: string; baseRevision: number }) {
    return api.post<any>(`/supplier-portal/bid-submissions/${projectId}/reupload-v3`, body);
  },

  /** 开标解密包（Task9）：v3 返回 kself P7/innerSha256/revision/envelopeDigest */
  getOpeningPackage(projectId: string) {
    return api.get<any>(`/supplier-portal/bid-submissions/${projectId}/opening-package`);
  },
  /** 解密上传（Task9）：明文 multipart + fieldsJson/nonce + P7 证明；onProgress 整数百分比（Task8 补，Task10 消费） */
  caDecryptUpload(projectId: string, fd: FormData, onProgress?: (pct: number) => void): Promise<any> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/supplier-portal/bid-submissions/${projectId}/decrypt-upload`);
      xhr.withCredentials = true;
      xhr.setRequestHeader('X-Portal', 'supplier');
      // 体积=fd 内各 Blob 尺寸求和：>50MB 免 180s 硬超时，改 60s 停滞判活（Task8）
      const bytes = formDataBlobBytes(fd);
      xhr.timeout = xhrTimeoutMs(bytes);
      if (xhr.timeout === 0) attachStallWatchdog(xhr);
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) onProgress(Math.round((ev.loaded / ev.total) * 100));
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try { resolve(JSON.parse(xhr.responseText)); } catch (e) { reject(e); }
        } else {
          try { reject(new Error(JSON.parse(xhr.responseText)?.error ?? `解密上传失败(${xhr.status})`)); }
          catch { reject(new Error(`解密上传失败(${xhr.status})`)); }
        }
      };
      xhr.onerror = () => reject(new Error(stallAbortedXhrs.has(xhr) ? UPLOAD_STALL_MESSAGE : '网络异常，解密上传失败'));
      xhr.onabort = () => reject(new Error(stallAbortedXhrs.has(xhr) ? UPLOAD_STALL_MESSAGE : '上传已取消'));
      xhr.ontimeout = () => reject(new Error(UPLOAD_TIMEOUT_MESSAGE));
      xhr.send(fd);
    });
  },
  /** C_outer 密文暂存（Task5 端点）——multipart，服务端实算 outerSha256；onProgress 供投递页逐文件进度条 */
  caUploadEncryptedOuter(projectId: string, blob: Blob, filename: string, onProgress?: (pct: number) => void): Promise<{ fileAssetId: string; outerSha256: string; outerBytes: number; expiresAt: string }> {
    return new Promise((resolve, reject) => {
      const fd = new FormData();
      fd.append('file', blob, filename);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/supplier-portal/bid-submissions/${projectId}/encrypted-assets`);
      xhr.withCredentials = true;
      xhr.setRequestHeader('X-Portal', 'supplier');
      // >50MB 免 180s 硬超时，改 60s 停滞判活（Task8）——500MB 级密文广域网上传可达
      xhr.timeout = xhrTimeoutMs(blob.size);
      if (xhr.timeout === 0) attachStallWatchdog(xhr);
      if (onProgress) {
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) onProgress(Math.round((ev.loaded / ev.total) * 100));
        };
      }
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try { resolve(JSON.parse(xhr.responseText)); } catch (e) { reject(e); }
        } else {
          try { reject(new Error(JSON.parse(xhr.responseText)?.error ?? `上传失败(${xhr.status})`)); }
          catch { reject(new Error(`上传失败(${xhr.status})`)); }
        }
      };
      xhr.onerror = () => reject(new Error(stallAbortedXhrs.has(xhr) ? UPLOAD_STALL_MESSAGE : '网络异常，密文上传失败'));
      xhr.onabort = () => reject(new Error(stallAbortedXhrs.has(xhr) ? UPLOAD_STALL_MESSAGE : '上传已取消'));
      xhr.ontimeout = () => reject(new Error(UPLOAD_TIMEOUT_MESSAGE));
      xhr.send(fd);
    });
  },

  // Contacts
  listContacts() {
    return api.get<any[]>("/supplier-portal/contacts");
  },
  addContact(data: any) {
    return api.post<any>("/supplier-portal/contacts", data);
  },
  updateContact(contactId: string, data: any) {
    return api.put<any>(`/supplier-portal/contacts/${contactId}`, data);
  },
  deleteContact(contactId: string) {
    return api.delete<any>(`/supplier-portal/contacts/${contactId}`);
  },

  // Qualifications
  listQualifications() {
    return api.get<any[]>("/supplier-portal/qualifications");
  },
  addQualification(data: any) {
    return api.post<any>("/supplier-portal/qualifications", data);
  },
  deleteQualification(qualificationId: string) {
    return api.delete<any>(`/supplier-portal/qualifications/${qualificationId}`);
  },

  // Change requests
  listChangeRecords() {
    return api.get<any[]>("/supplier-portal/change-records");
  },
  createChangeRequest(data: any) {
    return api.post<any>("/supplier-portal/change-requests", data);
  },

  // Evaluations
  listEvaluations() {
    return api.get<any[]>("/supplier-portal/evaluations");
  },
  getEvaluationStats() {
    return api.get<any>("/supplier-portal/evaluation-stats");
  },

  // Bid submissions
  listBidSubmissions(opts?: { includeFinished?: boolean }) {
    // includeFinished=false：排除已归档/流标项目（「我的投标 · 进行中」专用，防与已完成双列）；
    // 默认/异议页不传 = 全阶段（归档后仍可对结果提异议）
    const q = opts?.includeFinished === false ? '?includeFinished=false' : '';
    return api.get<any[]>(`/supplier-portal/bid-submissions${q}`);
  },
  getBidSubmission(projectId: string) {
    return api.get<any>(`/supplier-portal/bid-submissions/${projectId}`);
  },
  saveBidDraft(
    projectId: string,
    data: {
      bidPrice?: string;
      deliveryPeriod?: string;
      qualityCommitment?: string;
      customFields?: Record<string, string>;
      [key: string]: unknown;
    },
  ) {
    return api.post<any>(`/supplier-portal/bid-submissions/${projectId}/draft`, data);
  },
  submitBid(
    projectId: string,
    data: {
      operationId?: string;
      signatureFormat?: string;
      signP7?: string;
      baseRevision?: number;
      openingFieldConfigHash?: string;
      [key: string]: unknown;
    },
  ) {
    return api.post<any>(`/supplier-portal/bid-submissions/${projectId}/submit`, data);
  },
  /** W11-①（A-101）：投标回执 SM2 签名——取待签负载/提交签名 */
  getReceiptPayload(submissionId: string, opts?: ReqOpts) {
    return api.get<{ payload: Record<string, unknown>; canonical: string }>(`/supplier-portal/bid-submissions/${submissionId}/receipt-payload`, opts);
  },
  /** 回执 P7 强签（dual-v3）：operationId+signP7（阶段2 收尾） */
  signReceiptV3(submissionId: string, body: { operationId: string; signatureFormat: string; signP7: string }) {
    return api.post<any>(`/supplier-portal/bid-submissions/${submissionId}/receipt-signature`, body);
  },

  signReceiptSignature(submissionId: string, signature: string) {
    return api.post(`/supplier-portal/bid-submissions/${submissionId}/receipt-signature`, { signature });
  },
  /** W11-①（A-101）：回执重验签——服务端对存档签名负载只读复验，供核验面板显示结论 */
  verifyReceiptSignature(submissionId: string, opts?: ReqOpts) {
    return api.get<{
      signed: boolean;
      verified?: boolean;
      reason?: string;
      algorithm?: string;
      archivedVerifiedAt?: string | null;
    }>(`/supplier-portal/bid-submissions/${submissionId}/receipt-verify`, opts);
  },

  withdrawSubmission(submissionId: string) {
    return api.post<any>(`/supplier-portal/bid-submissions/${submissionId}/withdraw`);
  },

  // 开标确认（供应商侧）
  getOpeningRecord(projectId: string) {
    return api.get<any>(`/supplier-portal/bid-submissions/${projectId}/opening-record`);
  },
  // 唱标记录列表（大厅公开视图：自 OPENING 起向全体投标人公开各家唱标信息）
  // A-113：响应附带项目级 fieldConfig——公开总表与本司对比区按同一 config 渲染动态字段
  // opts：开标大厅页声明 403（不是本项目投标人）、400（OPENING_NOT_STARTED，开标还没开始）是预期内的答复，接口层不弹提示
  getOpeningRecords(projectId: string, opts?: ReqOpts) {
    return api.get<OpeningRecordsResponse>(`/supplier-portal/bid-submissions/${projectId}/opening-records`, opts);
  },
  /** A-114：开标确认待签负载（待确认=首次确认签名；已确认未签名=补签，purpose 由服务端按记录态派生） */
  getOpeningConfirmPayload(projectId: string) {
    return api.get<{ payload: Record<string, unknown>; canonical: string }>(`/supplier-portal/bid-submissions/${projectId}/opening-confirm-payload`);
  },
  // A-114：确认/补签单端点双语义（服务端按记录态自动分辨），body 签名必填
  /** 开标确认（dual-v3 P7 强签）：operationId+signP7 */
  confirmOpeningV3(projectId: string, body: { operationId: string; signatureFormat: string; signP7: string }) {
    return api.post<any>(`/supplier-portal/bid-submissions/${projectId}/opening-confirm`, body);
  },

  confirmOpening(projectId: string, signature: string) {
    return api.post<any>(`/supplier-portal/bid-submissions/${projectId}/opening-confirm`, { signature });
  },
  disputeOpening(projectId: string, reason: string) {
    return api.post<any>(`/supplier-portal/bid-submissions/${projectId}/opening-dispute`, { reason });
  },

  // Password
  changePassword(oldPassword: string, newPassword: string) {
    return api.post<any>("/supplier-portal/change-password", { oldPassword, newPassword }, { silent: true });
  },

  /** 临时供应商申请转为正式（2026-12-10 用户裁定「必须提供完整数据」：入参与正式注册六步同构，提交审批） */
  convertToRegular(data: ConvertToRegularPayload) {
    return api.post<any>("/supplier-portal/convert-request", data, { silent: true });
  },
};

/** 转为正式供应商的入参：与正式注册向导去掉「身份与账号」后的五步同构（:3004 转正页复用同一套向导组装） */
export interface ConvertToRegularPayload {
  /** 载荷版本（CONVERT_PAYLOAD_VERSION）：服务端只对当前版本按完整口径校验 */
  schemaVersion: number;
  enterpriseType: string;
  legalPerson: string;
  legalPersonIdCard: string;
  registeredAddress: string;
  businessScope: string;
  creditCode: string;
  country: string;
  region: string;
  detailedAddress: string;
  industry: string;
  establishedDate: string;
  /** 纯数字（不带单位），服务端入库时拼「万元」 */
  registeredCapital: string;
  companyProfile: string;
  logoUrl?: string;
  legalPersonPhone?: string;
  companyEmail?: string;
  companyWebsite?: string;
  socialInsuranceHeadcount: number;
  tags: string[];
  contacts: { name: string; gender: string; phone: string; idCard: string; email: string; position: string; isPrimary: boolean }[];
  /** 营业执照居首；法定代表人身份证正反面在同一行（主文件 + attachments）；信用材料随行 */
  qualifications: { type: string; name: string; fileUrl: string; attachments?: { name: string; url: string }[]; validFrom?: string; validTo?: string }[];
  bankAccounts: { accountName: string; bankName: string; bankBranch?: string; accountNo: string; isDefault: boolean }[];
  performances: { projectName: string; clientName: string; contractAmount: string; signDate: string; description: string; proofFiles: { name: string; url: string; kind?: string }[] }[];
}


/** 已完成项目行（合作历史：ARCHIVED 归档 / ABORTED 流标） */
export interface CompletedProjectRow {
  projectId: string;
  projectCode: string;
  name: string;
  procurementMethod: string;
  stage: string;
  completedAt: string;
  outcome: "AWARDED" | "PARTICIPATED" | "INVITED" | "ABORTED";
  awardAmount: any;
  awardRoundNo: number | null;
  myBidPrice: number | string | null;
  submittedAt: string | null;
  submitStatus: string;
}

export const completedProjectsApi = {
  list() {
    return api.get<CompletedProjectRow[]>("/supplier-portal/completed-projects");
  },
};

// ── 公司归属管理（多公司归属 2026-10-16；唯一通道=自主申请）──
// 已由 controller HTTP-shaped：不含 supplierId/reviewedById
export interface CompanyLinkView {
  id: string;
  companyId: string;
  companyName: string;
  /** PENDING=加入审批中；LEAVE_PENDING=退库审批中；APPROVED=已在库；REJECTED=加入未通过；
   *  DISABLED=公司停用；WITHDRAWN=已退库（可重新申请加入）。APPROVED 行的 rejectReason 非空 = 退库申请被驳回 */
  status: "PENDING" | "APPROVED" | "REJECTED" | "DISABLED" | "LEAVE_PENDING" | "WITHDRAWN";
  reviewStage: string | null;
  note: string | null;
  rejectReason: string | null;
  isPrimary: boolean;
  appliedAt: string | null;
}

export const supplierCompanyLinksApi = {
  /** 我的归属列表（silent：页面自行提示加载失败） */
  my() {
    return api.get<CompanyLinkView[]>("/supplier-portal/company-links", { silent: true });
  },
  /** 申请加入公司（companyId/companyName 二选一；公司只读解析不建档，不存在 400 COMPANY_NOT_FOUND；silent：错误文案由页面 toast） */
  apply(dto: { companyId?: string; companyName?: string; note?: string }) {
    return api.post<{ id: string }>("/supplier-portal/company-links/apply", dto, { silent: true });
  },
  /** 申请退库（限本人已在库归属；提交后该公司三级审批，期间库内权益暂停；silent：错误文案由弹窗 toast） */
  applyLeave(dto: { companyId: string; note?: string }) {
    return api.post<{ id: string }>("/supplier-portal/company-links/apply-leave", dto, { silent: true });
  },
};
