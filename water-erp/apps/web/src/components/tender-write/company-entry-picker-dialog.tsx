"use client";

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, MapPin, Pencil, Plus, ShieldAlert, Trash2, X } from "lucide-react";
import {
  createPlace,
  createSupervision,
  deletePlace,
  deleteSupervision,
  getCompanyInfoOnce,
  updatePlace,
  updateSupervision,
} from "@/lib/api/company-info";
import { fetchCurrentUser } from "@/lib/api/auth";
import { MonitoredAddressBadge, OpeningLocationInput } from "@/components/opening-location-input";
import { userFacingMessage } from "@water-erp/client";

/**
 * 公司条目选择器（2026-10-10 多条目版）：开标地点 / 监督举报——
 * 从公司信息管理维护的条目中单选（默认条目置顶标徽）。
 * - kind="place"：选中回调整条地址（写入「开标地点」字段）
 * - kind="supervision"：选中回调整块方案（写入监督四字段）
 * 条目维护归公司信息管理页；leader/admin（2026-12-08 用户裁定）可在本弹窗内
 * 直接新增/删除/编辑条目——同一数据源与缓存作废，与公司信息管理天然同步。
 * 新增成功即自动选中回填；编辑保存后仅刷新列表；删除为行内二次确认（弹窗
 * z-9999 盖不住 useConfirm，用行内确认态）。
 */
type SupervisionProfileValue = { department: string; address: string; contact: string; phone: string };

export function CompanyEntryPickerDialog({
  isOpen,
  kind,
  onSelectPlace,
  onSelectSupervision,
  onClose,
}: {
  isOpen: boolean;
  kind: "place" | "supervision";
  onSelectPlace?: (address: string) => void;
  onSelectSupervision?: (profile: SupervisionProfileValue) => void;
  onClose: () => void;
}) {
  const [items, setItems] = useState<Array<{ id: string; label: string; isDefault: boolean; line: string; raw?: SupervisionProfileValue }> | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 维护权（2026-12-08）：与后端条目写权限（@Roles('leader','admin')）及公司信息管理页一致
  const [me, setMe] = useState<{ role?: string } | null>(null);
  const canMaintain = me?.role === 'leader' || me?.role === 'admin';
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<{ id: string; label: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  // 地点表单单字段；监督举报四字段——两 kind 共用一块表单区，按 kind 取字段
  const [placeForm, setPlaceForm] = useState({ address: '' });
  const [supForm, setSupForm] = useState({ contact: '', department: '', address: '', phone: '' });

  const reload = useCallback(() => {
    setItems(null);
    setError(null);
    void getCompanyInfoOnce().then((ci) => {
      if (!ci) {
        setError("未取到本公司信息（可能未归属公司或未维护）");
        return;
      }
      if (kind === "place") {
        setItems(
          (ci.places ?? []).map((p) => ({ id: p.id, label: p.address, isDefault: p.isDefault, line: '' })),
        );
      } else {
        setItems(
          (ci.supervisionProfiles ?? []).map((p) => {
            const value: SupervisionProfileValue = {
              department: p.department ?? "",
              address: p.address ?? "",
              contact: p.contact ?? "",
              phone: p.phone ?? "",
            };
            // 以监督人为条目标识（2026-10-10 用户裁定：无方案名称列）；副行展示全量信息
            //（2026-10-21 用户口径：部门/电话/地址带名词标签，缺项跳过）
            const parts = [
              p.department ? `部门：${p.department}` : '',
              p.phone ? `电话：${p.phone}` : '',
              p.address ? `地址：${p.address}` : '',
            ].filter(Boolean);
            return { id: p.id, label: p.contact || "监督举报", isDefault: p.isDefault, line: parts.join(" · "), raw: value };
          }),
        );
      }
    });
  }, [kind]);

  /* eslint-disable react-hooks/set-state-in-effect -- modal/dialog form reset is intentional */
  useEffect(() => {
    if (!isOpen) return;
    setAdding(false);
    setEditing(null);
    setPlaceForm({ address: '' });
    setSupForm({ contact: '', department: '', address: '', phone: '' });
    setFormError(null);
    setConfirmRemoveId(null);
    reload();
    void fetchCurrentUser().then(u => setMe(u)).catch(() => setMe(null));
  }, [isOpen, kind, reload]);
  /* eslint-enable react-hooks/set-state-in-effect */

  if (!isOpen) return null;

  const pick = (item: { label: string; raw?: SupervisionProfileValue }) => {
    // place 的完整地址在 label（line 为副行展示位、place 恒空）——勿读 line，否则回调空串
    if (kind === "place") onSelectPlace?.(item.label);
    else if (item.raw) onSelectSupervision?.(item.raw);
    onClose();
  };

  const startEdit = (item: { id: string; label: string; raw?: SupervisionProfileValue }) => {
    setEditing({ id: item.id, label: item.label });
    setAdding(false);
    setConfirmRemoveId(null);
    setFormError(null);
    if (kind === "place") setPlaceForm({ address: item.label });
    else if (item.raw) setSupForm({ contact: item.raw.contact, department: item.raw.department, address: item.raw.address, phone: item.raw.phone });
  };

  const submitAdd = async () => {
    setBusy(true);
    setFormError(null);
    try {
      if (kind === "place") {
        if (!placeForm.address.trim()) { setFormError('请填写地址'); return; }
        if (editing) {
          await updatePlace(editing.id, { address: placeForm.address.trim() });
          setEditing(null);
          reload();
          return;
        }
        const created = await createPlace({ address: placeForm.address.trim() });
        // 新增成功即自动选中回填——新增就是为了用它，省一次点击
        onSelectPlace?.(created.address);
      } else {
        if (!supForm.contact.trim()) { setFormError('请填写监督人'); return; }
        if (editing) {
          await updateSupervision(editing.id, {
            contact: supForm.contact.trim(),
            department: supForm.department.trim() || null,
            address: supForm.address.trim() || null,
            phone: supForm.phone.trim() || null,
          });
          setEditing(null);
          reload();
          return;
        }
        const created = await createSupervision({
          contact: supForm.contact.trim(),
          department: supForm.department.trim() || null,
          address: supForm.address.trim() || null,
          phone: supForm.phone.trim() || null,
        });
        onSelectSupervision?.({
          department: created.department ?? "",
          address: created.address ?? "",
          contact: created.contact ?? "",
          phone: created.phone ?? "",
        });
      }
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
      if (kind === "place") await deletePlace(id);
      else await deleteSupervision(id);
      setConfirmRemoveId(null);
      reload();
    } catch (e) {
      setFormError(userFacingMessage(e, '删除失败，请稍后重试。'));
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center px-4 py-6">
      <div className="absolute inset-0 bg-[var(--background)]/60 backdrop-blur-md" onClick={onClose} />
      <div className="relative z-10 flex w-full max-w-[640px] flex-col overflow-hidden wb-modal-shell">
        <div className="flex shrink-0 items-start justify-between gap-4 px-6 pb-4 pt-6">
          <div className="flex min-w-0 items-start gap-3">
            <span className="neu-icon-well mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] text-[var(--accent)]">
              {kind === "place" ? <MapPin size={14} /> : <ShieldAlert size={14} />}
            </span>
            <h2 className="text-lg font-bold tracking-[-0.02em] text-[color:var(--foreground)]">
              {kind === "place" ? "选择开标地点" : "选择监督举报"}
            </h2>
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
          {items === null && !error ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-[color:var(--muted-foreground)]">
              <Loader2 size={16} className="animate-spin" />
              正在加载…
            </div>
          ) : error ? (
            <div className="rounded-[12px] border border-[color-mix(in_oklch,var(--danger)_20%,transparent)] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-4 py-3 text-sm text-[color:var(--danger)]">
              {error}
            </div>
          ) : (items ?? []).length === 0 ? (
            <div className="rounded-[12px] border border-dashed border-[var(--border)] px-4 py-6 text-center">
              <div className="text-sm text-[color:var(--foreground)]">
                本公司暂未维护{kind === "place" ? "开标地点" : "监督举报"}条目
              </div>
              {canMaintain ? (
                <div className="mt-1 text-xs leading-5 text-[var(--muted-foreground)]">
                  可在下方直接新增，或到 公司信息管理（侧栏 → 资源管理）维护
                </div>
              ) : (
                <div className="mt-1 text-xs leading-5 text-[color:var(--muted-foreground)]">
                  请到 公司信息管理（侧栏 → 资源管理）由负责人维护条目后，此处即可选择
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              {(items ?? []).map((item) => (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => pick(item)}
                  onKeyDown={(e) => { if (e.key === 'Enter') pick(item); }}
                  className="flex w-full cursor-pointer items-center gap-3 rounded-[14px] border border-[var(--border)] px-4 py-3 text-left transition-colors hover:border-[rgba(76,111,189,0.5)] hover:bg-[rgba(96,139,239,0.06)]"
                >
                  <div
                    className={`rounded-[8px] border p-2 ${
                      item.isDefault
                        ? "border-[rgba(76,111,189,0.55)] bg-[rgba(96,139,239,0.16)]"
                        : "border-[rgba(96,139,239,0.18)] bg-[rgba(96,139,239,0.08)]"
                    }`}
                  >
                    {kind === "place" ? (
                      <MapPin size={14} className="text-[color:var(--accent)]" />
                    ) : (
                      <ShieldAlert size={14} className="text-[color:var(--accent)]" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    {/* 地点行：命中内置监控地点在地址旁出「视频监控」红标（2026-12-29）——
                        红标不参与截断（shrink-0），长地址只截文字 */}
                    <div className="flex min-w-0 items-center gap-2">
                      <div className="min-w-0 truncate text-sm font-semibold text-[color:var(--foreground)]">
                        {item.label}
                        {item.isDefault && <span className="ml-2 text-[10px] font-medium text-[color:var(--accent)]">默认</span>}
                      </div>
                      {kind === "place" && <MonitoredAddressBadge address={item.label} />}
                    </div>
                    <div className="mt-0.5 whitespace-nowrap text-[11px] text-[color:var(--muted-foreground)]">{item.line}</div>
                  </div>
                  {canMaintain && (
                    confirmRemoveId === item.id ? (
                      <span className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                        <button type="button" disabled={busy} onClick={() => void remove(item.id)} className="neu-btn-xs is-danger">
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
                          aria-label={`编辑条目 ${item.label}`}
                          title={`编辑条目 ${item.label}`}
                          onClick={() => startEdit(item)}
                          className="neu-btn-xs"
                        >
                          <Pencil size={13} className="text-[color:var(--accent)]" />
                        </button>
                        <button
                          type="button"
                          aria-label={`删除条目 ${item.label}`}
                          title={`删除条目 ${item.label}`}
                          onClick={() => setConfirmRemoveId(item.id)}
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
                kind === "place" ? (
                  <div className="space-y-2">
                    <div className="text-xs font-semibold text-[color:var(--foreground)]">
                      {editing ? `编辑开标地点：${editing.label}` : '新增开标地点'}
                    </div>
                    <label className="block space-y-1">
                      <span className="text-xs font-semibold text-[var(--muted-foreground)]">地址 <span className="text-[var(--danger)]">*</span></span>
                      {/* 弹窗自带的新增/编辑入口同样识别内置监控地点（2026-12-29）：空值出候选、相似出「采用」、精确命中出红标；
                          保存期间随忙碌锁置灰，与下方保存/取消按钮同一把锁 */}
                      <OpeningLocationInput
                        value={placeForm.address}
                        onChange={(v) => setPlaceForm({ address: v })}
                        disabled={busy}
                        className="neu-input"
                        placeholder="开标地点完整地址"
                      />
                    </label>
                    <div className="flex items-center gap-2">
                      <button type="button" disabled={busy} onClick={() => void submitAdd()} className="neu-btn-primary !h-9 !text-xs">
                        {busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
                        {editing ? '保存' : '保存并选用'}
                      </button>
                      <button type="button" disabled={busy} onClick={() => { setAdding(false); setEditing(null); setFormError(null); }} className="neu-btn-soft">取消</button>
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="col-span-full text-xs font-semibold text-[color:var(--foreground)]">
                      {editing ? `编辑监督举报：${editing.label}` : '新增监督举报条目'}
                    </div>
                    <label className="space-y-1">
                      <span className="text-xs font-semibold text-[var(--muted-foreground)]">监督人 <span className="text-[var(--danger)]">*</span></span>
                      <input value={supForm.contact} onChange={(e) => setSupForm(f => ({ ...f, contact: e.target.value }))} className="neu-input" placeholder="监督人姓名" />
                    </label>
                    <label className="space-y-1">
                      <span className="text-xs font-semibold text-[var(--muted-foreground)]">部门</span>
                      <input value={supForm.department} onChange={(e) => setSupForm(f => ({ ...f, department: e.target.value }))} className="neu-input" placeholder="监督部门" />
                    </label>
                    <label className="space-y-1">
                      <span className="text-xs font-semibold text-[var(--muted-foreground)]">电话</span>
                      <input value={supForm.phone} onChange={(e) => setSupForm(f => ({ ...f, phone: e.target.value }))} className="neu-input" placeholder="监督电话" />
                    </label>
                    <label className="space-y-1">
                      <span className="text-xs font-semibold text-[var(--muted-foreground)]">地址</span>
                      <input value={supForm.address} onChange={(e) => setSupForm(f => ({ ...f, address: e.target.value }))} className="neu-input" placeholder="监督地址" />
                    </label>
                    <div className="col-span-full flex items-center gap-2">
                      <button type="button" disabled={busy} onClick={() => void submitAdd()} className="neu-btn-primary !h-9 !text-xs">
                        {busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
                        {editing ? '保存' : '保存并选用'}
                      </button>
                      <button type="button" disabled={busy} onClick={() => { setAdding(false); setEditing(null); setFormError(null); }} className="neu-btn-soft">取消</button>
                    </div>
                  </div>
                )
              ) : (
                <button type="button" onClick={() => setAdding(true)} className="neu-btn-soft">
                  <Plus size={13} />
                  新增{kind === "place" ? "开标地点" : "监督举报"}条目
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
