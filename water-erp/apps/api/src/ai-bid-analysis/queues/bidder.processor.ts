// apps/api/src/ai-bid-analysis/queues/bidder.processor.ts
// ★ ERP per-item 重写（Phase 5）：fetchBidderPlaintext → OCR → extract → SystemData
//   → ConcordanceVerifier → GenericItemScorer(per-item) → 更新 bidderResult COMPLETED
// 取代 procurement 的固定 breakdown（technical/commercial/price scorer）流程
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service';
import { OcrService } from '../../local-ai/ocr.service';
import { BidderExtractorService } from '../services/bidder-extractor.service';
import { PlaintextFetcherService } from '../services/plaintext-fetcher.service';
import { SystemDataAggregatorService } from '../services/system-data-aggregator.service';
import { ConcordanceVerifierService } from '../services/concordance-verifier.service';
import { GenericItemScorerService } from '../services/generic-item-scorer.service';
import { FraudDetectorService } from '../services/fraud-detector.service';
import { ComparativeScoringService } from '../services/comparative-scoring.service';
import { CompetitiveAnalysisService } from '../services/competitive-analysis.service';
import { ReportGeneratorService } from '../services/report-generator.service';
import { DocxGeneratorService } from '../services/docx-generator.service';
import { RequirementMatcherService } from '../services/requirement-matcher.service';
import { BidPriceScoreService } from '../services/bid-price-score.service';
import type { PrecomputedPriceScore } from '../services/bid-price-score.service';
import { buildScoringEvidence, NO_REQUIREMENT_EVIDENCE } from '../utils/scoring-evidence';
import { minioClient, MINIO_BUCKET, ensureBucket } from '../../upload/minio.client';
import { AiBidderStatus, Prisma } from '@prisma/client';
import * as crypto from 'crypto';
import { QUEUE_NAMES } from './queue.module';
import { processFile } from '../utils/file-processor';
import { UsageSnapshot, createUsageAccumulator, mergeStageUsage } from '../utils/usage-accumulator';
import { failureReasonFor } from '../utils/failure-reason';
import { MAX_INPUT_TOKENS, estimateInputTokens } from '../utils/token-budget';
import { neutralizeRecommendationText } from '../utils/neutralize';
import { collectGateFailures, resolveQualification } from '../utils/qualification';
import { buildStandardFileName } from '@water-erp/shared';

interface BidderJobData {
  bidderResultId: string;
  taskId: string;
}

/** 投标行上按阶段记用量的两个阶段名 */
const KEY_INFO_USAGE_STAGE = 'keyInfoExtraction';
const MATCH_USAGE_STAGE = 'requirementMatching';
/** 标书正文超窗时的结论：确定的（不是某一步没跑完），所以不带阶段 */
const BIDDER_TOO_LARGE_REASON = '标书文件过大，超出 AI 模型单次处理上限，未做该家 AI 分析';
/** 收尾生成报告出错、又看不出具体原因时写进任务行的那一句（这一步不调模型，不用「AI 分析未完成」） */
const REPORT_FAILURE_FALLBACK = '系统出错，请重新分析；持续失败请联系系统维护人员';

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

// concurrency 默认 2（AI_BID_WORKER_CONCURRENCY 可调）— DeepSeek + rapid OCR 并行；lockDuration 10min 容忍 LLM/OCR 慢
// 水平扩容：直接多开 worker 进程即可（BullMQ 同队列多 worker 天然分担、jobId 去重），见 docs/ops-scaling.md
@Processor(QUEUE_NAMES.BIDDER_PROCESSING, {
  concurrency: Math.max(1, Number(process.env.AI_BID_WORKER_CONCURRENCY) || 2),
  lockDuration: 600000,
})
export class BidderProcessor extends WorkerHost {
  private readonly logger = new Logger(BidderProcessor.name);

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
    private reportGenerator: ReportGeneratorService,
    private docxGenerator: DocxGeneratorService,
    private requirementMatcher: RequirementMatcherService,
    private bidPriceScore: BidPriceScoreService,
  ) {
    super();
  }

  async process(job: Job<BidderJobData>) {
    const { bidderResultId, taskId } = job.data;
    this.logger.log(`Processing bidderResult ${bidderResultId} for task ${taskId}`);

    // 失败时写进投标行的原因按阶段组织：读取标书文件 → 提取标书关键信息 → 评分与报告
    // （条款比对的单批失败本来就被吞掉，不单独成阶段）
    let stage = '读取标书文件';
    let bidderRow: { llmUsage: unknown } | null = null;
    const keyInfoAcc = createUsageAccumulator();
    const matchAcc = createUsageAccumulator();
    try {
      const bidderResult = await this.prisma.aiBidderResult.findUnique({
        where: { id: bidderResultId },
        include: {
          task: true,
          bidSupplier: { select: { id: true, supplierName: true } },
        },
      });
      if (!bidderResult) {
        throw new Error(`投标分析结果不存在或已被删除（id：${bidderResultId}）`);
      }
      bidderRow = bidderResult;

      const bidSupplierId = bidderResult.bidSupplierId;
      const task = bidderResult.task;

      // F7（2026-08-28）认领守卫：确定性 jobId（bidderResult-${id}）下同一行可能被重复投递
      // （残留 job / 并发重试 / add-remove 间隙抢跑）。原子认领 PENDING→OCR_PROCESSING（同时完成
      // 首个状态推进）；认领 0 行 = 已被其它 job 认领或非待处理态（BullMQ 自动重试撞到 FAILED 行也
      // 在此跳过——失败显式化，交人工「单家重试」按钮，不再盲目双跑双写）。
      const claimed = await this.prisma.aiBidderResult.updateMany({
        where: { id: bidderResultId, status: AiBidderStatus.PENDING },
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
      techFileId = tech?.fileId ?? null;
      const techOcr = await processFile(this.ocrService, techBuffer, 'technical.pdf');

      let businessText: string | null = null;
      try {
        const biz = await this.plaintextFetcher.fetchBidderPlaintext(
          bidSupplierId,
          'business',
        );
        const bizBuffer = biz?.buffer ?? Buffer.from('');
        bizFileId = biz?.fileId ?? null;
        bizOcr = await processFile(this.ocrService, bizBuffer, 'business.pdf');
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
          failureReason: BIDDER_TOO_LARGE_REASON,
        });
        // 其余家若都已终态，任务终态要在这里流转
        await this.checkTaskCompletion(taskId);
        return { skipped: true, bidderResultId, reason: 'over_context' };
      }

      stage = '提取标书关键信息';
      // 2. 提取投标单位关键信息（LLM）
      await this.updateBidderStatus(bidderResultId, AiBidderStatus.EXTRACTING);

      const { keyInfo, extractedInfo } = await this.bidderExtractor.extract(
        techOcr.text,
        bidderResult.bidSupplier.supplierName,
        task.requirements as any,
        taskId,
        { onUsage: keyInfoAcc.onUsage },
      );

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

      // 4. GenericItemScorer（per-item 评分）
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

      // 4a. 条款-响应定位（requirementResponses）— 2026-12-02 挪到评分之前（先比对、后评分）：
      //     比对只用到采购文件条款和标书页，不依赖评分结果；失败非致命，记日志后继续（评分拿不到比对证据）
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
      // 没有计算依据也就判不了「配了公式」，模型文字会照常显示——独立评审 2026-12-02）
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

  /**
   * 15.6: 检查任务是否全部终态（COMPLETED/FAILED）
   * - 全部终态 → 横向对比评分（comparativeScoring）+ 串通检测（fraudDetector）+ 更新 task 终态
   */
  private async checkTaskCompletion(taskId: string): Promise<void> {
    const all = await this.prisma.aiBidderResult.findMany({
      where: { taskId },
      select: { status: true },
    });
    const completed = all.filter((r) => r.status === 'COMPLETED');
    const failed = all.filter((r) => r.status === 'FAILED');
    const pending = all.filter((r) => r.status !== 'COMPLETED' && r.status !== 'FAILED');

    if (pending.length > 0) return;

    // ★ 价格重算：首轮 per-item 评分时 bidder 并发处理，collectAllPrices 可能返回空数组
    //   此时所有 bidder 的 keyInfo 已保存，重新用公式计算 PRICE 项
    if (completed.length >= 2) {
      try {
        await this.recalculatePrices(taskId);
      } catch (e) {
        this.logger.warn(`Task ${taskId}: price recalculation failed: ${e}`);
      }
    }

    // ≥2 COMPLETED → 横向对比评分
    if (completed.length >= 2) {
      try {
        this.logger.log(`Task ${taskId}: running comparative scoring (${completed.length} bidders)`);
        await this.comparativeScoring.score(taskId);
      } catch (e) {
        this.logger.warn(`Task ${taskId}: comparative scoring failed: ${e}`);
      }
    }

    // 串通检测（B5）：需要 ≥2 bidder 的 keyInfo/text
    if (completed.length >= 2) {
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

    // B6: 综合报告 + DOCX 导出 — 所有 bidder 终态后生成
    let reportFailureReason: string | null = null;
    if (completed.length >= 2) {
      try {
        this.logger.log(`Task ${taskId}: generating comprehensive report`);
        // 取 task（含 project.name）和已完成的 bidder（含 supplierName）
        const task = await this.prisma.aiBidAnalysisTask.findUnique({
          where: { id: taskId },
          include: { project: { select: { name: true, projectCode: true } } },
        });
        const bidders = await this.prisma.aiBidderResult.findMany({
          where: { taskId, status: 'COMPLETED' },
          include: { bidSupplier: { select: { supplierName: true } } },
        });
        // 读取已保存的 fraudIndicators
        const existingReport = await this.prisma.aiBidReport.findUnique({
          where: { taskId },
          select: { fraudIndicators: true },
        });
        const fraudIndicators = (existingReport?.fraudIndicators as any) ?? null;

        // 生成报告 JSON
        const reportData = await this.reportGenerator.generate(
          task as any,
          bidders as any,
          fraudIndicators,
        );

        // 生成 DOCX buffer
        const docxBuffer = await this.docxGenerator.generate(reportData as any);

        // 上传 DOCX 到 MinIO
        await ensureBucket();
        const docxKey = `reports/${taskId}/ai-bid-analysis-report.docx`;
        await minioClient.putObject(MINIO_BUCKET, docxKey, docxBuffer, docxBuffer.length, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        });
        const sha256 = crypto.createHash('sha256').update(docxBuffer).digest('hex');
        // 文件登记按「同一个键有则更新」。键按任务号写死，对象存储里也是原地覆盖——重新分析、单家重试之后
        // 上一轮的登记还在，新建会撞键的唯一约束（2026-12-02 实录：重新分析后报告不再入库、任务照样显示「分析完成」，
        // 登记上的大小和指纹还停在上一轮）。更新时名称、大小、指纹一并换成这一轮的。
        const reportFile = {
          originalName: buildStandardFileName({
            code: task?.project.projectCode,
            name: task?.project.name,
            tag: task?.project.name ? undefined : taskId,
            docType: '投标文件分析报告',
          }),
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          size: docxBuffer.length,
          sha256,
          category: 'ai_bid_report', // 2026-09-18：专用类目（原 general 无删除保护，回流包/归档引用该报告）
        };
        const fileAsset = await this.prisma.fileAsset.upsert({
          where: { key: docxKey },
          create: { key: docxKey, ...reportFile },
          update: reportFile,
        });

        // 合并 reportData + fraudIndicators + docxFileId → upsert AiBidReport
        await this.prisma.aiBidReport.upsert({
          where: { taskId },
          create: {
            taskId,
            ...reportData,
            fraudIndicators: fraudIndicators ?? undefined,
            docxFileId: fileAsset.id,
          } as any,
          update: {
            ...reportData,
            docxFileId: fileAsset.id,
          } as any,
        });
        this.logger.log(`Task ${taskId}: report + DOCX saved (fileId=${fileAsset.id})`);
      } catch (e) {
        // 报告没生成不能静默：原因写进任务行（评标管理进度卡带出），原始报错只进日志。
        // 这一步不调模型，兜底文案换成贴切的说法（「AI 分析未完成」说的是另一回事——各家的分析结果都在）
        reportFailureReason = failureReasonFor(e, '分析报告生成', REPORT_FAILURE_FALLBACK);
        this.logger.error(`Task ${taskId}: report generation failed: ${e instanceof Error ? e.stack : e}`);
      }
    }

    // 更新 task 终态。有失败家、或报告没生成，都是带着错结束；原因列只放报告的原因（失败家的原因在各家行上），
    // 报告生成了就清掉——单家重试途中任务行还带着上一次的原因
    const hasFailed = failed.length > 0;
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
      `Task ${taskId}: ${finalStatus} (${completed.length} ok, ${failed.length} failed${reportFailureReason ? ', report not generated' : ''})`,
    );
  }

  /**
   * 价格重算：所有 bidder 终态后，用完整的报价集合逐家刷新价格分。
   * 首轮 per-item 评分时 bidder 并发处理，先完成的那家算分时别人可能还没有报价；
   * 现在的算法在 BidPriceScoreService 里（读库、按项目评标办法算），这里只转调。
   */
  private async recalculatePrices(taskId: string): Promise<void> {
    await this.bidPriceScore.recalculate(taskId);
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
