"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { downloadNegotiationFilesGated, NegoPasswordDialog, type NegoFilesMeta } from "@/components/nego-download";
import dayjs from "dayjs";
import {
  ArrowRight,
  ChevronRight,
  ClipboardList,
  FileText,
  Search,
  TriangleAlert,
  X,
} from "lucide-react";;;
import { serverNowMs, STAGE_LABEL, tenderDocumentLabel } from "@water-erp/shared";
import { bidApi } from "@/lib/api/bid";
import { BidIntentCancelDialog, BidIntentDialog } from "@/components/bid-intent-dialog";
import { intentButtonState } from "@/lib/bid-intent-button";
import { SpPageHero } from "@/components/sp-page-hero";
import { SpButton, SpPagination, EmptyState } from "@/components/ui";
import { CountdownTimer } from "@/components/countdown-timer";
import { ServerClock } from "@/components/server-clock";
import "@/styles/pages/bids.css";
import "@/styles/pages/shared.css"; // 卡片三件套/骨架屏基座（2026-09-02 去重抽出，跨页共用）

/** 中文日期时间 → YYYY-MM-DD HH:mm（与开标时间展示格式一致）；解析失败返 null */
function cnDatetimeToIso(s: string): string | null {
  const m = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")} ${m[4].padStart(2, "0")}:${m[5]}`;
}

/** 采购文件获取区间统一为 YYYY-MM-DD HH:mm ~ YYYY-MM-DD HH:mm（与开标时间格式一致） */
function formatAcquireWindow(raw: string): string {
  const segs = raw.split(/至|-|~|～/).map((s) => s.trim()).filter(Boolean);
  if (segs.length >= 2) {
    const a = cnDatetimeToIso(segs[0]);
    const b = cnDatetimeToIso(segs[1]);
    if (a && b) return `${a} ~ ${b}`;
  }
  const single = cnDatetimeToIso(raw);
  return single ? `至 ${single}` : raw;
}

// X-P2-03：label 收敛 shared STAGE_LABEL + 补 ABORTED（流标徽标不再空白）
const stageMap: Record<string, { label: string; color: string }> = {
  DOWNLOAD: { label: STAGE_LABEL.DOWNLOAD, color: "var(--bid-stage-download)" },
  SUBMIT: { label: STAGE_LABEL.SUBMIT, color: "var(--bid-stage-submit)" },
  OPENING: { label: STAGE_LABEL.OPENING, color: "var(--bid-stage-opening)" },
  EVALUATING: { label: STAGE_LABEL.EVALUATING, color: "var(--bid-stage-evaluating)" },
  ABORTED: { label: STAGE_LABEL.ABORTED, color: "var(--danger)" },
  ARCHIVED: { label: STAGE_LABEL.ARCHIVED, color: "var(--bid-stage-archived)" },
};

function isSubmitStage(stage: string) {
  return stage === "SUBMIT";
}
/** DOWNLOAD 阶段截止临近（≤3 天）→ 粉色色轨（截止判断走服务器标准时钟，本地时钟可篡改） */
function isDeadlineClose(deadline: string): boolean {
  if (!deadline) return false;
  const diff = (new Date(deadline).getTime() - serverNowMs()) / 86400000;
  return diff > 0 && diff <= 3;
}
function rowClass(p: any) {
  if (p.stage === "SUBMIT") return "is-submit";
  if (p.stage === "DOWNLOAD" && isDeadlineClose(p.deadline)) return "is-dl-close";
  return "";
}

/** 获取窗口状态：未开始 / 进行中 / 已结束（直接采购项目仅公告发布后可见的门控由后端把关） */
function negoWindowState(p: any): "before" | "open" | "after" {
  const n = p.negotiation;
  if (!n) return "before";
  const now = serverNowMs();
  // 后端存 'YYYY-MM-DD HH:mm'（空格分隔）——Safari 的 Date 解析不接受空格形态
  // （Invalid Date → 窗口恒 open），统一替换为 ISO 'T' 再解析（Chrome/Safari 双兼容）
  const s = new Date(String(n.acquireStartTime || "").replace(" ", "T")).getTime();
  const e = new Date(String(n.acquireEndTime || "").replace(" ", "T")).getTime();
  if (!isNaN(s) && now < s) return "before";
  if (!isNaN(e) && now > e) return "after";
  return "open";
}

/** 可投标项目列表 — 服务端真分页 + 服务端 search 过滤 */
export default function BidListPage() {
  const [firstLoad, setFirstLoad] = useState(true);
  const [search, setSearch] = useState("");
  const [filterScope] = useState("");
  const [page, setPage] = useState(1);
  const pageSize = 10;
  const [projects, setProjects] = useState<any[]>([]);
  // 拟参与 / 取消参与 弹窗的目标行（2026-11-12 确认、2026-12-11 起开标前 24 小时前可取消）：
  // 成功后就地改行状态，不整页 reload
  const [intentTarget, setIntentTarget] = useState<any | null>(null);
  const [intentCancelTarget, setIntentCancelTarget] = useState<any | null>(null);
  const [blacklisted, setBlacklisted] = useState(false);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [negoLoading, setNegoLoading] = useState<string>("");
  // 谈判采购文件解密下载（2026-11-05）：记录待下载项目（弹窗确认后带密码下载）
  const [negoPwdFor, setNegoPwdFor] = useState<{ projectId: string; meta: NegoFilesMeta } | null>(null);

  async function doDownloadNegoWithPwd(pwd: string) {
    if (!negoPwdFor) return;
    const { projectId, meta } = negoPwdFor;
    setNegoPwdFor(null);
    setNegoLoading(projectId);
    try {
      await downloadNegotiationFilesGated(meta, pwd);
    } finally {
      setNegoLoading("");
    }
  }

  const pageRef = useRef(page);
  const searchRef = useRef(search);
  const loadingRef = useRef(loading);
  pageRef.current = page;
  searchRef.current = search;
  loadingRef.current = loading;

  const load = useCallback(
    async (p?: number, s?: string) => {
      const pg = p ?? pageRef.current;
      const se = s ?? searchRef.current;
      setLoading(true);
      setError(false);
      try {
        const res: any = await bidApi.listProjects({ page: pg, pageSize, search: se, scope: filterScope || undefined });
        const items = Array.isArray(res) ? res : res.items || [];
        setBlacklisted(!!res.blacklisted);
        setProjects(items);
        setTotal(res.total ?? items.length);
      } catch {
        setError(true);
      } finally {
        setLoading(false);
        setFirstLoad(false);
      }
    },
    [pageSize, filterScope],
  );

  const retryLoad = useCallback(() => {
    load();
  }, [load]);

  // 搜索防抖（300ms），回到第 1 页（挂载首次触发跳过 — 对应 Vue watch 只在变更时触发）
  const searchMounted = useRef(false);
  useEffect(() => {
    if (!searchMounted.current) {
      searchMounted.current = true;
      return;
    }
    const timer = setTimeout(() => {
      setPage(1);
      pageRef.current = 1;
      load(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [search, load]);

  useEffect(() => {
    load();
  }, [load]);

  // 实时兜底：列表页无项目级 WS 房间，回到页面（焦点/可见）时自动重载——
  // 新公告开放投递（submission:opened）与阶段流转（在线开标/专家评标等）即时反映
  useEffect(() => {
    const onPageVisible = () => {
      if (document.visibilityState === "visible" && !loadingRef.current) load();
    };
    window.addEventListener("focus", onPageVisible);
    document.addEventListener("visibilitychange", onPageVisible);
    return () => {
      window.removeEventListener("focus", onPageVisible);
      document.removeEventListener("visibilitychange", onPageVisible);
    };
  }, [load]);

  function onPageChange(p: number) {
    setPage(p);
    pageRef.current = p;
    load(p);
  }

  // 谈判采购文件下载：解密下载先弹密码窗（2026-11-05 治理——后端不再下发密码），
  // 免费/旧 paid（后端归一免费）直接逐文件带 token 下载
  async function downloadNegotiationFiles(p: any) {
    setNegoLoading(p.id);
    try {
      const res: any = await bidApi.getNegotiationFiles(p.id);
      if (res.downloadMode === "encrypted") {
        setNegoPwdFor({ projectId: p.id, meta: res });
        return;
      }
      await downloadNegotiationFilesGated(res);
    } catch {
      /* API 层已全局错误 toast */
    } finally {
      setNegoLoading("");
    }
  }

  return (
    <div className="page-container">
      {firstLoad && loading ? (
        <div className="skel-wrap">
          <div className="skel-hero"><span className="sp-skel h-[13px] w-[120px]" /><span className="sp-skel mt-3 h-6 w-[220px]" /><span className="sp-skel mt-2.5 h-3.5 w-[320px]" /></div>
          <div className="skel-filter"><span className="sp-skel h-9 w-[300px]" /><span className="sp-skel h-9 flex-1" /></div>
          {[1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="skel-row"><div className="flex-1"><span className="sp-skel h-[18px] w-3/5" /><span className="sp-skel mt-2.5 h-3 w-2/5" /></div><span className="sp-skel h-9 w-[120px]" /></div>
          ))}
        </div>
      ) : error ? (
        <div className="sp-error-block">
          <div className="sp-error-icon"><TriangleAlert size={22} strokeWidth={1.75} /></div>
          <div className="sp-error-text">数据加载失败</div>
          <div className="sp-error-desc">网络或服务异常，请稍后重试</div>
          <SpButton variant="primary" onClick={retryLoad}>刷新</SpButton>
        </div>
      ) : (
        <div style={loading ? { opacity: 0.6, pointerEvents: "none", transition: "opacity .2s" } : undefined}>
          <SpPageHero
            icon={FileText}
            title="项目机会"
            sub="发现可参与项目与资格预审，按公告投递文件"
            actions={<span className="page-hero__stat page-hero__stat--info">共 {total} 个</span>}
          />

          {blacklisted && (
            <div className="mb-3 flex items-start gap-2 rounded-[14px] bg-[#fff7f5] px-4 py-3 text-[13px] leading-relaxed text-[#b3261e]">
              <TriangleAlert size={15} className="mt-0.5 shrink-0" />
              <span>贵单位已被列入黑名单，暂不可参与投标。如有疑问请联系采购中心。</span>
            </div>
          )}

          <div className="bid-toolbar">
            <div className="bid-search">
              <span className="bs-icon"><Search size={14} strokeWidth={1.75} /></span>
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索项目名称或编号"
                aria-label="搜索项目名称或编号"
              />
              {search && (
                <button type="button" className="bs-clear" aria-label="清空" onClick={() => setSearch("")}>
                  <X size={13} strokeWidth={2} />
                </button>
              )}
            </div>
            {/* A-98：服务器标准时间常显（与截止预检/倒计时同源 /api/time） */}
            <span className="ml-auto text-muted-foreground">
              <ServerClock />
            </span>
          </div>

          {projects.length > 0 ? (
            <div className="opportunity-list">
              {projects.map((p) => {
                const winState = negoWindowState(p);
                return (
                  <article key={p.id} className={`opportunity-row ${rowClass(p)}`} aria-labelledby={`bid-project-${p.id}`}>
                    <div className="row-main">
                      <div className="row-title-line">
                        <h3 id={`bid-project-${p.id}`}>{p.name}</h3>
                        <span className={`bid-tag ${p.stage === "SUBMIT" ? "bid-tag-submit" : ""}`}>
                          {p.accessScope === "INVITED" || p.accessScope === "DESIGNATED" ? "受邀" : "公告"}
                        </span>
                        <span
                          className="bid-stage"
                          style={{ "--stage-c": stageMap[p.stage]?.color || "var(--stage-default)" } as React.CSSProperties}
                        >
                          {stageMap[p.stage]?.label || p.stage}
                        </span>
                      </div>
                      <div className="row-meta">
                        <span className="meta-code">{p.projectCode}</span>
                        <span className="meta-sep">·</span>
                        <span>{p.procurementMethod}</span>
                      </div>
                      {/* 统一关键时间信息（所有项目）：采购文件获取 + 开标时间 + （谈判）文件下载。
                          开标时间只在此处展示一次；非谈判项目用 downloadDeadline 作获取截止兜底 */}
                      {(() => {
                        const nego = p.negotiation;
                        const acquireStart = nego?.acquireStartTime;
                        const acquireEnd = nego?.acquireEndTime;
                        const acquireText = (acquireStart && acquireEnd)
                          ? `${dayjs(acquireStart).format("YYYY-MM-DD HH:mm")} ~ ${dayjs(acquireEnd).format("YYYY-MM-DD HH:mm")}`
                          : p.downloadDeadline
                            ? `至 ${dayjs(p.downloadDeadline).format("YYYY-MM-DD HH:mm")}`
                            // 非谈判项目：PMI 阶段提取的中文区间 → 统一格式
                            : (typeof p.documentAcquireTime === 'string' && p.documentAcquireTime.trim())
                              ? formatAcquireWindow(p.documentAcquireTime.trim())
                              : "";
                        const openText = p.openTime ? dayjs(p.openTime).format("YYYY-MM-DD HH:mm") : "";
                        if (!acquireText && !openText && !nego) return null;
                        return (
                          <div className="row-nego">
                            {acquireText && (
                              <span className="nego-item">
                                <span className="nego-label">{tenderDocumentLabel(p.procurementMethod)}获取</span>
                                <span className="nego-val">{acquireText}</span>
                              </span>
                            )}
                            {openText && (
                              <span className="nego-item">
                                <span className="nego-label">开标时间</span>
                                <span className="nego-val">{openText}</span>
                              </span>
                            )}
                            {nego && (
                              <button
                                type="button"
                                className={`neu-btn-xs nego-dl ${winState === "open" ? "is-open" : ""} ${winState === "before" ? "is-before" : ""}`}
                                disabled={winState !== "open" || negoLoading === p.id}
                                onClick={() => downloadNegotiationFiles(p)}
                              >
                                {negoLoading === p.id
                                  ? "下载中…"
                                  : winState === "before"
                                    ? `未开放（${nego.fileCount} 个文件）`
                                    : winState === "after"
                                      ? "已截止"
                                      : `下载采购文件（${nego.fileCount}）`}
                              </button>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                    <div className={`row-deadline ${isSubmitStage(p.stage) ? "submit-deadline" : ""}`}>
                      <small>投标截止</small>
                      <strong className={p.deadline && new Date(p.deadline).getTime() < Date.now() && isSubmitStage(p.stage) ? "line-through opacity-60" : ""}>
                        {dayjs(p.deadline).format("YYYY-MM-DD HH:mm")}
                      </strong>
                      <CountdownTimer deadline={p.deadline} />
                    </div>
                    <div className="row-actions">
                      {p.intentApplicable && (() => {
                        // 拟参与 / 取消参与（开标前 24 小时前）/ 已确认参与——与详情操作条同一判定
                        const button = intentButtonState({
                          intentApplicable: true,
                          confirmed: !!p.myIntent,
                          intentConfirmable: !!p.intentConfirmable,
                          intentCancellable: !!p.intentCancellable,
                          intentCancelDeadline: p.intentCancelDeadline ?? null,
                        }, serverNowMs());
                        if (button === "hidden") return null;
                        if (button === "cancel") {
                          return (
                            <button type="button" className="neu-btn-xs row-action" onClick={() => setIntentCancelTarget(p)}>
                              取消参与
                            </button>
                          );
                        }
                        return button === "confirm" ? (
                          <button type="button" className="neu-btn-xs row-action intent-cta" onClick={() => setIntentTarget(p)}>拟参与</button>
                        ) : (
                          <button type="button" className="neu-btn-xs row-action" disabled>已确认参与</button>
                        );
                      })()}
                      <Link
                        href={`/bids/${encodeURIComponent(p.id)}?from=list`}
                        className="opportunity-detail-link neu-btn-xs row-action"
                        aria-label={`查看项目 ${p.name}详情`}
                      >
                        详情<ChevronRight size={13} strokeWidth={2} className="detail-chevron" aria-hidden="true" />
                      </Link>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            !loading && (
              /* 空态与公告公示等板块同款：装入模块卡（card）而非裸浮在页面底色上 */
              <div className="mt-[18px]">
                <EmptyState
                  card
                  icon={ClipboardList}
                  title="暂无可参与的项目"
                  desc={search || filterScope
                    ? "没有符合当前筛选条件的项目，试试调整搜索关键词"
                    : "当前没有处于投标期内（文件下载与投递阶段，且未到投标截止时间）的项目"}
                >
                  {!search && !filterScope && (
                    <Link href="/my-bids" className="neu-btn-soft">
                      查看我的投标<ArrowRight size={14} strokeWidth={1.85} />
                    </Link>
                  )}
                </EmptyState>
              </div>
            )
          )}

          {total > pageSize && (
            <div className="pagination-wrap">
              <SpPagination page={page} pageSize={pageSize} total={total} onChange={onPageChange} />
            </div>
          )}
        </div>
      )}

      {/* 谈判采购文件解密下载密码弹窗（2026-11-05） */}
      <NegoPasswordDialog open={!!negoPwdFor} busy={!!negoLoading}
        onClose={() => setNegoPwdFor(null)}
        onConfirm={doDownloadNegoWithPwd} />

      {/* 拟参与确认 / 取消参与 弹窗：成功后就地改行状态（取消后能否重新确认看接口返回） */}
      {intentTarget && (
        <BidIntentDialog
          open
          projectId={intentTarget.id}
          projectName={intentTarget.name}
          procurementMethod={intentTarget.procurementMethod}
          onClose={() => setIntentTarget(null)}
          // 确认后：按钮换成「取消参与」，取消截止时刻取接口返回（开标时间 − 24 小时）
          onConfirmed={(state) =>
            setProjects((prev) =>
              prev.map((x) => (x.id === intentTarget.id
                ? { ...x, myIntent: true, intentConfirmable: state.intentConfirmable, intentCancellable: state.intentCancellable, intentCancelDeadline: state.intentCancelDeadline }
                : x)),
            )
          }
        />
      )}
      {intentCancelTarget && (
        <BidIntentCancelDialog
          open
          projectId={intentCancelTarget.id}
          projectName={intentCancelTarget.name}
          procurementMethod={intentCancelTarget.procurementMethod}
          deadlinePassed={!!intentCancelTarget.deadline && new Date(intentCancelTarget.deadline).getTime() <= serverNowMs()}
          onClose={() => setIntentCancelTarget(null)}
          onCancelled={(state) =>
            setProjects((prev) =>
              prev.map((x) => (x.id === intentCancelTarget.id
                ? { ...x, myIntent: false, intentConfirmable: state.intentConfirmable, intentCancellable: false, intentCancelDeadline: null }
                : x)),
            )
          }
        />
      )}
    </div>
  );
}
