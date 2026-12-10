import { SupplierPortalService } from './supplier-portal.service';

/**
 * 供应商门户「申请资料变更」·社保参保人数（2026-12-10 注册第 5 步「企业信用」）：
 * createChangeRequest（:3004 企业资料·基本资料）提交时点校验 newValue 为正整数——
 * 非法值当场拒收，不落一条注定审批失败的悬死记录。
 */
describe('SupplierPortalService 资料变更·社保参保人数', () => {
  let service: SupplierPortalService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      supplier: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'sup-1', userId: 'user-1', name: '测试供应商', status: 'APPROVED',
          isTemporary: false, companyId: null, socialInsuranceHeadcount: 36,
        }),
      },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      notification: { create: jest.fn().mockResolvedValue({}) },
      supplierChangeRecord: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'chg-1' }) }, // findFirst：同字段待审查重（默认无）
    };
    service = Object.create(SupplierPortalService.prototype) as SupplierPortalService;
    Object.assign(service, { prisma, notifications: undefined });
  });

  it('合法正整数 → 落变更记录（fieldLabel 服务端词表归一、原值取当前列值转串）', async () => {
    await service.createChangeRequest('sup-1', 'user-1', {
      fieldName: 'socialInsuranceHeadcount',
      fieldLabel: 'socialInsuranceHeadcount', // 裸英文 label 不信任——服务端词表恒中文
      newValue: '48',
      reason: '参保人数更新',
    });
    expect(prisma.supplierChangeRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        supplierId: 'sup-1',
        fieldName: 'socialInsuranceHeadcount',
        fieldLabel: '社保参保人数',
        oldValue: '36',
        newValue: '48',
        status: 'PENDING',
      }),
    });
  });

  it.each([
    ['0'], ['-3'], ['1.5'], ['abc'], [''], ['  '], ['36人'],
  ])('非法值 %p → INVALID_HEADCOUNT，不落记录', async (newValue) => {
    await expect(
      service.createChangeRequest('sup-1', 'user-1', { fieldName: 'socialInsuranceHeadcount', fieldLabel: '社保参保人数', newValue, reason: 'x' }),
    ).rejects.toMatchObject({ response: { code: 'INVALID_HEADCOUNT' } });
    expect(prisma.supplierChangeRecord.create).not.toHaveBeenCalled();
  });
});
