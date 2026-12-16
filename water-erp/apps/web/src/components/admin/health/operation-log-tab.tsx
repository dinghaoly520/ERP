'use client';

import { useEffect, useState, useRef } from 'react';
import { AlertTriangle, ChevronLeft, ChevronRight, Download, Loader2, RefreshCw, RotateCcw, ScrollText, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import { fetchOperationLogs, type OperationLogRow } from '@/lib/api/operation-log';
import { TableSkeleton, NeuSelect, DatetimeInput } from '@/components/workbench';
import { downloadOperationLogTxt } from '@/lib/history-export';
import { ROLE_LABELS } from '@/lib/role-labels';
import {
  EMPTY_OPERATION_LOG_FILTERS, OPERATION_LOG_COLUMNS, PORTAL_OPTIONS,
  buildOperationLogParams, portalNameOf, projectOf, roleLabelOf, type OperationLogFilters,
} from '@/lib/operation-log-view';
import { OperationLogTableRow } from './operation-log-row';
import { userFacingMessage } from '@water-erp/client';

/* ═══════════════════════════════════════════════════════════════
   系统健康 · 操作日志 Tab（2026-10-30 自 /admin/operation-log 平移）
   办法第42条法定留存的 OperationLog 全量查询（admin）——wb-toolbar + neu-table-card
   懒加载：首次激活（active=true）才发起查询；非激活 CSS 隐藏保持筛选状态
   任务 11 改造：六列布局（操作/用户/来源/状态/耗时/时间）+ 中文角色/动作 +
   请求号复制 + IP/只看失败/只看写操作三新筛选——展示口径见 lib/operation-log-view
   ═══════════════════════════════════════════════════════════════ */

const STATUS_CLASS_CN: Record<string, string> = {
  success: '成功（2xx/3xx）', client: '客户端错误（4xx）', server: '服务端错误（5xx）',
};

export function OperationLogTab({ active }: { active: boolean }) {
  const [filters, setFilters] = useState<OperationLogFilters>(EMPTY_OPERATION_LOG_FILTERS);
  const loadReqIdRef = useRef(0);
  const [rows, setRows] = useState<OperationLogRow[]>([]);
  const [total, setTotal] = useState(0);
  // 初始即 true：首次激活前隐藏无所谓，激活瞬间直接骨架屏（防「暂无记录」闪一帧）
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(50);
  const [offset, setOffset] = useState(0);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [armed, setArmed] = useState(false);

  // 普通函数（每渲染重建）直接读当前 state——useCallback([]) 会冻结首渲染的 filters，
  // 导致翻页/提交时丢筛选条件（浏览器实测：statusClass=client 后翻页查询变裸查询）
  async function load(opts?: { limit?: number; offset?: number; filters?: OperationLogFilters }) {
    const lim = opts?.limit ?? limit;
    const off = opts?.offset ?? offset;
    const f = opts?.filters ?? filters;
    const rid = ++loadReqIdRef.current; // R7-4② 请求序守卫
    setLoading(true);
    setError(null);
    try {
      const r = await fetchOperationLogs(buildOperationLogParams(f, lim, off));
      if (rid !== loadReqIdRef.current) return;
      setRows(r.items);
      setTotal(r.total);
      setLimit(lim);
      setOffset(off);
      setExpandedId(null);
    } catch (e) {
      if (rid !== loadReqIdRef.current) return;
      setError(userFacingMessage(e, '查询失败'));
    } finally {
      setLoading(false);
    }
  }

  // 懒加载：首次激活才取数；之后筛选变化由 applyFilter/表单提交显式触发
  useEffect(() => { if (active) setArmed(true); }, [active]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (armed) void load({ offset: 0 }); }, [armed]);

  /** 导出 txt（2026-11-09 操作历史统一配下载）：按当前筛选逐页拉全量（100/页上限），
   *  超 5000 条截取最近段并提示收窄筛选——防无筛选全量 8 万+条的巨量导出 */
  const [exporting, setExporting] = useState(false);
  const EXPORT_CAP = 5000;
  async function exportLogs() {
    setExporting(true);
    try {
      let all: OperationLogRow[] = [];
      for (;;) {
        const r = await fetchOperationLogs(buildOperationLogParams(filters, 100, all.length));
        all = all.concat(r.items);
        if (r.items.length === 0 || all.length >= r.total || all.length >= EXPORT_CAP) break;
      }
      const truncated = all.length >= EXPORT_CAP && total > all.length ? EXPORT_CAP : undefined;
      const scope = [
        filters.portal ? `门户：${portalNameOf({ portal: filters.portal, meta: null }) ?? filters.portal}` : null,
        filters.role ? `角色：${roleLabelOf(filters.role)}` : null,
        filters.username.trim() ? `操作人：${filters.username.trim()}` : null,
        filters.ip.trim() ? `IP：${filters.ip.trim()}` : null,
        filters.failed ? '只看失败' : null,
        filters.writesOnly ? '只看写操作' : null,
        filters.includeAnonymous ? '含匿名公开读' : null,
        filters.method ? `方法：${filters.method}` : null,
        filters.statusClass ? `状态：${STATUS_CLASS_CN[filters.statusClass] ?? filters.statusClass}` : null,
        filters.keyword.trim() ? `关键词：${filters.keyword.trim()}` : null,
        filters.startTime || filters.endTime ? `时间：${filters.startTime ? new Date(filters.startTime).toLocaleString('zh-CN', { hour12: false }) : '…'} ～ ${filters.endTime ? new Date(filters.endTime).toLocaleString('zh-CN', { hour12: false }) : '…'}` : null,
      ].filter(Boolean).join(' · ') || '全部记录（无筛选）';
      const n = downloadOperationLogTxt(scope, all.map(r => ({
        at: r.createdAt,
        operator: r.displayName || r.username || undefined,
        role: r.role ? roleLabelOf(r.role) : null,
        portal: r.portal,
        method: r.method,
        path: r.path,
        query: r.query,
        statusCode: r.statusCode,
        durationMs: r.durationMs,
        ip: r.ipAddress,
        action: r.meta?.action ?? null,
        requestId: r.meta?.requestId ?? null,
        project: projectOf(r),
      })), truncated);
      toast.success(truncated ? `已导出最近 ${n} 条（共 ${total} 条，请收窄筛选后导出完整）` : `已导出 ${n} 条操作日志`);
    } catch {
      toast.error('导出失败，请重试');
    }
    setExporting(false);
  }

  /** 下拉即筛选（传值避免 setState 异步导致用旧值） */
  function applyFilter<K extends keyof OperationLogFilters>(key: K, value: OperationLogFilters[K]) {
    const next = { ...filters, [key]: value };
    setFilters(next);
    void load({ offset: 0, filters: next });
  }

  function reset() {
    setFilters(EMPTY_OPERATION_LOG_FILTERS);
    void load({ offset: 0, filters: EMPTY_OPERATION_LOG_FILTERS });
  }

  const page = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  // 「有筛选」= 非空串或开关为真（布尔开关：只看失败/只看写操作/含匿名公开读）
  const hasFilters = Object.values(filters).some((v) => (typeof v === 'boolean' ? v : v !== ''));

  return (
    <div className="space-y-5">
      {/* ═══ 工具栏（筛选，wb-toolbar 弹性换行）═══ */}
      <form className="wb-toolbar gap-2" onSubmit={(e) => { e.preventDefault(); void load({ offset: 0 }); }}>
        <div className="relative min-w-[160px] xl:min-w-[220px] flex-1">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)] z-10" />
          <input
            className="neu-input neu-input-sm !pl-9" placeholder="关键词（路径 / 查询串 / 项目）"
            value={filters.keyword}
            onChange={(e) => setFilters({ ...filters, keyword: e.target.value })}
          />
          {filters.keyword && (
            <button type="button" onClick={() => setFilters({ ...filters, keyword: '' })} aria-label="清除关键词"
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-[var(--muted-foreground)] z-10">
              <X size={14} />
            </button>
          )}
        </div>
        <input
          className="workbench-input workbench-input-sm !w-auto min-w-[130px]" placeholder="姓名 / 账号（精确）"
          value={filters.username}
          onChange={(e) => setFilters({ ...filters, username: e.target.value })}
        />
        <input
          className="workbench-input workbench-input-sm !w-auto min-w-[120px]" placeholder="IP（精确）"
          value={filters.ip}
          onChange={(e) => setFilters({ ...filters, ip: e.target.value })}
        />
        <NeuSelect className="workbench-input-sm min-w-[110px]" value={filters.portal} onChange={(e) => applyFilter('portal', e.target.value)}>
          <option value="">全部门户</option>
          {PORTAL_OPTIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </NeuSelect>
        <NeuSelect className="workbench-input-sm min-w-[100px]" value={filters.role} onChange={(e) => applyFilter('role', e.target.value)}>
          <option value="">全部角色</option>
          {(Object.keys(ROLE_LABELS) as (keyof typeof ROLE_LABELS)[]).map((r) => (
            <option key={r} value={r}>{roleLabelOf(r)}</option>
          ))}
          <option value="anonymous">匿名</option>
        </NeuSelect>
        <NeuSelect className="workbench-input-sm min-w-[96px]" value={filters.method} onChange={(e) => applyFilter('method', e.target.value)}>
          <option value="">全部方法</option>
          {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => <option key={m} value={m}>{m}</option>)}
        </NeuSelect>
        <NeuSelect className="workbench-input-sm min-w-[120px]" value={filters.statusClass} onChange={(e) => applyFilter('statusClass', e.target.value)}>
          <option value="">全部状态</option>
          <option value="success">成功 2xx/3xx</option>
          <option value="client">客户端错误 4xx</option>
          <option value="server">服务端错误 5xx</option>
        </NeuSelect>
        <span className="text-[11px] font-semibold text-[var(--muted-foreground)] flex items-center gap-1">时间</span>
        <DatetimeInput
          className="workbench-input workbench-input-sm !w-auto min-w-[168px]" title="开始时间"
          value={filters.startTime}
          onChange={(v) => setFilters({ ...filters, startTime: v })}
        />
        <span className="text-[11px] text-[var(--muted-foreground)]">至</span>
        <DatetimeInput
          className="workbench-input workbench-input-sm !w-auto min-w-[168px]" title="结束时间"
          value={filters.endTime}
          onChange={(v) => setFilters({ ...filters, endTime: v })}
        />
        <button type="button" className={`neu-btn-xs ${filters.failed ? 'is-primary' : ''}`} aria-pressed={filters.failed} onClick={() => applyFilter('failed', !filters.failed)}>
          只看失败
        </button>
        <button type="button" className={`neu-btn-xs ${filters.writesOnly ? 'is-primary' : ''}`} aria-pressed={filters.writesOnly} onClick={() => applyFilter('writesOnly', !filters.writesOnly)}>
          只看写操作
        </button>
        <button type="button" className={`neu-btn-xs ${filters.includeAnonymous ? 'is-primary' : ''}`} aria-pressed={filters.includeAnonymous} onClick={() => applyFilter('includeAnonymous', !filters.includeAnonymous)}>
          含匿名公开读
        </button>
        <div className="flex-1" />
        {hasFilters && (
          <button type="button" className="neu-btn-xs" onClick={reset} disabled={loading}>
            <RotateCcw size={13} /> 重置
          </button>
        )}
        <button type="submit" className="neu-btn-primary !h-9 !px-4" disabled={loading}>
          <Search size={14} /> 查询
        </button>
      </form>

      {/* ═══ 数据表 ═══ */}
      <div className="neu-table-card">
        <div className="neu-table-card-header flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm font-semibold tracking-wide">操作日志</span>
          <div className="flex items-center gap-3">
            <span className="text-xs text-[var(--muted-foreground)]">按监管要求留存不少于 15 年 · 命中 {total} 条</span>
            <button type="button" className="neu-btn-xs gap-1" onClick={() => void exportLogs()} disabled={exporting || total === 0}>
              {exporting ? <><Loader2 size={12} className="animate-spin" /> 导出中…</> : <><Download size={12} /> 导出 txt</>}
            </button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="neu-table w-full min-w-[900px]">
            <thead>
              <tr>
                <th className="w-9" />
                <th className="w-[280px]">操作</th>
                <th className="w-[170px]">用户</th>
                <th className="w-[140px]">来源</th>
                <th className="w-[120px]">状态</th>
                <th className="w-[76px]">耗时</th>
                <th className="w-[150px]">时间</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <OperationLogTableRow
                  key={r.id}
                  row={r}
                  expanded={expandedId === r.id}
                  onToggle={() => setExpandedId(expandedId === r.id ? null : r.id)}
                  onFilterProject={(keyword) => applyFilter('keyword', keyword)}
                />
              ))}
              {loading && rows.length === 0 && (
                <TableSkeleton cols={OPERATION_LOG_COLUMNS} rows={6} />
              )}
              {!loading && rows.length === 0 && !error && (
                <tr>
                  <td colSpan={OPERATION_LOG_COLUMNS} className="px-4 py-16">
                    <div className="flex flex-col items-center gap-3">
                      <div className="neu-icon-well flex h-14 w-14 items-center justify-center rounded-2xl">
                        <ScrollText size={22} className="text-[var(--muted-foreground)]" />
                      </div>
                      <p className="text-sm text-[var(--muted-foreground)]">暂无日志记录（当前筛选条件下）</p>
                    </div>
                  </td>
                </tr>
              )}
              {error && (
                <tr>
                  <td colSpan={OPERATION_LOG_COLUMNS} className="px-4 py-16">
                    <div className="flex flex-col items-center gap-3">
                      <div className="neu-icon-well flex h-14 w-14 items-center justify-center rounded-2xl">
                        <AlertTriangle size={22} className="text-[var(--danger)]" />
                      </div>
                      <p className="text-sm font-semibold text-[var(--danger)]">{error}</p>
                      <p className="text-xs text-[var(--muted-foreground)]">非管理员账号无权查询全站操作日志（403）</p>
                      <button onClick={() => void load()} className="neu-btn-soft"><RefreshCw size={15} />刷新</button>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* ═══ 分页 ═══ */}
        <div className="neu-table-card-footer flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-xs text-[var(--muted-foreground)]">
            共 {total} 条 · 第 {page}/{totalPages} 页
          </span>
          <div className="flex items-center gap-1.5">
            <NeuSelect
              className="!h-[30px] !py-0 !text-xs"
              value={limit}
              onChange={(e) => void load({ limit: Number(e.target.value), offset: 0 })}
            >
              {[20, 50, 100].map((n) => <option key={n} value={n}>{n} 条/页</option>)}
            </NeuSelect>
            <button className="neu-btn-xs" disabled={loading || offset === 0} onClick={() => void load({ offset: Math.max(0, offset - limit) })}>
              <ChevronLeft size={13} />
            </button>
            <button className="neu-btn-xs" disabled={loading || offset + limit >= total} onClick={() => void load({ offset: offset + limit })}>
              <ChevronRight size={13} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
