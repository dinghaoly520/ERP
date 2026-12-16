import type { Prisma, SupplierLinkStatus } from '@prisma/client';

/** 供应商主归属之外，已通过 / 已停用的公司关联也算在该公司视野内（口径同 SupplierScopeGuard） */
export const RESET_LINK_STATUSES: SupplierLinkStatus[] = ['APPROVED', 'DISABLED'];

/**
 * 供应商密码重置申请的「本公司供应商」条件（审计第 6 处）——供应商管理中心的重置列表与
 * 审批角标共用这一份：角标亮了，点进去才有东西可办。
 *
 * 口径同 SupplierScopeGuard：主归属（Supplier.companyId）在公司集内，或有已通过 / 已停用的
 * 公司关联（DISABLED 也放行——本公司停用关联后仍要能处理它的重置申请，否则卡死）。
 * companyIds 为 null = 不限公司（admin），只认供应商账号。
 */
export function buildSupplierResetCompanyWhere(companyIds: string[] | null): Prisma.PasswordResetRequestWhereInput {
  if (!companyIds) return { matchedUser: { is: { role: 'supplier' } } };
  const ids = [...companyIds];
  return {
    matchedUser: {
      is: {
        role: 'supplier',
        OR: [
          { supplier: { companyId: { in: ids } } },
          {
            supplier: {
              companyLinks: { some: { companyId: { in: ids }, status: { in: RESET_LINK_STATUSES } } },
            },
          },
        ],
      },
    },
  };
}

/** 审批单条申请时带出的供应商归属：主归属 + 公司集内已通过 / 已停用的关联（有即在公司视野内） */
export function resetSupplierCompanySelect(companyIds: string[]) {
  return {
    companyId: true,
    companyLinks: { where: { companyId: { in: companyIds }, status: { in: RESET_LINK_STATUSES } }, select: { id: true }, take: 1 },
  } satisfies Prisma.SupplierSelect;
}
