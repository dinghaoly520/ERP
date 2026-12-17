'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { listExperts, setExpertAvailability, batchOperation, exportExperts, updateExpertEntryStatus, fetchExpertCompanyCounts, getExpertStatistics, clearExpertRoster } from '@/lib/api/expert';
import { exportExpertsToExcel } from '@/lib/excel-export';
import type { ExpertListItem } from '@/lib/api/expert';
import { Modal, StatusBadge, TableSkeleton, NeuSelect } from '@/components/workbench';
import { ExpertEvaluationDialog } from '@/components/expert/expert-evaluation-dialog';
import { ExpertEntryDialog } from '@/components/expert/expert-entry-dialog';
import { ExpertOperationHistory } from '@/components/expert/expert-operation-history';
import { useSort, SortableTh } from '@/lib/hooks/use-sort';
import { isGroupedCompanyView, CompanySelect, readInitialCompanyId } from '@/components/company/company-select';
import { CompanySectionHeader, buildCompanyCounts, useCompanyName } from '@/components/company/company-tag';
import { fetchCurrentUser } from '@/lib/api/auth';
import { UsersRound, PlusCircle, Search, RefreshCw, X, ChevronLeft, ChevronRight, Download, TrendingUp, Trophy, AlertTriangle, History, FileText } from 'lucide-react';
import { SpecialtyBadge } from '@/components/expert/specialty-badge';
import { LEVEL_COLOR, LEVEL_LABEL, busyStateOf, LIFECYCLE_LABELS } from '@water-erp/shared';
import { userFacingMessage } from '@water-erp/client';



/** 状态分段（2026-11-17 对齐供应商库同款单行工具行）：在库/已停用/已退库。
 *  「待审核」分区已删（2026-12-17 用户裁定）——PENDING 行仍可经 ?statusTab=PENDING
 *  URL 直达查看并「审核入库」（录入专家/CSV 导入仍先进待审核，CTS A-218 口径） */
const EXPERT_STATUS_TABS = [
  { key: 'ACTIVE', label: '在库' },
  { key: 'DISABLED', label: '已停用' },
  { key: 'RETIRED', label: '已退库' },
] as const;

/** E3（2026-11-19）：在途行 = 非 declined 邀请（婉拒不占库况，与 expert-busy-state.util
 *  派生面同语义——declined-only 在途专家此前被库页误显「已被抽取/候补待命」）。
 *  仅用于状态派生（状态列 / Hero KPI 兜底 / 清空名单 live 标记）；
 *  「参评/受邀」计数仍用全量行（受邀=分配项目总数，declined 也算受邀）。 */
const activeInFlightOf = (rows: { invitationStatus: string; expertRole?: string; project?: { stage?: string } | null }[]) =>
  rows.filter(b => b.invitationStatus !== 'declined' && ['DOWNLOAD', 'SUBMIT', 'OPENING', 'EVALUATING'].includes(b.project?.stage ?? ''));

/** 上过项目（2026-12-08 审计第 4 处）：有任一未婉拒的工作位，不论项目阶段——与清空名单的后端挡闸
 *  同口径（有则 409 EXPERT_HAS_REVIEW_HISTORY，整单拒绝）。只在清空弹窗里给「上过项目」徽标，
 *  让人提交前就看得出谁会挡；在评中的另标「在评中」。后端仍是唯一裁判——弹窗名单是打开时的快照。 */
const everBoundOf = (rows: { invitationStatus: string }[]) => rows.some(b => b.invitationStatus !== 'declined');

export default function ExpertRepositoryPage() {
  const router = useRouter();
  const [experts, setExperts] = useState<ExpertListItem[]>([]);
  const [total, setTotal] = useState(0);
  // 公司级数据隔离（2026-09-24）：admin 右上角 CompanySelect 切换视野，全部公司=按公司分组；
  // 非 admin 无选择器，后端强制本公司
  const [isAdmin, setIsAdmin] = useState(false);
  // 入库状态操作权限（R6-7 B7）：后端 @Patch(:id/status)+:id/retire 均 admin/leader——
  // 此前按钮对所有角色渲染，staff 点必 403
  const [canManageStatus, setCanManageStatus] = useState(false);
  const [companyId, setCompanyId] = useState('all');
  const [companyCounts, setCompanyCounts] = useState<Array<{ name: string; count: number }> | null>(null);
  const selectedCompanyName = useCompanyName(companyId);
  const [loading, setLoading] = useState(true);
  const [errored, setErrored] = useState(false);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState(''); // 防抖后的搜索词，驱动实际请求
  // 2026-11-16 两态裁定：状态 tab 切换（供应商库同款；?status= 深链，默认在库）。
  // PENDING 保留在白名单与类型里（分区按钮已删，见 EXPERT_STATUS_TABS 注释）——
  // 录入专家/CSV 导入落待审核后经 ?status=PENDING 直达审核入库
  const [statusTab, setStatusTab] = useState<'PENDING' | 'ACTIVE' | 'DISABLED' | 'RETIRED'>(
    (() => {
      const v = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('status') : null;
      return v === 'PENDING' || v === 'DISABLED' || v === 'RETIRED' ? v : 'ACTIVE';
    })()
  );
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 20;
  // 批量操作（2026-11-17 供应商库同款：勾选框常驻表格、选中即浮条，无独立入口按钮）
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchAction, setBatchAction] = useState<'enable' | 'disable'>('disable');
  const [batchReason, setBatchReason] = useState('');
  const [batchSaving, setBatchSaving] = useState(false);
  // 启用/停用二次确认
  const [confirmToggle, setConfirmToggle] = useState<ExpertListItem | null>(null);
  const [toggling, setToggling] = useState(false);
  // 评价弹窗（由操作列「评价」按钮触发）
  const [evalTarget, setEvalTarget] = useState<ExpertListItem | null>(null);
  // 录入专家弹窗
  const [showEntryModal, setShowEntryModal] = useState(false);
  // 一键清空专家名单（2026-11-09 用户裁定：仅删名单；同日二次裁定撤生产环境闸——全环境可用）
  const [showClearModal, setShowClearModal] = useState(false);
  const [clearText, setClearText] = useState('');
  const [clearing, setClearing] = useState(false);
  // 勾选式清空（2026-11-09 用户裁定：弹窗勾选+搜索+全选）——roster=全库名单（不随公司视图）
  const [roster, setRoster] = useState<ExpertListItem[]>([]);
  const [rosterLoading, setRosterLoading] = useState(false);
  const [rosterSearch, setRosterSearch] = useState('');
  const [rosterIds, setRosterIds] = useState<Set<string>>(new Set());
  // 操作历史抽屉（审计，只读）
  const [showHistory, setShowHistory] = useState(false);
  // 批量操作二次确认
  const [confirmBatch, setConfirmBatch] = useState(false);

  // 搜索防抖：输入即时反映在 search，300ms 后同步到 query 再触发请求
  useEffect(() => {
    const t = setTimeout(() => setQuery(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  // 搜索竞态守卫：递增 requestId，过期响应直接丢弃，避免旧结果覆盖新结果
  const loadReqIdRef = useRef(0);
  // CTS A-218/222 入库状态操作（2026-11-16 两态裁定：暂停下线；退库/恢复入库/审核入库一律事由弹窗）
  const [entryEdit, setEntryEdit] = useState<{ expert: ExpertListItem; target: 'ACTIVE' | 'RETIRED' } | null>(null);
  const [entryReason, setEntryReason] = useState('');
  const [entryBusy, setEntryBusy] = useState(false);
  const submitEntryStatus = async () => {
    if (!entryEdit || !entryReason.trim()) { toast.error('请填写事由'); return; }
    setEntryBusy(true);
    try {
      await updateExpertEntryStatus(entryEdit.expert.id, { status: entryEdit.target, reason: entryReason.trim() });
      toast.success(entryEdit.target === 'RETIRED' ? '已退库，事由已留痕' : '已恢复入库，事由已留痕');
      setEntryEdit(null); setEntryReason('');
      load(); void refreshExpStats();
    } catch (err: any) { toast.error(userFacingMessage(err, '操作失败')); }
    setEntryBusy(false);
  };
  const handleEntryStatus = (e: ExpertListItem, target: 'ACTIVE' | 'RETIRED') => {
    setEntryReason('');
    setEntryEdit({ expert: e, target });
  };

  /** 一键清空专家库名单：后端强闸（确认词 / 上过项目挡闸——只对没上过项目的专家生效），此处再兜 UI 确认词 */
  /** 打开勾选弹窗：全库名单逐页拉全（不随公司视图；上限 1000 防意外巨量） */
  const openClearModal = async () => {
    setShowClearModal(true);
    setRosterSearch(''); setRosterIds(new Set()); setClearText('');
    setRosterLoading(true);
    try {
      let all: ExpertListItem[] = [];
      for (let pg = 1; pg <= 5; pg++) {
        const r = await listExperts({ page: pg, pageSize: 200 });
        all = all.concat(r.items);
        if (all.length >= r.total || r.items.length === 0) break;
      }
      setRoster(all);
    } catch {
      toast.error('专家名单加载失败，请重试');
      setShowClearModal(false);
    } finally {
      setRosterLoading(false);
    }
  };

  /** 弹窗内搜索（客户端过滤：姓名/专业/单位/公司——全库 ≤ 数百名，即时） */
  const rosterFiltered = roster.filter(e => {
    const q = rosterSearch.trim();
    if (!q) return true;
    return [e.displayName, e.expertProfile?.specialty ?? '', e.expertProfile?.employer ?? '', e.company ?? '']
      .some(v => v.includes(q));
  });
  const allFilteredSelected = rosterFiltered.length > 0 && rosterFiltered.every(e => rosterIds.has(e.id));

  const doClearRoster = async () => {
    if (clearText !== '清空' || rosterIds.size === 0) return;
    setClearing(true);
    try {
      const r = await clearExpertRoster(clearText, [...rosterIds]);
      toast.success(`已清空专家名单 ${r.clearedExperts} 名`);
      setShowClearModal(false); setClearText(''); setRosterIds(new Set()); setRoster([]);
      load();
      refreshExpStats(); // hero 库况四联随清空归零（变更类操作后手动刷，同三审 P2-3 口径）
    } catch (e) {
      toast.error(userFacingMessage(e, '清空失败'));
    } finally {
      setClearing(false);
    }
  };

  const load = useCallback(async () => {
    const rid = ++loadReqIdRef.current;
    setLoading(true); setErrored(false);
    try {
      const res = await listExperts({ search: query || undefined, page, pageSize: PAGE_SIZE, companyId, statusTab });
      if (rid !== loadReqIdRef.current) return;
      // 兼容新旧 API 返回格式：新版返回 { total, items }，旧版返回数组
      if (Array.isArray(res)) {
        setExperts(res as any as ExpertListItem[]);
        setTotal((res as any as ExpertListItem[]).length);
      } else {
        setExperts((res as any).items || []);
        setTotal((res as any).total || 0);
      }
    } catch (err: any) {
      if (rid !== loadReqIdRef.current) return;
      setErrored(true); toast.error(userFacingMessage(err, '加载专家列表失败'));
    }
    setLoading(false);
  }, [query, page, companyId, statusTab]);
  useEffect(() => { load(); }, [load]);
  // 切 tab 回第一页（不同 tab 分页互不复用）
  useEffect(() => { setPage(1); }, [statusTab]);
  useEffect(() => { setCompanyId(readInitialCompanyId()); }, []);
  useEffect(() => { void fetchCurrentUser().then(u => { setIsAdmin(u.role === 'admin'); setCanManageStatus(u.role === 'admin' || u.role === 'leader'); }).catch(() => {}); }, []);
  // admin 全部公司视图：拉后端全量分组计数（与列表同 where），分组标题用全量口径不因分页失真
  useEffect(() => {
    if (!isAdmin || companyId !== 'all') { setCompanyCounts(null); return; }
    fetchExpertCompanyCounts({ search: query || undefined })
      .then(setCompanyCounts)
      .catch(() => setCompanyCounts(null));
  }, [isAdmin, companyId, query]);

  // 停用/启用理由（2026-11-16 两态裁定：一律必填，留痕入操作历史）
  const [toggleReason, setToggleReason] = useState('');
  const doToggle = async () => {
    if (!confirmToggle || !toggleReason.trim()) { toast.error('请填写理由'); return; }
    const target = confirmToggle;
    setToggling(true);
    try {
      await setExpertAvailability(target.id, !target.isActive, toggleReason.trim());
      toast.success(target.isActive ? '已停用' : '已启用');
      setConfirmToggle(null);
      load(); void refreshExpStats();
    } catch (err: any) { toast.error(userFacingMessage(err, '操作失败')); }
    setToggling(false);
  };

  const toggleSelect = (id: string) => setSelectedIds(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const toggleAll = () => {
    if (selectedIds.size === displayedExperts.length && displayedExperts.length > 0) setSelectedIds(new Set());
    else setSelectedIds(new Set(displayedExperts.map(e => e.id)));
  };
  const doBatch = async () => {
    if (selectedIds.size === 0) return; setBatchSaving(true);
    try {
      await batchOperation({ action: batchAction, ids: [...selectedIds], reason: batchAction === 'disable' && batchReason ? batchReason : undefined });
      toast.success(`${batchAction === 'enable' ? '启用' : '停用'} ${selectedIds.size} 位专家${batchAction === 'disable' && batchReason.trim() ? `（原因：${batchReason.trim()}）` : ''}，已记录至操作日志`);
      setConfirmBatch(false); setSelectedIds(new Set()); setBatchReason(''); load(); void refreshExpStats();
    } catch (e: any) { toast.error(userFacingMessage(e, '批量操作失败')); }
    setBatchSaving(false);
  };
  const doExport = async () => {
    try {
      const data = await exportExperts(selectedIds.size > 0 ? [...selectedIds] : undefined);
      if (!data || data.length === 0) { toast.error('无数据可导出'); return; }
      // 平铺 xlsx：列名列序与导入模板一致，可直接回导（2026-11-05 用户裁定）
      await exportExpertsToExcel(data);
      toast.success(`已导出 ${data.length} 人，格式与导入模板一致，可直接回导`);
    } catch (e: any) { toast.error(userFacingMessage(e, '导出失败')); }
  };
  const { sortKey, sortDir, toggle: sortToggle, sorted } = useSort<ExpertListItem>('displayName', 'asc');
  const filteredExperts = useMemo(() => sorted(experts), [sorted]);
  // 勾选框仅在有批量处置语义的分区渲染（在库/已停用；已退库/待审核行批量启用会铸脏态）
  const showCheckbox = statusTab === 'ACTIVE' || statusTab === 'DISABLED';

  // 分页：total 来自服务端；高级筛选无匹配时可能少于 pageSize
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const displayedExperts = filteredExperts;

  // admin 全部公司视图：当前页行按公司分组（CompanySectionHeader 台账/进度同款）；
  // 标题计数用后端全量口径（company-counts，与列表同 where），分页不失真
  const companyViewAll = isAdmin && isGroupedCompanyView(companyId);
  const expertGroups = useMemo(() => {
    if (!companyViewAll) return [];
    return buildCompanyCounts(displayedExperts.map(e => ({ company: e.company }))).map(g => ({
      name: g.name,
      fullCount: companyCounts?.find(c => c.name === g.name)?.count ?? g.count,
      items: displayedExperts.filter(e => ((e.company ?? '').trim() || '未归属') === g.name),
    }));
  }, [companyViewAll, displayedExperts, companyCounts]);

  // 表格渲染函数：分组视图按组各渲染一张表，单表视图整页一张
  const renderExpertTable = (rows: ExpertListItem[]) => (
      <div className="neu-table-card">
        <div className="overflow-x-auto">
          <table className="neu-table w-full min-w-[1290px] table-fixed">
            {/* 固定列宽（2026-11-02）：全部公司视图每组一张表，table-fixed+colgroup
                让所有分组表同名列严格对齐（此前各组自适应宽，组间列错位） */}
            <colgroup>
              {showCheckbox && <col style={{ width: 36 }} />}
              <col style={{ width: 120 }} />
              <col style={{ width: 135 }} />
              <col style={{ width: 130 }} />
              <col style={{ width: 150 }} />
              <col style={{ width: 95 }} />
              <col style={{ width: 85 }} />
              <col style={{ width: 85 }} />
              <col style={{ width: 110 }} />
              <col style={{ width: 130 }} />
              <col style={{ width: 205 }} />
            </colgroup>
            <thead>
              <tr>
                {showCheckbox && (
                  <th style={{ width: 36 }}>
                    <input
                      type="checkbox"
                      className="neu-checkbox"
                      checked={selectedIds.size > 0 && selectedIds.size === displayedExperts.length}
                      ref={el => { if (el) el.indeterminate = selectedIds.size > 0 && selectedIds.size < displayedExperts.length; }}
                      onChange={toggleAll}
                      aria-label="全选当前页"
                    />
                  </th>
                )}
                <SortableTh label="专家" field="displayName" sortKey={sortKey} sortDir={sortDir} onToggle={sortToggle} />
                <SortableTh label="专业" field="expertProfile.specialty" sortKey={sortKey} sortDir={sortDir} onToggle={sortToggle} center />
                <SortableTh label="职称" field="expertProfile.title" sortKey={sortKey} sortDir={sortDir} onToggle={sortToggle} center />
                <th className="text-center">部门</th>
                <th className="text-center" title="参评次数（签到出席）/ 受邀次数（分配项目总数）">参评/受邀</th>
                <SortableTh label="评价次数" field="_count.expertEvaluations" sortKey={sortKey} sortDir={sortDir} onToggle={sortToggle} center />
                <th className="text-center">平均等级</th>
                <th className="text-center">最近评价</th>
                <th className="text-center" title="入库状态（待审核/在库/已停用/暂停/退库）；在库时同时显示当前状态（空闲/已被抽取/候补待命/正在评标）">状态</th>
                <th className="text-center">操作</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <TableSkeleton cols={showCheckbox ? 11 : 10} rows={5} />
              ) : errored ? (
                <tr><td colSpan={showCheckbox ? 11 : 10} className="px-4 py-16">
                  <div className="flex flex-col items-center gap-3">
                    <div className="neu-icon-well flex h-14 w-14 items-center justify-center rounded-2xl"><AlertTriangle size={22} className="text-[var(--danger)]" /></div>
                    <p className="text-sm font-semibold text-[var(--danger)]">专家列表加载失败</p>
                    <button onClick={load} className="neu-btn-soft"><RefreshCw size={15} />刷新</button>
                  </div>
                </td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={showCheckbox ? 11 : 10} className="px-4 py-16">
                  <div className="flex flex-col items-center gap-3">
                    <div className="neu-icon-well flex h-14 w-14 items-center justify-center rounded-2xl"><UsersRound size={22} className="text-[var(--muted-foreground)]" /></div>
                    <p className="text-sm text-[var(--muted-foreground)]">暂无专家</p>
                    {/* 录入专家仅 admin（2026-10-15 用户裁定）：staff/leader 不渲染入口 */}
                    {isAdmin && <button onClick={() => setShowEntryModal(true)} className="neu-btn-xs is-info">前往录入专家 →</button>}
                  </div>
                </td></tr>
              ) : rows.map(e => {
                return (
                  <tr key={e.id} className="row-clickable" onClick={() => router.push(`/expert/${e.id}`)}>
                    {showCheckbox && (
                      <td onClick={ev => ev.stopPropagation()} className="text-center">
                        <input type="checkbox" className="neu-checkbox" checked={selectedIds.has(e.id)} onChange={() => toggleSelect(e.id)} aria-label={`选择 ${e.displayName}`} />
                      </td>
                    )}
                    <td className="text-left">
                      <div className="flex items-center gap-2.5">
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[color-mix(in_oklch,var(--accent)_9%,transparent)] text-xs font-extrabold text-[var(--accent)]">{e.displayName[0]}</div>
                        <span className="text-sm font-bold text-[var(--foreground)] truncate hover:text-[var(--accent)] transition-colors">{e.displayName}</span>
                      </div>
                    </td>
                    <td className="text-center">{e.expertProfile?.specialty && <SpecialtyBadge specialty={e.expertProfile.specialty} />}</td>
                    <td className="truncate px-2 text-center text-sm text-[var(--muted-foreground)]" title={e.expertProfile?.title || ''}>{e.expertProfile?.title || '—'}</td>
                    <td className="truncate px-2 text-center text-sm text-[var(--muted-foreground)]" title={e.department?.name || ''}>{e.department?.name || '—'}</td>
                    <td className="text-center">
                      {(() => {
                        const invited = e.bidExperts.length;
                        const participated = e.bidExperts.filter(b => b.signedIn).length;
                        return (
                          <span
                            className="text-sm font-semibold text-[var(--foreground)] tabular-nums"
                            title={`参评 ${participated} 次（签到出席）/ 受邀 ${invited} 次`}
                          >
                            {participated} / {invited}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="text-center text-sm font-semibold text-[var(--foreground)] tabular-nums">{e._count.expertEvaluations}</td>
                    <td className="text-center">
                      {e.avgGrade ? (
                        <div className="flex items-center justify-center gap-1.5" title={`平均评价等级 ${e.avgGrade}（${LEVEL_LABEL[e.avgGrade] ?? ''}）`}>
                          <span className="inline-flex h-6 w-6 items-center justify-center rounded text-[10px] font-extrabold text-white" style={{ backgroundColor: LEVEL_COLOR[e.avgGrade] ?? 'var(--muted-foreground)' }}>{e.avgGrade}</span>
                          <span className="text-[11px] text-[var(--muted-foreground)]">{LEVEL_LABEL[e.avgGrade] ?? '—'}</span>
                        </div>
                      ) : (
                        <span className="text-xs text-[var(--muted-foreground)]">—</span>
                      )}
                    </td>
                    <td className="text-center">
                      {e.latestEval ? (
                        <div className="flex items-center justify-center gap-1.5" title={`最近评价等级 ${e.latestEval.level}（${LEVEL_LABEL[e.latestEval.level] ?? ''}）`}>
                          <span className="inline-flex h-6 w-6 items-center justify-center rounded text-[10px] font-extrabold text-white" style={{ backgroundColor: LEVEL_COLOR[e.latestEval.level] ?? 'var(--muted-foreground)' }}>{e.latestEval.level}</span>
                          <span className="text-[11px] text-[var(--muted-foreground)]">{LEVEL_LABEL[e.latestEval.level] ?? '—'}</span>
                        </div>
                      ) : (
                        <span className="text-xs text-[var(--muted-foreground)]">—</span>
                      )}
                    </td>
                    {(() => {
                      // 2026-11-16 裁定：在库专家状态=空闲/已被抽取/正在评标三态，严格按项目
                      // 阶段派生（EVALUATING=正在评标；DOWNLOAD/SUBMIT/OPENING 在途=已被抽取；
                      // 无在途分配=空闲；ARCHIVED/ABORTED 不计入）。处置态（待审核/已停用/
                      // 已退库）由 tab 分区呈现，暂停为历史遗留只读兼容。
                      const es = (e.expertProfile?.entryStatus ?? 'ACTIVE');
                      const note = e.expertProfile?.statusNote ?? undefined;
                      if (es === 'PENDING') return <td className="text-center" title={note}><StatusBadge tone="orange">待审核</StatusBadge></td>;
                      if (es === 'SUSPENDED') return <td className="text-center" title={note}><StatusBadge tone="gray">暂停（遗留）</StatusBadge></td>;
                      if (es === 'RETIRED') return <td className="text-center" title={note}><StatusBadge tone="red">已退库</StatusBadge></td>;
                      if (!e.isActive || e.expertProfile?.availability === '停用') {
                        return <td className="text-center" title={note}><StatusBadge tone="gray">已停用</StatusBadge></td>;
                      }
                      const inFlight = activeInFlightOf(e.bidExperts);
                      // 四态引擎走 shared 单源（busyStateOf——跨端收口 2026-11-20：本列此前的
                      // 手写分类与 E3 对齐后已逐分支等价，现直接调单源消灭第三处手写链）
                      const four = busyStateOf(inFlight.map(b => ({ expertRole: b.expertRole ?? null, project: { stage: b.project?.stage ?? '' } })));
                      if (four === LIFECYCLE_LABELS.evaluating) {
                        return <td className="text-center" title="该专家有处于评标阶段的在途项目"><StatusBadge tone="orange">{four}</StatusBadge></td>;
                      }
                      if (four === LIFECYCLE_LABELS.alternate) {
                        return <td className="text-center" title={`候补待命 · 在途项目 ${inFlight.length} 个，均为候补身份`}><StatusBadge tone="cyan">{four}</StatusBadge></td>;
                      }
                      if (four === LIFECYCLE_LABELS.assigned) {
                        return <td className="text-center" title={`已被抽取 · 在途项目 ${inFlight.length} 个，未进入评标`}><StatusBadge tone="blue">{four}</StatusBadge></td>;
                      }
                      return <td className="text-center" title="无在途评标分配"><StatusBadge tone="green">{four}</StatusBadge></td>;
                    })()}
                    <td onClick={e => e.stopPropagation()} className="text-center">
                      {/* 2026-11-16 两态裁定（供应商库同构）：在库=履职评价+停用；已停用=启用+退库；
                          已退库=恢复入库；退库/恢复入库/审核入库走事由弹窗（admin/leader 权限收敛防 403 面） */}
                      <div className="flex flex-nowrap justify-center gap-1 whitespace-nowrap">
                        {(() => {
                          const es = (e.expertProfile?.entryStatus ?? 'ACTIVE');
                          const stopped = es === 'ACTIVE' && (!e.isActive || e.expertProfile?.availability === '停用');
                          if (es === 'PENDING') {
                            return <>
                              <button onClick={() => setEvalTarget(e)} className="neu-btn-xs is-info">履职评价</button>
                              {canManageStatus && <button onClick={() => void handleEntryStatus(e, 'ACTIVE')} className="neu-btn-xs is-success">审核入库</button>}
                            </>;
                          }
                          if (es === 'RETIRED') {
                            return canManageStatus
                              ? <button onClick={() => void handleEntryStatus(e, 'ACTIVE')} className="neu-btn-xs is-success">恢复入库</button>
                              : null;
                          }
                          if (es === 'SUSPENDED') {
                            // 暂停已下线：遗留行只提供恢复（转在库后再按新链处置）
                            return canManageStatus
                              ? <button onClick={() => void handleEntryStatus(e, 'ACTIVE')} className="neu-btn-xs is-success">恢复</button>
                              : null;
                          }
                          if (stopped) {
                            return <>
                              <button onClick={() => { setToggleReason(''); setConfirmToggle(e); }} className="neu-btn-xs is-success">启用</button>
                              {canManageStatus && <button onClick={() => void handleEntryStatus(e, 'RETIRED')} className="neu-btn-xs is-danger">退库</button>}
                            </>;
                          }
                          return <>
                            <button onClick={() => setEvalTarget(e)} className="neu-btn-xs is-info">履职评价</button>
                            <button onClick={() => { setToggleReason(''); setConfirmToggle(e); }} className="neu-btn-xs is-warning">停用</button>
                          </>;
                        })()}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
  );

  // Hero KPI：总数来自服务端，其余指标基于当前页近似
  // 三态派生（与状态列同口径；E3：滤 declined + 角色分类对齐 deriveBusySets）
  const inFlightOf = (e: ExpertListItem) => activeInFlightOf(e.bidExperts);
  // 四态计数走 shared 单源 busyStateOf（跨端收口 2026-11-20——兜底块与状态列同引擎）
  const fourStateOf = (e: ExpertListItem) =>
    busyStateOf(inFlightOf(e).map(b => ({ expertRole: b.expertRole ?? null, project: { stage: b.project?.stage ?? '' } })));
  const idle = experts.filter(e => e.isActive && (e.expertProfile?.entryStatus ?? 'ACTIVE') === 'ACTIVE' && e.expertProfile?.availability !== '停用' && fourStateOf(e) === LIFECYCLE_LABELS.idle).length;
  // 候补待命（2026-11-18；E3 对齐）：有在途但无正选、未进评标
  const alternates = experts.filter(e => fourStateOf(e) === LIFECYCLE_LABELS.alternate).length;
  const assigned = experts.filter(e => fourStateOf(e) === LIFECYCLE_LABELS.assigned).length;
  const occupied = experts.filter(e => fourStateOf(e) === LIFECYCLE_LABELS.evaluating).length;
  // E9 评审低置信a：兜底与新标签「未在池」语义对齐——补 RETIRED/PENDING（仅 expStats 未就绪瞬间可见）
  const disabled = experts.filter(e => !e.isActive || e.expertProfile?.availability === '停用' || (e.expertProfile?.entryStatus ?? 'ACTIVE') !== 'ACTIVE').length;
  // totalEvals 已删（2026-11-06 随累计评价胶囊移除；当前页推导值本就随翻页漂移）
  // 服务端全量 KPI（与 /expert/statistics 同口径，公司隔离同参数）
  const [expStats, setExpStats] = useState<Awaited<ReturnType<typeof getExpertStatistics>> | null>(null);
  // 仅公司视野变化重拉（experts 引用每页变，会无谓重跑 8 个聚合）；变更类操作后手动刷（三审 P2-3）
  const refreshExpStats = useCallback(() => {
    getExpertStatistics(companyId)
      .then(setExpStats)
      .catch(() => setExpStats(null));
  }, [companyId]);
  useEffect(() => { refreshExpStats(); }, [refreshExpStats]);
  const gradeDistribution = useMemo(() => {
    const dist = { A: 0, B: 0, C: 0, D: 0, E: 0, '-': 0 };
    for (const e of experts) {
      const g = e.avgGrade || e.latestEval?.level;
      if (g) dist[g as keyof typeof dist] = (dist[g as keyof typeof dist] ?? 0) + 1;
      else dist['-']++;
    }
    return dist;
  }, [experts]);

  return (
    <div className="flex flex-col gap-5">
      {/* page-hero（2026-11-06 用户裁定：KPI 六瓷片删除，库况融入副标题、评价口径
          入右侧统计胶囊——A-E 分布仅在存在评价时以悬停呈现，全零不显噪音） */}
      <div className="page-hero">
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon"><UsersRound size={17} /></div>
            <div>
              <div className="page-hero__title">专家管理</div>
              <div className="page-hero__sub">维护评标专家名录与专业分类——停用、退库与恢复管理</div>
            </div>
          </div>
          <div className="page-hero__right">
            {/* 库况数字锚点四联（2026-11-06 用户裁定：同 :3006 统计三联设计） */}
            <div className="mr-2 hidden items-center lg:flex">
              {/* 库况全库口径（2026-11-18 修正）：三态+候补待命改读服务端阶段派生（busy），
                  此前当前页近似曾致 6 名在册只显 2；stats 未就绪时回退页内推导 */}
              {([
                { value: String(expStats?.totalExperts ?? total), unit: '名', label: '全库合计', color: 'var(--accent)' },
                { value: String(expStats?.busy?.idle ?? idle), unit: '名', label: '空闲', color: 'var(--success)' },
                { value: String(expStats?.busy?.assigned ?? assigned), unit: '名', label: '已被抽取', color: 'var(--accent)' },
                { value: String(expStats?.busy?.evaluating ?? occupied), unit: '名', label: '正在评标', color: 'var(--warning)' },
                { value: String(expStats?.busy?.alternate ?? alternates), unit: '名', label: '候补待命', color: 'var(--water, oklch(0.5 0.12 175))' },
                { value: String(expStats?.disabled ?? disabled), unit: '名', label: '未在池', color: 'var(--muted-foreground)' },
              ] as const).map((s, i) => (
                <div key={s.label} className="flex items-center">
                  {i > 0 && <span className="mx-3 h-9 w-px bg-[oklch(0.6_0.04_258/0.16)]" aria-hidden="true" />}
                  <div className="flex min-w-[52px] flex-col items-center gap-0.5">
                    <span className="font-mono text-[1.3rem] font-black leading-none tabular-nums" style={{ color: s.color }}>
                      {s.value}<span className="ml-0.5 text-[10px] font-bold">{s.unit}</span>
                    </span>
                    <span className="text-[10px] font-semibold tracking-[0.04em] text-[var(--muted-foreground)]">{s.label}</span>
                  </div>
                </div>
              ))}
            </div>
            {/* 累计评价胶囊已删（2026-11-06 用户裁定）——评价数据在「统计/排名」页与各专家详情呈现 */}
            {(() => {
              const graded = gradeDistribution.A + gradeDistribution.B + gradeDistribution.C + gradeDistribution.D + gradeDistribution.E;
              if (graded === 0) return null; // 无评价不显示五个零
              const pct = Math.round(((gradeDistribution.A + gradeDistribution.B) / graded) * 100);
              return (
                <span title={`等级分布：A ${gradeDistribution.A} · B ${gradeDistribution.B} · C ${gradeDistribution.C} · D ${gradeDistribution.D} · E ${gradeDistribution.E}`}>
                  <StatusBadge tone="blue">优良率 {pct}%</StatusBadge>
                </span>
              );
            })()}
            <CompanySelect value={companyId} onChange={(v) => { setCompanyId(v); setPage(1); }} countMode="experts" />
            <Link href="/expert/ranking" className="neu-btn-soft"><Trophy size={15} />排名</Link>
            <Link href="/expert/statistics" className="neu-btn-soft"><TrendingUp size={15} />统计</Link>
            <button onClick={() => setShowHistory(true)} className="neu-btn-soft"><History size={15} />操作历史</button>
          </div>
        </div>
        {/* 标题行下长横线（2026-11-06 对齐公司信息管理同款 page-hero__divider；KPI 六瓷片已删） */}
        <div className="page-hero__divider" />
      </div>

      {/* 工具行（2026-11-17 对齐供应商库同款单行）：状态分段（左）+ 搜索/筛选/操作（右） */}
      <div className="flex flex-wrap items-center gap-4">
        <div
          className="neu-segment"
          role="group"
          aria-label="专家状态"
          data-count="3"
          data-index={String(EXPERT_STATUS_TABS.findIndex(t => t.key === statusTab))}
        >
          <span className="neu-segment-thumb" aria-hidden="true" />
          {EXPERT_STATUS_TABS.map(t => (
            <button key={t.key} type="button" className="neu-segment-btn" aria-pressed={statusTab === t.key} onClick={() => setStatusTab(t.key)}>
              {t.label}
            </button>
          ))}
        </div>
        <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">
          {/* 录入专家仅 admin（2026-10-15 用户裁定）；导出对全部工作台角色保留 */}
          {isAdmin && <button onClick={() => setShowEntryModal(true)} className="neu-btn-xs"><PlusCircle size={12} />录入专家</button>}
          {/* 一键清空（2026-11-09；同日二次裁定撤生产环境闸——全环境可用，保险=确认词+勾选+上过项目拦截+审计） */}
          {isAdmin && (
            <button onClick={() => void openClearModal()} className="neu-btn-xs is-danger"><AlertTriangle size={12} />清空专家列表</button>
          )}
        </div>
        {/* 搜索框（2026-11-17 用户裁定：删高级筛选与专业下拉，搜索即唯一筛入口——
            后端 search 本就覆盖姓名/专业/单位模糊匹配）；右侧＝导出Excel */}
        <div className="relative w-[280px] shrink-0">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)] z-10" />
          <input value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} placeholder="搜索姓名/专业/单位" className="neu-input neu-input-sm !pl-9" />
          {search && <button onClick={() => { setSearch(''); setPage(1); }} className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md hover:bg-[color-mix(in_oklch,var(--accent)_10%,transparent)] text-[var(--muted-foreground)] z-10" aria-label="清除搜索"><X size={14} /></button>}
        </div>
        <button onClick={doExport} className="neu-btn-xs shrink-0" title={selectedIds.size > 0 ? `导出已选的 ${selectedIds.size} 位专家（按公司分组）` : '导出全部专家（按公司分组）'}><Download size={12} />导出Excel{selectedIds.size > 0 && <span className="ml-1 rounded bg-[var(--accent)] px-1 py-0 text-[10px] font-bold text-white">{selectedIds.size}</span>}</button>
      </div>

      {/* 批量操作栏（供应商库同款：勾选即浮出，无入口按钮） */}
      {showCheckbox && selectedIds.size > 0 && (
        <div className={`neu-batch-bar ${selectedIds.size === 0 ? 'opacity-50' : ''}`}>
          <span className="neu-batch-bar-count">已选 <strong>{selectedIds.size}</strong> 位</span>
          {selectedIds.size > 0 && totalPages > 1 && <span className="text-[10px] text-[var(--muted-foreground)] ml-2">跨页已保留 · 翻页不丢失</span>}
          <div className="neu-batch-bar-spacer" />
          {selectedIds.size === 0 && <span className="text-[11px] text-[var(--muted-foreground)] mr-2">勾选当前页专家或翻页继续选择</span>}
          {selectedIds.size > 0 && (
            <>
              <NeuSelect value={batchAction} onChange={e => setBatchAction(e.target.value as any)} className="!w-[90px] !h-[30px]"><option value="disable">批量停用</option><option value="enable">批量启用</option></NeuSelect>
              {batchAction === 'disable' && <input value={batchReason} onChange={e => setBatchReason(e.target.value)} placeholder="停用原因" className="workbench-input !w-[140px] !h-[30px] text-xs" />}
              <button onClick={() => setConfirmBatch(true)} disabled={batchSaving} className="neu-btn-xs is-warning">{batchSaving ? '处理中…' : '执行'}</button>
            </>
          )}
          <button onClick={() => setSelectedIds(new Set())} className="neu-btn-xs">取消选择</button>
        </div>
      )}

      {/* ══════ 数据表格（admin 全部公司视图=按公司分组；单公司/非 admin=平铺）════ */}
      {companyViewAll && !loading && !errored && displayedExperts.length > 0 ? (
        <div className="space-y-5">
          {expertGroups.map(g => (
            <section key={g.name}>
              <CompanySectionHeader name={g.name} count={g.fullCount} suffix={g.items.length < g.fullCount ? `本页 ${g.items.length}` : undefined} />
              <div className="mt-3">{renderExpertTable(g.items)}</div>
            </section>
          ))}
        </div>
      ) : (
        <>
          {/* 单公司视图（admin）：该公司主标题（非 admin 隐含本公司，不加标题） */}
          {isAdmin && companyId !== 'all' && selectedCompanyName && (
            <div className="mb-3">
              <CompanySectionHeader name={selectedCompanyName} count={total} />
            </div>
          )}
          {renderExpertTable(displayedExperts)}
        </>
      )}

      {/* 分页（表格外独立一次，分组视图不重复） */}
      {!loading && !errored && displayedExperts.length > 0 && (
        <div className="neu-table-card-footer mt-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-[0.8rem] text-[var(--muted-foreground)] tabular-nums">共 <strong className="font-semibold text-[var(--foreground)]">{total}</strong> 条 · 第 {page}/{totalPages} 页</span>
          <div className="flex gap-1.5">
            <button disabled={page <= 1} onClick={() => setPage(p => p - 1)} className="neu-btn-xs disabled:opacity-30"><ChevronLeft size={14} /></button>
            <button disabled={page >= totalPages} onClick={() => setPage(p => p + 1)} className="neu-btn-xs disabled:opacity-30"><ChevronRight size={14} /></button>
          </div>
        </div>
      )}

      {/* ══════ 启用/停用二次确认（Modal 表单范式） ══════ */}
      {confirmToggle && (
        <Modal
          open
          onClose={() => setConfirmToggle(null)}
          closeOnBackdrop={!toggling}
          closeOnEsc={!toggling}
          title={
            <span className="flex items-center gap-2">
              <span className="neu-icon-well inline-flex h-7 w-7 items-center justify-center rounded-[9px]">
                <AlertTriangle size={14} strokeWidth={1.9} className={confirmToggle.isActive ? 'text-[var(--warning)]' : 'text-[var(--success)]'} />
              </span>
              {confirmToggle.isActive ? '停用专家' : '启用专家'}
            </span>
          }
          description={<span>专家 <span className="font-semibold text-[color:var(--foreground)]">{confirmToggle.displayName}</span></span>}
          size="sm"
          footer={
            <>
              <button type="button" onClick={() => setConfirmToggle(null)} disabled={toggling} className="neu-btn-soft !h-9 !text-xs">取消</button>
              <button type="button" onClick={doToggle} disabled={toggling || !toggleReason.trim()} className={`neu-btn-soft !h-9 !text-xs${confirmToggle.isActive ? ' is-danger' : ' is-success'}`}>{toggling ? '处理中…' : '确认'}</button>
            </>
          }
        >
          <div className={`flex items-start gap-2 rounded-[10px] px-3 py-2.5 ${confirmToggle.isActive ? 'bg-[color-mix(in_oklch,var(--warning)_8%,transparent)]' : 'bg-[color-mix(in_oklch,var(--accent)_8%,transparent)]'}`}>
            <AlertTriangle size={13} strokeWidth={1.9} className={`mt-0.5 shrink-0 ${confirmToggle.isActive ? 'text-[var(--warning)]' : 'text-[var(--accent)]'}`} />
            <span className="text-xs leading-5 text-[color:var(--muted-foreground)]">
              {confirmToggle.isActive
                ? <>停用后该专家将<strong className="text-[color:var(--foreground)]">无法参与新的评标抽取</strong>；如需退库，请先停用、再在「已停用」列表操作。</>
                : <>启用后该专家可<strong className="text-[color:var(--foreground)]">重新参与评标抽取</strong>。</>}
            </span>
          </div>
          <textarea value={toggleReason} onChange={e => setToggleReason(e.target.value)} placeholder="请填写理由，记入操作历史…" className="neu-input mt-2 w-full h-20 resize-none text-sm" />
        </Modal>
      )}

      {/* 批量操作二次确认（Modal 表单范式） */}
      {confirmBatch && (
        <Modal
          open
          onClose={() => setConfirmBatch(false)}
          closeOnBackdrop={!batchSaving}
          closeOnEsc={!batchSaving}
          title={
            <span className="flex items-center gap-2">
              <span className="neu-icon-well inline-flex h-7 w-7 items-center justify-center rounded-[9px]">
                <AlertTriangle size={14} strokeWidth={1.9} className={batchAction === 'disable' ? 'text-[var(--warning)]' : 'text-[var(--success)]'} />
              </span>
              {batchAction === 'enable' ? '批量启用专家' : '批量停用专家'}
            </span>
          }
          description={<span>已选 <span className="font-mono font-semibold text-[color:var(--foreground)]">{selectedIds.size}</span> 位专家（跨页保留）</span>}
          size="sm"
          footer={
            <>
              <button type="button" onClick={() => setConfirmBatch(false)} disabled={batchSaving} className="neu-btn-soft !h-9 !text-xs">取消</button>
              <button type="button" onClick={doBatch} disabled={batchSaving} className={`neu-btn-soft !h-9 !text-xs${batchAction === 'disable' ? ' is-danger' : ' is-success'}`}>{batchSaving ? '处理中…' : '确认执行'}</button>
            </>
          }
        >
          <div className="space-y-3">
            <div className={`flex items-start gap-2 rounded-[10px] px-3 py-2.5 ${batchAction === 'disable' ? 'bg-[color-mix(in_oklch,var(--warning)_8%,transparent)]' : 'bg-[color-mix(in_oklch,var(--accent)_8%,transparent)]'}`}>
              <AlertTriangle size={13} strokeWidth={1.9} className={`mt-0.5 shrink-0 ${batchAction === 'disable' ? 'text-[var(--warning)]' : 'text-[var(--accent)]'}`} />
              <span className="text-xs leading-5 text-[color:var(--muted-foreground)]">
                {batchAction === 'disable'
                  ? <>停用后这 <strong className="text-[color:var(--foreground)]">{selectedIds.size} 位专家将无法参与新的评标抽取</strong>。</>
                  : <>启用后这 <strong className="text-[color:var(--foreground)]">{selectedIds.size} 位专家可重新参与评标抽取</strong>。</>}
              </span>
            </div>
            {batchAction === 'disable' && batchReason.trim() && (
              <div>
                <span className="mb-1.5 block text-xs font-medium text-[color:var(--muted-foreground)]">停用原因</span>
                <div className="neu-pre flex items-center gap-2.5 rounded-[10px] px-3 py-2.5">
                  <FileText size={13} strokeWidth={1.9} className="shrink-0 text-[color:var(--muted-foreground)]" />
                  <span className="flex-1 text-xs leading-5 text-[color:var(--foreground)]">{batchReason.trim()}</span>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {/* 入库状态操作弹窗（暂停/退库；2026-09-28 审计 E2 取代 window.prompt） */}
      {entryEdit && (
        <Modal
          open
          onClose={() => setEntryEdit(null)}
          title={entryEdit.target === 'RETIRED' ? '退库专家' : '恢复入库'}
          description={<>专家：<strong className="text-[var(--foreground)]">{entryEdit.expert.displayName}</strong>（{entryEdit.expert.expertProfile?.specialty ?? '—'}）</>}
          footer={
            <>
              <button onClick={() => setEntryEdit(null)} className="neu-btn-soft">取消</button>
              <button onClick={() => void submitEntryStatus()} disabled={entryBusy || !entryReason.trim()} className={`neu-btn-soft ${entryEdit.target === 'RETIRED' ? 'is-danger' : 'is-success'}`}>
                {entryBusy ? '处理中…' : entryEdit.target === 'RETIRED' ? '确认退库' : '确认恢复'}
              </button>
            </>
          }
        >
          <div className="flex flex-col gap-2">
            <p className="text-xs text-[var(--muted-foreground)]">
              {entryEdit.target === 'RETIRED'
                ? '退库仅接受已停用专家；退库后账号停用、不参与抽取，恢复需重新审核入库。事由将记入操作历史。'
                : '恢复后专家回到在库状态；若从已退库恢复，账号将一并重新激活。事由将记入操作历史。'}
            </p>
            <textarea value={entryReason} onChange={(e) => setEntryReason(e.target.value)}
              placeholder={entryEdit.target === 'RETIRED' ? '请填写退库事由…' : '请填写恢复事由…'}
              className="neu-input w-full h-24 resize-none text-sm" />
          </div>
        </Modal>
      )}

      {/* 评价弹窗 */}
      <ExpertEvaluationDialog expert={evalTarget} onClose={() => setEvalTarget(null)} onSubmitted={load} />

      {/* 录入专家弹窗 */}
      <ExpertEntryDialog open={showEntryModal} onClose={() => setShowEntryModal(false)} onSubmitted={load} />

      {/* 清空专家名单弹窗·勾选式（2026-11-09 用户裁定：搜索+全选+勾选；强保险：输入「清空」二字） */}
      <Modal open={showClearModal} onClose={() => setShowClearModal(false)}
        title={<span className="flex items-center gap-2"><span className="neu-icon-well inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px]"><AlertTriangle size={14} strokeWidth={1.9} className="text-[var(--danger)]" /></span>清空专家名单</span>}
        description="勾选要删除的专家——只删名单与随账号档案"
        size="lg"
        footer={
          <div className="flex items-center justify-between w-full">
            <span className="text-xs text-[var(--muted-foreground)]">已勾选 <strong className="tabular-nums text-[var(--danger)]">{rosterIds.size}</strong> / {roster.length} 名 · 本操作写入操作历史留痕，不可撤销</span>
            <div className="flex items-center gap-2">
              <button className="neu-btn-soft" onClick={() => setShowClearModal(false)} disabled={clearing}>取消</button>
              <button className="neu-btn-soft is-danger" onClick={() => void doClearRoster()} disabled={clearText !== '清空' || rosterIds.size === 0 || clearing}>
                {clearing ? <><RefreshCw size={12} className="animate-spin" /> 清空中…</> : <>确认清空（{rosterIds.size} 名）</>}
              </button>
            </div>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-start gap-2 rounded-[10px] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-3 py-2.5">
            <AlertTriangle size={14} className="mt-0.5 shrink-0 text-[var(--danger)]" />
            <p className="text-xs leading-relaxed text-[var(--foreground)]">
              删除勾选专家的名单与账号档案（含证书、履职评价、站内通知），审计留痕保留。
              <strong>上过项目的专家不能在这里清空</strong>——清空会连同他们的评标记录一起删掉。这类专家请在专家列表里先停用、再「退库」；正在参加开评标的专家请等项目结束（或流标）后再办理。
            </p>
          </div>
          {/* 搜索 + 全选 */}
          <div className="flex items-center gap-2">
            <div className="relative min-w-[300px] flex-1">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)]" />
              <input value={rosterSearch} onChange={e => setRosterSearch(e.target.value)} placeholder="搜索姓名 / 专业 / 单位 / 公司…"
                className="workbench-input workbench-input-sm w-full !pl-8" disabled={rosterLoading || clearing} />
            </div>
            <button className="neu-btn-xs shrink-0" disabled={rosterLoading || rosterFiltered.length === 0 || clearing}
              onClick={() => {
                setRosterIds(prev => {
                  const next = new Set(prev);
                  if (allFilteredSelected) rosterFiltered.forEach(e => next.delete(e.id));
                  else rosterFiltered.forEach(e => next.add(e.id));
                  return next;
                });
              }}>
              {allFilteredSelected ? '取消全选' : `全选${rosterSearch.trim() ? '（筛选项）' : ''}（${rosterFiltered.length}）`}
            </button>
            {rosterIds.size > 0 && (
              <button className="neu-btn-xs shrink-0" disabled={clearing} onClick={() => setRosterIds(new Set())}>清空勾选</button>
            )}
          </div>
          {/* 勾选列表 */}
          {rosterLoading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-[var(--muted-foreground)]">
              <RefreshCw size={15} className="animate-spin" /> 正在加载专家名单…
            </div>
          ) : roster.length === 0 ? (
            <div className="py-10 text-center text-sm text-[var(--muted-foreground)]">专家库为空，无需清空</div>
          ) : rosterFiltered.length === 0 ? (
            <div className="py-10 text-center text-sm text-[var(--muted-foreground)]">无匹配「{rosterSearch.trim()}」的专家</div>
          ) : (
            <div className="max-h-[42vh] space-y-1.5 overflow-y-auto pr-1">
              {rosterFiltered.map(e => {
                const checked = rosterIds.has(e.id);
                const bound = everBoundOf(e.bidExperts ?? []);
                const live = activeInFlightOf(e.bidExperts ?? []).some(b => b.project?.stage === 'OPENING' || b.project?.stage === 'EVALUATING');
                return (
                  <label key={e.id} className={`flex cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 transition-colors ${checked ? 'bg-[color-mix(in_oklch,var(--danger)_7%,transparent)]' : 'hover:bg-[color-mix(in_oklch,var(--muted-foreground)_6%,transparent)]'}`}>
                    <input type="checkbox" checked={checked} disabled={clearing}
                      onChange={() => setRosterIds(prev => { const n = new Set(prev); if (n.has(e.id)) n.delete(e.id); else n.add(e.id); return n; })}
                      className="accent-[var(--danger)] shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-semibold text-[var(--foreground)]">
                        {e.displayName}
                        {live && <span className="ml-1.5 rounded bg-[color-mix(in_oklch,var(--danger)_12%,transparent)] px-1.5 py-0.5 text-[10px] font-bold text-[var(--danger)]">在评中</span>}
                        {!live && bound && <span className="ml-1.5 rounded bg-[color-mix(in_oklch,var(--warning)_12%,transparent)] px-1.5 py-0.5 text-[10px] font-bold text-[color-mix(in_oklch,var(--warning)_70%,black)]">上过项目</span>}
                      </span>
                      <span className="block truncate text-[11px] text-[var(--muted-foreground)]">
                        {[e.expertProfile?.specialty, e.expertProfile?.employer ?? e.company].filter(Boolean).join(' · ') || '—'}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          )}
          <label className="space-y-1">
            <span className="text-[10px] font-semibold text-[var(--muted-foreground)]">请输入「清空」二字确认</span>
            <input value={clearText} onChange={e => setClearText(e.target.value)} placeholder="清空" className="neu-input w-full" autoComplete="off" disabled={clearing} />
          </label>
        </div>
      </Modal>

      {/* 操作历史（审计，只读） */}
      <ExpertOperationHistory open={showHistory} onClose={() => setShowHistory(false)} />
    </div>
  );
}
