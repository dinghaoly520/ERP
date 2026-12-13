import { SupplierService } from './supplier.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { VerificationService } from '../verification/verification.service';
import { LlmService } from '../local-ai/llm.service';
import { CompanyScopeService } from '../company/company-scope';

/**
 * 社保参保人数变更审批（2026-12-10 注册第 5 步「企业信用」）：Supplier.socialInsuranceHeadcount 是 Int 列，
 * 变更记录 newValue 是字符串——审批应用须转整数（同 establishedDate 的 Date 转换先例）；
 * 审批时点再校验正整数（不信任提交时点与存量脏值），非法即整单回滚、不落半态。
 */
describe('SupplierService.approveChange(socialInsuranceHeadcount)——整数转换与审批时点校验', () => {
  let service: SupplierService;
  let prisma: any;
  let tx: any;

  const boot = async (newValue: string) => {
    tx = {
      supplierChangeRecord: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      supplier: { update: jest.fn().mockResolvedValue({}), findUnique: jest.fn().mockResolvedValue(null) },
      user: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}) },
    };
    prisma = {
      supplierChangeRecord: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cr1', supplierId: 's1', fieldName: 'socialInsuranceHeadcount', status: 'PENDING', newValue,
        }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const { Test } = await import('@nestjs/testing');
    const module = await Test.createTestingModule({
      providers: [
        { provide: CompanyScopeService, useValue: { resolveScope: jest.fn().mockResolvedValue({ all: true }), filter: jest.fn().mockReturnValue({}), assertInScope: jest.fn(), stampFor: jest.fn().mockResolvedValue({}) } },
        SupplierService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn().mockResolvedValue({}), sendToRole: jest.fn(), sendToUser: jest.fn(), resolveActionable: jest.fn().mockResolvedValue({}) } },
        { provide: 'REDIS_CLIENT', useValue: {} },
        { provide: LlmService, useValue: {} },
        { provide: VerificationService, useValue: {} },
      ],
    }).compile();
    service = module.get(SupplierService);
  };

  it('newValue "48" → 以数字 48 落列', async () => {
    await boot('48');
    await service.approveChange('cr1', 'u-admin');
    expect(tx.supplier.update).toHaveBeenCalledWith({
      where: { id: 's1' },
      data: { socialInsuranceHeadcount: 48 },
    });
  });

  it.each([['0'], ['-3'], ['1.5'], ['abc'], ['']])('脏值 %p → INVALID_HEADCOUNT，不写列', async (newValue) => {
    await boot(newValue);
    await expect(service.approveChange('cr1', 'u-admin')).rejects.toMatchObject({ response: { code: 'INVALID_HEADCOUNT' } });
    expect(tx.supplier.update).not.toHaveBeenCalled();
  });
});
