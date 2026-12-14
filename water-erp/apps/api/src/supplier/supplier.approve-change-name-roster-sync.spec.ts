import { SupplierService } from './supplier.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { VerificationService } from '../verification/verification.service';
import { LlmService } from '../local-ai/llm.service';
import { CompanyScopeService } from '../company/company-scope';

/**
 * 公司名称变更审批 → 名册快照同步（136x，2026-12-14）：
 * `BidSupplier` 唯一键仅 `[projectId, supplierName]`（无 supplierId 键），行内 supplierName 是
 * 邀请/回执时点的名字快照。approveChange 改名此前只同步 Supplier.name / normalizedName /
 * User.username，唯独不动名册快照——改名后：谈判下载闸按 `[projectId, 新名]` 查不到旧行
 * （403 误拦）、bid-document/邀请等「现名 upsert」落空造同 supplierId 重复行。
 * 修法：name 分支事务内 updateMany 名册快照（源头同步，后续现名 upsert 自然命中同一行）。
 */
describe('SupplierService.approveChange(name)——名册快照同步（136x）', () => {
  let service: SupplierService;
  let prisma: any;
  let tx: any;

  beforeEach(async () => {
    tx = {
      supplierChangeRecord: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      supplierPerformance: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }), create: jest.fn() },
      supplier: { update: jest.fn().mockResolvedValue({}), findUnique: jest.fn().mockResolvedValue({ userId: 'u-1' }) },
      user: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}) },
      bidSupplier: { updateMany: jest.fn().mockResolvedValue({ count: 3 }) },
    };
    prisma = {
      supplierChangeRecord: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cr1', supplierId: 's1', fieldName: 'name', status: 'PENDING',
          newValue: '四川新名字建设工程有限公司',
        }),
      },
      supplierPerformance: tx.supplierPerformance,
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
  });

  it('审批通过 → 事务内同步全部名册行的 supplierName 快照', async () => {
    const res = await service.approveChange('cr1', 'u-admin');
    expect(res).toEqual({ success: true });
    expect(tx.bidSupplier.updateMany).toHaveBeenCalledWith({
      where: { supplierId: 's1' },
      data: { supplierName: '四川新名字建设工程有限公司' },
    });
  });

  it('同步与字段应用同事务（事务外不碰名册）', async () => {
    await service.approveChange('cr1', 'u-admin');
    const txCalls = (prisma.$transaction as jest.Mock).mock.calls.length;
    expect(tx.bidSupplier.updateMany).toHaveBeenCalled();
    expect(txCalls).toBeGreaterThanOrEqual(1);
    // 名册同步只能出现在事务内——直连 prisma 上没有名册写点
    expect(prisma.bidSupplier).toBeUndefined();
  });

  it('名册刷名撞 [projectId, supplierName] 唯一键（P2002）→ 出可读 409 引导人工核对，不裸 500（136x 评审建议3）', async () => {
    const { Prisma } = await import('@prisma/client');
    tx.bidSupplier.updateMany.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }),
    );
    await expect(service.approveChange('cr1', 'u-admin')).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'ROSTER_NAME_SYNC_COLLISION' }),
    });
  });

  it('非 P2002 的同步错误原样上抛（同一错误对象透传），不被误转 409（136x 评审r2建议1）', async () => {
    const boom = new Error('db 抖动');
    tx.bidSupplier.updateMany.mockRejectedValue(boom);
    const err = await service.approveChange('cr1', 'u-admin').catch((e: unknown) => e);
    expect(err).toBe(boom);
  });
});
