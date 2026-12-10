import { readFileSync } from 'fs';
import { stripComments } from '../../test/helpers/strip-comments';
import { assertNoPendingChange } from './change-request-duplicate.util';

/**
 * 同一字段已有待审批的变更时拒绝提交（2026-12-10 用户裁定「拦下重复提交」）。
 *
 * 同一个供应商有两条提交路由：:3005 直连的 `/supplier/:id/change-requests`（SupplierService）早就拦重复，
 * 门户用的 `/supplier-portal/change-requests`（SupplierPortalService）此前没有这道闸——全链路核验实录：
 * 门户可以反复提交同一字段，审批列表出现两套一样的记录，审批人要审两遍（后一条通过时用的还是最早的「原值」）。
 * 现在两条路由共用这一把尺：同一个错误码、同一句话（沿用直连路由既有的 DUPLICATE_PENDING_CHANGE）。
 */
describe('assertNoPendingChange — 同字段待审变更的接口闸', () => {
  const prismaOf = (pending: unknown) => ({
    supplierChangeRecord: { findFirst: jest.fn().mockResolvedValue(pending) },
  });

  it('该字段没有待审记录 → 放行；只查本供应商、本字段、待审状态', async () => {
    const prisma = prismaOf(null);
    await expect(assertNoPendingChange(prisma, 's1', 'region')).resolves.toBeUndefined();
    expect(prisma.supplierChangeRecord.findFirst).toHaveBeenCalledWith({
      where: { supplierId: 's1', fieldName: 'region', status: 'PENDING' },
      select: { id: true },
    });
  });

  it('该字段已有待审记录 → 400 DUPLICATE_PENDING_CHANGE（与直连路由既有的闸同码同话）', async () => {
    let caught: any;
    try { await assertNoPendingChange(prismaOf({ id: 'c1' }), 's1', 'region'); } catch (e) { caught = e; }
    expect(caught?.getStatus()).toBe(400);
    expect(caught?.response?.code).toBe('DUPLICATE_PENDING_CHANGE');
    expect(caught?.response?.error).toBe('该字段已有待审核的变更申请，请等待审核结果');
  });
});

describe('接线：两条提交路由都先过闸再落库，控制器不再各挂一道（读源码绊线）', () => {
  const portal = stripComments(readFileSync(`${__dirname}/../supplier-portal/supplier-portal.service.ts`, 'utf8'), { keepLines: true });
  const internal = stripComments(readFileSync(`${__dirname}/supplier.service.ts`, 'utf8'), { keepLines: true });
  const controller = stripComments(readFileSync(`${__dirname}/../supplier-portal/supplier-portal.controller.ts`, 'utf8'), { keepLines: true });

  /** 方法体：从签名起到下一个以两格缩进开头的成员声明之前 */
  const bodyOf = (src: string, signature: string) => {
    const at = src.indexOf(signature);
    expect(at).toBeGreaterThan(-1);
    const rest = src.slice(at + signature.length);
    const next = rest.search(/\n  (?:async |private |protected |public |\/\*\*|[a-zA-Z_]+\s*\(|@)/);
    return rest.slice(0, next < 0 ? undefined : next);
  };

  it('门户路由（:3004 走这条）：createChangeRequest 里先 assertNoPendingChange 再落库', () => {
    const body = bodyOf(portal, 'async createChangeRequest(supplierId: string, userId: string, dto: CreateChangeRequestDto) {');
    const guardAt = body.indexOf('await assertNoPendingChange(this.prisma, supplierId, dto.fieldName);');
    const createAt = body.indexOf('this.prisma.supplierChangeRecord.create({');
    expect(guardAt).toBeGreaterThan(-1);
    expect(createAt).toBeGreaterThan(guardAt);
  });

  it('直连路由：createChangeRequest 里过闸（同码）再落库', () => {
    const body = bodyOf(internal, 'async createChangeRequest(supplierId: string, userId: string, dto: CreateChangeRequestDto) {');
    const guardAt = body.indexOf('assertNoPendingChange(this.prisma, supplierId, dto.fieldName)');
    expect(guardAt).toBeGreaterThan(-1);
    expect(body.indexOf('this.prisma.supplierChangeRecord.create({')).toBeGreaterThan(guardAt);
  });

  it('门户控制器不再各挂一道（闸只有服务层这一处入口）', () => {
    expect(controller).not.toContain('assertNoPendingChange');
  });
});
