// apps/api/src/ai-bid-analysis/queues/bidder.processor.ocr-attention.spec.ts
import { Test } from '@nestjs/testing';
import { Job } from 'bullmq';
import { BidderProcessor } from './bidder.processor';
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
import { AiReportWriterService } from '../services/ai-report-writer.service';
import { RequirementMatcherService } from '../services/requirement-matcher.service';
import { BidPriceScoreService } from '../services/bid-price-score.service';
import { processFile } from '../utils/file-processor';
import { MAX_INPUT_TOKENS } from '../utils/token-budget';

jest.mock('../utils/file-processor', () => ({
  processFile: jest.fn(),
}));

describe('BidderProcessor — 写入投标人 OCR 来源标记（R-9 行锁事务）', () => {
  function setup(opts?: { txFails?: boolean; initialProvenance?: unknown; liveBidderIds?: string[] }) {
    const queryRaw = jest.fn().mockResolvedValue([{ id: 't1' }]);
    const taskFindUnique = jest.fn().mockResolvedValue({
      aiProvenance: opts?.initialProvenance ?? { model: 'deepseek-v4-flash' },
    });
    const taskUpdate = jest.fn().mockResolvedValue({});
    // 这一任务现有的家（查 id 的那一次）；收尾那一次（不带 id）照旧回「都完成了」
    const liveRows = (opts?.liveBidderIds ?? ['r1']).map((id) => ({ id }));
    const bidderFindMany = jest.fn((args: any) =>
      Promise.resolve(args?.select?.id ? liveRows : [{ status: 'COMPLETED' }]),
    );
    const mockPrisma: any = {
      $transaction: jest.fn(async (fn: any) => {
        if (opts?.txFails) throw new Error('db lock timeout');
        return fn({
          $queryRaw: queryRaw,
          aiBidAnalysisTask: { findUnique: taskFindUnique, update: taskUpdate },
          aiBidderResult: { findMany: bidderFindMany },
        });
      }),
      aiBidderResult: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'r1',
          taskId: 't1',
          bidSupplierId: 's1',
          llmUsage: null,
          task: { id: 't1', projectId: 'p1', requirements: null, scoringCriteriaSnapshot: {} },
          bidSupplier: { id: 's1', supplierName: '甲公司' },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
        findMany: bidderFindMany,
      },
      aiConcordanceResult: { upsert: jest.fn().mockResolvedValue({}) },
      bidScoreItem: { findMany: jest.fn().mockResolvedValue([]) },
      aiBidAnalysisTask: { findUnique: taskFindUnique, update: jest.fn().mockResolvedValue({}) },
    };
    const plaintextFetcher = {
      fetchBidderPlaintext: jest.fn().mockResolvedValue({ buffer: Buffer.from('pdf'), fileId: 'f1' }),
    };
    const bidderExtractor = {
      extract: jest.fn().mockResolvedValue({ keyInfo: {}, extractedInfo: {} }),
    };
    const systemDataAggregator = { aggregate: jest.fn().mockResolvedValue({}) };
    const concordanceVerifier = {
      verify: jest.fn().mockReturnValue({
        overallStatus: 'ok',
        conflictCount: 0,
        warningCount: 0,
        checks: [],
      }),
    };
    const genericItemScorer = {
      score: jest.fn().mockResolvedValue({
        scoreItems: [],
        categoryTotals: {},
        totalScore: 80,
        overallComment: 'ok',
        starredResponse: null,
      }),
    };
    const competitiveAnalysis = {
      analyze: jest.fn().mockResolvedValue({ strengths: [], weaknesses: [], keyObservations: [], overallComment: 'ok' }),
    };
    return {
      mockPrisma,
      queryRaw,
      taskUpdate,
      taskFindUnique,
      bidderFindMany,
      providers: [
        BidderProcessor,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: OcrService, useValue: {} },
        { provide: BidderExtractorService, useValue: bidderExtractor },
        { provide: PlaintextFetcherService, useValue: plaintextFetcher },
        { provide: SystemDataAggregatorService, useValue: systemDataAggregator },
        { provide: ConcordanceVerifierService, useValue: concordanceVerifier },
        { provide: GenericItemScorerService, useValue: genericItemScorer },
        { provide: FraudDetectorService, useValue: { detect: jest.fn() } },
        { provide: ComparativeScoringService, useValue: { score: jest.fn() } },
        { provide: CompetitiveAnalysisService, useValue: competitiveAnalysis },
        { provide: AiReportWriterService, useValue: { writeReport: jest.fn() } },
        { provide: RequirementMatcherService, useValue: { match: jest.fn() } },
        { provide: BidPriceScoreService, useValue: { loadContext: jest.fn(), scoreGroup: jest.fn(), recalculate: jest.fn() } },
      ],
    };
  }

  it('OCR 完成后通过行锁事务把技术标/商务标标记合并进 aiProvenance.ocr.bidders[id]', async () => {
    (processFile as jest.Mock)
      .mockResolvedValueOnce({
        text: 'tech text',
        pageCount: 2,
        pages: [
          { page: 1, text: 'a', engine: 'deepseek' },
          { page: 2, text: 'b', engine: 'local', remediation: 'local_multipass', attention: true },
        ],
      })
      .mockResolvedValueOnce({
        text: 'biz text',
        pageCount: 1,
        pages: [{ page: 1, text: 'c', engine: 'deepseek', remediation: 'strips_red', attention: true }],
      });
    const ctx = setup();
    const mod = await Test.createTestingModule({ providers: ctx.providers }).compile();
    const processor = mod.get(BidderProcessor);

    await processor.process({ data: { bidderResultId: 'r1', taskId: 't1' } } as Job<any>);

    expect(ctx.mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(ctx.queryRaw).toHaveBeenCalledTimes(1);
    expect(ctx.taskUpdate).toHaveBeenCalledWith({
      where: { id: 't1' },
      data: {
        aiProvenance: {
          model: 'deepseek-v4-flash',
          ocr: {
            bidders: {
              r1: {
                technical: [{ page: 2, remediation: 'local_multipass' }],
                business: [{ page: 1, remediation: 'strips_red' }],
              },
            },
          },
        },
      },
    });
  });

  const cleanPages = { text: 'tech text', pageCount: 1, pages: [{ page: 1, text: 'a', engine: 'deepseek' }] };

  async function run(ctx: ReturnType<typeof setup>) {
    const mod = await Test.createTestingModule({ providers: ctx.providers }).compile();
    const processor = mod.get(BidderProcessor);
    await processor.process({ data: { bidderResultId: 'r1', taskId: 't1' } } as Job<any>);
  }

  it('标书里没有要对照原件的页、库里也没有要收拾的旧条目：不开事务', async () => {
    // 多数标书都没有难页：没有东西可写就不去锁任务行
    (processFile as jest.Mock).mockResolvedValue(cleanPages);
    const ctx = setup();
    await run(ctx);
    expect(ctx.mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(ctx.queryRaw).not.toHaveBeenCalled();
    expect(ctx.taskUpdate).not.toHaveBeenCalled();
    expect(ctx.taskFindUnique).toHaveBeenCalledTimes(1);
    // 读一次这一任务现有的家
    expect(ctx.bidderFindMany).toHaveBeenCalledWith({
      where: { taskId: 't1' },
      select: { id: true },
    });
  });

  it('本家这一轮没有标记、上一轮留过：摘掉本家的旧条目', async () => {
    // 单家重试之后识别结果变了：上一轮的标记不能继续显示
    (processFile as jest.Mock).mockResolvedValue(cleanPages);
    const ctx = setup({
      initialProvenance: {
        model: 'deepseek-v4-flash',
        ocr: { bidders: { r1: { technical: [{ page: 5, remediation: 'trim' }], business: [] } } },
      },
    });
    await run(ctx);
    expect(ctx.queryRaw).toHaveBeenCalledTimes(1);
    expect(ctx.taskUpdate).toHaveBeenCalledWith({
      where: { id: 't1' },
      data: { aiProvenance: { model: 'deepseek-v4-flash', ocr: { bidders: {} } } },
    });
  });

  it('写入本家标记时顺手摘掉已经不在这一任务里的家的旧条目', async () => {
    // 「重新分析」会删掉结果行再建新的：旧行的条目留在 aiProvenance 里没人认领
    (processFile as jest.Mock)
      .mockResolvedValueOnce({
        text: 'tech text',
        pageCount: 2,
        pages: [{ page: 1, text: 'a', engine: 'local', remediation: 'local_multipass', attention: true }],
      })
      .mockResolvedValueOnce(cleanPages);
    const ctx = setup({
      initialProvenance: {
        ocr: {
          bidders: {
            'old-row': { technical: [], business: [] },
            r2: { technical: [], business: [{ page: 3, remediation: 'trim' }] },
          },
        },
      },
      liveBidderIds: ['r1', 'r2'],
    });
    await run(ctx);
    expect(ctx.taskUpdate).toHaveBeenCalledWith({
      where: { id: 't1' },
      data: {
        aiProvenance: {
          ocr: {
            bidders: {
              r2: { technical: [], business: [{ page: 3, remediation: 'trim' }] },
              r1: { technical: [{ page: 1, remediation: 'local_multipass' }], business: [] },
            },
          },
        },
      },
    });
  });

  it('查不出这一任务有哪些家时不摘别人的条目', async () => {
    (processFile as jest.Mock)
      .mockResolvedValueOnce({
        text: 'tech text',
        pageCount: 1,
        pages: [{ page: 1, text: 'a', engine: 'local', remediation: 'trim', attention: true }],
      })
      .mockResolvedValueOnce(cleanPages);
    const other = { technical: [], business: [] };
    const ctx = setup({ initialProvenance: { ocr: { bidders: { 'old-row': other } } }, liveBidderIds: [] });
    await run(ctx);
    expect(ctx.taskUpdate).toHaveBeenCalledWith({
      where: { id: 't1' },
      data: {
        aiProvenance: {
          ocr: {
            bidders: {
              'old-row': other,
              r1: { technical: [{ page: 1, remediation: 'trim' }], business: [] },
            },
          },
        },
      },
    });
  });

  it('写入来源标记失败时不拖垮标书分析', async () => {
    (processFile as jest.Mock).mockResolvedValue({
      text: 'tech text',
      pageCount: 1,
      pages: [{ page: 1, text: 'a', engine: 'local', remediation: 'trim', attention: true }],
    });
    const ctx = setup({ txFails: true });
    const mod = await Test.createTestingModule({ providers: ctx.providers }).compile();
    const processor = mod.get(BidderProcessor);

    const res = await processor.process({ data: { bidderResultId: 'r1', taskId: 't1' } } as Job<any>);
    expect(res).toMatchObject({ success: true, bidderResultId: 'r1' });
  });

  it('标书正文超窗、本家没做分析时不写识别来源标记——没有可供对照的分析结果', async () => {
    // 估算系数是每字 0.68 个 token：两个上限的字数必超窗
    (processFile as jest.Mock).mockResolvedValue({
      text: '字'.repeat(MAX_INPUT_TOKENS * 2),
      pageCount: 1,
      pages: [{ page: 1, text: 'a', engine: 'local', remediation: 'local_multipass', attention: true }],
    });
    const ctx = setup();
    const mod = await Test.createTestingModule({ providers: ctx.providers }).compile();
    const processor = mod.get(BidderProcessor);

    const res = await processor.process({ data: { bidderResultId: 'r1', taskId: 't1' } } as Job<any>);

    expect(res).toMatchObject({ skipped: true, reason: 'over_context' });
    expect(ctx.mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(ctx.queryRaw).not.toHaveBeenCalled();
    expect(ctx.taskUpdate).not.toHaveBeenCalled();
  });
});
