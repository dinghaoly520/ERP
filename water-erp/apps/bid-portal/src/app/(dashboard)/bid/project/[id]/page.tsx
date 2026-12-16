'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useParams, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useBidProjectContext } from '@/contexts/bid-project-context';
import { api } from '@/lib/api';
import type { BidProjectDetail } from '@/lib/types';
import { TableSkeleton } from '@/components/skeleton';
import ProjectTabs, { TABS, getDefaultTab, isTabAllowed, type TabDef } from '@/components/workspace/project-tabs';
import { OpeningHall } from '@/components/opening-hall';
import { SupervisionView, type SupervisionLog } from '@/components/bid/supervision-view';
import EvaluationView from '@/components/workspace/evaluation-view';
import { DisputeBlock } from '@/components/workspace/dispute-block';
import { ClarificationsBlock } from '@/components/workspace/clarifications-block';
import ScoreStandardView from '@/components/workspace/score-standard-view';
import SigningTab from '@/components/workspace/signing-tab';
import { RoundBlock } from '@/components/workspace/round-block';
import { useBidWebSocket } from '@/hooks/use-bid-websocket';
import { useOpeningSfx } from '@/hooks/use-opening-sfx';
import type { AnomalyDetectedPayload } from '@water-erp/shared';
import { STAGE_LABEL } from '@water-erp/shared';
import { FolderOpen, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { userFacingMessage } from '@water-erp/client';

/* 面包屑末段标签：工作区 tab key → 中文名（对齐 :3004 sp-breadcrumb 语义）*/
const TAB_LABELS: Record<TabDef['key'], string> = {
  open: '开标大厅',
  supervise: '监督视图',
  evaluate: '评标管理',
  standard: '评分标准',
  quotes: '报价轮次',
  signing: '评标签字',
};


function WorkspaceInner() {
  const router = useRouter();
  const params = useParams();
  const searchParams = useSearchParams();
  // 页级单源：context 仅取 projectId；project 数据 + 实时全部由本页持有。
  const { projectId } = useBidProjectContext();

  // project 数据（唯一显示源）
  const [project, setProject] = useState<BidProjectDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // 跨 tab 常驻的实时数据（监督日志 / 异常事件）
  const [liveLogs, setLiveLogs] = useState<SupervisionLog[]>([]);
  const [anomalyEvents, setAnomalyEvents] = useState<AnomalyDetectedPayload[]>([]);

  // 现场协同实时化：澄清事件信号——驱动 ClarificationsBlock 重拉
  const [clarSignal, setClarSignal] = useState(0);
  // F6：评标结果刷新信号——异议裁决联动废标等操作会删除评标结果，
  // 递增即驱动 EvaluationView 重拉（结果仅挂载拉取一次，否则排名区显示已删除的旧结果）
  const [resultsSignal, setResultsSignal] = useState(0);
  // P2-8：签字 tab 刷新信号——签字类 WS 事件尚不存在（「状态变更无广播」系统性缺口），
  // 以页级里程碑事件（评分/签到/评标启动/移交/重连 + 主持端评标区动作）驱动签字 tab 重拉，
  // 电子签名自动闭环后「生成回流包」入口不再须切 tab/F5 才可见
  const [signSignal, setSignSignal] = useState(0);
  const bumpSign = useCallback(() => setSignSignal(v => v + 1), []);

  // Audio（从 opening-hall 上提：解密音效由页级 socket 驱动，跨 tab 常驻）
  const sfx = useOpeningSfx();
  const seenDecrypt = useRef<Set<string>>(new Set());

  const loadProject = useCallback(async () => {
    if (!projectId) return;
    setError(null);
    setLoading(true);
    try {
      const p = await api.get<BidProjectDetail>(`/bid/projects/${projectId}`);
      setProject(p);
    } catch (e: any) {
      setError(userFacingMessage(e, '加载项目数据失败'));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    setLiveLogs([]);
    setAnomalyEvents([]);
    loadProject();
  }, [projectId, loadProject]);

  // 高频事件防抖刷新：评分提交/专家在场成串到达（7 专家 × N 供应商），合并为一次全量重拉
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => { refreshTimer.current = null; loadProject(); }, 1200);
  }, [loadProject]);
  useEffect(() => () => { if (refreshTimer.current) clearTimeout(refreshTimer.current); }, []);

  // 当前 tab
  const stage = project?.stage ?? 'DOWNLOAD';
  const requested = searchParams.get('tab') as TabDef['key'] | null;
  // 报价轮次仅谈判采购（roundMode=negotiation）显示；sealed_auction 为单轮唱标模式（唱标价即最终价），无多轮报价流程
  const hasRoundMode = project?.roundMode === 'negotiation';
  const current: TabDef['key'] =
    requested && TABS.some(t => t.key === requested && isTabAllowed(t, stage, hasRoundMode))
      ? requested
      : getDefaultTab(stage);

  const switchTab = useCallback((key: TabDef['key']) => {
    const next = new URLSearchParams(searchParams.toString());
    next.set('tab', key);
    router.replace(`/bid/project/${projectId}?${next.toString()}`, { scroll: false });
  }, [router, projectId, searchParams]);

  // O2：评标区两块共用 onEvalChanged——生成/重生成/裁决等会改评标结果的动作
  // 统一递增 resultsSignal，DisputeBlock 经信号重拉（原依赖 detail 引用，WS 高频
  // scheduleRefresh 每轮都多打一次 evaluation-results）
  const onEvalChanged = useCallback(() => {
    loadProject();
    setResultsSignal(v => v + 1);
    bumpSign();
  }, [loadProject, bumpSign]);

  // 解密倒计时提示音（补回旧开标大厅行为）：大厅 tab 且解密窗口在计时时，剩余 ≤60s 每秒 tick、
  // 剩余 300s 时 warning 一次。tab / decryptWindowEnd 变化即 clearInterval 重建，卸载清除；
  // sfx 每渲染新建但仅读稳定的 audioCtxRef，行为等效，故不入依赖。视觉圆环仍在 hall（serverTimeOffset），
  // 本音效用客户端 now，精度足够。
  const decryptWindowEnd = project?.openingSession?.decryptWindowEnd;
  // 会话已结束（移交/阶段离开开标态，与大厅 deriveOpeningSessionStatus 终局分支同口径）后
  // 窗口止点不再有意义——提前移交时窗口远未到期，无闸会在终局后照常 tick/warning
  const sfxSessionEnded = !!project?.openingSession?.handoverAt
    || (!!project && !['OPENING', 'DOWNLOAD', 'SUBMIT'].includes(project.stage));
  useEffect(() => {
    if (current !== 'open' || !decryptWindowEnd || sfxSessionEnded) return;
    const endMs = new Date(decryptWindowEnd).getTime();
    const timer = setInterval(() => {
      const r = Math.max(0, Math.floor((endMs - Date.now()) / 1000));
      if (r > 0 && r <= 60) sfx.tick();
      else if (r === 300) sfx.warning();
    }, 1000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, decryptWindowEnd, sfxSessionEnded]);

  // 单一 WebSocket（页级持有，跨 tab 常驻；返回值仅副作用——连接 + 事件回调驱动刷新）
  useBidWebSocket(projectId ?? undefined, {
    onDecryptStatus: (data) => {
      setProject(prev => {
        if (!prev) return prev;
        // 音效 + toast 仅在开标大厅 tab 触发（沿用 opening-hall 的 seenDecrypt 去重思路）
        if (current === 'open') {
          if (data.decryptStatus === 'SUCCESS') sfx.decryptSuccess();
          else if (data.decryptStatus === 'DANGER') sfx.decryptFail();
        }
        const supplier = prev.suppliers.find(s => s.id === data.supplierId);
        if (current === 'open' && supplier && supplier.decryptStatus !== data.decryptStatus) {
          const key = `${data.supplierId}-${data.decryptStatus}`;
          if (!seenDecrypt.current.has(key)) {
            seenDecrypt.current.add(key);
            if (data.decryptStatus === 'SUCCESS') {
              toast.success(`${supplier.supplierName} 解密成功`, { duration: 3000 });
            } else if (data.decryptStatus === 'DANGER') {
              toast.error(`${supplier.supplierName} 解密失败`, { duration: 5000 });
            }
          }
        }
        // 无论当前 tab：内联更新解密状态，保证切回大厅即时 UI
        return {
          ...prev,
          suppliers: prev.suppliers.map(s =>
            s.id === data.supplierId ? { ...s, decryptStatus: data.decryptStatus } : s,
          ),
        };
      });
      // 解密时间等衍生列不在 WS 载荷内——终局态（SUCCESS/DANGER）回拉详情补齐，
      // 否则大厅「解密时间」列要等下一个事件才刷新（可能长时间显示 '—'）
      if (data.decryptStatus === 'SUCCESS' || data.decryptStatus === 'DANGER') loadProject();
    },
    onStageChange: () => { loadProject(); },
    onOpeningConfirmed: (d) => {
      loadProject();
      if (current === 'open') toast.success(`${d.supplierName} 已确认开标记录`);
    },
    // T9：移交完成（含 :3005 侧或水叮当触发的 complete-opening）→ refetch，横幅切已移交态
    onOpeningCompleted: () => { loadProject(); },
    // H2: 轮次状态变更——刷新项目数据（含 currentRoundNo + RoundBlock）
    onRoundStatusChange: () => { loadProject(); },
    onOpeningDisputed: (d) => {
      loadProject();
      toast.warning(`${d.supplierName} 提出开标异议：${d.reason}`);
    },
    // 现场协同实时化：专家端动作驱动主持端屏幕，替代手动 F5
    onScoresSubmitted: (d) => {
      const expertName = project?.experts?.find(e => e.id === d.expertId)?.expertName;
      const supplierName = project?.suppliers?.find(s => s.id === d.supplierId)?.supplierName;
      if (expertName && supplierName) toast.success(`${expertName} 完成对 ${supplierName} 的评分`, { duration: 2500 });
      scheduleRefresh();
    },
    // 专家签到/回避/报告确认/进度里程碑（host 房定向）
    onExpertPresence: () => { scheduleRefresh(); bumpSign(); },
    onExpertPresenceAggregate: () => { scheduleRefresh(); bumpSign(); },
    onEvaluationStarted: () => {
      loadProject();
      bumpSign();
      toast.success('评标已启动，专家门户进入评分');
    },
    // 澄清答疑：远程发起/供应商回复 → 列表重拉 + 提醒（project 房广播）
    onClarificationCreated: (d) => {
      scheduleRefresh();
      setClarSignal(v => v + 1);
      toast.warning(`新澄清请求（${d.issuer} · ${d.supplierName}）：${d.questionPreview}`, { duration: 5000 });
    },
    onClarificationReplied: (d) => {
      scheduleRefresh();
      setClarSignal(v => v + 1);
      toast(`澄清已回复（${d.replier}）：${d.replyPreview}`, { duration: 4000 });
    },
    // G1: 断线重连——补拉断连窗口内丢失事件对应的数据（事件无离线持久化）
    onReconnected: () => {
      loadProject();
      setClarSignal(v => v + 1);
      bumpSign();
      toast.success('实时连接已恢复，数据已刷新');
    },
    // 终审补：host 房三事件——多屏 :3007 视图（监督/第二主持屏）即时刷新，
    // 不再依赖操作者本机 HTTP 响应（发射见 bid.service 三处 notify*）
    onEvaluationExtended: (d) => {
      scheduleRefresh();
      toast.success(`评标时限已延长 ${d.extendHours} 小时`);
    },
    onRoomCodeRotated: () => { scheduleRefresh(); },
    onScoringReopened: () => { scheduleRefresh(); bumpSign(); },
    // 监督日志与异常事件：不限 tab 常驻累积，供监督视图消费
    onSupervisionLog: (data) => {
      setLiveLogs(prev => [data as unknown as SupervisionLog, ...prev].slice(0, 100));
    },
    onAnomalyDetected: (data) => {
      if (data.severity === 'danger') toast.error(data.detail ?? '检测到异常');
      else toast.warning(data.detail ?? '检测到异常');
      setAnomalyEvents(prev => [data, ...prev].slice(0, 50));
    },
  });

  if (loading && !project) return <TableSkeleton rows={8} cols={6} />;
  if (error && !project) return <div className="py-20 text-center text-sm text-[color:var(--muted-foreground)]">{error}</div>;

  return (
    <div className="space-y-5">
      {project && (
        <>
          {/* 顶部标题栏（cgzxui page-hero） */}
          <div className="page-hero">
            <div className="page-hero__row">
              <div className="page-hero__left">
                <div className="page-hero__icon"><FolderOpen size={17} strokeWidth={1.9} /></div>
                <div className="min-w-0">
                  <div className="page-hero__title truncate">{project.name}</div>
                  <div className="page-hero__sub">{project.projectCode} · 开评标项目工作区</div>
                </div>
              </div>
              <div className="page-hero__right">
                <span className="page-hero__stat page-hero__stat--info">{STAGE_LABEL[stage] ?? stage}</span>
                <button type="button" onClick={() => void loadProject()} disabled={loading} className="neu-btn-xs" aria-label="刷新">
                  <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
                </button>
              </div>
            </div>
            <div className="page-hero__divider" />
          </div>

          <nav className="sp-breadcrumb" aria-label="面包屑">
          <Link className="sp-breadcrumb-link" href="/bid">开标任务板</Link>
          <span className="sp-breadcrumb-sep">/</span>
          <span className="sp-breadcrumb-current">{project.projectCode} · {project.name}</span>
          <span className="sp-breadcrumb-sep">/</span>
          <span className="sp-breadcrumb-current">{TAB_LABELS[current]}</span>
          </nav>
        </>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ProjectTabs stage={stage} current={current} onSwitch={switchTab} hasRoundMode={hasRoundMode} />
      </div>
      {!project ? (
        <div className="py-20 text-center text-[13px] tracking-tight text-[color:var(--muted-foreground)]">暂无项目数据</div>
      ) : (
        <>
          {current === 'open' && <OpeningHall project={project} onRefresh={loadProject} />}
          {current === 'supervise' && <SupervisionView projectId={projectId as string} project={project} liveLogs={liveLogs} anomalyEvents={anomalyEvents} />}
          {current === 'evaluate' && (
            <>
              <EvaluationView projectId={projectId as string} project={project} onChanged={onEvalChanged} refreshSignal={resultsSignal} />
              <DisputeBlock bidProjectId={projectId as string} detail={project} onChanged={onEvalChanged} refreshSignal={resultsSignal} />
              <ClarificationsBlock bidProjectId={projectId as string} detail={project} onChanged={loadProject} refreshSignal={clarSignal} />
            </>
          )}
          {current === 'standard' && <ScoreStandardView projectId={projectId as string} project={project} />}
          {current === 'quotes' && <RoundBlock bidProjectId={projectId as string} detail={project} onChanged={loadProject} />}
          {current === 'signing' && <SigningTab projectId={projectId as string} stage={stage} refreshSignal={signSignal} assignedHostUserId={project.assignedHostUser?.id ?? null} />}
        </>
      )}
    </div>
  );
}

export default function ProjectWorkspacePage() {
  return (
    <Suspense fallback={<TableSkeleton rows={8} cols={6} />}>
      <WorkspaceInner />
    </Suspense>
  );
}
