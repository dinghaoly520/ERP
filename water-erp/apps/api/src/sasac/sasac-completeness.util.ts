/** 国资监管数据完备性检查（2026-11-30 spec §5.2/§5.3）：列定义=弹窗表格列；
 *  发布前单一实现（check 与 publish 共用），前端只展示结果。 */

export type SasacTable = 'projects' | 'suppliers' | 'orgTree';
export type CellKind = 'string' | 'number' | 'date';
export interface SasacFieldDef {
  key: string;
  label: string;
  kind: CellKind;
  limit?: number; // 字符数上限（指标库长度）
}

export const SASAC_FIELDS: Record<SasacTable, SasacFieldDef[]> = {
  projects: [
    { key: 'name', label: '采购项目名称', kind: 'string', limit: 512 },
    { key: 'purchaserName', label: '采购单位名称', kind: 'string', limit: 512 },
    { key: 'purchaserCode', label: '统一身份代码', kind: 'string', limit: 255 },
    { key: 'contact', label: '采购联系人', kind: 'string', limit: 255 },
    { key: 'category', label: '采购类别', kind: 'string', limit: 64 },
    { key: 'method', label: '采购方式', kind: 'string', limit: 64 },
    { key: 'publishForm', label: '发布形式', kind: 'string', limit: 64 },
    { key: 'budgetAmount', label: '采购预算金额（元）', kind: 'number' },
    { key: 'awardAmount', label: '采购中标（成交）金额（元）', kind: 'number' },
    { key: 'procurementDate', label: '采购日期（采购公告日期）', kind: 'date' },
    { key: 'awardDate', label: '中标日期', kind: 'date' },
    { key: 'centralized', label: '是否集中采购', kind: 'string', limit: 522 },
    { key: 'salePeriodOk', label: '文件发售期是否满足要求', kind: 'string', limit: 522 },
    { key: 'salePeriodNote', label: '发售期不满足要求详情', kind: 'string', limit: 522 },
    { key: 'publicityPeriodOk', label: '候选人公示期是否满足要求', kind: 'string', limit: 522 },
    { key: 'publicityPeriodNote', label: '公示期不满足要求详情', kind: 'string', limit: 522 },
    { key: 'wonSupplierName', label: '中标供应商名称', kind: 'string', limit: 255 },
    { key: 'wonSupplierCode', label: '中标供应商代码（统一社会信用代码）', kind: 'string', limit: 255 },
    { key: 'stage', label: '采购实施阶段名称', kind: 'string', limit: 255 },
  ],
  suppliers: [
    { key: 'name', label: '供应商名', kind: 'string', limit: 255 },
    { key: 'creditCode', label: '供应商统一信用代码', kind: 'string', limit: 255 },
    { key: 'mainBusiness', label: '主营业务', kind: 'string', limit: 255 },
    { key: 'foundingDate', label: '成立日期', kind: 'date' },
    { key: 'industry', label: '所属行业', kind: 'string', limit: 255 },
    { key: 'profile', label: '企业简介', kind: 'string', limit: 255 },
    { key: 'registeredCapital', label: '注册资金（万元）', kind: 'number' },
  ],
  orgTree: [
    { key: 'creditCode', label: '单位统一社会信用代码', kind: 'string', limit: 255 },
    { key: 'purchaserId', label: '采购单位ID', kind: 'string', limit: 255 },
    { key: 'parentId', label: '上级单位ID', kind: 'string', limit: 255 },
    { key: 'groupId', label: '所属集团ID', kind: 'string', limit: 255 },
  ],
};

export const SASAC_TABLE_LABEL: Record<SasacTable, string> = {
  projects: '采购项目',
  suppliers: '供应商',
  orgTree: '采购组织结构树',
};

export type SasacRow = Record<string, string | number | null>;
export type IncompleteReason = 'empty' | 'type' | 'length';
export interface IncompleteItem {
  table: SasacTable;
  rowIndex: number;
  rowName: string;
  field: string;
  label: string;
  reason: IncompleteReason;
}
export interface IncompleteReasonCount {
  reason: IncompleteReason;
  count: number;
}
/** 按指标汇总条目（发布窗只提示「哪些信息需要完善」，不逐行列明细——2026-12-01 用户裁定） */
export interface IncompleteSummaryItem {
  table: SasacTable;
  field: string;
  label: string;
  count: number;
  reasons: IncompleteReasonCount[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TABLES: SasacTable[] = ['projects', 'suppliers', 'orgTree'];

/** 行归一：只保留表格列（id / archived / steps / isTemporary 一并剥除）——比「剥内部字段」更严的白名单口径；
 *  非标量与 undefined → null；字符串 trim 后入库，纯空白视为未填写 → null（接口说明「未填写的单元格为 null」）。
 *  入参用 object 而非 Record——控制器传入的是 DTO 类实例，类类型不可赋给 Record<string, unknown>。 */
export function sanitizeRow(table: SasacTable, raw: object | null | undefined): SasacRow {
  const row: SasacRow = {};
  const src = raw as Record<string, unknown> | null | undefined;
  for (const f of SASAC_FIELDS[table]) {
    const v = src?.[f.key];
    if (typeof v === 'number') row[f.key] = v;
    else if (typeof v === 'string') row[f.key] = v.trim() || null;
    else row[f.key] = null;
  }
  return row;
}

function checkCell(f: SasacFieldDef, v: string | number | null | undefined): IncompleteReason | null {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return 'empty';
  switch (f.kind) {
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? null : 'type';
    case 'date':
      return typeof v === 'string' && DATE_RE.test(v) ? null : 'type';
    default:
      return typeof v === 'string' ? (f.limit !== undefined && v.length > f.limit ? 'length' : null) : 'type';
  }
}

/** 三张表逐格检查；rowName 取行首列（项目名 / 供应商名 / 单位代码） */
export function checkCompleteness(rows: Record<SasacTable, SasacRow[]>): IncompleteItem[] {
  const out: IncompleteItem[] = [];
  for (const table of TABLES) {
    const defs = SASAC_FIELDS[table];
    (rows[table] ?? []).forEach((row, rowIndex) => {
      const rowName = String(row[defs[0].key] ?? '') || '（未命名）';
      for (const f of defs) {
        const reason = checkCell(f, row[f.key]);
        if (reason) out.push({ table, rowIndex, rowName, field: f.key, label: f.label, reason });
      }
    });
  }
  return out;
}

/** 按指标汇总：同表同指标合并、原因分计；顺序 = 表序 → 条数降序 → 首次出现（sort 稳定） */
export function summarizeIncomplete(items: IncompleteItem[]): IncompleteSummaryItem[] {
  const merged = new Map<string, { item: IncompleteSummaryItem; reasons: Map<IncompleteReason, number> }>();
  for (const it of items) {
    const key = `${it.table}\u0000${it.field}`;
    let m = merged.get(key);
    if (!m) {
      m = { item: { table: it.table, field: it.field, label: it.label, count: 0, reasons: [] }, reasons: new Map() };
      merged.set(key, m);
    }
    m.item.count += 1;
    m.reasons.set(it.reason, (m.reasons.get(it.reason) ?? 0) + 1);
  }
  return [...merged.values()]
    .map((m) => ({ ...m.item, reasons: [...m.reasons.entries()].map(([reason, count]) => ({ reason, count })) }))
    .sort((a, b) => TABLES.indexOf(a.table) - TABLES.indexOf(b.table) || b.count - a.count);
}

/** 受影响行数（按表）：至少有一格未完备的行 */
export function countAffectedRows(items: IncompleteItem[]): Record<SasacTable, number> {
  const sets: Record<SasacTable, Set<number>> = { projects: new Set(), suppliers: new Set(), orgTree: new Set() };
  for (const it of items) sets[it.table].add(it.rowIndex);
  return { projects: sets.projects.size, suppliers: sets.suppliers.size, orgTree: sets.orgTree.size };
}

/** 提取行合并补录值（2026-12-01 用户裁定「改写的值必须保存」）：按行 id 命中，只覆盖表内列、
 *  且补录值为字符串/数值的键；补录值原样覆盖系统值（空串不会存入——saveOverride 已转为删键）。 */
export function applyRowOverrides(
  table: SasacTable,
  rows: Array<{ id: string }>,
  overrides: Array<{ rowKey: string; values: unknown }>,
): void {
  const byKey = new Map(overrides.map((o) => [o.rowKey, o.values]));
  const keys = new Set(SASAC_FIELDS[table].map((f) => f.key));
  for (const row of rows) {
    const v = byKey.get(row.id);
    if (!v || typeof v !== 'object') continue;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (keys.has(k) && (typeof val === 'string' || typeof val === 'number')) {
        (row as Record<string, unknown>)[k] = val;
      }
    }
  }
}
