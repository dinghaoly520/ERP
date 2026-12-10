import { readFileSync } from 'fs';
import { stripComments } from '../../test/helpers/strip-comments';
import { assertNoPendingChange } from './change-request-duplicate.util';

/**
 * 同一字段已有待审批的变更时拒绝提交（2026-12-10 用户裁定「拦下重复提交」）。
 * 全链路核验实录：可以反复提交同一字段，审批列表出现两套一样的记录，审批人要审两遍
 * （后提交的那条通过时用的还是最早的「原值」）。:3004 在确认前先查本人待审记录并点名；
 * 这里是接口侧的硬闸（并发、绕过页面、旧缓存前端都挡得住）。
 */
describe('assertNoPendingChange — 同字段待审变更的接口闸', () => {
  const prismaOf = (pending: unknown) => ({
    supplierChangeRecord: { findFirst: jest.fn().mockResolvedValue(pending) },
  });

  it('该字段没有待审记录 → 放行', async () => {
    const prisma = prismaOf(null);
    await expect(assertNoPendingChange(prisma, 's1', 'region')).resolves.toBeUndefined();
    expect(prisma.supplierChangeRecord.findFirst).toHaveBeenCalledWith({
      where: { supplierId: 's1', fieldName: 'region', status: 'PENDING' },
      select: { id: true },
    });
  });

  it('该字段已有待审记录 → 409 CHANGE_ALREADY_PENDING', async () => {
    await expect(assertNoPendingChange(prismaOf({ id: 'c1' }), 's1', 'region'))
      .rejects.toMatchObject({ status: 409, response: { code: 'CHANGE_ALREADY_PENDING' } });
  });

  it('只看本供应商、本字段、待审状态——别的供应商或已处理记录不算', async () => {
    const prisma = prismaOf(null);
    await assertNoPendingChange(prisma, 's1', 'performances');
    expect(prisma.supplierChangeRecord.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { supplierId: 's1', fieldName: 'performances', status: 'PENDING' },
    }));
  });
});

describe('接线：门户控制器在调用服务之前先过闸（读源码绊线）', () => {
  const controller = stripComments(readFileSync(`${__dirname}/supplier-portal.controller.ts`, 'utf8'), { keepLines: true });
  it('change-requests 路由里先 assertNoPendingChange 再 createChangeRequest', () => {
    const at = controller.indexOf("@Post('change-requests')");
    const guardAt = controller.indexOf('await assertNoPendingChange(this.prisma, supplierId, dto.fieldName);', at);
    const serviceAt = controller.indexOf('return this.portalService.createChangeRequest(supplierId, req.user.sub, dto);', at);
    expect(guardAt).toBeGreaterThan(at);
    expect(serviceAt).toBeGreaterThan(guardAt);
  });
});
