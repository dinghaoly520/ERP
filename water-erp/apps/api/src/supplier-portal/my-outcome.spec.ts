import { SupplierPortalService } from './supplier-portal.service';

process.env.KMS_SECRET = process.env.KMS_SECRET || 'unit-test-kms-secret-32-chars-long!!';

/** 键域（2026-12-01，禅道 #81）：评标结果 / 中标通知书的 supplierId 列存的是名册行 id
 *  （BidSupplier.id）——结果行取自 aggregateSupplierScores 的名册行、通知书收件人取自结果行，
 *  写入见 bid-evaluation-results.service.ts generateEvaluationResults 与 bid.service.ts
 *  deliverAwardLetter。登录供应商手里的是 Supplier.id，须先换成名册行 id 才能比对。
 *  旧夹具把两域写成同一个键、假库也不按查询条件过滤，读端拿错键比对照样全绿，
 *  缺陷被盖住两轮验收——这里两个键必须不同，假库按 where 真过滤。 */
const ME = 'supplier-me'; // Supplier.id：登录供应商的档案 id
const MY_ROSTER = 'roster-me'; // BidSupplier.id：本人在项目里的名册行
const OTHER_ROSTER = 'roster-other'; // 另一家投标人的名册行

type RosterRow = {
  id: string; projectId: string; supplierId: string; submitStatus: string; updatedAt: Date; project: unknown;
};
type EvalRow = {
  projectId: string; supplierId: string; rank: number; recommended: boolean;
  disqualified: boolean; bidPrice: number | null; averageScore: number;
  /** 定标事实列（2026-12-08 多家中标）：生成默认 rank1 非废标行唯一—— awarded 认它不认 rank */
  winner?: boolean;
};
type LetterRow = { projectId: string; supplierId: string };
type SubRow = { projectId: string; supplierId: string; status: string; bidPrice: null; submittedAt: Date };
type Seed = {
  roster?: RosterRow[]; subs?: SubRow[]; evals?: EvalRow[]; letters?: LetterRow[]; link?: boolean;
};

const project = (id: string, stage = 'ARCHIVED', companyId: string | null = 'co-1') => ({
  id, projectCode: `BID-${id}`, name: `项目${id}`, procurementMethod: '公开招标',
  stage, deadline: new Date('2026-10-10'), openTime: new Date('2026-10-11'),
  updatedAt: new Date('2026-10-01'), companyId,
});
const rosterRow = (id: string, projectId: string, submitStatus = '已提交', stage = 'ARCHIVED'): RosterRow => ({
  id, projectId, supplierId: ME, submitStatus, updatedAt: new Date('2026-10-02'), project: project(projectId, stage),
});
const submission = (projectId: string): SubRow => ({
  projectId, supplierId: ME, status: 'submitted', bidPrice: null, submittedAt: new Date('2026-10-03'),
});

/** 等值 / IN 条件（空 IN 不命中任何行），与真实查询引擎一致 */
const matchId = (cond: unknown, value: string) =>
  typeof cond === 'string'
    ? cond === value
    : Array.isArray((cond as { in?: string[] } | undefined)?.in)
      ? (cond as { in: string[] }).in.includes(value)
      : false;

const mkService = (seed: Seed & { project?: unknown }) => {
  const roster = seed.roster ?? [];
  const subs = seed.subs ?? [];
  const evals = seed.evals ?? [];
  const letters = seed.letters ?? [];
  const db = {
    bidProject: { findUnique: jest.fn().mockResolvedValue(seed.project) },
    supplierCompanyLink: { findMany: jest.fn().mockResolvedValue(seed.link ? [{ companyId: 'co-1' }] : []) },
    // BidSupplier.supplierId / SupplierBidSubmission.supplierId 两列 = Supplier.id
    bidSupplier: {
      findFirst: jest.fn().mockImplementation(async ({ where }: any) =>
        roster.find((r) => r.projectId === where.projectId && r.supplierId === where.supplierId) ?? null),
      findMany: jest.fn().mockImplementation(async ({ where }: any) =>
        roster
          .filter((r) => r.supplierId === where.supplierId)
          .filter((r) =>
            where.project
              ? where.project.stage.in.includes((r.project as { stage: string }).stage)
              : matchId(where.projectId, r.projectId))),
    },
    supplierBidSubmission: {
      findFirst: jest.fn().mockImplementation(async ({ where }: any) =>
        subs.find((s) => s.supplierId === where.supplierId && s.projectId === where.projectId && s.status === where.status) ?? null),
      findMany: jest.fn().mockImplementation(async ({ where }: any) =>
        subs.filter((s) => s.supplierId === where.supplierId && matchId(where.projectId, s.projectId) && s.status === where.status)),
    },
    // BidEvaluationResult.supplierId / AwardLetterDelivery.supplierId 两列 = 名册行 id
    bidEvaluationResult: {
      findMany: jest.fn().mockImplementation(async ({ where }: any) => evals.filter((e) => matchId(where.projectId, e.projectId))),
    },
    awardLetterDelivery: {
      findMany: jest.fn().mockImplementation(async ({ where }: any) =>
        letters.filter((l) =>
          matchId(where.projectId, l.projectId) && (where.supplierId === undefined || matchId(where.supplierId, l.supplierId)))),
    },
  };
  return new (SupplierPortalService as any)(db) as SupplierPortalService;
};

/** 已完结项目「我的结果」（2026-10-23）：中标事实源 = 评标结果（排名第一且被推荐）
 *  + 中标通知书投递——ProcurementRound 属 legacy 域（projectId 引 Project 表），
 *  与 BidProject 零交集，此前据其判中标恒不命中（列表同源缺陷一并修复）。 */
describe('SupplierPortalService.getMyOutcome', () => {
  const outcomeOf = (seed: Seed, stage = 'ARCHIVED', companyId: string | null = 'co-1') =>
    mkService({ ...seed, project: project('p1', stage, companyId) }).getMyOutcome(ME, 'p1');

  it('本人结果行属定标 winner 集合（rank=1 默认生成形态）→ AWARDED，中标金额=第一名报价（元侧），名次/得分齐', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: true, disqualified: false, bidPrice: 1530000, averageScore: 92.5, winner: true },
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 2, recommended: false, disqualified: false, bidPrice: 1600000, averageScore: 88.1 },
      ],
    });
    expect(r).toMatchObject({
      outcome: 'AWARDED', awardAmount: 1530000, myRank: 1, myScore: 92.5, myBidPrice: 1530000, disqualified: false,
    });
  });

  it('rank=1 且被推荐但无定标 winner 标记（2026-12-08 前的存量结果行）→ 不算中标', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 2, recommended: false, disqualified: false, bidPrice: 1600000, averageScore: 88 },
      ],
    });
    expect(r).toMatchObject({ outcome: 'PARTICIPATED', myRank: 1, awardAmount: 1500000 });
  });

  it('中标通知书投递（无评标行兜底）→ AWARDED', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      letters: [{ projectId: 'p1', supplierId: MY_ROSTER }],
    });
    expect(r.outcome).toBe('AWARDED');
  });

  it('通知书投给他人的名册行 → 不算本人中标', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      letters: [{ projectId: 'p1', supplierId: OTHER_ROSTER }],
    });
    expect(r.outcome).toBe('PARTICIPATED');
  });

  it('rank=2 且被推荐（中标候选人）→ 不算中标；名次/得分/报价照常回显', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 2, recommended: true, disqualified: false, bidPrice: 1550000, averageScore: 90 },
      ],
    });
    expect(r).toMatchObject({ outcome: 'PARTICIPATED', myRank: 2, myScore: 90, myBidPrice: 1550000, awardAmount: 1500000 });
  });

  it('rank=1 但被废标 → 不算中标；中标金额取未废标第一名', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: true, disqualified: true, bidPrice: 1400000, averageScore: 95 },
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 2, recommended: false, disqualified: false, bidPrice: 1500000, averageScore: 90 },
      ],
    });
    expect(r.outcome).toBe('PARTICIPATED');
    expect(r.awardAmount).toBe(1500000);
    expect(r.myRank).toBe(1);
    expect(r.disqualified).toBe(true);
  });

  it('排名第一但未被推荐（真实流程写不出的存量形态；通知书、公示各读端同样不认）→ 不算中标', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: false, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 2, recommended: false, disqualified: false, bidPrice: 1600000, averageScore: 88 },
      ],
    });
    expect(r).toMatchObject({ outcome: 'PARTICIPATED', myRank: 1 });
  });

  it('中标通知书投给本人名册行 → AWARDED，即使评标名次不是第一', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 2, recommended: true, disqualified: false, bidPrice: 1550000, averageScore: 90 },
      ],
      letters: [{ projectId: 'p1', supplierId: MY_ROSTER }],
    });
    expect(r).toMatchObject({ outcome: 'AWARDED', myRank: 2 });
  });

  it('本人在同一项目有多条名册行且都有结果行 → 取名次最好的一条，不依赖返回顺序', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1'), rosterRow('roster-me-2', 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 3, recommended: false, disqualified: false, bidPrice: 1580000, averageScore: 85 },
        { projectId: 'p1', supplierId: 'roster-me-2', rank: 2, recommended: true, disqualified: false, bidPrice: 1550000, averageScore: 90 },
      ],
    });
    expect(r).toMatchObject({ outcome: 'PARTICIPATED', myRank: 2, myScore: 90, myBidPrice: 1550000 });
  });

  it('ABORTED → 流标；进行中 → outcome=null；仅有名册 → INVITED', async () => {
    expect((await outcomeOf({ roster: [rosterRow(MY_ROSTER, 'p1')], subs: [submission('p1')] }, 'ABORTED')).outcome).toBe('ABORTED');
    expect((await outcomeOf({ roster: [rosterRow(MY_ROSTER, 'p1')], link: true }, 'EVALUATING')).outcome).toBeNull();
    expect((await outcomeOf({ roster: [rosterRow(MY_ROSTER, 'p1', '未提交')], link: true })).outcome).toBe('INVITED');
  });

  it('本人不在名册、仅有公司归属 → 不判中标，中标金额仍是第一名报价', async () => {
    const r = await outcomeOf({
      link: true,
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
      ],
    });
    expect(r).toMatchObject({ outcome: null, awardAmount: 1500000, myRank: null, disqualified: false });
  });

  it('公司隔离：无 APPROVED link/邀请/投递 → 403 COMPANY_SCOPE_FORBIDDEN', async () => {
    await expect(outcomeOf({}, 'ARCHIVED', 'co-other')).rejects.toMatchObject({
      response: { code: 'COMPANY_SCOPE_FORBIDDEN' },
    });
  });
});

/** 已完成列表（禅道 #81 票面场景：中标单位在「我的投标·已完成」里显示未中标）。
 *  与 getMyOutcome 同源（assembleOutcomeFacts），键域同上。 */
describe('SupplierPortalService.listCompletedProjects', () => {
  // 最低价类办法与直接采购之外的评标办法默认前三名都标为候选人（recommended）——真实结果行的形态；
  // 定标 winner 默认落在 rank1 非废标行（2026-12-08 多家中标），夹具对齐生成侧行为
  const meRank = (rank: number, projectId: string, bidPrice: number, averageScore: number): EvalRow => ({
    projectId, supplierId: MY_ROSTER, rank, recommended: rank <= 3, disqualified: false, bidPrice, averageScore, winner: rank === 1,
  });
  const otherRank = (rank: number, projectId: string, bidPrice: number, averageScore: number): EvalRow => ({
    projectId, supplierId: OTHER_ROSTER, rank, recommended: rank <= 3, disqualified: false, bidPrice, averageScore, winner: rank === 1,
  });

  it('本人名册行排名第一（默认定标 winner）→ 该行 AWARDED，中标金额与我的报价取评标结果', async () => {
    const rows = await mkService({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [meRank(1, 'p1', 1530000, 92.5), otherRank(2, 'p1', 1600000, 88.1)],
    }).listCompletedProjects(ME);
    expect(rows).toMatchObject([{
      projectId: 'p1', projectCode: 'BID-p1', stage: 'ARCHIVED',
      outcome: 'AWARDED', awardAmount: 1530000, myBidPrice: 1530000, submitStatus: '已提交',
    }]);
  });

  it('中标通知书已投递、无评标行 → AWARDED', async () => {
    const rows = await mkService({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      letters: [{ projectId: 'p1', supplierId: MY_ROSTER }],
    }).listCompletedProjects(ME);
    expect(rows.map((x) => x.outcome)).toEqual(['AWARDED']);
  });

  it('未中标 / 流标 / 仅进名册未投递，三种结果各行其是', async () => {
    const rows = await mkService({
      roster: [
        rosterRow(MY_ROSTER, 'p1'),
        rosterRow('roster-me-2', 'p2', '已提交', 'ABORTED'),
        rosterRow('roster-me-3', 'p3', '未提交'),
      ],
      subs: [submission('p1'), submission('p2')],
      evals: [otherRank(1, 'p1', 1530000, 93), meRank(2, 'p1', 1550000, 90)],
    }).listCompletedProjects(ME);
    expect(rows.map((x) => x.projectId).sort()).toEqual(['p1', 'p2', 'p3']);
    expect(rows.find((x) => x.projectId === 'p1')).toMatchObject({ outcome: 'PARTICIPATED', awardAmount: 1530000, myBidPrice: 1550000 });
    expect(rows.find((x) => x.projectId === 'p2')).toMatchObject({ outcome: 'ABORTED', awardAmount: null, myBidPrice: null });
    expect(rows.find((x) => x.projectId === 'p3')).toMatchObject({ outcome: 'INVITED', awardAmount: null, myBidPrice: null });
  });
});
