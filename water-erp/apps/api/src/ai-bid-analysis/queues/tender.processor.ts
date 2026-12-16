// apps/api/src/ai-bid-analysis/queues/tender.processor.ts
// ★ ERP per-item 重写（Phase 5）：fetchTenderPlaintext → OCR → extract requirements
//   → ScoreCriteriaInferer（推断评分细则）→ 入队 bidderResults（非 procurement 的 bidders）
import { Processor, WorkerHost, InjectQueue } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { AiAnalysisTaskStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { OCR_UNLIMITED_PAGES, OcrService } from '../../local-ai/ocr.service';
import { OCR_SOURCES } from '../../local-ai/ocr-sources';
import { TenderExtractorService } from '../services/tender-extractor.service';
import { ScoreCriteriaInfererService } from '../services/score-criteria-inferer.service';
import { PlaintextFetcherService } from '../services/plaintext-fetcher.service';
import { LlmService } from '../../local-ai/llm.service';
import {
  TENDER_REQUIREMENTS_CHUNK_PROMPT_VERSION,
  TENDER_REQUIREMENTS_PROMPT_VERSION,
} from '../prompts/tender-requirements.prompt';
import { TenderPage } from '../types';
import { QUEUE_NAMES } from './queue.module';
import { processFile } from '../utils/file-processor';
import { UsageSnapshot, createUsageAccumulator, mergeStageUsage } from '../utils/usage-accumulator';
import { failureReasonFor } from '../utils/failure-reason';
import { tenderStages } from '../utils/tender-document-wording';
import { CHUNK_PAGES } from '../utils/tender-chunks';
import { assertInputWithinBudget, estimateInputTokens } from '../utils/token-budget';
import type { AiProvenance } from '../utils/archive-ai-usage';

interface TenderJobData {
  taskId: string;
  /** 重新分析入队时带：采购文件重新识别一遍（补逐页来源），条款不重提 */
  rerun?: boolean;
}

/**
 * 招标条款提取是否按页分块。开关 AI_TENDER_EXTRACT_CHUNK_PAGES：未设 = 开；
 * 非有限数或不大于 0 = 关（回到整份单发）。它是开/关——分块规格（页数、字数、重叠页）是
 * 实测定下的固定值，不随这个数变：填 40 与填 80 一样按固定规格分块。
 */
function tenderChunkExtractionEnabled(): boolean {
  const pages = Number(process.env.AI_TENDER_EXTRACT_CHUNK_PAGES ?? CHUNK_PAGES);
  return Number.isFinite(pages) && pages > 0;
}

/** 招标环节的用量写到任务行的哪一格 */
const TENDER_USAGE_STAGE = 'tenderExtraction';
const tenderUsageWrite = (existing: unknown, snapshot: UsageSnapshot): Prisma.InputJsonValue =>
  mergeStageUsage(existing, TENDER_USAGE_STAGE, snapshot) as Prisma.InputJsonValue;

// lockDuration 10min（与 BidderProcessor 同口径）——避免大采购文件 OCR / 分块条款提取期间
// 触发 BullMQ 默认 30s 锁超时重投。
@Processor(QUEUE_NAMES.TENDER_PROCESSING, {
  lockDuration: 600000,
})
export class TenderProcessor extends WorkerHost {
  private readonly logger = new Logger(TenderProcessor.name);

  constructor(
    private prisma: PrismaService,
    private ocrService: OcrService,
    private tenderExtractor: TenderExtractorService,
    private scoreCriteriaInferer: ScoreCriteriaInfererService,
    private llmService: LlmService,
    private plaintextFetcher: PlaintextFetcherService,
    @InjectQueue(QUEUE_NAMES.BIDDER_PROCESSING)
    private bidderQueue: Queue,
  ) {
    super();
  }

  async process(job: Job<TenderJobData>) {
    const { taskId } = job.data;
    this.logger.log(`Processing tender for task ${taskId}`);

    // 失败时写进任务行的原因按阶段组织：读取招标文件／采购文件 → 提取招标／采购条款 → 保存并启动逐家分析。
    // 称谓按项目的采购方式取（任务行联查 project）：任务行还没读到时拿不到项目，用不带称谓的写法。
    let stages = tenderStages(null);
    let stage = stages.read;
    let task: { llmUsage: unknown } | null = null;
    const usage = createUsageAccumulator();
    try {
      const row = await this.prisma.aiBidAnalysisTask.findUnique({
        where: { id: taskId },
        include: { project: { select: { procurementMethod: true } } },
      });
      if (!row) throw new Error(`Task ${taskId} not found`);
      task = row;
      stages = tenderStages(row.project);
      stage = stages.read;

      await this.updateTaskStatus(taskId, AiAnalysisTaskStatus.TENDER_PROCESSING);

      // 1. 招标/采购文件明文：优先用已存的 tenderText；否则 fetchTenderPlaintext
      // （公告轨 BidDocument / 谈判轨 Redis 配置）→ 按真实扩展名分派提取（docx=mammoth / pdf=pdftotext / 扫描件=OCR）
      let tenderText = row.tenderText ?? null;
      // 改造前的存量任务是「一整页」伪页，同样交给分块器（超长单页由它切片）
      let tenderPages: TenderPage[] | null =
        Array.isArray(row.tenderPages) && row.tenderPages.length > 0
          ? (row.tenderPages as unknown as TenderPage[])
          : null;
      // 重新分析（任务数据带 rerun）：已存的正文也重新识别一遍。逐页来源（哪页是难页、哪页要对照原件）
      // 随识别结果走——上线前建的任务页上没有，只有这条路能补出来；条款不重提（第 2 步只认任务上已有的条款）。
      if (!tenderText || job.data.rerun) {
        const hasStored = !!tenderText;
        try {
          const fetched = await this.plaintextFetcher.fetchTenderPlaintext(row.projectId);
          if (fetched) {
            const tenderDocName = fetched.fileName || 'tender.pdf';
            const ocrResult = await processFile(this.ocrService, fetched.buffer, tenderDocName, OCR_UNLIMITED_PAGES, { source: OCR_SOURCES.aiBidTender, docName: tenderDocName });
            // 认不出字（空正文）不覆盖已存的正文
            if (hasStored && !ocrResult.text.trim()) {
              this.logger.warn(`Task ${taskId}: 重新识别采购文件没有认出文字，沿用已存的正文`);
            } else {
              tenderText = ocrResult.text;
              tenderPages = ocrResult.pages;
            }
          } else if (hasStored) {
            this.logger.warn(`Task ${taskId}: 重新分析时取不到采购文件，沿用已存的正文`);
          } else {
            // 两轨均未就绪（无公告无谈判配置）：跳过招标提取，bidder 处理时降级
            this.logger.warn(`Task ${taskId}: fetchTenderPlaintext 未就绪，跳过招标要求提取`);
          }
        } catch (error) {
          // 逐页来源只是提示：已经有一份正文时，不为补它把整轮分析打失败
          if (!hasStored) throw error;
          this.logger.warn(`Task ${taskId}: 重新识别采购文件失败，沿用已存的正文：${(error as Error).message}`);
        }
      }

      stage = stages.extract;
      // 2. 提取招标要求（qualification/technical/commercial/scoringRules）
      // 只提取采购文件本身。评标中的澄清答疑不并入（2026-12-02 去掉；此前把已回复的澄清拼进提取正文）：
      // 澄清是评委对某一家投标文件的提问，不是对所有供应商的采购要求，并进来会让甲家的答复变成乙家的比对依据，
      // 也不符合「评标按采购文件确定的评标标准和方法进行」。采购文件的澄清、补遗走采购文件附件。
      let requirements: any = row.requirements;
      // 本次实际跑了的提取：chunked=按页分块；single=整份单发；null=没跑（任务已有条款，或两轨均未就绪）
      let extraction: 'chunked' | 'single' | null = null;
      if (tenderText && !requirements) {
        if (tenderPages && tenderChunkExtractionEnabled()) {
          // 按页分块、并发提取、归一合并（上千页的文件整份单发会被模型拒收）；每块的提示词各自过 token 闸。
          requirements = (
            await this.tenderExtractor.extractChunked(tenderPages, taskId, usage.onUsage)
          ).requirements;
          extraction = 'chunked';
        } else {
          // 整份单发（开关关闭，或存量文本没有页数组）：先过 token 闸，超窗在零调用时失败
          const extractionText = tenderPages
            ? tenderPages.map((p) => `【第${p.page}页】\n${p.text}`).join('\n\n')
            : tenderText;
          assertInputWithinBudget(estimateInputTokens(extractionText));
          requirements = await this.tenderExtractor.extract(extractionText, taskId, usage.onUsage);
          extraction = 'single';
        }
        // 后处理：LLM 标注 sourcePage 不可靠（幻觉），改用原文搜索确定页码
        if (requirements && tenderPages) {
          const pageList: TenderPage[] = tenderPages;
          const setPage = (arr: any[]) => arr?.forEach((item: any) => {
            if (typeof item.sourcePage !== 'number' || item.sourcePage < 1) {
              item.sourcePage = 1;
            }
            // 用 content 渐进搜索（降级：40→25→15 字），去掉空白后匹配
            if (item.content && pageList.length > 0) {
              const norm = (s: string) => s.replace(/\s+/g, '');
              const txt = (item.content as string);
              for (const len of [40, 25, 15]) {
                const needle = norm(txt.slice(0, len));
                if (!needle) continue;
                let found = false;
                for (const pg of pageList) {
                  if (pg.text && norm(pg.text).includes(needle)) {
                    item.sourcePage = pg.page;
                    found = true;
                    break;
                  }
                }
                if (found) break;
              }
            }
          });
          setPage(requirements.qualificationRequirements);
          setPage(requirements.technicalRequirements);
          setPage(requirements.commercialRequirements);
        }
      }

      stage = '保存并启动逐家分析';
      // 3. ScoreCriteriaInferer：为缺细则的评分项推断 scoringCriteria（存 snapshot，不回填 BidScoreItem）
      let scoringCriteriaSnapshot: any = row.scoringCriteriaSnapshot;
      if (tenderText && !scoringCriteriaSnapshot) {
        const scoreItems = await this.prisma.bidScoreItem.findMany({
          where: { projectId: row.projectId },
        });
        scoringCriteriaSnapshot = await this.scoreCriteriaInferer.infer(
          taskId,
          scoreItems,
          tenderText,
          requirements,
        );
      }

      // 4. 保存 + 状态 → ANALYZING
      const usageSnapshot = usage.snapshot();
      const data: Prisma.AiBidAnalysisTaskUpdateInput = {
        ...(tenderText ? { tenderText } : {}),
        ...(tenderPages
          ? { tenderPages: tenderPages as unknown as Prisma.InputJsonValue }
          : {}),
        ...(requirements ? { requirements } : {}),
        ...(scoringCriteriaSnapshot
          ? { scoringCriteriaSnapshot }
          : {}),
        status: AiAnalysisTaskStatus.ANALYZING,
      };
      // 只有本次真的跑了提取才留档；没跑（任务已有条款）时不动当初的记录
      if (extraction) {
        data.aiProvenance = {
          model: this.llmService.getModel() ?? undefined,
          ranAt: new Date().toISOString(),
          promptVersions: {
            tenderRequirements:
              extraction === 'chunked'
                ? TENDER_REQUIREMENTS_CHUNK_PROMPT_VERSION
                : TENDER_REQUIREMENTS_PROMPT_VERSION,
          },
        } satisfies AiProvenance;
      }
      if (usageSnapshot.calls > 0) {
        data.llmUsage = tenderUsageWrite(row.llmUsage, usageSnapshot);
      }
      await this.prisma.aiBidAnalysisTask.update({
        where: { id: taskId },
        data,
      });

      // 5. 入队所有 PENDING bidderResults（非 procurement 的 bidders）
      const bidderResults = await this.prisma.aiBidderResult.findMany({
        where: { taskId, status: 'PENDING' },
        select: { id: true },
      });
      for (const br of bidderResults) {
        const jobId = `bidderResult-${br.id}`;
        // F7：add 前强制 remove——BullMQ 对任意保留状态（含 7 天内 completed）的同 id job 静默去重，
        // 不 remove 的话同 id 二次入队会静默 no-op（假成功）
        await this.bidderQueue.remove(jobId).catch(() => {});
        await this.bidderQueue.add(
          'process',
          { bidderResultId: br.id, taskId },
          {
            jobId,
            attempts: 3,
            backoff: { type: 'exponential', delay: 5000 },
            removeOnComplete: { age: 7 * 24 * 3600 },
            removeOnFail: { age: 30 * 24 * 3600 },
          },
        );
      }

      this.logger.log(
        `Tender processed for task ${taskId}, queued ${bidderResults.length} bidderResults`,
      );
      return { success: true, taskId };
    } catch (error) {
      this.logger.error(`Failed tender for task ${taskId} at stage "${stage}": ${error}`);
      // 原始报错只进日志；写进任务行的是给人看的原因，带出错阶段
      const usageSnapshot = usage.snapshot();
      await this.updateTaskStatus(taskId, AiAnalysisTaskStatus.FAILED, {
        failureReason: failureReasonFor(error, stage),
        llmUsage: usageSnapshot.calls > 0 ? tenderUsageWrite(task?.llmUsage, usageSnapshot) : undefined,
      });
      throw error;
    }
  }

  private async updateTaskStatus(
    taskId: string,
    status: AiAnalysisTaskStatus,
    extra?: { failureReason?: string; llmUsage?: Prisma.InputJsonValue },
  ) {
    const data: Prisma.AiBidAnalysisTaskUpdateInput = {
      status,
      // 只有 FAILED 带原因；其余状态一律清空（队列重试回到 TENDER_PROCESSING 时旧原因即清）
      failureReason: status === AiAnalysisTaskStatus.FAILED ? extra?.failureReason ?? null : null,
    };
    if (
      status === AiAnalysisTaskStatus.COMPLETED ||
      status === AiAnalysisTaskStatus.COMPLETED_WITH_ERRORS
    ) {
      data.completedAt = new Date();
    }
    if (extra?.llmUsage) {
      data.llmUsage = extra.llmUsage;
    }
    await this.prisma.aiBidAnalysisTask.update({ where: { id: taskId }, data });
  }
}
