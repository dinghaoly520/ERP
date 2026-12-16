/** 公告公示（2026-11-20 业务对齐 :3002 公开门户 tab）：真实类型枚举+公司口径 */
import { ANNOUNCEMENT_TYPE_LABELS } from '@water-erp/shared';
import { api } from '../api';
import { formatYuanExact } from '../amount-format';

/** 公告类型标签/色（标签引用共享包 ANNOUNCEMENT_TYPE_LABELS 单源） */
export const ANNOUNCEMENT_TYPES: Record<string, { label: string; color: string }> = {
  BID_NOTICE:          { label: ANNOUNCEMENT_TYPE_LABELS.BID_NOTICE,         color: 'var(--accent)'  },
  ADDENDUM:            { label: ANNOUNCEMENT_TYPE_LABELS.ADDENDUM,           color: 'var(--warning)' },
  CHANGE_NOTICE:       { label: ANNOUNCEMENT_TYPE_LABELS.CHANGE_NOTICE,      color: 'var(--warning)' },
  CLARIFY_NOTICE:      { label: ANNOUNCEMENT_TYPE_LABELS.CLARIFY_NOTICE,     color: 'var(--warning)' },
  PREQUAL_NOTICE:      { label: ANNOUNCEMENT_TYPE_LABELS.PREQUAL_NOTICE,     color: 'var(--accent)'  },
  PRE_WIN_NOTICE:      { label: ANNOUNCEMENT_TYPE_LABELS.PRE_WIN_NOTICE,     color: 'var(--success)' },
  WIN_BID_NOTICE:      { label: ANNOUNCEMENT_TYPE_LABELS.WIN_BID_NOTICE,     color: 'var(--success)' },
  WIN_NOTICE:          { label: ANNOUNCEMENT_TYPE_LABELS.WIN_NOTICE,         color: 'var(--success)' },
  FAILED_BID_NOTICE:   { label: ANNOUNCEMENT_TYPE_LABELS.FAILED_BID_NOTICE,  color: 'var(--warning)' },
  CONTRACT_NOTICE:     { label: ANNOUNCEMENT_TYPE_LABELS.CONTRACT_NOTICE,    color: 'var(--accent)'  },
  PERFORMANCE_NOTICE:  { label: ANNOUNCEMENT_TYPE_LABELS.PERFORMANCE_NOTICE, color: 'var(--gold)'    },
  POLICY:              { label: ANNOUNCEMENT_TYPE_LABELS.POLICY,             color: 'var(--danger)'  },
  PLATFORM:            { label: ANNOUNCEMENT_TYPE_LABELS.PLATFORM,           color: 'var(--gold)'    },
};

/** Chip（:3002 ANNOUNCEMENT_TABS 同构——7 类 + 全部） */
export const ANNOUNCEMENT_TABS: Array<{ key: string; label: string; types?: string[] }> = [
  { key: 'all',              label: '全部' },
  { key: 'BID_NOTICE',       label: '采购公告', types: ['BID_NOTICE'] },
  { key: 'FAILED_BID_NOTICE',label: '流标公告', types: ['FAILED_BID_NOTICE'] },
  { key: 'win',              label: '中标公告', types: ['WIN_BID_NOTICE', 'PRE_WIN_NOTICE'] },
  { key: 'ADDENDUM',         label: '补遗公告', types: ['ADDENDUM'] },
  { key: 'CHANGE_NOTICE',   label: '变更公告', types: ['CHANGE_NOTICE'] },
  { key: 'PREQUAL_NOTICE',   label: '资格预审公告', types: ['PREQUAL_NOTICE'] },
  { key: 'POLICY',           label: '政策法规', types: ['POLICY'] },
  { key: 'PLATFORM',         label: '平台通知', types: ['PLATFORM'] },
];

export type AnnouncementItem = {
  id: string;
  title: string;
  type: string;
  status: string;
  publishedAt: string | null;
  dataClass?: string;
  metadata?: Record<string, unknown> & { visibility?: string; titleOnly?: boolean };
  relatedProjectCode?: string | null;
  companyName?: string | null;
  content?: string;
};

export type AnnouncementListResult = {
  items: AnnouncementItem[];
  total: number;
};

/** 管理端列表（公司隔离，:3005 notice 同源） */
export async function fetchAnnouncements(params?: {
  type?: string;
  search?: string;
  page?: number;
  pageSize?: number;
  companyId?: string;
}): Promise<AnnouncementListResult> {
  const q = new URLSearchParams();
  if (params?.type) q.set('type', params.type);
  if (params?.search) q.set('search', params.search);
  if (params?.page) q.set('page', String(params.page));
  if (params?.pageSize) q.set('pageSize', String(params.pageSize));
  if (params?.companyId && params.companyId !== 'all') q.set('companyId', params.companyId);
  const qs = q.toString();
  return api.get<AnnouncementListResult>(`/announcements${qs ? `?${qs}` : ''}`);
}

export function typeOf(t: string): { label: string; color: string } {
  return ANNOUNCEMENT_TYPES[t] ?? { label: t, color: 'var(--muted-foreground)' };
}

export function matchesTab(type: string, tab: string): boolean {
  if (tab === 'all') return true;
  const entry = ANNOUNCEMENT_TABS.find((t) => t.key === tab);
  return entry?.types?.includes(type) ?? type === tab;
}

/** 公告详情（管理端 GET /announcements/:id——含正文/附件/采购文件） */
export type AnnouncementDetail = AnnouncementItem & {
  content: string | null;
  summary: string | null;
  attachments: Array<{ id: string; fileAsset?: { id: string; originalName: string; size: number; mimeType: string } }>;
  bidDocument?: { id: string; title: string; accessScope: string } | null;
  publicityEnd: string | null;
};

export async function fetchAnnouncementDetail(id: string): Promise<AnnouncementDetail> {
  return api.get<AnnouncementDetail>(`/announcements/${id}`);
}

/* ── 结构化元数据字段定义（:3002 lib/announcements 同表逐字——详情弹层「关键信息」
 *    芯片按公告类型取列；projectCode 不进芯片区（2026-11-23 用户裁定，弹层元信息行已示） ── */
export interface AnnouncementMetaField { key: string; label: string; area?: boolean; date?: boolean }

export const ANNOUNCEMENT_TYPE_META: Record<string, AnnouncementMetaField[]> = {
  ADDENDUM: [
    { key: 'projectCode', label: '项目编号' }, { key: 'relatedAnnouncementTitle', label: '关联采购公告' },
    { key: 'changes', label: '澄清/修改内容', area: true },
    { key: 'newOpenTime', label: '调整后开标时间', date: true },
    { key: 'newDeadline', label: '投标截止时间（调整后）', date: true },
  ],
  BID_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'method', label: '采购方式' }, { key: 'budget', label: '预算金额' },
    { key: 'downloadDeadline', label: '采购文件下载截止', date: true },
    { key: 'deadline', label: '投标截止时间', date: true }, { key: 'openTime', label: '开标时间', date: true }, { key: 'contact', label: '联系方式' },
    { key: 'downloadMode', label: '采购文件下载方式' },
    // 采购内容/范围、投标人资格要求不在顶部平铺（正文已载同文，2026-11-23 用户裁定；与 :3005 一致）
  ],
  PREQUAL_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'relatedAnnouncementTitle', label: '关联采购公告' },
    { key: 'requirements', label: '申请人资格条件' },
    { key: 'method', label: '预审方式' }, { key: 'applyDeadline', label: '申请截止时间', date: true },
    { key: 'documents', label: '需提交的申请材料', area: true },
    { key: 'validUntil', label: '预审结果有效期', date: true }, { key: 'contact', label: '联系方式' },
    { key: 'title', label: '预审名称' },
  ],
  PRE_WIN_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'winner', label: '中标人' }, { key: 'amount', label: '中标金额' },
    { key: 'period', label: '工期/交货期/服务期限' }, { key: 'publicityPeriod', label: '公示期' }, { key: 'objection', label: '异议渠道', area: true },
  ],
  WIN_BID_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'method', label: '采购方式' }, { key: 'budget', label: '最高限价' },
    { key: 'openTime', label: '开标时间', date: true }, { key: 'bidder1Name', label: '中标人' }, { key: 'bidder1Price', label: '中标金额' },
    { key: 'remark', label: '备注' },
    // 2026-11-06：公示期限起止选择落地——详情页公示期芯片（期限内显示内容，期满转标题壳）
    { key: 'publicityPeriod', label: '公示期', date: true }, // 值为格式化文本，渲染直出（见 publicityPeriod 特判）
  ],
  // 2026-11-26 用户裁定：三门户关键信息对齐——合同/履约/变更/澄清四类补齐（与 :3005 同表）
  CONTRACT_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'contractCode', label: '合同编号' }, { key: 'supplierName', label: '成交供应商' },
    { key: 'amount', label: '合同价款' }, { key: 'signedAt', label: '签约时间', date: true },
  ],
  PERFORMANCE_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'supplierName', label: '成交供应商' }, { key: 'result', label: '履行结果' },
  ],
  CHANGE_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'changeRound', label: '变更轮次' },
    { key: 'sourceAnnouncement', label: '原采购公告' },
    { key: 'changeReason', label: '变更理由', area: true },
  ],
  CLARIFY_NOTICE: [
    { key: 'projectCode', label: '项目编号' },
  ],
  FAILED_BID_NOTICE: [
    { key: 'projectCode', label: '项目编号' },
    // 2026-11-26 用户裁定：流标公告关键信息展示 采购方式/最高限价/开标时间/公示期
    { key: 'method', label: '采购方式' }, { key: 'budget', label: '最高限价' },
    { key: 'openTime', label: '开标时间', date: true },
    { key: 'publicityPeriod', label: '公示期', date: true },
  ],
  WIN_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'winner', label: '成交供应商' }, { key: 'amount', label: '成交金额' },
    { key: 'period', label: '工期/交货期' }, { key: 'quality', label: '质量标准' }, { key: 'experts', label: '评标专家' },
    { key: 'publicityPeriod', label: '公示期' }, { key: 'objection', label: '异议渠道', area: true },
  ],
  POLICY: [
    { key: 'docNo', label: '文号' }, { key: 'issuer', label: '发布机关' }, { key: 'effectiveDate', label: '生效日期' },
    { key: 'status', label: '时效状态' },
    { key: 'scope', label: '适用范围', area: true },
  ],
  PLATFORM: [
    { key: 'impactScope', label: '影响范围' }, { key: 'changes', label: '功能变化', area: true }, { key: 'schedule', label: '时间安排' },
    { key: 'guide', label: '操作指引', area: true }, { key: 'support', label: '支持渠道' },
  ],
};

/* ── 元数据值格式化（:3002 同款：日期 zh-CN 解析 NaN→「待定」、预算/金额走 formatYuanExact
 *    精确轨——2026-11-23 用户裁定「公告顶部金额保持原始数字」） ── */
export function formatMetaValue(field: AnnouncementMetaField, raw: unknown): string {
  if (raw == null || raw === '') return '';
  if (field.date) {
    const d = new Date(String(raw));
    if (Number.isNaN(d.getTime())) return '待定';
    return d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }
  if ((field.key === 'budget' || field.key === 'amount') && raw) {
    return formatYuanExact(raw);
  }
  return String(raw);
}
