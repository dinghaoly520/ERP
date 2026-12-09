/**
 * 公开端白名单投影（2026-11-24 审计第 5 处，封 I3-1、I3-2）。
 * `publicList`、`getPublic`、`supplierList` 与标题壳四个出口都只出这里的字段——公告整行不再外发。
 * 纯函数：不依赖 Nest、Prisma、存储。门户新增展示字段时先加进白名单（public-projection.spec.ts 读门户源码做契约）。
 */

import { normalizePastedListText } from './metadata-list-format';

/** 两个门户「关键信息」字段表里的 41 个键，加表外直接读取的四个键：
 *  downloadPeriod、objectionContact（详情页直接读）；
 *  newOpenTime、newDeadline（存量补遗公告的调整后开标时间/递交截止——补遗字段表 2026-12-08 起读
 *  openTime/deadline，这两个键由两门户详情页兜底读取，旧公告还要显示，所以仍下发）。 */
export const PUBLIC_ANNOUNCEMENT_METADATA_KEYS: ReadonlySet<string> = new Set([
  'projectCode', 'relatedAnnouncementTitle', 'changes', 'newOpenTime', 'newDeadline', 'method', 'budget',
  'downloadDeadline', 'deadline', 'openTime', 'contact', 'downloadMode', 'requirements', 'applyDeadline',
  'documents', 'validUntil', 'title', 'winner', 'amount', 'period', 'publicityPeriod', 'objection',
  'bidder1Name', 'bidder1Price', 'bidderPriceMode', // bidderPriceMode：公示列模式（2026-12-08）——门户「中标价格」标签随列名（折扣比例/综合评分）
  // 多家中标（2026-12-08）：关键信息「中标供应商/中标价格」按 winner 行聚合——兄弟行与中标标记
  'bidder2Name', 'bidder2Price', 'bidder3Name', 'bidder3Price',
  'bidder1Winner', 'bidder2Winner', 'bidder3Winner',
  'remark', 'contractCode', 'supplierName', 'signedAt', 'result',
  'changeRound', 'sourceAnnouncement', 'changeReason', 'quality', 'experts', 'docNo', 'issuer',
  'effectiveDate', 'status', 'scope', 'impactScope', 'schedule', 'guide', 'support',
  'downloadPeriod', 'objectionContact',
]);

/** 已下线标题壳仍下发的 metadata 键：两个门户的提示页上方显示项目编号，门户首页卡片显示报名截止 */
export const SHELL_ANNOUNCEMENT_METADATA_KEYS: ReadonlySet<string> = new Set(['projectCode', 'deadline']);

export type PublicOfflinedReason = 'PUBLICITY_ENDED' | 'OFFLINED' | 'RECYCLED';

export interface PublicAttachment {
  id: string;
  title: string;
  fileAsset: { id: string; originalName: string; size: number; mimeType: string };
}

export interface PublicAnnouncement {
  id: string;
  title: string;
  type: string;
  status: string;
  summary: string | null;
  content: string;
  aiSummary: string | null;
  publishDate: unknown;
  publicityEnd: unknown;
  viewCount: number;
  relatedProjectCode: string | null;
  companyName: string | null;
  isTop: boolean;
  createdAt: unknown;
  attachments?: PublicAttachment[];
  metadata: Record<string, unknown>;
  titleOnly?: true;
  offlinedReason?: PublicOfflinedReason;
  /** 供应商视角列表另带：定向公告对被选供应商可见的标记 */
  visibility?: 'PUBLIC' | 'RESTRICTED';
}

export interface PublicProjectionOverrides {
  /** 调用方归一后的正文 */
  content?: string;
  visibility?: 'PUBLIC' | 'RESTRICTED';
}

type Row = Record<string, any>;

function pickMetadata(metadata: unknown, allowed: ReadonlySet<string>): Record<string, unknown> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(metadata as Record<string, unknown>)) {
    if (!allowed.has(key)) continue;
    const value = (metadata as Record<string, unknown>)[key];
    // 存量数据展示兜底（2026-12-02）：粘贴口已根治，存量连排序号在公开出口归一展示；
    // 非列表文本判不准一律原值（metadata-list-format 与录入侧同算法）
    out[key] = typeof value === 'string' ? normalizePastedListText(value) : value;
  }
  return out;
}

function projectAttachments(value: unknown): PublicAttachment[] {
  if (!Array.isArray(value)) return [];
  const out: PublicAttachment[] = [];
  for (const att of value as Row[]) {
    if (!att?.id || !att.fileAsset?.id) continue;
    const fa = att.fileAsset;
    out.push({
      id: att.id,
      title: String(att.title ?? ''),
      fileAsset: { id: fa.id, originalName: String(fa.originalName ?? ''), size: Number(fa.size ?? 0), mimeType: String(fa.mimeType ?? 'application/octet-stream') },
    });
  }
  return out;
}

/** 在投公告与标题壳共有的部分：不含附件（壳不带，在投公告另加） */
function projectBase(a: Row, overrides: PublicProjectionOverrides): PublicAnnouncement {
  const out: PublicAnnouncement = {
    id: a.id,
    title: a.title,
    type: a.type,
    status: a.status,
    summary: a.summary ?? null,
    content: overrides.content ?? a.content ?? '',
    aiSummary: a.aiSummary ?? null,
    publishDate: a.publishDate ?? null,
    publicityEnd: a.publicityEnd ?? null,
    viewCount: a.viewCount ?? 0,
    relatedProjectCode: a.relatedProjectCode ?? null,
    companyName: a.companyName ?? null,
    isTop: a.isTop === true,
    createdAt: a.createdAt ?? null,
    metadata: {},
  };
  if (overrides.visibility) out.visibility = overrides.visibility;
  return out;
}

export function projectForPublic(a: Row, overrides: PublicProjectionOverrides = {}): PublicAnnouncement {
  return {
    ...projectBase(a, overrides),
    attachments: projectAttachments(a.attachments),
    metadata: pickMetadata(a.metadata, PUBLIC_ANNOUNCEMENT_METADATA_KEYS),
  };
}

export function titleOnlyShellForPublic(
  a: Row,
  offlinedReason: PublicOfflinedReason,
  overrides: PublicProjectionOverrides = {},
): PublicAnnouncement {
  return {
    ...projectBase(a, overrides),
    content: '',
    summary: null,
    aiSummary: null,
    metadata: pickMetadata(a.metadata, SHELL_ANNOUNCEMENT_METADATA_KEYS),
    titleOnly: true,
    offlinedReason,
  };
}
