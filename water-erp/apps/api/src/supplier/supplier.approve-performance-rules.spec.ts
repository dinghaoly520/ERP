import { SupplierService } from './supplier.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { VerificationService } from '../verification/verification.service';
import { LlmService } from '../local-ai/llm.service';
import { CompanyScopeService } from '../company/company-scope';

/**
 * 业绩变更审批（approveChange · performances）按「新增按注册口径、存量不强制」校验（2026-12-10 用户裁定）。
 * 此前审批只做最小校验（名称 + 有没有证明材料）。审批时点「存量」取变更记录的原值快照（提交时落）；
 * 没有快照的老记录判不出新增，只做最小校验。
 */
describe('SupplierService.approveChange(performances)——业绩变更口径', () => {
  let service: SupplierService;
  let prisma: any;
  let tx: any;

  const file = (kind: string, n = 1) => ({ name: `${kind || 'proof'}${n}.pdf`, url: `/f/${kind || 'proof'}${n}`, ...(kind ? { kind } : {}) });
  const full = (projectName: string) => ({
    projectName, clientName: '业主', contractAmount: '100 万元', signDate: '2025-01-01', description: '供货',
    proofFiles: [file('contract_first'), file('contract_toc'), file('contract_sign'), file('payment')],
  });
  const snapshotOf = (...names: string[]) => JSON.stringify(names.map((projectName) => ({ projectName, clientName: '', contractAmount: '', signDate: '', description: '', proofFiles: [] })));

  const boot = async (change: Record<string, unknown>) => {
    tx = {
      supplierChangeRecord: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      supplier: { update: jest.fn().mockResolvedValue({}), findUnique: jest.fn().mockResolvedValue({ userId: 'user-1' }) },
      supplierPerformance: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }), create: jest.fn().mockResolvedValue({}) },
      user: { update: jest.fn().mockResolvedValue({}) },
    };
    prisma = {
      ...tx,
      // admin 禁代审闸（2026-12-10）的审批人解析：null=非 admin，闸直通（本组只测业绩口径）
      user: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}) },
      supplierChangeRecord: {
        findUnique: jest.fn().mockResolvedValue({ id: 'cr1', supplierId: 's1', fieldName: 'performances', status: 'PENDING', ...change }),
      },
      notification: { create: jest.fn().mockResolvedValue({}), sendToRole: jest.fn(), sendToUser: jest.fn(), resolveActionable: jest.fn().mockResolvedValue({}), resolveActionableBySupplierName: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const { Test } = await import('@nestjs/testing');
    const module = await Test.createTestingModule({
      providers: [
        { provide: CompanyScopeService, useValue: { resolveScope: jest.fn().mockResolvedValue({ all: true }), filter: jest.fn().mockReturnValue({}), assertInScope: jest.fn(), stampFor: jest.fn().mockResolvedValue({}) } },
        SupplierService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: prisma.notification },
        { provide: 'REDIS_CLIENT', useValue: {} },
        { provide: LlmService, useValue: {} },
        { provide: VerificationService, useValue: {} },
      ],
    }).compile();
    service = module.get(SupplierService);
  };
  const rejectOf = async (change: Record<string, unknown>) => {
    await boot(change);
    let caught: any;
    try { await service.approveChange('cr1', 'reviewer-1'); } catch (e) { caught = e; }
    return { code: caught?.response?.code as string, error: caught?.response?.error as string };
  };

  it('新增业绩资料不齐 → 400 INVALID_PERFORMANCES 点名缺项，不写任何数据', async () => {
    const out = await rejectOf({
      oldValue: snapshotOf('存量甲', '存量乙'),
      newValue: JSON.stringify([{ projectName: '新增丙', proofFiles: [file('proof')] }]),
    });
    expect(out.code).toBe('INVALID_PERFORMANCES');
    expect(out.error).toBe('新增业绩「新增丙」还缺：业主/客户、合同金额、签订日期、业绩描述、合同首页、目录页、盖章签字页、银行汇款凭证或发票');
    expect(tx.supplierPerformance.deleteMany).not.toHaveBeenCalled();
    expect(tx.supplierPerformance.create).not.toHaveBeenCalled();
  });

  it('存量行原样保留 + 新增行资料齐全 → 通过，整表替换', async () => {
    await boot({
      oldValue: snapshotOf('存量甲', '存量乙'),
      newValue: JSON.stringify([{ projectName: '存量甲', proofFiles: [file('proof')] }, { projectName: '存量乙', proofFiles: [file('proof')] }, full('新增丙')]),
    });
    await service.approveChange('cr1', 'reviewer-1');
    expect(tx.supplierPerformance.deleteMany).toHaveBeenCalledWith({ where: { supplierId: 's1', recordType: 'performance' } });
    expect(tx.supplierPerformance.create).toHaveBeenCalledTimes(3);
  });

  it('删到下限以下（原有 2 项只剩 1 项）→ 拦', async () => {
    const out = await rejectOf({ oldValue: snapshotOf('存量甲', '存量乙'), newValue: JSON.stringify([{ projectName: '存量甲', proofFiles: [file('proof')] }]) });
    expect(out.code).toBe('INVALID_PERFORMANCES');
    expect(out.error).toBe('提交后须至少保留 2 项业绩');
  });

  it('汇款凭证单独一份不算证明材料（此前只看有没有证明材料）', async () => {
    const out = await rejectOf({ oldValue: snapshotOf('存量甲'), newValue: JSON.stringify([{ projectName: '存量甲', proofFiles: [file('payment')] }]) });
    expect(out.code).toBe('INVALID_PERFORMANCES');
    expect(out.error).toBe('业绩须包含证明材料，银行汇款凭证不作为证明材料');
  });

  it('没有原值快照的老记录：判不出新增，只做最小校验', async () => {
    const legacy = await rejectOf({ newValue: JSON.stringify([{ projectName: '乙项目', proofFiles: [] }]) });
    expect(legacy).toEqual({ code: 'INVALID_PERFORMANCES', error: '业绩须包含证明材料' });

    await boot({ newValue: JSON.stringify([{ projectName: '甲项目', proofFiles: [file('proof')] }]) });
    await service.approveChange('cr1', 'reviewer-1');
    expect(tx.supplierPerformance.create).toHaveBeenCalledTimes(1);
  });
});
