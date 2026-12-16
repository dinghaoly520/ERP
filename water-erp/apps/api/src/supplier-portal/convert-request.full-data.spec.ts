import { SupplierPortalService } from './supplier-portal.service';
import { CONVERT_PAYLOAD_VERSION, CONVERT_REQUIRED_CREDIT_QUAL_TYPES } from '../supplier/convert-to-regular.util';
import { sealPii } from '../common/crypto/sm-field-crypto';

/**
 * 供应商门户「转为正式供应商」提交（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）：
 * :3004 转正复用注册向导（去掉身份与账号步），提交完整载荷——服务端在提交时点就按完整口径校验，
 * 并把查重（信用代码/法定代表人身份证号/联系人身份证号/主联系人与账号手机号）与材料文件归属一并前置，
 * 不留「提交成功、审批时才炸」的悬死记录。
 */
const SELF_CODE = '91510100CNVERT0001';

const fullPayload = () => ({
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
  registeredCapital: '5000',
  companyProfile: '主营水利工程施工，持有水利水电工程施工总承包资质，业务覆盖河道整治、灌区配套与市政供排水工程，具备大型项目施工管理经验。',
  socialInsuranceHeadcount: 36,
  tags: ['工程施工', '勘测设计'],
  contacts: [{ name: '李四', gender: '男', phone: '13800000001', idCard: '510104199001022345', email: 'lisi@example.com', position: '工程部', isPrimary: true }],
  qualifications: [
    { type: '营业执照', name: '营业执照', fileUrl: '/api/upload/files/f-license' },
    { type: '法定代表人身份证', name: '张三·身份证扫描件', fileUrl: '/api/upload/files/f-front', attachments: [{ name: '国徽面', url: '/api/upload/files/f-back' }] },
    ...CONVERT_REQUIRED_CREDIT_QUAL_TYPES.map((t, i) => ({ type: t, name: t, fileUrl: `/api/upload/files/f-credit-${i}` })),
  ],
  performances: [1, 2].map((n) => ({
    projectName: `测试业绩${n}`, clientName: '测试业主', contractAmount: '940 万元', signDate: '2025-06-01', description: '供货',
    proofFiles: ['contract_first', 'contract_toc', 'contract_sign', 'payment'].map((k) => ({ name: `${k}.pdf`, url: `/api/upload/files/p${n}-${k}`, kind: k })),
  })),
});

const fileIdsOf = (payload: ReturnType<typeof fullPayload>) => {
  const urls = [
    ...payload.qualifications.flatMap((q) => [q.fileUrl, ...(q.attachments ?? []).map((a) => a.url)]),
    ...payload.performances.flatMap((p) => p.proofFiles.map((f) => f.url)),
  ];
  return urls.map((u) => u.replace('/api/upload/files/', ''));
};

describe('SupplierPortalService.convertToRegular — 完整数据口径', () => {
  let service: SupplierPortalService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      supplier: {
        findUnique: jest.fn().mockResolvedValue({ id: 'sup-1', userId: 'user-1', isTemporary: true, creditCode: SELF_CODE }),
        findFirst: jest.fn().mockResolvedValue(null), // 默认：无他司占用
      },
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'user-1', phone: sealPii('13800000001') }), findFirst: jest.fn().mockResolvedValue(null) }, // 账号手机号在库为密文
      supplierContact: { findFirst: jest.fn().mockResolvedValue(null) },
      fileAsset: {
        findMany: jest.fn().mockImplementation(async ({ where }: any) => where.id.in.map((id: string) => ({ id, uploaderId: 'user-1' }))),
      },
      supplierChangeRecord: { create: jest.fn().mockResolvedValue({ id: 'chg-1' }) },
    };
    service = Object.create(SupplierPortalService.prototype) as SupplierPortalService;
    Object.assign(service, { prisma, notifications: undefined });
  });

  it('完整载荷 → 落变更记录：带版本号，PII（法定代表人联系电话/公司邮箱/银行账号/联系人证号手机邮箱）在 JSON 内密封', async () => {
    const payload = fullPayload();
    await service.convertToRegular('user-1', {
      ...payload,
      legalPersonPhone: '13900000001',
      companyEmail: 'company@example.com',
      bankAccounts: [{ accountName: '甲公司', bankName: '中国银行', accountNo: '6222021234567890123', isDefault: true }],
    } as any);
    expect(prisma.supplierChangeRecord.create).toHaveBeenCalledTimes(1);
    const saved = prisma.supplierChangeRecord.create.mock.calls[0][0].data;
    expect(saved).toMatchObject({ supplierId: 'sup-1', fieldName: 'convertToRegular', fieldLabel: '临时转正式', status: 'PENDING' });
    expect(saved.newValue).toContain(`"schemaVersion":${CONVERT_PAYLOAD_VERSION}`);
    for (const plain of ['13900000001', 'company@example.com', '6222021234567890123', '510104199001022345', '13800000001', 'lisi@example.com', '510104199001011234']) {
      expect(saved.newValue).not.toContain(plain);
    }
    // 提交时点已核对全部材料文件属于本账号上传
    expect(prisma.fileAsset.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: fileIdsOf(payload) } } }));
  });

  it('旧形状（只有旧弹窗那几项）→ INCOMPLETE_DATA，不落记录', async () => {
    await expect(
      service.convertToRegular('user-1', {
        enterpriseType: '有限责任公司', legalPerson: '张三', legalPersonIdCard: '510104199001011234', legalIdFileUrl: '/api/upload/files/x',
        registeredAddress: '成都市', businessScope: '水利工程', creditCode: SELF_CODE,
        contacts: [{ name: '李四', phone: '13800000001', isPrimary: true }], qualifications: [], tags: ['a', 'b'],
      } as any),
    ).rejects.toMatchObject({ response: { code: 'INCOMPLETE_DATA' } });
    expect(prisma.supplierChangeRecord.create).not.toHaveBeenCalled();
  });

  it('材料引用了他人上传的文件 → CONVERT_FILE_NOT_OWNED，不落记录', async () => {
    prisma.fileAsset.findMany.mockImplementation(async ({ where }: any) => where.id.in.map((id: string) => ({ id, uploaderId: id === 'f-license' ? 'someone-else' : 'user-1' })));
    await expect(service.convertToRegular('user-1', fullPayload() as any)).rejects.toMatchObject({ response: { code: 'CONVERT_FILE_NOT_OWNED' } });
    expect(prisma.supplierChangeRecord.create).not.toHaveBeenCalled();
  });

  it('修正后的信用代码已被他司占用 → DUPLICATE_CREDIT_CODE；被占用为登录名 → DUPLICATE_USERNAME；与现值相同则不查', async () => {
    const newCode = '91510100CNVERT0002';
    // supplier.findFirst 同时服务法定代表人身份证号查重与信用代码查重——只有带 creditCode 条件的那次命中
    prisma.supplier.findFirst.mockImplementation(async ({ where }: any) => (where.creditCode ? { id: 'sup-other' } : null));
    await expect(service.convertToRegular('user-1', { ...fullPayload(), creditCode: newCode } as any))
      .rejects.toMatchObject({ response: { code: 'DUPLICATE_CREDIT_CODE' } });

    prisma.supplier.findFirst.mockResolvedValue(null);
    // user.findFirst 同时服务主联系人手机号全局查重与登录名占用查重——只有带 username 条件的那次命中
    prisma.user.findFirst.mockImplementation(async ({ where }: any) => (where.username ? { id: 'u-other' } : null));
    await expect(service.convertToRegular('user-1', { ...fullPayload(), creditCode: newCode } as any))
      .rejects.toMatchObject({ response: { code: 'DUPLICATE_USERNAME' } });

    prisma.user.findFirst.mockResolvedValue(null);
    prisma.supplier.findFirst.mockClear();
    await service.convertToRegular('user-1', fullPayload() as any); // 同值
    expect(prisma.supplier.findFirst).not.toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ creditCode: newCode }) }));
  });

  it('法定代表人身份证号 / 联系人身份证号已用于其他供应商 → 当场拒（自排除）', async () => {
    prisma.supplier.findFirst.mockResolvedValue({ id: 'sup-other' });
    await expect(service.convertToRegular('user-1', fullPayload() as any)).rejects.toMatchObject({ response: { code: 'DUPLICATE_LEGAL_ID_CARD' } });
    expect(prisma.supplier.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ NOT: { id: 'sup-1' } }),
    }));

    prisma.supplier.findFirst.mockResolvedValue(null);
    prisma.supplierContact.findFirst.mockResolvedValue({ id: 'c-other' });
    await expect(service.convertToRegular('user-1', fullPayload() as any)).rejects.toMatchObject({ response: { code: 'DUPLICATE_CONTACT_ID_CARD' } });
    expect(prisma.supplierContact.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ NOT: { supplierId: 'sup-1' } }),
    }));
  });

  it('主要联系人与账号手机号不一致 → PRIMARY_CONTACT_PHONE_MISMATCH（提交时点即拦）', async () => {
    const payload = fullPayload();
    payload.contacts[0].phone = '13800000009';
    payload.contacts[0].idCard = '510104199001029876';
    await expect(service.convertToRegular('user-1', payload as any)).rejects.toMatchObject({ response: { code: 'PRIMARY_CONTACT_PHONE_MISMATCH' } });
    expect(prisma.supplierChangeRecord.create).not.toHaveBeenCalled();
  });
});
