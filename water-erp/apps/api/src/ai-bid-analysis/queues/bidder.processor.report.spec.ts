// apps/api/src/ai-bid-analysis/queues/bidder.processor.report.spec.ts
// 收尾生成报告（checkTaskCompletion）：报告文档的登记、报告入库、报告没生成时任务行怎么留痕。
// 2026-12-02：重新分析之后报告不再入库——报告文档的键按任务号写死，重新分析只删报告行、不删上一轮的文件登记，
// 收尾时登记撞了键的唯一约束，异常被吞成一条告警，任务照样显示「分析完成」。
import { Test } from '@nestjs/testing';
import { createHash } from 'crypto';
import { buildStandardFileName } from '@water-erp/shared';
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
import { ReportGeneratorService } from '../services/report-generator.service';
import { DocxGeneratorService } from '../services/docx-generator.service';
import { RequirementMatcherService } from '../services/requirement-matcher.service';
import { BidPriceScoreService } from '../services/bid-price-score.service';
import { minioClient } from '../../upload/minio.client';

type Row = Record<string, any>;
const KEY = 'reports/t-1/ai-bid-analysis-report.docx';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOCX = Buffer.from('这一轮生成的报告文档');
const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
const REPORT_DATA = { summary: { scoringMethod: '按评分标准逐项评分' }, ranking: [{ rank: 1, bidderName: '甲公司' }], conclusion: '测试结论' };
const FRAUD = { riskLevel: 'low', indicators: [] };
/** 报告没生成时写进任务行的原因（原始报错只进日志） */
const REPORT_REASON = '分析报告生成未完成：系统出错，请重新分析；持续失败请联系系统维护人员';

// 对象存储换成内存里的键值表：测试读得到「存储里现在是什么」
jest.mock('../../upload/minio.client', () => {
  const objects = new Map<string, Buffer>();
  return {
    MINIO_BUCKET: 'test-bucket',
    ensureBucket: jest.fn(async () => undefined),
    minioClient: {
      putObject: jest.fn(async (_bucket: string, key: string, body: Buffer) => {
        objects.set(key, Buffer.from(body));
        return {};
      }),
      objects,
    },
  };
});
const objects = (minioClient as any).objects as Map<string, Buffer>;

/**
 * 假库：只建模这几条用例走到的读写，约束与真实数据库一致——文件登记的键唯一，已有同键的行时新建被拒。
 * 写入直接落到内存行上：断言的是行上最后留下的值。
 */
function fakeDb(opts: { bidders?: Row[]; fileAssets?: Row[]; report?: Row | null; task?: Row } = {}) {
  const bidders = opts.bidders ?? [
    { id: 'br-1', status: 'COMPLETED', keyInfo: { quotePrice: 100 }, technicalText: '', bidSupplier: { supplierName: '甲公司' } },
    { id: 'br-2', status: 'COMPLETED', keyInfo: { quotePrice: 110 }, technicalText: '', bidSupplier: { supplierName: '乙公司' } },
  ];
  const fileAssets = new Map<string, Row>((opts.fileAssets ?? []).map((r) => [r.key, { ...r }]));
  let report: Row | null = opts.report ? { ...opts.report } : null;
  const task: Row = {
    id: 't-1',
    status: 'ANALYZING',
    failureReason: null,
    project: { name: '测试项目', projectCode: 'P-1' },
    ...opts.task,
  };
  const prisma = {
    aiBidderResult: { findMany: jest.fn(async () => bidders) },
    aiBidReport: {
      findUnique: jest.fn(async () => report),
      upsert: jest.fn(async ({ create, update }: { create: Row; update: Row }) => {
        report = report ? { ...report, ...update } : { ...create };
        return report;
      }),
    },
    fileAsset: {
      create: jest.fn(async ({ data }: { data: Row }) => {
        if (fileAssets.has(data.key)) throw new Error('Unique constraint failed on the fields: (`key`)');
        const row = { id: 'fa-new', ...data };
        fileAssets.set(data.key, row);
        return row;
      }),
      upsert: jest.fn(async ({ where, create, update }: { where: { key: string }; create: Row; update: Row }) => {
        const existing = fileAssets.get(where.key);
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { id: 'fa-new', ...create };
        fileAssets.set(create.key, row);
        return row;
      }),
    },
    aiBidAnalysisTask: {
      findUnique: jest.fn(async () => task),
      update: jest.fn(async ({ data }: { data: Row }) => {
        Object.assign(task, data);
        return task;
      }),
    },
  };
  // 断言时报告行一定已经被读到过（串通检测那一步就会建行）；类型上按非空给
  return { prisma, fileAssets, report: () => report as Row, task: () => task };
}

async function build(db: ReturnType<typeof fakeDb>, docx: jest.Mock = jest.fn(async () => DOCX)) {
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
      { provide: ReportGeneratorService, useValue: { generate: jest.fn(async () => REPORT_DATA) } },
      { provide: DocxGeneratorService, useValue: { generate: docx } },
      { provide: RequirementMatcherService, useValue: {} },
      { provide: BidPriceScoreService, useValue: { recalculate: jest.fn() } },
    ],
  }).compile();
  const processor = module.get(BidderProcessor);
  // 收尾的日志不进测试输出；要断言日志的用例直接看这几个桩
  for (const level of ['error', 'warn', 'log'] as const) {
    jest.spyOn((processor as any).logger, level).mockImplementation(() => undefined);
  }
  return processor;
}
const logs = (processor: BidderProcessor, level: 'error' | 'warn' | 'log') =>
  ((processor as any).logger[level] as jest.Mock).mock.calls.map(([line]) => String(line));

const finalize = (processor: BidderProcessor) => (processor as any).checkTaskCompletion('t-1');

describe('BidderProcessor — 收尾生成报告（checkTaskCompletion）', () => {
  beforeEach(() => objects.clear());

  it('重新分析后收尾：同一个键的文件登记原地更新，报告行写全，任务为「分析完成」且无原因', async () => {
    const db = fakeDb({
      // 重新分析之后的现场：上一轮的文件登记还在、存储里是旧文档，报告行只剩这一轮刚写的串通检测结果
      fileAssets: [{ id: 'fa-old', key: KEY, originalName: '旧文件名.docx', mimeType: DOCX_MIME, size: 3, sha256: '旧指纹', category: 'ai_bid_report' }],
      report: { taskId: 't-1', fraudIndicators: FRAUD },
      task: { status: 'ANALYZING' },
    });
    objects.set(KEY, Buffer.from('旧文档'));

    await finalize(await build(db));

    const asset = db.fileAssets.get(KEY)!;
    expect(asset.id).toBe('fa-old'); // 还是那一行，没有多出第二行
    expect(db.fileAssets.size).toBe(1);
    expect(asset).toMatchObject({
      size: DOCX.length,
      sha256: sha256(DOCX),
      category: 'ai_bid_report',
      mimeType: DOCX_MIME,
      originalName: buildStandardFileName({ code: 'P-1', name: '测试项目', docType: '投标文件分析报告' }),
    });
    expect(objects.get(KEY)?.equals(DOCX)).toBe(true);
    // 登记上的指纹就是存储里那份文档的指纹（此前登记是旧的、文档已被覆盖，两者对不上）
    expect(asset.sha256).toBe(sha256(objects.get(KEY)!));
    expect(db.report()).toMatchObject({ ...REPORT_DATA, docxFileId: 'fa-old', fraudIndicators: FRAUD });
    expect(db.task()).toMatchObject({ status: 'COMPLETED', failureReason: null });
  });

  it('第一次生成：新建登记，报告行指向它', async () => {
    const db = fakeDb();

    await finalize(await build(db));

    const asset = db.fileAssets.get(KEY)!;
    expect(asset).toMatchObject({ id: 'fa-new', size: DOCX.length, sha256: sha256(DOCX), category: 'ai_bid_report' });
    expect(objects.get(KEY)?.equals(DOCX)).toBe(true);
    expect(db.report()).toMatchObject({ ...REPORT_DATA, docxFileId: 'fa-new', fraudIndicators: FRAUD });
    expect(db.task()).toMatchObject({ status: 'COMPLETED', failureReason: null });
  });

  it('报告生成出错：任务为「部分完成」并带原因——原因给人看、不含原始报错，原始报错进日志', async () => {
    const RAW = 'connect ECONNREFUSED 10.0.0.9:9000';
    const db = fakeDb();
    const processor = await build(db, jest.fn(async () => { throw new Error(RAW); }));

    await finalize(processor);

    expect(db.task()).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', failureReason: REPORT_REASON });
    expect(db.task().failureReason).not.toContain('ECONNREFUSED');
    // 各家的分析结果不受影响，报告行没有文档编号
    expect(db.report()).toMatchObject({ fraudIndicators: FRAUD });
    expect(db.report().docxFileId).toBeUndefined();
    expect(logs(processor, 'error').some((line) => line.includes(RAW))).toBe(true);
    // 不能只是一条告警：此前就是这样被吞掉的
    expect(logs(processor, 'warn').some((line) => line.includes('report generation failed'))).toBe(false);
  });

  it('报告出错的原因是中文说明时保留，照旧写成「〈阶段〉未完成：〈原因〉」', async () => {
    const db = fakeDb();
    await finalize(await build(db, jest.fn(async () => { throw new Error('报告数据不完整'); })));
    expect(db.task()).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', failureReason: '分析报告生成未完成：报告数据不完整' });
  });

  it('上一次报告出错、这一次生成成功：原因清掉，状态回到「分析完成」', async () => {
    const db = fakeDb({ task: { status: 'COMPLETED_WITH_ERRORS', failureReason: REPORT_REASON } });

    await finalize(await build(db));

    expect(db.task()).toMatchObject({ status: 'COMPLETED', failureReason: null });
    expect(db.report().docxFileId).toBe('fa-new');
  });

  it('只有失败家、报告没到生成那一步：状态仍是「部分完成」，原因列为空（失败原因在各家行上）', async () => {
    const db = fakeDb({
      bidders: [
        { id: 'br-1', status: 'COMPLETED', keyInfo: { quotePrice: 100 }, bidSupplier: { supplierName: '甲公司' } },
        { id: 'br-2', status: 'FAILED', failureReason: '乙原因', bidSupplier: { supplierName: '乙公司' } },
      ],
      task: { status: 'COMPLETED_WITH_ERRORS', failureReason: REPORT_REASON },
    });

    await finalize(await build(db));

    expect(db.task()).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', failureReason: null });
  });

  it('有失败家、报告也出错：状态「部分完成」，原因列放报告的原因', async () => {
    const db = fakeDb({
      bidders: [
        { id: 'br-1', status: 'COMPLETED', keyInfo: { quotePrice: 100 }, bidSupplier: { supplierName: '甲公司' } },
        { id: 'br-2', status: 'COMPLETED', keyInfo: { quotePrice: 110 }, bidSupplier: { supplierName: '乙公司' } },
        { id: 'br-3', status: 'FAILED', failureReason: '丙原因', bidSupplier: { supplierName: '丙公司' } },
      ],
    });
    const processor = await build(db, jest.fn(async () => { throw new Error('ECONNREFUSED'); }));

    await finalize(processor);

    expect(db.task()).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', failureReason: REPORT_REASON });
  });
});
