'use client';

/**
 * 多轮报价轮次管理面板 — 谈判/竞价项目的报价轮次生命周期。
 * create → open → seal → publish → close(proceedToEvaluation)
 */

import { useCallback, useEffect, useState } from 'react';
import { Gavel, Plus, Lock, Eye, CheckCircle2, Loader2, Clock, X } from 'lucide-react';
import { toast } from 'sonner';
import { useBidUser } from '@/hooks/use-bid-user';
import {
  createRound, closeRound, listRounds, publishRound, sealRound,
} from '@/lib/api/bid';
import type { BidProjectDetail } from '@/lib/types';
import { userFacingMessage } from '@water-erp/client';

type Props = {
  bidProjectId: string;
  detail: BidProjectDetail | null;
  onChanged: () => void;
};

type Round = {
  id: string; roundNo: number; roundType: string; status: string;
  deadline: string | null;
  eligibleSupplierIds?: string[];
  quotes?: Array<{ id: string; bidSupplierId: string; quotePrice: string; status: string }>;
};

const STATUS_LABEL: Record<string, string> = {
  pending: '待开放', open: '报价中', sealed: '已截止', published: '已公布', closed: '已结束',
};

export function RoundBlock({ bidProjectId, detail, onChanged }: Props) {
  const [rounds, setRounds] = useState<Round[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [showSupplierDialog, setShowSupplierDialog] = useState(false);
  const [selectedSupplierIds, setSelectedSupplierIds] = useState<string[]>([]);

  // 裁定2（2026-11-19）前端镜像：报价轮四端点已挂 AssignedHostGuard——操作钮按 canHost 收口
  // （与 opening-hall 同口径：可见即点、点了 403 的防线前移；useBidUser 模块级缓存零额外请求）
  const me = useBidUser();
  const canHost = me?.role === 'admin' || (!!me?.id && detail?.assignedHostUser?.id === me.id);

  const roundMode = detail?.roundMode as string | undefined;
  const stage = detail?.stage as string | undefined;
  const suppliers = detail?.suppliers ?? [];

  // F8：创建入口阶段门槛（镜像后端 createRound 守卫）——谈判采购为「先评标→再报价」形态，
  // 报价轮仅在 EVALUATING 可开（OPENING 会被后端 assertEvaluationComplete 400 拦）；
  // 竞价（sealed_auction，形态B 先报价后评标）OPENING/EVALUATING 均可。
  // 其余阶段（含 ARCHIVED/ABORTED 只读态）隐藏入口并提示，不再渲染点了必 409 的死按钮。
  const canCreateRound = roundMode === 'negotiation'
    ? stage === 'EVALUATING'
    : stage === 'OPENING' || stage === 'EVALUATING';
  // #74（2026-11-11）：结果冻结闸——评标结果已生成（evaluationResults 非空）后创建入口隐藏并提示，
  // 镜像后端 createRound/submitQuote 的 RESULTS_FROZEN 闸。结果生成要求全部轮次 closed
  // （ROUNDS_NOT_CLOSED），冻结态下轮次必为 closed，行内「下一轮/结束报价」（published 才渲染）
  // 本就不可达——活漏洞唯此顶部入口，故冻结条件只挂在这里。
  const resultsFrozen = (detail?.evaluationResults?.length ?? 0) > 0;
  const stageHint = stage === 'ARCHIVED' || stage === 'ABORTED'
    ? '项目已归档/流标，报价轮次只读'
    : resultsFrozen
      ? '评标结果已生成，报价轮次只读；如需更正请走数据修正流程'
      : roundMode === 'negotiation' ? '评标完成后方可开启报价轮次' : '当前阶段不可创建报价轮次';

  const load = useCallback(async () => {
    if (!bidProjectId) return;
    try { setRounds(await listRounds(bidProjectId)); }
    catch { /* ignore */ }
    finally { setLoading(false); }
  }, [bidProjectId]);

  useEffect(() => { load(); }, [load]);

  if (!roundMode) return null;

  const withBusy = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); await load(); onChanged(); }
    catch (e: any) { toast.error(userFacingMessage(e, '操作失败，请重试')); }
    finally { setBusy(false); }
  };

  // 合格供应商（bidValidity !== 'invalid'）
  const qualifiedSuppliers = suppliers.filter(s => s.bidValidity !== 'invalid');
  const invalidSuppliers = suppliers.filter(s => s.bidValidity === 'invalid');

  // F8：轮次推进死按钮修复——旧实现「创建首轮报价」仅在 rounds.length===0 时渲染，
  // 末轮 closed（结束报价/下一轮创建失败）后创建入口永久消失成死路。
  // 现改为「无进行中轮次（无轮 或 末轮 closed）」即可再开，文案按有无轮次区分。
  const lastRound = rounds[rounds.length - 1];
  const noActiveRound = rounds.length === 0 || lastRound?.status === 'closed';
  const showCreateEntry = canCreateRound && noActiveRound && !resultsFrozen;

  const openCreateDialog = () => {
    // 默认勾选所有合格供应商
    setSelectedSupplierIds(qualifiedSuppliers.map(s => s.id));
    setShowSupplierDialog(true);
  };

  const handleCreateFromDialog = () => withBusy(async () => {
    setShowSupplierDialog(false);
    await createRound(bidProjectId, {
      roundType: roundMode === 'negotiation' ? 'negotiation' : 'sealed_auction',
      supplierIds: selectedSupplierIds,
    });
  });

  return (
    <div className="neu-card-static rounded-2xl p-5">
      <div className="mb-4 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Gavel size={16} strokeWidth={1.8} className="text-[var(--accent)]" />
          <h3 className="text-sm font-bold text-[var(--foreground)]">
            报价轮次管理
            <span className="ml-2 text-xs font-normal text-[var(--muted-foreground)]">
              {roundMode === 'negotiation' ? '谈判采购' : '竞价采购'} · 多轮密封报价
            </span>
          </h3>
        </div>
        {canHost && showCreateEntry ? (
          <button onClick={openCreateDialog} disabled={busy} className="neu-btn-primary is-water !h-[32px] !text-xs">
            <Plus size={13} /> {rounds.length === 0 ? '创建首轮报价' : '创建下一轮'}
          </button>
        ) : noActiveRound && (
          <span className="text-xs text-[var(--muted-foreground)]">{stageHint}</span>
        )}
      </div>

      {loading ? (
        <div className="py-8 text-center text-sm text-[var(--muted-foreground)]">加载中…</div>
      ) : rounds.length === 0 ? (
        <div className="py-8 text-center text-sm text-[var(--muted-foreground)]">
          {canCreateRound ? '尚无报价轮次。点击「创建首轮报价」开始多轮报价流程。' : `${stageHint}。`}
        </div>
      ) : (
        <div className="space-y-3">
          {rounds.map((r, idx) => {
          const isLast = idx === rounds.length - 1; // 仅最后一轮显示操作按钮
          return (
            <div key={r.id} className="rounded-xl bg-[oklch(1_0_0/0.28)] p-4 shadow-[inset_0_1px_0_oklch(1_0_0/0.6),2px_2px_4px_oklch(0.55_0.03_258/0.08)]">
              <div className="mb-3 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <span className="rounded-md bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-white">
                    第 {r.roundNo} 轮
                  </span>
                  <span className="round-status text-sm font-semibold" data-status={r.status}>
                    {STATUS_LABEL[r.status] || r.status}
                  </span>
                  {r.deadline && (
                    <span className="flex items-center gap-1 text-xs text-[var(--muted-foreground)]">
                      <Clock size={11} strokeWidth={1.5} />
                      截止 {new Date(r.deadline).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                    </span>
                  )}
                </div>
                <div className="flex gap-2">
                  {isLast && r.status === 'open' && canHost && (
                    <button onClick={() => withBusy(async () => { await sealRound(bidProjectId, r.id); })}
                      disabled={busy} className="neu-btn-soft !h-[30px] !text-xs">
                      <Lock size={12} /> 截止报价
                    </button>
                  )}
                  {isLast && r.status === 'sealed' && canHost && (
                    <button onClick={() => withBusy(async () => { await publishRound(bidProjectId, r.id); })}
                      disabled={busy} className="neu-btn-soft !h-[30px] !text-xs">
                      <Eye size={12} /> 公布报价
                    </button>
                  )}
                  {isLast && r.status === 'published' && canHost && (
                    <>
                      <button onClick={() => withBusy(async () => {
                        // M3: closeRound + createRound 非原子——分步执行+错误恢复
                        await closeRound(bidProjectId, r.id, false);
                        try {
                          await createRound(bidProjectId, { roundType: r.roundType, supplierIds: r.eligibleSupplierIds });
                        } catch {
                          // F8：失败文案指向真实存在的按钮——末轮已 closed，顶部「创建下一轮」入口即恢复路径
                          toast.error('轮次已关闭，但创建下一轮失败。请点击右上角「创建下一轮」重试。');
                        }
                      })}
                        disabled={busy} className="neu-btn-soft !h-[30px] !text-xs">
                        <Plus size={12} /> 下一轮
                      </button>
                      <button onClick={() => withBusy(async () => {
                        await closeRound(bidProjectId, r.id, false);
                        toast.info(
                          roundMode === 'negotiation'
                            ? '最终轮报价已锁定。请切换到「评标管理」页签生成评标结果。'
                            : '最终轮报价已锁定。请在「评标管理」页签启动评标。'
                        );
                      })}
                        disabled={busy} className="neu-btn-primary is-water !h-[30px] !text-xs">
                        <CheckCircle2 size={12} /> 结束报价
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* 报价一览(published/closed 时显示) */}
              {(r.status === 'published' || r.status === 'closed') && r.quotes && r.quotes.length > 0 && (
                <div className="overflow-hidden rounded-lg">
                  <table className="neu-table is-dense w-full">
                    <thead>
                      <tr>
                        <th>排名</th>
                        <th>供应商</th>
                        <th className="text-right">报价(元)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...r.quotes].sort((a, b) => Number(a.quotePrice) - Number(b.quotePrice)).map((q, idx) => {
                        const sup = suppliers.find(s => s.id === q.bidSupplierId);
                        return (
                          <tr key={q.id}>
                            <td className="font-mono font-bold text-[var(--accent)]">{idx + 1}</td>
                            <td className="text-[var(--foreground)]">{sup?.supplierName ?? q.bidSupplierId}</td>
                            <td className="text-right font-mono font-semibold">
                              {Number(q.quotePrice).toLocaleString('zh-CN')}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {busy && <div className="mt-2 flex items-center gap-1.5 text-xs text-[var(--muted-foreground)]"><Loader2 size={12} className="animate-spin" /> 处理中…</div>}
            </div>
          );
          })}
        </div>
      )}
      {/* 供应商选择弹窗 */}
      {showSupplierDialog && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" onClick={() => setShowSupplierDialog(false)} />
          <div
            className="bid-dialog relative mx-4 w-full max-w-[min(480px,92vw)]"
            role="dialog"
            aria-modal="true"
          >
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <h3 className="text-sm font-bold text-[var(--foreground)]">选择参与报价的供应商</h3>
              <button onClick={() => setShowSupplierDialog(false)} className="neu-btn-xs" aria-label="关闭">
                <X size={16} />
              </button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="px-6 py-5">
              <p className="mb-3 text-xs text-[var(--muted-foreground)]">
                合格供应商默认全选，可按需取消。废标供应商不可参与。
              </p>
              <div className="max-h-[300px] space-y-2 overflow-y-auto">
                {qualifiedSuppliers.map(s => (
                  <label key={s.id} className="bid-pick-row flex cursor-pointer items-center gap-2 px-3 py-2">
                    <input
                      type="checkbox"
                      className="neu-checkbox"
                      checked={selectedSupplierIds.includes(s.id)}
                      onChange={(e) => {
                        if (e.target.checked) setSelectedSupplierIds(prev => [...prev, s.id]);
                        else setSelectedSupplierIds(prev => prev.filter(id => id !== s.id));
                      }}
                    />
                    <span className="text-sm text-[var(--foreground)]">{s.supplierName}</span>
                    <span className="ml-auto inline-flex items-center gap-1 text-xs text-[var(--success)]"><CheckCircle2 size={12} strokeWidth={1.5} /> 合格</span>
                  </label>
                ))}
                {invalidSuppliers.map(s => (
                  <div key={s.id} className="flex items-center gap-2 rounded-lg px-3 py-2 opacity-50">
                    <input type="checkbox" disabled className="neu-checkbox" />
                    <span className="text-sm text-[var(--muted-foreground)]">{s.supplierName}</span>
                    <span className="ml-auto inline-flex items-center gap-1 text-xs text-[var(--danger)]"><Lock size={12} strokeWidth={1.5} /> 已废标</span>
                  </div>
                ))}
              </div>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="flex justify-end gap-2 px-6 py-4">
              <button onClick={() => setShowSupplierDialog(false)} className="neu-btn-soft !h-[34px] !text-xs">取消</button>
              <button
                onClick={handleCreateFromDialog}
                disabled={busy || selectedSupplierIds.length === 0}
                className="neu-btn-primary is-water !h-[34px] !text-xs"
              >
                创建轮次（{selectedSupplierIds.length} 家）
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
