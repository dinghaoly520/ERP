"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";

/** 国资监管提取表格的可编辑单元格（国资委 / 水利厅两套表格共用，2026-12-01 抽出） */
export type FieldType = "text" | "number" | "date";

/** 通用下拉单元格（支持搜索）：点击展开面板，首行搜索框实时过滤选项；
 *  选项少（≤8）时不显示搜索框。空值红底待补录；当前值不在选项中附加保留。 */
export function SelectCell({
  value, options, onChange, valueTone,
}: { value: string; options: string[]; onChange: (v: string) => void; valueTone?: (v: string) => string }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const anchorRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [rect, setRect] = useState<{ top: number; left: number; width: number } | null>(null);
  const empty = !value;
  const POP_H = 220;
  const keep = value && !options.includes(value) ? [value] : [];
  const filtered = [...keep, ...options].filter((o) => !q.trim() || o.toLowerCase().includes(q.trim().toLowerCase()));
  const showSearch = options.length > 8;

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!popRef.current?.contains(t) && !anchorRef.current?.contains(t)) { setOpen(false); setQ(""); }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); setQ(""); } };
    const away = () => { setOpen(false); setQ(""); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    // 面板内部滚动不关闭（capture 捕获自身滚动曾致"无法滚动查看"）；仅外部滚动关闭
    const onScrollAway = (e: Event) => {
      if (popRef.current?.contains(e.target as Node)) return;
      away();
    };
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
    if (open) searchRef.current?.focus();
  }, [open]);

  const pick = (v: string) => { setOpen(false); setQ(""); onChange(v); };

  return (
    <div
      ref={anchorRef}
      className={`relative flex items-center justify-center rounded-[7px] px-1 py-1 transition-colors ${empty ? "bg-[color-mix(in_oklch,var(--danger)_9%,transparent)]" : open ? "bg-[color-mix(in_oklch,var(--accent)_8%,transparent)]" : "hover:bg-[color-mix(in_oklch,var(--accent)_5%,transparent)]"}`}
    >
      <button
        type="button"
        onClick={() => {
          if (!open) {
            const r = anchorRef.current?.getBoundingClientRect();
            if (r) {
              const flip = r.bottom + POP_H + 8 > window.innerHeight && r.top > POP_H + 16;
              // 面板宽度按最长选项估宽收缩（2026-12-04 用户裁定）：CJK 11px 字号估 12px/字 +
              // 内边距与对勾；带搜索（选项>8）再放宽 64 给搜索框；下限 96、上限 max(触发格宽, 240)
              const longest = Math.max(...options.map((o) => o.length), value.length);
              const est = longest * 12 + 44 + (showSearch ? 64 : 0);
              const width = Math.max(96, Math.min(est, Math.max(r.width, 240)));
              setRect({ top: flip ? r.top - POP_H - 8 : r.bottom + 8, left: r.left, width });
            }
          }
          setOpen((o) => !o);
        }}
        className={`flex w-full items-center justify-between gap-1 text-left text-[11px] font-medium outline-none ${empty ? "font-bold text-[color:var(--danger)]" : valueTone?.(value) || "text-[color:var(--foreground)]"}`}
        aria-label="选择指标值"
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="truncate">{value || "待补录"}</span>
        <ChevronDown size={10} strokeWidth={2} className={`shrink-0 text-[color:var(--muted-foreground)] transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && rect && createPortal(
        <div
          ref={popRef}
          role="listbox"
          style={{ position: "fixed", top: rect.top, left: rect.left, width: rect.width, zIndex: 700, maxHeight: POP_H, overflowY: "auto", borderRadius: 16, padding: "0 6px 6px", background: "linear-gradient(145deg, oklch(1 0 0) 0%, oklch(0.965 0.012 258) 100%)", boxShadow: "6px 6px 18px oklch(0.55 0.03 258 / 0.16), -3px -3px 10px oklch(1 0 0 / 0.9), inset 0 1px 0 oklch(1 0 0 / 0.9)" }}
        >
          {showSearch && (
            <div className="sticky top-0 z-10 mb-1 px-1 pb-1.5 pt-1.5" style={{ background: "linear-gradient(145deg, oklch(1 0 0) 0%, oklch(0.965 0.012 258) 100%)", borderRadius: "16px 16px 0 0", boxShadow: "0 2px 4px -2px oklch(0.55 0.03 258 / 0.18)" }}>
              <div className="relative">
                <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[color:var(--muted-foreground)]" />
                <input
                  ref={searchRef}
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="搜索"
                  className="h-[30px] w-full rounded-[8px] pl-[26px] pr-2 text-[11px] text-[var(--foreground)] outline-none"
                  style={{ background: "var(--surface)", border: "none", boxShadow: "inset 2px 2px 5px oklch(0.55 0.03 258 / 0.12), inset -2px -2px 5px oklch(1 0 0 / 0.85)" }}
                />
              </div>
            </div>
          )}
          {value ? (
            <button type="button" role="option" aria-selected onClick={() => pick(value)} className="mb-0.5 flex w-full items-center justify-between rounded-[10px] px-2.5 py-[7px] text-left text-[11px] font-bold text-[var(--accent)]" style={{ background: "oklch(1 0 0)", boxShadow: "inset 0 1px 0 oklch(1 0 0 / 0.95), 2px 2px 6px oklch(0.55 0.03 258 / 0.16), -1px -1px 2px oklch(1 0 0 / 0.9)" }}>
              <span className="truncate">{value}</span>
              <Check size={11} strokeWidth={2.4} className="shrink-0" />
            </button>
          ) : (
            <div className="px-2 py-1 text-left text-[10px] font-bold text-[color:var(--danger)]">待补录</div>
          )}
          {filtered.filter((o) => o !== value).map((o) => (
            <button key={o} type="button" role="option" aria-selected={false} onClick={() => pick(o)} className="w-full truncate rounded-[8px] px-2 py-1.5 text-left text-[11px] text-[color:var(--foreground)] transition-colors hover:bg-[color-mix(in_oklch,var(--accent)_6%,transparent)]">
              {o}
            </button>
          ))}
          {filtered.length === 0 && <div className="px-2 py-2 text-left text-[10px] text-[color:var(--muted-foreground)]">无匹配项</div>}
        </div>,
        document.body,
      )}
    </div>
  );
}

/** 是/否 下拉单元格（2026-12-04 改版）：与 SelectCell 同一浮动面板（注册页公司下拉同款设计，
 *  取代原生 select）；保留语义色——「是」绿调、「否」琥珀调，空值红底待补录。 */
export function YesNoCell({
  value, onChange,
}: { value: string; onChange: (v: string) => void }) {
  return (
    <SelectCell
      value={value}
      options={["是", "否"]}
      onChange={onChange}
      valueTone={(v) => (v === "是" ? "text-[var(--success)] font-semibold" : v === "否" ? "text-[var(--warning)] font-semibold" : "")}
    />
  );
}

/** 内联可编辑单元格：空值琥珀底「待补录」、改过蓝点标记 */
export function Cell({
  value, type, dirty, onChange,
}: { value: string; type?: FieldType; dirty: boolean; onChange: (v: string) => void }) {
  const empty = value === "" || value === null || value === undefined;
  return (
    <div className={`relative flex items-center justify-center rounded-[7px] px-1.5 py-1 transition-colors ${empty ? "bg-[color-mix(in_oklch,var(--danger)_9%,transparent)]" : "hover:bg-[color-mix(in_oklch,var(--accent)_5%,transparent)]"}`}>
      {dirty && <span className="absolute left-0.5 top-1 h-1.5 w-1.5 rounded-full bg-[var(--accent)]" title="已补录" />}
      <input
        type={type === "number" ? "number" : type === "date" ? "date" : "text"}
        value={value ?? ""}
        placeholder={empty ? "待补录" : ""}
        onChange={(e) => onChange(e.target.value)}
        className={`w-full min-w-0 bg-transparent text-center text-[11px] outline-none placeholder:font-bold placeholder:text-[color-mix(in_oklch,var(--danger)_75%,transparent)] focus:text-[var(--accent)] ${dirty ? "font-semibold text-[var(--accent)]" : "text-[color:var(--foreground)]"}`}
      />
    </div>
  );
}
