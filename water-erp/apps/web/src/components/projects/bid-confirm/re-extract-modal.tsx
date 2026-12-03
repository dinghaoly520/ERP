'use client';

/**
 * 补抽弹窗（2026-12-03 用户需求）：开标确认页「专家确认情况」表的操作入口。
 * 场景：已开标、某专家无法前往——按席位就地补抽一名专家。
 *
 * 流程（三态）：
 *  ① 配置：选公司（限定抽取池，可不限）+ 专业（可不选=不限），人数固定 1；短信关键词默认取专家抽取向导保存值
 *  ② 抽取：previewExtraction 定向抽 1 人 → 「确认并短信通知」——原专家代婉拒（无法到场，释放席位）
 *     → append 入库（正选·待回复，服务端席位闸校验）→ 生成确认链接 → 短信+站内通知
 *  ③ 状态：轮询该专家回复——确认参加即完成；婉拒（自答或代婉拒）可「继续补抽」进入下一轮
 * 轮数：弹窗内按席位会话计数（第 N 轮）；每轮人员/婉拒事实经邀请轨迹与行留痕持久化。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, RefreshCw, SearchCheck, Send, UserRound } from 'lucide-react';
import { Modal } from '@/components/workbench';
import { StatusBadge } from '@/components/workbench/status-badge';
import { QuotaMultiSelect } from '@/components/expert/quota-multi-select';
import { companyColor, useCompanyPaletteReady } from '@/components/company/company-tag';
import {
  confirmExtraction,
  getProjectInvitations,
  listPoolCompanies,
  listSpecialties,
  prepRsvpLinks,
  previewExtraction,
  proxyMarkExpertInvitation,
  sendExtractionNotify,
  specialtyPoolCounts,
  getDemandRepDirectory,
  type ExtractionSelected,
  type DemandRepDirectoryItem,
} from '@/lib/api/expert';
import { fetchCurrentUser } from '@/lib/api/auth';
import { fetchMyCompanyInfo } from '@/lib/api/company-info';
import { fetchDraft } from '@/lib/api/drafts';
import { userFacingMessage } from '@water-erp/client';

type ProjectInfo = { id: string; name: string; openTime: string; procurementMethod: string };
type Target = { userId: string; name: string; alreadyDeclined: boolean };

type Phase = 'config' | 'result' | 'status';

export function ReExtractModal({
  open,
  onClose,
  onReset,
  project,
  target,
  excludedUserIds,
  onSuccess,
}: {
  open: boolean;
  onClose: () => void;
  /** 清会话并隐藏（完成补抽，或无在途候选时取消）——关闭仅隐藏、再开恢复（onClose） */
  onReset: () => void;
  project: ProjectInfo;
  target: Target | null;
  /** 本项目全部已占用人员（正选+候补+已已婉拒历史行）——补抽池排除，防重复抽取 */
  excludedUserIds: string[];
  /** 任一轮确认成功后回调（面板刷新 workspace/PMI 同步） */
  onSuccess: () => void;
}) {
  const [phase, setPhase] = useState<Phase>('config');
  const [round, setRound] = useState(1);
  const [companyIds, setCompanyIds] = useState<string[]>([]); // 抽取池限定公司（空=不限公司，配额行同款多选）
  const [companies, setCompanies] = useState<Array<{ id: string; name: string }>>([]);
  const [specialtiesSel, setSpecialtiesSel] = useState<string[]>([]); // 专业多选（合并抽 1 人）
  const [specialties, setSpecialties] = useState<string[]>([]);
  const [poolCounts, setPoolCounts] = useState<Array<{ specialty: string; count: number }>>([]);
  const [companySpecs, setCompanySpecs] = useState<Map<string, string[]>>(new Map()); // 公司→可选专业（懒加载，配额行同款）
  const [directory, setDirectory] = useState<DemandRepDirectoryItem[]>([]); // 在用可用库目录（行内专业人数按公司并集口径）
  // 短信信息关键词（默认取专家抽取向导保存的关键词；草稿缺项回退登录人公司/项目采购方式/公司默认场所）
  const [notifyKeywords, setNotifyKeywords] = useState({ company: '', openLocation: '', method: '' });
  const [candidate, setCandidate] = useState<ExtractionSelected | null>(null);
  const [candidateStatus, setCandidateStatus] = useState<'pending' | 'confirmed' | 'declined' | null>(null);
  const [busy, setBusy] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState('');
  const [declineReason, setDeclineReason] = useState(''); // 代回应理由（确认/婉拒共用，必填 ≥5 字）
  // 本席位累计排除（含已婉拒的历轮候选）；弹窗会话内只增
  const excludedRef = useRef<Set<string>>(new Set());
  // 历轮候选（2026-12-03 用户口径：第 2 轮起显示原专家与历轮抽出者，代为婉拒的写明理由）
  const [prevRounds, setPrevRounds] = useState<Array<{ userId: string; name: string; roundNo: number }>>([]);
  const [invExperts, setInvExperts] = useState<Array<{ userId: string; invitationStatus: string; invitationReason?: string | null; invitationTrail?: { toStatus?: string | null; reason?: string | null }[] }>>([]);
  const targetMarkedRef = useRef(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // 会话目标（席位原专家）与点击目标分离：发起补抽后原专家转婉拒离开表格（无按钮），
  // 恢复入口=在册候选行上的「补抽」——点击当前候选同样恢复会话而非重置
  const [sessionTarget, setSessionTarget] = useState<Target | null>(null);
  // 向导草稿里的核定席位数（存量 committeeSeats=null 时随首次补抽落库，武装服务端不超编闸）
  const seatsRef = useRef<number | null>(null);

  const stopPoll = useCallback(() => {
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
  }, []);

  // 弹窗开启边沿（2026-12-03 用户口径：同一专家再点补抽=恢复会话，换目标才复原）：
  // 换目标整会话重置；同目标再开不重置（轮次/历轮/待回复态原样恢复），仅按最新 workspace
  // 重建排除集（历轮候选已落库婉拒行，天然在列）
  const prevOpenRef = useRef(false);
  const lastTargetRef = useRef<string>('');
  useEffect(() => {
    const clickedId = target?.userId ?? '';
    const resume = clickedId !== '' && (clickedId === lastTargetRef.current || (candidate?.userId ?? '') === clickedId);
    if (open && !prevOpenRef.current && target && !resume) {
      lastTargetRef.current = target.userId;
      setSessionTarget(target);
      setPhase('config'); setRound(1); setCandidate(null); setCandidateStatus(null);
      setError(''); setDeclineReason(''); setCompanyIds([]); setSpecialtiesSel([]); setPrevRounds([]); setInvExperts([]);
      excludedRef.current = new Set(excludedUserIds);
      targetMarkedRef.current = false;
      stopPoll();
      void (async () => {
        try {
          const [cs, sp, me, my, pc, dir, draft] = await Promise.all([
            listPoolCompanies().catch(() => []),
            // scope=group=全库口径（向导步骤1 同款）：不选公司时专业列表与「N人·库内」全库计数同口径；
            // 缺省 scope 会落登录人公司隔离，列表偏窄与全库人数对不上（2026-12-03 实录）
            listSpecialties(undefined, 'group').catch(() => [] as string[]),
            fetchCurrentUser().catch(() => null),
            fetchMyCompanyInfo().catch(() => null),
            specialtyPoolCounts().catch(() => []),
            getDemandRepDirectory().catch(() => ({ items: [] as DemandRepDirectoryItem[] })),
            // 专家抽取向导会话草稿（账号维度）：短信信息关键词默认取向导保存值（用户口径 2026-12-03）
            fetchDraft(`expert-extract-session:${project.id}`).catch(() => null),
          ]);
          setCompanies(cs.map(c => ({ id: c.id, name: c.name })));
          setSpecialties(sp);
          setPoolCounts(pc);
          setDirectory(dir.items ?? []);
          const draftSeats = Number((draft?.payload as any)?.totalSeats);
          if (Number.isFinite(draftSeats) && draftSeats >= 1 && draftSeats <= 11) seatsRef.current = draftSeats;
          const kw = ((draft?.payload as any)?.expertNotifyKeywords ?? {}) as { company?: string; openLocation?: string; method?: string };
          setNotifyKeywords({
            company: kw.company?.trim() || me?.company?.trim() || my?.name || '四川省水利发展集团',
            openLocation: kw.openLocation?.trim() || (my?.places ?? []).find(p => p.isDefault)?.address || (my?.places ?? [])[0]?.address || '',
            method: kw.method?.trim() || project.procurementMethod,
          });
        } catch { /* 选项加载失败在抽取时报错 */ }
      })();
    }
    if (open && !prevOpenRef.current && target && resume) {
      excludedRef.current = new Set(excludedUserIds);
    }
    if (!open) stopPoll();
    prevOpenRef.current = open;
  }, [open, excludedUserIds, stopPoll, target, candidate]);

  useEffect(() => () => stopPoll(), [stopPoll]);

  // 状态轮询：第③步每 5 秒刷候选回复（专家经短信链接自答）
  useEffect(() => {
    if (phase !== 'status' || !candidate) return;
    const poll = async () => {
      try {
        const data = await getProjectInvitations(project.id);
        setInvExperts(data.experts ?? []);
        const row = (data.experts ?? []).find(e => e.userId === candidate.userId);
        if (row) setCandidateStatus(row.invitationStatus as 'pending' | 'confirmed' | 'declined');
      } catch { /* 轮询失败静默，下次再试 */ }
    };
    void poll();
    pollRef.current = setInterval(poll, 5000);
    return stopPoll;
  }, [phase, candidate, project.id, stopPoll]);

  // 专业随公司联动（2026-12-03 用户口径，配额行同款）：逐公司懒加载 listSpecialties(companyId) 缓存，
  // 选项=所选公司专业并集（同名合并去重，按公司口径人数降序）；未选公司=全库（池口径人数降序）。
  // 懒加载未就绪时暂以全量兜底避免空下拉；公司变化后清洗不在新选项集里的已选专业。
  const companySpecsPending = useRef(new Set<string>());
  useEffect(() => {
    for (const id of companyIds) {
      if (!id || companySpecs.has(id) || companySpecsPending.current.has(id)) continue;
      companySpecsPending.current.add(id);
      listSpecialties(id)
        .then(list => setCompanySpecs(prev => { const n = new Map(prev); n.set(id, list); return n; }))
        .catch(() => {})
        .finally(() => { companySpecsPending.current.delete(id); });
    }
  }, [companyIds, companySpecs]);
  const specCount = (sp: string): number => {
    if (companyIds.length === 0) return poolCounts.find(pc => pc.specialty === sp)?.count ?? 0;
    let n = 0;
    for (const e of directory) if (companyIds.includes(e.companyId) && e.specialty === sp) n++;
    return n;
  };
  const specOptions = useMemo((): string[] => {
    if (companyIds.length === 0) return [...specialties].sort((a, b) => specCount(b) - specCount(a));
    const union = new Set<string>();
    companyIds.forEach(id => (companySpecs.get(id) ?? []).forEach(sp => union.add(sp)));
    // 所选公司专业尚未加载完成（缓存 miss 且在途）→ 暂以全量兜底，加载完成后再收窄
    if (union.size === 0 && companyIds.some(id => !companySpecs.has(id))) return specialties;
    return [...union].sort((a, b) => specCount(b) - specCount(a));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- specCount 依赖 companyIds/directory/poolCounts，随主要依赖同拍变化
  }, [companyIds, companySpecs, specialties, directory, poolCounts]);
  // 陈旧专业清洗：公司切换后，已选专业不在新选项集里即移除（配额行「陈旧公司清洗」同口径）
  useEffect(() => {
    setSpecialtiesSel(prev => {
      const kept = prev.filter(sp => specOptions.includes(sp));
      return kept.length === prev.length ? prev : kept;
    });
  }, [specOptions]);

  const openTimeFormatted = useMemo(() => {
    try {
      return new Date(project.openTime).toLocaleString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    } catch { return ''; }
  }, [project.openTime]);

  /** 抽取：定向配额 1 人（限定公司/专业），排除本项目全部已占用与历轮候选 */
  const handleExtract = async () => {
    setExtracting(true); setError('');
    try {
      // 专业未选=不限专业（配额行同语义：specialties 空=专业不限，可与公司限定叠加）
      const res = await previewExtraction({
        projectId: project.id,
        manualQuotas: [{ specialties: specialtiesSel, count: 1, ...(companyIds.length > 0 ? { companyIds } : {}) }],
        excludedUserIds: [...excludedRef.current],
      });
      if (!res.selected?.length) {
        setError('该条件下无可抽专家（库内无合适人选或已被本项目占用）——请调整公司/专业后重试');
        return;
      }
      setCandidate(res.selected[0]);
      setPhase('result');
    } catch (e) {
      setError(userFacingMessage(e, '抽取失败，请重试'));
    } finally {
      setExtracting(false);
    }
  };

  /** 确认并短信通知：原专家代婉拒（释放席位）→ append 入库 → RSVP 链接 → 短信+站内 */
  const handleConfirmAndNotify = async () => {
    if (!candidate) return;
    if (!notifyKeywords.openLocation.trim()) { setError('缺少开标地点——请先在「专家抽取」步骤的通知关键词中填写后重试'); return; }
    setBusy(true); setError('');
    try {
      // 1. 原专家代婉拒（已婉拒/本会话已标记的跳过）——理由固定，席位随之空出
      const st = sessionTarget ?? target;
      if (st && !st.alreadyDeclined && !targetMarkedRef.current) {
        await proxyMarkExpertInvitation(project.id, st.userId, 'declined', '原专家无法到场，开标确认页发起补抽');
        targetMarkedRef.current = true;
      }
      // 2. 入库（append 正选·待回复，source='RE_EXTRACT' 显式标记补抽来源）——
      //    服务端席位闸（SEAT_OVERBOOKED）与角色闸兜底
      await confirmExtraction({
        projectId: project.id,
        experts: [{ userId: candidate.userId, expertName: candidate.name, major: candidate.specialty }],
        append: true,
        source: 'RE_EXTRACT',
        // 席位闸武装（存量兼容）：服务端 committeeSeats 为空时随草稿席位数落库，此后超编即拦
        ...(seatsRef.current != null ? { totalSeats: seatsRef.current } : {}),
      });
      // 3. 确认链接（15 分钟有效）→ 短信+站内通知（固定语句模板，与抽取向导同款）
      const links = await prepRsvpLinks(project.id);
      const link = links.links?.[candidate.userId] || '';
      const message = `${candidate.name}专家您好！${notifyKeywords.company}现有采购项目定于${openTimeFormatted}在${notifyKeywords.openLocation.trim()}开标评审，采购方式为${notifyKeywords.method}。您被选为评审专家，请务必于收到通知后15分钟内点击链接确认是否参加：${link}，超时则自动视为放弃。`;
      await sendExtractionNotify({ projectId: project.id, expertIds: [candidate.userId], channels: ['sms', 'in_app'], message });
      setCandidateStatus('pending');
      setPhase('status');
    } catch (e) {
      setError(userFacingMessage(e, '通知发送失败，请重试'));
    } finally {
      setBusy(false);
    }
  };

  /** 状态步：代回应当前候选（与专家确认的代回应设计一致——电话核实后代为确认/婉拒，理由必填留痕） */
  const handleProxyMark = async (target: 'confirmed' | 'declined') => {
    if (!candidate) return;
    if (declineReason.trim().length < 5) { setError('请填写代回应理由（至少 5 个字）'); return; }
    setBusy(true); setError('');
    try {
      await proxyMarkExpertInvitation(project.id, candidate.userId, target, declineReason.trim());
      setCandidateStatus(target);
    } catch (e) {
      setError(userFacingMessage(e, target === 'confirmed' ? '代为确认失败' : '代为婉拒失败'));
    } finally {
      setBusy(false);
    }
  };

  /** 继续补抽：下一轮（排除当前候选） */
  const handleNextRound = () => {
    if (candidate) {
      excludedRef.current.add(candidate.userId);
      setPrevRounds(prev => [...prev, { userId: candidate.userId, name: candidate.name, roundNo: round }]);
    }
    setCandidate(null); setCandidateStatus(null); setDeclineReason('');
    setRound(r => r + 1); setPhase('config'); setError('');
  };

  const handleFinish = () => {
    onSuccess();
    onReset();
  };

  useCompanyPaletteReady(); // 公司色标：注册序专属色就绪后重渲染（哈希兜底 → 专属色）

  if (!target) return null;

  return (
    <Modal
      open={open}
      onClose={() => { if (!busy && !extracting) { (phase === 'status' || prevRounds.length > 0) ? onClose() : onReset(); } }}
      closeOnBackdrop={!busy && !extracting}
      closeOnEsc={!busy && !extracting}
      size="md"
      title={`补抽专家 · 第 ${round} 轮`}
      description={`替换无法到场的 ${(sessionTarget ?? target).name} · 短信通知后由专家确认，婉拒可继续补抽`}
      footer={
        <>
          <button onClick={() => { (phase === 'status' || prevRounds.length > 0) ? onClose() : onReset(); }} disabled={busy || extracting} className="neu-btn-soft !h-9 !text-[13px] disabled:opacity-40">{phase === 'status' || prevRounds.length > 0 ? '暂关（可恢复）' : '取消'}</button>
          {phase === 'config' && (
            <button onClick={() => void handleExtract()} disabled={extracting} className="neu-btn-primary !h-9 !text-[13px] disabled:opacity-50">
              {extracting ? <Loader2 size={14} className="animate-spin" /> : <SearchCheck size={14} />}
              {extracting ? '抽取中…' : '抽取专家'}
            </button>
          )}
          {phase === 'result' && candidate && (
            <button onClick={() => void handleConfirmAndNotify()} disabled={busy} className="neu-btn-primary !h-9 !text-[13px] disabled:opacity-50">
              {busy ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
              {busy ? '发送中…' : '确认并短信通知'}
            </button>
          )}
          {phase === 'status' && candidateStatus === 'confirmed' && (
            <button onClick={handleFinish} className="neu-btn-primary !h-9 !text-[13px]">完成</button>
          )}
          {phase === 'status' && candidateStatus === 'declined' && (
            <button onClick={handleNextRound} disabled={busy} className="neu-btn-primary !h-9 !text-[13px] disabled:opacity-50">
              <RefreshCw size={14} />继续补抽（第 {round + 1} 轮）
            </button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        {/* 席位原专家（carved 内凹盒，替换弹窗同款形态）——点击目标仅为恢复入口，展示以会话目标为准 */}
        {(() => {
          const st = sessionTarget ?? target;
          if (!st) return null;
          return (
        <div className="flex items-center gap-3 rounded-[12px] px-4 py-3" style={{ background: 'oklch(0.975 0.012 258 / 0.5)', boxShadow: 'inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55)' }}>
          <UserRound size={16} className="shrink-0 text-[var(--muted-foreground)]" />
          <div className="min-w-0 flex-1">
            <span className="text-sm font-bold text-[var(--foreground)]">{st.name}</span>
            <span className="ml-2 text-[11px] text-[var(--muted-foreground)]">无法到场 · 确认补抽后自动登记婉拒并释放席位</span>
          </div>
          {st.alreadyDeclined || targetMarkedRef.current ? <StatusBadge tone="red">无法到场</StatusBadge> : <StatusBadge tone="gray">待释放</StatusBadge>}
        </div>
          );
        })()}

        {/* 历轮候选（2026-12-03 用户口径）：第 2 轮起显示历轮抽出者；婉拒理由取邀请留痕 */}
        {prevRounds.length > 0 && (
          <div className="space-y-1.5">
            {prevRounds.map(r => {
              const row = invExperts.find(e => e.userId === r.userId);
              const trailReason = (row?.invitationTrail ?? []).filter(t => t.toStatus === 'declined').pop()?.reason;
              const reason = row?.invitationReason?.trim() || trailReason?.trim() || '';
              return (
                <div key={r.userId} className="flex items-center gap-3 rounded-[12px] px-4 py-2.5"
                  style={{ background: 'oklch(0.975 0.012 258 / 0.5)', boxShadow: 'inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55)' }}>
                  <span className="shrink-0 text-[11px] font-bold text-[var(--muted-foreground)]">第 {r.roundNo} 轮</span>
                  <span className="shrink-0 text-sm font-bold text-[var(--foreground)]">{r.name}</span>
                  <StatusBadge tone="red">已婉拒</StatusBadge>
                  {reason && (
                    <span className="ml-auto min-w-0 flex-1 truncate text-right text-[11px] text-[var(--muted-foreground)]" title={reason}>理由：{reason}</span>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {phase === 'config' && (
          <div className="space-y-3">
            {/* 配额行设计（与专家抽取向导步骤1 同款）：色标 + 公司多选 + 专业多选（含库内人数提示）+ 固定席位 */}
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="h-8 w-1 shrink-0 self-center rounded-full"
                style={{ backgroundColor: companyIds.length > 0 ? companyColor(companies.find(c => c.id === companyIds[0])?.name ?? '') : 'var(--muted-foreground)' }}
                title={companyIds.length > 0 ? companyIds.map(id => companies.find(c => c.id === id)?.name).filter(Boolean).join('、') : '不限公司'}
              />
              <QuotaMultiSelect
                className="min-w-[150px] flex-1"
                options={companies.map(c => ({ value: c.id, label: c.name }))}
                selected={companyIds}
                onChange={setCompanyIds}
                placeholder="不限公司"
                title="公司"
              />
              <QuotaMultiSelect
                className="min-w-[150px] flex-1"
                options={specOptions.map(sp => { const n = specCount(sp); return { value: sp, label: sp, hint: n > 0 ? `${n}人·库内` : undefined }; })}
                selected={specialtiesSel}
                onChange={setSpecialtiesSel}
                placeholder="不限专业"
                title="专业"
              />
              <span
                className="flex h-8 min-w-[64px] items-center justify-center rounded-[9px] bg-[color-mix(in_oklch,var(--accent)_6%,transparent)] px-2 text-xs font-bold tabular-nums text-[var(--foreground)]"
                title="补抽人数固定 1 人"
              >1 人</span>
            </div>
          </div>
        )}

        {phase === 'result' && candidate && (
          <div className="rounded-[14px] px-4 py-3.5" style={{ background: 'oklch(1 0 0 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 5px oklch(0.55 0.03 258 / 0.1)' }}>
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-bold text-[var(--foreground)]">{candidate.name}</span>
                  {candidate.title && <span className="text-[11px] text-[var(--muted-foreground)]">{candidate.title}</span>}
                  <StatusBadge tone="purple">补抽候选</StatusBadge>
                </div>
                <div className="mt-1 text-[11px] leading-4 text-[var(--muted-foreground)]">
                  {[candidate.specialty, candidate.employer].filter(Boolean).join(' · ') || '—'}
                  {candidate.matchScore != null && <span className="ml-2 font-mono">匹配 {candidate.matchScore} 分</span>}
                </div>
              </div>
            </div>
            <div className="mt-2 text-[11px] leading-5 text-[var(--muted-foreground)]">
              确认后将短信通知（含 15 分钟确认链接），并发送站内信。
            </div>
          </div>
        )}

        {phase === 'status' && candidate && (
          <div className="space-y-3">
            <div className="rounded-[14px] px-4 py-3.5" style={{ background: 'oklch(1 0 0 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 5px oklch(0.55 0.03 258 / 0.1)' }}>
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold text-[var(--foreground)]">{candidate.name}</span>
                {candidateStatus === 'confirmed' && <StatusBadge tone="green">确认参加</StatusBadge>}
                {candidateStatus === 'pending' && <StatusBadge tone="blue">待回复</StatusBadge>}
                {candidateStatus === 'declined' && <StatusBadge tone="red">已婉拒</StatusBadge>}
              </div>
              <div className="mt-1 text-[11px] text-[var(--muted-foreground)]">
                {candidateStatus === 'pending' && '短信已发送——专家可点击链接自答；电话核实后也可代为确认（补抽即完成）或代为婉拒（继续补抽）'}
                {candidateStatus === 'confirmed' && '该专家已确认参加，补抽完成'}
                {candidateStatus === 'declined' && '该专家无法到场——可继续补抽下一轮'}
              </div>
            </div>
            {candidateStatus === 'pending' && (
              <label className="block">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">代回应理由（电话核实后代为确认或代为婉拒，至少 5 个字）</span>
                <input value={declineReason} onChange={e => setDeclineReason(e.target.value)} placeholder="如：电话核实本人出差无法到场" className="workbench-input mt-1.5 !h-[38px] w-full !text-[13px]" />
                <div className="mt-2 flex items-center gap-2">
                  <button onClick={() => void handleProxyMark('confirmed')} disabled={busy} className="neu-btn-xs is-success">代为确认</button>
                  <button onClick={() => void handleProxyMark('declined')} disabled={busy} className="neu-btn-xs is-danger">代为婉拒</button>
                </div>
              </label>
            )}
          </div>
        )}

        {error && (
          <div className="rounded-[12px] px-4 py-3 text-[12px] font-semibold text-[var(--danger)]" style={{ background: 'color-mix(in oklch, var(--danger) 8%, transparent)' }}>
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
