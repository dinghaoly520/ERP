// apps/api/src/ai-bid-analysis/services/bid-price-score.service.ts
// AI 价格分的读数与计算（2026-12-02）：首轮评分与收尾重算共用同一份口径。
// 报价取开标记录：只要有一家可评单位认得出开标报价，基准就只认开标记录，认不出的那家不计价格分；
// 可评单位的开标记录一家都认不出，才整体退回关键信息里的报价。
// 范围与 :3007 官方预览的可评供应商一致（被标记废标的不进基准）；算法用项目配置的价格公式（与官方是同一个引擎），
// 项目没配公式时才用估算。
// 金额读取端铁律：开标记录的报价只经 resolveOpeningAmountUnitMap + parseAmountToYuan 换算，不裸读裸算。
import { Injectable, Logger } from '@nestjs/common';
import { parseAmountToWan, parseAmountToYuan, type AiPriceBasis } from '@water-erp/shared';
import { PriceFormulaService } from '../../bid/price-formula.service';
import { resolveOpeningAmountUnitMap } from '../../bid/opening-amount-unit.util';
import { PrismaService } from '../../prisma/prisma.service';
import type { AiScoreItem, TenderRequirements } from '../types';
import {
  PRICE_NOT_COUNTED_REASON,
  allocatePriceTotal,
  isPriceEligibleSupplier,
  isPriceNotCounted,
  meanDeviationPriceScore,
  resolvePriceScoreBasis,
  type PriceScoreBasis,
  type PriceSource,
} from '../utils/price-score';

export interface PrecomputedPriceScore {
  score: number;
  reason: string;
  evidence: string;
  priceBasis: AiPriceBasis | null;
}

export interface BidderPrice {
  bidderResultId: string;
  bidSupplierId: string | null;
  /** 本行的报价（万元） */
  priceWan: number;
}

export interface PriceScoreContext {
  basis: PriceScoreBasis;
  /**
   * 报价从哪里来（用户 2026-12-02 裁定）：opening_record=只认开标记录，认不出报价的行没有报价、价格项「未计」；
   * key_info=可评单位的开标记录一家都认不出，整体退回关键信息里的报价（没有开标记录的项目维持原做法）
   */
  priceSource: PriceSource;
  /** 最高限价（万元） */
  ceilingPriceWan: number | null;
  /** 价格基准：可评供应商的报价（万元），每家一个 */
  benchmarkPricesWan: number[];
  /** 交给官方引擎的报价全集（元——与官方结果生成喂给引擎的数相同，算出来的分才逐分相同）。
   *  键 = 分析行的 id（这家有分析行）或 `supplier:${BidSupplier.id}`（没有分析行） */
  enginePrices: Map<string, number>;
  /** 已经在基准里的分析行 id */
  inBenchmark: Set<string>;
  /** 每个有报价的分析行自己的报价，不论这家是否可评。键 = 分析行 id */
  byBidder: Map<string, BidderPrice>;
  /** 最高限价（元）：与官方结果生成交给引擎的是同一个数 */
  ceilingPriceYuan: number | null;
  /** 每个有报价的分析行自己的报价（元），键同 byBidder */
  bidderPriceYuan: Map<string, number>;
}

type CategoryTotal = { score: number; max: number };
type AnalysisRow = { id: string; bidSupplierId: string | null; keyInfo: unknown };

/** 首轮拿不到报价时先写这句占位；收尾重算拿到报价后换成依据 */
export const PRICE_INSUFFICIENT_REASON = '报价数据不足，无法公式计算';
/** 报价一致性冲突时价格项写 0 分的理由里带的字样（bidder.processor 写入）；带它的项收尾不重算 */
const PRICE_CONFLICT_MARK = '报价一致性冲突';

const round1 = (n: number): number => Math.round(n * 10) / 10;
/** 依据里的金额：万元，最多四位小数、去掉末尾的 0 */
const fmtWan = (wan: number): string => String(Number(wan.toFixed(4)));
const positiveOrNull = (n: unknown): number | null =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
/** 关键信息里的报价是万元数；换成元只能经 format-bid（按「万元」裸数字解析） */
const wanNumberToYuan = (wan: number): number | null =>
  parseAmountToYuan(String(wan), { unitHint: '万元' });

@Injectable()
export class BidPriceScoreService {
  private readonly logger = new Logger(BidPriceScoreService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly priceFormula: PriceFormulaService,
  ) {}

  /** 读出一个分析任务下的全部报价与价格口径。任务、项目查不到都按空处理 */
  async loadContext(taskId: string): Promise<PriceScoreContext> {
    const task = await this.prisma.aiBidAnalysisTask.findUnique({
      where: { id: taskId },
      select: { projectId: true, requirements: true },
    });
    const projectId = task?.projectId ?? null;
    const project = projectId
      ? await this.prisma.bidProject.findUnique({
          where: { id: projectId },
          select: {
            priceFormulaConfig: true,
            evaluationMethod: true,
            procurementMethod: true,
            ceilingPrice: true,
          },
        })
      : null;

    // 限价在库里是 Decimal 对象：与官方结果生成一样先 Number() 再用（单位元）
    const ceilingPriceYuan = project?.ceilingPrice ? Number(project.ceilingPrice) : null;
    const basis = resolvePriceScoreBasis(
      {
        priceFormulaConfig: (project?.priceFormulaConfig as Record<string, unknown> | null) ?? null,
        evaluationMethod: project?.evaluationMethod ?? null,
        procurementMethod: project?.procurementMethod ?? null,
        ceilingPrice: ceilingPriceYuan,
      },
      (task?.requirements as TenderRequirements | null) ?? null,
    );

    // 分析行按任务取；其余按项目取（没有任务就没有项目，按空串查、查不到东西）
    const projectScope = projectId ?? '';
    const [rows, records, unitMap, suppliers] = await Promise.all([
      this.prisma.aiBidderResult.findMany({
        where: { taskId },
        select: { id: true, bidSupplierId: true, keyInfo: true },
      }),
      this.prisma.bidOpeningRecord.findMany({
        where: { projectId: projectScope },
        select: { bidSupplierId: true, amount: true },
      }),
      resolveOpeningAmountUnitMap(this.prisma, projectScope),
      this.prisma.bidSupplier.findMany({
        where: { projectId: projectScope },
        select: { id: true, decryptStatus: true, submitStatus: true, confirmStatus: true, bidValidity: true },
      }),
    ]);

    // 每家开标记录的报价（元）
    const recordYuan = new Map<string, number>();
    for (const r of records) {
      const yuan = r.bidSupplierId ? this.recordPriceYuan(r.amount, unitMap.get(r.bidSupplierId)) : null;
      if (r.bidSupplierId && yuan != null) recordYuan.set(r.bidSupplierId, yuan);
    }

    // 有一家可评单位认得出开标报价 → 基准只认开标记录；可评单位一家都认不出 → 整体退回关键信息里的报价
    const priceSource: PriceSource = suppliers.some((s) => isPriceEligibleSupplier(s) && recordYuan.has(s.id))
      ? 'opening_record'
      : 'key_info';

    // 每个分析行自己的报价（不论这家是否可评）：这家开标记录认得出就用它；
    // 认不出的——只认开标记录时没有报价，退回关键信息时取关键信息里的报价
    const byBidder = new Map<string, BidderPrice>();
    const bidderPriceYuan = new Map<string, number>();
    const rowIdsBySupplier = new Map<string, string[]>();
    for (const row of rows) {
      if (row.bidSupplierId) {
        const ids = rowIdsBySupplier.get(row.bidSupplierId);
        if (ids) ids.push(row.id);
        else rowIdsBySupplier.set(row.bidSupplierId, [row.id]);
      }
      const resolved = this.priceOfRow(row, row.bidSupplierId ? recordYuan.get(row.bidSupplierId) : undefined, priceSource);
      if (!resolved) continue;
      byBidder.set(row.id, { bidderResultId: row.id, bidSupplierId: row.bidSupplierId, priceWan: resolved.wan });
      bidderPriceYuan.set(row.id, resolved.yuan);
    }

    // 价格基准只取可评供应商（解密成功、未撤回、开标已确认、没有被标记废标）：有分析行的按分析行登记，没有分析行的照常进基准
    const enginePrices = new Map<string, number>();
    const inBenchmark = new Set<string>();
    const benchmarkPricesWan: number[] = [];
    for (const s of suppliers) {
      if (!isPriceEligibleSupplier(s)) continue;
      const rowIds = rowIdsBySupplier.get(s.id) ?? [];
      const fromRecord = recordYuan.get(s.id);
      if (fromRecord != null) {
        const wan = parseAmountToWan(fromRecord);
        if (wan == null) continue;
        for (const key of rowIds.length > 0 ? rowIds : [`supplier:${s.id}`]) enginePrices.set(key, fromRecord);
        rowIds.forEach((id) => inBenchmark.add(id));
        benchmarkPricesWan.push(wan);
        continue;
      }
      // 开标记录认不出这家：只认开标记录的项目里，这样的行上面就没有取报价（byBidder 里没有它），走不进下面——
      // 它不进基准，也不拿关键信息里的报价顶替；退回关键信息的项目才用这家分析行关键信息里的报价
      const own = rowIds.map((id) => byBidder.get(id)).find((b) => b != null);
      const ownYuan = own ? bidderPriceYuan.get(own.bidderResultId) : undefined;
      if (!own || ownYuan == null) continue;
      enginePrices.set(own.bidderResultId, ownYuan);
      inBenchmark.add(own.bidderResultId);
      benchmarkPricesWan.push(own.priceWan);
    }

    return {
      basis,
      priceSource,
      ceilingPriceWan: ceilingPriceYuan == null ? null : parseAmountToWan(ceilingPriceYuan),
      benchmarkPricesWan,
      enginePrices,
      inBenchmark,
      byBidder,
      ceilingPriceYuan,
      bidderPriceYuan,
    };
  }

  /**
   * 一个价格项的分数与依据（只有一项时用它；多项用 scoreGroup）。
   * @param maxScore 该评分项满分（≤ 0 不算）
   * @param fallbackPriceWan 上下文里没有这一行时再用（万元）
   */
  scoreOne(
    ctx: PriceScoreContext,
    bidderResultId: string,
    maxScore: number,
    fallbackPriceWan?: number | null,
  ): PrecomputedPriceScore {
    return this.scoreGroup(ctx, bidderResultId, [maxScore], fallbackPriceWan)[0];
  }

  /**
   * 一家全部价格项的分数与依据，顺序、个数与传入的满分一致（首轮与收尾重算都从这里拿）。
   * 配了公式的项目与官方同一个算法：满分取各价格项满分之和，交给引擎一次算出合计，再按各项满分分摊
   * （分摊后各项之和与合计逐分相等）。官方只算这一个合计，多个价格项各自算再相加会因四舍五入差 0.1 分。
   */
  scoreGroup(
    ctx: PriceScoreContext,
    bidderResultId: string,
    maxScores: readonly number[],
    fallbackPriceWan?: number | null,
  ): PrecomputedPriceScore[] {
    // 满分不是正数的项不算
    const blank = (maxScore: number): PrecomputedPriceScore =>
      maxScore > 0
        ? { score: 0, reason: PRICE_INSUFFICIENT_REASON, evidence: '', priceBasis: null }
        : { score: 0, reason: '', evidence: '', priceBasis: null };
    // 只认开标记录时这一行认不出报价：不计价格分，理由与依据里都写明
    const notCounted = (maxScore: number): PrecomputedPriceScore =>
      maxScore > 0
        ? {
            score: 0,
            reason: PRICE_NOT_COUNTED_REASON,
            evidence: '',
            priceBasis: { kind: ctx.basis.kind, label: ctx.basis.label, source: ctx.basis.source, note: PRICE_NOT_COUNTED_REASON },
          }
        : blank(maxScore);
    const maxTotal = maxScores.reduce((a, m) => a + (m > 0 ? m : 0), 0);
    if (!(maxTotal > 0)) return maxScores.map((m) => blank(m));

    const own = ctx.byBidder.get(bidderResultId);
    // 只认开标记录的项目，报价只认上下文里的；退回关键信息的项目才用调用方补的报价
    const priceWan = own?.priceWan ?? (ctx.priceSource === 'key_info' ? positiveOrNull(fallbackPriceWan) : null);
    if (priceWan == null) {
      return maxScores.map((m) => (ctx.priceSource === 'opening_record' ? notCounted(m) : blank(m)));
    }
    const priceYuan = own ? ctx.bidderPriceYuan.get(bidderResultId) : wanNumberToYuan(priceWan);
    const inBenchmark = ctx.inBenchmark.has(bidderResultId);

    if (ctx.basis.kind === 'mean_deviation') {
      // 本行不在基准里（开标还没确认）→ 把基准加上自己再估，自己照常有分
      const prices = inBenchmark ? ctx.benchmarkPricesWan : [...ctx.benchmarkPricesWan, priceWan];
      return maxScores.map((maxScore) => {
        const estimated = meanDeviationPriceScore(priceWan, prices, maxScore);
        if (!estimated) return blank(maxScore);
        return {
          score: estimated.score,
          reason: estimated.reason,
          evidence: estimated.evidence,
          priceBasis: { kind: ctx.basis.kind, label: ctx.basis.label, source: ctx.basis.source, note: estimated.reason },
        };
      });
    }

    if (!ctx.basis.config || priceYuan == null) return maxScores.map((m) => blank(m));
    // 本行不在基准里 → 全集复制一份、加上本行再算：自己照常有分，但不拉低别人的基准
    const prices = inBenchmark ? ctx.enginePrices : new Map([...ctx.enginePrices, [bidderResultId, priceYuan]]);
    const total =
      this.priceFormula.calculate(ctx.basis.config, prices, ctx.ceilingPriceYuan, maxTotal).get(bidderResultId) ?? 0;
    const scores = allocatePriceTotal(total, maxScores);
    const count = inBenchmark ? ctx.benchmarkPricesWan.length : ctx.benchmarkPricesWan.length + 1;
    let note = `有效报价 ${count} 家，最低 ${fmtWan(Math.min(...ctx.benchmarkPricesWan, priceWan))} 万元，本报价 ${fmtWan(priceWan)} 万元`;
    if (ctx.ceilingPriceWan != null && priceWan > ctx.ceilingPriceWan) {
      note += `；本报价超过最高限价 ${fmtWan(ctx.ceilingPriceWan)} 万元`;
    }
    return maxScores.map((maxScore, i) =>
      maxScore > 0
        ? {
            score: scores[i],
            reason: `价格分按${ctx.basis.label}计算：${note}`,
            evidence: `公式计算（${ctx.basis.label}）`,
            priceBasis: { kind: ctx.basis.kind, label: ctx.basis.label, source: ctx.basis.source, note },
          }
        : blank(maxScore),
    );
  }

  /**
   * 收尾重算：全部投标行终态后，用完整的报价集合逐家刷新价格分。
   * 只改分数、补依据；理由、证据、模型写的报价分析原样保留——
   * 例外两处：理由还是「报价数据不足」「未计」这两句占位话时换成这一次的依据（不然分数变了、理由还说没算上）；
   * 这一次是「未计」的，理由写未计、不再带模型写的报价分析。
   */
  async recalculate(taskId: string): Promise<void> {
    const ctx = await this.loadContext(taskId);
    if (ctx.benchmarkPricesWan.length < 2) {
      this.logger.log(`Task ${taskId}: 有效报价只有 ${ctx.benchmarkPricesWan.length} 家，不做价格分收尾重算`);
      return;
    }
    const bidders = await this.prisma.aiBidderResult.findMany({
      where: { taskId, status: 'COMPLETED' },
      select: { id: true, keyInfo: true, scoreItems: true, categoryTotals: true },
    });

    for (const bidder of bidders) {
      const items = ((bidder.scoreItems as AiScoreItem[] | null) ?? []).filter((i) => i != null);
      const priceIdx = items.map((item, i) => (item.category === 'PRICE' ? i : -1)).filter((i) => i >= 0);
      // 没有价格项、或报价一致性冲突（保持 0 分）的行不动
      if (priceIdx.length === 0) continue;
      if (priceIdx.some((i) => typeof items[i].reason === 'string' && items[i].reason.includes(PRICE_CONFLICT_MARK))) continue;
      // 只认开标记录的项目：这一行认不出报价就是「未计」，不拿关键信息里的报价顶替；退回关键信息的项目才补用关键信息里的报价
      const priceWan =
        ctx.byBidder.get(bidder.id)?.priceWan ?? (ctx.priceSource === 'key_info' ? this.quoteWan(bidder.keyInfo) : null);
      if (priceWan == null && ctx.priceSource !== 'opening_record') continue;

      // 各价格项的满分一起交给它：合计按官方算法算，再分摊到各项
      const group = this.scoreGroup(
        ctx,
        bidder.id,
        priceIdx.map((i) => Number(items[i].maxScore)),
        priceWan,
      );
      const newItems = items.map((item, i) => {
        const at = priceIdx.indexOf(i);
        if (at < 0) return item;
        const r = group[at];
        // 未计：这一项由程序定——理由写未计，不再带模型写的报价分析（它分析的是一笔认不出的报价）
        if (isPriceNotCounted(r)) {
          return { ...item, score: r.score, reason: r.reason, evidence: '', priceBasis: r.priceBasis, priceAnalysis: undefined };
        }
        return {
          ...item,
          score: r.score,
          priceBasis: r.priceBasis,
          reason:
            (item.reason === PRICE_INSUFFICIENT_REASON || item.reason === PRICE_NOT_COUNTED_REASON) && r.reason ? r.reason : item.reason,
        };
      });

      const totals: Record<string, CategoryTotal> = {
        ...((bidder.categoryTotals ?? {}) as Record<string, CategoryTotal>),
      };
      const priceMax = totals.PRICE?.max ?? priceIdx.reduce((a, i) => a + (Number(items[i].maxScore) || 0), 0);
      totals.PRICE = {
        score: round1(newItems.filter((i) => i.category === 'PRICE').reduce((a, i) => a + (Number(i.score) || 0), 0)),
        max: priceMax,
      };
      const totalScore = round1(Object.values(totals).reduce((a, c) => a + (Number(c?.score) || 0), 0));

      await this.prisma.aiBidderResult.update({
        where: { id: bidder.id },
        data: { scoreItems: newItems as any, categoryTotals: totals as any, totalScore },
      });
    }
  }

  /**
   * 开标记录的报价换成元，认法与官方结果生成相同：
   * 先按单位标记解析，认不出再按「去掉千分位后的数（元）」试一次；不是大于 0 的数就不算报价。
   */
  private recordPriceYuan(amount: string | null | undefined, unitHint: string | null | undefined): number | null {
    if (amount == null) return null;
    const parsed = parseAmountToYuan(amount, { unitHint }) ?? parseFloat(String(amount).replace(/,/g, ''));
    return positiveOrNull(parsed);
  }

  /** 关键信息里的报价（万元）换成两个单位；不是大于 0 的数、或换不成元 → null */
  private fromKeyInfo(keyInfo: unknown): { yuan: number; wan: number } | null {
    const wan = this.quoteWan(keyInfo);
    if (wan == null) return null;
    const yuan = wanNumberToYuan(wan);
    return yuan == null ? null : { yuan, wan };
  }

  /**
   * 一个分析行的报价：这家开标记录认得出（元）就用它。认不出时——只认开标记录的项目没有报价（这一行「未计」），
   * 退回关键信息的项目再取关键信息里的报价
   */
  private priceOfRow(
    row: AnalysisRow,
    recordYuan: number | undefined,
    priceSource: PriceSource,
  ): { yuan: number; wan: number } | null {
    if (recordYuan == null) return priceSource === 'key_info' ? this.fromKeyInfo(row.keyInfo) : null;
    const wan = parseAmountToWan(recordYuan);
    return wan == null ? null : { yuan: recordYuan, wan };
  }

  /** 关键信息里的报价（万元裸数字）：与原来一样数字、数字字符串都认；不是大于 0 的有限数 → null */
  private quoteWan(keyInfo: unknown): number | null {
    const raw = (keyInfo as { quotePrice?: unknown } | null)?.quotePrice;
    const parsed = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
    return Number.isFinite(parsed) ? positiveOrNull(parsed) : null;
  }
}
