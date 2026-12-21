import { BigscreenService } from './bigscreen.service';

/** 轮次行（字段与服务 select 一致的最小形状） */
const round = (over: Record<string, any> = {}) => ({
  // 本地时区安全日期（getMonth 分桶不随 CI 的 TZ=UTC 漂移）
  procurementDate: new Date(2026, 10, 13, 10, 0, 0),
  budgetAmount: 1_000_000,
  awardAmount: 900_000,
  resultStatus: 'AWARDED',
  procurementMethod: '谈判采购',
  awardedSupplierName: '四川星海数创科技有限公司',
  department: { name: '数字信息化院' },
  ...over,
});

const makeService = (
  rounds: any[] = [],
  opts: {
    pmItems?: any[];
    pmiGroups?: any[];
    annGroups?: any[];
    annRows?: any[];
    bidGroups?: any[];
    bidRows?: any[];
  } = {},
) => {
  const prisma = {
    procurementRound: { findMany: jest.fn().mockResolvedValue(rounds) },
    projectManagementItem: {
      findMany: jest.fn().mockResolvedValue(opts.pmItems ?? []),
      groupBy: jest.fn().mockResolvedValue(opts.pmiGroups ?? []),
    },
    announcement: {
      groupBy: jest.fn().mockResolvedValue(opts.annGroups ?? []),
      findMany: jest.fn().mockResolvedValue(opts.annRows ?? []),
    },
    bidProject: {
      groupBy: jest.fn().mockResolvedValue(opts.bidGroups ?? []),
      findMany: jest.fn().mockResolvedValue(opts.bidRows ?? []),
    },
  };
  const supplierService = {
    getBigscreenStats: jest.fn().mockResolvedValue({ total: 502, approved: 501, pending: 5 }),
  };
  const expertAdminService = {
    getBigscreenStats: jest.fn().mockResolvedValue({
      total: 180,
      availability: { available: 175, availableRate: 97.2 },
    }),
  };
  return {
    prisma,
    supplierService,
    expertAdminService,
    service: new BigscreenService(prisma as any, supplierService as any, expertAdminService as any),
  };
};

describe('BigscreenService.getOverview', () => {
  it('空库返回全 0、不抛错', async () => {
    const { service } = makeService();
    const o = await service.getOverview();
    expect(o.kpi.rounds).toEqual({ total: 0, awarded: 0, pending: 0, cancelled: 0, budgetTotal: 0, awardTotal: 0 });
    expect(o.kpi.savings).toEqual({ amount: 0, ratePct: 0 });
    expect(o.monthly).toEqual([]);
    expect(o.methods).toEqual([]);
    expect(o.departments).toEqual([]);
    expect(o.resultStatus).toEqual([]);
    expect(o.stages).toEqual({ total: 0, items: [] });
    expect(o.bids).toEqual([]);
    expect(o.awardedRecent).toEqual([]);
    expect(o.kpi.supplier).toEqual({ total: 502, approved: 501, pending: 5 });
    expect(o.kpi.expert).toEqual({ total: 180, available: 175, availableRate: 97.2 });
  });

  it('台账查询排除回收站（isRecycled:false）', async () => {
    const { prisma, service } = makeService();
    await service.getOverview();
    expect(prisma.procurementRound.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { isRecycled: false } }),
    );
  });

  it('节资收口口径：超预算中标、缺额、非 AWARDED 不计', async () => {
    const { service } = makeService([
      round({ budgetAmount: 1_000_000, awardAmount: 900_000 }), // 计入 10 万
      round({ budgetAmount: 800_000, awardAmount: 900_000, procurementDate: new Date(2026, 9, 1) }), // 超预算不计
      round({ budgetAmount: 1_000_000, awardAmount: null }), // 缺成交额不计
      round({ budgetAmount: 500_000, awardAmount: 400_000, resultStatus: 'PENDING' }), // 非 AWARDED 不计
    ]);
    const o = await service.getOverview();
    expect(o.kpi.savings).toEqual({ amount: 100_000, ratePct: 10 });
  });

  it('月度分桶按本地年月升序、只取末 12 个月', async () => {
    const mk = (y: number, m: number) => round({ procurementDate: new Date(y, m - 1, 10, 8, 0, 0) });
    const rounds = Array.from({ length: 13 }, (_, i) => mk(2025, 3 + i)); // 2025-03..2026-03 共 13 个月
    const { service } = makeService(rounds);
    const o = await service.getOverview();
    expect(o.monthly).toHaveLength(12);
    expect(o.monthly[0].month).toBe('2025-04');
    expect(o.monthly[11].month).toBe('2026-03');
    expect(o.monthly[0]).toEqual({ month: '2025-04', budget: 1_000_000, award: 900_000 });
  });

  it('方式与部门分布按数量降序、空名归「未填」/「未归属部门」', async () => {
    const { service } = makeService([
      round({ procurementMethod: '谈判采购' }),
      round({ procurementMethod: '谈判采购', procurementDate: new Date(2026, 9, 1) }),
      round({ procurementMethod: '', procurementDate: new Date(2026, 8, 1), department: null }),
    ]);
    const o = await service.getOverview();
    expect(o.methods[0]).toEqual({ name: '谈判采购', count: 2, budget: 2_000_000, award: 1_800_000 });
    expect(o.methods[1].name).toBe('未填');
    expect(o.departments[0]).toEqual({ name: '数字信息化院', count: 2, award: 1_800_000 });
    expect(o.departments[1].name).toBe('未归属部门');
  });

  it('结果状态只回非零、异常三态合并「未成交」', async () => {
    const { service } = makeService([
      round({ resultStatus: 'AWARDED' }),
      round({ resultStatus: 'AWARDED', procurementDate: new Date(2026, 9, 1) }),
      round({ resultStatus: 'PENDING', procurementDate: new Date(2026, 8, 1) }),
      round({ resultStatus: 'CANCELLED', procurementDate: new Date(2026, 7, 1) }),
      round({ resultStatus: 'FAILED_REVIEW', procurementDate: new Date(2026, 6, 1) }),
      round({ resultStatus: 'INVALID_RESPONSE', procurementDate: new Date(2026, 5, 1) }),
    ]);
    const o = await service.getOverview();
    expect(o.resultStatus).toEqual([
      { key: 'AWARDED', label: '已成交', count: 2 },
      { key: 'PENDING', label: '待处理', count: 1 },
      { key: 'CANCELLED', label: '已取消', count: 1 },
      { key: 'ABNORMAL', label: '未成交', count: 2 },
    ]);
    expect(o.kpi.rounds).toMatchObject({ total: 6, awarded: 2, pending: 1, cancelled: 1 });
  });

  it('最近成交过滤无名/零额行、按日期倒序前 8', async () => {
    const rounds = Array.from({ length: 10 }, (_, i) =>
      round({ procurementDate: new Date(2026, 10, 2 + i, 9, 0, 0) }), // 2026-11-02..11
    );
    rounds.push(round({ awardedSupplierName: '', procurementDate: new Date(2026, 10, 20) })); // 无名剔除
    rounds.push(round({ awardAmount: 0, procurementDate: new Date(2026, 10, 21) })); // 零额剔除
    rounds.push(round({ procurementDate: null })); // 空采购日期剔除（PG DESC 缺省 NULLS FIRST 会排到最前）
    rounds.reverse(); // findMany 按日期 desc 返回
    const { service } = makeService(rounds);
    const o = await service.getOverview();
    expect(o.awardedRecent).toHaveLength(8);
    expect(o.awardedRecent[0].date).toBe('2026-11-11'); // desc 首条
    expect(o.awardedRecent[0]).toEqual({
      date: '2026-11-11',
      supplierName: '四川星海数创科技有限公司',
      amount: 900_000,
    });
    // 空日期行不混进最近成交
    expect(o.awardedRecent.every((r: any) => r.date)).toBe(true);
  });

  it('PMI 阶段分布只算在办、标签走共享包 canon', async () => {
    const { service } = makeService([], {
      pmItems: [
        { currentStage: 'TENDER_DOCUMENT' },
        { currentStage: 'TENDER_DOCUMENT' },
        { currentStage: 'EXPERT_SELECTION' },
      ],
      pmiGroups: [
        { status: 'ACTIVE', _count: 3 },
        { status: 'TERMINATED', _count: 5 },
      ],
    });
    const o = await service.getOverview();
    expect(o.stages).toEqual({
      total: 3,
      items: [
        { key: 'TENDER_DOCUMENT', label: '采购文件', count: 2 },
        { key: 'EXPERT_SELECTION', label: '专家抽取', count: 1 },
      ],
    });
    expect(o.kpi.pmi).toEqual({ active: 3, archived: 0, terminated: 5 });
  });

  it('公告计数与最新已发布映射类型标签', async () => {
    const { service } = makeService([], {
      annGroups: [
        { status: 'PUBLISHED', _count: 9 },
        { status: 'HIDDEN', _count: 3 },
      ],
      annRows: [
        {
          title: '公开招标公告 — 便携式钻机采购',
          publishDate: new Date(2026, 11, 7, 9, 0, 0),
          type: 'BID_NOTICE',
        },
      ],
    });
    const o = await service.getOverview();
    expect(o.kpi.announcements).toEqual({ total: 12, published: 9 });
    expect(o.announcements[0]).toEqual({
      title: '公开招标公告 — 便携式钻机采购',
      publishDate: '2026-12-07',
      typeLabel: '采购公告',
    });
  });

  it('投标项目进行中判定与阶段标签', async () => {
    const { service } = makeService([], {
      bidGroups: [
        { stage: 'SUBMIT', _count: 3 },
        { stage: 'OPENING', _count: 1 },
        { stage: 'ABORTED', _count: 6 },
      ],
      bidRows: [{ name: '便携式钻机采购', stage: 'SUBMIT', openTime: new Date(2026, 11, 31, 9, 0, 0) }],
    });
    const o = await service.getOverview();
    expect(o.kpi.bids).toEqual({ total: 10, inProgress: 4, aborted: 6 });
    expect(o.bids[0]).toEqual({ name: '便携式钻机采购', stageLabel: '加密投递', openDate: '2026-12-31' });
  });
});