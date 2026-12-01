/** 国资监管「发送监管平台」发布窗纯函数（2026-11-30 spec §6）——无 DOM 依赖，node:test 可测 */

export type SasacTableKey = "projects" | "suppliers" | "orgTree";
export type SasacPublishTrigger = "MANUAL" | "ARCHIVE" | "SCHEDULED";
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

/** 最近一次成功提取：「12-01 14:20 · v1 · 687 行」 */
export function formatLastSuccess(s: { at: string; version: number | null; rowCount: number | null }): string {
  const parts = [formatPublishedChip(s.at)];
  if (s.version !== null) parts.push(`v${s.version}`);
  if (s.rowCount !== null) parts.push(`${s.rowCount} 行`);
  return parts.join(" · ");
}

/** 「复制对接信息」文本：直接发给监管平台对接人员的一段话；AppSecret 只在本次会话生成过才有 */
export function buildIntegrationText(o: { baseUrl: string; appKey: string; appSecret: string | null }): string {
  return [
    "【国资监管数据提取接口对接信息】",
    `接口地址：${o.baseUrl}`,
    `AppKey：${o.appKey}`,
    o.appSecret ? `AppSecret：${o.appSecret}` : "AppSecret：未在本次会话生成，如需提供给对方请先重置凭证",
    "鉴权方式：请求头 X-App-Key、X-Timestamp（毫秒时间戳）、X-Sign（HMAC-SHA256 签名）",
    "字段与签名算法详见《国资监管数据提取接口说明 V1.0》",
  ].join("\n");
}

/** 发布方式文案：当前版本行 / 发布记录 */
export const SASAC_TRIGGER_LABEL: Record<SasacPublishTrigger, string> = {
  MANUAL: "手动发布",
  ARCHIVE: "归档自动发布",
  SCHEDULED: "每日定时发布",
};

/** 「手动发布」或「归档自动发布 · 项目归档：xxx」（定时无来源） */
export function formatTrigger(trigger: SasacPublishTrigger, detail?: string | null): string {
  return detail && trigger !== "MANUAL" ? `${SASAC_TRIGGER_LABEL[trigger]} · ${detail}` : SASAC_TRIGGER_LABEL[trigger];
}
