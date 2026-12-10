'use client';

/**
 * 供应商审批中心（2026-09-29 窗口式重设计，cgzxui/impeccable 规范）
 *
 * 浮窗形态：右上角「审批」按钮 / 供应商库「审批」按钮触发（window 事件 'open-review-center'），
 * 不占用整页路由。双 panel：
 *  - 注册审批（三级）：左列表（状态+级筛选）/ 右详情（三级进度时间线含前级同意缘由 + 操作）
 *  - 信息更新审批（办公权限）：业务标签 / 密码重置 / 资料变更 三类（复用既有面板）
 */

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { REVIEW_BADGE_REFRESH_EVENT } from '@/lib/review-badge';
import { toast } from 'sonner';
import {
  BadgeCheck, Building2, Check, FileClock, History, Loader2, Paperclip, RefreshCw, Upload, X,
  ShieldCheck, Stamp,
} from 'lucide-react';
import { Modal } from '@/components/workbench';
import {
  getSupplierList, getSupplier, approveSupplier, rejectSupplier, returnSupplier, reactivateSupplier,
  getApprovalHistory, fetchMyPendingReviewCount,
  resolveApprovalAttachments, uploadReviewAttachment,
  getCorrectionDiff,
  companyLinksApi, type CompanyLinkRow,
  type ApprovalRecord, type ApprovalAttachment, type CorrectionDiffResult,
} from '@/lib/api/supplier';
import { CorrectionDiffList } from './correction-diff-list';
import { BusinessTagReview } from './business-tag-review';
import { ApprovalHistoryModal } from './approval-history-modal';
import { FilePreviewModal, type FilePreviewTarget } from './file-preview-modal';
import { MediaThumb } from './media-thumb';
import { CompanySectionHeader, buildCompanyCounts, NO_COMPANY } from '@/components/company/company-tag';
import { SupplierPasswordResetPanel } from './password-reset-panel';
import { ChangeReviewPanel } from './change-review-panel';
import type { Supplier, SupplierListResponse } from '@/lib/types';
import { normalizeEnterpriseType } from '@/lib/utils/enterprise-type';
import type { AuthUser } from '@/lib/api/auth';
import { fetchCurrentUser } from '@/lib/api/auth';
import { userFacingMessage } from '@water-erp/client';

type SupplierWithParts = Supplier & {
  contacts?: Array<{ id: string; name: string; phone: string; position?: string | null; isPrimary?: boolean }>;
  qualifications?: Array<{ id: string; type: string; name: string; fileUrl?: string | null; validFrom?: string | null; validTo?: string | null; attachments?: Array<{ name?: string; url: string } | null> | null }>;
  /** 代审件标记（2026-11-20 admin 禁代审后仅两源）：后端展开查询时落标——
   *  admin 展开（ADMIN 级 OR 未归属孤儿件）对 LEADER/STAFF 级孤儿落标；leader 展开
   *  （LEADER 级 OR 本公司无 staff 的 STAFF 级）仅对 STAFF 级落标 */
  delegatedReview?: boolean;
};

// ── 三级审批常量（与后端 SupplierService 同口径）──
const STAGE_META: Record<string, { label: string; short: string; color: string }> = {
  STAFF: { label: '初审', short: '初审', color: 'var(--accent)' },
  LEADER: { label: '复审', short: '复审', color: 'oklch(0.58 0.12 188)' },
  ADMIN: { label: '终审', short: '终审', color: 'oklch(0.57 0.15 25)' },
};
const STATUS_TABS = [
  { key: 'PENDING', label: '在审' },
  { key: 'RETURNED', label: '退回补正' },
  { key: 'REJECTED', label: '已驳回' },
] as const;
const PAGE_SIZE = 8;

/** 企业信用材料类型（2026-12-10 注册第 5 步「企业信用」）：这五类资质行从「资质证照」拆出到独立
 *  「企业信用」节（与「法定代表人身份证」拆出归法人信息节同款）；前三类注册必传、后两类选传 */
const CREDIT_QUAL_TYPES = ['信用中国截图', '纳税证明', '社保缴纳证明', '失信及严重违法查询截图', '无重大违法承诺书'];

/* 审批中心三 panel（2026-10-16 增「加入审批」；2026-11-10 并轨退库轨：供应商自主申请加入/退出本公司的三级审批件） */
const PANEL_TABS = [
  { key: 'registration', label: '注册审批' },
  { key: 'changes', label: '信息更新审批' },
  { key: 'company-links', label: '加入/退库审批' },
] as const;
type PanelKey = (typeof PANEL_TABS)[number]['key'];

export function ReviewCenterModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [panel, setPanel] = useState<PanelKey>('registration');
  // 通知直达预选（2026-09-30）：event detail supplierId → sessionStorage → 打开时预选该供应商
  const [preselectId, setPreselectId] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const [myCount, setMyCount] = useState({ registration: 0, changes: 0, resets: 0, joins: 0 });
  // 审核历史（admin only，2026-09-30）
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    if (open) fetchCurrentUser().then(setCurrentUser).catch(() => setCurrentUser(null));
  }, [open]);
  useEffect(() => {
    if (open) {
      const id = sessionStorage.getItem('review-center-preselect');
      if (id) { setPreselectId(id); sessionStorage.removeItem('review-center-preselect'); }
      // 深链预选 panel（2026-10-16）：通知 link /supplier?tab=company-links 直达「加入/退库审批」
      const panelKey = sessionStorage.getItem('review-center-panel');
      if (panelKey && PANEL_TABS.some(p => p.key === panelKey)) {
        setPanel(panelKey as PanelKey);
        sessionStorage.removeItem('review-center-panel');
      }
    } else setPreselectId(null);
  }, [open]);
  // 关闭重开回到默认 panel（避免残留上次「信息更新审批」/某个状态筛选）
  useEffect(() => { if (!open) setPanel('registration'); }, [open]);
  const refreshBadge = useCallback(() => {
    fetchMyPendingReviewCount().then(setMyCount).catch(() => {});
  }, []);

  // 审批中心内动作完成 → 广播角标刷新（顶栏/供应商库即时更新，2026-10-22）
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => window.dispatchEvent(new Event(REVIEW_BADGE_REFRESH_EVENT)), 50);
    return () => clearTimeout(t);
  }, [myCount, open]);
  useEffect(() => { if (open) refreshBadge(); }, [open, refreshBadge]);

  const myRole = currentUser?.role;
  const canReview = myRole === 'admin' || myRole === 'leader' || myRole === 'staff';

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="供应商审批"
      description="注册审批 · 信息更新审批 · 加入/退库审批"
      size="2xl"
      className="!max-w-[min(1180px,96vw)]"
      headerExtra={myRole === 'admin' ? (
        <button type="button" onClick={() => setHistoryOpen(true)} className="neu-btn-soft !h-[30px] !px-3 !text-xs" title="查看全流程审批记录（三级通过+驳回+退回补正）">
          <History size={14} />审核历史
        </button>
      ) : undefined}
    >
      {!canReview ? (
        <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
          <div className="neu-icon-well flex h-14 w-14 items-center justify-center rounded-2xl">
            <ShieldCheck size={22} className="text-[var(--muted-foreground)]" />
          </div>
          <p className="text-sm font-bold text-[var(--foreground)]">供应商审批仅对管理权限账号开放</p>
          <p className="text-xs text-[var(--muted-foreground)]">如有需要请联系管理员</p>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {/* panel 切换 */}
          <div className="neu-segment rc-segment-inline" role="group" aria-label="审批类型"
            data-count={String(PANEL_TABS.length)} data-index={String(PANEL_TABS.findIndex(p => p.key === panel))}>
            <span className="neu-segment-thumb" aria-hidden="true" />
            {/* resets 并入「信息更新审批」角标（2026-10-15）：密码重置面板在该 tab 内，此前不计入致无被动发现 */}
            {([
              { key: 'registration' as const, label: '注册审批', icon: Stamp, count: myCount.registration },
              { key: 'changes' as const, label: '信息更新审批', icon: FileClock, count: myCount.changes + myCount.resets },
              { key: 'company-links' as const, label: '加入/退库审批', icon: Building2, count: myCount.joins },
            ]).map(p => (
              <button key={p.key} type="button" className="neu-segment-btn" aria-pressed={panel === p.key}
                onClick={() => setPanel(p.key)}>
                <p.icon size={12} className="shrink-0" />
                {p.label}
                {p.count > 0 && <span className="neu-segment-count">{p.count}</span>}
              </button>
            ))}
          </div>

          <div className="rc-panel-stage">
            {panel === 'registration' && (
              <RegistrationPanel key={String(open)} myRole={myRole} onChanged={refreshBadge} preselectId={preselectId} />
            )}
            {panel === 'changes' && <ChangesTabs />}
            {panel === 'company-links' && (
              <CompanyLinksPanel key={String(open)} myRole={myRole} onChanged={refreshBadge} />
            )}
          </div>
        </div>
      )}

      {/* 审核历史窗口（admin，全流程记录） */}
      {myRole === 'admin' && <ApprovalHistoryModal open={historyOpen} onClose={() => setHistoryOpen(false)} />}

    </Modal>
  );
}

/* ═══ 信息更新审批：三类 tab（现成面板复用）═══ */
type ChangeTabKey = 'tags' | 'resets' | 'changes';
function ChangesTabs() {
  const [tab, setTab] = useState<ChangeTabKey>('changes');
  const [counts, setCounts] = useState<Record<ChangeTabKey, number>>({ tags: 0, resets: 0, changes: 0 });
  useEffect(() => {
    import('@/lib/api/supplier').then(({ listBusinessTags, fetchSupplierPasswordResets, fetchPendingSupplierChanges }) =>
      Promise.all([
        listBusinessTags('PENDING').catch(() => []),
        fetchSupplierPasswordResets().catch(() => []),
        fetchPendingSupplierChanges().catch(() => []),
      ]).then(([tags, resets, changes]) => {
        setCounts({ tags: (tags as unknown[]).length, resets: (resets as unknown[]).length, changes: (changes as unknown[]).length });
      }));
  }, []);
  const TABS: { key: ChangeTabKey; label: string }[] = [
    { key: 'changes', label: '资料变更' },
    { key: 'tags', label: '业务标签' },
    { key: 'resets', label: '密码重置' },
  ];
  return (
    <>
      <div className="neu-segment rc-segment-inline mb-3" role="group" aria-label="信息更新审批类型"
        data-count="3" data-index={String(TABS.findIndex(t => t.key === tab))}>
        <span className="neu-segment-thumb" aria-hidden="true" />
        {TABS.map(t => (
          <button key={t.key} type="button" className="neu-segment-btn" aria-pressed={tab === t.key} onClick={() => setTab(t.key)}>
            {t.label}
            {counts[t.key] > 0 && <span className="neu-segment-count">{counts[t.key]}</span>}
          </button>
        ))}
      </div>
      <div className="rc-changes-body">
        {tab === 'changes' && <ChangeReviewPanel />}
        {tab === 'tags' && <BusinessTagReview />}
        {tab === 'resets' && <SupplierPasswordResetPanel />}
      </div>
    </>
  );
}

/* ═══ 加入/退库审批（多公司归属 2026-10-16；退库轨 2026-11-10）：供应商自主申请的三级审批件 ═══
 *  公司侧零检索面（用户裁决 2026-10-16）：仅处理收到的申请，无邀请/全库搜索入口。
 *  三级流转与注册审批同构（staff 初审→leader 复审→admin 终审）；加入终审=正式入库，
 *  退库终审=移出本公司库（驳回则供应商留在库中）。 */
function CompanyLinksPanel({ myRole, onChanged }: { myRole?: string; onChanged: () => void }) {
  const router = useRouter();
  const [items, setItems] = useState<CompanyLinkRow[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [acting, setActing] = useState<{ row: CompanyLinkRow; type: 'approve' | 'reject' } | null>(null);
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState(false);

  const load = useCallback(() => {
    // 加入（PENDING）+ 退库（LEAVE_PENDING）两队列并行拉取合并（按申请时间升序，同后端单队列口径）
    Promise.all([
      companyLinksApi.list({ status: 'PENDING' }),
      companyLinksApi.list({ status: 'LEAVE_PENDING' }),
    ])
      .then(([joins, leaves]) => {
        setItems([...joins, ...leaves].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
        setLoadFailed(false);
      })
      // 加载失败必须可见（同注册审批面板口径）：静默置空会被误读为「角标有数、实际没有申请」
      .catch(() => { setItems([]); setLoadFailed(true); toast.error('加入/退库审批列表加载失败，请刷新重试'); });
  }, []);
  useEffect(() => { load(); }, [load]);

  /** 操作可见性（后端 assertStageApprover 为准，前端只做本级预亮）：
   *  staff=初审级；leader=复审级+初审级（公司无在编 staff 时代初审，后端放行）；
   *  admin=仅终审级（2026-11-20 裁定：admin 禁代初审/代复审）。非本级点击后端 403 拦截。 */
  const canAct = (row: CompanyLinkRow): boolean => {
    const st = row.reviewStage ?? '';
    if (myRole === 'staff') return st === 'STAFF';
    if (myRole === 'leader') return st === 'LEADER' || st === 'STAFF';
    if (myRole === 'admin') return st === 'ADMIN';
    return false;
  };
  const isMyStrictStage = (row: CompanyLinkRow): boolean =>
    (row.reviewStage ?? '') === (myRole === 'admin' ? 'ADMIN' : myRole === 'leader' ? 'LEADER' : 'STAFF');

  const act = async () => {
    if (!acting) return;
    const stage = acting.row.reviewStage ?? '';
    const isLeave = acting.row.status === 'LEAVE_PENDING';
    if (acting.type === 'reject' && !reason.trim()) { toast.error('请填写驳回原因（供应商可见）'); return; }
    if (acting.type === 'approve' && stage !== 'ADMIN' && !reason.trim()) {
      toast.error(`请填写${STAGE_META[stage]?.short ?? '本级'}的同意缘由（后级审批人将据此复核）`);
      return;
    }
    setConfirming(true);
    try {
      if (acting.type === 'approve') {
        const res = await companyLinksApi.approve(acting.row.id, reason.trim() || undefined);
        toast.success(res.stage === 'DONE'
          ? (isLeave
            ? `「${acting.row.supplier.name}」退库申请三级审核全部通过，已移出 ${acting.row.company.name} 供应商库`
            : `「${acting.row.supplier.name}」三级审核全部通过，已正式加入 ${acting.row.company.name}`)
          : `「${acting.row.supplier.name}」${isLeave ? '退库' : '加入'}申请已通过${STAGE_META[stage]?.short ?? ''}，流转至${STAGE_META[res.stage]?.short ?? '下一级'}`);
      } else {
        await companyLinksApi.reject(acting.row.id, reason.trim());
        toast.success(isLeave
          ? `已驳回「${acting.row.supplier.name}」退出 ${acting.row.company.name} 的申请（该供应商仍留在库中）`
          : `已驳回「${acting.row.supplier.name}」加入 ${acting.row.company.name} 的申请`);
      }
      setActing(null); setReason('');
      load(); onChanged();
    } catch (e: unknown) {
      // 409 并发已审 / 403 非本级——服务端消息自含口径；toast 后刷新列表与角标对齐真实状态
      toast.error(userFacingMessage(e, '操作失败'));
      load(); onChanged();
    } finally {
      setConfirming(false);
    }
  };

  const pending = items ?? [];
  const actStage = acting?.row.reviewStage ?? '';

  return (
    <div className="rc-changes-body">
      <div className="neu-table-card !p-0">
        <div className="neu-table-card-header flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="flex h-7 w-7 items-center justify-center rounded-[9px] text-[var(--accent)]" style={{ background: 'color-mix(in oklch, var(--accent) 9%, transparent)' }}>
              <Building2 size={14} strokeWidth={1.9} />
            </span>
            <div className="flex items-baseline gap-2">
              <span className="text-[0.95rem] font-bold tracking-tight text-[var(--foreground)]">加入/退库审批</span>
              <span className="text-[11px] text-[var(--muted-foreground)]">供应商自主申请加入/退出本公司 · 三级审核</span>
            </div>
            {pending.length > 0 && <span className="neu-tab-count !static">{pending.length}</span>}
          </div>
        </div>

        {items === null ? (
          <div className="px-4 py-6 text-center text-xs text-[var(--muted-foreground)]">加载中…</div>
        ) : pending.length === 0 ? (
          <div className="px-4 py-5 text-center text-xs text-[var(--muted-foreground)]">
            {loadFailed ? '加入/退库审批列表加载失败，请点击右上角刷新重试' : '暂无待审的加入/退库申请 · 供应商在门户自主申请后将出现在此处'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="neu-table w-full min-w-[860px]">
              <thead>
                <tr>
                  <th>供应商</th>
                  <th>申请公司</th>
                  <th>申请说明</th>
                  <th style={{ textAlign: 'center' }}>当前级</th>
                  <th style={{ textAlign: 'center' }}>申请时间</th>
                  <th style={{ textAlign: 'center' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {pending.map(row => {
                  const st = row.reviewStage ?? '';
                  const meta = STAGE_META[st];
                  const isLeave = row.status === 'LEAVE_PENDING';
                  const actionable = canAct(row);
                  return (
                    <tr key={row.id}>
                      <td>
                        <div className="flex min-w-0 items-center gap-2">
                          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[11px] font-extrabold"
                            style={{ background: 'color-mix(in oklch, var(--accent) 10%, transparent)', color: 'var(--accent)' }}>
                            {row.supplier.name[0]}
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <button type="button" onClick={() => router.push(`/supplier/${row.supplier.id}`)}
                                className="truncate text-left text-[13px] font-bold text-[var(--foreground)] transition-colors hover:text-[var(--accent)] hover:underline"
                                title={`${row.supplier.name} · 点击查看完整档案`}>{row.supplier.name}</button>
                              {row.supplier.isTemporary && (
                                <span className="shrink-0 rounded-md border border-[#fde68a] bg-[#fffbeb] px-1.5 py-px text-[9px] font-bold text-[#b45309]" title="临时供应商（凭邀请码注册）">临时</span>
                              )}
                              {isMyStrictStage(row) && <span className="shrink-0 text-[9px] font-bold text-[var(--success)]">待我审</span>}
                            </div>
                            <div className="truncate font-mono text-[10px] tabular-nums text-[var(--muted-foreground)]" title={`编号 ${row.supplier.supplierNo}`}>{row.supplier.creditCode || '—'}</div>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="flex items-center gap-1.5">
                          <span className={isLeave
                            ? 'rounded-md px-1.5 py-px text-[9px] font-bold text-[var(--danger)]'
                            : 'rounded-md px-1.5 py-px text-[9px] font-bold text-[var(--accent)]'
                          } style={{ background: isLeave
                            ? 'color-mix(in oklch, var(--danger) 9%, transparent)'
                            : 'color-mix(in oklch, var(--accent) 9%, transparent)'
                          }}>
                            {isLeave ? '退库' : '加入'}
                          </span>
                          <span className="font-semibold text-[var(--foreground)]">{row.company.name}</span>
                        </div>
                      </td>
                      <td className="max-w-[220px] truncate text-[var(--muted-foreground)]" title={row.note ?? ''}>{row.note || '—'}</td>
                      <td style={{ textAlign: 'center' }}>
                        {meta
                          ? <span className="rc-stage-chip" style={{ '--rc-accent': meta.color } as React.CSSProperties}>{meta.short}</span>
                          : <span className="text-xs text-[var(--muted-foreground)]">—</span>}
                      </td>
                      <td style={{ textAlign: 'center' }} className="text-xs tabular-nums text-[var(--muted-foreground)]">
                        {new Date(row.createdAt).toLocaleString('zh-CN', { hour12: false })}
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <div className="flex items-center justify-center gap-1.5">
                          <button type="button" onClick={() => { setActing({ row, type: 'approve' }); setReason(''); }}
                            disabled={!actionable}
                            title={actionable ? undefined : `当前为${meta?.short ?? '—'}级，须由该级审批人操作`}
                            className="neu-btn-xs is-success">
                            <Check size={12} />通过
                          </button>
                          <button type="button" onClick={() => { setActing({ row, type: 'reject' }); setReason(''); }}
                            disabled={!actionable}
                            title={actionable ? undefined : `当前为${meta?.short ?? '—'}级，须由该级审批人操作`}
                            className="neu-btn-xs is-danger">
                            <X size={12} />驳回
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 通过 / 驳回意见弹窗（缘由口径与后端校验一致：非终审级通过必填、驳回必填） */}
      <Modal
        open={acting !== null}
        onClose={() => setActing(null)}
        title={acting?.type === 'approve'
          ? (acting.row.status === 'LEAVE_PENDING' ? '通过退库申请' : '通过加入申请')
          : (acting?.row.status === 'LEAVE_PENDING' ? '驳回退库申请' : '驳回加入申请')}
        description={acting
          ? <>{acting.row.supplier.name} 申请{acting.row.status === 'LEAVE_PENDING' ? '退出' : '加入'} <strong className="text-[var(--foreground)]">{acting.row.company.name}</strong>（当前{STAGE_META[actStage]?.label ?? '—'}）</>
          : null}
        footer={
          <>
            <button type="button" onClick={() => setActing(null)} className="neu-btn-soft">取消</button>
            <button type="button" onClick={() => void act()} disabled={confirming}
              className={`neu-btn-soft ${acting?.type === 'approve' ? 'is-success' : 'is-danger'}`}>
              {confirming ? '处理中…'
                : acting?.type === 'approve'
                  ? (actStage === 'ADMIN'
                    ? (acting.row.status === 'LEAVE_PENDING' ? '终审通过 · 完成退库' : '终审通过 · 正式入库')
                    : `通过 · 流转至${STAGE_META[actStage === 'STAFF' ? 'LEADER' : 'ADMIN']?.short ?? '下一级'}`)
                  : '确认驳回'}
            </button>
          </>
        }
      >
        {acting?.row.status === 'LEAVE_PENDING' && (
          <p className="mb-2.5 rounded-[10px] px-3 py-2.5 text-xs leading-5 text-[var(--foreground)]"
            style={{ background: acting.type === 'approve' ? 'color-mix(in oklch, var(--warning) 8%, transparent)' : 'color-mix(in oklch, var(--accent) 7%, transparent)' }}>
            {acting.type === 'approve'
              ? '退库终审通过后，该供应商将移出贵司供应商库；若其已无其他归属公司，账号将无法登录。'
              : '驳回后该供应商继续留在贵司供应商库（退库申请作废，可再次申请）。'}
          </p>
        )}
        <label className="block text-sm">
          {acting?.type === 'approve'
            ? (actStage === 'ADMIN' ? '终审意见（可选）' : `同意缘由（${STAGE_META[actStage]?.short ?? '本级'}必填 · 后级审批人将据此复核）`)
            : '驳回原因（必填，供应商在门户可见）'}
          <textarea className="neu-input mt-1.5 text-sm" rows={3} value={reason}
            onChange={e => setReason(e.target.value)}
            placeholder={acting?.type === 'approve'
              ? (actStage === 'ADMIN' ? '终审确认意见…' : acting.row.status === 'LEAVE_PENDING' ? '如：已知悉该供应商退出意向…' : '如：经营范围与本公司采购需求匹配…')
              : '如：经营范围与本公司采购需求不符…'} />
        </label>
      </Modal>
    </div>
  );
}

/** 业绩证明文件的兜底标签（2026-12-09 注册业绩大改联动）：注册端三张必传页与汇款/发票带
    kind 且文件名自带页别前缀，文件名缺失时按 kind 给名；旧数据无 kind 一律「证明材料」 */
function perfFileLabel(f: { name?: string | null; kind?: string | null }): string {
  if (f.name) return f.name;
  if (f.kind === 'payment') return '汇款凭证 / 发票';
  if (f.kind === 'contract_first') return '合同首页';
  if (f.kind === 'contract_toc') return '目录页';
  if (f.kind === 'contract_sign') return '盖章签字页';
  return '证明材料';
}

/** 资料字段：短字段单行 ellipsis；full=长文本整行换行（经营范围/简介等） */
function RCField({ k, v, full }: { k: string; v?: string | null; full?: boolean }) {
  const empty = !v || !v.trim();
  if (full) {
    return (
      <div className="rc-field col-span-full" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 2 }}>
        <dt>{k}</dt>
        <dd style={{ whiteSpace: 'normal', overflow: 'visible', textOverflow: 'clip' }}>{empty ? '—' : v}</dd>
      </div>
    );
  }
  return (
    <div className="rc-field">
      <dt>{k}</dt>
      <dd title={v ?? ''}>{empty ? '—' : v}</dd>
    </div>
  );
}

/* ═══ 注册审批（三级）· 双栏：左列表 / 右详情+操作 ═══ */
function RegistrationPanel({ myRole, onChanged, preselectId }: { myRole?: string; onChanged: () => void; preselectId?: string | null }) {
  const [statusTab, setStatusTab] = useState<'PENDING' | 'RETURNED' | 'REJECTED'>('PENDING');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<SupplierListResponse>({ total: 0, page: 1, pageSize: PAGE_SIZE, items: [] });
  const [counts, setCounts] = useState<Record<string, number>>({ PENDING: 0, RETURNED: 0, REJECTED: 0 });
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<Supplier | null>(null);
  const [history, setHistory] = useState<ApprovalRecord[] | null>(null);
  // 补正变更清单（2026-11-24）：退回时点快照 vs 当前申请比对，仅补正周期内有变化时展示
  const [correctionDiff, setCorrectionDiff] = useState<CorrectionDiffResult | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  /* eslint-disable react-hooks/set-state-in-effect -- 弹窗数据加载（选中态驱动的标准拉取模式） */
  /** 可见性规则（2026-09-30 用户裁定）：
   *  在审（PENDING）按级隔离——每级只见待自己审的（staff=初审/leader=复审/admin=终审）；
   *  退回补正（2026-11-23 修订裁定）：admin 只看终审级退回件（重提后回终审续审）、
   *  同公司 leader 全见（公司域隔离已注入）、同公司 staff 仅见自己经手的
   *  （后端按 ApprovalRecord.reviewerUserId 过滤）；已驳回 tab 对 admin 隐藏
   *  （2026-09-30 裁定保留部分）。 */
  const myStageKey = myRole === 'admin' ? 'ADMIN' : myRole === 'leader' ? 'LEADER' : myRole === 'staff' ? 'STAFF' : null;
  // 在审按级隔离；退回补正（2026-11-23 修订裁定）：admin 只看终审级退回件（重提后回终审续审，
  // 与在审「每级只看待自己的」同构）；leader/staff 维持全见（不按级）。
  const scopedStage = (status: string): string | undefined => {
    if (!myStageKey) return undefined;
    if (status === 'PENDING') return myStageKey;
    if (status === 'RETURNED' && myRole === 'admin') return 'ADMIN';
    return undefined;
  };

  const loadData = useCallback(() => {
    setLoading(true);
    getSupplierList({
      status: statusTab, page, pageSize: PAGE_SIZE, sort: 'completeness',
      ...(scopedStage(statusTab) ? { reviewStage: scopedStage(statusTab) } : {}),
    }).then(res => {
      setData(res);
      // 通知直达预选：命中则选中该供应商（仅首次，选中后清空）
      if (preselectId) {
        const hit = res.items.find(x => x.id === preselectId);
        if (hit) { setSelected(hit); }
      }
    }).catch(() => {
      // 加载失败必须可见——静默置空会被误读为「角标有数、实际没有供应商」（2026-10-15 实录）
      setData({ total: 0, page: 1, pageSize: PAGE_SIZE, items: [] });
      toast.error('审批列表加载失败，请刷新重试');
    })
      .finally(() => setLoading(false));
  }, [statusTab, page, myRole, preselectId]);

  const loadCounts = useCallback(() => {
    Promise.all([
      getSupplierList({ status: 'PENDING', page: 1, pageSize: 1, ...(scopedStage('PENDING') ? { reviewStage: scopedStage('PENDING') } : {}) }),
      getSupplierList({ status: 'RETURNED', page: 1, pageSize: 1, ...(scopedStage('RETURNED') ? { reviewStage: scopedStage('RETURNED') } : {}) }),
      myRole === 'admin' ? Promise.resolve({ total: 0 }) : getSupplierList({ status: 'REJECTED', page: 1, pageSize: 1, ...(scopedStage('REJECTED') ? { reviewStage: scopedStage('REJECTED') } : {}) }),
    ]).then(([p, r, j]) => setCounts({ PENDING: p.total, RETURNED: r.total, REJECTED: j.total })).catch(() => {});
  }, [myRole]);

  useEffect(() => { loadData(); }, [loadData]);
  useEffect(() => { loadCounts(); }, [loadCounts]);
  useEffect(() => { setPage(1); setSelected(null); }, [statusTab]);

  // 选中行 → 拉三级留痕（含附件解析）+ 完整注册资料（联系人/资质/账户/业绩，审批核对用）
  const [full, setFull] = useState<Supplier | null>(null);
  // 附件展示（2026-09-30）：recordId → 附件列表
  const [attachments, setAttachments] = useState<Record<string, ApprovalAttachment[]>>({});
  // 操作区待上传附件
  const [pendingAtts, setPendingAtts] = useState<Array<{ id: string; name: string; size: number }>>([]);
  const [attUploading, setAttUploading] = useState(false);
  const [attPcts, setAttPcts] = useState<number[]>([]); // 并发附件聚合进度（2026-11-06）
  // 文件窗口预览（2026-10-09）：查看文件/附件在弹窗内渲染，不再新开标签页
  const [filePreview, setFilePreview] = useState<FilePreviewTarget>(null);
  /* eslint-disable react-hooks/set-state-in-effect -- 弹窗选中项初始化重置，符合模态惯例 */
  useEffect(() => {
    if (!selected) { setHistory(null); setFull(null); setReason(''); setAttachments({}); setCorrectionDiff(null); return; }
    setHistory(null);
    setFull(null);
    setAttachments({});
    setCorrectionDiff(null);
    getApprovalHistory(selected.id).then(recs => {
      setHistory(recs);
      const ids = recs.flatMap(r => r.attachmentIds ?? []);
      if (ids.length) {
        resolveApprovalAttachments([...new Set(ids)]).then(list => {
          const map: Record<string, ApprovalAttachment[]> = {};
          for (const r of recs) {
            const mine = (r.attachmentIds ?? []).map(id => list.find(a => a.id === id)).filter(Boolean) as ApprovalAttachment[];
            if (mine.length) map[r.id] = mine;
          }
          setAttachments(map);
        }).catch(() => {});
      }
    }).catch(() => setHistory([]));
    getSupplier(selected.id).then(setFull).catch(() => setFull(null));
    getCorrectionDiff(selected.id).then(setCorrectionDiff).catch(() => setCorrectionDiff(null));
  }, [selected]);
  /* eslint-enable react-hooks/set-state-in-effect */

  /** 严格本级判定（2026-09-30 用户裁定）：「待我审」标记与操作区只对我本人的级亮起——
   *  admin=终审(ADMIN)、leader=复审(LEADER)、staff=初审(STAFF)。
   *  例外一（2026-11-20 admin 禁代审后仅剩孤儿）：admin 对未归属孤儿件（delegatedReview 标记）
   *  亮起——无公司可路由的平台兜底件；例外二（2026-10-09，代审保留）：leader 对本公司
   *  STAFF 代审件亮起（公司无在编 staff 时 leader 代初审）。均依据后端 delegatedReview
   *  标记（列表/角标已同口径展开），对齐「能审就可见」。 */
  const isMyStage = (s: Supplier): boolean => {
    const st = (s.reviewStage ?? 'STAFF') as string;
    if (myRole === 'admin') return st === 'ADMIN' || !!(s as SupplierWithParts).delegatedReview;
    if (myRole === 'leader') return st === 'LEADER' || (st === 'STAFF' && !!(s as SupplierWithParts).delegatedReview);
    if (myRole === 'staff') return st === 'STAFF';
    return false;
  };
  // 补正中（RETURNED）只读（2026-11-23 裁定）：操作区叠加 PENDING 条件——重提后回被退回级可续审
  const canActOnStage = (s: Supplier) => isMyStage(s) && s.status === 'PENDING';

  const act = async (type: 'approve' | 'reject' | 'return' | 'reactivate') => {
    if (!selected) return;
    const st = (selected.reviewStage ?? 'STAFF') as string;
    if (type === 'reject' || type === 'return') {
      if (!reason.trim()) { toast.error('请填写处理理由'); return; }
    } else if (type === 'approve' && st !== 'ADMIN' && !reason.trim()) {
      toast.error('请填写同意缘由（后级审批人将据此复核）');
      return;
    }
    setBusy(true);
    try {
      const attIds = pendingAtts.map(a => a.id); // 意见附件（2026-09-30）
      if (type === 'approve') {
        const res = await approveSupplier(selected.id, reason.trim() || undefined, attIds);
        toast.success(res.stage === 'DONE' ? `「${selected.name}」三级审核全部通过，已正式入库` : `「${selected.name}」已通过${STAGE_META[st]?.short ?? ''}，流转至${STAGE_META[res.stage ?? '']?.short ?? '下一级'}`);
      } else if (type === 'reject') {
        await rejectSupplier(selected.id, reason.trim(), attIds);
        toast.success(`已驳回「${selected.name}」（${STAGE_META[st]?.short ?? ''}环节）`);
      } else if (type === 'return') {
        await returnSupplier(selected.id, reason.trim(), attIds);
        toast.success(`已退回「${selected.name}」补正（补正后回到${STAGE_META[st]?.short ?? ''}环节）`);
      } else {
        await reactivateSupplier(selected.id);
        toast.success(`「${selected.name}」已复活，重新进入三级审核`);
      }
      setSelected(null); setReason(''); setPendingAtts([]);
      loadData(); loadCounts(); onChanged();
    } catch (e: unknown) {
      toast.error(userFacingMessage(e, '操作失败'));
    } finally {
      setBusy(false);
    }
  };

  /* eslint-enable react-hooks/set-state-in-effect */
  const totalPages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const selStage = (selected?.reviewStage ?? 'STAFF') as string;

  return (
    <div className="rc-split">
      {/* ── 左栏：筛选 + 列表 ── */}
      <div className="rc-split-list">
        {(() => {
        // admin 状态 tab（2026-11-23 修订裁定）：在审 + 退回补正（只看终审级退回件，只读）；
        // 已驳回 tab 仍隐藏（2026-09-30 裁定其余部分不变）
        const visibleTabs = myRole === 'admin' ? STATUS_TABS.filter(t => t.key === 'PENDING' || t.key === 'RETURNED') : STATUS_TABS;
        return (
        <div className="neu-segment rc-segment-inline !text-xs" role="group" aria-label="按状态筛选申请"
          style={{ '--segs': visibleTabs.length } as React.CSSProperties}
          data-index={String(visibleTabs.findIndex(t => t.key === statusTab))}>
          <span className="neu-segment-thumb" aria-hidden="true" />
          {visibleTabs.map(t => (
            <button key={t.key} type="button" className="neu-segment-btn" aria-pressed={statusTab === t.key}
              onClick={() => setStatusTab(t.key)}>
              {t.label}
              {counts[t.key] > 0 && <span className="neu-segment-count">{counts[t.key]}</span>}
            </button>
          ))}
        </div>
        );
        })()}
        <div className="mt-1 flex min-h-0 flex-1 flex-col overflow-y-auto">
          {loading ? (
            [0, 1, 2].map(i => (
              <div key={i} className="rc-skel-row">
                <div className="rc-skel h-8 w-8 rounded-lg" />
                <div className="flex-1"><div className="rc-skel h-3 w-3/5" /><div className="rc-skel mt-1.5 h-2 w-2/5" /></div>
                <div className="rc-skel h-4 w-10 rounded-full" />
              </div>
            ))
          ) : data.items.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-10 text-xs text-[var(--muted-foreground)]">
              <Building2 size={18} className="opacity-60" />
              暂无{statusTab === 'PENDING' ? '在审' : statusTab === 'RETURNED' ? '退回补正' : '已驳回'}申请
            </div>
          ) : (() => {
            // admin 按公司分组（供应商管理/专家管理同款，CompanySectionHeader）；其余角色平铺
            const groups = myRole === 'admin'
              ? buildCompanyCounts(data.items.map(x => ({ company: x.companyName })))
              : null;
            const renderRow = (s: Supplier) => {
              const st = (statusTab === 'REJECTED' ? s.reviewStage : (s.reviewStage ?? 'STAFF')) as string | null;
              const meta = st ? STAGE_META[st] : null;
              const isSel = selected?.id === s.id;
              const mine = statusTab !== 'REJECTED' && canActOnStage(s);
              return (
                <button key={s.id} type="button" onClick={() => setSelected(s)}
                  className={['rc-list-row', isSel ? 'is-selected' : ''].join(' ')}
                  data-mine={mine ? 'true' : 'false'}>
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-extrabold"
                    style={{ background: 'color-mix(in oklch, var(--accent) 10%, transparent)', color: 'var(--accent)' }}>
                    {s.name[0]}
                  </div>
                  <div className="min-w-0 flex-1 text-left">
                    <div className="truncate text-[13px] font-bold text-[var(--foreground)]" title={s.name}>{s.name}</div>
                    <div className="truncate font-mono text-[10px] tabular-nums text-[var(--muted-foreground)]">{s.creditCode || '—'}</div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    {meta && (
                      <span className="rc-stage-chip" style={{ '--rc-accent': meta.color } as React.CSSProperties}
                        title={(s as SupplierWithParts).delegatedReview
                          ? (st === 'STAFF'
                            ? (myRole === 'leader' ? '这家供应商归属的公司没有采购经办人，由您（同公司的领导）代为初审' : '这家供应商没有归属公司，由平台管理员代为审批')
                            : '这家供应商没有归属公司，由平台管理员代为审批')
                          : undefined}>
                        {(s as SupplierWithParts).delegatedReview ? (st === 'STAFF' ? '初审·代审' : '复审·代审') : meta.short}
                      </span>
                    )}
                    {mine && <span className="text-[9px] font-bold text-[var(--success)]">待我审</span>}
                  </div>
                </button>
              );
            };
            if (groups) {
              return (
                <div className="flex flex-col gap-2">
                  {groups.map(g => {
                    const rows = data.items.filter(x => ((x.companyName ?? '').trim() || NO_COMPANY) === g.name);
                    return (
                      <div key={g.name}>
                        <CompanySectionHeader name={g.name} count={g.count} />
                        <div className="mt-1.5 flex flex-col">{rows.map(renderRow)}</div>
                      </div>
                    );
                  })}
                </div>
              );
            }
            return data.items.map(renderRow);
          })()}
        </div>
        {totalPages > 1 && (
          <div className="mt-2 flex items-center justify-between text-[11px] text-[var(--muted-foreground)]">
            <span className="tabular-nums">{page} / {totalPages} · 共 {data.total} 条</span>
            <span className="flex gap-1.5">
              <button type="button" className="neu-btn-xs" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>上一页</button>
              <button type="button" className="neu-btn-xs" disabled={page >= totalPages} onClick={() => setPage(p => p + 1)}>下一页</button>
            </span>
          </div>
        )}
      </div>

      {/* ── 右栏：单一详情卡（hairline 分段：摘要头 → 三级进度 → 注册资料 → 固定操作区）── */}
      <div className="rc-split-detail">
        {!selected ? (
          <div className="rc-detail-card flex-1 items-center justify-center">
            <div className="flex flex-col items-center justify-center gap-3 py-20 text-center flex-1">
              <div className="neu-icon-well flex h-14 w-14 items-center justify-center rounded-2xl"><Stamp size={22} className="text-[var(--muted-foreground)]" /></div>
              <p className="text-sm font-bold text-[var(--foreground)]">选择左侧申请查看资料并审核</p>
            </div>
          </div>
        ) : (
          <div className="rc-detail-card">
            {/* 卡头：摘要 */}
            <div className="rc-detail-head">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-sm font-extrabold"
                style={{ background: 'color-mix(in oklch, var(--accent) 10%, transparent)', color: 'var(--accent)' }}>
                {selected.name[0]}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-black text-[var(--foreground)]" title={selected.name}>{selected.name}</div>
                <div className="truncate font-mono text-[10px] tabular-nums text-[var(--muted-foreground)]">{selected.creditCode || '—'}</div>
              </div>
              {statusTab !== 'REJECTED' && STAGE_META[selStage] && (
                <span className="rc-stage-chip" style={{ '--rc-accent': STAGE_META[selStage].color } as React.CSSProperties}>
                  <BadgeCheck size={10} />{STAGE_META[selStage].short}
                </span>
              )}
            </div>

            <div className="rc-detail-body">
              {/* 分段一：三级审核进度（stepper） */}
              <div className="rc-section">
                <div className="rc-section-label">审核进度</div>
                {history === null ? (
                  <div className="flex flex-col gap-2">
                    <div className="rc-skel h-3 w-1/2" /><div className="rc-skel h-3 w-2/5" />
                  </div>
                ) : (
                  <div className="rc-stepper">
                    {(['STAFF', 'LEADER', 'ADMIN'] as const).map(st => {
                      const rec = history.find(h => h.stage === st && h.action === 'APPROVED');
                      const done = !!rec;
                      const current = selStage === st && selected.status !== 'REJECTED';
                      const meta = STAGE_META[st];
                      const rejectedHere = selected.status === 'REJECTED' && !done && st === selStage;
                      return (
                        <div key={st} className={['rc-step', done ? 'rc-step--done' : '', current ? 'rc-step--current' : ''].join(' ').trim()}
                          style={current ? ({ '--rc-accent': meta.color } as React.CSSProperties) : undefined}>
                          <span className="rc-step-dot">{done ? '✓' : current ? '•' : rejectedHere ? '×' : '○'}</span>
                          <div className="min-w-0 pb-1 leading-4">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-[11px] font-bold text-[var(--foreground)]">{meta.label}</span>
                              {rec && rec.stage === 'LEADER' && rec.reviewer?.role === 'admin' && (
                                <span className="rounded-full bg-[color-mix(in_oklch,var(--accent)_14%,transparent)] px-1.5 py-px text-[9px] font-bold text-[var(--accent)]" title="归属公司无在编 leader，平台 admin 代复审">代复审</span>
                              )}
                              {rec && rec.stage === 'STAFF' && (rec.reviewer?.role === 'leader' || rec.reviewer?.role === 'admin') && (
                                <span className="rounded-full bg-[color-mix(in_oklch,var(--accent)_14%,transparent)] px-1.5 py-px text-[9px] font-bold text-[var(--accent)]"
                                  title={rec.reviewer?.role === 'leader' ? '归属公司无在编 staff，同公司 leader 代初审' : '归属公司无在编办公账号，平台 admin 代初审'}>代初审</span>
                              )}
                              {current && <span className="rc-cur-badge">当前级</span>}
                              {rejectedHere && <span className="text-[9px] font-bold text-[var(--danger)]">在此级被驳回</span>}
                            </div>
                            {rec && (
                              <div className="mt-0.5 text-[10px] text-[var(--muted-foreground)]">
                                <span className="tabular-nums">{rec.reviewer?.displayName}</span>
                                <span className="tabular-nums"> · {new Date(rec.createdAt).toLocaleString('zh-CN', { hour12: false })}</span>
                                {rec.reason && <span className="text-[var(--foreground)]"> — {rec.reason}</span>}
                              </div>
                            )}
                            {rec && (attachments[rec.id] ?? []).length > 0 && (
                              <div className="mt-1 flex flex-wrap gap-1.5">
                                {attachments[rec.id].map(att => (
                                  <button key={att.id} type="button"
                                    onClick={() => setFilePreview({ src: `/api/upload/files/${att.id}`, name: att.name })}
                                    className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-bold text-[var(--accent)] hover:underline"
                                    style={{ background: 'oklch(1 0 0 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 1px 2px oklch(0.55 0.03 258 / 0.07)' }}
                                    title={`${att.name} · ${(att.size / 1024).toFixed(0)}KB · 窗口预览附件内容`}>
                                    <Paperclip size={10} />{att.name}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 分段一·补：本次补正变更（2026-11-24）——退回时点申请 vs 当前申请比对，
                  仅补正周期内且有变化时显示 */}
              {correctionDiff?.hasRound && (correctionDiff.sections ?? []).some((sec) => sec.items.length > 0) && (
                <div className="rc-section">
                  <div className="rc-section-label">本次补正变更</div>
                  <CorrectionDiffList diff={correctionDiff} />
                </div>
              )}

              {/* 分段二～N：注册申请资料——按注册向导分节（2026-11-20 用户裁定：审批展示与
                  注册填报同构——企业信息→法人信息→公司联系方式→业务标签→联系人→银行账户→
                  资质证照→企业信用（2026-12-10 新增）→主体业绩；材料图片直接平铺，点击放大/旋转，
                  不再收进「查看文件」按钮） */}
              {full === null ? (
                <div className="rc-section"><div className="rc-section-label">企业信息</div>
                  <div className="flex flex-col gap-2"><div className="rc-skel h-3 w-2/3" /><div className="rc-skel h-3 w-1/2" /><div className="rc-skel h-3 w-3/5" /></div>
                </div>
              ) : (() => {
                const w = full as SupplierWithParts;
                const fmtDate = (d?: string | null) => (d ? new Date(d).toLocaleDateString('zh-CN') : null);
                // 身份证行拆出归「法人信息」节（注册时在法人信息区上传），企业信用材料拆出归
                // 「企业信用」节（2026-12-10 注册第 5 步），其余资质按原序留在「资质证照」
                const quals = w.qualifications ?? [];
                const legalIdQual = quals.find(q => q.type === '法定代表人身份证');
                const creditQuals = quals.filter(q => CREDIT_QUAL_TYPES.includes(q.type));
                const otherQuals = quals.filter(q => q !== legalIdQual && !CREDIT_QUAL_TYPES.includes(q.type));
                const legalIdBack = (legalIdQual?.attachments ?? []).find(a => a?.url);
                const contacts = w.contacts ?? [];
                const banks = w.bankAccounts ?? [];
                const perfs = w.performances ?? [];
                const tags = w.tags ?? [];
                return (<>
                  {/* 企业信息（对应注册「企业与业务 · 企业信息」） */}
                  <div className="rc-section">
                    <div className="rc-section-label">企业信息</div>
                    <dl className="rc-field-grid">
                      <RCField k="国别 / 行政区域" v={[w.country, w.region].filter(Boolean).join(' · ')} />
                      <RCField k="公司体制类型" v={normalizeEnterpriseType(w.enterpriseType || '')} />
                      <RCField k="所属的国民经济行业" v={w.industry} />
                      <RCField k="注册资金（万元）" v={w.registeredCapital} />
                      <RCField k="成立日期" v={fmtDate(w.establishedDate)} />
                      <RCField k="归属公司" v={w.companyName} />
                      <RCField k="注册地址" v={w.registeredAddress} full />
                      <RCField k="详细地址" v={w.detailedAddress} full />
                      <RCField k="主要经营业务范围" v={w.businessScope} full />
                      <RCField k="企业简介" v={w.companyProfile} full />
                    </dl>
                    {w.logoUrl && (
                      <div className="mt-2.5">
                        <div className="mb-1 text-[10px] font-bold text-[var(--muted-foreground)]">公司标志</div>
                        <MediaThumb url={w.logoUrl} name="公司标志" caption="公司标志" />
                      </div>
                    )}
                  </div>

                  {/* 法人信息（对应注册「法人信息」：身份证正反面平铺展示） */}
                  <div className="rc-section">
                    <div className="rc-section-label">法人信息</div>
                    <dl className="rc-field-grid">
                      <RCField k="法人姓名" v={w.legalPerson} />
                      <RCField k="身份证号" v={w.legalPersonIdCard} />
                      <RCField k="联系电话" v={w.legalPersonPhone} />
                    </dl>
                    <div className="mt-2.5">
                      <div className="mb-1 text-[10px] font-bold text-[var(--muted-foreground)]">法定代表人身份证（正反面）</div>
                      <div className="flex flex-wrap gap-2.5">
                        {legalIdQual?.fileUrl
                          && <MediaThumb url={legalIdQual.fileUrl} name={legalIdQual.name} caption="正面 · 人像面" />}
                        {legalIdBack
                          && <MediaThumb url={legalIdBack.url} name={legalIdBack.name} caption="反面 · 国徽面" />}
                        {!legalIdQual?.fileUrl && !legalIdBack
                          && <span className="text-[10px] text-[var(--muted-foreground)]">未提交身份证扫描件</span>}
                      </div>
                    </div>
                  </div>

                  {/* 公司联系方式 */}
                  <div className="rc-section">
                    <div className="rc-section-label">公司联系方式</div>
                    <dl className="rc-field-grid">
                      <RCField k="公司邮箱" v={w.companyEmail} />
                      <RCField k="公司官网地址" v={w.companyWebsite} />
                    </dl>
                  </div>

                  {/* 业务标签 */}
                  <div className="rc-section">
                    <div className="rc-section-label">业务标签</div>
                    {tags.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">{tags.map((t, i) => <span key={`${t}-${i}`} className="biz-tag">{t}</span>)}</div>
                    ) : <span className="text-[10px] text-[var(--muted-foreground)]">未选择业务标签</span>}
                  </div>

                  {/* 联系人（注册第 3 部分全字段） */}
                  <div className="rc-section">
                    <div className="rc-section-label">联系人</div>
                    {contacts.length > 0 ? (
                      <div className="overflow-x-auto">
                        <table className="neu-table w-full min-w-[560px]">
                          <thead><tr><th>姓名</th><th>性别</th><th>联系电话</th><th>身份证号</th><th>邮箱</th><th>部门职务</th><th>类型</th></tr></thead>
                          <tbody>
                            {contacts.map(c => (
                              <tr key={c.id}>
                                <td className="font-semibold text-[var(--foreground)]">{c.name}</td>
                                <td>{c.gender || '—'}</td>
                                <td className="font-mono tabular-nums">{c.phone}</td>
                                <td className="font-mono tabular-nums">{c.idCard || '—'}</td>
                                <td>{c.email || '—'}</td>
                                <td>{c.position || '—'}</td>
                                <td>{c.isPrimary ? <span className="font-bold text-[var(--accent)]">主要联系人</span> : '普通联系人'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : <span className="text-[10px] text-[var(--muted-foreground)]">未登记联系人</span>}
                  </div>

                  {/* 银行账户（注册第 4 部分） */}
                  <div className="rc-section">
                    <div className="rc-section-label">银行账户</div>
                    {banks.length > 0 ? (
                      <div className="overflow-x-auto">
                        <table className="neu-table w-full min-w-[520px]">
                          <thead><tr><th>户名</th><th>开户银行</th><th>开户支行</th><th>银行账号</th><th>默认账户</th></tr></thead>
                          <tbody>
                            {banks.map(b => (
                              <tr key={b.id}>
                                <td className="font-semibold text-[var(--foreground)]">{b.accountName}</td>
                                <td>{b.bankName}</td>
                                <td>{b.bankBranch || '—'}</td>
                                <td className="font-mono tabular-nums">{b.accountNo}</td>
                                <td>{b.isDefault ? <span className="font-bold text-[var(--success)]">默认</span> : '—'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : <span className="text-[10px] text-[var(--muted-foreground)]">未登记银行账户（注册时选填）</span>}
                  </div>

                  {/* 资质证照（注册第 4 部分：材料原件平铺） */}
                  <div className="rc-section">
                    <div className="rc-section-label">资质证照</div>
                    {otherQuals.length > 0 ? (
                      <div className="flex flex-col gap-2">
                        {otherQuals.map(q => (
                          <div key={q.id} className="rounded-xl p-2.5" style={{ background: 'oklch(0.965 0.012 258 / 0.55)' }}>
                            <div className="flex flex-wrap items-center gap-1.5 text-[10px] leading-4">
                              <span className="rc-stage-chip" style={{ '--rc-accent': 'var(--accent)' } as React.CSSProperties}>{q.type}</span>
                              <span className="font-semibold text-[var(--foreground)]">{q.name}</span>
                              {(q.validFrom || q.validTo) && (
                                <span className="font-mono tabular-nums text-[var(--muted-foreground)]">
                                  {q.validFrom ? new Date(q.validFrom).toLocaleDateString('zh-CN') : ''} ~ {q.validTo ? new Date(q.validTo).toLocaleDateString('zh-CN') : '长期'}
                                </span>
                              )}
                            </div>
                            {(q.fileUrl || (q.attachments ?? []).some(a => a?.url)) && (
                              <div className="mt-2 flex flex-wrap gap-2.5">
                                {q.fileUrl && <MediaThumb url={q.fileUrl} name={q.name} caption="证照原件" />}
                                {(q.attachments ?? []).filter(a => a?.url).map((a, ai) => (
                                  <MediaThumb key={`${q.id}-att-${ai}`} url={a.url} name={a.name || `附加材料${ai + 1}`} />
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : <span className="text-[10px] text-[var(--muted-foreground)]">未提交其他资质证照</span>}
                  </div>

                  {/* 企业信用（注册第 5 步，2026-12-10 新增：信用/纳税/社保材料与参保人数独立成节，结构同「资质证照」） */}
                  <div className="rc-section">
                    <div className="rc-section-label">企业信用
                      <span className="ml-1.5 font-normal normal-case tracking-normal">信用中国截图、纳税证明、社保缴纳证明为注册必传项</span>
                    </div>
                    {/* 社保参保人数随材料出在本节：注册填报时它就在企业信用这一步（审批展示与填报同构） */}
                    <dl className="rc-field-grid">
                      <RCField k="社保参保人数" v={w.socialInsuranceHeadcount != null ? String(w.socialInsuranceHeadcount) : undefined} />
                    </dl>
                    {creditQuals.length > 0 ? (
                      <div className="flex flex-col gap-2">
                        {creditQuals.map(q => (
                          <div key={q.id} className="rounded-xl p-2.5" style={{ background: 'oklch(0.965 0.012 258 / 0.55)' }}>
                            <div className="flex flex-wrap items-center gap-1.5 text-[10px] leading-4">
                              <span className="rc-stage-chip" style={{ '--rc-accent': 'var(--accent)' } as React.CSSProperties}>{q.type}</span>
                              <span className="font-semibold text-[var(--foreground)]">{q.name}</span>
                            </div>
                            {(q.fileUrl || (q.attachments ?? []).some(a => a?.url)) && (
                              <div className="mt-2 flex flex-wrap gap-2.5">
                                {q.fileUrl && <MediaThumb url={q.fileUrl} name={q.name} caption="材料原件" />}
                                {(q.attachments ?? []).filter(a => a?.url).map((a, ai) => (
                                  <MediaThumb key={`${q.id}-att-${ai}`} url={a.url} name={a.name || `附加材料${ai + 1}`} />
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : <span className="text-[10px] text-[var(--muted-foreground)]">未提交企业信用材料</span>}
                  </div>

                  {/* 主体业绩（注册第 4 部分：证明材料平铺） */}
                  <div className="rc-section">
                    <div className="rc-section-label">主体业绩</div>
                    {perfs.length > 0 ? (
                      <div className="flex flex-col gap-2">
                        {perfs.map(p => (
                          <div key={p.id} className="rounded-xl p-2.5" style={{ background: 'oklch(0.965 0.012 258 / 0.55)' }}>
                            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[10px] leading-4">
                              <span className="font-bold text-[var(--foreground)]">{p.projectName}</span>
                              {p.clientName && <span className="text-[var(--muted-foreground)]">业主：{p.clientName}</span>}
                              {p.contractAmount && <span className="tabular-nums text-[var(--muted-foreground)]">合同金额 {p.contractAmount}</span>}
                              {p.signDate && <span className="font-mono tabular-nums text-[var(--muted-foreground)]">{new Date(p.signDate).toLocaleDateString('zh-CN')} 签订</span>}
                            </div>
                            {p.description && <p className="mt-0.5 text-[10px] leading-4 text-[var(--muted-foreground)]">{p.description}</p>}
                            {(p.proofFiles ?? []).filter(f => f?.url).length > 0 && (
                              <div className="mt-2 flex flex-wrap gap-2.5">
                                {(p.proofFiles ?? []).filter(f => f?.url).map((f, fi) => (
                                  <MediaThumb key={`${p.id}-proof-${fi}`} url={f.url} name={perfFileLabel(f)} caption={perfFileLabel(f)} />
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : <span className="text-[10px] text-[var(--muted-foreground)]">未登记主体业绩</span>}
                  </div>
                </>);
              })()}
            </div>

            {/* 固定操作区（卡内底部） */}
            {statusTab === 'REJECTED' ? (
              <div className="rc-detail-foot flex items-center justify-between">
                <span className="text-[10px] text-[var(--muted-foreground)]">被拒申请仅管理员可复活</span>
                {myRole === 'admin' && (
                  <button type="button" className="neu-btn-soft !h-[32px] !text-xs" disabled={busy} onClick={() => void act('reactivate')}>
                    {busy ? <Loader2 size={13} className="animate-spin" /> : null}复活重审（重走三级）
                  </button>
                )}
              </div>
            ) : canActOnStage(selected) ? (
              <div className="rc-detail-foot flex flex-col gap-2">
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-bold text-[var(--foreground)]">
                    {selStage === 'ADMIN' ? '终审意见（可选）' : `同意缘由（${STAGE_META[selStage]?.short ?? ''}必填 · 后级据此复核）`}
                  </span>
                  <textarea value={reason} onChange={e => setReason(e.target.value)} rows={2}
                    className="neu-input !text-[13px]" placeholder={selStage === 'ADMIN' ? '终审确认意见…' : '如：证照齐全、经营范围与采购需求匹配…'} />
                </label>
                <div className="flex flex-wrap items-center gap-1.5">
                  <label className="neu-btn-xs cursor-pointer" title="随本次审核意见上传佐证附件">
                    {attUploading ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
                    {attUploading
                      ? attPcts.length > 0
                        ? `上传附件 ${Math.round(attPcts.reduce((s, p) => s + p, 0) / attPcts.length)}%`
                        : '上传附件'
                      : '上传附件'}
                    <input type="file" multiple hidden onChange={e => {
                      const files = Array.from(e.target.files ?? []);
                      e.target.value = '';
                      if (!files.length) return;
                      // 加固：单文件 ≤20MB、总数 ≤10（超限拦截，不浪费上传带宽）
                      const oversize = files.filter(f => f.size > 20 * 1024 * 1024);
                      if (oversize.length) { toast.error(`文件超过 20MB：${oversize.map(f => f.name).join('、')}`); return; }
                      if (pendingAtts.length + files.length > 10) { toast.error('单个审核意见最多 10 个附件'); return; }
                      setAttUploading(true);
                      // 并发上传的聚合进度（2026-11-06 残留补齐）：逐文件百分比取均值进按钮
                      setAttPcts(new Array(files.length).fill(0));
                      Promise.all(files.map((f, i) => uploadReviewAttachment(f, {
                        onProgress: (l, t) => setAttPcts(prev => {
                          if (i >= prev.length) return prev;
                          const n = [...prev];
                          n[i] = t > 0 ? Math.round((l / t) * 100) : 0;
                          return n;
                        }),
                      }).then(r => ({ id: r.id, name: r.originalName, size: r.size })).catch(err => {
                        toast.error(`「${f.name}」上传失败：${userFacingMessage(err, '未知错误')}`);
                        return null;
                      })))
                        .then(added => {
                          const ok = added.filter(Boolean) as Array<{ id: string; name: string; size: number }>;
                          if (ok.length) setPendingAtts(prev => [...prev, ...ok]);
                        })
                        .finally(() => { setAttUploading(false); setAttPcts([]); });
                    }} />
                  </label>
                  {pendingAtts.map((a, i) => (
                    <span key={a.id} className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-bold text-[var(--foreground)]"
                      style={{ background: 'oklch(1 0 0 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 1px 2px oklch(0.55 0.03 258 / 0.07)' }}
                      title={`${a.name} · ${(a.size / 1024).toFixed(0)}KB`}>
                      <Paperclip size={10} />{a.name}
                      <button type="button" className="opacity-60 hover:opacity-100" onClick={() => setPendingAtts(prev => prev.filter((_, j) => j !== i))} aria-label={`移除 ${a.name}`}>
                        <X size={10} />
                      </button>
                    </span>
                  ))}
                </div>
                <div className="flex items-center justify-end gap-2">
                  <button type="button" className="neu-btn-xs is-danger" disabled={busy || attUploading} onClick={() => void act('reject')}>驳回</button>
                  <button type="button" className="neu-btn-xs" disabled={busy || attUploading} onClick={() => void act('return')}>退回补正</button>
                  <button type="button" className="neu-btn-soft is-success !h-[32px] !text-xs !font-bold" disabled={busy || attUploading} title={attUploading ? '附件上传中…' : undefined} onClick={() => void act('approve')}>
                    {busy ? <Loader2 size={13} className="animate-spin" /> : <BadgeCheck size={13} />}
                    {selStage === 'ADMIN' ? '终审通过 · 正式入库' : `通过 · 流转至${STAGE_META[selStage === 'STAFF' ? 'LEADER' : 'ADMIN']?.short}`}
                  </button>
                </div>
              </div>
            ) : selected.status === 'RETURNED' ? (
              <div className="rc-detail-foot text-center text-[11px] text-[var(--muted-foreground)]">
                供应商补正中，重提后回到{STAGE_META[(selected.reviewStage ?? 'STAFF') as string]?.short ?? '初审'}续审。退回原因：{selected.returnReason || '—'}
              </div>
            ) : (
              <div className="rc-detail-foot text-center text-[11px] text-[var(--muted-foreground)]">
                当前为{STAGE_META[selStage]?.short ?? '—'}级，需由该级审批人处理
              </div>
            )}
          </div>
        )}
      </div>

      {/* 文件窗口预览（2026-10-09）：查看文件/附件在弹窗内渲染，不再新开标签页 */}
      <FilePreviewModal target={filePreview} onClose={() => setFilePreview(null)} />
    </div>
  );
}
