/**
 * 资格条件条款的发布闸与发布载荷（2026-12-11 资格条款流）——纯函数，公告发布向导与条款面板共用。
 *
 * 适用范围（用户裁定 2）：仅项目管理里首发的采购公告。流标再采后新一轮的首发照常适用；
 * 变更／补遗公告、信息发布中心直发的公告不携带条款，也就不过这道闸。
 */

/** 携带资格条件条款的公告类目——向导里的「采购文件公告」 */
export const QUALIFICATION_CLAUSE_CATEGORY = 'procurement_document';

export interface QualificationClauseRow {
  content: string;
  origin: 'ai' | 'manual';
  isEdited: boolean;
  /** AI 条被改写前的原文，首次改写时记下 */
  aiOriginalContent?: string;
  sourceExcerpt?: string;
  sourcePage?: number | null;
  /** 提取时的原文核对结果（false＝没在采购文件原文里核对到这一条）。只给面板标提示用，不入发布载荷 */
  verified?: boolean;
}

/** 一份提取结果连同经办改过后的样子；草稿存在向导里，预览步与发布配置步之间来回不丢 */
export interface QualificationClauseDraft {
  /** 提取所用的正式盖章版附件；与 03 步当前指针不一致即过期 */
  sourceAttachmentId: string | null;
  sourceFileName: string | null;
  rows: QualificationClauseRow[];
  provenance: Record<string, unknown> | null;
}

/** 发布载荷里的条款——只带接口认的字段（announcement 的创建参数同一形状） */
export interface QualificationClausePayloadRow {
  content: string;
  origin: 'ai' | 'manual';
  isEdited: boolean;
  aiOriginalContent?: string;
  sourceExcerpt?: string;
  sourcePage?: number;
}

export interface QualificationClausePayload {
  qualificationClauses: QualificationClausePayloadRow[];
  qualificationClauseProvenance?: Record<string, unknown>;
}

/** 草稿是否过期：03 步的正式盖章版被重新标记（或标记被取消），确认针对的已不是当前那一份文件 */
export function isClauseDraftStale(draft: QualificationClauseDraft | null, sourceAttachmentId: string | null): boolean {
  return draft !== null && draft.sourceAttachmentId !== sourceAttachmentId;
}

/**
 * 发布闸（用户裁定 1，2026-12-14 补充裁定）：
 * - 已标记正式盖章版且正在提取中（extracting=true）→ 禁用发布，直到提取结束（超限或失败转终态后放行）；
 * - 未标记正式盖章版、未识别到资格条件、提取失败——这三种终态没有草稿或没有条款，都不拦发布；
 * - 已提取出条款 → 须勾选确认后才放行。
 * sourceAttachmentId（03 步当前的正式盖章版）传了就一并判过期，两种情形口径不同：
 * - 换成了另一份文件：确认针对的是旧文件，作废，拦到重新提取为止；
 * - 标记被取消（null）：与从未标记同样不拦发布，手上的草稿也不作数。
 * 不传只看勾选。
 */
export function publishBlockedByClauses(
  category: string | null | undefined,
  draft: QualificationClauseDraft | null,
  confirmed: boolean,
  sourceAttachmentId?: string | null,
  extracting = false,
): boolean {
  if (category !== QUALIFICATION_CLAUSE_CATEGORY) return false;
  if (sourceAttachmentId === null) return false;
  if (extracting && Boolean(sourceAttachmentId)) return true;
  if (!draft || draft.rows.length === 0) return false;
  if (sourceAttachmentId !== undefined && isClauseDraftStale(draft, sourceAttachmentId)) return true;
  return !confirmed;
}

/**
 * 发布载荷：仅采购公告且还有条款时生成；面板自己的标记与源文件信息不带，空的可选字段省略。
 * sourceAttachmentId 传 null（正式盖章版的标记已取消）时这份草稿不作数；换文件（指针变化）由发布按钮禁用兜底，这里不重复判过期。
 */
export function buildQualificationClausesPayload(
  category: string | null | undefined,
  draft: QualificationClauseDraft | null,
  sourceAttachmentId?: string | null,
): QualificationClausePayload | undefined {
  if (category !== QUALIFICATION_CLAUSE_CATEGORY || !draft || draft.rows.length === 0) return undefined;
  if (sourceAttachmentId === null) return undefined;
  return {
    qualificationClauses: draft.rows.map((r) => ({
      content: r.content,
      origin: r.origin,
      isEdited: r.isEdited,
      ...(r.aiOriginalContent ? { aiOriginalContent: r.aiOriginalContent } : {}),
      ...(r.sourceExcerpt ? { sourceExcerpt: r.sourceExcerpt } : {}),
      ...(r.sourcePage != null ? { sourcePage: r.sourcePage } : {}),
    })),
    ...(draft.provenance ? { qualificationClauseProvenance: draft.provenance } : {}),
  };
}

/** 返回第一条空白条款的序号（从 1 起）；不携带条款或全非空返回 null（与发布载荷同一适用口径） */
export function findBlankClauseNumber(
  category: string | null | undefined,
  draft: QualificationClauseDraft | null,
  sourceAttachmentId?: string | null,
): number | null {
  if (category !== QUALIFICATION_CLAUSE_CATEGORY || !draft || draft.rows.length === 0) return null;
  if (sourceAttachmentId === null) return null;
  const idx = draft.rows.findIndex((r) => !r.content.trim());
  return idx >= 0 ? idx + 1 : null;
}

/** 改写一条条款的正文。AI 条首次改写时记下原文并标「已编辑」，改回原样就不算编辑；手工新增的条本来就不是抄录来的，不标 */
export function withClauseRowContent(row: QualificationClauseRow, content: string): QualificationClauseRow {
  if (row.origin !== 'ai') return { ...row, content };
  const aiOriginalContent = row.aiOriginalContent ?? row.content;
  return { ...row, content, aiOriginalContent, isEdited: content !== aiOriginalContent };
}
