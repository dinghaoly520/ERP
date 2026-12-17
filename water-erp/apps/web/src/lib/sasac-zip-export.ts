import * as XLSX from "xlsx-js-style";
import JSZip from "jszip";
import { SHUILI_TABLE_DEFS, buildShuiliSheetRows, type ShuiliTableKey } from "./sasac-publish";
import type { SasacShuiliRow } from "./api/sasac";
import type { SasacProjectRow, SasacSupplierRow } from "./api/procurements";

/**
 * 国资监管数据对接·分单位压缩包导出（2026-12-17 用户裁定：导出 Excel 按钮改为导出 zip——
 * 各分公司数据单独一个 Excel，每公司文件保持三 sheet）。国资委与水利厅两口径共用本文件：
 * - 国资委：采购项目按「采购单位名称」分组一司一文件（预填该单位项目行）；采购供应商/采购
 *   组织结构树两 sheet 表头就位、数据行留空——各公司录入各自的（供应库全量表无单位归属
 *   维度，不随包分发）。
 * - 水利厅：基础信息按「采购单位名称」分组，过程信息/采购供应商按「对应采购项目编号」挂回
 *   所属单位，一司一文件（三 sheet 结构不变）。
 * 单元格样式与行高估算自 sasac-extract-modal.tsx 原单文件导出逐字迁入（观感不变）。
 */

type FieldType = "text" | "number" | "date";
export interface FieldDef<T> {
  key: keyof T;
  label: string;
  type?: FieldType;
  unit?: string;
  width?: number;
  group: string;
}

export const PROJECT_FIELDS: FieldDef<SasacProjectRow>[] = [
  { key: "name", label: "采购项目名称", group: "基础信息", width: 230 },
  { key: "purchaserName", label: "采购单位名称", group: "基础信息", width: 240 },
  { key: "purchaserCode", label: "统一身份代码", group: "基础信息", width: 190 },
  { key: "contact", label: "采购联系人", group: "基础信息", width: 110 },
  { key: "category", label: "采购类别", group: "基础信息", width: 160 },
  { key: "method", label: "采购方式", group: "基础信息", width: 140 },
  { key: "publishForm", label: "发布形式", group: "基础信息", width: 140 },
  { key: "budgetAmount", label: "采购预算金额", type: "number", unit: "元", group: "金额与日期", width: 130 },
  { key: "awardAmount", label: "中标（成交）金额", type: "number", unit: "元", group: "金额与日期", width: 130 },
  { key: "procurementDate", label: "采购日期", type: "date", group: "金额与日期", width: 130 },
  { key: "awardDate", label: "中标日期", type: "date", group: "金额与日期", width: 130 },
  { key: "centralized", label: "是否集中采购", group: "合规检查", width: 100 },
  { key: "salePeriodOk", label: "发售期是否满足", group: "合规检查", width: 110 },
  { key: "salePeriodNote", label: "发售期不满足详情", group: "合规检查", width: 140 },
  { key: "publicityPeriodOk", label: "公示期是否满足", group: "合规检查", width: 110 },
  { key: "publicityPeriodNote", label: "公示期不满足详情", group: "合规检查", width: 140 },
  { key: "wonSupplierName", label: "中标供应商名称", group: "成交供应商", width: 230 },
  { key: "wonSupplierCode", label: "中标供应商代码", group: "成交供应商", width: 170 },
  { key: "stage", label: "采购实施阶段", group: "过程信息", width: 320 },
];

export const SUPPLIER_FIELDS: FieldDef<SasacSupplierRow>[] = [
  { key: "name", label: "供应商名", group: "基本信息", width: 200 },
  { key: "creditCode", label: "统一信用代码", group: "基本信息", width: 170 },
  { key: "mainBusiness", label: "主营业务", group: "基本信息", width: 340 },
  { key: "foundingDate", label: "成立日期", type: "date", group: "基本信息", width: 130 },
  { key: "industry", label: "所属行业", group: "基本信息", width: 300 },
  { key: "profile", label: "企业简介", group: "基本信息", width: 220 },
  { key: "registeredCapital", label: "注册资金", type: "number", unit: "万元", group: "基本信息", width: 200 },
];

const CENTER = { alignment: { horizontal: "center", vertical: "center", wrapText: true } as const };
const HEADER_S = { ...CENTER, font: { bold: true, sz: 11 }, fill: { fgColor: { rgb: "FFDCE9F7" } } };
const EMPTY_S = { ...CENTER, fill: { fgColor: { rgb: "FFFFC7CE" } }, font: { color: { rgb: "FF9C0006" } } };

/** 给整表套样式：表头行加粗底色，数据行居中换行，空值红底 */
function styleSheet(ws: XLSX.WorkSheet, headerRows: number) {
  const range = XLSX.utils.decode_range(ws["!ref"]!);
  for (let r = range.s.r; r <= range.e.r; r++) {
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject & { s?: Record<string, unknown> } | undefined;
      if (!cell) continue;
      if (r < headerRows) cell.s = HEADER_S;
      else {
        const v = cell.v;
        cell.s = v === "" || v === null || v === undefined ? { ...EMPTY_S } : { ...CENTER };
      }
    }
  }
  return ws;
}

/** 按内容行数估算行高（阶段列换行数为主）：lines × 14pt + 8pt 余量，至少 20pt */
function rowHeightOf(cells: Array<string | number | null | undefined>, colWidths: number[]) {
  const lines = cells.reduce((max: number, v: string | number | null | undefined, i: number) => {
    const text = v === null || v === undefined ? "" : String(v);
    const colW = Math.max(10, colWidths[i] ?? 10);
    const wrapped = text.split("\n").reduce((n: number, seg: string) => n + Math.max(1, Math.ceil(seg.length / Math.max(colW, 4))), 0);
    return Math.max(max, wrapped);
  }, 1);
  return Math.max(20, lines * 14 + 8);
}

const PROJECT_COL_WIDTHS = [8, ...PROJECT_FIELDS.map((f) => Math.max(10, Math.round((f.width ?? 120) / 12)))];
const SUPPLIER_COL_WIDTHS = SUPPLIER_FIELDS.map((f) => Math.max(10, Math.round((f.width ?? 120) / 12)));

/** 采购项目 sheet：首列分组（已归档/进行中）+ 19 项指标；阶段列换行逐行显示 */
function buildProjectsSheet(rows: SasacProjectRow[]): XLSX.WorkSheet {
  const stageText = (p: SasacProjectRow) =>
    (p.steps?.length ?? 0) > 0
      ? p.steps!.map((s) => `${s.order}.${s.name}${s.code ? `[${s.code}]` : ""}${s.completed ? "" : "…"}`).join("\n")
      : String(p.stage ?? "");
  const header = ["分组", ...PROJECT_FIELDS.map((f) => f.label)];
  const data = [...rows.filter((p) => p.archived), ...rows.filter((p) => !p.archived)].map((p) => [
    p.archived ? "已归档" : "进行中",
    ...PROJECT_FIELDS.map((f) =>
      f.key === "stage" ? stageText(p) : p[f.key] === null || p[f.key] === undefined ? "" : String(p[f.key]),
    ),
  ]);
  const ws = styleSheet(XLSX.utils.aoa_to_sheet([header, ...data]), 1);
  ws["!cols"] = PROJECT_COL_WIDTHS.map((wch) => ({ wch }));
  ws["!rows"] = [{ hpt: 22 }, ...data.map((r) => ({ hpt: rowHeightOf(r, PROJECT_COL_WIDTHS) }))];
  return ws;
}

/** 采购供应商 sheet：7 项指标 */
function buildSuppliersSheet(rows: SasacSupplierRow[]): XLSX.WorkSheet {
  const header = SUPPLIER_FIELDS.map((f) => f.label);
  const data = rows.map((s) => SUPPLIER_FIELDS.map((f) => String(s[f.key] ?? "")));
  const ws = styleSheet(XLSX.utils.aoa_to_sheet([header, ...data]), 1);
  ws["!cols"] = SUPPLIER_COL_WIDTHS.map((wch) => ({ wch }));
  ws["!rows"] = [{ hpt: 22 }, ...data.map((r) => ({ hpt: rowHeightOf(r, SUPPLIER_COL_WIDTHS) }))];
  return ws;
}

/** 采购组织结构树 sheet：4 项指标；行=内置集团全级次两级平铺（2026-12-17）——name 仅门户展示不入 sheet */
function buildOrgSheet(rows: Array<{ creditCode: string; purchaserId: string; parentId: string; groupId: string }>): XLSX.WorkSheet {
  const data = rows.map((r) => [r.creditCode, r.purchaserId, r.parentId, r.groupId]);
  const ws = styleSheet(XLSX.utils.aoa_to_sheet([["单位统一社会信用代码", "采购单位ID", "上级单位ID", "所属集团ID"], ...data]), 1);
  ws["!cols"] = [{ wch: 24 }, { wch: 22 }, { wch: 22 }, { wch: 22 }];
  return ws;
}

/** 单位名空缺兜底分组名（数据质量兜底：采购单位未补录的行不丢） */
export const UNASSIGNED_COMPANY = "未填写采购单位";

/** 按采购单位名称分组：trim 归一、空值入兜底组、按中文名排序（输出顺序稳定） */
export function groupByPurchaser<T>(rows: T[], keyOf: (r: T) => string | null | undefined): Array<{ company: string; rows: T[] }> {
  const map = new Map<string, T[]>();
  for (const r of rows) {
    const company = (keyOf(r) ?? "").trim() || UNASSIGNED_COMPANY;
    const bucket = map.get(company);
    if (bucket) bucket.push(r);
    else map.set(company, [r]);
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], "zh"))
    .map(([company, group]) => ({ company, rows: group }));
}

/** 压缩包内文件名：公司名去非法字符（zip 路径分隔符与 Windows 保留字符） */
export function sanitizeFileName(name: string): string {
  return name.replace(/[/\\:*?"<>|]/g, "_").trim() || UNASSIGNED_COMPANY;
}

const dayStamp = () => new Date().toISOString().slice(0, 10).replace(/-/g, "");

function workbookBytes(wb: XLSX.WorkBook): Uint8Array {
  return XLSX.write(wb, { bookType: "xlsx", type: "array" }) as Uint8Array;
}

/** 国资委口径压缩包：一司一文件，三 sheet 结构与原单文件导出一致——采购项目按单位预填；
 *  采购供应商留空（各公司录入各自的，供应库全量表无单位归属维度不随包分发）；采购组织结构树
 *  为内置参考数据整树随行（2026-12-17 用户裁定：两级平铺，各公司据此准确填入自身信息）。
 *  命名（2026-12-17 用户裁定「简洁一些」）：包内文件不带日期（日期在压缩包名上） */
export async function buildSasacZipBuffer(
  projects: SasacProjectRow[],
  orgRows: Array<{ creditCode: string; purchaserId: string; parentId: string; groupId: string }> = [],
): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const g of groupByPurchaser(projects, (p) => p.purchaserName)) {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, buildProjectsSheet(g.rows), "采购项目");
    XLSX.utils.book_append_sheet(wb, buildSuppliersSheet([]), "采购供应商");
    XLSX.utils.book_append_sheet(wb, buildOrgSheet(orgRows), "采购组织结构树");
    zip.file(`${sanitizeFileName(g.company)}.xlsx`, workbookBytes(wb));
  }
  return zip.generateAsync({ type: "uint8array" });
}

/** 水利厅口径压缩包：基础信息按单位分组，过程/供应商按项目编号挂回所属单位，一司一文件三 sheet */
export async function buildShuiliZipBuffer(
  rows: Record<ShuiliTableKey, SasacShuiliRow[]>,
  yesNo: "YN" | "CN",
): Promise<Uint8Array> {
  const zip = new JSZip();
  // 项目编号 → 所属单位（空采购单位归兜底组）；过程/供应商行据此归类
  const codeToCompany = new Map<string, string>();
  for (const p of rows.shuiliProjects) {
    codeToCompany.set(String(p.projectCode ?? "").trim(), (String(p.purchaserName ?? "").trim() || UNASSIGNED_COMPANY));
  }
  const companyOfCode = (code: string | number | null | undefined) => {
    const hit = codeToCompany.get(String(code ?? "").trim());
    if (hit) return hit;
    // 项目编号挂不回基础信息（数据缺口）——归兜底组，不丢行
    return UNASSIGNED_COMPANY;
  };
  const groups = new Map<string, Record<ShuiliTableKey, SasacShuiliRow[]>>();
  const bucket = (company: string) => {
    let b = groups.get(company);
    if (!b) { b = { shuiliProjects: [], shuiliProcess: [], shuiliSuppliers: [] }; groups.set(company, b); }
    return b;
  };
  for (const p of rows.shuiliProjects) bucket(companyOfCode(p.projectCode)).shuiliProjects.push(p);
  for (const r of rows.shuiliProcess) bucket(companyOfCode(r.projectCode)).shuiliProcess.push(r);
  for (const r of rows.shuiliSuppliers) bucket(companyOfCode(r.projectCode)).shuiliSuppliers.push(r);
  for (const [company, group] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0], "zh"))) {
    const wb = XLSX.utils.book_new();
    for (const def of SHUILI_TABLE_DEFS) {
      const ws = XLSX.utils.aoa_to_sheet(buildShuiliSheetRows(def, group[def.key], yesNo));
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
    zip.file(`${sanitizeFileName(company)}.xlsx`, workbookBytes(wb));
  }
  return zip.generateAsync({ type: "uint8array" });
}

function downloadBlob(bytes: Uint8Array, filename: string) {
  // slice() 取一份 buffer 为纯 ArrayBuffer 的副本——TS5.7 泛型视图下 BlobPart 不认 ArrayBufferLike
  const blob = new Blob([bytes.slice().buffer], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 国资委口径导出（返回文件名，供调用方 toast） */
export async function exportSasacZip(
  projects: SasacProjectRow[],
  orgRows: Array<{ creditCode: string; purchaserId: string; parentId: string; groupId: string }> = [],
): Promise<string> {
  const buffer = await buildSasacZipBuffer(projects, orgRows);
  const filename = `国资委_采购数据_分单位-${dayStamp()}.zip`;
  downloadBlob(buffer, filename);
  return filename;
}

/** 水利厅口径导出（返回文件名，供调用方 toast） */
export async function exportShuiliZip(rows: Record<ShuiliTableKey, SasacShuiliRow[]>, yesNo: "YN" | "CN"): Promise<string> {
  const buffer = await buildShuiliZipBuffer(rows, yesNo);
  const filename = `水利厅_采购指标采集_分单位-${dayStamp()}.zip`;
  downloadBlob(buffer, filename);
  return filename;
}
