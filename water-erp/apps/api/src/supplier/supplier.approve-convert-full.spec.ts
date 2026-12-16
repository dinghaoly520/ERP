import { SupplierService } from './supplier.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { VerificationService } from '../verification/verification.service';
import { LlmService } from '../local-ai/llm.service';
import { CompanyScopeService } from '../company/company-scope';
import { CONVERT_PAYLOAD_VERSION, CONVERT_REQUIRED_CREDIT_QUAL_TYPES } from './convert-to-regular.util';
import { sealPii } from '../common/crypto/sm-field-crypto';

/**
 * 转正审批应用（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）：完整载荷（schemaVersion 2）
 * 审批通过后把六步资料整体落到供应商主档与各子表——与正式注册入库同形（联系人/资质/银行账户整体替换、
 * 业绩新增、信用材料与参保人数落库）；审批时点再校验一遍完整口径与查重，不信任提交时点。
 */
const SELF_CODE = '91510100CNVERT0001';

const fullData = () => ({
  schemaVersion: CONVERT_PAYLOAD_VERSION,
  enterpriseType: '有限责任公司',
  legalPerson: '张三',
  legalPersonIdCard: '510104199001011234',
  registeredAddress: '成都市高新区测试路 1 号',
  businessScope: '水利工程施工',
  creditCode: SELF_CODE,
  country: '中国',
  region: '四川省/成都市/高新区',
  detailedAddress: '测试详细地址 1 号',
  industry: '土木工程建筑业',
  establishedDate: '2001-01-01',
  registeredCapital: '5000万元',
  companyProfile: '主营水利工程施工，持有水利水电工程施工总承包资质，业务覆盖河道整治、灌区配套与市政供排水工程，具备大型项目施工管理经验。',
  logoUrl: '/api/upload/files/logo',
  legalPersonPhone: '13900000001',
  companyEmail: 'company@example.com',
  companyWebsite: 'https://www.example.com',
  socialInsuranceHeadcount: 36,
  tags: ['工程施工', '勘测设计'],
  contacts: [{ name: '李四', gender: '男', phone: '13800000001', idCard: '510104199001022345', email: 'lisi@example.com', position: '工程部', isPrimary: true }],
  qualifications: [
    { type: '营业执照', name: '营业执照', fileUrl: '/api/upload/files/f-license', attachments: [], validFrom: null, validTo: null },
    {
      type: '法定代表人身份证', name: '张三·身份证扫描件（人像面）', fileUrl: '/api/upload/files/f-front',
      attachments: [{ name: '张三·身份证国徽面（反面）', url: '/api/upload/files/f-back' }], validFrom: null, validTo: null,
    },
    ...CONVERT_REQUIRED_CREDIT_QUAL_TYPES.map((t, i) => ({ type: t, name: t, fileUrl: `/api/upload/files/f-credit-${i}`, attachments: [], validFrom: null, validTo: null })),
    { type: '资质证书', name: '水利水电工程施工总承包二级', fileUrl: '/api/upload/files/f-qual', attachments: [], validFrom: '2025-01-01', validTo: '2027-12-31' },
  ],
  bankAccounts: [{ accountName: '甲公司', bankName: '中国银行', bankBranch: '成都支行', accountNo: '6222021234567890123', isDefault: true }],
  performances: [1, 2].map((n) => ({
    projectName: `测试业绩${n}`, clientName: '测试业主', contractAmount: '940 万元', signDate: '2025-06-01', description: '供货',
    proofFiles: ['contract_first', 'contract_toc', 'contract_sign', 'payment'].map((k) => ({ name: `${k}.pdf`, url: `/api/upload/files/p${n}-${k}`, kind: k })),
  })),
});

describe('SupplierService.approveChange(convertToRegular)——完整载荷落地', () => {
  let service: SupplierService;
  let prisma: any;
  let tx: any;

  const boot = async (newValue: string) => {
    tx = {
      supplierChangeRecord: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      supplier: {
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockResolvedValue({ userId: 'user-1', creditCode: SELF_CODE }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      user: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue({ phone: sealPii('13800000001') }), update: jest.fn().mockResolvedValue({}) }, // 账号手机号在库为密文
      supplierContact: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }), createMany: jest.fn().mockResolvedValue({ count: 1 }), findFirst: jest.fn().mockResolvedValue(null) },
      supplierQualification: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }), createMany: jest.fn().mockResolvedValue({ count: 6 }), create: jest.fn().mockResolvedValue({}) },
      supplierBankAccount: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }), createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      supplierPerformance: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
      fileAsset: { findMany: jest.fn().mockImplementation(async ({ where }: any) => where.id.in.map((id: string) => ({ id, uploaderId: 'user-1' }))) },
    };
    prisma = {
      ...tx,
      supplierChangeRecord: {
        findUnique: jest.fn().mockResolvedValue({ id: 'chg-1', supplierId: 'sup-1', fieldName: 'convertToRegular', status: 'PENDING', newValue }),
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
        { provide: NotificationService, useValue: { create: jest.fn().mockResolvedValue({}), sendToRole: jest.fn(), sendToUser: jest.fn(), resolveActionable: jest.fn().mockResolvedValue({}), resolveActionableBySupplierName: jest.fn().mockResolvedValue({}) } },
        { provide: 'REDIS_CLIENT', useValue: {} },
        { provide: LlmService, useValue: {} },
        { provide: VerificationService, useValue: {} },
      ],
    }).compile();
    service = module.get(SupplierService);
  };

  it('主档：六步字段全部落列（PII 密封、日期转 Date、人数整数）、取消临时标记', async () => {
    await boot(JSON.stringify(fullData()));
    await service.approveChange('chg-1', 'reviewer-1');
    const data = tx.supplier.update.mock.calls[0][0].data;
    expect(data).toMatchObject({
      enterpriseType: '有限责任公司', legalPerson: '张三',
      registeredAddress: '成都市高新区测试路 1 号', detailedAddress: '测试详细地址 1 号', businessScope: '水利工程施工',
      country: '中国', region: '四川省/成都市/高新区', industry: '土木工程建筑业',
      registeredCapital: '5000万元', companyProfile: '主营水利工程施工，持有水利水电工程施工总承包资质，业务覆盖河道整治、灌区配套与市政供排水工程，具备大型项目施工管理经验。',
      logoUrl: '/api/upload/files/logo', companyWebsite: 'https://www.example.com',
      socialInsuranceHeadcount: 36, tags: ['工程施工', '勘测设计'],
      isTemporary: false, temporaryExpiresAt: null,
    });
    expect(data.establishedDate instanceof Date).toBe(true);
    // PII 密封 + 盲索引
    expect(data.legalPersonIdCard).not.toBe('510104199001011234');
    expect(data.legalPersonIdCardIdx).toBeTruthy();
    expect(data.legalPersonPhone).not.toBe('13900000001');
    expect(data.companyEmail).toBe('company@example.com'); // 公司邮箱与注册入库同口径（列不密封，读端按明文展示）
    // 同值信用代码：不动登录名
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('联系人整体替换：先删后建，带性别、身份证号密文与盲索引', async () => {
    await boot(JSON.stringify(fullData()));
    await service.approveChange('chg-1', 'reviewer-1');
    expect(tx.supplierContact.deleteMany).toHaveBeenCalledWith({ where: { supplierId: 'sup-1' } });
    const rows = tx.supplierContact.createMany.mock.calls[0][0].data;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: '李四', gender: '男', position: '工程部', isPrimary: true });
    expect(rows[0].phone).not.toBe('13800000001');
    expect(rows[0].idCard).not.toBe('510104199001022345');
    expect(rows[0].phoneIdx).toBeTruthy();
    expect(rows[0].idCardIdx).toBeTruthy();
  });

  it('资质整体替换：营业执照居首、法人身份证正反面同一行、信用材料随行；不再另插一条法人身份证', async () => {
    await boot(JSON.stringify(fullData()));
    await service.approveChange('chg-1', 'reviewer-1');
    expect(tx.supplierQualification.deleteMany).toHaveBeenCalledWith({ where: { supplierId: 'sup-1' } });
    const rows = tx.supplierQualification.createMany.mock.calls[0][0].data;
    expect(rows.map((r: any) => r.type)).toEqual(['营业执照', '法定代表人身份证', ...CONVERT_REQUIRED_CREDIT_QUAL_TYPES, '资质证书']);
    expect(rows[1].attachments).toEqual([{ name: '张三·身份证国徽面（反面）', url: '/api/upload/files/f-back' }]);
    expect(rows[5].validFrom instanceof Date).toBe(true);
    expect(tx.supplierQualification.create).not.toHaveBeenCalled();
  });

  it('银行账户整体替换（账号密封）；业绩两项落库（证明材料带用途标记）', async () => {
    await boot(JSON.stringify(fullData()));
    await service.approveChange('chg-1', 'reviewer-1');
    const bank = tx.supplierBankAccount.createMany.mock.calls[0][0].data[0];
    expect(bank).toMatchObject({ accountName: '甲公司', bankName: '中国银行', bankBranch: '成都支行', isDefault: true });
    expect(bank.accountNo).not.toBe('6222021234567890123');
    const perfs = tx.supplierPerformance.createMany.mock.calls[0][0].data;
    expect(perfs).toHaveLength(2);
    expect(perfs[0].proofFiles.map((f: any) => f.kind)).toEqual(['contract_first', 'contract_toc', 'contract_sign', 'payment']);
    expect(perfs[0].recordType).toBe('performance');
  });

  it('审批时点载荷残缺（提交后被改坏/绕过前端提交）→ INCOMPLETE_DATA，不写任何数据', async () => {
    const tampered = fullData();
    (tampered as any).performances = (tampered as any).performances.slice(0, 1);
    await boot(JSON.stringify(tampered));
    await expect(service.approveChange('chg-1', 'reviewer-1')).rejects.toMatchObject({ response: { code: 'INCOMPLETE_DATA' } });
    expect(tx.supplier.update).not.toHaveBeenCalled();
    expect(tx.supplierChangeRecord.updateMany).not.toHaveBeenCalled();
  });

  it('审批时点法定代表人身份证号已被他司占用 → DUPLICATE_LEGAL_ID_CARD，不写任何数据', async () => {
    await boot(JSON.stringify(fullData()));
    tx.supplier.findFirst.mockResolvedValue({ id: 'sup-other' });
    await expect(service.approveChange('chg-1', 'reviewer-1')).rejects.toMatchObject({ response: { code: 'DUPLICATE_LEGAL_ID_CARD' } });
    expect(tx.supplier.update).not.toHaveBeenCalled();
  });

  it('材料引用了非本账号上传的文件 → CONVERT_FILE_NOT_OWNED，不写任何数据', async () => {
    await boot(JSON.stringify(fullData()));
    tx.fileAsset.findMany.mockImplementation(async ({ where }: any) => where.id.in.map((id: string) => ({ id, uploaderId: id === 'f-license' ? 'someone-else' : 'user-1' })));
    await expect(service.approveChange('chg-1', 'reviewer-1')).rejects.toMatchObject({ response: { code: 'CONVERT_FILE_NOT_OWNED' } });
    expect(tx.supplier.update).not.toHaveBeenCalled();
  });
});
