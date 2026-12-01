import { BidScoreStandardService } from './bid-score-standard.service';

/** U6（2026-11-23 评分标准链路审查）：模板保存重名冲突——同名同创建者此前可直接重复 create，
 *  模板列表堆积重名项。独立 spec 文件（bid.service.spec.ts 为并行会话领地，勿并入）。 */
describe('BidScoreStandardService 评分模板重名（U6）', () => {
  const prisma = {
    bidScoreItem: { findMany: jest.fn() },
    bidProject: { findUnique: jest.fn() },
    scoreTemplate: { findFirst: jest.fn(), create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
    $transaction: jest.fn(),
  };
  const validator = {
    assertPassFailMaxScore: jest.fn(),
    assertPointsSumWithinMax: jest.fn(),
  };
  const service = new BidScoreStandardService(prisma as any, validator as any);

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.bidScoreItem.findMany.mockResolvedValue([
      { category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] },
    ]);
    prisma.bidProject.findUnique.mockResolvedValue(null);
  });

  it('同名同创建者再存 → 409 TEMPLATE_NAME_EXISTS，不重复创建', async () => {
    prisma.scoreTemplate.findFirst.mockResolvedValue({ id: 'tpl-1' });
    await expect(service.saveScoreTemplate('p1', '我的模板', 'u1', '陈源远')).rejects.toMatchObject({
      response: { code: 'TEMPLATE_NAME_EXISTS' },
    });
    expect(prisma.scoreTemplate.create).not.toHaveBeenCalled();
  });

  it('同名不同创建者 → 放行创建（私有模板按创建者各自命名空间）', async () => {
    prisma.scoreTemplate.findFirst.mockResolvedValue(null);
    prisma.scoreTemplate.create.mockResolvedValue({ id: 'tpl-new' });
    await expect(service.saveScoreTemplate('p1', '我的模板', 'u2', '马岚')).resolves.toBeDefined();
    expect(prisma.scoreTemplate.create).toHaveBeenCalled();
  });

  it('saveScoreTemplate 快照含项级评分细则/评审要点（Task 11：模板往返不丢列）', async () => {
    prisma.scoreTemplate.findFirst.mockResolvedValue(null);
    prisma.bidScoreItem.findMany.mockResolvedValue([
      { category: 'TECHNICAL', name: '技术评分', maxScore: 50, scoringCriteria: '按方案优劣分档评分', evidenceHint: '见技术部分', points: [] },
      { category: 'PRICE', name: '价格评分', maxScore: 50, scoringCriteria: null, evidenceHint: null, points: [] },
    ]);
    prisma.scoreTemplate.create.mockResolvedValue({ id: 'tpl-x' });
    await service.saveScoreTemplate('p1', '带细则模板', 'u1', '陈源远');
    const payload = prisma.scoreTemplate.create.mock.calls[0][0].data.payload;
    expect(payload.items[0]).toMatchObject({ scoringCriteria: '按方案优劣分档评分', evidenceHint: '见技术部分' });
    expect(payload.items[1]).toMatchObject({ scoringCriteria: null, evidenceHint: null });
  });

  it('listScoreTemplates select 含 payload（Task 11：local 应用免逐模板取详情）', async () => {
    prisma.scoreTemplate.findMany.mockResolvedValue([]);
    await service.listScoreTemplates('u1');
    expect(prisma.scoreTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ payload: true }),
    }));
  });

  it('applyScoreTemplateById 落库项级细则/要点与得分点要点（Task 11：此前静默丢弃）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: '项目A' });
    prisma.scoreTemplate.findUnique.mockResolvedValue({
      id: 'tpl-1',
      name: '带细则模板',
      payload: {
        items: [
          {
            category: 'TECHNICAL', name: '技术评分', maxScore: 50,
            scoringCriteria: '按方案优劣分档评分', evidenceHint: '见技术部分',
            points: [{ name: '技术方案', fullScore: 50, evidenceHint: '技术方案章节', objective: false }],
          },
          { category: 'PRICE', name: '价格评分', maxScore: 50, points: [] },
        ],
      },
    });
    const tx = {
      $queryRaw: jest.fn(),
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'SUBMIT' }), update: jest.fn() },
      bidScoreItem: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockResolvedValue({ id: 'item-1' }) },
      bidScorePoint: { createMany: jest.fn() },
      bidSupervisionLog: { create: jest.fn() },
    };
    prisma.$transaction.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));
    prisma.bidScoreItem.findMany.mockResolvedValue([]); // 末尾 listScoreItems 回读
    await service.applyScoreTemplateById('p1', 'tpl-1', { userId: 'u1', role: 'bid_host' });
    expect(tx.bidScoreItem.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ name: '技术评分', scoringCriteria: '按方案优劣分档评分', evidenceHint: '见技术部分' }),
    }));
    expect(tx.bidScorePoint.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [expect.objectContaining({ name: '技术方案', evidenceHint: '技术方案章节', objective: false })],
    }));
  });
});
