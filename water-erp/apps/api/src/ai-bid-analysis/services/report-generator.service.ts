// apps/api/src/ai-bid-analysis/services/report-generator.service.ts
// ★ per-item 适配（Phase 3.1）：AiBidder→AiBidderResult；bidder.name→bidSupplier.supplierName；
//   scores.technical→categoryTotals.TECHNICAL；task.name→project.name
import { Injectable, Logger } from '@nestjs/common';
import type {
  AiBidAnalysisTask,
  AiBidderResult,
  AiBidReport,
} from '@prisma/client';
import type { FraudIndicators, BidderKeyInfo } from '../types';
import {
  PRICE_FORMULA_LABELS,
  isAssistQualificationFailed,
  sortAssistRanking,
  type AiPriceBasis,
} from '@water-erp/shared';
import { isPriceNotCounted } from '../utils/price-score';

// bidder 关联 bidSupplier 取 supplierName（AiBidderResult 无 name 字段）
type BidderWithSupplier = AiBidderResult & {
  bidSupplier: { supplierName: string };
};
type TaskWithProject = AiBidAnalysisTask & { project: { name: string } };

type ScoreItemOfBidder = {
  category?: string;
  maxScore?: number | string | null;
  score?: number | string | null;
  reason?: string | null;
  priceBasis?: AiPriceBasis | null;
};

/** 价格评分项：报价类里满分为正的（满分为 0 的不是算出来的价格分） */
const isPriceScoreItem = (it: ScoreItemOfBidder): boolean =>
  it?.category === 'PRICE' && Number(it.maxScore ?? 0) > 0;

const scoreItemsOf = (b: BidderWithSupplier): ScoreItemOfBidder[] =>
  Array.isArray(b.scoreItems) ? (b.scoreItems as unknown as ScoreItemOfBidder[]) : [];

/** 评分维度中文标签（对齐 ScoreCategory 枚举 schema:75-80） */
const CATEGORY_LABELS: Record<string, string> = {
  TECHNICAL: '技术',
  BUSINESS: '商务',
  PRICE: '报价',
  QUALIFICATION: '资格',
  RESPONSIVE: '响应',
};

@Injectable()
export class ReportGeneratorService {
  private readonly logger = new Logger(ReportGeneratorService.name);

  async generate(
    task: TaskWithProject,
    bidders: BidderWithSupplier[],
    fraudIndicators: FraudIndicators | null,
  ): Promise<Partial<AiBidReport>> {
    this.logger.log('Generating report...');

    const summary = this.generateSummary(task, bidders);
    const ranking = this.generateRanking(bidders);
    const keyInfoComparison = this.generateKeyInfoComparison(bidders);
    const priceAnalysis = this.generatePriceAnalysis(bidders);
    const strengthsWeaknesses = this.generateStrengthsWeaknesses(bidders);
    const scoreItemsDetail = this.generateScoreItemsDetail(bidders);
    const riskStats = this.generateRiskStats(bidders, fraudIndicators);
    const conclusion = this.generateConclusion(task, bidders, fraudIndicators);

    return {
      summary,
      ranking,
      keyInfoComparison,
      priceAnalysis,
      strengthsWeaknesses,
      scoreItemsDetail,
      riskStats,
      fraudIndicators: fraudIndicators
        ? JSON.parse(JSON.stringify(fraudIndicators))
        : null,
      conclusion,
      generatedAt: new Date(),
    };
  }

  /** 方案4：展平 per-item 评分明细（每家按 category 分组，含 reason/strengths/weaknesses/priceAnalysis） */
  private generateScoreItemsDetail(bidders: BidderWithSupplier[]) {
    return bidders
      .filter((b) => b.status === 'COMPLETED' && Array.isArray(b.scoreItems))
      .map((b) => {
        const items = (b.scoreItems ?? []) as any[];
        const totals = (b.categoryTotals ?? {}) as Record<string, { score?: number; max?: number }>;

        // 按 category 分组（保留 scoreItems 原始顺序）
        const groupMap = new Map<string, any[]>();
        for (const it of items) {
          const arr = groupMap.get(it.category) ?? [];
          arr.push(it);
          groupMap.set(it.category, arr);
        }

        const categoryGroups = [...groupMap.entries()].map(([category, groupItems]) => ({
          category,
          categoryName: CATEGORY_LABELS[category] ?? category,
          score: totals[category]?.score ?? groupItems.reduce((a, i) => a + (i.score || 0), 0),
          maxScore: totals[category]?.max ?? groupItems.reduce((a, i) => a + (i.maxScore || 0), 0),
          items: groupItems.map((it) => ({
            name: it.name,
            score: it.score,
            maxScore: it.maxScore,
            pass: it.pass,
            reason: it.reason,
            evidence: it.evidence,
            strengths: it.strengths,
            weaknesses: it.weaknesses,
            confidence: it.confidence,
            priceAnalysis: it.priceAnalysis,
            priceBasis: it.priceBasis,
          })),
        }));

        return {
          bidderId: b.id,
          bidderName: b.bidSupplier.supplierName,
          totalScore: Number(b.totalScore),
          starredResponse: b.starredResponse,
          categoryGroups,
        };
      });
  }

  private generateSummary(task: TaskWithProject, bidders: BidderWithSupplier[]) {
    const completed = bidders.filter((b) => b.status === 'COMPLETED');
    return {
      taskName: task.project.name,
      projectName: task.project.name,
      tenderFileName: null, // ERP 无独立 tender 文件名（tenderText 直接存 task）
      totalBidders: bidders.length,
      completedBidders: completed.length,
      analysisDate: new Date().toISOString(),
      // 2026-12-02：按实际口径写（价格分跟项目评标办法走）；没有算出来的价格分就不提价格
      scoringMethod: this.scoringMethodOf(completed),
    };
  }

  /** 已完成单位的报价评分项里第一条算出来的计算依据（没有价格评分项、都没算出依据、或只有「未计」的 → null） */
  private firstPriceBasis(completed: BidderWithSupplier[]): AiPriceBasis | null {
    for (const b of completed) {
      const withBasis = scoreItemsOf(b)
        .filter((it) => isPriceScoreItem(it) && it.priceBasis?.label && !isPriceNotCounted(it))
        .map((it) => it.priceBasis as AiPriceBasis);
      if (withBasis.length > 0) return withBasis[0];
    }
    return null;
  }

  /** 这家的价格分是「未计」的（开标记录认不出它的报价）：它没有可比的报价 */
  private isNotCounted(b: BidderWithSupplier): boolean {
    return scoreItemsOf(b).some((it) => isPriceScoreItem(it) && isPriceNotCounted(it));
  }

  private scoringMethodOf(completed: BidderWithSupplier[]): string {
    const basis = this.firstPriceBasis(completed);
    if (!basis) return '按评分标准逐项评分';
    if (basis.kind === 'mean_deviation') {
      return `价格分按报价偏离平均价估算（${basis.source}），其余评分项按评分标准逐项评分`;
    }
    return `价格分按${basis.label}计算（${basis.source}），其余评分项按评分标准逐项评分`;
  }

  /** 排名：资格审查不通过的排在最后，其余按总分从高到低（规则只有 shared 里一份，专家门户共用） */
  private generateRanking(bidders: BidderWithSupplier[]) {
    const completed = this.rankBidders(bidders.filter((b) => b.status === 'COMPLETED' && b.totalScore !== null));

    return completed.map((b, index) => {
      const totals = (b.categoryTotals ?? {}) as Record<
        string,
        { score?: number; max?: number }
      >;
      return {
        rank: index + 1,
        bidderId: b.id,
        bidderName: b.bidSupplier.supplierName,
        totalScore: Number(b.totalScore).toFixed(2),
        technicalScore: totals.TECHNICAL?.score ?? null,
        commercialScore: totals.BUSINESS?.score ?? null,
        priceScore: totals.PRICE?.score ?? null,
        qualificationStatus: b.qualificationStatus,
        riskLevel: b.riskLevel,
      };
    });
  }

  private generateKeyInfoComparison(bidders: BidderWithSupplier[]) {
    return bidders
      .filter((b) => b.keyInfo)
      .map((b) => {
        const keyInfo = b.keyInfo as unknown as BidderKeyInfo;
        return {
          bidderId: b.id,
          bidderName: b.bidSupplier.supplierName,
          quotePrice: keyInfo.quotePrice,
          quotePriceYuan: keyInfo.quotePriceYuan,
          legalPerson: keyInfo.legalPerson,
          registeredCapital: keyInfo.registeredCapital,
          qualificationLevel: keyInfo.qualificationLevel,
          qualificationName: keyInfo.qualificationName,
          performanceCount: keyInfo.performanceCount,
          projectManager: keyInfo.projectManager,
          constructionPeriod: keyInfo.constructionPeriod,
          warrantyPeriod: keyInfo.warrantyPeriod,
        };
      });
  }

  private generatePriceAnalysis(bidders: BidderWithSupplier[]) {
    const prices = bidders
      .filter((b) => b.keyInfo)
      // 未计价格分的单位（开标记录认不出它的报价）没有可比的报价，不拿关键信息里的报价顶替
      .filter((b) => !this.isNotCounted(b))
      .map((b) => ({
        bidderId: b.id,
        bidderName: b.bidSupplier.supplierName,
        price: (b.keyInfo as unknown as BidderKeyInfo).quotePrice,
      }))
      .filter((p) => p.price !== null && p.price !== undefined);

    if (prices.length === 0) return null;

    const priceValues = prices.map((p) => p.price as number);
    const sum = priceValues.reduce((a, b) => a + b, 0);
    const avg = sum / priceValues.length;
    const sorted = [...priceValues].sort((a, b) => a - b);

    return {
      lowest: prices.find((p) => p.price === sorted[0]),
      highest: prices.find((p) => p.price === sorted[sorted.length - 1]),
      average: avg.toFixed(2),
      median: sorted[Math.floor(sorted.length / 2)].toFixed(2),
      range: (sorted[sorted.length - 1] - sorted[0]).toFixed(2),
      dispersionRate: (
        (Math.sqrt(
          priceValues.reduce((a, b) => a + Math.pow(b - avg, 2), 0) /
            priceValues.length,
        ) /
          avg) *
        100
      ).toFixed(2),
    };
  }

  private generateStrengthsWeaknesses(bidders: BidderWithSupplier[]) {
    return bidders
      .filter((b) => b.status === 'COMPLETED')
      .map((b) => ({
        bidderId: b.id,
        bidderName: b.bidSupplier.supplierName,
        strengths: b.strengths || [],
        weaknesses: b.weaknesses || [],
        overallComment: b.overallComment,
        competitiveAnalysis: b.competitiveAnalysis,
      }));
  }

  private generateRiskStats(
    bidders: BidderWithSupplier[],
    fraudIndicators: FraudIndicators | null,
  ) {
    const riskLevels = bidders.map((b) => b.riskLevel || 'low');
    return {
      lowCount: riskLevels.filter((r) => r === 'low').length,
      mediumCount: riskLevels.filter((r) => r === 'medium').length,
      highCount: riskLevels.filter((r) => r === 'high').length,
      fraudRiskLevel: fraudIndicators?.riskLevel || 'low',
      fraudIndicatorCount: fraudIndicators?.indicators?.length || 0,
    };
  }

  /** 已完成的单位排好序返回新数组：资格不通过的在后（它们之间仍按总分排） */
  private rankBidders(completed: BidderWithSupplier[]): BidderWithSupplier[] {
    return sortAssistRanking(
      completed.map((b) => ({ b, qualificationStatus: b.qualificationStatus, totalScore: Number(b.totalScore) })),
    ).map((x) => x.b);
  }

  /**
   * 最低价类办法下的第一名：资格通过的单位里报价最低的那家（并列取排名靠前的）。
   * 价格分只保留一位小数，报价很接近的两家分数会并列，所以按报价取、不按分数取。
   * 报价先看价格评分项计算依据里的「本报价」（开标记录口径），没有再取关键信息里的报价
   * （模型从标书里读的数）；都没有的不参与比较。
   * 未计价格分的单位（开标记录认不出它的报价）没有可比的报价，不退回关键信息里的报价。
   */
  private lowestPriceWinner(passed: BidderWithSupplier[]): { bidder: BidderWithSupplier; quoteWan: number | null } {
    let winner = passed[0];
    let winnerQuote = this.ownQuoteWan(winner);
    for (const b of passed.slice(1)) {
      const quote = this.ownQuoteWan(b);
      if (quote != null && (winnerQuote == null || quote < winnerQuote)) {
        winner = b;
        winnerQuote = quote;
      }
    }
    return { bidder: winner, quoteWan: winnerQuote };
  }

  /** 一家自己的报价（万元）：价格评分项计算依据里的「本报价」→ 关键信息里的报价；都没有 → null */
  private ownQuoteWan(b: BidderWithSupplier): number | null {
    const positive = (n: unknown): number | null =>
      typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
    for (const it of scoreItemsOf(b)) {
      if (!isPriceScoreItem(it)) continue;
      if (isPriceNotCounted(it)) return null;
      const own = /本报价 ([\d.]+) 万元/.exec(it.priceBasis?.note ?? '')?.[1];
      const n = own != null ? Number(own) : NaN;
      if (Number.isFinite(n) && n > 0) return n;
    }
    return positive((b.keyInfo as unknown as BidderKeyInfo | null)?.quotePrice);
  }

  private generateConclusion(
    task: TaskWithProject,
    bidders: BidderWithSupplier[],
    fraudIndicators: FraudIndicators | null,
  ): string {
    const completed = bidders.filter((b) => b.status === 'COMPLETED');
    if (completed.length === 0) {
      return '暂无完成分析的投标单位，无法生成综合结论。';
    }

    // 第一名只在资格通过的单位里取；资格不通过的排在最后，不参与「最高 / 最低」的表述
    const sorted = this.rankBidders(completed);
    const passed = sorted.filter((b) => !isAssistQualificationFailed(b));
    const failedCount = completed.length - passed.length;
    if (passed.length === 0) {
      return `本次分析共 ${completed.length} 家投标单位，均未通过资格审查或响应性审查。\n\n复核提示：需核实资格材料后再进行后续评审判断。`;
    }

    const basis = this.firstPriceBasis(completed);
    const lowestPriceMethod = basis != null && basis.label === PRICE_FORMULA_LABELS.lowest_price;

    let top: BidderWithSupplier;
    let conclusion = `本次分析共 ${completed.length} 家投标单位。`;
    if (lowestPriceMethod) {
      const winner = this.lowestPriceWinner(passed);
      top = winner.bidder;
      conclusion += `按最低评标价法，资格审查与响应性审查通过且报价最低的是${top.bidSupplier.supplierName}`;
      conclusion += winner.quoteWan != null ? `（报价 ${winner.quoteWan} 万元）` : '';
      conclusion += '。';
    } else {
      top = passed[0];
      conclusion += `综合评分最高的是 ${top.bidSupplier.supplierName}，得分 ${Number(top.totalScore).toFixed(1)} 分`;
      if (passed.length > 1) {
        const second = passed[1];
        conclusion += `，高于第二名 ${second.bidSupplier.supplierName} ${(Number(top.totalScore) - Number(second.totalScore)).toFixed(1)} 分`;
      }
      conclusion += '。';
    }
    const topName = top.bidSupplier.supplierName;

    if (failedCount > 0) {
      conclusion += `另有 ${failedCount} 家资格审查或响应性审查未通过，排在最后。`;
    }

    if (fraudIndicators && fraudIndicators.riskLevel !== 'low') {
      const highRisk = fraudIndicators.indicators.filter(
        (i) => i.severity === 'high',
      );
      if (highRisk.length > 0) {
        conclusion += `\n\n风险提示：检测到 ${highRisk.length} 个高风险指标，${highRisk[0].description}。建议进一步调查核实。`;
      }
    }

    const qualificationPassed =
      top.qualificationStatus === '通过' ||
      top.qualificationStatus === 'qualified';
    if (qualificationPassed && top.riskLevel === 'low') {
      conclusion +=
        `\n\n排序说明：${topName} ${lowestPriceMethod ? '资格审查与响应性审查通过、报价最低' : '当前综合评分最高，资格状态为通过'}，风险等级为低。` +
        '该结果为系统辅助分析，不构成中标建议，需结合评审委员会复核结果确定。';
    } else if (!qualificationPassed) {
      conclusion += `\n\n复核提示：${topName} 当前资格状态为${top.qualificationStatus || '待审查'}，需核实资格材料后再进行后续评审判断。`;
    }

    return conclusion;
  }
}
