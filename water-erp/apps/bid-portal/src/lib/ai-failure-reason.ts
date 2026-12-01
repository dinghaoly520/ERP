/**
 * 评标管理「AI 辅助评标进度」卡：把失败原因接在提示语后面。
 * 有原因 → 「（原因：甲；乙）」（多个用「；」连接，保持后端给的顺序）；没有原因 → 空串，提示语后面不多出括号。
 * 原因来自后端 failureReason 列（给人看的中文，不含内部报错）。
 */
export function failureReasonSuffix(
  reasons: ReadonlyArray<string | null | undefined> | undefined,
): string {
  const list = (reasons ?? [])
    .filter((r): r is string => typeof r === "string" && r.trim() !== "")
    .map((r) => r.trim());
  return list.length ? `（原因：${list.join("；")}）` : "";
}
