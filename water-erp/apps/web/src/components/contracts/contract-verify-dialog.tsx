"use client";

/**
 * 合同校验弹窗（spec docs/superpowers/specs/2026-12-22-contract-verify-design.md §3.2）：
 * 选合同正本 → AI 判定「签字盖章终版／甲方=自身单位／乙方=中标人」三项 → 全过则确认写入基本信息，
 * 有不过可重新校验或人工确认通过（必填理由留痕）。
 *
 * 壳与通知书弹窗（tender-write/notification-letter-dialog.tsx）同款近全屏向导壳：fixed inset-0 z-[500]＋蒙层＋
 * mx-5 my-5 瓷面面板＋头部图标井/标题/副行/步骤指示/X＋内凹浅底滚动体＋底栏渐变 34px 按钮组。
 * 由面板条件挂载（开即挂、关即卸），每次进入重新读当前轮结论；内容区的信息块走 wb-note 等既有类，不再内联样式。
 */
import { AlertTriangle, CheckCircle2, FileText, Loader2, RefreshCw, ScrollText, ShieldCheck, X, XCircle } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  confirmContractVerify,
  getContractVerify,
  manualPassContractVerify,
  verifyContract,
} from '@/lib/api/project-management';
import {
  CONTRACT_VERIFY_FIELD_LABEL,
  CONTRACT_VERIFY_REASON_MAX,
  CONTRACT_VERIFY_STATUS_LABEL,
  EMPTY_CONTRACT_VERIFY_FIELDS,
  contractAmountInputError,
  contractVerifyAllChecksPassed,
  fieldsFromProject,
  fieldsFromResult,
  type ContractVerifyFieldInput,
  type ContractVerifyRecord,
} from '@/lib/contract-verify';
import type { ProjectManagementAttachment, ProjectManagementItem } from '@/lib/types/project-management';
import { formatBytes } from '@/lib/upload/format';
import { userFacingMessage } from '@water-erp/client';
import { attachmentFileUrl } from '../projects/file-preview-pane';

const STEP_CHIP_CLASS = 'text-xs font-semibold';

/** 步骤指示（壳同款：○ 标签，当前步品牌蓝） */
function StepChip({ label, active }: { label: string; active: boolean }) {
  return (
    <span className={`${STEP_CHIP_CLASS} ${active ? 'text-[var(--accent)]' : 'text-[var(--muted-foreground)]'}`}>
      ○ {label}
    </span>
  );
}

/** 判定行右侧的通过/未通过标签（文字级元素，wb-status-pill 由 --tone 驱动） */
function CheckPill({ ok }: { ok: boolean }) {
  return (
    <span
      className="wb-status-pill shrink-0"
      style={{ '--tone': ok ? 'var(--success)' : 'var(--danger)' } as React.CSSProperties}
    >
      {ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
      {ok ? '通过' : '未通过'}
    </span>
  );
}

/** 时间显示：接口回 ISO，这里按浏览器时区；空值显示「—」 */
function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('zh-CN');
}

export function ContractVerifyDialog({
  onClose,
  project,
  attachments,
  onVerdictChange,
  onConfirmed,
}: {
  onClose: () => void;
  project: ProjectManagementItem;
  /** 当前轮「合同」步骤的附件（面板按当前轮筛好传入；校验只认本轮） */
  attachments: ProjectManagementAttachment[];
  /** 结论变化（读到既有结论、校验、确认写入、人工通过）时回传——面板镜像完成闸用 */
  onVerdictChange?: (verdict: ContractVerifyRecord | null) => void;
  /** 确认写入成功后：面板刷新项目基本信息 */
  onConfirmed?: () => void;
}) {
  const round = project.currentRound ?? 1;
  const [verdict, setVerdict] = useState<ContractVerifyRecord | null>(null);
  const [verdictLoaded, setVerdictLoaded] = useState(false);
  const [verdictLoadFailed, setVerdictLoadFailed] = useState(false);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [fields, setFields] = useState<ContractVerifyFieldInput>({ ...EMPTY_CONTRACT_VERIFY_FIELDS });
  const [confirming, setConfirming] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualReason, setManualReason] = useState('');
  const [manualPassing, setManualPassing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  /** 校验等待的取消控制器：弹窗卸载时中止重取（接口侧判定不停，结论照常落库） */
  const verifyAbortRef = useRef<AbortController | null>(null);
  /** 本次进入是否已跑过校验（进入时读结论的晚到回包据此让路） */
  const verifyRanRef = useRef(false);
  // 回传回调的实时镜像：进入时读结论的 effect 只按项目跑一次，不经依赖重跑
  const onVerdictChangeRef = useRef(onVerdictChange);
  useEffect(() => { onVerdictChangeRef.current = onVerdictChange; }, [onVerdictChange]);

  // 进入即读当前轮结论（已确认/已人工通过的再入显示既有结论）；读取失败不阻断——仍可发起校验。
  // 读回来时若已经跑过校验（用户没等读结论就点了开始），晚到的旧结论不覆盖新结论
  useEffect(() => {
    let alive = true;
    getContractVerify(project.id)
      .then((record) => {
        if (!alive || verifyRanRef.current) return;
        setVerdict(record);
        onVerdictChangeRef.current?.(record);
      })
      .catch(() => {
        if (!alive) return;
        setVerdictLoadFailed(true);
      })
      .finally(() => {
        if (alive) setVerdictLoaded(true);
      });
    return () => {
      alive = false;
      verifyAbortRef.current?.abort();
    };
  }, [project.id]);

  /** 选中项：用户点过优先；否则结论里的正本（再入回显）；否则第一件 */
  const selectedId = useMemo(() => {
    if (pickedId && attachments.some((a) => a.id === pickedId)) return pickedId;
    if (verdict?.masterAttachmentId && attachments.some((a) => a.id === verdict.masterAttachmentId)) return verdict.masterAttachmentId;
    return attachments.find((a) => a.id)?.id ?? null;
  }, [pickedId, verdict?.masterAttachmentId, attachments]);

  const allPassed = contractVerifyAllChecksPassed(verdict);
  const canConfirm = verdict?.status === 'verified-pass';
  const canManualPass = verdict?.status === 'verified-fail' || (!verdict && attachments.length === 0);
  const busy = verifying || confirming || manualPassing;
  const showManual = manualOpen;

  const openManualPass = () => { setManualOpen(true); setManualReason(''); setActionError(null); };

  /** 结论落定后回填字段：已确认写入的显示基本信息现值，其余显示模型提取值 */
  const applyVerdict = (record: ContractVerifyRecord | null) => {
    setVerdict(record);
    setFields(record?.status === 'confirmed' ? fieldsFromProject(project) : fieldsFromResult(record?.result));
    if (record?.masterAttachmentId) setPickedId(record.masterAttachmentId);
    onVerdictChangeRef.current?.(record);
  };

  const runVerify = async () => {
    if (!selectedId) { toast.error('请先选择合同正本'); return; }
    setActionError(null);
    setVerifying(true);
    verifyRanRef.current = true;
    const controller = new AbortController();
    verifyAbortRef.current = controller;
    try {
      const record = await verifyContract(project.id, selectedId, { signal: controller.signal });
      applyVerdict(record);
      if (contractVerifyAllChecksPassed(record)) {
        toast.success('合同校验通过，请核对合同信息后确认写入');
      } else {
        toast.warning('合同校验未通过：请查看未通过项，可重新校验或人工确认通过');
      }
    } catch (error) {
      setActionError(userFacingMessage(error, '合同校验失败，请稍后重试'));
    } finally {
      if (verifyAbortRef.current === controller) verifyAbortRef.current = null;
      setVerifying(false);
    }
  };

  const runConfirm = async () => {
    if (!canConfirm) return;
    const amountError = contractAmountInputError(fields.contractAmount);
    if (amountError) { setActionError(amountError); return; }
    const contractNumber = fields.contractNumber.trim();
    const paymentPerformance = fields.paymentPerformance.trim();
    const amount = fields.contractAmount.trim();
    // 签订时间：date 控件原文 YYYY-MM-DD 原样送接口（接口校验真实日历日、按北京零点落列）
    const signDate = fields.contractSignDate.trim();
    setActionError(null);
    setConfirming(true);
    try {
      const record = await confirmContractVerify(project.id, {
        ...(contractNumber ? { contractNumber } : {}),
        ...(amount ? { contractAmount: Number(amount) } : {}),
        ...(paymentPerformance ? { paymentPerformance } : {}),
        ...(signDate ? { contractSignDate: signDate } : {}),
      });
      applyVerdict(record);
      toast.success('已写入项目基本信息');
      onConfirmed?.();
      onClose();
    } catch (error) {
      setActionError(userFacingMessage(error, '确认写入失败，请稍后重试'));
    } finally {
      setConfirming(false);
    }
  };

  const runManualPass = async () => {
    const reason = manualReason.trim();
    if (!reason) { setActionError('请填写人工确认通过的理由'); return; }
    setActionError(null);
    setManualPassing(true);
    try {
      const record = await manualPassContractVerify(project.id, reason);
      applyVerdict(record);
      toast.success('已人工确认通过，理由已留痕');
      onClose();
    } catch (error) {
      setActionError(userFacingMessage(error, '人工确认通过失败，请稍后重试'));
    } finally {
      setManualPassing(false);
    }
  };

  const step = showManual ? 2 : verdict ? 1 : 0;

  const closeButton = (
    <button
      type="button"
      onClick={onClose}
      disabled={busy}
      title={busy ? '处理进行中，请稍候' : '关闭'}
      className="neu-btn-soft !p-2 disabled:cursor-not-allowed"
    >
      <X size={16} />
    </button>
  );
  /** 底栏的「关闭」（处理进行中禁用——结果落定前不让关，关了面板镜像拿不到回传） */
  const closeTextButton = (
    <button type="button" onClick={onClose} disabled={busy} className="neu-btn-soft !h-[34px] disabled:cursor-not-allowed">
      关闭
    </button>
  );

  /**
   * 底栏（34px 按钮组）。按结论状态：
   * - 人工确认通过填写态：「返回」＋「确认通过并留痕」（理由必填）
   * - 校验中：只留「关闭」（处理中禁用）与一个转圈的「校验中…」
   * - 尚无结论：「开始校验」；没有附件时另给「人工确认通过」（框架协议无单件合同的兜底）
   * - 判定通过：「重新校验」＋「确认并写入基本信息」
   * - 判定未通过：「重新校验」＋「人工确认通过」
   * - 已确认写入／已人工通过：「重新校验」（重跑覆盖结论，确认后需再确认）
   */
  const footerBar = showManual ? (
    <>
      <button type="button" onClick={() => { setManualOpen(false); setActionError(null); }} disabled={manualPassing} className="neu-btn-soft !h-[34px]">
        返回
      </button>
      <button
        type="button"
        onClick={() => void runManualPass()}
        disabled={manualPassing || !manualReason.trim()}
        title={!manualReason.trim() ? '请先填写理由' : undefined}
        className="neu-btn-primary !h-[34px] disabled:cursor-not-allowed"
      >
        {manualPassing ? <Loader2 size={14} className="animate-spin" /> : <ShieldCheck size={14} />}
        {manualPassing ? '提交中…' : '确认通过并留痕'}
      </button>
    </>
  ) : verifying ? (
    <>
      {closeTextButton}
      <button type="button" disabled className="neu-btn-primary !h-[34px]">
        <Loader2 size={14} className="animate-spin" />
        校验中…
      </button>
    </>
  ) : (
    <>
      {closeTextButton}
      {verdict && (
        <button
          type="button"
          onClick={() => void runVerify()}
          disabled={busy || !selectedId}
          title={!selectedId ? '请先选择合同正本' : '对所选正本重新判定（覆盖当前结论）'}
          className="neu-btn-soft !h-[34px] disabled:cursor-not-allowed"
        >
          <RefreshCw size={14} />
          重新校验
        </button>
      )}
      {canConfirm ? (
        <button
          type="button"
          onClick={() => void runConfirm()}
          disabled={confirming}
          className="neu-btn-primary !h-[34px] disabled:cursor-not-allowed"
        >
          {confirming ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
          {confirming ? '写入中…' : '确认并写入基本信息'}
        </button>
      ) : canManualPass ? (
        <button
          type="button"
          onClick={openManualPass}
          disabled={busy}
          title={verdict ? undefined : '没有单件合同（如框架协议）时可人工确认通过'}
          className={verdict ? 'neu-btn-primary !h-[34px] disabled:cursor-not-allowed' : 'neu-btn-soft !h-[34px]'}
        >
          <ShieldCheck size={14} />
          人工确认通过
        </button>
      ) : null}
      {!verdict && (
        <button
          type="button"
          onClick={() => void runVerify()}
          disabled={!selectedId}
          title={!selectedId ? '请先在步骤上传区上传合同文件，再选择合同正本' : undefined}
          className="neu-btn-primary !h-[34px] disabled:cursor-not-allowed"
        >
          <ScrollText size={14} />
          开始校验
        </button>
      )}
    </>
  );

  return (
    <div className="fixed inset-0 z-[500] flex flex-col">
      {/* 蒙层 */}
      <div
        className="absolute inset-0"
        style={{ background: 'oklch(0.975 0.012 258 / 0.72)', backdropFilter: 'blur(5px)' }}
        onClick={() => { if (!busy) onClose(); }}
      />
      {/* 瓷面大面板 */}
      <div
        className="relative z-10 mx-5 my-5 flex flex-1 flex-col overflow-hidden rounded-[28px]"
        style={{
          background: 'linear-gradient(170deg, oklch(1 0 0 / 0.94), oklch(0.988 0.005 258 / 0.62))',
          boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.88), 3px 4px 16px oklch(0.46 0.07 258 / 0.18), -3px -3px 10px oklch(1 0 0 / 0.94)',
        }}
      >
        {/* Header */}
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-6 py-4"
          style={{
            background: 'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.975 0.006 258 / 0.58) 60%)',
            borderBottom: '1px solid oklch(0.6 0.04 258 / 0.14)',
          }}
        >
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[11px]"
              style={{
                background: 'color-mix(in oklch, var(--accent-soft) 45%, transparent)',
                boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 4px oklch(0.55 0.03 258 / 0.1)',
              }}
            >
              <ScrollText size={17} className="text-[var(--accent)]" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-[0.92rem] font-semibold tracking-[-0.02em] text-[var(--foreground)]">合同校验</div>
              <div className="mt-0.5 truncate text-[11px] text-[var(--muted-foreground)]">
                {project.title} · 第 {round} 轮
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <StepChip label="选择正本" active={step === 0} />
            <span className="text-[var(--muted-foreground)]">→</span>
            <StepChip label="校验结果" active={step === 1} />
            <span className="text-[var(--muted-foreground)]">→</span>
            <StepChip label="确认写入" active={step === 2} />
            {closeButton}
          </div>
        </div>
        {/* Body（内凹浅底滚动区，向导同款） */}
        <div
          className="min-h-0 flex-1 overflow-y-auto px-6 py-5"
          style={{
            background: 'oklch(0.975 0.012 258 / 0.32)',
            boxShadow: 'inset 2px 3px 8px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55)',
          }}
        >
          <div className="mx-auto w-full max-w-3xl space-y-4 py-1">
            {/* ① 合同正本 */}
            <section className="wb-note px-4 py-3.5">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold tracking-[0.08em] text-[var(--accent)]">① 合同正本</span>
                <span className="text-[11px] text-[var(--muted-foreground)]">选一份已签字盖章的合同文件作为校验对象</span>
              </div>
              {attachments.length === 0 ? (
                <p className="mt-2.5 text-sm leading-6 text-[var(--foreground)]">
                  当前步骤还没有合同文件，请先在步骤上传区上传合同文件，再回到这里校验。
                </p>
              ) : (
                <div className="mt-3 space-y-2">
                  {attachments.map((file) => {
                    const active = !!file.id && file.id === selectedId;
                    const isVerdictMaster = !!file.id && file.id === verdict?.masterAttachmentId;
                    return (
                      <div
                        key={file.id ?? file.objectKey}
                        className={`flex items-center gap-3 rounded-[12px] px-3 py-2.5 transition ${
                          active
                            ? 'bg-[color-mix(in_oklch,var(--accent)_8%,transparent)]'
                            : 'bg-[color-mix(in_oklch,var(--muted-foreground)_5%,transparent)] hover:bg-[color-mix(in_oklch,var(--muted-foreground)_9%,transparent)]'
                        }`}
                      >
                        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                          <input
                            type="radio"
                            name="contract-master"
                            checked={active}
                            onChange={() => setPickedId(file.id ?? null)}
                            disabled={!file.id || busy}
                            className="shrink-0 accent-[var(--accent)]"
                          />
                          <FileText size={16} className="shrink-0 text-[var(--accent)]" />
                          <span className="min-w-0">
                            <span className={`block truncate text-sm ${active ? 'font-semibold text-[var(--foreground)]' : 'text-[var(--foreground)]'}`}>
                              {file.fileName}
                            </span>
                            <span className="mt-0.5 block text-[11px] text-[var(--muted-foreground)]">
                              {formatBytes(file.fileSize)}
                              {file.createdAt ? ` · ${formatTime(file.createdAt)}` : ''}
                              {!file.id ? ' · 记录缺 id，不能选为正本' : ''}
                              {isVerdictMaster ? ' · 当前结论对应的正本' : ''}
                            </span>
                          </span>
                        </label>
                        {file.id && (
                          <a
                            href={attachmentFileUrl(project.id, file)}
                            target="_blank"
                            rel="noreferrer"
                            className="neu-btn-xs shrink-0"
                            title="在新标签页打开文件"
                          >
                            查看
                          </a>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              {verdict && verdict.masterAttachmentName && verdict.masterAttachmentId !== selectedId && (
                <p className="mt-2 text-[11px] leading-4 text-[var(--warning)]">
                  所选文件与当前结论对应的正本（{verdict.masterAttachmentName}）不同，点「重新校验」后结论才会更新。
                </p>
              )}
            </section>

            {/* ② 校验结果 */}
            <section className="wb-note px-4 py-3.5">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold tracking-[0.08em] text-[var(--accent)]">② 校验结果</span>
                {verdict && (
                  <span
                    className="wb-status-pill"
                    style={{ '--tone': allPassed ? 'var(--success)' : verdict.status === 'manual-passed' ? 'var(--warning)' : 'var(--danger)' } as React.CSSProperties}
                  >
                    <span className="wb-status-pill-dot" />
                    {CONTRACT_VERIFY_STATUS_LABEL[verdict.status]}
                  </span>
                )}
              </div>

              {!verdictLoaded && !verifying && (
                <p className="mt-2.5 flex items-center gap-2 text-xs text-[var(--muted-foreground)]">
                  <Loader2 size={12} className="animate-spin" /> 正在读取当前轮结论…
                </p>
              )}
              {verdictLoadFailed && !verdict && (
                <p className="mt-2.5 text-xs text-[var(--muted-foreground)]">
                  暂时读不到当前轮结论，可直接发起校验；标记阶段完成以接口判定为准。
                </p>
              )}

              {verifying && (
                <div className="mt-3 flex items-start gap-2.5 rounded-[12px] bg-[color-mix(in_oklch,var(--accent)_6%,transparent)] px-4 py-3">
                  <Loader2 size={16} className="mt-0.5 shrink-0 animate-spin text-[var(--accent)]" />
                  <div className="text-sm leading-6">
                    <p className="font-semibold text-[var(--foreground)]">正在校验合同正本</p>
                    <p className="mt-0.5 text-xs leading-5 text-[var(--muted-foreground)]">
                      AI 判定是否为签字盖章终版并核对双方单位，通常需要十几秒到一分钟；扫描件需先识别文字，可能更久。请勿关闭窗口。
                    </p>
                  </div>
                </div>
              )}

              {verdict && verdict.result && (
                <div className="mt-3 space-y-2">
                  {([
                    {
                      key: 'signedSealed',
                      ok: verdict.checks?.signedSealedOk ?? verdict.result.signedSealed,
                      title: '签字盖章终版',
                      lines: verdict.result.signedSealedEvidence ? [`依据：${verdict.result.signedSealedEvidence}`] : [],
                    },
                    {
                      key: 'partyA',
                      ok: verdict.checks?.partyAOk ?? false,
                      title: '甲方＝自身单位',
                      lines: [`期望：${verdict.expected?.partyA || '（项目未登记归属公司）'}`, `实取：${verdict.result.partyA || '未识别'}`],
                    },
                    {
                      key: 'partyB',
                      ok: verdict.checks?.partyBOk ?? false,
                      title: '乙方＝中标人',
                      lines: [`期望：${verdict.expected?.partyB || '（项目未登记中标人）'}`, `实取：${verdict.result.partyB || '未识别'}`],
                    },
                  ] as const).map((row) => (
                    <div
                      key={row.key}
                      className={`rounded-[12px] px-4 py-3 ${
                        row.ok ? 'bg-[color-mix(in_oklch,var(--success)_6%,transparent)]' : 'bg-[color-mix(in_oklch,var(--danger)_6%,transparent)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-sm font-semibold text-[var(--foreground)]">{row.title}</span>
                        <CheckPill ok={row.ok} />
                      </div>
                      {row.lines.length > 0 && (
                        <p className="mt-1 text-xs leading-5 text-[var(--muted-foreground)]">
                          {row.lines.map((line, i) => (
                            <span key={i}>
                              {i > 0 && <br />}
                              {line}
                            </span>
                          ))}
                        </p>
                      )}
                    </div>
                  ))}
                  <p className="text-[11px] leading-4 text-[var(--muted-foreground)]">
                    正本：{verdict.masterAttachmentName || '—'} · 校验于 {formatTime(verdict.verifiedAt)}
                    {verdict.verifiedByName ? ` · ${verdict.verifiedByName}` : ''}
                  </p>
                </div>
              )}

              {verdict && !verdict.result && (
                <p className="mt-2.5 text-xs leading-5 text-[var(--muted-foreground)]">本结论未经模型判定（直接人工确认通过）。</p>
              )}

              {verdict?.status === 'confirmed' && (
                <div className="mt-3 flex items-start gap-2.5 rounded-[12px] bg-[color-mix(in_oklch,var(--success)_8%,transparent)] px-4 py-3">
                  <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-[var(--success)]" />
                  <p className="text-sm leading-6 text-[var(--foreground)]">
                    已于 {formatTime(verdict.confirmedAt)}
                    {verdict.confirmedByName ? ` 由 ${verdict.confirmedByName}` : ''}
                    确认写入基本信息
                    {verdict.confirmedFields && verdict.confirmedFields.length > 0
                      ? `（${verdict.confirmedFields.map((k) => CONTRACT_VERIFY_FIELD_LABEL[k as keyof typeof CONTRACT_VERIFY_FIELD_LABEL] ?? k).join('、')}）`
                      : ''}
                    。可重新校验，重新校验后需再次确认。
                  </p>
                </div>
              )}
              {verdict?.status === 'manual-passed' && (
                <div className="mt-3 flex items-start gap-2.5 rounded-[12px] bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-4 py-3">
                  <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[var(--warning)]" />
                  <div className="text-sm leading-6 text-[var(--foreground)]">
                    <p>
                      已于 {formatTime(verdict.manualPassedAt)}
                      {verdict.manualPassedByName ? ` 由 ${verdict.manualPassedByName}` : ''}
                      人工确认通过，可标记本阶段完成。
                    </p>
                    {verdict.manualPassReason && <p className="mt-0.5 text-xs leading-5 text-[var(--muted-foreground)]">理由：{verdict.manualPassReason}</p>}
                  </div>
                </div>
              )}

              {actionError && !showManual && (
                <div className="mt-3 flex items-start gap-2.5 rounded-[12px] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-4 py-3">
                  <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[var(--danger)]" />
                  <p className="text-sm leading-6 text-[var(--foreground)]">{actionError}</p>
                </div>
              )}
            </section>

            {/* ③ 合同信息（确认后写入基本信息） */}
            <section className="wb-note px-4 py-3.5">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold tracking-[0.08em] text-[var(--accent)]">③ 合同信息</span>
                <span className="text-[11px] text-[var(--muted-foreground)]">
                  {canConfirm ? '模型从正本提取，可修改；确认后写入项目基本信息' : '确认写入后到项目基本信息中修改'}
                </span>
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="text-xs font-semibold text-[var(--foreground)]">合同编号</span>
                  <input
                    className="neu-input mt-1 text-sm"
                    value={fields.contractNumber}
                    onChange={(e) => setFields((f) => ({ ...f, contractNumber: e.target.value }))}
                    disabled={!canConfirm || busy}
                    maxLength={64}
                    placeholder="未提取到，可手填"
                  />
                </label>
                <label className="block">
                  <span className="text-xs font-semibold text-[var(--foreground)]">合同金额（元）</span>
                  <input
                    className="neu-input mt-1 text-sm"
                    value={fields.contractAmount}
                    onChange={(e) => setFields((f) => ({ ...f, contractAmount: e.target.value }))}
                    disabled={!canConfirm || busy}
                    inputMode="decimal"
                    placeholder="未提取到，可手填"
                  />
                </label>
                <label className="block">
                  <span className="text-xs font-semibold text-[var(--foreground)]">签订时间</span>
                  <input
                    type="date"
                    className="neu-input mt-1 text-sm"
                    value={fields.contractSignDate}
                    onChange={(e) => setFields((f) => ({ ...f, contractSignDate: e.target.value }))}
                    disabled={!canConfirm || busy}
                  />
                  {/* 说明写在字段下方，不写在悬浮提示里——日期框没有占位文字，但只靠悬停才看得到的话触屏上看不到（文案巡检闸） */}
                  <span className="mt-1 block text-[11px] leading-4 text-[var(--muted-foreground)]">
                    合同落款处的签署日期；未提取到可手填，留空不写入
                  </span>
                </label>
              </div>
              <label className="mt-3 block">
                <span className="text-xs font-semibold text-[var(--foreground)]">支付及履约内容</span>
                <textarea
                  className="neu-input mt-1 text-sm leading-5"
                  rows={4}
                  value={fields.paymentPerformance}
                  onChange={(e) => setFields((f) => ({ ...f, paymentPerformance: e.target.value }))}
                  disabled={!canConfirm || busy}
                  maxLength={800}
                  placeholder="预付款、到货款、质保金等支付节点与履约保证、交付验收、质保条款"
                />
              </label>
            </section>

            {/* 人工确认通过（模型误判的兜底，理由必填留痕） */}
            {showManual && (
              <section className="wb-note px-4 py-3.5">
                <div className="flex items-center gap-2">
                  <ShieldCheck size={14} className="text-[var(--warning)]" />
                  <span className="text-xs font-bold tracking-[0.08em] text-[var(--warning)]">人工确认通过</span>
                </div>
                <p className="mt-2 text-xs leading-5 text-[var(--muted-foreground)]">
                  模型判定可能误判（扫描件签章不清、单位名称写法差异、框架协议无单件合同等）。人工确认通过后可标记本阶段完成，理由与操作人进审计留痕。
                </p>
                <textarea
                  className="neu-input mt-3 text-sm leading-5"
                  rows={3}
                  value={manualReason}
                  onChange={(e) => setManualReason(e.target.value)}
                  disabled={manualPassing}
                  maxLength={CONTRACT_VERIFY_REASON_MAX}
                  placeholder="请填写人工确认通过的理由（必填）"
                />
                <p className="mt-1 text-right text-[11px] text-[var(--muted-foreground)]">
                  {manualReason.trim().length}/{CONTRACT_VERIFY_REASON_MAX}
                </p>
                {actionError && (
                  <p className="mt-2 flex items-start gap-2 text-xs leading-5 text-[var(--danger)]">
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                    {actionError}
                  </p>
                )}
              </section>
            )}
          </div>
        </div>
        {/* Footer（向导同款：渐变＋上 hairline＋34px 按钮组） */}
        <div
          className="flex shrink-0 items-center justify-end gap-3 px-6 py-3.5"
          style={{
            background: 'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.975 0.006 258 / 0.58) 60%)',
            borderTop: '1px solid oklch(0.6 0.04 258 / 0.14)',
          }}
        >
          {footerBar}
        </div>
      </div>
    </div>
  );
}

export default ContractVerifyDialog;
