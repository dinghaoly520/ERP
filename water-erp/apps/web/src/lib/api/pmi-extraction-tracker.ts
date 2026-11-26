/**
 * 跟踪转后台的附件文字识别（2026-11-25，spec 2026-11-25-pmi-heavy-endpoints-pending-design §4.6）。
 *
 * 阶段附件上传的提取没在等待上限内完成时，上传结果带 `extractedPending: true` 与 `pendingJobId`
 * ——附件已经建好，文字识别在后台继续。上传封装（uploadProjectStageAttachment）拿到这种结果
 * 就到这里登记，详情面板的上传队列、向导与弹窗都走同一处；详情面板统一订阅：上传行显示
 * 「文字识别中」，结果晚到时自动合入。
 *
 * 登记后立刻发 started，再凭单号重取到结果为止：拿到结果发 settled，任何失败（任务丢失、超时、
 * 调用方取消）发 failed——面板不区分失败的原因，一律提示可重新上传或使用 AI 提取。
 */
import { pollPendingJob, type PendingPollOptions } from './pm-pending';
import type { ExtractedInfo } from './project-management';

export interface StageExtractionEvent {
  type: 'started' | 'settled' | 'failed';
  projectId: string;
  jobId: string;
  extractedInfo?: ExtractedInfo | null;
}

/** 提取任务的结果包了一层：`{ extractedInfo }` */
type StageExtractionResult = { extractedInfo: ExtractedInfo | null };

/** 在途的提取任务：单号 → 所属项目 */
const tracked = new Map<string, string>();
const listeners = new Set<(e: StageExtractionEvent) => void>();

function emit(event: StageExtractionEvent) {
  for (const listener of listeners) listener(event);
}

/** 登记一个转后台的提取；同一单号只登记一次。登记后不等，结局经事件告知订阅者 */
export function trackStageExtraction(projectId: string, jobId: string, opts?: PendingPollOptions): void {
  if (tracked.has(jobId)) return;
  tracked.set(jobId, projectId);
  emit({ type: 'started', projectId, jobId });
  void pollPendingJob<StageExtractionResult>(jobId, opts).then(
    (result) => {
      tracked.delete(jobId);
      // 任务结束但没带结果时交回 undefined，与「提取信息为空」同样处理
      emit({ type: 'settled', projectId, jobId, extractedInfo: result?.extractedInfo ?? null });
    },
    () => {
      tracked.delete(jobId);
      emit({ type: 'failed', projectId, jobId });
    },
  );
}

/** 订阅提取任务的进展；返回退订函数 */
export function subscribeStageExtraction(listener: (e: StageExtractionEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 某个项目还有几个提取在途 */
export function pendingStageExtractions(projectId: string): number {
  let count = 0;
  for (const owner of tracked.values()) {
    if (owner === projectId) count += 1;
  }
  return count;
}
