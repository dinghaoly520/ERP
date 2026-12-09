/* 专家身份证号（2026-12-08 审计第 4 处）
   录入与 CSV 导入都必须带证号，口令缺省等于证号——证号可空时，口令会落到一个谁都知道的默认值上。
   这里只认格式：15 位数字，或 18 位（末位数字或 X）；不做 18 位校验位（用户裁定）。
   存库、算口令、判对错一律先过这里，别各自写正则。 */

export const EXPERT_ID_NUMBER_RE = /^(\d{15}|\d{17}[\dXx])$/;

export const ID_NUMBER_REQUIRED_MESSAGE = '请填写身份证号';
export const ID_NUMBER_INVALID_MESSAGE = '身份证号格式不正确，应为 15 位数字或 18 位（末位可为 X）';
/** CSV 导入结果行里「这一行没带证号」的写法 */
export const ID_NUMBER_MISSING_CSV_REASON = '缺少身份证号';

/** 去首尾空格；合规回去掉空格的值，否则 null（不是文本也算不合规） */
export function normalizeExpertIdNumber(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  return EXPERT_ID_NUMBER_RE.test(value) ? value : null;
}

/** 没填：缺、null、空串、纯空格 */
export function isExpertIdNumberBlank(raw: string | null | undefined): boolean {
  return raw == null || (typeof raw === 'string' && raw.trim() === '');
}

export type ExpertIdNumberProblemCode = 'ID_NUMBER_REQUIRED' | 'ID_NUMBER_INVALID';

/** 这份证号为什么不能用（没填 / 填了但格式不对）；能用返回 null */
export function expertIdNumberProblem(
  raw: string | null | undefined,
): { code: ExpertIdNumberProblemCode; message: string } | null {
  if (normalizeExpertIdNumber(raw) !== null) return null;
  return isExpertIdNumberBlank(raw)
    ? { code: 'ID_NUMBER_REQUIRED', message: ID_NUMBER_REQUIRED_MESSAGE }
    : { code: 'ID_NUMBER_INVALID', message: ID_NUMBER_INVALID_MESSAGE };
}
