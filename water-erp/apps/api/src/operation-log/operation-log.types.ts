/** 日志行补充元信息：请求号与来源来自请求上下文，处理器三项来自路由元信息（任务 6） */
export interface OperationLogMeta {
  requestId?: string;
  handler?: string;
  route?: string;
  action?: string;
  source?: string;
}

/** 拦截器构建、service 落库的单条日志载荷 */
export interface OperationLogEntry {
  userId: string | null;
  username: string | null;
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
  meta?: OperationLogMeta;
}

/** 查询参数（controller 收到的均为字符串，service 内部转换） */
export interface OperationLogQuery {
  userId?: string;
  username?: string;
  role?: string;
  portal?: string;
  method?: string;
  path?: string;
  statusCode?: number;
  statusClass?: 'success' | 'client' | 'server';
  keyword?: string;
  startTime?: string;
  endTime?: string;
  limit?: number;
  offset?: number;
  /** 来源 IP 精确匹配 */
  ip?: string;
  /** 只看失败（statusCode >= 400，优先于 statusClass/statusCode） */
  failed?: boolean;
  /** 只看写操作（POST/PUT/PATCH/DELETE） */
  writesOnly?: boolean;
}
