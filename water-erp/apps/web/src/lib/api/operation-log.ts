import { api } from "@/lib/api";

/** 日志行补充元信息（任务 6 起落库）：请求号来自请求上下文，处理器三项来自路由元信息 */
export type OperationLogMeta = { requestId?: string; handler?: string; route?: string; action?: string; source?: string } | null;

/** OperationLog 行（apps/api/src/operation-log/operation-log.types.ts Entry 的落库形态） */
export type OperationLogRow = {
  id: string;
  userId: string | null;
  username: string | null;
  /** 操作人姓名（2026-11-09：读端按 userId 联查 User.displayName 附带，username 回退） */
  displayName?: string | null;
  role: string | null;
  portal: string | null;
  method: string;
  path: string;
  query: string | null;
  body: unknown;
  statusCode: number;
  durationMs: number;
  ipAddress: string | null;
  userAgent: string | null;
  referer: string | null;
  error: string | null;
  createdAt: string;
  meta?: OperationLogMeta;
};

export type OperationLogList = { items: OperationLogRow[]; total: number };

/** 全站操作日志查询（admin/bid_host；body 服务端已脱敏截断） */
export function fetchOperationLogs(params: URLSearchParams) {
  const qs = params.toString();
  return api.get<OperationLogList>(`/operation-log${qs ? `?${qs}` : ""}`);
}
