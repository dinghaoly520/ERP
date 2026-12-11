import { AwardTool } from './award.tool';

/** 2026-11-04 数据广度补齐：成交结果（评标定标明细）此前项目级点名不可查。
 *  2026-12-10 票 81a：夹具改成真实形态——默认评标办法前三名都是中标候选人（recommended），
 *  中标人判据＝winner 列（2026-12-08 多家中标裁定，迁移已回填存量），「被推荐」≠中标。 */
function makeTool() {
  const prisma: any = {
    bidProject: { findFirst: jest.fn() },
    bidEvaluationResult: { findMany: jest.fn().mockResolvedValue([]) },
  };
  return { prisma, tool: new AwardTool(prisma) };
}

const ADMIN = { user: { sub: 'u', role: 'admin', companyId: null } };

it('by_project：按名定位项目 → 排名卡（第一名＝中标人、其余推荐行＝中标候选人、废标注）+ 价格对比卡', async () => {
  const { prisma, tool } = makeTool();
  prisma.bidProject.findFirst.mockResolvedValue({ id: 'p1', name: '岷江流域防洪治理工程勘察设计', projectCode: 'SWHI-TP-1', stage: 'ARCHIVED' });
  prisma.bidEvaluationResult.findMany.mockResolvedValue([
    { rank: 1, supplierName: '中科院成都信息技术', averageScore: 91.2, bidPrice: 4756000, recommended: true, winner: true, disqualified: false },
    { rank: 2, supplierName: '某建设公司', averageScore: 85.4, bidPrice: 4800000, recommended: true, winner: false, disqualified: false },
    { rank: 3, supplierName: '某监理公司', averageScore: 82.1, bidPrice: 4900000, recommended: false, winner: false, disqualified: false },
    { rank: null, supplierName: '某围标公司', averageScore: null, bidPrice: null, recommended: false, winner: false, disqualified: true },
  ]);
  const r = await tool.execute({ action: 'by_project', keyword: '岷江' }, ADMIN);
  const cards = r.cards as Array<Record<string, unknown>>;
  expect(cards[0].title).toBe('岷江流域防洪治理工程勘察设计·评审排名与报价');
  const rows = cards[0].rows as Array<Record<string, unknown>>;
  expect(rows[0]).toMatchObject({ rank: 1, supplier: '中科院成都信息技术', price: '475.6万', note: '中标人' });
  // 第二、三名是中标候选人（默认办法前三名都被推荐），不得标成中标
  expect(rows[1]).toMatchObject({ supplier: '某建设公司', note: '中标候选人' });
  expect(rows[2]).toMatchObject({ supplier: '某监理公司', note: '-' });
  expect(rows[3]).toMatchObject({ note: '废标' });
  expect(cards[1].title).toContain('价格对比');
});

it('by_project：并列中标（多家 winner）→ 各标「中标人」，候选人仍标「中标候选人」', async () => {
  const { prisma, tool } = makeTool();
  prisma.bidProject.findFirst.mockResolvedValue({ id: 'p1', name: '并列中标项目', projectCode: 'SWHI-TP-2', stage: 'ARCHIVED' });
  prisma.bidEvaluationResult.findMany.mockResolvedValue([
    { rank: 1, supplierName: '甲公司', averageScore: 91, bidPrice: 1000000, recommended: true, winner: true, disqualified: false },
    { rank: 2, supplierName: '乙公司', averageScore: 90, bidPrice: 1050000, recommended: true, winner: true, disqualified: false },
    { rank: 3, supplierName: '丙公司', averageScore: 89, bidPrice: 1080000, recommended: true, winner: false, disqualified: false },
  ]);
  const r = await tool.execute({ action: 'by_project', keyword: '并列' }, ADMIN);
  const rows = (r.cards as Array<Record<string, unknown>>)[0].rows as Array<Record<string, unknown>>;
  expect(rows.map((x) => x.note)).toEqual(['中标人', '中标人', '中标候选人']);
});

it('recent：只取定标中标人（winner 列）——候选人行不进「最近成交结果」', async () => {
  const { prisma, tool } = makeTool();
  const all = [
    { projectId: 'p1', supplierName: '甲公司', averageScore: 91, bidPrice: 4756000, winner: true, generatedAt: new Date('2026-12-01'), project: { name: '项目一', projectCode: 'PC-1', stage: 'ARCHIVED' } },
    { projectId: 'p1', supplierName: '乙公司', averageScore: 88, bidPrice: 4800000, winner: false, generatedAt: new Date('2026-12-01'), project: { name: '项目一', projectCode: 'PC-1', stage: 'ARCHIVED' } },
    { projectId: 'p2', supplierName: '丙公司', averageScore: 90, bidPrice: 3900000, winner: true, generatedAt: new Date('2026-11-28'), project: { name: '项目二', projectCode: 'PC-2', stage: 'ARCHIVED' } },
  ];
  // 假库按 where 真过滤（winner 条件漏了就全绿，缺陷被盖住）
  prisma.bidEvaluationResult.findMany.mockImplementation(async ({ where }: any) =>
    all.filter((x) => (where?.winner === undefined ? true : x.winner === where.winner)));
  const r = await tool.execute({ action: 'recent' }, ADMIN);
  // 标题计数＝行数（并列中标一项目多行），故用「条」不用「项」（2026-12-10 用户裁定，避免行数≠项目数歧义）
  expect((r.cards as Array<Record<string, unknown>>)[0].title).toBe('最近成交结果（2 条）');
  const rows = ((r.cards as Array<Record<string, unknown>>)[0].rows as Array<Record<string, unknown>>);
  expect(rows.map((x) => x.supplier)).toEqual(['甲公司', '丙公司']);
  expect(rows.every((x) => x.supplier !== '乙公司')).toBe(true);
});

it('recent：公司口径穿 project 关系（结果表无 companyId）', async () => {
  const { prisma, tool } = makeTool();
  await tool.execute({ action: 'recent' }, { user: { sub: 'u', role: 'leader', companyId: 'co-1' } });
  expect(prisma.bidEvaluationResult.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ winner: true, project: expect.objectContaining({ companyId: 'co-1' }) }),
    }),
  );
});

it('工具描述不用「推荐中标」当成交口径（推荐＝候选人，不是中标人）', () => {
  const { tool } = makeTool();
  expect(tool.description).not.toContain('推荐中标');
  expect(tool.description).toContain('中标人');
});

it('by_project 未生成结果 → 优雅空态卡', async () => {
  const { prisma, tool } = makeTool();
  prisma.bidProject.findFirst.mockResolvedValue({ id: 'p2', name: '在办项目' });
  const r = await tool.execute({ action: 'by_project', keyword: '在办' }, ADMIN);
  const card = (r.cards as Array<Record<string, unknown>>)[0];
  expect(card.type).toBe('metric');
  expect((card.metrics as Array<{ value: string }>)[0].value).toBe('尚未生成评标结果');
});
