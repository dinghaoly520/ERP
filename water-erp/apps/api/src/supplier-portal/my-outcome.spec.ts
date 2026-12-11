import { SupplierPortalService } from './supplier-portal.service';
import { sealField } from '../common/crypto/field-crypto';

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
  /** 定标事实（2026-12-08 多家中标）：中标人集合可多行——生成评标结果时默认第一名未废标行为 true，
   *  并列中标经 :3007「标为中标」增删；recommended 是委员会的「中标候选人」标记，不等于中标人 */
  winner: boolean;
  disqualified: boolean; bidPrice: number | null; averageScore: number;
};
type LetterRow = { projectId: string; supplierId: string };
/** 投递行：双信封（dual-v2/v3）报价落在 decryptedPrice（万元裸数字，开标解密回写）、
 *  旧轨落在密封 bidPrice（元/带单位自由文本）——两条轨道的读法互不通用（81b）。 */
type SubRow = {
  projectId: string; supplierId: string; status: string;
  bidPrice: string | null; decryptedPrice: string | null; envelopeVersion: string | null;
  submittedAt: Date;
};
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
const submission = (
  projectId: string,
  extra?: Partial<Pick<SubRow, 'bidPrice' | 'decryptedPrice' | 'envelopeVersion'>>,
): SubRow => ({
  projectId, supplierId: ME, status: 'submitted',
  bidPrice: null, decryptedPrice: null, envelopeVersion: null,
  submittedAt: new Date('2026-10-03'),
  ...extra,
});

/** 等值 / IN 条件（空 IN 不命中任何行），与真实查询引擎一致 */
const matchId = (cond: unknown, value: string) =>
  typeof cond === 'string'
    ? cond === value
    : Array.isArray((cond as { in?: string[] } | undefined)?.in)
      ? (cond as { in: string[] }).in.includes(value)
      : false;

const pickRow = <T extends Record<string, unknown>>(row: T, select?: Record<string, unknown>): T => {
  if (!select) return row;
  const picked: Record<string, unknown> = {};
  for (const k of Object.keys(row)) if (select[k] === true) picked[k] = row[k];
  return picked as T;
};

const mkService = (seed: Seed & { project?: unknown }) => {
  const roster = seed.roster ?? [];
  const subs = seed.subs ?? [];
  const evals = seed.evals ?? [];
  const letters = seed.letters ?? [];
  const db = {
    bidProject: { findUnique: jest.fn().mockResolvedValue(seed.project) },
    supplierCompanyLink: { findMany: jest.fn().mockResolvedValue(seed.link ? [{ companyId: 'co-1' }] : []) },
    // BidSupplier.supplierId / SupplierBidSubmission.supplierId 两列 = Supplier.id
    // 假库统一按 select 裁列（2026-12-08）：真实库只回查询选出的列，漏选任何列都会立刻暴露。
    bidSupplier: {
      findFirst: jest.fn().mockImplementation(async ({ where, select }: any) => {
        const hit = roster.find((r) => r.projectId === where.projectId && r.supplierId === where.supplierId) ?? null;
        return hit ? pickRow(hit, select) : null;
      }),
      findMany: jest.fn().mockImplementation(async ({ where, select }: any) =>
        roster
          .filter((r) => r.supplierId === where.supplierId)
          .filter((r) =>
            where.project
              ? where.project.stage.in.includes((r.project as { stage: string }).stage)
              : matchId(where.projectId, r.projectId))
          .map((r) => pickRow(r, select))),
    },
    supplierBidSubmission: {
      // 与生产一致按 select 裁列：生产的投递查询只选列（含 decryptedPrice/envelopeVersion），
      // 假库若整行透传，将来生产 select 漏列不会在此红（评审 Important 2026-12-10）。
      findFirst: jest.fn().mockImplementation(async ({ where, select }: any) => {
        const row = subs.find(
          (s) => s.supplierId === where.supplierId && s.projectId === where.projectId && s.status === where.status,
        );
        return row ? pickRow(row, select) : null;
      }),
      findMany: jest.fn().mockImplementation(async ({ where, select }: any) =>
        subs
          .filter((s) => s.supplierId === where.supplierId && matchId(where.projectId, s.projectId) && s.status === where.status)
          .map((s) => pickRow(s, select))),
    },
    // BidEvaluationResult.supplierId / AwardLetterDelivery.supplierId 两列 = 名册行 id
    bidEvaluationResult: {
      findMany: jest.fn().mockImplementation(async ({ where, select }: any) =>
        evals
          .filter((e) => matchId(where.projectId, e.projectId))
          .map((e) => pickRow(e, select))),
    },
    awardLetterDelivery: {
      findMany: jest.fn().mockImplementation(async ({ where, select }: any) =>
        letters
          .filter((l) =>
            matchId(where.projectId, l.projectId) && (where.supplierId === undefined || matchId(where.supplierId, l.supplierId)))
          .map((l) => pickRow(l, select))),
    },
  };
  return new (SupplierPortalService as any)(db) as SupplierPortalService;
};

/** 已完结项目「我的结果」（2026-10-23）：中标事实源 = 评标结果的定标标记 winner
 *  （2026-12-08 多家中标改口径：中标人集合可多行，名次与「推荐」标记不决定中标）
 *  + 中标通知书投递——ProcurementRound 属 legacy 域（projectId 引 Project 表），
 *  与 BidProject 零交集，此前据其判中标恒不命中（列表同源缺陷一并修复）。 */
describe('SupplierPortalService.getMyOutcome', () => {
  const outcomeOf = (seed: Seed, stage = 'ARCHIVED', companyId: string | null = 'co-1') =>
    mkService({ ...seed, project: project('p1', stage, companyId) }).getMyOutcome(ME, 'p1');

  it('本人结果行在定标中标人集合里（winner；生成时默认第一名未废标行）→ AWARDED，中标金额=第一名报价（元侧），名次/得分齐', async () => {
    // 结果行的 winner 列得真的查出来（查询带上这一列）——假库按 select 给字段，漏选这条就红
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1530000, averageScore: 92.5 },
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 2, recommended: false, winner: false, disqualified: false, bidPrice: 1600000, averageScore: 88.1 },
      ],
    });
    expect(r).toMatchObject({
      outcome: 'AWARDED', awardAmount: 1530000, myRank: 1, myScore: 92.5, myBidPrice: 1530000, disqualified: false,
    });
  });

  it('并列中标：本人名次不是第一、结果行被标为中标 → 同样 AWARDED（名次与「推荐」标记都不决定中标）', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 2, recommended: true, winner: true, disqualified: false, bidPrice: 1550000, averageScore: 90 },
      ],
    });
    expect(r).toMatchObject({ outcome: 'AWARDED', myRank: 2, myScore: 90, myBidPrice: 1550000 });
    // 中标金额是本家的报价——并列中标各家金额不同，不能显示第一名的
    expect(r.awardAmount).toBe(1550000);
  });

  it('并列中标：本人名次第二、报价低于第一名 → 「我的结果」的中标金额也是本家的报价', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1600000, averageScore: 93 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 2, recommended: true, winner: true, disqualified: false, bidPrice: 1450000, averageScore: 90 },
      ],
    });
    expect(r.awardAmount).toBe(1450000);
    expect(r.myBidPrice).toBe(1450000);
  });

  it('本人凭中标通知书判中标、名次不是第一 → 中标金额取本家结果行的报价', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 2, recommended: true, winner: false, disqualified: false, bidPrice: 1550000, averageScore: 90 },
      ],
      letters: [{ projectId: 'p1', supplierId: MY_ROSTER }],
    });
    expect(r.outcome).toBe('AWARDED');
    expect(r.awardAmount).toBe(1550000);
  });

  it('本人凭中标通知书判中标、本人没有结果行 → 中标金额为空，不把别家中标人的报价当本家显示', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
      ],
      letters: [{ projectId: 'p1', supplierId: MY_ROSTER }],
    });
    expect(r.outcome).toBe('AWARDED');
    expect(r.awardAmount).toBeNull();
  });

  it('本人中标、本人结果行没有报价 → 中标金额为空，不拿同项目另一家中标人的报价顶', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 2, recommended: true, winner: true, disqualified: false, bidPrice: null, averageScore: 90 },
      ],
    });
    expect(r.awardAmount).toBeNull();
  });

  it('报价为 0 元时保留 0，不误判为空', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 0, averageScore: 95 },
      ],
    });
    expect(r.awardAmount).toBe(0);
    expect(r.myBidPrice).toBe(0);
  });

  it('未中标：中标金额取定标中标人里名次最前的一家（乱序返回也按名次取，不依赖数据库顺序）', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        // 刻意把 rank=2 的中标人排在 rank=1 前面：漏 sort(byRank) 会错拿 1520000
        { projectId: 'p1', supplierId: 'roster-third', rank: 2, recommended: true, winner: true, disqualified: false, bidPrice: 1520000, averageScore: 90 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 3, recommended: true, winner: false, disqualified: false, bidPrice: 1580000, averageScore: 85 },
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
      ],
    });
    expect(r.outcome).toBe('PARTICIPATED');
    expect(r.awardAmount).toBe(1500000);
  });

  it('未中标、第一名未废标但中标标在别家（第一名的标记被取消）→ 中标金额取被标为中标的那家', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: false, disqualified: false, bidPrice: 1400000, averageScore: 95 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 2, recommended: true, winner: false, disqualified: false, bidPrice: 1550000, averageScore: 90 },
        { projectId: 'p1', supplierId: 'roster-third', rank: 3, recommended: true, winner: true, disqualified: false, bidPrice: 1480000, averageScore: 88 },
      ],
    });
    expect(r.outcome).toBe('PARTICIPATED');
    expect(r.awardAmount).toBe(1480000);
  });

  it('脏数据：废标行误带 winner=true → 本人不判中标、topWinner 也跳过它', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: true, winner: true, disqualified: true, bidPrice: 1400000, averageScore: 95 },
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 2, recommended: true, winner: true, disqualified: false, bidPrice: 1500000, averageScore: 90 },
      ],
    });
    expect(r.outcome).toBe('PARTICIPATED');
    expect(r.disqualified).toBe(true);
    expect(r.awardAmount).toBe(1500000);
  });

  it('rank=1 且被推荐但无定标 winner 标记（2026-12-08 前的存量结果行）→ 不算中标，中标金额回退第一名未废标', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: true, winner: false, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 2, recommended: false, winner: false, disqualified: false, bidPrice: 1600000, averageScore: 88 },
      ],
    });
    expect(r).toMatchObject({ outcome: 'PARTICIPATED', myRank: 1, awardAmount: 1500000 });
  });

  it('结果行都没有中标标记（存量）、本人未中标 → 中标金额回退取第一名未废标的报价（乱序同样按名次取）', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: false, disqualified: true, bidPrice: 1400000, averageScore: 95 },
        // 刻意把 rank=3 排在 rank=2 前面
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 3, recommended: true, winner: false, disqualified: false, bidPrice: 1550000, averageScore: 89 },
        { projectId: 'p1', supplierId: 'roster-third', rank: 2, recommended: true, winner: false, disqualified: false, bidPrice: 1520000, averageScore: 90 },
      ],
    });
    expect(r.outcome).toBe('PARTICIPATED');
    expect(r.awardAmount).toBe(1520000);
  });

  it('结果行都没有中标标记（存量）、本人凭中标通知书判中标 → 中标金额取本家结果行的报价', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: false, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 2, recommended: true, winner: false, disqualified: false, bidPrice: 1550000, averageScore: 90 },
      ],
      letters: [{ projectId: 'p1', supplierId: MY_ROSTER }],
    });
    expect(r.awardAmount).toBe(1550000);
  });

  it('全部废标、没有任何未废标的结果行 → 中标金额为空', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: false, winner: false, disqualified: true, bidPrice: 1400000, averageScore: 95 },
      ],
    });
    expect(r.awardAmount).toBeNull();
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
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 2, recommended: true, winner: false, disqualified: false, bidPrice: 1550000, averageScore: 90 },
      ],
    });
    expect(r).toMatchObject({ outcome: 'PARTICIPATED', myRank: 2, myScore: 90, myBidPrice: 1550000, awardAmount: 1500000 });
  });

  it('rank=1 但被废标 → 不算中标；中标金额取未废标第一名', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: true, winner: false, disqualified: true, bidPrice: 1400000, averageScore: 95 },
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 2, recommended: false, winner: true, disqualified: false, bidPrice: 1500000, averageScore: 90 },
      ],
    });
    expect(r.outcome).toBe('PARTICIPATED');
    expect(r.awardAmount).toBe(1500000);
    expect(r.myRank).toBe(1);
    expect(r.disqualified).toBe(true);
  });

  it('本人排名第一且被推荐，但定标时中标标在别家（本人的标记被取消）→ 不算中标；名次与得分照常回显', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: true, winner: false, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 2, recommended: false, winner: true, disqualified: false, bidPrice: 1600000, averageScore: 88 },
      ],
    });
    expect(r).toMatchObject({ outcome: 'PARTICIPATED', myRank: 1, myScore: 93 });
  });

  it('中标通知书投给本人名册行 → AWARDED，即使评标名次不是第一', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 2, recommended: true, winner: false, disqualified: false, bidPrice: 1550000, averageScore: 90 },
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
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 3, recommended: false, winner: false, disqualified: false, bidPrice: 1580000, averageScore: 85 },
        { projectId: 'p1', supplierId: 'roster-me-2', rank: 2, recommended: true, winner: false, disqualified: false, bidPrice: 1550000, averageScore: 90 },
      ],
    });
    expect(r).toMatchObject({ outcome: 'PARTICIPATED', myRank: 2, myScore: 90, myBidPrice: 1550000 });
  });

  it('本人在同一项目有多条名册行：rank=1 废标而 rank=2 中标 → 选未废标的中标行，判中标并取中标行报价', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1'), rosterRow('roster-me-2', 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: false, winner: false, disqualified: true, bidPrice: 1400000, averageScore: 95 },
        { projectId: 'p1', supplierId: 'roster-me-2', rank: 2, recommended: true, winner: true, disqualified: false, bidPrice: 1550000, averageScore: 90 },
      ],
    });
    expect(r).toMatchObject({
      outcome: 'AWARDED', awardAmount: 1550000, myRank: 2, myScore: 90, myBidPrice: 1550000, disqualified: false,
    });
  });

  it('本人在同一项目有多条名册行：通知书发给了名次排后的那条 → 选中通知书对应的名册行取报价', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1'), rosterRow('roster-me-2', 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: true, winner: false, disqualified: false, bidPrice: 1400000, averageScore: 95 },
        { projectId: 'p1', supplierId: 'roster-me-2', rank: 2, recommended: true, winner: false, disqualified: false, bidPrice: 1550000, averageScore: 90 },
      ],
      letters: [{ projectId: 'p1', supplierId: 'roster-me-2' }],
    });
    expect(r).toMatchObject({ outcome: 'AWARDED', awardAmount: 1550000, myRank: 2, myBidPrice: 1550000 });
  });

  it('ABORTED → 流标；进行中 → outcome=null；仅有名册 → INVITED', async () => {
    expect((await outcomeOf({ roster: [rosterRow(MY_ROSTER, 'p1')], subs: [submission('p1')] }, 'ABORTED')).outcome).toBe('ABORTED');
    expect((await outcomeOf({ roster: [rosterRow(MY_ROSTER, 'p1')], link: true }, 'EVALUATING')).outcome).toBeNull();
    expect((await outcomeOf({ roster: [rosterRow(MY_ROSTER, 'p1', '未提交')], link: true })).outcome).toBe('INVITED');
  });

  // ── 81b（2026-12-10）：没有结果行的投递人，「我的报价」不再显示「—」 ──
  // 双信封投递的报价只在 decryptedPrice（万元，开标解密回写）；此前回退只读旧轨密封列
  // bidPrice（双信封行恒空）→ 「我的报价」恒「—」（同一账号在开标记录里看得到自己的报价）。

  it('无结果行的双信封投递（dual-v3，decryptedPrice=1 万元）→ 「我的报价」= 10000 元（万元经单位口径换算）', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1', { envelopeVersion: 'dual-v3', decryptedPrice: '1' })],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 12000, averageScore: 93 },
      ],
    });
    expect(r).toMatchObject({ outcome: 'PARTICIPATED', myBidPrice: 10000 });
  });

  it('流标项目（ABORTED）的双信封投递人同样显示本人解密报价（已解密回写才有）', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1', '已提交', 'ABORTED')],
      subs: [submission('p1', { envelopeVersion: 'dual-v3', decryptedPrice: '11111' })],
    }, 'ABORTED');
    expect(r).toMatchObject({ outcome: 'ABORTED', myBidPrice: 111110000 });
  });

  it('未解密（decryptedPrice 空，开标前流标）→ 仍是「—」（密封设计）', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1', '已提交', 'ABORTED')],
      subs: [submission('p1', { envelopeVersion: 'dual-v3', decryptedPrice: null })],
    }, 'ABORTED');
    expect(r.myBidPrice).toBeNull();
  });

  it('结果行的报价（元侧）仍优先于解密价——myEvalBidPrice 赢', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1', { envelopeVersion: 'dual-v3', decryptedPrice: '153.95' })],
      evals: [
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1539500, averageScore: 92 },
      ],
    });
    expect(r.myBidPrice).toBe(1539500);
  });

  it('旧轨密封列回退不变：legacy 投递读解封 bidPrice（元/自由文本原文）', async () => {
    const r = await outcomeOf({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1', { envelopeVersion: null, bidPrice: sealField('1539500', process.env.KMS_SECRET!) })],
    });
    expect(r.outcome).toBe('PARTICIPATED');
    expect(r.myBidPrice).toBe('1539500');
  });

  it('本人不在名册、仅有公司归属 → 不判中标，中标金额仍是第一名报价', async () => {
    const r = await outcomeOf({
      link: true,
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1500000, averageScore: 93 },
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
  // winner 生成时默认第一名未废标行（这里都未废标，所以第一名即中标人）
  const meRank = (rank: number, projectId: string, bidPrice: number, averageScore: number): EvalRow => ({
    projectId, supplierId: MY_ROSTER, rank, recommended: rank <= 3, winner: rank === 1, disqualified: false, bidPrice, averageScore,
  });
  const otherRank = (rank: number, projectId: string, bidPrice: number, averageScore: number): EvalRow => ({
    projectId, supplierId: OTHER_ROSTER, rank, recommended: rank <= 3, winner: rank === 1, disqualified: false, bidPrice, averageScore,
  });

  it('本人名册行排名第一（生成时默认即中标人）→ 该行 AWARDED，中标金额与我的报价取评标结果', async () => {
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

  it('并列中标：本人名次不是第一、结果行被标为中标 → 该行 AWARDED', async () => {
    const rows = await mkService({
      roster: [rosterRow(MY_ROSTER, 'p1')],
      subs: [submission('p1')],
      evals: [
        { projectId: 'p1', supplierId: OTHER_ROSTER, rank: 1, recommended: true, winner: true, disqualified: false, bidPrice: 1600000, averageScore: 88.1 },
        { projectId: 'p1', supplierId: MY_ROSTER, rank: 2, recommended: true, winner: true, disqualified: false, bidPrice: 1550000, averageScore: 90 },
      ],
    }).listCompletedProjects(ME);
    expect(rows.map((x) => x.outcome)).toEqual(['AWARDED']);
    // 「我的投标·已完成」与「合作历史」的中标金额列：本人中标时是本家的报价
    expect(rows[0].awardAmount).toBe(1550000);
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

  it('81b：无结果行的双信封投递（含流标）→ 列表「我的报价」取 decryptedPrice 换算，不再「—」', async () => {
    const rows = await mkService({
      roster: [
        rosterRow(MY_ROSTER, 'p1'),
        rosterRow('roster-me-2', 'p2', '已提交', 'ABORTED'),
      ],
      subs: [
        submission('p1', { envelopeVersion: 'dual-v3', decryptedPrice: '1' }),
        submission('p2', { envelopeVersion: 'dual-v3', decryptedPrice: '11111' }),
      ],
      // p1 只有别家（中标人）的结果行，本人没有 → 本人报价须走投递轨道
      evals: [otherRank(1, 'p1', 12000, 93)],
    }).listCompletedProjects(ME);
    expect(rows.find((x) => x.projectId === 'p1')).toMatchObject({ outcome: 'PARTICIPATED', myBidPrice: 10000 });
    expect(rows.find((x) => x.projectId === 'p2')).toMatchObject({ outcome: 'ABORTED', myBidPrice: 111110000 });
  });
});
