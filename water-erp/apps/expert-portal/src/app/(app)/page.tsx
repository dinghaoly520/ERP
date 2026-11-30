'use client';

import { useEffect, useState, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import {
  ShieldCheck, Gavel, AlertTriangle, CheckCircle2, ChevronRight,
  RefreshCw, ClipboardCheck, UserCircle, Plus, PenLine,
} from 'lucide-react';
import { api } from '@/lib/api';
import type { ExpertProject, User } from '@/lib/types';
import { STAGE_LABEL, STAGE_COLOR } from '@water-erp/shared';
import { NeuSelect } from '@/components/neu-select';
import { userFacingMessage } from '@water-erp/client';

const VOTE_LABEL: Record<string, string> = { approve: '赞成', reject: '反对', abstain: '弃权' };

// /expert/tasks 返回的表决/异议
interface MotionItem {
  id: string; projectId: string; projectName: string; projectStage: string;
  title: string; status: string; result?: string | null; myVote: string | null;
  description?: string | null;
  /** EXP-P2-03：动议发起人（行 id）——结束投票 per-project 判定用（组长或发起人） */
  createdBy?: string;
  totalVoters?: number;
  /** P1 收口：voting 期仅 votedCount（防从众）；closed 后有三向计数；组长额外带 votes */
  votedCount?: number;
  approveCount?: number;
  rejectCount?: number;
  abstainCount?: number;
  votes?: Array<{ expertId: string; vote: string }>;
  /** 成员资格收口（2026-11-12）：候补递补前/已婉拒正选不渲染投票按钮（后端 castVote 硬拦的 UX 面）；缺省放行（兼容旧载荷） */
  canVote?: boolean;
}
interface DisputeItem {
  id: string; projectId: string; projectName: string;
  title: string; status: string;
}
interface MyTasks { motions: MotionItem[]; disputes: DisputeItem[];
  /** EXP-P2-03：/expert/tasks 附带的项目身份行（myExpertId/isLead）——per-project 结束投票判定 */
  projects?: { projectId: string; projectName: string; stage: string; myExpertId: string; isLead: boolean }[];
}

export default function ExpertDashboardPage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [projects, setProjects] = useState<ExpertProject[]>([]);
  const [tasks, setTasks] = useState<MyTasks | null>(null);
  const [loading, setLoading] = useState(true);

  const load = () => {
    setLoading(true);
    Promise.allSettled([
      // EXP-P3-05：补 X-Portal 头（与平板布局同款——裸 fetch 靠 Referer 兜底，剥 Referer 的代理形态会误判门户）
      fetch('/api/auth/me', { credentials: 'include', headers: { 'X-Portal': 'expert' } }).then(r => r.ok ? r.json() : null).then(setUser),
      api.get<ExpertProject[]>('/expert/projects').then(setProjects).catch((e) => toast.error(`加载项目失败: ${e.message}`)),
      api.get<MyTasks>('/expert/tasks').then(setTasks).catch(() => { /* 无待办不阻断 */ }),
    ]).finally(() => setLoading(false));
  };

  useEffect(() => { load(); }, []);

  const isActive = (stage: string) => stage === 'OPENING' || stage === 'EVALUATING';

  // ── 发起表决 / 提交异议 ──
  const [busy, setBusy] = useState(false);
  const [showMotionForm, setShowMotionForm] = useState(false);
  const [motionForm, setMotionForm] = useState({ projectId: '', title: '', description: '' });
  const [showDisputeForm, setShowDisputeForm] = useState(false);
  const [disputeForm, setDisputeForm] = useState({ projectId: '', title: '', content: '' });

  const activeProjects = useMemo(
    // 闸3：窗口闭合（reportConfirmed）的项目不再算「进行中」——窗口期外的表态/表决入口随之收口
    () => projects.filter(p => isActive(p.project.stage) && !p.reportConfirmed),
    [projects],
  );
  const isLeadAnywhere = useMemo(
    () => activeProjects.some(p => p.isLead),
    [activeProjects],
  );

  const openMotionForm = () => {
    if (activeProjects.length === 1 && !motionForm.projectId) {
      setMotionForm(prev => ({ ...prev, projectId: activeProjects[0].project.id }));
    }
    setShowDisputeForm(false);
    setShowMotionForm(prev => !prev);
  };
  const openDisputeForm = () => {
    if (activeProjects.length === 1 && !disputeForm.projectId) {
      setDisputeForm(prev => ({ ...prev, projectId: activeProjects[0].project.id }));
    }
    setShowMotionForm(false);
    setShowDisputeForm(prev => !prev);
  };

  async function handleCreateMotion() {
    if (!motionForm.projectId || !motionForm.title.trim()) { toast.error('请选择项目并填写表决标题'); return; }
    setBusy(true);
    try {
      await api.post(`/expert/projects/${motionForm.projectId}/motions`, { title: motionForm.title, description: motionForm.description, type: 'other' });
      setMotionForm({ projectId: '', title: '', description: '' }); setShowMotionForm(false);
      toast.success('表决已发起'); reloadTasks();
    } catch (e: any) { toast.error(userFacingMessage(e, '发起失败')); }
    finally { setBusy(false); }
  }
  async function handleDisputeSubmit() {
    if (!disputeForm.projectId || !disputeForm.title.trim() || !disputeForm.content.trim()) { toast.error('请选择项目并填写异议标题和内容'); return; }
    setBusy(true);
    try {
      await api.post(`/expert/projects/${disputeForm.projectId}/disputes`, { title: disputeForm.title, content: disputeForm.content, type: 'scoring' });
      setDisputeForm({ projectId: '', title: '', content: '' }); setShowDisputeForm(false);
      toast.success('异议已提交'); reloadTasks();
    } catch (e: any) { toast.error(userFacingMessage(e, '提交失败')); }
    finally { setBusy(false); }
  }
  function reloadTasks() {
    api.get<MyTasks>('/expert/tasks').then(setTasks).catch(() => {});
  }
  async function handleVote(motionId: string, vote: string) {
    setBusy(true);
    try { await api.post(`/expert/motions/${motionId}/vote`, { vote }); toast.success('投票成功'); reloadTasks(); }
    catch (e: any) { toast.error(userFacingMessage(e, '投票失败')); }
    finally { setBusy(false); }
  }
  async function handleCloseMotion(motionId: string) {
    setBusy(true);
    try { await api.post(`/expert/motions/${motionId}/close`, {}); toast.success('决议已形成'); reloadTasks(); }
    catch (e: any) { toast.error(userFacingMessage(e, '操作失败')); }
    finally { setBusy(false); }
  }

  // ── 派生数据 ──

  const pendingSignin = useMemo(
    () => projects.filter(p => isActive(p.project.stage) && !p.signedIn),
    [projects],
  );
  const activeMotions = useMemo(
    () => tasks?.motions ?? [],
    [tasks],
  );
  const activeDisputes = useMemo(
    () => tasks?.disputes ?? [],
    [tasks],
  );
  const pendingMotionCount = activeMotions.filter(m => !m.myVote).length;
  const pendingDisputeCount = activeDisputes.filter(d => d.status === 'open').length;

  const inProgress = useMemo(
    // 闸3（2026-09-20 spec）：已确认评审报告=本人评标窗口闭合（不等归档文书），移「已完成评审」——
    // 同日两标不同屏共存两个「进行中」；窗口闭合即同日下一标可正常登录/签到
    () => projects.filter(p => isActive(p.project.stage) && p.signedIn && !p.reportConfirmed),
    [projects],
  );
  const finishedPendingArchive = useMemo(
    () => projects.filter(p => isActive(p.project.stage) && p.signedIn && p.reportConfirmed),
    [projects],
  );
  const completed = useMemo(
    () => projects.filter(p => p.project.stage === 'ARCHIVED'),
    [projects],
  );

  // 待处理事项含「评审进行中」（签到后→报告确认前）：评分未完成/报告未确认均应列入，
  // 否则专家首页显示「暂无待处理事项」与 0% 进度矛盾（2026-09-24 验收补）
  const totalPending = pendingSignin.length + inProgress.length + pendingMotionCount + pendingDisputeCount;

  return (
    <div className="space-y-5">
      <div className="page-hero">
        {/* 2026-11-06 标题栏结构对齐 :3005：canonical page-hero__row/__left/__right
            （此前裸 flex 的 gap/对齐与另两页不一致，高度漂移） */}
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon"><UserCircle size={18} strokeWidth={1.5} /></div>
            <div>
              <div className="page-hero__title">欢迎，{user?.displayName || '专家'}</div>
              <div className="page-hero__sub">在线开标 · 专家评审 · 过程留痕</div>
            </div>
          </div>
          <div className="page-hero__right">
            {totalPending > 0 && (
              <span className="page-hero__stat page-hero__stat--warn">
                <span className="h-1.5 w-1.5 rounded-full shrink-0 bg-[var(--danger)]" />
                {totalPending} 项待处理
              </span>
            )}
            <button onClick={load} disabled={loading} className="neu-btn-xs is-square !h-[30px] !w-[30px]" title="刷新">
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>
        {/* 标题行下长横线（2026-11-06 对齐 :3005 标题卡口径——本门户 wb-section-rule 同 hairline 色值） */}
        <div className="wb-section-rule" />
      </div>

      {loading ? (
        <div className="neu-card-static rounded-2xl px-6 py-12 text-center">
          <ClipboardCheck size={28} strokeWidth={1.2} className="mx-auto mb-3 animate-pulse text-[var(--muted-foreground)]" />
          <p className="text-xs text-[var(--muted-foreground)]">加载工作台…</p>
        </div>
      ) : (
        <>
          {/* ====== 📊 进行中评审 ====== */}
          <section>
            <div className="mb-3 flex items-center gap-2">
              <ClipboardCheck size={15} strokeWidth={1.8} className="text-[var(--accent-strong)]" />
              <h3 className="text-sm font-bold text-[var(--foreground)]">进行中评审</h3>
              <span className="exp-pill exp-pill--solid tabular-nums" style={{ '--c': inProgress.length > 0 ? 'var(--accent)' : 'var(--muted-foreground)' } as React.CSSProperties}>
                {inProgress.length}
              </span>
            </div>

            {inProgress.length === 0 ? (
              <div className="neu-card-static rounded-2xl px-6 py-8 text-center">
                <ClipboardCheck size={24} strokeWidth={1.2} className="mx-auto mb-2 text-[var(--muted-foreground)] opacity-50" />
                <p className="text-xs text-[var(--muted-foreground)]">暂无进行中评审项目</p>
              </div>
            ) : (
              <div className="space-y-2">
                {inProgress.map(p => {
                  const sc = STAGE_COLOR[p.project.stage as keyof typeof STAGE_COLOR] ?? '#7c3aed';
                  const done = p.progress >= 100;
                  return (
                    <button key={p.id} type="button" onClick={() => router.push(`/evaluate/${p.project.id}`)}
                      className="neu-card neu-card-clickable rounded-xl p-4">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-bold text-[var(--foreground)]">{p.project.name}</span>
                        <ChevronRight size={14} strokeWidth={1.8} className="shrink-0 text-[var(--muted-foreground)]" />
                      </div>
                      <div className="flex items-center gap-3">
                        <div className="exp-bar flex-1">
                          <i style={{ width: `${p.progress}%`, '--bar': done ? 'var(--success)' : sc } as React.CSSProperties} />
                        </div>
                        <span className={`w-11 text-right text-sm font-bold tabular-nums ${done ? 'text-[var(--success)]' : 'text-[var(--accent-strong)]'}`}>
                          {p.progress}%
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* ====== ✅ 已完成评审（2026-09-20 spec 闸3：报告已确认、等 :3005 归档文书——
              2026-10-19 文案折中：状态真实保留，但明确「无需专家操作」，消除「待归档=我还有事」误读）====== */}
          {finishedPendingArchive.length > 0 && (
            <section>
              <div className="mb-3 flex items-center gap-2">
                <CheckCircle2 size={15} strokeWidth={1.8} className="text-[var(--success)]" />
                <h3 className="text-sm font-bold text-[var(--foreground)]">已完成评审</h3>
                <span className="exp-pill exp-pill--solid tabular-nums" style={{ '--c': 'var(--success)' } as React.CSSProperties}>
                  {finishedPendingArchive.length}
                </span>
              </div>
              <div className="space-y-2">
                {finishedPendingArchive.map(p => (
                  <button key={p.id} type="button" onClick={() => router.push(`/evaluate/${p.project.id}`)}
                    className="neu-card neu-card-clickable rounded-xl p-4 opacity-75">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-bold text-[var(--foreground)]">{p.project.name}</span>
                      <span className="exp-pill" style={{ '--c': 'var(--success)' } as React.CSSProperties}>报告已确认</span>
                    </div>
                    <p className="text-xs text-[var(--muted-foreground)]">评审报告已确认，等待采购中心归档文书（无需您操作）——同日下一场评标不受影响</p>
                  </button>
                ))}
              </div>
            </section>
          )}


          {/* ====== 🔴 待处理事项 ====== */}
          <section>
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className={`exp-pill-dot ${totalPending > 0 ? 'animate-pulse' : ''}`} style={{ '--c': totalPending > 0 ? 'var(--warning)' : 'var(--success)' } as React.CSSProperties} />
                <h3 className="text-sm font-bold text-[var(--foreground)]">待处理事项</h3>
                {totalPending > 0 && <span className="text-xs font-semibold tabular-nums text-[var(--warning)]">{totalPending}</span>}
              </div>
              {isLeadAnywhere && (
                <div className="flex items-center gap-1.5">
                  <button onClick={openMotionForm} className="neu-btn-soft !h-[26px] !text-[11px]">
                    <Plus size={11} /> {showMotionForm ? '取消' : '发起表决'}
                  </button>
                  <button onClick={openDisputeForm} className="neu-btn-soft !h-[26px] !text-[11px] !text-[var(--danger)]">
                    <Plus size={11} /> {showDisputeForm ? '取消' : '提交异议'}
                  </button>
                </div>
              )}
            </div>

            {/* 发起表决表单 */}
            {showMotionForm && (
              <div className="neu-card-static mb-3 rounded-xl p-4 space-y-3">
                {activeProjects.length > 1 && (
                  <NeuSelect className="w-full"
                    value={motionForm.projectId}
                    onChange={e => setMotionForm(p => ({ ...p, projectId: e.target.value }))}>
                    <option value="" disabled>选择项目</option>
                    {activeProjects.map(p => (
                      <option key={p.project.id} value={p.project.id}>
                        {p.project.name} · {STAGE_LABEL[p.project.stage as keyof typeof STAGE_LABEL] ?? p.project.stage}
                      </option>
                    ))}
                  </NeuSelect>
                )}
                <input className="workbench-input w-full" placeholder="表决标题"
                  value={motionForm.title}
                  onChange={e => setMotionForm(p => ({ ...p, title: e.target.value }))} />
                <textarea className="workbench-input w-full !min-h-[48px]" placeholder="表决说明（选填）"
                  value={motionForm.description}
                  onChange={e => setMotionForm(p => ({ ...p, description: e.target.value }))} />
                <button onClick={handleCreateMotion} disabled={busy || !motionForm.title.trim()}
                  className="neu-btn-primary !h-[32px] !text-xs">{busy ? '发起中…' : '发起表决'}</button>
              </div>
            )}

            {/* 提交异议表单 */}
            {showDisputeForm && (
              <div className="neu-card-static mb-3 rounded-xl p-4 space-y-3">
                {activeProjects.length > 1 && (
                  <NeuSelect className="w-full"
                    value={disputeForm.projectId}
                    onChange={e => setDisputeForm(p => ({ ...p, projectId: e.target.value }))}>
                    <option value="" disabled>选择项目</option>
                    {activeProjects.map(p => (
                      <option key={p.project.id} value={p.project.id}>
                        {p.project.name} · {STAGE_LABEL[p.project.stage as keyof typeof STAGE_LABEL] ?? p.project.stage}
                      </option>
                    ))}
                  </NeuSelect>
                )}
                <input className="workbench-input w-full" placeholder="异议标题"
                  value={disputeForm.title}
                  onChange={e => setDisputeForm(p => ({ ...p, title: e.target.value }))} />
                <textarea className="workbench-input w-full !min-h-[64px]" placeholder="异议详细内容"
                  value={disputeForm.content}
                  onChange={e => setDisputeForm(p => ({ ...p, content: e.target.value }))} />
                <button onClick={handleDisputeSubmit} disabled={busy || !disputeForm.title.trim() || !disputeForm.content.trim()}
                  className="neu-btn-primary !h-[32px] !text-xs">{busy ? '提交中…' : '提交异议工单'}</button>
              </div>
            )}

            {(pendingSignin.length === 0 && inProgress.length === 0 && activeMotions.length === 0 && activeDisputes.length === 0) ? (
              <div className="neu-card-static rounded-2xl px-6 py-8 text-center">
                <CheckCircle2 size={24} strokeWidth={1.4} className="mx-auto mb-2 text-[var(--success)]" />
                <p className="text-xs font-semibold text-[var(--foreground)]">暂无待处理事项</p>
                <p className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">所有签到、评分、投票、异议均已处理</p>
              </div>
            ) : (
              <div className="space-y-2">
                {/* 待签到 */}
                {pendingSignin.length > 0 && (
                  <TaskGroup icon={<ShieldCheck size={14} strokeWidth={1.8} />} color="var(--warning)" label="待签到" count={pendingSignin.length}>
                    {pendingSignin.map(p => (
                      <TaskRow key={p.id} name={p.project.name} stage={p.project.stage} onClick={() => router.push(`/evaluate/${p.project.id}`)} />
                    ))}
                  </TaskGroup>
                )}
                {/* 评审进行中（签到后→报告确认前）：评分未完成或报告未确认 */}
                {inProgress.length > 0 && (
                  <TaskGroup icon={<PenLine size={14} strokeWidth={1.8} />} color="var(--accent)" label="评审进行中" count={inProgress.length}>
                    {inProgress.map(p => (
                      <TaskRow
                        key={p.id}
                        name={p.project.name}
                        stage={p.project.stage}
                        meta={p.progress >= 100 ? '待确认报告' : `评分 ${p.progress}%`}
                        onClick={() => router.push(`/evaluate/${p.project.id}`)}
                      />
                    ))}
                  </TaskGroup>
                )}
                {/* 表决记录（投票中 + 已结束，持续显示至项目结束） */}
                {activeMotions.length > 0 && (
                  <TaskGroup icon={<Gavel size={14} strokeWidth={1.8} />} color="var(--accent)" label="表决记录" count={activeMotions.length}>
                    {activeMotions.map(m => {
                      const approves = m.approveCount ?? 0;
                      const rejects = m.rejectCount ?? 0;
                      const abstains = m.abstainCount ?? 0;
                      const total = m.votedCount ?? 0;
                      const showCounts = m.approveCount != null;
                      const quorum = m.totalVoters ?? 0;
                      const sc = STAGE_COLOR[m.projectStage as keyof typeof STAGE_COLOR];
                      const isVoting = m.status === 'voting';
                      // 成员资格收口：canVote=false（候补/已婉拒）不渲染投票按钮——旁听可见进度
                      const needVote = isVoting && !m.myVote && m.canVote !== false;
                      return (
                        <div key={m.id} className={`rounded-lg px-2 py-2 ${isVoting ? '' : 'opacity-50'}`}>
                          <div className="flex items-center gap-2 text-xs mb-1.5">
                            <span className="truncate font-semibold text-[var(--foreground)]">{m.projectName}</span>
                            {sc && (
                              <span className="exp-pill shrink-0 !px-1 !py-0.5 !text-[9px]" style={{ '--c': sc } as React.CSSProperties}>
                                {STAGE_LABEL[m.projectStage as keyof typeof STAGE_LABEL] ?? m.projectStage}
                              </span>
                            )}
                            <span className="exp-pill ml-auto shrink-0 !px-1.5 !py-0.5 !text-[9px]"
                              style={{ '--c': needVote ? 'var(--warning)' : 'var(--muted-foreground)' } as React.CSSProperties}>
                              {isVoting ? (m.myVote ? `已投：${VOTE_LABEL[m.myVote] ?? m.myVote}` : (m.canVote === false ? '旁听' : '待投票')) : (
                                m.result === 'approved' ? '✓ 通过' : m.result === 'rejected' ? '✗ 否决' : '△ 平票'
                              )}
                            </span>
                          </div>
                          <p className="text-[11px] font-semibold text-[var(--foreground)] mb-1">{m.title}</p>
                          {m.description && (
                            <p className="mb-1 text-[10px] leading-4 text-[var(--muted-foreground)]">{m.description}</p>
                          )}
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] tabular-nums text-[var(--muted-foreground)]">
                              {showCounts ? `赞成 ${approves} · 反对 ${rejects} · 弃权 ${abstains}` : '投票进行中'}
                              {quorum > 0 && <span className="ml-1 font-semibold text-[var(--foreground)]">已投 {total}/{quorum}</span>}
                            </span>
                            <div className="flex items-center gap-2">
                              {needVote && (
                                <div className="flex gap-1">
                                  <button onClick={() => handleVote(m.id, 'approve')} disabled={busy}
                                    className="neu-btn-soft !h-[24px] !text-[10px] !text-[var(--success)]">赞成</button>
                                  <button onClick={() => handleVote(m.id, 'reject')} disabled={busy}
                                    className="neu-btn-soft !h-[24px] !text-[10px] !text-[var(--danger)]">反对</button>
                                  <button onClick={() => handleVote(m.id, 'abstain')} disabled={busy}
                                    className="neu-btn-soft !h-[24px] !text-[10px]">弃权</button>
                                </div>
                              )}
                              {(() => {
                                // EXP-P2-03：per-project 口径（对齐 /tasks 页）——仅该项目组长或动议发起人
                                // 可结束投票；isLeadAnywhere（任一项目组长）会给其他项目的动议渲染必 403 的按钮
                                const proj = tasks?.projects?.find(p => p.projectId === m.projectId);
                                const canClose = isVoting && (proj?.isLead || proj?.myExpertId === m.createdBy);
                                return canClose ? (
                                  <button onClick={() => handleCloseMotion(m.id)} disabled={busy}
                                    className="neu-btn-soft is-warning !h-[24px] !text-[10px] ml-auto">结束投票·形成决议</button>
                                ) : null;
                              })()}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </TaskGroup>
                )}
                {/* 异议工单（持续显示至项目结束） */}
                {activeDisputes.length > 0 && (
                  <TaskGroup icon={<AlertTriangle size={14} strokeWidth={1.8} />} color="var(--danger)" label="异议工单" count={activeDisputes.length}>
                    {activeDisputes.map(d => {
                      const isOpen = d.status === 'open';
                      return (
                        <div key={d.id} className={`rounded-lg px-2 py-1.5 ${isOpen ? '' : 'opacity-50'}`}>
                          <div className="flex items-center gap-2 text-xs">
                            <span className="truncate font-semibold text-[var(--foreground)]">{d.projectName}</span>
                            <span className="truncate text-[11px] text-[var(--muted-foreground)]">· {d.title}</span>
                            <span className={`ml-auto shrink-0 text-[10px] font-semibold ${
                              isOpen ? 'text-[var(--warning)]' : d.status === 'resolved' ? 'text-[var(--success)]' : 'text-[var(--danger)]'
                            }`}>
                              {isOpen ? '待裁决' : d.status === 'resolved' ? '已采纳' : '已驳回'}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </TaskGroup>
                )}
              </div>
            )}
          </section>

          {/* ====== 📋 最近完成 ====== */}
          {completed.length > 0 && (
            <section>
              <div className="mb-3 flex items-center gap-2">
                <CheckCircle2 size={15} strokeWidth={1.8} className="text-[var(--success)]" />
                <h3 className="text-sm font-bold text-[var(--foreground)]">最近完成</h3>
                <span className="exp-pill exp-pill--solid tabular-nums" style={{ '--c': 'var(--success)' } as React.CSSProperties}>
                  {completed.length}
                </span>
              </div>
              <div className="space-y-1.5">
                {completed.map(p => (
                  <div key={p.id} className="neu-card-static rounded-xl px-3 py-2 flex items-center gap-2">
                    <span className="truncate text-xs font-semibold text-[var(--foreground)]">{p.project.name}</span>
                    <span className="ml-auto shrink-0 tabular-nums text-[11px] text-[var(--muted-foreground)]">
                      总分 {Number(p.totalScore).toFixed(1)}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

/* ── 子组件 ── */

function TaskGroup({ icon, color, label, count, children }: {
  icon: React.ReactNode; color: string; label: string; count: number; children: React.ReactNode;
}) {
  return (
    <div className="neu-card-static rounded-xl p-4">
      <div className="mb-2 flex items-center gap-2 text-[color:var(--c)]" style={{ '--c': color } as React.CSSProperties}>
        {icon}
        <span className="text-xs font-bold">{label}</span>
        <span className="exp-pill exp-pill--solid tabular-nums" style={{ '--c': color } as React.CSSProperties}>
          {count}
        </span>
      </div>
      <div className="space-y-1">{children}</div>
    </div>
  );
}

function TaskRow({ name, stage, subtitle, meta, onClick }: {
  name: string; stage?: string; subtitle?: string; meta?: string; onClick: () => void;
}) {
  const sc = stage ? STAGE_COLOR[stage as keyof typeof STAGE_COLOR] : undefined;
  return (
    <button onClick={onClick} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[color-mix(in_oklch,var(--accent)_6%,transparent)]">
      <span className="truncate text-xs font-semibold text-[var(--foreground)]">{name}</span>
      {stage && sc && (
        <span className="exp-pill shrink-0 !px-1 !py-0.5 !text-[9px]" style={{ '--c': sc } as React.CSSProperties}>
          {STAGE_LABEL[stage as keyof typeof STAGE_LABEL] ?? stage}
        </span>
      )}
      {subtitle && <span className="truncate text-[11px] text-[var(--muted-foreground)]">· {subtitle}</span>}
      {meta && <span className="ml-auto shrink-0 text-[10px] tabular-nums text-[var(--muted-foreground)]">{meta}</span>}
      <ChevronRight size={12} className="shrink-0 text-[var(--muted-foreground)]" />
    </button>
  );
}
