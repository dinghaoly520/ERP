/**
 * 供应商资料变更字段白名单
 *
 * 只允许以下字段通过变更申请修改。
 * 禁止修改 status / userId / id / normalizedName / classificationId 等敏感字段。
 *
 * 聚合字段（bankAccounts / performances）的 newValue 为 JSON 字符串，审批时整体替换子表。
 *
 * 统一社会信用代码（creditCode）2026-11-10 用户裁定放开变更（推翻本文件旧注「敏感不可变，
 * 不提供变更入口」）：提交四闸见 credit-code-change.util.ts（格式/同值/全库查重/登录名占用）；
 * 审批落库三处联动——Supplier.creditCode + Supplier.organizationCode（建档三处冗余同源）
 * + User.username（注册三处强制 username=creditCode，改码必跟），见 approveChange creditCode 分支。
 */

export const SUPPLIER_CHANGE_ALLOWED_FIELDS = [
  // 2026-11-10 放开：统一社会信用代码可变更（四闸+审批联动见上注）
  'creditCode',
  'name',
  'enterpriseType',
  'legalPerson',
  // B2-4（2026-09-30）：法人身份证号随姓名可变更（注册必传字段；姓名可改而证件号
  // 永不可改会导致改名后证件与姓名失配）
  'legalPersonIdCard',
  'registeredAddress',
  'businessScope',
  'tags',
  // 注册 2.0 扩展字段
  'logoUrl',
  'country',
  'region',
  'detailedAddress',
  'registeredCapital',
  'industry',
  'legalPersonPhone',
  'companyEmail',
  'companyWebsite',
  // 2026-09-16 国资监管指标扩展
  'establishedDate',
  'companyProfile',
  // 2026-12-10 注册第 5 步「企业信用」：社保参保人数（Int 列，提交/审批两处校验正整数）
  'socialInsuranceHeadcount',
  // 聚合字段（JSON 整体替换）
  'bankAccounts',
  'performances',
] as const;

export type SupplierChangeAllowedField =
  (typeof SUPPLIER_CHANGE_ALLOWED_FIELDS)[number];

/** 字段中文名（通知摘要用，2026-10-29 文案治理）：此前通知文案直接回退裸英文字段名
 *  （如 legalPerson）， DTO 的 fieldLabel 缺失时黑话直达审批人通知。 */
/** 变更记录字段名的唯一出口（:3005 变更审批列表、供应商「变更记录」页、审批通知都用它）。
 *  2026-12-10 全链路核验：叫法与供应商门户「申请资料变更」里的字段名逐字对齐——此前这里是另一套
 *  简称（所在地区 / 法定代表人电话 / 企业邮箱…），供应商改「所属行政区域」、审批人看到的是「所在地区」。
 *  改这里要与 :3004 profile 页的 CR_FIELD_LABELS 同步（supplier-change-fields.spec 逐字守）。 */
export const SUPPLIER_CHANGE_FIELD_LABELS: Record<SupplierChangeAllowedField, string> = {
  creditCode: '统一社会信用代码',
  name: '企业名称',
  enterpriseType: '企业类型',
  legalPerson: '法定代表人',
  legalPersonIdCard: '法定代表人身份证号',
  registeredAddress: '注册地址',
  businessScope: '主要经营业务范围',
  tags: '业务标签',
  logoUrl: '公司标志',
  country: '国别',
  region: '所属行政区域',
  detailedAddress: '详细地址',
  registeredCapital: '注册资金',
  industry: '所属的国民经济行业',
  legalPersonPhone: '法人联系电话',
  companyEmail: '公司邮箱',
  companyWebsite: '公司官网',
  establishedDate: '企业注册成立日期',
  companyProfile: '企业简介',
  socialInsuranceHeadcount: '社保参保人数',
  bankAccounts: '银行账户',
  performances: '主体业绩',
};

/** 裸英文标识符形态判定（^[A-Za-z][A-Za-z0-9_]*$）：存量/异构客户端曾把原始字段键
 *  （如 legalRepresentative）直接当 fieldLabel 落库直达界面（2026-10-29 异构环境实录），
 *  该形态的 label 视为未翻译，不得透出。 */
function looksLikeBareIdentifier(label: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(label);
}

/** 取字段中文名：服务端词表优先（白名单内字段恒中文）→ 存量中文 label（非裸标识符才可信）
 *  → 通用兜底。写侧落库与读侧归一共用此函数，永不露裸英文字段名。 */
export function supplierChangeFieldLabel(
  fieldName: string,
  fieldLabel?: string,
): string {
  const canonical = SUPPLIER_CHANGE_FIELD_LABELS[fieldName as SupplierChangeAllowedField];
  if (canonical) return canonical;
  if (fieldLabel && !looksLikeBareIdentifier(fieldLabel)) return fieldLabel;
  return '资料信息';
}

export function isSupplierChangeAllowedField(
  fieldName: string,
): fieldName is SupplierChangeAllowedField {
  return (SUPPLIER_CHANGE_ALLOWED_FIELDS as readonly string[]).includes(fieldName);
}

/** 社保参保人数变更值解析（2026-12-10 企业信用步；提交与审批两处共用同一把尺）：
 *  变更记录的 newValue 是字符串、Supplier 列是 Int——正整数字符串转成整数返回，非法返回 null。 */
export function parseHeadcountChangeValue(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^\d+$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}
