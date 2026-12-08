import { sanitizeLogText, singleLineLogText, truncateLogText } from '../logging/log-format.util';
import type { LogProject, LogProjectKind, OperationLogEntry } from './operation-log.types';

/**
 * 日志里带项目名（设计稿 docs/superpowers/specs/2026-12-08-log-project-label-design.md）的纯函数：
 * 哪些路径参数拿去查、查到的怎么落库、完成行里怎么写。查库与缓存在 log-resource.service.ts。
 */

/** 一个请求至多拿几个路径参数去查 */
export const PROJECT_CANDIDATE_MAX = 3;

/** 形似主键：现在的 cuid 与早期的固定主键（如 cmqhero-bid-proj01）都在内；`2026_11`、纯数字这类短值排除 */
export const PROJECT_ID_SHAPE = /^[A-Za-z0-9_-]{10,64}$/;

/** 落库上限：存全文，超过才截，不带标记（页面与导出按存下来的显示） */
const STORED_CODE_MAX = 64;
const STORED_NAME_MAX = 100;
/** 完成行上限：一行里放不下太长的名称，超过带「…[截断]」标记 */
const LINE_CODE_MAX = 64;
const LINE_NAME_MAX = 40;

/** 路径参数里形似主键的值：按出现顺序去重，至多前 PROJECT_CANDIDATE_MAX 个 */
export function projectCandidates(params: unknown): string[] {
  if (!params || typeof params !== 'object') return [];
  const out: string[] = [];
  for (const value of Object.values(params as Record<string, unknown>)) {
    if (typeof value !== 'string' || !PROJECT_ID_SHAPE.test(value) || out.includes(value)) continue;
    out.push(value);
    if (out.length >= PROJECT_CANDIDATE_MAX) break;
  }
  return out;
}

/**
 * 落库用的文本：先净化（控制字符换 `?`，换行与制表符留着），去首尾空白，再按上限截。
 * 截的时候按字符截：`slice` 按码元切，会把 emoji、扩展区汉字这类四字节字符切成半个，
 * 落单的代理项入库时整行被数据库拒收，这一条日志就丢了。
 */
function storedText(value: unknown, max: number): string {
  return typeof value === 'string' ? Array.from(sanitizeLogText(value).trim()).slice(0, max).join('') : '';
}

/** 查到的行 → 落库形状。编号与名称是用户填的内容，净化后才存；编号为空不带 code 键 */
export function toLogProject(row: { kind: LogProjectKind; id: string; code?: string | null; name: string }): LogProject {
  const code = storedText(row.code, STORED_CODE_MAX);
  return { kind: row.kind, id: row.id, ...(code ? { code } : {}), name: storedText(row.name, STORED_NAME_MAX) };
}

function isLogProject(value: unknown): value is LogProject {
  return !!value && typeof value === 'object' && typeof (value as { name?: unknown }).name === 'string';
}

/**
 * 完成行里的项目段（不含括号）：`项目 编号 · 名称`，没有编号时只有名称。
 * 名称是用户填的内容：先压成一行（换行与控制字符换 `?`），再把会提前闭合这一段的 `〔〕` 换成 `?`，
 * 最后才截断。不是项目、或编号与名称都是空的，返回 null（行里不带这一段）。
 */
export function projectLineLabel(value: unknown): string | null {
  if (!isLogProject(value)) return null;
  const clean = (text: unknown, max: number): string => {
    if (typeof text !== 'string') return '';
    const flat = singleLineLogText(text).replace(/[〔〕]/g, '?').trim();
    return flat ? truncateLogText(flat, max) : '';
  };
  const parts = [clean(value.code, LINE_CODE_MAX), clean(value.name, LINE_NAME_MAX)].filter(Boolean);
  return parts.length > 0 ? `项目 ${parts.join(' · ')}` : null;
}

/** 把项目并进 entry.meta（原有的键不动）；project 为 null 时什么都不做 */
export function attachLogProject(entry: OperationLogEntry, project: LogProject | null): void {
  if (!project) return;
  entry.meta = { ...(entry.meta ?? {}), project };
}
