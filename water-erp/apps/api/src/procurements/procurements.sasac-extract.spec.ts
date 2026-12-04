import { ProcurementsService } from './procurements.service';
import { sealPii } from '../common/crypto/sm-field-crypto';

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
  const mkRound = (opts: { round?: Record<string, unknown>; pmi?: Record<string, unknown> | null; dir?: Array<{ name: string; creditCode: string | null }>; users?: unknown[] } = {}) => {
    const prisma: any = {
      procurementRound: { findMany: jest.fn().mockResolvedValue([roundRow(opts.round)]) },
      projectManagementItem: { findMany: jest.fn().mockResolvedValue(opts.pmi === null ? [] : [opts.pmi ?? ROUND_PMI]) },
      sasacRowOverride: { findMany: jest.fn().mockResolvedValue([]) },
      supplier: { findMany: jest.fn().mockImplementation(({ select }: any) =>
        select && 'id' in select ? [] : (opts.dir ?? [{ name: '乙公司', creditCode: null }])) },
      user: { findMany: jest.fn().mockResolvedValue(opts.users ?? []) },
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

  it('是否集中采购：无 PMI 组织形式（存量轮次）→ 默认「否」（2026-12-04 用户裁定）', async () => {
    const { service } = mkRound({ pmi: null }); // 无关联 PMI
    const res = await service.sasacExtract();
    expect(res.projects.find((p: { id: string }) => p.id === 'r1')?.centralized).toBe('否');
  });

  it('中标供应商代码：关联与名称均无信用代码 → 仍空（待补录），不造假值', async () => {
    const { service } = mkRound({ dir: [{ name: '乙公司', creditCode: null }] });
    const res = await service.sasacExtract();
    expect(res.projects.find((p: { id: string }) => p.id === 'r1')?.wonSupplierCode ?? '').toBe('');
  });
});

describe('ProcurementsService.sasacExtract — 合规检查四项自动推算（2026-12-04）', () => {
  const DAY = 24 * 3600_000;
  const ROUND_PMI = { id: 'pmi-1', projectCode: 'SWHI-2026-001', archivedProcurementRoundId: 'r1', requesterName: '王需求', stages: [], status: 'ARCHIVED' };
  const roundRow = () => ({
    id: 'r1',
    project: { name: '某泵站改造项目', businessCategory: '工程' },
    createdBy: null, companyName: '四川水发建设有限公司', procurementMethod: '公开招标',
    budgetAmount: 100, awardAmount: 90,
    procurementDate: new Date('2026-06-01T00:00:00.000Z'),
    resultStatus: 'AWARDED', updatedAt: new Date('2026-07-01T00:00:00.000Z'),
    awardedSupplierName: '', awardedSupplier: null,
  });
  const mkCompliance = (anns: unknown[]) => {
    const prisma: any = {
      procurementRound: { findMany: jest.fn().mockResolvedValue([roundRow()]) },
      projectManagementItem: { findMany: jest.fn().mockResolvedValue([ROUND_PMI]) },
      sasacRowOverride: { findMany: jest.fn().mockResolvedValue([]) },
      supplier: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      announcement: { findMany: jest.fn().mockResolvedValue(anns) },
      bidProject: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return new ProcurementsService(prisma as any);
  };
  // 发售截止走发布闸同链的 metadata 口径（BidProject 列 → metadata → deadline；此处用 metadata 桩）
  const bidNotice = (publishDate: Date, deadline: Date | null) => ({
    relatedProjectCode: 'SWHI-2026-001', type: 'BID_NOTICE', status: 'PUBLISHED',
    publishDate, publicityEnd: null,
    metadata: deadline ? { downloadDeadline: deadline.toISOString() } : {},
  });
  const winNotice = (startIso: string, publicityEnd: Date) => ({
    relatedProjectCode: 'SWHI-2026-001', type: 'WIN_NOTICE', status: 'PUBLISHED',
    publishDate: new Date(startIso), publicityEnd, metadata: { announcementStart: startIso },
    bidDocument: null,
  });
  const row0 = (res: any) => res.projects.find((p: { id: string }) => p.id === 'r1');

  it('发售期 5 日整（满足 B-009）→ 是；公示期 3 日整 → 是；详情列留空', async () => {
    const res = await mkCompliance([
      bidNotice(new Date('2026-06-01T00:00:00Z'), new Date('2026-06-06T00:00:00Z')),
      winNotice('2026-07-01T00:00:00Z', new Date('2026-07-04T00:00:00Z')),
    ]).sasacExtract();
    expect(row0(res)).toMatchObject({ salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无' });
  });

  it('发售期 3 日（<5 日）→ 否 + 详情注明天数与起止；公示期 1 日 → 否 + 详情', async () => {
    const res = await mkCompliance([
      bidNotice(new Date('2026-06-01T00:00:00Z'), new Date('2026-06-04T00:00:00Z')),
      winNotice('2026-07-01T00:00:00Z', new Date('2026-07-02T00:00:00Z')),
    ]).sasacExtract();
    expect(row0(res).salePeriodOk).toBe('否');
    expect(row0(res).salePeriodNote).toContain('少于 5 日');
    expect(row0(res).salePeriodNote).toContain('2026-06-01');
    expect(row0(res).publicityPeriodOk).toBe('否');
    expect(row0(res).publicityPeriodNote).toContain('少于 3 日');
  });

  it('无公告/无截止（谈判·直接采购等无发售事实）→ 默认 满足/满足/无/无（2026-12-04 用户裁定，推翻空态待补录）', async () => {
    const res = await mkCompliance([bidNotice(new Date('2026-06-01T00:00:00Z'), null)]).sasacExtract();
    expect(row0(res)).toMatchObject({ salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无' });
  });

  it('截止早于公告发布的脏数据（跨轮旧截止）→ 剔除不判负天数；剔除后无有效截止 → 默认 是/无', async () => {
    const res = await mkCompliance([
      // 发布 2026-11-24，但两处截止都在发布之前（旧轮残留）→ 无效事实，走默认
      { relatedProjectCode: 'SWHI-2026-001', type: 'BID_NOTICE', status: 'PUBLISHED',
        publishDate: new Date('2026-11-24T00:00:00Z'), publicityEnd: null,
        metadata: { downloadDeadline: '2026-05-18' } },
    ]).sasacExtract();
    expect(row0(res)).toMatchObject({ salePeriodOk: '是', salePeriodNote: '无' });
  });

  it('多个截止候选：早于发布的剔除，取剩余最短档', async () => {
    const res = await mkCompliance([
      { relatedProjectCode: 'SWHI-2026-001', type: 'BID_NOTICE', status: 'PUBLISHED',
        publishDate: new Date('2026-06-01T00:00:00Z'), publicityEnd: null,
        metadata: { downloadDeadline: '2026-05-18', deadline: '2026-06-03' } }, // 旧截止剔除，3 日最短档
    ]).sasacExtract();
    expect(row0(res).salePeriodOk).toBe('否');
    expect(row0(res).salePeriodNote).toContain('发售期 2 日');
  });

  it('弹窗手改过的合规格仍覆盖推算值（改写的值必须保存）', async () => {
    const prisma: any = {
      procurementRound: { findMany: jest.fn().mockResolvedValue([roundRow()]) },
      projectManagementItem: { findMany: jest.fn().mockResolvedValue([ROUND_PMI]) },
      sasacRowOverride: { findMany: jest.fn().mockResolvedValue([{ table: 'projects', rowKey: 'r1', values: { salePeriodOk: '是' } }]) },
      supplier: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      announcement: { findMany: jest.fn().mockResolvedValue([bidNotice(new Date('2026-06-01T00:00:00Z'), new Date('2026-06-04T00:00:00Z'))]) },
      bidProject: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const res = await new ProcurementsService(prisma).sasacExtract();
    expect(row0(res).salePeriodOk).toBe('是'); // 推算为「否」，补录覆盖为「是」
  });
});

describe('ProcurementsService.sasacExtract — 采购人联系电话取联系人账号手机号（2026-12-04 B 口径）', () => {
  const ROUND_PMI = { id: 'pmi-1', archivedProcurementRoundId: 'r1', requesterName: '王需求', stages: [], status: 'ARCHIVED' };
  const roundRow = (over: Record<string, unknown> = {}) => ({
    id: 'r1',
    project: { name: '某泵站改造项目', businessCategory: '工程' },
    createdBy: null, companyName: '四川水发建设有限公司', procurementMethod: '公开招标',
    budgetAmount: 100, awardAmount: 90,
    procurementDate: new Date('2026-06-01T00:00:00.000Z'),
    resultStatus: 'AWARDED', updatedAt: new Date('2026-07-01T00:00:00.000Z'),
    awardedSupplierName: '', awardedSupplier: null,
    ...over,
  });
  const mkPhone = (round: Record<string, unknown>, users: unknown[] = []) => {
    const prisma: any = {
      procurementRound: { findMany: jest.fn().mockResolvedValue([round]) },
      projectManagementItem: { findMany: jest.fn().mockResolvedValue([ROUND_PMI]) },
      sasacRowOverride: { findMany: jest.fn().mockResolvedValue([]) },
      supplier: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue(users) },
      announcement: { findMany: jest.fn().mockResolvedValue([]) },
      bidProject: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return new ProcurementsService(prisma as any);
  };
  const phoneOf = (res: any) => res.projects.find((p: { id: string }) => p.id === 'r1')?.contactPhone;

  it('联系人=创建人 → 取创建人账号手机号（密文解封）', async () => {
    const res = await mkPhone(roundRow({ createdBy: { username: 'u1', displayName: '张三', company: '四川水发建设有限公司', phone: sealPii('13800001111') } })).sasacExtract();
    expect(phoneOf(res)).toBe('13800001111');
  });

  it('创建人手机号为存量明文（加密铺开前）→ 直通不炸', async () => {
    const res = await mkPhone(roundRow({ createdBy: { username: 'u1', displayName: '张三', company: '四川水发建设有限公司', phone: '13800002222' } })).sasacExtract();
    expect(phoneOf(res)).toBe('13800002222');
  });

  it('无创建人（联系人=需求提出人姓名）→ 按姓名回查账号手机号', async () => {
    const res = await mkPhone(roundRow(), [{ displayName: '王需求', phone: sealPii('13900003333') }]).sasacExtract();
    expect(phoneOf(res)).toBe('13900003333');
  });

  it('联系人账号无手机号 / 姓名回查不到 → 空串（待补录），不造假值', async () => {
    expect(phoneOf(await mkPhone(roundRow({ createdBy: { username: 'u1', displayName: '张三', company: '四川水发建设有限公司', phone: null } })).sasacExtract())).toBe('');
    expect(phoneOf(await mkPhone(roundRow(), []).sasacExtract())).toBe('');
  });
});
