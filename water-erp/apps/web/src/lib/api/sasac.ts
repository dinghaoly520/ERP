import { api } from "../api";
import type { SasacIncompleteSummaryItem, SasacProfile } from "../sasac-publish";

// ── 国资监管「发送监管平台」（2026-11-30）：发布快照 / 对外接口凭证 / 提取记录 ──

export interface SasacPublishScope {
  /** 缺省=全部公司 */
  companyId?: string;
  /** 缺省=国资委（SASAC）；水利厅传 SHUILI 并带三张表 */
  profile?: SasacProfile;
  projects: unknown[];
  suppliers: unknown[];
  orgTree: unknown[];
  shuiliProjects?: unknown[];
  shuiliProcess?: unknown[];
  shuiliSuppliers?: unknown[];
}

export interface SasacCheckResult {
  incompleteCount: number;
  /** 至少一格未完备的行数（按表；水利厅表键为 shuiliProjects 等） */
  affectedRows: Record<string, number>;
  summary: SasacIncompleteSummaryItem[];
  counts: Record<string, number>;
}

/** 水利厅口径：三张表（行内中文值；导出时转代码） */
export type SasacShuiliRow = Record<string, string | number | null> & { id: string };
export interface SasacShuiliExtract {
  profile: "SHUILI";
  shuiliProjects: SasacShuiliRow[];
  shuiliProcess: SasacShuiliRow[];
  shuiliSuppliers: SasacShuiliRow[];
}

/** 水利厅设置：集团名称 / 集团编码（27 位项目编号取后 10 位）/ 是否类字段导出形态 */
export interface SasacShuiliSettings {
  groupName: string;
  groupCode: string;
  yesNoMode: "YN" | "CN";
}

/** 发布触发方式：MANUAL=发布窗手动；ARCHIVE=项目归档后自动；SCHEDULED=每日定时 */
export type SasacPublishTrigger = "MANUAL" | "ARCHIVE" | "SCHEDULED";

export interface SasacLatest {
  version: number;
  publishedAt: string;
  publishedByName: string | null;
  incompleteCount: number;
  trigger: SasacPublishTrigger;
  triggerDetail: string | null;
  /** 各表行数：键按口径给表名（国资委 projects 等；水利厅 shuiliProjects 等） */
  counts: Record<string, number>;
}

export type SasacVersionRecord = SasacLatest;

export interface SasacAccessLog {
  at: string;
  ip: string | null;
  method: string;
  path: string;
  version: number | null;
  rowCount: number | null;
  statusCode: number;
  durationMs: number;
}

/** 访问结果分类：success=取到数据；rejected=鉴权被拒（401/403）；missed=请求合法但无数据可取（404） */
export type SasacAccessStatus = "success" | "rejected" | "missed";

export interface SasacAccessStats {
  successCount: number;
  rejectedCount: number;
  missedCount: number;
  lastSuccess: { at: string; version: number | null; rowCount: number | null; ip: string | null } | null;
}

const q = (companyId?: string) => (companyId ? `?companyId=${encodeURIComponent(companyId)}` : "");

export const checkSasacPublish = (body: SasacPublishScope) =>
  api.post<SasacCheckResult>("/sasac/publish/check", body);

export const publishSasac = (body: SasacPublishScope & { confirmIncomplete: boolean }) =>
  api.post<{ version: number; publishedAt: string; incompleteCount: number; trigger: SasacPublishTrigger; triggerDetail: string | null }>("/sasac/publish", body);

export const fetchSasacLatest = (companyId?: string, profile: SasacProfile = "SASAC") =>
  api.get<SasacLatest | null>(`/sasac/publish/latest${q(companyId)}${profile === "SHUILI" ? `${companyId ? "&" : "?"}profile=SHUILI` : ""}`);

/** 提取（已合并补录值）：国资委三张表或水利厅三张表 */
/** 提取（已合并补录值）：国资委三张表或水利厅三张表；companyId 为 'all'（页面默认）=全部公司 */
export const fetchSasacExtract = (companyId?: string, profile: SasacProfile = "SASAC"): Promise<SasacShuiliExtract> => {
  const id = companyId && companyId !== "all" ? companyId : undefined;
  return api.get<SasacShuiliExtract>(`/sasac/extract${q(id)}${profile === "SHUILI" ? `${id ? "&" : "?"}profile=SHUILI` : ""}`);
};

export const fetchShuiliSettings = () => api.get<SasacShuiliSettings>("/sasac/profile/settings");
export const saveShuiliSettings = (body: Partial<SasacShuiliSettings>) =>
  api.put<SasacShuiliSettings>("/sasac/profile/settings", body);

/** 接口地址（两口径各自独立：baseUrl=国资委 /shuiliBaseUrl=水利厅） */
export const fetchSasacConfig = () => api.get<{ baseUrl: string; shuiliBaseUrl: string }>("/sasac/config");

/** 凭证按口径各一套（国资委 / 水利厅是两个对接方，不共用钥匙） */
export const fetchSasacCredential = (profile: SasacProfile = "SASAC") =>
  api.get<{ appKey: string; createdAt: string; lastUsedAt: string | null } | null>(`/sasac/credential?profile=${profile}`);

export const createSasacCredential = (profile: SasacProfile = "SASAC") =>
  api.post<{ appKey: string; appSecret: string }>(`/sasac/credential?profile=${profile}`);

export const fetchSasacAccessStats = (profile: SasacProfile = "SASAC") =>
  api.get<SasacAccessStats>(`/sasac/access-stats?profile=${profile}`);

/** 接口文档（对外 .md 原文）：阅读与下载共用 */
export const fetchSasacInterfaceDoc = () =>
  api.get<{ filename: string; markdown: string }>("/sasac/interface-doc");

export const fetchSasacVersionHistory = (limit = 10, profile: SasacProfile = "SASAC") =>
  api.get<SasacVersionRecord[]>(`/sasac/publish/versions?limit=${limit}&profile=${profile}`);

/** 单元格补录保存（按行合并；空值=撤销该格补录，回到系统值） */
export const saveSasacOverride = (table: string, rowKey: string, values: Record<string, unknown>) =>
  api.put<{ table: string; rowKey: string; values: Record<string, string | number> }>(`/sasac/overrides/${table}/${encodeURIComponent(rowKey)}`, { values });

export const fetchSasacAccessLogs = (status?: SasacAccessStatus, limit = 20, profile: SasacProfile = "SASAC") =>
  api.get<SasacAccessLog[]>(`/sasac/access-logs?limit=${limit}${status ? `&status=${status}` : ""}&profile=${profile}`);
