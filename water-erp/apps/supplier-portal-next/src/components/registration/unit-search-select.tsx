"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";
import { SASAC_UNITS } from "@/lib/data/sasac-units";
// 组件自带的 neumorphic 触发器样式（uss-shadow-*）——随组件走（消费方无需再引；
// 2026-10-19：从消费方收口到组件本体，防顶栏浮窗等新消费方漏引）
import "@/styles/pages/register2.css";

/**
 * 集团单位选择器（供应商门户版，2026-09-17）：62 家全级次企业名单 + 首行搜索。
 * 与 :3005 同款交互；面板遵循 sp 注册页 neumorphic 语言（reg-inp 内凹、瓷片凸起、无外框线）。
 *
 * 2026-10-09 泛化为 RegSearchSelect：体制类型/国民经济行业（GB/T 4754 门类分组）复用
 * 同一交互与样式（用户裁定「与归属公司处保持一致」）。UnitSearchSelect 保留为薄包装。
 */
export interface RegSelectOption {
  label: string;
  /** 可选分组头（如 GB/T 4754 门类「E 建筑业」）；同组连续渲染，参与标题但不参与过滤高亮 */
  group?: string;
  /** 可选行尾标记（2026-12-10 资质类型「推荐」）：选项行右侧小签，与分组头二选一 */
  badge?: string;
}

export function UnitSearchSelect({
  value,
  onChange,
  placeholder = "请正确选择归属公司（不可默认选择水发集团），选择有误将影响审批和投标",
}: {
  value: string;
  onChange: (name: string) => void;
  placeholder?: string;
}) {
  return (
    <RegSearchSelect
      value={value}
      onChange={onChange}
      placeholder={placeholder}
      searchPlaceholder="搜索公司…"
      ariaLabel="选择归属公司"
      options={SASAC_UNITS.map((u) => ({ label: u.name }))}
    />
  );
}

/** 选项行尾小签（2026-12-10 资质类型「推荐」）：品牌蓝浅底，右对齐不截断主文案 */
function OptionBadge({ text }: { text: string }) {
  return (
    <span className="shrink-0" style={{ fontSize: 10, fontWeight: 700, lineHeight: 1.5, color: "var(--sp-primary, #064ea2)", background: "color-mix(in oklch, var(--sp-primary, #064ea2) 8%, transparent)", borderRadius: 6, padding: "1px 6px" }}>
      {text}
    </span>
  );
}

export function RegSearchSelect({
  value,
  onChange,
  placeholder = "请选择…",
  searchPlaceholder = "搜索…",
  ariaLabel = "搜索选择",
  options,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  ariaLabel?: string;
  options: RegSelectOption[];
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const anchorRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // anchorTop/anchorLeft：打开时触发器的位置——滚动时对照它判断页面是否真滚了
  const [rect, setRect] = useState<{ top: number; left: number; width: number; flip: boolean; anchorTop: number; anchorLeft: number } | null>(null);

  const text = (q || "").trim().toLowerCase();
  const filtered = options.filter((o) => !text || o.label.toLowerCase().includes(text));

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!popRef.current?.contains(t) && !anchorRef.current?.contains(t)) { setOpen(false); setQ(""); }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); setQ(""); } };
    const onScrollAway = (e: Event) => {
      if (popRef.current?.contains(e.target as Node)) return;
      // 页面真滚动了才关：弹层一打开就自动聚焦搜索框，偶尔会带出一个滚动事件——触发器没动、弹层还对着位，
      // 这时关掉就是「下拉闪一下即没、像点不开」（2026-12-10 实走实录，四次里出现一次）
      const a = anchorRef.current?.getBoundingClientRect();
      if (a && rect && Math.abs(a.top - rect.anchorTop) < 1 && Math.abs(a.left - rect.anchorLeft) < 1) return;
      setOpen(false); setQ("");
    };
    const away = () => { setOpen(false); setQ(""); };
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
  }, [open, rect]);

  useEffect(() => {
    // preventScroll：聚焦搜索框不带动页面滚动（那一次滚动会被上面的滚动监听误判成「滚走了」）
    if (open) searchRef.current?.focus({ preventScroll: true });
  }, [open]);

  const pick = (v: string) => { setOpen(false); setQ(""); onChange(v); };

  /* sp neumorphic 色板（与 reg-inp 同源）：内凹 inset / 瓷片凸起方向性双影 */
  const SHADOW_SUNK = "inset 2px 2px 5px oklch(0.55 0.03 258 / 0.12), inset -2px -2px 5px oklch(1 0 0 / 0.85)";
  const SHADOW_PLATE = "inset 0 1px 0 oklch(1 0 0 / 0.9), 2px 2px 6px oklch(0.55 0.03 258 / 0.16), -1px -1px 2px oklch(1 0 0 / 0.9)";

  return (
    <div ref={anchorRef} className="relative">
      {/* 触发器：与 reg-inp 同规格（52px 内凹），右侧 chevron */}
      <button
        type="button"
        onClick={() => {
          if (!open) {
            const r = anchorRef.current?.getBoundingClientRect();
            if (r) {
              const flip = r.bottom + 256 > window.innerHeight && r.top > 280; // 下方放不下且上方够 → 向上弹
              setRect({ top: flip ? r.top - 256 - 8 : r.bottom + 8, left: r.left, width: Math.max(r.width, 260), flip, anchorTop: r.top, anchorLeft: r.left });
            }
          }
          setOpen((o) => !o);
        }}
        className="uss-shadow-sunk flex w-full items-center justify-between gap-2 text-left"
        style={{ height: 52, borderRadius: 14, padding: "0 16px", background: open ? "oklch(0.985 0.01 252)" : "var(--surface, oklch(0.965 0.012 252))", border: "none", outline: "none", fontSize: 15, cursor: "pointer", transition: "box-shadow .2s" }}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
      >
        <span className="truncate" style={{ color: value ? "var(--reg-ink, #1e293b)" : "oklch(0.62 0.03 258)" }}>{value || placeholder}</span>
        <ChevronDown size={15} strokeWidth={2} className="shrink-0 transition-transform duration-200" style={{ color: "oklch(0.62 0.03 258)", transform: open ? "rotate(180deg)" : undefined }} />
      </button>
      {open && rect && createPortal(
        // 2600：弹层 portal 到 body，与 NeuSelect 弹层同契约（.neu-select-popover）——
        // 本组件进了 z-2000 级 add-panel 弹窗（企业资料·添加资质，2026-12-10），
        // 原 700 会被遮罩压住点不开（2026-12-08 NeuSelect 同病实录）
        <div
          ref={popRef}
          role="listbox"
          style={{ position: "fixed", top: rect.top, left: rect.left, width: rect.width, zIndex: 2600, maxHeight: 248, overflowY: "auto", borderRadius: 16, padding: "0 6px 6px", background: "linear-gradient(145deg, #ffffff 0%, #f1f4f9 100%)" }}
          className="uss-shadow-pop"
        >
          {/* 搜索行：内凹小输入 + 图标 */}
          <div className="uss-shadow-sticky" style={{ position: "sticky", top: 0, zIndex: 1, background: "linear-gradient(145deg, #ffffff 0%, #f1f4f9 100%)", borderRadius: "16px 16px 0 0", padding: "4px 4px 6px" }}>
            <div style={{ position: "relative" }}>
              <Search size={13} style={{ position: "absolute", left: 12, top: "50%", transform: "translateY(-50%)", color: "oklch(0.62 0.03 258)" }} />
              <input
                ref={searchRef}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={searchPlaceholder}
                style={{ width: "100%", height: 34, border: "none", outline: "none", borderRadius: 10, paddingLeft: 30, paddingRight: 10, fontSize: 12.5, color: "var(--reg-ink, #1e293b)", background: "var(--surface, oklch(0.965 0.012 252))" }}
                className="uss-shadow-sunk"
              />
            </div>
          </div>
          {/* 当前值：白瓷片凸起 + 品牌蓝（全站激活语义）；带 badge 的选项保留行尾标记 */}
          {value && filtered.some((o) => o.label === value) ? (() => {
            const current = options.find((o) => o.label === value);
            return (
              <button type="button" role="option" aria-selected onClick={() => pick(value)}
                className="uss-shadow-plate flex w-full items-center justify-between gap-2"
                style={{ borderRadius: 10, padding: "7px 10px", marginBottom: 3, background: "#ffffff", color: "var(--sp-primary, #064ea2)", fontSize: 12.5, fontWeight: 700, textAlign: "left", cursor: "pointer" }}>
                <span className="truncate">{value}</span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {current?.badge && <OptionBadge text={current.badge} />}
                  <Check size={12} strokeWidth={2.6} />
                </span>
              </button>
            );
          })() : null}
          {/* 其余选项：平伏，hover 抬起；带分组头的先渲染门类标签（不可点）；badge 渲染在行尾右侧 */}
          {filtered.filter((o) => o.label !== value).map((o, i, arr) => (
            <Fragment key={o.label}>
              {o.group && o.group !== arr[i - 1]?.group && (
                <div style={{ padding: "6px 10px 2px", fontSize: 10, fontWeight: 700, letterSpacing: "0.04em", color: "oklch(0.58 0.03 258)" }}>
                  {o.group}
                </div>
              )}
              <button type="button" role="option" aria-selected={false} onClick={() => pick(o.label)}
                className="unit-opt flex w-full items-center justify-between gap-2"
                style={{ borderRadius: 10, padding: "7px 10px", fontSize: 12.5, color: "var(--reg-ink, #1e293b)", textAlign: "left", cursor: "pointer", background: "transparent", border: "none", outline: "none", transition: "background .15s" }}>
                <span className="truncate">{o.label}</span>
                {o.badge && <OptionBadge text={o.badge} />}
              </button>
            </Fragment>
          ))}
          {filtered.length === 0 && <div style={{ padding: "10px 0", textAlign: "center", fontSize: 11, color: "oklch(0.62 0.03 258)" }}>无匹配选项</div>}
          <style>{`.unit-opt:hover { background: rgba(6, 78, 162, 0.06); }`}</style>
        </div>,
        document.body,
      )}
    </div>
  );
}
