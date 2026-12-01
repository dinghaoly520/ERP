/** 国资监管「发送监管平台」发布窗纯函数（2026-11-30 spec §6）——无 DOM 依赖，node:test 可测 */

export type SasacTableKey = "projects" | "suppliers" | "orgTree";
export type SasacIncompleteReason = "empty" | "type" | "length";

export interface SasacIncompleteItem {
  table: SasacTableKey;
  rowName: string;
  field: string;
  label: string;
  reason: SasacIncompleteReason;
}

export const SASAC_TABLE_LABEL: Record<SasacTableKey, string> = {
  projects: "采购项目",
  suppliers: "供应商",
  orgTree: "采购组织结构树",
};

export function formatIncompleteReason(reason: SasacIncompleteReason): string {
  return reason === "empty" ? "未填写" : reason === "type" ? "格式不符" : "超长";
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
