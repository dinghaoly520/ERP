"use client";

import { useMemo, type ReactNode } from "react";
import { SearchSelect } from "./search-select";
import { collectOptions } from "@/lib/neu-select-options";

/**
 * 原生 select 的瓷片化直接替换（2026-11-24 全系统下拉统一裁定）。
 *
 * 动机：macOS 原生 <select> 弹层与选中项对齐绘制、盖住触发框且无法锚定位置；
 * 且原生灰框与 cgzxui 瓷片语言不一致。全系统下拉统一为自绘形态（弹层恒在框下方、
 * 当前值白瓷片凸起+对勾、>8 项自动带搜索行）。
 *
 * API 镜像原生 select：子元素写 <option>，onChange 回传 { target: { value } } 假事件
 * ——既有受控绑定与处理器（e.target.value / 解析分支）零改动，迁移只改标签名：
 *
 *   <NeuSelect value={v} onChange={(e) => setV(e.target.value)} className="min-w-[120px]" disabled={!ok}>
 *     <option value="">全部</option>
 *     {list.map((x) => <option key={x} value={x}>{x}</option>)}
 *   </NeuSelect>
 *
 * 约定：单值受控（全库原生 select 无 multiple/optgroup/defaultValue，2026-11-24 盘点）；
 * <option> 无 value 时取文本（同原生）；className 只承载宽度约束（w-、min-w- 类），
 * 视觉（高 38px 内凹瓷片）由组件统一——旧 workbench-input/neu-input 外观类迁移时剥除。
 *
 * 认 <option disabled>（2026-12-15 补）：禁用项置灰、不可选，
 * 由 SearchSelect 按收集到的 disabled 呈现。选项收集是 lib/neu-select-options.ts 的纯函数
 * （四个门户各一份、逐字相同），接线由 neu-select.test.ts 守着。
 */
export function NeuSelect({
  value,
  onChange,
  children,
  disabled = false,
  className = "",
  title,
  autoFocus = false,
  placeholder,
  panelMinWidth,
  "aria-label": ariaLabel,
}: {
  value: string | number | null | undefined;
  onChange?: (e: { target: { value: string } }) => void;
  children: ReactNode;
  disabled?: boolean;
  /** 宽度约束等布局类（透传触发器外层）；输入框外观类勿传 */
  className?: string;
  title?: string;
  autoFocus?: boolean;
  /** 空值占位文案（透传 SearchSelect；缺省「选择或搜索…」）——短枚举传「请选择」 */
  placeholder?: string;
  /** 选项弹层最小宽度（px，透传 SearchSelect；缺省 280）。窄触发器场景（如行内紧凑
   *  下拉）弹层随触发器收窄，不再恒 280px 盖过周边内容 */
  panelMinWidth?: number;
  "aria-label"?: string;
}) {
  const options = useMemo(() => collectOptions(children), [children]);
  return (
    <SearchSelect
      options={options}
      value={value == null ? "" : String(value)}
      onPick={(o) => onChange?.({ target: { value: o.value } })}
      disabled={disabled}
      triggerClassName={className}
      title={title}
      ariaLabel={ariaLabel}
      autoFocus={autoFocus}
      placeholder={placeholder}
      panelMinWidth={panelMinWidth}
    />
  );
}
