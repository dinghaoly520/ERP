import { createHash } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { canonicalJson } from '@water-erp/ukey';
import { BOND_STATUS_OPTIONS } from './bid-bond-status';

/**
 * 唱标字段动态配置（A-113，P2）——BidProject.openingFieldConfig 的解析与形状校验。
 * 形状单一权威定义（前后端共用注释引用，2026-09-08 计划「字段配置形状」）：
 *   { fields: Array<{ key, label, type: 'text'|'number'|'select', options?, required?, prefillFrom? }> }
 * 法定不变量：amount/period/qualityTarget/bondStatus 四法定键不可删、type 不可改（配置只能增列/调序/改标签）；
 * 四法定键的值仍落 BidOpeningRecord 专属列（密封校验/价格链路零改动），动态键落 customFields。
 */

export type OpeningFieldType = 'text' | 'number' | 'select';

/** 法定四键：amount 报价 / period 工期 / qualityTarget 质量承诺 / bondStatus 保证金 */
export type StatutoryOpeningKey = 'amount' | 'period' | 'qualityTarget' | 'bondStatus';

export const STATUTORY_OPENING_KEYS: readonly StatutoryOpeningKey[] = ['amount', 'period', 'qualityTarget', 'bondStatus'];

const STATUTORY_LABEL_BY_KEY: Record<StatutoryOpeningKey, string> = {
  amount: '报价',
  period: '工期',
  qualityTarget: '质量承诺',
  bondStatus: '保证金',
};

const TYPE_LABEL_BY_TYPE: Record<OpeningFieldType, string> = {
  text: '文本',
  number: '数字',
  select: '下拉选择',
};

function fieldDisplayName(f: Partial<OpeningFieldDef> | null | undefined, index: number): string {
  const label = typeof f?.label === 'string' ? f.label.trim() : '';
  if (label) return label.slice(0, 20);
  if (typeof f?.key === 'string' && f.key in STATUTORY_LABEL_BY_KEY) {
    return STATUTORY_LABEL_BY_KEY[f.key as StatutoryOpeningKey];
  }
  return `第 ${index + 1} 项`;
}

export interface OpeningFieldDef {
  /** 唯一键；法定四键不可删、type 固定 */
  key: string;
  /** 列/表单标签（非空，≤20 字） */
  label: string;
  type: OpeningFieldType;
  /** type=select 必填（非空选项集） */
  options?: string[];
  /** 默认 false；法定四字段恒 true */
  required?: boolean;
  /** 复用既有解密封预填（仅法定键——动态键无密封源） */
  prefillFrom?: StatutoryOpeningKey;
}

export interface OpeningFieldConfig {
  fields: OpeningFieldDef[];
}

/** 内置默认四字段（openingFieldConfig=null 时使用——null 配置全量向后兼容） */
export const DEFAULT_OPENING_FIELDS: readonly OpeningFieldDef[] = [
  { key: 'amount', label: '报价', type: 'text', required: true, prefillFrom: 'amount' },
  { key: 'period', label: '工期', type: 'text', required: true, prefillFrom: 'period' },
  { key: 'qualityTarget', label: '质量承诺', type: 'text', required: true, prefillFrom: 'qualityTarget' },
  { key: 'bondStatus', label: '保证金', type: 'select', options: [...BOND_STATUS_OPTIONS], required: true, prefillFrom: 'bondStatus' },
];

/**
 * 项目级配置解析：openingFieldConfig.fields 非空数组 → 用之，否则默认四字段。
 * 写入端（PUT opening-field-config / WorkTemplate apply）已过 assertValidOpeningFieldConfig，
 * 此处不做重复校验——脏数据防御性回退默认，保开标现场可用。
 */
export function resolveOpeningFieldConfig(
  project: { openingFieldConfig?: unknown } | null | undefined,
): OpeningFieldConfig {
  const raw = project?.openingFieldConfig as { fields?: unknown } | null | undefined;
  const fields =
    Array.isArray(raw?.fields) && raw.fields.length > 0 ? (raw.fields as OpeningFieldDef[]) : DEFAULT_OPENING_FIELDS;
  return { fields: [...fields] };
}

/**
 * 配置形状校验（写入端调用——PUT /bid/projects/:id/opening-field-config 与 WorkTemplate apply 复用）。
 * 拒绝：key 空/重复、法定四键缺失或 type 与默认不一致、select 无非空 options、
 * prefillFrom 非法定键、label 空/超 20 字、type 非 text/number/select。
 */
export function assertValidOpeningFieldConfig(fields: OpeningFieldDef[]): void {
  if (!Array.isArray(fields) || fields.length === 0) {
    throw new BadRequestException({ error: '唱标字段配置不能为空', code: 'OPENING_FIELD_CONFIG_INVALID' });
  }
  const seen = new Set<string>();
  const defaultsByKey = new Map(DEFAULT_OPENING_FIELDS.map((f) => [f.key, f]));
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    const name = fieldDisplayName(f, i);
    if (typeof f?.key !== 'string' || !f.key.trim()) {
      throw new BadRequestException({ error: `唱标项「${name}」缺少内部标识，请重新添加后再试`, code: 'OPENING_FIELD_CONFIG_INVALID' });
    }
    if (seen.has(f.key)) {
      throw new BadRequestException({ error: '存在重复的唱标项标识，请刷新后重试', code: 'OPENING_FIELD_CONFIG_INVALID' });
    }
    seen.add(f.key);
    if (typeof f.label !== 'string' || !f.label.trim()) {
      throw new BadRequestException({ error: '唱标项名称不能为空', code: 'OPENING_FIELD_CONFIG_INVALID' });
    }
    if (f.label.length > 20) {
      throw new BadRequestException({ error: `唱标项「${f.label.slice(0, 20)}」的名称不能超过 20 个字`, code: 'OPENING_FIELD_CONFIG_INVALID' });
    }
    if (f.type !== 'text' && f.type !== 'number' && f.type !== 'select') {
      throw new BadRequestException({ error: `唱标项「${name}」的填写方式无效，仅支持文本、数字或下拉选择`, code: 'OPENING_FIELD_CONFIG_INVALID' });
    }
    const statutory = defaultsByKey.get(f.key);
    if (statutory && f.type !== statutory.type) {
      const statutoryName = STATUTORY_LABEL_BY_KEY[statutory.key as StatutoryOpeningKey];
      const typeLabel = TYPE_LABEL_BY_TYPE[statutory.type];
      throw new BadRequestException({
        error: `默认必唱项「${statutoryName}」的填写方式不可修改（固定为${typeLabel}）`,
        code: 'OPENING_FIELD_CONFIG_INVALID',
      });
    }
    if (
      f.type === 'select' &&
      (!Array.isArray(f.options) || f.options.length === 0 || f.options.some((o) => typeof o !== 'string' || !o.trim()))
    ) {
      throw new BadRequestException({ error: `唱标项「${name}」为下拉选择，请至少提供 1 个非空可选项`, code: 'OPENING_FIELD_CONFIG_INVALID' });
    }
    if (f.prefillFrom !== undefined && !STATUTORY_OPENING_KEYS.includes(f.prefillFrom)) {
      throw new BadRequestException({
        error: `唱标项「${name}」的自动提取来源配置无效`,
        code: 'OPENING_FIELD_CONFIG_INVALID',
      });
    }
  }
  for (const key of STATUTORY_OPENING_KEYS) {
    if (!seen.has(key)) {
      throw new BadRequestException({ error: `默认必唱项「${STATUTORY_LABEL_BY_KEY[key]}」不可从配置中删除`, code: 'OPENING_FIELD_CONFIG_INVALID' });
    }
  }
}

/** 供应商填报附加唱标项的单字段最大字符长度 */
export const MAX_CUSTOM_FIELD_VALUE_LEN = 200;

/**
 * 计算项目生效唱标字段配置的 SHA-256 指纹（64 位小写 hex）。
 * 基于 resolveOpeningFieldConfig(project).fields 的规范化 JSON，null / 空配置与显式默认 4 项产出完全一致的指纹。
 */
export function computeOpeningFieldConfigHash(
  project?: { openingFieldConfig?: unknown } | null,
): string {
  const { fields } = resolveOpeningFieldConfig(project);
  return createHash('sha256').update(canonicalJson(fields)).digest('hex');
}

/** 仅返回法定 4 键之外的附加唱标项并保持配置顺序 */
export function getDynamicOpeningFields(
  project?: { openingFieldConfig?: unknown } | null,
): OpeningFieldDef[] {
  const { fields } = resolveOpeningFieldConfig(project);
  return fields.filter((f) => !(STATUTORY_OPENING_KEYS as readonly string[]).includes(f.key));
}

/**
 * 清洗草稿态或提交侧传入的附加唱标项：
 * 仅保留配置内非法定键，要求值为字符串，去首尾空格，超长截断至 MAX_CUSTOM_FIELD_VALUE_LEN，空值剥除。
 */
export function sanitizeDraftCustomFields(
  fields: OpeningFieldDef[],
  input: unknown,
): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const rawObj = input as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const f of fields) {
    if ((STATUTORY_OPENING_KEYS as readonly string[]).includes(f.key)) continue;
    const raw = rawObj[f.key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    out[f.key] = trimmed.length > MAX_CUSTOM_FIELD_VALUE_LEN ? trimmed.slice(0, MAX_CUSTOM_FIELD_VALUE_LEN) : trimmed;
  }
  return out;
}

/**
 * 解密揭示阶段清洗并核验供应商加密承诺中的附加唱标项：
 * 不阻断合法 fieldsCommit 的解密落库，异常项收集到 anomalies 供监督日志留痕（riskFlag='中'）。
 */
export function sanitizeRevealedCustomFields(
  fields: OpeningFieldDef[],
  input: unknown,
): { values: Record<string, string>; anomalies: string[] } {
  const dynamicFields = fields.filter((f) => !(STATUTORY_OPENING_KEYS as readonly string[]).includes(f.key));
  const dynamicKeySet = new Set(dynamicFields.map((f) => f.key));
  const values: Record<string, string> = {};
  const anomalies: string[] = [];

  const rawObj = input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};

  for (const key of Object.keys(rawObj)) {
    if (!dynamicKeySet.has(key)) {
      anomalies.push(`存在未配置的附加唱标项键「${key}」，已忽略`);
    }
  }

  for (const f of dynamicFields) {
    const raw = rawObj[f.key];
    if (raw === undefined || raw === null) {
      if (f.required) anomalies.push(`必填附加项「${f.label}」缺失`);
      continue;
    }
    if (typeof raw !== 'string') {
      anomalies.push(`附加项「${f.label}」值类型无效，已忽略`);
      if (f.required) anomalies.push(`必填附加项「${f.label}」缺失`);
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      if (f.required) anomalies.push(`必填附加项「${f.label}」缺失`);
      continue;
    }
    let val = trimmed;
    if (val.length > MAX_CUSTOM_FIELD_VALUE_LEN) {
      anomalies.push(`附加项「${f.label}」超过 ${MAX_CUSTOM_FIELD_VALUE_LEN} 字，已截断`);
      val = val.slice(0, MAX_CUSTOM_FIELD_VALUE_LEN);
    }
    if (f.type === 'number' && !/^-?\d+(\.\d+)?$/.test(val)) {
      anomalies.push(`附加项「${f.label}」非有效数字`);
    }
    if (f.type === 'select' && !(f.options ?? []).includes(val)) {
      anomalies.push(`附加项「${f.label}」不在可选项内`);
    }
    values[f.key] = val;
  }

  return { values, anomalies };
}
