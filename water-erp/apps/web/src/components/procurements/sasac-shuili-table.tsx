"use client";

import { Cell, SelectCell } from "@/components/procurements/sasac-cells";
import { SHUILI_TABLE_DEFS, type ShuiliTableDef, type ShuiliTableKey } from "@/lib/sasac-publish";
import type { SasacShuiliRow } from "@/lib/api/sasac";

/** 水利厅口径的通用表格（2026-12-01）：列=采集说明指标（列序固定）；单元格可改写即存（补录）；
 *  行内显示中文值（代码列以下拉选择），代码转换只在导出时发生。 */
export function ShuiliTable({ def, rows, dirtyIds, onPatch }: {
  def: ShuiliTableDef;
  rows: SasacShuiliRow[];
  dirtyIds: Set<string>;
  onPatch: (table: ShuiliTableKey, rowId: string, key: string, value: string) => void;
}) {
  return (
    <div className="neu-table-card">
      <div className="max-h-[60vh] overflow-auto">
        <table className="neu-table w-full" style={{ minWidth: def.fields.reduce((s, f) => s + f.width, 0), tableLayout: "fixed", borderCollapse: "separate", borderSpacing: 0 }}>
          <thead>
            <tr>
              {def.fields.map((f) => (
                <th key={f.key} className="sticky top-0 z-20 !text-center bg-[var(--background)]" style={{ width: f.width }}>
                  <span className="block truncate">{f.label}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                {def.fields.map((f) => {
                  const v = r[f.key] === null || r[f.key] === undefined ? "" : String(r[f.key]);
                  const change = (val: string) => onPatch(def.key, r.id, f.key, val);
                  return (
                    <td key={f.key} className={dirtyIds.has(r.id) ? "bg-[color-mix(in_oklch,var(--accent)_4%,transparent)]" : undefined}>
                      {f.kind === "select" ? (
                        <SelectCell value={v} options={f.options ?? []} onChange={change} />
                      ) : (
                        <Cell value={v} type={f.kind} dirty={false} onChange={change} />
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr><td colSpan={def.fields.length} className="py-12 text-center text-sm text-[color:var(--muted-foreground)]">暂无数据</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function shuiliDef(key: ShuiliTableKey): ShuiliTableDef {
  return SHUILI_TABLE_DEFS.find((d) => d.key === key) as ShuiliTableDef;
}
