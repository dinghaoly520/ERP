import { ConflictException } from '@nestjs/common';

/**
 * 同一字段已有待审批的变更时拒绝提交（2026-12-10 用户裁定「拦下重复提交」）。
 *
 * 全链路核验实录：可以反复提交同一字段，审批列表出现两套一样的记录，审批人要审两遍
 * （后提交的那条通过时用的还是最早的「原值」）。:3004 在确认前先查本人待审记录并点名拦下；
 * 这里是接口侧的硬闸——并发、绕过页面、旧缓存前端都挡得住。
 * 闸挂在门户控制器（先例：公告发布人编辑闸 announcement-authorship.util）：改资料变更的提交入口时
 * 须带着这把闸（读源码绊线见 change-request-duplicate.util.spec）。
 */
export async function assertNoPendingChange(
  prisma: { supplierChangeRecord: { findFirst: (args: unknown) => Promise<unknown> } },
  supplierId: string,
  fieldName: string,
): Promise<void> {
  const dup = await prisma.supplierChangeRecord.findFirst({
    where: { supplierId, fieldName, status: 'PENDING' },
    select: { id: true },
  });
  if (dup) {
    throw new ConflictException({ error: '该字段已有待审批的变更，请等待审批后再提交', code: 'CHANGE_ALREADY_PENDING' });
  }
}
