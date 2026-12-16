import { BadRequestException } from '@nestjs/common';

/** 资格条件条款确认稿入参（2026-12-11 资格条款流 spec）——发布向导携带、创建时归一落库 */
export interface QualificationClauseInput {
  content: string;
  origin: 'ai' | 'manual';
  isEdited?: boolean;
  aiOriginalContent?: string;
  sourceExcerpt?: string;
  sourcePage?: number;
}

/** 归一后的条款集（announcementQualificationClause 落库形状）——发布落库后不可变 */
export interface NormalizedQualificationClauseSet {
  clauses: Array<{
    id: string;
    content: string;
    origin: 'ai' | 'manual';
    isEdited: boolean;
    aiOriginalContent?: string;
    sourceExcerpt?: string;
    sourcePage?: number;
  }>;
  provenance?: Record<string, unknown>;
  confirmedById: string | null;
  confirmedAt: Date;
}

/** 仅首发采购公告（BID_NOTICE）可携带资格条款集 */
const QUALIFICATION_CLAUSE_TYPE = 'BID_NOTICE';
const QUALIFICATION_CLAUSE_MAX_COUNT = 100;
const QUALIFICATION_CLAUSE_MAX_LENGTH = 2000;

/** 公告创建前的资格条款归一：类型白名单 + 条数/空条/超长校验（建行前拒绝，不留孤儿条款行）。
 *  未携带（list 缺省或空数组）→ null（不落条款表）；归一含 trim、q1..qn 按序分配 id、
 *  origin 归一（非法值按 ai）、isEdited 布尔化、可选字段缺省省略、确认人/确认时间落值。 */
export function normalizeQualificationClausesForCreate(
  type: string,
  list: QualificationClauseInput[] | undefined,
  provenance: Record<string, unknown> | undefined,
  authorId: string | null | undefined,
): NormalizedQualificationClauseSet | null {
  if (!list || list.length === 0) return null;
  if (type !== QUALIFICATION_CLAUSE_TYPE) {
    throw new BadRequestException({
      error: '仅采购公告可携带资格条件条款，该公告类型不支持',
      code: 'QUALIFICATION_CLAUSES_NOT_APPLICABLE',
    });
  }
  if (list.length > QUALIFICATION_CLAUSE_MAX_COUNT) {
    throw new BadRequestException({
      error: `资格条件条款不能超过 ${QUALIFICATION_CLAUSE_MAX_COUNT} 条（本次 ${list.length} 条），请合并或删减后再提交`,
      code: 'QUALIFICATION_CLAUSES_TOO_MANY',
    });
  }
  const clauses = list.map((item, index) => {
    const content = String(item?.content ?? '').trim();
    if (!content) {
      throw new BadRequestException({
        error: `第 ${index + 1} 条资格条件条款内容不能为空，请填写或删除该条`,
        code: 'QUALIFICATION_CLAUSE_EMPTY',
      });
    }
    if (content.length > QUALIFICATION_CLAUSE_MAX_LENGTH) {
      throw new BadRequestException({
        error: `第 ${index + 1} 条资格条件条款超过 ${QUALIFICATION_CLAUSE_MAX_LENGTH} 字（当前 ${content.length} 字），请精简后再提交`,
        code: 'QUALIFICATION_CLAUSE_TOO_LONG',
      });
    }
    const origin: 'ai' | 'manual' = item?.origin === 'manual' ? 'manual' : 'ai';
    return {
      id: `q${index + 1}`,
      content,
      origin,
      isEdited: Boolean(item?.isEdited),
      ...(item?.aiOriginalContent != null && { aiOriginalContent: item.aiOriginalContent }),
      ...(item?.sourceExcerpt != null && { sourceExcerpt: item.sourceExcerpt }),
      ...(item?.sourcePage != null && { sourcePage: item.sourcePage }),
    };
  });
  return {
    clauses,
    ...(provenance !== undefined && { provenance }),
    confirmedById: authorId ?? null,
    confirmedAt: new Date(),
  };
}
