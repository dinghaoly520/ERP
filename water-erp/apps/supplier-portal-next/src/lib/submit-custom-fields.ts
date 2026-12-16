import { isStatutoryKey, type OpeningFieldDef } from "./opening-fields";

/** 单条附加唱标项最大字符长度（与后端 MAX_CUSTOM_FIELD_VALUE_LEN 对齐） */
export const MAX_CUSTOM_FIELD_VALUE_LEN = 200;

/** 从项目唱标字段配置提取法定 4 键之外的附加唱标项（保持配置顺序） */
export function getDynamicOpeningFields(
  config: { fields?: OpeningFieldDef[] } | null | undefined,
): OpeningFieldDef[] {
  if (!config || !Array.isArray(config.fields)) return [];
  return config.fields.filter((f) => f && typeof f.key === "string" && !isStatutoryKey(f.key));
}

export interface DynamicFieldValidation {
  /** 是否合规（含已填且合法） */
  ok: boolean;
  /** 不合规时是否阻断提交：必填未填、或填了超长/非法数字/非法选项均阻断；选填为空不阻断 */
  blocking: boolean;
  /** 展示在提交前检查表的详情文本 */
  detail: string;
}

/** 校验单个附加唱标项的当前输入值 */
export function validateDynamicField(field: OpeningFieldDef, raw: string | undefined): DynamicFieldValidation {
  const val = typeof raw === "string" ? raw.trim() : "";
  if (!val) {
    if (field.required) return { ok: false, blocking: true, detail: "未填写" };
    return { ok: false, blocking: false, detail: "未填写（选填）" };
  }
  if (val.length > MAX_CUSTOM_FIELD_VALUE_LEN) {
    return { ok: false, blocking: true, detail: `不能超过 ${MAX_CUSTOM_FIELD_VALUE_LEN} 个字` };
  }
  if (field.type === "number" && !/^-?\d+(\.\d+)?$/.test(val)) {
    return { ok: false, blocking: true, detail: "请填写有效数字" };
  }
  if (field.type === "select" && !(field.options ?? []).includes(val)) {
    return { ok: false, blocking: true, detail: "请选择有效可选项" };
  }
  return { ok: true, blocking: false, detail: val };
}

/**
 * 组装随 V3Fields 加密提交的 customFields：
 * - 无附加项 → 返回 undefined（零漂移：不写入 V3Fields.customFields，与历史信封逐字节一致）；
 * - 有附加项 → 始终返回对象（即使全为选填且均留空也返回 {}），以便开标解密后在服务端落非 null 标记触发主持端只读保护。
 */
export function buildSealedCustomFields(
  dynamicFields: readonly OpeningFieldDef[],
  values: Record<string, string> | null | undefined,
): Record<string, string> | undefined {
  if (dynamicFields.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const f of dynamicFields) {
    const raw = values?.[f.key];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    out[f.key] = trimmed.length > MAX_CUSTOM_FIELD_VALUE_LEN
      ? trimmed.slice(0, MAX_CUSTOM_FIELD_VALUE_LEN)
      : trimmed;
  }
  return out;
}

/** 将服务端草稿或旧 localStorage 恢复载荷中的 customFields 安全归一化为 Record<string, string> */
export function normalizeFormCustomFields(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}
