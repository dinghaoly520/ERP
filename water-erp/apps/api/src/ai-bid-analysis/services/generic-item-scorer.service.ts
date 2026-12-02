// apps/api/src/ai-bid-analysis/services/generic-item-scorer.service.ts
// per-item 评分器（方案 6.3）：取代 procurement 3 个固定评分器
// 按 BidScoreItem 逐项评分；价格项公式分离（不走 LLM）；非价格项 LLM 评分
import { Injectable, Logger } from '@nestjs/common';
import type { BidScoreItem } from '@prisma/client';
import { LlmService } from '../../local-ai/llm.service';
import { PriceAnalyzerService } from './price-analyzer.service';
import type { PrecomputedPriceScore } from './bid-price-score.service';
import { ITEM_SCORING_PROMPT } from '../prompts/item-scoring.prompt';
import { deterministicSeed } from '../utils';
import { aggregateScoreSamples } from '../utils/score-samples';
import { fillPrompt } from '../utils/prompt-fill';
import { NO_REQUIREMENT_EVIDENCE } from '../utils/scoring-evidence';
import { isPriceNotCounted, meanDeviationPriceScore } from '../utils/price-score';
import { isReviewItem } from '../utils/qualification';
import type { AiScoreItem, TenderRequirements } from '../types';

/** 评分调用的可选输入（2026-12-02） */
export interface ScoreOptions {
  /** 键 = 评分项 id；生产流程一律传入（bid-price-score.service 算好） */
  priceScores?: Record<string, PrecomputedPriceScore>;
  /** 条款比对证据段（scoring-evidence.buildScoringEvidence 拼好）；不传按「本次没有拿到条款比对结果」处理 */
  requirementEvidence?: string | null;
}

/** 模型返回的形态里只有这几处要读；starredResponse 的两份清单按不可信内容校验 */
interface LlmScoringOutput {
  items: Array<{
    scoreItemId: string;
    score: number;
    pass?: unknown;
    reason?: string;
    evidence?: string;
    confidence?: number;
    strengths?: string[];
    weaknesses?: string[];
  }>;
  overallComment?: string;
  starredResponse?: unknown;
}

export interface ItemScoreResult {
  scoreItems: AiScoreItem[];
  categoryTotals: Record<string, { score: number; max: number }>;
  totalScore: number;
  overallComment: string;
  /** ★号实质性条款响应核查：allMet 由程序按 unmet 是否为空得出；pending=需人工核对 */
  starredResponse?: { allMet: boolean; unmet?: string[]; pending?: string[] };
}

@Injectable()
export class GenericItemScorerService {
  private readonly logger = new Logger(GenericItemScorerService.name);

  constructor(
    private llm: LlmService,
    private priceAnalyzer: PriceAnalyzerService,
  ) {}

  /**
   * per-item 评分
   * @param scoreItems BidScoreItem 列表（含 scoringCriteria/evidenceHint）
   * @param extractedInfo 标书 LLM 提取结果
   * @param requirements 招标要求（含 scoringRules）
   * @param taskId / bidSupplierId 用于 deterministicSeed
   * @param allBidderPrices 所有投标单位报价（估算口径的基准；传了 opts.priceScores 时不用）
   * @param opts 预先算好的价格分、条款比对证据
   */
  async score(
    scoreItems: BidScoreItem[],
    extractedInfo: any,
    requirements: TenderRequirements | null,
    taskId: string,
    bidSupplierId: string,
    allBidderPrices: number[] = [],
    opts: ScoreOptions = {},
  ): Promise<ItemScoreResult> {
    // ★ 价格项分离：公式计算，不走 LLM
    const priceItems = scoreItems.filter((si) => si.category === 'PRICE');
    const llmItems = scoreItems.filter((si) => si.category !== 'PRICE');
    const requirementEvidence = opts.requirementEvidence?.trim() || NO_REQUIREMENT_EVIDENCE;

    // LLM 评分非价格项
    let llmResults: AiScoreItem[] = [];
    let overallComment = '';
    let starredResponse: ItemScoreResult['starredResponse'];
    if (llmItems.length > 0) {
      const llmResult = await this.llm.chatJson<LlmScoringOutput>(
        '你是评标专家。按评分标准对每个评分项独立评分。',
        this.buildPrompt(llmItems, extractedInfo, requirements, requirementEvidence),
        0,
        undefined,
        deterministicSeed(`${taskId}:${bidSupplierId}:score`),
      );

      overallComment = llmResult.overallComment ?? '';
      // ★ 哈希链收口（2026-08-18）：unmet 不允许出现条款哈希 id——命中 id→原文映射，
      //   未命中的纯哈希形状值丢弃（LLM 幻觉/编造的编号），其余文本保留
      starredResponse = llmResult.starredResponse
        ? this.buildStarredResponse(llmResult.starredResponse, requirements)
        : undefined;

      // 合并 LLM 结果回 BidScoreItem 元信息（name/category/maxScore）
      llmResults = llmItems.map((si) => {
        const r = llmResult.items.find((x) => x.scoreItemId === si.id);
        const maxScore = Number(si.maxScore);
        const rawScore = r?.score ?? 0;
        return {
          scoreItemId: si.id,
          category: si.category,
          name: si.name,
          score: Math.min(Math.max(0, rawScore), maxScore), // clamp [0, maxScore]
          maxScore,
          reason: r?.reason,
          evidence: r?.evidence,
          confidence: r?.confidence,
          pass: this.normalizePass(r?.pass, isReviewItem(si)),
          strengths: r?.strengths,
          weaknesses: r?.weaknesses,
        };
      });
    }

    // A2：对低置信项复跑取中位数 + 标 unstable（self-consistency）
    llmResults = await this.rescoreUnstable(
      llmItems,
      llmResults,
      extractedInfo,
      requirements,
      taskId,
      bidSupplierId,
      requirementEvidence,
    );

    // 价格项：公式客观分 + LLM 分析层（方案2，复用 procurement price.prompt）
    const priceResults = await Promise.all(
      priceItems.map(async (si) => {
        const precomputed = opts.priceScores?.[si.id];
        // 未计价格分（开标记录认不出这家的报价）：没有报价可分析，这一项原样采用，不让模型写的报价分析盖上去
        if (precomputed && isPriceNotCounted(precomputed)) return this.fromPrecomputed(si, precomputed);
        return this.scorePriceWithAnalysis(
          si,
          extractedInfo,
          requirements,
          allBidderPrices,
          taskId,
          bidSupplierId,
          precomputed ? this.fromPrecomputed(si, precomputed) : undefined,
        );
      }),
    );

    return this.mergeAndAggregate(
      [...llmResults, ...priceResults],
      overallComment,
      starredResponse,
    );
  }

  /** 评分提示词：四个占位符一次填入。填进去的是标书与比对结果，属于不可信内容，不走字符串 replace */
  private buildPrompt(
    items: BidScoreItem[],
    extractedInfo: any,
    requirements: TenderRequirements | null,
    requirementEvidence: string,
  ): string {
    return fillPrompt(ITEM_SCORING_PROMPT, {
      SCORE_ITEMS: JSON.stringify(
        items.map((si) => ({
          id: si.id,
          category: si.category,
          name: si.name,
          maxScore: Number(si.maxScore),
          scoringCriteria: si.scoringCriteria,
          evidenceHint: si.evidenceHint,
        })),
      ),
      BIDDER_INFO: JSON.stringify(extractedInfo ?? {}),
      REQUIREMENTS: JSON.stringify(this.requirementsForLlm(requirements)),
      REQUIREMENT_EVIDENCE: requirementEvidence,
    });
  }

  /**
   * 审查项（资格、响应两类里满分为 0 的）的结论三值：true 通过、false 不通过、null 待核对。
   * 模型给了 true/false 的原样采信（字符串也认）；没给结论时审查项记 null，其它项不带这个键。
   */
  private normalizePass(raw: unknown, gate: boolean): boolean | null | undefined {
    if (raw === true || raw === 'true') return true;
    if (raw === false || raw === 'false') return false;
    return gate ? null : undefined;
  }

  /** ★号条款两份清单：unmet（明确未响应）、pending（需人工核对）；allMet 由程序按 unmet 是否为空得出，不采信模型给的值 */
  private buildStarredResponse(
    raw: unknown,
    requirements: TenderRequirements | null,
  ): NonNullable<ItemScoreResult['starredResponse']> {
    const source = (raw ?? {}) as { unmet?: unknown; pending?: unknown };
    const unmet = this.resolveUnmet(source.unmet, requirements);
    const pending = this.resolveUnmet(source.pending, requirements).filter((p) => !unmet.includes(p));
    const allMet = unmet.length === 0;
    return pending.length > 0 ? { allMet, unmet, pending } : { allMet, unmet };
  }

  /** 预先算好的价格分 → 价格项的起点（模型分析层在它之上叠加） */
  private fromPrecomputed(si: BidScoreItem, p: PrecomputedPriceScore): AiScoreItem {
    return {
      scoreItemId: si.id,
      category: si.category,
      name: si.name,
      score: p.score,
      maxScore: Number(si.maxScore),
      reason: p.reason,
      evidence: p.evidence,
      confidence: 0.9,
      priceBasis: p.priceBasis ?? undefined,
    };
  }

  /**
   * A2 self-consistency：对「主观项（BUSINESS/TECHNICAL）」或「首轮 confidence < threshold 的项」
   * 用 temperature=0.3 + 新 seed 复跑 2 次（只对重采样子集构造 prompt，控制成本），
   * 取中位数、用采样方差重算 confidence、差值大则标 unstable。复跑失败保留首轮。
   *
   * B（工作流 Y）：主观项 LLM 自报 confidence 存在「自信偏见」（实测系统性 0.9-1.0），
   * 故 BUSINESS/TECHNICAL 无条件重采样，confidence 改由采样一致性决定（1 − 变异系数），
   * 不再信任 LLM 自报。客观项（资格/响应/价格）保留 LLM 自报，仅低置信时触发。
   */
  private async rescoreUnstable(
    llmItems: BidScoreItem[],
    firstResults: AiScoreItem[],
    extractedInfo: any,
    requirements: TenderRequirements | null,
    taskId: string,
    bidSupplierId: string,
    requirementEvidence: string,
  ): Promise<AiScoreItem[]> {
    const threshold = Number(process.env.AI_SCORE_UNSTABLE_THRESHOLD ?? 0.85);
    const SUBJECTIVE_CATEGORIES = new Set(['BUSINESS', 'TECHNICAL']);
    const lowConf = firstResults.filter(
      (r) =>
        SUBJECTIVE_CATEGORIES.has(r.category) ||
        (typeof r.confidence === 'number' && (r.confidence as number) < threshold),
    );
    if (lowConf.length === 0) return firstResults;

    const lowConfIds = new Set(lowConf.map((r) => r.scoreItemId));
    const lowConfBidItems = llmItems.filter((si) => lowConfIds.has(si.id));
    if (lowConfBidItems.length === 0) return firstResults;

    // 复跑用与首轮同一份证据，几次采样才可比
    const buildPrompt = () =>
      this.buildPrompt(lowConfBidItems, extractedInfo, requirements, requirementEvidence);

    const rescores: Array<Array<{ scoreItemId: string; score: number; confidence?: number }>> = [];
    for (let i = 1; i <= 2; i++) {
      try {
        const r = await this.llm.chatJson<{ items: Array<{ scoreItemId: string; score: number; confidence?: number }> }>(
          '你是评标专家。按评分标准对每个评分项独立评分。',
          buildPrompt(),
          0.3,
          undefined,
          deterministicSeed(`${taskId}:${bidSupplierId}:score:rescore:${i}`),
        );
        rescores.push(r.items ?? []);
      } catch (e) {
        this.logger.warn(`rescore round ${i} failed: ${String(e).slice(0, 150)}`);
      }
    }
    if (rescores.length === 0) return firstResults; // 两轮全失败 → 保留首轮

    for (const low of lowConf) {
      const samples = [
        { score: low.score, confidence: low.confidence },
        ...rescores.map((rs) => {
          const m = rs.find((x) => x.scoreItemId === low.scoreItemId);
          const raw = m?.score ?? low.score;
          return { score: Math.min(Math.max(0, raw), low.maxScore), confidence: m?.confidence };
        }),
      ];
      const agg = aggregateScoreSamples(samples, low.maxScore);
      low.score = agg.score;
      low.confidence = agg.confidence;
      low.unstable = agg.unstable;
    }
    return firstResults;
  }

  /**
   * 价格项公式评分的兜底（没有预先算好的价格分时才用）：报价偏离平均价的估算，
   * 算法在 utils/price-score.meanDeviationPriceScore。
   * 生产流程由 bid-price-score.service 按项目评标办法算好传入（ScoreOptions.priceScores），不走这里。
   */
  private scorePriceByFormula(
    si: BidScoreItem,
    extractedInfo: any,
    allPrices: number[],
  ): AiScoreItem {
    const maxScore = Number(si.maxScore);
    const base = { scoreItemId: si.id, category: si.category, name: si.name, maxScore };
    const raw = extractedInfo?.quotePrice;
    // 与原来一致：数字、数字字符串都认；认不成有限数的按没有报价
    const parsed = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
    const price = Number.isFinite(parsed) ? parsed : null;

    const estimated = meanDeviationPriceScore(price, allPrices, maxScore);
    if (!estimated) {
      return { ...base, score: 0, reason: '报价数据不足，无法公式计算', confidence: 0 };
    }
    return { ...base, ...estimated, confidence: 0.9 };
  }

  /**
   * 价格项：公式客观分 + LLM 分析层（方案2）
   * - score 由 scorePriceByFormula 公式计算（保留客观性，解决并发基准价）
   * - reason/evidence/priceAnalysis 由 PriceAnalyzerService（procurement price.prompt）生成
   * - LLM 失败 → fallback 公式 reason，不阻塞评分
   * @param base 起点（预先算好的价格分）；不传按估算口径现算
   */
  private async scorePriceWithAnalysis(
    si: BidScoreItem,
    extractedInfo: any,
    requirements: TenderRequirements | null,
    allPrices: number[],
    taskId: string,
    bidSupplierId: string,
    base?: AiScoreItem,
  ): Promise<AiScoreItem> {
    const fallback = base ?? this.scorePriceByFormula(si, extractedInfo, allPrices);

    try {
      const a = await this.priceAnalyzer.analyze(
        extractedInfo,
        requirements,
        taskId,
        bidSupplierId,
      );
      const strategy = a.strategyAssessment;
      return {
        ...fallback,
        reason: a.analysis || fallback.reason,
        evidence: `策略：${strategy?.type ?? '未知'}（置信度 ${(strategy?.confidence ?? 0).toFixed(2)}）；偏离 ${a.deviation ?? '-'}；基准价 ${a.benchmarkPrice ?? '-'}`,
        confidence: strategy?.confidence ?? fallback.confidence,
        priceAnalysis: {
          deviation: a.deviation,
          benchmarkPrice: a.benchmarkPrice,
          priceBreakdown: a.priceBreakdown,
          marketComparison: a.marketComparison,
          strategyAssessment: strategy,
          riskWarning: a.riskWarning,
          analysis: a.analysis,
        },
      };
    } catch (err) {
      this.logger.warn(
        `Price LLM analysis failed for ${si.id}: ${String(err).slice(0, 150)}`,
      );
      return fallback;
    }
  }

  /**
   * 招标要求注入 prompt 的形态：剥离条款哈希 id（stableReqId 的 sha256 切片），
   * 改用全局 1-based 序号 no（资格→技术→商务连续编号），防止 LLM 把哈希原样回填进
   * starredResponse.unmet 造成专家端裸显哈希链（2026-08-18 实测）。
   */
  private requirementsForLlm(
    requirements: TenderRequirements | null,
  ): Record<string, unknown> | null {
    if (!requirements) return null;
    let offset = 0;
    const strip = <T extends { id: string }>(arr: T[]): Array<Omit<T, 'id'> & { no: number }> =>
      arr.map(({ id: _id, ...rest }) => ({ no: ++offset, ...rest }));
    return {
      ...requirements,
      qualificationRequirements: strip(requirements.qualificationRequirements),
      technicalRequirements: strip(requirements.technicalRequirements),
      commercialRequirements: strip(requirements.commercialRequirements),
    };
  }

  /**
   * starredResponse.unmet 收口（第二层防线，prompt 已收口后 LLM 仍可能回填编号）：
   * - 命中条款 id（哈希）→ 回填条款原文 content
   * - 纯哈希形状（8-16 位 hex）未命中 → 丢弃（LLM 幻觉/编造的编号）
   * - 纯序号 #N / N → 回填 requirementsForLlm 对应编号的条款原文
   * - 其余文本原样保留；去重
   */
  private resolveUnmet(
    unmet: unknown,
    requirements: TenderRequirements | null,
  ): string[] {
    if (!Array.isArray(unmet)) return [];
    const byId = new Map<string, string>();
    for (const r of requirements?.qualificationRequirements ?? []) byId.set(r.id, r.content);
    for (const r of requirements?.technicalRequirements ?? []) byId.set(r.id, r.content);
    for (const r of requirements?.commercialRequirements ?? []) byId.set(r.id, r.content);
    const seq = [
      ...(requirements?.qualificationRequirements ?? []).map((r) => r.content),
      ...(requirements?.technicalRequirements ?? []).map((r) => r.content),
      ...(requirements?.commercialRequirements ?? []).map((r) => r.content),
    ];

    const resolved: string[] = [];
    for (const raw of unmet) {
      // 不是文字也不是数字的条目（模型给错了形状）直接跳过
      if (typeof raw !== 'string' && typeof raw !== 'number') continue;
      const u = String(raw).trim();
      if (!u) continue;
      const byIdHit = byId.get(u);
      if (byIdHit) {
        resolved.push(byIdHit);
        continue;
      }
      if (/^[0-9a-f]{8,16}$/i.test(u)) continue; // 未命中的纯哈希 → 丢弃
      const m = u.match(/^#?(\d{1,3})$/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n >= 1 && n <= seq.length) {
          resolved.push(seq[n - 1]);
          continue;
        }
      }
      resolved.push(u);
    }
    return [...new Set(resolved)];
  }

  /** 合并 per-item 结果 + 按 category 聚合（供雷达图）+ 总分 */
  private mergeAndAggregate(
    items: AiScoreItem[],
    overallComment: string,
    starredResponse?: ItemScoreResult['starredResponse'],
  ): ItemScoreResult {
    const categoryTotals: Record<string, { score: number; max: number }> = {};
    let totalScore = 0;
    let totalMax = 0;

    for (const item of items) {
      const cat = item.category;
      if (!categoryTotals[cat]) categoryTotals[cat] = { score: 0, max: 0 };
      categoryTotals[cat].score = Math.round((categoryTotals[cat].score + item.score) * 10) / 10;
      categoryTotals[cat].max += item.maxScore;
      totalScore += item.score;
      totalMax += item.maxScore;
    }
    totalScore = Math.round(totalScore * 10) / 10;

    return {
      scoreItems: items,
      categoryTotals,
      totalScore,
      overallComment: overallComment || `总分 ${totalScore.toFixed(1)}/${totalMax}`,
      starredResponse,
    };
  }
}
