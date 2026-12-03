// packages/shared/src/ai-price-item-text.ts
// AI 辅助评标「价格评分项」下面的字怎么出：报告文档（接口）与专家门户共用这一份，规则只写一处（2026-12-02 用户裁定）。
// 价格分是程序按评标办法算的，模型对报价另写的那段话和算出来的分数没有对应关系——
// 分数是程序按评标办法算的口径——配了价格公式（依据是项目配置的公式），以及没配公式的最低价类办法
// （依据是项目的评标办法或采购文件载明的评标办法，2026-12-03 用户同意）——都不显示模型写的那几行；
// 只有「报价偏离平均价估算」和没有依据的旧结果照常显示，但标明「报价分析（仅供参考）」。
// 程序写的理由与计算依据（按什么算的、有效报价几家、未计价格分）不受影响。

/** 模型写的价格分析照常显示时，理由那一行的标题 */
export const PRICE_ANALYSIS_LABEL = '报价分析（仅供参考）';

export interface PriceItemTextInput {
  reason?: string | null;
  evidence?: string | null;
  priceBasis?: { kind?: string | null; label?: string | null; source?: string | null; note?: string | null } | null;
  /** 模型写的结构化报价分析（模型没写正文时可能只有偏离度等字段） */
  priceAnalysis?: { analysis?: string | null; [key: string]: unknown } | null;
}

export interface PriceItemText {
  /** 「计算依据：…」那一行；不是价格项、或旧结果没有依据名称时为 null */
  basisLine: string | null;
  /**
   * 理由那一行。kind='reason'：程序写的，标题是「理由」；
   * kind='analysis'：模型写的，标题换成「报价分析（仅供参考）」。没有理由、或模型写的被隐藏时为 null
   */
  reason: { kind: 'reason' | 'analysis'; text: string } | null;
  /**
   * 证据那一行。caption=false 不带标题：理由是模型写的分析正文，这一行模型写的证据接着它读；
   * caption=true 带「证据」标题：证据是程序写的，或理由是程序写的。没有证据、或模型写的被隐藏时为 null
   */
  evidence: { caption: boolean; text: string } | null;
  /** 报价策略 / 偏离度 / 价格风险那一段（模型写的结构化报价分析）显示与否 */
  showModelAnalysis: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const nonBlank = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/**
 * 取一个评分项下面几行字的出法。传价格评分项（带 priceBasis / priceAnalysis）；传普通评分项时与原来一样
 * （没有计算依据，理由是「理由」，证据带「证据」标题）。
 */
export function priceItemText(item: PriceItemTextInput): PriceItemText {
  const basis: Record<string, unknown> | null = isRecord(item.priceBasis) ? item.priceBasis : null;
  const label = basis?.label;
  const source = basis?.source;
  const note = basis?.note;
  const basisLine = nonBlank(label)
    ? `计算依据：${label}${source ? `（${source}）` : ''}${note ? `——${note}` : ''}`
    : null;

  // 模型对报价写过分析：分析进程把它的结构化结果挂在 priceAnalysis 上，证据那一行也是照它拼的
  const analysis: Record<string, unknown> | null = isRecord(item.priceAnalysis) ? item.priceAnalysis : null;
  const modelAnalysis = analysis !== null;
  const reasonText = nonBlank(item.reason) ? item.reason : '';
  const reasonIsModel = modelAnalysis && reasonText !== '' && analysis.analysis === item.reason;
  // 分数是程序按评标办法算的两种口径：配了公式（依据是项目配置的价格公式）、没配公式的最低价类办法。
  // 估算口径（报价偏离平均价）不在此列——那种分数本来就是估的，模型写的报价分析照常显示、标明仅供参考
  const hideModelText = modelAnalysis && (basis?.kind === 'project_formula' || basis?.kind === 'lowest_price_rule');

  const reason = reasonIsModel
    ? hideModelText
      ? null
      : { kind: 'analysis' as const, text: reasonText }
    : reasonText !== ''
      ? { kind: 'reason' as const, text: reasonText }
      : null;

  // 证据不带「证据」标题，只发生在理由本身就是模型分析正文的时候（它接着那段标明过的分析读）。
  // 理由是程序写的而证据是模型写的（模型没写正文、存量结果里的报价一致性冲突项）：照旧带标题，与改造前一样
  const evidence =
    !nonBlank(item.evidence) || hideModelText
      ? null
      : { caption: !reasonIsModel, text: item.evidence };

  return { basisLine, reason, evidence, showModelAnalysis: modelAnalysis && !hideModelText };
}
