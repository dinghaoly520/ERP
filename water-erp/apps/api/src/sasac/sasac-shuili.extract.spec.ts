import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { SasacShuiliExtractService, addWorkdays, inferCategoryFromName, toShuiliMethod } from './sasac-shuili.extract';
import type { SasacBaseExtract } from './sasac-shuili.extract';

/** 水利厅提取：在国资委提取结果之上重组三张表（2026-12-01） */
describe('SasacShuiliExtractService', () => {
  let service: SasacShuiliExtractService;
  const prisma = {
    sasacProfileSetting: { findUnique: jest.fn(), upsert: jest.fn() },
    sasacShuiliProjectCode: { findUnique: jest.fn(), count: jest.fn(), create: jest.fn() },
    projectManagementItem: { findMany: jest.fn() },
    bidProject: { findMany: jest.fn().mockResolvedValue([]) },
    roundParticipant: { findMany: jest.fn().mockResolvedValue([]) },
    company: { findMany: jest.fn().mockResolvedValue([]) },
    supplier: { findMany: jest.fn().mockResolvedValue([]) },
    sasacRowOverride: { findMany: jest.fn().mockResolvedValue([]) },
  };
  beforeEach(async () => {
    const mod = await Test.createTestingModule({
      providers: [SasacShuiliExtractService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = mod.get(SasacShuiliExtractService);
    Object.values(prisma).forEach((g) => Object.values(g as Record<string, jest.Mock>).forEach((m) => m.mockReset()));
    prisma.bidProject.findMany.mockResolvedValue([]);
    prisma.roundParticipant.findMany.mockResolvedValue([]);
    prisma.company.findMany.mockResolvedValue([]);
    prisma.supplier.findMany.mockResolvedValue([]);
    prisma.sasacRowOverride.findMany.mockResolvedValue([]);
    prisma.sasacProfileSetting.findUnique.mockResolvedValue(null);
    prisma.sasacShuiliProjectCode.findUnique.mockResolvedValue(null);
    prisma.sasacShuiliProjectCode.count.mockResolvedValue(0);
    prisma.sasacShuiliProjectCode.create.mockImplementation(async ({ data }: any) => data);
  });

  const baseProject = (over: Record<string, unknown> = {}) => ({
    id: 'round-1', name: '钻机采购', purchaserName: '四川水发建设有限公司', purchaserCode: '915101002068004920', contact: '张三',
    category: '货物', method: '询比采购', publishForm: '公告公示', budgetAmount: 1000000, awardAmount: 900000, procurementDate: '2026-10-01', awardDate: '2026-11-20',
    centralized: '否', salePeriodOk: '', salePeriodNote: '', publicityPeriodOk: '', publicityPeriodNote: '', wonSupplierName: '某公司', wonSupplierCode: '915100000000000001',
    stage: '1.采购需求 2.采购立项', archived: false,
    steps: [{ order: 1, name: '采购需求', code: 'PROCUREMENT_DEMAND' as string, completed: true }, { order: 2, name: '采购立项', code: 'INITIATION' as string, completed: false }],
    ...over,
  });
  const pmi = (over: Record<string, unknown> = {}) => ({
    id: 'pmi-1', status: 'ACTIVE', currentStage: 'INITIATION', createdAt: new Date('2026-09-20T02:00:00Z'), archivedAt: null, terminatedAt: null,
    contractNumber: null, awardedSupplier: null, bidOpeningTime: null, procurementCategory: '货物', archivedProcurementRoundId: 'round-1', terminatedProcurementRoundId: null,
    stages: [
      { stageKey: 'PROCUREMENT_DEMAND', stageOrder: 1, completedAt: new Date('2026-09-21T02:00:00Z') },
      { stageKey: 'INITIATION', stageOrder: 2, completedAt: null },
    ],
    ...over,
  });

  it('settings：无行回退常量；保存校验集团编码至少 10 位并 upsert', async () => {
    expect(await service.settings()).toEqual({ groupName: '四川省水利发展集团有限公司', groupCode: '91510000MA68PD9A66', yesNoMode: 'YN' });
    await expect(service.saveSettings({ groupCode: '123' })).rejects.toThrow('至少 10 位');
    prisma.sasacProfileSetting.upsert.mockResolvedValue({});
    expect(await service.saveSettings({ yesNoMode: 'CN' })).toMatchObject({ yesNoMode: 'CN', groupCode: '91510000MA68PD9A66' });
    expect(prisma.sasacProfileSetting.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'default' } }));
  });

  it('ensureProjectCode：集团编码后10位 + 采购单位代码后10位 + 类别代码 + 4 位流水；已分配的不变；流水撞号顺延', async () => {
    prisma.sasacShuiliProjectCode.count.mockResolvedValue(3);
    expect(await service.ensureProjectCode('round-1', '915101002068004920', '货物', '91510000MA68PD9A66')).toBe('MA68PD9A662068004920M020004');
    prisma.sasacShuiliProjectCode.findUnique.mockResolvedValue({ projectKey: 'round-1', code: 'X' });
    expect(await service.ensureProjectCode('round-1', '915101002068004920', '货物', '91510000MA68PD9A66')).toBe('X');
    prisma.sasacShuiliProjectCode.findUnique.mockResolvedValue(null);
    prisma.sasacShuiliProjectCode.create.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' })).mockImplementation(async ({ data }: any) => data);
    expect(await service.ensureProjectCode('round-2', '915101002068004920', '货物', '91510000MA68PD9A66')).toBe('MA68PD9A662068004920M020005');
  });

  it('extract：三张表按项目挂接；阶段=第一个未完成步骤；阶段产生时间=上一完成步骤时间；数据日期=月末；补录值合并', async () => {
    prisma.projectManagementItem.findMany.mockResolvedValue([pmi()]);
    prisma.company.findMany.mockResolvedValue([{ name: '四川水发建设有限公司', purchaserPhone: '028-12345678' }]);
    prisma.supplier.findMany.mockResolvedValue([{ id: 's1', name: '某公司', creditCode: '915100000000000001' }]);
    prisma.sasacShuiliProjectCode.create.mockImplementation(async ({ data }: any) => data);
    prisma.sasacRowOverride.findMany.mockResolvedValue([{ table: 'shuiliProjects', rowKey: 'round-1', values: { contact: '李四' } }]);
    const base: SasacBaseExtract = {
      projects: [{ ...baseProject(), steps: [{ order: 1, name: '采购需求', code: 'PROCUREMENT_DEMAND', completed: true }, { order: 2, name: '采购立项', code: 'INITIATION', completed: false }] }],
      suppliers: [{ id: 's1', name: '某公司', creditCode: '915100000000000001', mainBusiness: '钻机', foundingDate: '', industry: '制造业', profile: '简介', registeredCapital: 500, isTemporary: false }],
    };

    const r = await service.extract(base);

    expect(r.shuiliProjects).toHaveLength(1);
    expect(r.shuiliProjects[0]).toMatchObject({
      id: 'round-1', groupName: '四川省水利发展集团有限公司', groupCode: '91510000MA68PD9A66', projectCode: 'MA68PD9A662068004920M020001',
      purchaserPhone: '028-12345678', category: '货物', method: '询比采购', publishForm: '公开', isExternal: '是', centralized: '否', contact: '李四',
    });
    expect(r.shuiliProjects[0].dataDate).toMatch(/^\d{4}-\d{2}-(28|29|30|31)$/);
    expect(r.shuiliProcess[0]).toMatchObject({ id: 'round-1', projectCode: 'MA68PD9A662068004920M020001', phase: '已生成方案', phaseTime: '2026-09-21', unclosed: '否', wonSupplierCodes: '915100000000000001', bidSupplierCodes: null, contractCode: null });
    // 无投标记录：至少把中标供应商挂上，金额留空
    expect(r.shuiliSuppliers).toHaveLength(1);
    expect(r.shuiliSuppliers[0]).toMatchObject({ id: 'round-1:s1', projectCode: 'MA68PD9A662068004920M020001', name: '某公司', creditCode: '915100000000000001', bidAmount: null });
  });

  it('extract：中标供应商对不上供应商库 → 仍按项目挂占位行（只有名字，其余留空）；近似匹配（简称 vs 全称）能对上', async () => {
    prisma.projectManagementItem.findMany.mockResolvedValue([]);
    prisma.sasacShuiliProjectCode.create.mockImplementation(async ({ data }: any) => data);
    prisma.supplier.findMany.mockResolvedValue([{ id: 's1', name: '四川省某某建设集团有限公司', creditCode: 'C1' }]);
    const base: SasacBaseExtract = {
      projects: [
        { ...baseProject({ id: 'round-1', wonSupplierName: '某某建设集团', wonSupplierCode: '', steps: [] }) },
        { ...baseProject({ id: 'round-2', wonSupplierName: '库外供应商甲', wonSupplierCode: '', steps: [] }) },
      ],
      suppliers: [{ id: 's1', name: '四川省某某建设集团有限公司', creditCode: 'C1', mainBusiness: 'm', foundingDate: '', industry: 'i', profile: 'p', registeredCapital: 1, isTemporary: false }],
    };
    const r = await service.extract(base);
    expect(r.shuiliProcess.find((x) => x.id === 'round-1')).toMatchObject({ wonSupplierCodes: 'C1' }); // 近似匹配取到代码
    expect(r.shuiliSuppliers.map((x) => [x.id, x.name, x.creditCode])).toEqual([
      ['round-1:s1', '四川省某某建设集团有限公司', 'C1'],
      ['round-2:winner:库外供应商甲', '库外供应商甲', null], // 库外：占位行，待补录
    ]);
  });

  it('extract：已归档项目阶段=招标完成；终止项目=终止招标；流标（取消）=流标；投标供应商与金额（万元）来自唱标记录，缺唱标取投递报价', async () => {
    prisma.projectManagementItem.findMany.mockResolvedValue([
      pmi({ id: 'pmi-a', status: 'ARCHIVED', archivedAt: new Date('2026-11-20T02:00:00Z'), archivedProcurementRoundId: 'round-a' }),
      pmi({ id: 'pmi-b', status: 'TERMINATED', terminatedAt: new Date('2026-11-21T02:00:00Z'), archivedProcurementRoundId: null, terminatedProcurementRoundId: 'round-b' }),
      pmi({ id: 'pmi-c', status: 'ACTIVE', archivedProcurementRoundId: 'round-c' }),
    ]);
    prisma.sasacShuiliProjectCode.create.mockImplementation(async ({ data }: any) => data);
    prisma.supplier.findMany.mockResolvedValue([{ id: 's1', name: '甲', creditCode: 'C1' }, { id: 's2', name: '乙', creditCode: 'C2' }]);
    prisma.bidProject.findMany.mockResolvedValue([{
      id: 'bp-1', projectManagementItemId: 'pmi-c', stage: 'OPENING', round: 2, abortedAt: null, openTime: new Date('2026-11-01T02:00:00Z'),
      openingRecords: [{ bidSupplierId: 's1', supplierName: '甲', amount: '120.5', amountUnit: '万元' }],
      supplierSubmissions: [
        { supplierId: 's1', decryptedPrice: null, bidPrice: null, envelopeVersion: 'dual-v2', status: 'submitted' },
        { supplierId: 's2', decryptedPrice: '98', bidPrice: null, envelopeVersion: 'dual-v2', status: 'submitted' },
      ],
    }]);
    prisma.roundParticipant.findMany.mockResolvedValue([{ procurementRoundId: 'round-b', supplierId: 's2' }]);
    const base: SasacBaseExtract = {
      projects: [
        { ...baseProject({ id: 'round-a', archived: true, steps: [] }) },
        { ...baseProject({ id: 'round-b', stage: '已取消', steps: [] }) },
        { ...baseProject({ id: 'round-c', steps: [{ order: 7, name: '开标评标', code: 'BID_EVALUATION', completed: false }] }) },
      ],
      suppliers: [
        { id: 's1', name: '甲', creditCode: 'C1', mainBusiness: 'm', foundingDate: '', industry: 'i', profile: 'p', registeredCapital: 10, isTemporary: false },
        { id: 's2', name: '乙', creditCode: 'C2', mainBusiness: 'm', foundingDate: '', industry: 'i', profile: 'p', registeredCapital: 10, isTemporary: false },
      ],
    };
    const r = await service.extract(base);
    const phaseOf = (id: string) => r.shuiliProcess.find((x) => x.id === id);
    expect(phaseOf('round-a')).toMatchObject({ phase: '招标完成', phaseTime: '2026-11-20' });
    expect(phaseOf('round-b')).toMatchObject({ phase: '终止招标', phaseTime: '2026-11-21' });
    expect(phaseOf('round-c')).toMatchObject({ phase: '已开标', bidSupplierCodes: 'C1;C2' });
    const sup = (id: string) => r.shuiliSuppliers.find((x) => x.id === id);
    expect(sup('round-c:s1')).toMatchObject({ bidAmount: 120.5 }); // 唱标记录（万元戳）
    expect(sup('round-c:s2')).toMatchObject({ bidAmount: 98 }); // 无唱标 → dual-v2 解密报价（万元）
    expect(sup('round-b:s2')).toMatchObject({ bidAmount: null }); // 轮次参与名单，无金额
  });

  it('addWorkdays：跳过周六日（未闭环判定的工作日口径）', () => {
    expect(addWorkdays(new Date('2026-12-04T02:00:00Z'), 2).toISOString()).toBe('2026-12-08T02:00:00.000Z'); // 周五 +2 工作日 → 周二
    expect(addWorkdays(new Date('2026-12-07T02:00:00Z'), 1).toISOString()).toBe('2026-12-08T02:00:00.000Z'); // 周一 +1 → 周二
  });
});

describe('水利厅口径的存量值归一', () => {
  it('toShuiliMethod：六种方式原样；续约 / 直接委托 归直接采购；认不出的原样（后续判格式不符）', () => {
    expect(toShuiliMethod('谈判采购')).toBe('谈判采购');
    expect(toShuiliMethod('续约')).toBe('直接采购');
    expect(toShuiliMethod('直接委托')).toBe('直接采购');
    expect(toShuiliMethod('未填')).toBe('未填');
    expect(toShuiliMethod('')).toBe('');
  });

  it('inferCategoryFromName：工程 / 服务可从项目名推断，货物不猜', () => {
    expect(inferCategoryFromName('引大济岷工程千隧ZK10钻孔施工技术服务')).toBe('工程');
    expect(inferCategoryFromName('大坝自动化监测系统及附属设施建设服务项目')).toBe('服务');
    expect(inferCategoryFromName('引大济岷移民信息化系统平板电脑采购')).toBeNull();
  });
});
