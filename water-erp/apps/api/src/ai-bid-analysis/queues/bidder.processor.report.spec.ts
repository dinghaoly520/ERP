// apps/api/src/ai-bid-analysis/queues/bidder.processor.report.spec.ts
// 收尾（checkTaskCompletion）怎么用写报告服务：≥2 家分析完成才写；写成功就清掉任务行上的原因；
// 写出错任务置「部分完成」并在任务行留原因（评标管理进度卡带出）。
// 报告文档怎么出、文件登记怎么写、报告行怎么入库，在 AiReportWriterService 自己的用例里
// （2026-12-03 抽成服务时搬过去的——:3007 的「重新生成报告」接口与收尾共用同一个服务）。
// 2026-12-02 的起因：重新分析之后报告不再入库——收尾时登记撞了键的唯一约束，异常被吞成一条告警，任务照样显示「分析完成」。
import { Test } from '@nestjs/testing';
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

type Row = Record<string, any>;
const FRAUD = { riskLevel: 'low', indicators: [] };
/** 报告没生成时写进任务行的原因（原始报错只进日志） */
const REPORT_REASON = '分析报告生成未完成：系统出错，请稍后重试；持续失败请联系系统维护人员';
const bidder = (id: string, status: string, over: Row = {}) => ({
  id,
  status,
  keyInfo: { quotePrice: 100 },
  technicalText: '',
  bidSupplier: { supplierName: `${id}公司` },
  ...over,
});
const TWO_COMPLETED = [bidder('br-1', 'COMPLETED'), bidder('br-2', 'COMPLETED')];

/** 假库：只建模收尾走到的读写；任务行的更新直接落到内存行上，断言行上最后留下的值 */
function fakeDb(opts: { bidders?: Row[]; task?: Row } = {}) {
  const bidders = opts.bidders ?? TWO_COMPLETED;
  const task: Row = {
    id: 't-1',
    status: 'ANALYZING',
    failureReason: null,
    completedAt: null,
    project: { name: '测试项目', projectCode: 'P-1' },
    ...opts.task,
  };
  const prisma = {
    aiBidderResult: { findMany: jest.fn(async () => bidders) },
    aiBidReport: { findUnique: jest.fn(async () => null), upsert: jest.fn(async () => ({})) },
    aiBidAnalysisTask: {
      findUnique: jest.fn(async () => task),
      update: jest.fn(async ({ data }: { data: Row }) => {
        Object.assign(task, data);
        return task;
      }),
    },
  };
  return { prisma, task: () => task };
}

async function build(
  db: ReturnType<typeof fakeDb>,
  writeReport: jest.Mock = jest.fn(async () => ({ fileAssetId: 'fa-1' })),
) {
  const module = await Test.createTestingModule({
    providers: [
      BidderProcessor,
      { provide: PrismaService, useValue: db.prisma },
      { provide: OcrService, useValue: {} },
      { provide: BidderExtractorService, useValue: {} },
      { provide: PlaintextFetcherService, useValue: {} },
      { provide: SystemDataAggregatorService, useValue: {} },
      { provide: ConcordanceVerifierService, useValue: {} },
      { provide: GenericItemScorerService, useValue: {} },
      { provide: FraudDetectorService, useValue: { detect: jest.fn(async () => FRAUD) } },
      { provide: ComparativeScoringService, useValue: { score: jest.fn() } },
      { provide: CompetitiveAnalysisService, useValue: {} },
      { provide: AiReportWriterService, useValue: { writeReport } },
      { provide: RequirementMatcherService, useValue: {} },
      { provide: BidPriceScoreService, useValue: { recalculate: jest.fn() } },
    ],
  }).compile();
  const processor = module.get(BidderProcessor);
  // 收尾的日志不进测试输出；要断言日志的用例直接看这几个桩
  for (const level of ['error', 'warn', 'log'] as const) {
    jest.spyOn((processor as any).logger, level).mockImplementation(() => undefined);
  }
  return { processor, writeReport };
}
const logs = (processor: BidderProcessor, level: 'error' | 'warn' | 'log') =>
  ((processor as any).logger[level] as jest.Mock).mock.calls.map(([line]) => String(line));

const finalize = (processor: BidderProcessor) => (processor as any).checkTaskCompletion('t-1');

describe('BidderProcessor — 收尾生成报告（checkTaskCompletion）', () => {
  it('两家都分析完成：按任务号调一次写报告；任务为「分析完成」、无原因、记下完成时间', async () => {
    const db = fakeDb();
    const { processor, writeReport } = await build(db);

    await finalize(processor);

    expect(writeReport).toHaveBeenCalledTimes(1);
    expect(writeReport).toHaveBeenCalledWith('t-1');
    expect(db.task()).toMatchObject({ status: 'COMPLETED', failureReason: null });
    expect(db.task().completedAt).toBeInstanceOf(Date);
    expect(logs(processor, 'log').some((line) => line.includes('report + DOCX saved (fileId=fa-1)'))).toBe(true);
  });

  it('只有 1 家完成（另一家失败）：不到写报告那一步；任务「部分完成」，原因列为空（失败原因在各家行上）', async () => {
    const db = fakeDb({ bidders: [bidder('br-1', 'COMPLETED'), bidder('br-2', 'FAILED', { failureReason: '乙原因' })] });
    const { processor, writeReport } = await build(db);

    await finalize(processor);

    expect(writeReport).not.toHaveBeenCalled();
    expect(db.task()).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', failureReason: null });
  });

  it('上一次报告出错、这一次只剩 1 家完成：任务行上的原因也清掉，状态仍是「部分完成」', async () => {
    const db = fakeDb({
      bidders: [bidder('br-1', 'COMPLETED'), bidder('br-2', 'FAILED', { failureReason: '乙原因' })],
      task: { status: 'COMPLETED_WITH_ERRORS', failureReason: REPORT_REASON },
    });

    await finalize((await build(db)).processor);

    expect(db.task()).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', failureReason: null });
  });

  it('写报告出错：任务为「部分完成」并带原因——原因给人看、不含原始报错，原始报错进日志', async () => {
    const RAW = 'connect ECONNREFUSED 10.0.0.9:9000';
    const db = fakeDb();
    const { processor, writeReport } = await build(db, jest.fn(async () => { throw new Error(RAW); }));

    await finalize(processor);

    expect(writeReport).toHaveBeenCalledTimes(1);
    expect(db.task()).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', failureReason: REPORT_REASON });
    expect(db.task().failureReason).not.toContain('ECONNREFUSED');
    expect(logs(processor, 'error').some((line) => line.includes(RAW))).toBe(true);
    // 不能只是一条告警：此前就是这样被吞掉的
    expect(logs(processor, 'warn').some((line) => line.includes('report generation failed'))).toBe(false);
  });

  it('写报告出错的原因是中文说明时保留，照旧写成「〈阶段〉未完成：〈原因〉」', async () => {
    const db = fakeDb();
    const { processor } = await build(db, jest.fn(async () => { throw new Error('报告数据不完整'); }));

    await finalize(processor);

    expect(db.task()).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', failureReason: '分析报告生成未完成：报告数据不完整' });
  });

  it('上一次报告出错、这一次写成功：原因清掉，状态回到「分析完成」', async () => {
    const db = fakeDb({ task: { status: 'COMPLETED_WITH_ERRORS', failureReason: REPORT_REASON } });

    await finalize((await build(db)).processor);

    expect(db.task()).toMatchObject({ status: 'COMPLETED', failureReason: null });
  });

  it('有失败家、报告也出错：状态「部分完成」，原因列放报告的原因', async () => {
    const db = fakeDb({
      bidders: [bidder('br-1', 'COMPLETED'), bidder('br-2', 'COMPLETED'), bidder('br-3', 'FAILED', { failureReason: '丙原因' })],
    });
    const { processor, writeReport } = await build(db, jest.fn(async () => { throw new Error('ECONNREFUSED'); }));

    await finalize(processor);

    expect(writeReport).toHaveBeenCalledTimes(1);
    expect(db.task()).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', failureReason: REPORT_REASON });
  });

  it('还有供应商没到终态：收尾什么都不做（不写报告、不改任务行）', async () => {
    const db = fakeDb({ bidders: [bidder('br-1', 'COMPLETED'), bidder('br-2', 'SCORING')] });
    const { processor, writeReport } = await build(db);

    await finalize(processor);

    expect(writeReport).not.toHaveBeenCalled();
    expect(db.prisma.aiBidAnalysisTask.update).not.toHaveBeenCalled();
  });

  it('Minor #5：末两家同时结束并发调 checkTaskCompletion → 进程内单胜者合并，串通检测/对比评分/写报告/更新任务均只执行 1 次', async () => {
    const db = fakeDb();
    let releaseFraud!: () => void;
    const fraudGate = new Promise<void>((resolve) => { releaseFraud = resolve; });
    const fraudDetect = jest.fn(async () => {
      await fraudGate;
      return FRAUD;
    });
    const writeReport = jest.fn(async () => ({ fileAssetId: 'fa-1' }));
    const module = await Test.createTestingModule({
      providers: [
        BidderProcessor,
        { provide: PrismaService, useValue: db.prisma },
        { provide: OcrService, useValue: {} },
        { provide: BidderExtractorService, useValue: {} },
        { provide: PlaintextFetcherService, useValue: {} },
        { provide: SystemDataAggregatorService, useValue: {} },
        { provide: ConcordanceVerifierService, useValue: {} },
        { provide: GenericItemScorerService, useValue: {} },
        { provide: FraudDetectorService, useValue: { detect: fraudDetect } },
        { provide: ComparativeScoringService, useValue: { score: jest.fn() } },
        { provide: CompetitiveAnalysisService, useValue: {} },
        { provide: AiReportWriterService, useValue: { writeReport } },
        { provide: RequirementMatcherService, useValue: {} },
        { provide: BidPriceScoreService, useValue: { recalculate: jest.fn() } },
      ],
    }).compile();
    const processor = module.get(BidderProcessor);
    for (const level of ['error', 'warn', 'log'] as const) {
      jest.spyOn((processor as any).logger, level).mockImplementation(() => undefined);
    }

    const p1 = finalize(processor);
    const p2 = finalize(processor);
    // 让微任务推进到 fraudGate
    await new Promise((r) => setTimeout(r, 15));
    releaseFraud();
    await Promise.all([p1, p2]);

    expect(fraudDetect).toHaveBeenCalledTimes(1);
    expect(writeReport).toHaveBeenCalledTimes(1);
    expect(db.prisma.aiBidAnalysisTask.update).toHaveBeenCalledTimes(1);
  });

  it('Minor #5：多 worker 进程并发时通过 Redis 分布式锁（SET NX EX）防重复收尾，并在 finally 释放锁', async () => {
    const db = fakeDb();
    const writeReport = jest.fn(async () => ({ fileAssetId: 'fa-1' }));
    const redisMock = {
      set: jest.fn()
        .mockResolvedValueOnce(null)  // 首次：另一 worker 已持锁 → 跳过
        .mockResolvedValueOnce('OK'), // 第二次：拿到锁 → 正常执行并释放
      eval: jest.fn().mockResolvedValue(1),
    };
    const module = await Test.createTestingModule({
      providers: [
        BidderProcessor,
        { provide: PrismaService, useValue: db.prisma },
        { provide: OcrService, useValue: {} },
        { provide: BidderExtractorService, useValue: {} },
        { provide: PlaintextFetcherService, useValue: {} },
        { provide: SystemDataAggregatorService, useValue: {} },
        { provide: ConcordanceVerifierService, useValue: {} },
        { provide: GenericItemScorerService, useValue: {} },
        { provide: FraudDetectorService, useValue: { detect: jest.fn(async () => FRAUD) } },
        { provide: ComparativeScoringService, useValue: { score: jest.fn() } },
        { provide: CompetitiveAnalysisService, useValue: {} },
        { provide: AiReportWriterService, useValue: { writeReport } },
        { provide: RequirementMatcherService, useValue: {} },
        { provide: BidPriceScoreService, useValue: { recalculate: jest.fn() } },
        { provide: 'REDIS_CLIENT', useValue: redisMock },
      ],
    }).compile();
    const processor = module.get(BidderProcessor);
    for (const level of ['error', 'warn', 'log'] as const) {
      jest.spyOn((processor as any).logger, level).mockImplementation(() => undefined);
    }

    await finalize(processor);
    expect(writeReport).not.toHaveBeenCalled();
    expect(db.prisma.aiBidAnalysisTask.update).not.toHaveBeenCalled();
    expect(redisMock.eval).not.toHaveBeenCalled();

    await finalize(processor);
    expect(writeReport).toHaveBeenCalledTimes(1);
    expect(db.prisma.aiBidAnalysisTask.update).toHaveBeenCalledTimes(1);
    expect(redisMock.eval).toHaveBeenCalledTimes(1);
  });

  it('评审 I-1a：收尾执行中触发单家重试（PENDING 出现）→ 旧收尾放弃写过时终态，completedAt 保持 null', async () => {
    const t0 = new Date('2026-12-14T00:00:00Z');
    const bidders: Row[] = [
      bidder('br-1', 'COMPLETED', { updatedAt: t0 }),
      bidder('br-2', 'COMPLETED', { updatedAt: t0 }),
      bidder('br-3', 'FAILED', { updatedAt: t0 }),
    ];
    const db = fakeDb({ bidders });
    const writeReport = jest.fn(async () => {
      // 模拟收尾写报告期间经办点击「重试所选」，br-3 被重置为 PENDING
      bidders[2] = bidder('br-3', 'PENDING', { updatedAt: new Date('2026-12-14T00:01:00Z') });
      return { fileAssetId: 'fa-stale' };
    });
    const { processor } = await build(db, writeReport);

    await finalize(processor);

    expect(db.prisma.aiBidAnalysisTask.update).not.toHaveBeenCalled();
    expect(db.task().completedAt).toBeNull();
    expect(db.task().status).toBe('ANALYZING');
  });

  it('评审 I-1b：收尾期间被重试的供应商已完成（快照变更）→ 不写过时 COMPLETED_WITH_ERRORS，而是用最新全部完成结果重跑收尾落 COMPLETED', async () => {
    const t0 = new Date('2026-12-14T00:00:00Z');
    const t1 = new Date('2026-12-14T00:01:00Z');
    const bidders: Row[] = [
      bidder('br-1', 'COMPLETED', { updatedAt: t0 }),
      bidder('br-2', 'COMPLETED', { updatedAt: t0 }),
      bidder('br-3', 'FAILED', { updatedAt: t0 }),
    ];
    const db = fakeDb({ bidders });
    let reportCalls = 0;
    const writeReport = jest.fn(async () => {
      reportCalls += 1;
      if (reportCalls === 1) {
        // 首次收尾尚未结束，br-3 重试已完成
        bidders[2] = bidder('br-3', 'COMPLETED', { updatedAt: t1 });
      }
      return { fileAssetId: `fa-${reportCalls}` };
    });
    const { processor } = await build(db, writeReport);

    await finalize(processor);

    expect(writeReport).toHaveBeenCalledTimes(2);
    expect(db.prisma.aiBidAnalysisTask.update).toHaveBeenCalledTimes(1);
    expect(db.task()).toMatchObject({ status: 'COMPLETED', failureReason: null });
    expect(db.task().completedAt).toBeInstanceOf(Date);
  });

  it('评审 I-2：迟到 worker 在首家已写 completedAt 并释放锁后才进锁 → 复查 completedAt 跳过重复收尾', async () => {
    const db = fakeDb();
    const { processor, writeReport } = await build(db);

    await finalize(processor);
    expect(writeReport).toHaveBeenCalledTimes(1);
    expect(db.task().completedAt).toBeInstanceOf(Date);

    // 迟到的第二 worker 再次进入 checkTaskCompletion（无新重试，completedAt 仍非空）
    await finalize(processor);
    expect(writeReport).toHaveBeenCalledTimes(1);
    expect(db.prisma.aiBidAnalysisTask.update).toHaveBeenCalledTimes(1);
  });

  it('评审 M-2：主收尾 task.update 抛错时，等待 inflight 的其余并发完成家不连坐抛错（避免把已 COMPLETED 标书覆写为 FAILED）', async () => {
    const db = fakeDb();
    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const writeReport = jest.fn(async () => {
      await gate;
      return { fileAssetId: 'fa-1' };
    });
    db.prisma.aiBidAnalysisTask.update.mockRejectedValueOnce(new Error('transient db glitch'));
    const { processor } = await build(db, writeReport);

    const p1 = finalize(processor);
    const p2 = finalize(processor);
    await new Promise((r) => setTimeout(r, 15));
    releaseWrite();

    await expect(p1).rejects.toThrow('transient db glitch');
    await expect(p2).resolves.toBeUndefined();
  });
});
