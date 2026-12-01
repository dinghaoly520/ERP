// apps/api/src/ai-bid-analysis/utils/usage-accumulator.spec.ts
import { UsageSnapshot, createUsageAccumulator, mergeStageUsage } from './usage-accumulator';
import { LlmUsage } from '../../local-ai/llm.service';

const usage = (promptTokens: number, model: string | null = 'm'): LlmUsage => ({
  promptTokens,
  completionTokens: 1,
  promptCacheHitTokens: 0,
  promptCacheMissTokens: promptTokens,
  model,
});

describe('createUsageAccumulator', () => {
  it('多次回调求和、calls 计次', () => {
    const acc = createUsageAccumulator();
    acc.onUsage(usage(10));
    acc.onUsage(usage(5));
    expect(acc.snapshot()).toEqual({
      promptTokens: 15,
      completionTokens: 2,
      promptCacheHitTokens: 0,
      promptCacheMissTokens: 15,
      calls: 2,
      model: 'm',
    });
  });

  it('没有回调 → 四项为 0、calls 0、model null', () => {
    expect(createUsageAccumulator().snapshot()).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      promptCacheHitTokens: 0,
      promptCacheMissTokens: 0,
      calls: 0,
      model: null,
    });
  });

  it('model 取最后一次非空的', () => {
    const acc = createUsageAccumulator();
    acc.onUsage(usage(1, null));
    acc.onUsage(usage(1, '甲模型'));
    acc.onUsage(usage(1, null));
    expect(acc.snapshot().model).toBe('甲模型');
  });

  it('每次 snapshot 给出的是新对象：拿到的快照被改动不影响继续累计', () => {
    const acc = createUsageAccumulator();
    acc.onUsage(usage(1));
    const first = acc.snapshot();
    first.promptTokens = 999;
    first.calls = 999;
    acc.onUsage(usage(1));
    expect(acc.snapshot()).toMatchObject({ promptTokens: 2, calls: 2 });
  });
});

describe('mergeStageUsage', () => {
  const snap: UsageSnapshot = {
    promptTokens: 1,
    completionTokens: 2,
    promptCacheHitTokens: 3,
    promptCacheMissTokens: 4,
    calls: 5,
    model: 'm',
  };

  it('与行上既有对象浅合并', () => {
    expect(mergeStageUsage({ a: 1 }, 's', snap)).toEqual({ a: 1, s: snap });
    expect(mergeStageUsage(null, 's', snap)).toEqual({ s: snap });
    expect(mergeStageUsage(undefined, 's', snap)).toEqual({ s: snap });
  });

  it('同名阶段整体替换（用量记最近一次尝试）', () => {
    const existing = { other: { calls: 99 }, s: { calls: 1, model: '旧模型' } };
    expect(mergeStageUsage(existing, 's', snap)).toEqual({ other: { calls: 99 }, s: snap });
  });

  it('既有值不是对象（字符串、数组、数字）→ 只留本阶段', () => {
    expect(mergeStageUsage('不是对象', 's', snap)).toEqual({ s: snap });
    expect(mergeStageUsage([1, 2], 's', snap)).toEqual({ s: snap });
    expect(mergeStageUsage(42, 's', snap)).toEqual({ s: snap });
  });

  it('不改动传入的既有对象', () => {
    const existing = { a: 1 };
    const out = mergeStageUsage(existing, 's', snap) as Record<string, unknown>;
    expect(existing).toEqual({ a: 1 });
    expect(out).not.toBe(existing);
  });
});
