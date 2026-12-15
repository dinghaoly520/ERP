"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { collectOptions, optionClick } from "@/lib/neu-select-options";

/**
 * 原生 select 的瓷片化直接替换（2026-11-24 全系统下拉统一裁定，web 同款移植）。
 *
 * 动机：macOS 原生 <select> 弹层与选中项对齐绘制、盖住触发框且无法锚定位置；
 * 且原生灰框与 cgzxui 瓷片语言不一致。
 *
 * API 镜像原生 select：子元素写 <option>，onChange 回传 { target: { value } } 假事件
 * ——既有受控绑定与处理器零改动，迁移只改标签名；className 只承载宽度约束
 * （w-、min-w-、flex-1 类），外观由组件统一（compact=28px 紧凑档）。
 * 单值受控（本门户原生 select 无 multiple/optgroup，2026-11-24 盘点）。
 *
 * 认 <option disabled>（2026-12-15）：禁用项置灰、不可选——点了面板不收起、不回调；
 * 正是当前这一项（占位项被选中时）只收起面板。选项收集与点击响应是 lib/neu-select-options.ts
 * 的纯函数。本文件三个门户（开评标管理端、专家门户、供应商门户）各一份、逐字相同，
 * 由 neu-select.test.ts 守着——改一处须同步其余两份。
 */
export function NeuSelect({
  value,
  onChange,
  children,
  disabled = false,
  compact = false,
  className = "",
  title,
  id,
  "aria-label": ariaLabel,
}: {
  value: string | number | null | undefined;
  onChange?: (e: { target: { value: string } }) => void;
  children: ReactNode;
  disabled?: boolean;
  compact?: boolean;
  className?: string;
  title?: string;
  id?: string;
  "aria-label"?: string;
}) {
  const options = useMemo(() => collectOptions(children), [children]);
  const [open, setOpen] = useState(false);
  const [rect, setRect] = useState<{ top: number; left: number; width: number } | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!popRef.current?.contains(t) && !anchorRef.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    const onScrollAway = (e: Event) => { if (popRef.current?.contains(e.target as Node)) return; setOpen(false); };
    const away = () => setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScrollAway, true);
    window.addEventListener("resize", away);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScrollAway, true);
      window.removeEventListener("resize", away);
    };
  }, [open]);

  const toggle = () => {
    if (disabled) return;
    if (open) { setOpen(false); return; }
    const r = anchorRef.current?.getBoundingClientRect();
    if (!r) return;
    const POP_H = 260;
    const flip = r.bottom + POP_H + 8 > window.innerHeight && r.top > POP_H + 16;
    setRect({ top: flip ? r.top - POP_H - 8 : r.bottom + 8, left: r.left, width: Math.max(r.width, 220) });
    setOpen(true);
  };

  const current = options.find((o) => o.value === (value == null ? "" : String(value)));
  // 没有当前项，或当前这一项是禁用的（占位项被选中）——触发框上的字按占位显示、置灰
  const isPlaceholder = !current || current.disabled;

  return (
    <div ref={anchorRef} className={`relative ${className}`}>
      {/* 触发器：内凹瓷片 + chevron（打开旋转 180°）。外观走 globals.css 的 .neu-select-trigger
          （开合态由 aria-expanded 驱动）——cgzxui 单一 CSS 源，阴影与底色勿写回内联 style */}
      <button
        type="button"
        onClick={toggle}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={title}
        id={id}
        className={`neu-select-trigger flex w-full items-center justify-between gap-1 rounded-[10px] px-2.5 text-left outline-none transition-all focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-1 disabled:cursor-not-allowed disabled:opacity-50 ${compact ? "h-[28px] text-xs" : "h-[38px] text-[13px]"}`}
      >
        <span className={`truncate ${isPlaceholder ? "text-[color:var(--muted-foreground)]" : "text-[color:var(--foreground)]"}`}>{current?.label || ""}</span>
        <ChevronDown size={compact ? 12 : 13} strokeWidth={2} className={`shrink-0 text-[color:var(--muted-foreground)] transition-transform duration-200 ${open ? "rotate-180" : ""}`} />
      </button>
      {open && rect && createPortal(
        <div
          ref={popRef}
          role="listbox"
          className="neu-select-popover"
          style={{ top: rect.top, left: rect.left, width: rect.width }}
        >
          {options.map((o) => {
            const isCurrent = o.value === (value == null ? "" : String(value));
            const onClick = () => {
              const act = optionClick(o, isCurrent);
              if (act.close) setOpen(false);
              if (act.value !== undefined) onChange?.({ target: { value: act.value } });
            };
            return isCurrent ? (
              <button
                key={o.value}
                type="button"
                role="option"
                aria-selected
                aria-disabled={o.disabled || undefined}
                tabIndex={o.disabled ? -1 : 0}
                onClick={onClick}
                className={`neu-select-option mb-0.5 flex w-full items-center justify-between gap-2 rounded-[10px] px-2.5 py-[7px] text-left text-xs font-bold ${o.disabled ? "cursor-not-allowed text-[color:var(--muted-foreground)]" : "text-[var(--accent)]"}`}
              >
                <span className="truncate">{o.label}</span>
                <Check size={12} strokeWidth={2.6} className="shrink-0" />
              </button>
            ) : (
              <button
                key={o.value}
                type="button"
                role="option"
                aria-selected={false}
                aria-disabled={o.disabled || undefined}
                tabIndex={o.disabled ? -1 : 0}
                onClick={onClick}
                className={o.disabled
                  ? "flex w-full cursor-not-allowed items-center justify-between gap-2 rounded-[8px] px-2.5 py-[7px] text-left text-xs text-[color:var(--muted-foreground)]"
                  : "flex w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-[7px] text-left text-xs text-[color:var(--foreground)] transition-colors hover:bg-[color-mix(in_oklch,var(--accent)_6%,transparent)]"}
              >
                <span className="min-w-0 truncate">{o.label}</span>
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </div>
  );
}
