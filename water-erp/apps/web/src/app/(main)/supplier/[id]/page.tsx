'use client';

import { Fragment, useEffect, useState, useCallback } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { getSupplier, getSupplierChanges, getSupplierEvaluations, getQualifications, approveChange, rejectChange, approveSupplier, rejectSupplier, returnSupplier, updateSupplierStatus, restoreSupplier, updateSupplierTags, getTagVocabulary, blacklistSupplier, unblacklistSupplier, revealSupplierField, getCorrectionDiff } from '@/lib/api/supplier';
import type { Supplier, SupplierChangeRecord, SupplierEvaluation, SupplierQualification } from '@/lib/types';
import type { RsvpHistoryResult, TagVocabularyItem, CorrectionDiffResult } from '@/lib/api/supplier';
import { getRsvpHistory } from '@/lib/api/supplier';
import { CorrectionDiffList } from '@/components/supplier/correction-diff-list';
import { splitQualificationItems } from '@/lib/qualification-split';
// ApprovalTimeline 已随变更表格版下线（2026-11-09）：混排组件内自带展开时间线
import { AlertBanner, type AlertSeverity, StatusBadge, Modal } from '@/components/workbench';
import { useSupplierAlerts } from '@/lib/hooks/use-alerts';
import { LEVEL_LABEL, LEVEL_COLOR, SUPPLIER_STATUS_LABEL } from '@water-erp/shared';
import type { AuthUser } from '@/lib/api/auth';
import { fetchCurrentUser } from '@/lib/api/auth';
import { CheckCircle2, Check, Search, X, XCircle, RotateCcw, FileCheck, Building2, ShieldCheck, Calendar, CalendarDays, Award, User, Users, MapPin, Phone, Mail,  FolderOpen, Plus, Loader2, Briefcase, Pencil, Globe, IdCard, Map, Factory, Landmark, Trophy, Paperclip, HandCoins, AtSign, AlertTriangle } from 'lucide-react';
import { SupplierTimeline } from '@/components/supplier/timeline';
import { ApprovalChangeHistory } from '@/components/supplier/approval-change-history';
import { PortraitTab } from '@/components/supplier/portrait-tab';
import { ParticipationTab } from '@/components/supplier/participation-tab';
import { MediaThumb } from '@/components/supplier/media-thumb';
import { CREDIT_QUAL_TYPES } from '@/components/supplier/registration-material-sections';
import { normalizeEnterpriseType } from '@/lib/utils/enterprise-type';
import { CopyIconButton } from '@/components/copy-icon-button';
import { userFacingMessage } from '@water-erp/client';
import { summarizeChangeValue } from '@/lib/change-value-summary';

// 2026-10-23 板块合并（11→5）+ 2026-11-23（6→5，用户裁定）：rsvp 邀请回执经历并入 participation
// 参与情况（同域：受邀响应/意向/投递履约闭环）；旧深链键经 MERGED_TAB 归组映射
// 企业信用（2026-12-18 用户裁定）：按注册向导步骤划分，从「资质材料」拆出独立 tab
type TabKey = 'info' | 'portrait' | 'qualifications' | 'credit' | 'evaluations' | 'participation';
const MERGED_TAB: Record<string, TabKey> = {
  info: 'info', portrait: 'portrait', qualifications: 'qualifications', credit: 'credit', evaluations: 'evaluations', participation: 'participation',
  contacts: 'info', links: 'info', changes: 'info', records: 'evaluations', documents: 'qualifications',
  rsvp: 'participation', communications: 'participation',
};

const STATUS_LABEL: Record<string, string> = SUPPLIER_STATUS_LABEL; // 统一 shared 口径（第五处分叉，2026-09-29 收编）
const STATUS_TONE: Record<string, 'green' | 'blue' | 'orange' | 'red' | 'gray'> = {
  APPROVED: 'green', PENDING: 'blue', RETURNED: 'orange', REJECTED: 'red', DISABLED: 'gray', BLACKLIST: 'red',
};
const GRADE_TONE: Record<string, string> = { A: 'green', B: 'blue', C: 'orange', D: 'yellow', E: 'red' };

/** 单字段展示：空值淡化；copy 启用值右侧复制图标按钮（2026-11-09 统一图标形态，与专家详情同款）。
 *  紧凑定义项（2026-11-06 参照专家详情 2026-11-04 口径：白瓷片占位大、显散）——
 *  无底色无投影，纯 label 小字 + 值排版，靠网格与 FieldGroup 分组组织 */

function InfoField({
  label,
  value,
  mono = false,
  full = false,
  copy,
}: {
  label: React.ReactNode; // 允许 PII 揭示按钮随标签内联
  value?: string | null;
  mono?: boolean;
  full?: boolean;
  /** 明文字段只给 label；掩码字段再给 getText 取明文 */
  copy?: { label: string; getText?: () => Promise<string | null | undefined> };
}) {
  const empty = !value || !value.trim();
  return (
    <div className={`group flex min-w-0 flex-col gap-1 py-1 ${full ? 'col-span-full' : ''}`}>
      <span className="text-[10px] font-semibold uppercase tracking-[0.08em] leading-none text-[var(--muted-foreground)]">{label}</span>
      <div className="flex min-w-0 items-center gap-1">
        <span
          className={`min-w-0 break-words text-[13px] font-semibold leading-snug tabular-nums text-[var(--foreground)] ${mono ? 'font-mono tracking-tight' : ''} ${empty ? 'font-normal text-[var(--muted-foreground)]/55' : ''}`}
        >
          {empty ? '—' : value}
        </span>
        {copy && (!empty || copy.getText) && <CopyIconButton value={value} getText={copy.getText} label={copy.label} />}
      </div>
    </div>
  );
}

/** 分组标题（v3）：左侧 accent 竖点 + 粗标签——比 hairline 更醒目的分区 */
function FieldGroup({ label }: { label: string }) {
  return (
    <div className="col-span-full mt-2 flex items-center gap-2 first:mt-0">
      <span className="h-3 w-1 rounded-full bg-[var(--accent)]/70" />
      <span className="text-[11px] font-extrabold tracking-[0.1em] text-[color:var(--muted-foreground)]">{label}</span>
      <span className="flex-1 border-t" style={{ borderTopColor: "oklch(0.6 0.04 258 / 0.16)" }} />
    </div>
  );
}

/** 区块标题：小号大写 + 图标 */
// DOC_TYPES/DOC_TYPE_LABEL 已删（2026-11-06 用户裁定，随文件档案整节移除）

function SectionTitle({ icon: Icon, children }: { icon: React.ComponentType<{ size?: number }>; children: React.ReactNode }) {
  return (
    <h3 className="mb-4 flex items-center gap-2 text-[11px] font-extrabold uppercase tracking-wider text-[var(--muted-foreground)]">
      <Icon size={13} />{children}
    </h3>
  );
}

export default function SupplierDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [supplier, setSupplier] = useState<Supplier | null>(null);
  const [qualifications, setQualifications] = useState<SupplierQualification[]>([]);
  const [evaluations, setEvaluations] = useState<SupplierEvaluation[]>([]);
  const [changes, setChanges] = useState<SupplierChangeRecord[]>([]);
  // 补正变更清单（2026-11-24）：退回时点快照 vs 当前申请比对，仅补正周期内有变化时展示
  const [correctionDiff, setCorrectionDiff] = useState<CorrectionDiffResult | null>(null);
  // 履约评价行展开（2026-10-23）：点击行看详情——四维等级/评语/评价人/关联项目（与变更记录同款模式）
  const [expandedEvalId, setExpandedEvalId] = useState<string | null>(null);
  // tab 深链（2026-09-29 审批「详情」入口直达资质材料）：?tab=xxx——初值恒 info（SSR/客户端
  // 一致，防 hydration mismatch——曾用 typeof window 分支作初值，2026-10-23 随板块合并一并修正），
  // 挂载后读取并经 MERGED_TAB 归组映射（旧键 contacts/links/changes/records/documents/communications 兼容）
  const [activeTab, setActiveTab] = useState<TabKey>('info');
  useEffect(() => {
    const t = new URL(window.location.href).searchParams.get('tab') || '';
    if (MERGED_TAB[t]) setActiveTab(MERGED_TAB[t]);
  }, []);
  const [loading, setLoading] = useState(true);

  // 注册审批=归属公司管理账号（2026-09-26 改定；后端 @Roles + 公司域校验同步）
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const isAdmin = ['admin', 'leader', 'staff'].includes(currentUser?.role ?? '');
  useEffect(() => { fetchCurrentUser().then(setCurrentUser).catch(() => {/* ignore */}); }, []);

  // 变更审核弹窗
  const [reviewModal, setReviewModal] = useState<{ changeId: string; type: 'approve' | 'reject' } | null>(null);
  const [reviewReason, setReviewReason] = useState('');
  const [reviewLoading, setReviewLoading] = useState(false);

  // 审批操作（内联底部栏，仅 approve/reject/return）
  const [approvalMode, setApprovalMode] = useState<'approve' | 'reject' | 'return' | null>(null);
  const [approvalReason, setApprovalReason] = useState('');
  const [approvalLoading, setApprovalLoading] = useState(false);

  // 状态操作弹窗（停用/黑名单/解除黑名单，保留 modal）
  const [actionModal, setActionModal] = useState<{ type: 'disable' | 'blacklist' | 'unblacklist' | 'restore'; supplier: Supplier } | null>(null);
  // CTS A-213 奖惩记录已删（2026-11-06 用户裁定）——状态/表单/加载链整组移除
  // CTS A-216 人员标注
  const [actionReason, setActionReason] = useState('');
  const [actionLoading, setActionLoading] = useState(false);

  // 业务标签编辑弹窗（2026-11-06 重构：三层 picker——搜索/已选条/词表+新建，
  // 与供应商选取 BusinessTagsPicker 同款设计）
  const [tagsModal, setTagsModal] = useState(false);
  const [editTags, setEditTags] = useState<string[]>([]);
  const [tagVocab, setTagVocab] = useState<TagVocabularyItem[]>([]);
  const [tagQuery, setTagQuery] = useState('');
  // PII 明文揭示（等保+密评）：详情默认掩码；点「明文」调 reveal 端点（后端 SensitiveAccessLog 留痕）
  const [revealedPii, setRevealedPii] = useState<Record<string, string>>({});
  const [revealingPii, setRevealingPii] = useState<string | null>(null);
  const toggleRevealPii = async (entity: 'supplier' | 'contact' | 'bankAccount', targetId: string | undefined, field: string) => {
    const key = `${entity}:${targetId ?? ''}:${field}`;
    if (revealedPii[key] !== undefined) {
      setRevealedPii(prev => { const n: Record<string, string> = { ...prev }; delete n[key]; return n; });
      return;
    }
    setRevealingPii(key);
    try {
      const r = await revealSupplierField(id, { entity, targetId, field });
      const v = r.value;
      if (v) { setRevealedPii(prev => ({ ...prev, [key]: v })); toast.success('已揭示（本次揭示已留审计日志）'); }
      else toast.error('该项暂无内容');
    } catch (e: any) { toast.error(userFacingMessage(e, '揭示失败')); }
    setRevealingPii(null);
  };
  const PiiRevealBtn = ({ entity, targetId, field }: { entity: 'supplier' | 'contact' | 'bankAccount'; targetId?: string; field: string }) => (
    <button onClick={() => toggleRevealPii(entity, targetId, field)} disabled={revealingPii === `${entity}:${targetId ?? ''}:${field}`}
      className="neu-btn-xs is-ghost ml-1.5 !px-2 !py-0.5 !text-[10px] shrink-0" title="揭示明文（写入审计日志）">
      {revealingPii === `${entity}:${targetId ?? ''}:${field}` ? '…' : revealedPii[`${entity}:${targetId ?? ''}:${field}`] !== undefined ? '复原' : '明文'}
    </button>
  );
  const [tagsSaving, setTagsSaving] = useState(false);

  const [barCollapsed, setBarCollapsed] = useState(false);
  const closeApproval = () => { setApprovalMode(null); setApprovalReason(''); };

  const loadAll = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    const [s, q, e, c, d] = await Promise.all([
      getSupplier(id).catch(() => null),
      getQualifications(id).catch(() => []),
      getSupplierEvaluations(id).catch(() => []),
      getSupplierChanges(id).catch(() => []),
      getCorrectionDiff(id).catch(() => null),
    ]);
    setSupplier(s);
    setQualifications(q);
    setEvaluations(e);
    setChanges(c);
    setCorrectionDiff(d);
    setLoading(false);
  }, [id]);

  // 沟通记录已删（2026-11-06 用户裁定）：communications/commLoading 状态随整节移除
  // 邀请回执经历（2026-10-21 回执锁定口径）：进入 tab 时懒加载——邀请统计 + 逐条回执轨迹；
  // overrideAfterAccept（确认后被采购方改为拒绝）为经历警示核心口径
  const [rsvpHistory, setRsvpHistory] = useState<RsvpHistoryResult | null>(null);
  const [rsvpLoading, setRsvpLoading] = useState(false);
  // 文件档案已删（2026-11-06 用户裁定）：documents/docLoading 状态随整节移除

  // 归属公司区块已删（2026-11-09 用户裁定）：companyLinks/linkBusyId/toggleCompanyLink
  // 整组移除（后端 company-links 端点保留未动，:3004 供应商端自视归属另有消费面）

  useEffect(() => { loadAll(); }, [loadAll]);
  // 奖惩记录加载链已删（2026-11-06 用户裁定，随录入/展示整组移除）
  const loadRsvpHistory = useCallback(() => {
    if (!id) return;
    setRsvpLoading(true);
    getRsvpHistory(id)
      .then(setRsvpHistory)
      .catch(() => setRsvpHistory(null))
      .finally(() => setRsvpLoading(false));
  }, [id]);
  useEffect(() => { if (activeTab === 'participation') loadRsvpHistory(); }, [activeTab, loadRsvpHistory]);
  useEffect(() => {
    // 2026-10-23 板块合并：懒加载挂到合并后的 tab 键（沟通记录懒加载已删 2026-11-06）
    // 文件档案懒加载已删（2026-11-06 用户裁定，随整节移除）
    // 归属公司懒加载已删（2026-11-09 用户裁定，随整节移除）
  }, [activeTab, id]);

  const supplierAlerts = useSupplierAlerts(id as string);
  const alertItems = supplierAlerts.expiringQualifications.map((q) => {
    const severity: AlertSeverity = q.daysLeft < 0 || q.daysLeft < 7 ? 'red' : q.daysLeft < 30 ? 'orange' : 'orange-light';
    const prefix = q.daysLeft < 0 ? '已过期' : q.daysLeft < 7 ? '即将过期' : q.daysLeft < 30 ? '即将到期' : '注意到期';
    return { severity, title: `${prefix}：${q.name}`, detail: `有效期至 ${new Date(q.validTo).toLocaleDateString('zh-CN')}（${q.daysLeft < 0 ? '已过期' : `剩 ${q.daysLeft} 天`}）` };
  });

  // 变更审核
  const handleReviewChange = async () => {
    if (!reviewModal) return;
    setReviewLoading(true);
    try {
      if (reviewModal.type === 'approve') await approveChange(reviewModal.changeId);
      else await rejectChange(reviewModal.changeId, reviewReason);
      toast.success(reviewModal.type === 'approve' ? '变更已通过' : '变更已拒绝');
      setReviewModal(null); setReviewReason(''); loadAll();
    } catch { toast.error('操作失败'); }
    setReviewLoading(false);
  };

  // 审批操作（乐观更新 + 撤销 toast）
  const handleApproval = async () => {
    if (!supplier || !approvalMode) return;
    // 三级审批：staff/leader 级通过须填同意缘由（终审可选）；驳回/退回理由必填
    const modalStage = supplier.reviewStage ?? 'STAFF';
    if (approvalMode === 'approve') {
      if (modalStage !== 'ADMIN' && !approvalReason.trim()) { toast.error(`请填写${modalStage === 'STAFF' ? '初审' : '复审'}的同意缘由（后级审批人将据此复核）`); return; }
    } else if (!approvalReason.trim()) { toast.error('请填写原因'); return; }

    const label = approvalMode === 'approve' ? '已通过' : approvalMode === 'return' ? '已退回补正' : '已拒绝';
    const prevStatus = supplier.status as string;
    const prevReturn = supplier.returnReason;
    const prevReject = supplier.rejectReason;
    const newStatus = (approvalMode === 'approve' ? 'APPROVED' : approvalMode === 'return' ? 'RETURNED' : 'REJECTED') as Supplier['status'];

    // 乐观更新
    setSupplier(s => s ? { ...s, status: newStatus, returnReason: approvalMode === 'return' ? approvalReason : undefined, rejectReason: approvalMode === 'reject' ? approvalReason : undefined } : s);
    closeApproval();

    let cancelled = false;
    toast(`${label}「${supplier.name}」`, {
      description: '4 秒内可撤销',
      duration: 4000,
      action: { label: '撤销', onClick: () => { cancelled = true; setSupplier(s => s ? { ...s, status: prevStatus as Supplier['status'], returnReason: prevReturn, rejectReason: prevReject } : s); } },
    });

    await new Promise(r => setTimeout(r, 4200));
    if (cancelled) return;

    setApprovalLoading(true);
    try {
      if (approvalMode === 'approve') await approveSupplier(supplier.id, approvalReason.trim() || undefined);
      else if (approvalMode === 'reject') await rejectSupplier(supplier.id, approvalReason);
      else if (approvalMode === 'return') await returnSupplier(supplier.id, approvalReason);
      loadAll();
    } catch (e: any) { toast.error(userFacingMessage(e, '操作失败')); loadAll(); }
    setApprovalLoading(false);
  };

  // 状态操作（停用/黑名单/解除黑名单；CTS A-215 黑名单走专用端点带校验与通知）
  const handleStatusAction = async () => {
    if (!actionModal || !actionReason.trim()) { toast.error('请填写原因'); return; }
    setActionLoading(true);
    try {
      if (actionModal.type === 'disable') {
        await updateSupplierStatus(actionModal.supplier.id, 'DISABLED', actionReason);
        toast.success('已停用');
      } else if (actionModal.type === 'blacklist') {
        await blacklistSupplier(actionModal.supplier.id, actionReason);
        toast.success('已加入黑名单并通知供应商');
      } else if (actionModal.type === 'restore') {
        await restoreSupplier(actionModal.supplier.id, actionReason);
        toast.success('已恢复入库');
      } else {
        await unblacklistSupplier(actionModal.supplier.id, actionReason);
        toast.success('已解除黑名单，恢复入库');
      }
      setActionModal(null); setActionReason(''); loadAll();
    } catch (e: any) { toast.error(userFacingMessage(e, '操作失败')); }
    setActionLoading(false);
  };

  // CTS A-213 奖惩记录已删（2026-11-06 用户裁定）：loadRewardRecords/handleAddRecord 整组移除

  // CTS A-216 人员类别标注已删（2026-11-06 用户裁定——工具条+表格列整组移除，
  // 后端 updateContactPersonnel 端点保留未动）

  // 业务标签编辑
  const handleSaveTags = async () => {
    if (!supplier) return;
    const filled = editTags.filter(t => t.trim());
    if (filled.length < 2) { toast.warning('请至少保留 2 个业务标签'); return; }
    setTagsSaving(true);
    try {
      await updateSupplierTags(supplier.id, filled);
      toast.success('业务标签已更新'); setTagsModal(false); loadAll();
    } catch (e: any) { toast.error(e?.response?.data?.error || e?.message || '更新失败'); }
    setTagsSaving(false);
  };

  if (loading) return (
    <div className="space-y-5 animate-pulse">
      <div className="neu-card-static !rounded-2xl h-24" />
      <div className="flex gap-2 pb-1">{Array.from({ length: 6 }).map((_, i) => <div key={i} className="skeleton h-8 w-20 rounded-lg" />)}</div>
      <div className="neu-card-static !rounded-2xl p-6 space-y-4">
        <div className="grid grid-cols-3 gap-6">{Array.from({ length: 9 }).map((_, i) => <div key={i}><div className="skeleton h-3 w-16 mb-1" /><div className="skeleton h-5 w-32" /></div>)}</div>
      </div>
    </div>
  );
  if (!supplier) return <div className="py-20 text-center text-sm text-[var(--danger)]">供应商不存在</div>;

  const backFrom = (typeof window !== 'undefined' ? new URL(window.location.href).searchParams.get('from') : null);
  const backPath = backFrom === 'selection' ? '/supplier/selection' : '/supplier/repository';
  const backLabel = backFrom === 'selection' ? '返回供应商选取' : '返回列表';
  const breadcrumbRoot = backFrom === 'selection' ? '供应商选取' : '供应商库';

  const stLabel = STATUS_LABEL[supplier.status] || supplier.status;
  const stTone = STATUS_TONE[supplier.status] || 'gray';
  const isPending = supplier.status === 'PENDING' || supplier.status === 'RETURNED';
  // 审批操作栏口径（2026-11-23 裁定）：PENDING 且轮到我的级才显示——补正中（RETURNED）
  // 只读（信息区保留）；已流转他级不显示（后端 400/403 兜底）。leader 代初审细分归审批中心。
  const myStage = (supplier.reviewStage ?? 'STAFF') as string;
  const canReview = supplier.status === 'PENDING' && (
    (currentUser?.role === 'admin' && myStage === 'ADMIN') ||
    (currentUser?.role === 'leader' && myStage === 'LEADER') ||
    (currentUser?.role === 'staff' && myStage === 'STAFF')
  );
  const isRejected = supplier.status === 'REJECTED';
  const daysSinceReg = Math.floor((Date.now() - new Date(supplier.createdAt).getTime()) / (1000 * 60 * 60 * 24));
  // 入库时间（2026-10-22 用户口径）：首次审批通过时刻（entryAt），无留痕回退注册时间
  const entryDate = new Date(supplier.entryAt ?? supplier.createdAt);

  // 按注册步骤拆分资质行（2026-12-18 用户裁定）：五类信用材料归「企业信用」tab，
  // 其余（含法定代表人身份证、营业执照等）留「资质材料」——名单与注册审批面同源
  const creditQuals = qualifications.filter(q => (CREDIT_QUAL_TYPES as string[]).includes(q.type));
  const regularQuals = qualifications.filter(q => !(CREDIT_QUAL_TYPES as string[]).includes(q.type));

  const tabs: { key: TabKey; label: string; count?: number }[] = [
    { key: 'info', label: '基本信息' },
    { key: 'portrait', label: '画像与动态' },
    // 合并计数（2026-10-23）：资质+文件 / 评价+奖惩；2026-11-23 邀请回执并入参与情况
    // 角标随拆分各自计数（2026-12-18）：资质材料不含信用材料
    { key: 'qualifications', label: '资质材料', count: regularQuals.length },
    { key: 'credit', label: '企业信用', count: creditQuals.length },
    { key: 'participation', label: '参与情况', count: rsvpHistory?.stats.invited },
    { key: 'evaluations', label: '履约评价', count: evaluations.length },
  ];

  const getQualStatus = (q: SupplierQualification) => {
    if (!q.validTo) return { label: '长期有效', color: 'var(--success)' };
    const diffDays = (new Date(q.validTo).getTime() - Date.now()) / (1000 * 60 * 60 * 24);
    if (diffDays < 0) return { label: '已过期', color: 'var(--danger)' };
    if (diffDays < 90) return { label: '即将到期', color: 'var(--warning)' };
    return { label: '有效', color: 'var(--success)' };
  };

  const evalLevelCounts: Record<string, number> = { A: 0, B: 0, C: 0, D: 0, E: 0 };
  evaluations.forEach(e => {
    const fg = e.finalGrade || (e as any).level;
    if (fg && evalLevelCounts.hasOwnProperty(fg)) evalLevelCounts[fg]++;
  });
  // 最常见等级
  let mostCommonGrade = '';
  let maxCount = 0;
  for (const [g, c] of Object.entries(evalLevelCounts)) { if (c > maxCount) { maxCount = c; mostCommonGrade = g; } }

  // 统计口径随拆分（2026-12-18）：有效期健康度只按资质材料算——信用材料是截图/证明类、
  // 无有效期语义，混入只会稀释；「资质概览」速览条与「资质材料」tab 统计条共用本组
  const qualStats = {
    total: regularQuals.length,
    valid: regularQuals.filter(q => getQualStatus(q).label === '有效').length,
    expiring: regularQuals.filter(q => getQualStatus(q).label === '即将到期').length,
    expired: regularQuals.filter(q => getQualStatus(q).label === '已过期').length,
  };

  /** 资质卡片渲染（2026-12-18 拆 tab 时从内联 map 抽出）：「资质材料」与「企业信用」两 tab
   *  共用同一份——多合一名称拆分 / 有效期进度条 / 材料原件平铺逻辑不分叉 */
  const renderQualCard = (q: SupplierQualification, fileCaption = '证照原件') => {
    const qs = getQualStatus(q);
    const now = new Date();
    const totalDays = q.validFrom && q.validTo
      ? (new Date(q.validTo).getTime() - new Date(q.validFrom).getTime()) / (1000 * 60 * 60 * 24)
      : 0;
    const elapsedDays = q.validFrom
      ? (now.getTime() - new Date(q.validFrom).getTime()) / (1000 * 60 * 60 * 24)
      : 0;
    const pct = totalDays > 0 ? Math.max(0, Math.min(100, (elapsedDays / totalDays) * 100)) : 0;
    const barColor = qs.label === '已过期' ? 'var(--danger)' : qs.label === '即将到期' ? 'var(--warning)' : 'var(--success)';

    return (
      <div key={q.id} className="neu-card-static !rounded-xl p-5">
        <div className="flex justify-between items-start mb-3">
          <StatusBadge tone="blue">{q.type}</StatusBadge>
          <span className="text-xs px-2.5 py-1 rounded font-semibold" style={{ color: qs.color, backgroundColor: `color-mix(in oklch, ${qs.color} 12%, transparent)` }}>{qs.label}</span>
        </div>
        {q.type !== '法定代表人身份证' && (() => {
          // 多合一名称拆分（2026-11-09 用户裁定）：一条记录塞进多项资质/许可/认证时
          // 按分类拆条目展示；单项/不可识别形态保持原文标题。
          // 身份证型不渲染文件名标题（2026-11-20）——原实现把正面文件名当标题、
          // 主文件图片整段漏渲染；现正反面直接平铺展示、自带说明 caption
          const groups = splitQualificationItems(q.name);
          if (!groups) return <p className="font-bold text-[var(--foreground)] text-sm mb-3">{q.name}</p>;
          const total = groups.reduce((n, g) => n + g.items.length, 0);
          return (
            <div className="mb-3">
              <p className="mb-2 text-[10px] font-bold uppercase tracking-wider text-[var(--muted-foreground)]">共 {total} 项 · 已按条目拆分</p>
              <div className="space-y-2">
                {groups.map(g => (
                  <div key={g.label || 'items'}>
                    {g.label && <p className="mb-1 text-[10px] font-bold text-[var(--muted-foreground)]">{g.label}</p>}
                    <div className="flex flex-wrap gap-1.5">
                      {g.items.map((it, i) => <span key={i} className="biz-tag">{it}</span>)}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          );
        })()}
        {q.validFrom && q.validTo ? (
          <div className="space-y-1.5">
            <div className="flex justify-between text-[10px]">
              <span className="text-[var(--muted-foreground)]">{new Date(q.validFrom).toLocaleDateString('zh-CN')}</span>
              <span className="text-[var(--muted-foreground)]">{new Date(q.validTo).toLocaleDateString('zh-CN')}</span>
            </div>
            <div className="h-1.5 rounded-full bg-[var(--muted)]/30 overflow-hidden">
              <div className="h-full rounded-full transition-all duration-500" style={{ width: `${pct}%`, backgroundColor: barColor }} />
            </div>
          </div>
        ) : (
          <p className="text-xs text-[var(--success)] font-semibold">长期有效</p>
        )}
        {/* 材料原件平铺（2026-11-20 用户裁定）：主文件 + 附加材料直接展示——
            图片缩略图点击放大（支持旋转/缩放），PDF 走窗口内预览。
            修复：原实现主文件（身份证人像面/营业执照）整段漏渲染、附加材料只有
            裸链接无图可看 */}
        <div className="mt-3 border-t border-[var(--border)] pt-2.5">
          {(q.fileUrl || (q.attachments ?? []).some(a => a?.url)) ? (
            <div className="flex flex-wrap gap-2.5">
              {q.fileUrl && (
                <MediaThumb url={q.fileUrl} name={q.name}
                  caption={q.type === '法定代表人身份证' ? '正面 · 人像面' : fileCaption} />
              )}
              {(q.attachments ?? []).filter(a => a?.url).map((att, i) => (
                <MediaThumb key={`${q.id}-att-${i}`} url={att.url} name={att.name || `附件 ${i + 1}`}
                  caption={q.type === '法定代表人身份证' && i === 0 ? '反面 · 国徽面' : (att.name || `附件 ${i + 1}`)} />
              ))}
            </div>
          ) : (
            <p className="text-[10px] text-[var(--muted-foreground)]">未上传材料文件</p>
          )}
        </div>
      </div>
    );
  };

  const primaryContact = supplier.contacts?.find(c => c.isPrimary);
  const pendingHint = supplier.status === 'RETURNED' ? '补正中' : '待审核';

  return (
    <div className={`flex flex-col gap-5 ${canReview ? 'pb-24' : ''}`}>
      {/* ── 返回按钮 ── */}
      <button onClick={() => router.push(backPath)} className="flow-back shrink-0 self-start">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="flow-back-arrow">
          <path d="M15 18l-6-6 6-6" />
        </svg>
        {backLabel}
      </button>

      {/* page-hero — 供应商名称 + 核心识别信息 */}
      <div className="page-hero">
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon">
              <Building2 size={17} />
            </div>
            <div className="min-w-0">
              <div className="page-hero__title truncate">
                {supplier.name}
                {/* 编号瓷片（2026-10-22 重编）：{归属公司编码}-{入库序号}（后端 companyNo），无归属公司回退平台序列 */}
                <span
                  className="ml-2 inline-flex items-center rounded-md bg-[color-mix(in_oklch,var(--muted-foreground)_9%,transparent)] px-2 py-0.5 align-middle font-mono text-[12px] font-medium tracking-wide text-[color:var(--muted-foreground)]"
                  title={supplier.companyNo ? `供应商编号：归属公司编码-入库序号（多公司挂靠以主归属为准）` : `供应商编号 · 平台序列，未归属公司`}
                >{supplier.companyNo ?? supplier.supplierNo}</span>
              </div>
              <div className="page-hero__sub truncate">
                {/* admin 专属归属公司段（2026-11-09）：全视野跨公司辨识，常显于 hero 副标题首位；
                    staff/leader 本公司隔离、所见即本公司，不渲染 */}
                {currentUser?.role === 'admin' && (
                  <>
                    <span className="inline-flex items-center gap-1 font-semibold text-[var(--accent)]" title="归属公司（主归属）"><Building2 size={11} />{supplier.companyName || '未归属（平台）'}</span>
                    <span className="opacity-40 ml-2">·</span>
                  </>
                )}
                {/* 信用代码段已删（2026-11-09 用户裁定）——企业工商信息卡内有全字段+复制，hero 不重复 */}
                <span className="ml-2" title={`入库时间：${entryDate.toLocaleString('zh-CN')}`}>入库 {entryDate.toLocaleDateString('zh-CN')}（在库 {Math.floor((Date.now() - entryDate.getTime()) / (1000 * 60 * 60 * 24))} 天）</span>
                <span className="opacity-40 ml-2">·</span><span className="ml-2">变更 {changes.length} 次</span>
              </div>
              {supplier.returnReason && supplier.status === 'RETURNED' && (
                <div className="mt-2 flex items-start gap-1.5 text-xs">
                  <RotateCcw size={13} className="mt-0.5 flex-shrink-0 text-[var(--warning)]" />
                  <span className="text-[var(--muted-foreground)]"><strong className="text-[var(--warning)]">退回原因：</strong>{supplier.returnReason}</span>
                </div>
              )}
              {supplier.rejectReason && (
                <div className="mt-2 flex items-start gap-1.5 text-xs">
                  <XCircle size={13} className="mt-0.5 flex-shrink-0 text-[var(--danger)]" />
                  <span className="text-[var(--muted-foreground)]"><strong className="text-[var(--danger)]">不通过原因：</strong>{supplier.rejectReason}</span>
                </div>
              )}
              {(supplier as any).disableReason && (supplier.status === 'DISABLED' || supplier.status === 'BLACKLIST') && (
                <div className="mt-2 flex items-start gap-1.5 text-xs">
                  <XCircle size={13} className="mt-0.5 flex-shrink-0 text-[var(--danger)]" />
                  <span className="text-[var(--muted-foreground)]"><strong className="text-[var(--danger)]">{supplier.status === 'BLACKLIST' ? '不良名单原因：' : '停用原因：'}</strong>{(supplier as any).disableReason}</span>
                </div>
              )}
            </div>
          </div>
          <div className="page-hero__right">
            <StatusBadge tone={stTone}>{stLabel}</StatusBadge>
            {supplier.user?.isActive !== undefined && (
              <StatusBadge tone={supplier.user.isActive ? 'green' : 'red'}>{supplier.user.isActive ? '账户已激活' : '账户未激活'}</StatusBadge>
            )}
            {supplier.status === 'APPROVED' && isAdmin && (
              <>
                <button onClick={() => {
                  const currentTags = (supplier as any).tags || [];
                  setEditTags(currentTags.length >= 2 ? [...currentTags] : []);
                  setTagQuery('');
                  setTagsModal(true);
                  // 词表随开窗拉取（库内全部业务标签按频次）——点选/计数展示用
                  getTagVocabulary(120).then(r => setTagVocab(r.items)).catch(() => setTagVocab([]));
                }} className="neu-btn-xs"><Pencil size={12} /> 业务标签</button>
                <button onClick={() => { setActionReason(''); setActionModal({ type: 'disable', supplier }); }} className="neu-btn-xs is-warning">停用</button>
              </>
            )}
            {/* CTS A-215：黑名单状态提供解除入口（原因必填留痕，@Roles admin/leader） */}
            {supplier.status === 'BLACKLIST' && ['admin', 'leader'].includes(currentUser?.role ?? '') && (
              <button onClick={() => { setActionReason(''); setActionModal({ type: 'unblacklist', supplier }); }} className="neu-btn-xs is-success">解除黑名单</button>
            )}
            {/* 2026-11-16 两态裁定：停用行=恢复+黑名单（拉黑走 A-215 专用端点 admin/leader，
                在库不可直拉黑——先停用）；断头路接线沿革见 2026-09-28 审计 S2 */}
            {supplier.status === 'DISABLED' && (
              <>
                <button onClick={() => { setActionReason(''); setActionModal({ type: 'restore', supplier }); }} className="neu-btn-xs is-success">恢复</button>
                {['admin', 'leader'].includes(currentUser?.role ?? '') && (
                  <button onClick={() => { setActionReason(''); setActionModal({ type: 'blacklist', supplier }); }} className="neu-btn-xs is-danger">黑名单</button>
                )}
              </>
            )}
          </div>
        </div>

        {/* KPI 瓷片行已删（2026-11-06 用户裁定）：入库时间/变更次数并入标题栏副标题行；
            标题行下长横线对齐公司信息管理同款 page-hero__divider */}
        <div className="page-hero__divider" />
      </div>

      {/* 本次补正变更（2026-11-24）：退回时点申请 vs 当前申请比对，仅补正周期内且有变化时显示 */}
      {correctionDiff?.hasRound && (correctionDiff.sections ?? []).some((sec) => sec.items.length > 0) && (
        <details open className="neu-card mt-3 p-4">
          <summary className="cursor-pointer text-sm font-bold text-[var(--foreground)]">
            本次补正变更
            {correctionDiff.returnedAt && (
              <span className="ml-2 text-xs font-normal text-[var(--muted-foreground)]">退回于 {new Date(correctionDiff.returnedAt).toLocaleDateString('zh-CN')}</span>
            )}
            {correctionDiff.returnReason && (
              <span className="ml-2 text-xs font-normal text-[var(--warning)]">退回原因：{correctionDiff.returnReason}</span>
            )}
          </summary>
          <div className="mt-3">
            <CorrectionDiffList diff={correctionDiff} />
          </div>
        </details>
      )}

      {/* 信息分区切换（2026-11-06 用户裁定：移出标题卡，hero 下方独立工具行，
          与供应商库状态分段同款 neu-segment）——外层 flex 包裹（grid 轨道防拉满） */}
      <div className="flex flex-wrap items-center gap-3">
        <div
          className="neu-segment"
          role="group"
          aria-label="供应商信息分区"
          data-count={String(tabs.length)}
          data-index={String(Math.max(0, tabs.findIndex(t => t.key === activeTab)))}
        >
          <span className="neu-segment-thumb" aria-hidden="true" />
          {tabs.map(tab => (
            <button
              key={tab.key}
              type="button"
              className="neu-segment-btn"
              aria-pressed={activeTab === tab.key}
              onClick={() => setActiveTab(tab.key)}
            >
              {tab.label}
              {tab.count != null && tab.count > 0 && <span className="neu-segment-count">{tab.count}</span>}
            </button>
          ))}
        </div>
      </div>

      <AlertBanner items={alertItems} />

      {/*
         审批进度卡片 — 合并原「审核摘要」+「状态时间线」+ 资质速览
         仅 PENDING / RETURNED 显示
 */}
      {supplier.status === 'PENDING' && (
        <div className="mb-5 flex items-start gap-3 rounded-2xl border border-[color-mix(in_oklch,var(--warning)_32%,transparent)] bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-4 py-3">
          <RotateCcw size={16} className="mt-0.5 flex-shrink-0 text-[var(--warning)]" />
          <div>
            <p className="text-sm font-bold text-[var(--warning)]">等待审核</p>
            <p className="text-xs text-[var(--muted-foreground)] mt-0.5">该供应商的注册申请正在审核中，资料暂时不可修改。请完成审核（通过 / 退回补正 / 不通过）后再进行资料维护。</p>
          </div>
        </div>
      )}
      {isPending && (
        <div className="neu-card-static !rounded-2xl p-5 mb-5">
          <div className="flex items-center gap-2 mb-4">
            <FileCheck size={15} className="text-[var(--warning)]" />
            <span className="text-sm font-extrabold text-[var(--foreground)]">审批进度</span>
            <StatusBadge tone="orange" className="ml-auto">{pendingHint}</StatusBadge>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-5 gap-5">
            {/* 左：时间线 */}
            <div className="lg:col-span-2 space-y-3">
              <div className="flex items-start gap-3">
                <div className="flex flex-col items-center pt-1.5">
                  <div className="w-3 h-3 rounded-full bg-[var(--success)] ring-2 ring-[color-mix(in_oklch,var(--success)_20%,transparent)]" />
                  <div className="w-0.5 h-9 bg-[var(--border)]" />
                  <div className="w-3 h-3 rounded-full ring-2" style={{ backgroundColor: 'var(--warning)', boxShadow: '0 0 0 2px color-mix(in oklch, var(--warning) 20%, transparent)' }} />
                </div>
                <div className="space-y-3 flex-1 pb-1">
                  <div>
                    <p className="text-sm font-semibold text-[var(--foreground)]">供应商注册申请</p>
                    <p className="text-xs text-[var(--muted-foreground)] mt-0.5">{new Date(supplier.createdAt).toLocaleDateString('zh-CN')} · 提交 {regularQuals.length} 份资质材料</p>
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-[var(--warning)]">{supplier.status === 'RETURNED' ? '退回补正' : '等待审核'}</p>
                    <p className="text-xs text-[var(--muted-foreground)] mt-0.5">
                      {supplier.status === 'RETURNED'
                        ? `${new Date(supplier.updatedAt).toLocaleDateString('zh-CN')} 退回 · ${supplier.returnReason || '需补正材料后重新提交'}`
                        : '采购管理员审核中'}
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* 中：关键摘要 */}
            <div className="space-y-2.5">
              {[
                { icon: Building2, label: '公司体制类型', value: normalizeEnterpriseType(supplier.enterpriseType) },
                { icon: ShieldCheck, label: '法人姓名', value: supplier.legalPerson },
                { icon: MapPin, label: '注册地址', value: supplier.registeredAddress || '未登记' },
              ].map(item => (
                <div key={item.label} className="flex items-center gap-2">
                  <item.icon size={13} className="text-[var(--muted-foreground)] flex-shrink-0" />
                  <span className="text-xs text-[var(--muted-foreground)]">{item.label}：</span>
                  <span className="text-xs font-semibold text-[var(--foreground)] truncate">{item.value}</span>
                </div>
              ))}
            </div>

            {/* 右：联系人与账户 */}
            <div className="space-y-2.5">
              {((
                [primaryContact && { icon: User, label: '主要联系人', value: `${primaryContact.name}${primaryContact.position ? ' · ' + primaryContact.position : ''}${primaryContact.phone ? ' · ' + primaryContact.phone : ''}` },
                { icon: Mail, label: '注册邮箱', value: supplier.user?.email || '未登记' },
                { icon: Calendar, label: '用户名', value: supplier.user?.username || '—' },
              ] as { icon: React.ComponentType<{ size?: number }>; label: string; value: string }[]).filter(Boolean).map(item => (
                <div key={item.label} className="flex items-center gap-2">
                  <span className="text-[var(--muted-foreground)] flex-shrink-0"><item.icon size={13} /></span>
                  <span className="text-xs text-[var(--muted-foreground)]">{item.label}：</span>
                  <span className="text-xs font-semibold text-[var(--foreground)] truncate">{item.value}</span>
                </div>
              )))}
            </div>

            {/* 边缘：资质速览（精简为计数条） */}
            <div className="flex items-start gap-4">
              <div className="space-y-3">
                <p className="text-[11px] font-bold text-[var(--muted-foreground)] uppercase tracking-wider">资质概览</p>
                {[
                  { label: '总资质', value: qualStats.total, color: 'var(--accent)' },
                  { label: '有效', value: qualStats.valid, color: 'var(--success)' },
                  { label: '即将到期', value: qualStats.expiring, color: 'var(--warning)' },
                  { label: '已过期', value: qualStats.expired, color: 'var(--danger)' },
                ].map(s => (
                  <div key={s.label} className="flex items-center gap-1.5">
                    <span className="w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ backgroundColor: s.color }} />
                    <span className="text-[11px] text-[var(--muted-foreground)]">{s.label}</span>
                    <span className="text-sm font-extrabold tabular-nums" style={{ color: s.color }}>{s.value}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Tab 内容 */}
      {/* 基本信息 */}
      {activeTab === 'info' && (
          <div className="space-y-5">
            {/* 企业工商信息（2026-09-18 v2：Hero 身份头 + 分组字段 + 长文本）；
                2026-11-06 数据鲜活：顶部淡色洗染 + 徽章光晕环 + hero 右侧资质健康度/评价双环 */}
            <section className="neu-card-static detail-card-wash !rounded-2xl p-5">
              <SectionTitle icon={Building2}>企业工商信息</SectionTitle>

              {/* Hero：logo + 企业名 + 代码徽章（可复制）+ 身份 chip + 数据双环 */}
              <div className="mb-5 flex items-start gap-4">
                {supplier.logoUrl ? (
                  <img src={supplier.logoUrl} alt={`${supplier.name} logo`} className="h-14 w-14 flex-shrink-0 rounded-[14px] bg-[var(--muted)]/20 object-cover ring-2 ring-[color-mix(in_oklch,var(--accent)_22%,transparent)] shadow-[inset_0_1px_0_oklch(1_0_0/0.8),1px_1px_4px_oklch(0.55_0.03_258/0.12)]" />
                ) : (
                  <span className="flex h-14 w-14 flex-shrink-0 items-center justify-center rounded-[14px] bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] text-lg font-black text-[var(--accent)] ring-2 ring-[color-mix(in_oklch,var(--accent)_22%,transparent)] shadow-[inset_0_1px_0_oklch(1_0_0/0.7)]">{supplier.name.charAt(0)}</span>
                )}
                <div className="min-w-0 flex-1">
                  <h4 className="mb-1.5 break-words text-[17px] font-black leading-tight tracking-tight text-[var(--foreground)]">{supplier.name}</h4>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--accent)]" style={{ background: "color-mix(in oklch, var(--accent) 7%, transparent)" }} title="统一社会信用代码">
                      {supplier.creditCode}
                      {supplier.creditCode ? <CopyIconButton value={supplier.creditCode} label="统一社会信用代码" /> : null}
                    </span>
                    {normalizeEnterpriseType(supplier.enterpriseType) && (
                      <span className="rounded-full bg-[color-mix(in_oklch,var(--muted-foreground)_10%,transparent)] px-2 py-0.5 text-[10px] font-semibold text-[color:var(--muted-foreground)]">{normalizeEnterpriseType(supplier.enterpriseType)}</span>
                    )}
                    {supplier.industry && (
                      <span className="rounded-full bg-[color-mix(in_oklch,var(--accent)_7%,transparent)] px-2 py-0.5 text-[10px] font-semibold text-[var(--accent)]">{supplier.industry}</span>
                    )}
                  </div>
                </div>
                {/* 数据鲜活双环已移除（2026-11-06 用户裁定：资质/评价域内容归各自 tab，
                    基本信息不重复呈现；wash 与徽章光晕保留） */}
              </div>

              {/* 字段网格：分组竖点标题 + 4 列紧凑（2026-11-06 去瓷片，同专家详情口径） */}
              <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4">
                <FieldGroup label="法人信息" />
                <InfoField label="法人姓名" value={supplier.legalPerson} />
                <InfoField label={<span className="inline-flex items-center">身份证号<PiiRevealBtn entity="supplier" field="legalPersonIdCard" /></span>} value={revealedPii["supplier::legalPersonIdCard"] ?? supplier.legalPersonIdCard} mono
                  copy={{ label: '身份证号', getText: async () => revealedPii["supplier::legalPersonIdCard"] ?? (await revealSupplierField(id, { entity: 'supplier', field: 'legalPersonIdCard' })).value }} />
                <InfoField label={<span className="inline-flex items-center">联系电话<PiiRevealBtn entity="supplier" field="legalPersonPhone" /></span>} value={revealedPii["supplier::legalPersonPhone"] ?? supplier.legalPersonPhone} mono
                  copy={{ label: '联系电话', getText: async () => revealedPii["supplier::legalPersonPhone"] ?? (await revealSupplierField(id, { entity: 'supplier', field: 'legalPersonPhone' })).value }} />
                <InfoField label="国别" value={supplier.country} />

                <FieldGroup label="注册与资质" />
                <InfoField label="注册资金" value={supplier.registeredCapital} />
                <InfoField label="企业注册成立日期" value={supplier.establishedDate ? new Date(supplier.establishedDate).toLocaleDateString('zh-CN') : null} />
                <InfoField label="社保参保人数" value={supplier.socialInsuranceHeadcount != null ? String(supplier.socialInsuranceHeadcount) : null} />
                <InfoField label="机构代码" value={supplier.organizationCode} mono copy={{ label: '机构代码' }} />
                <InfoField label="所属行政区域" value={supplier.region} />

                <FieldGroup label="公司联系方式" />
                <InfoField label="公司邮箱" value={supplier.companyEmail} copy={{ label: '公司邮箱' }} />
                <InfoField label="公司官网地址" value={supplier.companyWebsite} copy={{ label: '公司官网地址' }} />
              </div>

              {/* 长文本（全宽瓷片） */}
              <div className="mt-2.5 grid grid-cols-1 gap-2.5 md:grid-cols-2">
                <FieldGroup label="地址与业务" />
                <InfoField label="注册地址" value={supplier.registeredAddress} />
                <InfoField label="详细地址" value={supplier.detailedAddress} />
                <InfoField label="主要经营业务范围" value={supplier.businessScope} full />
                <InfoField label="企业简介" value={supplier.companyProfile} full />
              </div>
            </section>

            {/* 业务标签（2026-11-09 主要联系人卡片删除：与「联系人管理」表重复，
                联系人信息统一归联系人管理表呈现） */}
            <section className="neu-card-static !rounded-2xl p-5">
              <SectionTitle icon={Briefcase}>业务标签</SectionTitle>
              {(supplier as any).tags?.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {(supplier as any).tags.map((tag: string, i: number) => (
                    <span key={i} className="biz-tag">{tag}</span>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-[var(--muted-foreground)]">暂无业务标签，供应商可通过变更申请补充</p>
              )}
            </section>

            {/* 银行账户（注册 2.0） */}
            <section>
              <SectionTitle icon={Landmark}>银行账户</SectionTitle>
              {supplier.bankAccounts && supplier.bankAccounts.length > 0 ? (
                <div className="neu-table-card overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="neu-table w-full min-w-[680px]">
                      <thead>
                        <tr><th>户名</th><th>开户行</th><th>支行</th><th>账号</th><th>默认</th></tr>
                      </thead>
                      <tbody>
                        {supplier.bankAccounts.map(b => (
                          <tr key={b.id}>
                            <td className="font-semibold text-[var(--foreground)]">{b.accountName}</td>
                            <td className="text-[var(--muted-foreground)]">{b.bankName}</td>
                            <td className="text-[var(--muted-foreground)]">{b.bankBranch || '—'}</td>
                            <td className="text-[var(--muted-foreground)] font-mono text-xs"><span className="inline-flex items-center">{revealedPii[`bankAccount:${b.id}:accountNo`] ?? b.accountNo}<PiiRevealBtn entity="bankAccount" targetId={b.id} field="accountNo" /></span></td>
                            <td>{b.isDefault ? <StatusBadge tone="green">默认账户</StatusBadge> : <span className="text-xs text-[var(--muted-foreground)]">—</span>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <div className="neu-card-static !rounded-2xl py-8 text-center">
                  <Landmark size={24} className="mx-auto mb-2 text-[var(--muted-foreground)]/30" />
                  <p className="text-sm text-[var(--muted-foreground)]">暂无银行账户信息</p>
                </div>
              )}
            </section>

            {/* 主体业绩（注册 2.0） */}
            <section>
              <SectionTitle icon={Trophy}>主体业绩</SectionTitle>
              {supplier.performances && supplier.performances.length > 0 ? (
                <div className="neu-table-card overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="neu-table w-full min-w-[760px]">
                      <thead>
                        <tr><th>项目</th><th>业主/客户</th><th>合同金额</th><th>签订日期</th><th>证明材料</th></tr>
                      </thead>
                      <tbody>
                        {supplier.performances.map(p => (
                          <tr key={p.id}>
                            <td className="max-w-[260px]">
                              <p className="font-semibold break-words text-[var(--foreground)]">{p.projectName}</p>
                              {p.description && <p className="mt-0.5 text-[11px] leading-relaxed break-words text-[var(--muted-foreground)]">{p.description}</p>}
                            </td>
                            <td className="text-[var(--muted-foreground)]">{p.clientName || '—'}</td>
                            <td className="font-medium tabular-nums text-[var(--foreground)]">{p.contractAmount || '—'}</td>
                            <td className="text-[var(--muted-foreground)] tabular-nums">{p.signDate ? new Date(p.signDate).toLocaleDateString('zh-CN') : '—'}</td>
                            <td>
                              {Array.isArray(p.proofFiles) && p.proofFiles.length > 0 ? (() => {
                                // kind 分组（2026-09-29 与注册表统一；2026-12-09 业绩大改后 payment=银行汇款凭证/发票，
                                // 三张必传页 contract_first/toc/sign 与其余/旧数据一并归证明材料组，文件名自带页别前缀）
                                const files = p.proofFiles.filter((f: { url?: string }) => f?.url);
                                const proofs = files.filter((f: { kind?: string }) => f.kind !== 'payment');
                                const payments = files.filter((f: { kind?: string }) => f.kind === 'payment');
                                return (
                                  <div className="flex flex-col gap-0.5">
                                    {proofs.map((f: { name?: string; url: string }, i: number) => (
                                      <a key={`p-${i}`} href={f.url} target="_blank" rel="noopener noreferrer"
                                        className="inline-flex items-center gap-1 text-xs text-[var(--accent)] hover:underline">
                                        <Paperclip size={11} className="flex-shrink-0" />
                                        <span className="truncate max-w-[160px]" title={f.name}>{f.name || `证明材料 ${i + 1}`}</span>
                                      </a>
                                    ))}
                                    {payments.map((f: { name?: string; url: string }, i: number) => (
                                      <a key={`y-${i}`} href={f.url} target="_blank" rel="noopener noreferrer"
                                        className="inline-flex items-center gap-1 text-xs text-[var(--success)] hover:underline" title="银行汇款凭证 / 发票">
                                        <Landmark size={11} className="flex-shrink-0" />
                                        <span className="truncate max-w-[160px]" title={f.name}>{f.name || `汇款凭证 / 发票 ${i + 1}`}</span>
                                      </a>
                                    ))}
                                  </div>
                                );
                              })() : <span className="text-xs text-[var(--muted-foreground)]">—</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <div className="neu-card-static !rounded-2xl py-8 text-center">
                  <Trophy size={24} className="mx-auto mb-2 text-[var(--muted-foreground)]/30" />
                  <p className="text-sm text-[var(--muted-foreground)]">暂无主体业绩信息</p>
                </div>
              )}
            </section>

            {/* 评价概览已移除（2026-11-06 用户裁定：评价内容归「评价与奖惩」tab，
                基本信息不重复呈现——概览大卡与等级分布图整节删除） */}

            {/* 系统元信息（弱化 footer） */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[11px] text-[var(--muted-foreground)]">
              <span className="inline-flex items-center gap-1"><Calendar size={11} /> 注册于 {new Date(supplier.createdAt).toLocaleDateString('zh-CN')}</span>
              <span className="opacity-40">·</span>
              <span className="inline-flex items-center gap-1"><RotateCcw size={11} /> 最后更新 {new Date(supplier.updatedAt).toLocaleDateString('zh-CN')}</span>
            </div>

            {/* 生命周期时间线已移至「画像」tab（2026-11-09 用户裁定：
                先显示生命周期、再给出画像；基本信息不承载动态事件流） */}

            {/* 审核与变更记录已移至「联系人管理」之下（2026-12-17 用户裁定） */}
          </div>
        )}

        {/* 供应商画像（2026-11-09 用户裁定：生命周期在前、画像在后） */}
        {activeTab === 'portrait' && (
          <div className="space-y-5">
            <section className="neu-card-static !rounded-2xl p-5">
              <SectionTitle icon={RotateCcw}>生命周期</SectionTitle>
              <SupplierTimeline supplierId={id as string} />
            </section>
            <section><PortraitTab supplierId={id as string} /></section>
          </div>
        )}

        {/* 参与情况（2026-11-12 履约闭环）：意向/回执/投递 KPI + 确认未投递事故 + 拉黑状态 */}
        {/* 参与情况（2026-11-23 用户裁定 6→5）：ParticipationTab（黑名单/事故/意向）+ 邀请回执经历（原独立 tab 并入，见下方） */}
        {activeTab === 'participation' && <ParticipationTab supplierId={supplier.id} />}

        {/* 联系人 */}
        {activeTab === 'info' && (
          <>
          <div className="mt-8">
          <SectionTitle icon={Users}>联系人管理</SectionTitle>
          <div className="neu-table-card overflow-hidden">
            {(!supplier.contacts || supplier.contacts.length === 0) ? (
              <p className="text-[var(--muted-foreground)] text-center py-10 text-sm">暂无联系人信息</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="neu-table">
                  <thead>
                    <tr><th>姓名</th><th>性别</th><th>联系电话</th><th>身份证号</th><th>邮箱</th><th>部门职务</th><th>类型</th></tr>
                  </thead>
                  <tbody>
                    {supplier.contacts.map(c => (
                      <tr key={c.id}>
                        <td className="font-semibold text-[var(--foreground)]">{c.name}</td>
                        <td className="text-[var(--muted-foreground)]">{c.gender || '—'}</td>
                        <td className="text-[var(--muted-foreground)] font-mono text-xs"><span className="inline-flex items-center">{revealedPii[`contact:${c.id}:phone`] ?? c.phone}<PiiRevealBtn entity="contact" targetId={c.id} field="phone" /><CopyIconButton label="联系电话" getText={async () => revealedPii[`contact:${c.id}:phone`] ?? (await revealSupplierField(id, { entity: 'contact', targetId: c.id, field: 'phone' })).value} /></span></td>
                        <td className="text-[var(--muted-foreground)] font-mono text-xs"><span className="inline-flex items-center">{revealedPii[`contact:${c.id}:idCard`] ?? c.idCard ?? '—'}{c.idCard ? <><PiiRevealBtn entity="contact" targetId={c.id} field="idCard" /><CopyIconButton label="身份证号" getText={async () => revealedPii[`contact:${c.id}:idCard`] ?? (await revealSupplierField(id, { entity: 'contact', targetId: c.id, field: 'idCard' })).value} /></> : null}</span></td>
                        <td className="text-[var(--muted-foreground)]"><span className="inline-flex items-center">{revealedPii[`contact:${c.id}:email`] ?? c.email ?? '—'}{c.email ? <><PiiRevealBtn entity="contact" targetId={c.id} field="email" /><CopyIconButton label="邮箱" getText={async () => revealedPii[`contact:${c.id}:email`] ?? (await revealSupplierField(id, { entity: 'contact', targetId: c.id, field: 'email' })).value} /></> : null}</span></td>
                        <td className="text-[var(--muted-foreground)]">{c.position || '—'}</td>
                        <td>
                          {c.isPrimary
                            ? <StatusBadge tone="blue">主要联系人</StatusBadge>
                            : <span className="text-[var(--muted-foreground)] text-xs">普通联系人</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          </div>

        {/* 审核与变更记录（2026-11-09 用户裁定：注册审核留痕与资料变更合并单卡混排，
            同一套行样式按时间倒序；不再分立两节/两种 UI）——2026-12-17 用户裁定：移至「联系人管理」之下 */}
        <div className="mt-8">
          <section className="neu-card-static !rounded-2xl p-5">
            <SectionTitle icon={FileCheck}>审核与变更记录</SectionTitle>
            <ApprovalChangeHistory
              supplierId={id as string}
              supplierName={supplier.name}
              changes={changes}
              onReviewChange={(changeId, type) => { setReviewReason(''); setReviewModal({ changeId, type }); }}
            />
          </section>
        </div>
          </>
        )}

        {/* 资质材料（奖惩记录已删 2026-11-06；2026-12-18 拆分：五类信用材料移「企业信用」tab） */}
        {activeTab === 'qualifications' && (
          <div>
            <SectionTitle icon={FolderOpen}>资质材料</SectionTitle>
            {regularQuals.length === 0 ? (
              <div className="neu-card-static !rounded-2xl py-10 text-center">
                <FolderOpen size={28} className="mx-auto mb-3 text-[var(--muted-foreground)]/30" />
                <p className="text-sm text-[var(--muted-foreground)]">暂无资质材料</p>
              </div>
            ) : (
              <div className="space-y-4">
                {/* 资质统计条 */}
                <div className="neu-card-static !rounded-2xl p-4 flex items-center gap-5 flex-wrap">
                  {[
                    { label: '总资质', value: qualStats.total, color: 'var(--accent)' },
                    { label: '有效', value: qualStats.valid, color: 'var(--success)' },
                    { label: '即将到期', value: qualStats.expiring, color: 'var(--warning)' },
                    { label: '已过期', value: qualStats.expired, color: 'var(--danger)' },
                  ].map(stat => (
                    <div key={stat.label} className="flex items-center gap-1.5">
                      <span className="text-xs text-[var(--muted-foreground)]">{stat.label}</span>
                      <span className="text-lg font-black tabular-nums" style={{ color: stat.color }}>{stat.value}</span>
                    </div>
                  ))}
                </div>
                {/* 资质卡片 grid */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {regularQuals.map(q => renderQualCard(q))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* 企业信用（2026-12-18 拆分，注册第 5 步同构）：参保人数随材料出在本节——
            注册填报时它就在企业信用这一步；「基本信息」tab 概览里的同名字段保留 */}
        {activeTab === 'credit' && (
          <div>
            <SectionTitle icon={ShieldCheck}>企业信用</SectionTitle>
            <div className="neu-card-static !rounded-2xl p-4 mb-4 flex items-center gap-5 flex-wrap">
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-[var(--muted-foreground)]">社保参保人数</span>
                <span className="text-lg font-black tabular-nums text-[var(--accent)]">
                  {supplier.socialInsuranceHeadcount != null ? supplier.socialInsuranceHeadcount : '—'}
                </span>
              </div>
              <span className="text-[10px] text-[var(--muted-foreground)]">信用中国截图、纳税证明、社保缴纳证明为注册必传项</span>
            </div>
            {creditQuals.length === 0 ? (
              <div className="neu-card-static !rounded-2xl py-10 text-center">
                <ShieldCheck size={28} className="mx-auto mb-3 text-[var(--muted-foreground)]/30" />
                <p className="text-sm text-[var(--muted-foreground)]">暂无企业信用材料</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {creditQuals.map(q => renderQualCard(q, '材料原件'))}
              </div>
            )}
          </div>
        )}

        {/* 履约评价 */}
        {activeTab === 'evaluations' && (
          <div>
            <SectionTitle icon={Award}>履约评价</SectionTitle>
            {evaluations.length === 0 ? (
              <div className="neu-card-static !rounded-2xl py-10 text-center">
                <Award size={28} className="mx-auto mb-3 text-[var(--muted-foreground)]/30" />
                <p className="text-sm text-[var(--muted-foreground)]">暂无履约评价记录</p>
              </div>
            ) : (
              <>
                {/* 主指标 KPI 卡片已删（2026-11-23 用户裁定）；等级分布与明细保留 */}
                {/* 等级分布条形图 */}
                {(() => {
                  const total = evaluations.length;
                  const grades = ['A','B','C','D','E'] as const;
                  const colors: Record<string, string> = { A: 'var(--success)', B: 'var(--accent)', C: 'var(--warning)', D: '#ca8a04', E: 'var(--danger)' };
                  const labels: Record<string, string> = { A: '优秀', B: '良好', C: '合格', D: '待改进', E: '不合格' };
                  const maxCount = Math.max(...grades.map(g => evalLevelCounts[g] || 0), 1);
                  return (
                    <div className="neu-card-static !rounded-xl p-4 mb-5">
                      <div className="space-y-1.5">
                        {grades.map(g => {
                          const count = evalLevelCounts[g] || 0;
                          const pct = total > 0 ? ((count / total) * 100) : 0;
                          const barW = maxCount > 0 ? ((count / maxCount) * 100) : 0;
                          return (
                            <div key={g} className="flex items-center gap-2">
                              <span className="w-5 text-center text-[10px] font-extrabold tabular-nums" style={{ color: colors[g] }}>{g}</span>
                              <div className="flex-1 h-5 rounded-md bg-[var(--muted)]/30 overflow-hidden relative">
                                <div className="h-full rounded-md transition-all duration-500 flex items-center justify-end px-1.5 min-w-[24px]" style={{ width: `${Math.max(barW, 0.5)}%`, backgroundColor: `color-mix(in oklch, ${colors[g]} 85%, transparent)` }}>
                                  {count > 0 && <span className="text-[9px] font-bold text-white drop-shadow-sm tabular-nums">{count}</span>}
                                </div>
                              </div>
                              <span className="w-10 text-right text-[10px] tabular-nums text-[var(--muted-foreground)]">{pct.toFixed(0)}%</span>
                              <span className="w-10 text-[10px] text-[var(--muted-foreground)] hidden sm:inline">{labels[g]}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
                <div className="text-right text-[10px] text-[var(--muted-foreground)] mb-1.5">点击评价行展开详情</div>
                <div className="neu-table-card overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="neu-table w-full min-w-[850px]">
                      <thead>
                        <tr>
                          <th>综合等级</th>
                          <th>资料完整性</th><th>响应及时性</th>
                          <th>配合协作</th><th>合规守信</th>
                          <th>综合评价</th>
                          <th>评价人</th><th>时间</th>
                        </tr>
                      </thead>
                      <tbody>
                        {evaluations.map((e, idx) => {
                          const fg = e.finalGrade || (e as any).level;
                          const gradeColor = LEVEL_COLOR[fg] || 'var(--muted-foreground)';
                          return (
                            // key 上移到 Fragment（2026-11-06 控制台 unique key 告警修复：
                            // 展开行+主行是同一列表项，键必须落在最外层元素上）
                            <Fragment key={e.id}>
                            <tr className="row-clickable" onClick={() => setExpandedEvalId(expandedEvalId === e.id ? null : e.id)}>
                              <td>
                                <span className="inline-flex items-center gap-1.5">
                                  <span className="inline-flex h-6 w-6 items-center justify-center rounded text-[11px] font-extrabold text-white" style={{ backgroundColor: gradeColor }}>{fg}</span>
                                  <span className="text-xs font-semibold" style={{ color: gradeColor }}>{LEVEL_LABEL[fg]}</span>
                                </span>
                              </td>
                              <td>{e.completenessGrade ? <span className="inline-flex h-5 w-5 items-center justify-center rounded text-[10px] font-extrabold text-white" style={{ backgroundColor: LEVEL_COLOR[e.completenessGrade] }}>{e.completenessGrade}</span> : <span className="text-xs text-[var(--muted-foreground)]">—</span>}</td>
                              <td>{e.responsivenessGrade ? <span className="inline-flex h-5 w-5 items-center justify-center rounded text-[10px] font-extrabold text-white" style={{ backgroundColor: LEVEL_COLOR[e.responsivenessGrade] }}>{e.responsivenessGrade}</span> : <span className="text-xs text-[var(--muted-foreground)]">—</span>}</td>
                              <td>{e.cooperationGrade ? <span className="inline-flex h-5 w-5 items-center justify-center rounded text-[10px] font-extrabold text-white" style={{ backgroundColor: LEVEL_COLOR[e.cooperationGrade] }}>{e.cooperationGrade}</span> : <span className="text-xs text-[var(--muted-foreground)]">—</span>}</td>
                              <td>{e.complianceGrade ? <span className="inline-flex h-5 w-5 items-center justify-center rounded text-[10px] font-extrabold text-white" style={{ backgroundColor: LEVEL_COLOR[e.complianceGrade] }}>{e.complianceGrade}</span> : <span className="text-xs text-[var(--muted-foreground)]">—</span>}</td>
                              <td>{e.comprehensiveGrade ? <span className="inline-flex h-5 w-5 items-center justify-center rounded text-[10px] font-extrabold text-white" style={{ backgroundColor: LEVEL_COLOR[e.comprehensiveGrade] }}>{e.comprehensiveGrade}</span> : <span className="text-xs text-[var(--muted-foreground)]">—</span>}</td>
                              <td className="text-[var(--muted-foreground)]">{e.evaluator?.displayName || '—'}</td>
                              <td className="text-[var(--muted-foreground)]">{new Date(e.createdAt).toLocaleDateString('zh-CN')}</td>
                            </tr>
                            {expandedEvalId === e.id && (
                              <tr>
                                <td colSpan={8} className="bg-[color-mix(in_oklch,var(--foreground)_3%,transparent)] px-4 py-3">
                                  {/* 四维详签（2026-10-23 实用性增强）：等级徽标 + 分值条(A=4→E=0) +
                                      与本供应商历史均值对比（▼红/▲绿/持平）——一眼看出这次比平时好还是差 */}
                                  {(() => {
                                    const GRADE_SCORE: Record<string, number> = { A: 4, B: 3, C: 2, D: 1, E: 0 };
                                    type DimKey = 'completenessGrade' | 'responsivenessGrade' | 'cooperationGrade' | 'complianceGrade';
                                    const dims: Array<[string, string | undefined, DimKey]> = [
                                      ['资料完整性', e.completenessGrade, 'completenessGrade'],
                                      ['响应及时性', e.responsivenessGrade, 'responsivenessGrade'],
                                      ['配合协作', e.cooperationGrade, 'cooperationGrade'],
                                      ['合规守信', e.complianceGrade, 'complianceGrade'],
                                    ];
                                    const scoreOf = (g?: string) => (g && g in GRADE_SCORE ? GRADE_SCORE[g] : null);
                                    const avgOf = (key: DimKey) => {
                                      const vals = evaluations.map(x => scoreOf(x[key])).filter((v): v is number => v !== null);
                                      return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
                                    };
                                    return (
                                      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                                        {dims.map(([label, g, key]) => {
                                          const score = scoreOf(g);
                                          const avg = avgOf(key);
                                          const delta = score !== null && avg !== null ? score - avg : null;
                                          return (
                                            <div key={label} className="rounded-lg bg-[oklch(1_0_0/0.55)] px-3 py-2.5">
                                              <div className="flex items-center gap-2.5">
                                                <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-xs font-extrabold text-white" style={{ backgroundColor: g ? (LEVEL_COLOR[g] || 'var(--muted-foreground)') : 'var(--muted-foreground)' }}>{g || '—'}</span>
                                                <div className="min-w-0 leading-tight">
                                                  <p className="text-[11px] text-[var(--muted-foreground)]">{label}</p>
                                                  <p className="truncate text-xs font-bold" style={{ color: g ? (LEVEL_COLOR[g] || 'var(--muted-foreground)') : 'var(--muted-foreground)' }}>{(g && LEVEL_LABEL[g]) || '未评'}</p>
                                                </div>
                                                {delta !== null && (
                                                  <span className={`ml-auto shrink-0 text-[10px] font-bold tabular-nums ${delta > 0 ? 'text-[var(--success)]' : delta < 0 ? 'text-[var(--danger)]' : 'text-[var(--muted-foreground)]'}`}>
                                                    {delta > 0 ? `▲${delta.toFixed(1)}` : delta < 0 ? `▼${Math.abs(delta).toFixed(1)}` : '持平'}
                                                  </span>
                                                )}
                                              </div>
                                              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[color-mix(in_oklch,var(--muted-foreground)_18%,transparent)]">
                                                <div className="h-full rounded-full" style={{ width: score !== null ? `${(score / 4) * 100}%` : '0%', backgroundColor: g ? (LEVEL_COLOR[g] || 'var(--muted-foreground)') : 'var(--muted-foreground)' }} />
                                              </div>
                                              <p className="mt-1 text-[10px] tabular-nums text-[var(--muted-foreground)]">
                                                {score !== null ? `${score} 分` : '未评分'}{avg !== null ? ` · 历史均值 ${avg.toFixed(1)}` : ''}
                                              </p>
                                            </div>
                                          );
                                        })}
                                      </div>
                                    );
                                  })()}
                                  {/* 元信息：序次 / 关联项目 / 评价人 / 完整时间 */}
                                  <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-1 text-xs text-[var(--muted-foreground)]">
                                    <span>第 <span className="font-bold tabular-nums text-[var(--foreground)]">{evaluations.length - idx}</span> / {evaluations.length} 次评价</span>
                                    {e.project?.name && <span>关联项目：<span className="font-semibold text-[var(--foreground)]">{e.project.name}</span></span>}
                                    <span>评价人：<span className="font-semibold text-[var(--foreground)]">{e.evaluator?.displayName || '—'}</span></span>
                                    <span>评价时间：<span className="font-mono">{new Date(e.createdAt).toLocaleString('zh-CN')}</span></span>
                                  </div>
                                  {/* 综合评语 */}
                                  {e.comment ? (
                                    <div className="mt-2.5 rounded-lg bg-[oklch(1_0_0/0.55)] px-3.5 py-2.5">
                                      <p className="mb-1 text-[10px] font-bold uppercase tracking-wider text-[var(--muted-foreground)]">综合评语</p>
                                      <p className="text-[13px] leading-relaxed text-[var(--foreground)]">{e.comment}</p>
                                    </div>
                                  ) : (
                                    <p className="mt-2.5 text-xs text-[var(--muted-foreground)]">本次评价未填写评语</p>
                                  )}
                                </td>
                              </tr>
                            )}
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {/* 奖惩记录已删（2026-11-06 用户裁定：录入表单+记录表整节移除，CTS A-216 同批）；
            tab 改名「履约评价」并只剩评价内容；后端 add/listSupplierRecords 端点保留未动 */}

        {/* 邀请回执经历（2026-10-21 回执锁定口径；2026-11-23 并入「参与情况」tab）：预警 + 毁约记录 + 逐条回执轨迹 */}
        {activeTab === 'participation' && rsvpHistory && (rsvpHistory.stats.consecutiveDeclined ?? 0) >= 3 && (
          <div className="mb-4 flex items-start gap-2.5 rounded-xl border px-4 py-3"
            style={{ borderColor: '#fecaca', backgroundColor: '#fef2f2' }}>
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-[#e74c3c]" />
            <div className="min-w-0">
              <div className="text-sm font-bold text-[#e74c3c]">连续拒绝预警（{rsvpHistory.stats.consecutiveDeclined} 次）</div>
              <div className="mt-0.5 text-[12px] leading-5 text-[var(--foreground)]">
                该供应商已连续 {rsvpHistory.stats.consecutiveDeclined} 次拒绝采购邀请（阈值 3 次，含拒绝/超时弃权/代拒绝）。请复核其合作意愿与库内资格——系统已同步通知领导与员工。
              </div>
            </div>
          </div>
        )}
        {activeTab === 'participation' && rsvpHistory && (rsvpHistory.breachEvents?.length ?? 0) > 0 && (
          <div className="neu-card-static !rounded-2xl mb-4 p-4">
            <div className="mb-3 flex items-center gap-2">
              <AlertTriangle size={15} className="text-[var(--danger)]" />
              <h3 className="text-sm font-bold text-[var(--foreground)]">邀请毁约记录</h3>
              <span className="rounded-full px-2 py-0.5 text-[11px] font-bold"
                style={{ color: 'var(--danger)', background: 'color-mix(in oklch, var(--danger) 10%, transparent)' }}>
                {rsvpHistory.breachEvents!.length} 次
              </span>
              <span className="text-[11px] text-[var(--muted-foreground)]">——确认参加后被改为拒绝（中途毁约），逐条留档</span>
            </div>
            <div className="space-y-2">
              {rsvpHistory.breachEvents!.map((b, i) => (
                <div key={i} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[10px] px-3 py-2"
                  style={{ background: 'color-mix(in oklch, var(--danger) 5%, transparent)' }}>
                  <span className="font-mono text-[10px] text-[var(--muted-foreground)]">#{b.rsvpNo}</span>
                  <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-[var(--foreground)]">{b.title}</span>
                  <span className="text-[11px] text-[var(--muted-foreground)] tabular-nums">{new Date(b.at).toLocaleString('zh-CN')}</span>
                  {b.actorName && <span className="text-[11px] text-[var(--muted-foreground)]">操作人 {b.actorName}</span>}
                  {b.reason && (
                    <span className="w-full text-[11px] text-[var(--danger)]">理由：{b.reason}</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
        {activeTab === 'participation' && (
          <div className="mt-8">
            <SectionTitle icon={Mail}>邀请回执</SectionTitle>
            {rsvpLoading ? (
              <div className="neu-card-static !rounded-2xl py-10 text-center">
                <Loader2 size={24} className="mx-auto mb-3 animate-spin text-[var(--muted-foreground)]/40" />
                <p className="text-sm text-[var(--muted-foreground)]">正在加载邀请回执经历…</p>
              </div>
            ) : !rsvpHistory || rsvpHistory.items.length === 0 ? (
              <div className="neu-card-static !rounded-2xl py-10 text-center">
                <Calendar size={28} className="mx-auto mb-3 text-[var(--muted-foreground)]/30" />
                <p className="text-sm text-[var(--muted-foreground)]">暂无邀请回执记录</p>
              </div>
            ) : (
              <>
                {/* 邀请统计 KPI 卡片已删（2026-11-23 用户裁定）；预警横幅/毁约明细/逐条回执保留 */}

                {/* 逐条回执 + 轨迹 */}
                <div className="space-y-3">
                  {rsvpHistory.items.map((it) => {
                    const stCn = it.status === 'ACCEPTED' ? '确认参加' : it.status === 'DECLINED' ? '拒绝参加' : '待回执';
                    const stColor = it.status === 'ACCEPTED' ? 'var(--success)' : it.status === 'DECLINED' ? 'var(--danger)' : 'var(--muted-foreground)';
                    return (
                      <div key={it.rsvpNo} className="neu-card-static !rounded-2xl p-4">
                        <div className="flex flex-wrap items-center gap-2">
                          {/* 回执号=供应商自答凭证（2026-10-21 用户口径）：代回应/代变更的行不展示 */}
                          {it.respondentType !== 'STAFF' && (
                            <span className="font-mono text-[10px] text-[var(--muted-foreground)]">#{it.rsvpNo}</span>
                          )}
                          <span className="text-sm font-bold text-[var(--foreground)] truncate">{it.title}</span>
                          <span className="ml-auto inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-bold"
                            style={{ color: stColor, background: `color-mix(in oklch, ${stColor} 12%, transparent)` }}>{stCn}</span>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--muted-foreground)]">
                          <span className="tabular-nums">邀请发出 {it.notifiedAt ? new Date(it.notifiedAt).toLocaleString('zh-CN') : '—'}</span>
                          {/* 回执时间（2026-10-21 用户口径：代变更不覆盖原回执——自答时刻与代变更时刻一并记录） */}
                          {it.respondentType === 'STAFF' && it.supplierRespondedAt ? (
                            <>
                              <span className="tabular-nums">供应商自答于 {new Date(it.supplierRespondedAt).toLocaleString('zh-CN')}（原{it.supplierStatus === 'ACCEPTED' ? '确认参加' : '拒绝参加'}）</span>
                              <span className="tabular-nums">代变更于 {it.respondedAt ? new Date(it.respondedAt).toLocaleString('zh-CN') : '—'}</span>
                            </>
                          ) : (
                            it.respondedAt && <span className="tabular-nums">回执于 {new Date(it.respondedAt).toLocaleString('zh-CN')}</span>
                          )}
                          {it.respondentType === 'STAFF' && (
                            <span className="inline-flex items-center gap-0.5 rounded-[4px] px-1.5 py-0.5 text-[10px] font-bold"
                              style={{ background: 'color-mix(in oklch, var(--warning) 14%, transparent)', color: 'var(--warning)' }}>
                              <User size={9} />经办人代回应{it.respondedByName ? ` · ${it.respondedByName}` : ''}
                            </span>
                          )}
                          {it.respondentType === 'SYSTEM' && (
                            <span className="inline-flex items-center rounded-[4px] px-1.5 py-0.5 text-[10px] font-bold"
                              style={{ background: 'color-mix(in oklch, var(--muted-foreground) 12%, transparent)' }}>超时自动弃权</span>
                          )}
                        </div>
                        {it.note && (
                          <div className="mt-2 rounded-[8px] px-3 py-1.5 text-[11px]"
                            style={{ background: `color-mix(in oklch, ${it.status === 'DECLINED' ? 'var(--danger)' : 'var(--accent)'} 7%, transparent)` }}>
                            <span className="font-bold text-[var(--muted-foreground)]">回执备注：</span>{it.note}
                          </div>
                        )}
                        {it.staffReason && (
                          <div className="mt-2 rounded-[8px] px-3 py-1.5 text-[11px]"
                            style={{ background: 'color-mix(in oklch, var(--warning) 8%, transparent)' }}>
                            <span className="font-bold text-[var(--muted-foreground)]">代回应理由：</span>{it.staffReason}
                          </div>
                        )}
                        {it.trail.length > 0 && (
                          <div className="mt-2 border-t pt-2 space-y-1" style={{ borderColor: 'color-mix(in oklch, var(--muted-foreground) 15%, transparent)' }}>
                            {it.trail.map((t, i) => {
                              const actionLabel: Record<string, string> = {
                                NOTIFIED: '邀请通知已发送', RESPONDED: '供应商回执', STAFF_MARKED: '经办人代变更', AUTO_DECLINED: '超时自动弃权',
                              };
                              const statusCn = (s: string | null) => (s === 'ACCEPTED' ? '确认参加' : s === 'DECLINED' ? '拒绝参加' : '待回执');
                              const changeLabel = t.fromStatus && t.toStatus && t.fromStatus !== t.toStatus ? `：${statusCn(t.fromStatus)} → ${statusCn(t.toStatus)}` : '';
                              const isKeyEvent = t.action === 'STAFF_MARKED' && t.fromStatus === 'ACCEPTED' && t.toStatus === 'DECLINED';
                              return (
                                <div key={i} className={`flex flex-wrap items-start gap-2 text-[10px] leading-4 ${isKeyEvent ? 'font-bold' : ''}`}>
                                  <span className="shrink-0 tabular-nums text-[var(--muted-foreground)]">{new Date(t.createdAt).toLocaleString('zh-CN')}</span>
                                  <span className={isKeyEvent ? 'text-[var(--warning)]' : 'text-[var(--foreground)]'}>
                                    {actionLabel[t.action] ?? t.action}{t.actorType === 'STAFF' ? `（${t.actorName || '经办人'}）` : ''}{changeLabel}
                                  </span>
                                  {t.reason && <span className="text-[var(--warning)]">{isKeyEvent ? '【计入经历】' : ''}理由：{t.reason}</span>}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}

      {/* 审核与变更记录单卡混排已上移至基本信息流（2026-11-09 用户裁定：
          不再底部另立分节、不再两套 UI）；归属公司节已删同日裁定 */}
      {/* 归属公司节已删（2026-11-09 用户裁定）：本视野库内归属表与 leader 停用/恢复操作
          整块移除；后端 company-links 端点保留未动（:3004 供应商端自视归属另有消费面） */}

      {/* 沟通记录整节已删（2026-11-06 用户裁定）：其内容实为公告发布的通知投递日志
          （站内/短信/电话通道），非与该供应商的沟通——状态/懒加载/导入整组清理，
          tab 更名「邀请回执」；后端 communications 端点保留未动 */}

      {/* 文件档案整节已删（2026-11-06 用户裁定：录入表单先行移除后列表一并删除）——
          状态/懒加载/DOC_TYPES/删除链整组清理；tab 更名「资质材料」；
          后端 documents 端点保留未动 */}

      {/* ═══ 审批操作栏（PENDING 且轮到我的级时固定在底部；补正中/未轮到不显示）═══ */}
      {canReview && (
        <div className={`fixed bottom-0 left-0 right-0 z-40 bg-[var(--background)]/85 backdrop-blur-lg border-t border-[color-mix(in_oklch,var(--foreground)_8%,transparent)] transition-all duration-200 ${barCollapsed ? 'px-6 py-1.5' : 'px-6 py-3'}`}>
          {barCollapsed ? (
            <div className="max-w-6xl mx-auto flex items-center gap-3">
              <span className="text-[11px] font-bold text-[var(--muted-foreground)]">审批操作 · {pendingHint}</span>
              <button onClick={() => setBarCollapsed(false)} className="neu-btn-xs ml-auto">展开</button>
            </div>
          ) : (
            <div className="max-w-6xl mx-auto flex flex-wrap items-center gap-4">
              <div className="flex-1 flex items-center gap-3 min-w-[200px]">
                <span className="text-sm font-bold text-[var(--foreground)]">审批操作</span>
                {approvalMode === null ? (
                  <span className="text-xs text-[var(--muted-foreground)]">选择审批意见，处理该供应商的注册申请</span>
                ) : (
                  <span className="text-xs font-semibold" style={{ color: approvalMode === 'approve' ? 'var(--success)' : approvalMode === 'return' ? 'var(--warning)' : 'var(--danger)' }}>
                    {approvalMode === 'approve'
                      ? (supplier?.reviewStage === 'ADMIN' ? '终审通过 — 三级闭环，供应商入库、账户激活' : `通过 — 推进至${supplier?.reviewStage === 'STAFF' ? '复审（领导）' : '终审（管理员）'}`)
                      : approvalMode === 'return' ? '退回补正 — 供应商可修改后回到本级继续' : '审核不通过 — 拒绝注册申请'}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-3 flex-wrap">
                {approvalMode !== null && (
                  <input
                    value={approvalReason}
                    onChange={e => setApprovalReason(e.target.value)}
                    placeholder={approvalMode === 'approve'
                      ? (supplier?.reviewStage === 'ADMIN' ? '终审意见（可选）…' : `同意缘由（${supplier?.reviewStage === 'LEADER' ? '复审' : '初审'}必填，后级据此复核）…`)
                      : approvalMode === 'return' ? '退回补正原因（供供应商修改）…' : '不通过原因…'}
                    className="neu-input w-72"
                  />
                )}
                {approvalMode === null ? (
                  <div className="flex items-center gap-2">
                    <button onClick={() => setApprovalMode('approve')} className="neu-btn-soft is-success"><CheckCircle2 size={16} />通过</button>
                    <button onClick={() => setApprovalMode('return')} className="neu-btn-soft is-warning"><RotateCcw size={16} />退回</button>
                    <button onClick={() => setApprovalMode('reject')} className="neu-btn-soft is-danger"><XCircle size={16} />拒绝</button>
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <button onClick={closeApproval} className="neu-btn-soft">取消</button>
                    <button onClick={handleApproval} disabled={approvalLoading || (approvalMode !== 'approve' && !approvalReason.trim())}
                      className={`neu-btn-soft ${approvalMode === 'approve' ? 'is-success' : approvalMode === 'return' ? 'is-warning' : 'is-danger'}`}>
                      {approvalLoading ? '处理中…' : `确认${approvalMode === 'approve' ? '通过' : approvalMode === 'return' ? '退回' : '拒绝'}`}
                    </button>
                  </div>
                )}
                <button onClick={() => setBarCollapsed(true)} className="neu-btn-xs ml-2">收起</button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 变更审核弹窗 */}
      {reviewModal && (
        <Modal
          open
          onClose={() => setReviewModal(null)}
          title={reviewModal.type === 'approve' ? '确认通过变更' : '拒绝变更'}
          description={(() => {
            // 弹窗内复述变更摘要（2026-12-02）：确认的是哪条变更一目了然（聚合字段给摘要而非 JSON）
            const target = changes.find(c => c.id === reviewModal.changeId);
            if (!target) return undefined;
            const newSummary = target.fieldName === 'convertToRegular'
              ? '企业资料+联系人+资质'
              : summarizeChangeValue(target.fieldName, target.newValue, target.oldValue);
            return <>{target.fieldLabel || '资料信息'}：<strong className="text-[var(--foreground)]">{newSummary}</strong>{target.reason ? <>（原因：{target.reason}）</> : null}</>;
          })()}
          footer={
            <>
              <button onClick={() => setReviewModal(null)} className="neu-btn-soft">取消</button>
              <button onClick={handleReviewChange} disabled={reviewLoading || (reviewModal.type === 'reject' && !reviewReason.trim())}
                className={`neu-btn-soft ${reviewModal.type === 'approve' ? 'is-success' : 'is-danger'}`}>
                {reviewLoading ? '处理中…' : '确认'}
              </button>
            </>
          }
        >
          {reviewModal.type === 'reject' && (
            <textarea value={reviewReason} onChange={e => setReviewReason(e.target.value)} placeholder="请填写拒绝原因…" className="neu-input w-full h-24 resize-none text-sm" />
          )}
        </Modal>
      )}

      {/* 状态操作弹窗（停用/黑名单） */}
      {actionModal && (
        <Modal
          open
          onClose={() => setActionModal(null)}
          title={actionModal.type === 'disable' ? '停用供应商'
            : actionModal.type === 'blacklist' ? '加入黑名单'
            : actionModal.type === 'unblacklist' ? '解除黑名单'
            : '恢复供应商'}
          description={<>供应商：<strong className="text-[var(--foreground)]">{actionModal.supplier.name}</strong></>}
          footer={
            <>
              <button onClick={() => setActionModal(null)} className="neu-btn-soft">取消</button>
              <button onClick={handleStatusAction} disabled={actionLoading || !actionReason.trim()}
                className={`neu-btn-soft ${actionModal.type === 'blacklist' ? 'is-danger' : actionModal.type === 'disable' ? 'is-warning' : 'is-success'}`}>
                {actionLoading ? '处理中…' : actionModal.type === 'unblacklist' ? '确认解除' : actionModal.type === 'restore' ? '确认恢复' : '确认'}
              </button>
            </>
          }
        >
          <textarea value={actionReason} onChange={e => setActionReason(e.target.value)} placeholder="请填写原因…" className="neu-input w-full h-24 resize-none text-sm" />
        </Modal>
      )}

      {/* 业务标签编辑弹窗（2026-11-06 重构：搜索/点选/新建三层 picker，
          与供应商选取 BusinessTagsPicker 同款——词表带库内使用计数） */}
      {tagsModal && (
        <Modal
          open
          onClose={() => setTagsModal(false)}
          title="编辑业务标签"
          description="从词表点选或搜索新建，2-8 个，保存后立即生效"
          footer={
            <div className="neu-btn-group">
              <button onClick={() => setTagsModal(false)} className="neu-btn-soft">取消</button>
              <button onClick={handleSaveTags} disabled={tagsSaving} className="neu-btn-primary is-water">
                {tagsSaving ? '保存中…' : '保存'}
              </button>
            </div>
          }
        >
          {(() => {
            const q = tagQuery.trim();
            const ql = q.toLowerCase();
            const exactInVocab = !q || tagVocab.some(t => t.tag.toLowerCase() === ql);
            const alreadySelected = !!q && editTags.some(t => t.toLowerCase() === ql);
            const showCustomAdd = !!q && !exactInVocab && !alreadySelected;
            const filtered = q ? tagVocab.filter(t => t.tag.toLowerCase().includes(ql)) : tagVocab;
            const toggleTag = (tag: string) => setEditTags(prev =>
              prev.includes(tag) ? prev.filter(t => t !== tag)
                : prev.length >= 8 ? (toast.warning('最多 8 个业务标签'), prev)
                : [...prev, tag]);
            const addCustom = (raw: string) => {
              const t = raw.trim();
              if (!t || t.length > 20) { toast.error('标签须为 1-20 字'); return; }
              if (editTags.some(x => x.toLowerCase() === t.toLowerCase())) { toast.warning('该标签已选'); return; }
              if (editTags.length >= 8) { toast.warning('最多 8 个业务标签'); return; }
              setEditTags(prev => [...prev, t]);
              setTagQuery('');
            };
            return (
              <div>
                {/* 第一层：搜索（兼新建输入） */}
                <div className="relative mb-2.5">
                  <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)]" />
                  <input
                    value={tagQuery}
                    onChange={e => setTagQuery(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); if (showCustomAdd) addCustom(tagQuery); } }}
                    placeholder="搜索标签，或输入新标签后回车…"
                    maxLength={20}
                    className="workbench-input w-full !pl-8 !pr-2 text-xs !h-8"
                  />
                </div>

                {/* 第二层：已选条 */}
                <div className="mb-2.5 flex items-start gap-1.5 rounded-lg px-2.5 py-2"
                  style={{ background: 'color-mix(in oklch, var(--accent) 6%, transparent)', boxShadow: 'inset 0 1px 2px oklch(0.5 0.04 258 / 0.06)' }}>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    <span className="mr-0.5 shrink-0 text-[10px] font-extrabold tabular-nums text-[var(--accent-strong)]">已选 {editTags.length}/8</span>
                    {editTags.map(t => (
                      <span key={t} className="neu-tag is-on text-xs">
                        {t}
                        <button type="button" onClick={() => setEditTags(prev => prev.filter(x => x !== t))} aria-label={`移除 ${t}`} className="neu-tag__x">
                          <X size={11} strokeWidth={2.5} />
                        </button>
                      </span>
                    ))}
                    {editTags.length === 0 && <span className="text-[10px] text-[var(--muted-foreground)]">尚未选择，至少 2 个方可保存</span>}
                  </div>
                  {editTags.length > 0 && (
                    <button type="button" onClick={() => setEditTags([])} className="neu-btn-xs shrink-0">清空</button>
                  )}
                </div>

                {/* 新建入口：搜索词不在词表且未选 */}
                {showCustomAdd && (
                  <button type="button" onClick={() => addCustom(tagQuery)} className="neu-btn-xs is-info mb-2">
                    <Plus size={11} />新建标签「{q}」
                  </button>
                )}

                {/* 第三层：可选词表（内凹滚动区，按库内使用频次降序） */}
                {filtered.length > 0 ? (
                  <div className="flex max-h-[190px] flex-wrap content-start gap-1 overflow-y-auto rounded-lg px-2.5 py-2"
                    style={{ background: 'oklch(0.968 0.01 258 / 0.45)', boxShadow: 'inset 1px 1px 4px oklch(0.52 0.05 258 / 0.08), inset -1px -1px 2px oklch(1 0 0 / 0.55)' }}>
                    {[...filtered].sort((a, b) => b.count - a.count).map(t => {
                      const on = editTags.includes(t.tag);
                      return (
                        <button key={t.tag} type="button" onClick={() => toggleTag(t.tag)} title={`库内 ${t.count} 家供应商在用`}
                          className={`neu-tag text-xs ${on ? 'is-on' : ''}`}>
                          {on && <Check size={10} strokeWidth={3} className="shrink-0" />}{t.tag}<span className="neu-tag__count">{t.count}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="rounded-lg px-3 py-4 text-center text-[11px] text-[var(--muted-foreground)]"
                    style={{ background: 'oklch(0.968 0.01 258 / 0.45)', boxShadow: 'inset 1px 1px 4px oklch(0.52 0.05 258 / 0.08), inset -1px -1px 2px oklch(1 0 0 / 0.55)' }}>
                    {q ? '无匹配标签——回车或点上方按钮新建' : '词表加载中或为空'}
                  </p>
                )}
              </div>
            );
          })()}
        </Modal>
      )}
    </div>
  );
}
