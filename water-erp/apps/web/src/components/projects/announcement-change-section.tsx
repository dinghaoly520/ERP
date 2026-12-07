'use client';

/**
 * 「采购/招标公告」变更区（2026-12-07 spec 2026-12-07-announcement-change-panel-design）。
 * 03「采购文件」步骤卡内容下方追加：当前轮已发布采购公告后出现——只读罗列编写时填的
 * 全部字段（值=原发布值+已生效变更覆盖），「变更公告内容」进入编辑，保存即自动 diff
 * 生成正式公文表述变更内容并拉起变更公告发布向导（发布优先：不发出去不算完成，原公告
 * 数据永不动）。铁律：公告区改了必发变更公告。
 */
import { useEffect, useMemo, useState } from 'react';
import { Megaphone, PenLine, X } from 'lucide-react';
import { toast } from 'sonner';
import { listAnnouncements } from '@/lib/api/announcement';
import { listChanges, type ProjectChangeRecord } from '@/lib/api/project-changes';
import { formalChangeLine, formalChangeContent } from '@/lib/change-content';
import { cnToDatetimeLocal, localInputToIso } from './change-modal';
import type { ProjectManagementItem } from '@/lib/types/project-management';

/** 公告区回传面板的上下文（与 ChangeModal.onRegistered 的 ctx 同构——面板共用同一开向导路径） */
export type AnnouncementChangeStartCtx = {
  category: 'change_notice';
  round: number;
  reason: string;
  changeContent: string;
};
/** 发布优先的待补登记载荷（公告发布成功后 registerChange） */
export type AnnouncementChangePending = { type: 'CHANGE'; reason: string; fields: Record<string, string> };

type Props = {
  project: ProjectManagementItem;
  /** 该轮采购方式（直接采购族显示「采购时间」字段） */
  method: string;
  /** 编辑入口锁定（开标确认后/旧轮/只读视野） */
  locked: boolean;
  lockText?: string;
  onStartChange: (ctx: AnnouncementChangeStartCtx, pending: AnnouncementChangePending) => void;
};

/** 展示字段（顺序=公告表单观感）：route=ANN 走公告字段注册表（from=公告 metadata）；
 *  PMI=与项目字段同键路由（项目名称→title、开标时间→bidOpeningTime，复用既有登记路径） */
type DisplayField = { field: string; label: string; kind: 'text' | 'number' | 'datetime' | 'area'; route: 'ANN' | 'PMI'; fullRow?: boolean };
const DISPLAY_FIELDS: DisplayField[] = [
  { field: 'projectName', label: '项目名称', kind: 'text', route: 'PMI' },
  { field: 'maxPriceNumeric', label: '预算金额（元）', kind: 'number', route: 'ANN' },
  { field: 'scheduleRequirements', label: '工期要求', kind: 'area', route: 'ANN', fullRow: true },
  { field: 'registrationMethod', label: '报名方式及条件', kind: 'area', route: 'ANN', fullRow: true },
  { field: 'announcementStart', label: '公示期限（起）', kind: 'datetime', route: 'ANN' },
  { field: 'announcementEnd', label: '公示期限（止）', kind: 'datetime', route: 'ANN' },
  { field: 'bidOpeningTime', label: '开标时间', kind: 'datetime', route: 'PMI' },
  { field: 'openingLocation', label: '开标地点', kind: 'text', route: 'ANN' },
  { field: 'contactName', label: '联系人', kind: 'text', route: 'ANN' },
  { field: 'contactPhone', label: '联系电话', kind: 'text', route: 'ANN' },
  { field: 'contactEmail', label: '邮箱', kind: 'text', route: 'ANN' },
  { field: 'supervisionDepartment', label: '监督部门', kind: 'text', route: 'ANN' },
  { field: 'supervisionAddress', label: '监督地址', kind: 'text', route: 'ANN' },
  { field: 'supervisionContact', label: '监督联系人', kind: 'text', route: 'ANN' },
  { field: 'supervisionPhone', label: '监督电话', kind: 'text', route: 'ANN' },
];
const DIRECT_FAMILY = ['直接采购', '单一来源', '单一来源采购'];
/** 直接采购族的「采购时间」插在公示期限前（单一来源公告用 procurementTime 表述采购时刻） */
function displayFieldsFor(method: string): DisplayField[] {
  if (!DIRECT_FAMILY.includes(method)) return DISPLAY_FIELDS;
  const i = DISPLAY_FIELDS.findIndex(f => f.field === 'announcementStart');
  return [
    ...DISPLAY_FIELDS.slice(0, i),
    { field: 'procurementTime', label: '采购时间', kind: 'datetime', route: 'ANN' },
    ...DISPLAY_FIELDS.slice(i),
  ];
}

/** datetime-local（YYYY-MM-DDTHH:mm，+08 墙钟）→ 中文「YYYY年M月D日 HH:mm」；
 *  纯日期省时分。字符串直解不穿 Date（服务器/浏览器时区都无关） */
function cnFromLocal(v: string): string {
  const m = (v ?? '').match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/);
  if (!m) return v ?? '';
  const [, y, mo, d, h, mi] = m;
  return `${y}年${parseInt(mo, 10)}月${parseInt(d, 10)}日${h ? ` ${h}:${mi}` : ''}`;
}

/** 最新生效值：已登记变更（含 ANN 字段）按轮次取最新 to 覆盖，未覆盖回落原发布值 */
function overlayValue(field: string, changes: ProjectChangeRecord[], meta: Record<string, unknown>): string {
  for (const r of changes) { // listChanges 已按 round 倒序
    const hit = (r.changeset ?? []).find((c: { field: string }) => c.field === field);
    if (hit) return String((hit as { to?: string }).to ?? '');
  }
  const v = meta[field];
  return v == null ? '' : String(v);
}

export function AnnouncementChangeSection({ project, method, locked, lockText, onStartChange }: Props) {
  // undefined=加载中；null=当前轮未发布采购公告（不渲染本区）
  const [ann, setAnn] = useState<{ publishDate: string | null; metadata: Record<string, unknown> } | null | undefined>(undefined);
  const [changes, setChanges] = useState<ProjectChangeRecord[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const fields = useMemo(() => displayFieldsFor(method), [method]);

  useEffect(() => {
    let alive = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 挂载按项目拉公告与变更流水（异步载入）；置空防换项目残留上一项目的数据
    setAnn(undefined);
    setChanges(null);
    Promise.all([
      listAnnouncements({ type: 'BID_NOTICE', status: 'PUBLISHED', pageSize: 100 })
        .then(res => {
          const list = (res.items ?? []) as Array<{ relatedProjectCode?: string; publishDate?: string; metadata?: Record<string, unknown> }>;
          const src = list
            .filter(x => project.projectCode && x.relatedProjectCode === project.projectCode)
            .sort((x, y) => new Date(y.publishDate ?? 0).getTime() - new Date(x.publishDate ?? 0).getTime())[0];
          return src ? { publishDate: src.publishDate ?? null, metadata: src.metadata ?? {} } : null;
        }),
      listChanges(project.id).catch(() => [] as ProjectChangeRecord[]),
    ])
      .then(([a, cs]) => { if (alive) { setAnn(a); setChanges(cs); } })
      .catch(() => { if (alive) setAnn(null); });
    return () => { alive = false; };
  }, [project.id, project.projectCode]);

  if (ann === undefined || changes === null) return null; // 加载中不占位（避免闪空壳）
  if (ann === null) return null; // 未发布采购公告——本区不出现（spec §2 出现条件）

  /** 字段当前生效值（展示态） */
  const currentOf = (f: DisplayField): string => {
    if (f.field === 'projectName') return project.title || '';
    if (f.field === 'bidOpeningTime') return (project.bidOpeningTime as string | null) ?? '';
    return overlayValue(f.field, changes, ann.metadata);
  };

  const startEdit = () => {
    const v: Record<string, string> = {};
    for (const f of fields) {
      const cur = currentOf(f);
      v[f.field] = f.field === 'bidOpeningTime' ? cnToDatetimeLocal(cur) : cur;
    }
    setValues(v);
    setReason('');
    setEditing(true);
  };

  /** 编辑态 → 展示口径（日期转中文）——diff 与变更内容同口径 */
  const editedDisplay = (f: DisplayField): string => {
    const v = (values[f.field] ?? '').trim();
    if (!v) return '';
    return f.kind === 'datetime' && f.route === 'ANN' ? cnFromLocal(v)
      : f.field === 'bidOpeningTime' ? cnFromLocal(v)
      : v;
  };

  const save = () => {
    const trimmedReason = reason.trim();
    if (!trimmedReason) { toast.error('请填写变更理由'); return; }
    const lines: string[] = [];
    const payload: Record<string, string> = {};
    for (const f of fields) {
      const before = currentOf(f);
      const after = editedDisplay(f);
      if (before === after) continue;
      lines.push(formalChangeLine(f.label, before, after));
      // 提交键：PMI 路由字段按后端注册表键（title/bidOpeningTime，开标时间提交 +08 ISO）；
      // ANN 字段提交 datetime-local 原串（后端按 +08 墙钟解释留痕）
      if (f.field === 'projectName') payload.title = (values.projectName ?? '').trim();
      else if (f.field === 'bidOpeningTime') payload.bidOpeningTime = localInputToIso((values.bidOpeningTime ?? '').trim());
      else payload[f.field] = (values[f.field] ?? '').trim();
    }
    if (lines.length === 0) { toast.error('所填内容与当前公告一致，无变更可提交'); return; }
    const nextRound = (changes[0]?.round ?? 0) + 1;
    onStartChange(
      { category: 'change_notice', round: nextRound, reason: trimmedReason, changeContent: formalChangeContent(lines) },
      { type: 'CHANGE', reason: trimmedReason, fields: payload },
    );
    setEditing(false);
  };

  const pendingPublish = changes.find(r => r.type === 'CHANGE' && r.needsAnnouncement && !r.announcementId) ?? null;

  return (
    <div className="rounded-[20px] p-5 space-y-4"
      style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)' }}>
      {/* 区头：状态行 + 操作 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px]"
            style={{ background: 'color-mix(in oklch, var(--stage-announce, var(--accent)) 14%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.65)' }}>
            <Megaphone size={15} className="text-[var(--accent)]" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-bold tracking-[-0.02em] text-[var(--foreground)]">采购/招标公告</div>
            <div className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">
              已发布
              {ann.publishDate ? ` · ${new Date(ann.publishDate).toLocaleDateString('zh-CN')}` : ''}
              {changes.length > 0 ? ` · 已变更 ${changes.filter(r => r.type === 'CHANGE').length} 轮` : ''}
            </div>
          </div>
        </div>
        {editing ? (
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setEditing(false)} className="neu-btn-soft !px-3 !py-1.5 !text-[11px]"><X size={12} />取消编辑</button>
            <button type="button" onClick={save} className="neu-btn-primary !h-[34px] !text-xs"><PenLine size={13} />生成变更并发布公告</button>
          </div>
        ) : (
          <button type="button" onClick={startEdit} disabled={locked} title={locked ? lockText : undefined}
            className="neu-btn-soft !h-[34px] !text-xs disabled:opacity-50">
            <PenLine size={13} />变更公告内容
          </button>
        )}
      </div>

      {pendingPublish && !editing && (
        <div className="rounded-lg px-3 py-2 text-[11px] font-semibold leading-5"
          style={{ background: 'color-mix(in oklch, var(--warning) 10%, transparent)', color: 'var(--warning)' }}>
          第 {pendingPublish.round} 轮变更已登记、公告待发布——请先在标题栏「变更 / 补遗」的记录中补发，再发起新一轮变更。
        </div>
      )}

      {/* 字段罗列：只读态 / 编辑态 */}
      {editing ? (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {fields.map(f => (
              <label key={f.field} className={`space-y-1 ${f.fullRow || f.kind === 'area' ? 'sm:col-span-2' : ''}`}>
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">{f.label}</span>
                {f.kind === 'area' ? (
                  <textarea value={values[f.field] ?? ''} onChange={e => setValues(v => ({ ...v, [f.field]: e.target.value }))} className="neu-input h-20 resize-y" />
                ) : f.kind === 'datetime' ? (
                  <input type="datetime-local" value={values[f.field] ?? ''} onChange={e => setValues(v => ({ ...v, [f.field]: e.target.value }))} className="neu-input" />
                ) : (
                  <input type={f.kind === 'number' ? 'number' : 'text'} value={values[f.field] ?? ''} onChange={e => setValues(v => ({ ...v, [f.field]: e.target.value }))} className="neu-input" />
                )}
              </label>
            ))}
          </div>
          <label className="block space-y-1">
            <span className="text-xs font-semibold text-[var(--muted-foreground)]">变更理由 <span className="text-[var(--danger)]">*</span></span>
            <textarea value={reason} onChange={e => setReason(e.target.value)} className="neu-input h-16 resize-y" placeholder="本次变更公告字段的原因（必填，随变更记录与公告留痕）" />
          </label>
          <p className="text-[11px] leading-5 text-[var(--muted-foreground)]">
            保存后将生成变更内容并进入变更公告发布——原公告不作改动，变更以变更公告形式发布；发布前可取消（取消即放弃本次修改）。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
          {fields.map(f => {
            const v = currentOf(f);
            return (
              <div key={f.field} className={`flex min-w-0 items-baseline gap-2 ${f.fullRow || f.kind === 'area' ? 'sm:col-span-2' : ''}`}>
                <span className="shrink-0 text-xs font-semibold text-[var(--muted-foreground)]">{f.label}</span>
                <span className={`min-w-0 flex-1 text-[13px] leading-6 ${v ? 'text-[var(--foreground)]' : 'text-[var(--muted-foreground)]'}`}>
                  {v || '—'}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
