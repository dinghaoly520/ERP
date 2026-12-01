import * as XLSX from "xlsx-js-style";
import { SHUILI_TABLE_DEFS, buildShuiliSheetRows, type ShuiliTableKey } from "./sasac-publish";
import type { SasacShuiliRow } from "./api/sasac";

/** 水利厅口径导出：三张表三个 sheet（sheet 名=资源名称），代码已转换、居中、表头淡蓝底——可直接上传对方平台 */
export function exportShuiliWorkbook(
  rows: Record<ShuiliTableKey, SasacShuiliRow[]>,
  yesNo: "YN" | "CN",
  fileDay = new Date().toISOString().slice(0, 10).replace(/-/g, ""),
): void {
  const CENTER = { alignment: { horizontal: "center", vertical: "center", wrapText: true } as const };
  const HEADER_S = { ...CENTER, font: { bold: true, sz: 11 }, fill: { fgColor: { rgb: "FFDCE9F7" } } };
  const wb = XLSX.utils.book_new();
  for (const def of SHUILI_TABLE_DEFS) {
    const ws = XLSX.utils.aoa_to_sheet(buildShuiliSheetRows(def, rows[def.key], yesNo));
    const range = XLSX.utils.decode_range(ws["!ref"]!);
    for (let r = range.s.r; r <= range.e.r; r++) {
      for (let c = range.s.c; c <= range.e.c; c++) {
        const cell = ws[XLSX.utils.encode_cell({ r, c })] as (XLSX.CellObject & { s?: Record<string, unknown> }) | undefined;
        if (cell) cell.s = r === 0 ? HEADER_S : { ...CENTER };
      }
    }
    ws["!cols"] = def.fields.map((f) => ({ wch: Math.max(10, Math.round(f.width / 11)) }));
    XLSX.utils.book_append_sheet(wb, ws, def.sheetName);
  }
  XLSX.writeFile(wb, `水利厅_采购指标采集_${fileDay}.xlsx`);
}
