/**
 * 意向按钮的形态（项目机会列表行与详情操作条共用）。
 *
 * 2026-12-09 起确认后 24 小时内可取消：确认了还在窗口里 →「取消参与」，出了窗口 →「已确认参与」。
 * 「可取消」由两样一起定——服务端读的时候判定可取消（未开标、未投递、当时还在 24 小时内），
 * 且取消截止时刻还没到（页面开着跨过截止时刻的，按时刻再判一次）。取消截止时刻读不出来时
 * 不凭「可取消」标记放行：宁可显示不可取消，也不给一个点了会被拒的按钮。
 */
export type IntentButtonState = "confirm" | "cancel" | "confirmed" | "hidden";

export function intentButtonState(
  s: {
    intentApplicable?: boolean;
    confirmed: boolean;
    intentConfirmable?: boolean;
    intentCancellable?: boolean;
    intentCancelDeadline?: string | null;
  },
  nowMs: number,
): IntentButtonState {
  if (!s.intentApplicable) return "hidden";
  if (!s.confirmed) return s.intentConfirmable ? "confirm" : "hidden";
  const deadlineMs = s.intentCancelDeadline ? new Date(s.intentCancelDeadline).getTime() : NaN;
  const withinWindow = Number.isFinite(deadlineMs) && deadlineMs > nowMs;
  return s.intentCancellable && withinWindow ? "cancel" : "confirmed";
}
