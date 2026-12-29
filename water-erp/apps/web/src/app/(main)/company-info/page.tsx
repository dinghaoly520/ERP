'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  Building2,
  Info,
  Loader2,
  MapPin,
  Save,
  ShieldAlert,
  UserRound,
} from 'lucide-react';
import { EntryListCard } from '@/components/company/company-entry-list-card';
import { MonitoredAddressBadge, OpeningLocationInput } from '@/components/opening-location-input';
import {
  createPlace,
  createPurchaser,
  createSupervision,
  deletePlace,
  deletePurchaser,
  deleteSupervision,
  fetchMyCompanyInfo,
  updateMyCompanyInfo,
  updatePlace,
  updatePurchaser,
  updateSupervision,
  type CompanyInfo,
  type CompanyPlaceEntry,
  type CompanyPurchaserEntry,
  type CompanySupervisionEntry,
} from '@/lib/api/company-info';
import { userFacingMessage } from '@water-erp/client';

/* ═══════════════════════════════════════════════════════════════
   公司信息管理（2026-10-10 条目化；2026-11-06 版式重设计）
   leader 维护：基本信息（名称/简称/编码）+ 三类条目列表——
   采购人（姓名/电话/邮箱/地址，地址 2026-10-21 自公司级迁为条目级）/
   开标地点 / 监督举报（均为多条目、单默认）。
   默认条目用于采购文件编写进入预填；编写时可点对应按钮改选其他条目。
   版式：hero 下方 neu-segment 四分区单区聚焦（与供应商详情分区同款），
   保存按钮随表单（标题栏不再放全局保存）。
   ═══════════════════════════════════════════════════════════════ */

const SECTIONS = [
  { key: 'basic', label: '基本信息' },
  { key: 'places', label: '开标地点' },
  { key: 'supervision', label: '监督举报' },
  { key: 'purchasers', label: '采购人' },
] as const;

type SectionKey = (typeof SECTIONS)[number]['key'];

/* EntryListCard 已抽取共享（2026-10-12）：admin 账号管理弹窗内的公司编辑窗口同源复用，
   组件见 @/components/company/company-entry-list-card */
export default function CompanyInfoPage() {
  const [info, setInfo] = useState<CompanyInfo | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [purchasers, setPurchasers] = useState<CompanyPurchaserEntry[]>([]);
  const [places, setPlaces] = useState<CompanyPlaceEntry[]>([]);
  const [supervisions, setSupervisions] = useState<CompanySupervisionEntry[]>([]);
  const [section, setSection] = useState<SectionKey>('basic');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchMyCompanyInfo();
      if (!data) throw new Error('所属公司数据异常，请联系管理员处理');
      setInfo(data);
      setPurchasers(data.purchasers ?? []);
      setPlaces(data.places ?? []);
      setSupervisions(data.supervisionProfiles ?? []);
      setForm({
        name: data.name ?? '',
        shortName: data.shortName ?? '',
        code: data.code ?? '',
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    if (!info) return;
    if (!form.name.trim()) {
      toast.error('公司名称不能为空');
      return;
    }
    setSaving(true);
    try {
      const saved = await updateMyCompanyInfo({
        name: form.name,
        shortName: form.shortName,
        code: form.code,
      });
      setInfo(saved);
      // 保存后按服务端归一值回填表单（编码大写归一等），否则表单停留手输形态、脏判定不复位
      setForm({
        name: saved.name ?? '',
        shortName: saved.shortName ?? '',
        code: saved.code ?? '',
      });
      // 改码联动报告（2026-10-12 方案2）：编码变化时后端同步重写在办项目编号链
      const renamed = saved.codeCascade?.renamed?.length ?? 0;
      const skipped = saved.codeCascade?.skipped?.length ?? 0;
      if (renamed > 0 || skipped > 0) {
        toast.success(`公司信息已保存，${renamed} 个进行中项目的编号已同步更新`);
        if (skipped > 0) {
          toast.warning(`另有 ${skipped} 个进行中项目因目标编号被占用未跟随，已保留原编号`);
        }
      } else {
        toast.success('公司信息已保存，后续采购文件与公告编写将按此带入');
      }
    } catch (e) {
      toast.error(userFacingMessage(e, '保存失败'));
    } finally {
      setSaving(false);
    }
  };

  const set = (key: string, value: string) => setForm((prev) => ({ ...prev, [key]: value }));

  const reloadEntries = useCallback(async () => {
    try {
      const data = await fetchMyCompanyInfo();
      setPurchasers(data.purchasers ?? []);
      setPlaces(data.places ?? []);
      setSupervisions(data.supervisionProfiles ?? []);
    } catch {
      /* 刷新失败不打断页面，下次操作自然重试 */
    }
  }, []);

  if (loading) {
    return (
      <div className="flex min-h-[360px] items-center justify-center">
        <div className="inline-flex items-center gap-3 text-sm text-[var(--muted-foreground)]">
          <Loader2 size={18} className="animate-spin" />
          正在加载公司信息…
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="neu-card p-6 text-center">
        <ShieldAlert size={22} className="mx-auto mb-2 text-[var(--warning)]" />
        <div className="text-sm font-medium text-[var(--foreground)]">{error}</div>
        <div className="mt-1 text-xs text-[var(--muted-foreground)]">
          请联系管理员（账号管理 → 公司信息管理）为账号归属公司后再维护
        </div>
      </div>
    );
  }

  const sectionCounts: Record<Exclude<SectionKey, 'basic'>, number> = {
    places: places.length,
    supervision: supervisions.length,
    purchasers: purchasers.length,
  };
  // 基本信息有改动才出保存按钮（2026-12-17 用户裁定「不要常驻且随时可以点击」）；
  // 保存成功后 save() 已按服务端归一值回填表单，脏判定随之复位、按钮收起
  const basicDirty = info != null && (
    (form.name ?? '') !== (info.name ?? '')
    || (form.shortName ?? '') !== (info.shortName ?? '')
    || (form.code ?? '') !== (info.code ?? '')
  );

  return (
    <div className="flex flex-col gap-5">
      {/* ══════ page-hero（保存随表单走；标题栏动作区已清空——2026-12-17 用户裁定删「刷新」按钮） ══════ */}
      <div className="page-hero">
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon">
              <Building2 size={17} />
            </div>
            <div>
              <div className="page-hero__title">公司信息管理</div>
              <div className="page-hero__sub">
                维护本公司基本信息、开标地点、监督举报与采购人，编写采购文件时自动带入
              </div>
            </div>
          </div>
        </div>
        <div className="page-hero__divider" />
      </div>

      {/* ══════ 分区切换（2026-11-06 重设计）：hero 下方独立工具行，与供应商详情分区同款 neu-segment ══════ */}
      <div className="flex flex-wrap items-center gap-3">
        <div
          className="neu-segment"
          role="group"
          aria-label="公司信息分区"
          data-count="4"
          data-index={String(Math.max(0, SECTIONS.findIndex((s) => s.key === section)))}
        >
          <span className="neu-segment-thumb" aria-hidden="true" />
          {SECTIONS.map((s) => (
            <button
              key={s.key}
              type="button"
              className="neu-segment-btn"
              aria-pressed={section === s.key}
              onClick={() => setSection(s.key)}
            >
              {s.label}
              {s.key !== 'basic' && sectionCounts[s.key] > 0 && (
                <span className="neu-segment-count">{sectionCounts[s.key]}</span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* ══════ 基本信息（2026-12-17 用户裁定：名称与统一社会信用代码只读；编码可改，保存随表单） ══════ */}
      {section === 'basic' && (
        <div className="neu-card p-5">
          <div className="flex items-center gap-2.5">
            <span className="wb-icon-well wb-icon-well--sm">
              <Info size={14} strokeWidth={1.7} />
            </span>
            <span className="text-sm font-semibold text-[var(--foreground)]">基本信息</span>
          </div>
          <p className="mb-4 mt-1.5 text-xs leading-5 text-[var(--muted-foreground)]">
            公司编码是项目编号的开头段，各家公司不能相同。
          </p>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">公司名称</span>
              <input
                type="text"
                value={form.name ?? ''}
                disabled
                className="workbench-input w-full cursor-not-allowed opacity-80"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">统一社会信用代码</span>
              <input
                type="text"
                value={info?.creditCode ?? ''}
                disabled
                placeholder="—（名单外公司无代码）"
                className="workbench-input w-full cursor-not-allowed opacity-80 font-mono"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">公司简称</span>
              <input
                type="text"
                value={form.shortName ?? ''}
                onChange={(e) => set('shortName', e.target.value)}
                placeholder="例如：设计公司"
                className="workbench-input w-full"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">公司编码</span>
              <input
                type="text"
                value={form.code ?? ''}
                onChange={(e) => set('code', e.target.value)}
                placeholder="例如：SWHI（留空则用 SW）"
                className="workbench-input w-full font-mono"
                title="项目编号首段（编号格式：公司编码-方式前缀-日期序号，全局唯一）；修改将同步更新本公司进行中项目编号，归档/回收项目不动。大写字母/数字，≤20 字符" /* copy-lint-allow: 输入框的格式与联动说明放悬浮提示，可见处有标签「公司编码」与占位示例（原行在基线，本次只改术语） */
              />
            </label>
          </div>
          {basicDirty && (
            <div className="mt-4 flex justify-end">
              <button type="button" onClick={() => void save()} disabled={saving} className="neu-btn-primary !h-9 !text-xs shrink-0">
                {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                {saving ? '保存中…' : '保存基本信息'}
              </button>
            </div>
          )}
        </div>
      )}

      {/* ══════ 开标地点条目（2026-12-29 监控地点联动：地址输入识别内置监控地点——空值出候选、相似出「采用」、
             精确命中行内出「视频监控」红标；徽标与监控闸同尺，只认精确匹配） ══════ */}
      {section === 'places' && (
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
          entries={places}
          onReload={reloadEntries}
          onCreate={async (v) => {
            await createPlace({ address: v.address });
          }}
          onUpdate={async (id, v) => {
            await updatePlace(id, { address: v.address });
          }}
          onSetDefault={async (row, isDefault) => {
            await updatePlace(row.id, { isDefault });
          }}
          onRemove={async (row) => {
            await deletePlace(row.id);
          }}
        />
      )}

      {/* ══════ 监督举报条目 ══════ */}
      {section === 'supervision' && (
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
          entries={supervisions}
          onReload={reloadEntries}
          onCreate={async (v) => {
            await createSupervision({
              contact: v.contact,
              department: v.department || null,
              address: v.address || null,
              phone: v.phone || null,
            });
          }}
          onUpdate={async (id, v) => {
            await updateSupervision(id, {
              contact: v.contact,
              department: v.department || null,
              address: v.address || null,
              phone: v.phone || null,
            });
          }}
          onSetDefault={async (row, isDefault) => {
            await updateSupervision(row.id, { isDefault });
          }}
          onRemove={async (row) => {
            await deleteSupervision(row.id);
          }}
        />
      )}

      {/* ══════ 采购人条目（姓名/电话/邮箱/地址——2026-10-21 地址自公司级迁为条目级，即时保存） ══════ */}
      {section === 'purchasers' && (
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
          entries={purchasers}
          onReload={reloadEntries}
          onCreate={async (v) => {
            await createPurchaser({ name: v.name, phone: v.phone || null, email: v.email || null, address: v.address || null });
          }}
          onUpdate={async (id, v) => {
            await updatePurchaser(id, { name: v.name, phone: v.phone || null, email: v.email || null, address: v.address || null });
          }}
          onSetDefault={async (row, isDefault) => {
            await updatePurchaser(row.id, { isDefault });
          }}
          onRemove={async (row) => {
            await deletePurchaser(row.id);
          }}
        />
      )}

    </div>
  );
}
