"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookOpen, Check, ChevronDown, ClipboardCheck, FileSpreadsheet, Loader2, Network, PencilLine, Search, Send,
} from "lucide-react";
import { Modal } from "@/components/workbench";
import { SasacPublishDialog } from "@/components/procurements/sasac-publish-dialog";
import { Cell, SelectCell, YesNoCell } from "@/components/procurements/sasac-cells";
import { type SasacProjectRow, type SasacSupplierRow } from "@/lib/api/procurements";
import { fetchSasacExtract, fetchShuiliSettings, type SasacShuiliExtract, type SasacShuiliSettings } from "@/lib/api/sasac";
import { SHUILI_TABLE_DEFS, type SasacProfile, type ShuiliTableKey } from "@/lib/sasac-publish";
import { ShuiliTable } from "@/components/procurements/sasac-shuili-table";
import { exportSasacZip, exportShuiliZip, PROJECT_FIELDS, SUPPLIER_FIELDS } from "@/lib/sasac-zip-export";
import { saveSasacOverride, type SasacPublishScope } from "@/lib/api/sasac";
import { toast } from "sonner";
import { SASAC_INDICATORS } from "@/lib/data/sasac-indicators";
import { PROCUREMENT_METHODS, PROCUREMENT_CATEGORY_OPTIONS } from "@/lib/types/project-management";
import { SASAC_UNITS } from "@/lib/data/sasac-units";
import { NeuSelect } from '@/components/workbench';
import { userFacingMessage } from '@water-erp/client';

/**
 * 国资监管九大领域业务数据指标库·采购领域提取（2026-09-16，表格版）。
 * 三分区 tab：采购项目（17+1 指标列）/ 供应商（7 指标列）/ 采购组织结构树（待确认，留空）。
 * 表格形态：行=记录、列=指标；双行表头（指标分组 + 指标名）；单元格内联编辑；
 * 空值=待补录（琥珀底提示）、修改过的单元格标品牌蓝。补录值改写即存（2026-12-01 用户裁定「改写的值必须保存」）：
 * 按行合并到 sasac_row_overrides，提取时自动合并——手动发布与归档/定时自动发布同源。
 */

/** 过程信息步骤色板：序号 1-8 各一色（oklch 色相环，超 8 循环）；文字编号/编码全量显示，禁止截断 */
const STEP_COLORS = [
  "oklch(0.55 0.14 247)", // 1 蓝
  "oklch(0.55 0.12 190)", // 2 青
  "oklch(0.55 0.14 164)", // 3 绿
  "oklch(0.62 0.13 75)",  // 4 琥珀
  "oklch(0.62 0.15 45)",  // 5 橙
  "oklch(0.58 0.15 25)",  // 6 赭红
  "oklch(0.55 0.14 290)", // 7 紫
  "oklch(0.5 0.1 265)",   // 8 靛
];

const GROUP_TINT: Record<string, string> = {
  基础信息: "oklch(0.63 0.128 247 / 0.07)",
  "金额与日期": "oklch(0.55 0.14 164 / 0.07)",
  合规检查: "oklch(0.72 0.13 75 / 0.08)",
  成交供应商: "oklch(0.55 0.14 280 / 0.06)",
  过程信息: "oklch(0.6 0.13 175 / 0.07)",
};

/** 可选指标选项集（2026-09-17）：方式/类别与项目管理统一口径（lib/types/project-management）；发布形式=公告/邀请 */
const METHOD_OPTIONS = [...PROCUREMENT_METHODS];
const CATEGORY_OPTIONS = PROCUREMENT_CATEGORY_OPTIONS;
const PUBLISH_FORM_OPTIONS = ["公告公示", "供应商邀请"];

type TabKey = "projects" | "suppliers" | "org" | ShuiliTableKey;

/** 数据范围固定「全部公司」（2026-12-02 用户裁定「一起改」）：监管报送是集团口径，与归档/每日自动发布、对接信息里的
 *  「发布记录」、对方缺省拉取（不带 ?companyId=）四处同口径。此前跟着台账页公司选择器走——选着某家公司点发布就落成公司范围
 *  版本，界面「最近发布」有值而对方不带参数取不到（生产实录）。?companyId= 只留在接口层，界面不再产生公司范围版本。 */
export function SasacExtractModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 报送口径（2026-12-01 用户裁定「做成国资委和水利厅两个部分」）：切换即重新提取，各自的表格与格式独立
  const [profile, setProfile] = useState<SasacProfile>("SASAC");
  const [tab, setTab] = useState<TabKey>("projects");
  const [shuili, setShuili] = useState<SasacShuiliExtract | null>(null);
  /** 水利厅设置只读缓存（导出 Excel 用是否格式）；维护入口在「发送监管平台 → 对接信息」页签 */
  const [shuiliSettings, setShuiliSettings] = useState<SasacShuiliSettings | null>(null);
  const [projects, setProjects] = useState<SasacProjectRow[]>([]);
  const [suppliers, setSuppliers] = useState<SasacSupplierRow[]>([]);
  /** 内置组织结构树（2026-12-17 用户裁定：集团全级次名单两级平铺，服务端提取返回）——
   *  org 分区展示、发布载荷与分单位导出共用；name 仅展示用 */
  const [orgRows, setOrgRows] = useState<Array<{ name?: string; creditCode: string; purchaserId: string; parentId: string; groupId: string }>>([]);
  const [dirtyIds, setDirtyIds] = useState<Set<string>>(new Set());
  const [sheetOpen, setSheetOpen] = useState(false);
  const [publishScope, setPublishScope] = useState<SasacPublishScope | null>(null);

  // 分组带标签「屏幕居中」：横向滚动时实时钉在可视区中央（纯 CSS sticky 百分比相对表格宽，做不到）
  const scrollerRef = useRef<HTMLDivElement>(null);
  const centerBands = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const bands = el.querySelectorAll<HTMLElement>(".sasac-band");
    if (!bands.length) return;
    const half = el.clientWidth / 2;
    const max = el.scrollWidth;
    bands.forEach((b) => {
      const w = b.offsetWidth;
      // x 为表格坐标系（span 锚在表格左缘）：可视区中心 = scrollLeft + clientWidth/2，两端 clamp
      const x = Math.min(Math.max(el.scrollLeft + half, w / 2), Math.max(max - half, w / 2));
      b.style.transform = `translateX(${x}px) translateX(-50%)`;
    });
  }, []);
  useEffect(() => { centerBands(); }, [centerBands, tab, projects, suppliers, loading, open]);
  // 原生监听：用户滚动/程序化滚动/触摸板全覆盖（React 合成 onScroll 在部分程序化滚动下不触发）
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    let raf = 0;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(centerBands);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [centerBands, tab, loading, open]);

  // 补录保存：同一行连续改动 600ms 内合并为一次写；关闭弹窗时立即冲刷未落盘的改动
  const overrideTimers = useRef<Map<string, number>>(new Map());
  const pendingValues = useRef<Map<string, Record<string, unknown>>>(new Map());
  const flushOverride = (k: string, table: string, rowId: string) => {
    const values = pendingValues.current.get(k);
    pendingValues.current.delete(k);
    if (!values || Object.keys(values).length === 0) return;
    void saveSasacOverride(table, rowId, values).catch((e: unknown) =>
      toast.error(userFacingMessage(e, "补录保存失败")));
  };
  const queueOverride = (table: string, rowId: string, values: Record<string, unknown>) => {
    const k = `${table}:${rowId}`;
    pendingValues.current.set(k, { ...(pendingValues.current.get(k) ?? {}), ...values });
    const prev = overrideTimers.current.get(k);
    if (prev !== undefined) window.clearTimeout(prev);
    overrideTimers.current.set(
      k,
      window.setTimeout(() => {
        overrideTimers.current.delete(k);
        flushOverride(k, table, rowId);
      }, 600),
    );
  };
  /** 冲刷全部未落盘的补录（返回可等待的 Promise；卸载时不等待） */
  const flushAllOverrides = async () => {
    const jobs: Promise<unknown>[] = [];
    overrideTimers.current.forEach((t, k) => {
      window.clearTimeout(t);
      const [table, rowId] = k.split(":") as [string, string];
      const values = pendingValues.current.get(k);
      pendingValues.current.delete(k);
      overrideTimers.current.delete(k);
      if (!values || Object.keys(values).length === 0) return;
      jobs.push(
        saveSasacOverride(table, rowId, values).catch((e: unknown) =>
          toast.error(userFacingMessage(e, "补录保存失败"))),
      );
    });
    await Promise.all(jobs);
  };
  useEffect(() => () => { void flushAllOverrides(); }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    // 重新提取前先把 600ms 防抖窗内未落盘的补录立刻写完——否则提取回来的是旧值，用户刚改的内容看着像丢了
    await flushAllOverrides();
    try {
      const r = await fetchSasacExtract(undefined, profile);
      if (profile === "SHUILI") {
        setShuili(r);
        setShuiliSettings(await fetchShuiliSettings().catch(() => null));
      } else {
        const base = r as unknown as { projects?: SasacProjectRow[]; suppliers?: SasacSupplierRow[]; orgTree?: { items?: Array<{ name?: string; creditCode: string; purchaserId: string; parentId: string; groupId: string }> } };
        setProjects(base.projects ?? []);
        setSuppliers(base.suppliers ?? []);
        setOrgRows(base.orgTree?.items ?? []);
      }
      setDirtyIds(new Set());
    } catch (e) {
      setError(userFacingMessage(e, "提取失败"));
    } finally {
      setLoading(false);
    }
  }, [profile]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);
  const [companyNames, setCompanyNames] = useState<string[]>([]);
  useEffect(() => {
    setCompanyNames(SASAC_UNITS.map((u) => u.name)); // 集团全级次企业名单（62 家，含 18 位代码）
  }, []);

  const markDirty = (id: string) => setDirtyIds((prev) => new Set(prev).add(id));
  /** 导出（2026-12-17 用户裁定：导出压缩包，各分公司数据单独一个 Excel、每公司三 sheet）：
   *  国资委=采购项目按单位预填，供应商/组织结构树两 sheet 留空由各公司录入；水利厅=三表按
   *  单位归属一司一文件。取当前会话数据（含人工补录）。构建在 lib/sasac-zip-export.ts（样式同原单文件导出）。 */
  const exportExcel = () => {
    const done = (name: string) => toast.success(`已导出：${name}`);
    const fail = (e: unknown) => toast.error(userFacingMessage(e, "导出失败，请重试"));
    if (profile === "SHUILI") {
      if (shuili) void exportShuiliZip(
        { shuiliProjects: shuili.shuiliProjects, shuiliProcess: shuili.shuiliProcess, shuiliSuppliers: shuili.shuiliSuppliers },
        shuiliSettings?.yesNoMode ?? "YN",
      ).then(done, fail);
      return;
    }
    void exportSasacZip(projects, orgRows).then(done, fail);
  };


  const patchProject = (id: string, key: keyof SasacProjectRow, v: string) => {
    const value = key.includes("Amount") && v !== "" ? Number(v) : v;
    const linked = key === "purchaserName" ? SASAC_UNITS.find((u) => u.name === v)?.code ?? "" : undefined;
    setProjects((prev) =>
      prev.map((p) => {
        if (p.id !== id) return p;
        const next = { ...p, [key]: value } as SasacProjectRow;
        // 采购单位名称联动：选名单内单位自动带出统一身份代码
        if (linked !== undefined) next.purchaserCode = linked;
        return next;
      }),
    );
    queueOverride("projects", id, linked !== undefined ? { [key]: value, purchaserCode: linked } : { [key]: value });
    markDirty(id);
  };
  const patchSupplier = (id: string, key: keyof SasacSupplierRow, v: string) => {
    const value = key === "registeredCapital" && v !== "" ? Number(v) : v;
    setSuppliers((prev) => prev.map((s) => (s.id === id ? { ...s, [key]: value } : s)));
    queueOverride("suppliers", id, { [key]: value });
    markDirty(id);
  };

  const defs = tab === "suppliers" ? SUPPLIER_FIELDS : PROJECT_FIELDS;
  const groupSpans = useMemo(() => {
    const g = new Map<string, number>();
    for (const f of defs) g.set(f.group, (g.get(f.group) ?? 0) + 1);
    return [...g.entries()];
  }, [defs]);

  const patchShuili = (table: ShuiliTableKey, rowId: string, key: string, v: string) => {
    const field = SHUILI_TABLE_DEFS.find((d) => d.key === table)?.fields.find((f) => f.key === key);
    const value = field?.kind === "number" && v !== "" ? Number(v) : v;
    setShuili((prev) => (prev ? { ...prev, [table]: prev[table].map((r) => (r.id === rowId ? { ...r, [key]: value } : r)) } : prev));
    queueOverride(table, rowId, { [key]: value });
    markDirty(rowId);
  };
  const switchProfile = (p: SasacProfile) => {
    setProfile(p);
    setTab(p === "SHUILI" ? "shuiliProjects" : "projects");
  };

  const tabs: Array<{ key: TabKey; label: string; count?: number }> = profile === "SHUILI"
    ? SHUILI_TABLE_DEFS.map((d) => ({ key: d.key, label: d.label, count: shuili?.[d.key].length ?? 0 }))
    : [
      { key: "projects", label: "采购项目", count: projects.length },
      { key: "suppliers", label: "供应商", count: suppliers.length },
      { key: "org", label: "采购组织结构树" },
    ];

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="4xl"
      title={
        <span className="flex items-center gap-2.5">
          <ClipboardCheck size={18} className="text-[var(--accent)]" />
          <span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">国资监管数据对接</span>
        </span>
      }
      headerExtra={
        // 报送口径是「窗口级」选择（上一层级），表格分区是口径内的下一层级——不与分区 tab 并排同款
        <div className="neu-segment" role="group" aria-label="报送口径" data-count="2" data-index={profile === "SHUILI" ? "1" : "0"}>
          <span className="neu-segment-thumb" aria-hidden="true" />
          {(["SASAC", "SHUILI"] as const).map((p) => (
            <button key={p} type="button" className="neu-segment-btn" aria-pressed={profile === p} onClick={() => switchProfile(p)}>
              {p === "SASAC" ? "国资委" : "水利厅"}
            </button>
          ))}
        </div>
      }
      footer={
        <>
          <span className="mr-auto flex items-center gap-3">
            {dirtyIds.size > 0 && (
              <span className="flex items-center gap-1 text-[11px] font-semibold text-[var(--accent)]">
                <PencilLine size={11} /> 已补录 {dirtyIds.size} 条
              </span>
            )}
            {profile === "SASAC" && (
              <button type="button" onClick={() => setSheetOpen(true)} className="neu-btn-soft !h-8 gap-1.5 text-xs">
                <BookOpen size={13} strokeWidth={1.9} className="text-[var(--accent)]" />
                业务指标表
              </button>
            )}
          </span>
          <button type="button" onClick={() => void load()} disabled={loading} className="neu-btn-soft">
            {loading ? <Loader2 size={14} className="animate-spin" /> : null}
            重新提取
          </button>
          <button type="button" onClick={onClose} className="neu-btn-primary !h-[38px]">
            完成
          </button>
        </>
      }
    >
      {loading ? (
        <div className="flex min-h-[360px] items-center justify-center gap-3 text-sm text-[color:var(--muted-foreground)]">
          <Loader2 size={18} className="animate-spin" /> 正在提取…
        </div>
      ) : error ? (
        <div className="rounded-[16px] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-5 py-4 text-sm text-[var(--danger)]">{error}</div>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="neu-tab-bar">
              {tabs.map((t) => (
                <button key={t.key} type="button" className={`neu-tab ${tab === t.key ? "is-active" : ""}`} onClick={() => setTab(t.key)}>
                  {t.label}
                  {t.count !== undefined && <span className="neu-tab-count">{t.count}</span>}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <button type="button" onClick={exportExcel} className="neu-btn-primary !h-9 gap-1.5 text-xs">
                <FileSpreadsheet size={14} strokeWidth={1.9} />
                导出 Excel
              </button>
              <button
                type="button"
                onClick={() => setPublishScope({
                  profile, projects, suppliers, orgTree: orgRows,
                  ...(profile === "SHUILI" && shuili ? { shuiliProjects: shuili.shuiliProjects, shuiliProcess: shuili.shuiliProcess, shuiliSuppliers: shuili.shuiliSuppliers } : {}),
                })}
                className="neu-btn-primary !h-9 gap-1.5 text-xs"
              >
                <Send size={14} strokeWidth={1.9} />
                发送监管平台
              </button>
            </div>
          </div>

          {profile === "SHUILI" && tab !== "org" ? (
            <ShuiliTable
              def={SHUILI_TABLE_DEFS.find((d) => d.key === tab)!}
              rows={shuili?.[tab as ShuiliTableKey] ?? []}
              dirtyIds={dirtyIds}
              onPatch={patchShuili}
            />
          ) : tab === "org" ? (
            <div className="neu-table-card">
              <div className="max-h-[60vh] overflow-auto">
                <table className="neu-table w-full" style={{ minWidth: 980, tableLayout: "fixed", borderCollapse: "separate", borderSpacing: 0 }}>
                  <thead>
                    <tr>
                      {/* 单位名称为展示列（报送仍按指标四列，名称不入发布/导出载荷） */}
                      <th className="sticky top-0 z-20 !text-center bg-[var(--background)]" style={{ width: 260 }}>单位名称</th>
                      {["单位统一社会信用代码", "采购单位ID", "上级单位ID", "所属集团ID"].map((h) => (
                        <th key={h} className="sticky top-0 z-20 !text-center bg-[var(--background)]" style={{ width: 180 }}>
                          <span className="block truncate">{h}</span>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {orgRows.map((r) => (
                      <tr key={r.creditCode}>
                        <td className="!text-center truncate px-3" title={r.name}>{r.name ?? "—"}</td>
                        <td className="!text-center px-3 font-mono text-xs">{r.creditCode}</td>
                        <td className="!text-center px-3 font-mono text-xs">{r.purchaserId}</td>
                        <td className="!text-center px-3 font-mono text-xs">{r.parentId || "—"}</td>
                        <td className="!text-center px-3 font-mono text-xs">{r.groupId}</td>
                      </tr>
                    ))}
                    {orgRows.length === 0 && (
                      <tr><td colSpan={5} className="py-12 text-center text-sm text-[color:var(--muted-foreground)]">暂无数据</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
              <div className="px-4 py-2.5 text-xs leading-5 text-[color:var(--muted-foreground)]">
                内置集团全级次组织结构（两级平铺：集团为根，全部单位直挂集团，ID 均为 18 位统一社会信用代码）——各公司据此准确填入自身信息，导出与发布随行携带。
              </div>
            </div>
          ) : (
            <div className="neu-table-card">
              <div ref={scrollerRef} className="overflow-x-auto max-h-[60vh] overflow-y-auto">
                <table className="neu-table w-full" style={{ minWidth: defs.reduce((s, f) => s + (f.width ?? 120), 0), borderCollapse: "separate", borderSpacing: 0 }}>
                  <thead>
                    {/* 行1：指标分组——首组拆为冻结首格 + 余量空格，滚动时分组带从冻结区下方穿过而不重叠 */}
                    <tr>
                      {groupSpans.map(([g, span], gi) =>
                        gi === 0 ? (
                          <th
                            key={`${g}-pin`}
                            style={{ background: `linear-gradient(var(--st-group-bg), var(--st-group-bg)), var(--background)`, ["--st-group-bg" as string]: GROUP_TINT[g] ?? "transparent" } as React.CSSProperties}
                            className="sticky left-0 top-0 z-30 h-[30px] !text-center text-[10px] font-bold uppercase tracking-[0.1em] text-[color:var(--muted-foreground)] shadow-[inset_-1px_0_0_oklch(0.65_0.03_250/0.18)]"
                          >
                            {g}
                          </th>
                        ) : null,
                      ).filter(Boolean)}
                      {groupSpans.map(([g, span], gi) =>
                        gi === 0 ? (
                          <th key={`${g}-rest`} colSpan={span - 1} style={{ background: `linear-gradient(${GROUP_TINT[g] ?? "transparent"}, ${GROUP_TINT[g] ?? "transparent"}), var(--background)` }} className="sticky top-0 z-20 h-[30px]" />
                        ) : (
                          <th
                            key={g}
                            colSpan={span}
                            style={{ background: `linear-gradient(${GROUP_TINT[g] ?? "transparent"}, ${GROUP_TINT[g] ?? "transparent"}), var(--background)` }}
                            className="sticky top-0 z-20 h-[30px] !text-center text-[10px] font-bold uppercase tracking-[0.1em] text-[color:var(--muted-foreground)]"
                          >
                            {g}
                          </th>
                        ),
                      )}
                    </tr>
                    {/* 行2：指标名（含单位）——首列冻结不透明底，遮住滚动穿过的列 */}
                    <tr>
                      {defs.map((f, i) => (
                        <th
                          key={String(f.key)}
                          className={`${i === 0 ? "sticky left-0 top-[30px] z-30 bg-[var(--background)] shadow-[inset_-1px_0_0_oklch(0.65_0.03_250/0.18)]" : "sticky top-[30px] z-20 bg-[var(--background)]"} !text-center`}
                          style={{ width: f.width ?? 120 }}
                        >
                          <span className="block truncate">{f.label}</span>
                          {f.unit && <span className="block text-[9px] font-normal text-[color:var(--muted-foreground)]/70">（{f.unit}）</span>}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {tab === "projects" &&
                      (() => {
                        // 分组：已归档在前，进行中在后；带行分隔（依据 archived 标记而非 stage 文案）
                        const archived = projects.filter((p) => p.archived);
                        const ongoing = projects.filter((p) => !p.archived);
                        const band = (label: string, rows: SasacProjectRow[], tone: string, tint: string) => (
                          <Fragment key={label}>
                            <tr>
                              <td colSpan={PROJECT_FIELDS.length} className={`relative h-[26px] ${tint}`}>
                                <span
                                  className="sasac-band absolute left-0 whitespace-nowrap text-[10px] font-bold tracking-[0.08em]"
                                  style={{ top: 6, color: tone }}
                                >
                                  {label} · {rows.length} 项
                                </span>
                              </td>
                            </tr>
                            {rows.map((p) => (
                              <tr key={p.id}>
                                {PROJECT_FIELDS.map((f, i) => (
                                  <td key={String(f.key)} className={`${i === 0 ? "sticky left-0 z-10 bg-[color-mix(in_oklch,var(--background)_97%,transparent)] backdrop-blur-sm shadow-[inset_-1px_0_0_oklch(0.65_0.03_250/0.14)]" : ""}`}>
                                    {i === 0 ? (
                                      <div className="flex items-center justify-center gap-1.5">
                                        <span className={`whitespace-normal text-center leading-tight line-clamp-2 text-[11px] font-medium ${dirtyIds.has(p.id) ? "text-[var(--accent)]" : "text-[color:var(--foreground)]"}`} title={p.name}>{p.name || "（未命名）"}</span>
                                      </div>
                                    ) : f.key === "method" || f.key === "category" || f.key === "publishForm" || f.key === "purchaserName" ? (
                                      <SelectCell
                                        value={String(p[f.key] ?? "")}
                                        options={
                                          f.key === "method" ? METHOD_OPTIONS
                                          : f.key === "category" ? CATEGORY_OPTIONS
                                          : f.key === "publishForm" ? PUBLISH_FORM_OPTIONS
                                          : companyNames
                                        }
                                        onChange={(v) => patchProject(p.id, f.key, v)}
                                      />
                                    ) : ["centralized", "salePeriodOk", "publicityPeriodOk"].includes(String(f.key)) ? (
                                      <YesNoCell
                                        value={String(p[f.key] ?? "")}
                                        onChange={(v) => patchProject(p.id, f.key, v)}
                                      />
                                    ) : f.key === "stage" ? (
                                      (p.steps?.length ?? 0) > 0 ? (
                                        <div className="whitespace-normal px-1 text-center text-[10px] leading-relaxed">
                                          {p.steps!.map((s) => (
                                            <span
                                              key={s.order}
                                              className="mx-[1px] inline-block"
                                              style={{ color: STEP_COLORS[(s.order - 1) % STEP_COLORS.length], fontWeight: s.completed ? 600 : 400 }}
                                            >
                                              {`${s.order}.${s.name}${s.code ? `[${s.code}]` : ""}${s.completed ? "" : "…"}`}
                                            </span>
                                          ))}
                                        </div>
                                      ) : (
                                        <div className="whitespace-normal px-1 text-center text-[10px] leading-relaxed text-[color:var(--muted-foreground)]">
                                          {String(p.stage)}
                                        </div>
                                      )
                                    ) : (
                                      <Cell
                                        value={p[f.key] === null || p[f.key] === undefined ? "" : String(p[f.key])}
                                        type={f.type}
                                        dirty={false}
                                        onChange={(v) => patchProject(p.id, f.key, v)}
                                      />
                                    )}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </Fragment>
                        );
                        return [
                          band("已归档", archived, "var(--success)", "bg-[color-mix(in_oklch,var(--success)_7%,transparent)]"),
                          band("进行中", ongoing, "var(--warning)", "bg-[color-mix(in_oklch,var(--warning)_7%,transparent)]"),
                        ];
                      })()}
                    {tab === "suppliers" &&
                      suppliers.map((s) => (
                        <tr key={s.id}>
                          {SUPPLIER_FIELDS.map((f, i) => (
                            <td key={String(f.key)} className={`${i === 0 ? "sticky left-0 z-10 bg-[color-mix(in_oklch,var(--background)_97%,transparent)] backdrop-blur-sm shadow-[inset_-1px_0_0_oklch(0.65_0.03_250/0.14)]" : ""}`}>
                              {i === 0 ? (
                                <div className="flex items-center justify-center gap-1.5">
                                  <span className={`whitespace-normal text-center leading-tight line-clamp-2 text-[11px] font-medium ${dirtyIds.has(s.id) ? "text-[var(--accent)]" : "text-[color:var(--foreground)]"}`} title={s.name}>{s.name}</span>
                                  {s.isTemporary && <span className="shrink-0 rounded-full bg-[color-mix(in_oklch,var(--warning)_14%,transparent)] px-1.5 py-0.5 text-[9px] font-bold text-[color:var(--warning)]">临时</span>}
                                </div>
                              ) : f.key === "mainBusiness" || f.key === "profile" || f.key === "industry" ? (
                                <textarea
                                  value={String(s[f.key] ?? "")}
                                  onChange={(e) => patchSupplier(s.id, f.key, e.target.value)}
                                  rows={2}
                                  placeholder="待补录"
                                  className="w-full resize-none whitespace-pre-line bg-transparent text-center text-[11px] leading-snug outline-none placeholder:font-bold placeholder:text-[color-mix(in_oklch,var(--danger)_75%,transparent)] focus:text-[var(--accent)]"
                                  style={{ minHeight: 36 }}
                                />
                              ) : (
                                <Cell
                                  value={String(s[f.key] ?? "")}
                                  type={f.type}
                                  dirty={false}
                                  onChange={(v) => patchSupplier(s.id, f.key, v)}
                                />
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    {(tab === "projects" ? projects : suppliers).length === 0 && (
                      <tr><td colSpan={defs.length} className="py-12 text-center text-sm text-[color:var(--muted-foreground)]">暂无数据</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
      {sheetOpen && <IndicatorSheetModal onClose={() => setSheetOpen(false)} />}
      {publishScope && (
        <SasacPublishDialog
          open
          scope={publishScope}
          onClose={() => setPublishScope(null)}
        />
      )}
    </Modal>
  );
}

/** 业务指标表查看器：《四川省国资监管九大领域业务数据指标库》采购领域 29 项指标原文 */
function IndicatorSheetModal({ onClose }: { onClose: () => void }) {
  const catalogs = [...new Set(SASAC_INDICATORS.map((i) => i.catalog))];
  const [cat, setCat] = useState(catalogs[0]);
  const rows = SASAC_INDICATORS.filter((i) => i.catalog === cat);
  return (
    <Modal
      open
      onClose={onClose}
      size="3xl"
      title={
        <span className="flex items-center gap-2.5">
          <BookOpen size={18} className="text-[var(--accent)]" />
          <span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">业务指标表 · 采购领域</span>
        </span>
      }
      description="《四川省国资监管九大领域业务数据指标库》"
      footer={<button type="button" onClick={onClose} className="neu-btn-primary !h-[38px]">关闭</button>}
    >
      <div className="neu-tab-bar mb-3">
        {catalogs.map((c) => (
          <button key={c} type="button" className={`neu-tab ${cat === c ? "is-active" : ""}`} onClick={() => setCat(c)}>
            {c}
            <span className="neu-tab-count">{SASAC_INDICATORS.filter((i) => i.catalog === c).length}</span>
          </button>
        ))}
      </div>
      <div className="neu-table-card">
        <div className="overflow-x-auto">
          <table className="neu-table w-full min-w-[900px]">
            <thead>
              <tr>
                <th style={{ width: 60 }}>序号</th>
                <th style={{ width: 80 }}>指标类型</th>
                <th style={{ width: 200 }}>指标名称</th>
                <th>指标说明</th>
                <th style={{ width: 70 }}>计算单位</th>
                <th style={{ width: 70 }}>必填</th>
                <th style={{ width: 110 }}>指标维度</th>
                <th style={{ width: 90 }}>数据类型</th>
                <th style={{ width: 90 }}>长度/精度</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${cat}-${i}`}>
                  <td className="tabular-nums text-[color:var(--muted-foreground)]">{i + 1}</td>
                  <td>
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${r.type === "指标项" ? "bg-[color-mix(in_oklch,var(--success)_12%,transparent)] text-[var(--success)]" : "bg-[color-mix(in_oklch,var(--accent)_10%,transparent)] text-[var(--accent)]"}`}>{r.type}</span>
                  </td>
                  <td className="font-medium text-[color:var(--foreground)]">{r.name}</td>
                  <td className="text-[color:var(--muted-foreground)]">{r.desc}</td>
                  <td className="text-[color:var(--muted-foreground)]">{r.unit ?? "—"}</td>
                  <td className="text-[color:var(--muted-foreground)]">{r.required}</td>
                  <td className="text-[color:var(--muted-foreground)]">{r.dimension ?? "—"}</td>
                  <td className="text-[color:var(--muted-foreground)]">{r.dataType}</td>
                  <td className="tabular-nums text-[color:var(--muted-foreground)]">{r.length ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </Modal>
  );
}
