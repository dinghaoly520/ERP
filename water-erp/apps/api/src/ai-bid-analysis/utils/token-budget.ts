// apps/api/src/ai-bid-analysis/utils/token-budget.ts
// 输入 token 预算（纯函数）：把整份文档送进模型之前先估一下规模，超出上限就拒绝发送。
// 取值是方案定的，不要自行微调。
/** 模型上下文窗口（token） */
export const MODEL_CONTEXT_WINDOW = 1_048_576;
/** 默认输出预算（token），与模型服务的默认输出预算一致 */
export const DEFAULT_OUTPUT_BUDGET = 16_384;
/** 安全余量（token）：估算系数有误差，给输出侧留一点余地 */
export const TOKEN_SAFETY_MARGIN = 4_096;
/** 单次调用允许的输入上限（token）= 窗口 − 输出预算 − 安全余量 */
export const MAX_INPUT_TOKENS = MODEL_CONTEXT_WINDOW - DEFAULT_OUTPUT_BUDGET - TOKEN_SAFETY_MARGIN;
/** 中文每字符折合的 token 数（估算系数） */
export const CHINESE_TOKEN_DENSITY = 0.68;

/** 按字符数估算输入 token，向上取整；空串为 0 */
export function estimateInputTokens(text: string): number {
  return Math.ceil(text.length * CHINESE_TOKEN_DENSITY);
}

/** 文档超出模型单次处理上限：调用之前拦下，不花这一笔钱 */
export class ContextOverflowError extends Error {
  constructor() {
    super('文档过大，超出 AI 模型单次处理上限，本次未做 AI 分析');
    this.name = 'ContextOverflowError';
  }
}

/**
 * 断言估算的输入 token 在预算内，超出即抛 ContextOverflowError。
 * outputBudget 传本次调用实际给的输出预算（token），不传按默认值。
 */
export function assertInputWithinBudget(
  estimatedTokens: number,
  outputBudget: number = DEFAULT_OUTPUT_BUDGET,
): void {
  if (estimatedTokens > MODEL_CONTEXT_WINDOW - outputBudget - TOKEN_SAFETY_MARGIN) {
    throw new ContextOverflowError();
  }
}
