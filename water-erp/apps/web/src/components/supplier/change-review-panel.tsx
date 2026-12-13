'use client';

import { Fragment, useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowRight, Check, FilePenLine, RefreshCw, X } from 'lucide-react';
import { toast } from 'sonner';
import { Modal } from '@/components/workbench';
import {
  approveSupplierChange,
  fetchPendingSupplierChanges,
  rejectSupplierChange,
  type SupplierChangePendingRow,
} from '@/lib/api/supplier';
import { userFacingMessage } from '@water-erp/client';
import { summarizeChangeValue } from '@/lib/change-value-summary';
import { RegistrationMaterialSections } from './registration-material-sections';
import { convertPayloadToView, isLegacyConvertPayload } from '@/lib/convert-payload-view';

/**
 * 供应商资料变更审批：:3004 供应商门户「资料变更」提交（字段白名单内 oldValue→newValue + 理由），
 * 审批中心批准后由后端原子应用字段（公司名变更同步登录用户名）。
 *
 * 临时转正申请（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）：载荷是完整口径后，
 * 行上可展开查看供应商提交的全部资料——与注册审批同一份分节组件，审批人通过前能逐项核对；
 * 资料口径收紧前提交的旧版记录只给一句说明。
 */
export function ChangeReviewPanel() {
  const router = useRouter();
  const [items, setItems] = useState<SupplierChangePendingRow[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<SupplierChangePendingRow | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  /** 展开着「查看资料」的转正行（一次只展开一条） */
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await fetchPendingSupplierChanges());
    } catch {
      setItems([]);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function approve(row: SupplierChangePendingRow) {
    setBusyId(row.id);
    try {
      await approveSupplierChange(row.id);
      toast.success(`已通过「${row.supplier?.name ?? ''}」的资料变更`);
      await load();
    } catch (e) {
      toast.error(userFacingMessage(e, '审批失败，请稍后重试'));
    } finally {
      setBusyId(null);
    }
  }

  async function reject() {
    if (!rejecting) return;
    setBusyId(rejecting.id);
    try {
      await rejectSupplierChange(rejecting.id, rejectReason.trim() || undefined);
      toast.success('已拒绝该资料变更');
      setRejecting(null);
      setRejectReason('');
      await load();
    } catch (e) {
      toast.error(userFacingMessage(e, '操作失败，请稍后重试'));
    } finally {
      setBusyId(null);
    }
  }

  const pending = items ?? [];

  return (
    <div className="neu-table-card !p-0">
      <div className="neu-table-card-header flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="flex h-7 w-7 items-center justify-center rounded-[9px] text-[var(--accent)]" style={{ background: 'color-mix(in oklch, var(--accent) 9%, transparent)' }}>
            <FilePenLine size={14} strokeWidth={1.9} />
          </span>
          <div className="flex items-baseline gap-2">
            <span className="text-[0.95rem] font-bold tracking-tight text-[var(--foreground)]">资料变更</span>
            <span className="text-[11px] text-[var(--muted-foreground)]">供应商门户提交的资料修改 · 批准后立即生效</span>
          </div>
          {pending.length > 0 && <span className="neu-tab-count !static">{pending.length}</span>}
        </div>
      </div>

      {items === null ? (
        <div className="px-4 py-6 text-center text-xs text-[var(--muted-foreground)]">加载中…</div>
      ) : pending.length === 0 ? (
        <div className="px-4 py-5 text-center text-xs text-[var(--muted-foreground)]">暂无待审批的资料变更 · 供应商在门户提交资料修改后将出现在此处</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="neu-table w-full min-w-[780px]">
            <thead>
              <tr>
                <th>供应商</th>
                <th style={{ textAlign: 'center' }}>变更字段</th>
                <th>原值 → 新值</th>
                <th>变更原因</th>
                <th style={{ textAlign: 'center' }}>申请时间</th>
                <th style={{ textAlign: 'center' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {pending.map((row) => (
                <Fragment key={row.id}>
                <tr className="row-clickable">
                  <td className="font-medium">
                    {/* 供应商名 → 档案「审核与变更记录」（?tab=changes 深链）：业绩等聚合变更的
                        行级明细与证明材料在详情页展开区，审批前可点进去核对 */}
                    <button
                      type="button"
                      onClick={() => router.push(`/supplier/${row.supplier?.id}?tab=changes`)}
                      className="truncate text-left font-semibold text-[var(--foreground)] transition-colors hover:text-[var(--accent)] hover:underline"
                      title={`${row.supplier?.name ?? ''} · 点击查看档案与变更明细`}
                    >
                      {row.supplier?.name || '—'}
                    </button>
                    {row.fieldName === 'convertToRegular' && (
                      <span className="ml-1.5 inline-flex items-center rounded-full px-1.5 py-0.5 text-[9px] font-bold" style={{ background: 'color-mix(in oklch, var(--warning) 12%, transparent)', color: 'var(--warning)' }}>临时转正</span>
                    )}
                  </td>
                  <td style={{ textAlign: 'center' }}>{row.fieldLabel || '资料信息'}</td>
                  <td>
                    {/* 聚合字段（业绩/银行账户/标签）摘要化（2026-12-02）——原样渲染是压缩 JSON 串连排截断 */}
                    <div className="flex items-center gap-1.5 min-w-0 max-w-[320px]">
                      <span className="truncate text-[var(--muted-foreground)]">{summarizeChangeValue(row.fieldName, row.oldValue)}</span>
                      <ArrowRight size={12} className="shrink-0 text-[var(--accent)]" />
                      <span className="truncate font-semibold" title={summarizeChangeValue(row.fieldName, row.newValue, row.oldValue)}>
                        {summarizeChangeValue(row.fieldName, row.newValue, row.oldValue)}
                      </span>
                    </div>
                  </td>
                  <td className="max-w-[180px] truncate" title={row.reason ?? ''}>{row.reason || '—'}</td>
                  <td style={{ textAlign: 'center' }} className="text-xs">{new Date(row.createdAt).toLocaleString('zh-CN', { hour12: false })}</td>
                  <td style={{ textAlign: 'center' }}>
                    <div className="flex items-center justify-center gap-1.5">
                      {row.fieldName === 'convertToRegular' && (
                        <button onClick={() => setExpandedId(expandedId === row.id ? null : row.id)} className="neu-btn-xs">
                          {expandedId === row.id ? '收起资料' : '查看资料'}
                        </button>
                      )}
                      <button onClick={() => approve(row)} disabled={busyId === row.id} className="neu-btn-xs is-success">
                        <Check size={12} />{busyId === row.id ? '处理中' : '通过'}
                      </button>
                      <button onClick={() => { setRejecting(row); setRejectReason(''); }} disabled={busyId === row.id} className="neu-btn-xs is-danger">
                        <X size={12} />拒绝
                      </button>
                    </div>
                  </td>
                </tr>
                {/* 转正行的完整资料（占整行）：与注册审批同一份分节；旧版记录只给说明 */}
                {row.fieldName === 'convertToRegular' && expandedId === row.id && (
                  <tr>
                    <td colSpan={6} className="bg-[color-mix(in_oklch,var(--accent)_3%,transparent)]">
                      <div className="rounded-xl p-3 text-left">
                        {isLegacyConvertPayload(row.newValue) ? (
                          <p className="text-xs text-[var(--muted-foreground)]">这条转正申请提交于资料口径收紧之前（旧版，仅企业基本信息、联系人与资质），按当时的口径审批。</p>
                        ) : (() => {
                          const view = convertPayloadToView(row.newValue);
                          return view ? (
                            <>
                              <p className="mb-2 text-xs text-[var(--muted-foreground)]">以下为供应商转正时提交的完整资料（与注册审批同口径），通过后整体写入供应商档案。</p>
                              <div className="max-h-[60vh] overflow-y-auto pr-1">
                                <RegistrationMaterialSections w={view} />
                              </div>
                            </>
                          ) : (
                            <p className="text-xs text-[var(--danger)]">转正资料读取失败或不是完整数据，请勿通过——请拒绝后让供应商重新提交。</p>
                          );
                        })()}
                      </div>
                    </td>
                  </tr>
                )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        open={rejecting !== null}
        onClose={() => setRejecting(null)}
        title="拒绝资料变更"
        description={<>供应商：<strong className="text-[var(--foreground)]">{rejecting?.supplier?.name}</strong>（{rejecting?.fieldLabel || '资料信息'}）</>}
        footer={
          <>
            <button onClick={() => setRejecting(null)} className="neu-btn-soft">取消</button>
            <button onClick={reject} disabled={busyId !== null} className="neu-btn-soft is-danger">确认拒绝</button>
          </>
        }
      >
        <label className="block text-sm">
          拒绝原因（供应商在门户可见）
          <textarea
            className="neu-input mt-1.5 text-sm"
            rows={3}
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            placeholder="如：证明材料不足，请补充后再提交"
          />
        </label>
      </Modal>
    </div>
  );
}
