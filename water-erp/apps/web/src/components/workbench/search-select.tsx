"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";
import { optionClick } from "@/lib/neu-select-options";
import { panelRectFor } from "@/lib/search-select-rect";

/**
 * 下拉选择器（cgzxui 通用形态，2026-10-14 定版——自 UnitSearchSelect 泛化）
 *
 * 适用：实体/名单类单值选择（公司、归属项目、专家、目录…）；短静态选项（是/否、
 * 排序、状态 ≤8 项）用 workbench-input 原生 select，勿滥用本组件（见 cgzxui 分型）。
 *
 * 设计语言（与 :3005 注册页公司选择器同源，cgzxui 适配）：
 *  面板 = 145° 白→浅灰渐变瓷片 + 方向性双影（无外框线）+ 竖向视口翻转 + 横向视口钳制
 *  （右缘越界左移收进、宽度按视口封顶，2026-12-17——落位计算在 lib/search-select-rect.ts），portal 挂 body；
 *  搜索区 = sticky 贴顶（外层无顶 padding 防滚动透字）+ 内凹小输入 + hairline 分隔；
 *  搜索行在选项 ≤8 且无 allowCustom 需求时自动省略（短名单免搜索）；
 *  当前值 = 白瓷片凸起 + 品牌蓝粗体 + 对勾（neu-tab v2 激活语义）；选项 hover 品牌蓝淡染；
 *  触发器 = surface 内凹 + chevron（打开旋转 180°），compact 档与表单 28px 输入等高。
 * 交互语义：外点/Esc/滚动离开/resize 关闭；打开即聚焦搜索框。
 * 禁用项（2026-12-15）：选项带 disabled 时置灰、不可选——点了面板不收起、不回调；
 *  正是当前这一项时只收起面板（点击响应是 lib/neu-select-options.ts 的纯函数）。
 * 红色小标（2026-12-29）：选项带 badge 时，触发框（当前项）与面板里两种选项行都在主标后出一枚
 *  wb-status-pill（danger 色，与开标地点输入框旁的「视频监控」徽标同一视觉）；只是标注，不参与过滤。
 */

export interface SearchSelectOption {
  /** 选中值（唯一键） */
  value: string;
  /** 展示主标 */
  label: string;
  /** 右侧次标（如合同号、编号）——不占换行 */
  meta?: string;
  /** 副标行（如分类、说明）——主标下方一行小字 */
  sub?: string;
  /** 这一项不可选：面板里置灰、点了不回调（NeuSelect 从 <option disabled> 收集而来） */
  disabled?: boolean;
  /** 主标后的红色小标（如「视频监控」）：触发框与面板行同显；不参与过滤 */
  badge?: string;
}

/** 选项行 / 触发框上的红色小标——文字级小元素，无凸起阴影（cgzxui skill 条款） */
function OptionBadge({ text }: { text: string }) {
  return (
    <span className="wb-status-pill shrink-0" style={{ "--tone": "var(--danger)" } as CSSProperties}>
      <span className="wb-status-pill-dot" aria-hidden="true" />
      {text}
    </span>
  );
}

export function SearchSelect({
  options,
  value,
  onPick,
  onSearch,
  placeholder = "选择或搜索…",
  searchPlaceholder = "搜索…",
  emptyText = "无匹配项",
  allowCustom = false,
  /** 搜索行显式开关；缺省自动——选项 >8 / allowCustom / 带 onSearch 时显示 */
  searchable,
  /** 紧凑档：触发器 28px（表单行内联，与 workbench-input !h-[28px] 等高）；缺省 38px */
  compact = false,
  triggerClassName = "",
  panelMinWidth = 280,
  disabled = false,
  ariaLabel,
  title,
  autoFocus = false,
}: {
  options: SearchSelectOption[];
  value: string;
  /** 选中回调：回传完整选项（含 meta/sub，供联动填写）与值 */
  onPick: (option: SearchSelectOption) => void;
  /**
   * 查询词变更回调（2026-12-29，服务端搜索用）：每次搜索框里的词变化都回调一次，面板关闭清空查询词时回 ""。
   * 调用方据此另取名单传回 options（防抖 / 空词回全量由调用方定）；本组件对传回的 options 仍做一次客户端过滤
   * （服务端按词命中的项必然也能被客户端过滤命中，不会反向藏起结果）。不传 = 纯客户端过滤，行为不变。
   * 挂载时也会回一次 ""；回调引用变化时同词可能再回一次——调用方用 useCallback 稳定引用或按词去重。
   */
  onSearch?: (query: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  allowCustom?: boolean;
  searchable?: boolean;
  compact?: boolean;
  triggerClassName?: string;
  panelMinWidth?: number;
  disabled?: boolean;
  /** 触发钮无障碍名/悬停提示（原生 select 迁移件透传） */
  ariaLabel?: string;
  title?: string;
  /** 挂载即聚焦触发钮（内联编辑流 autoFocus 语义） */
  autoFocus?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const anchorRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [rect, setRect] = useState<{ top: number; left: number; width: number } | null>(null);

  const showSearch = searchable ?? (!!onSearch || options.length > 8 || allowCustom);
  const text = (q || "").trim().toLowerCase();
  const filtered = options.filter((o) => !text || o.label.toLowerCase().includes(text) || o.value.toLowerCase().includes(text));
  const currentOption = options.find((o) => o.value === value) ?? (value ? { value, label: value } : undefined);
  const currentLabel = currentOption?.label ?? "";
  // 没有当前项，或当前这一项是禁用的（占位项被选中）——触发框上的字按占位显示、置灰
  const isPlaceholder = !currentLabel || !!currentOption?.disabled;

  // 查询词变更通知（带 onSearch 的调用方据此另取名单）：从状态派生、不塞进下面各事件处理器里——
  // 关闭面板的各条路径都会 setQ("")，由此统一回一次 ""（调用方回全量名单），处理器与 effect 依赖都不必带回调
  useEffect(() => { onSearch?.(q); }, [q, onSearch]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!popRef.current?.contains(t) && !anchorRef.current?.contains(t)) { setOpen(false); setQ(""); }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); setQ(""); } };
    const onScrollAway = (e: Event) => { if (popRef.current?.contains(e.target as Node)) return; setOpen(false); setQ(""); };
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
  }, [open]);

  useEffect(() => {
    if (open && showSearch) searchRef.current?.focus();
  }, [open]);

  const pick = (o: SearchSelectOption) => { setOpen(false); setQ(""); onPick(o); };
  const toggle = () => {
    if (disabled) return;
    if (open) { setOpen(false); setQ(""); return; }
    const r = anchorRef.current?.getBoundingClientRect();
    if (!r) return;
    // 落位=竖向翻转 + 横向视口钳制（2026-12-17：右对齐工具行的窄触发器不再把弹层伸出屏幕外）
    setRect(panelRectFor(
      { top: r.top, bottom: r.bottom, left: r.left, width: r.width },
      panelMinWidth,
      { width: window.innerWidth, height: window.innerHeight },
    ));
    setOpen(true);
  };

  return (
    <div ref={anchorRef} className={`relative ${triggerClassName}`}>
      {/* 触发器：surface 内凹瓷片 + chevron（打开旋转 180°） */}
      <button
        type="button"
        onClick={toggle}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={title}
        autoFocus={autoFocus}
        className={`flex w-full items-center justify-between gap-1 rounded-[10px] px-2.5 text-left outline-none transition-all focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-1 disabled:cursor-not-allowed disabled:opacity-50 ${compact ? "h-[28px] text-xs" : "h-[38px] text-[13px]"}`}
        style={open
          ? { background: "oklch(0.985 0.01 252)", boxShadow: "inset 2px 2px 5px oklch(0.55 0.03 258 / 0.1), inset -2px -2px 5px oklch(1 0 0 / 0.9)", border: "none" }
          : { background: "var(--surface)", boxShadow: "inset 2px 2px 5px oklch(0.55 0.03 258 / 0.12), inset -2px -2px 5px oklch(1 0 0 / 0.85)", border: "none" }}
      >
        <span className={`truncate ${isPlaceholder ? "text-[color:var(--muted-foreground)]" : "text-[color:var(--foreground)]"}`}>{currentLabel || placeholder}</span>
        {/* 当前项的红色小标：主标截断、小标不缩；占位态不出 */}
        {!isPlaceholder && currentOption?.badge ? <OptionBadge text={currentOption.badge} /> : null}
        <ChevronDown size={compact ? 12 : 13} strokeWidth={2} className={`shrink-0 text-[color:var(--muted-foreground)] transition-transform duration-200 ${open ? "rotate-180" : ""}`} />
      </button>
      {open && rect && createPortal(
        <div
          ref={popRef}
          role="listbox"
          style={{ position: "fixed", top: rect.top, left: rect.left, width: rect.width, zIndex: 700, maxHeight: 260, overflowY: "auto", borderRadius: 16, padding: "0 6px 6px", background: "linear-gradient(145deg, oklch(1 0 0) 0%, oklch(0.965 0.012 258) 100%)", boxShadow: "6px 6px 18px oklch(0.55 0.03 258 / 0.16), -3px -3px 10px oklch(1 0 0 / 0.9), inset 0 1px 0 oklch(1 0 0 / 0.9)" }}
        >
          {/* 搜索区：sticky 贴顶（外层无顶 padding 防滚动透字）+ 内凹小输入 + hairline 分隔 */}
          {showSearch && (
            <div className="sticky top-0 z-10 mb-1 px-1 pb-1.5 pt-1.5" style={{ background: "linear-gradient(145deg, oklch(1 0 0) 0%, oklch(0.965 0.012 258) 100%)", borderRadius: "16px 16px 0 0", boxShadow: "0 2px 4px -2px oklch(0.55 0.03 258 / 0.18)" }}>
              <div className="relative">
                <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-[color:var(--muted-foreground)]" />
                <input
                  ref={searchRef}
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  onKeyDown={(e) => {
                    // Enter 直接采用自定义值（allowCustom 且无精确匹配时）——
                    // 原只能点小字链接，键入流被打断（用户实录「只能搜索无法新建」）
                    if (e.key === 'Enter' && allowCustom && text && !filtered.some((o) => o.label === q.trim() || o.value === q.trim())) {
                      e.preventDefault();
                      pick({ value: q.trim(), label: q.trim() });
                    }
                  }}
                  placeholder={searchPlaceholder}
                  className="h-[34px] w-full rounded-[10px] pl-[30px] pr-2 text-[12.5px] text-[var(--foreground)] outline-none"
                  style={{ background: "var(--surface)", border: "none", boxShadow: "inset 2px 2px 5px oklch(0.55 0.03 258 / 0.12), inset -2px -2px 5px oklch(1 0 0 / 0.85)" }}
                />
              </div>
              {/* allowCustom：搜索词非名单项 → 新建并选用（整行选项样式 + Enter 可达） */}
              {allowCustom && text && !filtered.some((o) => o.label === q.trim() || o.value === q.trim()) && (
                <button
                  type="button"
                  onClick={() => pick({ value: q.trim(), label: q.trim() })}
                  className="mt-1 flex w-full items-center gap-1.5 rounded-[8px] px-2 py-1.5 text-left text-xs font-bold text-[var(--accent)] transition-colors hover:bg-[color-mix(in_oklch,var(--accent)_8%,transparent)]"
                  style={{ background: 'color-mix(in oklch, var(--accent) 4%, transparent)' }}
                >
                  <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] text-[13px] font-black leading-none"
                    style={{ background: 'color-mix(in oklch, var(--accent) 12%, transparent)' }}>+</span>
                  新建并使用「{q.trim()}」
                </button>
              )}
            </div>
          )}
          {/* 全量按传入顺序渲染（2026-11-10 用户裁定：选中项不再置顶）；当前值在原位
              以白瓷片凸起 + 品牌蓝粗体 + 对勾呈现（neu-tab v2 激活语义） */}
          {filtered.map((o) => {
            const isCurrent = o.value === value;
            const click = () => {
              const act = optionClick(o, isCurrent);
              if (!act.close) return;
              setOpen(false); setQ("");
              if (act.value !== undefined) onPick(o);
            };
            return isCurrent ? (
              <button
                key={o.value}
                type="button"
                role="option"
                aria-selected
                aria-disabled={o.disabled || undefined}
                tabIndex={o.disabled ? -1 : 0}
                onClick={click}
                className={`mb-0.5 flex w-full items-center justify-between gap-2 rounded-[10px] px-2.5 py-[7px] text-left text-xs font-bold ${o.disabled ? "cursor-not-allowed text-[color:var(--muted-foreground)]" : "text-[var(--accent)]"}`}
                style={{ background: "oklch(1 0 0)", boxShadow: "inset 0 1px 0 oklch(1 0 0 / 0.95), 2px 2px 6px oklch(0.55 0.03 258 / 0.16), -1px -1px 2px oklch(1 0 0 / 0.9)" }}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{o.label}</span>
                  {o.badge ? <OptionBadge text={o.badge} /> : null}
                </span>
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
                onClick={click}
                className={o.disabled
                  ? "flex w-full cursor-not-allowed items-center justify-between gap-2 rounded-[8px] px-2.5 py-[7px] text-left text-xs text-[color:var(--muted-foreground)]"
                  : "flex w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-[7px] text-left text-xs text-[color:var(--foreground)] transition-colors hover:bg-[color-mix(in_oklch,var(--accent)_6%,transparent)]"}
              >
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate">{o.label}</span>
                    {o.badge ? <OptionBadge text={o.badge} /> : null}
                  </span>
                  {o.sub && <span className="block truncate text-[10px] font-normal text-[color:var(--muted-foreground)]">{o.sub}</span>}
                </span>
                {o.meta && <span className="shrink-0 text-[10px] text-[color:var(--muted-foreground)]">{o.meta}</span>}
              </button>
            );
          })}
          {filtered.length === 0 && !((allowCustom && text)) && (
            <div className="px-2 py-2 text-center text-[10px] text-[color:var(--muted-foreground)]">{emptyText}</div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
