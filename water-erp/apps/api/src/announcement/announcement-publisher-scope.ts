import { BadRequestException } from '@nestjs/common';
import type { CompanyScope } from '../company/company-scope';

/**
 * 公告发布单位「/」（平台级公告，2026-12-08 用户裁定三项口径）：
 * ① admin 新建公告发布单位可选「/（适用所有公司）」或任意公司（代发）；
 * ② 平台级公告（companyId=null）:3005 非 admin **读面**可见（列表/统计/详情族 GET），
 *   **写面**仍拦——谁建归谁管，非 admin 对「/」公告只读；
 * ③ 展示端发布单位为空显示「/」。
 *
 * 供应商端（:3004 supplierList）与公开门户（:3002）本就含 companyId=null 的全员
 * 可见语义，不在此文件范围。未归属账号（__no_company__ 永假哨兵）不因平台级放宽。
 */

const NO_COMPANY_SENTINEL = '__no_company__';

/** 公告域读面公司过滤：非 admin = 本公司 ∪ 平台级(null)；admin 全量；未归属维持永假 */
export function announcementCompanyWhere(scope: CompanyScope): Record<string, unknown> {
  if (scope.all) return {};
  if (scope.companyIds.includes(NO_COMPANY_SENTINEL)) {
    return { companyId: { in: scope.companyIds } };
  }
  return { OR: [{ companyId: { in: scope.companyIds } }, { companyId: null }] };
}

/** :id 访问判定：platformReadable=true 为读端点（GET 族）——放行平台级；写端点默认拦 */
export function mayAccessAnnouncement(
  companyId: string | null | undefined,
  scope: CompanyScope,
  platformReadable: boolean,
): boolean {
  if (scope.all) return true;
  if (platformReadable && companyId == null) return true;
  return !!companyId && scope.companyIds.includes(companyId);
}

export interface PublisherStampInput {
  role?: string;
  platformWide?: boolean;
  publisherCompanyId?: string;
}

/**
 * create 归属快照三分支（2026-12-08）：仅 admin 尊重 dto 两字段，非 admin 传了
 * 一律忽略（防伪造，与公司选择器「传参忽略」先例同口径）——
 * - platformWide → 落空（companyId=null 平台级）
 * - publisherCompanyId → 按所选公司 stamp；公司不存在 400 PUBLISHER_COMPANY_NOT_FOUND
 * - 其余 → 登录人 stampFor 兜底（fallback，现状行为）
 */
export async function resolveCreateCompanyStamp(
  input: PublisherStampInput,
  fallback: () => Promise<{ companyId?: string; companyName?: string }>,
  findCompany: (id: string) => Promise<{ id: string; name: string } | null>,
): Promise<{ companyId?: string; companyName?: string }> {
  if (input.role === 'admin') {
    if (input.platformWide) return {};
    const pid = input.publisherCompanyId?.trim();
    if (pid) {
      const company = await findCompany(pid);
      if (!company) {
        throw new BadRequestException({
          error: '所选发布单位不存在，请刷新后重试',
          code: 'PUBLISHER_COMPANY_NOT_FOUND',
        });
      }
      return { companyId: company.id, companyName: company.name };
    }
  }
  return fallback();
}
