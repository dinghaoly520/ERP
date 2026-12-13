import { SupplierPortalService } from './supplier-portal.service';

/**
 * 资料变更聚合字段原值快照（2026-12-02）：createChangeRequest（:3004 入口）对
 * performances / bankAccounts / tags 提交时捕获当前行作 oldValue——此前聚合字段
 * 取 Supplier 列值恒 undefined，审批端「原值 → 新值」只有半边、业绩转入无法展示
 * 行级「新增 N 项」差异。落库形状与客户端 newValue 同构（change-old-value.util）。
 */
describe('SupplierPortalService 资料变更·聚合字段原值快照', () => {
  let service: SupplierPortalService;
  let prisma: any;

  const supplierFixture = {
    id: 'sup-1',
    userId: 'user-1',
    name: '测试供应商',
    status: 'APPROVED',
    isTemporary: false,
    companyId: null,
    tags: ['水利水电', '勘测设计'],
    businessScope: '原经营范围',
  };

  beforeEach(() => {
    prisma = {
      supplier: { findUnique: jest.fn().mockResolvedValue(supplierFixture) },
      user: { findMany: jest.fn().mockResolvedValue([]) }, // notifyChangeReviewers 收件人解析（admin 兜底空）
      notification: { create: jest.fn().mockResolvedValue({}) },
      supplierChangeRecord: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'chg-1' }) }, // findFirst：同字段待审查重（默认无）
      supplierPerformance: { findMany: jest.fn().mockResolvedValue([
        {
          projectName: '存量业绩一', clientName: '甲公司', contractAmount: '100',
          signDate: new Date('2026-01-05T00:00:00.000Z'), description: null,
          proofFiles: [{ name: '证明.pdf', url: '/api/upload/files/p1' }],
        },
        {
          projectName: '存量业绩二', clientName: null, contractAmount: null,
          signDate: null, description: '说明', proofFiles: [],
        },
      ]) },
      supplierBankAccount: { findMany: jest.fn().mockResolvedValue([
        { accountName: '测试供应商', bankName: '某银行', bankBranch: null, accountNo: 'SM4:sealed', isDefault: true },
      ]) },
    };
    service = Object.create(SupplierPortalService.prototype) as SupplierPortalService;
    Object.assign(service, { prisma, notifications: undefined });
  });

  it('performances：原值=当前自报业绩行快照（与客户端 newValue 同形状），新值原样落库', async () => {
    await service.createChangeRequest('sup-1', 'user-1', {
      fieldName: 'performances',
      fieldLabel: '主体业绩',
      newValue: JSON.stringify([
        { projectName: '存量业绩一', clientName: '甲公司', contractAmount: '100', signDate: '2026-01-05', description: '', proofFiles: [{ name: '证明.pdf', url: '/api/upload/files/p1' }] },
        // 存量行不强制补三张页，但与页面口径一致须有一份证明（2026-12-10 接口侧同尺）
        { projectName: '存量业绩二', clientName: '', contractAmount: '', signDate: '', description: '说明', proofFiles: [{ name: '补充证明.pdf', url: '/api/upload/files/p2' }] },
        // 新增行（名称不在库里）按注册口径：全字段 + 三张必传页 + 汇款/发票
        { projectName: '合同验收', clientName: '四川水勘勘测设计研究有限公司', contractAmount: '450000', signDate: '2026-11-30', description: '设备验收',
          proofFiles: [
            { name: '合同首页·a.pdf', url: '/api/upload/files/f1', kind: 'contract_first' },
            { name: '目录页·b.pdf', url: '/api/upload/files/f2', kind: 'contract_toc' },
            { name: '盖章签字页·c.pdf', url: '/api/upload/files/f3', kind: 'contract_sign' },
            { name: '验收单.pdf', url: '/api/upload/files/x' },
            { name: '发票.pdf', url: '/api/upload/files/p', kind: 'payment' },
          ] },
      ]),
      reason: '履约档案转入：合同验收',
    });
    // 只快照自报业绩行——与审批通过的替换范围一致
    expect(prisma.supplierPerformance.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { supplierId: 'sup-1', recordType: 'performance' } }),
    );
    const data = prisma.supplierChangeRecord.create.mock.calls[0][0].data;
    expect(JSON.parse(data.oldValue)).toEqual([
      { projectName: '存量业绩一', clientName: '甲公司', contractAmount: '100', signDate: '2026-01-05', description: '', proofFiles: [{ name: '证明.pdf', url: '/api/upload/files/p1' }] },
      { projectName: '存量业绩二', clientName: '', contractAmount: '', signDate: '', description: '说明', proofFiles: [] },
    ]);
    expect(data.newValue).toContain('合同验收');
    expect(data.fieldLabel).toBe('主体业绩'); // 服务端词表归一（2026-12-10 起与门户「主体业绩」同叫法）
  });

  it('bankAccounts：原值=当前账户行快照（密封 accountNo 透传不再二次密封）', async () => {
    await service.createChangeRequest('sup-1', 'user-1', {
      fieldName: 'bankAccounts',
      fieldLabel: '银行账户',
      newValue: '[]',
      reason: '清理账户',
    });
    const data = prisma.supplierChangeRecord.create.mock.calls[0][0].data;
    expect(JSON.parse(data.oldValue)).toEqual([
      { accountName: '测试供应商', bankName: '某银行', bankBranch: '', accountNo: 'SM4:sealed', isDefault: true },
    ]);
  });

  it('tags：数组列序列化为 JSON 字符串作原值（不再把数组塞给 String 列）', async () => {
    await service.createChangeRequest('sup-1', 'user-1', {
      fieldName: 'tags',
      fieldLabel: '业务标签',
      newValue: '["水利水电"]',
      reason: '调整标签',
    });
    const data = prisma.supplierChangeRecord.create.mock.calls[0][0].data;
    expect(data.oldValue).toBe('["水利水电","勘测设计"]');
  });

  it('简单字段不查关系表，列值原样作原值', async () => {
    await service.createChangeRequest('sup-1', 'user-1', {
      fieldName: 'businessScope',
      fieldLabel: '经营范围',
      newValue: '新经营范围',
      reason: '业务调整',
    });
    expect(prisma.supplierPerformance.findMany).not.toHaveBeenCalled();
    expect(prisma.supplierBankAccount.findMany).not.toHaveBeenCalled();
    expect(prisma.supplierChangeRecord.create.mock.calls[0][0].data.oldValue).toBe('原经营范围');
  });
});
