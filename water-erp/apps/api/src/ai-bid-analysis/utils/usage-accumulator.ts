// apps/api/src/ai-bid-analysis/utils/usage-accumulator.ts
// 一个处理阶段内的模型用量累计：四项求和、calls 计次、model 取最后一次非空。
// 落到任务行 / 结果行的 llmUsage 时按阶段分键，形如 { tenderExtraction: {...} }。
import { LlmUsage } from '../../local-ai/llm.service';

export interface UsageSnapshot {
  promptTokens: number;
  completionTokens: number;
  promptCacheHitTokens: number;
  promptCacheMissTokens: number;
  /** 模型给了用量回包的调用次数（被拒收、网络失败的调用没有回包，不计） */
  calls: number;
  model: string | null;
}

export interface UsageAccumulator {
  onUsage: (usage: LlmUsage) => void;
  /** 每次给出新对象；改动拿到的快照不影响继续累计 */
  snapshot: () => UsageSnapshot;
}

export function createUsageAccumulator(): UsageAccumulator {
  let promptTokens = 0;
  let completionTokens = 0;
  let promptCacheHitTokens = 0;
  let promptCacheMissTokens = 0;
  let calls = 0;
  let model: string | null = null;
  return {
    onUsage: (usage) => {
      promptTokens += usage.promptTokens;
      completionTokens += usage.completionTokens;
      promptCacheHitTokens += usage.promptCacheHitTokens;
      promptCacheMissTokens += usage.promptCacheMissTokens;
      calls += 1;
      if (usage.model) model = usage.model;
    },
    snapshot: () => ({
      promptTokens,
      completionTokens,
      promptCacheHitTokens,
      promptCacheMissTokens,
      calls,
      model,
    }),
  };
}

/**
 * 把一个阶段的用量快照并到行上既有的 llmUsage（JSON 对象：阶段名 → 快照）上。
 * 浅合并、不改动传入的对象；同名阶段整体替换（用量记最近一次尝试）。
 * 既有值缺失、或不是普通对象（历史脏数据）时只留本阶段。
 */
export function mergeStageUsage(
  existing: unknown,
  stage: string,
  snapshot: UsageSnapshot,
): Record<string, unknown> {
  const base =
    existing !== null && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  return { ...base, [stage]: snapshot };
}
