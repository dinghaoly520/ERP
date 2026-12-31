'use client';

/**
 * 阳光采购平台发布配置（2026-09-24）
 *
 * 公告发布向导「发布范围」的附加选项（与 全部可见/部分供应商可见 不互斥）：
 * 勾选后向「天府阳光采购平台」同步推送公告数据。配置字段按
 * 《天府阳光采购平台招标数据接口文档 V2.0.5》设计：
 *   - 所有公告共用：SCM0001 招标基础信息（平台侧先有计划，公告数据才能导入——文档 status=4）
 *   - 采购公告 procurement_document → SCM0002 招标公告信息
 *   - 中标公告 winning_bid         → SCM0004 中标公示信息
 *   - 流标公告 failed_bid          → SCM0006（平台名「终止招标信息」，未单设流标接口；标段阶段落 -1 流标）
 *   - 变更/补遗 change_notice/addendum → SCM0003 变更公告信息（单接口直发 changes 集合，不带 SCM0001）
 * 配置随公告发布快照写入 Announcement.metadata.sunshinePublish，供后端推送链路消费
 * （推送需平台方分配 identity + IP 白名单，接入前配置仅落档不外发）。
 */

import { useEffect, useMemo, useState } from 'react';
import { useCompanyInfo } from '@/lib/api/company-info';
import { CloudUpload, X, FileText, Building2, ClipboardCheck, Trophy, Ban } from 'lucide-react';
import type { AnnouncementCategory, AnnouncementDraft } from '@/lib/types/announcement';
import type { ProjectManagementItem } from '@/lib/types/project-management';
import { NeuSelect , DatetimeInput } from '@/components/workbench';

/* ── 接口枚举映射（文档 byte 码值） ── */

/** SCM0001.proctype 招标方式（文档值域，集团采购方式名→码）——中标结果配置弹窗只读核对共用 */
export const PROCTYPE_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 1, label: '1-公开招标' },
  { value: 2, label: '2-邀请招标' },
  { value: 3, label: '3-竞争性谈判' },
  { value: 4, label: '4-询价采购' },
  { value: 5, label: '5-竞价采购' },
  { value: 6, label: '6-单一来源' },
  { value: 8, label: '8-竞争性磋商' },
  { value: 9, label: '9-公开比选' },
  { value: 21, label: '21-采购' },
  { value: 22, label: '22-竞价采购' },
  { value: 23, label: '23-询比采购' },
  { value: 24, label: '24-谈判采购' },
  { value: 25, label: '25-直接采购' },
];
const PROCTYPE_BY_METHOD: Record<string, number> = {
  公开招标: 1, 邀请招标: 2, 竞争性谈判: 3, 询价采购: 4,
  // 竞价采购取 22（V2.0.0 新增的 21-25 GB/T 43711 对齐段，与 23询比/24谈判/25直接同族；5 为旧码）
  竞价采购: 22,
  单一来源: 6, 竞争性磋商: 8, 公开比选: 9, 采购: 21, 询比采购: 23, 谈判采购: 24, 直接采购: 25,
};

/** SCM0001.type 招标计划类型（按项目采购类别推断默认值） */
const PLAN_TYPE_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 2, label: '2-物资采购' },
  { value: 3, label: '3-劳务作业' },
  { value: 4, label: '4-专业作业' },
  { value: 5, label: '5-机械设备' },
  { value: 7, label: '7-综合服务' },
  { value: 10, label: '10-工程采购' },
  { value: 11, label: '11-物资采购' },
  { value: 12, label: '12-服务采购' },
];
/** 系统「采购类别」枚举（PROCUREMENT_CATEGORY_OPTIONS）→ type 码；泛词兜底防自建类别 */
const PLAN_TYPE_BY_CATEGORY: Record<string, number> = {
  生产技术类采购: 11, // 物资采购
  EPC项目采购: 10, // 工程采购
  EPC管理采购: 10, // 工程采购
  公用集中采购: 7, // 综合服务
  科技研发类采购: 7, // 综合服务
  信息化采购: 12, // 服务采购
  其他: 7,
  货物: 11, 物资: 11, 工程: 10, 服务: 12, 劳务: 3, // 兜底泛词
};

/** 各公告类型推送后 SCM0001.phase 标段落点（文档阶段值域）：采购公告→公告已发布；中标公示→公示已发布；
 *  流标公告→流标（不是 -2 终止招标——系统里这类公告只可能是流标，2026-12-07 用户裁定）；变更/补遗不带
 *  基础信息，无落点。与后端 sunshine-push 同口径 */
const PHASE_LABEL_BY_CATEGORY: Record<AnnouncementCategory, string> = {
  procurement_document: '4-公告已发布',
  winning_bid: '9-公示已发布',
  failed_bid: '-1-流标',
  change_notice: '—',
  addendum: '—',
};

/** 各公告类型对应的平台接口（文档接口编码）——向导发布快照复用 */
export const SUNSHINE_CATEGORY_INTERFACE: Record<AnnouncementCategory, { code: string; name: string }> = {
  procurement_document: { code: 'SCM0002', name: '招标公告信息' },
  winning_bid: { code: 'SCM0004', name: '中标公示信息' },
  failed_bid: { code: 'SCM0006', name: '终止招标信息' },
  // 2026-11-11 变更体系：变更/补遗公告共走 SCM0003（changes 集合，round=变更轮次）
  change_notice: { code: 'SCM0003', name: '变更公告信息' },
  addendum: { code: 'SCM0003', name: '变更公告信息' },
};

export type SunshineCandidate = {
  packageName: string;
  packageUnique: string;
  supplierName: string;
  ranking: number;
  companyUnique: string;
  /** 万元（SCM0004.bidAmount） */
  bidAmount: number | null;
};

export type SunshinePublishConfig = {
  /* SCM0001 招标基础信息 */
  planCode: string;
  planName: string;
  projectCode: string;
  projectName: string;
  proctype: number;
  type: number;
  /** 万元 */
  tenderAmount: number | null;
  centralized: 0 | 1;
  handUserName: string;
  handOrganizationName: string;
  contacts: string;
  phone: string;
  email: string;
  organizationCode: string;
  organizationName: string;
  organizationUnique: string;
  parentOrganization: string;
  standardQuota: number | null;
  publicQuota: number | null;
  procuringentity: string;
  /** 单标包：标包名称 */
  packageName: string;
  /* 公告侧（按类型对应接口） */
  publishTime: string;
  deadline: string;
  annrequire: 0 | 1;
  annreason: string;
  startTime: string;
  endTime: string;
  issueUserName: string;
  content: string;
  candidates: SunshineCandidate[];
  /** 中标公示变更轮次（SCM0004 changes 集合）：null=首发无变更（传空集合）；≥1=本次为中标候选人变更 */
  publicityChangeRound: number | null;
};

/** 必传要素自检（文档「必传=是」且不由系统自动携带的字段）——弹窗内提示与发布前拦截共用
 *  （2026-10-28 抽出）。返回缺失项中文标签清单；空数组=要素齐全，可通过平台侧校验。 */
export function validateSunshineConfig(config: SunshinePublishConfig, category: AnnouncementCategory): string[] {
  const missingFields: string[] = [];
  // 变更/补遗公告（SCM0003）必传面窄：发布时间即可——content 推送时兜底公告正文
  // （后端 sunshine-push：announcement.content 优先、快照 content 次之）；轮次随快照，不走 SCM0001 全字段
  if (category === 'change_notice' || category === 'addendum') {
    if (!config.publishTime.trim()) missingFields.push('公告发布时间');
    return missingFields;
  }
  const reqText = (label: string, v: string) => { if (!v.trim()) missingFields.push(label); };
  const reqNum = (label: string, v: number | null) => { if (v == null) missingFields.push(label); };
  reqText('招标计划编码', config.planCode);
  reqText('招标计划名称', config.planName);
  reqText('项目编码', config.projectCode);
  reqText('项目名称', config.projectName);
  reqText('组织编码', config.organizationCode);
  reqText('组织名称', config.organizationName);
  reqText('组织唯一标识', config.organizationUnique);
  reqText('父级组织', config.parentOrganization);
  reqText('招标经办人', config.handUserName);
  reqText('招标组织名称', config.handOrganizationName);
  reqText('联系人', config.contacts);
  reqText('联系电话', config.phone);
  reqText('邮箱', config.email);
  reqNum('招标金额（万元）', config.tenderAmount);
  reqNum('招标采购限额（万元）', config.standardQuota);
  reqNum('公开采购限额（万元）', config.publicQuota);
  reqText('采购主体id', config.procuringentity);
  reqText('标包名称', config.packageName);
  if (category === 'procurement_document') {
    reqText('公告发布时间', config.publishTime);
    reqText('公告截止时间', config.deadline);
  } else {
    reqText('公示发布时间', config.publishTime);
    reqText('发布人', config.issueUserName);
    reqText('公示期起', config.startTime);
    reqText('公示期止', config.endTime);
    if (category === 'winning_bid') {
      // 公示内容：文档 String(100) 必传且未标 html（2026-12-31 按接口文档原件核定）——
      // 必填限长，不回退公告正文（正文 HTML 推出去必超限带标签；后端推送侧同款兜底拦截）
      const publicityContent = config.content.trim();
      if (!publicityContent) missingFields.push('公示内容（限 100 字）');
      else if (publicityContent.length > 100) missingFields.push('公示内容超长（限 100 字）');
      if (config.candidates.length === 0) missingFields.push('中标候选单位');
      // 候选单位子字段：supplierName/companyUnique/bidAmount 文档均标必传
      config.candidates.forEach((c, i) => {
        if (!c.supplierName.trim()) missingFields.push(`候选单位${i + 1}名称`);
        if (!c.companyUnique.trim()) missingFields.push(`候选单位${i + 1}供应商标识`);
        if (c.bidAmount == null) missingFields.push(`候选单位${i + 1}投标金额`);
      });
      // 变更集合：勾了「中标候选人变更」轮次须为正整数（文档 round 必传）
      const round = config.publicityChangeRound ?? null;
      if (round != null && (!Number.isInteger(round) || round < 1)) missingFields.push('候选人变更轮次（正整数）');
    }
  }
  return missingFields;
}

/** 限额字段（字符串存档）→ 数值（万元）；空/非法 → null（必传自检会点名） */
function num(v?: string | null): number | null {
  const x = parseFloat(v ?? '');
  return Number.isFinite(x) ? x : null;
}

/** datetime-local（YYYY-MM-DDTHH:mm）→ 文档时间格式 yyyy-MM-dd HH:mm:ss */
function toApiTime(v: string): string {
  const m = v.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}:00` : v;
}

/** ISO 时间串 → 文档时间格式（本地时区）；非法输入回落当前时刻 */
function isoToApiTime(v?: string): string {
  if (!v) return toApiTime(daysFromNow(0));
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return toApiTime(daysFromNow(0));
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** ISO 时间串 → datetime-local 输入值（YYYY-MM-DDTHH:mm，本地时区）；空/非法 → 空串 */
function isoToLocalInput(v?: string | null): string {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 今日 + n 天的 datetime-local 值 */
function daysFromNow(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() + n);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 打开弹窗时的全量预填：项目/草稿/公司档案数据 → 接口字段（2026-11-02 预填增强：采购人默认条目、
 *  开标时刻兜底、发布时刻兜底——弹窗内均可改） */
function buildDefaultConfig(
  project: ProjectManagementItem,
  draft: AnnouncementDraft,
  operatorName: string,
  /** 公司档案：阳光组织七字段（2026-11-02 集团代发口径=集团级常量）+ 采购人默认条目——
   *  结构兼容 useCompanyInfo() 返回值 */
  company?: {
    sunshineOrganizationName?: string | null;
    sunshineOrganizationCode?: string | null;
    sunshineOrganizationUnique?: string | null;
    sunshineParentOrganization?: string | null;
    sunshineProcuringEntity?: string | null;
    sunshineStandardQuota?: string | null;
    sunshinePublicQuota?: string | null;
    purchasers?: Array<{ name: string | null; phone: string | null; email: string | null; isDefault: boolean }> | null;
  } | null,
): SunshinePublishConfig {
  const d = draft as Record<string, string>;
  const purchaser = company?.purchasers?.find((p) => p.isDefault) ?? company?.purchasers?.[0] ?? null;
  // 中标候选人：公告草稿 bidderN 行（评审报价元 → 万元）
  const candidates: SunshineCandidate[] = [];
  const count = parseInt(d.bidderCount || '0', 10) || 0;
  for (let i = 1; i <= Math.max(count, 0); i++) {
    const name = (d[`bidder${i}Name`] || '').trim();
    if (!name) continue;
    const priceYuan = parseFloat(d[`bidder${i}Price`] || '');
    candidates.push({
      packageName: project.title,
      packageUnique: project.projectCode || project.id,
      supplierName: name,
      ranking: i,
      companyUnique: '',
      bidAmount: Number.isFinite(priceYuan) ? +(priceYuan / 10000).toFixed(4) : null,
    });
  }
  const budgetYuan = project.budgetAmount != null ? Number(project.budgetAmount) : NaN;
  return {
    planCode: project.projectCode || '',
    planName: project.title,
    projectCode: project.projectCode || '',
    projectName: project.title,
    proctype: PROCTYPE_BY_METHOD[project.procurementMethod] ?? 21,
    type: PLAN_TYPE_BY_CATEGORY[project.procurementCategory ?? ''] ?? 7,
    tenderAmount: Number.isFinite(budgetYuan) ? +(budgetYuan / 10000).toFixed(4) : null,
    centralized: 1,
    // 经办人填当前登录人（2026-11-09 用户裁定），不回退立项人/采购人，取不到就留空手填
    handUserName: operatorName || '',
    handOrganizationName: project.requesterDepartment || company?.sunshineOrganizationName || '',
    contacts: d.contactName || project.requesterName || purchaser?.name || '',
    phone: d.contactPhone || purchaser?.phone || '',
    email: d.contactEmail || purchaser?.email || '',
    organizationCode: company?.sunshineOrganizationCode?.trim() || '',
    // 集团代发口径（2026-11-02）：组织身份=集团主体，档案名优先、存量行未填时回退经办部门
    organizationName: company?.sunshineOrganizationName?.trim() || project.requesterDepartment || '',
    organizationUnique: company?.sunshineOrganizationUnique?.trim() || '',
    parentOrganization: company?.sunshineParentOrganization?.trim() || '',
    standardQuota: num(company?.sunshineStandardQuota),
    publicQuota: num(company?.sunshinePublicQuota),
    procuringentity: company?.sunshineProcuringEntity?.trim() || '',
    packageName: project.title,
    // publishTime 必传：草稿公示起缺失时兜底当前时刻（中标/流标草稿无该字段；采购公告发布时仍可改）
    publishTime: d.announcementStart || daysFromNow(0),
    // deadline 必传：草稿公示止缺失时兜底项目开标时刻（投标截止=开标）
    deadline: d.announcementEnd || isoToLocalInput(project.bidOpeningTime),
    annrequire: 1,
    annreason: '',
    startTime: daysFromNow(0),
    endTime: daysFromNow(3),
    // 发布人同经办人口径（2026-11-09）
    issueUserName: operatorName || '',
    // 变更/补遗公告（SCM0003）：变更内容预填草稿 changeContent（变更弹窗注入），
    // 其余类目无此键不受影响；推送时留空兜底公告正文
    content: d.changeContent || '',
    candidates,
    publicityChangeRound: null,
  };
}

const inputCls =
  'w-full px-3 py-2 border border-[var(--border)] bg-[var(--background)] rounded-lg text-sm placeholder-[var(--muted-foreground)]/60 focus:outline-none focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/10';

/** 锁定态输入（2026-11-09 用户裁定：四个组织字段禁止修改）：值为公司主数据的集团常量，
 *  维护入口在公司信息管理；readOnly 保留文本可选中复制 */
const lockedInputCls =
  'w-full px-3 py-2 border border-[var(--border)] bg-[color-mix(in_oklch,var(--muted-foreground)_5%,transparent)] rounded-lg text-sm text-[var(--muted-foreground)] cursor-not-allowed select-text';

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">
        {label}
        {hint && <span className="ml-1 font-normal normal-case tracking-normal opacity-70">{hint}</span>}
      </span>
      {children}
    </label>
  );
}

function SectionCard({
  icon: Icon,
  title,
  tag,
  children,
}: {
  icon: typeof FileText;
  title: string;
  tag: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className="rounded-[18px] p-4"
      style={{
        background: 'oklch(1 0 0 / 0.48)',
        boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)',
      }}
    >
      <div className="mb-3 flex items-center gap-2">
        <Icon size={15} className="text-[var(--accent)]" />
        <span className="text-[0.85rem] font-bold text-[var(--foreground)]">{title}</span>
        <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] px-1.5 py-0.5 text-[10px] font-bold text-[var(--accent)]">
          {tag}
        </span>
      </div>
      {children}
    </div>
  );
}

export function SunshinePlatformDialog({
  isOpen,
  onClose,
  onSave,
  category,
  project,
  draft,
  visibility,
  operatorName,
  initialConfig,
}: {
  isOpen: boolean;
  onClose: () => void;
  onSave: (config: SunshinePublishConfig) => void;
  category: AnnouncementCategory;
  project: ProjectManagementItem;
  draft: AnnouncementDraft;
  /** 发布范围决定 issueType（公开/邀请）与 isExternal（是否对外公开）——弹窗内只读展示 */
  visibility: 'PUBLIC' | 'RESTRICTED';
  /** 操作人为当前登录人（2026-11-09 用户裁定）：经办人/发布人预填来源 */
  operatorName?: string;
  initialConfig?: SunshinePublishConfig | null;
}) {
  const [config, setConfig] = useState<SunshinePublishConfig | null>(null);
  // 阳光采购对接档案（2026-10-28）：公司信息管理维护 → 组织档案七字段自动带出
  const companyInfo = useCompanyInfo();
  // 自动预填：无既有配置时构建默认值。公司档案异步加载（null→数据）须重建一次——否则首开竞态下
  // 组织档案恒空；已有配置（向导缓存）沿用，不重复覆盖用户改过的值
  /* eslint-disable react-hooks/set-state-in-effect -- 弹窗打开时的表单初始化，符合模态惯例 */
  useEffect(() => {
    if (isOpen && !initialConfig) {
      setConfig(buildDefaultConfig(project, draft, operatorName ?? '', companyInfo));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, companyInfo, operatorName]);
  /* eslint-enable react-hooks/set-state-in-effect */

  /** 推送报文预览（文档字段组织，供核对）——须在早退 return 之前调用（hooks 顺序稳定） */
  const iface = SUNSHINE_CATEGORY_INTERFACE[category];
  const payloadPreview = useMemo(() => {
    if (!config) return '';
    // identity 为各接口必传，由后端推送时按平台分配值注入——预览中占位明示
    const IDENTITY = '<平台分配，推送时注入>';
    const scm0001 = {
      identity: IDENTITY,
      unique: project.id,
      type: config.type,
      // phase 取推送后的落点状态：采购公告随发即「公告已发布(4)」；中标公示→「公示已发布(9)」；流标→「流标(-1)」
      phase: category === 'procurement_document' ? 4 : category === 'winning_bid' ? 9 : -1,
      proctype: config.proctype,
      issueType: visibility === 'PUBLIC' ? 1 : 2,
      isExternal: visibility === 'PUBLIC' ? 1 : 0,
      planCode: config.planCode,
      planName: config.planName,
      projectCode: config.projectCode,
      projectName: config.projectName,
      organizationCode: config.organizationCode,
      organizationName: config.organizationName,
      organizationUnique: config.organizationUnique,
      parentOrganization: config.parentOrganization,
      handUserName: config.handUserName,
      handOrganizationName: config.handOrganizationName,
      contacts: config.contacts,
      phone: config.phone,
      email: config.email,
      tenderAmount: config.tenderAmount,
      // 创建时间取项目立项时间（本地时区转文档格式），缺失回落当前时刻
      createTime: isoToApiTime(project.createdAt),
      centralized: config.centralized,
      procuringentity: config.procuringentity,
      standardQuota: config.standardQuota,
      publicQuota: config.publicQuota,
      tenderPackage: [{ unique: project.id, name: config.packageName }],
    };
    let announcement: Record<string, unknown> = {};
    if (category === 'procurement_document') {
      announcement = {
        identity: IDENTITY,
        unique: `${project.id}-ann`,
        planUnique: project.id,
        publishTime: toApiTime(config.publishTime),
        deadline: toApiTime(config.deadline),
        content: '（公告正文 HTML，随发布自动生成）',
        annrequire: config.annrequire,
        ...(config.annrequire === 0 && config.annreason ? { annreason: config.annreason } : {}),
      };
    } else if (category === 'winning_bid') {
      announcement = {
        identity: IDENTITY,
        unique: `${project.id}-publicity`,
        planUnique: project.id,
        publishTime: toApiTime(config.publishTime || config.startTime),
        issueUserName: config.issueUserName,
        // 公示内容：必填限 100 字（文档 String(100) 且未标 html，2026-12-31 原件核定）——不回退公告正文
        content: config.content.trim(),
        startTime: toApiTime(config.startTime),
        endTime: toApiTime(config.endTime),
        // 是否对外发布公示：随公告范围（全部可见=对外）
        isPublicityPublish: visibility === 'PUBLIC' ? 1 : 0,
        pubequire: config.annrequire,
        ...(config.annrequire === 0 && config.annreason ? { pubreason: config.annreason } : {}),
        candidates: config.candidates.map((c) => ({
          packageName: c.packageName,
          packageUnique: c.packageUnique,
          supplierName: c.supplierName,
          ranking: c.ranking,
          companyUnique: c.companyUnique,
          bidAmount: c.bidAmount,
        })),
        // 文档 SCM0004 changes 变更集合标必传——首发无变更传空集合（联调时与平台确认空数组语义）；
        // 勾了「中标候选人变更」按轮次带上变更后的候选名单（名次为 0 的门户不显示）
        changes: (config.publicityChangeRound ?? 0) > 0
          ? [{
              round: config.publicityChangeRound,
              candidates: config.candidates.map((c) => ({
                packageName: c.packageName, packageUnique: c.packageUnique, supplierName: c.supplierName, ranking: c.ranking,
              })),
            }]
          : [],
      };
    } else if (category === 'failed_bid') {
      announcement = {
        identity: IDENTITY,
        unique: `${project.id}-termination`,
        planUnique: project.id,
        publishTime: toApiTime(config.publishTime || config.startTime),
        issueUserName: config.issueUserName,
        content: config.content.trim() || '（公示内容，取公告正文前 2000 字）',
        startTime: toApiTime(config.startTime),
        endTime: toApiTime(config.endTime),
      };
    } else {
      // SCM0003 变更/补遗公告：单接口直发 changes 集合，不带 SCM0001 前缀
      // （招标计划已由首发公告建立）；round=变更/补遗轮次——与后端推送同形状
      const round = parseInt((draft as Record<string, string>).changeRound || '1', 10) || 1;
      announcement = {
        identity: IDENTITY,
        planUnique: project.id,
        changes: [{
          unique: `${project.id}-change-${round}`,
          publishTime: toApiTime(config.publishTime),
          round,
          // 后端取变更公告正文 HTML（公告发布时生成），不取这段变更内容文字
          content: '（变更公告正文，随发布自动生成）',
        }],
      };
    }
    // SCM0003 不发 SCM0001 前缀——预览与后端实际报文一致（其余接口先推基础信息再推公告）
    return category === 'change_notice' || category === 'addendum'
      ? JSON.stringify({ [`${iface.code} ${iface.name}`]: announcement }, null, 2)
      : JSON.stringify({ 'SCM0001 招标基础信息': scm0001, [`${iface.code} ${iface.name}`]: announcement }, null, 2);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config, category, visibility, project.id]);

  if (!isOpen || !config) return null;

  const set = <K extends keyof SunshinePublishConfig>(key: K, value: SunshinePublishConfig[K]) =>
    setConfig((prev) => (prev ? { ...prev, [key]: value } : prev));

  /* 必传要素自检（2026-10-28 抽出为 validateSunshineConfig）：弹窗提示与发布前拦截共用 */
  const missingFields = validateSunshineConfig(config, category);

  return (
    <div className="fixed inset-0 z-[600] flex items-center justify-center">
      <div
        className="absolute inset-0"
        style={{ background: 'oklch(0.1 0.02 258 / 0.42)', backdropFilter: 'blur(4px)' }}
        onClick={onClose}
      />
      <div
        className="relative z-10 flex max-h-[86vh] w-full max-w-[720px] flex-col overflow-hidden rounded-[24px]"
        style={{
          background: 'linear-gradient(170deg, oklch(1 0 0 / 0.97), oklch(0.99 0.003 258 / 0.72))',
          boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.9), 4px 5px 18px oklch(0.45 0.07 258 / 0.2), -2px -2px 8px oklch(1 0 0 / 0.9)',
        }}
      >
        {/* 标题 */}
        <div className="flex shrink-0 items-center justify-between gap-3 px-6 py-4" style={{ borderBottom: '1px solid oklch(0.6 0.04 258 / 0.14)' }}>
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px]"
              style={{ background: 'color-mix(in oklch, var(--accent-soft) 45%, transparent)' }}
            >
              <CloudUpload size={17} className="text-[var(--accent)]" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[0.92rem] font-semibold text-[var(--foreground)]">
                阳光采购平台发布配置
                {/* ？帮助气泡（2026-09-27 用户裁定）：说明文案自常驻段落收拢至此（口径不变，措辞精简） */}
                <span className="pm-help-anchor" tabIndex={0}>
                  <span className="pm-help-dot" aria-label="阳光采购平台发布配置说明" role="img">?</span>
                  <span className="pm-help-tip" role="tooltip">
                    字段已按项目与公告草稿预填，核对补全后保存。组织编码、组织名称、组织唯一标识、
                    父级组织为集团统一档案，不可修改；采购主体 ID 等档案字段如暂无，可联系
                    阳光采购服务团队获取后补填。保存后随公告发布自动推送，推送结果记录在公告档案中。
                  </span>
                </span>
              </div>
            </div>
          </div>
          <button type="button" onClick={onClose} className="neu-btn-xs"><X size={16} /></button>
        </div>

        {/* 内容 */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">

          {/* SCM0001 基础信息（字段英文名已按 2026-09-27 用户裁定移除——技术对照见「推送报文预览」）。
              变更/补遗公告（SCM0003）不带基础信息前缀——招标计划已由首发公告建立；此前这里照常渲染整张
              可编辑表单但保存后并不推送，2026-12-07 起只留一句说明 */}
          {(category === 'change_notice' || category === 'addendum') && (
            <div className="wb-note px-4 py-3 text-xs leading-relaxed text-[var(--muted-foreground)]">
              <span className="font-semibold text-[var(--foreground)]">招标基础信息不在本次推送范围内</span>
              ——已随本项目首发公告推送，变更公告不重复推送。
            </div>
          )}
          {category !== 'change_notice' && category !== 'addendum' && (
          <SectionCard icon={Building2} title="招标基础信息" tag="SCM0001">
            <div className="grid grid-cols-2 gap-3">
              <Field label="招标计划编码"><input className={inputCls} value={config.planCode} onChange={(e) => set('planCode', e.target.value)} /></Field>
              <Field label="招标计划名称"><input className={inputCls} value={config.planName} onChange={(e) => set('planName', e.target.value)} /></Field>
              <Field label="项目编码"><input className={inputCls} value={config.projectCode} onChange={(e) => set('projectCode', e.target.value)} /></Field>
              <Field label="项目名称"><input className={inputCls} value={config.projectName} onChange={(e) => set('projectName', e.target.value)} /></Field>
              <Field label="招标方式">
                <NeuSelect className="w-full" value={config.proctype} onChange={(e) => set('proctype', Number(e.target.value))}>
                  {PROCTYPE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </NeuSelect>
              </Field>
              <Field label="招标计划类型">
                <NeuSelect className="w-full" value={config.type} onChange={(e) => set('type', Number(e.target.value))}>
                  {PLAN_TYPE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </NeuSelect>
              </Field>
              <Field label="招标金额（万元）"><input type="number" step="0.0001" className={inputCls} value={config.tenderAmount ?? ''} onChange={(e) => set('tenderAmount', e.target.value === '' ? null : Number(e.target.value))} /></Field>
              <Field label="标包名称" hint="单标包填计划名称">
                <input className={inputCls} value={config.packageName} onChange={(e) => set('packageName', e.target.value)} />
              </Field>
              <Field label="组织编码" hint="不可修改"><input readOnly className={lockedInputCls} value={config.organizationCode} /></Field>
              <Field label="组织名称" hint="不可修改"><input readOnly className={lockedInputCls} value={config.organizationName} /></Field>
              <Field label="组织唯一标识" hint="不可修改"><input readOnly className={lockedInputCls} value={config.organizationUnique} /></Field>
              <Field label="父级组织" hint="唯一标识用/分割到根 · 不可修改">
                <input readOnly className={lockedInputCls} value={config.parentOrganization} />
              </Field>
              <Field label="招标经办人"><input className={inputCls} value={config.handUserName} onChange={(e) => set('handUserName', e.target.value)} /></Field>
              <Field label="招标组织名称"><input className={inputCls} value={config.handOrganizationName} onChange={(e) => set('handOrganizationName', e.target.value)} /></Field>
              <Field label="采购主体 ID" hint="SCM0010 查询"><input className={inputCls} value={config.procuringentity} onChange={(e) => set('procuringentity', e.target.value)} /></Field>
              <Field label="是否集中采购">
                <NeuSelect className="w-full" value={config.centralized} onChange={(e) => set('centralized', Number(e.target.value) as 0 | 1)}>
                  <option value={1}>1-是</option>
                  <option value={0}>0-否</option>
                </NeuSelect>
              </Field>
              <Field label="招标采购限额（万元）"><input type="number" step="0.0001" className={inputCls} value={config.standardQuota ?? ''} onChange={(e) => set('standardQuota', e.target.value === '' ? null : Number(e.target.value))} /></Field>
              <Field label="公开采购限额（万元）"><input type="number" step="0.0001" className={inputCls} value={config.publicQuota ?? ''} onChange={(e) => set('publicQuota', e.target.value === '' ? null : Number(e.target.value))} /></Field>
              <Field label="联系人"><input className={inputCls} value={config.contacts} onChange={(e) => set('contacts', e.target.value)} /></Field>
              <Field label="联系电话"><input className={inputCls} value={config.phone} onChange={(e) => set('phone', e.target.value)} /></Field>
              <Field label="邮箱"><input className={inputCls} value={config.email} onChange={(e) => set('email', e.target.value)} /></Field>
            </div>
            <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1 rounded-lg bg-[color-mix(in_oklch,var(--accent)_5%,transparent)] px-3 py-2 text-[11px] text-[var(--muted-foreground)]">
              <span>发布方式：<b className="text-[var(--foreground)]">{visibility === 'PUBLIC' ? '1-公开方式' : '2-邀请方式'}</b>（随公告范围）</span>
              <span>是否对外公开：<b className="text-[var(--foreground)]">{visibility === 'PUBLIC' ? '1-是' : '0-否'}</b></span>
              {/* 阶段落点：SCM0001.phase——本次推送后标段在平台上的状态 */}
              <span>推送后标段阶段：<b className="text-[var(--foreground)]">{PHASE_LABEL_BY_CATEGORY[category]}</b></span>
            </div>
          </SectionCard>
          )}

          {/* 按公告类型的接口区块 */}
          {category === 'procurement_document' && (
            <SectionCard icon={ClipboardCheck} title="招标公告信息" tag="SCM0002">
              <div className="grid grid-cols-2 gap-3">
                <Field label="公告发布时间"><DatetimeInput className={inputCls} value={config.publishTime} onChange={(v) => set('publishTime', v)} /></Field>
                <Field label="公告截止时间"><DatetimeInput className={inputCls} value={config.deadline} onChange={(v) => set('deadline', v)} /></Field>
                <Field label="发售期满足川国资委〔2025〕51号文">
                  <NeuSelect className="w-full" value={config.annrequire} onChange={(e) => set('annrequire', Number(e.target.value) as 0 | 1)}>
                    <option value={1}>1-是</option>
                    <option value={0}>0-否</option>
                  </NeuSelect>
                </Field>
                {config.annrequire === 0 && (
                  <Field label="不满足原因"><input className={inputCls} value={config.annreason} onChange={(e) => set('annreason', e.target.value)} placeholder="发售期不满足要求原因" /></Field>
                )}
              </div>
              <p className="mt-2 text-[10px] text-[var(--muted-foreground)]">公告正文在发布时由系统自动携带；附件地址、跳转链接为平台预留字段，暂不推送。</p>
            </SectionCard>
          )}

          {category === 'winning_bid' && (
            <SectionCard icon={Trophy} title="中标公示信息" tag="SCM0004">
              <div className="grid grid-cols-2 gap-3">
                <Field label="公示发布时间"><DatetimeInput className={inputCls} value={config.publishTime} onChange={(v) => set('publishTime', v)} /></Field>
                <Field label="发布人"><input className={inputCls} value={config.issueUserName} onChange={(e) => set('issueUserName', e.target.value)} /></Field>
                <Field label="公示期起"><DatetimeInput className={inputCls} value={config.startTime} onChange={(v) => set('startTime', v)} /></Field>
                <Field label="公示期止"><DatetimeInput className={inputCls} value={config.endTime} onChange={(v) => set('endTime', v)} /></Field>
                <Field label="公示期满足51号文">
                  <NeuSelect className="w-full" value={config.annrequire} onChange={(e) => set('annrequire', Number(e.target.value) as 0 | 1)}>
                    <option value={1}>1-是</option>
                    <option value={0}>0-否</option>
                  </NeuSelect>
                </Field>
                {config.annrequire === 0 && (
                  <Field label="不满足原因"><input className={inputCls} value={config.annreason} onChange={(e) => set('annreason', e.target.value)} /></Field>
                )}
              </div>
              {/* 候选人（公告草稿 bidder 行预填，可增删改） */}
              <div className="mt-3">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">中标候选单位（名次为 0 时门户不显示）</span>
                  <button type="button" className="neu-btn-xs" onClick={() => setConfig((prev) => prev ? { ...prev, candidates: [...prev.candidates, { packageName: prev.packageName, packageUnique: project.projectCode || project.id, supplierName: '', ranking: prev.candidates.length + 1, companyUnique: '', bidAmount: null }] } : prev)}>添加</button>
                </div>
                <div className="space-y-2">
                  {config.candidates.map((c, i) => (
                    <div key={i} className="flex items-center gap-2">
                      <input type="number" className={`${inputCls} w-16 shrink-0 text-center`} value={c.ranking} title="候选名次" onChange={(e) => setConfig((prev) => prev ? { ...prev, candidates: prev.candidates.map((x, j) => j === i ? { ...x, ranking: Number(e.target.value) } : x) } : prev)} />
                      <input className={`${inputCls} flex-1`} placeholder="公司名称" value={c.supplierName} onChange={(e) => setConfig((prev) => prev ? { ...prev, candidates: prev.candidates.map((x, j) => j === i ? { ...x, supplierName: e.target.value } : x) } : prev)} />
                      <input type="number" step="0.0001" className={`${inputCls} w-28 shrink-0`} placeholder="投标金额（万元）" value={c.bidAmount ?? ''} onChange={(e) => setConfig((prev) => prev ? { ...prev, candidates: prev.candidates.map((x, j) => j === i ? { ...x, bidAmount: e.target.value === '' ? null : Number(e.target.value) } : x) } : prev)} />
                      <input className={`${inputCls} w-36 shrink-0`} placeholder="供应商唯一标识" value={c.companyUnique} onChange={(e) => setConfig((prev) => prev ? { ...prev, candidates: prev.candidates.map((x, j) => j === i ? { ...x, companyUnique: e.target.value } : x) } : prev)} />
                      <button type="button" className="neu-btn-xs is-danger shrink-0" onClick={() => setConfig((prev) => prev ? { ...prev, candidates: prev.candidates.filter((_, j) => j !== i) } : prev)}><X size={13} /></button>
                    </div>
                  ))}
                  {config.candidates.length === 0 && <p className="py-2 text-center text-[11px] text-[var(--muted-foreground)]">公告草稿中暂无投标人，可点击「添加」手动录入候选单位</p>}
                </div>
              </div>
              <Field label="公示内容" hint="必填，限 100 字">
                <textarea maxLength={100} className={`${inputCls} mt-1 min-h-[72px]`} value={config.content} onChange={(e) => set('content', e.target.value)} placeholder="请填写公示内容摘要（限 100 字）" />
              </Field>
              {/* 变更集合（文档必传）：首发无变更传空集合；中标候选人变更时按轮次带上变更后的候选名单 */}
              <div className="mt-3 rounded-lg bg-[color-mix(in_oklch,var(--accent)_5%,transparent)] px-3 py-2">
                <label className="flex cursor-pointer items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    className="neu-checkbox shrink-0"
                    checked={config.publicityChangeRound != null}
                    onChange={(e) => set('publicityChangeRound', e.target.checked ? 1 : null)}
                  />
                  本次发布为中标候选人变更
                </label>
                {config.publicityChangeRound != null && (
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    <span className="text-xs text-[var(--muted-foreground)]">变更轮次</span>
                    <input
                      type="number"
                      min={1}
                      step={1}
                      aria-label="变更轮次"
                      className={`${inputCls} !w-28`}
                      value={config.publicityChangeRound}
                      onChange={(e) => set('publicityChangeRound', e.target.value === '' ? 0 : Number(e.target.value))}
                    />
                    <span className="text-[11px] leading-relaxed text-[var(--muted-foreground)]">
                      按上方候选单位名单推送变更后的名单；名次填 0 的候选人门户不显示。
                    </span>
                  </div>
                )}
              </div>
            </SectionCard>
          )}

          {category === 'failed_bid' && (
            /* 标题用系统自己的叫法「流标公告」（平台接口名叫「终止招标信息」——曾因此被读成两类公告） */
            <SectionCard icon={Ban} title="流标公告信息" tag="SCM0006">
              <div className="grid grid-cols-2 gap-3">
                <Field label="公示发布时间"><DatetimeInput className={inputCls} value={config.publishTime} onChange={(v) => set('publishTime', v)} /></Field>
                <Field label="发布人"><input className={inputCls} value={config.issueUserName} onChange={(e) => set('issueUserName', e.target.value)} /></Field>
                <Field label="公示期起"><DatetimeInput className={inputCls} value={config.startTime} onChange={(v) => set('startTime', v)} /></Field>
                <Field label="公示期止"><DatetimeInput className={inputCls} value={config.endTime} onChange={(v) => set('endTime', v)} /></Field>
              </div>
              <p className="mb-2 text-[10px] text-[var(--muted-foreground)]">按平台的「终止招标信息」接口推送，推送后标段阶段为「流标」。</p>
              <Field label="公示内容" hint="限 2000 字">
                <textarea maxLength={2000} className={`${inputCls} mt-1 min-h-[72px]`} value={config.content} onChange={(e) => set('content', e.target.value)} placeholder="留空则取公告正文前 2000 字" />
              </Field>
            </SectionCard>
          )}

          {(category === 'change_notice' || category === 'addendum') && (
            <SectionCard icon={FileText} title="变更公告信息" tag="SCM0003">
              {/* 2026-12-07 用户裁定：本段直接关联公告内容，不允许在此编辑（锁定态同组织四字段）——
                  发布时间=公告公示起、轮次/内容=变更登记注入的草稿值，推送时随公告快照直取 */}
              <div className="grid grid-cols-2 gap-3">
                <Field label="公告发布时间">
                  <input className={lockedInputCls} value={config.publishTime ? config.publishTime.replace('T', ' ') : ''} readOnly />
                </Field>
                <Field label="变更轮次" hint="随变更/补遗登记自动携带">
                  <input className={lockedInputCls} value={`第 ${parseInt((draft as Record<string, string>).changeRound || '1', 10) || 1} 轮`} readOnly />
                </Field>
              </div>
              <Field label={category === 'change_notice' ? '变更内容' : '补遗内容'}>
                <textarea className={`${lockedInputCls} mt-1 min-h-[96px] resize-none`} value={config.content} readOnly />
              </Field>
            </SectionCard>
          )}

          {/* 必传要素自检：接入真实推送前需补全（当前仅存档不外发） */}
          <div
            className={`rounded-[12px] px-4 py-2.5 text-xs font-semibold leading-5 ${
              missingFields.length
                ? 'bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] text-[var(--warning)]'
                : 'bg-[color-mix(in_oklch,var(--success)_10%,transparent)] text-[var(--success)]'
            }`}
          >
            {missingFields.length
              ? `要素待补全 ${missingFields.length} 项（接口必传字段，发布前需补全）：${missingFields.join('、')}`
              : '接口必传要素已齐全 ✓'}
          </div>

          {/* 报文预览 */}
          <details className="rounded-[14px] bg-[oklch(1_0_0_/_0.4)] px-4 py-3">
            <summary className="cursor-pointer text-xs font-bold text-[var(--foreground)]">推送报文预览（按接口文档字段组织）</summary>
            <pre className="mt-2 max-h-[240px] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[oklch(0.97_0.005_258)] p-3 text-[10px] leading-4 text-[var(--foreground)]">{payloadPreview}</pre>
          </details>
        </div>

        {/* 底栏 */}
        <div className="flex shrink-0 items-center justify-end gap-3 px-6 py-3.5" style={{ borderTop: '1px solid oklch(0.6 0.04 258 / 0.14)' }}>
          <button type="button" onClick={onClose} className="neu-btn-soft">取消</button>
          <button
            type="button"
            onClick={() => { onSave(config); onClose(); }}
            className="neu-btn-primary !h-[38px]"
          >
            <CloudUpload size={14} /> 保存配置
          </button>
        </div>
      </div>
    </div>
  );
}
