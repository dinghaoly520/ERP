/**
 * 提交前检查没通过时，检查表下方那条红色提示怎么说。
 *
 * bug#134（2026-11-12 裁定）：要点名没通过的具体必填项——报告人曾把拦截误归因到橙色（不拦截）的
 * 选填「质量承诺」行；有不可修复项（截止已过、资质未通过）时不能说「请完善」，那是失真指令；
 * 橙色行要说明不拦截。
 * 2026-12-02 用户裁定（说明性语句精简）：一句话说完——哪几项没通过；其中有不是重新填写能解决的，
 * 点名是哪一项、为什么；橙色行的说明照旧。
 */

/** 不是重新填写能解决的必填项，以及给供应商看的原因。没列进「能修复」名单的必填项都按不可修复说 */
const NOT_FIXABLE_REASON: Record<string, string> = {
  投标截止: '投标截止时间已过',
  供应商资质: '供应商资质未通过审核',
};

export interface PreflightFailItem {
  label: string;
  /** true = 靠重新填写/重选本页表单即可修复；false = 客观条件不满足（如截标、未过审） */
  fixable: boolean;
}

export interface PreflightFailInput {
  /** 没通过的必填项（检查表里的叫法，按表里的顺序） */
  failedLabels?: readonly string[];
  /** 靠重新填写能解决的必填项；没在名单里的一律算不可修复 */
  fixableLabels?: ReadonlySet<string>;
  /** 2026-12-14：带逐项 fixable 标记的未通过必填项列表（优先于 failedLabels+fixableLabels，避免动态附加项与法定项同名冲突） */
  failedItems?: readonly PreflightFailItem[];
  /** 有没通过的选填项（检查表里的橙色行） */
  hasOptionalFailed: boolean;
}

export function preflightFailTitle({ failedLabels, fixableLabels, failedItems, hasOptionalFailed }: PreflightFailInput): string {
  const items: readonly PreflightFailItem[] = failedItems
    ?? (failedLabels ?? []).map((label) => ({ label, fixable: fixableLabels?.has(label) ?? false }));
  const labels = items.map((i) => i.label);
  const parts = [`以下必填项未通过：${labels.join('、')}`];
  const reasons: string[] = [];
  for (const item of items) {
    if (item.fixable) continue;
    const reason = NOT_FIXABLE_REASON[item.label];
    // 名单外的新必填项没有现成的说法，照实说它是哪一项
    if (reason) reasons.push(reason);
    else parts.push(`「${item.label}」无法通过重新填写解决`);
  }
  if (reasons.length > 0) parts.push(`${reasons.join('、')}，重新填写无法解决`);
  if (hasOptionalFailed) parts.push('橙色行为选填项，不拦截提交');
  return `${parts.join('；')}。`;
}
