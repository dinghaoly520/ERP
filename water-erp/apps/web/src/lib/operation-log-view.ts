import type { OperationLogProject, OperationLogRow } from '@/lib/api/operation-log';
import { ROLE_LABELS } from '@/lib/role-labels';

/**
 * 操作日志页（系统健康 Tab）的展示口径（任务 11）：
 * 身份/来源/动作等中文映射与查询串构建集中在此——纯函数不引 React，
 * 组件（operation-log-tab / operation-log-row）只做渲染。
 */

/** 筛选状态：ip/failed/writesOnly 为查询接口新增三筛选（任务 10）；
 *  includeAnonymous（2026-12-13）：匿名公开读落库后默认视图滤掉匿名行，勾选才带出 */
export type OperationLogFilters = {
  portal: string;
  role: string;
  method: string;
  statusClass: string; // '' | success | client | server
  username: string;
  keyword: string;
  ip: string;
  failed: boolean;
  writesOnly: boolean;
  includeAnonymous: boolean;
  startTime: string; // datetime-local 原始值
  endTime: string;
};

export const EMPTY_OPERATION_LOG_FILTERS: OperationLogFilters = {
  portal: '', role: '', method: '', statusClass: '', username: '', keyword: '',
  ip: '', failed: false, writesOnly: false, includeAnonymous: false, startTime: '', endTime: '',
};

/** 门户筛选下拉（设计稿附录 A 口径；采购商城已下线不入列） */
export const PORTAL_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['web', '采购管理工作台'], ['bid', '开评标管理端'], ['supplier', '供应商门户'],
  ['expert', '专家门户'], ['public', '信息门户'], ['assistant', '水叮当助手'],
];

/** 表格列数：展开箭头 + 六列（操作/用户/来源/状态/耗时/时间） */
export const OPERATION_LOG_COLUMNS = 7;

/** 门户 key → 中文（与下拉同源，防两处口径漂移） */
const PORTAL_LABELS = new Map<string, string>(PORTAL_OPTIONS);

/** 角色中文：ROLE_LABELS 优先；anonymous 与空值显示「匿名」；其余原样 */
export function roleLabelOf(role: string | null | undefined): string {
  if (!role || role === 'anonymous') return '匿名';
  return (ROLE_LABELS as Record<string, string>)[role] ?? role;
}

/** 来源门户中文：移动驾驶舱靠 meta.source 识别（复用 web 命名空间）；未收录 key 原样；没有为 null */
export function portalNameOf(row: Pick<OperationLogRow, 'portal' | 'meta'>): string | null {
  if (!row.portal) return null;
  if (row.meta?.source === 'mobile-3011') return '移动驾驶舱';
  return PORTAL_LABELS.get(row.portal) ?? row.portal;
}

/** 中文动作（meta.action）；老行没有 meta 时为 null */
export function operationLabelOf(row: Pick<OperationLogRow, 'meta'>): string | null {
  return row.meta?.action ?? null;
}

/** 处理位置（控制器.方法）；没有为 null */
export function handlerLabelOf(row: Pick<OperationLogRow, 'meta'>): string | null {
  return row.meta?.handler ?? null;
}

// ── 项目（设计稿 2026-12-08-log-project-label 5.6）：网址里带项目主键的请求，日志行里存了项目的编号与名称 ──

/** 这一行带的项目；没有、或形状不对（project 不是对象、name 不是文本）都算没有 */
export function projectOf(row: Pick<OperationLogRow, 'meta'>): OperationLogProject | null {
  const project = row.meta?.project;
  if (!project || typeof project !== 'object' || typeof project.name !== 'string') return null;
  return project;
}

/** 去首尾空白；不是文本的（接口没给、或库里的形状不对）当空 */
const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** 项目一行字：编号 · 名称；没有编号只有名称；两样都空的为 null */
export function projectText(project: OperationLogProject | null): string | null {
  if (!project) return null;
  return [trimmed(project.code), trimmed(project.name)].filter(Boolean).join(' · ') || null;
}

/** 点项目时用来筛的关键词：有编号用编号，没有编号用名称 */
export function projectFilterKey(project: OperationLogProject): string {
  return trimmed(project.code) || trimmed(project.name);
}

/** 查询串：沿用既有字段；ip 去空格，两个开关为真才带；时间转 ISO */
export function buildOperationLogParams(f: OperationLogFilters, limit: number, offset: number): URLSearchParams {
  const p = new URLSearchParams();
  if (f.portal) p.set('portal', f.portal);
  if (f.role) p.set('role', f.role);
  if (f.method) p.set('method', f.method);
  if (f.statusClass) p.set('statusClass', f.statusClass);
  if (f.username.trim()) p.set('username', f.username.trim());
  if (f.keyword.trim()) p.set('keyword', f.keyword.trim());
  if (f.ip.trim()) p.set('ip', f.ip.trim());
  if (f.failed) p.set('failed', 'true');
  if (f.writesOnly) p.set('writesOnly', 'true');
  if (f.includeAnonymous) p.set('includeAnonymous', 'true');
  if (f.startTime) p.set('startTime', new Date(f.startTime).toISOString());
  if (f.endTime) p.set('endTime', new Date(f.endTime).toISOString());
  p.set('limit', String(limit));
  p.set('offset', String(offset));
  return p;
}
