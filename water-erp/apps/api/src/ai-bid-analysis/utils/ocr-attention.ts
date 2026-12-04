// apps/api/src/ai-bid-analysis/utils/ocr-attention.ts
// 难页识别第三层（2026-12-04）：逐页来源标记的存储归一、中文出字与对外摘要装配。
// 页面与报告的文案全部从这一处出，不出现内部代号（local_multipass / strips_red / trim）。
import type { TenderPage } from '../types';

export const ATTENTION_GUIDE = '请对照原件核对';

export const DOC_LABELS = {
  tender: '采购文件',
  technical: '技术标',
  business: '商务标',
} as const;

export interface AttentionPageMark {
  page: number;
  remediation?: string;
}

export interface AttentionPageView {
  page: number;
  note: string;
}

export interface OcrAttentionDoc {
  /** 文档名称：采购文件 / 技术标 / 商务标 */
  label: string;
  /** 仅标书文档有；采购文件无 */
  supplierId?: string;
  /** 仅标书文档有；采购文件无 */
  supplierName?: string;
  pages: AttentionPageView[];
}

export interface OcrAttentionSummary {
  guide: string;
  documents: OcrAttentionDoc[];
}

export interface BidderOcrMarks {
  technical: AttentionPageMark[];
  business: AttentionPageMark[];
}

const REMEDIATION_NOTES: Record<string, string> = {
  local_multipass: '本机识别，可能不完整',
  trim: '只识别出一部分',
  strips_red: '识别时去掉了红章，红章处的文字没有识别',
};

const FALLBACK_ATTENTION_NOTE = '识别可能不完整';

export function attentionPageNote(remediation?: string): string {
  if (remediation && REMEDIATION_NOTES[remediation]) {
    return REMEDIATION_NOTES[remediation];
  }
  return FALLBACK_ATTENTION_NOTE;
}

export function collectAttentionPages(pages: unknown): AttentionPageMark[] {
  if (!Array.isArray(pages)) return [];
  const out: AttentionPageMark[] = [];
  for (const raw of pages) {
    if (!raw || typeof raw !== 'object') continue;
    const p = raw as Partial<TenderPage>;
    if (p.attention !== true || typeof p.page !== 'number' || !Number.isFinite(p.page)) {
      continue;
    }
    out.push({
      page: p.page,
      ...(typeof p.remediation === 'string' && p.remediation.length > 0
        ? { remediation: p.remediation }
        : {}),
    });
  }
  out.sort((a, b) => a.page - b.page);
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function sanitizeMarks(raw: unknown): AttentionPageMark[] {
  if (!Array.isArray(raw)) return [];
  const out: AttentionPageMark[] = [];
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.page !== 'number' || !Number.isFinite(item.page)) {
      continue;
    }
    out.push({
      page: item.page,
      ...(typeof item.remediation === 'string' && item.remediation.length > 0
        ? { remediation: item.remediation }
        : {}),
    });
  }
  out.sort((a, b) => a.page - b.page);
  return out;
}

/**
 * 将单家投标人的标记合并进 aiProvenance.ocr.bidders[bidderResultId]（纯函数）。
 * 保留 aiProvenance 上原有的所有其它键（model/modelVersion/ranAt/promptVersions 及其他投标人）。
 */
export function mergeBidderOcrProvenance(
  existingProvenance: unknown,
  bidderResultId: string,
  marks: BidderOcrMarks,
): Record<string, unknown> {
  const base = isPlainObject(existingProvenance) ? { ...existingProvenance } : {};
  const ocr = isPlainObject(base.ocr) ? { ...base.ocr } : {};
  const bidders = isPlainObject(ocr.bidders) ? { ...ocr.bidders } : {};
  bidders[bidderResultId] = {
    technical: sanitizeMarks(marks.technical),
    business: sanitizeMarks(marks.business),
  };
  ocr.bidders = bidders;
  base.ocr = ocr;
  return base;
}

export function readBidderOcrProvenance(
  provenance: unknown,
  bidderResultId: string,
): BidderOcrMarks | null {
  if (!isPlainObject(provenance)) return null;
  const ocr = provenance.ocr;
  if (!isPlainObject(ocr)) return null;
  const bidders = ocr.bidders;
  if (!isPlainObject(bidders)) return null;
  const entry = bidders[bidderResultId];
  if (!isPlainObject(entry)) return null;
  return {
    technical: sanitizeMarks(entry.technical),
    business: sanitizeMarks(entry.business),
  };
}

function toPageViews(marks: AttentionPageMark[]): AttentionPageView[] {
  return marks.map((m) => ({
    page: m.page,
    note: attentionPageNote(m.remediation),
  }));
}

export function buildOcrAttention(params: {
  tenderPages?: unknown;
  aiProvenance?: unknown;
  bidders?: Array<{
    bidderResultId: string;
    supplierId?: string;
    supplierName: string;
  }>;
}): OcrAttentionSummary | null {
  const documents: OcrAttentionDoc[] = [];

  const tenderMarks = collectAttentionPages(params.tenderPages);
  if (tenderMarks.length > 0) {
    documents.push({
      label: DOC_LABELS.tender,
      pages: toPageViews(tenderMarks),
    });
  }

  for (const b of params.bidders ?? []) {
    const marks = readBidderOcrProvenance(params.aiProvenance, b.bidderResultId);
    if (!marks) continue;
    if (marks.technical.length > 0) {
      documents.push({
        label: DOC_LABELS.technical,
        ...(b.supplierId ? { supplierId: b.supplierId } : {}),
        supplierName: b.supplierName,
        pages: toPageViews(marks.technical),
      });
    }
    if (marks.business.length > 0) {
      documents.push({
        label: DOC_LABELS.business,
        ...(b.supplierId ? { supplierId: b.supplierId } : {}),
        supplierName: b.supplierName,
        pages: toPageViews(marks.business),
      });
    }
  }

  if (documents.length === 0) return null;
  return { guide: ATTENTION_GUIDE, documents };
}
