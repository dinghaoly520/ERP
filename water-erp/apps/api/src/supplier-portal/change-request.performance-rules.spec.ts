import { SupplierPortalService } from './supplier-portal.service';
import { SUPPLIER_CHANGE_FIELD_LABELS } from '../supplier/supplier-change-fields';

/**
 * 门户提交资料变更（:3004 入口）在接口侧的两道校验（2026-12-10 用户裁定）：
 * - 同字段已有待审变更 → 400 DUPLICATE_PENDING_CHANGE（与 :3005 直连路由同码同话；此前门户这条路由漏了）；
 * - 业绩变更按「新增按注册口径、存量不强制」校验（此前只靠页面把关，直接调接口仍能提交简略的新增业绩）。
 */
describe('SupplierPortalService.createChangeRequest — 重复提交拦截与业绩口径（接口侧）', () => {
  let service: SupplierPortalService;
  let prisma: any;
  const full = (projectName: string) => ({
    projectName, clientName: '业主', contractAmount: '100 万元', signDate: '2025-01-01', description: '供货',
    proofFiles: [
      { name: '合同首页·a.pdf', url: '/f/a', kind: 'contract_first' },
      { name: '目录页·b.pdf', url: '/f/b', kind: 'contract_toc' },
      { name: '盖章签字页·c.pdf', url: '/f/c', kind: 'contract_sign' },
      { name: '发票.pdf', url: '/f/p', kind: 'payment' },
    ],
  });
  const existing = (...names: string[]) => names.map((projectName) => ({ projectName }));

  beforeEach(() => {
    prisma = {
      supplier: { findUnique: jest.fn().mockResolvedValue({ id: 'sup-1', userId: 'user-1', name: '测试供应商', status: 'APPROVED', isTemporary: false, companyId: null }) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      notification: { create: jest.fn().mockResolvedValue({}) },
      supplierChangeRecord: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'chg-1' }) },
      supplierPerformance: { findMany: jest.fn().mockResolvedValue(existing('存量甲', '存量乙')) },
      supplierBankAccount: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = Object.create(SupplierPortalService.prototype) as SupplierPortalService;
    Object.assign(service, { prisma, notifications: undefined });
  });

  it('同字段已有待审记录 → 400 DUPLICATE_PENDING_CHANGE，不落记录（四类字段一视同仁）', async () => {
    for (const fieldName of ['region', 'tags', 'bankAccounts', 'performances']) {
      prisma.supplierChangeRecord.findFirst.mockResolvedValue({ id: 'pending-1' });
      let caught: any;
      try {
        await service.createChangeRequest('sup-1', 'user-1', { fieldName, fieldLabel: '任意', newValue: '[]', reason: '再次提交' });
      } catch (e) { caught = e; }
      expect(caught?.response?.code).toBe('DUPLICATE_PENDING_CHANGE');
      expect(caught?.response?.error).toBe('该字段已有待审核的变更申请，请等待审核结果');
      expect(prisma.supplierChangeRecord.findFirst).toHaveBeenLastCalledWith({
        where: { supplierId: 'sup-1', fieldName, status: 'PENDING' },
        select: { id: true },
      });
    }
    expect(prisma.supplierChangeRecord.create).not.toHaveBeenCalled();
  });

  it('新增业绩只填名称加一份证明 → 400 INVALID_PERFORMANCES 并点名缺项，不落记录', async () => {
    const rows = [full('存量甲'), { projectName: '简略新增', proofFiles: [{ name: '证明.pdf', url: '/f/x' }] }];
    let caught: any;
    try {
      await service.createChangeRequest('sup-1', 'user-1', { fieldName: 'performances', fieldLabel: '主体业绩', newValue: JSON.stringify(rows), reason: '新增一项' });
    } catch (e) { caught = e; }
    expect(caught?.response?.code).toBe('INVALID_PERFORMANCES');
    expect(caught?.response?.error).toBe('新增业绩「简略新增」还缺：业主/客户、合同金额、签订日期、业绩描述、合同首页、目录页、盖章签字页、银行汇款凭证或发票');
    expect(prisma.supplierChangeRecord.create).not.toHaveBeenCalled();
    // 「存量」取提交时点的库内业绩
    expect(prisma.supplierPerformance.findMany).toHaveBeenCalledWith({ where: { supplierId: 'sup-1', recordType: 'performance' }, select: { projectName: true } });
  });

  it('存量行原样提交 + 新增行资料齐全 → 落变更记录', async () => {
    await service.createChangeRequest('sup-1', 'user-1', {
      fieldName: 'performances', fieldLabel: '主体业绩',
      newValue: JSON.stringify([{ projectName: '存量甲', proofFiles: [{ name: '旧合同.pdf', url: '/f/old' }] }, full('新增丙')]),
      reason: '新增一项',
    });
    expect(prisma.supplierChangeRecord.create).toHaveBeenCalledTimes(1);
    expect(prisma.supplierChangeRecord.create.mock.calls[0][0].data).toMatchObject({ fieldName: 'performances', fieldLabel: SUPPLIER_CHANGE_FIELD_LABELS.performances });
  });

  it('删到下限以下 → 拦：库里有 2 项，只提交 1 项', async () => {
    let caught: any;
    try {
      await service.createChangeRequest('sup-1', 'user-1', { fieldName: 'performances', fieldLabel: '主体业绩', newValue: JSON.stringify([{ projectName: '存量甲', proofFiles: [{ name: '旧合同.pdf', url: '/f/old' }] }]), reason: '删一项' });
    } catch (e) { caught = e; }
    expect(caught?.response?.error).toBe('提交后须至少保留 2 项业绩');
    expect(prisma.supplierChangeRecord.create).not.toHaveBeenCalled();
  });
});
