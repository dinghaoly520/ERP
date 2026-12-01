/** 国资监管「发送监管平台」发布窗纯函数（2026-11-30 spec §6）——无 DOM 依赖，node:test 可测 */

export type SasacTableKey = "projects" | "suppliers" | "orgTree";
export type SasacPublishTrigger = "MANUAL" | "ARCHIVE" | "SCHEDULED";
export type SasacIncompleteReason = "empty" | "type" | "length";

export interface SasacIncompleteReasonCount {
  reason: SasacIncompleteReason;
  count: number;
}

/** 按指标汇总条目（服务端 POST /sasac/publish/check 返回；发布窗只提示哪些信息需要完善，不逐行列明细） */
export interface SasacIncompleteSummaryItem {
  table: SasacTableKey;
  field: string;
  label: string;
  count: number;
  reasons: SasacIncompleteReasonCount[];
}

export const SASAC_TABLE_LABEL: Record<SasacTableKey, string> = {
  projects: "采购项目",
  suppliers: "供应商",
  orgTree: "采购组织结构树",
};

export function formatIncompleteReason(reason: SasacIncompleteReason): string {
  return reason === "empty" ? "未填写" : reason === "type" ? "格式不符" : "超长";
}

/** 原因分计文案：「未填写 170 条 · 格式不符 3 条」 */
export function formatReasonCounts(reasons: SasacIncompleteReasonCount[]): string {
  return reasons.map((r) => `${formatIncompleteReason(r.reason)} ${r.count} 条`).join(" · ");
}

/** ISO(+08:00) → 「11-30 14:02」 */
export function formatPublishedChip(iso: string): string {
  const m = iso.match(/^\d{4}-(\d{2}-\d{2})T(\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : iso;
}

/** ISO(+08:00) → 「2026-11-30 14:02」 */
export function formatPublishedAt(iso: string): string {
  const m = iso.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : iso;
}

/** 最近一次成功提取：「12-01 14:20 · v1 · 687 行」 */
export function formatLastSuccess(s: { at: string; version: number | null; rowCount: number | null }): string {
  const parts = [formatPublishedChip(s.at)];
  if (s.version !== null) parts.push(`v${s.version}`);
  if (s.rowCount !== null) parts.push(`${s.rowCount} 行`);
  return parts.join(" · ");
}

/** 「复制对接信息」文本：直接发给监管平台对接人员的一段话；AppSecret 只在本次会话生成过才有 */
export function buildIntegrationText(o: { baseUrl: string; appKey: string; appSecret: string | null; profile?: SasacProfile }): string {
  const shuili = o.profile === "SHUILI";
  return [
    `【国资监管数据提取接口对接信息 · ${shuili ? "水利厅" : "国资委"}】`,
    // 两口径共用一套接口与凭证：水利厅数据在 extract 加 ?profile=SHUILI（查询参数不参与签名）
    `接口地址：${o.baseUrl}${shuili ? "（水利厅数据：/extract?profile=SHUILI，versions 同）" : ""}`,
    `AppKey：${o.appKey}`,
    o.appSecret ? `AppSecret：${o.appSecret}` : "AppSecret：未在本次会话生成，如需提供给对方请先重置凭证",
    "鉴权方式：请求头 X-App-Key、X-Timestamp（毫秒时间戳）、X-Sign（HMAC-SHA256 签名）",
    "字段与签名算法详见《国资监管数据提取接口说明 V1.0》",
  ].join("\n");
}

/** 发布方式文案：当前版本行 / 发布记录 */
export const SASAC_TRIGGER_LABEL: Record<SasacPublishTrigger, string> = {
  MANUAL: "手动发布",
  ARCHIVE: "归档自动发布",
  SCHEDULED: "每日定时发布",
};

/** 「手动发布」或「归档自动发布 · 项目归档：xxx」（定时无来源） */
export function formatTrigger(trigger: SasacPublishTrigger, detail?: string | null): string {
  return detail && trigger !== "MANUAL" ? `${SASAC_TRIGGER_LABEL[trigger]} · ${detail}` : SASAC_TRIGGER_LABEL[trigger];
}

/* ── 报送口径（2026-12-01 用户裁定：国资委 / 水利厅两个部分，各自满足字段内容与格式） ── */
export type SasacProfile = "SASAC" | "SHUILI";
export type ShuiliTableKey = "shuiliProjects" | "shuiliProcess" | "shuiliSuppliers";

export const SASAC_PROFILE_LABEL: Record<SasacProfile, string> = { SASAC: "国资委", SHUILI: "水利厅" };

/** 水利厅维度代码（指标维度表 2026-11-25 版）——行内存中文，导出时查表 */
export const SHUILI_CATEGORY_CODE: Record<string, string> = { 工程: "M01", 货物: "M02", 服务: "M03" };
export const SHUILI_METHOD_CODE: Record<string, string> = {
  公开招标: "M01", 邀请招标: "M02", 询比采购: "M03", 竞价采购: "M04", 谈判采购: "M05", 直接采购: "M06",
};
export const SHUILI_PUBLISH_FORM_CODE: Record<string, string> = { 公开: "M01", 邀请: "M02" };
export const SHUILI_PHASE_CODE: Record<string, string> = {
  已创建申请: "1", 已生成方案: "2", 公告待发布: "3", 公告已发布: "4", 文件已发布: "5", 已开标: "6",
  已评标: "7", 已定标: "8", 公示已发布: "9", 招标完成: "10", 流标: "-1", 终止招标: "-2",
};
export const SHUILI_YESNO_CODE: Record<string, string> = { 是: "Y", 否: "N" };

export type ShuiliFieldKind = "text" | "number" | "date" | "select";

export interface ShuiliFieldDef {
  key: string;
  label: string;
  kind: ShuiliFieldKind;
  /** 下拉选项（select）：code/yesno 列给中文值列表 */
  options?: string[];
  /** 导出时的代码表（select 列） */
  codeMap?: Record<string, string>;
  /** 是否类（导出按设置切 Y/N 或保留中文） */
  yesno?: boolean;
  unit?: string;
  width: number;
}

export interface ShuiliTableDef {
  key: ShuiliTableKey;
  label: string;
  /** 水利厅资源名称（导出 sheet 名） */
  sheetName: string;
  fields: ShuiliFieldDef[];
}

/** 列序 = 水利厅采集说明的指标顺序（镜像后端 sasac-profiles.ts，改一处须同步另一处） */
export const SHUILI_TABLE_DEFS: ShuiliTableDef[] = [
  {
    key: "shuiliProjects", label: "采购项目基础信息", sheetName: "采购项目基础信息",
    fields: [
      { key: "groupName", label: "所属集团名称", kind: "text", width: 200 },
      { key: "groupCode", label: "所属集团编码", kind: "text", width: 150 },
      { key: "name", label: "采购项目名称", kind: "text", width: 230 },
      { key: "projectCode", label: "采购项目编号", kind: "text", width: 250 },
      { key: "purchaserName", label: "采购单位名称", kind: "text", width: 200 },
      { key: "purchaserCode", label: "采购单位代码", kind: "text", width: 150 },
      { key: "contact", label: "采购联系人", kind: "text", width: 100 },
      { key: "purchaserPhone", label: "采购人联系电话", kind: "text", width: 130 },
      { key: "budgetAmount", label: "采购预算金额（元）", kind: "number", width: 130 },
      { key: "category", label: "采购类别", kind: "select", options: ["工程", "货物", "服务"], codeMap: SHUILI_CATEGORY_CODE, width: 100 },
      { key: "method", label: "采购方式", kind: "select", options: Object.keys(SHUILI_METHOD_CODE), codeMap: SHUILI_METHOD_CODE, width: 110 },
      { key: "publishForm", label: "发布形式", kind: "select", options: ["公开", "邀请"], codeMap: SHUILI_PUBLISH_FORM_CODE, width: 90 },
      { key: "isExternal", label: "是否对外公开", kind: "select", options: ["是", "否"], yesno: true, width: 110 },
      { key: "centralized", label: "是否集中采购", kind: "select", options: ["是", "否"], yesno: true, width: 110 },
      { key: "dataDate", label: "数据日期", kind: "date", width: 120 },
    ],
  },
  {
    key: "shuiliProcess", label: "采购项目过程信息", sheetName: "采购项目过程信息",
    fields: [
      { key: "projectCode", label: "对应采购项目编号", kind: "text", width: 250 },
      { key: "phase", label: "采购实施阶段", kind: "select", options: Object.keys(SHUILI_PHASE_CODE), codeMap: SHUILI_PHASE_CODE, width: 110 },
      { key: "phaseTime", label: "阶段产生时间", kind: "date", width: 120 },
      { key: "unclosed", label: "是否未闭环", kind: "select", options: ["是", "否"], yesno: true, width: 100 },
      { key: "procurementDate", label: "采购日期（采购公告日期）", kind: "date", width: 150 },
      { key: "salePeriodOk", label: "文件发售期是否满足要求", kind: "select", options: ["是", "否"], yesno: true, width: 150 },
      { key: "salePeriodNote", label: "发售期不满足要求详情", kind: "text", width: 160 },
      { key: "publicityPeriodOk", label: "候选人公示期是否满足要求", kind: "select", options: ["是", "否"], yesno: true, width: 160 },
      { key: "publicityPeriodNote", label: "公示期不满足要求详情", kind: "text", width: 160 },
      { key: "awardAmount", label: "采购中标（成交）金额（元）", kind: "number", width: 150 },
      { key: "awardDate", label: "中标日期", kind: "date", width: 120 },
      { key: "wonSupplierCodes", label: "中标供应商代码", kind: "text", width: 200 },
      { key: "bidSupplierCodes", label: "投标供应商代码", kind: "text", width: 220 },
      { key: "contractCode", label: "合同编码", kind: "text", width: 150 },
      { key: "dataDate", label: "数据日期", kind: "date", width: 120 },
    ],
  },
  {
    key: "shuiliSuppliers", label: "采购供应商", sheetName: "采购供应商",
    fields: [
      { key: "projectCode", label: "对应采购项目编号", kind: "text", width: 200 },
      { key: "name", label: "供应商名", kind: "text", width: 220 },
      { key: "creditCode", label: "供应商统一信用代码", kind: "text", width: 170 },
      { key: "mainBusiness", label: "主营业务", kind: "text", width: 200 },
      { key: "foundingDate", label: "成立日期", kind: "date", width: 120 },
      { key: "industry", label: "所属行业", kind: "text", width: 160 },
      { key: "profile", label: "企业简介", kind: "text", width: 200 },
      { key: "registeredCapital", label: "注册资金（万元）", kind: "number", width: 130 },
      { key: "bidAmount", label: "投标金额（万元）", kind: "number", width: 130 },
      { key: "dataDate", label: "数据日期", kind: "date", width: 120 },
    ],
  },
];

export const SHUILI_TABLE_LABEL: Record<ShuiliTableKey, string> = {
  shuiliProjects: "采购项目基础信息",
  shuiliProcess: "采购项目过程信息",
  shuiliSuppliers: "采购供应商",
};

/** 分区显示名：国资委三表 + 水利厅三表 */
export function tableLabel(key: string): string {
  return SASAC_TABLE_LABEL[key as SasacTableKey] ?? SHUILI_TABLE_LABEL[key as ShuiliTableKey] ?? key;
}

/** 水利厅导出值：select 列查代码表（是否类按设置切 Y/N 或保留中文）；空 → "" */
export function toShuiliExportValue(field: ShuiliFieldDef, v: string | number | null | undefined, yesNo: "YN" | "CN"): string | number {
  if (v === null || v === undefined || v === "") return "";
  if (field.kind === "select" && field.yesno) return yesNo === "YN" ? (SHUILI_YESNO_CODE[String(v)] ?? String(v)) : String(v);
  if (field.kind === "select" && field.codeMap) return field.codeMap[String(v)] ?? String(v);
  return v;
}

/** 一张表的导出行（首行=指标名称表头；列序=采集说明指标顺序） */
export function buildShuiliSheetRows(def: ShuiliTableDef, rows: Array<Record<string, string | number | null>>, yesNo: "YN" | "CN"): Array<Array<string | number>> {
  return [def.fields.map((f) => f.label), ...rows.map((r) => def.fields.map((f) => toShuiliExportValue(f, r[f.key], yesNo)))];
}
