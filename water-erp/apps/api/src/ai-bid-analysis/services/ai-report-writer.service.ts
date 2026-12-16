// apps/api/src/ai-bid-analysis/services/ai-report-writer.service.ts
// 写 AI 辅助分析报告：拼报告数据 → 出文档 → 存对象存储 → 文件登记 → 报告行。
// 两个调用方共用（2026-12-03）：分析进程收尾（所有供应商的分析结束后自动跑）与 :3007 的「重新生成报告」
// （收尾时报告出错后单独重做——只用各家已入库的分析结果，不调模型）。这一段不调模型。
// 出错时往上抛：任务行怎么留痕由调用方决定（收尾写原因、置「部分完成」；接口回中文说明）。
import { Injectable } from '@nestjs/common';
import { AiBidAnalysisTask, AiBidderResult, AiBidReport, Prisma } from '@prisma/client';
import { buildStandardFileName } from '@water-erp/shared';
import { aiAnalysisReportTitle } from '../utils/report-title';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { ReportGeneratorService } from './report-generator.service';
import { DocxGeneratorService } from './docx-generator.service';
import { minioClient, MINIO_BUCKET, ensureBucket } from '../../upload/minio.client';
import type { FraudIndicators } from '../types';
import { buildOcrAttention } from '../utils/ocr-attention';

export const AI_REPORT_DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** 报告文档在对象存储里的键：按任务号写死——同一个任务永远写到同一个键、同一行文件登记（原地覆盖） */
export const aiReportObjectKey = (taskId: string): string => `reports/${taskId}/ai-bid-analysis-report.docx`;

/**
 * 出报告至少要几家分析完成。分析进程收尾、:3007 的「重新生成报告」接口、进度聚合认「存量残缺」共用这一个数——
 * 改了一处不改另两处，就会出现「卡片说报告没生成、点下去却生成不了」的对不上。
 */
export const AI_REPORT_MIN_COMPLETED_BIDDERS = 2;

type TaskWithProject = AiBidAnalysisTask & { project: { name: string; projectCode: string | null } };
type BidderWithSupplier = AiBidderResult & { bidSupplier: { supplierName: string } };

@Injectable()
export class AiReportWriterService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reportGenerator: ReportGeneratorService,
    private readonly docxGenerator: DocxGeneratorService,
  ) {}

  /** 同一个任务上正在写、还没写完的报告（按任务号排队，见 writeReport） */
  private readonly inflight = new Map<string, Promise<unknown>>();

  /**
   * 用任务下已分析完成的供应商生成报告并入库，返回报告文档的文件登记编号。
   * 串通检测结果取报告行里现有的（收尾时串通检测那一步先写了行；单独重新生成报告时沿用上一次的结果）。
   *
   * 同一个任务同时来两次写时排成一队，后到的等先到的写完再动手（2026-12-03）：文档写的是同一个键、文件登记
   * 也是同一行。两次交错着写，存储里留的是后写进去的那份、登记上的指纹却可能是先写那份的——日后归档导出
   * 核对指纹就会报「对不上」。排队只在本进程内有效（分析进程与接口各是一个进程）：跨进程的同时写靠任务状态
   * 挡在调用方——报告在写的时候任务还没到结束态，「重新生成报告」接口进不来。
   */
  async writeReport(taskId: string): Promise<{ fileAssetId: string }> {
    // 前一次写失败不传给后一次：排队的每一次写各拿各的结果。写完（成败都算）把排队记录清掉
    const queued = (this.inflight.get(taskId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.writeReportUnqueued(taskId));
    this.inflight.set(taskId, queued);
    try {
      return await queued;
    } finally {
      if (this.inflight.get(taskId) === queued) this.inflight.delete(taskId);
    }
  }

  private async writeReportUnqueued(taskId: string): Promise<{ fileAssetId: string }> {
    const task = await this.prisma.aiBidAnalysisTask.findUnique({
      where: { id: taskId },
      include: { project: { select: { name: true, projectCode: true, procurementMethod: true } } },
    });
    if (!task) throw new Error('分析任务不存在');
    const bidders = await this.prisma.aiBidderResult.findMany({
      where: { taskId, status: 'COMPLETED' },
      include: { bidSupplier: { select: { supplierName: true } } },
    });
    // 调用方（分析进程收尾、「重新生成报告」接口）动手前都查过够 2 家；这里再查一次，是因为调用方查完到动手
    // 之间结果可能被「重新分析」清掉——不足 2 家时不出报告（空报告入库比没有报告更难发现），也不留半截登记
    if (bidders.length < AI_REPORT_MIN_COMPLETED_BIDDERS) {
      throw new Error(`已完成的供应商不足 ${AI_REPORT_MIN_COMPLETED_BIDDERS} 家，无法生成报告`);
    }
    const existingReport = await this.prisma.aiBidReport.findUnique({
      where: { taskId },
      select: { fraudIndicators: true },
    });
    const fraudIndicators = (existingReport?.fraudIndicators as FraudIndicators | null) ?? null;

    const reportData = await this.reportGenerator.generate(
      task as TaskWithProject,
      bidders as BidderWithSupplier[],
      fraudIndicators,
    );
    const ocrAttention = buildOcrAttention({
      tenderPages: task.tenderPages,
      aiProvenance: task.aiProvenance,
      bidders: bidders.map((b) => ({
        bidderResultId: b.id,
        supplierId: b.bidSupplierId,
        supplierName: b.bidSupplier.supplierName,
      })),
    });
    const docxBuffer = await this.docxGenerator.generate(
      reportData as AiBidReport,
      ocrAttention,
      aiAnalysisReportTitle(task.project.procurementMethod),
    );

    await ensureBucket();
    const docxKey = aiReportObjectKey(taskId);
    await minioClient.putObject(MINIO_BUCKET, docxKey, docxBuffer, docxBuffer.length, {
      'Content-Type': AI_REPORT_DOCX_MIME,
    });
    const sha256 = crypto.createHash('sha256').update(docxBuffer).digest('hex');
    // 文件登记按「同一个键有则更新」。键按任务号写死，对象存储里也是原地覆盖——重新分析、单家重试之后
    // 上一轮的登记还在，新建会撞键的唯一约束（2026-12-02 实录：重新分析后报告不再入库、任务照样显示「分析完成」，
    // 登记上的大小和指纹还停在上一轮）。更新时名称、大小、指纹一并换成这一轮的。
    const reportFile = {
      originalName: buildStandardFileName({
        code: task.project.projectCode,
        name: task.project.name,
        tag: task.project.name ? undefined : taskId,
        docType: aiAnalysisReportTitle(task.project.procurementMethod),
      }),
      mimeType: AI_REPORT_DOCX_MIME,
      size: docxBuffer.length,
      sha256,
      category: 'ai_bid_report', // 2026-09-18：专用类目（原 general 无删除保护，回流包/归档引用该报告）
    };
    const fileAsset = await this.prisma.fileAsset.upsert({
      where: { key: docxKey },
      create: { key: docxKey, ...reportFile },
      update: reportFile,
    });

    // 报告行：有则补上报告内容与文档编号。串通检测结果只在新建行时写（以库里现有的为准，生成器带回的那份不用）；
    // 没有检测结果时这一个键不写——不给 Json 列写空值
    const { fraudIndicators: _echoed, ...reportContent } = reportData as Partial<AiBidReport>;
    // 生成器只回报告内容那几列
    const content = { ...reportContent, docxFileId: fileAsset.id } as unknown as Omit<
      Prisma.AiBidReportUncheckedCreateInput,
      'taskId'
    >;
    await this.prisma.aiBidReport.upsert({
      where: { taskId },
      create: {
        taskId,
        ...content,
        ...(fraudIndicators ? { fraudIndicators: fraudIndicators as unknown as Prisma.InputJsonValue } : {}),
      },
      update: content,
    });

    return { fileAssetId: fileAsset.id };
  }
}
