'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { isGroupedCompanyView, CompanySelect, readInitialCompanyId } from '@/components/company/company-select';
import { CompanySectionHeader, buildCompanyCounts, useCompanyName } from '@/components/company/company-tag';
import { useRouter } from 'next/navigation';
import {
  listAnnouncements, updateAnnouncement, hideAnnouncement,
  getParticipants, fetchAnnouncementCompanyCounts, getAnnouncementStats,
} from '@/lib/api/announcement';
import type { AnnouncementListItem, AnnouncementType, AnnouncementStatus, Participant, ParticipantsResult } from '@/lib/api/announcement';
import { toast } from 'sonner';
import { fetchCurrentUser } from '@/lib/api/auth';
import { StatusBadge, TableSkeleton, Modal } from '@/components/workbench';
import { isOverdueScheduledDraft, scheduledPublishErrorOf, scheduledDuplicatePendingErrorOf } from '@/lib/notice/schedule';
import { useConfirm } from '@/components/workbench/use-confirm';
import { ANNOUNCEMENT_TYPE_ORDER, STAGE_LABEL, ANNOUNCEMENT_TYPE_LABELS } from '@water-erp/shared';
import {
  FileText, Megaphone as MegaphoneIcon, PlusCircle, Search,
  ChevronUp, ChevronDown, ChevronsUpDown,
  Paperclip, Lock, Trash2, Send, X, RefreshCw, History as HistoryIcon,
  EyeOff, Download,
} from 'lucide-react';
import { AnnouncementHistoryModal, AllAnnouncementHistoriesModal } from '@/components/notice/announcement-history-modal';
import { AnnouncementRecycleModal } from '@/components/notice/announcement-recycle-modal';
import { ANN_TYPE_LABEL, ANN_TYPE_TONE, ANN_STATUS_LABEL, ANN_STATUS_TONE } from '@/lib/announcement-meta';
import { collectSharedIps } from '@/lib/participant-shared-ip';
import { exportParticipantsToExcel } from '@/lib/participants-export';
import { userFacingMessage } from '@water-erp/client';

/* ── 类型/状态映射 ── */
// 2026-09-09 拍板：公告类型入口收敛为 6 类（删中标公示/成交/合同/履行结果/流标/中标公告 tab，与公开端一致；
// 被删类型历史数据在「全部」展示，徽标走 typeBadgeMeta 完整映射）。「全部」（2026-09-28 审计 P1）不传
// type 过滤——成交/合同/履行结果公告（C1 自动派生+手工可建）无专属 tab，此前永久不可见。
type TypeTabKey = AnnouncementType | 'WIN_BID_NOTICE,PRE_WIN_NOTICE' | 'ALL';
const typeMeta: Partial<Record<TypeTabKey, { label: string; tone: 'blue' | 'green' | 'orange' | 'gray' }>> = {
  BID_NOTICE: { label: ANNOUNCEMENT_TYPE_LABELS.BID_NOTICE, tone: 'blue' },
  FAILED_BID_NOTICE: { label: ANNOUNCEMENT_TYPE_LABELS.FAILED_BID_NOTICE, tone: 'orange' },
  'WIN_BID_NOTICE,PRE_WIN_NOTICE': { label: ANNOUNCEMENT_TYPE_LABELS.WIN_BID_NOTICE, tone: 'green' },
  ADDENDUM: { label: ANNOUNCEMENT_TYPE_LABELS.ADDENDUM, tone: 'orange' },
  // 变更公告（2026-12-07）：项目管理变更登记后发布，此处仅展示筛选（不提供手工创建）
  CHANGE_NOTICE: { label: ANNOUNCEMENT_TYPE_LABELS.CHANGE_NOTICE, tone: 'orange' },
  PREQUAL_NOTICE: { label: ANNOUNCEMENT_TYPE_LABELS.PREQUAL_NOTICE, tone: 'blue' },
  POLICY: { label: ANNOUNCEMENT_TYPE_LABELS.POLICY, tone: 'orange' },
  PLATFORM: { label: ANNOUNCEMENT_TYPE_LABELS.PLATFORM, tone: 'gray' },
};
// 复合 tab 键（逗号联合多类型）排序/分组锚定其首个类型，保持规范页签顺序
const tabAnchor = (t: string): string => t.split(',')[0];

/** 类型分段切换（neu-segment，2026-09-18 对齐供应商门户公告公示同款）：顺序沿用 ANNOUNCEMENT_TYPE_ORDER。
 *  七段较宽，段内不带图标（:3005 该页 tab 原无图标），保右侧搜索/筛选同排一行 */
const TYPE_TABS: Array<{ key: TypeTabKey; label: string }> = [
  { key: 'ALL', label: '全部' },
  ...(Object.keys(typeMeta) as TypeTabKey[])
    .sort((a, b) => ANNOUNCEMENT_TYPE_ORDER.indexOf(tabAnchor(a) as AnnouncementType) - ANNOUNCEMENT_TYPE_ORDER.indexOf(tabAnchor(b) as AnnouncementType))
    .map((key) => ({ key, label: typeMeta[key]!.label })),
];

/** 列表徽标完整映射（含被收敛 tab 的类型——历史数据在「全部」中仍正确标注） */
const typeBadgeMeta: Record<AnnouncementType, { label: string; tone: 'blue' | 'green' | 'orange' | 'gray' }> =
  Object.fromEntries((Object.keys(ANN_TYPE_LABEL) as AnnouncementType[]).map(k => [k, { label: ANN_TYPE_LABEL[k], tone: ANN_TYPE_TONE[k] }])) as typeof typeBadgeMeta; // 统一 lib/announcement-meta（2026-09-29 R5）
const statusMeta: Record<AnnouncementStatus, { label: string; tone: 'green' | 'gray' }> =
  Object.fromEntries((Object.keys(ANN_STATUS_LABEL) as AnnouncementStatus[]).map(k => [k, { label: ANN_STATUS_LABEL[k], tone: ANN_STATUS_TONE[k] }])) as typeof statusMeta; // 统一 lib/announcement-meta

/**
 * 2026-09-09 拍板：已发布公告的状态徽标按时间动态细分——
 *   发布后 1 小时内 → 已发布（绿）
 *   1 小时后 ~ 公示期结束（publicityEnd；无该字段按发布 + 3 天）→ 公示中（橙）
 *   公示期结束后 → 已公示（灰）
 * 底层 DB 状态仍是 PUBLISHED（草稿/ARCHIVED 不变），仅展示层细分。ARCHIVED 对外显示「已公示」（下线=结束公示）。
 */
const HOUR_MS = 3_600_000;

function displayStatus(a: { status: AnnouncementStatus; publishDate?: string | null; publicityEnd?: string | null; metadata?: Record<string, any> }): { label: string; tone: 'blue' | 'green' | 'orange' | 'gray' } {
  // 2026-11-16 用户裁定：定时待发布（DRAFT+scheduledPublishDate）直接进表、显示「待发布」
  // 2026-11-16 用户裁定：待发布与公示中撞色（同为 orange）——待发布改 blue（与专家「待确认/待回复」的待类色一致），公示中保持橙
  if (a.status === 'DRAFT' && String(a.metadata?.scheduledPublishDate ?? '').trim()) {
    return { label: '待发布', tone: 'blue' };
  }
  if (a.status !== 'PUBLISHED') return statusMeta[a.status];
  const pub = a.publishDate ? new Date(a.publishDate).getTime() : 0;
  const now = Date.now();
  if (now - pub < HOUR_MS) return { label: '已发布', tone: 'green' };
  // v2（2026-09-26）：公示期满 = 已下线；无公示期字段的类型（政策/平台等）永不过期，保持已发布——
  // 与公开门户的标题壳判定同口径（不再按发布+3天兜底）
  if (!a.publicityEnd) return { label: '已发布', tone: 'green' };
  if (now < new Date(a.publicityEnd).getTime()) return { label: '公示中', tone: 'orange' };
  return { label: '已下线', tone: 'gray' };
}

type SortKey = 'publishDate' | 'viewCount' | 'type' | 'status';
type SortDir = 'asc' | 'desc';


export default function NoticePage() {
  const router = useRouter();
  const { confirm, dialog } = useConfirm();
  const [data, setData] = useState<{ total: number; items: AnnouncementListItem[] }>({ total: 0, items: [] });
  const [stats, setStats] = useState<{ drafts: number; published: number; publicityEnded: number; publishedThisMonth: number; totalViews: number }>({ drafts: 0, published: 0, publicityEnded: 0, publishedThisMonth: 0, totalViews: 0 });
  const [loading, setLoading] = useState(true);
  const loadReqIdRef = useRef(0);
  // 默认「全部」（2026-10-16 用户裁定）：手工公告类型分散（政策/平台/补遗/预审），默认采购公告首屏易空
  const [filterType, setFilterType] = useState<string>('ALL');
  // OFFLINED=衍生态（公示期满的 PUBLISHED，与「已下线」徽标同集，后端 2026-10-28 支持）
  const [filterStatus, setFilterStatus] = useState<AnnouncementStatus | 'OFFLINED' | ''>('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [partAnn, setPartAnn] = useState<AnnouncementListItem | null>(null);
  const [historyAnnId, setHistoryAnnId] = useState<string | null>(null);
  // 草稿速览弹窗（2026-10-16 用户裁定：KPI 点击开窗展示，不改列表筛选）
  const [draftsOpen, setDraftsOpen] = useState(false);
  const [draftsList, setDraftsList] = useState<AnnouncementListItem[] | null>(null);
  const [draftsLoading, setDraftsLoading] = useState(false);
  const [showAllHistories, setShowAllHistories] = useState(false);
  const [showRecycle, setShowRecycle] = useState(false);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [sortKey, setSortKey] = useState<SortKey | null>('publishDate');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  const [companyId, setCompanyId] = useState('all');
  // 公司级视图（2026-09-27 公告发布中心，供应商/专家库同款）：admin 全部公司=按公司分组
  const [isAdmin, setIsAdmin] = useState(false);
  // 当前用户（2026-12-08 编辑闸）：批量发布仅对本人的公告生效（authorId 空的存量公告按 admin 口径）
  const [me, setMe] = useState<{ id: string; role: string } | null>(null);
  const [companyCounts, setCompanyCounts] = useState<Array<{ name: string; count: number }> | null>(null);
  const selectedCompanyName = useCompanyName(companyId);

  const load = useCallback(async () => {
    const rid = ++loadReqIdRef.current; // R7-4② 请求序守卫（快速切筛选/排序/翻页丢过期响应）
    setLoading(true);
    try {
      const res = await listAnnouncements({ type: filterType === 'ALL' ? undefined : filterType, status: filterStatus || undefined, search: search || undefined, page, pageSize: 15, companyId, sortBy: sortKey ?? undefined, sortOrder: sortKey ? sortDir : undefined });
      if (rid !== loadReqIdRef.current) return;
      setData({ total: res.total, items: res.items });
    } catch (e: any) { if (rid === loadReqIdRef.current) toast.error(userFacingMessage(e, '公告列表加载失败')); } // R7-3⑥：接口挂不再伪装成空态
    // KPI 全量口径与列表并行拉取，失败保持上次值（不阻塞列表）
    getAnnouncementStats(companyId).then(setStats).catch(() => {});
    setLoading(false);
  }, [filterType, filterStatus, search, page, sortKey, sortDir, companyId]);
  useEffect(() => { setCompanyId(readInitialCompanyId()); }, []);
  useEffect(() => { void fetchCurrentUser().then(u => { setIsAdmin(u.role === 'admin'); setMe({ id: u.id, role: u.role }); }).catch(() => setIsAdmin(false)); }, []);
  // admin 全部公司视图：拉后端全量分组计数（与列表同筛选），分组标题用全量口径
  useEffect(() => {
    if (!isAdmin || companyId !== 'all') { setCompanyCounts(null); return; }
    fetchAnnouncementCompanyCounts({ type: filterType === 'ALL' ? undefined : filterType, status: filterStatus || undefined, search: search || undefined })
      .then(setCompanyCounts).catch(() => setCompanyCounts(null));
  }, [isAdmin, companyId, filterType, filterStatus, search]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { setSelectedIds(new Set()); }, [filterType, filterStatus, search, page]);

  // 草稿速览：独立请求 DRAFT 全量（不带类型/公司隔离，跟随当前公司选择），不动主列表筛选
  const openDrafts = useCallback(async () => {
    setDraftsOpen(true);
    setDraftsLoading(true);
    setDraftsList(null);
    try {
      const res = await listAnnouncements({ status: 'DRAFT', page: 1, pageSize: 50, companyId });
      setDraftsList(res.items || []);
    } catch (e: any) {
      toast.error(userFacingMessage(e, '草稿列表加载失败'));
      setDraftsList([]);
    } finally {
      setDraftsLoading(false);
    }
  }, [companyId]);

  const totalPages = Math.max(1, Math.ceil(data.total / 15));

  // R7-3：排序下沉服务端——此前对当前页 15 条客户端排序，跨页结果错误且表头暗示全局语义
  const sortedItems = data.items;

  const toggleSort = (key: SortKey) => {
    if (sortKey !== key) { setSortKey(key); setSortDir('desc'); }
    else if (sortDir === 'desc') setSortDir('asc');
    else { setSortKey(null); setSortDir('desc'); }
    setPage(1); // 服务端排序：换序回第 1 页
  };

  const selectableIds = sortedItems.map(i => i.id);

  // admin 全部公司视图：按公司分组（供应商/专家库同款）；标题计数=后端全量口径
  const companyViewAll = isAdmin && isGroupedCompanyView(companyId);
  const announcementGroups = useMemo(() => {
    if (!companyViewAll) return [];
    return buildCompanyCounts(sortedItems.map(x => ({ company: x.companyName }))).map(g => ({
      name: g.name,
      fullCount: companyCounts?.find(c => c.name === g.name)?.count ?? g.count,
      items: sortedItems.filter(x => ((x.companyName ?? '').trim() || '未归属') === g.name),
    }));
  }, [companyViewAll, sortedItems, companyCounts]);

  // 表格渲染函数：分组视图按组各渲染一张表，单表视图整页一张
  const renderAnnouncementTable = (rows: AnnouncementListItem[]) => (
    <div className="neu-table-card">
      <div className="overflow-x-auto">
        <table className="neu-table w-full min-w-[820px]">
          <thead>
            <tr>
              <th style={{ width: 44 }}>
                <input type="checkbox" className="neu-checkbox" checked={allSelected} ref={el => { if (el) el.indeterminate = !allSelected && someSelected; }} onChange={toggleAll} aria-label="全选" />
              </th>
              <th>标题</th>
              <th>发布人</th>
              <SortTh label="类型" sortKey="type" current={sortKey} dir={sortDir} onToggle={toggleSort} />
              <SortTh label="状态" sortKey="status" current={sortKey} dir={sortDir} onToggle={toggleSort} />
              <th>附件 / 采购文件</th>
              <SortTh label="浏览" sortKey="viewCount" current={sortKey} dir={sortDir} onToggle={toggleSort} align="center" />
              <th style={{ textAlign: 'center' }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <TableSkeleton cols={8} rows={5} />
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-16">
                  <div className="flex flex-col items-center gap-3">
                    <div className="neu-icon-well flex h-14 w-14 items-center justify-center rounded-2xl">
                      <FileText size={22} className="text-[var(--muted-foreground)]" />
                    </div>
                    <p className="text-sm text-[var(--muted-foreground)]">暂无信息</p>
                    <button onClick={() => router.push('/notice/new')} className="neu-btn-soft"><PlusCircle size={15} /> 新建公告</button>
                  </div>
                </td>
              </tr>
            ) : rows.map(a => {
              const tm = typeBadgeMeta[a.type] || typeBadgeMeta.PLATFORM;
              const methodOf = (a as { metadata?: Record<string, unknown> }).metadata?.method;
              const typeLabel = a.type === 'BID_NOTICE' && typeof methodOf === 'string' && methodOf.trim()
                ? methodOf.trim()
                : tm.label;
              const sm = displayStatus(a);
              // 定时待处理（2026-11-24）：同项目同类型有多条待发定时草稿，到点一条都不发——未到点就提前亮出
              const dupPending = a.status === 'DRAFT' ? scheduledDuplicatePendingErrorOf(a) : null;
              const noBidDoc = a.type === 'BID_NOTICE' && a.status === 'PUBLISHED' && !a.bidDocument;
              const isSel = selectedIds.has(a.id);
              const hasAttachments = a.attachments && a.attachments.length > 0;
              return (
                <tr key={a.id} className="row-clickable" data-selected={isSel ? 'true' : 'false'} onClick={() => router.push(`/notice/${a.id}`)}>
                  <td onClick={e => e.stopPropagation()}>
                    <input type="checkbox" className="neu-checkbox" checked={isSel} onChange={() => toggleRow(a.id)} aria-label={`选择 ${a.title}`} />
                  </td>
                  <td>
                    {/* 列宽（2026-11-24 用户裁定二次修订）：内容宽上限放宽填充行内空白，
                        摘要两行截断显示更多内容 */}
                    <div className="flex max-w-[560px] flex-col items-start gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-left text-sm font-bold text-[var(--foreground)]">{a.title}</span>
                        {a.isTop && <StatusBadge tone="red" className="!text-[10px] !px-1.5 !py-0">置顶</StatusBadge>}
                        {noBidDoc && (
                          <span className="rounded-md bg-[color-mix(in_oklch,var(--danger)_20%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--danger)]">未上传采购文件</span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--muted-foreground)]">
                        {a.publishDate && <span>{new Date(a.publishDate).toLocaleDateString('zh-CN')}</span>}
                        {a.relatedProjectCode && (<><span aria-hidden>·</span><span>{a.relatedProjectCode}</span></>)}
                      </div>
                      {/* 2026-11-24 定稿：摘要单行、超出以省略号（···）截断——宽度 560px 单行可显 ~50 字 */}
                      {a.summary && <p className="w-full truncate text-left text-[11px] text-[var(--muted-foreground)]">{a.summary}</p>}
                    </div>
                  </td>
                  <td>
                    {/* 发布人（2026-11-24 用户裁定）：管理端联查 displayName——无发布人（系统生成/存量）显 — */}
                    <span className="text-sm text-[var(--foreground)]">{a.authorName || '—'}</span>
                  </td>
                  <td><StatusBadge tone={tm.tone}>{typeLabel}</StatusBadge></td>
                  <td>
                    {/* 定时未生效（2026-10-29 审计 F）：定时时刻已过却仍是草稿——发布被闸拒绝或服务异常滞留，管理端此前零感知。
                        2026-11-23：scheduler 已把被拒原因持久化到 metadata.scheduledPublishError——直接展示实际原因+失败时间 */}
                    {isOverdueScheduledDraft(a) ? (
                      <div className="flex flex-col items-center gap-1">
                        <StatusBadge tone="red">定时未生效</StatusBadge>
                        {(() => {
                          const err = scheduledPublishErrorOf(a);
                          return err
                            ? <span className="max-w-[220px] truncate text-[10px] leading-tight text-[var(--danger)]" title={`${err.message}${err.at ? `（首次失败 ${new Date(err.at).toLocaleString('zh-CN', { hour12: false })}）` : ''}`}>{err.message}</span>
                            : <span className="text-[10px] leading-tight text-[var(--muted-foreground)]">发布被拒/滞留，请检查</span>;
                        })()}
                      </div>
                    ) : dupPending ? (
                      /* 定时待处理（2026-11-24 用户裁定）：定时任务检出同项目同类型多条待发草稿，不替经办人选择、
                         一条都不发——经办人保留正确的一条、隐藏其余后，保留的那条自动发出 */
                      <div className="flex flex-col items-center gap-1">
                        <StatusBadge tone="orange">定时待处理</StatusBadge>
                        <span className="max-w-[220px] truncate text-[10px] leading-tight text-[var(--warning)]" title={dupPending.message}>{dupPending.message}</span>
                      </div>
                    ) : (
                      <StatusBadge tone={sm.tone}>{sm.label}</StatusBadge>
                    )}
                  </td>
                  <td>
                    <div className="flex flex-wrap items-center justify-center gap-1.5">
                      {!hasAttachments && !a.bidDocument ? (<span className="text-[var(--muted-foreground)]">—</span>) : (<>
                        {hasAttachments && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-[var(--muted)]/50 px-2 py-1 text-[11px] font-semibold text-[var(--muted-foreground)] shadow-[inset_0_1px_0_oklch(1_0_0/0.6)]">
                            <Paperclip size={11} /> {a.attachments!.length}
                          </span>
                        )}
                        {a.bidDocument && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)]/60 px-2 py-1 text-[11px] font-semibold text-[var(--accent-strong)] shadow-[inset_0_1px_0_oklch(1_0_0/0.6)]"
                            title={a.bidDocumentPending ? '已引用采购文件，发布时正式生成（当前为草稿展示标记）' : undefined}>
                            <Lock size={11} /> 采购文件{a.bidDocument.requirePayment ? ' (¥)' : ''}
                          </span>
                        )}
                      </>)}
                    </div>
                  </td>
                  <td style={{ textAlign: 'center' }} className="tabular-nums font-semibold text-[var(--foreground)]">{a.viewCount}</td>
                  <td onClick={e => e.stopPropagation()}>
                    <div className="flex flex-wrap justify-center gap-1.5">
                      {a.type === 'BID_NOTICE' && <button onClick={() => setPartAnn(a)} className="neu-btn-xs is-success">投标情况</button>}
                      <button onClick={() => setHistoryAnnId(a.id)} className="neu-btn-xs"><HistoryIcon size={12} /> 历史</button>
                      <button onClick={() => hideRow(a)} className="neu-btn-xs is-danger"><EyeOff size={12} /> 隐藏</button>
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
  const allSelected = selectableIds.length > 0 && selectableIds.every(id => selectedIds.has(id));
  const someSelected = selectableIds.some(id => selectedIds.has(id));
  const selectedCount = selectedIds.size;
  const toggleRow = (id: string) => setSelectedIds(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const toggleAll = () => setSelectedIds(prev => { const n = new Set(prev); allSelected ? selectableIds.forEach(id => n.delete(id)) : selectableIds.forEach(id => n.add(id)); return n; });
  const clearSelection = () => setSelectedIds(new Set());

  const runBatch = async (action: 'publish' | 'hide') => {
    if (selectedIds.size === 0) return;
    const label = action === 'publish' ? '发布' : '隐藏';
    // v2（2026-09-26）：隐藏对任意状态可用；「下架」动作 2026-11-16 用户裁定移除——回收站只留隐藏件
    let target = Array.from(selectedIds);
    // 发布人编辑闸（2026-12-08）：发布走编辑面端点，仅本人公告生效——他人的跳过并提示；
    // 隐藏是治理动作（含定时重复草稿处理流），不过滤
    if (action === 'publish') {
      const rowById = new Map(data.items.map(a => [a.id, a]));
      const mine = target.filter(id => {
        const row = rowById.get(id);
        return row ? (row.authorId == null ? me?.role === 'admin' : row.authorId === me?.id) : true;
      });
      const skipped = target.length - mine.length;
      if (skipped > 0) toast(`已跳过他人发布的公告 ${skipped} 条——仅发布人本人可以发布`);
      if (mine.length === 0) { clearSelection(); return; }
      target = mine;
    }
    // R6-5③（2026-09-30 审计 #12）：批量发布补确认（最重的动作此前唯一无确认）+
    // RESTRICTED 空供应商名单拦截（单条新建页有校验、批量路径没有——可发出无人可见的公告）
    if (action === 'publish') {
      const badRestricted = data.items
        .filter(i => target.includes(i.id) && (i.metadata as any)?.visibility === 'RESTRICTED'
          && (!Array.isArray((i.metadata as any)?.restrictedSupplierIds) || (i.metadata as any).restrictedSupplierIds.length === 0))
        .map(i => i.title);
      if (badRestricted.length > 0) {
        toast.error(`以下公告为「部分供应商可见」但未选择任何供应商，无法发布：${badRestricted.slice(0, 3).join('、')}${badRestricted.length > 3 ? ' 等' : ''}`);
        return;
      }
      if (!(await confirm({ message: `确认发布选中的 ${target.length} 条信息？发布后立即对供应商门户可见。` }))) return;
    }
    if (action !== 'publish' && !(await confirm({ message: `确认隐藏选中的 ${target.length} 条信息？操作后进入回收站，可在回收站中恢复。`, danger: true }))) return;
    clearSelection();
    const results = await Promise.allSettled(target.map(id =>
      action === 'hide' ? hideAnnouncement(id)
      : updateAnnouncement(id, { status: 'PUBLISHED' })
    ));
    const ok = results.filter(r => r.status === 'fulfilled').length;
    const fail = results.length - ok;
    if (fail === 0) toast.success(`${label}成功 ${ok} 条`);
    else if (ok === 0) toast.error(`${label}失败 ${fail} 条`);
    else toast(`${label}完成：成功 ${ok} / 失败 ${fail}`);
    // 失败原因不吞（2026-11-24 审查）：此前只报条数——如「同项目同类型已有定时待发公告」这类
    // 需要经办人处理的拒绝，只报「失败 1 条」等于没说。多条失败只亮第一条，避免提示刷屏
    const firstReason = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason;
    const reasonText = userFacingMessage(firstReason, '');
    if (reasonText) toast.error(`${label}未成功 ${fail} 条：${reasonText}`);
    // 联动失败不静默（2026-10-30）：批量发布中联动（建项/流标置 ABORTED）失败的服务端警示逐条亮出
    for (const r of results) {
      const w = r.status === 'fulfilled' ? (r.value as { projectSyncWarning?: string })?.projectSyncWarning : undefined;
      if (w) toast.error(w);
    }
    load();
  };

  /* ── 回收站体系（2026-09-26）：行级隐藏/下架，删除入口移除 ── */
  const hideRow = async (a: AnnouncementListItem) => {
    if (!(await confirm({ message: `确认隐藏「${a.title}」？隐藏后进入回收站，可在右上角回收站中恢复。`, danger: true }))) return;
    try { await hideAnnouncement(a.id); toast.success(`已隐藏「${a.title}」，可在回收站中恢复`); load(); }
    catch (e: any) { toast.error(userFacingMessage(e, '隐藏失败')); }
  };

  /* ── 统计 ── */
  // KPI 改用服务端全量口径（2026-09-28 审计 P1：此前从当前页 15 条派生"浏览总量/本月发布"，
  // 翻页即变、与"共 total 条"并列自相矛盾）；stats 与列表同公司隔离
  const drafts = stats.drafts;
  const published = stats.published;
  const publishedThisMonth = stats.publishedThisMonth;
  const totalViews = stats.totalViews;

  return (
    <div className="flex flex-col gap-5">
      {/* page-hero — 标题卡片 + 内嵌 KPI 瓷片行 */}
      <div className="page-hero">
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon">
              <MegaphoneIcon size={17} />
            </div>
            <div>
              <div className="page-hero__title">公告发布中心</div>
              <div className="page-hero__sub">起草并发布采购公告、中标公告、政策法规等各类公告通知</div>
            </div>
          </div>

          <div className="page-hero__right">
            {/* 运营数字锚点（2026-11-06 用户裁定：同 :3006 统计三联设计；下线数并入已发布锚点悬停） */}
            <div className="mr-2 hidden items-center lg:flex">
              {([
                { value: String(published), unit: '条', label: '已发布', color: 'var(--accent)', title: stats.publicityEnded > 0 ? `已生效可见 · 另已下线 ${stats.publicityEnded}` : '已生效可见' },
                { value: String(publishedThisMonth), unit: '条', label: '本月发布', color: 'var(--accent-strong)', title: '本月新增公告' },
                { value: totalViews >= 10000 ? `${(totalViews / 10000).toFixed(1)}` : totalViews.toLocaleString('zh-CN'), unit: totalViews >= 10000 ? '万' : '次', label: '累计浏览', color: 'var(--success)', title: '累计曝光量' },
              ] as const).map((s, i) => (
                <div key={s.label} className="flex items-center">
                  {i > 0 && <span className="mx-3 h-9 w-px bg-[oklch(0.6_0.04_258/0.16)]" aria-hidden="true" />}
                  <div className="flex min-w-[52px] flex-col items-center gap-0.5" title={s.title}>
                    <span className="font-mono text-[1.3rem] font-black leading-none tabular-nums" style={{ color: s.color }}>
                      {s.value}<span className="ml-0.5 text-[10px] font-bold">{s.unit}</span>
                    </span>
                    <span className="text-[10px] font-semibold tracking-[0.04em] text-[var(--muted-foreground)]">{s.label}</span>
                  </div>
                </div>
              ))}
            </div>
            {/* 待处理草稿警示胶囊（2026-11-06 KPI 瓷片收编）：>0 才显示、点击开窗速览草稿 */}
            {drafts > 0 && (
              <button type="button" onClick={() => void openDrafts()} title="点击速览待处理草稿" className="cursor-pointer border-0 bg-transparent p-0">
                <StatusBadge tone="orange">待处理草稿 {drafts}</StatusBadge>
              </button>
            )}
            <CompanySelect value={companyId} onChange={setCompanyId} countMode="announcements" />
            <button onClick={() => setShowAllHistories(true)} className="neu-btn-soft">
              <HistoryIcon size={15} /> 公告历史
            </button>
            <button onClick={() => setShowRecycle(true)} className="neu-btn-soft">
              <Trash2 size={15} /> 回收站
            </button>
            <button onClick={() => router.push('/notice/new')} className="neu-btn-soft">
              <PlusCircle size={15} /> 新建公告
            </button>
          </div>
        </div>

        {/* KPI 四瓷片已删（2026-11-06 用户裁定）：已发布/下线/本月/浏览融入副标题，
            待处理草稿入右侧警示胶囊；标题行下长横线保留（公司信息管理同款） */}
        <div className="page-hero__divider" />
      </div>

      {/* 工具行：类型分段切换（左）+ 搜索/状态筛选（右）——2026-09-18 对齐供应商门户公告公示同款 */}
      <div className="flex flex-wrap items-center gap-4">
        <div
          className="neu-segment"
          role="group"
          aria-label="公告类型"
          data-count={String(TYPE_TABS.length)}
          data-index={String(TYPE_TABS.findIndex((t) => t.key === filterType))}
        >
          <span className="neu-segment-thumb" aria-hidden="true" />
          {TYPE_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              className="neu-segment-btn"
              aria-pressed={filterType === t.key}
              onClick={() => { setFilterType(t.key); setPage(1); }}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="relative ml-auto w-[280px] shrink-0">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)] z-10" />
          <input
            type="text"
            placeholder="搜索标题…"
            value={search}
            onChange={e => { setSearch(e.target.value); setPage(1); }}
            className="neu-input neu-input-sm !pl-9"
          />
          {search && (
            <button onClick={() => setSearch('')} className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md hover:bg-[rgba(96,139,239,0.1)] text-[var(--muted-foreground)] z-10">
              <X size={14} />
            </button>
          )}
        </div>
        <select
          value={filterStatus}
          onChange={e => { setFilterStatus(e.target.value as AnnouncementStatus | 'OFFLINED' | ''); setPage(1); }}
          className="workbench-input !w-auto min-w-[110px] shrink-0"
        >
          <option value="">全部状态</option>
          <option value="PUBLISHED">已发布</option>
          <option value="OFFLINED">已下线</option>
          <option value="ARCHIVED">已公示</option>
        </select>
      </div>

      {/* 数据表格（admin 全部公司视图=按公司分组；单公司/非 admin=平铺）*/}
      {selectedCount > 0 && (
        <div className="neu-batch-bar">
          <span className="neu-batch-bar-count">已选 <strong>{selectedCount}</strong> 条</span>
          <div className="neu-batch-bar-spacer" />
          <button onClick={() => runBatch('publish')} className="neu-btn-xs is-success"><Send size={13} /> 发布</button>
          <button onClick={() => runBatch('hide')} className="neu-btn-xs is-danger"><EyeOff size={13} /> 隐藏</button>
          <button onClick={clearSelection} className="neu-btn-xs"><X size={13} /> 取消选择</button>
        </div>
      )}
      {companyViewAll && !loading && sortedItems.length > 0 ? (
        <div className="space-y-5">
          {announcementGroups.map(g => (
            <section key={g.name}>
              <CompanySectionHeader name={g.name} count={g.fullCount} suffix={g.items.length < g.fullCount ? `本页 ${g.items.length}` : undefined} />
              <div className="mt-3">{renderAnnouncementTable(g.items)}</div>
            </section>
          ))}
        </div>
      ) : (
        <>
          {isAdmin && companyId !== 'all' && selectedCompanyName && (
            <div className="mb-3">
              <CompanySectionHeader name={selectedCompanyName} count={data.total} />
            </div>
          )}
          {renderAnnouncementTable(sortedItems)}
        </>
      )}

        <div className="neu-table-card-footer mt-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-xs text-[var(--muted-foreground)]">共 {data.total} 条，第 {page}/{totalPages} 页</span>
          <div className="flex items-center gap-2">
            <button disabled={page <= 1} onClick={() => setPage(p => p - 1)} className="neu-btn-xs disabled:opacity-40">上一页</button>
            <div className="flex items-center gap-1">
              {Array.from({ length: totalPages }, (_, i) => i + 1).slice(Math.max(0, page - 3), Math.max(0, page - 3) + 5).map((p) => (
                <button
                  key={p}
                  onClick={() => setPage(p)}
                  aria-current={p === page ? "page" : undefined}
                  className={p === page ? "h-7 w-7 rounded-[8px] text-xs font-bold text-[var(--accent)] bg-white shadow-[inset_0_1px_0_oklch(1_0_0/0.95),1px_1px_4px_oklch(0.55_0.03_258/0.14),-1px_-1px_2px_oklch(1_0_0/0.9)]" : "h-7 w-7 rounded-[8px] text-xs text-[color:var(--muted-foreground)] hover:text-[color:var(--foreground)] transition-colors"}
                >
                  {p}
                </button>
              ))}
            </div>
            <button disabled={page >= totalPages} onClick={() => setPage(p => p + 1)} className="neu-btn-xs disabled:opacity-40">下一页</button>
          </div>
        </div>

      {partAnn && <ParticipantsModal announcement={partAnn} onClose={() => setPartAnn(null)} />}
      {historyAnnId && <AnnouncementHistoryModal announcementId={historyAnnId} onClose={() => setHistoryAnnId(null)} />}
      {showAllHistories && <AllAnnouncementHistoriesModal onClose={() => setShowAllHistories(false)} companyId={companyId} />}
      {showRecycle && <AnnouncementRecycleModal onClose={() => setShowRecycle(false)} onChanged={load} />}
      {dialog}

      {/* 草稿速览弹窗（2026-10-16）：KPI 点击开窗，不改列表筛选 */}
      {draftsOpen && (
        <Modal
          open
          onClose={() => { setDraftsOpen(false); setDraftsList(null); }}
          size="lg"
          title="待处理草稿"
          description="未发布的公告草稿，点击进入详情继续编辑或发布"
        >
          {draftsLoading ? (
            <div className="flex justify-center py-12 text-[var(--muted-foreground)] text-sm">加载中…</div>
          ) : !draftsList || draftsList.length === 0 ? (
            <div className="py-12 text-center text-[var(--muted-foreground)] text-sm">暂无草稿</div>
          ) : (
            <div className="flex flex-col divide-y divide-[oklch(0.6_0.04_258_/_0.12)]">
              {draftsList.map(a => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => router.push(`/notice/${a.id}`)}
                  className="flex items-center gap-3 px-1 py-3 text-left transition-colors hover:bg-[color-mix(in_oklch,var(--accent)_6%,transparent)]"
                >
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--foreground)]">{a.title}</span>
                  {(() => {
                    // 草稿速览同款红标（审计 F）：定时已过未发布一眼可见
                    if (isOverdueScheduledDraft(a)) return <StatusBadge tone="red">定时未生效</StatusBadge>;
                    const sm = displayStatus(a); return <StatusBadge tone={sm.tone}>{sm.label}</StatusBadge>;
                  })()}
                  <span className="shrink-0 font-mono text-[11px] text-[var(--muted-foreground)]">
                    {a.publishDate ? new Date(a.publishDate).toLocaleDateString('zh-CN') : '—'}
                  </span>
                </button>
              ))}
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}

/* 可排序表头 */
function SortTh({ label, sortKey, current, dir, onToggle, align = 'center' }: {
  label: string; sortKey: SortKey; current: SortKey | null; dir: SortDir; onToggle: (k: SortKey) => void; align?: 'left' | 'center' | 'right';
}) {
  const active = current === sortKey;
  const Indicator = active ? (dir === 'asc' ? ChevronUp : ChevronDown) : ChevronsUpDown;
  return (
    <th data-sortable="true" data-sort={active ? dir : undefined} style={{ textAlign: align }}>
      <button type="button" className="neu-th-sort" onClick={() => onToggle(sortKey)}>
        <span>{label}</span>
        <span className="neu-sort-indicator"><Indicator size={12} /></span>
      </button>
    </th>
  );
}

/* 投标情况弹窗 */
function ParticipantsModal({ announcement, onClose }: { announcement: AnnouncementListItem; onClose: () => void }) {
  const [result, setResult] = useState<ParticipantsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const loadReqIdRef = useRef(0); // R7 终审：接上守卫（此前声明未用）
  const loadedOnceRef = useRef(false);
  useEffect(() => {
    loadedOnceRef.current = false;
    const load = () => {
      const rid = ++loadReqIdRef.current;
      getParticipants(announcement.id)
        .then(r => { if (rid === loadReqIdRef.current) { setResult(r); loadedOnceRef.current = true; } })
        // 轮询期失败保留最近数据（:3007 任务板同款）；仅首拉失败才落「加载失败」态
        .catch(() => { if (rid === loadReqIdRef.current && !loadedOnceRef.current) setResult(null); })
        .finally(() => { if (rid === loadReqIdRef.current) setLoading(false); });
    };
    load();
    // 30s 轮询 + 回前台即时刷新（2026-11-13）：供应商侧确认意向/下载/投递后本弹窗自动跟进，无需手动刷新
    const timer = setInterval(load, 30_000);
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [announcement.id]);
  const pct = result && result.stats.total > 0 ? Math.round((result.stats.submitted / result.stats.total) * 100) : 0;
  const downloadCount = result?.suppliers.filter(s => s.downloadCount > 0).length ?? 0;
  // 同 IP 多家供应商标红（2026-12-08 用户裁定）：任一操作（下载/意向/递交）的 IP 被 ≥2 家共用即红
  const sharedIps = useMemo(() => (result ? collectSharedIps(result.suppliers) : new Set<string>()), [result]);

  // 2026-11-24 用户裁定：弹窗只保留「投标情况」标题，不再显示公告名副标题
  return (
    <Modal
      open
      onClose={onClose}
      size="3xl"
      title="投标情况"
      headerExtra={
        // 导出数据（2026-12-16 用户裁定：仅此列表弹窗加，详情页区块不加；同日二次裁定移至标题栏右侧）：
        // exceljs 全量导出弹窗所见内容；加载失败与导出中禁用（标题栏动作常驻，不随内容态消失）
        <button
          type="button"
          className="neu-btn-xs"
          disabled={!result || exporting}
          onClick={async () => {
            if (!result) return;
            setExporting(true);
            try {
              const name = await exportParticipantsToExcel(result, { id: announcement.id, title: announcement.title });
              toast.success(`已导出：${name}`);
            } catch (err) {
              toast.error(userFacingMessage(err, '导出失败，请重试'));
            } finally {
              setExporting(false);
            }
          }}
        >
          <Download size={13} /> 导出数据
        </button>
      }
    >
      {loading ? (
        <div className="flex flex-col items-center gap-3 py-12">
          <div className="neu-icon-well flex h-12 w-12 items-center justify-center rounded-2xl">
            <RefreshCw size={20} className="animate-spin text-[var(--muted-foreground)]" />
          </div>
          <p className="text-sm text-[var(--muted-foreground)]">加载中…</p>
        </div>
      ) : !result ? (
        <div className="flex flex-col items-center gap-3 py-12">
          <div className="neu-icon-well flex h-12 w-12 items-center justify-center rounded-2xl">
            <FileText size={20} className="text-[var(--muted-foreground)]" />
          </div>
          <p className="text-sm font-semibold text-[var(--foreground)]">加载失败</p>
          <p className="text-xs text-[var(--muted-foreground)]">请稍后重试</p>
        </div>
      ) : (
        <div className="space-y-4">
          {/* 项目概况卡片 */}
          <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
            <div className="flex flex-col gap-3">
              {/* 项目可能为 null（公告未关联项目/项目已删）——仅项目概况头部加守卫，统计区不受影响 */}
              {result.project && (
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex flex-col gap-1">
                    <h3 className="text-[15px] font-bold leading-snug text-[var(--foreground)]">{result.project.name}</h3>
                    <span className="text-[11px] font-medium text-[var(--muted-foreground)] tabular-nums">
                      项目编号 {result.project.projectCode || '—'}
                      {result.project.stage && <> · {STAGE_LABEL[result.project.stage] ?? result.project.stage}</>}
                    </span>
                  </div>
                  {result.project.deadline && (
                    <span className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-semibold tabular-nums text-[var(--muted-foreground)]">
                      截止 {new Date(result.project.deadline).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                    </span>
                  )}
                </div>
              )}

              {/* 投标提交进度（含参与/意向/下载计数——2026-11-13 用户裁定：KPI 瓷片行并入此处） */}
              {result.stats.total > 0 && (
                <div className="mt-1">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-xs font-semibold text-[var(--foreground)]">投递进度</span>
                    <span className="text-xs tabular-nums font-semibold text-[var(--accent)]">
                      已投递 {result.stats.submitted}/{result.stats.total}
                    </span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-[var(--muted)]">
                    <div className="h-full rounded-full bg-[var(--success)] transition-all duration-600" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] tabular-nums text-[var(--muted-foreground)]">
                    <span>已确认参与 <strong className="text-[var(--accent)]">{result.stats.intentConfirmed}</strong></span>
                    <span className="text-[var(--muted-foreground)]/50">·</span>
                    <span>已下载文件 <strong className="text-[var(--foreground)]">{downloadCount}</strong></span>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 供应商表格 */}
          <div className="overflow-x-auto rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
            <table className="neu-table participants-table w-full min-w-[640px] text-sm">
              <thead>
                <tr>
                  <th className="text-left">供应商</th>
                  <th className="text-left">业务标签</th>
                  <th className="text-center">下载</th>
                  <th className="text-center">拟参与</th>
                  <th className="text-center">投递状态</th>
                </tr>
              </thead>
              <tbody>
                {result.suppliers.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-12 text-center">
                      <div className="flex flex-col items-center gap-2">
                        <FileText size={20} className="text-[var(--muted-foreground)]/50" />
                        <p className="text-sm font-semibold text-[var(--foreground)]">暂无供应商参与</p>
                        <p className="max-w-[280px] text-xs leading-relaxed text-[var(--muted-foreground)]">
                          发布采购文件后，下载或投递的供应商将在此展示
                        </p>
                      </div>
                    </td>
                  </tr>
                ) : result.suppliers.map((s, i) => (
                  <tr key={i} className={s.submitted ? '' : 'opacity-70'}>
                    <td>
                      <div className="flex flex-col gap-0.5">
                        <span className="text-[0.85rem] font-bold text-[var(--foreground)]">{s.supplierName}</span>
                        {s.withdrawn && <span className="text-[10px] font-semibold text-[var(--danger)]">已撤回</span>}
                      </div>
                    </td>
                    <td>
                      <div className="flex flex-wrap gap-1">
                        {s.tags?.length ? s.tags.slice(0, 3).map((t, j) => (
                          <span key={j} className="inline-flex rounded-[5px] bg-[color-mix(in_oklch,var(--accent)_10%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent)]">{t}</span>
                        )) : <span className="text-[11px] text-[var(--muted-foreground)]/60">—</span>}
                      </div>
                    </td>
                    {/* 三状态列统一形态（2026-11-13 用户裁定）：状态徽章 + 其下 10px 时间行；
                        下载列在意向列前（2026-11-24 用户裁定，与开标确认面板/PDF 导出同序） */}
                    <td className="text-center">
                      <div className="flex flex-col items-center gap-0.5">
                        <StatusPill text={s.lastDownloadAt ? '已下载' : '未下载'} tone={s.lastDownloadAt ? 'success' : 'muted'} />
                        <StatusTime iso={s.lastDownloadAt} extra={s.downloadCount > 1 ? ` · ${s.downloadCount}次` : undefined} ip={s.lastDownloadIp} danger={!!s.lastDownloadIp && sharedIps.has(s.lastDownloadIp)} />
                      </div>
                    </td>
                    <td className="text-center">
                      <div className="flex flex-col items-center gap-0.5">
                        <StatusPill text={s.intentConfirmedAt ? '已确认' : '未确认'} tone={s.intentConfirmedAt ? 'accent' : 'muted'} />
                        <StatusTime iso={s.intentConfirmedAt} extra={undefined} ip={s.confirmedIp} danger={!!s.confirmedIp && sharedIps.has(s.confirmedIp)} />
                      </div>
                    </td>
                    <td className="text-center">
                      <div className="flex flex-col items-center gap-0.5">
                        <StatusPill
                          text={s.withdrawn ? '已撤回' : s.submitted ? '已投递' : '未投递'}
                          tone={s.withdrawn ? 'danger' : s.submitted ? 'success' : 'muted'}
                        />
                        <StatusTime iso={s.submittedAt} extra={undefined} ip={s.submittedIp} danger={!!s.submittedIp && sharedIps.has(s.submittedIp)} />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Modal>
  );
}

/* 三状态列统一形态（2026-11-13）：StatusPill 状态徽章 + StatusTime 时间行（无则 — 占位保持节奏） */
function StatusPill({ text, tone }: { text: string; tone: 'success' | 'accent' | 'danger' | 'muted' }) {
  const toneCls =
    tone === 'success' ? 'bg-[color-mix(in_oklch,var(--success)_18%,transparent)] text-[var(--success)]'
    : tone === 'accent' ? 'bg-[color-mix(in_oklch,var(--accent)_14%,transparent)] text-[var(--accent)]'
    : tone === 'danger' ? 'bg-[color-mix(in_oklch,var(--danger)_18%,transparent)] text-[var(--danger)]'
    : 'bg-[var(--muted)]/50 text-[var(--muted-foreground)]';
  return <span className={`inline-flex items-center rounded-md px-2 py-1 text-[11px] font-semibold ${toneCls}`}>{text}</span>;
}

function StatusTime({ iso, extra, ip, danger }: { iso?: string | null; extra?: string; ip?: string | null; danger?: boolean }) {
  if (!iso) return <span className="text-[10px] text-[var(--muted-foreground)]/40">—</span>;
  const d = new Date(iso);
  return (
    <>
      <span className="text-[10px] tabular-nums text-[var(--muted-foreground)]">
        {d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })}{' '}
        {d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}{extra}
      </span>
      {ip && (
        <span className={`text-[10px] tabular-nums ${danger ? 'font-semibold text-[var(--danger)]' : 'text-[var(--muted-foreground)]/70'}`}>
          IP {ip}
        </span>
      )}
    </>
  );
}
