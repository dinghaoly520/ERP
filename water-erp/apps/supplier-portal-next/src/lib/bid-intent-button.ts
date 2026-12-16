/**
 * 意向按钮的形态（项目机会列表行与详情操作条共用）。
 *
 * 2026-12-11 起开标前 24 小时前可随时取消（窗口只看开标时间、与确认时刻无关）：
 * 确认了且未到取消截止 →「取消参与」，出了窗口 →「已确认参与」。
 * 「可取消」由两样一起定——服务端读的时候判定可取消（未开标、未投递、距开标超 24 小时），
 * 且取消截止时刻还没到（页面开着跨过截止时刻的，按时刻再判一次）。截止时刻为 null
 * = 未排开标（2026-12-11 裁定可取消）——凭服务端标记放行，闸门必放行，不存在点了会被拒的按钮；
 * 非 ISO 串解析成 NaN 的仍按不可取消处理。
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
  const deadlineMs = s.intentCancelDeadline ? new Date(s.intentCancelDeadline).getTime() : null;
  const withinWindow = deadlineMs === null || deadlineMs > nowMs;
  return s.intentCancellable && withinWindow ? "cancel" : "confirmed";
}
