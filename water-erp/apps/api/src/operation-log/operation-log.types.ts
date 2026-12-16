/** 这一行带的项目是哪张表里的：bid 投标项目 / pmi 项目管理项 / procurement 旧立项表 */
export type LogProjectKind = 'bid' | 'pmi' | 'procurement';

/**
 * 请求完成行与日志行带的项目（设计稿 2026-12-08-log-project-label 5.4）：网址里只有主键，
 * 看日志的人要另外拿主键去库里查才知道是哪个项目。编号为空时没有 code 键。
 */
export interface LogProject {
  kind: LogProjectKind;
  id: string;
  code?: string;
  name: string;
}

/** 日志行补充元信息：请求号与来源来自请求上下文，处理器三项来自路由元信息（任务 6），项目来自请求收尾时的解析 */
export interface OperationLogMeta {
  requestId?: string;
  handler?: string;
  route?: string;
  action?: string;
  source?: string;
  project?: LogProject;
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
  /** 含匿名公开读（2026-12-13）：storeOnly 四条落库后匿名行会占满默认视图——默认滤掉，
   *  勾选才带出；显式按 role=anonymous 筛选时不受此开关影响 */
  includeAnonymous?: boolean;
}
