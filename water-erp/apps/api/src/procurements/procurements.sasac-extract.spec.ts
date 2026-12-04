import { ProcurementsService } from './procurements.service';

/** 国资监管数据提取（sasacExtract）供应商行——成立日期取供应商档案「企业注册成立日期」
 *  （2026-12-04 用户裁定：关联到 :3005 项目台账 → 国资委监管对接表格的「成立日期」列）。
 *  注册向导按 'YYYY-MM-DD' 入库为 UTC 零点，提取沿与服务内 d() 同款的 UTC 切片（与审批快照口径一致）。 */
describe('ProcurementsService.sasacExtract — 供应商成立日期取档案（2026-12-04）', () => {
  const mk = (suppliers: unknown[], overrides: unknown[] = []) => {
    const prisma: any = {
      procurementRound: { findMany: jest.fn().mockResolvedValue([]) },
      projectManagementItem: { findMany: jest.fn().mockResolvedValue([]) },
      sasacRowOverride: { findMany: jest.fn().mockResolvedValue(overrides) },
      supplier: { findMany: jest.fn().mockResolvedValue(suppliers) },
    };
    return { prisma, service: new ProcurementsService(prisma as any) };
  };
  const row = (over: Record<string, unknown> = {}) => ({
    id: 's1', name: '某公司', creditCode: '915100000000000001', businessScope: '水利工程',
    registeredCapital: '5000', industry: '土木工程建筑业', isTemporary: false, status: 'APPROVED',
    establishedDate: null,
    ...over,
  });

  it('档案有成立日期（UTC 零点）→ foundingDate=YYYY-MM-DD', async () => {
    const { service } = mk([row({ establishedDate: new Date('2016-05-01T00:00:00.000Z') })]);
    const res = await service.sasacExtract();
    expect(res.suppliers[0].foundingDate).toBe('2016-05-01');
  });

  it('档案无成立日期（存量）→ 空串，仍走待补录', async () => {
    const { service } = mk([row({ establishedDate: null })]);
    const res = await service.sasacExtract();
    expect(res.suppliers[0].foundingDate).toBe('');
  });

  it('弹窗手改过的补录值仍覆盖系统值（改写的值必须保存）', async () => {
    const { service } = mk(
      [row({ establishedDate: new Date('2016-05-01T00:00:00.000Z') })],
      [{ table: 'suppliers', rowKey: 's1', values: { foundingDate: '2015-01-01' } }],
    );
    const res = await service.sasacExtract();
    expect(res.suppliers[0].foundingDate).toBe('2015-01-01');
  });

  it('企业简介（profile）取供应商档案 companyProfile（2026-12-04 与成立日期同批裁定）', async () => {
    const { service } = mk([row({ companyProfile: '主营水利工程施工。' })]);
    const res = await service.sasacExtract();
    expect(res.suppliers[0].profile).toBe('主营水利工程施工。');
  });
});

describe('ProcurementsService.sasacExtract — 台账轮次行补齐（2026-12-04）', () => {
  const ROUND_PMI = { id: 'pmi-1', archivedProcurementRoundId: 'r1', requesterName: '王需求', stages: [], status: 'ARCHIVED' };
  const roundRow = (over: Record<string, unknown> = {}) => ({
    id: 'r1',
    project: { name: '某泵站改造项目', businessCategory: '工程' },
    createdBy: null, // 存量轮次常见：无创建人关联
    companyName: '四川水发建设有限公司',
    procurementMethod: '公开招标',
    budgetAmount: 100, awardAmount: 90,
    procurementDate: new Date('2026-06-01T00:00:00.000Z'),
    resultStatus: 'AWARDED',
    updatedAt: new Date('2026-07-01T00:00:00.000Z'),
    awardedSupplierName: '乙公司',
    awardedSupplier: { name: '乙公司', creditCode: '' }, // 关联在库但信用代码为空（历史数据）
    ...over,
  });
  const mkRound = (opts: { round?: Record<string, unknown>; pmi?: Record<string, unknown> | null; dir?: Array<{ name: string; creditCode: string | null }> } = {}) => {
    const prisma: any = {
      procurementRound: { findMany: jest.fn().mockResolvedValue([roundRow(opts.round)]) },
      projectManagementItem: { findMany: jest.fn().mockResolvedValue(opts.pmi === null ? [] : [opts.pmi ?? ROUND_PMI]) },
      sasacRowOverride: { findMany: jest.fn().mockResolvedValue([]) },
      supplier: { findMany: jest.fn().mockImplementation(({ select }: any) =>
        select && 'id' in select ? [] : (opts.dir ?? [{ name: '乙公司', creditCode: null }])) },
    };
    return { prisma, service: new ProcurementsService(prisma as any) };
  };

  it('采购联系人：轮次无创建人 → 回退关联 PMI 的需求提出人（与进行中口径一致）', async () => {
    const { service } = mkRound();
    const res = await service.sasacExtract();
    expect(res.projects.find((p: { id: string }) => p.id === 'r1')?.contact).toBe('王需求');
  });

  it('中标供应商代码：关联供应商信用代码为空串 → 继续按名称回查供应商库（?? 空串短路缺陷）', async () => {
    const { service } = mkRound({ dir: [{ name: '乙公司', creditCode: '91510000MA62K5XX0X' }] });
    const res = await service.sasacExtract();
    expect(res.projects.find((p: { id: string }) => p.id === 'r1')?.wonSupplierCode).toBe('91510000MA62K5XX0X');
  });

  it('中标供应商代码：关联与名称均无信用代码 → 仍空（待补录），不造假值', async () => {
    const { service } = mkRound({ dir: [{ name: '乙公司', creditCode: null }] });
    const res = await service.sasacExtract();
    expect(res.projects.find((p: { id: string }) => p.id === 'r1')?.wonSupplierCode ?? '').toBe('');
  });
});
