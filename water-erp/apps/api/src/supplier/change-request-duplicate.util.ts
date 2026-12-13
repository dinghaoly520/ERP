import { BadRequestException } from '@nestjs/common';

/**
 * 同一字段已有待审批的变更时拒绝提交（2026-12-10 用户裁定「拦下重复提交」）。
 *
 * 同一个供应商有两条提交路由：:3005 直连的 `/supplier/:id/change-requests`（SupplierService）早就拦重复，
 * 门户用的 `/supplier-portal/change-requests`（SupplierPortalService）此前没有——全链路核验实录：门户可以反复
 * 提交同一字段，审批列表出现两套一样的记录，审批人要审两遍（后一条通过时用的还是最早的「原值」）。
 * 两条路由共用这一把尺：错误码与文案沿用直连路由既有的 DUPLICATE_PENDING_CHANGE。
 * :3004 在确认前另有一道页面级的查重并按字段中文名点名（更早、更具体）；这里是接口侧的硬闸——
 * 并发、绕过页面、旧缓存前端都挡得住。改资料变更的提交入口时须带着它
 * （读源码绊线见 change-request-duplicate.util.spec）。
 */
export async function assertNoPendingChange(
  prisma: { supplierChangeRecord: { findFirst: (args: unknown) => Promise<unknown> } },
  supplierId: string,
  fieldName: string,
): Promise<void> {
  const dupPending = await prisma.supplierChangeRecord.findFirst({
    where: { supplierId, fieldName, status: 'PENDING' },
    select: { id: true },
  });
  if (dupPending) {
    throw new BadRequestException({ error: '该字段已有待审核的变更申请，请等待审核结果', code: 'DUPLICATE_PENDING_CHANGE' });
  }
}
