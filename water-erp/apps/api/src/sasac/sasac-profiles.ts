/* =====================================================================
 * 国资监管报送口径（profile）定义——2026-12-01 用户裁定「按照现在的格式，做成两个部分，
 * 分别是国资委和水利厅，满足各自要求的字段内容和格式」。
 *
 * 两个 profile 共用提取/补录/发布/记录机制，只有表格与格式不同：
 *  - SASAC  国资委（四川省国资监管九大领域业务数据指标库·采购领域 29 项）：项目 19 列 / 供应商 7 列 /
 *           组织结构树 4 列；对接阳光采购平台的对外拉取接口只服务本 profile。列定义见 sasac-completeness.util.ts。
 *  - SHUILI 水利厅（《水利厅_采购指标指标采集说明_2026-11-25》）：采购项目基础信息 15 项 / 采购项目过程信息 15 项 /
 *           采购供应商 10 项，三张表都挂在 27 位采购项目编号下；类别/方式/发布形式/阶段/是否全部填维度代码表里的代码，
 *           过程信息按阶段「有条件必填」，数据日期=当月最后一天。报送方式（接口 / 模板上传）尚未拿到，先按三张表导出。
 *
 * 行内值一律存中文（可读、可补录），代码转换只在导出/发布时发生（toExportValue）；
 * 代码字段的完备性 = 值能映射到代码，映射不上即「格式不符」。
 * ===================================================================== */

export type SasacProfile = 'SASAC' | 'SHUILI';
export type ShuiliTable = 'shuiliProjects' | 'shuiliProcess' | 'shuiliSuppliers';
export type ProfileTableKey = 'projects' | 'suppliers' | 'orgTree' | ShuiliTable;

/** 「是否」类字段的导出形态：维度代码表是 Y/N，指标说明文字写「是/否」——对方两处不一致，设置项可切（默认 Y/N） */
export type YesNoMode = 'YN' | 'CN';

/** 必填规则：always=必填；never=选填；phases=过程信息表按采购实施阶段编号有条件必填；whenField=另一字段取某值时必填 */
export type RequiredRule =
  | 'always'
  | 'never'
  | { phases: number[] }
  | { whenField: string; equals: string }
  | { whenField: string; equals: string; phases: number[] };

export type ProfileFieldKind = 'string' | 'number' | 'date' | 'code' | 'yesno';

export interface ProfileField {
  key: string;
  label: string;
  kind: ProfileFieldKind;
  limit?: number;
  /** code 字段的中文值 → 维度代码（水利厅维度代码表） */
  codeMap?: Readonly<Record<string, string>>;
  required: RequiredRule;
}

export interface ProfileTable {
  key: ProfileTableKey;
  label: string;
  /** 水利厅资源名称（导出 Excel 的 sheet 名） */
  sheetName?: string;
  fields: ProfileField[];
}

/* ── 水利厅维度代码（指标维度表，2026-11-25 版） ── */
export const SHUILI_CATEGORY_CODE: Readonly<Record<string, string>> = { 工程: 'M01', 货物: 'M02', 服务: 'M03' };
export const SHUILI_METHOD_CODE: Readonly<Record<string, string>> = {
  公开招标: 'M01', 邀请招标: 'M02', 询比采购: 'M03', 竞价采购: 'M04', 谈判采购: 'M05', 直接采购: 'M06',
};
export const SHUILI_PUBLISH_FORM_CODE: Readonly<Record<string, string>> = { 公开: 'M01', 邀请: 'M02' };
export const SHUILI_PHASE_CODE: Readonly<Record<string, string>> = {
  已创建申请: '1', 已生成方案: '2', 公告待发布: '3', 公告已发布: '4', 文件已发布: '5', 已开标: '6',
  已评标: '7', 已定标: '8', 公示已发布: '9', 招标完成: '10', 流标: '-1', 终止招标: '-2',
};
export const SHUILI_YESNO_CODE: Readonly<Record<string, string>> = { 是: 'Y', 否: 'N' };

/** 系统采购类别 → 水利厅三分类（国资委口径的类别值即 工程/货物/服务；其他写法兜底归入服务以外的按关键字判） */
export function toShuiliCategory(raw: string | null | undefined): string {
  const v = (raw ?? '').trim();
  if (v in SHUILI_CATEGORY_CODE) return v;
  if (/工程|施工|土建/.test(v)) return '工程';
  if (/服务|咨询|技术|勘察|设计|检测/.test(v)) return '服务';
  if (/货物|物资|设备|材料/.test(v)) return '货物';
  return v;
}

/* ── 水利厅三张表（列序 = 采集说明的指标顺序） ── */
const ALWAYS: RequiredRule = 'always';
const NEVER: RequiredRule = 'never';
const P = (...phases: number[]) => ({ phases } as RequiredRule);

export const SHUILI_TABLES: ProfileTable[] = [
  {
    key: 'shuiliProjects',
    label: '采购项目基础信息',
    sheetName: '采购项目基础信息',
    fields: [
      { key: 'groupName', label: '所属集团名称', kind: 'string', limit: 512, required: ALWAYS },
      { key: 'groupCode', label: '所属集团编码', kind: 'string', limit: 64, required: ALWAYS },
      { key: 'name', label: '采购项目名称', kind: 'string', limit: 512, required: ALWAYS },
      { key: 'projectCode', label: '采购项目编号', kind: 'string', limit: 64, required: ALWAYS },
      { key: 'purchaserName', label: '采购单位名称', kind: 'string', limit: 512, required: ALWAYS },
      { key: 'purchaserCode', label: '采购单位代码', kind: 'string', limit: 64, required: ALWAYS },
      { key: 'contact', label: '采购联系人', kind: 'string', limit: 255, required: ALWAYS },
      { key: 'purchaserPhone', label: '采购人联系电话', kind: 'string', limit: 255, required: ALWAYS },
      { key: 'budgetAmount', label: '采购预算金额（元）', kind: 'number', required: ALWAYS },
      { key: 'category', label: '采购类别', kind: 'code', limit: 64, codeMap: SHUILI_CATEGORY_CODE, required: ALWAYS },
      { key: 'method', label: '采购方式', kind: 'code', limit: 64, codeMap: SHUILI_METHOD_CODE, required: ALWAYS },
      { key: 'publishForm', label: '发布形式', kind: 'code', limit: 64, codeMap: SHUILI_PUBLISH_FORM_CODE, required: ALWAYS },
      { key: 'isExternal', label: '是否对外公开', kind: 'yesno', limit: 522, required: ALWAYS },
      { key: 'centralized', label: '是否集中采购', kind: 'yesno', limit: 522, required: ALWAYS },
      { key: 'dataDate', label: '数据日期', kind: 'date', required: ALWAYS },
    ],
  },
  {
    key: 'shuiliProcess',
    label: '采购项目过程信息',
    sheetName: '采购项目过程信息',
    fields: [
      { key: 'projectCode', label: '对应采购项目编号', kind: 'string', limit: 64, required: ALWAYS },
      { key: 'phase', label: '采购实施阶段', kind: 'code', limit: 255, codeMap: SHUILI_PHASE_CODE, required: ALWAYS },
      { key: 'phaseTime', label: '阶段产生时间', kind: 'date', required: ALWAYS },
      { key: 'unclosed', label: '是否未闭环', kind: 'yesno', limit: 522, required: ALWAYS },
      { key: 'procurementDate', label: '采购日期（采购公告日期）', kind: 'date', required: P(3, 4, 5, 6, 7, 8, 9, 10, -1, -2) },
      { key: 'salePeriodOk', label: '文件发售期是否满足要求', kind: 'yesno', limit: 522, required: P(6, 7, 8, 9, 10) },
      // 说明文字写「为"是"时必填」，与常理相悖（满足无需说明原因）——按「不满足（否）时必填详情」实现，口径待对方确认
      { key: 'salePeriodNote', label: '发售期不满足要求详情', kind: 'string', limit: 522, required: { whenField: 'salePeriodOk', equals: '否', phases: [6, 7, 8, 9, 10] } },
      { key: 'publicityPeriodOk', label: '候选人公示期是否满足要求', kind: 'yesno', limit: 522, required: P(10) },
      { key: 'publicityPeriodNote', label: '公示期不满足要求详情', kind: 'string', limit: 522, required: { whenField: 'publicityPeriodOk', equals: '否', phases: [10] } },
      { key: 'awardAmount', label: '采购中标（成交）金额（元）', kind: 'number', required: P(8, 9, 10) },
      { key: 'awardDate', label: '中标日期', kind: 'date', required: P(10) },
      { key: 'wonSupplierCodes', label: '中标供应商代码', kind: 'string', limit: 255, required: P(10) },
      { key: 'bidSupplierCodes', label: '投标供应商代码', kind: 'string', limit: 255, required: P(10) },
      // 采集说明只写「有条件必填」未述条件——按「招标完成（10）时必填」实现
      { key: 'contractCode', label: '合同编码', kind: 'string', limit: 64, required: P(10) },
      { key: 'dataDate', label: '数据日期', kind: 'date', required: ALWAYS },
    ],
  },
  {
    key: 'shuiliSuppliers',
    label: '采购供应商',
    sheetName: '采购供应商',
    fields: [
      { key: 'projectCode', label: '对应采购项目编号', kind: 'string', limit: 64, required: ALWAYS },
      { key: 'name', label: '供应商名', kind: 'string', limit: 255, required: ALWAYS },
      { key: 'creditCode', label: '供应商统一信用代码', kind: 'string', limit: 255, required: ALWAYS },
      { key: 'mainBusiness', label: '主营业务', kind: 'string', limit: 255, required: ALWAYS },
      { key: 'foundingDate', label: '成立日期', kind: 'date', required: ALWAYS },
      // 采集说明要求 GB/T 4754-2017 小类代码；系统库存的是行业名称——先原样带出，代码化待对方给映射或补录
      { key: 'industry', label: '所属行业', kind: 'string', limit: 255, required: ALWAYS },
      { key: 'profile', label: '企业简介', kind: 'string', limit: 255, required: ALWAYS },
      { key: 'registeredCapital', label: '注册资金（万元）', kind: 'number', required: ALWAYS },
      // 采集说明此格描述误写成"注册时的资本金额"，按字段名=该供应商在本项目的报价（万元）实现
      { key: 'bidAmount', label: '投标金额（万元）', kind: 'number', required: ALWAYS },
      { key: 'dataDate', label: '数据日期', kind: 'date', required: ALWAYS },
    ],
  },
];

export interface ProfileDef {
  code: SasacProfile;
  label: string;
  tables: ProfileTable[];
}

export const PROFILES: Record<SasacProfile, ProfileDef> = {
  SASAC: { code: 'SASAC', label: '国资委', tables: [] }, // 列定义在 sasac-completeness.util.ts（SASAC_FIELDS），前端镜像
  SHUILI: { code: 'SHUILI', label: '水利厅', tables: SHUILI_TABLES },
};

export const PROFILE_CODES: ReadonlySet<string> = new Set<SasacProfile>(['SASAC', 'SHUILI']);
export function isSasacProfile(v: unknown): v is SasacProfile {
  return typeof v === 'string' && PROFILE_CODES.has(v);
}

export function shuiliTableOf(key: string): ProfileTable | undefined {
  return SHUILI_TABLES.find((t) => t.key === key);
}

/** 行内中文值 → 报送值：code 查维度代码、yesno 按设置切 Y/N 或保留「是/否」；其余原样（null/空 → null） */
export function toExportValue(field: ProfileField, value: string | number | null | undefined, yesNo: YesNoMode): string | number | null {
  if (value === null || value === undefined || value === '') return null;
  if (field.kind === 'code') return field.codeMap?.[String(value)] ?? String(value);
  if (field.kind === 'yesno') return yesNo === 'YN' ? (SHUILI_YESNO_CODE[String(value)] ?? String(value)) : String(value);
  return value;
}

/** 该行在此字段上是否必填（过程信息表按阶段编号；其余表恒按规则本身） */
export function isRequiredFor(field: ProfileField, row: Record<string, unknown>): boolean {
  const r = field.required;
  if (r === 'always') return true;
  if (r === 'never') return false;
  const phaseOk = (phases: number[] | undefined) => {
    if (!phases || phases.length === 0) return true;
    const code = SHUILI_PHASE_CODE[String(row.phase ?? '')];
    return code !== undefined && phases.includes(Number(code));
  };
  const condOk = 'whenField' in r ? String(row[r.whenField] ?? '') === r.equals : true;
  return phaseOk('phases' in r ? r.phases : undefined) && condOk;
}

export const SHUILI_DATA_DATE_LABEL = '数据日期';
/** 数据日期 = 某日所在月份的最后一天（采集说明：每月最后一天；报送口径为月度） */
export function monthEndDate(d: Date = new Date()): string {
  const p = (x: number) => String(x).padStart(2, '0');
  const bj = new Date(d.getTime() + 8 * 3600_000);
  const last = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth() + 1, 0));
  return `${last.getUTCFullYear()}-${p(last.getUTCMonth() + 1)}-${p(last.getUTCDate())}`;
}
