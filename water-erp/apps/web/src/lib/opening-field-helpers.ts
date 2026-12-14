import { BOND_STATUS_OPTIONS } from '@water-erp/shared';
import type { OpeningFieldDef, OpeningFieldType, StatutoryOpeningKey } from './api/bid';

/**
 * 唱标字段配置纯逻辑模块（:3005 主卡片与模板库弹窗共用）。
 * 保持与后端 `opening-field-config.util.ts` 相同的存储形状，同时在前端彻底隐藏内部键、
 * 承载待提交选项草稿、提供常用预设与纯中文校验。
 */

export type EditableOpeningField = OpeningFieldDef & {
  /** 下拉选择项输入框中尚未按回车的草稿文本（保存/存为模板时统一自动合入） */
  pendingOption?: string;
};

export interface OpeningFieldPreset {
  label: string;
  preferredKey: string;
  type: OpeningFieldType;
  options?: readonly string[];
  required: boolean;
}

const STATUTORY_KEYS_ORDER: readonly StatutoryOpeningKey[] = [
  'amount',
  'period',
  'qualityTarget',
  'bondStatus',
];

export const STATUTORY_DEFAULT_LABELS: Record<StatutoryOpeningKey, string> = {
  amount: '报价',
  period: '工期',
  qualityTarget: '质量承诺',
  bondStatus: '保证金',
};

const BUILTIN_STATUTORY_FIELDS: readonly OpeningFieldDef[] = [
  { key: 'amount', label: '报价', type: 'text', required: true, prefillFrom: 'amount' },
  { key: 'period', label: '工期', type: 'text', required: true, prefillFrom: 'period' },
  { key: 'qualityTarget', label: '质量承诺', type: 'text', required: true, prefillFrom: 'qualityTarget' },
  {
    key: 'bondStatus',
    label: '保证金',
    type: 'select',
    options: [...BOND_STATUS_OPTIONS],
    required: true,
    prefillFrom: 'bondStatus',
  },
];

/** 常用唱标项快捷预设（spec §4.2） */
export const OPENING_FIELD_PRESETS: readonly OpeningFieldPreset[] = [
  { label: '项目经理', preferredKey: 'projectManager', type: 'text', required: false },
  { label: '质保期', preferredKey: 'warrantyPeriod', type: 'text', required: false },
  {
    label: '付款方式',
    preferredKey: 'paymentTerms',
    type: 'select',
    options: ['一次性付清', '按进度付款', '验收后付款'],
    required: false,
  },
  {
    label: '是否含税',
    preferredKey: 'taxIncluded',
    type: 'select',
    options: ['含税', '不含税'],
    required: false,
  },
  { label: '偏离说明', preferredKey: 'responseDeviation', type: 'text', required: false },
];

export function isStatutoryKey(key: string): key is StatutoryOpeningKey {
  return (STATUTORY_KEYS_ORDER as readonly string[]).includes(key);
}

function randomShortToken(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid.replace(/-/g, '').slice(0, 8).toLowerCase();
  return `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`.slice(0, 8).toLowerCase();
}

/** 自动生成稳定的自定义字段内部键（对用户不可见）；若预设键已被占用则自动退化避撞 */
export function generateCustomFieldKey(existingKeys: Iterable<string>, preferredKey?: string): string {
  const used = new Set(existingKeys);
  if (preferredKey && !used.has(preferredKey)) return preferredKey;
  for (let attempt = 0; attempt < 64; attempt++) {
    const candidate = `custom_${randomShortToken()}`;
    if (!used.has(candidate)) return candidate;
  }
  return `custom_${Date.now().toString(36).slice(-8)}`;
}

/** 按中英文逗号拆分选项输入并清理空白 */
export function splitOptionTokens(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 向已有下拉选项中追加新选项（支持逗号拆分、去空白、保序去重） */
export function appendOptionTokens(
  existing: readonly string[] | undefined,
  raw: string,
): { options: string[]; added: number; duplicates: string[] } {
  const base: string[] = [];
  const seen = new Set<string>();
  for (const item of existing ?? []) {
    const cleaned = typeof item === 'string' ? item.trim() : '';
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    base.push(cleaned);
  }
  const duplicates: string[] = [];
  let added = 0;
  for (const token of splitOptionTokens(raw)) {
    if (seen.has(token)) {
      if (!duplicates.includes(token)) duplicates.push(token);
      continue;
    }
    seen.add(token);
    base.push(token);
    added++;
  }
  return { options: base, added, duplicates };
}

function normalizeCustomField(f: OpeningFieldDef): OpeningFieldDef {
  const base: OpeningFieldDef = {
    key: f.key,
    label: typeof f.label === 'string' ? f.label.trim() : '',
    type: f.type === 'number' || f.type === 'select' ? f.type : 'text',
    required: !!f.required,
  };
  if (base.type === 'select') {
    base.options = appendOptionTokens(f.options, '').options;
  }
  return base;
}

/**
 * 归一化为编辑器/提交标准序列：固定法定 4 项在前（保留自定义显示名，锁定类型/选项/预填源）
 * + 自定义项按原相对顺序在后（保留原 key）。null/空数组等价于内置默认 4 项。
 */
export function normalizeOpeningFields(fields?: readonly OpeningFieldDef[] | null): OpeningFieldDef[] {
  const raw = Array.isArray(fields) && fields.length > 0 ? fields : [];
  const byKey = new Map<string, OpeningFieldDef>();
  const custom: OpeningFieldDef[] = [];
  for (const f of raw) {
    if (!f || typeof f.key !== 'string') continue;
    if (isStatutoryKey(f.key)) {
      if (!byKey.has(f.key)) byKey.set(f.key, f);
    } else {
      custom.push(normalizeCustomField(f));
    }
  }
  const statutory = BUILTIN_STATUTORY_FIELDS.map((def) => {
    const existing = byKey.get(def.key);
    const customLabel = typeof existing?.label === 'string' ? existing.label.trim() : '';
    return {
      ...def,
      label: customLabel || def.label,
      ...(def.options ? { options: [...def.options] } : {}),
    };
  });
  return [...statutory, ...custom];
}

/** 归一化内容指纹——用于脏检查与防轮询清草稿的同步依赖（null 与默认 4 项同指纹） */
export function openingFieldsSignature(fields?: readonly OpeningFieldDef[] | null): string {
  return JSON.stringify(normalizeOpeningFields(fields));
}

export function toEditableOpeningFields(fields?: readonly OpeningFieldDef[] | null): EditableOpeningField[] {
  return normalizeOpeningFields(fields).map((f) => ({
    ...f,
    ...(f.options ? { options: [...f.options] } : {}),
  }));
}

/**
 * 草稿转提交态（保存配置 / 存为模板 / 保存模板编辑三处统一出口）：
 * 1. 自动把各下拉项未回车的 pendingOption 拆分去重合入 options；
 * 2. 剥离 pendingOption 与非 select 项的 options；
 * 3. 对所有 label 做 trim，法定四项按固定顺序在前、自定义项保原顺序与原 key 在后。
 * 注意：故意保留用户删空后的空 label，交由 validateOpeningFields 给出明确中文提示。
 */
export function materializeOpeningFields(draft: readonly EditableOpeningField[]): OpeningFieldDef[] {
  const byStatutory = new Map<StatutoryOpeningKey, EditableOpeningField>();
  const custom: OpeningFieldDef[] = [];
  for (const f of draft) {
    if (isStatutoryKey(f.key)) {
      byStatutory.set(f.key, f);
    } else {
      const next: OpeningFieldDef = {
        key: f.key,
        label: f.label.trim(),
        type: f.type,
        required: !!f.required,
      };
      if (f.type === 'select') {
        next.options = appendOptionTokens(f.options, f.pendingOption ?? '').options;
      }
      custom.push(next);
    }
  }
  const statutory = BUILTIN_STATUTORY_FIELDS.map((def) => {
    const cur = byStatutory.get(def.key as StatutoryOpeningKey);
    return {
      ...def,
      label: cur ? cur.label.trim() : def.label,
      ...(def.options ? { options: [...def.options] } : {}),
    };
  });
  return [...statutory, ...custom];
}

export function hasCustomizedStatutoryLabels(fields: readonly OpeningFieldDef[]): boolean {
  for (const key of STATUTORY_KEYS_ORDER) {
    const found = fields.find((f) => f.key === key);
    if (found && found.label.trim() !== STATUTORY_DEFAULT_LABELS[key]) return true;
  }
  return false;
}

export function isDefaultOpeningConfig(fields: readonly OpeningFieldDef[]): boolean {
  if (fields.some((f) => !isStatutoryKey(f.key))) return false;
  return !hasCustomizedStatutoryLabels(fields);
}

/** 按预设向自定义列表末尾追加一条预填唱标项（自动避撞生成内部键） */
export function addPresetField(
  draft: readonly EditableOpeningField[],
  preset: OpeningFieldPreset,
): EditableOpeningField[] {
  const key = generateCustomFieldKey(
    draft.map((f) => f.key),
    preset.preferredKey,
  );
  const nextField: EditableOpeningField = {
    key,
    label: preset.label,
    type: preset.type,
    required: preset.required,
    ...(preset.type === 'select' ? { options: [...(preset.options ?? [])] } : {}),
  };
  return [...draft, nextField];
}

/** 向自定义列表末尾追加一条空白唱标项（自动生成内部键） */
export function addBlankCustomField(draft: readonly EditableOpeningField[]): EditableOpeningField[] {
  const key = generateCustomFieldKey(draft.map((f) => f.key));
  return [...draft, { key, label: '', type: 'text', required: false }];
}

/** 切换自定义唱标项填写方式：保留草稿中的 options/pendingOption（非 select 提交出口由 materializeOpeningFields 统一剥离） */
export function changeCustomFieldType(
  field: EditableOpeningField,
  nextType: OpeningFieldType,
): EditableOpeningField {
  if (nextType === 'select') {
    return {
      ...field,
      type: 'select',
      options: field.options ?? [],
      pendingOption: field.pendingOption ?? '',
    };
  }
  return { ...field, type: nextType };
}

/** 前端纯中文校验（主卡片与模板编辑器共用；不出现任何英文技术词汇） */
export function validateOpeningFields(fields: readonly OpeningFieldDef[]): string | null {
  if (fields.length === 0) return '唱标字段配置不能为空';
  const seenKeys = new Set<string>();
  const seenLabels = new Set<string>();
  let customIndex = 0;

  for (const f of fields) {
    if (!f.key.trim()) return '存在缺少内部标识的唱标项，请重新添加后再试';
    if (seenKeys.has(f.key)) return '存在重复的唱标项标识，请刷新后重试';
    seenKeys.add(f.key);

    const statutoryKey = isStatutoryKey(f.key) ? f.key : null;
    if (!statutoryKey) customIndex++;
    const label = f.label.trim();

    if (!label) {
      if (statutoryKey) {
        return `默认必唱项「${STATUTORY_DEFAULT_LABELS[statutoryKey]}」的显示名称不能为空`;
      }
      return `第 ${customIndex} 个附加唱标项的名称不能为空`;
    }
    if (label.length > 20) {
      return `唱标项「${label.slice(0, 20)}」的名称不能超过 20 个字`;
    }
    if (seenLabels.has(label)) {
      return `唱标项名称「${label}」重复，请修改后再保存`;
    }
    seenLabels.add(label);

    if (f.type === 'select') {
      const validOptions = (f.options ?? []).filter((o) => typeof o === 'string' && o.trim().length > 0);
      if (validOptions.length === 0) {
        return `唱标项「${label}」为下拉选择，请至少添加 1 个可选项`;
      }
    }
  }

  for (const k of STATUTORY_KEYS_ORDER) {
    if (!seenKeys.has(k)) {
      return `默认必唱项「${STATUTORY_DEFAULT_LABELS[k]}」不可从配置中删除`;
    }
  }
  return null;
}

/** 模板库卡片摘要（可视化展示模板包含的唱标项） */
export function summarizeTemplateFields(fields?: readonly OpeningFieldDef[] | null): {
  hasFields: boolean;
  customLabels: string[];
  statutoryCustomized: boolean;
  totalCount: number;
} {
  if (!Array.isArray(fields) || fields.length === 0) {
    return { hasFields: false, customLabels: [], statutoryCustomized: false, totalCount: 0 };
  }
  const normalized = normalizeOpeningFields(fields);
  const customLabels = normalized
    .filter((f) => !isStatutoryKey(f.key))
    .map((f) => f.label.trim())
    .filter(Boolean);
  return {
    hasFields: true,
    customLabels,
    statutoryCustomized: hasCustomizedStatutoryLabels(normalized),
    totalCount: normalized.length,
  };
}
