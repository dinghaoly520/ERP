/** 国资监管「发送监管平台」发布窗纯函数（2026-11-30 spec §6）——无 DOM 依赖，node:test 可测 */

export type SasacTableKey = "projects" | "suppliers" | "orgTree";
export type SasacIncompleteReason = "empty" | "type" | "length";

export interface SasacIncompleteReasonCount {
  reason: SasacIncompleteReason;
  count: number;
}

/** 按指标汇总条目（服务端 POST /sasac/publish/check 返回；发布窗只提示哪些信息需要完善，不逐行列明细） */
export interface SasacIncompleteSummaryItem {
  table: SasacTableKey;
  field: string;
  label: string;
  count: number;
  reasons: SasacIncompleteReasonCount[];
}

export const SASAC_TABLE_LABEL: Record<SasacTableKey, string> = {
  projects: "采购项目",
  suppliers: "供应商",
  orgTree: "采购组织结构树",
};

export function formatIncompleteReason(reason: SasacIncompleteReason): string {
  return reason === "empty" ? "未填写" : reason === "type" ? "格式不符" : "超长";
}

/** 原因分计文案：「未填写 170 条 · 格式不符 3 条」 */
export function formatReasonCounts(reasons: SasacIncompleteReasonCount[]): string {
  return reasons.map((r) => `${formatIncompleteReason(r.reason)} ${r.count} 条`).join(" · ");
}

/** ISO(+08:00) → 「11-30 14:02」 */
export function formatPublishedChip(iso: string): string {
  const m = iso.match(/^\d{4}-(\d{2}-\d{2})T(\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : iso;
}

/** ISO(+08:00) → 「2026-11-30 14:02」 */
export function formatPublishedAt(iso: string): string {
  const m = iso.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : iso;
}
