import { captureChangeOldValue } from './change-old-value.util';
import type { PrismaService } from '../prisma/prisma.service';

function mockPrisma(perfRows: any[] = [], bankRows: any[] = []) {
  const calls: { perfWhere: any; bankWhere: any } = { perfWhere: null, bankWhere: null };
  const prisma = {
    supplierPerformance: {
      findMany: async ({ where }: any) => { calls.perfWhere = where; return perfRows; },
    },
    supplierBankAccount: {
      findMany: async ({ where }: any) => { calls.bankWhere = where; return bankRows; },
    },
  } as unknown as PrismaService;
  return { prisma, calls };
}

describe('captureChangeOldValue — 聚合字段原值快照', () => {
  it('performances 行映射为提交形状：空值补空串、日期取北京当天、证明材料透传', async () => {
    const { prisma, calls } = mockPrisma([
      {
        projectName: '合同验收', clientName: '四川水勘勘测设计研究有限公司',
        contractAmount: '450000', signDate: new Date('2026-11-30T00:00:00.000Z'),
        description: null, proofFiles: [{ name: '验收单.pdf', url: '/api/upload/files/f1' }],
      },
      {
        projectName: '旧项目', clientName: null, contractAmount: null,
        signDate: new Date('2026-11-29T16:00:00.000Z'), // 东八 11-30 零点入库形态
        description: '说明', proofFiles: { not: 'array' },
      },
    ]);
    const out = await captureChangeOldValue(prisma, 's1', 'performances', undefined);
    expect(JSON.parse(out as string)).toEqual([
      {
        projectName: '合同验收', clientName: '四川水勘勘测设计研究有限公司',
        contractAmount: '450000', signDate: '2026-11-30', description: '',
        proofFiles: [{ name: '验收单.pdf', url: '/api/upload/files/f1' }],
      },
      { projectName: '旧项目', clientName: '', contractAmount: '', signDate: '2026-11-30', description: '说明', proofFiles: [] },
    ]);
    // 只快照自报业绩行——与审批通过的替换范围一致（奖惩行不进原值）
    expect(calls.perfWhere).toEqual({ supplierId: 's1', recordType: 'performance' });
  });

  it('bankAccounts 行映射为提交形状：密封 accountNo 原样透传不再二次密封', async () => {
    const sealed = 'SM4:abcd1234';
    const { prisma } = mockPrisma([], [
      { accountName: '测试发展有限公司', bankName: '某银行', bankBranch: null, accountNo: sealed, isDefault: true },
    ]);
    const out = await captureChangeOldValue(prisma, 's1', 'bankAccounts', undefined);
    expect(JSON.parse(out as string)).toEqual([
      { accountName: '测试发展有限公司', bankName: '某银行', bankBranch: '', accountNo: sealed, isDefault: true },
    ]);
  });

  it('tags 数组列序列化为 JSON 字符串（不再把数组塞给 String 列）', async () => {
    const { prisma } = mockPrisma();
    const out = await captureChangeOldValue(prisma, 's1', 'tags', ['水利水电', '勘测设计']);
    expect(out).toBe('["水利水电","勘测设计"]');
    expect(await captureChangeOldValue(prisma, 's1', 'tags', undefined)).toBe('[]');
  });

  it('简单字段字符串原样透传，非字符串（取不到列值）落 null', async () => {
    const { prisma } = mockPrisma();
    expect(await captureChangeOldValue(prisma, 's1', 'businessScope', '原经营范围')).toBe('原经营范围');
    expect(await captureChangeOldValue(prisma, 's1', 'performances', 'should-be-ignored-when-relation')).not.toBe('should-be-ignored-when-relation');
    expect(await captureChangeOldValue(prisma, 's1', 'logoUrl', undefined)).toBeNull();
  });
});

/** 社保参保人数是 Int 列（2026-12-10 企业信用步）：简单字段原值只透传字符串，数字列不转串则审批端原值恒空。 */
describe('captureChangeOldValue — 社保参保人数（Int 列转串）', () => {
  it('数字转串；空值仍为 null', async () => {
    const { prisma } = mockPrisma();
    expect(await captureChangeOldValue(prisma, 's1', 'socialInsuranceHeadcount', 36)).toBe('36');
    expect(await captureChangeOldValue(prisma, 's1', 'socialInsuranceHeadcount', null)).toBeNull();
  });
});
