// apps/api/src/ai-bid-analysis/utils/report-copy.ts
// 分析报告（DOCX）里的几段文字怎么写，抽成纯函数，便于单测；2026-12-02 随「先比对、后评分」与
// 「价格分跟评标办法走」新增：结论三值标签、价格项的计算依据、★条款的「未满足 / 需人工核对」两份清单、排名表的资格列。
import type { AiPriceBasis } from '@water-erp/shared';

/** 审查项结论标签：通过 / 不通过 / 待核对；没有结论（旧结果、有分值的评分项）的不加标签 */
export function passTag(pass: boolean | null | undefined): string {
  if (pass === true) return '【通过】';
  if (pass === false) return '【不通过】';
  if (pass === null) return '【待核对】';
  return '';
}

/** 价格项的计算依据一行（排在「理由」前面）；旧结果没有依据时返回 null、不显示 */
export function priceBasisLine(item: { priceBasis?: AiPriceBasis | null }): string | null {
  const basis = item.priceBasis;
  if (!basis?.label) return null;
  return `计算依据：${basis.label}${basis.source ? `（${basis.source}）` : ''}${basis.note ? `——${basis.note}` : ''}`;
}

const textLines = (list: unknown): string[] =>
  Array.isArray(list)
    ? list.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    : [];

/**
 * ★号实质性条款那几段：未满足、需人工核对分两份清单；两份都没有写「全部响应满足」。
 * 旧结果没有「需人工核对」这份，样子与原来一样；旧结果里模型说「没有全部满足」却一条未满足都没列的，照旧什么都不写。
 */
export function starredParagraphs(
  sr: { allMet?: boolean; unmet?: string[]; pending?: string[] } | null | undefined,
): Array<{ text: string; bold?: boolean }> {
  if (!sr) return [];
  const unmet = textLines(sr.unmet);
  const pending = textLines(sr.pending);
  const paragraphs: Array<{ text: string; bold?: boolean }> = [];
  if (unmet.length > 0) {
    paragraphs.push({ text: `★ 实质性条款未完全响应（${unmet.length} 项未满足）：`, bold: true });
    for (const clause of unmet) paragraphs.push({ text: `  ✗ ${clause}` });
  }
  if (pending.length > 0) {
    paragraphs.push({ text: `★ 实质性条款需人工核对（${pending.length} 项）：`, bold: true });
    for (const clause of pending) paragraphs.push({ text: `  ？ ${clause}` });
  }
  if (paragraphs.length === 0 && sr.allMet !== false) {
    paragraphs.push({ text: '★ 实质性条款：全部响应满足' });
  }
  return paragraphs;
}

/** 报告排名表的列（末尾「资格」是 2026-12-02 加的：不通过的单位排在最后，表里要看得出原因） */
export const RANKING_COLUMNS = ['排名', '投标单位', '总分', '技术分', '商务分', '报价分', '资格'];
/** 各列宽度（百分比，合计 100） */
export const RANKING_WIDTHS = [8, 27, 13, 13, 13, 13, 13];
