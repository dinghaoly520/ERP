// apps/api/src/ai-bid-analysis/queues/bidder.processor.spec.ts
// recalculatePrices priceConflict 保护：一致性冲突置 0 的 PRICE 不应被公式重算
import { Test } from '@nestjs/testing';
import { ServiceUnavailableException } from '@nestjs/common';
import { Job } from 'bullmq';
import { LlmHttpError, LlmUsage } from '../../local-ai/llm.service';
import { CHINESE_TOKEN_DENSITY, MAX_INPUT_TOKENS, estimateInputTokens } from '../utils/token-budget';
import { processFile } from '../utils/file-processor';
import { BidderProcessor } from './bidder.processor';
import { priceItemText } from '@water-erp/shared';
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
import { PriceFormulaService } from '../../bid/price-formula.service';
import { NO_REQUIREMENT_EVIDENCE } from '../utils/scoring-evidence';

// 文件识别可按用例替换；默认转调真实实现——上面两个既有 describe 走的就是真实实现
jest.mock('../utils/file-processor', () => {
  const actual = jest.requireActual('../utils/file-processor');
  return {
    ...actual,
    processFile: jest.fn((...args: unknown[]) => actual.processFile(...args)),
  };
});

describe('BidderProcessor — recalculatePrices priceConflict 保护', () => {
  let service: BidderProcessor;
  let mockPrisma: any;

  beforeEach(async () => {
    const eligible = (id: string) => ({ id, decryptStatus: 'SUCCESS', submitStatus: '已提交', confirmStatus: 'CONFIRMED' });
    mockPrisma = {
      aiBidderResult: { findMany: jest.fn(), update: jest.fn() },
      aiBidAnalysisTask: { findUnique: jest.fn() },
      bidProject: { findUnique: jest.fn() },
      bidOpeningRecord: { findMany: jest.fn().mockResolvedValue([]) },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([eligible('bs-1'), eligible('bs-2')]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const module = await Test.createTestingModule({
      providers: [
        BidderProcessor,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: OcrService, useValue: {} },
        { provide: BidderExtractorService, useValue: {} },
        { provide: PlaintextFetcherService, useValue: {} },
        { provide: SystemDataAggregatorService, useValue: {} },
        { provide: ConcordanceVerifierService, useValue: {} },
        { provide: GenericItemScorerService, useValue: {} },
        { provide: FraudDetectorService, useValue: {} },
        { provide: ComparativeScoringService, useValue: {} },
        { provide: CompetitiveAnalysisService, useValue: {} },
        { provide: AiReportWriterService, useValue: { writeReport: jest.fn() } },
        { provide: RequirementMatcherService, useValue: { match: jest.fn() } },
        PriceFormulaService,
        BidPriceScoreService,
      ],
    }).compile();
    service = module.get(BidderProcessor);
  });

  it('priceConflict 的 PRICE（reason 含"报价一致性冲突"）保持 0 分，不被公式重算', async () => {
    // collectAllPrices（首次 findMany）→ benchmark=105；bidders（第二次 findMany）
    mockPrisma.aiBidderResult.findMany
      .mockResolvedValueOnce([{ bidSupplierId: 'bs-1', keyInfo: { quotePrice: 100 } }, { bidSupplierId: 'bs-2', keyInfo: { quotePrice: 110 } }])
      .mockResolvedValueOnce([
        {
          id: 'br-1',
          keyInfo: { quotePrice: 100 },
          scoreItems: [{ category: 'PRICE', score: 0, maxScore: 30, reason: '报价一致性冲突，该项 0 分' }],
          categoryTotals: { PRICE: { score: 0, max: 30 } },
        },
      ]);
    mockPrisma.aiBidderResult.update.mockResolvedValue({});

    await (service as any).recalculatePrices('task-1');

    // priceConflict bidder 已由 bidder.processor 方案7.3 设好（PRICE=0），
    // recalculatePrices 应跳过它（updated=false → 不 update），保持 0 分不被公式覆盖
    expect(mockPrisma.aiBidderResult.update).not.toHaveBeenCalled();
  });

  it('正常 PRICE（无冲突标记）按公式重算', async () => {
    mockPrisma.aiBidderResult.findMany
      .mockResolvedValueOnce([{ bidSupplierId: 'bs-1', keyInfo: { quotePrice: 100 } }, { bidSupplierId: 'bs-2', keyInfo: { quotePrice: 100 } }]) // benchmark=100
      .mockResolvedValueOnce([
        {
          id: 'br-1',
          keyInfo: { quotePrice: 100 },
          scoreItems: [{ category: 'PRICE', score: 0, maxScore: 30, reason: '报价数据不足，无法公式计算' }],
          categoryTotals: { PRICE: { score: 0, max: 30 } },
        },
      ]);
    mockPrisma.aiBidderResult.update.mockResolvedValue({});

    await (service as any).recalculatePrices('task-1');

    const updateCall = mockPrisma.aiBidderResult.update.mock.calls[0][0];
    const priceItem = updateCall.data.scoreItems.find((i: any) => i.category === 'PRICE');
    expect(priceItem.score).toBe(30); // 偏离 0% → 满分（重算）
  });
});

// Task 7：matcher 步产出 requirementResponses 并写入 bidderResult
describe('BidderProcessor — matcher 集成 requirementResponses', () => {
  let processor: BidderProcessor;
  let prisma: any;
  let requirementMatcher: any;
  let plaintextFetcher: any;
  let ocrService: any;
  let bidderExtractor: any;
  let systemDataAggregator: any;
  let concordanceVerifier: any;
  let genericItemScorer: any;
  let competitiveAnalysis: any;
  let bidPriceScore: any;

  beforeEach(async () => {
    bidPriceScore = { loadContext: jest.fn(), scoreGroup: jest.fn(), recalculate: jest.fn() };
    prisma = {
      aiBidderResult: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]), // checkTaskCompletion 无 pending
        update: jest.fn().mockResolvedValue({}),
        // F7 认领守卫：默认认领成功（PENDING → OCR_PROCESSING）
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      aiConcordanceResult: { upsert: jest.fn().mockResolvedValue({}) },
      bidScoreItem: { findMany: jest.fn().mockResolvedValue([]) },
      aiBidAnalysisTask: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      aiBidReport: { upsert: jest.fn().mockResolvedValue({}) },
      bidProject: { findUnique: jest.fn() },
      bidOpeningRecord: { findMany: jest.fn().mockResolvedValue([]) },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      fileAsset: { create: jest.fn() },
    };
    plaintextFetcher = {
      fetchBidderPlaintext: jest.fn().mockImplementation((_id, kind) =>
        Promise.resolve({
          buffer: Buffer.from(''),
          fileId: kind === 'technical' ? 'fa-tech' : 'fa-biz',
        }),
      ),
    };
    ocrService = {
      // file-processor util calls ocrService.ocrPdf(buffer, maxPages, dpi)
      ocrPdf: jest.fn().mockResolvedValue({ text: 'OCR 内容', pages: [{ page: 1, text: 'OCR 内容' }] }),
    };
    bidderExtractor = {
      extract: jest.fn().mockResolvedValue({ keyInfo: {}, extractedInfo: {} }),
    };
    systemDataAggregator = { aggregate: jest.fn().mockResolvedValue({}) };
    concordanceVerifier = {
      verify: jest.fn().mockReturnValue({
        overallStatus: 'pass',
        conflictCount: 0,
        warningCount: 0,
        checks: [],
      }),
    };
    genericItemScorer = {
      score: jest.fn().mockResolvedValue({
        scoreItems: [],
        categoryTotals: {},
        starredResponse: {},
        totalScore: 0,
        overallComment: 'ok',
      }),
    };
    competitiveAnalysis = {
      analyze: jest.fn().mockResolvedValue({
        strengths: [], weaknesses: [], keyObservations: [], overallComment: '',
      }),
    };
    requirementMatcher = { match: jest.fn() };

    const module = await Test.createTestingModule({
      providers: [
        BidderProcessor,
        { provide: PrismaService, useValue: prisma },
        { provide: OcrService, useValue: ocrService },
        { provide: BidderExtractorService, useValue: bidderExtractor },
        { provide: PlaintextFetcherService, useValue: plaintextFetcher },
        { provide: SystemDataAggregatorService, useValue: systemDataAggregator },
        { provide: ConcordanceVerifierService, useValue: concordanceVerifier },
        { provide: GenericItemScorerService, useValue: genericItemScorer },
        { provide: FraudDetectorService, useValue: {} },
        { provide: ComparativeScoringService, useValue: {} },
        { provide: CompetitiveAnalysisService, useValue: competitiveAnalysis },
        { provide: AiReportWriterService, useValue: { writeReport: jest.fn() } },
        { provide: RequirementMatcherService, useValue: requirementMatcher },
        { provide: BidPriceScoreService, useValue: bidPriceScore },
      ],
    }).compile();
    processor = module.get(BidderProcessor);
  });

  it('matcher 步产出 requirementResponses 并写入 bidderResult', async () => {
    prisma.aiBidderResult.findUnique.mockResolvedValueOnce({
      id: 'br-1',
      bidSupplierId: 'bs-1',
      bidSupplier: { id: 'bs-1', supplierName: '测试供应商' },
      task: { id: 't-1', projectId: 'p-1', requirements: { items: [] } },
    });
    requirementMatcher.match.mockResolvedValue([
      {
        requirementId: 'r1',
        category: 'technical',
        tenderContent: '工期',
        isStarred: true,
        status: 'met',
        excerpt: '360天',
        location: { fileId: 'fa-tech', page: 1 },
        confidence: 0.9,
      },
    ]);

    await processor.process({ data: { bidderResultId: 'br-1', taskId: 't-1' } } as any);

    expect(prisma.aiBidderResult.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'br-1' },
        data: expect.objectContaining({ requirementResponses: expect.any(Array) }),
      }),
    );
    expect(prisma.aiBidderResult.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          requirementResponses: expect.arrayContaining([
            expect.objectContaining({ requirementId: 'r1' }),
          ]),
        }),
      }),
    );
  });

  /* ── F7（2026-08-28）认领守卫：非 PENDING 行直接跳过，不进入 OCR/评分流程 ── */
  it('认领 0 行（行已被其它 job 认领或已终态）→ skipped 早退，不触发 OCR 且不误判任务终态', async () => {
    prisma.aiBidderResult.findUnique.mockResolvedValueOnce({
      id: 'br-1',
      bidSupplierId: 'bs-1',
      bidSupplier: { supplierName: '测试供应商' },
      task: { id: 't-1', projectId: 'p-1', requirements: null },
    });
    prisma.aiBidderResult.updateMany.mockResolvedValueOnce({ count: 0 });

    const res = await processor.process({ data: { bidderResultId: 'br-1', taskId: 't-1' } } as any);

    expect(res).toEqual({ skipped: true, bidderResultId: 'br-1' });
    expect(prisma.aiBidderResult.updateMany).toHaveBeenCalledWith({
      where: { id: 'br-1', status: 'PENDING' },
      data: { status: 'OCR_PROCESSING' },
    });
    expect(plaintextFetcher.fetchBidderPlaintext).not.toHaveBeenCalled();
    expect(prisma.aiBidAnalysisTask.update).not.toHaveBeenCalled(); // 不跑 checkTaskCompletion
  });

  /* ── 2026-12-02：先比对后评分、价格分接线、审查项结论参与资格判定 ── */
  const job = () => ({ data: { bidderResultId: 'br-1', taskId: 't-1' } } as any);
  const withTask = (requirements: unknown) =>
    prisma.aiBidderResult.findUnique.mockResolvedValueOnce({ id: 'br-1', bidSupplierId: 'bs-1', bidSupplier: { id: 'bs-1', supplierName: '测试供应商' }, task: { id: 't-1', projectId: 'p-1', requirements } });
  const finalSave = () => prisma.aiBidderResult.update.mock.calls.map(([c]) => c).find((c) => c.data.status === 'COMPLETED')?.data;

  it('先比对、后评分：比对在评分之前完成，结果拼成证据传给评分器', async () => {
    withTask({ qualificationRequirements: [{ id: 'q1', category: '资格', content: '具备安全生产许可证', isRequired: true, evidenceType: '证书' }], technicalRequirements: [], commercialRequirements: [] });
    requirementMatcher.match.mockResolvedValue([{ requirementId: 'q1', category: 'qualification', tenderContent: '具备安全生产许可证', isStarred: false, status: 'met', excerpt: '安全生产许可证编号见附件', location: { fileId: 'fa-biz', page: 14 }, confidence: 0.9, verified: true }]);
    await processor.process(job());
    expect(requirementMatcher.match.mock.invocationCallOrder[0]).toBeLessThan(genericItemScorer.score.mock.invocationCallOrder[0]);
    const opts = genericItemScorer.score.mock.calls[0][6];
    expect(opts.requirementEvidence).toContain('- #1 满足｜商务标 第 14 页｜具备安全生产许可证｜摘录：安全生产许可证编号见附件｜已核对');
    expect(opts).toMatchObject({ priceScores: {} });
  });

  it('比对整体抛错不致命：评分照常，输入里写明没有拿到比对结果', async () => {
    withTask({ qualificationRequirements: [] });
    requirementMatcher.match.mockRejectedValue(new Error('matcher down'));
    await processor.process(job());
    expect(genericItemScorer.score.mock.calls[0][6].requirementEvidence).toBe(NO_REQUIREMENT_EVIDENCE);
    expect(finalSave().status).toBe('COMPLETED');
  });

  it('首轮价格分由 BidPriceScoreService 算好传入；报价一致性冲突时不读价格、不传', async () => {
    const ctx = { basis: {}, ceilingPriceWan: 99.5, benchmarkPricesWan: [98.5, 99.2], byBidder: new Map() };
    const pre = { score: 99.3, reason: '价格分按最低评标价法计算：有效报价 2 家', evidence: '公式计算（最低评标价法）', priceBasis: { kind: 'project_formula', label: '最低评标价法', source: '项目配置的价格公式', note: '有效报价 2 家' } };
    bidPriceScore.loadContext.mockResolvedValue(ctx);
    bidPriceScore.scoreGroup.mockReturnValue([pre]);
    prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'sp', projectId: 'p-1', category: 'PRICE', name: '价格评分', maxScore: 100, scoringCriteria: null, evidenceHint: null, sortOrder: 0, passFailOnly: false }]);
    withTask(null);
    await processor.process(job());
    // 各价格项的满分一起交给它（合计按官方算法算，再分摊到各项）
    expect(bidPriceScore.scoreGroup).toHaveBeenCalledWith(ctx, 'br-1', [100]);
    expect(genericItemScorer.score.mock.calls[0].slice(5)).toEqual([[98.5, 99.2], { priceScores: { sp: pre }, requirementEvidence: NO_REQUIREMENT_EVIDENCE }]);

    concordanceVerifier.verify.mockReturnValueOnce({ overallStatus: 'conflict', conflictCount: 1, warningCount: 0, checks: [{ field: 'price', status: 'conflict' }] });
    bidPriceScore.loadContext.mockClear();
    withTask(null);
    await processor.process(job());
    expect(bidPriceScore.loadContext).not.toHaveBeenCalled();
    expect(genericItemScorer.score.mock.calls[1][5]).toEqual([]);
    expect(genericItemScorer.score.mock.calls[1][6]).toMatchObject({ priceScores: {} });
  });

  it('价格上下文读取出错不拖垮本家：评分照常，收尾重算会补', async () => {
    prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'sp', projectId: 'p-1', category: 'PRICE', name: '价格评分', maxScore: 100, scoringCriteria: null, evidenceHint: null, sortOrder: 0, passFailOnly: false }]);
    bidPriceScore.loadContext.mockRejectedValue(new Error('db down'));
    withTask(null);
    await processor.process(job());
    expect(finalSave().status).toBe('COMPLETED');
    expect(genericItemScorer.score.mock.calls[0][6]).toMatchObject({ priceScores: {} });
  });

  it('报价一致性冲突的价格项：置 0 的同时去掉模型写的证据与报价分析（冲突时模型没读到报价，写的是凭空的数）', async () => {
    // 独立评审 2026-12-02：冲突时评分器照常让模型写了一层价格分析，此前覆盖只改分数与理由、那一层原样留着；
    // 这类项没有计算依据，出字规则认不出「分数是程序按评标办法算的」，模型文字就照常显示
    genericItemScorer.score.mockResolvedValueOnce({
      scoreItems: [
        {
          scoreItemId: 'sp', category: 'PRICE', name: '价格评分', score: 12, maxScore: 100,
          reason: '模型写的价格分析',
          evidence: '策略：合理报价（置信度 0.72）；偏离 -0.71%；基准价 153.99',
          confidence: 0.72,
          priceAnalysis: { analysis: '模型写的价格分析', deviation: '-0.71%', strategyAssessment: { type: '合理报价', confidence: 0.72 } },
        },
        { scoreItemId: 'st', category: 'TECHNICAL', name: '技术方案', score: 8, maxScore: 10, reason: '方案完整', evidence: '第3章', confidence: 0.8 },
      ],
      categoryTotals: { PRICE: { score: 12, max: 100 }, TECHNICAL: { score: 8, max: 10 } },
      starredResponse: { allMet: true, unmet: [] },
      totalScore: 20,
      overallComment: 'ok',
    } as any);
    concordanceVerifier.verify.mockReturnValueOnce({ overallStatus: 'conflict', conflictCount: 1, warningCount: 0, checks: [{ field: 'price', status: 'conflict' }] });
    withTask(null);
    await processor.process(job());

    const saved = finalSave();
    const price = saved.scoreItems.find((i: any) => i.category === 'PRICE');
    expect(price).toMatchObject({ score: 0, reason: '报价一致性冲突，该项 0 分', confidence: 1, evidence: '' });
    expect(price.priceAnalysis).toBeUndefined();
    expect(saved.scoreItems.find((i: any) => i.category === 'TECHNICAL')).toMatchObject({ score: 8, reason: '方案完整', evidence: '第3章' });
    expect(saved.categoryTotals.PRICE).toEqual({ score: 0, max: 100 });
    // 落库的形状交给出字规则：只剩理由一行，任何口径下都没有模型文字
    expect(priceItemText(price)).toMatchObject({
      reason: { kind: 'reason', text: '报价一致性冲突，该项 0 分' },
      evidence: null,
      showModelAnalysis: false,
    });
  });

  it('审查项判不通过 → 资格状态「不通过」、风险高、附注写明，审查项落库为不通过', async () => {
    genericItemScorer.score.mockResolvedValueOnce({ scoreItems: [{ scoreItemId: 'q1', category: 'QUALIFICATION', name: '资格性审查', score: 0, maxScore: 0, pass: false, reason: '资质等级低于要求' }], categoryTotals: {}, starredResponse: { allMet: true, unmet: [] }, totalScore: 0, overallComment: 'ok' });
    withTask(null);
    await processor.process(job());
    expect(finalSave()).toMatchObject({ qualificationStatus: '不通过', riskLevel: 'high' });
    expect(finalSave().scoreItems[0].pass).toBe(false);
    expect(finalSave().overallComment).toContain('[自动] 审查项判不通过：资格性审查（资质等级低于要求）');
  });

  it('★ 未响应 → 资格不通过，但审查项的结论原样落库、不回写（用户 12-02 裁定）；「待核对」不影响结论', async () => {
    genericItemScorer.score.mockResolvedValueOnce({
      scoreItems: [{ scoreItemId: 'q1', category: 'QUALIFICATION', name: '资格性审查', score: 0, maxScore: 0, pass: null, reason: '未见证明材料' }, { scoreItemId: 'r1', category: 'RESPONSIVE', name: '符合性审查', score: 0, maxScore: 0, pass: true }],
      categoryTotals: {}, starredResponse: { allMet: false, unmet: ['★条款：工期'] }, totalScore: 0, overallComment: 'ok',
    });
    withTask(null);
    await processor.process(job());
    expect(finalSave()).toMatchObject({ qualificationStatus: '不通过', starredResponse: { allMet: false, unmet: ['★条款：工期'] } });
    // 通过的还是通过、待核对的还是待核对：资格状态是汇总，不去改每一条的结论
    expect(finalSave().scoreItems.map((i: any) => i.pass)).toEqual([null, true]);
    expect(finalSave().overallComment).toContain('存在未响应的 ★实质性条款：★条款：工期');
  });

  it('收尾重算改调 BidPriceScoreService.recalculate', async () => {
    await (processor as any).recalculatePrices('t-1');
    expect(bidPriceScore.recalculate).toHaveBeenCalledWith('t-1');
  });
});

/* ── P0（2026-12-01）：标书／响应文件侧 token 闸、用量记账、失败原因与阶段 ── */
describe('BidderProcessor — 标书侧闸门、用量与失败原因', () => {
  const TOO_LARGE = '响应文件过大，超出 AI 模型单次处理上限，未做该家 AI 分析';
  const TOO_LARGE_TENDER = '标书过大，超出 AI 模型单次处理上限，未做该家 AI 分析';
  const FALLBACK = 'AI 分析未完成，请重新分析；持续失败请联系系统维护人员';
  const usageOf = (promptTokens: number): LlmUsage => ({
    promptTokens,
    completionTokens: 1,
    promptCacheHitTokens: 0,
    promptCacheMissTokens: promptTokens,
    model: 'deepseek-v4-flash',
  });
  const KEY_INFO_SNAPSHOT = { ...usageOf(10), calls: 1 };
  const MATCH_SNAPSHOT = { ...usageOf(7), calls: 1 };
  const requirements = {
    technicalRequirements: [{ id: 't1', category: '技术', content: '工期', isStarred: false }],
  };
  const processFileMock = processFile as jest.Mock;
  const actualProcessFile = (...args: Parameters<typeof processFile>) =>
    (jest.requireActual('../utils/file-processor') as typeof import('../utils/file-processor')).processFile(...args);

  beforeEach(() => {
    processFileMock.mockReset();
  });
  afterEach(() => {
    processFileMock.mockReset();
    processFileMock.mockImplementation(actualProcessFile);
  });

  async function build(opts: { techText?: string; row?: Record<string, unknown> } = {}) {
    const techText = opts.techText ?? '技术标正文';
    processFileMock.mockImplementation(async (_ocr, _buffer, name: string) =>
      name === 'business.pdf'
        ? { text: '商务标正文', pages: [{ page: 1, text: '商务标正文' }] }
        : { text: techText, pages: [{ page: 1, text: techText }] },
    );
    const row = {
      id: 'br-1',
      bidSupplierId: 'bs-1',
      llmUsage: null,
      failureReason: null,
      bidSupplier: { id: 'bs-1', supplierName: '测试供应商' },
      task: { id: 't-1', projectId: 'p-1', requirements },
      ...opts.row,
    };
    const prisma = {
      aiBidderResult: {
        // 查库给的是读出时的快照（副本）；写入落到内存行上，不会反过来改这份快照——与真实数据库一致
        findUnique: jest.fn().mockImplementation(async () => ({ ...row })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        // 写入落到这份内存行上：断言的是行上最后留下的值，而不是某一次写入的载荷
        update: jest.fn().mockImplementation(async (args: { data: Record<string, unknown> }) => {
          Object.assign(row, args.data);
          return row;
        }),
        // 带状态列的查询来自终态检查；其余来自报价收集
        findMany: jest.fn().mockImplementation(async (args: { select?: { status?: boolean } }) =>
          args?.select?.status ? [{ status: 'COMPLETED' }] : [{ keyInfo: { quotePrice: 100 } }]),
      },
      aiConcordanceResult: { upsert: jest.fn().mockResolvedValue({}) },
      bidScoreItem: { findMany: jest.fn().mockResolvedValue([]) },
      aiBidAnalysisTask: { update: jest.fn().mockResolvedValue({}) },
    };
    const extractor = {
      extract: jest.fn().mockImplementation(
        async (_text: unknown, _name: unknown, _req: unknown, _taskId: unknown, options?: { onUsage?: (u: LlmUsage) => void }) => {
          options?.onUsage?.(usageOf(10));
          return { keyInfo: { quotePrice: 100 }, extractedInfo: { ok: true } };
        },
      ),
    };
    const matcher = {
      match: jest.fn().mockImplementation(
        async (_req: unknown, _pages: unknown, _ids: unknown, _taskId: unknown, onUsage?: (u: LlmUsage) => void) => {
          onUsage?.(usageOf(7));
          return [];
        },
      ),
    };
    const scorer = {
      score: jest.fn().mockResolvedValue({
        scoreItems: [],
        categoryTotals: {},
        starredResponse: {},
        totalScore: 0,
        overallComment: 'ok',
      }),
    };
    const fetcher = {
      fetchBidderPlaintext: jest
        .fn()
        .mockImplementation((_id: unknown, kind: string) =>
          Promise.resolve({ buffer: Buffer.from(''), fileId: kind === 'technical' ? 'fa-tech' : 'fa-biz' }),
        ),
    };
    const module = await Test.createTestingModule({
      providers: [
        BidderProcessor,
        { provide: PrismaService, useValue: prisma },
        { provide: OcrService, useValue: {} },
        { provide: BidderExtractorService, useValue: extractor },
        {
          provide: PlaintextFetcherService,
          useValue: fetcher,
        },
        { provide: SystemDataAggregatorService, useValue: { aggregate: jest.fn().mockResolvedValue({}) } },
        {
          provide: ConcordanceVerifierService,
          useValue: {
            verify: jest.fn().mockReturnValue({ overallStatus: 'pass', conflictCount: 0, warningCount: 0, checks: [] }),
          },
        },
        { provide: GenericItemScorerService, useValue: scorer },
        { provide: FraudDetectorService, useValue: {} },
        { provide: ComparativeScoringService, useValue: {} },
        {
          provide: CompetitiveAnalysisService,
          useValue: {
            analyze: jest.fn().mockResolvedValue({ strengths: [], weaknesses: [], keyObservations: [], overallComment: '' }),
          },
        },
        { provide: AiReportWriterService, useValue: { writeReport: jest.fn() } },
        { provide: RequirementMatcherService, useValue: matcher },
        { provide: BidPriceScoreService, useValue: { loadContext: jest.fn(), scoreGroup: jest.fn(), recalculate: jest.fn() } },
      ],
    }).compile();
    const job = { data: { bidderResultId: 'br-1', taskId: 't-1' } } as unknown as Job;
    return { processor: module.get(BidderProcessor), job, prisma, extractor, matcher, scorer, fetcher, row };
  }

  type UpdateCall = { where: { id: string }; data: Record<string, unknown> };
  type PrismaStub = { aiBidderResult: { update: jest.Mock; findMany: jest.Mock } };
  const updates = (prisma: PrismaStub): UpdateCall[] => prisma.aiBidderResult.update.mock.calls.map(([c]) => c);
  const must = (data: Record<string, unknown> | undefined, what: string): Record<string, unknown> => {
    if (!data) throw new Error(`没有找到「${what}」那次写入`);
    return data;
  };
  /** 关键信息落库那次写入（带 extractedInfo） */
  const keyInfoSave = (prisma: PrismaStub) => must(updates(prisma).find((c) => 'extractedInfo' in c.data)?.data, '关键信息落库');
  /** 最终保存（状态改为 COMPLETED） */
  const finalSave = (prisma: PrismaStub) => must(updates(prisma).find((c) => c.data.status === 'COMPLETED')?.data, '最终保存');
  /** 标记失败那次写入 */
  const failedWrite = (prisma: PrismaStub) => must(updates(prisma).find((c) => c.data.status === 'FAILED')?.data, '标记失败');
  const completionChecked = (prisma: PrismaStub) =>
    prisma.aiBidderResult.findMany.mock.calls.some(([args]) => args?.where?.taskId === 't-1' && args?.select?.status === true);

  describe('识别之后、提取之前的 token 闸', () => {
    it('技术标超闸 → FAILED + 原因含「过大」（不带阶段），不调提取与评分、补调终态检查、不抛错', async () => {
      const { processor, job, prisma, extractor, matcher, scorer } = await build({ techText: '字'.repeat(1_600_000) });
      await expect(processor.process(job)).resolves.toEqual({ skipped: true, bidderResultId: 'br-1', reason: 'over_context' });
      expect(extractor.extract).not.toHaveBeenCalled();
      expect(matcher.match).not.toHaveBeenCalled();
      expect(scorer.score).not.toHaveBeenCalled();
      expect(updates(prisma).some((c) => c.data.status === 'EXTRACTING')).toBe(false);
      expect(prisma.aiBidderResult.update).toHaveBeenCalledWith({
        where: { id: 'br-1' },
        data: { status: 'FAILED', failureReason: TOO_LARGE },
      });
      expect(completionChecked(prisma)).toBe(true);
    });

    it('闸门边界：估计用量恰好等于上限照常分析，多一个 token 才跳过', async () => {
      const justFits = Math.floor(MAX_INPUT_TOKENS / CHINESE_TOKEN_DENSITY);
      expect(estimateInputTokens('字'.repeat(justFits))).toBe(MAX_INPUT_TOKENS);

      const fits = await build({ techText: '字'.repeat(justFits) });
      await expect(fits.processor.process(fits.job)).resolves.toEqual({ success: true, bidderResultId: 'br-1', totalScore: 0 });
      expect(fits.extractor.extract).toHaveBeenCalledTimes(1);

      const over = await build({ techText: '字'.repeat(justFits + 1) });
      await expect(over.processor.process(over.job)).resolves.toEqual({ skipped: true, bidderResultId: 'br-1', reason: 'over_context' });
      expect(over.extractor.extract).not.toHaveBeenCalled();
    });

    it('闸门只看技术标正文（商务标不参与关键信息提取），商务标再长也不跳过', async () => {
      const { processor, job, extractor } = await build();
      processFileMock.mockImplementation(async (_ocr, _buffer, name: string) => ({
        text: name === 'business.pdf' ? '字'.repeat(2_000_000) : '技术标正文',
        pages: [{ page: 1, text: '' }],
      }));
      await processor.process(job);
      expect(extractor.extract).toHaveBeenCalledTimes(1);
    });
  });

  describe('用量记账', () => {
    it('正常路径两次保存都带 llmUsage：先记关键信息提取，再补条款比对', async () => {
      const { processor, job, prisma, extractor, matcher } = await build();
      await processor.process(job);
      expect(typeof extractor.extract.mock.calls[0][4]?.onUsage).toBe('function');
      expect(typeof matcher.match.mock.calls[0][4]).toBe('function');
      expect(keyInfoSave(prisma).llmUsage).toEqual({ keyInfoExtraction: KEY_INFO_SNAPSHOT });
      expect(finalSave(prisma).llmUsage).toEqual({
        keyInfoExtraction: KEY_INFO_SNAPSHOT,
        requirementMatching: MATCH_SNAPSHOT,
      });
    });

    it('条款比对一次用量都没回报（比如各批都超窗被跳过）→ 不写 requirementMatching，已记的关键信息用量留在行上', async () => {
      const { processor, job, prisma, matcher, row } = await build();
      matcher.match.mockImplementation(async () => []);
      await processor.process(job);
      const wroteMatchKey = (data: Record<string, unknown>) =>
        !!data.llmUsage && 'requirementMatching' in (data.llmUsage as object);
      expect(updates(prisma).some((c) => wroteMatchKey(c.data))).toBe(false);
      expect(row.llmUsage).toEqual({ keyInfoExtraction: KEY_INFO_SNAPSHOT });
    });

    it('关键信息提取没回报用量 → 两次保存都不动 keyInfoExtraction 的旧值', async () => {
      const old = { keyInfoExtraction: { calls: 5, model: '当初的模型' }, legacyKey: { calls: 9 } };
      const { processor, job, prisma, extractor, row } = await build({ row: { llmUsage: old } });
      extractor.extract.mockResolvedValue({ keyInfo: { quotePrice: 100 }, extractedInfo: {} });
      await processor.process(job);
      expect(keyInfoSave(prisma)).not.toHaveProperty('llmUsage');
      expect(row.llmUsage).toEqual({
        legacyKey: { calls: 9 },
        keyInfoExtraction: { calls: 5, model: '当初的模型' },
        requirementMatching: MATCH_SNAPSHOT,
      });
      expect(old).toEqual({ keyInfoExtraction: { calls: 5, model: '当初的模型' }, legacyKey: { calls: 9 } });
    });

    it('行上其它键保留，本阶段换成这次的用量', async () => {
      const { processor, job, prisma } = await build({
        row: { llmUsage: { legacyKey: { calls: 9 }, keyInfoExtraction: { calls: 99 }, requirementMatching: { calls: 88 } } },
      });
      await processor.process(job);
      expect(finalSave(prisma).llmUsage).toEqual({
        legacyKey: { calls: 9 },
        keyInfoExtraction: KEY_INFO_SNAPSHOT,
        requirementMatching: MATCH_SNAPSHOT,
      });
    });
  });

  describe('失败原因与阶段', () => {
    it('updateBidderStatus 到非 FAILED 状态时清空 failureReason；FAILED 没给原因则记空', async () => {
      const { processor, prisma } = await build();
      await (processor as unknown as { updateBidderStatus(id: string, status: string): Promise<void> }).updateBidderStatus('br-1', 'COMPLETED');
      expect(prisma.aiBidderResult.update).toHaveBeenLastCalledWith({
        where: { id: 'br-1' },
        data: { status: 'COMPLETED', failureReason: null },
      });
      await (processor as unknown as { updateBidderStatus(id: string, status: string): Promise<void> }).updateBidderStatus('br-1', 'FAILED');
      expect(prisma.aiBidderResult.update).toHaveBeenLastCalledWith({
        where: { id: 'br-1' },
        data: { status: 'FAILED', failureReason: null },
      });
    });

    it('提取抛错（模型繁忙）→ FAILED，原因带阶段；不进评分，补调终态检查', async () => {
      const { processor, job, prisma, extractor, scorer } = await build();
      extractor.extract.mockRejectedValue(new LlmHttpError(429, 'x'));
      await expect(processor.process(job)).rejects.toBeInstanceOf(LlmHttpError);
      expect(failedWrite(prisma).failureReason).toBe('提取响应文件关键信息未完成：AI 分析服务繁忙，请稍后重试');
      expect(scorer.score).not.toHaveBeenCalled();
      expect(completionChecked(prisma)).toBe(true);
      expect(updates(prisma).some((c) => c.data.status === 'COMPLETED')).toBe(false);
    });

    it('提取抛错时已花的用量也落库（含并行触发的条款比对已花用量）', async () => {
      const { processor, job, prisma, extractor } = await build();
      extractor.extract.mockImplementation(async (_t: unknown, _n: unknown, _r: unknown, _taskId: unknown, options?: { onUsage?: (u: LlmUsage) => void }) => {
        options?.onUsage?.(usageOf(10));
        throw new LlmHttpError(500, 'x');
      });
      await expect(processor.process(job)).rejects.toBeInstanceOf(LlmHttpError);
      expect(failedWrite(prisma).llmUsage).toEqual({
        keyInfoExtraction: KEY_INFO_SNAPSHOT,
        requirementMatching: MATCH_SNAPSHOT,
      });
    });

    it('提取抛错且并行阶段一次应答都没拿到 → 不写 llmUsage', async () => {
      const { processor, job, prisma, extractor, matcher } = await build();
      extractor.extract.mockRejectedValue(new Error('boom'));
      matcher.match.mockImplementation(async () => []);
      await expect(processor.process(job)).rejects.toThrow('boom');
      expect(failedWrite(prisma)).not.toHaveProperty('llmUsage');
    });

    it('读取响应文件时识别服务出错 → 原因带「读取响应文件」', async () => {
      const { processor, job, prisma, extractor } = await build();
      processFileMock.mockReset();
      processFileMock.mockRejectedValue(new ServiceUnavailableException('OCR request failed: 500'));
      await expect(processor.process(job)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(failedWrite(prisma).failureReason).toBe('读取响应文件未完成：服务器内部错误，请稍后重试或联系管理员');
      expect(extractor.extract).not.toHaveBeenCalled();
    });

    it('公开招标项目按采购方式切称谓「标书」（超窗、读取、提取三处）', async () => {
      const tenderRow = {
        task: { id: 't-1', projectId: 'p-1', requirements, project: { procurementMethod: '公开招标' } },
      };
      // 1) 超窗
      const overLen = Math.ceil(MAX_INPUT_TOKENS / CHINESE_TOKEN_DENSITY) + 50;
      const c1 = await build({ techText: '测'.repeat(overLen), row: tenderRow });
      await c1.processor.process(c1.job);
      expect(failedWrite(c1.prisma).failureReason).toBe(TOO_LARGE_TENDER);
      // 2) 读取阶段出错
      const c2 = await build({ row: tenderRow });
      processFileMock.mockReset();
      processFileMock.mockRejectedValue(new ServiceUnavailableException('OCR request failed: 500'));
      await expect(c2.processor.process(c2.job)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(failedWrite(c2.prisma).failureReason).toBe('读取标书未完成：服务器内部错误，请稍后重试或联系管理员');
      // 3) 提取阶段出错
      const c3 = await build({ row: tenderRow });
      c3.extractor.extract.mockRejectedValue(new LlmHttpError(429, 'x'));
      await expect(c3.processor.process(c3.job)).rejects.toBeInstanceOf(LlmHttpError);
      expect(failedWrite(c3.prisma).failureReason).toBe('提取标书关键信息未完成：AI 分析服务繁忙，请稍后重试');
    });

    it('评分阶段出错 → 原因带「评分与报告」，已花的两段用量都落库', async () => {
      const { processor, job, prisma, scorer } = await build();
      scorer.score.mockRejectedValue(new Error('boom'));
      await expect(processor.process(job)).rejects.toThrow('boom');
      expect(failedWrite(prisma).failureReason).toBe(`评分与报告未完成：${FALLBACK}`);
      expect(failedWrite(prisma).llmUsage).toEqual({ keyInfoExtraction: KEY_INFO_SNAPSHOT, requirementMatching: MATCH_SNAPSHOT });
    });
  });

  describe('沿用现状的两处', () => {
    it('商务文件的识别失败：记一条告警后跳过商务文件，本家照常分析', async () => {
      const { processor, job, prisma } = await build();
      processFileMock.mockImplementation(async (_ocr, _buffer, name: string) => {
        if (name === 'business.pdf') throw new ServiceUnavailableException('OCR request failed: 500');
        return { text: '技术标正文', pages: [{ page: 1, text: '技术标正文' }] };
      });
      await expect(processor.process(job)).resolves.toEqual({ success: true, bidderResultId: 'br-1', totalScore: 0 });
      expect(keyInfoSave(prisma).businessText).toBeNull();
      expect(updates(prisma).some((c) => c.data.status === 'FAILED')).toBe(false);
    });

    it('条款比对整体抛错不致命：本家照常完成，比对阶段已花的用量仍落库', async () => {
      const { processor, job, prisma, matcher } = await build();
      matcher.match.mockImplementation(async (_r: unknown, _p: unknown, _ids: unknown, _t: unknown, onUsage?: (u: LlmUsage) => void) => {
        onUsage?.(usageOf(7));
        throw new Error('matcher down');
      });
      await expect(processor.process(job)).resolves.toEqual({ success: true, bidderResultId: 'br-1', totalScore: 0 });
      expect(finalSave(prisma).llmUsage).toEqual({
        keyInfoExtraction: KEY_INFO_SNAPSHOT,
        requirementMatching: MATCH_SNAPSHOT,
      });
    });

    it('交给识别的两份标书各带来源与显示名（供应商名称·技术标／商务标）', async () => {
      const { processor, job } = await build();
      await processor.process(job);
      expect(processFileMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'technical.pdf',
        1_000_000,
        { source: 'AI 辅助评标·投标文件', docName: '测试供应商·技术标' },
      );
      expect(processFileMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'business.pdf',
        1_000_000,
        { source: 'AI 辅助评标·投标文件', docName: '测试供应商·商务标' },
      );
    });
  });

  describe('P1-1 + P1-2：单家提取与条款比对并行 + 崩溃重投自愈认领闸', () => {
    it('bidderExtractor.extract 与 requirementMatcher.match 并发启动（互不等待），且均在评分前完成', async () => {
      const { processor, job, extractor, matcher, scorer } = await build();

      // 构造栅栏：只有 extract 与 match 同时进入（并行），栅栏才放行；若串行执行必超时死锁
      let extractEntered = false;
      let matchEntered = false;
      let releaseBoth!: () => void;
      const bothEntered = new Promise<void>((resolve) => {
        releaseBoth = resolve;
      });
      const checkBoth = () => {
        if (extractEntered && matchEntered) releaseBoth();
      };

      extractor.extract.mockImplementation(async (_t: unknown, _n: unknown, _r: unknown, _tid: unknown, opts?: { onUsage?: (u: LlmUsage) => void }) => {
        extractEntered = true;
        checkBoth();
        await Promise.race([
          bothEntered,
          new Promise((_, rej) => setTimeout(() => rej(new Error('extract waited sequentially instead of running in parallel with match')), 500)),
        ]);
        opts?.onUsage?.(usageOf(10));
        return { keyInfo: { quotePrice: 100 }, extractedInfo: { ok: true } };
      });
      matcher.match.mockImplementation(async (_r: unknown, _p: unknown, _ids: unknown, _tid: unknown, onUsage?: (u: LlmUsage) => void) => {
        matchEntered = true;
        checkBoth();
        await Promise.race([
          bothEntered,
          new Promise((_, rej) => setTimeout(() => rej(new Error('match waited sequentially instead of running in parallel with extract')), 500)),
        ]);
        onUsage?.(usageOf(7));
        return [];
      });

      await processor.process(job);
      expect(extractEntered).toBe(true);
      expect(matchEntered).toBe(true);
      expect(extractor.extract.mock.invocationCallOrder[0]).toBeLessThan(scorer.score.mock.invocationCallOrder[0]);
      expect(matcher.match.mock.invocationCallOrder[0]).toBeLessThan(scorer.score.mock.invocationCallOrder[0]);
    });

    it('首次投递严格只认领 PENDING；真实 BullMQ 崩溃重投（stalledCounter=1, attemptsMade=0, attemptsStarted=2）放行超过 4 分钟的中间态自愈', async () => {
      // 场景 A：首次投递（attemptsMade=0, attemptsStarted=1, stalledCounter=0）仍严格 { id, status: 'PENDING' }
      const a = await build();
      await a.processor.process({
        data: { bidderResultId: 'br-1', taskId: 't-1' },
        attemptsMade: 0,
        attemptsStarted: 1,
        stalledCounter: 0,
      } as unknown as Job);
      expect(a.prisma.aiBidderResult.updateMany).toHaveBeenCalledWith({
        where: { id: 'br-1', status: 'PENDING' },
        data: { status: 'OCR_PROCESSING' },
      });

      // 场景 B：真实 BullMQ v5 崩溃重投（SIGKILL/OOM 后锁超时重入队：attemptsMade 仍为 0，stalledCounter=1, attemptsStarted=2）
      const b = await build();
      const before = Date.now();
      await b.processor.process({
        data: { bidderResultId: 'br-1', taskId: 't-1' },
        attemptsMade: 0,
        attemptsStarted: 2,
        stalledCounter: 1,
      } as unknown as Job);
      const after = Date.now();
      const claimCall = b.prisma.aiBidderResult.updateMany.mock.calls[0][0];
      expect(claimCall.data).toEqual({ status: 'OCR_PROCESSING' });
      expect(claimCall.where.id).toBe('br-1');
      expect(claimCall.where.OR).toEqual([
        { status: 'PENDING' },
        {
          status: {
            in: expect.arrayContaining([
              'OCR_PROCESSING',
              'OCR_COMPLETED',
              'EXTRACTING',
              'EXTRACTED',
              'CONCORDANCE_CHECKING',
              'SCORING',
            ]),
          },
          updatedAt: { lt: expect.any(Date) },
        },
      ]);
      const statuses: string[] = claimCall.where.OR[1].status.in;
      expect(statuses).not.toContain('COMPLETED');
      expect(statuses).not.toContain('FAILED');
      // 阈值 4 分钟（严格低于 10 分钟 lockDuration - 5 分钟 lockRenewTime），避免崩溃后 5-10 分钟重投被漏掉
      const cutoffMs = claimCall.where.OR[1].updatedAt.lt.getTime();
      expect(cutoffMs).toBeGreaterThanOrEqual(before - 4 * 60 * 1000 - 100);
      expect(cutoffMs).toBeLessThanOrEqual(after - 4 * 60 * 1000 + 100);
    });

    it('Important #7：extract 提前抛错时等待并行 match 落定后再落库 llmUsage 并拒绝，不遗留后台孤儿 LLM 调用', async () => {
      const { processor, job, prisma, extractor, matcher } = await build();
      let matchSettled = false;
      extractor.extract.mockRejectedValue(new LlmHttpError(429, 'fast fail'));
      matcher.match.mockImplementation(
        async (_r: unknown, _p: unknown, _ids: unknown, _t: unknown, onUsage?: (u: LlmUsage) => void) => {
          await new Promise((r) => setTimeout(r, 60));
          onUsage?.(usageOf(7));
          matchSettled = true;
          return [];
        },
      );

      await expect(processor.process(job)).rejects.toBeInstanceOf(LlmHttpError);
      expect(matchSettled).toBe(true);
      expect(failedWrite(prisma).llmUsage).toEqual({
        requirementMatching: MATCH_SNAPSHOT,
      });
    });

    it('透传真实标书文件名给 processFile；技术标命中 UnsupportedBidFormatError 时确定性落 FAILED 不重抛不耗重试', async () => {
      const { UnsupportedBidFormatError } = jest.requireActual('../utils/file-processor') as typeof import('../utils/file-processor');
      const { processor, job, prisma, fetcher } = await build();
      fetcher.fetchBidderPlaintext.mockImplementation((_id: string, kind: string) =>
        Promise.resolve({
          buffer: Buffer.from(kind),
          fileId: `f-${kind}`,
          fileName: kind === 'technical' ? '历史压缩标书.zip' : '商务标.pdf',
        }),
      );
      processFileMock.mockImplementationOnce(async () => {
        throw new UnsupportedBidFormatError('该文件为压缩包格式，暂不支持自动解析，请查阅原始文件');
      });

      const res = await processor.process(job);

      expect(processFileMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        '历史压缩标书.zip',
        1_000_000,
        { source: 'AI 辅助评标·投标文件', docName: '测试供应商·技术标' },
      );
      expect(res).toEqual({ skipped: true, bidderResultId: 'br-1', reason: 'unsupported_format' });
      expect(failedWrite(prisma).failureReason).toBe('该文件为压缩包格式，暂不支持自动解析，请查阅原始文件');
    });
  });
});
