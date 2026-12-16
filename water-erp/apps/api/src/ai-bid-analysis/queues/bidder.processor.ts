// apps/api/src/ai-bid-analysis/queues/bidder.processor.ts
// ★ ERP per-item 重写（Phase 5）：fetchBidderPlaintext → OCR → extract → SystemData
//   → ConcordanceVerifier → GenericItemScorer(per-item) → 更新 bidderResult COMPLETED
// 取代 procurement 的固定 breakdown（technical/commercial/price scorer）流程
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Job } from 'bullmq';
import type Redis from 'ioredis';
import { PrismaService } from '../../prisma/prisma.service';
import { OCR_UNLIMITED_PAGES, OcrService } from '../../local-ai/ocr.service';
import { OCR_SOURCES } from '../../local-ai/ocr-sources';
import { BidderExtractorService } from '../services/bidder-extractor.service';
import { PlaintextFetcherService } from '../services/plaintext-fetcher.service';
import { SystemDataAggregatorService } from '../services/system-data-aggregator.service';
import { ConcordanceVerifierService } from '../services/concordance-verifier.service';
import { GenericItemScorerService } from '../services/generic-item-scorer.service';
import { FraudDetectorService } from '../services/fraud-detector.service';
import { ComparativeScoringService } from '../services/comparative-scoring.service';
import { CompetitiveAnalysisService } from '../services/competitive-analysis.service';
import { AiReportWriterService } from '../services/ai-report-writer.service';
import { RequirementMatcherService } from '../services/requirement-matcher.service';
import { BidPriceScoreService } from '../services/bid-price-score.service';
import type { PrecomputedPriceScore } from '../services/bid-price-score.service';
import { buildScoringEvidence, NO_REQUIREMENT_EVIDENCE } from '../utils/scoring-evidence';
import { AiBidderStatus, Prisma } from '@prisma/client';
import { bidDocumentLabel } from '@water-erp/shared';
import { QUEUE_NAMES } from './queue.module';
import { processFile, UnsupportedBidFormatError } from '../utils/file-processor';
import { UsageSnapshot, createUsageAccumulator, mergeStageUsage } from '../utils/usage-accumulator';
import { failureReasonFor, reportFailureReasonFor } from '../utils/failure-reason';
import { MAX_INPUT_TOKENS, estimateInputTokens } from '../utils/token-budget';
import { neutralizeRecommendationText } from '../utils/neutralize';
import { collectGateFailures, resolveQualification } from '../utils/qualification';
import { collectAttentionPages, nextBidderOcrProvenance } from '../utils/ocr-attention';

interface BidderJobData {
  bidderResultId: string;
  taskId: string;
}

/** 投标行上按阶段记用量的两个阶段名 */
const KEY_INFO_USAGE_STAGE = 'keyInfoExtraction';
const MATCH_USAGE_STAGE = 'requirementMatching';
/** 投递文件正文超窗时的结论：确定的（不是某一步没跑完），所以不带阶段；称谓随项目采购方式切换 */
function bidderTooLargeReason(docLabel: string): string {
  return `${docLabel}过大，超出 AI 模型单次处理上限，未做该家 AI 分析`;
}
/**
 * 把各阶段的用量快照并到投标行既有的 llmUsage 上，返回可直接写入的 JSON 值。
 * 一次应答都没拿到的阶段不写（那一格的旧值不动）；各阶段都没有 → 返回 undefined（不写这一列）。
 */
function mergeBidderUsage(
  existing: unknown,
  stages: Array<[string, UsageSnapshot]>,
): Prisma.InputJsonValue | undefined {
  let merged: Record<string, unknown> | null = null;
  for (const [stage, snapshot] of stages) {
    if (snapshot.calls === 0) continue;
    merged = mergeStageUsage(merged ?? existing, stage, snapshot);
  }
  return (merged ?? undefined) as Prisma.InputJsonValue | undefined;
}

/** 崩溃重投自愈阈值（4 分钟，严格低于 BullMQ 10 分钟 lockDuration − 5 分钟续约间隔）：
 * 存活 worker 每 5 分钟自动续锁不会触发 stalledCounter；仅当 worker 崩溃失锁被 BullMQ 重投时
 * （stalledCounter > 0 / attemptsStarted > 1 / attemptsMade > 0）才进入自愈认领。 */
const BIDDER_STALE_RECLAIM_MS = 4 * 60 * 1000;
const RECLAIMABLE_INTERMEDIATE_STATUSES: AiBidderStatus[] = [
  AiBidderStatus.OCR_PROCESSING,
  AiBidderStatus.OCR_COMPLETED,
  AiBidderStatus.EXTRACTING,
  AiBidderStatus.EXTRACTED,
  AiBidderStatus.CONCORDANCE_CHECKING,
  AiBidderStatus.SCORING,
];

const FINALIZE_LOCK_TTL_SECONDS = 600;
const MAX_FINALIZE_PASSES = 3;
const RELEASE_FINALIZE_LOCK_LUA = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

// concurrency 默认 6（2026-12-13 P1-1 由 2 升至 6，AI_BID_WORKER_CONCURRENCY 可调）— DeepSeek + OCR 并行；
// lockDuration 10min 容忍 LLM/OCR 慢。水平扩容：直接多开 worker 进程即可（BullMQ 同队列多 worker 天然分担、jobId 去重）
@Processor(QUEUE_NAMES.BIDDER_PROCESSING, {
  concurrency: Math.max(1, Number(process.env.AI_BID_WORKER_CONCURRENCY) || 6),
  lockDuration: 600000,
})
export class BidderProcessor extends WorkerHost {
  private readonly logger = new Logger(BidderProcessor.name);
  /** 进程内收尾去重（Minor #5）：concurrency=6 末两家同时结束时合并为一次收尾 */
  private readonly finalizingTasks = new Map<string, Promise<void>>();

  constructor(
    private prisma: PrismaService,
    private ocrService: OcrService,
    private bidderExtractor: BidderExtractorService,
    private plaintextFetcher: PlaintextFetcherService,
    private systemDataAggregator: SystemDataAggregatorService,
    private concordanceVerifier: ConcordanceVerifierService,
    private genericItemScorer: GenericItemScorerService,
    private fraudDetector: FraudDetectorService,
    private comparativeScoring: ComparativeScoringService,
    private competitiveAnalysis: CompetitiveAnalysisService,
    private aiReportWriter: AiReportWriterService,
    private requirementMatcher: RequirementMatcherService,
    private bidPriceScore: BidPriceScoreService,
    @Optional() @Inject('REDIS_CLIENT') private readonly redis?: Redis,
  ) {
    super();
  }

  async process(job: Job<BidderJobData>) {
    const { bidderResultId, taskId } = job.data;
    this.logger.log(`Processing bidderResult ${bidderResultId} for task ${taskId}`);

    // 失败时写进投标行的原因按阶段组织：读取标书/响应文件 → 提取标书/响应文件关键信息 → 评分与报告
    // （条款比对的单批失败本来就被吞掉，不单独成阶段）
    let stage = '读取响应文件';
    let bidderRow: { llmUsage: unknown } | null = null;
    const keyInfoAcc = createUsageAccumulator();
    const matchAcc = createUsageAccumulator();
    try {
      const bidderResult = await this.prisma.aiBidderResult.findUnique({
        where: { id: bidderResultId },
        include: {
          task: { include: { project: { select: { procurementMethod: true } } } },
          bidSupplier: { select: { id: true, supplierName: true } },
        },
      });
      if (!bidderResult) {
        throw new Error(`投标分析结果不存在或已被删除（id：${bidderResultId}）`);
      }
      bidderRow = bidderResult;

      const bidSupplierId = bidderResult.bidSupplierId;
      const task = bidderResult.task;
      const procurementMethod = task.project?.procurementMethod ?? null;
      const docLabel = bidDocumentLabel(procurementMethod);
      stage = `读取${docLabel}`;

      // F7（2026-08-28）+ P1-2（2026-12-13）+ Critical #3 认领守卫：
      // - 首次投递（未失锁且首次启动）：严格只认领 PENDING→OCR_PROCESSING，防同 jobId 并发抢跑；
      // - BullMQ 崩溃/异常重投：worker SIGKILL/OOM 失锁重入队时 attemptsMade 仍为 0，
      //   须同时检测 stalledCounter > 0 || attemptsStarted > 1 || attemptsMade > 0，
      //   放行 PENDING 或停滞超 4 分钟的中间处理态自愈（终态 COMPLETED/FAILED 仍不被认领）。
      const isRedelivery =
        (job.stalledCounter ?? 0) > 0 ||
        (job.attemptsStarted ?? 0) > 1 ||
        (job.attemptsMade ?? 0) > 0;
      const claimWhere = isRedelivery
        ? {
            id: bidderResultId,
            OR: [
              { status: AiBidderStatus.PENDING },
              {
                status: { in: RECLAIMABLE_INTERMEDIATE_STATUSES },
                updatedAt: { lt: new Date(Date.now() - BIDDER_STALE_RECLAIM_MS) },
              },
            ],
          }
        : { id: bidderResultId, status: AiBidderStatus.PENDING };
      const claimed = await this.prisma.aiBidderResult.updateMany({
        where: claimWhere,
        data: { status: AiBidderStatus.OCR_PROCESSING },
      });
      if (claimed.count === 0) {
        this.logger.warn(`bidderResult ${bidderResultId} 非 PENDING（已被认领或已终态），跳过本次投递`);
        return { skipped: true, bidderResultId };
      }

      // Task 4: 外层声明 fileId / bizOcr，Task 7 matcher 将消费它们做跳转定位
      let bizOcr: any = null;
      let techFileId: string | null = null;
      let bizFileId: string | null = null;

      // 1. fetchBidderPlaintext（technical + business）→ OCR（状态已由认领守卫置 OCR_PROCESSING）

      const tech = await this.plaintextFetcher.fetchBidderPlaintext(
        bidSupplierId,
        'technical',
      );
      const techBuffer = tech?.buffer ?? Buffer.from('');
      const techFileName = tech?.fileName?.trim() || 'technical.pdf';
      techFileId = tech?.fileId ?? null;
      let techOcr: Awaited<ReturnType<typeof processFile>>;
      try {
        techOcr = await processFile(this.ocrService, techBuffer, techFileName, OCR_UNLIMITED_PAGES, { source: OCR_SOURCES.aiBidBidder, docName: `${bidderResult.bidSupplier.supplierName}·技术标` });
      } catch (err) {
        // 存量压缩包或改后缀假 PDF 属于确定性格式不支持——直接落 FAILED 写明中文原因，不消耗队列 3 次重试
        if (err instanceof UnsupportedBidFormatError) {
          this.logger.warn(
            `bidderResult ${bidderResultId}: 技术标格式不支持自动解析（file=${techFileName}）：${err.message}`,
          );
          await this.updateBidderStatus(bidderResultId, AiBidderStatus.FAILED, {
            failureReason: err.message,
          });
          await this.checkTaskCompletion(taskId);
          return { skipped: true, bidderResultId, reason: 'unsupported_format' };
        }
        throw err;
      }

      let businessText: string | null = null;
      try {
        const biz = await this.plaintextFetcher.fetchBidderPlaintext(
          bidSupplierId,
          'business',
        );
        const bizBuffer = biz?.buffer ?? Buffer.from('');
        const bizFileName = biz?.fileName?.trim() || 'business.pdf';
        bizFileId = biz?.fileId ?? null;
        bizOcr = await processFile(this.ocrService, bizBuffer, bizFileName, OCR_UNLIMITED_PAGES, { source: OCR_SOURCES.aiBidBidder, docName: `${bidderResult.bidSupplier.supplierName}·商务标` });
        businessText = bizOcr.text;
      } catch (e) {
        this.logger.warn(
          `bidderResult ${bidderResultId}: business file OCR skipped: ${(e as Error).message}`,
        );
      }

      await this.updateBidderStatus(bidderResultId, AiBidderStatus.OCR_COMPLETED);

      // 识别之后、提取之前：标书正文超窗 → 确定性跳过（FAILED + 原因），不再吃队列的 3 次重试。
      // 关键信息提取是整份单发，超窗的标书必被模型拒收；不在这里设「识别前按文件字节预闸」（PDF 字节与文本长度无关）。
      if (estimateInputTokens(techOcr.text) > MAX_INPUT_TOKENS) {
        this.logger.warn(
          `bidderResult ${bidderResultId}: 标书正文超出模型单次处理上限（估计 ${estimateInputTokens(techOcr.text)} tokens），未做本家 AI 分析`,
        );
        await this.updateBidderStatus(bidderResultId, AiBidderStatus.FAILED, {
          failureReason: bidderTooLargeReason(docLabel),
        });
        // 其余家若都已终态，任务终态要在这里流转
        await this.checkTaskCompletion(taskId);
        return { skipped: true, bidderResultId, reason: 'over_context' };
      }

      await this.recordBidderOcrAttention(taskId, bidderResultId, techOcr.pages, bizOcr?.pages);

      stage = `提取${docLabel}关键信息`;
      // 2. 并行执行：提取投标单位关键信息（LLM） + 条款-响应定位（P1-1：二者仅依赖采购文件与标书正文，
      //    互无数据依赖，并行后均在评分前完成；条款比对失败非致命，不影响提取落库与后续评分）
      await this.updateBidderStatus(bidderResultId, AiBidderStatus.EXTRACTING);

      const extractPromise = this.bidderExtractor.extract(
        techOcr.text,
        bidderResult.bidSupplier.supplierName,
        task.requirements as any,
        taskId,
        { onUsage: keyInfoAcc.onUsage },
      );

      const matchPromise = (async (): Promise<{
        requirementResponses: any[];
        requirementEvidence: string;
      }> => {
        let requirementResponses: any[] = [];
        let requirementEvidence: string = NO_REQUIREMENT_EVIDENCE;
        try {
          const techPages = (techOcr.pages ?? []).map((p: any) => ({
            file: 'technical',
            page: p.page,
            text: p.text,
          }));
          const bizPages =
            businessText && bizOcr?.pages
              ? (bizOcr.pages ?? []).map((p: any) => ({
                  file: 'business',
                  page: p.page,
                  text: p.text,
                }))
              : [];
          if (task.requirements) {
            requirementResponses = await this.requirementMatcher.match(
              task.requirements as any,
              [...techPages, ...bizPages],
              { technical: techFileId, business: bizFileId },
              taskId,
              matchAcc.onUsage,
            );
            requirementEvidence = buildScoringEvidence({
              requirements: task.requirements as any,
              responses: requirementResponses,
              fileIds: { technical: techFileId, business: bizFileId },
            });
          }
        } catch (e) {
          this.logger.warn(
            `bidderResult ${bidderResultId}: requirement matching failed: ${(e as Error).message.slice(0, 150)}`,
          );
        }
        return { requirementResponses, requirementEvidence };
      })();

      // Important #7：allSettled 确保 extract 提前报错时等待并行 match 落定再落库 llmUsage 并抛出，
      // 避免后台孤儿 LLM 调用跨入 BullMQ 重试占用并发槽位或造成用量统计不确定性
      const [extractOutcome, matchOutcome] = await Promise.allSettled([
        extractPromise,
        matchPromise,
      ]);
      if (extractOutcome.status === 'rejected') {
        throw extractOutcome.reason;
      }
      const { keyInfo, extractedInfo } = extractOutcome.value;
      const { requirementResponses, requirementEvidence } =
        matchOutcome.status === 'fulfilled'
          ? matchOutcome.value
          : { requirementResponses: [], requirementEvidence: NO_REQUIREMENT_EVIDENCE };

      const keyInfoUsage = mergeBidderUsage(bidderResult.llmUsage, [
        [KEY_INFO_USAGE_STAGE, keyInfoAcc.snapshot()],
      ]);
      await this.prisma.aiBidderResult.update({
        where: { id: bidderResultId },
        data: {
          technicalText: techOcr.text,
          businessText,
          extractedInfo: extractedInfo as any,
          keyInfo: keyInfo as any,
          ...(keyInfoUsage ? { llmUsage: keyInfoUsage } : {}),
        },
      });
      // 后面的阶段往同一个对象上续写；提取没回报用量时沿用行上原值
      const usageAfterKeyInfo: unknown = keyInfoUsage ?? bidderResult.llmUsage;

      await this.updateBidderStatus(bidderResultId, AiBidderStatus.EXTRACTED);

      stage = '评分与报告';

      // 3. SystemData 聚合 + 双源一致性校验
      await this.updateBidderStatus(
        bidderResultId,
        AiBidderStatus.CONCORDANCE_CHECKING,
      );

      const systemData = await this.systemDataAggregator.aggregate(bidSupplierId);
      const concordance = this.concordanceVerifier.verify(
        systemData,
        keyInfo as any,
        procurementMethod,
      );

      await this.prisma.aiConcordanceResult.upsert({
        where: { bidderResultId },
        create: {
          taskId,
          bidderResultId,
          overallStatus: concordance.overallStatus,
          conflictCount: concordance.conflictCount,
          warningCount: concordance.warningCount,
          checkedFields: concordance.checks as any,
        },
        update: {
          overallStatus: concordance.overallStatus,
          conflictCount: concordance.conflictCount,
          warningCount: concordance.warningCount,
          checkedFields: concordance.checks as any,
          generatedAt: new Date(),
        },
      });

      // 一致性 → 评分影响（方案 7.3）：报价 conflict → PRICE 项 0 分
      const priceConflict = concordance.checks.some(
        (c) => c.field === 'price' && c.status === 'conflict',
      );

      // 4. GenericItemScorer（per-item 评分；条款比对结果已于步骤 2 与提取并行完成）
      await this.updateBidderStatus(bidderResultId, AiBidderStatus.SCORING);

      const scoreItems = await this.prisma.bidScoreItem.findMany({
        where: { projectId: task.projectId },
      });
      // 合并评分细则：管理员填（BidScoreItem.scoringCriteria）+ AI 推断（task.scoringCriteriaSnapshot）
      const snapshot = (task.scoringCriteriaSnapshot ?? {}) as Record<
        string,
        { scoringCriteria?: string; evidenceHint?: string }
      >;
      const itemsWithCriteria = scoreItems.map((si) => ({
        ...si,
        scoringCriteria: si.scoringCriteria || snapshot[si.id]?.scoringCriteria || null,
        evidenceHint: si.evidenceHint || snapshot[si.id]?.evidenceHint || null,
      }));

      // 4b. 价格分：按项目评标办法算好交给评分器（官方同一个公式引擎；没配公式才估算）。
      //     报价一致性冲突时不读价格（下面把 PRICE 项置 0）；读取出错不拖垮本家——先按兜底评分，收尾重算会补上。
      const priceScores: Record<string, PrecomputedPriceScore> = {};
      let allBidderPrices: number[] = [];
      const priceItemRows = itemsWithCriteria.filter((si) => si.category === 'PRICE');
      if (!priceConflict && priceItemRows.length > 0) {
        try {
          const priceContext = await this.bidPriceScore.loadContext(taskId);
          allBidderPrices = priceContext.benchmarkPricesWan;
          // 各价格项的满分一起交给它：合计按官方算法算，再分摊到各项
          const group = this.bidPriceScore.scoreGroup(
            priceContext,
            bidderResultId,
            priceItemRows.map((si) => Number(si.maxScore)),
          );
          priceItemRows.forEach((si, i) => {
            priceScores[si.id] = group[i];
          });
        } catch (e) {
          this.logger.warn(
            `bidderResult ${bidderResultId}: 价格分没有算成，先按估算评分，收尾重算时补上：${(e as Error).message.slice(0, 150)}`,
          );
        }
      }

      const scoreResult = await this.genericItemScorer.score(
        itemsWithCriteria,
        extractedInfo,
        task.requirements as any,
        taskId,
        bidderResultId,
        priceConflict ? [] : allBidderPrices, // 报价冲突时不给基准（PRICE 项 0 分）
        { priceScores, requirementEvidence },
      );

      // 报价冲突：覆盖 PRICE 项为 0（方案 7.3）。这一项由程序定——冲突时模型没读到报价，
      // 它写的那一层证据与报价分析一并去掉（与「未计价格分」同款；留着的话出字规则认不出这是程序结论，
      // 没有计算依据也就判不了「分数是程序按评标办法算的」，模型文字会照常显示——独立评审 2026-12-02）
      if (priceConflict) {
        scoreResult.scoreItems = scoreResult.scoreItems.map((si) =>
          si.category === 'PRICE'
            ? { ...si, score: 0, reason: '报价一致性冲突，该项 0 分', evidence: '', confidence: 1, priceAnalysis: undefined }
            : si,
        );
        scoreResult.categoryTotals.PRICE = { score: 0, max: scoreResult.categoryTotals.PRICE?.max ?? 0 };
        scoreResult.totalScore = scoreResult.scoreItems.reduce((a, b) => a + b.score, 0);
      }

      // 5. 资格判定（资质 conflict、资格类审查项判不通过、★实质性条款未响应、响应类审查项判不通过 → 不通过）。
      //    结论只往「审查项 → 资格」一个方向走，门没过时不回头改审查项的结论（2026-12-02 用户裁定）
      const qualConflict = concordance.checks.some(
        (c) => c.field === 'qualification' && c.status === 'conflict',
      );
      const decision = resolveQualification({
        qualConflict,
        starredResponse: scoreResult.starredResponse as
          | { allMet?: boolean; unmet?: string[]; pending?: string[] }
          | null
          | undefined,
        concordanceConflictCount: concordance.conflictCount,
        concordanceWarningCount: concordance.warningCount,
        gateFailures: collectGateFailures(scoreResult.scoreItems),
      });
      const { qualificationStatus, riskLevel, autoNote } = decision;

      // 6. 竞争分析：正向依据 + 需关注事项（LLM）
      let strengths: any[] = [];
      let weaknesses: any[] = [];
      let keyObservations: string[] = [];
      let competitiveComment = scoreResult.overallComment;
      try {
        // 将 per-item categoryTotals 映射为 competitive analysis 期望的三维 scores
        const catScores = scoreResult.categoryTotals ?? {};
        const compScores = {
          technical: catScores.TECHNICAL ?? { score: 0, max: 0 },
          commercial: {
            score: (catScores.BUSINESS?.score ?? 0) + (catScores.QUALIFICATION?.score ?? 0),
            max: (catScores.BUSINESS?.max ?? 0) + (catScores.QUALIFICATION?.max ?? 0),
          },
          price: catScores.PRICE ?? { score: 0, max: 0 },
        };
        const compResult = await this.competitiveAnalysis.analyze(
          bidderResult.bidSupplier.supplierName,
          scoreResult.totalScore,
          compScores,
          keyInfo as any,
          taskId,
          bidderResultId,
        );
        strengths = compResult.strengths;
        weaknesses = compResult.weaknesses;
        keyObservations = compResult.keyObservations;
        competitiveComment = compResult.overallComment || scoreResult.overallComment;
        this.logger.log(
          `bidderResult ${bidderResultId}: competitive analysis done (${strengths.length}S, ${weaknesses.length}W)`,
        );
      } catch (e) {
        this.logger.warn(
          `bidderResult ${bidderResultId}: competitive analysis LLM failed, using score-only comment: ${(e as Error).message.slice(0, 150)}`,
        );
      }

      // （条款-响应定位已于 2026-12-02 挪到评分之前，见 4a）

      const finalUsage = mergeBidderUsage(usageAfterKeyInfo, [[MATCH_USAGE_STAGE, matchAcc.snapshot()]]);
      await this.prisma.aiBidderResult.update({
        where: { id: bidderResultId },
        data: {
          ...(finalUsage ? { llmUsage: finalUsage } : {}),
          systemInfo: systemData as any,
          scoreItems: scoreResult.scoreItems as any,
          categoryTotals: scoreResult.categoryTotals as any,
          starredResponse: scoreResult.starredResponse as any,
          totalScore: scoreResult.totalScore,
          overallComment: autoNote
            ? `${neutralizeRecommendationText(competitiveComment)}\n${autoNote}`
            : neutralizeRecommendationText(competitiveComment),
          qualificationStatus,
          riskLevel,
          riskAnalysis: {
            concordanceStatus: concordance.overallStatus,
            conflictCount: concordance.conflictCount,
            warningCount: concordance.warningCount,
          } as any,
          strengths: strengths as any,
          weaknesses: weaknesses as any,
          competitiveAnalysis: {
            strengths,
            weaknesses,
            keyObservations,
          } as any,
          requirementResponses: requirementResponses as any,
          status: AiBidderStatus.COMPLETED,
          processedAt: new Date(),
        },
      });

      this.logger.log(
        `bidderResult ${bidderResultId} COMPLETED: totalScore=${scoreResult.totalScore}, concordance=${concordance.overallStatus}`,
      );

      // 15.6: 检查全部终态 → 触发横向评分 + 更新 task 终态
      await this.checkTaskCompletion(taskId);

      return { success: true, bidderResultId, totalScore: scoreResult.totalScore };
    } catch (error) {
      this.logger.error(`Failed bidderResult ${bidderResultId} at stage "${stage}": ${error}`);
      // 原始报错只进日志；写进投标行的是给人看的原因，带出错阶段。已花掉的用量一并落库
      await this.updateBidderStatus(bidderResultId, AiBidderStatus.FAILED, {
        failureReason: failureReasonFor(error, stage),
        llmUsage: mergeBidderUsage(bidderRow?.llmUsage, [
          [KEY_INFO_USAGE_STAGE, keyInfoAcc.snapshot()],
          [MATCH_USAGE_STAGE, matchAcc.snapshot()],
        ]),
      });
      // 15.6: 即使失败也检查任务终态（部分失败容忍）
      await this.checkTaskCompletion(taskId);
      throw error;
    }
  }

  private async readFinalizationSnapshot(taskId: string): Promise<{
    completedCount: number;
    failedCount: number;
    pendingCount: number;
    fingerprint: string;
  }> {
    const all = await this.prisma.aiBidderResult.findMany({
      where: { taskId },
      select: { id: true, status: true, updatedAt: true },
    });
    let completedCount = 0;
    let failedCount = 0;
    let pendingCount = 0;
    const parts: string[] = [];
    for (const r of all) {
      if (r.status === 'COMPLETED') completedCount += 1;
      else if (r.status === 'FAILED') failedCount += 1;
      else pendingCount += 1;
      const ts = r.updatedAt ? new Date(r.updatedAt).getTime() : 0;
      parts.push(`${r.id ?? ''}:${r.status}:${ts}`);
    }
    parts.sort();
    return { completedCount, failedCount, pendingCount, fingerprint: parts.join('|') };
  }

  private async isTaskAlreadyFinalized(taskId: string): Promise<boolean> {
    if (!this.prisma.aiBidAnalysisTask?.findUnique) return false;
    const row = await this.prisma.aiBidAnalysisTask.findUnique({
      where: { id: taskId },
      select: { completedAt: true },
    });
    return Boolean(row?.completedAt);
  }

  /**
   * 15.6 + Minor #5 + 评审 I-1/I-2/M-2: 检查任务是否全部终态（COMPLETED/FAILED）
   * - 全部终态 → 进程内单胜者合并 + 可选 Redis 分布式锁 + 锁内 completedAt/快照复查（防收尾期间重试写过时终态及迟到 worker 重复收尾）
   */
  private async checkTaskCompletion(taskId: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const initial = await this.readFinalizationSnapshot(taskId);
      if (initial.pendingCount > 0) return;

      const inflight = this.finalizingTasks.get(taskId);
      if (inflight) {
        this.logger.log(`Task ${taskId}: finalization already running in-process, awaiting active run`);
        // M-2：隔离主收尾异常，避免其余已 COMPLETED 的并发投标行被 catch 覆写为 FAILED
        let inflightFailed = false;
        await inflight.catch(() => { inflightFailed = true; });
        if (inflightFailed) return;
        // 若上一轮因收尾中途检测到单家重试而放弃写 completedAt，本家作为刚完成的重试家补跑一次收尾
        if (await this.isTaskAlreadyFinalized(taskId)) return;
        continue;
      }

      const run = this.runTaskFinalization(taskId).finally(() => {
        this.finalizingTasks.delete(taskId);
      });
      this.finalizingTasks.set(taskId, run);
      await run;
      return;
    }
  }

  private async runTaskFinalization(taskId: string): Promise<void> {
    const lockKey = `ai-bid:finalize-lock:${taskId}`;
    const lockToken = randomUUID();
    let lockAcquired = false;
    if (this.redis) {
      try {
        const res = await this.redis.set(lockKey, lockToken, 'EX', FINALIZE_LOCK_TTL_SECONDS, 'NX');
        if (res !== 'OK') {
          this.logger.log(`Task ${taskId}: finalization lock held by another worker, skipping duplicate`);
          return;
        }
        lockAcquired = true;
      } catch (e) {
        // Redis 瞬时异常时降级放行，避免任务滞留 ANALYZING
        this.logger.warn(`Task ${taskId}: finalize lock acquire failed, proceeding fail-open: ${e}`);
      }
    }

    try {
      for (let pass = 0; pass < MAX_FINALIZE_PASSES; pass++) {
        // I-2：锁内复查 completedAt——迟到 worker 在首家释放锁后才进锁时直接跳过，防重复收尾
        if (await this.isTaskAlreadyFinalized(taskId)) {
          this.logger.log(`Task ${taskId}: already finalized (completedAt set), skipping duplicate`);
          return;
        }

        const before = await this.readFinalizationSnapshot(taskId);
        if (before.pendingCount > 0) return;
        const { completedCount } = before;

        // ★ 价格重算：首轮 per-item 评分时 bidder 并发处理，collectAllPrices 可能返回空数组
        //   此时所有 bidder 的 keyInfo 已保存，重新用公式计算 PRICE 项
        if (completedCount >= 2) {
          try {
            await this.recalculatePrices(taskId);
          } catch (e) {
            this.logger.warn(`Task ${taskId}: price recalculation failed: ${e}`);
          }
        }

        // ≥2 COMPLETED → 横向对比评分
        if (completedCount >= 2) {
          try {
            this.logger.log(`Task ${taskId}: running comparative scoring (${completedCount} bidders)`);
            await this.comparativeScoring.score(taskId);
          } catch (e) {
            this.logger.warn(`Task ${taskId}: comparative scoring failed: ${e}`);
          }
        }

        // 串通检测（B5）：需要 ≥2 bidder 的 keyInfo/text
        if (completedCount >= 2) {
          try {
            this.logger.log(`Task ${taskId}: running fraud detection`);
            const bidderData = await this.prisma.aiBidderResult.findMany({
              where: { taskId, status: 'COMPLETED' },
              select: { id: true, keyInfo: true, technicalText: true, bidSupplier: { select: { supplierName: true } } },
            });
            const fraudIndicators = await this.fraudDetector.detect(
              bidderData.map((b) => ({
                id: b.id,
                name: b.bidSupplier.supplierName,
                keyInfo: b.keyInfo as any,
                text: b.technicalText ?? undefined,
              })),
            );
            // 存入 AiBidReport
            await this.prisma.aiBidReport.upsert({
              where: { taskId },
              create: { taskId, fraudIndicators: fraudIndicators as any },
              update: { fraudIndicators: fraudIndicators as any },
            });
            this.logger.log(`Task ${taskId}: fraud detection done, risk=${fraudIndicators.riskLevel}, indicators=${fraudIndicators.indicators.length}`);
          } catch (e) {
            this.logger.warn(`Task ${taskId}: fraud detection failed: ${e}`);
          }
        }

        // B6: 综合报告 + DOCX 导出 — 所有 bidder 终态后生成。怎么写在 AiReportWriterService
        //（:3007 的「重新生成报告」与这里共用同一个服务——2026-12-03）
        let reportFailureReason: string | null = null;
        if (completedCount >= 2) {
          try {
            this.logger.log(`Task ${taskId}: generating comprehensive report`);
            const { fileAssetId } = await this.aiReportWriter.writeReport(taskId);
            this.logger.log(`Task ${taskId}: report + DOCX saved (fileId=${fileAssetId})`);
          } catch (e) {
            // 报告没生成不能静默：原因写进任务行（评标管理进度卡带出），原始报错只进日志。
            // 这一步不调模型，兜底文案是贴切的说法（「AI 分析未完成」说的是另一回事——各家的分析结果都在）
            reportFailureReason = reportFailureReasonFor(e);
            this.logger.error(`Task ${taskId}: report generation failed: ${e instanceof Error ? e.stack : e}`);
          }
        }

        // I-1：落终态前复查投标行快照——若收尾期间触发了单家重试：
        // - 仍有 PENDING → 放弃写过时终态（保留 completedAt=null，交由重试完成家收尾）
        // - 重试家已先完成致快照变更 → 不写过时结果，用最新全量终态重跑一轮收尾（至多 MAX_FINALIZE_PASSES 轮）
        const after = await this.readFinalizationSnapshot(taskId);
        if (after.pendingCount > 0) {
          this.logger.log(
            `Task ${taskId}: bidder retry in progress during finalization (pending=${after.pendingCount}), skipping stale terminal write`,
          );
          return;
        }
        if (after.fingerprint !== before.fingerprint && pass + 1 < MAX_FINALIZE_PASSES) {
          this.logger.log(
            `Task ${taskId}: bidder snapshot changed during finalization (pass ${pass + 1}/${MAX_FINALIZE_PASSES}), re-running with fresh results`,
          );
          continue;
        }

        // 更新 task 终态。有失败家、或报告没生成，都是带着错结束；原因列只放报告的原因（失败家的原因在各家行上），
        // 报告生成了就清掉——单家重试途中任务行还带着上一次的原因
        const hasFailed = after.failedCount > 0;
        const finalStatus = hasFailed || reportFailureReason ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED';
        await this.prisma.aiBidAnalysisTask.update({
          where: { id: taskId },
          data: {
            status: finalStatus,
            completedAt: new Date(),
            failureReason: reportFailureReason,
          },
        });
        this.logger.log(
          `Task ${taskId}: ${finalStatus} (${after.completedCount} ok, ${after.failedCount} failed${reportFailureReason ? ', report not generated' : ''})`,
        );
        return;
      }
    } finally {
      if (lockAcquired && this.redis) {
        await this.redis.eval(RELEASE_FINALIZE_LOCK_LUA, 1, lockKey, lockToken).catch(() => {});
      }
    }
  }

  /**
   * 价格重算：所有 bidder 终态后，用完整的报价集合逐家刷新价格分。
   * 首轮 per-item 评分时 bidder 并发处理，先完成的那家算分时别人可能还没有报价；
   * 现在的算法在 BidPriceScoreService 里（读库、按项目评标办法算），这里只转调。
   */
  private async recalculatePrices(taskId: string): Promise<void> {
    await this.bidPriceScore.recalculate(taskId);
  }

  private async recordBidderOcrAttention(
    taskId: string,
    bidderResultId: string,
    techPages: unknown,
    bizPages: unknown,
  ): Promise<void> {
    const marks = {
      technical: collectAttentionPages(techPages),
      business: collectAttentionPages(bizPages),
    };
    // 写之前要读的两样：任务行上现有的 aiProvenance、这一任务现有的结果行（判定哪些条目已经没人认领）
    const readState = async (db: Pick<Prisma.TransactionClient, 'aiBidAnalysisTask' | 'aiBidderResult'>) => {
      const [row, live] = await Promise.all([
        db.aiBidAnalysisTask.findUnique({ where: { id: taskId }, select: { aiProvenance: true } }),
        db.aiBidderResult.findMany({ where: { taskId }, select: { id: true } }),
      ]);
      return {
        // 任务行不在了：undefined（与 aiProvenance 为空区分开）
        provenance: (row ? row.aiProvenance : undefined) as unknown,
        liveIds: new Set(live.map((r) => r.id).filter((id): id is string => typeof id === 'string')),
      };
    };
    try {
      if (marks.technical.length === 0 && marks.business.length === 0) {
        // 多数标书都没有要对照原件的页：库里也没有要收拾的旧条目，就不去锁任务行
        const state = await readState(this.prisma);
        if (state.provenance === undefined) return;
        if (nextBidderOcrProvenance(state.provenance, bidderResultId, marks, state.liveIds) === state.provenance) {
          return;
        }
      }
      await this.prisma.$transaction(async (tx) => {
        // R-9：金仓 jsonb_set 缺中间键时静默返回原值，改用行锁 + 读改写（PG 与金仓一致）
        await tx.$queryRaw`SELECT id FROM "ai_bid_analysis_tasks" WHERE id = ${taskId} FOR UPDATE`;
        const state = await readState(tx);
        if (state.provenance === undefined) return;
        const next = nextBidderOcrProvenance(state.provenance, bidderResultId, marks, state.liveIds);
        if (next === state.provenance) return;
        await tx.aiBidAnalysisTask.update({
          where: { id: taskId },
          data: { aiProvenance: next as Prisma.InputJsonValue },
        });
      });
    } catch (e) {
      this.logger.warn(
        `bidderResult ${bidderResultId}: 写入识别来源标记失败（不影响分析）：${(e as Error).message}`,
      );
    }
  }

  private async updateBidderStatus(
    bidderResultId: string,
    status: AiBidderStatus,
    extra?: { failureReason?: string; llmUsage?: Prisma.InputJsonValue },
  ) {
    const data: Prisma.AiBidderResultUpdateInput = {
      status,
      // 只有 FAILED 带原因；其余状态一律清空（重试回到处理中时旧原因即清）
      failureReason: status === AiBidderStatus.FAILED ? extra?.failureReason ?? null : null,
    };
    if (extra?.llmUsage) {
      data.llmUsage = extra.llmUsage;
    }
    await this.prisma.aiBidderResult.update({ where: { id: bidderResultId }, data });
  }
}
