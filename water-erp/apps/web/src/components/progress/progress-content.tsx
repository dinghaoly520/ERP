"use client";

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion, useReducedMotion } from "framer-motion";
import {
  AlertCircle,
  ArrowUpRight,
  BarChart3,
  Building2,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Filter,
  FolderKanban,
  Gavel,
  LayoutGrid,
  Lightbulb,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  TrendingUp,
  User,
  X,
} from "lucide-react";
import Link from "next/link";
import { type AuthRole } from "@/lib/api/auth";
import { isGroupedCompanyView, CompanySelect, readInitialCompanyId } from "@/components/company/company-select";
import { StatusBadge } from "@/components/workbench";
import { CompanySectionHeader, buildCompanyCounts, useCompanyName } from "@/components/company/company-tag";
import {
  fetchProgressStats,
  fetchProgressAiInsights, fetchProgressInsightCache,
  type ProgressAiInsight,
  type ProgressAiInsights,
  type ProgressStats,
  type ProjectProgress,
} from "@/lib/api/progress";
import {
  PROJECT_WORKFLOW_STAGES_ALL,
  isCompletedEarlyStageWithoutFiles,
  type ProjectWorkflowStageKey,
  getStagesForMethod,
  type ProcurementMethod,
} from "@/lib/types/project-management";
import { userFacingMessage } from '@water-erp/client';

const easeOutQuint: [number, number, number, number] = [0.22, 1, 0.36, 1];
const PAGE_SIZE = 20;

type RiskLevel = "normal" | "warning" | "danger";

type DerivedProject = ProjectProgress & {
  /** 归一化轮次（null→1），当前阶段标签/计数均按此轮 */
  currentRound: number;
  daysSinceUpdate: number;
  completedStages: number;
  totalStages: number;
  progressPercent: number;
  currentStageMeta: StageMeta;
  riskLevel: RiskLevel;
  needsAttention: boolean;
  isHighBudget: boolean;
  isEarlyStage: boolean;
  attentionLabel: string;
  projectStages: { key: string; label: string }[];
};

type StageMeta = {
  label: string;
  color: string;
  softColor: string;
};

// ─── Stage colors in oklch() ────────────────────────────────────────────
const STAGE_META: Record<ProjectWorkflowStageKey, StageMeta> = {
  PROCUREMENT_DEMAND:   { label: "采购需求",   color: "var(--stage-demand)",     softColor: "var(--stage-demand-soft)" },
  INITIATION:           { label: "采购立项",   color: "var(--stage-initiation)",  softColor: "var(--stage-initiation-soft)" },
  TENDER_DOCUMENT:      { label: "采购文件",   color: "var(--stage-tender)",      softColor: "var(--stage-tender-soft)" },
  // 供应商邀请=--stage-supplier（2026-11-30 用户裁定：进度页阶段色与项目管理对齐——
  // 原误指 --stage-announce 与采购公告公示撞色；项目管理全链（详情面板/卡片/时间线）同款）
  SUPPLIER_INVITATION:  { label: "供应商邀请", color: "var(--stage-supplier)",     softColor: "var(--stage-supplier-soft)" },
  PUBLIC_ANNOUNCEMENT:  { label: "采购公告公示", color: "var(--stage-announce)",  softColor: "var(--stage-announce-soft)" },
  EXPERT_SELECTION:     { label: "专家抽取",   color: "var(--stage-expert)",      softColor: "var(--stage-expert-soft)" },
  BID_EVALUATION:       { label: "开标评标",   color: "var(--stage-evaluation)",  softColor: "var(--stage-evaluation-soft)" },
  AWARD_DECISION:       { label: "定标",       color: "var(--stage-award)",       softColor: "var(--stage-award-soft)" },
  CONTRACT:             { label: "合同",       color: "var(--stage-contract)",    softColor: "var(--stage-contract-soft)" },
  // 直接采购专属尾段（09 备案表）：getStagesForMethod('直接采购') 会产出，漏配则兜底渲染原始键
  DIRECT_PURCHASE_FILING: { label: "直接采购备案表", color: "var(--stage-filing)",   softColor: "var(--stage-filing-soft)" },
};

const DEFAULT_STAGE_META: StageMeta = {
  label: "未设置阶段",
  color: "var(--stage-default)",
  softColor: "var(--stage-default-soft)",
};

function getStageMeta(stageKey?: string | null): StageMeta {
  if (!stageKey) return DEFAULT_STAGE_META;
  return STAGE_META[stageKey as ProjectWorkflowStageKey] ?? { ...DEFAULT_STAGE_META, label: stageKey };
}

// ─── 筛选下拉（自绘，2026-11-24 用户裁定）────────────────────────────────────
/** 原生 select 换自绘：macOS 原生弹层与选中项对齐绘制、盖住触发框且无法锚定位置；
 *  触发器=凸起白瓷片（同 CompanySelect 语言，选中非默认值亮品牌蓝示意「筛选生效」），
 *  弹层 portal 到 body 恒在触发框下方展开；外点/Esc/滚动/resize 关闭。
 *  约定：options[0] 为默认值（全部×/默认排序），value 偏离即触发器亮色。 */
function FilterSelect({ value, onChange, options, ariaLabel }: {
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
  ariaLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ top: number; left: number; width: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  const isActive = value !== options[0]?.value;
  const currentLabel = options.find((o) => o.value === value)?.label ?? options[0]?.label ?? "";

  const syncAnchor = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setAnchor({ top: r.bottom + 6, left: r.left, width: Math.max(r.width, 180) });
  };

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!popRef.current?.contains(t) && !btnRef.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    // 滚动即关闭要放过弹层自身（overflow-y-auto，选项多时靠内部滚动下滑；scroll 事件
    // 不冒泡但会路过 window 捕获阶段——不判来源，滚轮一碰弹层就被关掉，2026-12-11）
    const away = (e: Event) => { if (popRef.current?.contains(e.target as Node)) return; setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", away, true);
    window.addEventListener("resize", away);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", away, true);
      window.removeEventListener("resize", away);
    };
  }, [open]);

  const pick = (v: string) => { setOpen(false); onChange(v); };

  return (
    <div className="relative">
      <button
        ref={btnRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => { if (!open) syncAnchor(); setOpen((o) => !o); }}
        className={`inline-flex h-8 max-w-[220px] items-center gap-1.5 rounded-[10px] px-2.5 text-xs transition-all ${
          isActive
            ? "bg-[color-mix(in_oklch,var(--accent)_8%,white)] shadow-[inset_0_1px_0_oklch(1_0_0/0.7),1px_1px_3px_oklch(0.45_0.1_258/0.14),-1px_-1px_2px_oklch(1_0_0/0.9)]"
            : "bg-oklch(1_0_0) shadow-[inset_0_1px_0_oklch(1_0_0/0.9),1.5px_1.5px_3.5px_oklch(0.55_0.03_258/0.12),-1px_-1px_2.5px_oklch(1_0_0/0.85)]"
        } hover:-translate-y-px focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-1`}
      >
        <span className={`truncate ${isActive ? "font-semibold text-[var(--accent)]" : "font-medium text-[color:var(--foreground)]"}`}>{currentLabel}</span>
        <ChevronDown size={12} strokeWidth={2} className={`shrink-0 text-[color:var(--muted-foreground)] transition-transform duration-200 ${open ? "rotate-180" : ""}`} />
      </button>
      {open && anchor && createPortal(
        <div
          ref={popRef}
          role="listbox"
          aria-label={ariaLabel}
          style={{ position: "fixed", top: anchor.top, left: anchor.left, width: anchor.width, background: "linear-gradient(145deg, oklch(1 0 0) 0%, oklch(0.965 0.012 258) 100%)", boxShadow: "6px 6px 18px oklch(0.55 0.03 258 / 0.16), -3px -3px 10px oklch(1 0 0 / 0.9), inset 0 1px 0 oklch(1 0 0 / 0.9)" }}
          className="z-[90] max-h-[300px] overflow-y-auto rounded-[14px] p-1.5"
        >
          {options.map((o, i) => {
            const selected = o.value === value;
            return (
              <button
                key={`${o.value}-${i}`}
                type="button"
                role="option"
                aria-selected={selected}
                onClick={() => pick(o.value)}
                className={`flex w-full items-center justify-between gap-2 rounded-[9px] px-2.5 py-2 text-left text-xs transition-colors ${
                  selected
                    ? "bg-[color-mix(in_oklch,var(--accent)_10%,white)] font-semibold text-[var(--accent)]"
                    : "text-[color:var(--foreground)] hover:bg-[color-mix(in_oklch,var(--accent)_6%,transparent)]"
                }`}
              >
                <span className="min-w-0 flex-1 truncate">{o.label}</span>
                {selected && <Check size={12} strokeWidth={2.4} className="shrink-0 text-[var(--accent)]" />}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </div>
  );
}

// ─── KPI Card (matches dashboard KpiCard pattern) ─────────────────────────
function KpiCard({ label, value, sub, signal, signalLabel, index, reducedMotion }: {
  label: string; value: ReactNode; sub?: string;
  signal?: "success" | "warning" | "danger" | "neutral";
  /** 覆盖徽章文案（neutral 纯统计卡必传：在办/合计/峰值） */
  signalLabel?: string;
  index: number; reducedMotion: boolean;
}) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.05);
  /* 七卡统一三段结构（2026-11-24 用户裁定）：阈值卡=达标/关注/告警动态徽章，
     纯统计卡=中性灰徽章（在办/合计/峰值），徽章位每卡必有不再空洞 */
  const SIGNAL = {
    success: { dot: "bg-[var(--success)]", text: "text-[var(--success)]", label: "达标" },
    warning: { dot: "bg-[var(--warning)]", text: "text-[var(--warning)]", label: "关注" },
    danger: { dot: "bg-[var(--danger)]", text: "text-[var(--danger)]", label: "告警" },
    neutral: { dot: "bg-[var(--muted-foreground)]", text: "text-[var(--muted-foreground)]", label: "统计" },
  } as const;
  const s = signal ? SIGNAL[signal] : null;
  return (
    <motion.div {...{ initial, animate, transition }}>
      <div className="kpi-card flex h-full flex-col gap-1.5 p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)] leading-none">{label}</span>
          {s && (
            <span className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] font-bold bg-[color-mix(in_oklch,var(--muted-foreground)_8%,transparent)] ${s.text}`}>
              <span className={`h-1 w-1 rounded-full shrink-0 ${s.dot}`} />{signalLabel ?? s.label}
            </span>
          )}
        </div>

        <span className="truncate text-[1.55rem] font-black tracking-[-0.04em] leading-none tabular-nums text-[var(--foreground)]">{value}</span>
        <span className="text-[10px] font-medium text-[var(--muted-foreground)] leading-tight">{sub || " "}</span>
      </div>
    </motion.div>
  );
}

function fadeIn(index: number, reducedMotion: boolean, baseDelay = 0.04) {
  if (reducedMotion) return { initial: { opacity: 1, y: 0 }, animate: { opacity: 1, y: 0 }, transition: { duration: 0 } };
  return {
    initial: { opacity: 0, y: 18 },
    animate: { opacity: 1, y: 0 },
    transition: { duration: 0.5, delay: index * baseDelay, ease: easeOutQuint },
  };
}

function formatWan(value: number) { return `${(value / 10000).toFixed(1)} 万`; }
function formatPercent(value: number) { return `${Math.round(value)}%`; }
function getDaysSince(dateString: string) {
  const date = new Date(dateString);
  return Math.max(0, Math.floor((Date.now() - date.getTime()) / 86400000));
}
function getRiskLevel(daysSinceUpdate: number): RiskLevel {
  if (daysSinceUpdate > 14) return "danger";
  if (daysSinceUpdate > 7) return "warning";
  return "normal";
}

// ═══════════════════════════════════════════════════════════════════════════
// PieChart (SVG donut)
// ═══════════════════════════════════════════════════════════════════════════

const PIE_PALETTE = [
  "var(--accent)",
  "var(--success)",
  "var(--gold)",
  "var(--accent-strong)",
  "var(--danger)",
  "var(--muted-foreground)",
  "color-mix(in oklch, var(--success) 60%, var(--accent) 40%)",
  "color-mix(in oklch, var(--accent) 50%, var(--danger) 50%)",
];

function PieChart({ items }: { items: Array<{ name: string; count: number }> }) {
  const total = items.reduce((s, i) => s + i.count, 0);
  const size = 80, cx = 40, cy = 40, outerR = 36, innerR = 22;

  if (total === 0) {
    return (
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="shrink-0">
        <circle cx={cx} cy={cy} r={outerR} fill="none" stroke="oklch(0.9 0.01 258)" strokeWidth={8} />
        <circle cx={cx} cy={cy} r={innerR} fill="none" stroke="oklch(0.95 0.005 258)" strokeWidth={6} />
        <text x={cx} y={cy + 1} textAnchor="middle" dominantBaseline="central" fill="oklch(0.6 0.02 258)" fontSize="9" fontWeight="700">0</text>
      </svg>
    );
  }

  let cumulative = 0;
  const slices = items.slice(0, 6).map((item, idx) => {
    const startAngle = (cumulative / total) * 360;
    cumulative += item.count;
    const endAngle = (cumulative / total) * 360;
    const startRad = ((startAngle - 90) * Math.PI) / 180;
    const endRad = ((endAngle - 90) * Math.PI) / 180;
    const largeArc = endAngle - startAngle > 180 ? 1 : 0;
    const x1o = cx + outerR * Math.cos(startRad), y1o = cy + outerR * Math.sin(startRad);
    const x2o = cx + outerR * Math.cos(endRad), y2o = cy + outerR * Math.sin(endRad);
    const x1i = cx + innerR * Math.cos(endRad), y1i = cy + innerR * Math.sin(endRad);
    const x2i = cx + innerR * Math.cos(startRad), y2i = cy + innerR * Math.sin(startRad);
    const d = `M ${x1o} ${y1o} A ${outerR} ${outerR} 0 ${largeArc} 1 ${x2o} ${y2o} L ${x1i} ${y1i} A ${innerR} ${innerR} 0 ${largeArc} 0 ${x2i} ${y2i} Z`;
    const midRad = (((startAngle + endAngle) / 2 - 90) * Math.PI) / 180;
    const labelR = (outerR + innerR) / 2;
    const percent = Math.round((item.count / total) * 100);
    return { d, color: PIE_PALETTE[idx % PIE_PALETTE.length], label: percent >= 12 ? `${percent}%` : "", labelX: cx + labelR * Math.cos(midRad), labelY: cy + labelR * Math.sin(midRad), item };
  });

  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="shrink-0">
      {slices.map((s, i) => (
        <g key={i}>
          <path d={s.d} fill={s.color} stroke="white" strokeWidth="1.5" />
          {s.label && <text x={s.labelX} y={s.labelY} textAnchor="middle" dominantBaseline="central" fill="white" fontSize="8" fontWeight="600">{s.label}</text>}
        </g>
      ))}
      <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" fill="var(--foreground)" fontSize="13" fontWeight="700">{total}</text>
    </svg>
  );
}

function PieChartBlock({ icon, label, items, accent }: { icon: ReactNode; label: string; items: Array<{ name: string; count: number }>; accent: string }) {
  const topItems = items.slice(0, 6);
  return (
    <div className="rounded-[10px] bg-[oklch(1_0_0_/_0.3)] p-2.5">
      <div className="flex items-center gap-1.5">
        <div className="flex h-[18px] w-[18px] items-center justify-center rounded-[5px]" style={{ backgroundColor: `color-mix(in oklch, ${accent} 8%, transparent)`, color: accent } as React.CSSProperties}>
          {icon}
        </div>
        <span className="text-xs font-semibold text-[color:var(--foreground)]">{label}</span>
        <span className="ml-auto text-xs text-[color:var(--muted-foreground)]">共{items.length}项</span>
      </div>
      <div className="mt-2 flex items-start gap-3">
        <PieChart items={topItems} />
        <div className="mt-0.5 min-w-0 flex-1 space-y-[3px]">
          {topItems.map((item, idx) => (
            <div key={item.name} className="flex items-center gap-1.5">
              <span className="h-2 w-2 shrink-0 rounded-[2px]" style={{ backgroundColor: PIE_PALETTE[idx % PIE_PALETTE.length] }} />
              <span className="min-w-0 flex-1 truncate text-xs text-[color:var(--foreground)]" title={item.name}>{item.name}</span>
              <span className="shrink-0 text-xs font-medium text-[color:var(--muted-foreground)]">{item.count}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ProjectCard — neu-card (cgzxui glass + dual shadow + hover lift)
// ═══════════════════════════════════════════════════════════════════════════

function ProjectCard({ project, index, reducedMotion }: { project: DerivedProject; index: number; reducedMotion: boolean }) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.03);
  // 限当前轮：多轮同 stageKey 各一行，键值 map 不分轮会串行（轮次口径 2026-10-26）
  const round = project.currentRound ?? 1;
  const roundScoped = project.stages.filter((s) => (s.round ?? 1) === round);
  const stageMap = new Map((roundScoped.length > 0 ? roundScoped : project.stages).map((s) => [s.stageKey, s]));

  const riskColor = project.riskLevel === "danger"
    ? "var(--danger)"
    : project.riskLevel === "warning"
      ? "var(--warning)"
      : "var(--success)";

  return (
    <motion.div {...{ initial, animate, transition }}>
      {/* ?projectId= 深链：项目管理页列表就绪后自动打开该项目详情面板（?id= 无人消费） */}
      <Link href={`/projects?projectId=${project.id}`} className="neu-card group block !border-none px-3.5 py-3">
        {/* Header row */}
        <div className="flex items-start justify-between gap-2.5">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-[14px] font-semibold tracking-[-0.03em] text-[color:var(--foreground)] transition-colors duration-200 group-hover:text-[var(--accent)]">
                {project.title}
              </h3>
              <span
                className="meta-tag"
                style={{ borderColor: project.currentStageMeta.color, backgroundColor: project.currentStageMeta.softColor, color: project.currentStageMeta.color } as React.CSSProperties}
              >
                当前阶段 · {round > 1 ? `第 ${round} 轮 · ` : ''}{project.currentStageMeta.label}
              </span>
              <span
                className="meta-tag"
                style={{ borderColor: riskColor, backgroundColor: `color-mix(in oklch, ${riskColor} 10%, transparent)`, color: riskColor } as React.CSSProperties}
              >
                {project.attentionLabel}
              </span>
            </div>
            {/* Metadata */}
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
              <span style={{ color: "var(--accent)" }}>所属项目：{project.projectName}</span>
              <span style={{ color: "var(--success)" }}>经办人：{project.createdBy?.displayName || project.requesterName || "未登记"}</span>
              <span style={{ color: "var(--gold)" }}>立项人：{project.requesterName || "未登记"}</span>
              <span style={{ color: "var(--gold)" }}>立项部门：{project.requesterDepartment || "未设置"}</span>
              <span style={{ color: "var(--accent-strong)" }}>采购方式：{project.procurementMethod || "未设置"}</span>
              <span className="font-medium" style={{ color: "var(--muted-foreground)" }}>项目预算：{project.budgetAmountText?.trim() || formatWan(project.budgetAmount)}</span>
            </div>
          </div>
          <div className="shrink-0 text-right">
            <div className="flex items-center justify-end gap-1 text-xs text-[color:var(--muted-foreground)]">
              <Clock3 size={12} />
              <span>{project.daysSinceUpdate === 0 ? "今日更新" : `${project.daysSinceUpdate} 天未更新`}</span>
            </div>
            <div className="mt-1.5 flex items-center justify-end gap-1 text-xs font-medium text-[var(--accent)]">
              <span>查看详情</span>
              <ArrowUpRight size={13} />
            </div>
          </div>
        </div>

        {/* Stage timeline */}
        <div className="mt-3 -mx-1 overflow-x-auto px-1 pb-0.5">
          <div className="flex w-full">
            {project.projectStages.map((stage, stageIdx) => {
              const ss = stageMap.get(stage.key);
              const sm = getStageMeta(stage.key);
              // 需求/立项完成但未上传任何文件（2026-11-24 用户裁定）：不显绿，按白色（未完成观感）呈现
              const isDone = ss?.status === "COMPLETED" && !isCompletedEarlyStageWithoutFiles(ss);
              const isCur = project.currentStage === stage.key;
              const isLast = stageIdx === project.projectStages.length - 1;
              const state = isDone ? "completed" : isCur ? "current" : "pending";
              const conn = isDone ? "done" : isCur ? "active" : "idle";

              return (
                <div
                  key={stage.key}
                  className="flex flex-1 min-w-0"
                  // 完成态用阶段自身颜色（2026-11-30 用户裁定：不统一绿色）；变量挂在
                  // 包装层，胶囊与右侧连接线（--done 同色）共同继承
                  style={isDone ? ({ "--stage-c": sm.color } as React.CSSProperties) : undefined}
                >
                  <div className={`stage-pill stage-pill--${state} relative`}>
                    {isCur && (
                      <div className="stage-pill__indicator">
                        <div className="stage-pill__indicator-bar" />
                      </div>
                    )}
                    <div className="flex items-center gap-1">
                      {isDone ? (
                        <CheckCircle2 size={11} />
                      ) : (
                        <div
                          className="h-[6px] w-[6px] rounded-full"
                          style={{
                            backgroundColor: isCur ? "var(--accent)" : "transparent",
                            border: isCur ? "none" : "1.5px solid color-mix(in oklch, var(--muted-foreground) 40%, transparent)",
                          }}
                        />
                      )}
                      <span className="truncate">{sm.label}</span>
                    </div>
                  </div>
                  {!isLast && (
                    <div className="stage-connector">
                      <div className={`stage-connector__line stage-connector__line--${conn}`} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="mt-1.5 flex items-center justify-between px-1">
            <span className="text-xs text-[color:var(--muted-foreground)]">
              {round > 1 ? `第 ${round} 轮` : '累计'}已推进 {project.completedStages}/{project.totalStages} 阶段
            </span>
            <span className="text-xs font-semibold" style={{ color: project.currentStageMeta.color }}>
              {formatPercent(project.progressPercent)}
            </span>
          </div>
        </div>
      </Link>
    </motion.div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// AI Insight card — flat row, no neumorphism on text-level elements
// ═══════════════════════════════════════════════════════════════════════════

const INSIGHT_ICONS: Record<string, typeof Lightbulb> = {
  risk: ShieldAlert, bottleneck: BarChart3, budget: TrendingUp, completion: CheckCircle2, rhythm: Clock3,
};
const INSIGHT_COLORS: Record<string, string> = {
  risk: "oklch(0.67 0.14 32)", bottleneck: "oklch(0.78 0.12 84)", budget: "oklch(0.61 0.13 272)", completion: "oklch(0.68 0.11 162)", rhythm: "oklch(0.64 0.14 262)",
};

function AiInsightCard({ insight, onFilter, reducedMotion }: { insight: ProgressAiInsight; onFilter: () => void; reducedMotion: boolean }) {
  const { initial, animate, transition } = fadeIn(0, reducedMotion, 0.02);
  const typeColor = INSIGHT_COLORS[insight.type] ?? INSIGHT_COLORS.rhythm;
  const IconComponent = INSIGHT_ICONS[insight.type] ?? INSIGHT_ICONS.rhythm;
  const urgencyColor = insight.urgency === "high"
    ? "oklch(0.67 0.14 32)"
    : insight.urgency === "medium"
      ? "oklch(0.78 0.12 84)"
      : "oklch(0.68 0.11 162)";

  return (
    <motion.div {...{ initial, animate, transition }} className="insight-row">
      <div className="insight-row__icon" style={{ backgroundColor: `color-mix(in oklch, ${typeColor} 8%, transparent)`, color: typeColor } as React.CSSProperties}>
        <IconComponent size={11} />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-xs leading-[1.55] text-[color:var(--foreground)]">{insight.message}</p>
        <div className="mt-1 flex items-center gap-2">
          <span className="insight-row__dot" style={{ backgroundColor: urgencyColor }} />
          {insight.actionLabel && (
            <button onClick={onFilter} className="text-xs font-medium transition-opacity hover:opacity-80" style={{ color: typeColor }}>
              {insight.actionLabel}
            </button>
          )}
        </div>
      </div>
    </motion.div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ProgressContent — main page
// Layout: KPI hero → (execution + insights) 2-col → project list full-width
// All containers use .wb-panel (cgzxui workbench panel)
// ═══════════════════════════════════════════════════════════════════════════

export function ProgressContent({ currentUserRole }: { currentUserRole?: AuthRole }) {
  const reducedMotion = useReducedMotion() ?? false;
  const [stats, setStats] = useState<ProgressStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [keyword, setKeyword] = useState("");
  const [selectedStage, setSelectedStage] = useState<string | null>(null);
  const [selectedProject, setSelectedProject] = useState<string>("");
  const [selectedRequester, setSelectedRequester] = useState<string>("");
  const [sortBy, setSortBy] = useState<string>("updatedAt");
  const [currentPage, setCurrentPage] = useState(1);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<string | null>(null);
  const [selectedProjectIds, setSelectedProjectIds] = useState<Set<string>>(new Set());
  const [aiInsights, setAiInsights] = useState<ProgressAiInsights | null>(null);
  const [companyId, setCompanyId] = useState("all");
  // admin 公司视图：全部=按公司分组（CompanySectionHeader），单公司=该公司标题
  const selectedCompanyName = useCompanyName(companyId);
  const [aiLoading, setAiLoading] = useState(false);
  // 首检标记（2026-11-11）：缓存 GET 毫秒级返回前不显示「分析暂不可用」——
  // 否则每次进页先闪错误态再翻成内容，观感即「缓存没生效」
  const [aiChecked, setAiChecked] = useState(false);

  const applyInsightFilter = (insight: ProgressAiInsight) => {
    setKeyword(""); setSelectedProject(""); setSelectedRequester("");
    setSelectedStage(insight.relatedStageKey ?? null);
    setSelectedProjectIds(insight.relatedProjectIds.length > 0 ? new Set(insight.relatedProjectIds) : new Set());
    const el = document.getElementById("project-list"); if (el) window.scrollTo({ top: el.offsetTop - 20, behavior: "smooth" });
  };

  const loadData = async (cid?: string) => {
    setLoading(true); setError(null);
    try {
      const data = await fetchProgressStats(undefined, undefined, cid ?? companyId); setStats(data);
      setLastRefreshedAt(new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date()));
    } catch (err) { setError(userFacingMessage(err, "项目进度汇总加载失败")); }
    finally { setLoading(false); }
  };

  // 进度洞察（2026-11-10 用户裁定，同仪表盘综合分析）：服务端缓存即时提取——每公司
  // 视野存最新一份、数据指纹未变不再请求 LLM；单公司/全部 miss 自动生成，多公司
  // miss 只提示手动「开始分析」不自动跑
  const loadAiInsights = useCallback(async (forceRefresh = false) => {
    const multi = companyId.includes(",");
    setAiChecked(false); // 换视野/重查期间回到「检查中」态，旧内容不冒充新视野结果
    if (!forceRefresh) {
      try {
        const c = await fetchProgressInsightCache(companyId);
        if (c.hit && c.result && Array.isArray(c.result.insights)) { setAiInsights(c.result); setAiChecked(true); return; }
      } catch { /* 缓存接口失败：单公司退回自动生成，多公司按手动处理 */ }
      if (multi) { setAiInsights(null); setAiChecked(true); return; }
    }
    setAiLoading(true);
    try {
      const data = await fetchProgressAiInsights(companyId); setAiInsights(data);
    } catch { setAiInsights(null); }
    finally { setAiLoading(false); setAiChecked(true); }
  }, [companyId]);

  useEffect(() => {
    const initial = readInitialCompanyId();
    setCompanyId(initial);
    void loadData(initial);
  }, []);
  useEffect(() => { void loadAiInsights(); }, [loadAiInsights]);

  // ─── Derived data ────────────────────────────────────────────────────────
  const derivedProjects = useMemo<DerivedProject[]>(() => {
    if (!stats) return [];
    const budgets = stats.projects.map((p) => p.budgetAmount || 0).sort((a, b) => a - b);
    const threshold = budgets[Math.max(0, Math.floor(budgets.length * 0.7) - 1)] ?? 0;
    return stats.projects.map((project) => {
      const days = getDaysSince(project.updatedAt);
      // 轮次口径（2026-10-26 流标再采适配）：进度只算当前轮；阶段标签优先取当前轮
      // 阶段行的 stageName（方式变更后新轮阶段名与首轮可能不同，如 招标文件→采购文件）
      const round = project.currentRound ?? 1;
      const roundStages = project.stages.filter((s) => (s.round ?? 1) === round);
      const effStages = roundStages.length > 0 ? roundStages : project.stages;
      const done = effStages.filter((s) => s.status === "COMPLETED").length;
      const total = effStages.length;
      const meta = getStageMeta(project.currentStage);
      const scopedStage = roundStages.find((s) => s.stageKey === project.currentStage);
      const scopedMeta = scopedStage ? { ...meta, label: scopedStage.stageName } : meta;
      const isHigh = (project.budgetAmount || 0) >= threshold && threshold > 0;
      const isEarly = ["PROCUREMENT_DEMAND", "INITIATION", "TENDER_DOCUMENT"].includes(project.currentStage);
      const needsAttn = days > 7 || (isHigh && isEarly);
      return {
        ...project,
        daysSinceUpdate: days,
        completedStages: done,
        totalStages: total,
        progressPercent: total > 0 ? Math.round((done / total) * 100) : 0,
        currentRound: round,
        currentStageMeta: scopedMeta,
        riskLevel: getRiskLevel(days),
        needsAttention: needsAttn,
        isHighBudget: isHigh,
        isEarlyStage: isEarly,
        attentionLabel: days > 14 ? "停滞超 14 天" : days > 7 ? "停滞超 7 天" : isHigh && isEarly ? "高预算待推进" : "正常推进",
        projectStages: getStagesForMethod(project.procurementMethod as ProcurementMethod),
      };
    });
  }, [stats]);

  const totalBudget = useMemo(() => derivedProjects.reduce((s, p) => s + (p.budgetAmount || 0), 0), [derivedProjects]);
  const attnCount = useMemo(() => derivedProjects.filter((p) => p.needsAttention).length, [derivedProjects]);
  const dangerCount = useMemo(() => derivedProjects.filter((p) => p.daysSinceUpdate > 14).length, [derivedProjects]);
  const avgStalled = useMemo(() => derivedProjects.length === 0 ? 0 : Math.round(derivedProjects.reduce((s, p) => s + p.daysSinceUpdate, 0) / derivedProjects.length), [derivedProjects]);
  const avgCompletion = useMemo(() => derivedProjects.length === 0 ? 0 : Math.round(derivedProjects.reduce((s, p) => s + p.progressPercent, 0) / derivedProjects.length), [derivedProjects]);

  const orderedStages = useMemo(() => {
    const m = new Map<string, number>(); for (const p of derivedProjects) m.set(p.currentStage, (m.get(p.currentStage) ?? 0) + 1);
    return PROJECT_WORKFLOW_STAGES_ALL.map((s) => ({ key: s.key, count: m.get(s.key) ?? 0, ...getStageMeta(s.key) }));
  }, [derivedProjects]);
  const dominantStage = useMemo(() => orderedStages.reduce<typeof orderedStages[number] | null>((c, i) => (!c || i.count > c.count ? i : c), null), [orderedStages]);

  // 「全部项目」筛选用 title（列表行同源、非空必填）；projectName=需求项目名可空，
  // 曾作出空白选项且与列表所见对不上（2026-12-11）
  const projectNames = useMemo(() => [...new Set(derivedProjects.map((p) => p.title))].sort(), [derivedProjects]);
  const requesterNames = useMemo(() => [...new Set(derivedProjects.map((p) => p.createdBy?.displayName || p.requesterName).filter(Boolean))].sort() as string[], [derivedProjects]);

  const methodDist = useMemo(() => { const m = new Map<string, number>(); for (const p of derivedProjects) m.set(p.procurementMethod || "未设置", (m.get(p.procurementMethod || "未设置") ?? 0) + 1); return [...m].map(([n, c]) => ({ name: n, count: c })).sort((a, b) => b.count - a.count); }, [derivedProjects]);
  const deptDist = useMemo(() => { const m = new Map<string, number>(); for (const p of derivedProjects) m.set(p.requesterDepartment || "未设置", (m.get(p.requesterDepartment || "未设置") ?? 0) + 1); return [...m].map(([n, c]) => ({ name: n, count: c })).sort((a, b) => b.count - a.count); }, [derivedProjects]);
  const requesterDist = useMemo(() => { const m = new Map<string, number>(); for (const p of derivedProjects) m.set(p.createdBy?.displayName || p.requesterName || "未设置", (m.get(p.createdBy?.displayName || p.requesterName || "未设置") ?? 0) + 1); return [...m].map(([n, c]) => ({ name: n, count: c })).sort((a, b) => b.count - a.count); }, [derivedProjects]);
  const projectDist = useMemo(() => { const m = new Map<string, number>(); for (const p of derivedProjects) m.set(p.projectName || "未设置", (m.get(p.projectName || "未设置") ?? 0) + 1); return [...m].map(([n, c]) => ({ name: n, count: c })).sort((a, b) => b.count - a.count); }, [derivedProjects]);
  const scaleDist = useMemo(() => { let s = 0, m = 0, l = 0, x = 0; for (const p of derivedProjects) { const b = p.budgetAmount || 0; if (b < 100000) s++; else if (b < 500000) m++; else if (b < 1000000) l++; else x++; } return [{ name: "小额（<10万）", count: s }, { name: "中额（10-50万）", count: m }, { name: "大额（50-100万）", count: l }, { name: "特大（>100万）", count: x }].filter((d) => d.count > 0); }, [derivedProjects]);
  const activeStages = useMemo(() => orderedStages.filter((s) => s.count > 0).sort((a, b) => b.count - a.count), [orderedStages]);
  const stageChartData = useMemo(() => activeStages.map((s) => ({ name: s.label, count: s.count })), [activeStages]);

  const activeFilterCount = [selectedStage, selectedProject, selectedRequester, keyword.trim(), selectedProjectIds.size > 0].filter(Boolean).length;
  const clearAll = () => { setKeyword(""); setSelectedStage(null); setSelectedProject(""); setSelectedRequester(""); setSelectedProjectIds(new Set()); };
  useEffect(() => { setCurrentPage(1); }, [keyword, selectedStage, selectedProject, selectedRequester, sortBy, selectedProjectIds]);

  const companyViewAll = currentUserRole === "admin" && isGroupedCompanyView(companyId);
  const filteredProjects = useMemo(() => {
    let list = derivedProjects.filter((p) => {
      if (selectedProjectIds.size > 0 && !selectedProjectIds.has(p.id)) return false;
      if (selectedStage && p.currentStage !== selectedStage) return false;
      if (selectedProject && p.title !== selectedProject) return false;
      if (selectedRequester && (p.createdBy?.displayName || p.requesterName) !== selectedRequester) return false;
      if (!keyword.trim()) return true;
      return [p.title, p.requesterName, p.requesterDepartment, p.createdBy?.displayName].join(" ").toLowerCase().includes(keyword.trim().toLowerCase());
    });
    const sorters: Record<string, (a: DerivedProject, b: DerivedProject) => number> = {
      updatedAt: () => 0, budgetDesc: (a, b) => (b.budgetAmount || 0) - (a.budgetAmount || 0),
      progressAsc: (a, b) => a.progressPercent - b.progressPercent, stalledDesc: (a, b) => b.daysSinceUpdate - a.daysSinceUpdate,
    };
    return sorters[sortBy] ? list.sort(sorters[sortBy]) : list;
  }, [derivedProjects, keyword, selectedProject, selectedRequester, selectedStage, selectedProjectIds, sortBy]);

  // admin 全部公司视图：按公司分组（计数降序、未归属沉底）
  const companyGroups = useMemo(() => {
    if (!companyViewAll) return [];
    return buildCompanyCounts(filteredProjects.map((p) => ({ company: p.companyName }))).map((g) => ({
      ...g,
      items: filteredProjects.filter((p) => ((p.companyName ?? "").trim() || "未归属") === g.name),
    }));
  }, [companyViewAll, filteredProjects]);

  // ════════════════════════════════════════════════════════════
  // Loading / Error
  // ════════════════════════════════════════════════════════════
  if (loading) {
    return (
      <div className="flex h-[60vh] items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-[oklch(0.5_0.16_258_/_0.25)] border-t-[oklch(0.5_0.16_258)]" />
          <span className="text-sm text-[color:var(--muted-foreground)]">正在汇总项目进展...</span>
        </div>
      </div>
    );
  }

  if (error || !stats) {
    return (
      <div className="flex h-[60vh] items-center justify-center">
        <div className="flex flex-col items-center gap-3 text-center">
          <AlertCircle size={32} className="text-[var(--danger)]" />
          <span className="text-sm text-[color:var(--muted-foreground)]">{error || "项目进度汇总加载失败"}</span>
          <button onClick={() => void loadData()} className="neu-btn-soft">刷新</button>
        </div>
      </div>
    );
  }

  // ════════════════════════════════════════════════════════════
  // Main content
  // ════════════════════════════════════════════════════════════
  return (
    <div className="space-y-4 pb-4">
      {/* ── 标题栏 + KPI — page-hero neumorphic 玻璃卡片 ── */}
      <motion.div {...fadeIn(0, reducedMotion, 0.04)} className="page-hero">
        {/* 标题行 */}
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon">
              <BarChart3 size={20} strokeWidth={1.8} />
            </div>
            <div className="min-w-0">
              <div className="page-hero__title">采购进度总览</div>
              <div className="page-hero__sub">跟踪各采购项目的阶段推进情况</div>
            </div>
          </div>

          <div className="page-hero__right">
            {/* 统计状态徽章（2026-11-09 用户裁定：瓷片/数字锚点两版均不适配，
                终版=与「已入库/账户已激活」同款描边小胶囊；居公司选择器左侧） */}
            <StatusBadge tone="blue">进行中 {stats.totalActive}</StatusBadge>
            <StatusBadge tone={attnCount > 0 ? 'orange' : 'green'}>待推进 {attnCount}</StatusBadge>
            <CompanySelect
              value={companyId}
              onChange={(c) => { setCompanyId(c); void loadData(c); }}
              countMode="projectsActive"
            />
          </div>
        </div>

        {/* KPI 行 — 分割线 + 内容合并在同一容器，间距与项目管理统一 */}
        <div style={{ borderTop: "1px solid oklch(0.6 0.04 258 / 0.16)", paddingTop: "1rem" }}>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-7">
          <KpiCard label="进行中项目" value={stats.totalActive} signal="neutral" signalLabel="进行中" sub="不含已归档、已终止的项目" index={1} reducedMotion={reducedMotion} />
          <KpiCard label="平均完成度" value={formatPercent(avgCompletion)} signal={avgCompletion >= 60 ? "success" : avgCompletion >= 40 ? "warning" : "danger"} sub="各项目已完成步骤的平均占比" index={2} reducedMotion={reducedMotion} />
          <KpiCard label="预算总额" value={formatWan(totalBudget)} signal="neutral" signalLabel="合计" sub={`${derivedProjects.length} 个项目预算合计`} index={3} reducedMotion={reducedMotion} />
          <KpiCard label="待推进" value={attnCount} signal={attnCount > 0 ? "warning" : "success"} sub="超过 7 天未更新，或预算偏高且还在前期" index={4} reducedMotion={reducedMotion} />
          <KpiCard label="高风险项目" value={dangerCount} signal={dangerCount > 0 ? "danger" : "success"} sub="超过 14 天没有更新" index={5} reducedMotion={reducedMotion} />
          <KpiCard label="平均停滞" value={`${avgStalled} 天`} signal={avgStalled > 7 ? "danger" : avgStalled > 3 ? "warning" : "success"} sub="各项目距上次更新的平均天数" index={6} reducedMotion={reducedMotion} />
          <KpiCard label="集中阶段" value={<span className="text-[1.15rem] tracking-normal">{dominantStage?.label ?? "暂无"}</span>} signal="neutral" signalLabel="峰值" sub="当前项目数最多的阶段" index={7} reducedMotion={reducedMotion} />
        </div>
        </div>

      </motion.div>

      {/* ── Two-column: execution + insights ── */}
      <div className="grid gap-4 xl:grid-cols-2">
        <motion.div {...fadeIn(2, reducedMotion, 0.03)}>
          <section className="wb-panel h-full">
            <div className="wb-panel-header">
              <h2 className="neu-section-heading">执行态势</h2>
            </div>
            <div className="wb-panel-body">
              <div className="grid grid-cols-2 gap-2">
                <PieChartBlock icon={<User size={12} />} label="经办人" items={requesterDist} accent="oklch(0.64 0.14 262)" />
                <PieChartBlock icon={<Gavel size={12} />} label="采购方式" items={methodDist} accent="oklch(0.68 0.11 162)" />
                <PieChartBlock icon={<Building2 size={12} />} label="立项部门" items={deptDist} accent="oklch(0.78 0.12 84)" />
                <PieChartBlock icon={<LayoutGrid size={12} />} label="归属项目" items={projectDist} accent="oklch(0.61 0.13 272)" />
                <PieChartBlock icon={<BarChart3 size={12} />} label="阶段分布" items={stageChartData} accent="oklch(0.71 0.10 166)" />
                <PieChartBlock icon={<TrendingUp size={12} />} label="项目规模" items={scaleDist} accent="oklch(0.67 0.14 32)" />
              </div>
            </div>
          </section>
        </motion.div>

        <motion.div {...fadeIn(3, reducedMotion, 0.03)}>
          <section className="wb-panel h-full">
            <div className="wb-panel-header">
              <div className="flex items-center gap-2">
                <Sparkles size={15} className="text-[oklch(0.5_0.16_258)]" />
                <h2 className="neu-section-heading">进度洞察</h2>
              </div>
              <div className="flex items-center gap-2">
                {aiLoading && <span className="text-[11px] text-[color:var(--muted-foreground)]">分析中...</span>}
                {!aiLoading && (
                  <button type="button" onClick={() => void loadAiInsights(true)} className="neu-btn-soft !h-7 !px-2.5 !text-[11px]" aria-label={aiInsights ? "重新生成洞察" : "开始生成洞察"}>
                    <RefreshCw size={11} className="mr-1" />{aiInsights ? "重新分析" : "开始分析"}
                  </button>
                )}
              </div>
            </div>
            <div className="wb-panel-body">
              {(aiLoading || !aiChecked) && !aiInsights ? (
                <div className="flex flex-col items-center gap-2 py-8 text-xs text-[color:var(--muted-foreground)]">
                  <div className="h-5 w-5 animate-spin rounded-full border-2 border-[oklch(0.5_0.16_258_/_0.25)] border-t-[oklch(0.5_0.16_258)]" />
                  正在分析项目数据...
                </div>
              ) : companyId.includes(",") && aiChecked && !aiInsights ? (
                <div className="neu-card-static mb-3 !rounded-[12px] !border-none flex items-center gap-2.5 px-3 py-2.5">
                  <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[8px] bg-[oklch(0.5_0.16_258_/_0.08)]"><Building2 size={13} className="text-[oklch(0.5_0.16_258)]" /></div>
                  <div>
                    <p className="text-xs font-semibold text-[color:var(--foreground)]">已选择多家公司</p>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-[color:var(--muted-foreground)]">多公司组合分析不自动加载，点击右上角「开始分析」手动生成。</p>
                  </div>
                </div>
              ) : aiInsights ? (
                <>
                  {aiInsights.overview && (
                    <div className="neu-card-static mb-3 !rounded-[12px] !border-none px-3 py-2.5">
                      <p className="text-xs leading-[1.65] text-[color:var(--foreground)]">{aiInsights.overview}</p>
                    </div>
                  )}
                  <div className="space-y-0.5">
                    {aiInsights.insights.map((insight) => (
                      <AiInsightCard key={insight.id} insight={insight} onFilter={() => applyInsightFilter(insight)} reducedMotion={reducedMotion} />
                    ))}
                  </div>
                  {aiInsights.insights.length === 0 && !aiInsights.overview && (
                    <div className="py-6 text-center text-xs text-[color:var(--muted-foreground)]">暂无分析结果</div>
                  )}
                </>
              ) : (
                <div className="py-6 text-center text-xs text-[color:var(--muted-foreground)]">分析暂不可用</div>
              )}
            </div>
          </section>
        </motion.div>
      </div>

      {/* ── 搜索行（筛选/排序下拉已归一到「项目清单」标题右侧，2026-11-24 用户裁定）── */}
      <motion.div {...fadeIn(4, reducedMotion, 0.03)} className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[color:var(--muted-foreground)] z-10" />
          <input type="text" value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="搜索项目、经办人、部门..." className="neu-input !pl-9" />
          {keyword && (
            <button onClick={() => setKeyword('')} className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md hover:bg-[rgba(96,139,239,0.1)] text-[color:var(--muted-foreground)] z-10">
              <X size={14} />
            </button>
          )}
        </div>
      </motion.div>

      {/* ── Project List ── */}
      <motion.div {...fadeIn(5, reducedMotion, 0.03)} id="project-list">
        <section className="wb-panel">
          <div className="wb-panel-header flex-wrap gap-y-2">
            <div className="flex items-center gap-3">
              <h2 className="neu-section-heading">项目清单</h2>
              <span className="text-xs text-[color:var(--muted-foreground)]">共 {derivedProjects.length} 个项目</span>
              {lastRefreshedAt && <span className="text-xs text-[color:var(--muted-foreground)]">{lastRefreshedAt}</span>}
            </div>
            {/* 筛选/排序下拉群（2026-11-24 用户裁定：置于标题右侧；自绘下拉，
                弹层恒在触发框下方） */}
            <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
              <FilterSelect
                ariaLabel="按阶段筛选"
                value={selectedStage ?? ""}
                onChange={(v) => setSelectedStage(v || null)}
                options={[{ value: "", label: "全部阶段" }, ...PROJECT_WORKFLOW_STAGES_ALL.map((s) => ({ value: s.key, label: s.label }))]}
              />
              <FilterSelect
                ariaLabel="按项目筛选"
                value={selectedProject}
                onChange={setSelectedProject}
                options={[{ value: "", label: "全部项目" }, ...projectNames.map((n) => ({ value: n, label: n }))]}
              />
              <FilterSelect
                ariaLabel="按经办人筛选"
                value={selectedRequester}
                onChange={setSelectedRequester}
                options={[{ value: "", label: "全部经办人" }, ...requesterNames.map((n) => ({ value: n, label: n }))]}
              />
              <FilterSelect
                ariaLabel="排序方式"
                value={sortBy}
                onChange={setSortBy}
                options={[
                  { value: "updatedAt", label: "按更新时间" },
                  { value: "budgetDesc", label: "预算 高→低" },
                  { value: "progressAsc", label: "完成度 低→高" },
                  { value: "stalledDesc", label: "停滞天数 高→低" },
                ]}
              />
              <span className="text-xs text-[color:var(--muted-foreground)]">{filteredProjects.length}/{derivedProjects.length}</span>
              {activeFilterCount > 0 && (
                <button onClick={clearAll} className="neu-btn-soft is-danger"><Filter size={11} /> 清除 {activeFilterCount} 项</button>
              )}
            </div>
          </div>
          <div className="wb-panel-body space-y-3">
            {/* 单公司视图（admin）：该公司主标题 */}
            {!companyViewAll && currentUserRole === "admin" && selectedCompanyName && (
              <CompanySectionHeader name={selectedCompanyName} count={filteredProjects.length} />
            )}

            {/* List / Empty */}
            {filteredProjects.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <FolderKanban size={32} className="mb-2 text-[oklch(0.5_0.16_258_/_0.35)]" />
                <p className="text-sm font-medium text-[color:var(--foreground)]">{derivedProjects.length === 0 ? "当前暂无进行中的项目" : "暂无匹配项目"}</p>
                {activeFilterCount > 0 && <button onClick={clearAll} className="neu-btn-soft mt-3">清除筛选条件</button>}
              </div>
            ) : (
              <>
                {companyViewAll ? (
                  <div className="space-y-4">
                    {companyGroups.map((g) => {
                      const pageItems = g.items.slice(0, currentPage * PAGE_SIZE);
                      if (pageItems.length === 0) return null;
                      return (
                        <section key={g.name}>
                          <CompanySectionHeader name={g.name} count={g.items.length} />
                          <div className="mt-2 space-y-2.5">
                            {pageItems.map((project) => (
                              <ProjectCard key={project.id} project={project} index={0} reducedMotion={reducedMotion} />
                            ))}
                          </div>
                        </section>
                      );
                    })}
                  </div>
                ) : (
                <div className="space-y-2.5">
                  {filteredProjects.slice(0, currentPage * PAGE_SIZE).map((project, idx) => (
                    <ProjectCard key={project.id} project={project} index={idx} reducedMotion={reducedMotion} />
                  ))}
                </div>
                )}
                {filteredProjects.length > currentPage * PAGE_SIZE && (
                  <div className="flex items-center justify-between pt-3">
                    <span className="text-xs text-[color:var(--muted-foreground)]">已显示 {Math.min(currentPage * PAGE_SIZE, filteredProjects.length)} / {filteredProjects.length}</span>
                    <button onClick={() => setCurrentPage((p) => p + 1)} className="neu-btn-soft">加载更多</button>
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      </motion.div>
    </div>
  );
}
