import { api } from "@/lib/api";

/** 日志里带的项目（设计稿 2026-12-08-log-project-label 5.4）：网址里有项目主键的请求，收尾时查出来的编号与名称。
 *  kind 是哪张表里的项目（投标项目 / 项目管理项 / 旧台账立项）；项目可以不填编号，所以 code 可能有也可能没有 */
export type OperationLogProject = { kind: "bid" | "pmi" | "procurement"; id: string; code?: string; name: string };

/** 日志行补充元信息（任务 6 起落库）：请求号来自请求上下文，处理器三项来自路由元信息；
 *  project 是上面那个项目——admin 以外的读者读不到失败行的项目（接口摘掉），老行没有这个键 */
export type OperationLogMeta = { requestId?: string; handler?: string; route?: string; action?: string; source?: string; project?: OperationLogProject | null } | null;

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
