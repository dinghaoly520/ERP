'use client';

/**
 * 开标任务板（只读）。
 * 3007 为纯开标执行终端：仅展示进行中项目（开标中 / 评标中），已归档移至归档端。
 * 项目全生命周期管理与全部阶段流转归 :3005 采购管理工作台。
 */

import { useRef, useEffect, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { RefreshCw, Clock, KeyRound, FileCheck, UserCheck, Shield, AlertTriangle, ChevronRight, LayoutDashboard } from 'lucide-react';
import { getProjectsDashboard, type DashboardProject } from '@/lib/api/bid';
import { userFacingMessage } from '@water-erp/client';

function fmt(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function MiniStat({ icon, label, done, total, tone, hideTotal }: {
  icon: React.ReactNode; label: string; done: number; total: number; tone: 'accent' | 'danger'; hideTotal?: boolean;
}) {
  const danger = tone === 'danger' && done > 0;
  return (
    <span
      className={`inline-flex items-center gap-1 text-[11px] tabular-nums ${danger ? 'text-[var(--danger)]' : 'text-[color:var(--accent-strong)]'}`}
      title={hideTotal ? `${label} ${done} 件` : `${label} ${done}/${total}`}
      aria-label={hideTotal ? `${label} ${done} 件` : `${label} ${done}/${total}`}
    >
      {icon}
      <b className="font-bold">{done}</b>{!hideTotal && <span className="opacity-50">/{total}</span>}
      {hideTotal && <span className="font-normal opacity-70"> 件</span>}
    </span>
  );
}

export default function BidTaskBoard() {
  const router = useRouter();
  const [projects, setProjects] = useState<DashboardProject[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // BID-P3-04：并发防护——30s 轮询/回前台/手动重试可并发 in-flight，慢响应后到
  // 整体覆盖 projects 会把新数据短暂回退旧计数（自增序号丢弃过期响应）
  const loadSeqRef = useRef(0);
  const load = useCallback(() => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    getProjectsDashboard()
      .then(d => { if (seq !== loadSeqRef.current) return; setProjects(d.projects); setError(null); })
      .catch((e: any) => {
        if (seq !== loadSeqRef.current) return;
        // O6：不再把故障吞成「暂无项目」空态误导排障（已有数据保留展示）
        setError(userFacingMessage(e, '开标任务加载失败'));
      })
      .finally(() => { if (seq === loadSeqRef.current) setLoading(false); });
  }, []);

  useEffect(() => { load(); }, [load]);

  // O5：原挂载拉一次后数字静止（刷新按钮已删）——补 30s 轮询 + 回到前台即时刷新。
  // GET /bid/projects/dashboard 已入操作日志排除默认值（operation-log.filter.ts），轮询不膨胀日志。
  useEffect(() => {
    const timer = setInterval(load, 30_000);
    const onVisible = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  const opening = (projects ?? []).filter(p => p.stage === 'OPENING');
  // 评标中 / 已结束：dashboard 已返回全阶段项目，前端分组渲染为可进入工作区的入口
  // （评标管理 tab 现从 OPENING 起启用，故 EVALUATING 项目可直达评标 tab 看真实数据）
  const evaluating = (projects ?? []).filter(p => p.stage === 'EVALUATING');


  const enterHall = (id: string) => router.push(`/bid/project/${id}`);

  return (
    <div className="space-y-5">
      {/* 顶部标题栏（cgzxui page-hero） */}
      <div className="page-hero">
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon"><LayoutDashboard size={17} strokeWidth={1.9} /></div>
            <div>
              <div className="page-hero__title">开标任务板</div>
              <div className="page-hero__sub">开评标现场工作台，实时跟进解密、唱标与异议处理</div>
            </div>
          </div>
          <div className="page-hero__right">
            <span className="page-hero__stat page-hero__stat--info">开标中 {opening.length}</span>
            <span className="page-hero__stat page-hero__stat--success">评标中 {evaluating.length}</span>
            <button type="button" onClick={load} disabled={loading} className="neu-btn-xs" aria-label="刷新">
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>
        <div className="page-hero__divider" />
      </div>

      {error && !loading && !projects && (
        <div className="neu-card-static flex flex-wrap items-center gap-3 px-5 py-4 text-[13px] text-[var(--danger)]">
          <AlertTriangle size={16} /> 开标任务加载失败：{error}
          <button type="button" onClick={load} className="neu-btn-soft !h-[30px] !text-xs">刷新</button>
        </div>
      )}
      {error && !loading && projects && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl bg-[oklch(0.66_0.175_27_/_0.1)] px-4 py-2 text-[12px] text-[var(--danger)]">
          <AlertTriangle size={13} /> 数据刷新失败（下方为最近一次成功加载）：{error}
          <button type="button" onClick={load} className="neu-btn-soft !h-[26px] !text-[11px]">刷新</button>
        </div>
      )}
      {loading && !projects ? (
        <div className="flex min-h-[240px] items-center justify-center text-sm text-[color:var(--muted-foreground)]">
          <RefreshCw size={18} className="mr-2 animate-spin" /> 加载开标任务…
        </div>
      ) : (
        <>
          {/* 开标中 */}
          <section>
            <h2 className="mb-3 flex items-center gap-2 text-[15px] font-bold tracking-tight text-[color:var(--foreground)]">
              <span className="h-4 w-1 rounded-full bg-[oklch(0.6_0.15_210)]" />
              开标中
              <span className="rounded-full bg-[oklch(0.62_0.16_210_/_0.12)] px-2 py-0.5 text-[11px] font-bold tabular-nums text-[oklch(0.5_0.13_210)]">{opening.length}</span>
            </h2>
            {opening.length === 0 ? (
              <div className="neu-card-static px-6 py-10 text-center text-[13px] text-[color:var(--muted-foreground)]">
                暂无开标中的项目。项目经采购管理工作台「按时开标」确认后出现在此处。
              </div>
            ) : (
              <div className="space-y-2.5">
                {opening.map(p => {
                  const total = p.supplierCount;
                  const disputed = p.pendingDisputeCount ?? 0;
                  return (
                    <button key={p.id} type="button" onClick={() => enterHall(p.id)}
                      className="neu-card group flex w-full flex-wrap items-center gap-x-5 gap-y-2 px-5 py-4 text-left">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[12px] font-bold text-[color:var(--accent-strong)]">{p.projectCode}</span>
                          <span className="inline-flex items-center gap-1 rounded-full bg-[oklch(0.62_0.16_210_/_0.12)] px-2 py-0.5 text-[10px] font-bold text-[oklch(0.5_0.13_210)]">
                            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[oklch(0.6_0.15_210)]" /> 开标中
                          </span>
                        </div>
                        <div className="mt-1 truncate text-sm font-bold tracking-tight text-[color:var(--foreground)]">{p.name}</div>
                      </div>
                      <div className="flex items-center gap-1.5 text-[11px] text-[color:var(--muted-foreground)]">
                        <Clock size={12} /> 开标 {fmt(p.openTime)}
                      </div>
                      <div className="flex items-center gap-3.5">
                        <MiniStat icon={<KeyRound size={11} />} label="解密" done={p.decryptedCount ?? 0} total={total} tone="accent" />
                        <MiniStat icon={<FileCheck size={11} />} label="唱标" done={p.openingRecordedCount ?? 0} total={total} tone="accent" />
                        <MiniStat icon={<UserCheck size={11} />} label="确认" done={p.confirmedCount ?? 0} total={total} tone="accent" />
                        <MiniStat icon={<AlertTriangle size={11} />} label="异议" done={disputed} total={total} tone="danger" hideTotal />
                      </div>
                      <span className="neu-btn-primary is-water pointer-events-none !h-[34px] !px-3.5 text-[12px]">
                        进入开标大厅 <ChevronRight size={13} />
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* 评标中（只读监测：进入工作区默认评标 tab，看真实评标数据） */}
          <section>
            <h2 className="mb-3 flex items-center gap-2 text-[15px] font-bold tracking-tight text-[color:var(--foreground)]">
              <span className="h-4 w-1 rounded-full bg-[oklch(0.55_0.12_150)]" />
              评标中
              <span className="rounded-full bg-[oklch(0.7_0.12_150_/_0.14)] px-2 py-0.5 text-[11px] font-bold tabular-nums text-[oklch(0.45_0.1_150)]">{evaluating.length}</span>
            </h2>
            {evaluating.length === 0 ? (
              <div className="neu-card-static px-6 py-8 text-center text-[12px] text-[color:var(--muted-foreground)]">
                暂无评标中的项目。在本工作区「评标管理」标签页完成启动评标后，项目会出现在此处，可查看评标进展。
              </div>
            ) : (
              <div className="space-y-2.5">
                {evaluating.map(p => (
                  <button key={p.id} type="button" onClick={() => enterHall(p.id)}
                    className="neu-card group flex w-full flex-wrap items-center gap-x-5 gap-y-2 px-5 py-4 text-left">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[12px] font-bold text-[color:var(--accent-strong)]">{p.projectCode}</span>
                        <span className="inline-flex items-center gap-1 rounded-full bg-[oklch(0.7_0.12_150_/_0.14)] px-2 py-0.5 text-[10px] font-bold text-[oklch(0.45_0.1_150)]">
                          <span className="h-1.5 w-1.5 rounded-full bg-[oklch(0.55_0.12_150)]" /> 评标中
                        </span>
                      </div>
                      <div className="mt-1 truncate text-sm font-bold tracking-tight text-[color:var(--foreground)]">{p.name}</div>
                    </div>
                    <div className="flex items-center gap-3.5">
                      <MiniStat icon={<UserCheck size={11} />} label="专家签到" done={p.expertSignedIn} total={p.expertCount} tone="accent" />
                      <MiniStat icon={<Shield size={11} />} label="投标" done={p.supplierCount} total={p.supplierCount} tone="accent" />
                    </div>
                    <span className="neu-btn-primary is-water pointer-events-none !h-[34px] !px-3.5 text-[12px]">
                      查看评标 <ChevronRight size={13} />
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
