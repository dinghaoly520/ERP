// apps/api/src/ai-bid-analysis/utils/price-score.ts
// AI 价格分的口径判定与估算法（纯函数）。2026-12-02：价格分跟项目评标办法走。
// 「有没有配公式、配的是哪种」「实际生效的评标办法」复用 @water-erp/shared 的规则——
// :3007 的「生成规则」用的就是它，不在这里另写一套判断（另写会和官方对不上）。
import {
  PRICE_FORMULA_LABELS,
  deriveEvaluationMethod,
  parseAmountToWan,
  resolvePriceFormulaType,
} from '@water-erp/shared';
import type { PriceFormulaConfig, PriceFormulaType } from '../../bid/price-formula.service';
import type { TenderRequirements } from '../types';

export type PriceScoreBasisKind = 'project_formula' | 'lowest_price_rule' | 'mean_deviation';

export interface ProjectPriceInput {
  priceFormulaConfig: Record<string, unknown> | null;
  evaluationMethod: string | null;
  procurementMethod: string | null;
  /** BidProject.ceilingPrice（元）：库里是 Decimal 对象，调用方先 Number() 再传 */
  ceilingPrice: number | string | null;
}

export interface PriceScoreBasis {
  kind: PriceScoreBasisKind;
  formulaType: PriceFormulaType | null;
  config: PriceFormulaConfig | null;
  label: string;
  source: string;
}

export const LOWEST_PRICE_CONFIG: PriceFormulaConfig = { formulaType: 'lowest_price' };

const SOURCE_PROJECT_FORMULA = '项目配置的价格公式';
const SOURCE_PROJECT_METHOD = '项目的评标办法';
const SOURCE_TENDER_TEXT = '采购文件载明的评标办法';
const SOURCE_ESTIMATE = '项目未配置价格公式，采购文件也未载明最低价办法，仅供参考';
const LOWEST_PRICE_LABEL = PRICE_FORMULA_LABELS.lowest_price;
const LOWEST_PRICE_METHODS = new Set(['lowest_price', 'qualified_lowest_price']);
/** 采购文件文字里的最低价类：「最低价中标」「经评审最低价法」，也认法定全称「经评审的最低投标价法」 */
const LOWEST_PRICE_RE = /最低(?:的)?(?:投标)?价/;

const byLowestPriceRule = (source: string): PriceScoreBasis => ({
  kind: 'lowest_price_rule',
  formulaType: 'lowest_price',
  config: LOWEST_PRICE_CONFIG,
  label: LOWEST_PRICE_LABEL,
  source,
});

/**
 * 价格分按什么口径算（按顺序判，命中即止）：
 * 1. 项目配置了价格公式 → 官方引擎按该公式算；基准价偏离法、比例法需要最高限价而项目没设 → 改按最低评标价法估算
 * 2. 项目的评标办法是最低价类 → 最低评标价法
 * 3. 评标办法明确是综合评估法且没配公式 → 不看采购文件的文字（人工选定的办法），维持估算
 * 4. 其余 → 采购文件提取结果写的是最低价类就按最低评标价法
 * 5. 否则 → 报价偏离平均价的估算
 */
export function resolvePriceScoreBasis(
  project: ProjectPriceInput,
  requirements: TenderRequirements | null | undefined,
): PriceScoreBasis {
  const formulaType = resolvePriceFormulaType(project.priceFormulaConfig);
  if (formulaType !== 'manual') {
    const label = PRICE_FORMULA_LABELS[formulaType];
    const ceilingWan = parseAmountToWan(project.ceilingPrice);
    const needsCeiling = formulaType === 'benchmark_deviation' || formulaType === 'ratio';
    if (needsCeiling && !(ceilingWan != null && ceilingWan > 0)) {
      return {
        kind: 'project_formula',
        formulaType: 'lowest_price',
        config: LOWEST_PRICE_CONFIG,
        label: LOWEST_PRICE_LABEL,
        source: `项目配置的是${label}，但项目未设置最高限价，暂按最低评标价法估算`,
      };
    }
    const config = { ...(project.priceFormulaConfig as Record<string, unknown>), formulaType } as PriceFormulaConfig;
    return { kind: 'project_formula', formulaType, config, label, source: SOURCE_PROJECT_FORMULA };
  }

  const method = deriveEvaluationMethod(project.evaluationMethod, project.procurementMethod);
  if (LOWEST_PRICE_METHODS.has(method)) return byLowestPriceRule(SOURCE_PROJECT_METHOD);

  if (method !== 'comprehensive') {
    const tenderMethod = requirements?.priceEvaluationMethod ?? '';
    const priceMethod = requirements?.scoringRules?.priceMethod ?? '';
    if (LOWEST_PRICE_RE.test(tenderMethod) || LOWEST_PRICE_RE.test(priceMethod)) {
      return byLowestPriceRule(SOURCE_TENDER_TEXT);
    }
  }

  return {
    kind: 'mean_deviation',
    formulaType: null,
    config: null,
    label: '报价偏离平均价估算',
    source: SOURCE_ESTIMATE,
  };
}

export function isLowestPriceBasis(basis: PriceScoreBasis): boolean {
  return basis.formulaType === 'lowest_price';
}

/**
 * 估算法（2026-12-02 之前 AI 价格分只有这一种）：基准价 = 各家报价平均值，等于基准价满分，
 * 每偏离 1% 扣 2 分比例。算式与文字与原来逐字相同。
 * 报价缺失、没有基准价或基准价为 0 → null（调用方给「数据不足」）；满分 ≤ 0 不特殊处理。
 */
export function meanDeviationPriceScore(
  price: number | null,
  allPrices: readonly number[],
  maxScore: number,
): { score: number; reason: string; evidence: string } | null {
  if (price == null || allPrices.length === 0) return null;
  const benchmark = allPrices.reduce((a, b) => a + b, 0) / allPrices.length;
  if (!(benchmark > 0)) return null;
  const deviation = (price - benchmark) / benchmark; // 偏离率
  // 偏离 ±0% 满分，偏离越大扣分（每 1% 扣 2 分比例，封顶 maxScore）
  const ratio = Math.max(0, 1 - Math.abs(deviation) * 2);
  const score = Math.round(maxScore * ratio * 10) / 10;
  return {
    score,
    reason: `报价 ${price}，基准价 ${benchmark.toFixed(2)}，偏离 ${(deviation * 100).toFixed(1)}%`,
    evidence: '公式计算（基准价法）',
  };
}

/**
 * 把价格分合计按各项满分分摊到各价格项（保留一位小数），分摊后各项之和与合计逐分相等：
 * 先各取一位小数向下保留，剩下的每 0.1 分依次补给小数部分最大的项（并列给靠前的）。
 * 满分不是正数的项得 0；合计超过满分之和的按满分之和分摊。
 * 官方只算一个合计（满分用各价格项满分之和）；多个价格项时各项分别算再相加，会因四舍五入与官方差 0.1 分。
 */
export function allocatePriceTotal(total: number, maxScores: readonly number[]): number[] {
  const usable = maxScores.map((m) => (typeof m === 'number' && Number.isFinite(m) && m > 0 ? m : 0));
  const maxTotal = usable.reduce((a, b) => a + b, 0);
  if (!(maxTotal > 0)) return usable.map(() => 0);
  const capped = typeof total === 'number' && Number.isFinite(total) && total > 0 ? Math.min(total, maxTotal) : 0;
  const tenths = usable.map((m) => ((capped * m * 10) / maxTotal)); // 以 0.1 分计
  const floored = tenths.map((t) => Math.floor(t + 1e-9));
  let leftover = Math.round(capped * 10) - floored.reduce((a, b) => a + b, 0);
  const byRemainder = tenths
    .map((t, i) => ({ i, remainder: t - Math.floor(t + 1e-9) }))
    .sort((a, b) => b.remainder - a.remainder || a.i - b.i);
  for (let k = 0; k < byRemainder.length && leftover > 0; k++) {
    floored[byRemainder[k].i] += 1;
    leftover -= 1;
  }
  return floored.map((t) => t / 10);
}

export interface SupplierEligibility {
  decryptStatus?: string | null;
  submitStatus?: string | null;
  confirmStatus?: string | null;
  /** 废标标记 'valid' | 'invalid'：被标记废标的单位不算可评（2026-12-02 用户裁定，推翻此前「判废的单位照常进基准」） */
  bidValidity?: string | null;
}

/**
 * 可评供应商：解密成功、未撤回、开标已确认、没有被标记废标——与 :3007 官方预览
 * （bid.service.ts#getLiveOfficialScores）、官方结果生成（bid-evaluation-results.service.ts）的可评范围是同一组条件，
 * 价格基准照它来才对得上。
 * 废标标记只认投标单位上的那一个（评标委员会表决不通过票过半、主持人手工标记、异议裁决、生成评标结果时落下的）；
 * AI 自己判的「资格审查不通过」不影响可评——资格与价格各管各的（用户裁定）。
 */
export function isPriceEligibleSupplier(s: SupplierEligibility): boolean {
  return (
    s.decryptStatus === 'SUCCESS' &&
    s.submitStatus !== '已撤回' &&
    s.confirmStatus === 'CONFIRMED' &&
    s.bidValidity !== 'invalid'
  );
}

/** 报价从哪里来：opening_record=只认开标记录；key_info=可评单位的开标记录一家都认不出，整体退回关键信息里的报价 */
export type PriceSource = 'opening_record' | 'key_info';

/**
 * 只认开标记录时，这一家认不出报价：价格项的理由与依据都写这一句
 * （用户 2026-12-02 裁定：不计价格分，不拿关键信息里的报价顶替）
 */
export const PRICE_NOT_COUNTED_REASON = '开标记录里没有这家可识别的报价，未计价格分';

/** 价格项是不是「未计」（理由是上面那一句）。判断只走这里，别去比依据里的文字 */
export const isPriceNotCounted = (item: { reason?: unknown } | null | undefined): boolean =>
  item?.reason === PRICE_NOT_COUNTED_REASON;
