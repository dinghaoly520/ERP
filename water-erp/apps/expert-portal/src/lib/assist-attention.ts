// apps/expert-portal/src/lib/assist-attention.ts
// 辅助评标面板里「识别说明」的取数判断（2026-12-04 难页识别第三层，抽成纯函数便于单测）。
// 只取类型，不从 shared 引运行时的东西。
import type { OcrAttentionDoc, OcrAttentionSummary } from '@water-erp/shared';

/**
 * 跨供应商对比层要列的文档：除采购文件与当前投标单位以外的（这两样单供应商那一块已经列过，
 * 同一页不重复列）。没有要核对的页的文档、或别家都没有 → 空数组，界面不占位。
 */
export function otherSuppliersAttention(
  summary: OcrAttentionSummary | null | undefined,
  activeSupplier: string,
): OcrAttentionDoc[] {
  return (summary?.documents ?? []).filter(
    (doc) => !!doc.supplierId && doc.supplierId !== activeSupplier && doc.pages.length > 0,
  );
}
