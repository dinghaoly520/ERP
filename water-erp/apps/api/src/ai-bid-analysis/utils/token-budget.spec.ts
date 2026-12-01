// apps/api/src/ai-bid-analysis/utils/token-budget.spec.ts
import {
  assertInputWithinBudget,
  CHINESE_TOKEN_DENSITY,
  ContextOverflowError,
  DEFAULT_OUTPUT_BUDGET,
  estimateInputTokens,
  MAX_INPUT_TOKENS,
  MODEL_CONTEXT_WINDOW,
  TOKEN_SAFETY_MARGIN,
} from './token-budget';

describe('常量取值（方案 §4 定值，不得自行微调）', () => {
  it('输入上限 = 模型窗口 − 默认输出预算 − 安全余量', () => {
    expect(MODEL_CONTEXT_WINDOW).toBe(1_048_576);
    expect(DEFAULT_OUTPUT_BUDGET).toBe(16_384);
    expect(TOKEN_SAFETY_MARGIN).toBe(4_096);
    expect(MAX_INPUT_TOKENS).toBe(1_028_096);
    expect(MODEL_CONTEXT_WINDOW - DEFAULT_OUTPUT_BUDGET - TOKEN_SAFETY_MARGIN).toBe(MAX_INPUT_TOKENS);
    expect(CHINESE_TOKEN_DENSITY).toBe(0.68);
  });
});

describe('estimateInputTokens', () => {
  it('中文按 0.68 系数向上取整', () => {
    expect(estimateInputTokens('汉'.repeat(1000))).toBe(680);
  });
  it('不是整数时向上取整', () => {
    // 3 × 0.68 = 2.04 → 3
    expect(estimateInputTokens('汉汉汉')).toBe(3);
  });
  it('空串返回 0', () => {
    expect(estimateInputTokens('')).toBe(0);
  });
});

describe('assertInputWithinBudget', () => {
  it('等于上限放行', () => {
    expect(() => assertInputWithinBudget(MAX_INPUT_TOKENS)).not.toThrow();
  });
  it('超出上限抛 ContextOverflowError，消息是给用户看的中文', () => {
    expect(() => assertInputWithinBudget(MAX_INPUT_TOKENS + 1)).toThrow(ContextOverflowError);
    expect(new ContextOverflowError().message).toBe('文档过大，超出 AI 模型单次处理上限，本次未做 AI 分析');
  });
  it('输出预算更大时上限更小', () => {
    expect(() => assertInputWithinBudget(MAX_INPUT_TOKENS, 32768)).toThrow(ContextOverflowError);
    expect(() => assertInputWithinBudget(MAX_INPUT_TOKENS - 16384, 32768)).not.toThrow();
  });
});
