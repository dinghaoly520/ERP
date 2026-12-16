import type { ReactNode } from "react";

/**
 * 瓷片下拉的「选项收集」与「点了怎么响应」。
 *
 * 放在 lib 下、不依赖组件文件：四个门户（开评标管理端、专家门户、供应商门户、工作台）各一份、逐字相同。
 * 行为由各门户的 neu-select-options.test.ts 按行为测——组件带着点击才开的弹层，跑不了行为测试。
 * 改一处须同步其余三份：三个门户的 neu-select.test.ts 守着几份逐字相同。
 */

/** 面板里的一项 */
export type NeuSelectOption = {
  value: string;
  label: string;
  /** 这一项不可选（<option disabled>）：面板里置灰、点了不回调 */
  disabled: boolean;
};

/** 点了面板里的一项该怎么响应：收不收起面板、回不回传值 */
export type OptionClick = {
  close: boolean;
  value?: string;
};

/** 从 <option> 子元素收集选项：value 缺省取文本（同原生语义） */
export function collectOptions(children: ReactNode): NeuSelectOption[] {
  const out: NeuSelectOption[] = [];
  const walk = (node: ReactNode) => {
    if (node == null || typeof node === "boolean") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node !== "object") return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const el = node as any;
    if (el.type === "option") {
      const label = textOf(el.props?.children as ReactNode);
      const explicit = el.props?.value;
      // 禁用按「属性在场」算，同原生：写了就是禁用，只有没写或写 false 才不禁用
      const flag = el.props?.disabled;
      out.push({ value: explicit != null ? String(explicit) : label, label, disabled: flag != null && flag !== false });
      return;
    }
    if (el.props?.children != null) walk(el.props.children as ReactNode);
  };
  walk(children);
  return out;
}

/** ReactNode 文本化（字符串/数字/嵌套数组拼接） */
function textOf(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const el = node as any;
  if (el.props?.children != null) return textOf(el.props.children as ReactNode);
  return "";
}

/**
 * 点了面板里的一项。禁用项不可选：不是当前这一项 → 什么都不发生（面板不收起、不回调，同原生）；
 * 正是当前这一项（占位项被选中时）→ 只收起面板。没禁用的项 → 收起面板并回传这一项的值。
 */
export function optionClick(o: { value: string; disabled?: boolean }, isCurrent: boolean): OptionClick {
  if (o.disabled) return isCurrent ? { close: true } : { close: false };
  return { close: true, value: o.value };
}
