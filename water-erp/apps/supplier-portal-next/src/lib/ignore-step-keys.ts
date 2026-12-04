/**
 * 数字输入框上按上下键，浏览器会按步长加减取值（`step`）。提交页的报价框步长是 0.0001 万元（＝1 元，
 * 取保存草稿的接口允许的最小单位）——步长只用来对齐小数位，不拿来步进：2026-12-04 用户裁定去掉箭头微调，
 * 步进按钮用样式 `.b-inp-no-spin` 藏掉，上下键在这里拦下。只拦上下键，别的键照常。
 *
 * 入参只要 `key` 和 `preventDefault`：React 的键盘事件和原生的都给得上，用例里传个普通对象就能测。
 */
export function ignoreStepKeys(e: Pick<KeyboardEvent, "key" | "preventDefault">): void {
  if (e.key === "ArrowUp" || e.key === "ArrowDown") e.preventDefault();
}
