import { ApiError } from "@water-erp/client";

/**
 * 审批口防重复处理（2026-12 评审修复，审计第 6 处）：接口写终态时带条件（仍是待审才改），
 * 两个审批人同刻各点一次只成一次——没抢到的那一个回 400 ALREADY_REVIEWED。
 * 工作台把它当「这条申请已被别人办掉」，不当失败。
 */
export const ALREADY_REVIEWED_CODE = "ALREADY_REVIEWED";
export const ALREADY_REVIEWED_TEXT = "这条申请已被处理，已从待审列表移出。";

/** 是不是接口回的「已处理」；网络层报错与别的业务码都不算 */
export function isAlreadyReviewed(error: unknown): boolean {
  return error instanceof ApiError && error.code === ALREADY_REVIEWED_CODE;
}

/**
 * 批准重置的成功提示里的账号名：优先取回包，旧接口不回这一项时退到列表里这一行的。
 * 回包与这一行都没有时给「未知」——此前直接读回包，提示里显示成 undefined。
 */
export function approvedResetUsername(
  result: { requestedUsername?: string | null },
  row: { requestedUsername?: string | null } | null | undefined,
): string {
  return result.requestedUsername || row?.requestedUsername || "未知";
}
