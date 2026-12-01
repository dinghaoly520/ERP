/**
 * 专家端「辅助评标」的规则降级说明卡（AI 深度分析没有结果、显示按规则计算的结果时出现）的两行文案。
 * 没有失败原因 → 原样两行（分析还在跑，或旧数据没留下原因）；
 * 有失败原因 → 说明行换成「请独立评审」的口径，下一行给出原因（原因来自后端，是给人看的中文）。
 */
export interface AssistFallbackCopy {
  /** 说明行 */
  summary: string;
  /** 说明行下面的一行 */
  hint: string;
}

export function assistFallbackCopy(failureReason: string | null | undefined): AssistFallbackCopy {
  const reason = typeof failureReason === "string" ? failureReason.trim() : "";
  if (!reason) {
    return {
      summary: "AI 深度分析尚未完成，当前显示按规则计算的结果",
      hint: "请等待 AI 分析完成或联系管理员触发分析任务",
    };
  }
  return {
    summary: "这家投标单位本次没有 AI 深度分析结果，请独立评审；需要恢复请告知主持人",
    hint: `原因：${reason}`,
  };
}
