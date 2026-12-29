'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Gavel, Landmark, Loader2, MapPin, Save, ShieldAlert, UserRound } from 'lucide-react';
import { Modal } from '@/components/workbench';
import { EntryListCard } from '@/components/company/company-entry-list-card';
import { MonitoredAddressBadge, OpeningLocationInput } from '@/components/opening-location-input';
import {
  createCompanyPlace,
  createCompanyPurchaser,
  createCompanySupervision,
  deleteCompanyPlace,
  deleteCompanyPurchaser,
  deleteCompanySupervision,
  fetchCompanyInfoById,
  updateCompanyById,
  updateCompanyPlace,
  updateCompanyPurchaser,
  updateCompanySupervision,
  type CompanyInfo,
} from '@/lib/api/company-info';
import { userFacingMessage } from '@water-erp/client';

/* ═══════════════════════════════════════════════════════════════
   公司信息编辑窗口（2026-10-12）——账号管理「公司信息管理」弹窗内嵌套打开，
   替代原行内展开编辑。与 leader 侧 /company-info 页同数据面同口径：
   基本信息（名称/简称/采购人地址）+ 三类条目（采购人/开标地点/监督举报，
   多条目、单默认），维护即编写页实际取用的数据（条目优先）。
   ═══════════════════════════════════════════════════════════════ */

export function CompanyEditDialog({
  company,
  onClose,
  onChanged,
  onCountsChanged,
}: {
  company: { id: string; name: string; shortName: string | null; code: string | null };
  onClose: () => void;
  /** 基本信息保存（公司改名/简称）——调用方刷新台账并向上冒泡（账号表单公司选项集联动） */
  onChanged?: () => void;
  /** 条目增删改——仅影响台账「N 条目」计数，调用方刷新 /management 即可，不冒泡账号刷新 */
  onCountsChanged?: () => void;
}) {
  const [info, setInfo] = useState<CompanyInfo | null>(null);
  const [form, setForm] = useState({ name: company.name, shortName: company.shortName ?? '' });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchCompanyInfoById(company.id);
      setInfo(data);
    } catch (e) {
      toast.error(userFacingMessage(e, '加载公司信息失败'));
    } finally {
      setLoading(false);
    }
  }, [company.id]);

  useEffect(() => {
    setForm({ name: company.name, shortName: company.shortName ?? '' });
    void load();
  }, [company.id, company.name, company.shortName, load]);

  const set = (key: keyof typeof form, value: string) => setForm((prev) => ({ ...prev, [key]: value }));

  const saveBasic = async () => {
    if (!form.name.trim()) {
      toast.error('公司名称不能为空');
      return;
    }
    setSaving(true);
    try {
      await updateCompanyById(company.id, {
        name: form.name,
        shortName: form.shortName,
      });
      toast.success('基本信息已保存');
      onChanged?.();
      await load();
    } catch (e) {
      toast.error(userFacingMessage(e, '保存失败'));
    } finally {
      setSaving(false);
    }
  };

  /** 条目 CRUD 后刷新本窗口条目并通知外层（仅台账「N 条目」计数联动，不动账号表单） */
  const reloadEntries = useCallback(async () => {
    try {
      const data = await fetchCompanyInfoById(company.id);
      setInfo(data);
      onCountsChanged?.();
    } catch {
      /* 刷新失败不打断窗口，下次操作自然重试 */
    }
  }, [company.id, onCountsChanged]);

  const cid = company.id;

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={
        <span className="flex items-center gap-2">
          <span className="neu-icon-well inline-flex h-7 w-7 items-center justify-center rounded-[9px]">
            <Landmark size={14} strokeWidth={1.9} className="text-[var(--accent)]" />
          </span>
          编辑公司信息
        </span>
      }
      description={
        <span>
          公司 <span className="font-mono font-semibold">{company.name}</span>
          {company.code ? ` · ${company.code}` : ''} · 与「公司信息管理」页（leader 本公司）同口径
        </span>
      }
      footer={
        <button type="button" onClick={onClose} className="neu-btn-soft !h-9 !text-xs">
          关闭
        </button>
      }
    >
      {loading ? (
        <div className="flex min-h-[280px] items-center justify-center">
          <div className="inline-flex items-center gap-3 text-sm text-[var(--muted-foreground)]">
            <Loader2 size={18} className="animate-spin" />
            正在加载公司信息…
          </div>
        </div>
      ) : !info ? (
        <div className="neu-card p-6 text-center">
          <ShieldAlert size={22} className="mx-auto mb-2 text-[var(--warning)]" />
          <div className="text-sm text-[var(--foreground)]">公司信息加载失败，请关闭后重试</div>
        </div>
      ) : (
        <>
          {/* ══════ 基本信息（名称全局唯一；采购人地址预填「联系人地址」） ══════ */}
          <div className="neu-card p-5">
            <div className="mb-3 flex items-center gap-2">
              <Gavel size={14} className="text-[var(--accent)]" />
              <span className="text-sm font-semibold text-[var(--foreground)]">基本信息</span>
            </div>
            <p className="mb-4 text-xs leading-5 text-[var(--muted-foreground)]">
              公司名称用于采购文件落款和公告发布方展示；采购人地址会预填到采购文件的「联系人地址」。
            </p>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">
                  公司名称 <span className="text-[var(--danger)]">*</span>
                </span>
                <input
                  type="text"
                  value={form.name}
                  onChange={(e) => set('name', e.target.value)}
                  placeholder="规范全称（全局唯一）"
                  className="workbench-input w-full"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">公司简称</span>
                <input
                  type="text"
                  value={form.shortName}
                  onChange={(e) => set('shortName', e.target.value)}
                  placeholder="例如：设计公司"
                  className="workbench-input w-full"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">公司编码</span>
                <input
                  type="text"
                  value={info.code ?? ''}
                  disabled
                  placeholder="—"
                  className="workbench-input w-full font-mono disabled:opacity-60"
                  title="公司编码（用于项目编号开头）由系统统一维护，此处不可修改"
                />
              </label>
            </div>
            <div className="mt-4 flex flex-col gap-3 md:flex-row md:items-end md:justify-end">
              <button
                type="button"
                onClick={() => void saveBasic()}
                disabled={saving || !form.name.trim()}
                className="neu-btn-primary !h-9 !text-xs shrink-0"
                title="保存基本信息（名称/简称/采购人地址）"
              >
                {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                保存基本信息
              </button>
            </div>
          </div>

          {/* ══════ 开标地点条目（2026-12-29 监控地点联动：与公司信息管理页同一对接法——识别输入 + 行内「视频监控」红标） ══════ */}
          <EntryListCard
            icon={MapPin}
            title="开标地点"
            hint="默认地点在采购文件编写时预填「开标地点」字段，编写中可改选其他地点；不设默认则不预填。"
            fields={[
              {
                key: 'address',
                label: '地址',
                placeholder: '完整地址（写入采购文件）',
                renderInput: ({ value, onChange, disabled, placeholder }) => (
                  <OpeningLocationInput value={value} onChange={onChange} disabled={disabled} placeholder={placeholder} />
                ),
                renderBadge: (address) => <MonitoredAddressBadge address={address} />,
              },
            ]}
            entries={info.places ?? []}
            onReload={reloadEntries}
            onCreate={async (v) => {
              await createCompanyPlace(cid, { address: v.address });
            }}
            onUpdate={async (id, v) => {
              await updateCompanyPlace(cid, id, { address: v.address });
            }}
            onSetDefault={async (row, isDefault) => {
              await updateCompanyPlace(cid, row.id, { isDefault });
            }}
            onRemove={async (row) => {
              await deleteCompanyPlace(cid, row.id);
            }}
          />

          {/* ══════ 监督举报条目 ══════ */}
          <EntryListCard
            icon={ShieldAlert}
            title="监督举报"
            hint="以监督人为标识维护多套监督信息，默认套组在采购文件编写时预填监督四字段；不设默认则不预填。"
            fields={[
              { key: 'contact', label: '监督人', placeholder: '多人顿号分隔，如：王先生、徐先生' },
              { key: 'department', label: '监督部门', placeholder: '留空 = 公司名称 + 纪检监察部' },
              { key: 'address', label: '监督地址', placeholder: '如：四川省成都市双流区红莲街' },
              { key: 'phone', label: '监督电话', placeholder: '如：028-68686868', type: 'tel' },
            ]}
            entries={info.supervisionProfiles ?? []}
            onReload={reloadEntries}
            onCreate={async (v) => {
              await createCompanySupervision(cid, {
                contact: v.contact,
                department: v.department || null,
                address: v.address || null,
                phone: v.phone || null,
              });
            }}
            onUpdate={async (id, v) => {
              await updateCompanySupervision(cid, id, {
                contact: v.contact,
                department: v.department || null,
                address: v.address || null,
                phone: v.phone || null,
              });
            }}
            onSetDefault={async (row, isDefault) => {
              await updateCompanySupervision(cid, row.id, { isDefault });
            }}
            onRemove={async (row) => {
              await deleteCompanySupervision(cid, row.id);
            }}
          />

          {/* ══════ 采购人条目 ══════ */}
          <EntryListCard
            icon={UserRound}
            title="采购人"
            hint="默认采购人的姓名/电话/邮箱/地址在采购文件编写时预填联系人四字段，编写中可改选其他采购人；不设默认则不预填。"
            fields={[
              { key: 'name', label: '姓名', placeholder: '如：孙悟空' },
              { key: 'phone', label: '联系电话', placeholder: '如：13101010101', type: 'tel' },
              { key: 'email', label: '电子邮箱', placeholder: '如：sun@163.com', type: 'email' },
              { key: 'address', label: '采购人地址', placeholder: '如：四川省成都市双流区红莲街三段383号' },
            ]}
            entries={info.purchasers ?? []}
            onReload={reloadEntries}
            onCreate={async (v) => {
              await createCompanyPurchaser(cid, { name: v.name, phone: v.phone || null, email: v.email || null, address: v.address || null });
            }}
            onUpdate={async (id, v) => {
              await updateCompanyPurchaser(cid, id, { name: v.name, phone: v.phone || null, email: v.email || null, address: v.address || null });
            }}
            onSetDefault={async (row, isDefault) => {
              await updateCompanyPurchaser(cid, row.id, { isDefault });
            }}
            onRemove={async (row) => {
              await deleteCompanyPurchaser(cid, row.id);
            }}
          />
        </>
      )}
    </Modal>
  );
}
