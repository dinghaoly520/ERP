"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import dayjs from "dayjs";
import {
  Archive,
  ChevronRight,
  ClipboardList,
  FileCheck,
  TriangleAlert,
} from "lucide-react";
import { completedProjectsApi, supplierApi, type CompletedProjectRow } from "@/lib/api/supplier";
import { SpPageHero } from "@/components/sp-page-hero";
import { EmptyState, SpButton } from "@/components/ui";
import { useConfirm } from "@/components/use-confirm";
import "@/styles/pages/bids.css";
import "@/styles/pages/shared.css"; // 卡片三件套/骨架屏基座（2026-09-02 去重抽出，跨页共用）

import { STAGE_LABEL, bidDocumentLabel, serverNowMs } from "@water-erp/shared";
import { formatOpeningAmount } from "@/lib/opening-fields";

// X-P2-03：label 收敛 shared STAGE_LABEL（ARCHIVED=「资料归档」与三门户同口径）
const STAGES = [
  { key: "DOWNLOAD", label: STAGE_LABEL.DOWNLOAD, color: "var(--bid-stage-download)" },
  { key: "SUBMIT", label: STAGE_LABEL.SUBMIT, color: "var(--bid-stage-submit)" },
  { key: "OPENING", label: STAGE_LABEL.OPENING, color: "var(--bid-stage-opening)" },
  { key: "EVALUATING", label: STAGE_LABEL.EVALUATING, color: "var(--bid-stage-evaluating)" },
  { key: "ARCHIVED", label: STAGE_LABEL.ARCHIVED, color: "var(--bid-stage-archived)" },
] as const;

function stageIdx(stage: string): number {
  return STAGES.findIndex((s) => s.key === stage);
}

function stageColor(stage: string): string {
  // B4-1（2026-09-30）：ABORTED 不在 STAGES 进度模型，但徽标/文案须有落点（与 /bids 列表页
  // stageMap 同口径：流标 + danger），此前徽标显示「-」、进度 0%
  if (stage === "ABORTED") return "var(--danger)";
  return STAGES.find((s) => s.key === stage)?.color || "var(--stage-default)";
}

// 已完成合作历史的结果徽标（与 /completed-projects 同源）
const OUTCOME_META: Record<string, { label: string; cls: string }> = {
  AWARDED: { label: "中标", cls: "approved" },
  PARTICIPATED: { label: "已投递 · 未中标", cls: "submitted" },
  INVITED: { label: "受邀 · 未投递", cls: "draft" },
  ABORTED: { label: "项目流标", cls: "disabled" },
};

function fmtAmount(v: unknown): string {
  if (v == null || v === "") return "—";
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return n >= 10000 ? `${(n / 10000).toFixed(2)} 万元` : `${n} 元`;
}

// ── Status helpers ──
const statusMap: Record<string, { label: string; cls: string }> = {
  draft: { label: "草稿", cls: "draft" },
  submitted: { label: "已提交", cls: "submitted" },
  withdrawn: { label: "已撤回", cls: "disabled" },
};

// bidPrice 存为字符串，可能填了"万元"也可能误填了"元"。统一格式化：
// ≥10000 视为元 → 自动换算万元；否则直接作为万元展示。
// X-P2-04 注：此为旧轨（legacy）提交值的既有 DTO 约定口径（仅 my-bids 历史行回显，
// dual-v2 行走「已密封」分支不经此函数）——刻意保留，勿"统一"成 shared 元语义。
function formatBidPrice(raw: string | number | null | undefined): string {
  const n = Number(raw);
  if (!raw || isNaN(n)) return "--";
  if (n >= 10000) return `${parseFloat((n / 10000).toFixed(2))} 万元`;
  return `${n} 万元`;
}

// SUP-P3-11：补截止时点——投标截止后依法不得撤回（招标投标法第29条），此前按钮仍可点、
// 点了才收后端 409 失败 toast；页面有 serverNowMs 服务器时钟设施，据此对齐按钮态
function canWithdraw(row: any) {
  if (row.status !== "submitted" || !["DOWNLOAD", "SUBMIT"].includes(row.project?.stage)) return false;
  const dl = row.project?.deadline ? new Date(row.project.deadline).getTime() : null;
  return dl == null || serverNowMs() < dl;
}
// 开标确认入口已删（与「开标大厅」同页——opening-confirm 旧路由只剩 replace 重定向，卡片双按钮重复）；
// OPENING 阶段未确认一律走「开标大厅」入内确认（大厅页含确认/异议 + U盾签名）
// U4：stage 已过 OPENING 且仍未确认（confirmStatus 为 BidSupplier 枚举 PENDING/DISPUTED/EXCEPTION 之一）→ 只读提示
function overdueUnconfirmed(row: any) {
  if (row.status !== "submitted" || !row.confirmStatus) return false;
  const idx = stageIdx(row.project?.stage ?? "");
  return idx > stageIdx("OPENING") && row.confirmStatus !== "CONFIRMED";
}
// M3：按异议处理态分文案——EXCEPTION（异议被退回，host 已处理终态）/DISPUTED（异议待 host 处理）不应显示"逾期未确认"
function overdueLabel(row: any) {
  if (row.confirmStatus === "EXCEPTION") return "异议已处理";
  if (row.confirmStatus === "DISPUTED") return "异议待处理";
  return "逾期未确认";
}

// ── Per-card stage progress (for submitted with known stage) ──
function cardProgress(row: any): number {
  if (row.status !== "submitted" || !row.project?.stage) return 0;
  if (row.project?.stage === "ABORTED") return 100; // B4-1：流标=终态，进度满格（红）
  const idx = stageIdx(row.project.stage);
  return idx < 0 ? 0 : Math.round(((idx + 1) / STAGES.length) * 100);
}
function cardStageLabel(row: any): string {
  if (row.project?.stage === "ABORTED") return STAGE_LABEL.ABORTED; // B4-1：流标徽标不再空白
  return STAGES.find((s) => s.key === row.project?.stage)?.label || "-";
}

/** 投标进展 — 已提交投标记录 + 阶段时间线 + 撤回/开标确认入口 */
export default function MyBidsPage() {
  const router = useRouter();
  const { confirm, dialog } = useConfirm();
  const [loading, setLoading] = useState(true);
  const [firstLoad, setFirstLoad] = useState(true);
  const [error, setError] = useState(false);
  const [submissions, setSubmissions] = useState<any[]>([]);
  // 状态视图：进行中（投标记录）/ 已完成（合作历史）
  const [view, setView] = useState<"active" | "completed">("active");
  const [completed, setCompleted] = useState<CompletedProjectRow[]>([]);
  const [completedLoading, setCompletedLoading] = useState(false);
  const [completedLoaded, setCompletedLoaded] = useState(false);

  const loadingRef = useRef(loading);
  const firstLoadRef = useRef(firstLoad);
  loadingRef.current = loading;
  firstLoadRef.current = firstLoad;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      // 进行中视图：排除已归档/流标项目（2026-10-23 双列修复——归档项目由「已完成/合作
      // 历史承载」；全阶段口径留给异议页等关联场景，见 api 注释）
      const list = await supplierApi.listBidSubmissions({ includeFinished: false });
      setSubmissions(list || []);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
      setFirstLoad(false);
    }
  }, []);

  const retryLoad = useCallback(() => {
    setError(false);
    setLoading(true);
    load();
  }, [load]);

  useEffect(() => {
    load();
  }, [load]);

  const loadCompleted = useCallback(async () => {
    setCompletedLoading(true);
    try {
      setCompleted(await completedProjectsApi.list());
      setCompletedLoaded(true);
    } catch {
      toast.error("已完成项目加载失败");
    } finally {
      setCompletedLoading(false);
    }
  }, []);

  useEffect(() => {
    if (view === "completed" && !completedLoaded && !completedLoading) {
      loadCompleted();
    }
  }, [view, completedLoaded, completedLoading, loadCompleted]);

  // 实时兜底：回到页面（焦点/可见）自动重载——阶段流转（在线开标/专家评标/已归档）即时反映
  useEffect(() => {
    const onPageVisible = () => {
      if (document.visibilityState === "visible" && !loadingRef.current && !firstLoadRef.current) {
        load();
      }
    };
    window.addEventListener("focus", onPageVisible);
    document.addEventListener("visibilitychange", onPageVisible);
    return () => {
      window.removeEventListener("focus", onPageVisible);
      document.removeEventListener("visibilitychange", onPageVisible);
    };
  }, [load]);

  async function handleWithdraw(id: string, procurementMethod?: string | null) {
    if (!(await confirm({ message: `确定要撤回此${bidDocumentLabel(procurementMethod)}吗？` }))) return;
    try {
      await supplierApi.withdrawSubmission(id);
      toast.success("投标已撤回");
      await load();
    } catch { /* API 层已全局错误 toast */ }
  }

  return (
    <div className="page-container">
      {/* ═══ Error ═══ */}
      {error && !loading ? (
        <div className="sp-error-block">
          <div className="sp-error-icon"><TriangleAlert size={22} strokeWidth={1.75} /></div>
          <div className="sp-error-text">数据加载失败</div>
          <div className="sp-error-desc">网络或服务异常，请稍后重试</div>
          <SpButton variant="primary" onClick={retryLoad}>刷新</SpButton>
        </div>
      ) : loading && firstLoad ? (
        /* ═══ Skeleton（hero 已降为单行工具条，骨架同步收窄）═══ */
        <>
          <div className="mb-skel-hero">
            <span className="sp-skel h-9 w-[150px]" />
          </div>
          <div className="mb-skel-list">
            {[1, 2, 3].map((i) => (
              <div key={i} className="mb-skel-row">
                <div className="flex-1"><span className="sp-skel h-4 w-1/2" /><span className="sp-skel mt-2 h-3 w-[35%]" /></div>
                <span className="sp-skel h-7 w-[80px]" />
              </div>
            ))}
          </div>
        </>
      ) : (
        <div style={loading ? { opacity: 0.6, pointerEvents: "none", transition: "opacity .2s" } : undefined}>
          {/* ═══ HERO（精简工具条：无装饰标题，保留操作入口）═══ */}
          <SpPageHero
            icon={FileCheck}
            title="我的投标"
            sub="跟踪进行中的投标与已完成的合作历史"
          />

          {/* ═══ 状态切换：进行中 / 已完成（cgzxui .neu-segment 二选一分段切换）═══ */}
          <div className="mb-view-seg">
            <div className="neu-segment" role="group" aria-label="投标状态" data-index={view === "active" ? "0" : "1"}>
              <span className="neu-segment-thumb" aria-hidden="true" />
              <button type="button" className="neu-segment-btn" aria-pressed={view === "active"} onClick={() => setView("active")}>
                <FileCheck size={13} strokeWidth={1.9} aria-hidden="true" />进行中
              </button>
              <button type="button" className="neu-segment-btn" aria-pressed={view === "completed"} onClick={() => setView("completed")}>
                <Archive size={13} strokeWidth={1.9} aria-hidden="true" />已完成
              </button>
            </div>
          </div>

          {/* ═══ 进行中：投标记录列表 ═══ */}
          {view === "active" && (submissions.length > 0 ? (
            <div className="mb-list">
              {submissions.map((row, idx) => {
                const hasStage = row.status === "submitted" && row.project?.stage;
                const curIdx = stageIdx(row.project?.stage ?? "");
                return (
                  <div
                    key={row.id}
                    className={`mb-card ${row.status} ${hasStage ? "has-stage" : ""}`}
                    style={{
                      ...(hasStage ? { "--c": stageColor(row.project.stage) } : {}),
                      animationDelay: idx * 60 + "ms",
                    } as React.CSSProperties}
                  >
                    {/* Left accent bar (color-coded by stage or status) */}
                    <div className="mb-card-accent" />

                    {/* Main content */}
                    <div className="mb-card-main">
                      {/* Header row */}
                      <div className="mb-card-head">
                        <div className="mb-card-project">
                          <h3 className="mb-card-name">{row.project?.name || "-"}</h3>
                          <span className="mb-card-code">{row.project?.projectCode || "-"}</span>
                        </div>
                        <div className="mb-card-status-row">
                          {row.status === "submitted" && row.project?.stage && (
                            <span className="mb-card-stage-badge" style={{ "--c": stageColor(row.project.stage) } as React.CSSProperties}>
                              <span className="mb-card-stage-dot" />
                              {cardStageLabel(row)}
                            </span>
                          )}
                          <span className={`sp-status ${statusMap[row.status]?.cls || "draft"}`}>
                            {statusMap[row.status]?.label || row.status}
                          </span>
                          {/* A-101：已递交行回执签署徽标（列表载荷自带 receiptSignature，详情页可补签） */}
                          {row.status === "submitted" && (
                            <span className={`b-tag ${row.receiptSignature ? "b-tag--success" : "b-tag--warning"}`}>
                              {row.receiptSignature ? "回执已签" : "回执未签"}
                            </span>
                          )}
                          <button type="button" className="mb-detail-btn" onClick={() => router.push(`/bids/${row.projectId}`)}>详情</button>
                        </div>
                      </div>

                      {/* Meta row */}
                      <div className="mb-card-meta">
                        {row.bidPrice ? (
                          <span className="mb-card-meta-item">
                            <span className="mb-card-meta-label">报价</span>
                            {formatBidPrice(row.bidPrice)}
                          </span>
                        ) : (row.envelopeVersion === "dual-v2" || row.envelopeVersion === "dual-v3") && row.decryptedPrice != null && ["EVALUATING", "ARCHIVED", "ABORTED"].includes(row.project?.stage ?? "") ? (
                          // SUP-P3-07：开标已揭示（阶段过 OPENING）——载荷本就带 decryptedPrice
                          // （dual 轨=万元口径），此前恒显「已密封」误导回看
                          // P2-8（2026-11-20）：补 dual-v3 分支——v3 转正默认轨后新投递全部命中
                          <span className="mb-card-meta-item">
                            <span className="mb-card-meta-label">报价</span>
                            {formatOpeningAmount(row.decryptedPrice, "万元")}
                          </span>
                        ) : row.envelopeVersion === "dual-v2" || row.envelopeVersion === "dual-v3" ? (
                          // dual 双轨：报价已密封进双层信封，服务端不回传明文（开标唱标时揭示）
                          <span className="mb-card-meta-item sealed">
                            <span className="mb-card-meta-label">报价</span>
                            已密封 · 开标时揭示
                          </span>
                        ) : null}
                        {row.deliveryPeriod && (
                          <span className="mb-card-meta-item">
                            <span className="mb-card-meta-label">工期</span>
                            {row.deliveryPeriod}
                          </span>
                        )}
                        {/* 时间三元组按时间值升序渲染（业务恒有 截止<开标；提交时刻以实际时间戳参与排序，不再静态固定 提交→开标→截止） */}
                        {([
                          ["提交", row.submittedAt],
                          ["开标", row.project?.openTime],
                          ["截止", row.project?.deadline],
                        ] as [string, string | null | undefined][])
                          .filter((x): x is [string, string] => !!x[1])
                          .sort((a, b) => dayjs(a[1]).valueOf() - dayjs(b[1]).valueOf())
                          .map(([label, time]) => (
                            <span key={label} className="mb-card-meta-item">
                              <span className="mb-card-meta-label">{label}</span>
                              {dayjs(time).format("MM-DD HH:mm")}
                            </span>
                          ))}
                      </div>

                      {/* Stage progress track (only for submitted with known stage) */}
                      {row.status === "submitted" && row.project?.stage && (
                        <div className="mb-stage-track">
                          <div className="mb-stage-track-bg">
                            <div className="mb-stage-track-fill" style={{ width: cardProgress(row) + "%" }} />
                          </div>
                          <div className="mb-stage-nodes">
                            {STAGES.map((s, si) => (
                              <div key={s.key} className={`mb-stage-node ${si < curIdx ? "done" : ""} ${si === curIdx ? "current" : ""}`}>
                                <span
                                  className={`mb-stage-dot ${si <= curIdx ? "done" : ""}`}
                                  style={si <= curIdx ? { "--c": s.color } as React.CSSProperties : undefined}
                                />
                                <span
                                  className={`mb-stage-label ${si <= curIdx ? "active" : ""}`}
                                  style={si <= curIdx ? { "--c": s.color } as React.CSSProperties : undefined}
                                >
                                  {s.label}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Draft hint */}
                      {row.status === "draft" && (
                        <div className="mb-draft-hint">
                          <span className="mb-draft-dot" />
                          草稿未提交 — 前往 <Link href={`/bids/${row.projectId}/submit`}>提交页</Link> 完成投递
                        </div>
                      )}
                    </div>

                    {/* Right actions — cgzxui 原生按钮，统一居中 */}
                    <div className="mb-card-actions">
                      {/* OPENING → 开标大厅（互动+确认）；过 OPENING → 开标记录（只读回看：大厅页唱标记录总表无条件渲染，办法第30条自开标起向全体投标人公开——U4「死胡同」注释已过时） */}
                      {row.project?.stage === "OPENING" ? (
                        <button type="button" className="neu-btn-xs" onClick={() => router.push(`/my-bids/${row.projectId}/opening-hall`)}>
                          开标大厅
                        </button>
                      ) : row.status === "submitted" && stageIdx(row.project?.stage ?? "") > stageIdx("OPENING") ? (
                        <button
                          type="button"
                          className="neu-btn-xs"
                          title="开标记录回看（只读）"
                          onClick={() => router.push(`/my-bids/${row.projectId}/opening-hall`)}
                        >
                          开标记录
                        </button>
                      ) : null}
                      {row.confirmStatus === "CONFIRMED" ? (
                        <button type="button" className="neu-btn-xs is-success" disabled title="开标记录确认状态：已确认">唱标已确认</button>
                      ) : overdueUnconfirmed(row) ? (
                        <span className="mb-overdue">{overdueLabel(row)}</span>
                      ) : null}
                      {/* 条件渲染而非 visibility:hidden——幽灵占位会让 justify-content:center 把可视组顶高 18px（撤回不可用时其余按钮全部偏上不居中） */}
                      {canWithdraw(row) && (
                        <button
                          type="button"
                          className="neu-btn-xs is-warning"
                          onClick={() => handleWithdraw(row.id, row.project?.procurementMethod)}
                        >
                          撤回
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            /* ═══ Empty state ═══ */
            <div className="neu-card mb-empty">
              <div className="sp-empty-icon"><ClipboardList size={22} strokeWidth={1.75} /></div>
              <p className="sp-empty-text">暂无投标记录</p>
              <p className="sp-empty-desc">浏览采购项目并投递文件</p>
            </div>
          ))}

          {/* ═══ 已完成：合作历史（归档/流标项目全量信息）═══ */}
          {view === "completed" && (
            completedLoading && !completedLoaded ? (
              <div className="neu-card mb-empty"><p className="sp-empty-text">加载已完成项目…</p></div>
            ) : completed.length === 0 ? (
              <EmptyState card icon={Archive} title="暂无已完成项目" desc="合作项目完结（归档）后将在此记录" />
            ) : (
              <div className="neu-table-card">
                <div className="completed-projects-table-wrap">
                  <table className="sp-table completed-projects-table">
                    <caption className="sr-only">已完成项目列表</caption>
                    <thead>
                      <tr>
                        <th>项目名称</th>
                        <th>项目编号</th>
                        <th>采购方式</th>
                        <th>我的结果</th>
                        <th>中标金额</th>
                        <th>我的报价</th>
                        <th>完结时间</th>
                        <th style={{ width: 110 }}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {completed.map((r) => {
                        const meta = OUTCOME_META[r.outcome] || { label: r.outcome, cls: "draft" };
                        // C10（第四波核对终局）：本表为已完成合作历史（行无 project/deadline，「受邀 · 未投递」是历史事实陈述，
                        // 加「已截止」反而失义）——报告原始诉求已由 /bids 列表截止划线 + 撤回按钮 serverNowMs 门禁覆盖
                        return (
                          <tr key={r.projectId}>
                            <td data-label="项目名称" className="font-semibold">{r.name}</td>
                            <td data-label="项目编号" className="font-mono text-xs">{r.projectCode}</td>
                            <td data-label="采购方式">{r.procurementMethod}</td>
                            <td data-label="我的结果"><span className={`sp-status ${meta.cls}`}>{meta.label}</span></td>
                            <td data-label="中标金额">{r.outcome === "AWARDED" ? fmtAmount(r.awardAmount) : "—"}</td>
                            <td data-label="我的报价">{r.myBidPrice ? fmtAmount(r.myBidPrice) : "—"}</td>
                            <td data-label="完结时间" className="text-xs">{r.completedAt ? dayjs(r.completedAt).format("YYYY-MM-DD") : "—"}</td>
                            <td data-label="操作" className="completed-project-action-cell">
                              <Link href={`/bids/${encodeURIComponent(r.projectId)}`} className="completed-project-link" aria-label={`查看项目 ${r.name}详情`}>
                                查看详情<ChevronRight size={12} />
                              </Link>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )
          )}
        </div>
      )}
      {dialog}
    </div>
  );
}
