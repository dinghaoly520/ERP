/** 阶段附件上传的协调（2026-11-25 spec §4.3：落盘即返回，提取转后台）。
 *
 *  upload 先跑同步段——规则校验、落盘、建附件记录——到这里上传已经成立；再把提取段包成任务交给任务登记表
 *  限时等待。扫描件的正文识别要几分钟，不能让上传请求一直等着，否则请求会被门户代理的时限掐断，
 *  用户看到「上传失败」而附件其实已经落库。三种结局都是上传成功：
 *   - 等待上限内提取完成：{ ...附件记录, extractedInfo }，与拆段之前一致；
 *   - 没等到：{ ...附件记录, extractedInfo: null, extractedPending: true, pendingJobId }，前端凭单号重取；
 *   - 等待期内提取意外失败：{ ...附件记录, extractedInfo: null, extractedFailed: true }。
 *  状态码三种结局都与之前一致，由控制器按 POST 的默认值给。 */
import { Injectable, Logger } from '@nestjs/common';
import { type Attachment } from '@prisma/client';
import { ProjectManagementService } from './project-management.service';
import { PmiPendingJobService } from './pmi-pending-job.service';
import { type StageExtractionFile, type StageExtractedInfo } from './stage-extraction.types';

export type StageUploadResponse = Attachment & {
  extractedInfo: StageExtractedInfo | null;
  /** 提取没在等待上限内完成：附件已建好，识别在后台继续，凭 pendingJobId 重取 */
  extractedPending?: boolean;
  /** 等待期内提取意外失败：附件已建好，上传仍算成功 */
  extractedFailed?: boolean;
  pendingJobId?: string;
};

/** 日志用的错误文本：取 message，没有 message 的值原样转字符串 */
function errorText(error: unknown): string {
  return String((error as { message?: unknown } | null | undefined)?.message ?? error);
}

@Injectable()
export class PmiStageUploadService {
  private readonly logger = new Logger(PmiStageUploadService.name);
  /** 各项目提取队列的链尾：排在它前面的提取都结束了，它才结束 */
  private readonly tails = new Map<string, Promise<void>>();

  constructor(
    private readonly pmi: ProjectManagementService,
    private readonly jobs: PmiPendingJobService,
  ) {}

  /** 同步段落盘并建好附件记录，再限时等提取段。 */
  async upload(
    projectId: string,
    stageKey: string,
    file: Express.Multer.File,
    uploadedById: string | undefined,
    round: number | undefined,
    opts: { ownerId: string | undefined; arrivedAt?: number },
  ): Promise<StageUploadResponse> {
    // 同步段的拒绝（规则不符、项目已不可变更、历史轮只读…）照常让上传失败
    const { record, absolutePath } = await this.pmi.addStageAttachment(projectId, stageKey, file, uploadedById, round);
    // 排队中的任务一直被闭包持有，只留文件的元信息：带上上传缓冲区的话，一次批量上传就会在内存里压住十几份文件
    const meta: StageExtractionFile = { originalname: file.originalname, mimetype: file.mimetype, size: file.size };

    try {
      const outcome = await this.jobs.run(
        opts.ownerId,
        'stage-attachment-extract',
        () => this.enqueue(projectId, () =>
          this.pmi.extractStageAttachmentFields(projectId, stageKey, meta, { absolutePath, attachmentId: record.id })),
        // 提取任务按项目串行、只持有文件元信息，不占在途名额：计入的话一次批量上传就会占满，让别人的操作报「系统繁忙」
        { arrivedAt: opts.arrivedAt, exemptFromLimit: true },
      );
      if (outcome.pending) {
        return { ...record, extractedInfo: null, extractedPending: true, pendingJobId: outcome.jobId };
      }
      return { ...record, extractedInfo: outcome.result.extractedInfo };
    } catch (error) {
      // 豁免名额的任务不会被登记表以「系统繁忙」拒绝，这里接到的只会是提取段在等待期内抛出的错误
      this.logger.warn(
        `附件已上传，正文提取意外失败（项目 ${projectId}，步骤 ${stageKey}，附件 ${record.id}）：${errorText(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
      return { ...record, extractedInfo: null, extractedFailed: true };
    }
  }

  /** 把 task 排到项目队列的末尾，返回它的结果。同一项目的提取按发起先后执行：后一个等前一个结束（成功或失败）
   *  再开始——机器结果之间「后上传者的值生效」才与拆段之前一致；不同项目各排各的，互不等待。 */
  private enqueue<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    // 两种结局都接着往下走：前一个失败不挡后一个
    const run = (this.tails.get(projectId) ?? Promise.resolve()).then(task, task);
    // 链尾只表示「排在前面的都已结束」，不带结果、不带失败
    const tail: Promise<void> = run.then(() => undefined, () => undefined);
    this.tails.set(projectId, tail);
    // 队列排空才清：后面又排了任务时，表里已是别的链尾，留着给后来的排
    void tail.then(() => {
      if (this.tails.get(projectId) === tail) this.tails.delete(projectId);
    });
    return run;
  }
}
