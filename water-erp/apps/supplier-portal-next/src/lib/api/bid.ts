import { api, qs } from "../api";

/** A-143：寻址本司的评标澄清（列表为剥离签名 payload 后的摘要行） */
export interface SupplierBidClarification {
  id: string;
  projectId: string;
  type: string;
  question: string;
  issuer: string;
  supplierName: string;
  status: string;
  reply: string | null;
  replyChannel: string | null;
  replySignature: { algorithm?: string; certSn?: string; verifiedAt?: string } | null;
  replyAttachmentIds: { fileAssetId: string; name: string; sha256: string }[] | null;
  replyByName: string | null;
  replyOfflineReason?: string | null;
  aiSummary: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 意向的派生状态（服务端单一事实源）：能否确认 / 能否取消 / 取消截止时刻（开标时间 − 24 小时，2026-12-11；未排开标为 null） */
export interface BidIntentState {
  intentConfirmable: boolean;
  intentCancellable: boolean;
  intentCancelDeadline: string | null;
}

/** 资格条件条款（2026-12-11 资格条款流）：公告发布前确认的条款稿，按序；条款编号由服务端分配 */
export interface QualificationClauseItem {
  id: string;
  content: string;
  orderIndex: number;
}

export type QualificationClauseStatus = "符合" | "不符合" | "待核实";

/** 条款 AI 检验的答复：结论只是提示，不阻断拟参与。模型不可用、超时等情形回 degraded（仍是 200），不带结论 */
export interface QualificationClauseCheckResult {
  degraded: boolean;
  reason?: string;
  results?: Array<{ clauseId: string; status: QualificationClauseStatus; note?: string }>;
}

/** 确认参与意向带回的一条勾选记录；aiStatus 是客户端回传的检验结论，只作留痕 */
export interface ClauseAckInput {
  clauseId: string;
  checked: boolean;
  aiStatus?: string;
}

export const bidApi = {
  // 投标机会列表（供应商端，仅公开字段）
  listProjects(params?: { page?: number; pageSize?: number; search?: string; scope?: string }) {
    return api.get<any>(`/supplier-portal/bid-projects${qs(params)}`);
  },
  getProject(id: string) {
    return api.get<any>(`/supplier-portal/bid-projects/${id}`);
  },
  // AI 融合概览（采购内容 + 通知 + 两个时间）
  getProjectOverview(id: string) {
    return api.get<any>(`/supplier-portal/bid-projects/${id}/overview`);
  },
  // 招标文件（通过项目 → 公告 relatedProjectCode 关联）
  // 下载截止、临时供应商过期等情形回 400（没有关联公告或文件时回空值）；调用方自己显示原因时传
  // { silent: true }，不叠全局提示
  getProjectBidDocument(projectId: string, opts?: { silent?: boolean }) {
    return api.get<any>(`/supplier-portal/bid-projects/${projectId}/bid-document`, opts);
  },
  // 已完结项目的我的结果（2026-10-23：详情页结果卡——outcome/金额/轮次；进行中 outcome=null）
  getMyOutcome(projectId: string) {
    return api.get<any>(`/supplier-portal/bid-projects/${projectId}/my-outcome`);
  },
  /** 确认参与意向（2026-11-12）：公开项目投递前置；幂等。开标前 24 小时前可取消（2026-12-11），返回里带取消窗口。
   *  公告带资格条件条款时须带逐条勾选，由后端校验（2026-12-11）；不带条款的调用，请求与原来一样不带请求体 */
  confirmIntent: (projectId: string, clauseAcks?: ClauseAckInput[]) =>
    clauseAcks?.length
      ? api.post<BidIntentState & { confirmed: true; confirmedAt: string }>(`/supplier-portal/bid-projects/${projectId}/confirm-intent`, { clauseAcks })
      : api.post<BidIntentState & { confirmed: true; confirmedAt: string }>(`/supplier-portal/bid-projects/${projectId}/confirm-intent`),
  /** 取消参与意向（2026-12-11）：开标前 24 小时前、项目仍未开标、未投递标书；返回取消后的状态（能否重新确认） */
  cancelIntent: (projectId: string) =>
    api.post<BidIntentState & { cancelled: true }>(`/supplier-portal/bid-projects/${projectId}/cancel-intent`),
  /** 资格条件条款（2026-12-11 资格条款流）：拟参与逐条确认的来源，取公告确认稿。clauses 为空 = 公告没带条款，
   *  拟参与照旧一步确认。接口没有这一项时（门户先于接口上线，404 / 405）调用方传 silentStatuses，按没带条款走 */
  getQualificationClauses: (projectId: string, opts?: { silentStatuses?: number[] }) =>
    api.get<{ announcementId: string | null; clauses: QualificationClauseItem[] }>(`/supplier-portal/bid-projects/${projectId}/qualification-clauses`, opts),
  /** 条款 AI 检验（同步调用模型，几秒级）。失败一律降级：模型不可用回 degraded；超时、超频、服务端出错照常抛——
   *  调用方传 { silent: true }，两种情形都按「自行逐条核对」处理，不走全局提示 */
  checkQualificationClauses: (projectId: string, opts?: { silent?: boolean }) =>
    api.post<QualificationClauseCheckResult>(`/supplier-portal/bid-projects/${projectId}/qualification-clauses/check`, {}, opts),
  // 谈判采购文件（受邀项目，获取窗口内可下载）
  getNegotiationFiles(projectId: string) {
    return api.get<any>(`/supplier-portal/bid-projects/${projectId}/negotiation-files`);
  },
  // 澄清说明文案（只读，由采购管理端编辑发布）
  getClarificationNotice() {
    return api.get<any>("/system-config/clarification-notice");
  },
  // 异议联系方式（2026-09-11 互通，只读，与澄清说明同源）
  getObjectionContact() {
    return api.get<any>("/system-config/objection-contact");
  },
  // P2c: 多轮报价
  getMyBidSupplier(projectId: string) {
    return api.get<any>(`/supplier-portal/projects/${projectId}/my-bid-supplier`);
  },
  listRounds(projectId: string) {
    return api.get<any[]>(`/supplier-portal/projects/${projectId}/rounds`);
  },
  getMyQuotes(projectId: string) {
    return api.get<any[]>(`/supplier-portal/projects/${projectId}/my-quotes`);
  },
  submitQuote(projectId: string, roundId: string, data: { bidSupplierId: string; quotePrice: number }, opts?: { silent?: boolean }) {
    // B4-1：silent 透传——调用方按业务码分流提示（ALREADY_QUOTED 专用话术），避免与全局拦截器双弹
    return api.post<any>(`/supplier-portal/projects/${projectId}/rounds/${roundId}/quote`, data, opts);
  },
  getRoundQuotes(projectId: string, roundId: string) {
    return api.get<any[]>(`/supplier-portal/projects/${projectId}/rounds/${roundId}/quotes`);
  },

  /* ── W1 招标文件澄清与修改（CTS A-80~A-86，B-011/012）── */

  listTenderClarifications(projectId: string) {
    return api.get<{
      questions: Array<{ id: string; supplierName: string; question: string; answer: string | null; status: string; createdAt: string }>;
      docs: Array<{ id: string; version: number; title: string; content: string; receipt: { receiptedAt: string } | null }>;
    }>(`/supplier-portal/projects/${projectId}/clarifications`);
  },

  askTenderClarification(projectId: string, question: string) {
    return api.post(`/supplier-portal/projects/${projectId}/clarifications`, { question });
  },

  downloadTenderClarificationDoc(projectId: string, docId: string) {
    return api.post<{ id: string; version: number; title: string; content: string; fileUrl: string | null }>(
      `/supplier-portal/projects/${projectId}/clarification-docs/${docId}/download`,
    );
  },

  /* ── A-143：评标澄清在线答复（编辑+附件+U盾 SM2 电子签名提交）── */

  /** 寻址本司的评标澄清列表（仅本人可见；EVALUATING 可答，ARCHIVED 只读） */
  listMyBidClarifications(projectId: string) {
    return api.get<SupplierBidClarification[]>(`/supplier-portal/projects/${projectId}/bid-clarifications`);
  },

  /** 取待签 canonical 串（无状态、不落库）——前端 U盾直接对此串签名 */
  getClarificationReplyPayload(
    projectId: string,
    cid: string,
    body: { reply: string; attachmentIds: string[]; certSn?: string },
  ) {
    return api.post<{ payload: string }>(
      `/supplier-portal/projects/${projectId}/bid-clarifications/${cid}/reply-payload`,
      body,
    );
  },

  /** 提交答复（mock U盾签名轨已下线，certSn/signature 可选；dual-v3 走 operationId+signP7 盾签，已恢复） */
  submitClarificationReply(
    projectId: string,
    cid: string,
    body: { reply: string; attachmentIds: string[]; certSn?: string; signature?: string;
            // dual-v3 P7（阶段2 收尾）
            operationId?: string; signatureFormat?: string; signP7?: string },
  ) {
    return api.post<SupplierBidClarification>(
      `/supplier-portal/projects/${projectId}/bid-clarifications/${cid}/reply`,
      body,
    );
  },
};
