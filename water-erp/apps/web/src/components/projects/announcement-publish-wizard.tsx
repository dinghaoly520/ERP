'use client';

import { useEffect, useMemo, useState, useCallback, useRef } from 'react';
import { toast } from 'sonner';
import {
  Megaphone, X, Send, Upload, Loader2, ChevronLeft, ChevronRight, CheckCircle2, CloudUpload, Eye, FileText, PhoneCall, ChevronDown,
} from 'lucide-react';
import { BID_DEADLINE_BEFORE_OPENING_MS, formatDurationCn, tenderDocumentLabel } from '@water-erp/shared';
import {
  createAnnouncement,
  previewBidNoticeChecklist,
  addAttachment,
  uploadFile,
  parseAnnouncementFields,
  buildAnnouncement,
  checkAnnouncementDuplicate,
  type AnnouncementStatus,
  type AnnouncementType,
} from '@/lib/api/announcement';
import { ATTACHMENT_ACCEPT, ATTACHMENT_HINT, validateAttachmentFile } from '@/lib/upload-rules';
import { formatYuanExact } from '@/lib/format';
import { normalizeAnnouncementContentHtml } from '@/lib/announcement-prose';
import { UploadProgressRow } from '../upload/upload-progress-row';
import { uploadProjectStageAttachment, getPmBidProject, pmiBudgetDisplay, type UploadStageAttachmentResult } from '@/lib/api/project-management';
import { getBidProjectDetail } from '@/lib/api/bid';
import { generateFieldContent } from '@/lib/api/tender-sample';
import { getSupplierList } from '@/lib/api/supplier';
import { getObjectionContact } from '@/lib/api/system-config';
import { fetchCurrentUser } from '@/lib/api/auth';
import { AnnouncementDialog } from '@/components/tender-write/announcement-dialog';
import {
  SunshinePlatformDialog,
  SUNSHINE_CATEGORY_INTERFACE,
  validateSunshineConfig,
  type SunshinePublishConfig,
} from '@/components/projects/sunshine-platform-dialog';
import { confirmDialog } from '@/components/catalog/confirm-dialog';
import { pendingScheduledDuplicateLines } from '@/lib/notice/schedule';
import { mapProcurementMethodToTenderType } from '@/lib/tender-write/procurement-method-map';
import { buildPrefillFromProject, mergeIfUntouched } from '@/lib/tender-write/prefill-from-project';
import {
  getAnnouncementFields,
  createEmptyAnnouncementDraft,
  applyAutoFill,
  getAvailableAnnouncementCategories,
  getAnnouncementLabel,
  numberToChineseAmount,
} from '@/lib/tender-write/announcement-templates';
import { TENDER_DOCUMENT_TYPES } from '@/lib/tender-write/templates';
import type {
  AnnouncementCategory,
  AnnouncementDraft,
} from '@/lib/types/announcement';
import type {
  ReadyTenderDocumentType,
  ReadyTenderDraft,
  TenderDocumentType,
  TenderDocumentTypeMeta,
} from '@/lib/types/tender-write';
import type {
  ProjectManagementItem,
  ProjectManagementAttachment,
} from '@/lib/types/project-management';
import { FilePreviewPane } from './file-preview-pane';
import { openingTimeFromSources, toDatetimeLocalValue as toDatetimeLocal, toDateInputValue as toDateInput } from '@/lib/tender-write/opening-time';
import { tenderDraftStorageKey } from '@/lib/tender-write/storage';
import { restoreSyncedDraft, createDraftPusher } from '@/lib/api/drafts';
import { userFacingMessage } from '@water-erp/client';

/** 各采购方式「采购文件编写草稿」中承载开标时间的字段键（localStorage tender-write 草稿段）
 *  INQUIRY_PURCHASE 2026-10-29 模板 v2 起与竞价对齐为 responseSubmissionTime（此处曾漏改，
 *  草稿开标时间回读恒空——2026-11-20 随公开招标接入复查修正，与 tender-write-modal 同口径） */
const TENDER_OPENING_KEY: Record<TenderDocumentType, string> = {
  COMPETITIVE_NEGOTIATION: 'responseDeadline',
  SINGLE_SOURCE: 'submissionAndNegotiationTime',
  INQUIRY_PURCHASE: 'responseSubmissionTime',
  INTERNAL_BIDDING: 'responseSubmissionTime',
  INVITED_BIDDING: 'responseSubmissionTime',
  PUBLIC_BIDDING: 'responseSubmissionTime',
};

/** 读取采购文件编写草稿里的开标时间原文（草稿不存在/损坏返回 ''）——按当前轮取键 */
function readTenderDraftOpening(projectId: string, tt: TenderDocumentType, round: number): string {
  try {
    const raw = localStorage.getItem(tenderDraftStorageKey(projectId, round));
    const v = raw ? (JSON.parse(raw)?.[tt] as Record<string, string> | undefined)?.[TENDER_OPENING_KEY[tt]] : '';
    return (v ?? '').trim();
  } catch { return ''; }
}

/** 开标时间稳健获取（2026-10-28；2026-11-09 权威序调整后仅作兜底链）：来源链 =
 *  采购文件编写草稿 → 项目基本信息，只补空、归一为 datetime-local（中文原文/仅日期都会被
 *  datetime-local 输入框静默丢弃，见 lib/tender-write/opening-time）。仅在基本信息无值时被
 *  syncOpeningTimeFromPmi 走到——有值时基本信息优先（唯一权威裁定）。直接采购落到
 *  procurementTime（采购时间语义字段），其余采购方式落到 bidOpeningTime。 */
function fillOpeningTime(fd: Record<string, string>, project: ProjectManagementItem, tt: TenderDocumentType): void {
  const draftOpening = readTenderDraftOpening(project.id, tt, project.currentRound ?? 1);
  if (tt === 'SINGLE_SOURCE') {
    fd.procurementTime = openingTimeFromSources(fd.procurementTime, project.bidOpeningTime, draftOpening);
  } else {
    const v = openingTimeFromSources(fd.bidOpeningTime, project.bidOpeningTime, draftOpening);
    if (v) {
      fd.bidOpeningTime = v;
      if (!fd.bidOpeningTimeType?.trim()) fd.bidOpeningTimeType = 'datetime';
    }
  }
}

/** 开标时间跟随项目基本信息（2026-11-09 用户裁定）：基本信息「采购文件」的开标时间为唯一权威——
 *  有值即优先于向导缓存值/采购文件编写草稿；权威值随向导缓存记录在 openingTimeSource，重开向导时
 *  基本信息已变（≠记录源，含旧缓存无记录源）→ 重新识别覆盖已加载值，未变 → 保留现值（含用户手改）。
 *  基本信息为空时无权威，回落 fillOpeningTime 只补空链（此时源记 ''，将来基本信息补值即接管）。
 *  返回 { source, applied } 供调用方落缓存。 */
function syncOpeningTimeFromPmi(
  fd: Record<string, string>,
  project: ProjectManagementItem,
  tt: TenderDocumentType,
  cachedSource?: string,
): { source: string; applied: boolean } {
  const pmiOpening = toDatetimeLocal(project.bidOpeningTime ?? '');
  if (pmiOpening && toDatetimeLocal(cachedSource ?? '') !== pmiOpening) {
    if (tt === 'SINGLE_SOURCE') {
      fd.procurementTime = pmiOpening;
      // 直接采购的补遗/变更公告同样要开标时间节（2026-12-08）——语义字段 procurementTime
      // 之外同步写 bidOpeningTime（该方式的采购文件表单不含此键，多余赋值无副作用）
      fd.bidOpeningTime = pmiOpening;
      if (!fd.bidOpeningTimeType?.trim()) fd.bidOpeningTimeType = 'datetime';
    } else {
      fd.bidOpeningTime = pmiOpening;
      if (!fd.bidOpeningTimeType?.trim()) fd.bidOpeningTimeType = 'datetime';
    }
    return { source: pmiOpening, applied: true };
  }
  fillOpeningTime(fd, project, tt);
  return { source: pmiOpening, applied: false };
}

/** docx 解析字段的日期类归一（2026-10-29）：.docx 解析出的开标/采购时间是中文原文
 *  （"2026年11月15日14:00"），直接并入草稿会覆盖 datetime-local 字段刚预填好的 ISO 值——
 *  原文被浏览器静默丢弃，表现为「初始生成总是引不进开标时间」（fillOpeningTime 先生效、
 *  异步解析合并后到覆盖，2026-10-29 实录）。归一成功才写入；失败跳过该键不覆盖已有值。 */
function normalizeParsedDateFields<T extends Record<string, any>>(parsed: T, tt: TenderDocumentType, category: AnnouncementCategory | null): T {
  if (!category) return parsed;
  const out: Record<string, any> = { ...parsed };
  for (const f of getAnnouncementFields(tt, category)) {
    const keys = [f.key, ...(f.type === 'datetime-range' && f.rangeEndKey ? [f.rangeEndKey] : [])];
    for (const k of keys) {
      const raw = out[k];
      if (typeof raw !== 'string' || !raw.trim()) continue;
      if (f.type === 'date') {
        const norm = toDateInput(raw);
        if (norm) out[k] = norm; else delete out[k];
      } else if (f.type === 'datetime-local' || f.type === 'datetime-range') {
        const norm = toDatetimeLocal(raw);
        if (norm) out[k] = norm; else delete out[k];
      }
    }
  }
  return out as T;
}

type Props = {
  isOpen: boolean;
  onClose: () => void;
  project: ProjectManagementItem | null;
  /** 发布成功回调（带公告 id——变更/补遗公告回填 ProjectChangeRecord 用；
   *  finalBidOpeningTime=公告最终稿的开标时间（2026-12-08：经办可能在公告编写里改过，
   *  发布优先模式的补登记以它为准，保开标时间多位一体） */
  onPublished: (result: { id: string; scheduledAt?: string; finalBidOpeningTime?: string }) => void;
  /** 公告文件上传至 PUBLIC_ANNOUNCEMENT 阶段成功后回调，供父面板即时刷新（无需手动刷新页面） */
  onStageAttachmentUploaded?: (result: UploadStageAttachmentResult) => void;
  /** 锁定的公告分类；默认 procurement_document（采购文件公告）。定标阶段复用时传 winning_bid / failed_bid */
  initialCategory?: AnnouncementCategory;
  /** 变更/补遗公告域注入（2026-11-11 变更体系）：变更弹窗带入轮次/理由/内容；提供时忽略本地缓存（数据须最新） */
  initialDraftPatch?: Record<string, string>;
};

const inputCls =
  'w-full px-3 py-2 border border-[var(--border)] bg-[var(--background)] rounded-lg text-sm placeholder-[var(--muted-foreground)]/60 focus:outline-none focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/10';

/** 投标截止 = 开标前间隔，日期运算直接用共享常量毫秒值 BID_DEADLINE_BEFORE_OPENING_MS（@water-erp/shared），勿再写魔法值 24h。
 *  常量为 10 分钟：运算按毫秒保持精确（原按小时换算会出现 0.1667 之类小数），展示走 DEADLINE_GAP_LABEL。 */
/** 间隔展示标签：小于 1 小时显示分钟、不小于 1 小时显示小时 */
const DEADLINE_GAP_LABEL = formatDurationCn(BID_DEADLINE_BEFORE_OPENING_MS);

/** 无缓存时整屏等采购文件解析的上限（2026-11-25）：解析转后台后最长可等 20 分钟，向导不能转圈
 *  那么久——两分钟，与改造前代理档同量级；到点就放开向导（当初 504 后也是这样），这次不带解析字段 */
const PARSE_MAX_WAIT_MS = 120_000;

/**
 * 把公告 draft + 项目数据映射成「信息发布」渲染器与后端 createFromAnnouncement
 * 共同约定的 canonical 键（projectCode/method/budget/scope/qualification/deadline/openTime/contact）。
 * 只写有值的键 —— 渲染器按 truthy 过滤，缺值的字段自动不显示对应芯片。
 */
function buildCanonicalMeta(
  project: ProjectManagementItem | null,
  draft: AnnouncementDraft | null,
  isSingleSource = false,
): Record<string, unknown> {
  const d = (draft ?? {}) as Record<string, string>;
  const out: Record<string, unknown> = {};
  const put = (key: string, value: unknown) => {
    const v = typeof value === 'string' ? value.trim() : value;
    if (v !== undefined && v !== null && v !== '') out[key] = v;
  };
  const contact = [d.contactName || project?.requesterName || '', d.contactPhone || '']
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' ');
  put('projectCode', project?.projectCode);
  put('method', project?.procurementMethod);
  put('budget', d.maxPriceNumeric || pmiBudgetDisplay(project) || undefined);
  put('scope', d.projectOverview);
  // 直接采购（单一来源）无投标竞争，不发布「投标人资格要求」——供应商信息已在公告正文「拟定供应商信息」体现，
  // 把供应商名称写成资格要求不合理。
  // qualification 取公告正文「报名方式及条件」（registrationMethod）——2026-11-12 用户裁定 A：
  // 芯片以公告自己发布的内容为单一事实源；此前取采购文件·特定资格要求曾致正文与芯片各说各话。
  if (!isSingleSource) {
    put('qualification', d.registrationMethod);
  }

  // 采购文件下载时间公共解析（两采购方式分支共用）：
  // downloadPeriod = 区间文本（门户芯片展示）；downloadDeadline = 止点
  // （后端 B-009 校验 parseFlexibleDate 取单点，勿把区间写进此键——2026-10-12 拆分）
  const putDownloadPeriod = (startIso?: string, endIso?: string) => {
    if (startIso && endIso) {
      put('downloadPeriod', `${toChineseDateTime(startIso)} 至 ${toChineseDateTime(endIso)}`);
      put('downloadDeadline', toChineseDateTime(endIso));
    } else if (endIso) {
      put('downloadDeadline', toChineseDateTime(endIso));
    }
  };
  // 「采购文件获取时间」PMI 兜底已删（2026-11-20 用户裁定字段退役）——下载窗口唯一来源
  // = 公示期限起止（「发布时+N 天」快捷件填写；供应商在公示期间下载采购文件）

  if (isSingleSource) {
    // ── A3（GB/T 43711 7.2.2.3）：直接采购理由（论证意见）入 canonical meta，随公告同步 BidProject.directSourcingReason ──
    put('directSourcingReason', d.argumentOpinion);
    // ── 直接采购时间逻辑 ──
    // 开标时间 = 采购时间；投标截止 = 采购时间前 BID_DEADLINE_BEFORE_OPENING_MS 毫秒（10 分钟，源自共享常量）；采购文件下载时间 = 公示时间（公示期限起止）
    // 采购时间：优先 draft 字段，兜底项目 bidOpeningTime（中文格式需转 datetime-local）
    let procurementTime = d.procurementTime || d.bidOpeningTime || '';
    if (!procurementTime && project?.bidOpeningTime) {
      procurementTime = toDatetimeLocalValue(project.bidOpeningTime);
    }
    put('openTime', procurementTime);
    put('deadline', subtractMs(procurementTime, BID_DEADLINE_BEFORE_OPENING_MS));
    // 采购文件下载时间 = 公示起止区间（获取窗口即公示期间）
    if (d.announcementStart && d.announcementEnd) {
      putDownloadPeriod(d.announcementStart, d.announcementEnd);
    } else if (d.announcementEnd || d.announcementStart) {
      putDownloadPeriod(undefined, d.announcementEnd || d.announcementStart);
    }
  } else {
    // ── 其他采购方式：开标时间 = 开标/采购时间；投标截止 = 开标前 10 分钟（BID_DEADLINE_BEFORE_OPENING_MS，
    // 与关键时间卡同口径），推导失败回退公示止；下载时间 = 公示起止区间。
    // 开标来源序：draft → 项目 → 采购时间（procurementTime 存过期推导值——2026-10-12 实录：先于
    // bidOpeningTime 被取用，截止被算成开标−48h/回退公示止）──
    const openingRaw = d.bidOpeningTime || project?.bidOpeningTime || d.procurementTime || '';
    const openingIso = toDatetimeLocalValue(openingRaw);
    put('openTime', openingIso || d.bidOpeningTime || d.procurementTime);
    put('deadline', openingIso
      ? msBeforeOpenTime(openingIso, BID_DEADLINE_BEFORE_OPENING_MS)
      : d.announcementEnd);
    if (d.announcementStart && d.announcementEnd) {
      putDownloadPeriod(d.announcementStart, d.announcementEnd);
    } else if (d.announcementEnd || d.announcementStart) {
      putDownloadPeriod(undefined, d.announcementEnd || d.announcementStart);
    }
  }
  put('contact', contact);
  return out;
}

/** 公告全文 → 正文 HTML：escape + 空行分段 + 段内换行 <br/> + 落款右对齐。
 *  发布入库与 Step3 门户效果预览共用同一变换——预览即所得，勿在调用侧另写副本。 */
function buildAnnouncementContentHtml(textContent: string, title: string): string {
  const esc = (s: string) =>
    s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
  const paragraphs = textContent.trim()
    ? textContent.split(/\n\s*\n/).map((p) => p.replace(/\s+$/, ''))
    : [];
  // 落款右对齐（2026-09-11）：正文落款块 = 采购人名称 + 落款日期两段。docx 靠前导空格
  // 模拟右对齐，HTML 会折叠空格 → 识别最后一个「纯日期」段，其与前一采购人段统一右对齐
  let sigDateIdx = -1;
  for (let i = paragraphs.length - 1; i >= 0; i--) {
    if (/^\s*\d{4}年\d{1,2}月\d{1,2}日\s*$/.test(paragraphs[i])) { sigDateIdx = i; break; }
  }
  return paragraphs.length
    ? paragraphs
        .map((p, i) => {
          const isSignature = i === sigDateIdx || i === sigDateIdx - 1;
          const inner = esc(p.replace(/^\s+/, '').replace(/\n/g, '<br/>'));
          return isSignature
            ? `<p style="text-align:right">${inner}</p>`
            : `<p>${inner}</p>`;
        })
        .join('')
    : `<p>${esc(title)}</p>`;
}

/** 正文 HTML 取值（2026-10-19 表格丢失根治）：后端 contentHtml（mammoth convertToHtml，
 *  表格保结构）优先；旧后端/提取失败为空时回退纯文本分段（buildAnnouncementContentHtml，
 *  表格会退化为逐格竖排）。预览与发布共用同一取值——预览即所得。 */
function resolveAnnouncementContentHtml(
  built: { textContent: string; contentHtml?: string },
  title: string,
): string {
  return built.contentHtml?.trim()
    ? built.contentHtml
    : buildAnnouncementContentHtml(built.textContent, title);
}

/* ── Step3「门户发布效果」预览：复刻信息门户公告详情页（public-portal lib/announcements
      + announcements/[id]/page）的展示映射与版式——口径照抄勿自创；门户侧改字段两处同步。── */
const PORTAL_TYPE_TAG: Record<string, { tag: string; color: string }> = {
  BID_NOTICE: { tag: '采购公告', color: '#064ea2' },
  WIN_BID_NOTICE: { tag: '中标公告', color: '#18a56c' },
  PRE_WIN_NOTICE: { tag: '中标公告', color: '#18a56c' },
  FAILED_BID_NOTICE: { tag: '流标公告', color: '#e08a00' },
  CHANGE_NOTICE: { tag: '变更公告', color: '#b45309' },
  ADDENDUM: { tag: '补遗公告', color: '#0e7490' },
};
type PortalMetaField = { key: string; label: string; area?: boolean; date?: boolean };
const PORTAL_META_FIELDS: Record<string, PortalMetaField[]> = {
  BID_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'method', label: '招标方式' }, { key: 'budget', label: '预算金额' },
    { key: 'downloadDeadline', label: '采购文件下载时间' },
    { key: 'deadline', label: '报名/投标截止', date: true }, { key: 'openTime', label: '开标时间', date: true }, { key: 'contact', label: '联系方式' },
    // 采购内容/范围、投标人资格要求不在顶部平铺（正文「项目概况」「报名方式及条件」已载同文，2026-11-23 用户裁定；
    // meta 仍照常落 budget/scope/qualification 键——仅预览与各门户顶部不展示）
  ],
  WIN_BID_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'winner', label: '成交供应商' }, { key: 'amount', label: '成交金额' },
    { key: 'period', label: '工期/交货期' }, { key: 'quality', label: '质量标准' }, { key: 'experts', label: '评审专家' },
    { key: 'publicityPeriod', label: '公示期' },
    // 「异议渠道」行已删（2026-12-04）：与三门户 WIN_BID_NOTICE 关键信息表对齐——该表无此行
  ],
  // 2026-11-06：流标公告公示期限起止选择落地，门户预览同步公示期芯片
  FAILED_BID_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'publicityPeriod', label: '公示期' },
  ],
  CHANGE_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'changeRound', label: '变更轮次' },
    { key: 'sourceAnnouncement', label: '原采购公告' },
    { key: 'changeReason', label: '变更理由', area: true },
  ],
  ADDENDUM: [
    { key: 'projectCode', label: '项目编号' }, { key: 'changeRound', label: '补遗轮次' },
    { key: 'sourceAnnouncement', label: '原采购公告' },
    // 开标时间（2026-12-08 用户裁定：补遗公告无论是否调整都必须展示开标时间——
    // 未调整=当前生效值（向导自 PMI 预填），调整=补丁新值；递交截止同源推导）
    { key: 'openTime', label: '开标时间', date: true },
    { key: 'deadline', label: '递交截止', date: true },
    { key: 'changeReason', label: '补遗事由', area: true },
  ],
};
/** 元数据值格式化（门户同款：日期 locale 化、预算/金额原始数字精确显示——不四舍五入，2026-11-23 用户裁定） */
function portalFormatMetaValue(field: PortalMetaField, raw: unknown): string {
  if (raw == null || raw === '') return '';
  if (field.date) {
    const d = new Date(String(raw));
    if (Number.isNaN(d.getTime())) return '待定';
    return d.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }
  if ((field.key === 'budget' || field.key === 'amount') && raw) {
    return formatYuanExact(raw);
  }
  return String(raw);
}
/** 正文排版（门户 .announcement-detail-content 摘录；以 .portal-announce-preview 作用域注入） */
const PORTAL_PREVIEW_CONTENT_CSS = `
/* 2026-11-23 用户裁定：预览全域数字 Times New Roman（Times 置前——中文回落，与两门户详情页同款） */
.portal-announce-preview { font-family: "Times New Roman", "Microsoft YaHei", "PingFang SC", Arial, sans-serif; }
.portal-announce-preview h2 { margin: 0 0 18px; font-size: 24px; font-weight: 900; color: #18243a; line-height: 1.45; }
.portal-announce-preview h3 { margin: 28px 0 12px; padding-left: 12px; border-left: 4px solid #064ea2; font-size: 17px; font-weight: 800; color: #123a6e; line-height: 1.5; }
.portal-announce-preview h4 { margin: 18px 0 8px; font-size: 15px; font-weight: 800; color: #26364e; }
.portal-announce-preview p { margin: 0 0 14px; font-size: 15px; line-height: 2; color: #26364e; text-align: left; }
/* 公文排版（2026-11-23 用户裁定，与 :3002/:3004 详情页同款）：标题居中、「一、」节标题加粗
   +缩进 2 字符、正文首行缩进 2 字符、数字/西文 Times New Roman（Times 置前——CJK 回落中文字体） */
.portal-announce-preview .announcement-detail-content { font-family: "Times New Roman", "Microsoft YaHei", "PingFang SC", Arial, sans-serif; }
.portal-announce-preview .announcement-detail-content p { text-indent: 2em; }
.portal-announce-preview .announcement-detail-content .ann-prose-title { text-indent: 0; text-align: center; font-weight: 700; font-size: 17px; line-height: 1.6; color: #18243a; }
.portal-announce-preview .announcement-detail-content .ann-prose-h { font-weight: 700; }
.portal-announce-preview ul, .portal-announce-preview ol { margin: 0 0 16px 1.2em; line-height: 2; color: #26364e; }
.portal-announce-preview table { width: 100%; border-collapse: collapse; margin: 4px 0 18px; }
.portal-announce-preview td, .portal-announce-preview th { border: 1px solid #dbe4ef; padding: 8px 12px; font-size: 14px; line-height: 1.7; color: #26364e; }
.portal-announce-preview th { background: rgba(240, 245, 255, 0.55); font-weight: 700; text-align: center; }
.portal-announce-preview td p { margin: 0; line-height: 1.7; text-align: inherit; }
`;

/* ── 正文展示归一 + 公文排版结构化：2026-11-23 起走 @/lib/announcement-prose（与两门户
      详情页同款——粘连标题拆分居中/「一、」节标题加粗缩进/正文首行缩进/数字 Times），
      监督块兜底归一并入 lib。预览即所得：预览变换与发布入库内容一致。 ── */

/** 今天 + n 天后的截止时刻（YYYY-MM-DDTHH:MM），时分默认 23:59
 *  （datetime-local 时分上限为 23:59，无法表示 24:00，以 23:59 表示当天截止） */
function deadlineAfterDays(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() + n);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}T23:59`;
}

/** datetime-local 字符串（YYYY-MM-DDTHH:MM）减去指定毫秒，返回同格式；解析失败返回空串（参数为毫秒） */
function subtractMs(datetimeLocal: string, ms: number): string {
  const d = new Date(datetimeLocal);
  if (Number.isNaN(d.getTime())) return '';
  d.setTime(d.getTime() - ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day}T${h}:${min}`;
}

/** datetime-local 字符串（YYYY-MM-DDTHH:MM 或 YYYY-MM-DD）格式化为中文「YYYY年M月D日 HH:MM」；解析失败原样返回 */
function toChineseDateTime(datetimeLocal: string): string {
  if (!datetimeLocal) return '';
  const m = datetimeLocal.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/);
  if (!m) return datetimeLocal;
  const date = `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日`;
  return m[4] ? `${date} ${m[4]}:${m[5]}` : date;
}

/** 从 datetime-local 字符串格式化为中文显示（YYYY-MM-DDTHH:MM → "YYYY年M月D日 HH:MM"） */
function formatDateTimeDisplay(iso: string): string {
  if (!iso) return '—';
  const m = iso.match(/(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (m) return `${m[1]}年${parseInt(m[2])}月${parseInt(m[3])}日 ${m[4]}:${m[5]}`;
  const d = iso.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (d) return `${d[1]}年${parseInt(d[2])}月${parseInt(d[3])}日`;
  return iso;
}

/** 计算开标时间前指定毫秒的 datetime-local 值（毫秒数传共享常量 BID_DEADLINE_BEFORE_OPENING_MS=10 分钟） */
function msBeforeOpenTime(openTimeIso: string, ms: number): string {
  if (!openTimeIso) return '';
  const dt = new Date(openTimeIso);
  if (isNaN(dt.getTime())) return '';
  dt.setTime(dt.getTime() - ms);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  const h = String(dt.getHours()).padStart(2, '0');
  const min = String(dt.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d}T${h}:${min}`;
}

/** 中文日期 "2026年8月1日" → YYYY-MM-DD；已是数字格式则直接返回 */
function toDateInputValue(text: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const m = text.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (m) {
    const y = m[1];
    const mo = m[2].padStart(2, '0');
    const d = m[3].padStart(2, '0');
    return `${y}-${mo}-${d}`;
  }
  return text;
}

/** 公示期限芯片文案（2026-11-06 起止选择）：「N天（YYYY-MM-DD 至 YYYY-MM-DD）」取所选区间；
 *  起止任一缺失兜底发布基准（定时=定时时刻）+3 天 */
function publicityPeriodText(startIso?: string, endIso?: string, base?: Date): string {
  const s = startIso?.trim();
  const e = endIso?.trim();
  const pad = (n: number) => String(n).padStart(2, '0');
  const fmtDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  if (s && e) {
    const days = Math.max(1, Math.round((new Date(e).getTime() - new Date(s).getTime()) / 86400000));
    return `${days}天（${fmtDate(new Date(s))} 至 ${fmtDate(new Date(e))}）`;
  }
  const b = base ?? new Date();
  const end = new Date(b.getTime() + 3 * 86400000);
  return `3天（${fmtDate(b)} 至 ${fmtDate(end)}）`;
}

/** 「发布时」模式换算（2026-11-13 二轮裁定：落点=真正点击发布的时刻，而非点按钮时刻）：
 *  按钮点击时起填的当前时刻只是演示值——预览/确认发布时以基准时刻（发布=点击确认瞬间；
 *  定时发布=定时时刻）重算起止，止保持演示值的天数差平移；发布后回填真实值。
 *  非该模式（标记非 '1' 或演示起止不完整）返回 null。 */
function resolvePublishAtStartSpan(
  fd: Record<string, string>,
  baseIso?: string,
): { start: string; end: string } | null {
  if (fd.announcementStartAtPublish !== '1') return null;
  const s = new Date(fd.announcementStart).getTime();
  const e = new Date(fd.announcementEnd).getTime();
  if (Number.isNaN(s) || Number.isNaN(e)) return null;
  const base = baseIso ? new Date(baseIso).getTime() : Date.now();
  const pad = (n: number) => String(n).padStart(2, '0');
  const fmt = (t: number) => {
    const d = new Date(t);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  return { start: fmt(base), end: fmt(base + (e - s)) };
}

/** 中文日期时间 "2026年3月26日15:00" / "2026年10月20日14时00分00秒" → YYYY-MM-DDTHH:MM（datetime-local 格式） */
function toDatetimeLocalValue(text: string): string {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text)) return text;
  // 匹配 "2026年03月26日15:00"、"2026年3月26日 15:00" 或公告模板长格式 "2026年10月20日14时00分（00秒）"
  const m = text.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{1,2})\s*[:时]\s*(\d{2})\s*分?/);
  if (m) {
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}T${m[4].padStart(2, '0')}:${m[5]}`;
  }
  // fallback: date-only 补 T00:00（2026-10-29 对齐共享 util——半截日期值 datetime-local 会静默丢弃）
  const d = toDateInputValue(text);
  return d ? `${d}T00:00` : '';
}

/** sessionStorage key per project */
/** 缓存键按「项目 + 公告分类」隔离——同一项目先发采购公告再做中标公告时，
 *  两类草稿互不串扰（此前仅按 projectId 存取，定标阶段打开中标公告会错误恢复出采购公告模板）。 */
function wizardStorageKey(projectId: string, category: string): string { return `ann-wizard-${projectId}:${category}`; }
/** 服务端草稿键（账号维度，跨设备）：与本机缓存键同「项目+分类」粒度 */
function wizardDraftKey(projectId: string, category: string): string { return `announce-wizard:${projectId}:${category}`; }
/** 服务端推送防抖器（键→pusher）：向导本机落盘后合并推送，卸载冲刷由组件 effect 负责 */
const wizardDraftPushers = new Map<string, ReturnType<typeof createDraftPusher>>();
function loadWizardState(projectId: string, category: string): Record<string, any> | null {
  try { const r = localStorage.getItem(wizardStorageKey(projectId, category)); return r ? JSON.parse(r) : null; } catch { return null; }
}
function saveWizardState(projectId: string, category: string, state: Record<string, any>) {
  try {
    const prev = loadWizardState(projectId, category) || {};
    const merged = { ...prev, ...state, _ts: Date.now() };
    localStorage.setItem(wizardStorageKey(projectId, category), JSON.stringify(merged));
    // 双写服务端草稿（账号维度）：换设备打开同账号时向导各步骤内容完整可见
    const dk = wizardDraftKey(projectId, category);
    let pusher = wizardDraftPushers.get(dk);
    if (!pusher) { pusher = createDraftPusher(dk); wizardDraftPushers.set(dk, pusher); }
    pusher.push(merged);
  } catch {}
}

/** 定时时刻容忍（2026-11-24 用户裁定）：起始时刻允许在此刻前 3 小时内；更早的陈旧值自愈。 */
const SCHEDULE_PAST_TOLERANCE_MS = 3 * 60 * 60 * 1000;

/** 校正定时时刻：缺失/未来/3 小时内过去原样返回；更早的过去值 → 当前时间
 *  （datetime-local 本地格式）。naive 值按 +08:00 解释（与后端 scheduled-publish.util 同口径）。 */
function healedScheduleTime(raw: string, toleranceMs: number = SCHEDULE_PAST_TOLERANCE_MS): { value: string; corrected: boolean } {
  if (!raw) return { value: raw, corrected: false };
  const t = new Date(`${raw}+08:00`).getTime();
  if (Number.isNaN(t) || t >= Date.now() - toleranceMs) return { value: raw, corrected: false };
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return { value: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`, corrected: true };
}

/** 加载自愈（2026-11-24 用户裁定「优化时间选择器」）：公示期限（起）早于此刻 3 小时以上的
 *  缓存/预填残留 → 就地刷新为当前时间（用户在 Step1 看到的即是可用值，发布不再携带陈旧定时）。 */
function healStaleAnnouncementStart<T extends Record<string, string>>(d: T): { draft: T; corrected: boolean } {
  const start = d.announcementStart?.trim();
  if (!start) return { draft: d, corrected: false };
  const h = healedScheduleTime(start);
  if (!h.corrected) return { draft: d, corrected: false };
  return { draft: { ...d, announcementStart: h.value }, corrected: true };
}

export function AnnouncementPublishWizard({ isOpen, onClose, project, onPublished, onStageAttachmentUploaded, initialCategory = 'procurement_document', initialDraftPatch }: Props) {
  // Wizard state
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [loading, setLoading] = useState(true);

  // Step 1 → Step 2 handoff
  const [category, setCategory] = useState<AnnouncementCategory | null>(null);
  const [draft, setDraft] = useState<AnnouncementDraft | null>(null);
  const [tenderType, setTenderType] = useState<ReadyTenderDocumentType | null>(null);
  const [tenderDraftForDialog, setTenderDraftForDialog] = useState<ReadyTenderDraft>(
    {} as ReadyTenderDraft,
  );
  const [selectedMeta, setSelectedMeta] = useState<TenderDocumentTypeMeta | null>(null);

  // Step 2 config
  // 公告范围固定全部可见（2026-11-11 用户裁定：「部分供应商可见」选项下线——公告中心
  // 本体 2026-11-06 已删，此为项目发布向导侧收口；存量 RESTRICTED 公告不受影响）
  const visibility = 'PUBLIC' as const;
  // 阳光采购弹窗「招标经办人/发布人」填当前登录人（2026-11-09 用户裁定）：挂载时取
  // /auth/me；取不到则弹窗内留空可手填
  const [currentUserName, setCurrentUserName] = useState<string | undefined>(undefined);
  useEffect(() => {
    fetchCurrentUser()
      .then((u) => setCurrentUserName(u.displayName || u.username))
      .catch(() => { /* 会话异常不阻塞向导 */ });
  }, []);
  // ★ 阳光采购平台同步发布（2026-09-24）：与公告范围（全部/部分可见）不互斥的附加选项，所有公告类型常置；
  // 配置内容按《天府阳光采购平台招标数据接口文档 V2.0.5》设计，发布时快照写入 metadata.sunshinePublish
  const [sunshineOn, setSunshineOn] = useState(false);
  const [sunshineConfig, setSunshineConfig] = useState<SunshinePublishConfig | null>(null);
  // 缓存旧配置里的经办人可能不是当前用户：用户名就绪时覆写一次；本会话保存过则不再动
  const sunshineSessionSavedRef = useRef(false);
  useEffect(() => {
    if (!currentUserName) return;
    setSunshineConfig((prev) => {
      if (!prev || sunshineSessionSavedRef.current) return prev;
      if (prev.handUserName === currentUserName && prev.issueUserName === currentUserName) return prev;
      return { ...prev, handUserName: currentUserName, issueUserName: currentUserName };
    });
  }, [currentUserName]);
  const [sunshineModalOpen, setSunshineModalOpen] = useState(false);
  const [publishTiming, setPublishTiming] = useState<'now' | 'scheduled' | 'announcement_start'>('now');
  const [scheduledDate, setScheduledDate] = useState('');

  // 2026-11-16 用户裁定：发布时间选项下线——发布时刻按公示期限（起）执行
  //（起已填 → announcement_start 定时发布；未填 → 立即发布。选择器 UI 已删除）
  useEffect(() => {
    if (!category) return;
    const start = ((draft ?? {}) as Record<string, string>).announcementStart?.trim();
    setPublishTiming(start ? 'announcement_start' : 'now');
  }, [category, draft]);
  // 公示期限（止）不再独立存 state（2026-11-13 用户裁定「按公告编写中的实施公示期」）：
  // 旧双源（announcementEndDate || draft.announcementEnd）中 state 在挂载时被初值固化
  // （默认 3 天止），此后 Step1 公告编写改起止只更新 draft——state 旧值永远压住新值，
  // 实测「无论怎么填都是 3 天」。现 draft.announcementEnd 为唯一事实源，各消费点直读。
  const [bidSubmissionDeadline, setBidSubmissionDeadline] = useState('');
  // 采购文件下载方式：免费 / 解密密码 / 付费（占位）
  const [downloadMode, setDownloadMode] = useState<'free'>('free');
  const [attachOn, setAttachOn] = useState(false);
  const [notifyOnPublish, setNotifyOnPublish] = useState(true);
  // 附件区锚点：首次勾选「公告附件」时平滑滚到上传区（长表单底部，用户反馈找不到）；
  // 缓存恢复 attachOn=true 的首帧不滚（prevRef 判定只对 false→true 转换生效）
  const attachSectionRef = useRef<HTMLDivElement | null>(null);
  const attachOnPrevRef = useRef<boolean | null>(null);
  useEffect(() => {
    const prev = attachOnPrevRef.current;
    attachOnPrevRef.current = attachOn;
    if (prev === false && attachOn) {
      // 等附件区渲染后滚动；block:nearest 已可见时不扰动
      const t = setTimeout(() => {
        attachSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 80);
      return () => clearTimeout(t);
    }
  }, [attachOn]);
  // Step 3 预览确认（2026-09-26「预览并发布」）：预览时生成的公告 docx（确认发布复用同一份产物）
  // + 门户效果预览载荷（title/类型/展示元数据/正文 HTML——左栏按信息门户公告详情版式渲染）。
  // 2026-09-27 用户裁定：左栏改门户发布效果预览（不再渲染 docx）；右栏引用文件预览默认折叠。
  const [preview, setPreview] = useState<{
    blob: Blob;
    fileName: string;
    textContent: string;
    portal: { title: string; announcementType: AnnouncementType; meta: Record<string, unknown>; contentHtml: string };
  } | null>(null);
  // 右栏「引用采购文件预览」折叠态（默认收起，用户点击展开）
  const [tenderPreviewOpen, setTenderPreviewOpen] = useState(false);
  // Step3 摘要·公告附件预览（2026-09-27 用户反馈）：本地未上传文件按需建 blob URL，关闭即回收
  const [attPreview, setAttPreview] = useState<{ file: File; title: string } | null>(null);
  const [attPreviewUrl, setAttPreviewUrl] = useState('');
  useEffect(() => {
    if (!attPreview) { setAttPreviewUrl(''); return; }
    const url = URL.createObjectURL(attPreview.file);
    setAttPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [attPreview]);
  // Esc 只关附件预览（capture + stopImmediatePropagation 拦在向导 ESC 之前，防连向导一起关）
  useEffect(() => {
    if (!attPreview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopImmediatePropagation(); setAttPreview(null); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [attPreview]);
  // 异议联系方式（2026-09-11，取代原「法定时限」勾选——集团采购基本非依法必招，勾选无实际意义）：
  // 打开向导时从澄清说明配置读取，发布时快照写入公告 metadata，信息门户详情页单独展示
  const [objectionContact, setObjectionContact] = useState('');
  const [objectionContactHtml, setObjectionContactHtml] = useState(false);
  useEffect(() => {
    getObjectionContact()
      .then((r) => {
        const v = r.value || '';
        setObjectionContact(v);
        setObjectionContactHtml(/<[a-z][\s\S]*>/i.test(v));
      })
      .catch(() => {});
  }, []);
  const [annId, setAnnId] = useState<string | null>(null);
  const [pendingFiles, setPendingFiles] = useState<Array<{ file: File; title: string }>>([]);
  const [busy, setBusy] = useState(false);
  // 发布管线上传相位进度（2026-11-06 上传进度条）：公告 docx 落阶段 + 附件批量
  const [pubUp, setPubUp] = useState<{ label: string; pct: number } | null>(null);
  // 中标公告 AI 自动填入进度（步骤文案 + 完成计数），loading 面板实时展示
  const [aiFill, setAiFill] = useState<{ steps: string[]; done: number } | null>(null);

  // 供应商选择器状态已随「部分供应商可见」选项下线移除（2026-11-11）

  // #20 公告类型配置：控制各类型公告的发布配置区块可见性；新增类型仅需加一行
  // 中标公告（2026-09-04 重构）：不沿用采购公告的配置——无关键时间线（开标已完成）、
  // 无引用采购文件、无按公示期限（起）发布；以「公示期」面板取而代之（发布后 3 天异议期）
  const categoryConfig = useMemo(() => {
    const on: { showTiming: boolean; showKeyTime: boolean; showFullToggles: boolean } = { showTiming: true, showKeyTime: true, showFullToggles: true };
    const map: Record<string, typeof on> = {
      procurement_document: on,
      winning_bid: { showTiming: true, showKeyTime: false, showFullToggles: true },
      failed_bid: { showTiming: false, showKeyTime: false, showFullToggles: false },
    };
    return map[category ?? 'procurement_document'] ?? on;
  }, [category]);

  // 03 步骤（按当前轮次；无轮次行兜底第一条防旧数据断链）——第四步引用采购文件的
  // 唯一合法来源是正式盖章版指针（2026-09-26 用户裁定：有指针→强制引用该文件；
  // 无指针（未标记/历史项目）→ 不引用、照常发布，同样由用户裁定）
  const tenderStage = useMemo(
    () => project?.stages.find(
        (s) => s.stageKey === 'TENDER_DOCUMENT' && (s.round ?? 1) === (project?.currentRound ?? 1),
      ) ?? project?.stages.find((s) => s.stageKey === 'TENDER_DOCUMENT'),
    [project],
  );
  const officialTender = useMemo<ProjectManagementAttachment | null>(
    () => (tenderStage?.officialTenderAttachmentId
      ? tenderStage.attachments.find((a) => a.id === tenderStage.officialTenderAttachmentId) ?? null
      : null),
    [tenderStage],
  );

  // 变更采购文件（2026-11-20 用户裁定）：变更公告引用的新采购文件——由变更弹窗经
  // initialDraftPatch 注入（selectedTenderObjectKey/FileName/MimeType + 附件 id）；
  // 仅变更采购文件的登记带这些键（仅改开标时间等不带 → 不引用文件、不换源）
  const changeTender = useMemo<{ objectKey: string; fileName: string; mimeType: string; attachmentId: string } | null>(
    () => {
      const p = initialDraftPatch as Record<string, string | undefined> | undefined;
      if (p?.selectedTenderObjectKey) {
        return {
          objectKey: p.selectedTenderObjectKey,
          fileName: p.selectedTenderFileName ?? '',
          mimeType: p.selectedTenderMimeType ?? '',
          attachmentId: p.tenderDocumentAttachmentId ?? '',
        };
      }
      return null;
    },
    [initialDraftPatch],
  );

  // 跨设备草稿预取（账号维度）：服务端与本机缓存按 _ts 取新者写回本机，主打开流程随后照常恢复——
  // 换设备打开同账号时各步骤已填内容完整可见；服务端不可达退化为纯本机（离线可用）
  const [cacheSynced, setCacheSynced] = useState(false);
  useEffect(() => {
    if (!isOpen || !project) { setCacheSynced(false); return; }
    setCacheSynced(false);
    setLoading(true);
    let alive = true;
    void (async () => {
      try {
        const lk = wizardStorageKey(project.id, initialCategory);
        const merged = initialDraftPatch
          ? null // 变更/补遗注入：忽略缓存，也无须跨设备合并
          : await restoreSyncedDraft(wizardDraftKey(project.id, initialCategory), localStorage.getItem(lk));
        if (merged) { try { localStorage.setItem(lk, JSON.stringify(merged)); } catch {} }
      } catch { /* 合并链意外抛错不拦打开流程 */ }
      // 保底落定：无论合并成败，打开流程必须继续（否则向导卡 loading）
      if (alive) setCacheSynced(true);
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, project?.id, initialCategory, !!initialDraftPatch]);

  // 采购文件解析可能转后台、晚几分钟才回来（2026-11-25）。结果只属于发起它的那一次打开：向导关掉、
  // 换项目或重新打开时作废并停止重取——否则旧项目的解析字段会并进新打开的草稿。依赖与下方打开
  // 流程的 effect 保持一致，两者总是一起重跑：先作废上一次的，再开始这一次的。
  const parseSeqRef = useRef(0);
  const parseAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!isOpen || !project) return;
    return () => {
      parseSeqRef.current += 1;
      parseAbortRef.current?.abort();
      parseAbortRef.current = null;
    };
  }, [isOpen, project, cacheSynced]);
  /** 发起一次解析：取这一次的取消信号；isStale() 为真说明这次打开已作废，结果不写 */
  const beginParse = () => {
    const controller = new AbortController();
    parseAbortRef.current = controller;
    const seq = parseSeqRef.current;
    return { signal: controller.signal, isStale: () => seq !== parseSeqRef.current };
  };

  // 打开时：确定 tenderType + 构造预填 draft + 解析 .docx
  /* eslint-disable react-hooks/set-state-in-effect -- 弹窗打开时重置表单值，符合模态惯例 */
  useEffect(() => {
    if (!isOpen || !project) return;
    if (!cacheSynced) return; // 草稿跨设备预取完成后才进入打开流程（loading 态承接等待期）

    // ★ 检查 sessionStorage 缓存（按 initialCategory 隔离）—— 同类公告有缓存则恢复，否则全新预填
    // 变更/补遗注入（2026-11-11）：带 initialDraftPatch 时忽略缓存——轮次/理由必须取登记最新值
    const cachedWiz = initialDraftPatch ? null : loadWizardState(project.id, initialCategory);

    setLoading(true);
    setStep(1);
    setAnnId(null);
    setAttachOn(false);
    setNotifyOnPublish(true);
    setPreview(null);
    setTenderPreviewOpen(false);
    setAttPreview(null);
    setPublishTiming('now');
    setScheduledDate('');
    setBusy(false);
    setPendingFiles([]); // File 对象不可序列化，关闭即丢弃
    setSunshineOn(false);
    setSunshineConfig(null);
    setSunshineModalOpen(false);

    const tt = mapProcurementMethodToTenderType(project.procurementMethod);
    if (!tt) { setLoading(false); return; }
    setTenderType(tt);
    const meta = TENDER_DOCUMENT_TYPES.find((m) => m.type === tt) ?? TENDER_DOCUMENT_TYPES[0];
    setSelectedMeta(meta);
    // 基本信息开标时间权威值（归一 datetime-local）：存在时 docx 解析异步合并不得回盖此时间
    const pmiOpening = toDatetimeLocal(project.bidOpeningTime ?? '');

    const preTender = buildPrefillFromProject(project, tt) as ReadyTenderDraft;
    // 2026-11-16 用户裁定：公告自动引入采购文件编写草稿的监督块与开标地点——
    // 03 步骤填写/选择的值优先覆盖 PMI 预填（此前向导只从项目数据组预填，
    // 采购文件里选的监督人/开标地点无带入通道；直接采购 supplierName 先例同源 localStorage）
    try {
      const raw = localStorage.getItem(tenderDraftStorageKey(project.id, project.currentRound ?? 1));
      const td = raw ? ((JSON.parse(raw)?.[tt] ?? {}) as Record<string, string>) : {};
      for (const k of ['supervisionDepartment', 'supervisionAddress', 'supervisionContact', 'supervisionPhone', 'bidOpeningPlace']) {
        const v = td[k]?.trim();
        if (v) (preTender as Record<string, string>)[k] = v;
      }
    } catch { /* 采购文件草稿缺失/损坏：PMI 预填兜底 */ }
    setTenderDraftForDialog(preTender);

    // ★ 缓存命中 —— 恢复上次完整状态，跳过全新预填
    if (cachedWiz?.draft) {
      // 恢复时回到编辑页（step 1），让用户看到之前填写的内容
      setStep(1);
      setCategory((cachedWiz.category as AnnouncementCategory) ?? initialCategory);
      // 缓存草稿开标时间（2026-11-09 用户裁定）：基本信息为唯一权威——缓存记录源 ≠ 当前基本信息
      // 值（含基本信息修改、旧缓存无记录源）即重新识别覆盖，此前「只补空」会让缓存永远停在旧值；
      // 源未变则保留缓存值（含用户手改）。覆盖后连同新源落回缓存
      const restoreCategory = (cachedWiz.category as AnnouncementCategory) ?? initialCategory;
      const openSync = syncOpeningTimeFromPmi(cachedWiz.draft as Record<string, string>, project, tt, cachedWiz.openingTimeSource as string | undefined);
      if (openSync.applied) {
        saveWizardState(project.id, restoreCategory, { draft: cachedWiz.draft as Record<string, string>, openingTimeSource: openSync.source });
      }
      // 加载自愈（2026-11-24）：公示起陈旧（早于此刻 3 小时以上）→ 刷新为当前时间
      const healedCache = healStaleAnnouncementStart(cachedWiz.draft as Record<string, string>);
      setDraft(healedCache.draft as AnnouncementDraft);
      if (healedCache.corrected) toast.info('公示期限（起）已按当前时间刷新（原值早于当前时间 3 小时以上）');
      // 存量缓存若为「部分供应商可见」→ 按新口径转全部可见（选项已下线，2026-11-11）
      if (cachedWiz.visibility === 'RESTRICTED') {
        toast.info('原公告范围「部分供应商可见」已转为全部可见');
      }
      setPublishTiming(cachedWiz.publishTiming === 'scheduled' ? 'scheduled' : 'now'); // 恢复后由派生 effect 按公示起覆盖（2026-11-16 选择器下线）
      setScheduledDate(cachedWiz.scheduledDate ?? '');
      setBidSubmissionDeadline(cachedWiz.bidSubmissionDeadline ?? '');
      setDownloadMode('free');
      setAttachOn(cachedWiz.attachOn ?? false);
      setNotifyOnPublish(cachedWiz.notifyOnPublish ?? true);
      setSunshineOn(cachedWiz.sunshineOn ?? false);
      setSunshineConfig(cachedWiz.sunshineConfig ?? null);
      setLoading(false);
      // 请求发出时的草稿：解析晚到时只写这期间没动过的字段（用户这期间改过的、清空的保留）
      const restored = healedCache.draft;
      // 后台 .docx 解析仅作增量（日期类字段归一——中文原文并入 datetime-local 会被浏览器静默丢弃）
      const parse = beginParse();
      parseAnnouncementFields(project.id, { signal: parse.signal })
        .then((parsed) => {
          // 这次打开已作废（向导关了、换了项目、重新打开）：结果不写
          if (parse.isStale() || !parsed?.fields) return;
          const nf = normalizeParsedDateFields(parsed.fields, tt, (cachedWiz.category as AnnouncementCategory) ?? initialCategory);
          // 权威值生效时不让 docx 原文时间回盖（基本信息才是唯一权威；原文与权威不一致正说明
          // 基本信息被手改过——同步优先于异步合并生效）
          if (pmiOpening) { delete nf.procurementTime; delete nf.bidOpeningTime; }
          setDraft((prev) => (prev
            ? (mergeIfUntouched(prev as unknown as Record<string, string>, restored, nf) as unknown as AnnouncementDraft)
            : prev));
        }).catch(() => {});
      return;
    }

    // ── 无缓存：全新预填 ──

    // ★ 同步锁定 procurement_document（项目管理入口只做采购文件公告）+ 项目数据预填
    const avail = getAvailableAnnouncementCategories(tt);
    const procCat = avail.find((c) => c === initialCategory);
    if (!procCat) {
      setCategory(null);
      setDraft(null);
      setLoading(false);
      return;
    }
    const emptyDraft = createEmptyAnnouncementDraft(tt, procCat);
    // 变更/补遗注入：轮次/理由/内容等直接并入草稿（表单可再改）
    if (initialDraftPatch) Object.assign(emptyDraft as Record<string, string>, initialDraftPatch);
    const filledDraft = applyAutoFill(
      emptyDraft,
      preTender as Record<string, string>,
      getAnnouncementFields(tt, procCat),
    );
    setCategory(procCat);

    // ★ 增强预填：直接从项目数据填入公告字段（无需 AI）
    // 判断是否直接采购（SINGLE_SOURCE）—— 直接采购有更多可自动填入的数据
    const isSingleSource = tt === 'SINGLE_SOURCE';
    let openSync = { source: '', applied: false }; // 开标时间同步结果（块内赋值，落缓存处消费）
    {
      const fd = filledDraft as Record<string, string>;
      // 预算文字形态（2026-12-02）：文字预算原文预填（公告金额字段支持文字直显）
      if (!fd.maxPriceNumeric?.trim()) {
        const budget = pmiBudgetDisplay(project);
        if (budget) fd.maxPriceNumeric = budget;
      }
      if (!fd.projectOverview?.trim() && project.projectOverview?.trim()) fd.projectOverview = project.projectOverview;
      if (!fd.qualificationRequirements?.trim() && project.supplierRequirements?.trim()) fd.qualificationRequirements = project.supplierRequirements;
      // 流标/中标公告「项目简要说明」（2026-11-16）：项目概况优先、采购事由兜底——
      // 该字段此前无预填通道（AUTO_FILL 表无映射），向导内恒空显示「待补充」
      if ('projectBriefDescription' in fd && !fd.projectBriefDescription?.trim()) {
        fd.projectBriefDescription = project.projectOverview?.trim() || project.projectReason?.trim() || '';
      }

      // 开标/采购时间（2026-11-09 权威序）：基本信息优先，采购文件编写草稿降为兜底；源随缓存记录
      openSync = syncOpeningTimeFromPmi(fd, project, tt, undefined);

      // 变更/补遗开标时间调整（2026-12-08 用户裁定「多位一体」）：initialDraftPatch 的
      // bidOpeningTime 是经办刚在变更/补遗弹窗选定的新值——发布优先模式下登记尚未发生、
      // PMI 仍是旧值，上方权威序同步会把它冲掉；同步后回放补丁值，公告全文推导、投递截止
      // 与关键时间卡均以新开标时间为准
      const patchedOpening = ((initialDraftPatch as Record<string, string | undefined> | undefined)?.bidOpeningTime ?? '').trim();
      if (patchedOpening) {
        fd.bidOpeningTime = patchedOpening;
        if (!fd.bidOpeningTimeType?.trim()) fd.bidOpeningTimeType = 'datetime';
        openSync = { source: patchedOpening, applied: true };
      }

      // 落款日期 = 当前日期
      if (!fd.signatureDate?.trim()) {
        const today = new Date();
        fd.signatureDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      }

      // ★ 大写金额：增强预填设置了 maxPriceNumeric 后，同步生成中文大写
      if (fd.maxPriceNumeric?.trim() && !fd.maxPriceChinese?.trim()) {
        fd.maxPriceChinese = numberToChineseAmount(fd.maxPriceNumeric);
      }

      // 直接采购：供应商名称补充来源
      if (isSingleSource && !fd.supplierName?.trim()) {
        // 优先级：awardedSupplier → 采购文件编写草稿
        let sn = project.awardedSupplier?.trim();
        if (!sn) {
          try {
            const raw = localStorage.getItem(tenderDraftStorageKey(project.id, project.currentRound ?? 1));
            if (raw) sn = (JSON.parse(raw)?.SINGLE_SOURCE as Record<string, string>)?.supplierName?.trim();
          } catch {}
        }
        if (sn) fd.supplierName = sn;
      }

      // ★ 中标公告：直接从项目数据预填（字段键与采购公告不同——maxPrice 非 maxPriceNumeric、
      // 开标时间为 composite；投标单位/报价改由评标结果异步导入，这里只做无评标结果时的兜底）
      if (initialCategory === 'winning_bid') {
        if (!fd.maxPrice?.trim()) {
          // 预算文字形态（2026-12-02）：文字预算原文预填（公告金额字段支持文字直显）
          const budget = pmiBudgetDisplay(project);
          if (budget) fd.maxPrice = budget;
        }
        if (!fd.bidOpeningTime?.trim() && project.bidOpeningTime?.trim()) {
          fd.bidOpeningTime = toDatetimeLocalValue(project.bidOpeningTime);
          if (!fd.bidOpeningTimeType?.trim()) fd.bidOpeningTimeType = 'datetime';
        }
        if (!fd.bidder1Name?.trim() && project.awardedSupplier?.trim()) {
          fd.bidder1Name = project.awardedSupplier;
          if (!fd.bidderCount?.trim()) fd.bidderCount = '1';
        }
        if (!fd.bidder1Price?.trim() && project.contractAmount != null) fd.bidder1Price = String(project.contractAmount);
        // 备注（评标方式）：开标确认阶段已确定，直接带入（bidder1Remark 由导入链覆盖为同一来源）
        const em = ((project as unknown as Record<string, unknown>).evaluationMethod as string | undefined)?.trim();
        if (em && !fd.bidder1Remark?.trim()) {
          fd.bidder1RemarkType = '手动填入';
          fd.bidder1Remark = em;
        }
        // 公示期限不再默认预填（2026-11-13 用户裁定「必须填写起止时间，不需要兜底」）：
        // 起止必填由发布校验拦截；表单侧「发布时」按钮 + 天数下拉快捷赋值（落点为具体时间点）。
        // 旧默认预填（今日+3 天）曾造成「公示期限制死了 3 天」的固化误解（同日修复）。
        // 异议受理表单字段已删（2026-12-04 用户裁定：模板无此节、三门户 WIN_BID_NOTICE
        // 关键信息表亦无「异议渠道」行——异议渠道载体=发布时澄清说明的异议部分 objectionContact）。
      }

      // ★ 流标公告：公示期限同款不再默认预填（2026-11-13 与中标公告同裁定——必填+快捷件）
    }

    // 采购公告公示期限不再从「采购文件获取时间」预填（2026-11-20 用户裁定：字段整体退役，
    // 与中标/流标/变更同款「必填+快捷件」——起可用「发布时」、止可按天数下拉推算）。

    // 加载自愈（2026-11-24）：预填的公示起陈旧（早于此刻 3 小时以上）→ 刷新为当前时间
    const healedFresh = healStaleAnnouncementStart(filledDraft as Record<string, string>);
    setDraft(healedFresh.draft as typeof filledDraft);
    if (healedFresh.corrected) toast.info('公示期限（起）已按当前时间刷新（原值早于当前时间 3 小时以上）');
    // ★ 预填后立即持久化草稿，确保发布后再次进入能恢复（而非重新 AI 预填）；开标时间同步源一并
    //   落缓存——重开向导时据此判定基本信息是否又变过（变了即重新识别覆盖）
    saveWizardState(project.id, procCat, { step: 1, draft: filledDraft as Record<string, string>, openingTimeSource: openSync.source });

    // ★ 引用采购文件（2026-09-26 起不再走开关/多选）：采购公告固定引用 03 步标记的
    // 正式盖章版（officialTender 派生值，见 memo）；中标/流标公告不挂采购文件
    // 标书投递截止时间 = 开标时间前 BID_DEADLINE_BEFORE_OPENING_MS 毫秒（10 分钟，源自共享常量）
    if (!isSingleSource) {
      const isQuickDeadlineCategory = project.procurementMethod === '询比采购' || project.procurementMethod === '竞价采购';
      const openTime = (filledDraft as Record<string, string>).bidOpeningTime?.trim()
        || project.bidOpeningTime?.trim()
        || (filledDraft as Record<string, string>).procurementTime?.trim()
        || '';
      const openTimeIso = openTime ? toDatetimeLocalValue(openTime) : '';
      if (openTimeIso) {
        setBidSubmissionDeadline(msBeforeOpenTime(openTimeIso, BID_DEADLINE_BEFORE_OPENING_MS));
      } else {
        setBidSubmissionDeadline(deadlineAfterDays(isQuickDeadlineCategory ? 5 : 10));
      }
    }

    // 流标公告：立即发布（公告范围已固定全部可见，2026-11-11）
    if (initialCategory === 'failed_bid') {
      setPublishTiming('now');
    }

    // 被邀供应商预填已随「部分供应商可见」选项下线移除（2026-11-11）

    // ★ 直接采购：异步补充供应商地址 + AI 生成论证意见
    if (isSingleSource) {
      const sn = (filledDraft as Record<string, string>).supplierName?.trim();
      if (sn) {
        // 1. 供应商地址查库
        getSupplierList({ status: 'APPROVED', search: sn, pageSize: 5 })
          .then((r) => {
            const match = r.items.find((s: any) => s.name === sn || s.name.includes(sn) || sn.includes(s.name));
            if (match?.registeredAddress) {
              setDraft((prev) => {
                if (!prev) return prev;
                const next = { ...(prev as Record<string, string>) };
                if (!next.supplierAddress?.trim()) next.supplierAddress = match.registeredAddress;
                return next as AnnouncementDraft;
              });
            }
          }).catch(() => {});
        // 2. AI 论证意见
        if (!(filledDraft as Record<string, string>).argumentOpinion?.trim()) {
          const argContext: Record<string, string> = {};
          if (project?.title) argContext['项目名称'] = project.title;
          if (project?.projectOverview) argContext['项目概况'] = project.projectOverview;
          if (project?.projectReason) argContext['立项事由'] = project.projectReason;
          argContext['拟定供应商'] = sn;
          if (project?.supplierRequirements) argContext['供方要求'] = project.supplierRequirements;
          generateFieldContent({
            fieldKey: 'argumentOpinion' as any,
            fieldLabel: '论证意见',
            currentValue: '',
            aiPrompt: '根据项目名称、采购内容和拟定供应商信息，生成单一来源直接采购的论证意见。说明采购必要性、为什么只能从该供应商处采购（如技术唯一性、专利专有性、地域专属性、服务延续性等论证理由）。论证语言正式专业，200-400字。不要使用#、*等符号。',
            context: argContext,
          }).then((res) => {
            if (res?.content) {
              setDraft((prev) => {
                if (!prev) return prev;
                const next = { ...(prev as Record<string, string>) };
                if (!next.argumentOpinion?.trim()) next.argumentOpinion = res.content;
                return next as AnnouncementDraft;
              });
            }
          }).catch(() => {});
        }
      }
    }

    // ★ 中标公告：导入评标结果（投标单位/报价/评标方式备注）+ AI 填入简要说明 + 进度展示；
    // 不走采购文件 .docx 解析（那是采购公告的字段来源）
    if (initialCategory === 'winning_bid') {
      const steps = ['基础信息预填', '导入评标结果（投标单位与备注）', 'AI 生成项目简要说明'];
      setAiFill({ steps, done: 1 }); // 基础预填为同步，已完成
      const briefContext: Record<string, string> = {};
      if (project?.title) briefContext['项目名称'] = project.title;
      if (project?.projectOverview) briefContext['项目概况'] = project.projectOverview;
      if (project?.procurementMethod) briefContext['采购方式'] = project.procurementMethod;
      if (project?.awardedSupplier) briefContext['中标供应商'] = project.awardedSupplier;
      if (project?.contractAmount != null) briefContext['中标金额'] = String(project.contractAmount);
      if (project?.bidOpeningTime) briefContext['开标时间'] = project.bidOpeningTime;

      const finishAiFill = () => setAiFill(null);

      // 步骤2：从评标回流包（BidEvaluationResult，rank 升序）导入候选人与评标方式备注
      const importPromise = (async (): Promise<void> => {
        try {
          const bp = await getPmBidProject(project.id, project.currentRound ?? 1);
          const detail = await getBidProjectDetail(bp.id);
          const results = detail.evaluationResults ?? [];
          if (results.length === 0) return; // 无评标结果 → 保留预填兜底（awardedSupplier 单行）
          setDraft((prev) => {
            if (!prev) return prev;
            const next = { ...(prev as Record<string, string>) };
            const fd = (filledDraft as Record<string, string>);
            // 已手动填过投标单位则不覆盖（缓存恢复场景）
            if (!fd.bidder1Name?.trim()) {
              results.forEach((r, i) => {
                next[`bidder${i + 1}Name`] = r.supplierName;
                if (r.bidPrice != null) next[`bidder${i + 1}Price`] = String(r.bidPrice);
              });
              next.bidderCount = String(results.length);
            }
            // 备注（评标方式）：评标结果优先，项目 evaluationMethod 兜底（预填已写入）
            const em = ((project as unknown as Record<string, unknown>).evaluationMethod as string | undefined)?.trim();
            if (!next.bidder1Remark?.trim() && em) {
              next.bidder1RemarkType = '手动填入';
              next.bidder1Remark = em;
            }
            return next as AnnouncementDraft;
          });
          // 中标人上下文给 AI 用更准
          if (results[0]) {
            briefContext['中标候选人（第一名）'] = results[0].supplierName;
            if (results[0].bidPrice != null) briefContext['第一候选报价'] = String(results[0].bidPrice);
          }
        } catch { /* 导入失败不阻塞 AI 简要说明 */ }
        setAiFill((p) => (p ? { ...p, done: p.done + 1 } : p));
      })();

      const briefPromise = (filledDraft as Record<string, string>).projectBriefDescription?.trim()
        ? Promise.resolve(null) // 已有值（预填/恢复）→ 跳过 AI
        : generateFieldContent({
            fieldKey: 'projectBriefDescription' as any,
            fieldLabel: '项目简要说明',
            currentValue: '',
            aiPrompt: '根据项目名称、项目概况和采购内容，生成中标公告中的项目简要说明。要求用1-3句话概括项目基本信息和采购范围。不要使用#、*等符号，不要出现空行。',
            context: briefContext,
          }).catch(() => null);

      Promise.all([importPromise, briefPromise])
        .then(([, res]) => {
          if (res && (res as { content?: string }).content) {
            const content = (res as { content: string }).content;
            setDraft((prev) => {
              if (!prev) return prev;
              const next = { ...(prev as Record<string, string>) };
              if (!next.projectBriefDescription?.trim()) next.projectBriefDescription = content;
              return next as AnnouncementDraft;
            });
          }
          setAiFill((p) => (p ? { ...p, done: p.done + 1 } : p));
          return new Promise((r) => setTimeout(r, 250)); // 让完成态短暂可见，避免进度条闪没
        })
        .finally(() => { finishAiFill(); setLoading(false); });
      return;
    }

    // ★ Async: .docx 解析仅作额外字段叠加（采购公告路径；日期类归一防中文原文静默覆盖 ISO 预填）。
    // 整屏等待最多到 PARSE_MAX_WAIT_MS；这次打开已作废（向导关了、换了项目、重新打开）时结果不写、
    // loading 也不动——它归新的那一次打开管
    const parse = beginParse();
    parseAnnouncementFields(project.id, { signal: parse.signal, maxWaitMs: PARSE_MAX_WAIT_MS })
      .then((parsed) => {
        if (parse.isStale() || !parsed?.fields) return;
        const nf = normalizeParsedDateFields(parsed.fields, tt, procCat);
        // 权威值生效时不让 docx 原文时间回盖（同缓存恢复路径口径）
        if (pmiOpening) { delete nf.procurementTime; delete nf.bidOpeningTime; }
        const merged = { ...preTender, ...nf } as ReadyTenderDraft;
        setTenderDraftForDialog(merged);
        setDraft((prev) =>
          prev ? ({ ...prev, ...nf } as AnnouncementDraft) : prev,
        );
      })
      .catch(() => {})
      .finally(() => { if (!parse.isStale()) setLoading(false); });
  }, [isOpen, project, cacheSynced]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // ESC 关闭
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  // 供应商可见范围选择器已随「部分供应商可见」选项下线（2026-11-11）——
  // 供应商列表按需加载/已选解析逻辑一并移除

  const handleNext = () => {
    if (!draft || !category) {
      toast.error('请先选择公告类型并填写内容');
      return;
    }
    setStep(2);
    if (project && draft) saveWizardState(project.id, category, { step: 2, draft: draft as Record<string, string>, sunshineOn, sunshineConfig });
  };

  // 阳光采购平台配置保存（弹窗回调）：随草稿一起入 localStorage 缓存
  const handleSunshineSave = useCallback((cfg: SunshinePublishConfig) => {
    sunshineSessionSavedRef.current = true; // 本会话已保存，经办人不再自动覆写（2026-11-09）
    setSunshineConfig(cfg);
    if (project && category) saveWizardState(project.id, category, { sunshineConfig: cfg, sunshineOn: true });
  }, [project, category]);

  // 阳光采购启用确认（2026-12-07 用户裁定）：勾选「同步发布至阳光采购平台」先确认——
  // 是否按规定需要发送由经办判断（发布即推送外部平台，请谨慎选择）；取消则保持未勾选。
  // 两处挂载（Step2 公告范围卡 / Step3 发布卡）共用；取消勾选不确认，直落。
  const handleSunshineToggle = useCallback(async (on: boolean) => {
    if (!on) { setSunshineOn(false); return; }
    const ok = await confirmDialog({
      title: '同步发布至阳光采购平台',
      message: '本公告是否属于按规定须报送天府阳光采购平台的范围？确认后发布时将同步推送，请核对配置信息无误后再保存配置。',
    });
    if (!ok) return;
    setSunshineOn(true);
    setSunshineModalOpen(true);
  }, []);

  // Notification callback from embedded AnnouncementDialog
  const handleDraftChange = useCallback((d: AnnouncementDraft, cat: AnnouncementCategory) => {
    setDraft(d);
    setCategory(cat);
    if (project) saveWizardState(project.id, cat, { draft: d as Record<string, string> });
  }, [project]);

  // 发布时上传本地暂存的附件（附件 API 需要 announcementId，故在 create 之后批量上传）；
  // 2026-11-06 上传进度条：字节进度实时亮在发布按钮上方（pubUp）
  const uploadPendingFiles = async (id: string) => {
    for (const item of pendingFiles) {
      try {
        const asset = await uploadFile(item.file, 'announcement', {
          onProgress: (l, t) => setPubUp({ label: item.file.name, pct: t > 0 ? Math.round((l / t) * 100) : 0 }),
        });
        await addAttachment(id, asset.id, item.title || item.file.name);
      } catch (e) {
        toast.error(`附件上传失败：${item.file.name} ${(e as Error).message}`);
      }
    }
    setPubUp(null);
  };

  /** 定时时刻容忍与自愈（2026-11-24 用户裁定）：起始时刻允许在此刻前 3 小时内——
   *  更早的陈旧值（缓存/预填残留）不报错，发布时刻自动校正为当前时间（下一分钟 tick 即发布，
   *  90 秒徽标宽限内不闪「定时未生效」）。 healedScheduleTime/容忍常量在模块层（加载自愈与发布共阅）。 */
  const scheduleTimeOf = (): string => {
    if (publishTiming === 'scheduled') return scheduledDate;
    if (publishTiming === 'announcement_start') return ((draft ?? {}) as Record<string, string>).announcementStart ?? '';
    return '';
  };

  /** 「预览并发布」：先过发布前校验，再生成公告 docx 进入第三步预览确认（核对版式与文字） */
  const handlePreview = async () => {
    if (!draft || !category || !tenderType) {
      toast.error('请先完成公告制作');
      return;
    }
    if (publishTiming === 'scheduled' && !scheduledDate) {
      toast.error('请选择定时发布时间');
      return;
    }
    // 定时时刻已过即校正为当前（不报错；3 小时容忍只属公示起字段——调度时刻带过去值会闪「定时未生效」）
    if (healedScheduleTime(scheduleTimeOf(), 0).corrected) {
      toast.info('定时发布时间已过——将按当前时间于下一分钟内发布');
    }
    // 公示期起止必填（2026-11-13 用户裁定「必须填写起止时间，不需要兜底」；2026-11-20 扩至
    // 采购公告——「采购文件获取时间」退役后公示期限即获取窗口）：四类公告起止都要
    // （起可用「发布时」一键填充，止可按天数下拉推算）
    if (['procurement_document', 'winning_bid', 'failed_bid', 'change_notice'].includes(category)) {
      const fd = draft as Record<string, string>;
      if (!fd.announcementEnd || !fd.announcementStart) {
        toast.error('请填写公示期限起止时间（起可用「发布时」一键填充，止可按天数下拉推算）');
        return;
      }
      // 公示止必须晚于当前时间（2026-11-24 用户裁定）：已过的止点无公示意义
      const endT = fd.announcementEnd ? new Date(`${fd.announcementEnd}+08:00`).getTime() : NaN;
      if (!Number.isNaN(endT) && endT <= Date.now()) {
        toast.error('公示期限（止）必须晚于当前时间——请重新选择止点（可按天数下拉推算）');
        return;
      }
      // 开标时间必须在公示期限（止）之后（2026-11-24 用户裁定）：公示未结束不得开标；
      // 文字形态的开标时间（不可解析）不在此校验
      if (category === 'procurement_document') {
        const openT = fd.bidOpeningTime ? new Date(`${fd.bidOpeningTime}+08:00`).getTime() : NaN;
        if (!Number.isNaN(openT) && !Number.isNaN(endT) && openT <= endT) {
          toast.error('开标时间必须在公示期限（止）之后——请调整开标时间或公示止点');
          return;
        }
      }
    }
    setBusy(true);
    try {
      // 与 handlePublish 同口径合并公示期限（止）——预览所见即发布所得；
      // 「发布时」模式（2026-11-13）：预览以当前时刻重算演示（发布才是权威动作，标记保留）
      const publishAtPreview = resolvePublishAtStartSpan(
        draft as Record<string, string>,
        publishTiming === 'scheduled' && scheduledDate ? scheduledDate : undefined,
      );
      const effectiveAnnouncementEnd = publishAtPreview?.end ?? ((draft as Record<string, string>).announcementEnd ?? '');
      const finalDraft = {
        ...(draft as Record<string, string>),
        announcementEnd: effectiveAnnouncementEnd,
        ...(publishAtPreview ? { announcementStart: publishAtPreview.start } : {}),
      } as AnnouncementDraft;
      const built = await buildAnnouncement({
        tenderType,
        category,
        draft: finalDraft,
        projectCode: project?.projectCode || undefined,
        // 落款（采购人）按项目归属公司解析（2026-12-08）——采购中心经办为各需求公司编制时
        pmiProjectId: project?.id || undefined,
      });
      // 门户效果预览载荷：title/类型/canonical 芯片与 handlePublish 的 meta 同源；
      // 中标公告公示期亦同口径（草稿正文优先，兜底发布后顺延 3 天）
      const title = `${getAnnouncementLabel(tenderType, category)} — ${project?.title || ''}`;
      const announcementType: AnnouncementType =
        category === 'failed_bid' ? 'FAILED_BID_NOTICE'
        : category === 'winning_bid' ? 'WIN_BID_NOTICE'
        : category === 'change_notice' ? 'CHANGE_NOTICE'
        : category === 'addendum' ? 'ADDENDUM'
        : 'BID_NOTICE';
      const displayMeta: Record<string, unknown> = {
        ...(finalDraft as Record<string, unknown>),
        ...buildCanonicalMeta(project, finalDraft, tenderType === 'SINGLE_SOURCE'),
      };
      // 采购文件下载时间芯片与 handlePublish 同口径：有公示起止才覆盖
      // （buildCanonicalMeta 已按公示起止→项目获取时间区间兜底——公示起止为空的
      // 旧草稿场景 2026-10-12 实录：只写止点会丢区间）
      if (tenderType !== 'SINGLE_SOURCE' && effectiveAnnouncementEnd) {
        const dlStartPreview = (finalDraft as Record<string, string>).announcementStart || '';
        if (dlStartPreview) {
          displayMeta.downloadPeriod = `${toChineseDateTime(dlStartPreview)} 至 ${toChineseDateTime(effectiveAnnouncementEnd)}`;
          displayMeta.downloadDeadline = toChineseDateTime(effectiveAnnouncementEnd);
        } else if (!displayMeta.downloadDeadline) {
          displayMeta.downloadDeadline = toChineseDateTime(effectiveAnnouncementEnd);
        }
      }
      // 公示期限芯片（2026-11-06 起止选择）：流标/中标公告同口径——取所选区间生成，缺省兜底发布基准+3 天
      if (category === 'winning_bid' || category === 'failed_bid') {
        const fdm = finalDraft as Record<string, string>;
        displayMeta.publicityPeriod = publicityPeriodText(
          fdm.announcementStart,
          effectiveAnnouncementEnd,
          publishTiming === 'scheduled' && scheduledDate ? new Date(scheduledDate) : undefined,
        );
      }
      setPreview({
        blob: built.blob,
        fileName: built.fileName,
        textContent: built.textContent,
        portal: {
          title,
          announcementType,
          meta: displayMeta,
          contentHtml: resolveAnnouncementContentHtml(built, title),
        },
      });
      setStep(3);
    } catch (e) {
      toast.error(userFacingMessage(e, '生成公告预览失败'));
    } finally {
      setBusy(false);
    }
  };

  const handlePublish = async () => {
    if (!draft || !category || !tenderType) {
      toast.error('请先完成公告制作');
      return;
    }
    if (publishTiming === 'scheduled' && !scheduledDate) {
      toast.error('请选择定时发布时间');
      return;
    }
    if (publishTiming === 'announcement_start') {
      const startDate = (draft as Record<string, string>).announcementStart;
      if (!startDate) {
        toast.error('公告制作中未填写公示期限（起），请返回填写');
        return;
      }
    }
    // 定时时刻已过即校正为当前（不报错；3 小时容忍只属公示起字段——调度时刻带过去值会闪「定时未生效」）
    if (healedScheduleTime(scheduleTimeOf(), 0).corrected) {
      toast.info('定时发布时间已过——将按当前时间于下一分钟内发布');
    }
    // 公示期起止必填（2026-11-13 用户裁定「必须填写起止时间，不需要兜底」；2026-11-20 扩至
    // 采购公告——止点直供公开端显示窗口与供应商下载窗口，缺失即无从起算）：四类公告起止都要
    // （起可用「发布时」一键填充，止可按天数下拉推算）
    if (['procurement_document', 'winning_bid', 'failed_bid', 'change_notice'].includes(category)) {
      const fd = draft as Record<string, string>;
      if (!fd.announcementEnd || !fd.announcementStart) {
        toast.error('请填写公示期限起止时间（起可用「发布时」一键填充，止可按天数下拉推算）');
        return;
      }
      // 公示止必须晚于当前时间（2026-11-24 用户裁定）：已过的止点无公示意义
      const endT = fd.announcementEnd ? new Date(`${fd.announcementEnd}+08:00`).getTime() : NaN;
      if (!Number.isNaN(endT) && endT <= Date.now()) {
        toast.error('公示期限（止）必须晚于当前时间——请重新选择止点（可按天数下拉推算）');
        return;
      }
      // 开标时间必须在公示期限（止）之后（2026-11-24 用户裁定）：公示未结束不得开标；
      // 文字形态的开标时间（不可解析）不在此校验
      if (category === 'procurement_document') {
        const openT = fd.bidOpeningTime ? new Date(`${fd.bidOpeningTime}+08:00`).getTime() : NaN;
        if (!Number.isNaN(openT) && !Number.isNaN(endT) && openT <= endT) {
          toast.error('开标时间必须在公示期限（止）之后——请调整开标时间或公示止点');
          return;
        }
      }
    }
    // 阳光采购平台：勾选同步但未完成配置 → 拦截发布并拉起配置弹窗
    if (sunshineOn && !sunshineConfig) {
      setSunshineModalOpen(true);
      toast.error('请先完成阳光采购平台发布配置，或取消勾选「同步发布至阳光采购平台」');
      return;
    }
    // 阳光采购平台（2026-10-28）：勾选且已配置 → 必传要素拦截——缺项发布必致平台侧校验失败，
    // 提前点名（前 3 项）并拉起弹窗补全；取消勾选可跳过
    if (sunshineOn && sunshineConfig) {
      const missing = validateSunshineConfig(sunshineConfig, category);
      if (missing.length > 0) {
        setSunshineModalOpen(true);
        toast.error(`阳光采购发布配置缺少必传项：${missing.slice(0, 3).join('、')}${missing.length > 3 ? ` 等 ${missing.length} 项` : ''}——请补全或取消勾选`);
        return;
      }
    }
    const title = `${getAnnouncementLabel(tenderType, category)} — ${project?.title || ''}`;
    // 公告类型：流标/中标类目落独立类型（列表可区分筛选），其余为采购公告
    const announcementType: AnnouncementType =
      category === 'failed_bid' ? 'FAILED_BID_NOTICE'
      : category === 'winning_bid' ? 'WIN_BID_NOTICE'
      : category === 'change_notice' ? 'CHANGE_NOTICE'
      : category === 'addendum' ? 'ADDENDUM'
      : 'BID_NOTICE';
    const draftRecord = draft as Record<string, string>;
    setBusy(true);
    try {
      // 1. 用公告模板渲染生成 docx + 提取公告全文（mammoth）
      // 公示期限（止）合并进 draft：发布配置状态优先，为空（如缓存恢复存了空值）时回落草稿值——
      // 此前裸用状态会把公告制作里已填的正确日期覆盖成空 → docx 渲染成「请填写公示期限（止）」
      // 「发布时」模式（2026-11-13 二轮裁定）：此处即「点击确认发布」的瞬间——以当下时刻
      // （定时发布=定时时刻）重算起止并定值，标记消费清除；发布成功后回填真实值
      const publishAtFinal = resolvePublishAtStartSpan(
        draft as Record<string, string>,
        publishTiming === 'scheduled' && scheduledDate ? scheduledDate : undefined,
      );
      const effectiveAnnouncementEnd = publishAtFinal?.end ?? ((draft as Record<string, string>).announcementEnd ?? '');
      const finalDraft = {
        ...(draft as Record<string, string>),
        announcementEnd: effectiveAnnouncementEnd,
        ...(publishAtFinal ? { announcementStart: publishAtFinal.start, announcementStartAtPublish: '' } : {}),
      } as AnnouncementDraft;
      // 复用「预览并发布」生成的 docx（同一 draft 构建，预览即所得）；直接调用兜底重建
      const built = preview ?? await buildAnnouncement({
        tenderType,
        category,
        draft: finalDraft,
        projectCode: project?.projectCode || undefined,
        // 落款（采购人）按项目归属公司解析（2026-12-08）——与预览构建同口径
        pmiProjectId: project?.id || undefined,
      });
      const { blob, fileName, textContent } = built;

      // 2. 正文 = 后端正文 HTML（表格保结构，2026-10-19）；预览产物复用同一字符串
      //    （预览即所得），直接构建时按 contentHtml → 纯文本分段兜底
      const content = preview
        ? preview.portal.contentHtml
        : resolveAnnouncementContentHtml(built, title);

      // 3. 创建公告（正文为全文；canonical 精炼字段供「信息发布」详情页与后端消费）
      const meta: Record<string, unknown> = { ...finalDraft, visibility, category, ...buildCanonicalMeta(project, finalDraft, tenderType === 'SINGLE_SOURCE') };
      // 定时时刻经 3 小时容忍自愈（陈旧值 → 当前时间）：落库即待发下一 tick，不产生「定时未生效」滞留态
      const healedSchedule = healedScheduleTime(publishTiming === 'scheduled'
        ? scheduledDate
        : publishTiming === 'announcement_start'
          ? (finalDraft as Record<string, string>).announcementStart
          : '', 0);
      if (publishTiming !== 'now' && healedSchedule.value) meta.scheduledPublishDate = healedSchedule.value;
      meta.notifyOnPublish = notifyOnPublish;
      // 阳光采购平台同步快照（2026-09-24）：按接口文档 V2.0.5 组织，供后端推送链路消费；
      // issueType/isExternal 由公告范围冻结——公告范围已固定全部可见（2026-11-11），
      // 恒为 公开方式+对外
      if (sunshineOn && sunshineConfig && category) {
        meta.sunshinePublish = {
          enabled: true,
          interfaceCode: SUNSHINE_CATEGORY_INTERFACE[category].code,
          projectId: project?.id, // unique/planUnique 溯源键（后端推送与报文预览同源）
          config: sunshineConfig,
          issueType: 1,
          isExternal: 1,
          // 变更/补遗轮次（2026-11-12 审计修复）：SCM0003 changes[].round 依赖——
          // 此前快照缺 round，平台侧每轮都当第 1 轮
          ...((category === 'change_notice' || category === 'addendum')
            && Number((finalDraft as Record<string, string>).changeRound) > 0
            ? { round: Number((finalDraft as Record<string, string>).changeRound) }
            : {}),
        };
      }
      // 异议联系方式快照（2026-09-11）：随公告冻结在 metadata，详情页单独展示（澄清说明后续修改不影响已发公告）
      if (objectionContact.trim()) meta.objectionContact = objectionContact;
      // 开标时间调整（2026-12-08 补遗/变更联动）：调整后开标时间与递交截止落 metadata——
      // 门户补遗详情「调整后开标时间/调整后递交截止」行消费（newOpenTime/newDeadline 在
      // 公开投影白名单内）；递交截止缺省按新开标前 10 分钟推导（与投递截止卡同口径）
      if (category === 'change_notice' || category === 'addendum') {
        const fdm = finalDraft as Record<string, string>;
        if (fdm.openTimeChanged === '1' && fdm.newOpenTime?.trim()) {
          const newOpen = fdm.newOpenTime.trim();
          meta.openTimeChanged = '1';
          meta.newOpenTime = newOpen;
          meta.newDeadline = fdm.newDeadline?.trim() || msBeforeOpenTime(newOpen, BID_DEADLINE_BEFORE_OPENING_MS);
        }
      }
      // 引用采购文件（2026-09-26 用户裁定）：采购公告强制引用 03 步标记的正式盖章版文件；
      // 无指针（未标记/历史项目）→ 不引用、照常发布
      if (category === 'procurement_document' && officialTender) {
        meta.selectedTenderObjectKey = officialTender.objectKey;
        // P1b：后端据此自动生成加密 BidDocument（附文件名/MIME，docx 会转 PDF）
        meta.selectedTenderFileName = officialTender.fileName;
        meta.selectedTenderMimeType = officialTender.mimeType;
      }
      // 变更采购文件（2026-11-20 用户裁定）：变更公告引用新采购文件——后端发布联动
      //（syncChangeDocument）据此建变更公告 BidDocument、旧采购公告文件置禁下载、
      // PMI 03 步正式指针切换；仅变更采购文件的登记注入这些键
      if (category === 'change_notice' && changeTender) {
        meta.selectedTenderObjectKey = changeTender.objectKey;
        meta.selectedTenderFileName = changeTender.fileName;
        meta.selectedTenderMimeType = changeTender.mimeType;
        if (changeTender.attachmentId) meta.tenderDocumentAttachmentId = changeTender.attachmentId;
      }
      // 投递截止（bid deadline）—— 由当前开标时间直接推导（开标前 BID_DEADLINE_BEFORE_OPENING_MS 毫秒=10 分钟），
      // 与关键时间卡展示口径一致；无开标时间时兜底 init 时算的值，再兜底公告截止。
      // 直接采购：deadline/downloadDeadline 已在 buildCanonicalMeta 中按「采购时间前间隔（10 分钟）/ 公示区间」算好，勿覆盖
      if (tenderType !== 'SINGLE_SOURCE') {
        const drPub = draft as Record<string, string>;
        // 开标来源序与 buildCanonicalMeta 同口径：draft 开标时间 → 项目开标时间 → 采购时间
        const openTimeRaw = drPub.bidOpeningTime?.trim()
          || project?.bidOpeningTime?.trim()
          || drPub.procurementTime?.trim()
          || '';
        const openTimeIsoPub = openTimeRaw ? toDatetimeLocalValue(openTimeRaw) : '';
        const derivedSubmissionDeadline = openTimeIsoPub
          ? msBeforeOpenTime(openTimeIsoPub, BID_DEADLINE_BEFORE_OPENING_MS)
          : bidSubmissionDeadline.trim();
        meta.deadline = derivedSubmissionDeadline || effectiveAnnouncementEnd;
        // 采购文件下载时间：区间入 downloadPeriod（两门户芯片按裸字符串渲染），止点入
        // downloadDeadline（后端 B-009 取单点，勿写区间）；有公示起止才覆盖——旧草稿起止为空
        // 只落止点会丢区间（2026-10-12 实录）。
        const dlStart = (finalDraft as Record<string, string>).announcementStart || '';
        if (dlStart && effectiveAnnouncementEnd) {
          meta.downloadPeriod = `${toChineseDateTime(dlStart)} 至 ${toChineseDateTime(effectiveAnnouncementEnd)}`;
          meta.downloadDeadline = toChineseDateTime(effectiveAnnouncementEnd);
        } else if (effectiveAnnouncementEnd && !meta.downloadDeadline) {
          meta.downloadDeadline = toChineseDateTime(effectiveAnnouncementEnd);
        }
      }
      // 下载方式已删除（统一免费下载）——保留 'free' 写入以兼容旧元数据消费方
      if (category === 'procurement_document' && officialTender) {
        meta.downloadMode = 'free';
      }
      // 流标/中标公告：公示期限写入 metadata（详情页公示期芯片消费）+ 直供显示窗口止点；
      // 2026-11-06 用户裁定改为起止选择（与采购公告同款）——芯片文案取所选区间，缺省兜底发布基准+3 天
      if (category === 'winning_bid' || category === 'failed_bid') {
        meta.publicityPeriod = publicityPeriodText(
          (draft as Record<string, string>).announcementStart,
          effectiveAnnouncementEnd,
          publishTiming === 'scheduled' && scheduledDate ? new Date(scheduledDate) : undefined,
        );
        // metadata.objection 不再写入（2026-12-04）：三门户 WIN_BID_NOTICE 关键信息表
        // 无「异议渠道」行，写了无展示面；异议渠道载体=澄清说明的异议部分（objectionContact）
      }
      // 发布前查重：同标题或同项目同类型已发布公告 → 提示确认（流标重发等场景可确认后继续）
      // 经办人确认替换的待发定时公告（2026-11-24 用户裁定）——确认后随建行请求提交
      let supersedePendingIds: string[] = [];
      try {
        const dup = await checkAnnouncementDuplicate({
          title,
          relatedProjectCode: project?.projectCode || undefined,
          type: announcementType,
          // 变更/补遗按轮次区分互斥：同项目不同轮次的变更公告是合法并存
          changeRound: (finalDraft as Record<string, string>).changeRound,
        });
        // 待发定时草稿（2026-11-24 生产实录：同项目两次「确认发布」各建一条定时草稿、到点各发一条）：
        // 同项目同类型还有一条在等定时发布——后端默认拒绝本次发布，经办人在此确认后才替换
        const pendingDup = dup.pending ?? [];
        if (pendingDup.length > 0) {
          const okReplace = await confirmDialog({
            title: '已有定时待发的同类公告',
            message: `已有 ${pendingDup.length} 条定时待发的同类公告：\n\n${pendingScheduledDuplicateLines(pendingDup).join('\n\n')}\n\n继续发布将替换上述公告：旧公告移入回收站，不再定时发出，以本次发布为准。`,
            confirmText: '替换并发布',
            cancelText: '返回检查',
            danger: true,
          });
          if (!okReplace) return;
          supersedePendingIds = pendingDup.map((p) => p.id);
        }
        if (dup.matches.length > 0) {
          // 命中行排版（2026-11-16 用户裁定：分行结构化——标题一行、属性一行括注）。
          // 弹窗正文 whitespace-pre-line：换行保留、行首空格折叠——缩进用「（…）」括注行表达层级
          const dupLines = dup.matches.map((m) => {
            const when = m.publishDate ? `${new Date(m.publishDate).toLocaleDateString('zh-CN')} 发布` : '未发布';
            const statusTxt = m.status === 'PUBLISHED' ? '已发布' : '已归档';
            const md = (m.metadata ?? {}) as Record<string, unknown>;
            const fmtDup = (v: unknown) => {
              const d = v ? new Date(String(v)) : null;
              return d && !Number.isNaN(d.getTime())
                ? d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
                : '';
            };
            const startTxt = fmtDup(md.announcementStart);
            const endTxt = fmtDup(md.publicityEnd);
            const periodTxt = startTxt && endTxt
              ? `${startTxt} 至 ${endTxt}`
              : startTxt ? `${startTxt} 起` : endTxt ? `至 ${endTxt}` : '';
            const period = periodTxt
              ? `公告起止 ${periodTxt}`
              : typeof md.publicityPeriod === 'string' && md.publicityPeriod.trim()
                ? `公告起止 ${md.publicityPeriod}`
                : '';
            // 属性段：仅收录有值项，「｜」分隔——避免「至 —」空占位
            const attrs = [
              m.relatedProjectCode?.trim() ? `编号 ${m.relatedProjectCode}` : '',
              period,
              `${when} · ${statusTxt}`,
            ].filter(Boolean).join(' ～ ');
            return `· ${m.title}\n（${attrs}）`;
          }).join('\n\n');
          const okDup = await confirmDialog({
            title: '疑似重复发布',
            message: `检出 ${dup.matches.length} 条内容相同/相关的公告：\n\n${dupLines}\n\n确认仍要发布？`,
            confirmText: '仍要发布',
            cancelText: '返回检查',
            danger: true,
          });
          if (!okDup) return;
        }
      } catch {
        /* 查重失败不阻断发布 */
      }
      // A3（GB/T 43711 7.2.2.5）：即时发布前做公告要素预检——警告不阻断，由经办确认放行。
      // 类型闸（2026-10-30）：要素清单是**采购公告**的法定要素，流标/中标公告不检
      // （实录：流标公告发布被误报「直接采购理由缺失」——要素语义错配的无效提醒）
      const status: AnnouncementStatus = publishTiming !== 'now' ? 'DRAFT' : 'PUBLISHED';
      if (status === 'PUBLISHED' && announcementType === 'BID_NOTICE') {
        try {
          const { warnings } = await previewBidNoticeChecklist({
            type: announcementType,
            title,
            content: textContent.trim() || title,
            metadata: meta as Record<string, any>,
            relatedProjectCode: project?.projectCode || undefined,
          });
          if (warnings.length > 0) {
            const lines = warnings.map(w => `· ${w.item}（${w.clause}）：${w.message}`).join('\n');
            const okToPublish = await confirmDialog({
              title: '公告要素缺失提醒',
              message: `检出 ${warnings.length} 项公告要素缺失：\n${lines}\n\n确认仍要发布？`,
              confirmText: '仍要发布',
              cancelText: '返回修改',
              danger: true,
            });
            if (!okToPublish) return;
          }
        } catch {
          /* 预检失败不阻断发布（dry-run 尽力而为） */
        }
      }
      const saved = await createAnnouncement({
        title,
        content,
        type: announcementType,
        summary: draftRecord.projectOverview?.slice(0, 100) || '',
        status,
        publishDate: publishTiming === 'now' ? new Date().toISOString() : undefined,
        // 公示截止直供（2026-11-06；2026-11-13 扩变更公告）：流标/中标/变更所选止点 →
        // 后端 publicityEnd（公开端显示窗口）；定时发布传定时时刻（服务端按 publishDate 校验止点晚于发布）
        ...((category === 'winning_bid' || category === 'failed_bid' || category === 'change_notice') && effectiveAnnouncementEnd
          ? { publicityEnd: new Date(effectiveAnnouncementEnd).toISOString() }
          : {}),
        metadata: meta,
        relatedProjectCode: project?.projectCode || undefined,
        ...(supersedePendingIds.length > 0 && { supersedePendingScheduledIds: supersedePendingIds }),
      });
      // 替换结果不静默（2026-11-24）：旧公告已入回收站，经办人须知道
      const replacedPending = !!saved.supersededPendingScheduledIds?.length;
      // 联动失败不静默（2026-10-30）：流标公告发布但置 ABORTED 未完成时，收尾决策向导
      // 会撞 BID_NOT_ABORTED——发布时刻就把服务端警示亮出来
      if (saved.projectSyncWarning) toast.error(saved.projectSyncWarning);
      const id = saved.id;
      setAnnId(id);
      // 「发布时」模式回填（2026-11-13 二轮裁定「点击了发布之后，再将时间填入回去」）：
      // 表单与缓存草稿写入以本次发布时刻定值的起止——重开向导看到的就是真实发布时刻
      if (publishAtFinal) {
        setDraft(finalDraft);
        if (project) saveWizardState(project.id, category, { draft: finalDraft as Record<string, string> });
      }

      // 4. 把生成的公告 docx 上传到项目 PUBLIC_ANNOUNCEMENT 阶段
      try {
        const docFile = new File([blob], fileName, {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        });
        const uploaded = await uploadProjectStageAttachment(project!.id, 'PUBLIC_ANNOUNCEMENT', docFile, undefined, {
          onProgress: (l, t) => setPubUp({ label: fileName, pct: t > 0 ? Math.round((l / t) * 100) : 0 }),
        });
        onStageAttachmentUploaded?.(uploaded);
      } catch (e) {
        toast.error(`公告文件上传到阶段失败：${(e as Error).message}`);
      }

      // 5. 其他附件（采购文件引用已由后端 P1b 根据 selectedTenderObjectKey 自动生成加密采购文件，不重复放附件）
      await uploadPendingFiles(id);

      const doneText = publishTiming === 'now' ? '已发布' : publishTiming === 'announcement_start' ? '已设定按公示期限起始时间发布' : '已保存为定时发布';
      // 替换结果并进最终这条提示（2026-11-24 浏览器验收）：单独弹一条会被随后弹出的成功提示盖住，
      // 经办人看不到「已替换」
      toast.success(replacedPending ? `已替换此前定时待发的公告，旧公告已移入回收站；本次${doneText}` : doneText);
      // 流标公告定时待发（2026-12-02）：到点发布前流标不生效——不能说「即将进入收尾决策」，
      // 收尾决策向导也不开（重开必撞「尚未流标」闸）；项目管理详情的定时待发提示条接管状态展示
      if (category === 'failed_bid') {
        toast.info(publishTiming === 'now'
          ? '流标公告已发布，即将进入收尾决策'
          : '流标公告已定时：到点自动发布并完成流标后，方可在项目管理中继续采购或终止收尾');
      }
      onPublished({
        id,
        ...(publishTiming !== 'now' && healedSchedule.value ? { scheduledAt: healedSchedule.value } : {}),
        // 公告最终稿开标时间（空串=清空未填）：发布优先补登记以此对齐多位一体联动
        finalBidOpeningTime: ((draft ?? {}) as Record<string, string>).bidOpeningTime?.trim() || '',
      });
      onClose();
    } catch (e) {
      toast.error(userFacingMessage(e, '发布失败'));
    } finally {
      setBusy(false);
    }
  };

  if (!isOpen || !project) return null;

  return (
    <div className="fixed inset-0 z-[500] flex flex-col">
      <div
        className="absolute inset-0"
        style={{ background: 'oklch(0.975 0.012 258 / 0.72)', backdropFilter: 'blur(5px)' }}
        onClick={onClose}
      />
      <div
        className="relative z-10 mx-5 my-5 flex flex-1 flex-col overflow-hidden rounded-[28px]"
        style={{
          background: 'linear-gradient(170deg, oklch(1 0 0 / 0.94), oklch(0.988 0.005 258 / 0.62))',
          boxShadow:
            'inset 0 1px 0 oklch(1 0 0 / 0.88), 3px 4px 16px oklch(0.46 0.07 258 / 0.18), -3px -3px 10px oklch(1 0 0 / 0.94)',
        }}
      >
        {/* Header */}
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-6 py-4"
          style={{
            background: 'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.975 0.006 258 / 0.58) 60%)',
            borderBottom: '1px solid oklch(0.6 0.04 258 / 0.14)',
          }}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[11px]"
              style={{
                background: 'color-mix(in oklch, var(--accent-soft) 45%, transparent)',
                boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 4px oklch(0.55 0.03 258 / 0.1)',
              }}
            >
              <Megaphone size={17} className="text-[var(--accent)]" />
            </div>
            <div className="min-w-0">
              <div className="text-[0.92rem] font-semibold tracking-[-0.02em] text-[var(--foreground)] truncate">
                公告制作与发布
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">
                Step {step}/3 · {project.title}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <span
              className={[
                'text-xs font-semibold',
                step === 1 ? 'text-[var(--accent)]' : 'text-[var(--muted-foreground)]',
              ].join(' ')}
            >
              ● 公告制作
            </span>
            <span className="text-[var(--muted-foreground)]">→</span>
            <span
              className={[
                'text-xs font-semibold',
                step === 2 ? 'text-[var(--accent)]' : 'text-[var(--muted-foreground)]',
              ].join(' ')}
            >
              ○ 发布配置
            </span>
            <span className="text-[var(--muted-foreground)]">→</span>
            <span
              className={[
                'text-xs font-semibold',
                step === 3 ? 'text-[var(--accent)]' : 'text-[var(--muted-foreground)]',
              ].join(' ')}
            >
              ○ 预览确认
            </span>
            <button type="button" onClick={onClose} className="neu-btn-soft !p-2">
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div
          className="flex-1 min-h-0 overflow-y-auto px-6 py-5"
          style={{
            background: 'oklch(0.975 0.012 258 / 0.32)',
            boxShadow: 'inset 2px 3px 8px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55)',
          }}
        >
          {loading ? (
            <div className="flex min-h-[300px] flex-col items-center justify-center gap-4">
              <Loader2 size={24} className="animate-spin text-[var(--muted-foreground)]" />
              {aiFill ? (
                <div className="w-full max-w-[320px] space-y-2.5">
                  <div className="text-center text-sm font-semibold text-[var(--foreground)]">
                    正在智能生成中标公告内容 {aiFill.done}/{aiFill.steps.length}
                  </div>
                  {aiFill.steps.map((s, i) => (
                    <div key={s} className="flex items-center gap-2.5">
                      {i < aiFill.done ? (
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_oklch,var(--success)_16%,transparent)] text-[var(--success)]">✓</span>
                      ) : (
                        <Loader2 size={16} className="shrink-0 animate-spin text-[var(--accent)]" />
                      )}
                      <span className={`text-xs ${i < aiFill.done ? 'text-[var(--muted-foreground)]' : 'font-semibold text-[var(--foreground)]'}`}>{s}</span>
                    </div>
                  ))}
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[color-mix(in_oklch,var(--muted-foreground)_12%,transparent)]">
                    <div className="h-full rounded-full bg-[var(--accent)] transition-all duration-500" style={{ width: `${(aiFill.done / aiFill.steps.length) * 100}%` }} />
                  </div>
                </div>
              ) : (
                <span className="ml-3 text-sm text-[var(--muted-foreground)]">
                  正在加载项目采购数据...
                </span>
              )}
            </div>
          ) : !tenderType ? (
            <div className="flex min-h-[300px] items-center justify-center text-sm text-[var(--muted-foreground)]">
              无法识别采购方式对应的招标文件类型，请确认项目采购方式。
            </div>
          ) : step === 1 ? (
            <AnnouncementDialog
              isOpen
              tenderType={tenderType}
              tenderDraft={tenderDraftForDialog}
              selectedMeta={selectedMeta!}
              onClose={onClose}
              embedded
              initialCategory={category}
              initialDraft={draft}
              onDraftChange={handleDraftChange}
              project={project}
            />
          ) : step === 3 ? (
            /* Step 3: 预览确认——左=门户发布效果预览（2026-09-27 用户裁定：复刻信息门户公告
               详情版式而非 docx），右=配置摘要 + 引用文件预览（默认折叠）；确认发布复用预览产物 */
            preview ? (() => {
              const dr = (draft ?? {}) as Record<string, string>;
              // 摘要取数与 handlePreview/handlePublish 同口径（2026-11-23 修复）：「发布时」快捷件
              // （announcementStartAtPublish）会把公示期锚定到发布时刻、保时长平移——此前摘要两行
              // 读原始草稿字段，显示一键填充时的旧时刻，与左侧芯片（解析值）和实际发布行为分叉
              const spanPreview = resolvePublishAtStartSpan(
                dr,
                publishTiming === 'scheduled' && scheduledDate ? scheduledDate : undefined,
              );
              const effStart = spanPreview?.start ?? dr.announcementStart ?? '';
              const effEnd = spanPreview?.end ?? dr.announcementEnd ?? '';
              const summaryRows: Array<[string, React.ReactNode]> = [
                ['公告范围', '全部可见'],
              ];
              if (effStart || effEnd) {
                summaryRows.push(['公示期限（采购文件获取时间）', `${formatDateTimeDisplay(effStart)} 至 ${formatDateTimeDisplay(effEnd)}${spanPreview ? '（发布时刻起算·时长不变，以上为按当前时刻的演示值）' : ''}`]);
              }
              // 开标时间（2026-11-23 用户裁定：摘要增列、位列公示期限下方；发布时间行同日删除——起算方式见左侧发布时间标签）
              {
                const openTimeRaw = (preview.portal.meta as Record<string, unknown>).openTime;
                if (openTimeRaw) {
                  summaryRows.push(['开标时间', portalFormatMetaValue({ key: 'openTime', label: '开标时间', date: true }, openTimeRaw)]);
                }
              }
              if (category === 'procurement_document') {
                summaryRows.push(['引用采购文件', officialTender ? officialTender.fileName : '不引用（03 步骤未标记正式盖章版）']);
              }
              // 变更采购文件（2026-11-20）：变更公告的文件引用行（发布后旧文件禁下载并指回本公告）
              if (category === 'change_notice') {
                summaryRows.push(['引用采购文件', changeTender ? `${changeTender.fileName}（替换原采购文件）` : '不涉及采购文件变更']);
              }
              // 公告附件：芯片清单可点预览（2026-09-27 用户反馈：只显计数看不到传了什么，
              // 再反馈要能预览）——附件为公开下载材料，发布后信息门户/公告中心/项目机会
              // 详情页均有附件下载区块（2026-10-28 口径；左栏发布效果预览保真不镜像该区块）
              summaryRows.push([
                '公告附件',
                pendingFiles.length > 0 ? (
                  <span className="flex flex-wrap gap-1.5">
                    {pendingFiles.map((f, idx) => (
                      <button
                        key={`${f.file.name}-${idx}`}
                        type="button"
                        onClick={() => setAttPreview(f)}
                        title={`预览 ${f.file.name}`}
                        className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg px-2 py-1 text-xs transition-colors hover:bg-[oklch(1_0_0/0.7)]"
                        style={{ background: 'oklch(1 0 0 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 1px 2px oklch(0.55 0.03 258 / 0.08)' }}
                      >
                        <FileText size={11} className="shrink-0 text-[var(--accent)]" />
                        <span className="truncate text-xs font-medium text-[var(--foreground)]">{f.title || f.file.name}</span>
                        <Eye size={11} className="shrink-0 text-[var(--muted-foreground)]" />
                      </button>
                    ))}
                  </span>
                ) : (
                  '无'
                ),
              ]);
              summaryRows.push(['发布后通知', notifyOnPublish ? '发送站内通知' : '不发送']);
              // 发布时间标签（门户详情页「发布时间」行同款格式）
              const publishTimeLabel = (() => {
                const fmtTs = (v: string) => new Date(v).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
                // 与摘要同口径（2026-11-23）：「发布时」快捷件下用解析后的演示时刻，不读原始草稿旧值
                if (publishTiming === 'announcement_start' && effStart) return fmtTs(effStart);
                if (publishTiming === 'scheduled' && scheduledDate) return fmtTs(scheduledDate);
                return fmtTs(new Date().toISOString());
              })();
              return (
                <div className="flex h-full min-h-[60vh] flex-col gap-4 lg:flex-row">
                  {/* 左：门户发布效果预览——发布后供应商在信息门户所见即此版式与内容 */}
                  <div
                    className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[16px]"
                    style={{ background: 'linear-gradient(170deg, oklch(1 0 0 / 0.94), oklch(0.988 0.005 258 / 0.62))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.88), 2px 3px 12px oklch(0.46 0.07 258 / 0.14)' }}
                  >
                    <div className="flex shrink-0 items-center gap-2 px-4 py-2.5" style={{ borderBottom: '1px solid oklch(0.6 0.04 258 / 0.12)' }}>
                      <Eye size={13} className="shrink-0 text-[var(--accent)]" />
                      <span className="truncate text-[13px] font-semibold text-[var(--foreground)]" title={preview.portal.title}>
                        {preview.portal.title}
                      </span>
                      <span className="ml-auto shrink-0 rounded-full bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--accent)]">
                        门户发布效果
                      </span>
                    </div>
                    <PortalAnnouncementPreview
                      title={preview.portal.title}
                      announcementType={preview.portal.announcementType}
                      meta={preview.portal.meta}
                      contentHtml={preview.portal.contentHtml}
                      publishTimeLabel={publishTimeLabel}
                      objectionContact={objectionContact}
                      objectionIsHtml={objectionContactHtml}
                    />
                  </div>

                  {/* 右：发布配置摘要 + 引用的正式盖章版采购文件预览 */}
                  <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pl-1">
                    <div
                      className="rounded-[16px] p-4"
                      style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)' }}
                    >
                      <div className="text-xs font-bold text-[var(--foreground)]">发布配置摘要</div>
                      <div className="mt-3 space-y-2">
                        {summaryRows.map(([k, v]) => (
                          <div key={k} className="flex items-baseline gap-3">
                            <span className="w-20 shrink-0 text-[11px] font-medium text-[var(--muted-foreground)]">{k}</span>
                            <span className="min-w-0 flex-1 break-all text-[13px] font-semibold leading-relaxed text-[var(--foreground)]">{v}</span>
                          </div>
                        ))}
                      </div>
                      <p className="mt-2.5 text-[11px] leading-relaxed text-[var(--muted-foreground)]">
                        请先核对左侧发布效果与公告内容；点击「确认发布」后，系统按上述配置发布，并将公告文件（docx）归档至项目「{tenderDocumentLabel(project?.procurementMethod) === '招标文件' ? '招标公告公示' : '采购公告公示'}」阶段。
                        公告附件为公开材料，发布后可在信息门户、供应商公告中心及「项目机会」的公告详情页下载；{tenderDocumentLabel(project?.procurementMethod)}仍仅在「项目机会」提供。
                      </p>
                    </div>

                    {category === 'procurement_document' && (
                      officialTender ? (
                        /* 引用文件预览默认折叠（2026-09-27 用户裁定）——点击头部展开/收起 */
                        <div
                          className="flex flex-col overflow-hidden rounded-[16px]"
                          style={{ background: 'linear-gradient(170deg, oklch(1 0 0 / 0.94), oklch(0.988 0.005 258 / 0.62))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.88), 2px 3px 12px oklch(0.46 0.07 258 / 0.14)' }}
                        >
                          <button
                            type="button"
                            onClick={() => setTenderPreviewOpen((v) => !v)}
                            className="flex w-full shrink-0 items-center gap-2 px-4 py-2.5 text-left transition-colors hover:bg-[oklch(1_0_0/0.4)]"
                            style={{ borderBottom: '1px solid oklch(0.6 0.04 258 / 0.12)' }}
                          >
                            <FileText size={13} className="shrink-0 text-[var(--accent)]" />
                            <span className="truncate text-[13px] font-semibold text-[var(--foreground)]" title={officialTender.fileName}>
                              {officialTender.fileName}
                            </span>
                            <span className="ml-auto shrink-0 rounded-full bg-[color-mix(in_oklch,var(--success)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--success)]">
                              正式盖章版
                            </span>
                            <ChevronDown
                              size={13}
                              className={`shrink-0 text-[var(--muted-foreground)] transition-transform ${tenderPreviewOpen ? 'rotate-180' : ''}`}
                            />
                            <span className="shrink-0 text-xs font-semibold text-[var(--muted-foreground)]">
                              {tenderPreviewOpen ? '收起' : '展开预览'}
                            </span>
                          </button>
                          {tenderPreviewOpen && (
                            <div className="h-[440px]">
                              <FilePreviewPane projectId={project.id} file={officialTender} />
                            </div>
                          )}
                        </div>
                      ) : (
                        <div
                          className="rounded-[16px] px-4 py-3 text-xs leading-relaxed text-[var(--muted-foreground)]"
                          style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)' }}
                        >
                          03「采购文件」步骤未标记正式盖章版——本公告不引用采购文件。
                        </div>
                      )
                    )}
                  </div>
                </div>
              );
            })() : (
              <div className="flex min-h-[300px] items-center justify-center text-sm text-[var(--muted-foreground)]">
                正在生成公告预览…
              </div>
            )
          ) : (
            /* Step 2: Publish Config */
            <div className="space-y-5">
              <h2 className="text-sm font-bold text-[var(--foreground)] flex items-center gap-2">
                <Send size={14} className="text-[var(--accent)]" /> 发布配置
              </h2>
              <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">以下配置已根据项目采购方式智能填入，可直接点击底部「预览并发布」进入版式核对；如需调整，修改后再预览。</p>

              {/* 公告范围 + 发布时间 — 同一行 */}
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              {/* Visibility —— 流标公告强制全员可见（不可选部分可见），隐藏选择器 */}
              {category === 'failed_bid' ? (
                <div className="flex flex-col rounded-[20px] p-5 space-y-3" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)' }}>
                  <div className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">公告范围</div>
                  <span className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--foreground)]">
                    <CheckCircle2 size={14} className="text-[var(--success)]" />
                    全部可见（流标公告强制公开）
                  </span>
                  <SunshineSyncRow
                    sunshineOn={sunshineOn}
                    sunshineConfig={sunshineConfig}
                    onToggle={handleSunshineToggle}
                    onOpenConfig={() => setSunshineModalOpen(true)}
                  />
                </div>
              ) : (
              <div className="flex flex-col rounded-[20px] p-5 space-y-3" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)' }}>
                <div className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">公告范围</div>
                {/* 固定全部可见（2026-11-11 用户裁定：「部分供应商可见」选项下线——
                    公告中心本体 2026-11-06 已先行删除，此处为项目发布向导侧收口） */}
                <div className="flex items-center justify-between gap-3">
                  <label className="flex items-center gap-2 text-sm text-[color:var(--foreground)]">
                    <input type="radio" checked readOnly className="accent-[var(--accent)]" />
                    全部可见
                  </label>
                  <span className="text-[10px] leading-tight text-[var(--muted-foreground)]">公告对全部入库供应商可见</span>
                </div>
                <SunshineSyncRow
                  sunshineOn={sunshineOn}
                  sunshineConfig={sunshineConfig}
                  onToggle={handleSunshineToggle}
                  onOpenConfig={() => setSunshineModalOpen(true)}
                />
              </div>
              )}

              {/* ★ 异议联系方式（2026-09-11，取代原「法定时限」勾选）：源自澄清说明配置，
                  发布时快照写入 metadata.objectionContact，信息门户公告详情页单独展示 */}
              <div className="rounded-[20px] p-5" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)' }}>
                <div className="flex items-center justify-between gap-3">
                  <div className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">异议联系方式</div>
                  <a
                    href="/clar-notice"
                    target="_blank"
                    rel="noreferrer"
                    className="text-[11px] font-semibold text-[var(--accent)] hover:underline"
                  >
                    在澄清说明中修改
                  </a>
                </div>
                {objectionContact.trim() ? (
                  <div className="mt-3 text-sm leading-relaxed text-[var(--foreground)]">
                    {objectionContactHtml ? (
                      <div className="rich-text-content" dangerouslySetInnerHTML={{ __html: objectionContact }} />
                    ) : (
                      <p className="whitespace-pre-wrap">{objectionContact}</p>
                    )}
                  </div>
                ) : (
                  <p className="mt-3 text-[11px] leading-relaxed text-[var(--muted-foreground)]">
                    尚未配置。请在「澄清说明」页面填写异议联系方式（如：对本公告内容有异议或疑问，请致电联系我们），
                    保存后重新打开本向导即可随公告发布并在公告详情页展示。
                  </p>
                )}
              </div>

              {/* ★ 中标公告公示期（2026-09-04）：发布后顺延 3 天异议期，与 BidProject A1 口径一致 */}
              {category === 'winning_bid' && (() => {
                const startFilled = publishTiming === 'announcement_start' && ((draft ?? {}) as Record<string, string>).announcementStart;
                const base = startFilled
                  ? new Date(((draft ?? {}) as Record<string, string>).announcementStart)
                  : publishTiming === 'scheduled' && scheduledDate ? new Date(scheduledDate) : new Date();
                const publicityEnd = new Date(base.getTime() + 3 * 86400000);
                const fmt = (d: Date) => `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
                return (
                  <div className="rounded-[20px] p-5" style={{ background: 'color-mix(in oklch, var(--success) 5%, oklch(1 0 0 / 0.48))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)' }}>
                    <div className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">公示期（异议期）</div>
                    <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2">
                      <span className="inline-flex items-center gap-2 text-sm">
                        <span className="text-[10px] font-bold text-[var(--muted-foreground)]">发布时间</span>
                        <span className="font-semibold text-[var(--foreground)] tabular-nums">{startFilled || (publishTiming === 'scheduled' && scheduledDate) ? fmt(base) : '发布后'}</span>
                      </span>
                      <span className="inline-flex items-center gap-2 text-sm">
                        <span className="text-[10px] font-bold text-[var(--muted-foreground)]">公示截止</span>
                        <span className="font-semibold text-[var(--success)] tabular-nums">{fmt(publicityEnd)}</span>
                      </span>
                    </div>
                    <p className="mt-3 text-[11px] leading-relaxed text-[var(--muted-foreground)]">
                      公示期为 3 天，自发布之日起算。供应商或其他利害关系人对中标结果有异议的，应在公示期内以书面形式向采购人提出。
                    </p>
                  </div>
                );
              })()}

              {/* 发布时间选择器已删除（2026-11-16 用户裁定）：公告发布时刻按
                  公示期限（起）执行——announcementStart 有值即 announcement_start 模式，
                  缺值立即发布；见下方派生 effect */}
              </div>

              {categoryConfig.showKeyTime && (() => {
                const dr = (draft ?? {}) as Record<string, string>;
                const pubStart = dr.announcementStart || '';
                const pubEnd = dr.announcementEnd || '';
                // 来源序与 buildCanonicalMeta 同口径（procurementTime 可能存过期推导值）
                const openTime = dr.bidOpeningTime || project?.bidOpeningTime || dr.procurementTime || '';
                const openTimeIso = openTime ? toDatetimeLocalValue(openTime) : '';
                // 标书投递截止 = 开标时间前 BID_DEADLINE_BEFORE_OPENING_MS 毫秒（10 分钟），由开标时间直接推导（不再单独编辑）
                const submissionDeadline = openTimeIso
                  ? msBeforeOpenTime(openTimeIso, BID_DEADLINE_BEFORE_OPENING_MS)
                  : bidSubmissionDeadline;
                return (
              /* 关键时间（红色标注：边框/标题/标签均为红色系） */
              <div className="rounded-[20px] p-5 space-y-4" style={{ background: 'oklch(0.98 0.012 25 / 0.45)', border: '1px solid oklch(0.6 0.17 25 / 0.42)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.14 25 / 0.12), -1px -1px 3px oklch(1 0 0 / 0.8)' }}>
                <div className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[oklch(0.52 0.19 25)]">关键时间</div>

                {/* 关键时间线（只读展示；投递截止与开标强相关，置于开标时间之前） */}
                <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
                  <div className="rounded-xl px-3 py-2.5" style={{ background: 'oklch(1 0 0 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                    <div className="text-[10px] font-semibold text-[oklch(0.55 0.15 25)] mb-1">公示期限（起）</div>
                    <div className="text-xs font-semibold text-[var(--foreground)]">{formatDateTimeDisplay(pubStart)}</div>
                  </div>
                  <div className="rounded-xl px-3 py-2.5" style={{ background: 'oklch(1 0 0 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                    <div className="text-[10px] font-semibold text-[oklch(0.55 0.15 25)] mb-1">公示期限（止）</div>
                    <div className="text-xs font-semibold text-[var(--foreground)]">{formatDateTimeDisplay(pubEnd)}</div>
                  </div>
                  <div className="rounded-xl px-3 py-2.5" style={{ background: 'oklch(0.96 0.025 25 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                    <div className="text-[10px] font-semibold text-[oklch(0.52 0.19 25)] mb-1">{`标书投递截止（开标前${DEADLINE_GAP_LABEL}）`}</div>
                    <div className="text-xs font-bold text-[oklch(0.5 0.2 25)]">{formatDateTimeDisplay(submissionDeadline)}</div>
                  </div>
                  <div className="rounded-xl px-3 py-2.5" style={{ background: 'oklch(0.96 0.025 25 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                    <div className="text-[10px] font-semibold text-[oklch(0.52 0.19 25)] mb-1">开标时间</div>
                    <div className="text-xs font-semibold text-[var(--foreground)]">{formatDateTimeDisplay(openTimeIso)}</div>
                  </div>
                </div>
              </div>
                );
              })()}

              {/* Toggles（2026-09-27 用户裁定：引用采购文件卡上移在前——核心关联文件先于附加选项） */}
              {categoryConfig.showFullToggles ? (
                <>
                  {/* 引用采购文件（2026-09-26 用户裁定）：采购公告固定引用 03 步标记的正式盖章版
                      采购文件——指针即真相，此处只读展示不可换选；未标记（历史项目）→ 不引用、照常发布 */}
                  {category === 'procurement_document' && (
                    <div
                      className="rounded-[20px] p-4"
                      style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)' }}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">引用采购文件</div>
                        {officialTender ? (
                          <span className="rounded-full bg-[color-mix(in_oklch,var(--success)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--success)]">正式盖章版</span>
                        ) : (
                          <span className="rounded-full bg-[color-mix(in_oklch,var(--warning)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--warning)]">未标记</span>
                        )}
                      </div>
                      <div className="mt-2 text-sm">
                        {officialTender ? (
                          <span className="break-all font-semibold text-[var(--foreground)]">{officialTender.fileName}</span>
                        ) : (
                          <span className="leading-relaxed text-[var(--muted-foreground)]">
                            03「采购文件」步骤尚未标记正式盖章版采购文件——本公告将不引用采购文件；如需引用，请先回到项目管理「采购文件」步骤完成标记。
                          </span>
                        )}
                      </div>
                      {officialTender && (
                        <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--muted-foreground)]">
                          公告发布后，供应商获取的采购文件即此正式盖章版（自动生成加密招标文件）；第三步预览中可展开核对该文件。
                        </p>
                      )}
                    </div>
                  )}

                  <div className="rounded-[20px] p-4" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)' }}>
                    <div className="flex flex-wrap items-center gap-6">
                      <label className="flex items-center gap-2 text-sm cursor-pointer">
                        <input
                          type="checkbox"
                          checked={attachOn}
                          onChange={(e) => setAttachOn(e.target.checked)}
                          className="accent-[var(--accent)]"
                        />
                        公告附件（补充材料，非采购文件）
                      </label>
                      <label className="flex items-center gap-2 text-sm cursor-pointer">
                        <input
                          type="checkbox"
                          checked={notifyOnPublish}
                          onChange={(e) => setNotifyOnPublish(e.target.checked)}
                          className="accent-[var(--accent)]"
                        />
                        发布后发送通知
                      </label>
                    </div>
                  </div>

                  {/* 下载方式区块已删除（2026-09-04）——采购文件统一免费下载，解密/付费占位移除 */}
                </>
              ) : (
                <div className="rounded-[20px] p-4" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)' }}>
                  <div className="flex flex-wrap items-center gap-6">
                    <label className="flex items-center gap-2 text-sm cursor-pointer">
                      <input
                        type="checkbox"
                        checked={attachOn}
                        onChange={(e) => setAttachOn(e.target.checked)}
                        className="accent-[var(--accent)]"
                      />
                      公告附件（补充材料，非采购文件）
                    </label>
                  </div>
                </div>
              )}

              {/* Attachment section — 本地暂存，发布时统一上传（ref 供勾选后滚动引导） */}
              {attachOn && (
                <div ref={attachSectionRef}>
                  <AttachmentSection
                    pendingFiles={pendingFiles}
                    onAdd={(file, title) => setPendingFiles((prev) => [...prev, { file, title }])}
                    onRemove={(idx) => setPendingFiles((prev) => prev.filter((_, i) => i !== idx))}
                    inputCls={inputCls}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-6 py-3.5"
          style={{
            background: 'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.975 0.006 258 / 0.58) 60%)',
            borderTop: '1px solid oklch(0.6 0.04 258 / 0.14)',
          }}
        >
          <span className="text-xs text-[var(--muted-foreground)]">
            {annId ? 'ID: ' + annId.slice(-8) : ''}
          </span>
          <div className="flex gap-3">
            {step === 1 ? (
              <button onClick={handleNext} disabled={!draft} className="neu-btn-primary !h-[34px] disabled:opacity-50">
                下一步 <ChevronRight size={14} />
              </button>
            ) : step === 2 ? (
              <>
                <button onClick={() => { setStep(1); if (project && draft && category) saveWizardState(project.id, category, { step: 1 }); }} type="button" className="neu-btn-soft !h-[34px]">
                  <ChevronLeft size={14} /> 上一步
                </button>
                <button
                  onClick={handlePreview}
                  disabled={busy}
                  className="neu-btn-primary !h-[34px] disabled:opacity-50"
                >
                  {busy ? <Loader2 size={14} className="animate-spin" /> : <Eye size={14} />}
                  {busy ? '生成预览...' : '预览并发布'}
                </button>
              </>
            ) : (
              <>
                <button onClick={() => setStep(2)} type="button" className="neu-btn-soft !h-[34px]">
                  <ChevronLeft size={14} /> 返回修改
                </button>
                <button
                  onClick={handlePublish}
                  disabled={busy}
                  className="neu-btn-primary !h-[34px] disabled:opacity-50"
                >
                  {busy ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                  {busy ? '处理中...' : publishTiming === 'scheduled' ? '确认定时发布' : '确认发布'}
                </button>
              </>
            )}
          </div>
          {/* 发布管线上传相位（2026-11-06 上传进度条）：当前文件名 + 水波条 */}
          {pubUp && (
            <UploadProgressRow label={pubUp.label} pct={pubUp.pct} className="mt-2" />
          )}
        </div>
      </div>

      {/* ★ 阳光采购平台发布配置弹窗（勾选同步后弹出；「配置发布内容」按钮常置可随时打开） */}
      {sunshineModalOpen && category && draft && (
        <SunshinePlatformDialog
          isOpen
          onClose={() => setSunshineModalOpen(false)}
          onSave={handleSunshineSave}
          category={category}
          project={project}
          draft={draft}
          visibility={visibility}
          operatorName={currentUserName}
        />
      )}

      {/* 公告附件本地预览（Step3 摘要芯片点开；z-[600] 盖过向导，Esc/蒙层/X 均只关本层） */}
      {attPreview && attPreviewUrl && (
        <div className="fixed inset-0 z-[600] flex flex-col">
          <div
            className="absolute inset-0"
            style={{ background: 'oklch(0.1 0.02 258 / 0.42)', backdropFilter: 'blur(4px)' }}
            onClick={() => setAttPreview(null)}
          />
          <div
            className="relative z-10 mx-5 my-5 flex flex-1 flex-col overflow-hidden rounded-[24px]"
            style={{
              background: 'linear-gradient(170deg, oklch(1 0 0 / 0.97), oklch(0.99 0.003 258 / 0.72))',
              boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.9), 4px 5px 18px oklch(0.45 0.07 258 / 0.2), -2px -2px 8px oklch(1 0 0 / 0.9)',
            }}
          >
            <div className="flex shrink-0 items-center justify-between gap-3 px-6 py-3.5" style={{ borderBottom: '1px solid oklch(0.6 0.04 258 / 0.14)' }}>
              <div className="flex min-w-0 items-center gap-2.5">
                <div
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px]"
                  style={{ background: 'color-mix(in oklch, var(--accent-soft) 45%, transparent)' }}
                >
                  <FileText size={17} className="text-[var(--accent)]" />
                </div>
                <div className="min-w-0">
                  <div className="truncate text-[0.92rem] font-semibold text-[var(--foreground)]">
                    {attPreview.title || attPreview.file.name}
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">
                    {attPreview.file.name} · 公告附件（发布时上传）
                  </div>
                </div>
              </div>
              <button type="button" onClick={() => setAttPreview(null)} className="neu-btn-xs"><X size={16} /></button>
            </div>
            <div className="min-h-0 flex-1">
              <FilePreviewPane
                projectId={project.id}
                file={{
                  fileName: attPreview.file.name,
                  objectKey: '',
                  mimeType: attPreview.file.type,
                  fileSize: attPreview.file.size,
                }}
                urlOverride={attPreviewUrl}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}


function AttachmentSection({
  pendingFiles,
  onAdd,
  onRemove,
  inputCls,
}: {
  pendingFiles: Array<{ file: File; title: string }>;
  onAdd: (file: File, title: string) => void;
  onRemove: (index: number) => void;
  inputCls: string;
}) {
  const [attTitle, setAttTitle] = useState('');

  const onSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    // 附件统一限制（2026-10-19）：100MB + 9 扩展白名单
    const err = validateAttachmentFile(f);
    if (err) { toast.error(err); e.target.value = ''; return; }
    onAdd(f, attTitle);
    setAttTitle('');
    e.target.value = '';
  };

  return (
    <div className="rounded-xl border border-[var(--border)] p-4">
      <div className="text-xs font-bold text-[var(--accent-strong)] mb-3">
        公告附件·补充材料（公开可下载 · 发布时上传 · 非采购文件本体）
      </div>
      <div className="space-y-3">
        <div className="flex gap-2">
          <input
            value={attTitle}
            onChange={(e) => setAttTitle(e.target.value)}
            placeholder="附件标题（可选）"
            className={inputCls + ' flex-1'}
          />
          <label className="neu-btn-primary cursor-pointer whitespace-nowrap">
            <Upload size={14} />
            上传公告附件
            <input type="file" className="hidden" accept={ATTACHMENT_ACCEPT} onChange={onSelect} />
          </label>
        </div>
        {pendingFiles.length === 0 ? (
          <p className="text-xs text-[var(--muted-foreground)]">暂无附件</p>
        ) : null}
        <p className="text-[11px] text-[var(--muted-foreground)]">{ATTACHMENT_HINT}</p>
        {pendingFiles.length > 0 && (
          pendingFiles.map((item, idx) => (
            <div
              key={idx}
              className="flex items-center justify-between rounded-lg border border-[var(--border)] px-3 py-2"
            >
              <div>
                <div className="text-sm font-semibold">{item.title || item.file.name}</div>
                <div className="text-xs text-[var(--muted-foreground)]">
                  {item.file.name} · {(item.file.size / 1024).toFixed(0)} KB
                </div>
              </div>
              <button onClick={() => onRemove(idx)} className="neu-btn-xs is-danger">
                移除
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/** ★ 阳光采购平台同步行（2026-09-24）：公告范围卡的附加选项——与 全部可见/部分供应商可见 不互斥，
 *  所有公告类型常置展示；勾选即拉起配置弹窗，「配置发布内容」按钮任何时候可点 */
function SunshineSyncRow({
  sunshineOn,
  sunshineConfig,
  onToggle,
  onOpenConfig,
}: {
  sunshineOn: boolean;
  sunshineConfig: SunshinePublishConfig | null;
  onToggle: (on: boolean) => void;
  onOpenConfig: () => void;
}) {
  return (
    <>
      <div className="mt-3 flex items-center gap-2 border-t border-[oklch(0.6_0.04_258_/_0.1)] pt-3">
        <input
          type="checkbox"
          id="sunshine-sync"
          checked={sunshineOn}
          onChange={(e) => onToggle(e.target.checked)}
          className="accent-[var(--accent)]"
        />
        <label htmlFor="sunshine-sync" className="cursor-pointer text-sm">
          同步发布至阳光采购平台
        </label>
        <span
          className={[
            'rounded-[6px] px-2 py-0.5 text-[10px] font-bold',
            sunshineOn
              ? sunshineConfig
                ? 'bg-[color-mix(in_oklch,var(--success)_12%,transparent)] text-[var(--success)]'
                : 'bg-[color-mix(in_oklch,var(--warning)_12%,transparent)] text-[var(--warning)]'
              : 'bg-[color-mix(in_oklch,var(--muted-foreground)_12%,transparent)] text-[var(--muted-foreground)]',
          ].join(' ')}
        >
          {sunshineOn ? (sunshineConfig ? '已配置' : '待配置') : '未启用'}
        </span>
        <button type="button" onClick={onOpenConfig} className="neu-btn-xs ml-auto shrink-0">
          <CloudUpload size={11} />配置发布内容
        </button>
      </div>
      <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--muted-foreground)]">
        发布时同步推送本公告至天府阳光采购平台，并自动先推送招标基础信息。
      </p>
    </>
  );
}

/** Step3 左栏：门户发布效果预览——复刻信息门户公告详情页版式（标签/标题/发布时间/结构化
 *  芯片/AI 摘要占位/正文/异议联系方式），让经办在发布前看到门户实际呈现的内容与样式。 */
function PortalAnnouncementPreview({
  title,
  announcementType,
  meta,
  contentHtml,
  publishTimeLabel,
  objectionContact,
  objectionIsHtml,
}: {
  title: string;
  announcementType: string;
  meta: Record<string, unknown>;
  contentHtml: string;
  publishTimeLabel: string;
  objectionContact: string;
  objectionIsHtml: boolean;
}) {
  const typeMeta = PORTAL_TYPE_TAG[announcementType] ?? { tag: announcementType, color: '#5a6d8a' };
  // 项目编号上移标题下（2026-11-23 用户裁定）：不进关键信息芯片区——与两门户详情页同款
  const projectCode = String(meta.projectCode ?? '').trim();
  const fields = (PORTAL_META_FIELDS[announcementType] ?? []).filter((f) => {
    if (f.key === 'projectCode') return false;
    const v = meta[f.key];
    return v !== undefined && v !== null && v !== '';
  });
  const shortFields = fields.filter((f) => !f.area);
  const areaFields = fields.filter((f) => f.area);
  return (
    <div
      className="portal-announce-preview min-h-0 flex-1 overflow-y-auto"
      style={{ background: 'oklch(0.975 0.012 258)' }}
    >
      {/* 正文排版规则以 .portal-announce-preview 作用域注入（门户 .announcement-detail-content 同款） */}
      <style>{PORTAL_PREVIEW_CONTENT_CSS}</style>
      <div className="mx-auto max-w-[780px] px-6 py-8">
        {/* 玻璃内容卡（门户 .glass rounded-2xl p-8 同款） */}
        <div
          className="rounded-2xl p-8"
          style={{
            background: 'oklch(0.995 0.004 258 / 0.5)',
            backdropFilter: 'blur(20px) saturate(150%)',
            border: '1px solid oklch(0.65 0.05 258 / 0.35)',
            boxShadow: '0 8px 30px oklch(0.45 0.1 258 / 0.08), inset 0 1px 0 oklch(1 0 0 / 0.75)',
          }}
        >
          {/* 类型标签 */}
          <div className="mb-4 flex items-center gap-3">
            <span
              className="rounded-full px-3 py-1 text-xs font-semibold"
              style={{ color: typeMeta.color, backgroundColor: typeMeta.color + '18' }}
            >
              {typeMeta.tag}
            </span>
          </div>

          {/* 标题（门户黑体大标题同款） */}
          <h1
            className="mb-4 text-2xl font-black leading-snug text-[#18243a]"
            style={{ fontFamily: '"SimHei","黑体",sans-serif' }}
          >
            {title}
          </h1>

          {/* 元信息（项目编号与发布时间同行——2026-11-23 用户裁定：编号不与关键信息芯片混排） */}
          <div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-[#8a96aa]">
            {projectCode && (
              <span>项目编号 <span className="font-mono font-semibold tracking-tight text-[#064ea2]">{projectCode}</span></span>
            )}
            <span>发布时间：{publishTimeLabel}</span>
          </div>

          {/* 结构化元数据芯片 + 区块字段（标签色/格式化与门户一致） */}
          {(shortFields.length > 0 || areaFields.length > 0) && (
            <div className="mb-6 border-b border-[#e5ecf4] pb-6">
              {shortFields.length > 0 && (
                <div className="flex flex-wrap gap-x-5 gap-y-2.5">
                  {shortFields.map((f) => {
                    const isCode = f.key === 'projectCode' || f.key === 'docNo';
                    const isMoney = f.key === 'budget' || f.key === 'amount';
                    const labelColor = isCode ? '#064ea2' : isMoney ? '#18a56c' : f.date ? '#f5a623' : '#8a96aa';
                    const valueColor = isCode ? '#064ea2' : isMoney ? '#18a56c' : '#26364e';
                    return (
                      <span
                        key={f.key}
                        className="inline-flex items-center gap-2 rounded-lg px-3 py-1.5"
                        style={{ background: 'oklch(1 0 0 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 1px 2px oklch(0.55 0.03 258 / 0.08)' }}
                      >
                        <span className="text-[11px] font-bold tracking-wide" style={{ color: labelColor }}>{f.label}</span>
                        {/* 采购文件下载时间：区间（downloadPeriod）优先，止点（downloadDeadline）兜底——与四门户芯片同口径 */}
                        <span className="text-[13px] font-semibold" style={{ color: valueColor }}>{portalFormatMetaValue(f, f.key === 'downloadDeadline' ? (meta.downloadPeriod ?? meta.downloadDeadline) : meta[f.key])}</span>
                      </span>
                    );
                  })}
                </div>
              )}
              {areaFields.map((f) => (
                <div
                  key={f.key}
                  className="mt-3 rounded-lg px-4 py-3"
                  style={{ background: 'oklch(0.5 0.16 258 / 0.06)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}
                >
                  <span className="text-[11px] font-bold tracking-wide" style={{ color: '#064ea2' }}>{f.label}</span>
                  <p className="mt-1.5 whitespace-pre-wrap text-[14px] leading-relaxed" style={{ color: '#26364e' }}>
                    {String(meta[f.key])}
                  </p>
                </div>
              ))}
            </div>
          )}

          {/* AI 摘要占位（发布后由后端生成，预览提示该区块将存在） */}
          <div className="neu-card mb-6 p-5 opacity-70">
            <div className="mb-2 text-sm font-bold text-[#064ea2]">AI 摘要</div>
            <p className="text-[15px] leading-8 text-[#8a96aa]">发布后由 AI 自动生成，此处为占位预览。</p>
          </div>

          {/* 正文（渲染前归一——2026-10-30 纵深：兜生成端旧码/异常形态） */}
          <div
            className="announcement-detail-content text-[15px] leading-relaxed text-[#18243a]"
            dangerouslySetInnerHTML={{ __html: normalizeAnnouncementContentHtml(contentHtml, title) }}
          />

          {/* 异议联系方式（发布时自澄清说明快照，门户详情页同款展示） */}
          {objectionContact.trim() && (
            <div
              className="mt-8 rounded-2xl px-5 py-4"
              style={{ background: 'oklch(0.5 0.16 258 / 0.06)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5), inset -1px -1px 3px oklch(0.55 0.03 258 / 0.05)' }}
            >
              <div className="mb-2 flex items-center gap-2">
                <PhoneCall size={14} style={{ color: '#064ea2' }} />
                <span className="text-sm font-bold" style={{ color: '#064ea2' }}>异议联系方式</span>
              </div>
              {objectionIsHtml ? (
                <div className="text-[14px] leading-relaxed text-[#26364e]" dangerouslySetInnerHTML={{ __html: objectionContact }} />
              ) : (
                <p className="whitespace-pre-wrap text-[14px] leading-relaxed text-[#26364e]">{objectionContact}</p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
