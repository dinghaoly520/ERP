// apps/expert-portal/src/lib/assist-price-text.ts
// 辅助评标评分明细里一条评分项的三行字（计算依据、理由、证据）。
// 哪些是模型写的、哪种口径下隐不隐（配了公式、没配公式的最低价类办法），规则只有共享包的 priceItemText 一份
// （2026-12-02 用户裁定、2026-12-03 用户同意扩到最低价类办法）——报告文档与专家门户同口径；这里只加行首的标题。
import { PRICE_ANALYSIS_LABEL, priceItemText, type PriceItemTextInput } from '@water-erp/shared';

export interface AssistItemLines {
  /** 「计算依据：…」；不是价格项、或旧结果没有依据时为 null */
  basis: string | null;
  /** 理由那一行：模型写的价格分析带「报价分析（仅供参考）：」前缀；没有理由、或模型写的按规则不出时为 null */
  reason: string | null;
  /** 证据那一行：程序写的带「证据：」前缀；没有证据、或模型写的按规则不出时为 null */
  evidence: string | null;
}

export function assistItemLines(item: PriceItemTextInput): AssistItemLines {
  const text = priceItemText(item);
  return {
    basis: text.basisLine,
    reason: text.reason
      ? `${text.reason.kind === 'analysis' ? `${PRICE_ANALYSIS_LABEL}：` : ''}${text.reason.text}`
      : null,
    evidence: text.evidence ? `${text.evidence.caption ? '证据：' : ''}${text.evidence.text}` : null,
  };
}
