// apps/api/src/ai-bid-analysis/utils/failure-reason.ts
// 异常 → 会落到页面上、库里的「失败原因」（纯函数）。
// 模型服务的错误按类型归类，不看报错文字——模型服务的原始消息带术语，不外露；
// 唯一的例外是 HTTP 400 里说明「超出上下文长度」的那种（模型对超长没有单独的错误码）。
// 其余异常交给出口同款的 userFacingReason：中文说明保留，英文技术串换成兜底文案。
import { userFacingReason } from '../../common/filters/describe-exception.util';
import { LlmHttpError, LlmServiceError } from '../../local-ai/llm.service';
import { ContextOverflowError } from './token-budget';

/** 原因部分最长 200 字（阶段前缀不计在内） */
const REASON_MAX_CHARS = 200;

const REASON = {
  tooLarge: '文档过大，超出 AI 模型单次处理上限，本次未做 AI 分析',
  balance: 'AI 分析服务账户余额不足，请联系系统维护人员',
  notAccepted: 'AI 分析请求未被接受，请联系系统维护人员',
  notConfigured: 'AI 分析服务尚未配置，请联系系统维护人员',
  busy: 'AI 分析服务繁忙，请稍后重试',
  incomplete: 'AI 分析结果未能完整生成，请重新分析',
  unavailable: 'AI 分析服务暂不可用，请稍后重试',
  fallback: 'AI 分析未完成，请重新分析；持续失败请联系系统维护人员',
} as const;

/**
 * 写进「失败原因」字段的中文说明。
 * 带 stage（如「读取招标文件」）时写成「〈阶段〉未完成：〈原因〉」，让人看得出卡在哪一步。
 * fallback 只在轮不到兜底以外的归类时用到（英文技术串、空消息、不是异常的输入）：调用处可以换成贴切的说法——
 * 不调模型的步骤（如收尾生成报告）不该说「AI 分析未完成」；不传就是 AI 分析的那句。模型服务的错误仍按类型归类，不受它影响。
 */
export function failureReasonFor(error: unknown, stage?: string, fallback?: string): string {
  const fallbackText = fallback ?? REASON.fallback;
  let reason: string;
  if (error instanceof ContextOverflowError) {
    reason = REASON.tooLarge;
  } else if (error instanceof LlmHttpError) {
    const status = error.upstreamStatus;
    if (status === 402) {
      reason = REASON.balance;
    } else if (status === 429 || status >= 500) {
      reason = REASON.busy;
    } else if (
      status === 400 &&
      /maximum context length/i.test(error.message)
    ) {
      reason = REASON.tooLarge;
    } else {
      reason = REASON.notAccepted;
    }
  } else if (error instanceof LlmServiceError) {
    switch (error.kind) {
      case 'truncated':
        reason = REASON.incomplete;
        break;
      case 'not_configured':
        reason = REASON.notConfigured;
        break;
      default:
        reason = REASON.unavailable;
    }
  } else {
    reason = userFacingReason(error, fallbackText);
  }
  const clipped =
    reason.length > REASON_MAX_CHARS
      ? reason.slice(0, REASON_MAX_CHARS)
      : reason;
  return stage ? `${stage}未完成：${clipped}` : clipped;
}

/** 收尾生成报告这一步的名字 */
export const REPORT_FAILURE_STAGE = '分析报告生成';
/** 报告没生成、又轮不到其它归类时的说法。这一步不调模型，兜底不提「AI 分析未完成」（各家的分析结果都在）；
 *  也不说「请重新分析」——这句话显示在 :3007 进度卡上，只有报告没生成时旁边就是「重新生成报告」，
 *  不该把人引到会清空全部分析结果的那条路（2026-12-03） */
export const REPORT_FAILURE_FALLBACK = '系统出错，请稍后重试；持续失败请联系系统维护人员';

/**
 * 分析报告没生成的原因（写进任务行、回给「重新生成报告」的调用方）。
 * 分析进程收尾与 :3007 的「重新生成报告」接口共用——两个入口写出同一句原因。
 */
export function reportFailureReasonFor(error: unknown): string {
  return failureReasonFor(error, REPORT_FAILURE_STAGE, REPORT_FAILURE_FALLBACK);
}
