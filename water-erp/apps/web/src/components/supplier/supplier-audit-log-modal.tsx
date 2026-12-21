'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { Modal, NeuSelect } from '@/components/workbench';
import { getSupplierAuditLogs, type SupplierAuditLogItem } from '@/lib/api/supplier';
import { History, ChevronLeft, ChevronRight, Lock, CalendarDays, Download, Loader2, Search } from 'lucide-react';
import { SUPPLIER_STATUS_LABEL, LEVEL_LABEL } from '@water-erp/shared';
import { downloadHistoryTxt } from '@/lib/history-export';
import { toast } from 'sonner';
import { SUPPLIER_ACTION_LABELS, supplierActionLabel, REVIEW_STAGE_LABELS } from '@/lib/supplier-action-labels';

const ACTION_TONE: Record<string, string> = {
  SUPPLIER_APPROVED: 'var(--success)',
  SUPPLIER_DISABLED: 'var(--warning)',
  SUPPLIER_BLACKLIST: 'var(--danger)',
  SUPPLIER_UNBLACKLIST: 'var(--success)',
  SUPPLIER_REJECTED: 'var(--danger)',
  SUPPLIER_CHANGE_REJECTED: 'var(--danger)',
};

/** 审计详情字段 → 中文标签（2026-11-25 与后端 audit() 写入面穷举对齐；name/supplierName
 *  冗余——供应商列已展示，不在此列示）。未收录键兜底「补充信息」——新字段漏配不裸出英文。 */
const FIELD_LABELS: Record<string, string> = {
  reason: '原因',
  note: '备注',
  from: '原状态',
  field: '变更字段',
  finalGrade: '评价等级',
  projectId: '关联项目',
  before: '变更前',
  after: '变更后',
  processed: '处理数',
  updated: '更新数',
  skipped: '跳过数',
  belowMin: '低于最少标签数',
  force: '强制重算',
  stage: '审批级',
  nextStage: '流转至',
  purged: '账号清理',
  reviewReason: '评价说明',
  via: '查看渠道',
  fields: '查看字段',
};

/** 水叮当明文查看渠道标识 → 中文 */
const VIA_LABELS: Record<string, string> = {
  'assistant-supplier-detail': '水叮当问答',
};

/** 明文查看的字段路径 → 中文 */
const CONTACT_FIELD_LABELS: Record<string, string> = {
  'contacts.phone': '联系电话',
  'contacts.email': '电子邮箱',
};

/** 字段值中文化：枚举（状态/审批级/等级/渠道）转中文，数组顿号分隔，布尔转是/否。 */
function formatValue(k: string, v: unknown): string {
  if (v == null || v === '') return '—';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (k === 'from') return SUPPLIER_STATUS_LABEL[String(v)] ?? String(v);
  if (k === 'finalGrade') return LEVEL_LABEL[String(v)] ?? String(v);
  if (k === 'stage' || k === 'nextStage') return REVIEW_STAGE_LABELS[String(v)] ?? String(v);
  if (k === 'via') return VIA_LABELS[String(v)] ?? '其他渠道';
  if (k === 'fields' && Array.isArray(v)) {
    return v.map((x) => CONTACT_FIELD_LABELS[String(x)] ?? '其他字段').join('、') || '—';
  }
  if (Array.isArray(v)) return v.join('、') || '—';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** 详情展示：优先展示原因/评价等级等关键字段，其余以只读键值列示（键值均中文）。 */
function DetailLines({ item }: { item: SupplierAuditLogItem }) {
  const d = (item.details ?? {}) as Record<string, unknown>;
  // name/supplierName 是资源名，与「供应商」列重复，故剔除；仅展示有意义的补充字段。
  const keys = Object.keys(d).filter(k => k !== 'name' && k !== 'supplierName');
  if (keys.length === 0) return <span className="text-xs text-[var(--muted-foreground)]">—</span>;

  const prefer = ['reason', 'finalGrade', 'field', 'from', 'note'];
  const ordered = [...prefer.filter(k => keys.includes(k)), ...keys.filter(k => !prefer.includes(k))];
  return (
    <div className="flex flex-wrap justify-center gap-x-4 gap-y-1">
      {ordered.map(k => (
        <span key={k} className="text-xs text-[var(--muted-foreground)]">
          <span className="text-[var(--foreground)]/60">{FIELD_LABELS[k] ?? '补充信息'}</span>：
          <span className="text-[var(--foreground)]">{formatValue(k, d[k])}</span>
        </span>
      ))}
    </div>
  );
}

/** 从 ISO 时间提取本地日期 YYYY-MM-DD（以天为单位的记录维度）。 */
function localDay(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 从 ISO 时间提取本地时分 HH:mm（日期已在分组头，行内仅显示时分）。 */
function localTime(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** YYYY-MM-DD → 中文日期（如 2026-09-10 → 2026年9月10日）。 */
function dayLabel(day: string): string {
  const d = new Date(`${day}T00:00:00`);
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
}

/** txt 导出用明细串：与 DetailLines 同键序（剔除 name/supplierName 冗余），「键：值 · …」单行 */
function detailText(item: SupplierAuditLogItem): string | undefined {
  const d = (item.details ?? {}) as Record<string, unknown>;
  const keys = Object.keys(d).filter(k => k !== 'name' && k !== 'supplierName');
  if (keys.length === 0) return undefined;
  const prefer = ['reason', 'finalGrade', 'field', 'from', 'note'];
  const ordered = [...prefer.filter(k => keys.includes(k)), ...keys.filter(k => !prefer.includes(k))];
  return ordered.map(k => `${FIELD_LABELS[k] ?? '补充信息'}：${formatValue(k, d[k])}`).join(' · ');
}

export function SupplierAuditLogModal({ onClose, companyId }: { onClose: () => void; companyId?: string }) {
  const [items, setItems] = useState<SupplierAuditLogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [actionFilter, setActionFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [search, setSearch] = useState('');
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reqIdRef = useRef(0); // 请求序守卫：防抖连发/连点筛选时慢响应覆盖新结果
  const pageSize = 20;

  const doLoad = useCallback(async (p: number, action: string, df: string, dt: string, kw?: string) => {
    const rid = ++reqIdRef.current;
    setLoading(true);
    try {
      const res = await getSupplierAuditLogs({
        page: p, pageSize,
        action: action || undefined,
        dateFrom: df || undefined,
        dateTo: dt || undefined,
        search: kw || undefined,
        companyId, // 公司视野（admin 选择器上下文透传；非 admin 后端强制本公司）
      });
      if (rid !== reqIdRef.current) return;
      setItems(res.items);
      setTotal(res.total);
      setPage(res.page);
    } catch {
      if (rid !== reqIdRef.current) return;
      setItems([]);
      setTotal(0);
    } finally {
      if (rid === reqIdRef.current) setLoading(false);
    }
  }, [pageSize, companyId]);

  useEffect(() => { doLoad(1, '', '', ''); }, [doLoad]);
  useEffect(() => () => { if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current); }, []);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  /** 导出 txt（2026-11-06 用户裁定）：按当前筛选逐页拉全量（不限量），按天分段正序落档 */
  const [exporting, setExporting] = useState(false);
  const exportHistory = async () => {
    setExporting(true);
    try {
      let all: SupplierAuditLogItem[] = [];
      for (let p = 1; ; p++) {
        const r = await getSupplierAuditLogs({
          page: p, pageSize: 200,
          action: actionFilter || undefined,
          dateFrom: dateFrom || undefined,
          dateTo: dateTo || undefined,
          search: search || undefined,
          companyId,
        });
        all = all.concat(r.items);
        if (all.length >= r.total || r.items.length === 0) break;
      }
      const filterBits = [
        actionFilter ? supplierActionLabel(actionFilter) : null,
        dateFrom ? `${dateFrom} 起` : null,
        dateTo ? `${dateTo} 止` : null,
        search ? `关键词：${search}` : null,
      ].filter(Boolean).join(' · ');
      const n = downloadHistoryTxt(
        '供应商库',
        `供应商操作留痕（${filterBits ? `筛选：${filterBits}` : '全部记录'}）`,
        all.map(it => ({
          at: it.createdAt,
          operator: it.actorName,
          action: supplierActionLabel(it.action),
          subject: it.resourceName || undefined,
          detail: detailText(it),
        })),
      );
      toast.success(`已导出 ${n} 条操作记录`);
    } catch {
      toast.error('导出失败，请重试');
    }
    setExporting(false);
  };

  // 按天分组（后端已按 createdAt desc 排序，Map 保持日期从新到旧）。
  const groups = useMemo(() => {
    const map = new Map<string, SupplierAuditLogItem[]>();
    for (const it of items) {
      const day = localDay(it.createdAt);
      if (!map.has(day)) map.set(day, []);
      map.get(day)!.push(it);
    }
    return [...map.entries()];
  }, [items]);

  return (
    <Modal
      open
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <History size={16} className="text-[var(--accent)]" />
          供应商操作历史
        </span>
      }
      description="入库、评价、停用、拉黑等全部操作的不可变留痕，供审计追溯，不支持修改"
      size="2xl"
      footer={
        <div className="flex items-center justify-between w-full">
          <span className="text-xs text-[var(--muted-foreground)] flex items-center gap-1">
            <Lock size={11} />只读记录 · 共 {total} 条
          </span>
          <button onClick={onClose} className="neu-btn-soft">关闭</button>
        </div>
      }
    >
      <div className="space-y-3">
        {/* 筛选：操作类型 + 日期范围 */}
        <div className="wb-toolbar !px-3 !py-2 flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-semibold text-[var(--muted-foreground)]">操作类型</span>
          <NeuSelect
            value={actionFilter}
            onChange={e => { const v = e.target.value; setActionFilter(v); doLoad(1, v, dateFrom, dateTo); }}
            className="!h-7 !text-[11px] min-w-[130px]"
          >
            <option value="">全部</option>
            {Object.entries(SUPPLIER_ACTION_LABELS).map(([key, label]) => (
              <option key={key} value={key}>{label}</option>
            ))}
          </NeuSelect>

          <span className="text-[11px] font-semibold text-[var(--muted-foreground)] flex items-center gap-1">
            <CalendarDays size={12} />日期
          </span>
          <input
            type="date"
            value={dateFrom}
            onChange={e => { const v = e.target.value; setDateFrom(v); doLoad(1, actionFilter, v, dateTo); }}
            className="workbench-input !w-auto !h-7 !text-[11px]"
          />
          <span className="text-[11px] text-[var(--muted-foreground)]">至</span>
          <input
            type="date"
            value={dateTo}
            onChange={e => { const v = e.target.value; setDateTo(v); doLoad(1, actionFilter, dateFrom, v); }}
            className="workbench-input !w-auto !h-7 !text-[11px]"
          />

          <div className="relative min-w-[150px] flex-1">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)]" />
            <input
              type="text"
              placeholder="搜索供应商 / 明细…"
              value={search}
              onChange={e => { const v = e.target.value; setSearch(v); if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current); searchDebounceRef.current = setTimeout(() => doLoad(1, actionFilter, dateFrom, dateTo, v), 300); }}
              className="workbench-input !h-7 !text-[11px] !pl-8"
            />
          </div>

          <button type="button" className="neu-btn-xs gap-1 shrink-0" onClick={() => void exportHistory()} disabled={exporting || total === 0}>
            {exporting ? <><Loader2 size={12} className="animate-spin" /> 导出中…</> : <><Download size={12} /> 导出 txt</>}
          </button>
        </div>

        {/* 列表（按天分组） */}
        {loading ? (
          <div className="py-12 text-center text-sm text-[var(--muted-foreground)]">加载中…</div>
        ) : items.length === 0 ? (
          <div className="py-12 text-center text-sm text-[var(--muted-foreground)]">暂无操作历史</div>
        ) : (
          <div className="neu-table-card overflow-hidden">
            <table className="workbench-table">
              <thead>
                <tr>
                  <th className="text-center">操作</th><th className="text-center">供应商</th><th className="text-center">操作人</th><th className="text-center">时间</th><th className="text-center">详情</th>
                </tr>
              </thead>
              <tbody>
                {groups.map(([day, list]) => (
                  <GroupRows key={day} day={day} list={list} />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* 分页 */}
        {total > pageSize && (
          <div className="flex items-center justify-end gap-2">
            <button onClick={() => doLoad(page - 1, actionFilter, dateFrom, dateTo, search)} disabled={page <= 1 || loading} className="neu-btn-xs gap-1">
              <ChevronLeft size={12} />上一页
            </button>
            <span className="text-xs tabular-nums text-[var(--muted-foreground)]">{page} / {totalPages}</span>
            <button onClick={() => doLoad(page + 1, actionFilter, dateFrom, dateTo, search)} disabled={page >= totalPages || loading} className="neu-btn-xs gap-1">
              下一页<ChevronRight size={12} />
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}

/** 某一天的分组：日期头行（跨列）+ 该天记录行。 */
function GroupRows({ day, list }: { day: string; list: SupplierAuditLogItem[] }) {
  return (
    <>
      <tr>
        <td colSpan={5} className="!py-2 !px-3" style={{ background: 'color-mix(in oklch, var(--accent) 4%, transparent)' }}>
          <div className="flex items-center justify-center gap-2">
            <span className="text-[11px] font-extrabold uppercase tracking-[0.06em] text-[var(--foreground)]">{dayLabel(day)}</span>
            <span className="text-[10px] tabular-nums text-[var(--muted-foreground)]">{list.length} 条</span>
          </div>
        </td>
      </tr>
      {list.map(it => {
        const tone = ACTION_TONE[it.action] || 'var(--foreground)';
        return (
          <tr key={it.id}>
            <td className="text-center">
              <span className="rounded px-2 py-0.5 text-[10px] font-bold whitespace-nowrap"
                style={{ color: tone, backgroundColor: `color-mix(in_oklch,${tone}_12%,transparent)` }}>
                {supplierActionLabel(it.action)}
              </span>
            </td>
            <td className="text-center text-sm">{it.resourceName || '—'}</td>
            <td className="text-center text-sm">{it.actorName}</td>
            <td className="text-center text-xs tabular-nums text-[var(--muted-foreground)] whitespace-nowrap">{localTime(it.createdAt)}</td>
            <td className="text-center"><DetailLines item={it} /></td>
          </tr>
        );
      })}
    </>
  );
}
