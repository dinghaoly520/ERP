// packages/shared/src/ai-assist-rank.ts
// AI 辅助评标的名次先后：先比资格审查是否通过，再比总分。
// 报告生成（接口）与专家门户「跨供应商对比」共用这一份，规则只写一处（2026-12-02）。
// 资格与分数各管各的：这里只决定名次先后，不改任何分数。

export interface AssistRankBidder {
  qualificationStatus?: string | null;
  totalScore?: number | string | null;
}

/** 资格审查不通过 = qualificationStatus 为「不通过」；其余（通过、待审查、空）都算没被挡下 */
export function isAssistQualificationFailed(b: Pick<AssistRankBidder, 'qualificationStatus'>): boolean {
  return b.qualificationStatus === '不通过';
}

function scoreOf(b: AssistRankBidder): number {
  const n = Number(b.totalScore);
  return Number.isFinite(n) ? n : 0;
}

/** 不通过的排后；其余按总分从高到低；分不出先后返回 0（配合稳定排序，保持原来的顺序） */
export function compareAssistRanking(a: AssistRankBidder, b: AssistRankBidder): number {
  const failA = isAssistQualificationFailed(a) ? 1 : 0;
  const failB = isAssistQualificationFailed(b) ? 1 : 0;
  if (failA !== failB) return failA - failB;
  return scoreOf(b) - scoreOf(a);
}

/** 返回排好序的新数组，不改动传入的数组 */
export function sortAssistRanking<T extends AssistRankBidder>(bidders: readonly T[]): T[] {
  return [...bidders].sort(compareAssistRanking);
}
