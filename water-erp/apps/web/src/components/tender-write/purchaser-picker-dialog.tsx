"use client";

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, Pencil, Plus, Trash2, UserRound, UserRoundCheck, X } from "lucide-react";
import { createPurchaser, deletePurchaser, getCompanyInfoOnce, updatePurchaser, type CompanyPurchaserEntry } from "@/lib/api/company-info";
import { fetchCurrentUser } from "@/lib/api/auth";
import { userFacingMessage } from "@water-erp/client";

/**
 * 采购人选择器（2026-10-10 多人版）：采购文件编写「联系人」按钮的数据源——
 * 从公司信息管理维护的采购人条目中单选（选即同时填 联系人/联系电话/联系邮箱）。
 * 条目维护归公司信息管理页；leader/admin（2026-12-08 用户裁定）可在本弹窗内
 * 直接新增/删除/编辑条目——同一数据源与缓存作废，与公司信息管理天然同步。
 * 新增成功即自动选中回填（省一次点击）；编辑保存后仅刷新列表；删除为行内二次
 * 确认（useConfirm 弹层 z-700 会被本弹窗 z-9999 盖住，故用行内确认态）。
 */

type SelectedPurchaser = { name: string; email: string; phone: string; address: string };

export function PurchaserPickerDialog({
  isOpen,
  onSelect,
  onClose,
}: {
  isOpen: boolean;
  onSelect: (purchaser: SelectedPurchaser) => void;
  onClose: () => void;
}) {
  const [entries, setEntries] = useState<CompanyPurchaserEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 维护权（2026-12-08）：与后端条目写权限（@Roles('leader','admin')）及公司信息管理页一致
  const [me, setMe] = useState<{ role?: string } | null>(null);
  const canMaintain = me?.role === 'leader' || me?.role === 'admin';
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<CompanyPurchaserEntry | null>(null);
  const [form, setForm] = useState({ name: '', phone: '', email: '', address: '' });
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  const reload = useCallback(() => {
    setEntries(null);
    setError(null);
    void getCompanyInfoOnce().then((ci) => {
      if (ci) setEntries(ci.purchasers ?? []);
      else setError("未取到本公司信息（可能未归属公司或未维护）");
    });
  }, []);

  /* eslint-disable react-hooks/set-state-in-effect -- modal/dialog form reset is intentional */
  useEffect(() => {
    if (!isOpen) return;
    setAdding(false);
    setEditing(null);
    setForm({ name: '', phone: '', email: '', address: '' });
    setFormError(null);
    setConfirmRemoveId(null);
    reload();
    void fetchCurrentUser().then(u => setMe(u)).catch(() => setMe(null));
  }, [isOpen, reload]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const startEdit = (p: CompanyPurchaserEntry) => {
    setEditing(p);
    setAdding(false);
    setConfirmRemoveId(null);
    setFormError(null);
    setForm({ name: p.name, phone: p.phone ?? '', email: p.email ?? '', address: p.address ?? '' });
  };

  const submitAdd = async () => {
    if (!form.name.trim()) { setFormError('请填写姓名'); return; }
    setBusy(true);
    setFormError(null);
    try {
      if (editing) {
        await updatePurchaser(editing.id, {
          name: form.name.trim(),
          phone: form.phone.trim() || null,
          email: form.email.trim() || null,
          address: form.address.trim() || null,
        });
        setEditing(null);
        reload();
        return;
      }
      const created = await createPurchaser({
        name: form.name.trim(),
        phone: form.phone.trim() || null,
        email: form.email.trim() || null,
        address: form.address.trim() || null,
      });
      // 新增成功即自动选中回填——新增就是为了用它，省一次点击
      onSelect({ name: created.name, email: created.email ?? "", phone: created.phone ?? "", address: created.address ?? "" });
      onClose();
    } catch (e) {
      setFormError(userFacingMessage(e, '保存失败，请稍后重试。'));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    try {
      await deletePurchaser(id);
      setConfirmRemoveId(null);
      reload();
    } catch (e) {
      setFormError(userFacingMessage(e, '删除失败，请稍后重试。'));
    } finally {
      setBusy(false);
    }
  };

  if (!isOpen) return null;

  const pick = (p: CompanyPurchaserEntry) => {
    onSelect({ name: p.name, email: p.email ?? "", phone: p.phone ?? "", address: p.address ?? "" });
    onClose();
  };

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center px-4 py-6">
      <div className="absolute inset-0 bg-[var(--background)]/60 backdrop-blur-md" onClick={onClose} />
      <div className="relative z-10 flex w-full max-w-[640px] flex-col overflow-hidden wb-modal-shell">
        <div className="flex shrink-0 items-start justify-between gap-4 px-6 pb-4 pt-6">
          <div className="flex min-w-0 items-start gap-3">
            <span className="neu-icon-well mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] text-[var(--accent)]">
              <UserRound size={14} />
            </span>
            <h2 className="text-lg font-bold tracking-[-0.02em] text-[color:var(--foreground)]">选择采购人</h2>
          </div>
          <button type="button" onClick={onClose} className="neu-btn-xs" aria-label="关闭">
            <X size={14} />
          </button>
        </div>
        <div className="mx-6 h-px shrink-0 bg-[oklch(0.6_0.04_258/_0.16)]" />

        <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-4 pb-6">
          {formError && (
            <div className="mb-3 rounded-[12px] border border-[color-mix(in_oklch,var(--danger)_20%,transparent)] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-4 py-3 text-sm text-[color:var(--danger)]">
              {formError}
            </div>
          )}
          {entries === null && !error ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-[color:var(--muted-foreground)]">
              <Loader2 size={16} className="animate-spin" />
              正在加载...
            </div>
          ) : error ? (
            <div className="rounded-[12px] border border-[color-mix(in_oklch,var(--danger)_20%,transparent)] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-4 py-3 text-sm text-[color:var(--danger)]">
              {error}
            </div>
          ) : (entries ?? []).length === 0 ? (
            <div className="rounded-[12px] border border-dashed border-[var(--border)] px-4 py-6 text-center">
              <div className="text-sm text-[color:var(--foreground)]">本公司暂未维护采购人</div>
            </div>
          ) : (
            <div className="space-y-2">
              {(entries ?? []).map((p) => (
                <div
                  key={p.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => pick(p)}
                  onKeyDown={(e) => { if (e.key === 'Enter') pick(p); }}
                  className="flex w-full cursor-pointer items-center gap-3 rounded-[14px] border border-[var(--border)] px-4 py-3 text-left transition-colors hover:border-[rgba(76,111,189,0.5)] hover:bg-[rgba(96,139,239,0.06)]"
                >
                  <div
                    className={`rounded-[8px] border p-2 ${
                      p.isDefault
                        ? "border-[rgba(76,111,189,0.55)] bg-[rgba(96,139,239,0.16)]"
                        : "border-[rgba(96,111,189,0.18)] bg-[rgba(96,139,239,0.08)]"
                    }`}
                  >
                    {p.isDefault ? (
                      <UserRoundCheck size={14} className="text-[color:var(--accent)]" />
                    ) : (
                      <UserRound size={14} className="text-[color:var(--accent)]" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold text-[color:var(--foreground)]">
                      {p.name}
                      {p.isDefault && <span className="ml-2 text-[10px] font-medium text-[color:var(--accent)]">默认</span>}
                    </div>
                    {/* 全量信息单行横排（2026-10-21 用户口径）：不换行不截断，缺项跳过 */}
                    <div className="mt-0.5 whitespace-nowrap text-[11px] text-[color:var(--muted-foreground)]">
                      {[
                        `电话：${p.phone || "未填"}`,
                        p.email ? `邮箱：${p.email}` : '',
                        p.address ? `地址：${p.address}` : '',
                      ].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                  {canMaintain && (
                    confirmRemoveId === p.id ? (
                      <span className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                        <button type="button" disabled={busy} onClick={() => void remove(p.id)} className="neu-btn-xs is-danger">
                          确认删除
                        </button>
                        <button type="button" disabled={busy} onClick={() => setConfirmRemoveId(null)} className="neu-btn-xs">
                          取消
                        </button>
                      </span>
                    ) : (
                      <span className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          aria-label={`编辑采购人 ${p.name}`}
                          title={`编辑采购人 ${p.name}`}
                          onClick={() => startEdit(p)}
                          className="neu-btn-xs"
                        >
                          <Pencil size={13} className="text-[color:var(--accent)]" />
                        </button>
                        <button
                          type="button"
                          aria-label={`删除采购人 ${p.name}`}
                          title={`删除采购人 ${p.name}`}
                          onClick={() => setConfirmRemoveId(p.id)}
                          className="neu-btn-xs"
                        >
                          <Trash2 size={13} className="text-[color:var(--danger)]" />
                        </button>
                      </span>
                    )
                  )}
                </div>
              ))}
            </div>
          )}

          {canMaintain && (
            <div className="mt-4 border-t border-dashed border-[var(--border)] pt-4">
              {adding || editing ? (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="col-span-full text-xs font-semibold text-[color:var(--foreground)]">
                    {editing ? `编辑采购人：${editing.name}` : '新增采购人'}
                  </div>
                  <label className="space-y-1">
                    <span className="text-xs font-semibold text-[var(--muted-foreground)]">姓名 <span className="text-[var(--danger)]">*</span></span>
                    <input value={form.name} onChange={(e) => setForm(f => ({ ...f, name: e.target.value }))} className="neu-input" placeholder="采购人姓名" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs font-semibold text-[var(--muted-foreground)]">联系电话</span>
                    <input value={form.phone} onChange={(e) => setForm(f => ({ ...f, phone: e.target.value }))} className="neu-input" placeholder="联系电话" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs font-semibold text-[var(--muted-foreground)]">电子邮箱</span>
                    <input value={form.email} onChange={(e) => setForm(f => ({ ...f, email: e.target.value }))} className="neu-input" placeholder="电子邮箱" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs font-semibold text-[var(--muted-foreground)]">地址</span>
                    <input value={form.address} onChange={(e) => setForm(f => ({ ...f, address: e.target.value }))} className="neu-input" placeholder="采购人地址" />
                  </label>
                  <div className="col-span-full flex items-center gap-2">
                    <button type="button" disabled={busy} onClick={() => void submitAdd()} className="neu-btn-primary !h-9 !text-xs">
                      {busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
                      {editing ? '保存' : '保存并选用'}
                    </button>
                    <button type="button" disabled={busy} onClick={() => { setAdding(false); setEditing(null); setFormError(null); }} className="neu-btn-soft">
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <button type="button" onClick={() => setAdding(true)} className="neu-btn-soft">
                  <Plus size={13} />
                  新增采购人
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
