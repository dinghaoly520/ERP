'use client';

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { Activity, AlertTriangle, Cpu, Database, Gauge, HardDrive, RefreshCw, ScanText, ScrollText, Server } from 'lucide-react';
import { fetchCurrentUser } from '@/lib/api/auth';
import { analysisServiceView, fmtBytes, healthApi, type HealthReport } from '@/components/admin/health/health-api';
import { StatusBadge } from '@/components/workbench';
import { OverviewTab } from '@/components/admin/health/overview-tab';
import { OperationLogTab } from '@/components/admin/health/operation-log-tab';

/* ═══════════════════════════════════════════════════════════════
   系统健康——巡检 + 排查 + 审计工作台（2026-10-30 合并操作日志）
   常驻巡检头：hero + 探活瓷片 ×5（第一眼健康状态）
   分区 Tab（page-tab 体系，?tab=overview|log 可深链）：
     运行总览 = 24h 趋势 + 错误/慢接口榜 + AI 队列（2026-10-28 设计）
     操作日志 = 全站操作审计查询（admin 可见，首次激活才加载）
   ═══════════════════════════════════════════════════════════════ */

/** 探活瓷片：名称 + 状态徽标（pill 可覆盖）+ 实质指标副行。
 *  探活失败时正文只说「哪个服务访问不了」（2026-11-30 文案裁定）——原始报错是给维护人员看的排查线索
 *  （连接被拒、名称解析失败，还带内网地址和端口），只放进悬浮提示，且只给管理员看（detail）。
 *  status：徽标与正文完全由调用方给出的瓷片（分析服务——在不在跑要用任务情况说话，不适用上面的默认说法）。 */
function ProbeTile({ icon, name, nameTitle, probe, sub, pill, detail, status }: {
  icon: React.ReactNode; name: string; nameTitle?: string;
  probe?: { ok: boolean; latencyMs: number; error?: string };
  sub?: string; pill?: string; detail?: string | null;
  status?: { pill: string; sub: string };
}) {
  const pillText = !probe ? null
    : probe.ok ? (status?.pill ?? pill ?? `${probe.latencyMs}ms`)
    : (status?.pill ?? '异常');
  const body = !probe ? '检测中…'
    : probe.ok ? (status?.sub ?? sub ?? '运行正常')
    : (status?.sub ?? `${name}无法访问`);
  return (
    <div className="kpi-card flex h-full flex-col gap-1.5 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]" title={nameTitle}>
          {icon} {name}
        </span>
        {pillText && (
          <span className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] font-bold ${probe!.ok ? 'text-[var(--success)]' : 'text-[var(--danger)]'}`}>
            <span className={`h-1 w-1 rounded-full ${probe!.ok ? 'bg-[var(--success)]' : 'bg-[var(--danger)]'}`} />
            {pillText}
          </span>
        )}
      </div>
      <span className="text-xs font-medium text-[var(--foreground)]" title={probe && !probe.ok ? (detail || undefined) : undefined}>
        {body}
      </span>
    </div>
  );
}

type TabKey = 'overview' | 'log';

function HealthPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const tab: TabKey = searchParams.get('tab') === 'log' ? 'log' : 'overview';

  const [data, setData] = useState<HealthReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);

  const reload = useCallback(async () => {
    setLoading(true); setError(null);
    try { setData(await healthApi<HealthReport>('/health')); }
    catch (e) { setError((e as Error).message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => { fetchCurrentUser().then((u) => setIsAdmin(u.role === 'admin')).catch(() => {}); }, []);

  const switchTab = (next: TabKey) => {
    if (next === tab) return;
    router.replace(`/admin/health?tab=${next}`, { scroll: false });
  };

  // 日志 Tab 仅 admin：非 admin（含 role 未解析的短暂窗口）手输 ?tab=log 时
  // 兜底显示总览——防止内容区空白；admin 解析完成后自然切到日志
  const effectiveTab: TabKey = tab === 'log' && !isAdmin ? 'overview' : tab;

  const probes = useMemo(() => data
    ? [data.components.db, data.components.redis, data.components.minio, data.components.ocr]
    : [], [data]);
  const failCount = probes.filter((p) => p && !p.ok).length;
  // 分析服务：徽标与副行只说在不在跑、有没有任务在处理（进程数恒为 1，多于 1 个才在顶部徽标里显示）
  const analysis = data ? analysisServiceView(data.worker, data.queues) : undefined;

  return (
    <div className="space-y-5">
      {/* ═══ 常驻巡检头：page-hero + 探活瓷片 ═══ */}
      <div className="page-hero">
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon"><Activity size={17} strokeWidth={1.9} /></div>
            <div>
              <div className="page-hero__title">系统健康</div>
              <div className="page-hero__sub">各项服务的运行状态、报错与响应快慢、AI 分析任务、全站操作审计</div>
            </div>
          </div>
          <div className="page-hero__right">
            {/* 全部正常时「4/4」是恒定数字，不写；有异常才报几项（2026-11-30 文案裁定） */}
            {data && (failCount > 0
              ? <StatusBadge tone="red">{failCount} 项服务异常</StatusBadge>
              : <StatusBadge tone="green">各项服务正常</StatusBadge>)}
            {data && (
              <StatusBadge tone={data.worker.alive ? 'green' : 'red'}>
                {data.worker.alive ? `分析服务运行中${data.worker.count > 1 ? `（${data.worker.count} 个）` : ''}` : '分析服务未运行'}
              </StatusBadge>
            )}
          </div>
        </div>
        <div className="page-hero__divider" />
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
          {/* 瓷片名称写功能、不写产品名（2026-11-30 文案裁定）：产品与版本放进悬浮提示 */}
          <ProbeTile icon={<Database size={11} />} name="数据库"
            nameTitle={data ? [data.components.db.product, data.components.db.versionRaw].filter(Boolean).join(' · ') || undefined : undefined}
            probe={data?.components.db} detail={isAdmin ? data?.components.db.error : null}
            sub={data ? `连接数 ${data.components.db.activeConns}/${data.components.db.maxConns} · 数据量 ${fmtBytes(data.components.db.sizeBytes)}` : undefined} />
          <ProbeTile icon={<Server size={11} />} name="缓存服务" nameTitle={"Redis" /* copy-lint-allow: 产品名只放进悬浮提示，给维护人员对照用 */} probe={data?.components.redis} detail={isAdmin ? data?.components.redis.error : null}
            sub={data ? `占用内存 ${fmtBytes(data.components.redis.usedMemoryBytes)} · 连接数 ${data.components.redis.clients}` : undefined} />
          <ProbeTile icon={<HardDrive size={11} />} name="文件存储" nameTitle={"MinIO 对象存储" /* copy-lint-allow: 产品名只放进悬浮提示，给维护人员对照用 */} probe={data?.components.minio} detail={isAdmin ? data?.components.minio.error : null} />
          {/* 识别服务副行由在线识别计划改写（docs/superpowers/plans/2026-11-30-ocr-online-deepseek-12-degrade-plan.md），这里不动 */}
          <ProbeTile icon={<ScanText size={11} />} name="文字识别" nameTitle="OCR 识别服务"
            probe={data ? { ok: data.components.ocr.ok, latencyMs: data.components.ocr.replicas.find((r) => r.ok)?.latencyMs ?? 0 } : undefined}
            pill={data && data.components.ocr.ok ? `${data.components.ocr.replicas.find((r) => r.ok)?.latencyMs ?? 0}ms` : undefined}
            sub={data ? `副本 ${data.components.ocr.upCount}/${data.components.ocr.total} 可用` : undefined /* copy-lint-allow: 副行由在线识别计划改写（见上方注释），在那之前保持原样 */} />
          <ProbeTile icon={<Cpu size={11} />} name="分析服务" probe={data ? { ok: data.worker.alive, latencyMs: 0 } : undefined}
            status={analysis} />
        </div>
      </div>

      {error && (
        <div className="flex flex-col items-center gap-3 py-10">
          <div className="neu-icon-well flex h-14 w-14 items-center justify-center rounded-2xl"><AlertTriangle size={22} className="text-[var(--danger)]" /></div>
          <p className="text-sm font-semibold text-[var(--danger)]">{error}</p>
          <button onClick={() => void reload()} className="neu-btn-soft"><RefreshCw size={15} />重试</button>
        </div>
      )}

      {!error && (
        <>
          {/* ═══ 分区 Tab（page-tab 体系，深链 ?tab=）═══ */}
          <div className="flex items-center gap-4" role="tablist" aria-label="系统健康视图">
            <button type="button" role="tab" aria-selected={effectiveTab === 'overview'}
              className={`page-tab ${effectiveTab === 'overview' ? 'is-active' : ''}`} onClick={() => switchTab('overview')}>
              <span className="inline-flex items-center gap-1.5">运行总览 <Gauge size={13} /></span>
            </button>
            {isAdmin && (
              <button type="button" role="tab" aria-selected={effectiveTab === 'log'}
                className={`page-tab ${effectiveTab === 'log' ? 'is-active' : ''}`} onClick={() => switchTab('log')}>
                <span className="inline-flex items-center gap-1.5">操作日志 <ScrollText size={13} /></span>
              </button>
            )}
          </div>

          {/* Tab 内容区：一旦挂载保持（非激活 CSS 隐藏）——切回不丢总览弹层/日志筛选状态 */}
          <div className={effectiveTab === 'overview' ? '' : 'hidden'} aria-hidden={effectiveTab !== 'overview'}>
            <div className="space-y-5">
              <OverviewTab data={data} loading={loading} isAdmin={isAdmin} reload={reload} />
            </div>
          </div>
          {isAdmin && (
            <div className={effectiveTab === 'log' ? '' : 'hidden'} aria-hidden={effectiveTab !== 'log'}>
              <OperationLogTab active={effectiveTab === 'log'} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default function HealthPage() {
  return (
    <Suspense fallback={null}>
      <HealthPageInner />
    </Suspense>
  );
}
