/**
 * 管理端（:3005）资料变更值摘要化 + 业绩行级差异（2026-12-02）。
 *
 * 聚合字段（bankAccounts / performances / tags / convertToRegular）的值是整段 JSON——
 * 原样渲染即压缩 JSON 串连排截断（业绩转入变更实录）。与 :3004 `lib/change-value.ts`
 * 同思路的管理端副本（跨门户工具按门户自包含各放一份）；performances 在有原值快照
 * （2026-12-02 起提交的变更才落，存量记录无）时进一步给出「新增/移除 N 项」行级摘要。
 */

export interface PerformanceRow {
  projectName: string;
  clientName?: string;
  contractAmount?: string;
  signDate?: string;
  description?: string;
  proofFiles?: Array<{ name?: string; url: string } | null>;
}

export interface PerformanceDiff {
  added: PerformanceRow[];
  removed: PerformanceRow[];
  /** 新值总行数（整体替换语义下的最终行数） */
  total: number;
}

function parseArray(raw: string | null | undefined): unknown[] | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** 解析业绩 JSON 为行数组；解析失败/非数组返回 null（调用侧回退原样展示） */
export function parsePerformanceRows(raw: string | null | undefined): PerformanceRow[] | null {
  const rows = parseArray(raw);
  return rows ? (rows.filter((r) => r && typeof r === 'object') as PerformanceRow[]) : null;
}

/** 行指纹：业务字段 + 证明材料地址（仅说明文字改动不产生行差异，回退整体更新口径） */
function rowKey(r: unknown): string {
  const p = (r ?? {}) as PerformanceRow;
  return [
    p.projectName ?? '',
    p.clientName ?? '',
    p.contractAmount ?? '',
    p.signDate ?? '',
    (Array.isArray(p.proofFiles) ? p.proofFiles : []).map((f) => f?.url ?? '').join(','),
  ].join('|');
}

/** 新旧业绩行集合差异；新值解析失败返回 null（原值缺失按空集 diff） */
export function diffPerformanceRows(
  oldRaw: string | null | undefined,
  newRaw: string | null | undefined,
): PerformanceDiff | null {
  const newRows = parseArray(newRaw);
  if (!newRows) return null;
  const oldRows = parseArray(oldRaw) ?? [];
  const oldKeys = new Set(oldRows.map(rowKey));
  const newKeys = new Set(newRows.map(rowKey));
  return {
    added: newRows.filter((r) => !oldKeys.has(rowKey(r))) as PerformanceRow[],
    removed: oldRows.filter((r) => !newKeys.has(rowKey(r))) as PerformanceRow[],
    total: newRows.length,
  };
}

/** 聚合字段一行摘要；简单字段原样返回。oldRaw 供 performances 行级差异（可选） */
export function summarizeChangeValue(
  fieldName: string | null | undefined,
  raw: string | null | undefined,
  oldRaw?: string | null | undefined,
): string {
  if (!raw) return '—';
  const F = fieldName ?? '';
  if (F === 'performances') {
    const rows = parseArray(raw);
    if (!rows) return raw;
    if (rows.length === 0) return '清空业绩';
    // 原值缺失（存量记录）或解析失败（脏数据）不做行级差异，回退整体更新口径
    const diff = oldRaw != null && parseArray(oldRaw) ? diffPerformanceRows(oldRaw, raw) : null;
    if (diff && (diff.added.length > 0 || diff.removed.length > 0)) {
      const names = diff.added.map((r) => r.projectName).filter(Boolean);
      const head = names.slice(0, 2).join('、') + (names.length > 2 ? ' 等' : '');
      if (diff.added.length === 0) {
        return `移除业绩 ${diff.removed.length} 项（共 ${diff.total} 项）`;
      }
      if (diff.removed.length === 0) {
        return `新增业绩 ${diff.added.length} 项${head ? `：${head}` : ''}（共 ${diff.total} 项）`;
      }
      return `业绩调整：新增 ${diff.added.length} 项、移除 ${diff.removed.length} 项（共 ${diff.total} 项）`;
    }
    const proofCount = rows.reduce<number>(
      (n, x) => n + (Array.isArray((x as PerformanceRow).proofFiles) ? (x as PerformanceRow).proofFiles!.length : 0),
      0,
    );
    return rows.length === 0 ? '清空业绩' : `${rows.length} 项主体业绩（整体更新，含证明材料 ${proofCount} 份）`;
  }
  if (F === 'bankAccounts') {
    const v = parseArray(raw);
    return v ? `${v.length} 个银行账户（整体更新）` : raw;
  }
  if (F === 'tags') {
    const v = parseArray(raw);
    return v ? v.map(String).join('、') || '（空）' : raw;
  }
  if (F === 'convertToRegular') {
    try {
      const v = JSON.parse(raw) as Record<string, unknown>;
      const quals = Array.isArray(v?.qualifications) ? v.qualifications.length : 0;
      return `转正资料：联系人 ${Array.isArray(v?.contacts) ? v.contacts.length : 0} 人 · 资质 ${quals} 项`;
    } catch {
      return raw;
    }
  }
  return raw;
}
