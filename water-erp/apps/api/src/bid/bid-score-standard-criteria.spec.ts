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

/** 得分点备注（2026-12-07 用户裁定新增，非必填）：编写域自由备注——create/batch 落库、
 *  update 局部更新（不带 remark 不动存量），与 evidenceHint 同一透传口径。 */
describe('BidScoreStandardService 得分点备注', () => {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'bp1' }]),
    bidProject: {
      update: jest.fn(),
      findUnique: jest.fn().mockResolvedValue({ stage: 'DOWNLOAD' }),
    },
    bidSupervisionLog: { create: jest.fn() },
    bidScorePoint: {
      create: jest.fn().mockResolvedValue({ id: 'p1' }),
      update: jest.fn().mockResolvedValue({ id: 'p1' }),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      delete: jest.fn(),
    },
  };
  const prisma = {
    bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'DOWNLOAD', name: '测试项目' }) },
    bidScoreItem: { findFirst: jest.fn().mockResolvedValue({ id: 'it1', projectId: 'bp1', category: 'TECHNICAL', name: '技术', maxScore: 40, project: { stage: 'DOWNLOAD' } }) },
    bidScorePoint: { findFirst: jest.fn().mockResolvedValue({ id: 'p1', scoreItemId: 'it1', fullScore: 10 }) },
    $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
  };
  const validator = { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn() };
  const service = new BidScoreStandardService(prisma as any, validator as any);

  beforeEach(() => jest.clearAllMocks());

  it('create 携带 remark → 落库；缺省 null', async () => {
    await service.createScorePoint('bp1', 'it1', { name: '服务方案', fullScore: 10, remark: '内部口径备注' } as any);
    expect(tx.bidScorePoint.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ remark: '内部口径备注' }),
    }));
    await service.createScorePoint('bp1', 'it1', { name: '进度', fullScore: 5 } as any);
    expect(tx.bidScorePoint.create).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ remark: null }),
    }));
  });

  it('update 携带 remark（含空串=清除）→ 落库；不带 remark 不动存量', async () => {
    await service.updateScorePoint('bp1', 'it1', 'p1', { remark: '改备注' } as any);
    expect(tx.bidScorePoint.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ remark: '改备注' }),
    }));
    await service.updateScorePoint('bp1', 'it1', 'p1', { remark: '' } as any);
    expect(tx.bidScorePoint.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ remark: '' }),
    }));
    await service.updateScorePoint('bp1', 'it1', 'p1', { fullScore: 8 } as any);
    expect(tx.bidScorePoint.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.not.objectContaining({ remark: expect.anything() }),
    }));
  });

  it('batch 导入携带 remark → 落库；缺省 null', async () => {
    await service.batchCreateScorePoints('bp1', 'it1', { points: [{ name: 'a', fullScore: 5, remark: 'r1' }, { name: 'b', fullScore: 5 }] } as any);
    expect(tx.bidScorePoint.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [
        expect.objectContaining({ name: 'a', remark: 'r1' }),
        expect.objectContaining({ name: 'b', remark: null }),
      ],
    }));
  });
});
