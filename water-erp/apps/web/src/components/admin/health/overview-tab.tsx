'use client';

import { Fragment, useState } from 'react';
import { toast } from 'sonner';
import { Modal, TableSkeleton } from '@/components/workbench';
import { Skeleton } from '@/components/workbench/skeleton';
import { fmtAgo, fmtDuration, healthApi, type HealthReport, type RecentError } from './health-api';

/* ═══════════════════════════════════════════════════════════════
   系统健康 · 运行总览 Tab（2026-10-30 自 page.tsx 平移，内容与口径零改动）：
   24h 双泳道趋势 → 错误/慢接口榜 → AI 队列卡（失败可操作）+ 2 Modal
   文案（2026-11-30 裁定）：不写 P95、队列、进程这类说法，耗时不让人自己换算；
   接口先说中文的功能或动作名、原始路径放在后面小字；统计范围写在正文里，不藏进悬浮提示
   ═══════════════════════════════════════════════════════════════ */

/** 24 小时趋势：上泳道请求量面积线、下泳道错误柱（小倍数，各自单轴，共享时间轴） */
function TrendChart({ series }: { series: HealthReport['api24h']['series'] }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 720, L1_H = 96, GAP = 20, L2_H = 56, H = L1_H + GAP + L2_H;
  const RULE = 'oklch(0.6 0.04 258 / 0.16)';
  const maxTotal = Math.max(1, ...series.map((s) => s.total));
  const maxErr = Math.max(1, ...series.map((s) => s.errors));
  const colW = W / Math.max(1, series.length);
  const x = (i: number) => (i + 0.5) * colW;
  const y1 = (v: number) => L1_H - (v / maxTotal) * (L1_H - 10);      // 泳道1底=基线
  const y2 = (v: number) => H - (v / maxErr) * (L2_H - 8);            // 泳道2底=基线
  const areaPath = `M0,${L1_H} ` + series.map((s, i) => `L${x(i).toFixed(1)},${y1(s.total).toFixed(1)}`).join(' ') + ` L${W},${L1_H} Z`;
  const linePath = series.map((s, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y1(s.total).toFixed(1)}`).join(' ');
  const barW = colW * 0.55;
  const h = hover != null ? series[hover] : null;
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-[180px] w-full" role="img" aria-label="近 24 小时请求量与错误趋势">
        {/* 泳道标题（文字用文字色，不抢数据） */}
        <text x="4" y="12" fontSize="10" fill="var(--muted-foreground)">请求量</text>
        <text x="4" y={L1_H + GAP - 8} fontSize="10" fill="var(--muted-foreground)">错误数</text>
        {/* 泳道1：请求量（面积 + 2px 线） */}
        <line x1="0" x2={W} y1={L1_H} y2={L1_H} stroke={RULE} strokeWidth="1" />
        <path d={areaPath} fill="var(--brand)" opacity="0.12" />
        <path d={linePath} fill="none" stroke="var(--brand)" strokeWidth="2" strokeLinejoin="round" />
        {/* 泳道2：错误柱（细柱、贴基线、小圆角） */}
        <line x1="0" x2={W} y1={H} y2={H} stroke={RULE} strokeWidth="1" />
        {series.map((s, i) => s.errors > 0 && (
          <rect key={`e-${i}`} x={x(i) - barW / 2} y={y2(s.errors)} width={barW} height={H - y2(s.errors)}
            fill="var(--danger)" opacity="0.75" rx="2" />
        ))}
        {/* 悬停十字线 */}
        {hover != null && <line x1={x(hover)} x2={x(hover)} y1="0" y2={H} stroke="var(--brand)" strokeWidth="1" strokeDasharray="3 3" opacity="0.55" />}
        {/* 命中区：整列高（大于标记本身） */}
        {series.map((_, i) => (
          <rect key={`hit-${i}`} x={i * colW} y="0" width={colW} height={H} fill="transparent"
            onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} />
        ))}
      </svg>
      {h && (
        <div className="pointer-events-none absolute top-1 z-10 flex min-w-[92px] flex-col gap-0.5 rounded-[10px] bg-[oklch(1_0_0_/_0.96)] px-2.5 py-1.5 text-[11px] shadow-[inset_0_1px_0_oklch(1_0_0_/_0.8),2px_2px_6px_oklch(0.55_0.03_258_/_0.14)]"
          style={{ left: `min(max(${((hover! + 0.5) / series.length) * 100}%, 9%), 91%)`, transform: 'translateX(-50%)' }}>
          <div className="font-semibold text-[var(--foreground)]">{h.hour}</div>
          <div className="flex items-center gap-1.5 text-[var(--foreground)]"><span className="h-1.5 w-1.5 rounded-full bg-[var(--brand)]" />请求 {h.total}</div>
          <div className="flex items-center gap-1.5 text-[var(--foreground)]"><span className="h-1.5 w-1.5 rounded-full bg-[var(--danger)]" />错误 {h.errors}</div>
        </div>
      )}
      <div className="mt-1 flex justify-between text-[10px] text-[var(--muted-foreground)]">
        <span>{series[0]?.hour}</span><span>现在</span>
      </div>
    </div>
  );
}

/** 接口这一格怎么显示：先说中文的功能或动作名，原始路径放后面小字；说不出中文名就只显示路径 */
function RouteCell({ label, route }: { label?: string | null; route: string }) {
  return (
    <td className="max-w-[280px] text-left" title={route}>
      <div className="min-w-0">
        {label && <div className="truncate font-medium text-[var(--foreground)]">{label}</div>}
        <span className={`block truncate font-mono ${label ? 'text-[10px] text-[var(--muted-foreground)]' : 'text-xs'}`}>{route}</span>
      </div>
    </td>
  );
}

export function OverviewTab({ data, loading, isAdmin, reload }: {
  data: HealthReport | null;
  loading: boolean;
  isAdmin: boolean;
  reload: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [errDetail, setErrDetail] = useState<{ open: boolean; rows: RecentError[]; loading: boolean; route?: string; label?: string | null }>({ open: false, rows: [], loading: false });
  const [confirmAct, setConfirmAct] = useState<null | { kind: 'retry' | 'clear'; queue: 'tender' | 'bidder'; failed: number }>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const openErrDetail = async (route?: string, label?: string | null) => {
    setErrDetail({ open: true, rows: [], loading: true, route, label });
    try { setErrDetail({ open: true, rows: await healthApi<RecentError[]>('/recent-errors?limit=20'), loading: false, route, label }); }
    catch (e) { setActionError((e as Error).message); setErrDetail((s) => ({ ...s, loading: false })); }
  };

  const runQueueAction = async (kind: 'retry' | 'clear', queue: 'tender' | 'bidder') => {
    setBusy(true);
    try {
      const r = await healthApi<{ retried?: number; skipped?: number; cleaned?: number }>(`/queue/${queue}/${kind === 'retry' ? 'retry-failed' : 'clear-failed'}`, { method: 'POST' });
      setConfirmAct(null);
      void reload();
      toast.success(kind === 'retry'
        ? `已安排重新处理 ${r.retried ?? 0} 个任务${r.skipped ? `，${r.skipped} 个无法重试` : ''}`
        : `已移除 ${r.cleaned ?? 0} 条失败记录`);
    } catch (e) { setActionError((e as Error).message); }
    finally { setBusy(false); }
  };

  const queues = [
    { key: 'tender' as const, name: '采购文件解析', q: data?.queues.tenderProcessing },
    { key: 'bidder' as const, name: '投递文件逐项分析', q: data?.queues.bidderProcessing },
  ];
  const waitingTotal = (data?.queues.tenderProcessing?.waiting ?? 0) + (data?.queues.bidderProcessing?.waiting ?? 0);

  return (
    <>
      {actionError && (
        <div className="wb-alert wb-alert--warning">{actionError}</div>
      )}

      {/* ═══ 24h 趋势（双泳道）═══ */}
      <div className="wb-panel p-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-semibold tracking-wide">近 24 小时请求与错误趋势</span>
          {data && (
            <span className="text-xs text-[var(--muted-foreground)]">
              共 {data.api24h.total.toLocaleString()} 次 · 错误 {data.api24h.errors}（{data.api24h.errorRate}%） · 95% 的请求不超过 {fmtDuration(data.api24h.p95ms)}
            </span>
          )}
        </div>
        {loading ? <Skeleton className="h-[190px] w-full" /> : (
          data && data.api24h.total === 0
            ? <p className="py-6 text-center text-xs text-[var(--muted-foreground)]">近 24 小时暂无请求记录</p>
            : <TrendChart series={data!.api24h.series} />
        )}
        {/* 统计范围写在正文里——只放悬浮提示等于没解释 */}
        {data && data.api24h.total > 0 && (
          <p className="mt-1 text-[10px] leading-4 text-[var(--muted-foreground)]">
            统计范围：已登录用户的全部请求（含页面自动刷新），不含未登录和无权限被拒的请求；耗时按操作日志统计。
          </p>
        )}
      </div>

      {/* ═══ 接口表现：报错榜 + 响应最慢榜 ═══ */}
      <div className="grid gap-5 xl:grid-cols-2">
        <div className="neu-table-card">
          <div className="neu-table-card-header flex flex-wrap items-center justify-between gap-3">
            <span className="text-sm font-semibold tracking-wide">今日报错最多的功能</span>
            <button onClick={() => void openErrDetail()} className="neu-btn-xs" disabled={loading}>查看最近错误</button>
          </div>
          <div className="overflow-x-auto">
            <table className="neu-table w-full min-w-[480px]">
              <thead><tr><th>功能</th><th>错误次数</th><th>最近发生</th></tr></thead>
              <tbody>
                {loading ? <TableSkeleton cols={3} rows={4} /> : (data?.topErrors ?? []).length === 0 ? (
                  <tr><td colSpan={3} className="py-8 text-center text-xs text-[var(--muted-foreground)]">今日暂无错误</td></tr>
                ) : (data?.topErrors ?? []).map((e) => (
                  <tr key={`${e.method}-${e.route}`} className="row-clickable" onClick={() => void openErrDetail(`${e.method} ${e.route}`, e.label)}>
                    <RouteCell label={e.label} route={`${e.method} ${e.route}`} />
                    <td className="font-mono tabular-nums text-[var(--danger)]">{e.count}</td>
                    <td className="text-xs text-[var(--muted-foreground)]">{fmtAgo(e.lastAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className="neu-table-card">
          <div className="neu-table-card-header flex flex-wrap items-center justify-between gap-3">
            <span className="text-sm font-semibold tracking-wide">响应最慢的功能 · 近 24 小时</span>
          </div>
          <div className="overflow-x-auto">
            <table className="neu-table w-full min-w-[480px]">
              {/* 「95% 的请求不超过」分两行写：一行放不下会把表格挤出卡片（表头不许换行，这里显式断行） */}
              <thead><tr><th>功能</th><th>95% 的请求<br />不超过</th><th>最慢一次</th><th>次数</th></tr></thead>
              <tbody>
                {loading ? <TableSkeleton cols={4} rows={4} /> : (data?.topSlow ?? []).length === 0 ? (
                  <tr><td colSpan={4} className="py-8 text-center text-xs text-[var(--muted-foreground)]">近 24 小时暂无请求记录</td></tr>
                ) : (data?.topSlow ?? []).map((s) => (
                  <tr key={`${s.method}-${s.path}`}>
                    <RouteCell label={s.label} route={`${s.method} ${s.path}`} />
                    <td className="whitespace-nowrap tabular-nums">{fmtDuration(s.p95ms)}</td>
                    <td className="whitespace-nowrap tabular-nums text-[var(--muted-foreground)]">{fmtDuration(s.maxMs)}</td>
                    <td className="font-mono tabular-nums">{s.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* ═══ AI 分析任务 ═══ */}
      <div className="neu-table-card">
        <div className="neu-table-card-header flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm font-semibold tracking-wide">AI 分析任务</span>
        </div>
        {data && !data.worker.alive && waitingTotal > 0 && (
          <div className="wb-alert wb-alert--warning mx-4 mt-3">分析服务没有运行，{waitingTotal} 个分析任务正在等待——请联系系统维护人员处理</div>
        )}
        <div className="overflow-x-auto">
          <table className="neu-table w-full min-w-[860px]">
            <thead><tr><th>任务类型</th><th>等待中</th><th>执行中</th><th>失败</th><th>最近完成</th><th>操作</th></tr></thead>
            <tbody>
              {loading ? <TableSkeleton cols={6} rows={2} /> : queues.map(({ key, name, q }) => q == null ? (
                <tr key={key}><td colSpan={6} className="py-6 text-center text-xs text-[var(--muted-foreground)]">{name}的任务情况暂时读不到</td></tr>
              ) : (
                <Fragment key={key}>
                  <tr className="row-clickable">
                    <td className="font-medium">{name}</td>
                    <td className={`font-mono tabular-nums ${q.waiting > 0 && !data?.worker.alive ? 'text-[var(--warning)]' : ''}`}>{q.waiting}</td>
                    <td className="font-mono tabular-nums">{q.active}</td>
                    <td className={`font-mono tabular-nums ${q.failed > 0 ? 'text-[var(--danger)]' : ''}`}>{q.failed}</td>
                    <td className="text-xs text-[var(--muted-foreground)]">{fmtAgo(q.lastFinishedAt)}</td>
                    <td>
                      {isAdmin && q.failed > 0 && (
                        <div className="flex justify-center gap-1.5">
                          <button onClick={() => setConfirmAct({ kind: 'retry', queue: key, failed: q.failed })} className="neu-btn-xs is-warning" disabled={busy}>重试失败</button>
                          <button onClick={() => setConfirmAct({ kind: 'clear', queue: key, failed: q.failed })} className="neu-btn-xs is-danger" disabled={busy}>移除失败记录</button>
                        </div>
                      )}
                    </td>
                  </tr>
                  {q.failedJobs.map((j) => (
                    <tr key={j.id}>
                      {/* 任务自己的名字是内部用的固定值，对看的人没有意义，不显示；编号只给管理员备查 */}
                      <td colSpan={6} className="py-2 text-left text-xs text-[var(--muted-foreground)]">
                        <span className="font-medium text-[var(--foreground)]">失败任务</span>
                        {isAdmin && <span className="ml-1.5 font-mono text-[10px]">#{j.id}</span>}
                        <span className="mx-2">·</span>已尝试 {j.attempts} 次
                        <span className="mx-2">·</span>{fmtAgo(j.failedAt)}
                        {/* 失败原因是原始报错，给维护人员排查用；本页只有管理员和领导能进 */}
                        {j.failedReason && (
                          <>
                            <span className="mx-2">·</span>原因：<span className="break-all text-[var(--danger)]">{j.failedReason}</span>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* 错误样例弹层 */}
      <Modal open={errDetail.open} onClose={() => setErrDetail((s) => ({ ...s, open: false }))} title="最近错误明细" description="近 24 小时 · 最多 20 条">
        {errDetail.route && <p className="mb-2 text-xs text-[var(--muted-foreground)]">高亮的行属于所点的功能：{errDetail.label ?? errDetail.route}</p>}
        {errDetail.loading ? (
          <div className="space-y-1.5">
            {[0, 1, 2].map((i) => <Skeleton key={i} className="h-9 w-full rounded-[10px]" />)}
          </div>
        ) : errDetail.rows.length === 0 ? (
          <p className="py-6 text-center text-xs text-[var(--muted-foreground)]">暂无错误记录</p>
        ) : (
          <div className="max-h-[50vh] space-y-1.5 overflow-y-auto">
            {errDetail.rows.map((r, i) => {
              // 所点行是路由模式（/:id），明细行是原始路径——模式化匹配才能命中
              const hit = (() => {
                if (!errDetail.route) return false;
                const sp = errDetail.route.indexOf(' ');
                if (sp < 0 || r.method !== errDetail.route.slice(0, sp)) return false;
                const re = new RegExp(`^${errDetail.route.slice(sp + 1).replace(/:[^/]+/g, '[^/]+')}$`);
                return re.test(r.path);
              })();
              return (
                <div key={i} className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-[10px] px-3 py-2 text-xs ${hit ? 'bg-[color-mix(in_oklch,var(--warning)_10%,transparent)]' : 'bg-[oklch(0.975_0.012_258_/_0.6)]'}`}>
                  <span className={`font-mono font-semibold ${r.statusCode >= 500 ? 'text-[var(--danger)]' : 'text-[var(--warning)]'}`}>{r.statusCode}</span>
                  {r.label && <span className="font-medium text-[var(--foreground)]">{r.label}</span>}
                  <span className={`font-mono ${r.label ? 'text-[10px] text-[var(--muted-foreground)]' : 'text-[var(--foreground)]'}`}>{r.method} {r.path}</span>
                  <span className="text-[var(--muted-foreground)]">{new Date(r.createdAt).toLocaleString('zh-CN', { hour12: false })} · 耗时 {fmtDuration(r.durationMs)}{r.ipAddress ? ` · ${r.ipAddress}` : ''}</span>
                </div>
              );
            })}
          </div>
        )}
      </Modal>

      {/* 分析任务操作确认 */}
      <Modal open={confirmAct != null} onClose={() => setConfirmAct(null)}
        title={confirmAct?.kind === 'retry' ? '重试失败任务' : '移除失败记录'}
        footer={
          <>
            <button onClick={() => setConfirmAct(null)} className="neu-btn-soft !h-9 !text-xs" disabled={busy}>取消</button>
            <button onClick={() => void runQueueAction(confirmAct!.kind, confirmAct!.queue)}
              className={`neu-btn-soft !h-9 !text-xs ${confirmAct?.kind === 'retry' ? 'is-warning' : 'is-danger'}`} disabled={busy}>
              {confirmAct?.kind === 'retry' ? '确认重试' : '确认移除'}
            </button>
          </>
        }>
        {confirmAct && (
          <p className="text-sm leading-relaxed">
            {confirmAct.kind === 'retry'
              ? <>将把「{queues.find((qq) => qq.key === confirmAct.queue)?.name}」最近 500 个以内的 {confirmAct.failed} 个失败任务重新处理一遍。已有结果的任务重跑会生成新的分析记录。</>
              : <>将移除「{queues.find((qq) => qq.key === confirmAct.queue)?.name}」的 {confirmAct.failed} 条失败记录，这些任务不会重新执行。<strong className="text-[var(--danger)]">移除后不可恢复</strong>，仅在确认这些失败不再需要处理时使用。</>}
          </p>
        )}
      </Modal>
    </>
  );
}
