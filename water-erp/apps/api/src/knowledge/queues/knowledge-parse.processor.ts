// apps/api/src/knowledge/queues/knowledge-parse.processor.ts
// 知识库解析后台 processor（2026-11-06 异步化）：由 ai-bid worker 进程承载（2026-11-06 裁定并入，不另起进程）。
// 流程：查行（无/非 PARSING→no-op）→ MinIO 取件 → 解析（onProgress 按 OCR 批次回写页进度）
// → 分块 → 嵌入（失败=降级 indexed:false，非 FAILED——2026-11-03 §4.2 语义）
// → 行置 READY → 向量入库（失败仅 log，reindex 可补）。
// 末次尝试失败 → 行置 FAILED + error（前端可一键重试，重试吃 OCR 批次缓存秒级完成）。
import { Processor, WorkerHost, InjectQueue } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { DocumentParserService } from '../services/document-parser.service';
import { OCR_SOURCES } from '../../local-ai/ocr-sources';
import { TextSplitterService } from '../services/text-splitter.service';
import { EmbeddingService } from '../../local-ai/embedding.service';
import { VectorSearchService } from '../services/vector-search.service';
import { userFacingReason } from '../../common/filters/describe-exception.util';
import { KNOWLEDGE_PARSE_QUEUE, parseJobOptions } from './knowledge-queue.module';

/** 协作式取消（2026-11-09 实录：解析中删除文件，OCR 照跑 20 分钟白烧串行锁）——
 *  行已不存在时 onProgress/检查点抛出，批循环即刻中止；catch 按干净取消处理（不重试、不写 FAILED）。 */
class KnowledgeParseCancelledError extends Error {
  constructor() {
    super('文件已删除，解析中止');
    this.name = 'KnowledgeParseCancelledError';
  }
}

// 478 页扫描件实测 ~12min；lockDuration 15min 容忍长解析（BullMQ 处理期间自动续锁，
// 该值防事件循环被大 buffer 同步操作长阻塞时误判 stalled）。并发默认 1：OCR 服务容量有限。
/** 解析抛出英文技术串时落库的失败原因——FAILED 的 error 会在知识库文件列表里悬停显示，
 *  原文只进日志（2026-11-30 报错直出用户检查清单 漏点 10）。 */
const PARSE_FAILED_REASON = '文件解析失败，请检查文件是否损坏或加密后重试';

@Processor(KNOWLEDGE_PARSE_QUEUE, {
  concurrency: Math.max(1, Number(process.env.KNOWLEDGE_PARSE_CONCURRENCY) || 1),
  lockDuration: 900_000,
})
export class KnowledgeParseProcessor extends WorkerHost {
  private readonly logger = new Logger(KnowledgeParseProcessor.name);

  constructor(
    private prisma: PrismaService,
    private storage: StorageService,
    private parser: DocumentParserService,
    private splitter: TextSplitterService,
    private embedding: EmbeddingService,
    private vectorSearch: VectorSearchService,
    @InjectQueue(KNOWLEDGE_PARSE_QUEUE) private parseQueue: Queue,
  ) {
    super();
  }

  /** PARSING 死态清扫（评审 I-2）：FAILED 只在 processor catch 里落库，三类路径绕过它——
   *  末次尝试中 worker 被 kill（stall 烧光 attempts）、上传时 queue.add 抛错（行已建 job 未入）、
   *  重复 stall。removeOnFail=true 使丢失 job 无迹可查 → 行永卡 PARSING（前端永久轮询、retry 拒收、
   *  dedup 吸收重传）。worker 每次启动清扫：PARSING 行若队列无活 job → 重入队（幂等恢复）。 */
  async onModuleInit(): Promise<void> {
    try {
      const stuck = await this.prisma.knowledgeFile.findMany({
        where: { status: 'PARSING' },
        select: { id: true },
      });
      for (const row of stuck) {
        const job = await this.parseQueue.getJob(row.id).catch(() => undefined);
        const state = job ? await job.getState().catch(() => 'unknown') : 'missing';
        const alive = state === 'waiting' || state === 'delayed' || state === 'active' || state === 'waiting-children';
        if (!alive) {
          await this.parseQueue.add('parse', { fileId: row.id }, parseJobOptions(row.id));
          this.logger.warn(`Sweeper re-enqueued stuck PARSING file ${row.id}（job ${state}——worker 被杀/入队失败的兜底）`);
        }
      }
    } catch (err) {
      // 清扫失败不阻断 worker 启动（下次重启再扫）
      this.logger.error(`PARSING sweeper failed: ${err}`);
    }
  }

  async process(job: Job<{ fileId: string }>): Promise<void> {
    const { fileId } = job.data;
    const file = await this.prisma.knowledgeFile.findUnique({ where: { id: fileId } });
    // 行已删（解析中删除）或已非 PARSING（重复 job 重放）→ no-op
    if (!file || file.status !== 'PARSING') {
      this.logger.log(`Skip knowledge-parse job: file ${fileId} ${file ? `status=${file.status}` : 'not found'}`);
      return;
    }

    try {
      const buffer = await this.storage.download(file.objectKey);
      const assertAlive = async () => {
        // 文件被删 → 协作式取消（每 OCR 批一次，DB count 代价可忽略）
        const alive = await this.prisma.knowledgeFile.count({ where: { id: fileId } });
        if (alive === 0) throw new KnowledgeParseCancelledError();
      };
      // strictOcr=true（2026-11-10 生产实录）：扫描件 OCR 失败/空结果必须抛错落 FAILED——
      // 此前宽容降级返回 pdf-parse 残稀文本，被误标 READY(1 chunk)，前端永无失败提示。
      // engine='local'（2026-11-30 裁定 6）：知识库解析恒走本机引擎——在线文本带 Markdown/HTML
      // 标记且按次计费，知识库分块/检索不需要；缓存只读本机桶，绝不命中别的调用方缓存的在线结果
      const content = await this.parser.parse(buffer, file.mimeType, file.fileName, async (processed, total) => {
        // 进度回写失败不得中断解析（fire-and-forget）；processedPages 仅展示用，乱序无害
        void this.prisma.knowledgeFile
          .update({
            where: { id: fileId },
            data: { processedPages: processed, ...(total > 0 ? { totalPages: total } : {}) },
          })
          .catch(() => undefined);
        await assertAlive();
      }, { strictOcr: true, engine: 'local', source: OCR_SOURCES.knowledgeParse });

      // 空内容防线（2026-11-19 扫描件准入修复）：任何路径产出空文本都不得 READY
      // ——空白 docx/txt、OCR 空结果的图片等；落 FAILED 让用户可见可重试，
      // 防下游（提取/检索）拿到空 content 全程静默无产出
      if (!content.trim()) {
        throw new Error('解析结果为空：文档无文本内容（空白文件或无文字层且 OCR 无结果）');
      }

      await assertAlive(); // 嵌入前检查点（OCR 后、长嵌入前的取消窗口）
      const textChunks = this.splitter.split(content);
      let embeddings: number[][] = [];
      let indexed = true;
      if (textChunks.length > 0) {
        try {
          // 嵌入进度（2026-11-10）：块级日志消掉「看着像死了」的静默窗口（676 块在 4 核上可达 ~1h）
        embeddings = await this.embedding.embed(
          textChunks.map((c) => c.content),
          (done, total) => {
            if (done === total || done % 50 === 0) {
              this.logger.log(`Embedding progress: ${done}/${total} chunks（${file.fileName}）`);
            }
          },
        );
        } catch (err) {
          // 2026-11-03 §4.2 降级：嵌入不可用不翻 FAILED——文件已解析成功，恢复后 reindex 补建
          this.logger.warn(`Embedding degraded for ${file.fileName}: ${err}`);
          embeddings = [];
          indexed = false;
        }
      }

      await assertAlive(); // READY 落库/向量写入前检查点
      await this.prisma.knowledgeFile.update({
        where: { id: fileId },
        data: { status: 'READY', content, chunkCount: textChunks.length, indexed, error: null },
      });

      // guard：validateVector(undefined) 会抛 TypeError（旧同步链降级时 insertChunks 实际静默失败）——
      // 嵌入缺失时显式跳过向量入库，reindex 可补
      if (textChunks.length > 0 && embeddings.length === textChunks.length) {
        try {
          // M-2 幂等化：先清同 fileId 旧块——stall 重跑/并发 reindex 等同 fileId 双执行不产生双份向量
          await this.vectorSearch.deleteByFileId(fileId);
          await this.vectorSearch.insertChunks(
            textChunks.map((chunk, i) => ({
              collectionName: file.knowledgeBaseId,
              fileId,
              content: chunk.content,
              embedding: embeddings[i],
              metadata: { fileName: file.fileName, startOffset: chunk.startOffset },
            })),
          );
        } catch (err) {
          // 向量失败不翻 FAILED：行已 READY、content 在库，重建索引可补
          this.logger.error(`Vector insert error for ${file.fileName} (reindex 可补): ${err}`);
        }
      } else if (textChunks.length > 0) {
        this.logger.log(`嵌入降级：${file.fileName} 分块未写向量，嵌入恢复后请重建索引`);
      }

      this.logger.log(`Knowledge file ready: ${file.fileName} (${textChunks.length} chunks, indexed=${indexed})`);
    } catch (err) {
      // 干净取消：行已删（检查点抛出，或写库撞 P2025）——不重试、不写 FAILED（行没了写也会炸）
      if (err instanceof KnowledgeParseCancelledError || (err as { code?: string })?.code === 'P2025') {
        this.logger.log(`Knowledge parse cancelled (file deleted): ${fileId}`);
        return;
      }
      const message = String((err as Error)?.message ?? err).slice(0, 500);
      const attempts = (job.opts?.attempts as number | undefined) ?? 1;
      const isFinal = job.attemptsMade >= attempts;
      if (isFinal) {
        this.logger.error(`Knowledge parse FAILED (attempts ${job.attemptsMade}/${attempts}): ${message}`);
        await this.prisma.knowledgeFile
          .update({ where: { id: fileId }, data: { status: 'FAILED', error: userFacingReason(err, PARSE_FAILED_REASON).slice(0, 500) } })
          .catch((e) => this.logger.error(`FAILED 状态回写亦失败: ${e}`));
        return; // 终局：不 rethrow（removeOnFail 已清 job，死信在 DB）
      }
      this.logger.warn(`Knowledge parse attempt ${job.attemptsMade}/${attempts} failed, will retry: ${message}`);
      throw err; // BullMQ 指数退避重试
    }
  }
}
