import { isRequiredFor, type ProfileField, type ProfileTable } from './sasac-profiles';
import type { IncompleteReason } from './sasac-completeness.util';

/* =====================================================================
 * profile 表的通用完备性检查与行归一（2026-12-01 水利厅口径；国资委表沿用 sasac-completeness.util.ts 的专用实现）。
 * 行内值存中文；code 字段的判定 = 值能映射到维度代码；yesno 字段 = 值是「是/否」；
 * 必填按 RequiredRule（过程信息表按采购实施阶段编号有条件必填）。
 * ===================================================================== */

export type ProfileRow = Record<string, string | number | null> & { id: string };

export interface ProfileIncompleteItem {
  table: string;
  rowIndex: number;
  rowName: string;
  field: string;
  label: string;
  reason: IncompleteReason;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function checkField(f: ProfileField, v: string | number | null | undefined): IncompleteReason | null {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return 'empty';
  switch (f.kind) {
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? null : 'type';
    case 'date':
      return typeof v === 'string' && DATE_RE.test(v) ? null : 'type';
    case 'code':
      return typeof v === 'string' && f.codeMap?.[v] !== undefined ? null : 'type';
    case 'yesno':
      return v === '是' || v === '否' ? null : 'type';
    default:
      return typeof v === 'string' ? (f.limit !== undefined && v.length > f.limit ? 'length' : null) : 'type';
  }
}

/** 行归一：只保留表内列；字符串 trim、纯空白 → null；数值列接受数字串转数值；其余非标量 → null */
export function sanitizeProfileRow(table: ProfileTable, raw: object | null | undefined, id: string): ProfileRow {
  const src = raw as Record<string, unknown> | null | undefined;
  const row: ProfileRow = { id };
  for (const f of table.fields) {
    const v = src?.[f.key];
    if (typeof v === 'number') row[f.key] = v;
    else if (typeof v === 'string') {
      const t = v.trim();
      if (t === '') row[f.key] = null;
      else if (f.kind === 'number' && Number.isFinite(Number(t))) row[f.key] = Number(t);
      else row[f.key] = t;
    } else row[f.key] = null;
  }
  return row;
}

/** 逐格检查：只对「本行此字段必填」的格子判未完备；选填格子的空值不算 */
export function checkProfileTable(table: ProfileTable, rows: ProfileRow[]): ProfileIncompleteItem[] {
  const out: ProfileIncompleteItem[] = [];
  const nameField = table.fields.find((f) => f.key === 'name') ?? table.fields[1];
  rows.forEach((row, rowIndex) => {
    const rowName = String(row[nameField.key] ?? '') || String(row.projectCode ?? '') || '（未命名）';
    for (const f of table.fields) {
      if (!isRequiredFor(f, row)) continue;
      const reason = checkField(f, row[f.key]);
      if (reason) out.push({ table: table.key, rowIndex, rowName, field: f.key, label: f.label, reason });
    }
  });
  return out;
}

/** 按（表, 指标, 原因）汇总：服务端对全部未完备项计算，不逐行、不截断；顺序=表序 → 条数降序 */
export function summarizeProfileIncomplete(tables: ProfileTable[], items: ProfileIncompleteItem[]): Array<{
  table: string; field: string; label: string; count: number; reasons: Array<{ reason: IncompleteReason; count: number }>;
}> {
  const merged = new Map<string, { item: { table: string; field: string; label: string; count: number }; reasons: Map<IncompleteReason, number> }>();
  for (const it of items) {
    const key = `${it.table}\u0000${it.field}`;
    let m = merged.get(key);
    if (!m) {
      m = { item: { table: it.table, field: it.field, label: it.label, count: 0 }, reasons: new Map() };
      merged.set(key, m);
    }
    m.item.count += 1;
    m.reasons.set(it.reason, (m.reasons.get(it.reason) ?? 0) + 1);
  }
  const order = new Map<string, number>(tables.map((t, i) => [t.key, i] as const));
  return [...merged.values()]
    .map((m) => ({ ...m.item, reasons: [...m.reasons.entries()].map(([reason, count]) => ({ reason, count })) }))
    .sort((a, b) => (order.get(a.table) ?? 99) - (order.get(b.table) ?? 99) || b.count - a.count);
}

/** 受影响行数（按表）：至少有一格未完备的行 */
export function countProfileAffectedRows(tables: ProfileTable[], items: ProfileIncompleteItem[]): Record<string, number> {
  const sets = new Map<string, Set<number>>();
  for (const t of tables) sets.set(t.key, new Set());
  for (const it of items) (sets.get(it.table) ?? new Set<number>()).add(it.rowIndex);
  return Object.fromEntries([...sets.entries()].map(([k, s]) => [k, s.size]));
}
