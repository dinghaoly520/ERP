/**
 * 唱标弹窗打开那一刻的报价单位。
 *
 * 双信封（dual-v2 / dual-v3）投递的报价以「万元」入库（投标表单口径），旧轨按「元」——与服务端
 * 「唱标金额单位」同一口径（opening-amount-unit.util 的 submissionAmountUnit 认的就是这两条轨道）。
 * 弹窗打开时草稿还没回来，若把单位留空，标签会先按「元」出、等草稿回来再换成「万元」；
 * 这里按投递方式先把单位带出来。草稿回来后仍以接口下发的为准。
 */
const DUAL_TRACK_AMOUNT_UNIT = '万元';

/** 双信封轨道 →「万元」；旧轨 / 没有投递方式 / 不认识的方式 → null（页面按「元」出） */
export function amountUnitOnOpen(envelopeVersion: string | null | undefined): string | null {
  return envelopeVersion === 'dual-v2' || envelopeVersion === 'dual-v3' ? DUAL_TRACK_AMOUNT_UNIT : null;
}
