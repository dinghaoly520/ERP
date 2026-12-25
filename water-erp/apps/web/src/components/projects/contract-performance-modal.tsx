"use client";

/**
 * 合同履约弹窗（spec docs/superpowers/specs/2026-12-25-contract-performance-design.md §前端）：
 * 合同校验顺带拆出的履约节点提案，经办在这里核对后「确认生成」进入履约台账；生成后逐条确认完成，
 * 全部完成（异常视同已处置）才放行合同步骤的「标记本阶段完成」。
 *
 * 两态按目标合同有没有台账节点切换：
 * - 核对态（尚无节点）：提案渲染成可编辑行——类型 / 内容 / 到期日可改，可删行、加行；
 *   期限依赖前一节点完成（锚不明）的行黄条提示人工补日期；底栏「返回」「确认生成（N 条）」走批量端点。
 * - 台账态（已有节点）：节点列表 + 进度，行操作只有「已完成」（带履约证明）「标记异常」「恢复待履约」，
 *   另可手动新增节点。没有批量入口——提案只用于首次生成，重新校验不改动已生成的节点。
 *
 * 壳走 workbench Modal（A 版瓷面弹窗）。合同数据由面板按项目管理项读好传入，弹窗内每次操作后经
 * onChanged 让面板重读（单一数据源，弹窗不自取）；失败说明一律经 userFacingMessage 取中文。
 */
import { AlertTriangle, CalendarClock, Check, CheckCircle2, CircleDashed, Clock3, Loader2, Plus, RotateCcw, Upload, X } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Modal, NeuSelect } from '@/components/workbench';
import {
  addFulfillment,
  batchFulfillments,
  contractCanPerform,
  updateFulfillment,
  uploadContractPerformanceProof,
  CONTRACT_PERFORMANCE_TYPE_LABEL,
  CONTRACT_PERFORMANCE_TYPES,
  type ContractPerformanceContract,
  type ContractPerformanceItem,
  type ContractPerformanceNode,
  type ContractPerformanceType,
} from '@/lib/api/contract-performance';
import { isoToYmd, type ContractVerifyRecord } from '@/lib/contract-verify';
import type { ProjectManagementItem } from '@/lib/types/project-management';
import { userFacingMessage } from '@water-erp/client';

/** 履约证明：接口按内容识别 PDF / Word / 图片（合同文档类目），其它格式会被拒 */
const PROOF_ACCEPT = '.pdf,.doc,.docx,.jpg,.jpeg,.png';

const LABEL_CLS = 'block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]';

/** 核对表的一行（提案的可编辑形态；手动加的行没有依据） */
interface ReviewRow {
  key: string;
  type: ContractPerformanceType;
  title: string;
  /** date 控件原文 YYYY-MM-DD；空串 = 无期限 */
  dueDate: string;
  /** 原提案的锚不明（如「验收合格后 12 个月」）——日期留空时黄条提示人工补；手动加的行由人自己填，不提示 */
  anchorKnown: boolean;
  /** 原文依据片段（手动加的行为空串） */
  evidence: string;
}

function rowsFromProposals(nodes: ContractVerifyRecord['performanceNodes']): ReviewRow[] {
  return (nodes ?? []).map((n, i): ReviewRow => ({
    key: `p${i}`,
    type: CONTRACT_PERFORMANCE_TYPES.includes(n.type) ? n.type : 'milestone',
    title: n.title ?? '',
    dueDate: n.dueDate ?? '',
    anchorKnown: n.anchorKnown !== false,
    evidence: n.evidence ?? '',
  }));
}

/** 今天的日历日（YYYY-MM-DD）。到期日按 UTC 零点落库、展示也取北京日历日（isoToYmd），逾期比较两边同口径 */
function todayYmd(): string {
  return isoToYmd(new Date().toISOString());
}

/** 逾期：有到期日、早于今天的日历日、且仍待履约（YYYY-MM-DD 串比较） */
function isOverdue(dueDate: string | null | undefined, today: string): boolean {
  const ymd = isoToYmd(dueDate);
  return ymd !== '' && ymd < today;
}

/** 状态胶囊（文字级元素，--tone 驱动浅底/字色）：已完成 / 异常 / 逾期（待履约且已过期）/ 待履约 */
function NodeBadge({ node, today }: { node: ContractPerformanceNode; today: string }) {
  if (node.status === 'done') {
    return (
      <span className="wb-status-pill shrink-0" style={{ '--tone': 'var(--success)' } as React.CSSProperties}>
        <CheckCircle2 size={12} />已完成
      </span>
    );
  }
  if (node.status === 'exception') {
    return (
      <span className="wb-status-pill shrink-0" style={{ '--tone': 'var(--danger)' } as React.CSSProperties}>
        <AlertTriangle size={12} />异常
      </span>
    );
  }
  if (isOverdue(node.dueDate, today)) {
    return (
      <span className="wb-status-pill shrink-0" style={{ '--tone': 'var(--warning)' } as React.CSSProperties}>
        <Clock3 size={12} />逾期
      </span>
    );
  }
  return (
    <span className="wb-status-pill shrink-0" style={{ '--tone': 'var(--accent)' } as React.CSSProperties}>
      <CircleDashed size={12} />待履约
    </span>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return <p className="wb-alert wb-alert--warning !p-2.5 text-[11px] font-medium">{children}</p>;
}

const EMPTY_ADD_FORM = { type: 'milestone' as ContractPerformanceType, title: '', dueDate: '', note: '' };

export function ContractPerformanceModal({
  open,
  onClose,
  project,
  contract,
  verifyRecord,
  readOnly = false,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  project: ProjectManagementItem;
  /** 目标合同（面板按项目管理项取到的合同里挑出的那份，含台账节点）；项目尚无合同记录时为 null */
  contract: ContractPerformanceContract | null;
  /** 当前轮合同校验结论——履约节点提案的来源 */
  verifyRecord: ContractVerifyRecord | null;
  /** 只读（归档 / 终止 / 非创建人只读）：隐藏一切写操作，只看核对表或台账 */
  readOnly?: boolean;
  /** 弹窗内每次操作后：面板重读合同台账并刷新项目（完成闸镜像随之更新） */
  onChanged: () => Promise<void> | void;
}) {
  // 面板「开即挂、关即卸」，核对行只在挂载时按提案起底
  const [rows, setRows] = useState<ReviewRow[]>(() => rowsFromProposals(verifyRecord?.performanceNodes));
  const [today] = useState(() => todayYmd());
  /** 进行中的操作：批量生成 / 某条节点完成 / 某条标记异常 / 某条恢复 / 新增 */
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** 「已完成」填写行（节点 id + 备注 + 履约证明文件）与上传进度 */
  const [doneForm, setDoneForm] = useState<{ id: string; note: string; file: File | null } | null>(null);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  /** 「标记异常」填写行（节点 id + 原因） */
  const [exceptionForm, setExceptionForm] = useState<{ id: string; note: string } | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addForm, setAddForm] = useState<typeof EMPTY_ADD_FORM>(EMPTY_ADD_FORM);

  const nodes = useMemo(
    () => [...(contract?.fulfillments ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [contract?.fulfillments],
  );
  const generated = nodes.length > 0;
  const canPerform = contractCanPerform(contract);
  const writable = !readOnly && canPerform;
  const editable = !readOnly;
  const doneCount = nodes.filter((n) => n.status === 'done').length;
  const exceptionCount = nodes.filter((n) => n.status === 'exception').length;
  const pendingNodes = nodes.filter((n) => n.status === 'pending');
  const overdueCount = pendingNodes.filter((n) => isOverdue(n.dueDate, today)).length;
  const rowsReady = rows.length > 0 && rows.every((r) => r.title.trim().length > 0);

  const batchHint = !contract
    ? '本项目尚无合同记录，暂不能生成履约节点'
    : !canPerform
      ? '合同尚未登记签署，暂不能生成履约节点'
      : !rowsReady
        ? rows.length === 0 ? '请至少保留一条履约节点' : '请填写每个节点的内容'
        : undefined;
  const canBatch = editable && canPerform && rowsReady && busy == null;

  const updateRow = (key: string, patch: Partial<ReviewRow>) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const removeRow = (key: string) => setRows((rs) => rs.filter((r) => r.key !== key));
  const addRow = () =>
    setRows((rs) => [...rs, { key: `n${Date.now()}`, type: 'milestone', title: '', dueDate: '', anchorKnown: true, evidence: '' }]);

  const closeForm = () => { setDoneForm(null); setExceptionForm(null); setActionError(null); };

  /** 核对表「确认生成」：一次事务落成台账节点；原文依据随节点备注留痕 */
  const runBatch = async () => {
    if (!contract || !canBatch) return;
    setActionError(null);
    setBusy('batch');
    try {
      const items: ContractPerformanceItem[] = rows.map((r) => ({
        type: r.type,
        title: r.title.trim(),
        dueDate: r.dueDate || null,
        note: r.evidence ? `依据：${r.evidence}` : undefined,
      }));
      const masterAttachmentId = verifyRecord?.masterAttachmentId;
      const { created } = await batchFulfillments(
        contract.id,
        items,
        masterAttachmentId ? { masterAttachmentId } : undefined,
      );
      toast.success(`已生成 ${created} 个履约节点`);
      await onChanged();
    } catch (error) {
      setActionError(userFacingMessage(error, '生成履约节点失败，请稍后重试'));
    } finally {
      setBusy(null);
    }
  };

  /** 确认完成：接口要求带履约证明（本人上传的合同文档类目文件），完成后节点锁定 */
  const runDone = async () => {
    if (!contract || !doneForm) return;
    const node = nodes.find((n) => n.id === doneForm.id);
    if (!node) return;
    if (!doneForm.file && !node.proofAssetId) { setActionError('请选择履约证明文件'); return; }
    setActionError(null);
    setBusy(`done:${node.id}`);
    try {
      let proofAssetId = node.proofAssetId ?? undefined;
      if (doneForm.file) {
        const uploaded = await uploadContractPerformanceProof(doneForm.file, {
          onProgress: (loaded, total) => setUploadPct(total > 0 ? Math.round((loaded / total) * 100) : null),
        });
        proofAssetId = uploaded.id;
      }
      const note = doneForm.note.trim();
      await updateFulfillment(contract.id, node.id, {
        status: 'done',
        ...(note ? { note } : {}),
        ...(proofAssetId ? { proofAssetId } : {}),
      });
      toast.success('已确认完成');
      setDoneForm(null);
      await onChanged();
    } catch (error) {
      setActionError(userFacingMessage(error, '确认完成失败，请稍后重试'));
    } finally {
      setUploadPct(null);
      setBusy(null);
    }
  };

  /** 标记异常：节点拆分有误或无法履约时的处置口径——完成闸视异常为已处置；原因必填留痕 */
  const runException = async () => {
    if (!contract || !exceptionForm) return;
    const node = nodes.find((n) => n.id === exceptionForm.id);
    if (!node) return;
    const note = exceptionForm.note.trim();
    if (!note) { setActionError('请填写标记异常的原因'); return; }
    setActionError(null);
    setBusy(`exception:${node.id}`);
    try {
      await updateFulfillment(contract.id, node.id, { status: 'exception', note });
      toast.success('已标记异常');
      setExceptionForm(null);
      await onChanged();
    } catch (error) {
      setActionError(userFacingMessage(error, '标记异常失败，请稍后重试'));
    } finally {
      setBusy(null);
    }
  };

  /** 异常节点恢复为待履约（标错时用） */
  const runRestore = async (node: ContractPerformanceNode) => {
    if (!contract) return;
    setActionError(null);
    setBusy(`restore:${node.id}`);
    try {
      await updateFulfillment(contract.id, node.id, { status: 'pending' });
      toast.success('已恢复为待履约');
      await onChanged();
    } catch (error) {
      setActionError(userFacingMessage(error, '恢复失败，请稍后重试'));
    } finally {
      setBusy(null);
    }
  };

  /** 手动新增一个节点（生成后的追加通道） */
  const runAdd = async () => {
    if (!contract) return;
    const title = addForm.title.trim();
    if (!title) { setActionError('请填写节点内容'); return; }
    setActionError(null);
    setBusy('add');
    try {
      const note = addForm.note.trim();
      await addFulfillment(contract.id, {
        type: addForm.type,
        title,
        dueDate: addForm.dueDate || null,
        ...(note ? { note } : {}),
      });
      toast.success('已新增履约节点');
      setAddOpen(false);
      setAddForm(EMPTY_ADD_FORM);
      await onChanged();
    } catch (error) {
      setActionError(userFacingMessage(error, '新增失败，请稍后重试'));
    } finally {
      setBusy(null);
    }
  };

  const blockNotice = !contract
    ? <Notice>本项目尚无合同记录，暂不能生成履约节点；合同校验拆出的履约节点提案已随校验结论保存，建立合同记录后可在这里确认生成。</Notice>
    : contract.status === 'accepted' || contract.status === 'terminated'
      ? <Notice>合同已验收办结或已终止，履约节点仅供查看。</Notice>
      : !canPerform
        ? <Notice>合同尚未登记签署，暂不能生成或修改履约节点。</Notice>
        : readOnly
          ? <Notice>当前为查看模式，内容仅供查阅。</Notice>
          : null;

  const reviewBody = (
    <section className="wb-note p-3">
      <div className="overflow-x-auto">
        <table className="neu-table w-full text-sm">
          <thead>
            <tr>
              <th className="text-left" style={{ width: 130 }}>类型</th>
              <th className="text-left">内容</th>
              <th className="text-left" style={{ width: 170 }}>到期日</th>
              <th className="text-right" style={{ width: 56 }} />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <Fragment key={row.key}>
                <tr>
                  <td className="text-left align-top">
                    <NeuSelect
                      value={row.type}
                      onChange={(e) => updateRow(row.key, { type: e.target.value as ContractPerformanceType })}
                      disabled={!editable}
                      className="w-[118px]"
                      aria-label="节点类型"
                    >
                      {CONTRACT_PERFORMANCE_TYPES.map((t) => (
                        <option key={t} value={t}>{CONTRACT_PERFORMANCE_TYPE_LABEL[t]}</option>
                      ))}
                    </NeuSelect>
                  </td>
                  <td className="text-left align-top">
                    <input
                      className="workbench-input w-full"
                      value={row.title}
                      onChange={(e) => updateRow(row.key, { title: e.target.value })}
                      disabled={!editable}
                      maxLength={120}
                      placeholder="节点内容（以合同原文为基底）"
                      aria-label="节点内容"
                    />
                    {row.evidence && (
                      <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-[var(--muted-foreground)]" title={row.evidence}>
                        依据：{row.evidence}
                      </p>
                    )}
                  </td>
                  <td className="text-left align-top">
                    <input
                      type="date"
                      className="workbench-input w-[160px]"
                      value={row.dueDate}
                      onChange={(e) => updateRow(row.key, { dueDate: e.target.value })}
                      disabled={!editable}
                      aria-label="到期日"
                    />
                  </td>
                  <td className="text-right align-top">
                    {editable && (
                      <button type="button" onClick={() => removeRow(row.key)} className="neu-btn-xs is-danger" title="删除此行" aria-label="删除此行">
                        <X size={12} />
                      </button>
                    )}
                  </td>
                </tr>
                {row.anchorKnown === false && !row.dueDate && (
                  <tr>
                    <td colSpan={4} className="!pt-0 text-left">
                      <p className="wb-alert wb-alert--warning !px-3 !py-1.5 text-[11px] font-medium">该节点的期限依赖前一节点完成，请人工推算填写</p>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={4} className="py-8 text-center text-xs text-[var(--muted-foreground)]">
                  没有履约节点，可点下方「加行」手动添加
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {editable && (
        <div className="mt-2">
          <button type="button" onClick={addRow} className="neu-btn-xs">
            <Plus size={12} />加行
          </button>
        </div>
      )}
    </section>
  );

  const ledgerBody = (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
        <span className="text-[var(--muted-foreground)]">进度</span>
        <span className="font-bold tabular-nums text-[var(--foreground)]">{doneCount} / {nodes.length}</span>
        <span className="wb-status-pill" style={{ '--tone': 'var(--accent)' } as React.CSSProperties}>待履约 {pendingNodes.length}</span>
        {overdueCount > 0 && (
          <span className="wb-status-pill" style={{ '--tone': 'var(--warning)' } as React.CSSProperties}>逾期 {overdueCount}</span>
        )}
        {exceptionCount > 0 && (
          <span className="wb-status-pill" style={{ '--tone': 'var(--danger)' } as React.CSSProperties}>异常 {exceptionCount}</span>
        )}
        {doneCount === nodes.length && (
          <span className="wb-status-pill" style={{ '--tone': 'var(--success)' } as React.CSSProperties}><CheckCircle2 size={12} />全部完成</span>
        )}
      </div>
      <section className="wb-note p-3">
        <div className="overflow-x-auto">
          <table className="neu-table w-full text-sm">
            <thead>
              <tr>
                <th className="text-left" style={{ width: 110 }}>状态</th>
                <th className="text-left">节点</th>
                <th className="text-left" style={{ width: 130 }}>到期日</th>
                <th className="text-right" style={{ width: 190 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {nodes.map((node) => {
                const nodeBusy = busy != null && (busy === `done:${node.id}` || busy === `exception:${node.id}` || busy === `restore:${node.id}`);
                return (
                  <Fragment key={node.id}>
                    <tr>
                      <td className="text-left align-top"><NodeBadge node={node} today={today} /></td>
                      <td className="text-left align-top">
                        <div className="font-medium text-[var(--foreground)]">{node.title}</div>
                        <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--muted-foreground)]">
                          <span>{CONTRACT_PERFORMANCE_TYPE_LABEL[node.type] ?? '履约节点'}</span>
                          {node.note ? <span> · {node.note}</span> : null}
                          {node.status === 'done' && node.doneDate ? <span> · {isoToYmd(node.doneDate)} 确认完成</span> : null}
                        </div>
                      </td>
                      <td className="text-left align-top tabular-nums">{isoToYmd(node.dueDate) || <span className="text-[var(--muted-foreground)]">无期限</span>}</td>
                      <td className="text-right align-top">
                        {writable && node.status === 'pending' && (
                          <div className="flex flex-wrap justify-end gap-1">
                            <button type="button" onClick={() => { closeForm(); setDoneForm({ id: node.id, note: '', file: null }); }} disabled={busy != null} className="neu-btn-xs is-success">
                              <Check size={12} />已完成
                            </button>
                            <button type="button" onClick={() => { closeForm(); setExceptionForm({ id: node.id, note: '' }); }} disabled={busy != null} className="neu-btn-xs is-warning">
                              <AlertTriangle size={12} />标记异常
                            </button>
                          </div>
                        )}
                        {writable && node.status === 'exception' && (
                          <div className="flex justify-end gap-1">
                            <button type="button" onClick={() => void runRestore(node)} disabled={busy != null} className="neu-btn-xs">
                              {nodeBusy ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />}恢复待履约
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                    {doneForm?.id === node.id && (
                      <tr>
                        <td colSpan={4} className="!pt-0 text-left">
                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              className="workbench-input min-w-[200px] flex-1"
                              placeholder="备注（可不填）"
                              value={doneForm.note}
                              onChange={(e) => setDoneForm((s) => (s ? { ...s, note: e.target.value } : s))}
                              disabled={busy != null}
                              maxLength={200}
                              aria-label="完成备注"
                            />
                            {!node.proofAssetId && (
                              <label className={`neu-btn-xs cursor-pointer gap-1 ${doneForm.file ? 'is-success' : ''}`}>
                                <Upload size={12} />
                                <span className="max-w-[180px] truncate">{doneForm.file ? doneForm.file.name : '选择履约证明'}</span>
                                <input
                                  type="file"
                                  accept={PROOF_ACCEPT}
                                  className="hidden"
                                  disabled={busy != null}
                                  onChange={(e) => {
                                    const f = e.target.files?.[0];
                                    e.target.value = '';
                                    if (f) setDoneForm((s) => (s ? { ...s, file: f } : s));
                                  }}
                                />
                              </label>
                            )}
                            <button type="button" onClick={() => void runDone()} disabled={busy != null || (!doneForm.file && !node.proofAssetId)} className="neu-btn-xs is-success">
                              {nodeBusy ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />}确认完成
                            </button>
                            <button type="button" onClick={closeForm} disabled={busy != null} className="neu-btn-xs">取消</button>
                          </div>
                          <p className="mt-1.5 text-[11px] text-[var(--muted-foreground)]">
                            {node.proofAssetId
                              ? '已关联履约证明，确认后节点锁定、不可再改。'
                              : '须附履约证明（PDF / Word / 图片，可不填备注）；确认后节点锁定、不可再改。'}
                            {nodeBusy && uploadPct != null ? ` 上传中 ${uploadPct}%` : ''}
                          </p>
                        </td>
                      </tr>
                    )}
                    {exceptionForm?.id === node.id && (
                      <tr>
                        <td colSpan={4} className="!pt-0 text-left">
                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              className="workbench-input min-w-[240px] flex-1"
                              placeholder="异常原因（必填，如：节点拆分有误、合同约定已变更）"
                              value={exceptionForm.note}
                              onChange={(e) => setExceptionForm((s) => (s ? { ...s, note: e.target.value } : s))}
                              disabled={busy != null}
                              maxLength={200}
                              aria-label="异常原因"
                            />
                            <button type="button" onClick={() => void runException()} disabled={busy != null || !exceptionForm.note.trim()} className="neu-btn-xs is-warning">
                              {nodeBusy ? <Loader2 size={12} className="animate-spin" /> : <AlertTriangle size={12} />}确认标记
                            </button>
                            <button type="button" onClick={closeForm} disabled={busy != null} className="neu-btn-xs">取消</button>
                          </div>
                          <p className="mt-1.5 text-[11px] text-[var(--muted-foreground)]">异常节点不再提醒、也不卡合同步骤完成；标错可恢复为待履约。</p>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      {addOpen && writable && (
        <section className="wb-note p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[140px_1fr_170px]">
            <div>
              <label className={LABEL_CLS}>类型</label>
              <NeuSelect
                value={addForm.type}
                onChange={(e) => setAddForm((f) => ({ ...f, type: e.target.value as ContractPerformanceType }))}
                disabled={busy != null}
                className="w-full"
                aria-label="新增节点类型"
              >
                {CONTRACT_PERFORMANCE_TYPES.map((t) => (
                  <option key={t} value={t}>{CONTRACT_PERFORMANCE_TYPE_LABEL[t]}</option>
                ))}
              </NeuSelect>
            </div>
            <div>
              <label className={LABEL_CLS}>内容</label>
              <input
                className="workbench-input mt-1.5 w-full"
                value={addForm.title}
                onChange={(e) => setAddForm((f) => ({ ...f, title: e.target.value }))}
                disabled={busy != null}
                maxLength={120}
                placeholder="节点内容"
                aria-label="新增节点内容"
              />
            </div>
            <div>
              <label className={LABEL_CLS}>到期日</label>
              <input
                type="date"
                className="workbench-input mt-1.5 w-full"
                value={addForm.dueDate}
                onChange={(e) => setAddForm((f) => ({ ...f, dueDate: e.target.value }))}
                disabled={busy != null}
                aria-label="新增节点到期日"
              />
            </div>
          </div>
          <input
            className="workbench-input mt-3 w-full"
            value={addForm.note}
            onChange={(e) => setAddForm((f) => ({ ...f, note: e.target.value }))}
            disabled={busy != null}
            maxLength={200}
            placeholder="备注（可不填）"
            aria-label="新增节点备注"
          />
          <div className="mt-3 flex justify-end gap-2">
            <button type="button" onClick={() => { setAddOpen(false); setAddForm(EMPTY_ADD_FORM); setActionError(null); }} disabled={busy != null} className="neu-btn-xs">取消</button>
            <button type="button" onClick={() => void runAdd()} disabled={busy != null || !addForm.title.trim()} className="neu-btn-xs is-success">
              {busy === 'add' ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}添加节点
            </button>
          </div>
        </section>
      )}
    </>
  );

  const footer = generated ? (
    <div className="neu-btn-group">
      <button type="button" onClick={onClose} disabled={busy != null} className="neu-btn-soft">关闭</button>
      {writable && (
        <button
          type="button"
          onClick={() => { setAddOpen((v) => !v); closeForm(); }}
          disabled={busy != null}
          className="neu-btn-primary is-success"
        >
          <Plus size={14} />新增节点
        </button>
      )}
    </div>
  ) : (
    <div className="neu-btn-group">
      <button type="button" onClick={onClose} disabled={busy != null} className="neu-btn-soft">返回</button>
      {editable && (
        <button type="button" onClick={() => void runBatch()} disabled={!canBatch} title={batchHint} className="neu-btn-primary is-success">
          {busy === 'batch' ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
          {busy === 'batch' ? '生成中…' : `确认生成（${rows.length} 条）`}
        </button>
      )}
    </div>
  );

  return (
    <Modal
      open={open}
      onClose={() => { if (busy == null) onClose(); }}
      closeOnBackdrop={busy == null}
      closeOnEsc={busy == null}
      size="lg"
      icon={<CalendarClock size={14} strokeWidth={1.5} />}
      title="合同履约"
      description={generated
        ? `${project.title} · 已生成 ${nodes.length} 个履约节点，逐条确认完成；全部完成（异常视同已处置）后才能标记本阶段完成`
        : `${project.title} · 核对合同校验拆出的履约节点，确认生成后进入履约台账`}
      footer={footer}
    >
      {blockNotice}
      {generated ? ledgerBody : reviewBody}
      {actionError && <p role="alert" className="text-xs font-medium text-[var(--danger)]">{actionError}</p>}
    </Modal>
  );
}
