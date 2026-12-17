"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion, useReducedMotion } from "framer-motion";
import {
  AlertCircle, ArrowDown, ArrowRight, ArrowUp,
  BarChart3, Building2, CalendarRange, ChevronRight, Clock, Eye,
  FileDown, FolderKanban, Layers, Lightbulb, PieChart,
  RefreshCw, Sparkles, Target, TrendingUp,
} from "lucide-react";
import { PMI_STAGE_LABEL } from "@water-erp/shared";
import { type AuthRole } from "@/lib/api/auth";
import { fetchDashboardData, type DashboardData } from "@/lib/api/dashboard";
import { trendLabelStep, isTrendLabelShown, isMonthBoundary } from "@/components/home/trend-axis";
import { ReportMaterialModal } from "@/components/home/report-material-modal";
import { CompanySelect, readInitialCompanyId } from "@/components/company/company-select";
import {
  fetchDashboardAnalysis, fetchDashboardAnalysisCache,
  type DashboardAnalysisPayload, type DashboardAnalysisResult,
} from "@/lib/api/ai";
import { Modal, StatusBadge } from "@/components/workbench";
import { userFacingMessage } from '@water-erp/client';

/** 结果构成状态→色（评审 F6：原四面板各复制一份，改名曾需四处同步） */
const statusColor = (s: string) =>
  s === "已成交" ? "text-[var(--success)]" : s === "待处理" ? "text-[var(--warning)]" : "text-[var(--danger)]";


const easeOutQuint: [number, number, number, number] = [0.22, 1, 0.36, 1];

export type SupplierDetail = {
  id: string; name: string; participatedCount: number; winCount: number;
  awardAmount: number; awardAmountLabel: string; hitRate: number;
  topMethod: string; topDepartment: string; tags: string[];
  recentProcurements: { project: string; date: string; method: string; department: string; budgetLabel: string; result: string }[];
  winProjects: { project: string; date: string; method: string; department: string; awardAmountLabel: string }[];
};

function fadeIn(index: number, reducedMotion: boolean, baseDelay = 0.04) {
  if (reducedMotion) return { initial: { opacity: 1, y: 0 }, animate: { opacity: 1, y: 0 }, transition: { duration: 0 } };
  return { initial: { opacity: 0, y: 18, scale: 0.98, filter: "blur(6px)" }, animate: { opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }, transition: { duration: 0.5, delay: index * baseDelay, ease: easeOutQuint } };
}

export function KpiCard({ label, value, sub, signal, trend, trendLabel, index, reducedMotion, showDivider }: {
  label: string; value: string; sub?: string; signal?: "normal" | "warning" | "danger" | "success";
  trend?: "up" | "down" | "flat"; trendLabel?: string; index: number; reducedMotion: boolean; showDivider?: "right";
}) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.05);
  const sc = signal === "success" || signal === "normal" ? "bg-[var(--success)]" : signal === "warning" ? "bg-[var(--warning)]" : "bg-[var(--danger)]";
  const st = signal === "success" || signal === "normal" ? "text-[var(--success)]" : signal === "warning" ? "text-[var(--warning)]" : "text-[var(--danger)]";
  const sl = signal === "normal" ? "正常" : signal === "warning" ? "预警" : signal === "danger" ? "告警" : "达标";

  return (
    <motion.div {...{ initial, animate, transition }} className="relative">
      <div className="kpi-card group flex flex-col gap-1.5 p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">{label}</span>
          {signal && <span className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] font-bold bg-[color-mix(in_oklch,var(--muted-foreground)_8%,transparent)] ${st}`}><span className={`h-1 w-1 rounded-full ${sc}`} />{sl}</span>}
        </div>
        <span className="text-[1.55rem] font-black tracking-[-0.04em] leading-none tabular-nums text-[var(--foreground)]">{value}</span>
        {sub && <span className="text-[10px] font-medium text-[var(--muted-foreground)] leading-tight">{sub}</span>}
        {trend && trendLabel && <span className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold w-fit bg-[color-mix(in_oklch,var(--muted-foreground)_6%,transparent)] text-[var(--muted-foreground)]">{trend === "up" ? <ArrowUp size={10} className="text-[var(--success)]" /> : trend === "down" ? <ArrowDown size={10} className="text-[var(--danger)]" /> : <ArrowRight size={10} />}{trendLabel}</span>}
      </div>
      {showDivider === "right" && <div className="absolute -right-px top-3 bottom-3 w-px bg-[color-mix(in_oklch,var(--muted-foreground)_10%,transparent)]" />}
    </motion.div>
  );
}

function IntelligencePanel({ analysis, loading, error, onRefresh, index, reducedMotion, manualPrompt }: {
  analysis: DashboardAnalysisResult | null; loading: boolean; error: string | null;
  onRefresh: () => void; index: number; reducedMotion: boolean;
  /** 多公司视野且尚无缓存（2026-11-10 用户裁定）：不自动分析，提示手动「开始分析」 */
  manualPrompt?: boolean;
}) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.06);
  return (
    <motion.div {...{ initial, animate, transition }} className="h-full">
      <section className="wb-panel h-full">
        <div className="wb-panel-header">
          <div className="flex items-center gap-2.5"><Sparkles size={15} className="text-[var(--accent)]" /><h2 className="text-[0.92rem] font-semibold tracking-[-0.025em] text-[var(--foreground)]">综合分析报告</h2></div>
          <div className="flex items-center gap-2">
            {loading && <div className="flex items-center gap-1.5 text-[11px] text-[var(--muted-foreground)]"><RefreshCw size={12} className="animate-spin" />分析中…</div>}
            {!loading && (
              <button type="button" onClick={onRefresh} className="neu-btn-soft !h-7 !px-2.5 !text-[11px]" aria-label={analysis?"重新生成分析":"开始生成分析"}>
                <RefreshCw size={11} className="mr-1" />{analysis?"重新分析":"开始分析"}
              </button>
            )}
          </div>
        </div>
        {error && !analysis ? <div className="mx-4 mb-4 mt-1 flex items-center gap-2 rounded-[12px] border border-[color-mix(in_oklch,var(--danger)_25%,transparent)] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-3 py-2.5 text-xs text-[var(--danger)]"><AlertCircle size={13} />{error}</div> : null}
        <div className="wb-panel-body">
          {manualPrompt && !analysis && !loading ? <div className="neu-card-static mb-3 flex items-center gap-2.5 px-4 py-3.5"><div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[8px] bg-[color-mix(in_oklch,var(--accent)_10%,transparent)]"><Building2 size={13} className="text-[var(--accent)]" /></div><div><p className="text-xs font-semibold text-[var(--foreground)]">已选择多家公司</p><p className="mt-0.5 text-[11px] leading-relaxed text-[var(--muted-foreground)]">多公司组合分析不自动加载，点击右上角「开始分析」手动生成。</p></div></div> : null}
          {analysis?.overview ? <div className="neu-card-static mb-3 px-4 py-3.5"><div className="flex items-center gap-2 mb-2"><div className="flex h-5 w-5 items-center justify-center rounded-[6px] bg-[color-mix(in_oklch,var(--accent)_12%,transparent)]"><Target size={10} className="text-[var(--accent)]" /></div><span className="text-[11px] font-bold tracking-[0.08em] text-[var(--accent)]">综合研判</span></div><p className="text-[0.85rem] font-medium leading-[1.6] tracking-[-0.01em] text-[var(--foreground)]">{analysis.overview}</p></div> : loading ? <div className="flex h-[60px] items-center justify-center rounded-[14px] border border-dashed border-[color-mix(in_oklch,var(--muted-foreground)_25%,transparent)]"><span className="text-[11px] text-[var(--muted-foreground)]">正在生成分析…</span></div> : null}
          {analysis?.highlights && analysis.highlights.length > 0 && <div className="neu-card-static mb-3 px-3.5 py-3"><div className="flex items-center gap-1.5 mb-2.5"><TrendingUp size={12} className="text-[var(--success)]" /><span className="text-xs font-bold tracking-[0.1em] text-[var(--success)]">核心亮点</span></div><div className="grid grid-cols-2 gap-x-4 gap-y-1.5">{analysis.highlights.map((item, i) => <div key={i} className="flex items-start gap-2 transition-all duration-200 hover:translate-x-1"><div className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--success)]" /><span className="text-[11px] leading-[1.5] text-[var(--foreground)]">{item}</span></div>)}</div></div>}
          <div className="grid grid-cols-2 gap-2.5">
            <div className="neu-card-static px-3.5 py-3"><div className="flex items-center gap-1.5 mb-2.5"><Eye size={12} className="text-[var(--warning)]" /><span className="text-xs font-bold tracking-[0.1em] text-[var(--warning)]">待关注项</span></div><div className="space-y-1.5">{analysis?.concerns && analysis.concerns.length > 0 ? analysis.concerns.map((item, i) => <div key={i} className="flex items-start gap-2 transition-all duration-200 hover:translate-x-1"><div className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warning)]" /><span className="text-[11px] leading-[1.5] text-[var(--foreground)]">{item}</span></div>) : <span className="text-xs text-[var(--muted-foreground)]">当前运行平稳</span>}</div></div>
            <div className="neu-card-static px-3.5 py-3"><div className="flex items-center gap-1.5 mb-2.5"><Lightbulb size={12} className="text-[var(--accent)]" /><span className="text-xs font-bold tracking-[0.1em] text-[var(--accent)]">建议方向</span></div><div className="space-y-1.5">{analysis?.suggestions && analysis.suggestions.length > 0 ? analysis.suggestions.map((item, i) => <div key={i} className="flex items-start gap-2 transition-all duration-200 hover:translate-x-1"><div className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] text-[10px] font-bold text-[var(--accent)]">{i + 1}</div><span className="text-[11px] leading-[1.5] text-[var(--foreground)]">{item}</span></div>) : <span className="text-xs text-[var(--muted-foreground)]">暂无具体建议</span>}</div></div>
          </div>
        </div>
      </section>
    </motion.div>
  );
}

export type SavingsRankingItem = { project: string; department: string; company: string; controlAmount: number; awardAmount: number; savings: number; savingsRate: number; controlAmountLabel: string; awardAmountLabel: string; savingsLabel: string; method: string; date: string; projectCode: string | null; awardedSupplierName: string | null; participantCount: number };

export function SavingsRankingPanel({ items, index, reducedMotion, companyView }: { items: SavingsRankingItem[]; index: number; reducedMotion: boolean; companyView?: boolean }) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.05);
  const [expandedIdx, setExpandedIdx] = useState<number | null>(null);

  const handleExpand = (idx: number) => {
    setExpandedIdx(expandedIdx === idx ? null : idx);
  };

  const rateColor = (r: number) => r >= 15 ? "var(--success)" : r >= 8 ? "var(--accent)" : "var(--warning)";
  const rateBg = (r: number) => r >= 15 ? "bg-[color-mix(in_oklch,var(--success)_12%,transparent)]" : r >= 8 ? "bg-[color-mix(in_oklch,var(--accent)_10%,transparent)]" : "bg-[color-mix(in_oklch,var(--warning)_12%,transparent)]";

  const maxSavings = Math.max(...items.map(i => i.savings), 1);
  const display = items.slice(0, 5);
  const active = expandedIdx !== null ? display[expandedIdx] : null;

  return (
    <motion.div {...{ initial, animate, transition }} className="h-full">
      <section className="wb-panel h-full">
        <div className="wb-panel-header"><div className="flex items-center gap-2"><TrendingUp size={15} className="text-[var(--success)]" /><h2 className="text-[0.92rem] font-semibold tracking-[-0.025em] text-[var(--foreground)]">节资率项目排行</h2></div><div className="flex items-center gap-1.5 rounded-full border border-[color-mix(in_oklch,var(--success)_25%,transparent)] bg-[color-mix(in_oklch,var(--success)_8%,transparent)] px-2.5 py-1 text-[10px] font-bold text-[var(--success)]"><Target size={10} /> Top 5</div></div>
        <div className="wb-panel-body relative space-y-2">
          {display.map((item, idx) => {
            const rc = rateColor(item.savingsRate);
            return (
              <button key={idx} onClick={() => handleExpand(idx)} className="wb-list-item group !rounded-[12px] !px-3 !py-2.5" style={{"--item-accent":"var(--success)"} as React.CSSProperties}>
                <div className="flex items-center gap-2.5 text-left w-full">
                  <div className="flex shrink-0 flex-col items-center gap-1"><div className={`flex h-6 w-6 items-center justify-center rounded-[7px] text-[10px] font-bold ${rateBg(item.savingsRate)}`} style={{color:rc}}>{idx+1}</div><div className="text-xs font-semibold" style={{color:rc}}>{item.savingsRate}%</div></div>
                  <div className="min-w-0 flex-1"><div className="text-[11px] font-semibold leading-snug text-[var(--foreground)] line-clamp-2">{item.project}</div><div className="mt-1 flex items-center gap-2"><span className="inline-flex items-center gap-1 rounded-full border border-[color-mix(in_oklch,var(--accent)_20%,transparent)] bg-[color-mix(in_oklch,var(--accent)_6%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">{companyView ? item.company : item.department}</span><span className="text-xs text-[var(--muted-foreground)]">节约 {item.savingsLabel}</span></div></div>
                  <ChevronRight size={13} className={`shrink-0 text-[var(--muted-foreground)] transition-transform duration-200 ${expandedIdx===idx?"rotate-90":""}`} />
                </div>
              </button>
            );
          })}
          {display.length === 0 && <div className="flex flex-1 items-center justify-center text-[11px] text-[var(--muted-foreground)]">暂无已成交项目数据</div>}
        </div>
      </section>

      {active && (
        <Modal
          open
          onClose={() => setExpandedIdx(null)}
          size="md"
          title={
            <span className="flex items-center gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[color-mix(in_oklch,var(--success)_25%,transparent)] bg-[color-mix(in_oklch,var(--success)_12%,transparent)] text-[var(--success)]"><Target size={18} /></span>
              <span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">{active.project}</span>
            </span>
          }
          description={
            <span className="flex flex-wrap items-center gap-2">
              {active.department && <span className="inline-flex items-center rounded-full border border-[color-mix(in_oklch,var(--accent)_20%,transparent)] bg-[color-mix(in_oklch,var(--accent)_6%,transparent)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)]">{companyView ? active.company : active.department}</span>}
              <span className="text-xs text-[var(--muted-foreground)]">采购方式：{active.method}</span>
              <span className="text-xs text-[var(--muted-foreground)]">日期：{active.date || "未填"}</span>
            </span>
          }
        >
          <div className="grid grid-cols-3 gap-2">
            <div className="neu-card-static rounded-[12px] px-3 py-2 text-center">
              <div className="text-xs uppercase tracking-[0.1em] text-[var(--muted-foreground)]">预算金额</div>
              <div className="mt-1 text-[14px] font-bold tabular-nums text-[var(--foreground)]">{active.controlAmountLabel}</div>
            </div>
            <div className="neu-card-static rounded-[12px] px-3 py-2 text-center">
              <div className="text-xs uppercase tracking-[0.1em] text-[var(--muted-foreground)]">成交金额</div>
              <div className="mt-1 text-[14px] font-bold tabular-nums text-[var(--success)]">{active.awardAmountLabel}</div>
            </div>
            <div className="neu-card-static rounded-[12px] px-3 py-2 text-center">
              <div className="text-xs uppercase tracking-[0.1em] text-[var(--muted-foreground)]">节资率</div>
              <div className="mt-1 text-[14px] font-bold tabular-nums" style={{ color: rateColor(active.savingsRate) }}>{active.savingsRate}%</div>
            </div>
          </div>

          <div className="neu-card-static rounded-[12px] px-4 py-3">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em] text-[var(--muted-foreground)]"><FolderKanban size={12}/> 项目信息</div>
            <div className="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-[var(--muted-foreground)] shrink-0">项目编号</span>
                <span className="truncate font-mono text-xs font-semibold text-[var(--foreground)]">{active.projectCode || "—"}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-[var(--muted-foreground)] shrink-0">中标人</span>
                <span className="truncate text-xs font-semibold text-[var(--foreground)]">{active.awardedSupplierName || "—"}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-[var(--muted-foreground)] shrink-0">参与供应商</span>
                <span className="text-xs font-semibold text-[var(--foreground)] tabular-nums">{active.participantCount} 家</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-[var(--muted-foreground)] shrink-0">采购方式</span>
                <span className="truncate text-xs font-semibold text-[var(--foreground)]">{active.method || "—"}</span>
              </div>
            </div>
          </div>

          <div className="neu-card-static rounded-[12px] px-4 py-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-[0.1em] text-[var(--success)]">节资额对比</span>
              <span className="text-xs font-bold tabular-nums" style={{ color: rateColor(active.savingsRate) }}>节约 {active.savingsLabel}</span>
            </div>
            <div className="mt-2.5 h-3 overflow-hidden rounded-full bg-[color-mix(in_oklch,var(--muted-foreground)_12%,transparent)]">
              <div className="h-full rounded-full transition-all duration-700" style={{ width: `${(active.savings / maxSavings) * 100}%`, backgroundColor: rateColor(active.savingsRate) }} />
            </div>
          </div>
        </Modal>
      )}
    </motion.div>
  );
}

export // Supplier Concentration（2026-11-17 用户裁定：替换「风险项目预警」；2026-11-17 二次返工——
// 照 ProjectScalePanel 原设计形态重造：横条行 + motion 宽度动画 + 点击下钻成交项目 Modal）
function SupplierConcentrationPanel({ profile, index, reducedMotion, companyView }: { profile: DashboardData; index: number; reducedMotion: boolean; companyView?: boolean }) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.05);
  const items = profile.supplierConcentration ?? [];
  const [active, setActive] = useState<(typeof items)[number] | null>(null);
  const total = items.reduce((s, x) => s + x.count, 0);

  return (
    <>
      <motion.div {...{ initial, animate, transition }} className="h-full">
        <section className="wb-panel h-full">
          <div className="wb-panel-header"><div className="flex items-center gap-2"><Building2 size={15} className="text-[var(--warning)]" /><h2 className="text-[0.92rem] font-semibold tracking-[-0.025em] text-[var(--foreground)]">供应商集中度</h2></div><div className="flex items-center gap-1.5 rounded-full border border-[color-mix(in_oklch,var(--warning)_25%,transparent)] bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-2.5 py-1 text-[10px] font-bold text-[var(--warning)]">CR5 {profile.supplierCr5 ?? 0}% · {total} 笔</div></div>
          <div className="wb-panel-body gap-2 flex flex-col">
            {/* 2026-11-18 用户裁定：删进度条设计——行卡只留 名称/笔数 + 占比/累计成交 + 下钻箭头 */}
            {items.map((seg, i) => <button key={seg.name} onClick={() => setActive(seg)} className="scale-row group flex w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left transition-all duration-200 hover:-translate-y-0.5 hover:shadow-[2px_2px_6px_oklch(0.55_0.03_258/0.08),-1px_-1px_4px_oklch(1_0_0/0.6)]"><span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] text-[9px] font-bold text-white tabular-nums" style={{ background: DBC[i%DBC.length] }} title={`第 ${i+1} 名`}>{i + 1}</span><div className="flex min-w-0 flex-1 flex-col items-start leading-tight"><span className="truncate text-[11px] font-semibold text-[var(--foreground)]" title={seg.name}>{seg.name}</span><span className="text-[10px] text-[var(--muted-foreground)]">{seg.count} 笔</span></div><div className="flex shrink-0 w-[86px] flex-col items-end leading-tight"><span className="text-[11px] font-bold" style={{color:DBC[i%DBC.length]}}>{seg.share}%</span><span className="text-[10px] text-[var(--muted-foreground)]">{seg.amountLabel}</span></div><ChevronRight size={13} className="shrink-0 text-[var(--muted-foreground)] transition-transform duration-200 group-hover:translate-x-0.5"/></button>)}
            {items.length===0&&<div className="flex flex-1 items-center justify-center text-[11px] text-[var(--muted-foreground)]">暂无重复成交（≥2 笔）的供应商</div>}
          </div>
        </section>
      </motion.div>
      {active && <Modal open onClose={()=>setActive(null)} size="md" title={<span className="flex items-center gap-3"><Building2 size={20} className="text-[var(--warning)] shrink-0"/><span className="max-w-[380px] truncate text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]" title={active.name}>{active.name}</span></span>} description={<span className="flex items-center gap-2"><span className="text-[11px] font-bold text-[var(--warning)]">{active.count} 笔 · {active.share}%</span><span className="text-xs text-[var(--muted-foreground)]">累计成交 {active.amountLabel}（CR5 视角：占比过高提示竞争充分性风险）</span></span>}><div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em] text-[var(--muted-foreground)] mb-2"><FolderKanban size={12}/> 成交项目</div><div className="space-y-1.5 max-h-[320px] overflow-y-auto">{active.projects.map((p,idx)=><div key={idx} className="neu-card-static rounded-[10px] flex items-center gap-3 px-3 py-2"><div className="flex-1 min-w-0"><div className="truncate text-[11px] font-medium text-[var(--foreground)]" title={p.name}>{p.name}</div><div className="mt-0.5 flex items-center gap-2 text-xs text-[var(--muted-foreground)]"><span>{p.date}</span><span>·</span><span>{p.method}</span>{companyView && p.company && <><span>·</span><span>{p.company}</span></>}</div></div><div className="text-xs font-bold text-[var(--success)] shrink-0">{p.awardLabel}</div></div>)}</div></Modal>}
    </>
  );
}

function RiskProjectsPanel({ profile, index, reducedMotion }: { profile: DashboardData; index: number; reducedMotion: boolean }) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.05);
  const sev = { 高:{bg:"bg-[color-mix(in_oklch,var(--danger)_12%,transparent)]",t:"text-[var(--danger)]"}, 中:{bg:"bg-[color-mix(in_oklch,var(--warning)_12%,transparent)]",t:"text-[var(--warning)]"}, 低:{bg:"bg-[color-mix(in_oklch,var(--accent)_12%,transparent)]",t:"text-[var(--accent)]"} } as const;
  const display = profile.riskProjects.slice(0, 5);
  return (
    <motion.div {...{ initial, animate, transition }} className="h-full">
      <section className="wb-panel h-full">
        <div className="wb-panel-header"><div className="flex items-center gap-2"><AlertCircle size={15} className="text-[var(--danger)]" /><h2 className="text-[0.92rem] font-semibold tracking-[-0.025em] text-[var(--foreground)]">风险项目预警</h2></div><div className="flex items-center gap-1.5 rounded-full border border-[color-mix(in_oklch,var(--danger)_25%,transparent)] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-2.5 py-1 text-[10px] font-bold text-[var(--danger)]"><AlertCircle size={10} /> {profile.riskProjects.length} 项</div></div>
        <div className="wb-panel-body space-y-2">
          {display.map((item, idx) => { const s = sev[item.severity as keyof typeof sev] ?? sev.中;
            return (<div key={idx} className="wb-list-item group !rounded-[12px] !px-3 !py-2.5" style={{"--item-accent":"var(--danger)"} as React.CSSProperties}><div className="flex items-center gap-2.5 w-full"><div className="flex shrink-0 flex-col items-center gap-1"><div className={`flex h-6 w-6 items-center justify-center rounded-[7px] text-[10px] font-bold ${s.bg} ${s.t}`}>{idx+1}</div><div className="text-xs font-semibold text-[var(--danger)]">{item.pendingDays}天</div></div><div className="min-w-0 flex-1"><div className="text-[11px] font-semibold leading-snug text-[var(--foreground)] line-clamp-2">{item.project}</div><div className="mt-1 flex items-center gap-2"><span className="inline-flex items-center gap-1 rounded-full border border-[color-mix(in_oklch,var(--accent)_20%,transparent)] bg-[color-mix(in_oklch,var(--accent)_6%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">{item.department}</span><span className={`text-xs ${s.t}`}>{item.reason}</span></div></div><div className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] text-[10px] font-bold ${s.bg} ${s.t}`}>{item.severity==="高"?"!":item.severity==="中"?"·":"○"}</div></div></div>);
          })}
          {display.length === 0 && <div className="flex flex-1 items-center justify-center text-[11px] text-[var(--muted-foreground)]">暂无风险项目</div>}
        </div>
      </section>
    </motion.div>
  );
}

// Project Scale

type ScaleSegment = { label: string; range: string; min: number; max: number; count: number; amount: number; amountLabel: string; share: number; color: string };

function computeSegments(profile: DashboardData): ScaleSegment[] {
  // 2026-11-17 用户裁定：规模分六档（原四档 10/50/200 万切分→六档 10/30/50/100/200 万）；
  // 色板六色互异（dataviz 校验 PASS，列表直标次级编码）
  const segs: ScaleSegment[] = [
    {label:"极小",range:"<10万",min:0,max:100000,count:0,amount:0,amountLabel:"",share:0,color:"#4a7fd6"},
    {label:"小额",range:"10-30万",min:100000,max:300000,count:0,amount:0,amountLabel:"",share:0,color:"#31a06a"},
    {label:"中小",range:"30-50万",min:300000,max:500000,count:0,amount:0,amountLabel:"",share:0,color:"#c98f2e"},
    {label:"中型",range:"50-100万",min:500000,max:1000000,count:0,amount:0,amountLabel:"",share:0,color:"#7b5bd6"},
    {label:"中大",range:"100-200万",min:1000000,max:2000000,count:0,amount:0,amountLabel:"",share:0,color:"#d96a5a"},
    {label:"大型",range:">200万",min:2000000,max:Infinity,count:0,amount:0,amountLabel:"",share:0,color:"#0e85b8"},
  ];
  profile.trendSeries.forEach(ti => ti.projects.forEach(p => { const bs = p.budgetLabel; let b = 0; if(bs.includes("万")) b = parseFloat(bs.replace("万","").replace(",","").trim())*10000; else if(bs.includes("元")) b = parseFloat(bs.replace("元","").replace(/,/g,"")); for(const s of segs) if(b>=s.min&&b<s.max){s.count++;s.amount+=b;break;} }));
  const t = segs.reduce((sum,s)=>sum+s.count,0);
  segs.forEach(s=>{s.share=t>0?Math.round((s.count/t)*100):0;s.amountLabel=s.amount>=10000?`${(s.amount/10000).toFixed(1)}万`:`${s.amount.toFixed(0)}元`;});
  return segs;
}

export function ProjectScalePanel({ profile, index, reducedMotion, companyView }: { profile: DashboardData; index: number; reducedMotion: boolean; companyView?: boolean }) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.05);
  const segs = useMemo(()=>computeSegments(profile),[profile]);
  const [activeSeg, setActiveSeg] = useState<ScaleSegment|null>(null);
  const total = segs.reduce((s,x)=>s+x.count,0);
  const mc = Math.max(...segs.map(s=>s.count),1);
  const totalAmount = segs.reduce((s,x)=>s+x.amount,0);
  const tal = totalAmount>=10000?`${(totalAmount/10000).toFixed(1)}万`:`${totalAmount.toFixed(0)}元`;

  const gp = (seg:ScaleSegment) => { const p:Array<{name:string;date:string;department:string;company:string;budgetLabel:string;status:string}>=[]; profile.trendSeries.forEach(ti=>ti.projects.forEach(proj=>{const bs=proj.budgetLabel;let b=0;if(bs.includes("万"))b=parseFloat(bs.replace("万","").replace(",","").trim())*10000;else if(bs.includes("元"))b=parseFloat(bs.replace("元","").replace(/,/g,""));if(b>=seg.min&&b<seg.max)p.push(proj);}));return p;};
  

  return (
    <>
      <motion.div {...{ initial, animate, transition }} className="h-full">
        <section className="wb-panel h-full">
          <div className="wb-panel-header"><div className="flex items-center gap-2"><BarChart3 size={15} className="text-[var(--warning)]" /><h2 className="text-[0.92rem] font-semibold tracking-[-0.025em] text-[var(--foreground)]">项目规模分析</h2></div><div className="flex items-center gap-1.5 rounded-full border border-[color-mix(in_oklch,var(--warning)_25%,transparent)] bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-2.5 py-1 text-[10px] font-bold text-[var(--warning)]">{total} 项 · {tal}</div></div>
          <div className="wb-panel-body gap-2 flex flex-col">
            {segs.map((seg,i)=>{const bw=(seg.count/mc)*100;return <button key={seg.label} onClick={()=>setActiveSeg(seg)} className="scale-row group flex w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left transition-all duration-200 hover:-translate-y-0.5 hover:shadow-[2px_2px_6px_oklch(0.55_0.03_258/0.08),-1px_-1px_4px_oklch(1_0_0/0.6)]"><div className="flex shrink-0 w-10 flex-col items-start leading-tight"><span className="text-[11px] font-semibold text-[var(--foreground)]">{seg.label}</span><span className="text-[10px] text-[var(--muted-foreground)]">{seg.range}</span></div><div className="flex-1 h-5 min-w-0 rounded-[5px] bg-[color-mix(in_oklch,var(--muted-foreground)_10%,transparent)] overflow-hidden"><motion.div initial={{width:0}} animate={{width:`${bw}%`}} transition={{duration:0.6,delay:i*0.1,ease:easeOutQuint}} className="h-full rounded-[5px] opacity-85" style={{backgroundColor:seg.color}}/></div><div className="flex shrink-0 w-11 flex-col items-end leading-tight"><span className="text-[11px] font-bold" style={{color:seg.color}}>{seg.count}项</span><span className="text-[10px] text-[var(--muted-foreground)]">{seg.share}%</span></div><ChevronRight size={13} className="shrink-0 text-[var(--muted-foreground)] transition-transform duration-200 group-hover:translate-x-0.5"/></button>;})}
            {total===0&&<div className="flex flex-1 items-center justify-center text-[11px] text-[var(--muted-foreground)]">暂无项目数据</div>}
          </div>
        </section>
      </motion.div>
      {activeSeg && <Modal open onClose={()=>setActiveSeg(null)} size="md" title={<span className="flex items-center gap-3"><BarChart3 size={20} className="text-[var(--warning)]"/><span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">{activeSeg.label}项目</span></span>} description={<span className="flex items-center gap-2"><span className="text-[11px] font-bold" style={{color:activeSeg.color}}>{activeSeg.count} 项</span><span className="text-xs text-[var(--muted-foreground)]">预算范围 {activeSeg.range}</span></span>}><div className="grid grid-cols-3 gap-2 mb-4">{[{l:"项目数",v:activeSeg.count,c:activeSeg.color},{l:"占比",v:`${activeSeg.share}%`,c:"var(--accent)"},{l:"金额",v:activeSeg.amountLabel,c:"var(--success)"}].map((s,i)=><div key={i} className="neu-card-static rounded-[12px] px-3 py-2 text-center"><div className="text-xs uppercase tracking-[0.1em] text-[var(--muted-foreground)]">{s.l}</div><div className="mt-1 text-[14px] font-bold" style={{color:s.c}}>{s.v}</div></div>)}</div><div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em] text-[var(--muted-foreground)] mb-2"><FolderKanban size={12}/> 项目列表</div><div className="space-y-1.5 max-h-[300px] overflow-y-auto">{gp(activeSeg).map((p,idx)=><div key={idx} className="neu-card-static rounded-[10px] flex items-center gap-3 px-3 py-2"><div className="flex-1 min-w-0"><div className="truncate text-[11px] font-medium text-[var(--foreground)]">{p.name}</div><div className="mt-0.5 flex items-center gap-2 text-xs text-[var(--muted-foreground)]"><span>{p.date}</span><span>·</span><span>{companyView ? p.company : p.department}</span></div></div><div className="text-right shrink-0"><div className="text-xs font-bold text-[var(--foreground)]">{p.budgetLabel}</div><div className={`text-xs ${statusColor(p.status)}`}>{p.status}</div></div></div>)}</div></Modal>}
    </>
  );
}

// Method Pie

type MethodDetail = { name:string;count:number;amount:number;amountLabel:string;share:number;projects:Array<{name:string;date:string;department:string;company:string;budgetLabel:string;awardLabel:string;status:string}> };
// 方式环形八色（2026-11-17 用户裁定：各方式颜色必须互不相同——旧 164°/175° 两绿难辨；
// dataviz 校验器 PASS：亮度带/彩度底/CVD 分离/常态下限全过，橙色对底 <3:1 由列表直标缓解）
const PC = ["#4a7fd6","#31a06a","#c98f2e","#7b5bd6","#d96a5a","#0e85b8","#4c3fa0","#c94f7c"];

export function MethodPieChartPanel({ profile, index, reducedMotion, companyView }: { profile: DashboardData; index: number; reducedMotion: boolean; companyView?: boolean }) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.05);
  const [hi, setHi] = useState<number|null>(null);
  const [am, setAm] = useState<MethodDetail|null>(null);
  const total = profile.methodStats.reduce((s,m)=>s+m.count,0);
  const cx=100,cy=100,r=70,ir=45;
  const segs = (()=>{let a=0;return profile.methodStats.map((m,i)=>{const ang=(m.share/100)*360;const s={sa:a,ea:a+ang,c:PC[i%PC.length],m};a+=ang;return s;});})();
  

  return (
    <>
      <motion.div {...{ initial, animate, transition }} className="h-full">
        <section className="wb-panel h-full">
          <div className="wb-panel-header"><div className="flex items-center gap-2.5"><Layers size={15} className="text-[var(--success)]"/><h2 className="text-[0.92rem] font-semibold tracking-[-0.025em] text-[var(--foreground)]">采购方式分布</h2></div><div className="flex items-center gap-1.5 rounded-full border border-[color-mix(in_oklch,var(--success)_25%,transparent)] bg-[color-mix(in_oklch,var(--success)_8%,transparent)] px-2.5 py-1 text-[10px] font-bold text-[var(--success)]">{total} 项</div></div>
          <div className="wb-panel-body flex items-center gap-4">
            <div className="relative shrink-0"><svg width="200" height="200" viewBox="0 0 200 200">{segs.map((seg,i)=>{const sr=((seg.sa-90)*Math.PI)/180,er=((seg.ea-90)*Math.PI)/180,la=seg.ea-seg.sa>180?1:0;const x1=cx+r*Math.cos(sr),y1=cy+r*Math.sin(sr),x2=cx+r*Math.cos(er),y2=cy+r*Math.sin(er),x3=cx+ir*Math.cos(er),y3=cy+ir*Math.sin(er),x4=cx+ir*Math.cos(sr),y4=cy+ir*Math.sin(sr);return <path key={i} d={`M ${x1} ${y1} A ${r} ${r} 0 ${la} 1 ${x2} ${y2} L ${x3} ${y3} A ${ir} ${ir} 0 ${la} 0 ${x4} ${y4} Z`} fill={seg.c} opacity={hi===i?1:0.85} className="cursor-pointer transition-all duration-200" onMouseEnter={()=>setHi(i)} onMouseLeave={()=>setHi(null)} onClick={()=>setAm(seg.m as MethodDetail)} style={{transform:hi===i?"scale(1.02)":"scale(1)",transformOrigin:"center"}}/>;})}<text x={cx} y={cy-5} textAnchor="middle" className="fill-[var(--foreground)]" style={{fontSize:"18px",fontWeight:"700"}}>{total}</text><text x={cx} y={cy+12} textAnchor="middle" className="fill-[var(--muted-foreground)]" style={{fontSize:"10px"}}>总项目</text></svg></div>
            <div className="flex flex-1 flex-col gap-2.5 overflow-y-auto">{profile.methodStats.slice(0,6).map((m,i)=>{const eff=(profile.methodEfficiency??[]).find(e=>e.name===m.name);return <button key={m.name} className={`flex items-center gap-2 rounded-[8px] px-2 py-2 cursor-pointer text-left w-full ${hi===i?"bg-[color-mix(in_oklch,var(--success)_8%,transparent)]":"hover:bg-[color-mix(in_oklch,var(--success)_4%,transparent)]"}`} onMouseEnter={()=>setHi(i)} onMouseLeave={()=>setHi(null)} onClick={()=>setAm(m as MethodDetail)}><div className="h-3 w-3 shrink-0 rounded-[4px]" style={{backgroundColor:PC[i%PC.length]}}/><span className="min-w-0 flex-1 truncate text-[11px] font-medium text-[var(--foreground)]">{m.name}</span><span className="w-[44px] shrink-0 text-right text-[10px] font-bold text-[var(--success)]" title={`节资率 ${eff?eff.savingsRate:'—'}%（${eff?eff.count:'—'} 笔）`}>{eff?`节${eff.savingsRate}%`:''}</span><span className="w-[36px] shrink-0 text-right text-[11px] font-bold" style={{color:PC[i%PC.length]}}>{m.share}%</span><span className="w-[64px] shrink-0 text-right text-[10px] tabular-nums text-[var(--muted-foreground)]" title="成交金额">{m.amountLabel}</span></button>;})}</div>
          </div>
        </section>
      </motion.div>
      {am && <Modal open onClose={()=>setAm(null)} size="md" title={<span className="flex items-center gap-3"><Layers size={20} className="text-[var(--success)]"/><span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">{am.name}</span></span>} description={<span className="flex items-center gap-2"><span className="text-[11px] font-bold text-[var(--success)]">{am.count} 项</span><span className="text-xs text-[var(--muted-foreground)]">成交金额 {am.amountLabel}</span></span>}><div className="grid grid-cols-3 gap-2 mb-4">{[{l:"占比",v:`${am.share}%`,c:"var(--success)"},{l:"项目数",v:am.count,c:"var(--accent)"},{l:"金额",v:am.amountLabel,c:"var(--warning)"}].map((s,i)=><div key={i} className="neu-card-static rounded-[12px] px-3 py-2 text-center"><div className="text-xs uppercase tracking-[0.1em] text-[var(--muted-foreground)]">{s.l}</div><div className="mt-1 text-[14px] font-bold" style={{color:s.c}}>{s.v}</div></div>)}</div><div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em] text-[var(--muted-foreground)] mb-2"><BarChart3 size={12}/> 采购项目</div><div className="space-y-1.5">{(am.projects??[]).map((p,idx)=><div key={idx} className="neu-card-static rounded-[10px] flex items-center gap-3 px-3 py-2"><div className="flex-1 min-w-0"><div className="truncate text-[11px] font-medium text-[var(--foreground)]">{p.name}</div><div className="mt-0.5 flex items-center gap-2 text-xs text-[var(--muted-foreground)]"><span>{p.date}</span><span>·</span><span>{companyView ? p.company : p.department}</span></div></div><div className="text-right shrink-0"><div className="text-xs font-bold text-[var(--foreground)]">{p.awardLabel||p.budgetLabel}</div><div className={`text-xs ${statusColor(p.status)}`}>{p.status}</div></div></div>)}</div></Modal>}
    </>
  );
}

// Non-Award Donut

type NonAwardDetail = { label:string;count:number;detail:string;projects:Array<{name:string;date:string;department:string;budgetLabel:string;reason:string}> };
const NAC = ["oklch(0.6 0.15 27)","oklch(0.65 0.15 83)","oklch(0.63 0.128 247)","oklch(0.55 0.14 280)"];

export function NonAwardDonutPanel({ profile, index, reducedMotion }: { profile: DashboardData; index: number; reducedMotion: boolean }) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.05);
  const [hi, setHi] = useState<number|null>(null);
  const [ar, setAr] = useState<NonAwardDetail|null>(null);
  const total = profile.nonAwardReasons.reduce((s,r)=>s+r.count,0);
  const cx=100,cy=100,r=70,ir=45;
  const segs=(()=>{let a=0;return profile.nonAwardReasons.map((x,i)=>{const sh=total>0?(x.count/total)*100:0,ang=(sh/100)*360;const s={sa:a,ea:a+ang,c:NAC[i%NAC.length],r:x};a+=ang;return s;});})();

  return (
    <>
      <motion.div {...{ initial, animate, transition }} className="h-full">
        <section className="wb-panel h-full">
          <div className="wb-panel-header"><div className="flex items-center gap-2"><AlertCircle size={15} className="text-[var(--danger)]"/><h2 className="text-[0.92rem] font-semibold tracking-[-0.025em] text-[var(--foreground)]">未成交原因分析</h2></div><div className="flex items-center gap-1.5 rounded-full border border-[color-mix(in_oklch,var(--danger)_25%,transparent)] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-2.5 py-1 text-[10px] font-bold text-[var(--danger)]">{total} 项</div></div>
          <div className="wb-panel-body flex items-center gap-4">
            <div className="relative shrink-0"><svg width="200" height="200" viewBox="0 0 200 200">{segs.map((seg,i)=>{const sr=((seg.sa-90)*Math.PI)/180,er=((seg.ea-90)*Math.PI)/180,la=seg.ea-seg.sa>180?1:0;const x1=cx+r*Math.cos(sr),y1=cy+r*Math.sin(sr),x2=cx+r*Math.cos(er),y2=cy+r*Math.sin(er),x3=cx+ir*Math.cos(er),y3=cy+ir*Math.sin(er),x4=cx+ir*Math.cos(sr),y4=cy+ir*Math.sin(sr);return <path key={i} d={`M ${x1} ${y1} A ${r} ${r} 0 ${la} 1 ${x2} ${y2} L ${x3} ${y3} A ${ir} ${ir} 0 ${la} 0 ${x4} ${y4} Z`} fill={seg.c} opacity={hi===i?1:0.85} className="cursor-pointer transition-all duration-200" onMouseEnter={()=>setHi(i)} onMouseLeave={()=>setHi(null)} onClick={()=>setAr(seg.r as NonAwardDetail)} style={{transform:hi===i?"scale(1.02)":"scale(1)",transformOrigin:"center"}}/>;})}<text x={cx} y={cy-5} textAnchor="middle" className="fill-[var(--foreground)]" style={{fontSize:"18px",fontWeight:"700"}}>{total}</text><text x={cx} y={cy+12} textAnchor="middle" className="fill-[var(--muted-foreground)]" style={{fontSize:"10px"}}>未成交</text></svg></div>
            <div className="flex flex-1 flex-col gap-1.5 overflow-y-auto">{total===0?<div className="text-[11px] text-[var(--muted-foreground)]">无未成交项目</div>:profile.nonAwardReasons.map((x,i)=><button key={x.label} className={`flex items-center gap-2 rounded-[8px] px-2 py-1.5 cursor-pointer text-left w-full ${hi===i?"bg-[color-mix(in_oklch,var(--danger)_8%,transparent)]":"hover:bg-[color-mix(in_oklch,var(--danger)_4%,transparent)]"}`} onMouseEnter={()=>setHi(i)} onMouseLeave={()=>setHi(null)} onClick={()=>setAr(x as NonAwardDetail)}><div className="h-3 w-3 shrink-0 rounded-[4px]" style={{backgroundColor:NAC[i%NAC.length]}}/><span className="flex-1 truncate text-[11px] font-medium text-[var(--foreground)]">{x.label}</span><span className="text-[11px] font-bold" style={{color:NAC[i%NAC.length]}}>{x.count}项</span></button>)}</div>
          </div>
        </section>
      </motion.div>
      {ar && <Modal open onClose={()=>setAr(null)} size="md" title={<span className="flex items-center gap-3"><AlertCircle size={20} className="text-[var(--danger)] shrink-0"/><span className="max-w-[380px] truncate text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]" title={ar.label}>{ar.label}</span></span>} description={<span className="flex items-center gap-2"><span className="text-[11px] font-bold text-[var(--danger)]">{ar.count} 项</span><span className="text-xs text-[var(--muted-foreground)]">未成交项目</span></span>}><div className="grid grid-cols-2 gap-2 mb-4"><div className="neu-card-static rounded-[12px] px-3 py-2 text-center"><div className="text-xs uppercase tracking-[0.1em] text-[var(--muted-foreground)]">项目数</div><div className="mt-1 text-[14px] font-bold text-[var(--danger)]">{ar.count}</div></div><div className="neu-card-static rounded-[12px] px-3 py-2 text-center"><div className="text-xs uppercase tracking-[0.1em] text-[var(--muted-foreground)]">占比</div><div className="mt-1 text-[14px] font-bold text-[var(--warning)]">{((ar.count/total)*100).toFixed(1)}%</div></div></div><div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em] text-[var(--muted-foreground)] mb-2"><BarChart3 size={12}/> 相关项目</div><div className="space-y-1.5">{(ar.projects??[]).map((p,idx)=><div key={idx} className="neu-card-static rounded-[10px] flex items-center gap-3 px-3 py-2"><div className="flex-1 min-w-0"><div className="truncate text-[11px] font-medium text-[var(--foreground)]">{p.name}</div><div className="mt-0.5 flex items-center gap-2 text-xs text-[var(--muted-foreground)]"><span>{p.date}</span><span>·</span><span>{p.department}</span></div></div><div className="text-right shrink-0"><div className="text-xs font-bold text-[var(--foreground)]">{p.budgetLabel}</div><div className="max-w-[180px] truncate text-xs text-[var(--danger)]" title={p.reason}>{p.reason}</div></div></div>)}</div></Modal>}
    </>
  );
}

export function SupplierCards({ suppliers, index, reducedMotion }: { suppliers: SupplierDetail[]; index: number; reducedMotion: boolean }) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.06);
  const [as, setAs] = useState<SupplierDetail|null>(null);
  const ds = suppliers.slice(0, 6);
  return (
    <>
      <motion.div {...{ initial, animate, transition }} className="h-full">
        <section className="wb-panel h-full">
          <div className="wb-panel-header"><h2 className="text-[0.92rem] font-semibold tracking-[-0.025em] text-[var(--foreground)]">重点供应商动态</h2><span className="flex h-7 w-7 items-center justify-center rounded-[8px] border border-[color-mix(in_oklch,var(--accent)_20%,transparent)] bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] text-[10px] font-bold text-[var(--accent)]">{suppliers.length}</span></div>
          <div className="wb-panel-body"><div className="grid grid-cols-2 grid-rows-3 gap-2 flex-1">
            {ds.map(s=><button key={s.id} onClick={()=>setAs(s)} className="neu-card text-left rounded-[12px] !rounded-[12px] px-3 py-2.5"><div className="flex items-start gap-2"><div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] border border-[color-mix(in_oklch,var(--accent)_20%,transparent)] bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] text-[10px] font-bold text-[var(--accent)]">{s.name.slice(0,2)}</div><div className="min-w-0 flex-1"><div className="truncate text-[11px] font-semibold text-[var(--foreground)]">{s.name}</div><div className="mt-0.5 flex items-center gap-1.5"><span className="text-xs font-bold text-[var(--success)]">{s.winCount}/{s.participatedCount}</span><span className="text-xs text-[var(--muted-foreground)]">中标</span><span className="ml-auto text-xs font-bold text-[var(--foreground)]">{s.awardAmountLabel}</span></div></div></div><div className="mt-1.5 flex flex-wrap gap-1">{s.tags.slice(0,2).map(t=><span key={t} className="inline-flex items-center rounded-full border border-[color-mix(in_oklch,var(--accent)_15%,transparent)] bg-[color-mix(in_oklch,var(--accent)_5%,transparent)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]">{t}</span>)}</div></button>)}
          </div></div>
        </section>
      </motion.div>
      {as && <Modal open onClose={()=>setAs(null)} size="md" title={<span className="flex items-center gap-3"><span className="flex h-12 w-12 items-center justify-center rounded-[14px] border border-[color-mix(in_oklch,var(--accent)_25%,transparent)] bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] text-[14px] font-bold text-[var(--accent)]">{as.name.slice(0,2)}</span><span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">{as.name}</span></span>} description={<span className="flex items-center gap-2"><span className="text-[11px] font-bold text-[var(--success)]">{as.winCount}/{as.participatedCount}</span><span className="text-xs text-[var(--muted-foreground)]">中标</span><span className="text-[11px] font-bold text-[var(--foreground)]">{as.awardAmountLabel}</span></span>}><div className="flex flex-wrap gap-1.5 mb-4">{as.tags.map(t=><span key={t} className="inline-flex items-center rounded-full border border-[color-mix(in_oklch,var(--accent)_15%,transparent)] bg-[color-mix(in_oklch,var(--accent)_6%,transparent)] px-2 py-0.5 text-[10px] text-[var(--accent)]">{t}</span>)}</div><div className="grid grid-cols-3 gap-2 mb-4">{[{l:"中标率",v:`${as.hitRate}%`,c:"var(--success)"},{l:"中标数",v:as.winCount,c:"var(--success)"},{l:"参与数",v:as.participatedCount,c:"var(--warning)"}].map((s,i)=><div key={i} className="neu-card-static rounded-[12px] px-3 py-2 text-center"><div className="text-xs uppercase tracking-[0.1em] text-[var(--muted-foreground)]">{s.l}</div><div className="mt-1 text-[14px] font-bold" style={{color:s.c}}>{s.v}</div></div>)}</div><div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em] text-[var(--muted-foreground)] mb-2"><BarChart3 size={12}/> 活跃特征</div><div className="grid grid-cols-2 gap-1.5 mb-3">{[{l:"主要方式",v:as.topMethod},{l:"活跃部门",v:as.topDepartment}].map((f,i)=><div key={i} className="neu-card-static rounded-[10px] px-3 py-2"><div className="text-xs text-[var(--muted-foreground)]">{f.l}</div><div className="text-[11px] font-medium text-[var(--foreground)]">{f.v}</div></div>)}</div>{as.recentProcurements.length>0&&<div className="mb-3"><div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em] text-[var(--muted-foreground)] mb-2"><FolderKanban size={12}/> 近期参与项目</div><div className="space-y-1.5">{as.recentProcurements.slice(0,4).map((p,i)=><div key={i} className="neu-card-static rounded-[10px] px-3 py-2"><div className="truncate text-[11px] font-medium text-[var(--foreground)]">{p.project}</div><div className="mt-0.5 flex items-center justify-between text-xs"><span className="text-[var(--muted-foreground)]">{p.date}</span><span className={`font-bold ${p.result.includes("未")||p.result.includes("审查")?"text-[var(--danger)]":"text-[var(--success)]"}`}>{p.result}</span></div></div>)}</div></div>}{as.winProjects.length>0&&<div><div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em] text-[var(--muted-foreground)] mb-2"><FolderKanban size={12}/> 中标项目</div><div className="space-y-1.5">{as.winProjects.slice(0,3).map((wp,i)=><div key={`${wp.project}-${i}`} className="neu-card-static rounded-[10px] px-3 py-2"><div className="truncate text-[11px] font-medium text-[var(--foreground)]">{wp.project}</div><div className="mt-0.5 text-xs font-bold text-[var(--success)]">{wp.awardAmountLabel}</div></div>)}</div></div>}</Modal>}
    </>
  );
}

// Trend Chart

type TrendDetail = { date:string;label:string;count:number;amount:number;initiated?:number;archived?:number;active?:number;savingsRate?:number|null;projects:Array<{name:string;date:string;department:string;method:string;budgetLabel:string;awardLabel:string;status:string}> };

/**
 * 采购执行趋势（2026-09-16 双节点版）：
 * 主区 = 成交金额发光曲线 + 渐变面积 + 节资率点划线（2026-11-19 新增，0–100% 自底向上映射，
 * 右轴金色 % 刻度；无口径内成交轮的桶断线不内插）；副带 = 立项↑ / 归档↓ 镜像柱 + 在执行净值阶梯线。
 * X 轴桶 = 采购日 ?? 项目立项时间（后端兜底），立项/归档两个节点分别落各自日期的桶。
 */
export function TrendChartPanel({ profile, index, reducedMotion }: { profile: DashboardData; index: number; reducedMotion: boolean }) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.05);
  const [hoveredIdx, setHoveredIdx] = useState<number|null>(null);
  const [activeTrend, setActiveTrend] = useState<TrendDetail|null>(null);
  const cr = useRef<HTMLDivElement>(null);
  const [cw, setCW] = useState(1400);
  useEffect(()=>{const u=()=>{if(cr.current) setCW(cr.current.offsetWidth)};u();window.addEventListener("resize",u);return ()=>window.removeEventListener("resize",u);},[]);

  const S = profile.trendSeries;
  const tc = S.reduce((s,i)=>s+i.count,0);
  const ta = S.reduce((s,i)=>s+i.amount,0);
  const ma = Math.max(...S.map(i=>i.amount),1);
  const mi = Math.max(...S.map(i=>Math.max(i.initiated??0,i.archived??0)),1);
  const mAct = Math.max(...S.map(i=>i.active??0),1);

  const ch=296,lp=52,rp=52,tp=26;
  const mh=118;                      // 主区高（金额曲线）
  const bandHalf=50;                 // 镜像带半高（立项↑/归档↓）
  const cy=tp+mh+bandHalf+14;        // 镜像带中轴 y
  const axisY=cy+bandHalf+8;         // 底部时间栏发丝轴线（刻度悬挂基准）
  const labelY=ch-10;                // 日期标签基线（底部留白 38px：刻度 5px + 标签 10px + 呼吸）
  const caw=cw-lp-rp;
  const dc=S.length||1;
  const lStep=trendLabelStep(dc,caw);// 日期标签抽稀步长（桶距不足 72px 时隔 N 桶显 1）
  // 桶宽随可用轴宽缩放，恒有 bw+gap ≤ caw/dc：日粒度桶多时（实测 95 桶）收窄桶距而非溢出轴宽。
  // 旧钳制 14/6px 使 pitch 恒 20px、总宽超轴约 1.5 倍，右侧数十桶被卡片 overflow-hidden 裁掉
  // ——横轴看似止于 9/21 而数据已到 11/24（2026-11-24 用户报告修复；导出 PDF trendSvg 同款）
  const bw=Math.max(2,Math.min(44,(caw/dc)*0.6));
  const gap=Math.max(1,Math.min(16,bw*0.4));
  const tw=dc*(bw+gap)-gap;
  const sx=lp+Math.max(0,(caw-tw)/2);
  const xc=(i:number)=>sx+i*(bw+gap)+bw/2;
  const amtY=(v:number)=>tp+(1-v/ma)*mh;
  const initH=(v:number)=>Math.max(v>0?3:0,(v/mi)*bandHalf);
  const actY=(v:number)=>cy-(v/mAct)*(bandHalf-8)-4;
  

  // 金额平滑曲线（Catmull-Rom 近似）
  const pts=S.map((item,i)=>({x:xc(i),y:amtY(item.amount)}));
  const lineD=pts.map((p,i)=>i===0?`M ${p.x} ${p.y}`:`C ${pts[i-1].x+(p.x-pts[i-1].x)*0.4} ${pts[i-1].y}, ${p.x-(p.x-pts[i-1].x)*0.4} ${p.y}, ${p.x} ${p.y}`).join(" ");
  const areaD=pts.length?`${lineD} L ${pts[pts.length-1].x} ${tp+mh} L ${pts[0].x} ${tp+mh} Z`:"";
  // 在执行净值阶梯线
  const stepD=S.map((item,i)=>{const x0=xc(i)-(bw+gap)/2,x1=xc(i)+(bw+gap)/2,y=actY(item.active??0);return `${i===0?"M":"L"} ${x0} ${y} L ${x1} ${y}`;}).join(" ");

  // 节资率点划线（2026-11-19）：主区 0–100% 自底向上；null 桶断线，段间不内插
  const rateY=(v:number)=>tp+mh-(Math.min(Math.max(v,0),100)/100)*mh;
  const ratePts=S.map((it,i):{i:number;x:number;y:number;v:number}|null=>it.savingsRate==null?null:{i,x:xc(i),y:rateY(it.savingsRate),v:it.savingsRate});
  const rateSegs:{i:number;x:number;y:number;v:number}[][]=[];
  let rSeg:{i:number;x:number;y:number;v:number}[]=[];
  for(const p of ratePts){if(p){rSeg.push(p);}else if(rSeg.length){rateSegs.push(rSeg);rSeg=[];}}
  if(rSeg.length)rateSegs.push(rSeg);
  const rateD=rateSegs.map(s=>s.map((p,j)=>`${j===0?"M":"L"} ${p.x} ${p.y}`).join(" ")).join(" ");
  const lastRate=[...ratePts].reverse().find(Boolean);

  const hover = hoveredIdx!==null ? S[hoveredIdx] : null;

  return (
    <>
      <motion.div {...{ initial, animate, transition }} className="h-full">
        <section className="wb-panel h-full">
          <div className="wb-panel-header"><div className="flex items-center gap-2.5"><BarChart3 size={15} className="text-[var(--accent)]"/><div><h2 className="text-[0.92rem] font-semibold tracking-[-0.025em] text-[var(--foreground)]">采购趋势</h2><div className="text-xs text-[var(--muted-foreground)]">立项 → 归档 双节点 · 采购数量 · 成交金额与节资率</div></div></div><div className="flex items-center gap-3"><span className="flex items-center gap-1.5 rounded-[8px] border border-[color-mix(in_oklch,var(--accent)_15%,transparent)] bg-[color-mix(in_oklch,var(--accent)_4%,transparent)] px-2.5 py-1 text-xs font-bold text-[var(--accent)]"><span className="h-2 w-2 rounded-[3px] bg-[var(--accent)]"/>{tc}项</span><span className="flex items-center gap-1.5 rounded-[8px] border border-[color-mix(in_oklch,var(--success)_15%,transparent)] bg-[color-mix(in_oklch,var(--success)_4%,transparent)] px-2.5 py-1 text-xs font-bold text-[var(--success)]"><span className="h-2 w-2 rounded-[3px] bg-[var(--success)]"/>{ta.toFixed(1)}万</span></div></div>
          <div ref={cr} className="wb-panel-body"><div className="neu-card-static rounded-[14px] p-3 overflow-hidden">
            <svg width="100%" height={ch} viewBox={`0 0 ${cw} ${ch}`} preserveAspectRatio="xMidYMid meet" className="overflow-visible" role="img" aria-label="采购执行趋势图：横轴为日期，主区为成交金额曲线与节资率点划线，副带为立项/归档数量与在执行净值" onMouseLeave={()=>setHoveredIdx(null)}>
              <defs>
                <linearGradient id="amtLine" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stopColor="oklch(0.63 0.128 247)"/><stop offset="55%" stopColor="oklch(0.58 0.14 164)"/><stop offset="100%" stopColor="oklch(0.6 0.13 175)"/></linearGradient>
                <linearGradient id="amtArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="oklch(0.58 0.14 164 / 0.22)"/><stop offset="100%" stopColor="oklch(0.58 0.14 164 / 0.02)"/></linearGradient>
                <linearGradient id="barUp" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="oklch(0.63 0.128 247)"/><stop offset="100%" stopColor="oklch(0.63 0.128 247 / 0.3)"/></linearGradient>
                <linearGradient id="barDown" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="oklch(0.6 0.13 175 / 0.3)"/><stop offset="100%" stopColor="oklch(0.6 0.13 175)"/></linearGradient>
                <filter id="glowSoft" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="3.2" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
              </defs>

              {/* 主区网格 + 金额刻度（左）/数量刻度（右） */}
              {[0,0.5,1].map((t,i)=>{const y=tp+(1-t)*mh;return <line key={`g-${i}`} x1={lp} y1={y} x2={cw-rp} y2={y} stroke="oklch(0.65 0.03 250 / 0.22)" strokeWidth="1" strokeDasharray={t===0?"none":"3 4"}/>;})}
              {[0,0.5,1].map((t,i)=>{const y=tp+(1-t)*mh;return <text key={`la-${i}`} x={lp-7} y={y+3} textAnchor="end" style={{fontSize:"9px",fill:"oklch(0.6 0.06 250)",fontWeight:"500"}}>{(t*ma).toFixed(0)}万</text>;})}
              {/* 右轴 = 立项/归档柱的数量刻度；顶格带单位「项」，空区间无意义不渲染 */}
              {S.length>0&&[0,0.5,1].map((t,i)=>{const y=cy-(t*mi/1)*(bandHalf);return <text key={`ra-${i}`} x={cw-rp+7} y={y+3} textAnchor="start" style={{fontSize:"9px",fill:"oklch(0.55 0.1 247 / 0.75)",fontWeight:"500"}}>{Math.round(t*mi)}{i===2?"项":""}</text>;})}
              {/* 右轴主区段 = 节资率 % 刻度（金色，2026-11-19）；与下方镜像带数量刻度分区共存 */}
              {[0,0.5,1].map((t,i)=>{const y=tp+(1-t)*mh;return <text key={`rar-${i}`} x={cw-rp+7} y={y+3} textAnchor="start" style={{fontSize:"9px",fill:"oklch(0.72 0.11 80 / 0.85)",fontWeight:"500"}}>{Math.round(t*100)}%{i===2?"率":""}</text>;})}

              {/* 镜像带中轴（时间轴） */}
              <line x1={lp} y1={cy} x2={cw-rp} y2={cy} stroke="oklch(0.6 0.05 250 / 0.4)" strokeWidth="1"/>

              {/* 底部时间栏发丝轴线（2026-09-26 重设计）：收拢镜像带下缘，日期刻度自此处悬挂 */}
              <line x1={lp} y1={axisY} x2={cw-rp} y2={axisY} stroke="oklch(0.6 0.05 250 / 0.3)" strokeWidth="1"/>

              {/* 立项↑ / 归档↓ 镜像柱（双节点） */}
              {S.map((item,i)=>{const x=sx+i*(bw+gap);const ih=initH(item.initiated??0);const ah=initH(item.archived??0);const hot=hoveredIdx===i;const labeled=isTrendLabelShown(i,dc,lStep);const mBnd=isMonthBoundary(i>0?S[i-1].date:null,item.date);return (
                <g key={`node-${i}`} className="cursor-pointer" onMouseEnter={()=>setHoveredIdx(i)} onClick={()=>setActiveTrend(item as TrendDetail)}>
                  {ih>0&&<rect x={x} y={cy-ih} width={bw} height={ih} rx={3} fill="url(#barUp)" opacity={hot?1:0.8} filter={hot?"url(#glowSoft)":undefined} style={{transition:"opacity .2s"}}/>}
                  {ah>0&&<rect x={x} y={cy} width={bw} height={ah} rx={3} fill="url(#barDown)" opacity={hot?1:0.75} filter={hot?"url(#glowSoft)":undefined} style={{transition:"opacity .2s"}}/>}
                  {/* 时间栏刻度：每桶一短刻度；带标签桶加长，换月桶再长一档（长区间里月份切换可辨），悬停染品牌蓝 */}
                  <line x1={x+bw/2} x2={x+bw/2} y1={axisY} y2={axisY+(mBnd?7:labeled||hot?5:3)} stroke={hot?"oklch(0.5 0.12 247)":mBnd?"oklch(0.48 0.05 250 / 0.8)":labeled?"oklch(0.55 0.05 250 / 0.6)":"oklch(0.6 0.04 250 / 0.38)"} strokeWidth="1" style={{transition:"stroke .2s"}}/>
                  {(labeled||hot)&&<text x={x+bw/2} y={labelY} textAnchor="middle" style={{fontSize:"10px",fontVariantNumeric:"tabular-nums",fill:hot?"oklch(0.5 0.12 247)":mBnd?"oklch(0.42 0.03 250)":"oklch(0.55 0.028 244)",fontWeight:hot?"700":mBnd?"600":"500",transition:"fill .2s"}}>{item.label}</text>}
                </g>
              );})}

              {/* 在执行净值阶梯线（累计立项 − 累计归档）+ 末端实点（净值落点） */}
              {stepD&&<path d={stepD} fill="none" stroke="oklch(0.55 0.14 280 / 0.85)" strokeWidth="1.5" strokeDasharray="4 2.5" strokeLinecap="round"/>}
              {stepD&&<circle cx={xc(S.length-1)+(bw+gap)/2} cy={actY(S[S.length-1].active??0)} r={2.6} fill="oklch(0.55 0.14 280)" stroke="oklch(1 0 0 / 0.95)" strokeWidth={1.6}/>}

              {/* 成交金额：发光曲线 + 渐变面积 + 光晕数据点 */}
              {areaD&&<path d={areaD} fill="url(#amtArea)"/>}
              {lineD&&<><path d={lineD} fill="none" stroke="url(#amtLine)" strokeWidth="5" opacity="0.16" strokeLinecap="round" filter="url(#glowSoft)"/><path d={lineD} fill="none" stroke="url(#amtLine)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"/></>}
              {pts.map((p,i)=><circle key={`dot-${i}`} cx={p.x} cy={p.y} r={hoveredIdx===i?5:3} fill="oklch(0.58 0.14 164)" stroke="oklch(1 0 0 / 0.95)" strokeWidth="2" className="cursor-pointer" filter={hoveredIdx===i?"url(#glowSoft)":undefined} onMouseEnter={()=>setHoveredIdx(i)} onClick={()=>setActiveTrend(S[i] as TrendDetail)}/>)}

              {/* 节资率点划线 + 光晕数据点 + 末端值标签（2026-11-19；null 桶已断段） */}
              {rateD&&<path d={rateD} fill="none" stroke="oklch(0.72 0.11 80)" strokeWidth="1.6" strokeDasharray="2 2.5" strokeLinecap="round"/>}
              {rateSegs.flat().map((p)=><circle key={`rdot-${p.i}`} cx={p.x} cy={p.y} r={hoveredIdx===p.i?3.6:2.4} fill="oklch(0.72 0.11 80)" stroke="oklch(1 0 0 / 0.95)" strokeWidth="1.6" className="cursor-pointer" filter={hoveredIdx===p.i?"url(#glowSoft)":undefined} onMouseEnter={()=>setHoveredIdx(p.i)} onClick={()=>setActiveTrend(S[p.i] as TrendDetail)} style={{transition:"r .15s"}}/>)}
              {lastRate&&<text x={lastRate.x+7} y={lastRate.y+3.5} textAnchor={lastRate.x>cw-rp-38?"end":"start"} style={{fontSize:"9.5px",fontWeight:"700",fill:"oklch(0.66 0.11 80)"}}>{lastRate.v}%</text>}

              {/* 空态：区间无任何桶时居中提示（轴/网格保留作上下文） */}
              {S.length===0&&<text x={(lp+cw-rp)/2} y={tp+(axisY-tp)/2} textAnchor="middle" style={{fontSize:"12px",fontWeight:"600",fill:"oklch(0.55 0.028 244)"}}>当前区间暂无采购活动</text>}

              {/* hover 十字线 + 毛玻璃数据卡 */}
              {hoveredIdx!==null&&hover&&<line x1={xc(hoveredIdx)} y1={tp} x2={xc(hoveredIdx)} y2={axisY} stroke="oklch(0.63 0.128 247 / 0.28)" strokeWidth="1" strokeDasharray="3 2"/>}
              {hoveredIdx!==null&&hover&&(()=>{const w=128,h=100;const x=Math.min(Math.max(xc(hoveredIdx)-w/2,lp),cw-rp-w);const y=tp+4;return (
                <g pointerEvents="none">
                  <rect x={x} y={y} width={w} height={h} rx="10" fill="oklch(1 0 0 / 0.92)" stroke="oklch(0.63 0.128 247 / 0.25)" strokeWidth="1"/>
                  <text x={x+11} y={y+19} style={{fontSize:"10px",fontWeight:"700",fill:"oklch(0.35 0.05 258)"}}>{hover.label}</text>
                  <text x={x+11} y={y+37} style={{fontSize:"9.5px",fill:"oklch(0.5 0.04 250)"}}>金额 <tspan style={{fontWeight:"700",fill:"oklch(0.55 0.14 164)"}}>{hover.amount.toFixed(1)}万</tspan></text>
                  <text x={x+11} y={y+52} style={{fontSize:"9.5px",fill:"oklch(0.5 0.04 250)"}}>节资率 <tspan style={{fontWeight:"700",fill:"oklch(0.66 0.11 80)"}}>{hover.savingsRate==null?"—":`${hover.savingsRate}%`}</tspan></text>
                  <text x={x+11} y={y+67} style={{fontSize:"9.5px",fill:"oklch(0.5 0.04 250)"}}>立项 <tspan style={{fontWeight:"700",fill:"oklch(0.55 0.13 247)"}}>{hover.initiated??0}</tspan>　归档 <tspan style={{fontWeight:"700",fill:"oklch(0.6 0.13 175)"}}>{hover.archived??0}</tspan></text>
                  <text x={x+11} y={y+82} style={{fontSize:"9.5px",fill:"oklch(0.5 0.04 250)"}}>采购 <tspan style={{fontWeight:"700",fill:"oklch(0.4 0.05 258)"}}>{hover.count}</tspan>　在执行 <tspan style={{fontWeight:"700",fill:"oklch(0.55 0.14 280)"}}>{hover.active??0}</tspan></text>
                </g>
              );})()}
            </svg>
            <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 mt-1.5">
              <span className="flex items-center gap-1.5 text-xs text-[var(--muted-foreground)]"><span className="h-0.5 w-4 rounded-full" style={{background:"linear-gradient(90deg,oklch(0.63 0.128 247),oklch(0.6 0.13 175))"}}/> 成交金额</span>
              <span className="flex items-center gap-1.5 text-xs text-[var(--muted-foreground)]"><span className="inline-block h-0 w-4 border-t-2 border-dotted" style={{borderColor:"oklch(0.72 0.11 80)"}}/> 节资率</span>
              <span className="flex items-center gap-1.5 text-xs text-[var(--muted-foreground)]"><span className="h-2.5 w-2.5 rounded-[3px] bg-[color-mix(in_oklch,var(--accent)_75%,transparent)]"/> 立项</span>
              <span className="flex items-center gap-1.5 text-xs text-[var(--muted-foreground)]"><span className="h-2.5 w-2.5 rounded-[3px]" style={{background:"oklch(0.6 0.13 175)"}}/> 归档</span>
              <span className="flex items-center gap-1.5 text-xs text-[var(--muted-foreground)]"><span className="inline-block h-0 w-4 border-t-2 border-dashed" style={{borderColor:"oklch(0.55 0.14 280 / 0.85)"}}/> 在执行</span>
            </div>
          </div></div>
        </section>
      </motion.div>
      {activeTrend && <Modal open onClose={()=>setActiveTrend(null)} size="md" title={<span className="flex items-center gap-3"><CalendarRange size={20} className="text-[var(--accent)]"/><span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">{activeTrend.label}</span></span>} description={<span className="flex items-center gap-2 flex-wrap"><span className="text-[11px] font-bold text-[var(--accent)]">采购 {activeTrend.count} 项</span><span className="text-[11px] font-bold text-[color-mix(in_oklch,var(--accent)_80%,black)]">立项 {activeTrend.initiated??0}</span><span className="text-[11px] font-bold" style={{color:"oklch(0.6 0.13 175)"}}>归档 {activeTrend.archived??0}</span><span className="text-[11px] font-bold" style={{color:"oklch(0.55 0.14 280)"}}>在执行 {activeTrend.active??0}</span>{activeTrend.savingsRate!=null&&<span className="text-[11px] font-bold" style={{color:"oklch(0.66 0.11 80)"}}>节资率 {activeTrend.savingsRate}%</span>}<span className="text-xs text-[var(--muted-foreground)]">成交金额 {activeTrend.amount.toFixed(1)}万</span></span>}><div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em] text-[var(--muted-foreground)] mb-2"><FolderKanban size={12}/> 当日项目</div><div className="space-y-1.5">{(activeTrend.projects??[]).map((p,idx)=><div key={idx} className="neu-card-static rounded-[10px] flex items-center gap-3 px-3 py-2"><div className="flex-1 min-w-0"><div className="truncate text-[11px] font-medium text-[var(--foreground)]">{p.name}</div><div className="mt-0.5 flex items-center gap-2 text-xs text-[var(--muted-foreground)]"><span>{p.department}</span><span>·</span><span>{p.method}</span></div></div><div className="text-right shrink-0"><div className="text-xs font-bold text-[var(--foreground)]">{p.awardLabel||p.budgetLabel}</div><div className={`text-xs ${statusColor(p.status)}`}>{p.status}</div></div></div>)}</div></Modal>}
    </>
  );
}

// Department

type DepartmentDetail = { name:string;amount:number;amountLabel:string;completedRate:number;topMethod:string;projectCount?:number;activeCount?:number;activeProjects?:Array<{name:string;date:string;method:string;stage:string;budgetLabel:string}>;projects:Array<{name:string;date:string;method:string;budgetLabel:string;awardLabel:string;status:string}> };
const DBC = ["var(--accent)","var(--success)","var(--warning)","oklch(0.55 0.14 280)","var(--danger)","oklch(0.55 0.12 175)"];

export function DepartmentPanel({ profile, index, reducedMotion, companyView }: { profile: DashboardData; index: number; reducedMotion: boolean; companyView?: boolean }) {
  const { initial, animate, transition } = fadeIn(index, reducedMotion, 0.05);
  // 2026-12-17 用户裁定：admin+全部公司 → 各公司采购分布（消费既有 companyStats——2026-11-17
  // 视角迁移裁定只落了后端，前端从未切换）；单公司视野维持部门维度
  const stats = companyView ? profile.companyStats : profile.departmentStats;
  const maxAmt = Math.max(...stats.map(d=>d.amount),1); void maxAmt; // 已改总合计口径（保留变量防下钻引用断链）
  const totalAmt = stats.reduce((s,d)=>s+d.amount,0);
  const [ad, setAd] = useState<DepartmentDetail|null>(null);
  const depts = stats.slice(0,6);


  return (
    <>
      <motion.div {...{ initial, animate, transition }} className="h-full">
        <section className="wb-panel h-full">
          <div className="wb-panel-header"><h2 className="text-[0.92rem] font-semibold tracking-[-0.025em] text-[var(--foreground)]">{companyView ? "各公司采购分布" : "各部门采购分布"}</h2></div>
          <div className="wb-panel-body space-y-2">
            {depts.map((d,i)=>{const sh=(d.amount/totalAmt)*100; const pct=sh; // 2026-11-17 用户裁定：条以总成交金额为满值（=占比），榜首不再满格
              const c=DBC[i];
              return <button key={d.name} onClick={()=>setAd(d as DepartmentDetail)} className="wb-list-item group w-full text-left !border-none !px-0 !py-1" style={{"--item-accent":c} as React.CSSProperties}>
                <div className="mb-1 flex items-center justify-between"><div className="flex items-center gap-2"><span className="flex h-4 w-4 items-center justify-center rounded-[4px] border border-white/50 bg-white/60 text-[10px] font-bold text-[var(--muted-foreground)]">{i+1}</span><span className="text-[11px] font-medium text-[var(--foreground)]">{d.name}</span></div><div className="flex items-center gap-2"><span className="text-xs text-[var(--muted-foreground)]">{sh.toFixed(0)}%</span><span className="text-[11px] font-bold text-[var(--foreground)]">{d.amountLabel}</span></div></div>
                <div className="h-1.5 overflow-hidden rounded-full bg-[color-mix(in_oklch,var(--muted-foreground)_12%,transparent)]"><div className="h-full rounded-full transition-all duration-700" style={{width:`${pct}%`,backgroundColor:c}}/></div>
                <div className="mt-0.5 flex items-center justify-between"><span className="text-xs text-[var(--muted-foreground)]">完成率 {d.completedRate}%</span><span className={`h-1 w-1 rounded-full ${d.completedRate>=80?"bg-[var(--success)]":d.completedRate>=60?"bg-[var(--warning)]":"bg-[var(--danger)]"}`}/></div>
              </button>;
            })}
          </div>
        </section>
      </motion.div>
      {ad && <Modal open onClose={()=>setAd(null)} size="md" title={<span className="flex items-center gap-3"><FolderKanban size={20} className="text-[var(--accent)]"/><span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">{ad.name}</span></span>} description={<span className="flex items-center gap-2"><span className="text-[11px] font-bold text-[var(--accent)]">{ad.amountLabel}</span><span className="text-xs text-[var(--muted-foreground)]">采购金额（成交计成交额、未成交计预算）</span></span>}><div className="grid grid-cols-3 gap-2 mb-4">{[{l:"完成率",v:`${ad.completedRate}%`,c:"var(--accent)"},{l:"项目数",v:(ad.projectCount ?? (ad.projects??[]).length) + (ad.activeCount ?? 0),c:"var(--success)"},{l:"主要方式",v:ad.topMethod??"-",c:"var(--warning)"}].map((s,i)=><div key={i} className="neu-card-static rounded-[12px] px-3 py-2 text-center"><div className="text-xs uppercase tracking-[0.1em] text-[var(--muted-foreground)]">{s.l}</div><div className="mt-1 text-[14px] font-bold" style={{color:s.c}}>{s.v}</div></div>)}</div>{(ad.activeProjects??[]).length>0&&<><div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em] text-[var(--muted-foreground)] mb-2"><Clock size={12}/> 进行中项目 · {ad.activeCount ?? ad.activeProjects!.length}</div><div className="space-y-1.5 mb-4 max-h-[220px] overflow-y-auto">{(ad.activeProjects??[]).map((p,idx)=><div key={`a-${idx}`} className="neu-card-static rounded-[10px] flex items-center gap-3 px-3 py-2"><div className="flex-1 min-w-0"><div className="truncate text-[11px] font-medium text-[var(--foreground)]">{p.name}</div><div className="mt-0.5 flex items-center gap-2 text-xs text-[var(--muted-foreground)]"><span>{p.date||"—"}</span><span>·</span><span>{p.method}</span></div></div><div className="text-right shrink-0"><div className="text-xs font-bold text-[var(--foreground)]">{p.budgetLabel}</div><span className="text-xs font-semibold text-[var(--accent)]">{p.stage?`进行中 · ${PMI_STAGE_LABEL[p.stage] ?? p.stage}`:"进行中"}</span></div></div>)}</div></>}<div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em] text-[var(--muted-foreground)] mb-2"><BarChart3 size={12}/> 采购项目 · {ad.projectCount ?? (ad.projects??[]).length}</div><div className="space-y-1.5 max-h-[320px] overflow-y-auto">{(ad.projects??[]).map((p,idx)=><div key={idx} className="neu-card-static rounded-[10px] flex items-center gap-3 px-3 py-2"><div className="flex-1 min-w-0"><div className="truncate text-[11px] font-medium text-[var(--foreground)]">{p.name}</div><div className="mt-0.5 flex items-center gap-2 text-xs text-[var(--muted-foreground)]"><span>{p.date}</span><span>·</span><span>{p.method}</span></div></div><div className="text-right shrink-0"><div className="text-xs font-bold text-[var(--foreground)]">{p.awardLabel||p.budgetLabel}</div><div className={`text-xs ${statusColor(p.status)}`}>{p.status}</div></div></div>)}</div></Modal>}
    </>
  );
}

// Main

type DashboardHomeProps = { currentUserRole: AuthRole };

export function DashboardHome({ currentUserRole }: DashboardHomeProps) {
  const reducedMotion = useReducedMotion()??false;
  const [data,setData] = useState<DashboardData|null>(null);
  const [loading,setLoading] = useState(true);
  const [loadErr,setLoadErr] = useState<string|null>(null);
  const [analysis,setAnalysis] = useState<DashboardAnalysisResult|null>(null);
  const [alLoading,setAlLoading] = useState(false);
  const [alErr,setAlErr] = useState<string|null>(null);
  // 当前 data 的归属公司视野（2026-11-12 稳健轮）：生成效应核对 dataCompanyId===companyId
  // 才放行——否则换公司瞬间（缓存 miss + 新 stats 未返回）会用旧公司数据生成并存进
  // 新公司的服务端缓存键（scope 派生键），新公司缓存被旧视角内容污染
  const [dataCompanyId,setDataCompanyId] = useState<string|null>(null);
  const [showDP,setShowDP] = useState(false);
  const [startDate,setStartDate] = useState("");
  const [endDate,setEndDate] = useState("");
  const [companyId,setCompanyId] = useState("all");
  const [reportOpen,setReportOpen] = useState(false); // 导出汇报材料弹窗（2026-11-17）
  const dateBtnRef = useRef<HTMLButtonElement>(null);
  // 全部公司视野（2026-12-17 用户裁定）：admin 且选「全部公司」时，节资率排行/供应商集中度/
  // 项目规模/采购方式分布/部门分布五个分析区换公司维度呈现（行级标注公司、分布切 companyStats）
  const companyView = currentUserRole === 'admin' && companyId === 'all';

  useEffect(()=>{setCompanyId(readInitialCompanyId());},[]);

  const bap = useCallback((d:DashboardData):DashboardAnalysisPayload=>({
    rangeLabel:d.range.startDate&&d.range.endDate?`${d.range.startDate} ~ ${d.range.endDate}（区间末端尚未开标的项目为正常在途采购，不属于异常或风险）`:"全部（尚未开标的项目为正常在途采购，不属于异常或风险）",
    startDate:d.range.startDate??"",endDate:d.range.endDate??"",
    summary:{totalCount:d.summary.totalCount,completedCount:d.summary.completedCount,abnormalCount:d.summary.abnormalCount,totalBudget:d.summary.totalBudgetLabel,totalAward:d.summary.totalAwardLabel,totalSavings:d.summary.totalSavingsLabel},
    trendSeries:d.trendSeries.map(t=>({label:t.label,count:t.count,amount:t.amount})),
    departmentStats:d.departmentStats.map(x=>({name:x.name,amount:x.amountLabel})),
    methodStats:d.methodStats.map(m=>({name:m.name,share:`${m.share}%`})),
    attachmentProgress:d.attachmentProgress.map(a=>({label:a.label,rate:`${a.rate}%`})),
    supplierStats:d.supplierStats.map(s=>({name:s.name,participatedCount:s.participatedCount,winCount:s.winCount,awardAmount:s.awardAmountLabel})),
    resultStats:d.resultStats.map(r=>({label:r.label,count:r.count,amount:r.amountLabel})),
    nonAwardReasons:d.nonAwardReasons.map(n=>({label:n.label,count:n.count,detail:n.detail})),
    riskProjects:d.riskProjects.map(r=>({project:r.project,department:r.department,reason:r.reason,pendingDays:r.pendingDays,severity:r.severity})),
  }),[]);

  // 综合分析（2026-11-10 用户裁定）：服务端缓存即时提取——每公司视野存最新一份，
  // 数据指纹未变不再请求 LLM；单公司/全部 miss 时自动生成，多公司 miss 只提示手动
  // 「开始分析」不自动跑。缓存读取挂载/换公司/换区间即行、与统计数据并行
  // （2026-11-11：GET 实测毫秒级，此前串在 stats 聚合查询之后才显得「不秒开」）
  const validCache = (r?: DashboardAnalysisResult | null): r is DashboardAnalysisResult =>
    !!r && Array.isArray(r.highlights) && Array.isArray(r.concerns) && Array.isArray(r.suggestions);

  // 缓存检查门闩（2026-11-12 用户实录竞态修复）：生成效应必须等缓存检查收口再判
  // analysis——否则 stats 与缓存 GET 并行时，stats 先到、analysis 仍空 → 误判 miss
  // 直接起 POST，缓存命中被浪费，来回切页每次都「重新生成」
  const [cacheChecked, setCacheChecked] = useState(false);

  const readAnalysisCache = useCallback(async () => {
    setCacheChecked(false);
    try {
      const c = await fetchDashboardAnalysisCache(companyId, startDate || undefined, endDate || undefined);
      if (c.hit && validCache(c.result)) { setAnalysis(c.result); setAlErr(null); setCacheChecked(true); return; }
    } catch { /* 缓存接口失败走生成路径 */ }
    setAnalysis(null); // miss：清位待生成（多公司由生成 effect 跳过、走手动提示）
    setCacheChecked(true);
  }, [companyId, startDate, endDate]);

  useEffect(() => { void readAnalysisCache(); }, [readAnalysisCache]);

  // miss 后自动生成：需 stats 组装 payload，等 data 就绪（且归属公司与当前视野一致）
  // + 缓存检查收口即跑；多公司不自动
  useEffect(() => {
    if (!data || dataCompanyId !== companyId || !cacheChecked || companyId.includes(",") || analysis || alLoading) return;
    void (async () => {
      setAlErr(null); setAlLoading(true);
      try { const r = await fetchDashboardAnalysis(bap(data), companyId); setAnalysis(r); }
      catch (err) { setAlErr(userFacingMessage(err, "分析请求失败，请稍后重试")); }
      finally { setAlLoading(false); }
    })();
  }, [data, cacheChecked, companyId, analysis, alLoading, bap]);

  // 手动「开始分析/重新分析」：无视缓存直接生成
  const forceAnalysis = useCallback(async () => {
    if (!data) return;
    setAnalysis(null); setAlErr(null); setAlLoading(true);
    try { const r = await fetchDashboardAnalysis(bap(data), companyId); setAnalysis(r); }
    catch (err) { setAlErr(userFacingMessage(err, "分析请求失败，请稍后重试")); }
    finally { setAlLoading(false); }
  }, [data, bap, companyId]);

  const suppliers:SupplierDetail[]=useMemo(()=>{if(!data)return[];return data.supplierStats.map(s=>({...s,id:s.name}));},[data]);

  // 注意 ld 不再 setAnalysis(null)（2026-11-12 竞态修复）：分析生命周期归缓存读取/
  // 生成效应管（公司/区间变化由其 deps 自动重置）——ld 迟到完成时清分析会把
  // 已命中的缓存内容抹掉、再触发一次误生成
  const ld = useCallback(async(s?:string,e?:string,c?:string)=>{setLoading(true);setLoadErr(null);try{const d=await fetchDashboardData(s,e,c);setData(d);setDataCompanyId(c??"all");}catch(err){setLoadErr(userFacingMessage(err, "加载仪表盘数据失败"));}finally{setLoading(false);}},[],);
  useEffect(()=>{ld();},[ld]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(()=>{ld(startDate||undefined,endDate||undefined,companyId);},[companyId]);

  const hadr = useCallback(()=>{ld(startDate||undefined,endDate||undefined,companyId);setShowDP(false);},[startDate,endDate,companyId,ld]);
  const hrdr = useCallback(()=>{setStartDate("");setEndDate("");ld(undefined,undefined,companyId);setShowDP(false);},[ld,companyId]); // R6-6①：重置日期不能丢公司筛选（此前裸调 ld() 后端回落全部公司，选择器却仍显示公司 A）

  // 快捷日期即点即用（2026-09-28 审计 P2：此前只 set 状态不触发加载，点完必须再点"应用"）
  const applyQuick=useCallback((s:string,e:string)=>{setStartDate(s);setEndDate(e);ld(s,e,companyId);setShowDP(false);},[ld,companyId]);
  const dp = {
    tm:()=>{const d=new Date(),y=d.getFullYear(),m=d.getMonth()+1,ld2=new Date(y,m,0).getDate();applyQuick(`${y}-${String(m).padStart(2,"0")}-01`,`${y}-${String(m).padStart(2,"0")}-${ld2}`);},
    tq:()=>{const d=new Date(),y=d.getFullYear(),q=Math.floor(d.getMonth()/3),sm=q*3+1,em=q*3+3,ld2=new Date(y,em,0).getDate();applyQuick(`${y}-${String(sm).padStart(2,"0")}-01`,`${y}-${String(em).padStart(2,"0")}-${ld2}`);},
    fh:()=>{const y=new Date().getFullYear();applyQuick(`${y}-01-01`,`${y}-06-30`);},
    fy:()=>{const y=new Date().getFullYear();applyQuick(`${y}-01-01`,`${y}-12-31`);},
    lm:()=>{const d=new Date();d.setMonth(d.getMonth()-1);const y=d.getFullYear(),m=d.getMonth()+1,ld2=new Date(y,m,0).getDate();applyQuick(`${y}-${String(m).padStart(2,"0")}-01`,`${y}-${String(m).padStart(2,"0")}-${ld2}`);},
    lq:()=>{const d=new Date(),y=d.getFullYear(),q=Math.floor(d.getMonth()/3);if(q===0){applyQuick(`${y-1}-10-01`,`${y-1}-12-31`);}else{const sm=(q-1)*3+1,em=q*3,ld2=new Date(y,em,0).getDate();applyQuick(`${y}-${String(sm).padStart(2,"0")}-01`,`${y}-${String(em).padStart(2,"0")}-${ld2}`);}},
  };

  // 旧「data 到位即 hra」效应已由上方缓存并行读取 + miss 生成效应取代（2026-11-11）

  // 错误态先于加载态判断（2026-09-28 审计 P1：此前 loading||!data 在前，请求失败时 data
  // 恒 null，页面永远停在"加载中"，错误卡不可达；重试按钮也未接 ld，点了会永久转圈）
  if(loadErr)return <div className="flex h-[60vh] items-center justify-center"><div className="neu-card-static flex flex-col items-center gap-4 px-8 py-10 text-center"><p className="text-sm font-semibold text-[var(--danger)]">数据加载失败</p><p className="text-xs text-[var(--muted-foreground)]">{loadErr}</p><button type="button" onClick={()=>{ld(startDate||undefined,endDate||undefined,companyId);}} className="neu-btn-primary">刷新</button></div></div>;
  if(loading||!data)return <div className="flex h-[60vh] items-center justify-center"><div className="flex flex-col items-center gap-3"><div className="h-8 w-8 animate-spin rounded-full border-2 border-[color-mix(in_oklch,var(--accent)_30%,transparent)] border-t-[var(--accent)]"/><span className="text-sm text-[var(--muted-foreground)]">加载中…</span></div></div>;

  const cr = (data.summary.completedCount/Math.max(data.summary.totalCount,1))*100;
  const sr = (data.summary.totalSavings/Math.max(data.summary.awardedBudget,1))*100;
  const { initial:ci, animate:ca, transition:ct } = fadeIn(0, reducedMotion, 0.04);

  return <>
    <motion.div animate={reducedMotion?undefined:{opacity:1}} transition={{duration:0.28,ease:easeOutQuint}}>
      {/* page-hero 标题卡（对标采购进度设计） */}
      <motion.div {...{initial:ci,animate:ca,transition:ct}} className="page-hero mb-3">
        <div className="flex items-center justify-between gap-4">
          <div className="page-hero__left">
            <div className="page-hero__icon"><BarChart3 size={20} strokeWidth={1.8}/></div>
            <div className="min-w-0">
              <div className="page-hero__title">采购中心仪表盘</div>
              <div className="page-hero__sub">汇总采购业务核心指标与近期动态</div>
            </div>
          </div>
          <div className="page-hero__right">
            <StatusBadge tone="blue">共 {data.summary.totalCount} 项</StatusBadge>
            {data.summary.abnormalCount > 0 && (
              <StatusBadge tone="orange">异常 {data.summary.abnormalCount}</StatusBadge>
            )}
            {/* 计数口径=采购轮次（2026-11-10 用户裁定：数据库与台账一致——原 PMI 已归档
                项目计数在无归档项目的库上恒 0，与页面内容断桥） */}
            <CompanySelect value={companyId} onChange={setCompanyId} countMode="rounds"/>
            <div className="relative">
              {showDP && <div className="fixed inset-0 z-[999]" onClick={()=>setShowDP(false)}/>}
              <button ref={dateBtnRef} onClick={()=>setShowDP(!showDP)} className="neu-btn-soft !h-[36px] !px-3.5 !text-xs flex items-center gap-1.5"><CalendarRange size={13}/> {data.range.startDate??"起始"} ~ {data.range.endDate??"至今"}</button>
              {/* 导出汇报材料（2026-11-17 用户裁定）：HTML 窗口展示+打印；AI 总述+多维度图表带说明 */}
              <button onClick={()=>setReportOpen(true)} className="neu-btn-soft ml-2 !h-[36px] !px-3.5 !text-xs flex items-center gap-1.5"><FileDown size={13}/> 导出汇报材料</button>
              {showDP && createPortal(
                <div className="neu-pop fixed z-[1000] w-[288px] rounded-[18px] p-5" style={{top: (dateBtnRef.current?.getBoundingClientRect().bottom ?? 120) + 8, right: window.innerWidth - (dateBtnRef.current?.getBoundingClientRect().right ?? window.innerWidth - 16)}}>
                <div className="text-xs font-semibold uppercase tracking-[0.1em] text-[var(--muted-foreground)] mb-2">快捷选择</div>
                <div className="grid grid-cols-3 gap-1.5 mb-3">
                  {(["tm","tq","fh","fy","lm","lq"] as const).map(k=><button key={k} onClick={()=>dp[k]()} className="neu-btn-xs !px-2 !py-1 !text-[10px]">{{tm:"本月",tq:"本季度",fh:"上半年",fy:"全年",lm:"上月",lq:"上季度"}[k]}</button>)}
                </div>
                <hr className="wb-section-rule"/>
                <div className="text-xs font-semibold uppercase tracking-[0.1em] text-[var(--muted-foreground)] mb-2 mt-3">自定义范围</div>
                <div className="grid grid-cols-2 gap-2 mb-3"><div><label className="text-xs text-[var(--muted-foreground)] mb-1 block">起始</label><input type="date" value={startDate} onChange={e=>setStartDate(e.target.value)} className="neu-input !h-[32px] !text-[10px] !px-2"/></div><div><label className="text-xs text-[var(--muted-foreground)] mb-1 block">结束</label><input type="date" value={endDate} onChange={e=>setEndDate(e.target.value)} className="neu-input !h-[32px] !text-[10px] !px-2"/></div></div>
                <div className="flex items-center justify-between"><button onClick={hrdr} className="neu-btn-soft !py-1 !px-3 !text-[10px]">重置</button><button onClick={hadr} className="neu-btn-primary !h-[32px] !text-[10px] !px-3">应用</button></div>
              </div>,
                document.body
              )}
            </div>
          </div>
        </div>

        <div style={{ borderTop: "1px solid oklch(0.6 0.04 258 / 0.16)", paddingTop: "1rem" }}>

        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-8 items-stretch gap-2.5">
          <KpiCard label="预算总金额" value={data.summary.totalBudgetLabel} signal="normal" index={1} reducedMotion={reducedMotion}/>
          <KpiCard label="未成交预算" value={data.summary.pendingBudgetLabel} signal={data.summary.pendingBudget>0?"warning":"normal"} index={2} reducedMotion={reducedMotion}/>
          <KpiCard label="已成交预算" value={data.summary.awardedBudgetLabel} signal="success" index={3} reducedMotion={reducedMotion}/>
          <KpiCard label="成交总额" value={data.summary.totalAwardLabel} signal="normal" index={4} reducedMotion={reducedMotion} showDivider="right"/>
          <KpiCard label="节约资金" value={data.summary.totalSavingsLabel} signal={data.summary.totalSavings>0?"success":"normal"} index={5} reducedMotion={reducedMotion}/>
          <KpiCard label="节资率" value={`${sr.toFixed(1)}%`} signal={sr>5?"success":"warning"} index={6} reducedMotion={reducedMotion} showDivider="right"/>
          <KpiCard label="已成交项目" value={`${data.summary.completedCount}/${data.summary.totalCount}`} index={7} reducedMotion={reducedMotion}/>
          <KpiCard label="项目推进率" value={`${cr.toFixed(0)}%`} signal={cr>=70?"success":cr>=50?"warning":"danger"} index={8} reducedMotion={reducedMotion}/>
        </div>
        </div>
      </motion.div>
      {/* 供应商集中度与节资排行等宽（2026-11-18 用户裁定）：三列 2fr_1fr_1fr。
          companyView（2026-12-17 用户裁定）：admin+全部公司时五个分析区换公司维度呈现 */}
      <div className="mb-3 grid grid-cols-1 items-stretch gap-2 md:grid-cols-2 lg:grid-cols-[2fr_1fr_1fr]">
        <div className="flex h-full flex-col min-h-[280px] md:min-h-[300px]"><IntelligencePanel analysis={analysis} loading={alLoading} error={alErr} onRefresh={()=>void forceAnalysis()} index={7} reducedMotion={reducedMotion} manualPrompt={companyId.includes(",")}/></div>
        <div className="flex h-full flex-col min-h-[280px] md:min-h-[300px]"><SavingsRankingPanel items={data.savingsRanking as SavingsRankingItem[]} index={8} reducedMotion={reducedMotion} companyView={companyView}/></div>
        <div className="flex h-full flex-col min-h-[280px] md:min-h-[300px] md:col-span-2 lg:col-span-1"><SupplierConcentrationPanel profile={data} index={9} reducedMotion={reducedMotion} companyView={companyView}/></div>
      </div>
      <div className="mb-3 grid grid-cols-1 items-stretch gap-2 md:grid-cols-2 lg:grid-cols-3">
        <div className="min-h-[280px]"><ProjectScalePanel profile={data} index={10} reducedMotion={reducedMotion} companyView={companyView}/></div>
        <div className="min-h-[280px]"><MethodPieChartPanel profile={data} index={11} reducedMotion={reducedMotion} companyView={companyView}/></div>
        <div className="min-h-[280px]"><DepartmentPanel profile={data} index={14} reducedMotion={reducedMotion} companyView={companyView}/></div>
      </div>
      {data && <ReportMaterialModal open={reportOpen} onClose={()=>setReportOpen(false)} data={data} companyId={companyId} currentUserRole={currentUserRole}/>}
      <TrendChartPanel profile={data} index={15} reducedMotion={reducedMotion}/>
    </motion.div>
  </>;
}
