import { api } from "../api";
import type { SasacIncompleteSummaryItem, SasacTableKey } from "../sasac-publish";

// ── 国资监管「发送监管平台」（2026-11-30）：发布快照 / 对外接口凭证 / 提取记录 ──

export interface SasacPublishScope {
  /** 缺省=全部公司 */
  companyId?: string;
  projects: unknown[];
  suppliers: unknown[];
  orgTree: unknown[];
}

export interface SasacCheckResult {
  incompleteCount: number;
  /** 至少一格未完备的行数（按表） */
  affectedRows: Record<SasacTableKey, number>;
  summary: SasacIncompleteSummaryItem[];
  counts: Record<SasacTableKey, number>;
}

export interface SasacLatest {
  version: number;
  publishedAt: string;
  publishedByName: string | null;
  incompleteCount: number;
  counts: Record<SasacTableKey, number>;
}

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
  api.post<{ version: number; publishedAt: string; incompleteCount: number }>("/sasac/publish", body);

export const fetchSasacLatest = (companyId?: string) =>
  api.get<SasacLatest | null>(`/sasac/publish/latest${q(companyId)}`);

export const fetchSasacConfig = () => api.get<{ baseUrl: string }>("/sasac/config");

export const fetchSasacCredential = () =>
  api.get<{ appKey: string; createdAt: string; lastUsedAt: string | null } | null>("/sasac/credential");

export const createSasacCredential = () =>
  api.post<{ appKey: string; appSecret: string }>("/sasac/credential");

export const fetchSasacAccessStats = () => api.get<SasacAccessStats>("/sasac/access-stats");

export const fetchSasacAccessLogs = (status?: SasacAccessStatus, limit = 20) =>
  api.get<SasacAccessLog[]>(`/sasac/access-logs?limit=${limit}${status ? `&status=${status}` : ""}`);
