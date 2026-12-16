import { Injectable, BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { OCR_UNLIMITED_PAGES, OcrService } from './ocr.service';
import { OCR_SOURCES } from './ocr-sources';
import { getUploadDir } from '../project-management/docx/file-utils';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { processFile } from '../ai-bid-analysis/utils/file-processor';
import { resolveLocalAttachmentPath } from '../common/attachment-key.util';

/** 两入口共用的取文输入：附件行上取文要用的三列 */
type TextSource = { id: string; fileName: string; extractedText: string | null };

/**
 * PMI「采购文件」步骤附件取文（2026-12-07 自 ScorePointExtractorService 抽出）：
 * 评分标准 AI 的三个消费面（得分点补充/整表生成/（已撤的批量提取)）共用同一读法——
 * LocalAiModule 全局注册，ai 模块的整表生成端点与 bid 模块的得分点端点都能注入。
 *
 * 读法（与抽出前零变化）：BP→PMI 定位该轮 03 阶段附件（本地盘双轨），extractedText
 * DB 懒缓存直读（扫描件 OCR 分钟级），否则 processFile 现算并回写懒缓存。
 *
 * 两个入口定位附件：BP 主键（resolveTenderAttachment/getTenderText）与 PMI 主键
 * （getTenderTextByPmiItem，2026-12-11 资格条款流——04 发布前 BidProject 可能尚未懒建）；
 * 取文段（textOfAttachment）两入口共用。
 */
@Injectable()
export class TenderTextService {
  private readonly cache = new Map<string, { text: string; expiresAt: number }>();
  private static readonly CACHE_TTL_MS = 1 * 60 * 1000; // 1 min；重型提取另有 DB 级懒缓存兜底

  constructor(
    private readonly prisma: PrismaService,
    private readonly ocr: OcrService,
  ) {}

  /** 03 阶段提取源解析（2026-09-26 用户裁定：撤公告链——公告是 04 之后才有的内容，
   *  评分标准已前置到 03，提取只认「采购文件」步骤的文件）：
   *  - sourceAttachmentId 给定（完成向导=正式盖章版指针；评分标准按钮=用户多文件时选定的源）
   *    → 直读该附件，并校验其归属本项目（PMI）的「采购文件」步骤；
   *  - 未给定 → 兜底取该轮 03 阶段最新附件（不限类型）。
   *  注意 PMI 阶段附件是**本地盘存储**（persistUploadedFile→getUploadDir()+writeFile，
   *  objectKey 仅 `project-management/<file>` 命名约定，不进 MinIO）——须读本地文件。
   *  返回 null = 无可用文件（对 AI 生成是合法输入态：仅按编写内容生成）。 */
  async resolveTenderAttachment(
    projectId: string,
    sourceAttachmentId?: string,
  ): Promise<{ id: string; fileName: string; extractedText: string | null; buffer: Buffer | null } | null> {
    const bp = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { projectManagementItemId: true, round: true },
    });
    if (!bp?.projectManagementItemId) return null;

    const att = sourceAttachmentId
      ? await this.prisma.attachment.findUnique({
          where: { id: sourceAttachmentId },
          select: {
            id: true,
            fileName: true,
            objectKey: true,
            extractedText: true,
            projectManagementStageId: true,
          },
        })
      : await this.prisma.attachment.findFirst({
          where: {
            projectManagementStage: {
              projectManagementItemId: bp.projectManagementItemId,
              stageKey: 'TENDER_DOCUMENT',
              round: bp.round ?? 1,
            },
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            fileName: true,
            objectKey: true,
            extractedText: true,
            projectManagementStageId: true,
          },
        });
    if (!att) return null;

    // 显式指定源：校验归属（本项目 03 步骤；不强制轮次——跨轮取旧文件无危害，仅提示层面约束）。
    // stageId 为空（项目级/其他归属附件）同样拒绝——审查修复：初版仅在 stageId 非空时校验，
    // 无阶段附件会静默绕过（越权提取口子）。
    if (sourceAttachmentId) {
      const stage = att.projectManagementStageId
        ? await this.prisma.projectManagementStage.findUnique({
            where: { id: att.projectManagementStageId },
            select: { projectManagementItemId: true, stageKey: true },
          })
        : null;
      if (!stage
        || stage.projectManagementItemId !== bp.projectManagementItemId
        || stage.stageKey !== 'TENDER_DOCUMENT') {
        throw new BadRequestException({ error: '提取源文件不属于本项目「采购文件」步骤', code: 'SOURCE_INVALID' });
      }
    }

    try {
      const stored = att.objectKey.replace(/^project-management\//, '');
      const buffer = await readFile(resolve(getUploadDir(), stored));
      return { id: att.id, fileName: att.fileName, extractedText: att.extractedText, buffer };
    } catch {
      return null;
    }
  }

  /** 取采购文件全文（无文件返回 null——调用方自行决定仅按编写内容生成）。 */
  async getTenderText(projectId: string, sourceAttachmentId?: string): Promise<string | null> {
    const cacheKey = sourceAttachmentId ? `${projectId}:${sourceAttachmentId}` : `${projectId}:auto`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.text;
    }
    const att = await this.resolveTenderAttachment(projectId, sourceAttachmentId);
    if (!att?.buffer) return null;

    // 取文段与 PMI 入口共用（懒缓存直读 / 现算并回写懒缓存）；本入口另有一分钟进程内缓存，
    // 逐项提取零成本命中。出错不落缓存（照常上抛）
    const text = await this.textOfAttachment(att, att.buffer);
    this.cache.set(cacheKey, { text, expiresAt: Date.now() + TenderTextService.CACHE_TTL_MS });
    return text;
  }

  /** PMI 主键入口（2026-12-11 资格条款流）：04 发布前 BidProject 可能尚未懒建，
   *  公告向导预览步的资格条件提取按 PMI 直取 03 附件——显式指针优先（校验归属本项目 03），
   *  未传兜底当前轮 03 最新附件。attachmentId 为空=无可用文件；text 为空而 attachmentId
   *  非空=有文件但没取到字（调用方自行区分）。 */
  async getTenderTextByPmiItem(
    pmiId: string,
    sourceAttachmentId?: string,
  ): Promise<{ text: string | null; fileName: string | null; attachmentId: string | null }> {
    const pmi = await this.prisma.projectManagementItem.findUnique({
      where: { id: pmiId },
      select: { currentRound: true },
    });
    if (!pmi) return { text: null, fileName: null, attachmentId: null };

    const stage = await this.prisma.projectManagementStage.findFirst({
      where: { projectManagementItemId: pmiId, stageKey: 'TENDER_DOCUMENT', round: pmi.currentRound ?? 1 },
      select: { id: true },
    });

    const att = sourceAttachmentId
      ? await this.prisma.attachment.findUnique({
          where: { id: sourceAttachmentId },
          select: { id: true, fileName: true, objectKey: true, extractedText: true, projectManagementStageId: true },
        })
      : stage
        ? await this.prisma.attachment.findFirst({
            where: { projectManagementStageId: stage.id },
            orderBy: { createdAt: 'desc' },
            select: { id: true, fileName: true, objectKey: true, extractedText: true, projectManagementStageId: true },
          })
        : null;
    if (!att) return { text: null, fileName: null, attachmentId: null };

    // 显式指定源：校验归属本项目 03 步骤（不强制轮次——同 resolveTenderAttachment）；
    // 阶段编号为空（项目级附件）同样拒绝，不留越权提取口子
    if (sourceAttachmentId) {
      const attStage = att.projectManagementStageId
        ? await this.prisma.projectManagementStage.findUnique({
            where: { id: att.projectManagementStageId },
            select: { projectManagementItemId: true, stageKey: true },
          })
        : null;
      if (!attStage || attStage.projectManagementItemId !== pmiId || attStage.stageKey !== 'TENDER_DOCUMENT') {
        throw new BadRequestException({ error: '提取源文件不属于本项目「采购文件」步骤', code: 'SOURCE_INVALID' });
      }
    }

    if (att.extractedText) return { text: att.extractedText, fileName: att.fileName, attachmentId: att.id };
    try {
      const buffer = await readFile(resolveLocalAttachmentPath(att.objectKey));
      const text = await this.textOfAttachment(att, buffer);
      return { text, fileName: att.fileName, attachmentId: att.id };
    } catch (err) {
      // 识别服务故障、附件键不合规照常上抛；其余取文失败（文件已删、解析器报错）=有文件但没取到字
      if (err instanceof ServiceUnavailableException || err instanceof BadRequestException) throw err;
      return { text: null, fileName: att.fileName, attachmentId: att.id };
    }
  }

  /** 附件 → 全文（BP/PMI 两入口共用）：懒缓存直读，否则现算并回写懒缓存。
   *  识别服务故障译成 OCR_UNAVAILABLE；其余取文错误原样上抛——吞不吞由各入口定口径
   *  （BP 入口=故障即报错；PMI 入口=没取到字）。 */
  private async textOfAttachment(att: TextSource, buffer: Buffer): Promise<string> {
    // DB 懒缓存直读（扫描件 OCR 分钟级——重提取/换入口不再重跑）
    if (att.extractedText) return att.extractedText;

    let processed: Awaited<ReturnType<typeof processFile>>;
    try {
      processed = await processFile(this.ocr, buffer, att.fileName, OCR_UNLIMITED_PAGES, { source: OCR_SOURCES.scoreStandard, docName: att.fileName });
    } catch (err) {
      // 识别服务故障 ≠ 采购文件没文字——说明白是服务的问题，别让 500 引导经办人去换文件
      if (err instanceof ServiceUnavailableException) {
        throw new ServiceUnavailableException({
          code: 'OCR_UNAVAILABLE',
          error: '文字识别服务暂时不可用，请稍后重试或联系系统维护人员',
        });
      }
      throw err;
    }
    // 提取文本落库懒缓存（fire-and-forget；失败不影响本次提取）
    if (processed.text.trim().length > 0) {
      this.prisma.attachment.update({
        where: { id: att.id },
        data: { extractedText: processed.text, extractedTextAt: new Date() },
      }).catch(() => { /* 缓存写入失败静默 */ });
    }
    return processed.text;
  }
}
