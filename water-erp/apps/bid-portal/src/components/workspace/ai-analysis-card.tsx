'use client';

/**
 * AI 辅助评标进度卡片——评标管理 tab 顶部独立一行。
 * 3s 轮询 GET /bid/projects/:id/ai-analysis-progress（worker 独立进程无 WS，只能轮询）；
 * task 终态且无异常后停止轮询。异常时显示补救按钮：
 *   - 重试失败项：POST retry-ai-bidders（不传 ids = 全部失败与卡住的供应商）
 *   - 重新分析：POST rerun-ai-analysis（清空全部结果重跑，二次确认；N8 存量无任务时自动补建——
 *     卡片在 task 不存在分支直接给一键补建入口，无需二次确认，因无旧结果可清）
 *   - 完成态静默入口（2026-11-18）：COMPLETED 且无异常时异常分支不亮任何按钮，但「分析完成≠内容
 *     可用」（LLM 偶发空产出需全量重跑恢复），且合法窗口=专家产生首个标注/评分之前（后端产出闸
 *     EVALUATION_IN_PROGRESS 一关就再也跑不了），本卡片又是全系统唯一 rerun 入口——故完成态仍
 *     保留蓝字次级「重新分析」（N8 分支同款非告警形态，复用二次确认弹窗）；「重试所选」完成态
 *     无可试对象（retryable 只认 FAILED/卡住）不出现。
 *   - 报告没生成（2026-12-02）：收尾时报告出错，分析进程把原因落在任务行、任务置「部分完成」——
 *     算异常（琥珀色原因，并写明已完成的那些分析结果照常可用）。此前分析进程只打一条告警，
 *     卡片照常显示「N/N 家 分析完成」。入口分两种（2026-12-03）：
 *       ① 只有报告没生成（没有失败或卡住的家，也没有别的异常）→ 红字「重新生成报告」
 *          （POST regenerate-ai-report：只用已入库的分析结果重拼报告，不调模型、不动分析结果，
 *          无需二次确认，专家开始打分后也能用）；蓝字「重新分析」保留，作全量重做的入口；
 *       ② 同时有失败或卡住的家、或别的异常 → 照旧红字「重新分析」与「重试所选」
 *          （那两条路收尾时会顺带重写报告）。
 *     出哪几个按钮只有 lib/ai-card-actions.ts 一处规则，本组件只管渲染。
 * 分工 v3 下评标管理 tab 为 :3007 现场全操作端（启动评标·专家进度·评分矩阵·排名·3 步生成评标结果向导·专家异议裁决·评标澄清），本卡片是其中 AI 通道：
 * 写操作（重试/重新分析）非阶段流转；阶段流转按 v3——启动评标在本 tab（:3007），完整归档在 :3005（spec: 2026-08-13-expert-paper-signing-design §2）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Bot, AlertTriangle, RefreshCw, Loader, X, ShieldAlert, FileText } from 'lucide-react';
import { toast } from 'sonner';
import {
  getAiAnalysisProgress, retryAiBidders, rerunAiAnalysis, regenerateAiReport,
  type AiAnalysisProgress,
} from '@/lib/api/bid';
import { aiCardActions, IN_PROGRESS_TASK_STATUSES, STUCK_MS } from '@/lib/ai-card-actions';
import { Ring } from './shared';
import { failureReasonSuffix } from '@/lib/ai-failure-reason';
import { userFacingMessage } from '@water-erp/client';
import { bidDocumentLabel, tenderDocumentLabel } from '@water-erp/shared';

const POLL_MS = 3000;
/** F13：异常终态降频间隔（用户点重试/重新分析后状态复位，下一 tick 拉到进行中态即回 POLL_MS） */
const POLL_SLOW_MS = 15000;
/** F19 配套：EVALUATING 下 task ANALYZING 且 0 家 bidder 停摆——公告发布即建 task 的合法等待态
 *  只存在于评标启动前；进入评标后仍 0 家（超卡住阈值无进展）即停摆，须给出文案与重跑入口 */
const isZeroBidderStalled = (p: AiAnalysisProgress, stage: string): boolean =>
  stage === 'EVALUATING' && p.taskStatus === 'ANALYZING' && p.total === 0
  && !!p.updatedAt && Date.now() - new Date(p.updatedAt).getTime() > STUCK_MS;

/* 任务状态中文文案——TENDER_PROCESSING / FAILED 两态的文案按采购方式取「招标文件/采购文件」
 * （共享包 tenderDocumentLabel），不进静态表（模块级常量拿不到 props），在默认分支动态拼 */
const TASK_STATUS_LABEL: Record<string, string> = {
  PENDING: '等待分析启动',
  ANALYZING: '逐家分析中',
  COMPLETED: '分析完成',
  COMPLETED_WITH_ERRORS: '分析完成（部分失败）',
  CANCELLED: '已取消',
};

export default function AiAnalysisCard({ projectId, stage, procurementMethod }: { projectId: string; stage: string; procurementMethod?: string | null }) {
  const [progress, setProgress] = useState<AiAnalysisProgress | null>(null);
  const [busy, setBusy] = useState<'retry' | 'rerun' | 'regenerate' | null>(null);
  const [rerunConfirm, setRerunConfirm] = useState(false);
  // 轮询重启纪元：F13 ①无任务/②终态无异常都会 stop() 定时器——此后点重试/重新分析只会经
  // await load() 拉到一次快照，卡片永久冻结在首帧（N8 补建路径今天就踩此坑）。动作成功后
  // bump 纪元令下方 effect 重挂（立即 tick + 恢复 3s 节奏）；异常态 15s 慢轮询本来就活着，
  // bump 只是把「下一 tick 回 3s」提前到即时。
  const [pollEpoch, setPollEpoch] = useState(0);
  const stoppedRef = useRef(false);
  // 单家重试选择：deselected 记被取消家（默认全选）；retryable 由 aiCardActions 给出（与后端谓词镜像：
  // FAILED 或非 COMPLETED 卡住超阈值——PENDING 停摆行也纳入，双向同步注释见 bid.service.ts retryable 谓词）；
  // 签名变化时按交集保留仍存在的取消选择（M3：不清空，仅剔除失效 id）
  const [deselected, setDeselected] = useState<Set<string>>(new Set());
  // 出哪些按钮只有 lib/ai-card-actions.ts 一处规则。排在「无任务」分支的提前返回之前算，
  // 是因为上面的选择保留 effect 与下面的「重试所选」要用可重试名单
  const zeroStalled = progress ? isZeroBidderStalled(progress, stage) : false;
  const { retryable, showRetry, showRerun, showQuietRerun, showRegenerateReport } = aiCardActions(
    {
      stage,
      taskStatus: progress?.taskStatus,
      bidders: progress?.bidders ?? [],
      anomaly: progress?.anomaly ?? {},
      zeroStalled,
    },
    Date.now(), // 卡住与否按浏览器时钟判（原有做法）；页面停在异常态时每次重渲染都会重算
  );
  const retryableSig = retryable.map((b) => b.id).join();
  useEffect(() => {
    setDeselected((prev) => {
      const live = new Set(retryableSig.split(',').filter(Boolean));
      const kept = new Set([...prev].filter((id) => live.has(id)));
      return kept.size === prev.size ? prev : kept;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryableSig]);
  const selectedRetry = retryable.filter((b) => !deselected.has(b.id));

  const load = useCallback(async (): Promise<AiAnalysisProgress | null> => {
    try {
      const p = await getAiAnalysisProgress(projectId);
      if (!stoppedRef.current) setProgress(p);
      return p;
    } catch {
      return null; // 轮询静默容错；下次 tick 再试
    }
  }, [projectId]);

  useEffect(() => {
    // 阶段门控：非 EVALUATING（OPENING/ARCHIVED/ABORTED 回看）只拉一次快照，不轮询、不显示补救按钮
    if (stage !== 'EVALUATING') {
      stoppedRef.current = false;
      void load().finally(() => { stoppedRef.current = true; });
      return () => { stoppedRef.current = true; };
    }
    stoppedRef.current = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let cancelled = false;
    let intervalMs = POLL_MS;

    const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
    const start = (ms: number) => { intervalMs = ms; stop(); timer = setInterval(tick, ms); };

    const tick = async () => {
      const p = await load();
      if (cancelled) return;
      // F13（2026-08-28）三停一降（旧实现只认「终态且无异常」，异常终态与无任务会 3s 永续轮询）：
      // ① 无 AI 任务 → 拉一次即停（无进度可看；补救入口在 exists=false 分支一次性给出）
      if (!p?.exists) { stop(); return; }
      const stalled0 = isZeroBidderStalled(p, stage); // 0 家停摆当非进行中：降频观察，不停止
      const inProgress = !stalled0 && !!p.taskStatus && IN_PROGRESS_TASK_STATUSES.includes(p.taskStatus);
      // ② 终态且无异常（且非 0 家停摆）→ 停止
      if (!inProgress && !p.anomaly.hasAnomaly && !stalled0) { stop(); return; }
      // ③ 异常终态/0 家停摆 → 降频 15s（用户重试/重新分析后状态复位为进行中，下一 tick 即回 3s）
      //    进行中态（即使已有失败家）保持 3s——其余 bidder 仍在推进
      if (!inProgress) { if (intervalMs !== POLL_SLOW_MS) start(POLL_SLOW_MS); }
      else if (intervalMs !== POLL_MS) { start(POLL_MS); }
    };

    // ④ 页面隐藏暂停轮询、恢复可见立即 tick + 重启（后台 tab 不再空转打接口）
    const onVisibility = () => {
      if (cancelled) return;
      if (document.hidden) { stop(); }
      else { void tick(); start(intervalMs); }
    };
    document.addEventListener('visibilitychange', onVisibility);

    void tick();
    start(POLL_MS);
    return () => {
      cancelled = true;
      stoppedRef.current = true;
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
    };
  }, [load, stage, pollEpoch]);

  const doRetry = async () => {
    setBusy('retry');
    try {
      const res = await retryAiBidders(projectId, selectedRetry.map((b) => b.id));
      toast.success(`已重新入队 ${res.retried.length} 家：${res.retried.map((r) => r.name).join('、')}`);
      await load();
      setPollEpoch((e) => e + 1); // 轮询可能已被 F13 ②停掉——重挂 effect 复活节奏
    } catch (e: any) {
      toast.error(userFacingMessage(e, '重试失败'));
    } finally {
      setBusy(null);
    }
  };

  const doRerun = async () => {
    setRerunConfirm(false);
    setBusy('rerun');
    try {
      await rerunAiAnalysis(projectId);
      // N8：存量补建路径无旧结果可清，文案对两条路径保持中性
      toast.success('已重新入队全量 AI 分析');
      await load();
      setPollEpoch((e) => e + 1); // F13 ①无任务/②完成态均已停轮询——重挂 effect 复活节奏（修 N8 冻结存量坑）
    } catch (e: any) {
      toast.error(userFacingMessage(e, '重新分析失败'));
    } finally {
      setBusy(null);
    }
  };

  // 重新生成报告：只用已入库的分析结果重拼报告，不动分析结果，所以不出二次确认。
  // 同步等报告写完（不调模型，秒级）；:3007 的转发空闲上限 300 秒，够用
  const doRegenerateReport = async () => {
    setBusy('regenerate');
    try {
      await regenerateAiReport(projectId);
      toast.success('分析报告已重新生成');
      await load();
      setPollEpoch((e) => e + 1); // 报告没生成属异常态（慢轮询还活着）——重挂 effect：下一 tick 即时，拿到「无异常」即停
    } catch (e) {
      toast.error(userFacingMessage(e, '重新生成失败'));
    } finally {
      setBusy(null);
    }
  };

  /* ── 未启动（无 task）── */
  if (progress && !progress.exists) {
    // N8：存量项目（先于 AI 分析特性创建）无任务——不再永久「等待分析任务创建」，
    // 后端 rerunAiAnalysis 已支持自动补建 task 并入队，此处给出可见可点的恢复入口
    return (
      <div className="neu-card-static flex items-center gap-3 p-4">
        <Bot size={16} strokeWidth={1.5} className="shrink-0 text-[color:var(--muted-foreground)]" />
        <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">AI辅助评标</span>
        <span className="min-w-0 flex-1 text-[12px] text-[color:var(--muted-foreground)]">
          {stage === 'EVALUATING' ? '尚未创建分析任务——点击重新分析即可创建并启动' : '启动评标后自动开始分析'}
        </span>
        {stage === 'EVALUATING' && (
          <button onClick={doRerun} disabled={busy !== null}
            className="neu-btn-xs is-info inline-flex shrink-0 items-center gap-1.5 text-[11px] font-semibold disabled:opacity-50">
            {busy === 'rerun' ? <Loader size={11} className="animate-spin" /> : <RefreshCw size={11} />}
            重新分析
          </button>
        )}
      </div>
    );
  }

  if (!progress) return null; // 首次加载中不占位（避免跳动）

  const { total, completed, failed, anomaly, taskStatus } = progress;
  const tenderDoc = tenderDocumentLabel(procurementMethod);
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  // 0 家停摆（EVALUATING·ANALYZING·0 家·超阈值）当非进行中——不转圈
  const inProgress = !zeroStalled && IN_PROGRESS_TASK_STATUSES.includes(taskStatus ?? '');
  // 补救按钮仅在 EVALUATING 阶段可用（ARCHIVED/ABORTED 回看为只读快照）；出哪几个见上方 aiCardActions。
  // 完成态静默重跑入口（2026-11-18，蓝字）：只认干净完成态——有失败家走红字按钮；CANCELLED 后端无写入点不可达，不处理。
  // 报告没生成（2026-12-02：收尾时报告出错，分析进程把原因落在任务行）：已完成的分析结果都在，只是报告没出。
  // 与卡住、无人消费同为琥珀色；任务行没留下原因时兜底一句
  const reportFailureText = anomaly.reportFailureReason?.trim() || '分析报告未生成';
  const reportFailureLine = anomaly.reportFailed ? (
    <span className="font-semibold text-[oklch(0.64_0.16_82)]">{reportFailureText}</span>
  ) : null;

  return (
    <div className={`neu-card-static p-4 ${anomaly.hasAnomaly ? '!bg-[oklch(0.97_0.03_83_/_0.35)]' : ''}`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        {/* 左：环 + 计数 */}
        <div className="flex items-center gap-3">
          {anomaly.taskFailed
            ? <span className="flex h-10 w-10 items-center justify-center rounded-full bg-[oklch(0.97_0.03_22_/_0.6)]"><AlertTriangle size={16} className="text-[var(--danger)]" /></span>
            : <Ring pct={pct} size={40} color={pct >= 100 ? 'oklch(0.54 0.16 158)' : 'oklch(0.56 0.153 251)'} textColorSize={10} trackColor="oklch(0.94 0.004 264)" />}
          <div>
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">AI辅助评标</span>
              {inProgress && !anomaly.hasAnomaly && <Loader size={11} className="animate-spin text-[oklch(0.56_0.153_251)]" />}
            </div>
            <div className="text-[1.15rem] font-black leading-tight tracking-[-0.04em] tabular-nums text-[color:var(--foreground)]">
              <span className={failed > 0 ? 'text-[var(--danger)]' : 'text-[oklch(0.54_0.16_158)]'}>{completed}</span>
              <span className="text-[color:var(--muted-foreground)]">/{total} 家</span>
            </div>
          </div>
        </div>

        {/* 中：状态文案（卡住判定阈值与后端 AI_STUCK_THRESHOLD_MS 同口径，改动须双向同步）+ 单家重试 chips */}
        <div className="min-w-0 flex-1 space-y-1.5 text-[12px] leading-relaxed text-[color:var(--muted-foreground)]">
          <div>
          {anomaly.taskFailed ? (
            <span className="font-semibold text-[var(--danger)]">{tenderDoc}处理失败——需重新分析{failureReasonSuffix([anomaly.taskFailureReason])}</span>
          ) : anomaly.workerIdle ? (
            <span className="font-semibold text-[oklch(0.64_0.16_82)]">分析服务未响应——请联系管理员重启；恢复后点击重试或重新分析</span>
          ) : zeroStalled ? (
            <span className="font-semibold text-[oklch(0.64_0.16_82)]">{tenderDoc}已解析，无投标可分析（0 家）——请确认解密是否完成；确认后可重新分析，无投标则走流标</span>
          ) : anomaly.allPending ? (
            <span className="font-semibold text-[oklch(0.64_0.16_82)]">分析尚未启动——请联系管理员检查分析服务；恢复后点击重新分析</span>
          ) : anomaly.failedNames.length > 0 ? (
            <span><span className="font-semibold text-[var(--danger)]">{failed} 家分析失败：</span>{anomaly.failedNames.join('、')}{failureReasonSuffix(anomaly.failedReasons)}</span>
          ) : anomaly.stuckNames.length > 0 ? (
            <span><span className="font-semibold text-[oklch(0.64_0.16_82)]">卡住无进展：</span>{anomaly.stuckNames.join('、')}（超过 30 分钟，可重新分析或联系管理员）</span>
          ) : anomaly.reportFailed ? (
            reportFailureLine
          ) : (
            <span>{taskStatus === 'TENDER_PROCESSING' || taskStatus === 'FAILED'
              ? `${tenderDoc}处理${taskStatus === 'FAILED' ? '失败' : '中'}`
              : TASK_STATUS_LABEL[taskStatus ?? ''] ?? '分析中'}</span>
          )}
          </div>
          {/* 报告没生成：下一行写明已完成的那些分析结果照常可用（有失败家时不能说成「各投标单位」——2026-12-03 用户提出）；
              同时有失败家时，失败家占上面第一行，报告的原因放到这里 */}
          {reportFailureLine && (
            <div className="space-y-0.5">
              {anomaly.failedNames.length > 0 && reportFailureLine}
              <div>已完成的分析结果不受影响</div>
            </div>
          )}
          {showRetry && retryable.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {retryable.map((b) => (
                <button key={b.id} type="button" className="ai-retry-chip"
                  aria-pressed={!deselected.has(b.id)}
                  onClick={() => setDeselected((prev) => {
                    const next = new Set(prev);
                    if (next.has(b.id)) next.delete(b.id); else next.add(b.id);
                    return next;
                  })}>
                  {b.name}·{b.status === 'FAILED' ? '失败' : '卡住'}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* 右：操作按钮（仅异常或报告没生成时出现；出哪几个见 aiCardActions）。
            颜色走按钮类自带的变体类：红 is-danger、蓝 is-info。别在类名里写文字颜色工具类（text-[var(--danger)] 之类）——
            紧凑按钮类是样式表里手写的、不在类层里，自带的文字颜色压得过工具类，写了也不显示（2026-12-03：三个按钮曾是同一个颜色） */}
        {(showRetry || showRerun || showRegenerateReport || showQuietRerun) && (
          <div className="flex shrink-0 items-center gap-2">
            {showRetry && (
              <button onClick={doRetry} disabled={busy !== null || selectedRetry.length === 0}
                className="neu-btn-xs is-info inline-flex items-center gap-1.5 text-[11px] font-semibold disabled:opacity-50">
                {busy === 'retry' ? <Loader size={11} className="animate-spin" /> : <RefreshCw size={11} />}
                重试所选（{selectedRetry.length}/{retryable.length} 家）
              </button>
            )}
            {/* 只有报告没生成：红字「重新生成报告」——不动分析结果，不调模型，无需二次确认 */}
            {showRegenerateReport && (
              <button onClick={doRegenerateReport} disabled={busy !== null}
                className="neu-btn-xs is-danger inline-flex items-center gap-1.5 text-[11px] font-semibold disabled:opacity-50">
                {busy === 'regenerate' ? <Loader size={11} className="animate-spin" /> : <FileText size={11} />}
                重新生成报告
              </button>
            )}
            {showRerun && (
              <button onClick={() => setRerunConfirm(true)} disabled={busy !== null}
                className="neu-btn-xs is-danger inline-flex items-center gap-1.5 text-[11px] font-semibold disabled:opacity-50">
                <RefreshCw size={11} />
                重新分析
              </button>
            )}
            {/* 完成态静默重跑——蓝字次级入口（N8 分支同款非告警形态），复用下方二次确认弹窗；
                报告没生成时它也在：全量重做（会清空全部分析结果）从这里走 */}
            {showQuietRerun && (
              <button onClick={() => setRerunConfirm(true)} disabled={busy !== null}
                className="neu-btn-xs is-info inline-flex items-center gap-1.5 text-[11px] font-semibold disabled:opacity-50">
                <RefreshCw size={11} strokeWidth={1.5} />
                重新分析
              </button>
            )}
          </div>
        )}
      </div>

      {/* 识别说明：仅在存在需要对照原件核对的页时显示，无标记时不占位 */}
      {progress.ocrAttention && progress.ocrAttention.documents.length > 0 && (
        <div className="mt-3 pt-3">
          <hr className="wb-section-rule mb-2.5" />
          <div className="rounded-xl bg-[oklch(0.78_0.12_83_/_0.12)] px-3 py-2.5 text-[12px] leading-relaxed">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-semibold text-[oklch(0.46_0.11_65)]">
              <AlertTriangle size={13} strokeWidth={1.5} className="shrink-0" />
              <span>识别说明</span>
              <span className="font-normal text-[color:var(--muted-foreground)]">
                以下页面可能识别不完整，{progress.ocrAttention.guide}
              </span>
            </div>
            <ul className="mt-1.5 space-y-1 text-[11.5px] text-[color:var(--foreground)]">
              {progress.ocrAttention.documents.map((doc, idx) => (
                <li key={`${doc.supplierId ?? 'tender'}-${doc.label}-${idx}`}>
                  <span className="font-semibold">
                    {doc.supplierName ? `${doc.supplierName} · ${doc.label}` : doc.label}：
                  </span>
                  <span className="text-[color:var(--muted-foreground)]">
                    {doc.pages.map((p) => `第 ${p.page} 页（${p.note}）`).join('；')}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* 重新分析二次确认 */}
      {rerunConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="absolute inset-0 bg-[var(--background)]/60 backdrop-blur-sm" onClick={() => setRerunConfirm(false)} />
          <div className="bid-dialog relative mx-4 w-full max-w-[min(440px,92vw)]" role="dialog" aria-modal="true">
            <div className="flex items-start justify-between gap-4 px-6 pb-4 pt-5">
              <h3 className="flex items-center gap-2 font-[family-name:var(--font-display)] text-[15px] font-semibold tracking-tight text-[color:var(--foreground)]">
                <ShieldAlert size={16} className="text-[var(--danger)]" />
                确认重新分析
              </h3>
              <button type="button" onClick={() => setRerunConfirm(false)} className="neu-btn-xs" aria-label="关闭"><X size={15} /></button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="space-y-4 px-6 py-5">
              <div className="flex items-start gap-2.5 rounded-xl bg-[oklch(0.78_0.12_83_/_0.16)] p-3">
                <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[oklch(0.46_0.11_65)]" />
                <div className="space-y-1 text-[12px] leading-relaxed tracking-tight text-[oklch(0.46_0.11_65)]">
                  <p className="font-bold">将清空全部分析结果，重新分析所有供应商</p>
                  <p>已生成的评分和报告会被删除，全部{bidDocumentLabel(procurementMethod)}需重新识别，耗时较长。</p>
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button onClick={() => setRerunConfirm(false)} className="neu-btn-xs text-[12px]">取消</button>
                <button onClick={doRerun} className="neu-btn-xs is-danger text-[12px]">确认重新分析</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
