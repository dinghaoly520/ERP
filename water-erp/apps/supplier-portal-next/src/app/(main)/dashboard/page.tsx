"use client";

/**
 * 业务工作台
 * 数据源：getDashboardStats / getStatus（上下文）/ bidApi.listProjects(1,20) /
 *        通知上下文（30s 轮询刷新列表）；临时供应商分支的转正入口跳 /convert（2026-12-10 起复用注册向导、必须提供完整数据）。
 */
import { useCallback, useEffect, useMemo, useState, type ComponentType } from "react";
import { useRouter } from "next/navigation";
import dayjs from "dayjs";
import {
  ArrowRight,
  Bell,
  Building2,
  CheckCircle2,
  Clock,
  FileCheck,
  Folder,
  KeyRound,
  Landmark,
  Medal,
  MessageSquareWarning,
  Phone,
  TriangleAlert,
  Trophy,
} from "lucide-react";
import { supplierApi } from "@/lib/api/supplier";
import { bidApi } from "@/lib/api/bid";
import { awardLetterApi, type AwardLetterDelivery } from "@/lib/api/award-letter";
import { contractApi, type SpContract } from "@/lib/api/contract";
import { useNotifications } from "@/lib/notification-context";
import { useSupplierStatus } from "@/lib/supplier-status-context";
import { SpButton, SpDialog } from "@/components/ui";
import { ServerClock } from "@/components/server-clock";
import { buildSupplierTasks } from "@/lib/supplier-tasks";
import { serverNowMs, syncServerClock, STAGE_LABEL, SUPPLIER_STATUS_LABEL } from "@water-erp/shared";

import "@/styles/pages/dashboard.css";
import "@/styles/pages/notifications.css"; // 通知详情弹窗 nd-*（原 dashboard.css 子集，去重归一后共用）

/* ─── 常量 ─── */
// B3-4（2026-09-30）：状态文案收编 shared 单一来源——原本地副本 RETURNED 写作「退回补正」，
// 与 shared 的「已退回补正」分叉（:3005 已收编，此处跟进）
const STATUS_LABEL: Record<string, string> = SUPPLIER_STATUS_LABEL;
const STATUS_TYPE: Record<string, string> = {
  PENDING: "pending", RETURNED: "returned", APPROVED: "approved",
  REJECTED: "rejected", DISABLED: "disabled", BLACKLIST: "disabled",
};

const NOTIF_COLORS: Record<string, { dot: string; glow: string }> = {
  SUPPLIER_APPROVED: { dot: "#059669", glow: "rgba(5,150,105,0.18)" },
  SUPPLIER_REJECTED: { dot: "#dc2626", glow: "rgba(220,38,38,0.18)" },
  SUPPLIER_RETURNED: { dot: "#d97706", glow: "rgba(217,119,6,0.18)" },
  BID_PUBLISHED: { dot: "#2563eb", glow: "rgba(37,99,235,0.18)" },
  BID_INVITED: { dot: "#db2777", glow: "rgba(219,39,119,0.18)" },
  BID_REMINDER: { dot: "#ea580c", glow: "rgba(234,88,12,0.18)" },
  BID_OPENING: { dot: "#0891b2", glow: "rgba(8,145,178,0.18)" },
  BID_EVALUATION_RESULT: { dot: "#7c3aed", glow: "rgba(124,58,237,0.18)" },
  CLARIFICATION_REPLIED: { dot: "#0d9488", glow: "rgba(13,148,136,0.18)" },
  SYSTEM: { dot: "#475569", glow: "rgba(71,85,105,0.18)" },
};

// X-P2-03：label 收敛 shared STAGE_LABEL（ARCHIVED=「资料归档」）
const STAGES = [
  { key: "DOWNLOAD", label: STAGE_LABEL.DOWNLOAD, color: "var(--bid-stage-download)" },
  { key: "SUBMIT", label: STAGE_LABEL.SUBMIT, color: "var(--bid-stage-submit)" },
  { key: "OPENING", label: STAGE_LABEL.OPENING, color: "var(--bid-stage-opening)" },
  { key: "EVALUATING", label: STAGE_LABEL.EVALUATING, color: "var(--bid-stage-evaluating)" },
  { key: "ARCHIVED", label: STAGE_LABEL.ARCHIVED, color: "var(--bid-stage-archived)" },
] as const;

interface CatDim {
  key: string; label: string; score: number; max: number; filled: number; total: number;
  icon: ComponentType<{ size?: number | string; className?: string; strokeWidth?: number }>;
  color: string; missing: string[]; count?: number; hasPrimary?: boolean; hasLicense?: boolean;
}


/** 骨架卡 */
function SkeletonCard({ lines = 3, className = "" }: { lines?: number; className?: string }) {
  return (
    <div className={`skeleton-card${className ? ` ${className}` : ""}`}>
      <div className="skeleton-lines">
        {Array.from({ length: lines }).map((_, i) => (
          <div key={i} className={`skeleton-line ${i === lines - 1 ? "w-3/5" : "w-full"}`} />
        ))}
      </div>
    </div>
  );
}

export default function DashboardPage() {
  const router = useRouter();
  const { notifications, fetchNotifications, markAsRead } = useNotifications();
  const { status: statusInfo, fetchStatus } = useSupplierStatus();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [stats, setStats] = useState<any>(null);
  const [projects, setProjects] = useState<any[]>([]);
  const [awards, setAwards] = useState<AwardLetterDelivery[]>([]);
  const [contracts, setContracts] = useState<SpContract[]>([]);
  const [nowMs, setNowMs] = useState(() => serverNowMs());

  /* ─── 数据加载 ─── */
  const load = useCallback(async () => {
    setError(false);
    setLoading(true);
    try {
      const [statsRes, , projectsRes, awardsRes, contractsRes] = await Promise.all([
        supplierApi.getDashboardStats(),
        fetchStatus(),
        bidApi.listProjects({ page: 1, pageSize: 20 }),
        awardLetterApi.list().catch(() => []),
        contractApi.listMine().catch(() => []),
        fetchNotifications(1, 10),
      ]);
      setStats(statsRes);
      const res: any = projectsRes;
      setProjects(Array.isArray(res) ? res : res?.items || []);
      setAwards(awardsRes);
      setContracts(contractsRes);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [fetchStatus, fetchNotifications]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void syncServerClock().then(() => setNowMs(serverNowMs()));
    const timer = window.setInterval(() => setNowMs(serverNowMs()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // 每 30s 轮询新通知，有新消息自动刷新列表
  useEffect(() => {
    const notifTimer = setInterval(() => {
      fetchNotifications(1, 10).catch(() => {});
    }, 30_000);
    return () => clearInterval(notifTimer);
  }, [fetchNotifications]);

  /* ─── Profile completeness categories ─── */
  const completenessCats = useMemo<CatDim[]>(() => {
    const cats = stats?.profileCompleteness?.categories;
    if (!cats) return [];
    return [
      { key: "basic", label: "基本资料", ...cats.basic, icon: Building2, color: "#064ea2" },
      { key: "contacts", label: "联系人", ...cats.contacts, icon: Phone, color: "#0a5eb8" },
      { key: "qualifications", label: "资质材料", ...cats.qualifications, icon: Medal, color: "#059669" },
      ...(cats.bankAccounts ? [{ key: "bankAccounts", label: "银行账户", ...cats.bankAccounts, icon: Landmark, color: "#b45309" }] : []),
      ...(cats.performances ? [{ key: "performances", label: "主体业绩", ...cats.performances, icon: Trophy, color: "#7c3aed" }] : []),
    ];
  }, [stats]);

  function catStatLabel(cat: CatDim): string {
    if (cat.key === "basic") return `${cat.filled}/${cat.total} 项`;
    if (cat.key === "contacts") return `${cat.count ?? cat.filled} 人`;
    if (cat.key === "qualifications") return `${cat.count ?? cat.filled} 项`;
    if (cat.key === "bankAccounts") return `${cat.count ?? cat.filled} 个`;
    if (cat.key === "performances") return `${cat.count ?? cat.filled} 项`;
    return `${cat.filled}/${cat.total}`;
  }
  const profileScore = stats?.profileCompleteness?.score ?? 0;

  /* ─── Projects：前 8 条按紧急度排序（critical < warning < normal < past） ─── */
  const projectRows = useMemo(() => {
    const rank: Record<string, number> = { critical: 0, warning: 1, normal: 2, past: 3 };
    return projects.slice(0, 8).map((p: any) => {
      const dl = new Date(p.deadline).getTime();
      const daysLeft = Math.ceil((dl - nowMs) / 86400000);
      let urgency: "critical" | "warning" | "normal" | "past" = "normal";
      if (dl < nowMs) urgency = "past";
      else if (daysLeft <= 3) urgency = "critical";
      else if (daysLeft <= 14) urgency = "warning";
      return { project: p, daysLeft, urgency };
    }).sort((a, b) => rank[a.urgency] - rank[b.urgency]);
  }, [nowMs, projects]);

  const currentTasks = useMemo(() => buildSupplierTasks({
    nowMs,
    stats,
    projects,
    notifications,
    awards,
    contracts,
  }).slice(0, 8), [awards, contracts, notifications, nowMs, projects, stats]);

  /* ─── Notifications：未读置顶，同组按时间倒序，取 4 条 ─── */
  const notifFeed = useMemo(() =>
    [...notifications]
      .sort((a: any, b: any) => {
        const ru = a.isRead ? 1 : 0, rb = b.isRead ? 1 : 0;
        if (ru !== rb) return ru - rb;
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      })
      .slice(0, 4)
      .map((n: any) => ({ ...n, color: NOTIF_COLORS[n.type] || NOTIF_COLORS.SYSTEM })),
    [notifications]);

  /* ─── 通知详情弹窗 ─── */
  const [notifDetail, setNotifDetail] = useState<any>(null);
  function openNotifDetail(n: any) {
    setNotifDetail({ ...n });
  }
  /* ─── Days since registration / 临时供应商倒计时 ─── */
  const daysSinceReg = useMemo(() => {
    const created = statusInfo?.createdAt;
    if (!created) return null;
    return Math.ceil((nowMs - new Date(created).getTime()) / 86400000);
  }, [nowMs, statusInfo]);
  const daysRemaining = useMemo(() => {
    const exp = statusInfo?.temporaryExpiresAt;
    if (!exp) return "--";
    const days = Math.ceil((new Date(exp).getTime() - nowMs) / 86400000);
    return Math.max(0, days);
  }, [nowMs, statusInfo]);
  const isExpiringSoon = useMemo(() => {
    const d = daysRemaining;
    return typeof d === "number" && d <= 3 && d > 0;
  }, [daysRemaining]);
  const expireDate = statusInfo?.temporaryExpiresAt ? dayjs(statusInfo.temporaryExpiresAt).format("YYYY-MM-DD") : "";


  const ringCircumference = 2 * Math.PI * 36;

  return (
    <div className="page-container">
      {/* Error */}
      {error && !loading ? (
        <div className="sp-error-block">
          <div className="sp-error-icon"><TriangleAlert size={22} strokeWidth={1.75} /></div>
          <div className="sp-error-text">数据加载失败</div>
          <div className="sp-error-desc">网络或服务异常，请稍后重试</div>
          <SpButton variant="primary" onClick={() => { void load(); }}>刷新</SpButton>
        </div>
      ) : loading ? (
        /* Skeleton */
        <>
          <SkeletonCard lines={2} className="db-mb-20" />
          <div className="kpi-grid db-mb-20">
            {Array.from({ length: 6 }).map((_, i) => <SkeletonCard key={i} lines={1} />)}
          </div>
          <div className="db-main-grid">
            <SkeletonCard lines={8} />
            <div className="db-col-stack">
              <SkeletonCard lines={5} />
              <SkeletonCard lines={4} />
            </div>
          </div>
        </>
      ) : statusInfo ? (
        <>
          {/* ═══════ Hero（问候卡，neumorphic） ═══════ */}
          <div className="page-hero db-hero">
            <div className="page-hero__row">
              <div className="page-hero__left">
                <div className="page-hero__icon"><Building2 size={20} /></div>
                <div>
                  {statusInfo.isTemporary ? <div className="page-hero__eyebrow">临时供应商</div> : null}
                  <h1 className="page-hero__title">{statusInfo.name}</h1>
                  <div className="page-hero__sub db-hero-sub">
                    <span className={`sp-status ${STATUS_TYPE[statusInfo.status] || "pending"}`}>{STATUS_LABEL[statusInfo.status] || statusInfo.status}</span>
                    {daysSinceReg ? <span className="db-hero-meta">入驻 {daysSinceReg} 天</span> : null}
                    {statusInfo.status === "PENDING" ? (
                      <span className="db-hero-hint">审核中 — 通常 3 个工作日内完成</span>
                    ) : statusInfo.status === "RETURNED" ? (
                      <span className="db-hero-hint warn">{statusInfo.returnReason || "资料被退回，请补正"}</span>
                    ) : null}
                    <ServerClock />
                  </div>
                </div>
              </div>
              {statusInfo.isTemporary ? (
                <div className="page-hero__right db-hero-right">
                  <div className="db-temp-banner">
                    <span className={`db-temp-countdown${isExpiringSoon ? " expiring" : ""}`}>
                      <Clock size={14} className="db-clock-ic" />
                      {expireDate} 到期 · 剩 <strong>{daysRemaining}</strong> 天
                    </span>
                    <button className="neu-btn-soft" onClick={() => router.push("/convert")}>转为正式供应商</button>
                  </div>
                </div>
              ) : null}
            </div>
            {/* 下横线收底（2026-09-18 对齐 :3005 账号管理 page-hero__divider 与 SpPageHero） */}
            <div className="page-hero__divider" />
          </div>

          {/* 快捷入口（2026-09-28）：工作台此前只有 3 个跳转出口，核心模块不可点达——
              补齐 我的投标/成交履约/异议投诉/公告中心/证书与U盾 五个瓷片直达 */}
          <nav className="db-quick" aria-label="快捷入口">
            {[
              { href: "/my-bids", icon: FileCheck, label: "我的投标", desc: "跟踪投标与合作历史" },
              { href: "/award-letters", icon: Trophy, label: "成交履约", desc: "通知书、合同与框架协议" },
              { href: "/objections", icon: MessageSquareWarning, label: "异议投诉", desc: "在线提出异议并查看答复" },
              { href: "/announcements", icon: Bell, label: "公告中心", desc: "公告与政策" },
              { href: "/profile/ukey", icon: KeyRound, label: "证书与U盾", desc: "投标加密证书管理" },
            ].map(({ href, icon: Icon, label, desc }) => (
              <button key={href} type="button" className="db-quick-tile" onClick={() => router.push(href)}>
                <span className="db-quick-icon" aria-hidden="true"><Icon size={17} strokeWidth={1.8} /></span>
                <span className="db-quick-copy">
                  <span className="db-quick-label">{label}</span>
                  <span className="db-quick-desc">{desc}</span>
                </span>
                <ArrowRight size={14} aria-hidden="true" className="db-quick-arrow" />
              </button>
            ))}
          </nav>

          {/* 供应商侧统一待办：由资料、项目、通知书与合同履约状态聚合 */}
          <section className="sp-module db-task-panel" aria-labelledby="supplier-task-title">
            <div className="sp-module-header">
              <div>
                <h2 id="supplier-task-title" className="sp-module-title">当前待办</h2>
              </div>
              <span className="db-task-count" aria-label={`共 ${currentTasks.length} 项待办`}>{currentTasks.length}</span>
            </div>
            {currentTasks.length === 0 ? (
              <div className="db-task-empty"><CheckCircle2 size={18} /> 暂无紧急事项</div>
            ) : (
              <div className="db-task-list">
                {currentTasks.map((task) => (
                  <button
                    key={task.id}
                    type="button"
                    className={`db-task-item ${task.urgency}`}
                    onClick={() => router.push(task.href)}
                  >
                    <span className="db-task-main">
                      <span className="db-task-source">{task.source}</span>
                      <span className="db-task-title">{task.title}</span>
                      <span className="db-task-description">{task.description}</span>
                    </span>
                    <span className="db-task-action">
                      {task.dueAt ? dayjs(task.dueAt).format("MM-DD HH:mm") : "查看处理"}
                      <ArrowRight size={14} aria-hidden="true" />
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>

          {/* ═══════ Two-column body ═══════ */}
          <div className="db-body">
            {/* LEFT: bid projects */}
            <section className="sp-module db-panel-left">
              <div className="sp-module-header">
                <h2 className="sp-module-title">采购项目</h2>
                <button className="neu-btn-xs" onClick={() => router.push("/bids")}>全部<ArrowRight size={12} /></button>
              </div>
              {projectRows.length === 0 ? (
                <div className="sp-empty db-empty-pad">
                  <div className="sp-empty-icon"><Folder size={22} strokeWidth={1.75} /></div>
                  <div className="sp-empty-text">暂无采购项目</div>
                </div>
              ) : (
                <div className="db-list">
                  {projectRows.map((row) => (
                    <button
                      key={row.project.id}
                      type="button"
                      className={`db-list-row ${row.urgency}`}
                      onClick={() => router.push(`/bids/${row.project.id}?from=list`)}
                    >
                      <div className="db-list-info">
                        <span className="db-list-name">{row.project.name}</span>
                        <span className="db-list-code">{row.project.projectCode}</span>
                      </div>
                      <div className="db-list-right">
                        <span
                          className="db-list-stage"
                          style={{ "--stage-c": STAGES.find((s) => s.key === row.project.stage)?.color || "var(--stage-default)" } as React.CSSProperties}
                        >
                          {STAGES.find((s) => s.key === row.project.stage)?.label || row.project.stage}
                        </span>
                        <span className={`db-list-dl ${row.urgency}`}>
                          <Clock size={11} strokeWidth={2} aria-hidden="true" />
                          {row.urgency === "past" ? "已截止" : row.urgency === "critical" ? `剩${row.daysLeft}天` : `${row.daysLeft}天`}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>

            {/* RIGHT: profile + notifications stack */}
            <div className="db-right-stack">
              {/* RIGHT TOP: 资料完整度（B3-2：临时供应商的补全出口=转正向导 /convert，别引向侧栏不存在的企业信息页） */}
              <section className="sp-module db-panel-comp">
                <div className="sp-module-header">
                  <h2 className="sp-module-title">资料完善</h2>
                  <button className="neu-btn-xs" onClick={() => (statusInfo.isTemporary ? router.push("/convert") : router.push("/profile"))}>
                    {statusInfo.isTemporary ? "转正" : "完善"}<ArrowRight size={12} />
                  </button>
                </div>
                {/* Ring + total score */}
                <div className="db-comp-top">
                  <div className="db-comp-ring">
                    <svg width="84" height="84" viewBox="0 0 84 84">
                      <circle cx="42" cy="42" r="36" fill="none" stroke="transparent" strokeWidth="6" />
                      <circle
                        cx="42" cy="42" r="36"
                        fill="none"
                        stroke={profileScore >= 80 ? "var(--success)" : profileScore >= 50 ? "var(--warning)" : "var(--danger)"}
                        strokeWidth="6"
                        strokeLinecap="round"
                        strokeDasharray={`${ringCircumference * profileScore / 100} ${ringCircumference * (1 - profileScore / 100)}`}
                        transform="rotate(-90 42 42)"
                      />
                    </svg>
                    <span className="db-comp-score">{profileScore}<small>分</small></span>
                  </div>
                  <div className="db-comp-bars">
                    {completenessCats.map((cat) => (
                      <div key={cat.key} className={`db-comp-bar-row${cat.max > 0 && cat.score >= cat.max ? " is-full" : ""}`} style={{ "--c": cat.color } as React.CSSProperties}>
                        <div className="db-comp-bar-head">
                          <span className="db-comp-bar-icon"><cat.icon size={13} /></span>
                          <span className="db-comp-bar-label">{cat.label}</span>
                          <span className="db-comp-bar-stat">{catStatLabel(cat)}</span>
                        </div>
                        <div className="db-comp-bar-track">
                          <div
                            className="db-comp-bar-fill"
                            style={{ width: cat.max > 0 ? `${(cat.score / cat.max) * 100}%` : "0%" }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
                {/* Missing hints */}
                {completenessCats.some((c) => c.missing.length > 0) ? (
                  <div className="db-comp-missing">
                    {completenessCats.map((cat) => (
                      <span key={`m-${cat.key}`} style={{ "--c": cat.color } as React.CSSProperties}>
                        {cat.missing.map((m) => (
                          <button type="button" key={m} className="db-comp-missing-tag" onClick={() => (statusInfo.isTemporary ? router.push("/convert") : router.push("/profile"))}>
                            <span className="db-comp-missing-dot" />
                            {m}
                          </button>
                        ))}
                      </span>
                    ))}
                  </div>
                ) : (
                  <div className="db-comp-done">
                    <CheckCircle2 /> 所有资料已完善
                  </div>
                )}
              </section>

              {/* RIGHT BOTTOM: notifications */}
              <section className="sp-module db-panel-msg">
                <div className="sp-module-header">
                  <h2 className="sp-module-title">最近消息</h2>
                  <button className="neu-btn-xs" onClick={() => router.push("/notifications")}>全部<ArrowRight size={12} /></button>
                </div>
                {notifFeed.length === 0 ? (
                  <div className="sp-empty db-empty-pad db-empty-pad--sm">
                    <div className="sp-empty-icon"><Bell size={22} strokeWidth={1.75} /></div>
                    <div className="sp-empty-text">暂无消息</div>
                  </div>
                ) : (
                  <div className="db-msg-list">
                    {notifFeed.map((n, idx) => (
                      <button
                        key={n.id}
                        type="button"
                        className={`db-msg-row${!n.isRead ? " unread" : ""}${idx === notifFeed.length - 1 ? " is-last" : ""}`}
                        onClick={() => openNotifDetail(n)}
                      >
                        <span className="db-msg-dot" style={{ "--c": n.color.dot, "--g": n.color.glow } as React.CSSProperties} />
                        <div className="db-msg-body">
                          <span className={`db-msg-title${!n.isRead ? " unread" : ""}`}>{n.title}</span>
                          {n.content ? <span className="db-msg-ct">{n.content}</span> : null}
                        </div>
                        <span className="db-msg-time">{dayjs(n.createdAt).format("MM-DD HH:mm")}</span>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </div>
        </>
      ) : null}


      {/* 通知详情弹窗（cgzxui neumorphic） */}
      <SpDialog
        open={notifDetail !== null}
        onClose={() => setNotifDetail(null)}
        title={notifDetail?.title || "通知详情"}
        width={600}
        footer={
          <div className="nd-footer">
            {notifDetail && !notifDetail.isRead ? (
              <button
                className="nd-btn nd-btn--danger"
                onClick={() => {
                  const id = notifDetail.id;
                  setNotifDetail((d: any) => (d ? { ...d, isRead: true } : d));
                  markAsRead(id).catch(() => {});
                }}
              >
                标为已读
              </button>
            ) : null}
            <button className="nd-btn nd-btn--soft" onClick={() => setNotifDetail(null)}>关闭</button>
          </div>
        }
      >
        {notifDetail ? (
          <div className="nd-body">
            <span className="nd-time">{dayjs(notifDetail.createdAt).format("YYYY-MM-DD HH:mm")}</span>
            <div className="nd-content">{notifDetail.content}</div>
          </div>
        ) : null}
      </SpDialog>
    </div>
  );
}
