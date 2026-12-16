import { SupplierService } from './supplier.service';
import { buildSupplierResetCompanyWhere } from '../auth/supplier-reset-scope.util';

/**
 * 审批角标 resets 计数（审计第 6 处）：与供应商密码重置列表同一套公司条件——
 * 此前全量计数，他司供应商提了重置申请，本公司 staff 的角标会亮、点进去却是空表。
 */
describe('myPendingReviewCount — resets 计数与供应商重置列表同口径', () => {
  const mkPrisma = (meCompanyId: string | null = 'co-2'): any => ({
    user: { findUnique: jest.fn().mockResolvedValue({ companyId: meCompanyId }), count: jest.fn().mockResolvedValue(1) },
    supplier: { count: jest.fn().mockResolvedValue(0) },
    supplierChangeRecord: { count: jest.fn().mockResolvedValue(0) },
    passwordResetRequest: { count: jest.fn().mockResolvedValue(2) },
    supplierCompanyLink: { count: jest.fn().mockResolvedValue(0) },
  });
  // SupplierService 构造实参（prisma, notification, redis, llm, verification, companyScope）——myPendingReviewCount 仅用 prisma
  const newService = (prisma: any) => new (SupplierService as any)(prisma, null, null, null, null, null);

  it.each(['staff', 'leader'])('%s：只计本公司供应商的重置申请，条件与重置列表同源', async (role) => {
    const prisma = mkPrisma();

    const r = await newService(prisma).myPendingReviewCount({ sub: 'u1', role, username: 'x' } as any);

    expect(r.resets).toBe(2);
    expect(prisma.passwordResetRequest.count).toHaveBeenCalledWith({ where: { status: 'PENDING', ...buildSupplierResetCompanyWhere(['co-2']) } });
  });

  it('admin：全部供应商的重置申请（与重置列表一致，不按公司收窄）', async () => {
    const prisma = mkPrisma();

    const r = await newService(prisma).myPendingReviewCount({ sub: 'adm', role: 'admin', username: 'a' } as any);

    expect(r.resets).toBe(2);
    expect(prisma.passwordResetRequest.count).toHaveBeenCalledWith({ where: { status: 'PENDING', matchedUser: { is: { role: 'supplier' } } } });
  });

  it('未归属公司的内部账号：不计', async () => {
    const prisma = mkPrisma(null);

    const r = await newService(prisma).myPendingReviewCount({ sub: 'u1', role: 'staff', username: 'x' } as any);

    expect(r.resets).toBe(0);
    expect(prisma.passwordResetRequest.count).not.toHaveBeenCalled();
  });

  it('供应商角色：不查重置表', async () => {
    const prisma = mkPrisma();

    const r = await newService(prisma).myPendingReviewCount({ sub: 'u1', role: 'supplier', username: 'x' } as any);

    expect(r.resets).toBe(0);
    expect(prisma.passwordResetRequest.count).not.toHaveBeenCalled();
  });
});
