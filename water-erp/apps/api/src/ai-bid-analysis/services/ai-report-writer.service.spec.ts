// apps/api/src/ai-bid-analysis/services/ai-report-writer.service.spec.ts
// 写分析报告（AiReportWriterService）：拼报告数据 → 出文档 → 存对象存储 → 文件登记 → 报告行。
// 两个调用方共用它——分析进程收尾（所有供应商分析结束后）与 :3007 的「重新生成报告」接口（收尾时报告出错后单独重做）。
// 对象存储与文件登记的断言从 bidder.processor.report.spec.ts 原样搬来（2026-12-03 抽成服务时）：
// 登记按「同一个键有则更新」——键按任务号写死，重新分析之后上一轮的登记还在，新建会撞键的唯一约束。
import { Test } from '@nestjs/testing';
import { createHash } from 'crypto';
import { buildStandardFileName } from '@water-erp/shared';
import { AiReportWriterService, aiReportObjectKey } from './ai-report-writer.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ReportGeneratorService } from './report-generator.service';
import { DocxGeneratorService } from './docx-generator.service';
import { minioClient } from '../../upload/minio.client';

type Row = Record<string, any>;
const KEY = 'reports/t-1/ai-bid-analysis-report.docx';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOCX = Buffer.from('这一轮生成的报告文档');
const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
const REPORT_DATA = { summary: { scoringMethod: '按评分标准逐项评分' }, ranking: [{ rank: 1, bidderName: '甲公司' }], conclusion: '测试结论' };
const FRAUD = { riskLevel: 'low', indicators: [] };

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
 * 假库：只建模写报告走到的读写，约束与真实数据库一致——文件登记的键唯一，已有同键的行时新建被拒。
 * 写入直接落到内存行上：断言的是行上最后留下的值。
 */
function fakeDb(opts: { fileAssets?: Row[]; report?: Row | null; task?: Row | null } = {}) {
  const fileAssets = new Map<string, Row>((opts.fileAssets ?? []).map((r) => [r.key, { ...r }]));
  let report: Row | null = opts.report ? { ...opts.report } : null;
  // opts.task 传 null 表示任务不存在；不传是默认的任务行
  const task: Row | null = opts.task === undefined
    ? { id: 't-1', status: 'COMPLETED_WITH_ERRORS', project: { name: '测试项目', projectCode: 'P-1' } }
    : opts.task;
  const bidders = [
    { id: 'br-1', status: 'COMPLETED', keyInfo: { quotePrice: 100 }, bidSupplier: { supplierName: '甲公司' } },
    { id: 'br-2', status: 'COMPLETED', keyInfo: { quotePrice: 110 }, bidSupplier: { supplierName: '乙公司' } },
  ];
  const prisma = {
    aiBidAnalysisTask: {
      findUnique: jest.fn(async () => task),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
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
  };
  // 断言时报告行一定已经被读到过；类型上按非空给
  return { prisma, fileAssets, report: () => report as Row, task: () => task };
}

async function build(db: ReturnType<typeof fakeDb>, docx: jest.Mock = jest.fn(async () => DOCX)) {
  const module = await Test.createTestingModule({
    providers: [
      AiReportWriterService,
      { provide: PrismaService, useValue: db.prisma },
      { provide: ReportGeneratorService, useValue: { generate: jest.fn(async () => REPORT_DATA) } },
      { provide: DocxGeneratorService, useValue: { generate: docx } },
    ],
  }).compile();
  return module.get(AiReportWriterService);
}

describe('AiReportWriterService — 写分析报告', () => {
  beforeEach(() => objects.clear());

  it('对象键按任务号写死：同一个任务永远写到同一个键', () => {
    expect(aiReportObjectKey('t-1')).toBe(KEY);
  });

  it('第一次写：文档进对象存储，文件登记新建，报告行带全部内容并指向这份文档；返回文档编号', async () => {
    const db = fakeDb();

    const res = await (await build(db)).writeReport('t-1');

    const asset = db.fileAssets.get(KEY)!;
    expect(asset).toMatchObject({ id: 'fa-new', size: DOCX.length, sha256: sha256(DOCX), category: 'ai_bid_report', mimeType: DOCX_MIME });
    expect(asset.originalName).toBe(buildStandardFileName({ code: 'P-1', name: '测试项目', docType: '投标文件分析报告' }));
    expect(objects.get(KEY)?.equals(DOCX)).toBe(true);
    expect(db.report()).toMatchObject({ ...REPORT_DATA, docxFileId: 'fa-new' });
    expect(res).toEqual({ fileAssetId: 'fa-new' });
  });

  it('同一个键已有登记（重新分析之后）：那一行原地更新，名称、大小、指纹换成这一次的；登记的指纹就是存储里那份文档的', async () => {
    const db = fakeDb({
      // 重新分析之后的现场：上一轮的文件登记还在、存储里是旧文档，报告行只剩这一轮刚写的串通检测结果
      fileAssets: [{ id: 'fa-old', key: KEY, originalName: '旧文件名.docx', mimeType: DOCX_MIME, size: 3, sha256: '旧指纹', category: 'ai_bid_report' }],
      report: { taskId: 't-1', fraudIndicators: FRAUD },
    });
    objects.set(KEY, Buffer.from('旧文档'));

    await (await build(db)).writeReport('t-1');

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
    expect(db.prisma.fileAsset.create).not.toHaveBeenCalled(); // 新建会撞键的唯一约束——不能用
  });

  it('报告行里已经有的串通检测结果保留，只补上报告内容与文档编号', async () => {
    const db = fakeDb({ report: { taskId: 't-1', fraudIndicators: FRAUD, conclusion: '上一轮的结论' } });

    await (await build(db)).writeReport('t-1');

    expect(db.report()).toMatchObject({ ...REPORT_DATA, conclusion: '测试结论', fraudIndicators: FRAUD });
    // 已有行时检测结果是「不动它」，不是拿生成器带回的那份再写一遍；新建行时才写进去
    const [[{ create, update }]] = db.prisma.aiBidReport.upsert.mock.calls;
    expect(create.fraudIndicators).toEqual(FRAUD);
    expect('fraudIndicators' in update).toBe(false);
    expect(update.docxFileId).toBe('fa-new');
  });

  it('新建报告行时把已有的串通检测结果一起写进去', async () => {
    // 报告行刚被删、检测结果另有来源的情形在真实库里不会出现（结果就存在报告行上）——这里钉的是「新建分支带得上检测结果」
    const db = fakeDb({ report: null });
    db.prisma.aiBidReport.findUnique.mockResolvedValue({ fraudIndicators: FRAUD });

    await (await build(db)).writeReport('t-1');

    const [[{ create }]] = db.prisma.aiBidReport.upsert.mock.calls;
    expect(create.fraudIndicators).toEqual(FRAUD);
    expect(create.taskId).toBe('t-1');
    expect(create.docxFileId).toBe('fa-new');
  });

  it('报告行不存在（收尾时串通检测那一步也出了错）：新建报告行，串通检测结果留空', async () => {
    const db = fakeDb({ report: null });

    await (await build(db)).writeReport('t-1');

    expect(db.report()).toMatchObject({ ...REPORT_DATA, docxFileId: 'fa-new' });
    // 没有检测结果时这一个键不写（不给 Json 列写空值）——行上留空
    expect(db.report().fraudIndicators ?? null).toBeNull();
    const [[{ create, update }]] = db.prisma.aiBidReport.upsert.mock.calls;
    expect('fraudIndicators' in create).toBe(false);
    expect('fraudIndicators' in update).toBe(false);
  });

  it('任务不存在（写报告途中项目被删）：抛出给人看的中文说明，不写存储、不写登记', async () => {
    const db = fakeDb({ task: null });

    await expect((await build(db)).writeReport('t-1')).rejects.toThrow('分析任务不存在');

    expect(objects.size).toBe(0);
    expect(db.fileAssets.size).toBe(0);
    expect(db.prisma.fileAsset.upsert).not.toHaveBeenCalled();
    expect(db.prisma.aiBidReport.upsert).not.toHaveBeenCalled();
  });

  it('出文档那一步出错：原样往上抛，不在里面吞掉；不写存储、不写登记、不碰任务行（留痕由调用方决定）', async () => {
    const RAW = 'connect ECONNREFUSED 10.0.0.9:9000';
    const db = fakeDb({ report: { taskId: 't-1', fraudIndicators: FRAUD } });
    const docx = jest.fn(async () => { throw new Error(RAW); });

    await expect((await build(db, docx)).writeReport('t-1')).rejects.toThrow(RAW);

    expect(objects.size).toBe(0);
    expect(db.fileAssets.size).toBe(0);
    expect(db.report().docxFileId).toBeUndefined();
    expect(db.prisma.aiBidAnalysisTask.update).not.toHaveBeenCalled();
    expect(db.prisma.aiBidAnalysisTask.updateMany).not.toHaveBeenCalled();
  });

  it('存对象存储那一步出错：同样往上抛；文件登记不建（存储里没有东西，不能留一条指向空的登记）', async () => {
    const RAW = 'S3Error: Storage backend has reached its minimum free drive threshold';
    (minioClient.putObject as jest.Mock).mockRejectedValueOnce(new Error(RAW));
    const db = fakeDb();

    await expect((await build(db)).writeReport('t-1')).rejects.toThrow('minimum free drive');

    expect(db.fileAssets.size).toBe(0);
    expect(db.prisma.aiBidReport.upsert).not.toHaveBeenCalled();
  });
});
