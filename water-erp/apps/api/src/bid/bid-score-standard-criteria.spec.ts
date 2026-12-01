import { BidScoreStandardService } from './bid-score-standard.service';

/** 评分项细则/评审要点落库（2026-12-01 一体化 spec Task 2）：此前 DTO 不收两列，
 *  编写侧全套同构需要把 scoringCriteria/evidenceHint 一并写入权威模型。 */
describe('BidScoreStandardService 评分项细则字段', () => {
  // 事务桩须覆盖 reassertScoreItemsEditableInTx（$queryRaw 行锁 + findUnique 复查）与
  // logScoreStdOp（bidSupervisionLog.create）——缺任一即以 TypeError 夭折在断言之前。
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'bp1' }]),
    bidProject: {
      update: jest.fn(),
      findUnique: jest.fn().mockResolvedValue({ stage: 'DOWNLOAD' }),
    },
    bidSupervisionLog: { create: jest.fn() },
    bidScoreItem: {
      create: jest.fn().mockResolvedValue({ id: 'it1', name: '技术方案', points: [] }),
      update: jest.fn().mockResolvedValue({ id: 'it1', name: '技术方案', points: [] }),
    },
  };
  const prisma = {
    bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'DOWNLOAD', name: '测试项目' }) },
    bidScoreItem: { findFirst: jest.fn().mockResolvedValue({ id: 'it1', projectId: 'bp1', category: 'TECHNICAL', name: '旧名', maxScore: 40 }) },
    $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
  };
  const validator = { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn() };
  const service = new BidScoreStandardService(prisma as any, validator as any);

  beforeEach(() => jest.clearAllMocks());

  it('create 携带 scoringCriteria/evidenceHint → 落库', async () => {
    await service.createScoreItem('bp1', {
      category: 'TECHNICAL', name: '技术方案', maxScore: 40,
      scoringCriteria: '完全响应得满分', evidenceHint: '技术偏离表',
    } as any, { userId: 'u1', role: 'staff' });
    expect(tx.bidScoreItem.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ scoringCriteria: '完全响应得满分', evidenceHint: '技术偏离表' }),
    }));
  });

  it('update 仅带 scoringCriteria → diff 留痕 + 落库', async () => {
    await service.updateScoreItem('bp1', 'it1', {
      scoringCriteria: '新细则',
    } as any, { userId: 'u1', role: 'staff' });
    expect(tx.bidScoreItem.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ scoringCriteria: '新细则' }),
    }));
    expect(tx.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ result: expect.stringContaining('评分细则已更新') }),
    }));
  });

  // review I-1：null 过 @IsOptional 到服务层仍是 null，与存量 null 相比是无变化——
  // 旧判定 `null !== (existing ?? '')` 恒真，会给零变化写伪监督日志。
  it('update 携 null 且存量亦 null（无变化）→ 不产生伪监督日志', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValueOnce({ id: 'it1', projectId: 'bp1', category: 'TECHNICAL', name: '旧名', maxScore: 40, scoringCriteria: null, evidenceHint: null });
    await service.updateScoreItem('bp1', 'it1', { scoringCriteria: null } as any, { userId: 'u1', role: 'staff' });
    expect(tx.bidSupervisionLog.create).not.toHaveBeenCalled();
  });
});
