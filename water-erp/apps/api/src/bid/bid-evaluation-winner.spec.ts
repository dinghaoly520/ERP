import { BadRequestException, ConflictException } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import { stripComments } from '../../test/helpers/strip-comments';
import { BidEvaluationResultsService } from './bid-evaluation-results.service';

/** 并列中标标记（2026-12-08 多家中标，spec 2026-12-08-multi-winner-design）：
 *  定标事实=winner 集合——生成默认 rank1；标记/取消经 :3007；公告发布/通知书发出后锁定。 */
describe('setEvaluationWinner', () => {
  const mkSvc = (prisma: Record<string, any>) =>
    new BidEvaluationResultsService(prisma as never, {} as never, {} as never, {} as never, {} as never);

  const mkPrisma = (opts: {
    row?: { winner: boolean; disqualified?: boolean } | null;
    remainingWinners?: number;
    publishedWinNotice?: number;
    deliveredLetters?: number;
  }) => ({
    bidEvaluationResult: {
      findUnique: jest.fn().mockResolvedValue(opts.row === undefined ? { supplierName: '甲', rank: 2, disqualified: false, winner: false } : opts.row),
      count: jest.fn().mockResolvedValue(opts.remainingWinners ?? 1),
      update: jest.fn().mockResolvedValue({}),
    },
    bidProject: { findUnique: jest.fn().mockResolvedValue({ projectCode: 'SWHI-TP-1', name: '测试' }) },
    announcement: { count: jest.fn().mockResolvedValue(opts.publishedWinNotice ?? 0) },
    awardLetterDelivery: { count: jest.fn().mockResolvedValue(opts.deliveredLetters ?? 0) },
    bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  });

  it('标记非废标行为中标 → 更新+监督日志+审计', async () => {
    const prisma = mkPrisma({});
    const svc = mkSvc(prisma);
    const r = await svc.setEvaluationWinner('p1', 's1', true, { userId: 'u1', username: '张三' });
    expect(r).toMatchObject({ supplierId: 's1', winner: true });
    expect(prisma.bidEvaluationResult.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { winner: true } }),
    );
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalled();
    expect(prisma.auditLog.create).toHaveBeenCalled();
  });

  it('取消最后一家中标 → 400 WINNER_LAST_ONE（至少保留一家）', async () => {
    const prisma = mkPrisma({ row: { winner: true, disqualified: false }, remainingWinners: 0 });
    const err = await mkSvc(prisma).setEvaluationWinner('p1', 's1', false).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({ code: 'WINNER_LAST_ONE' });
  });

  it('标记废标行 → 400（废标不可中标）', async () => {
    const prisma = mkPrisma({ row: { winner: false, disqualified: true } });
    const err = await mkSvc(prisma).setEvaluationWinner('p1', 's1', true).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({ code: 'WINNER_INVALID' });
  });

  it('中标公告已发布（覆盖 WIN_BID_NOTICE 与 PMI 业务编号）→ 409 WINNER_LOCKED（定标事实已对外）', async () => {
    const prisma = mkPrisma({ publishedWinNotice: 1 }) as any;
    prisma.bidProject.findUnique.mockResolvedValue({
      projectCode: 'BID-INTERNAL-1',
      projectManagementItemId: 'pmi-1',
      name: '测试',
    });
    prisma.projectManagementItem = {
      findUnique: jest.fn().mockResolvedValue({ projectCode: 'SWHI-TP-1' }),
    };
    const err = await mkSvc(prisma).setEvaluationWinner('p1', 's1', true).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({ code: 'WINNER_LOCKED' });
    expect(prisma.announcement.count).toHaveBeenCalledWith({
      where: {
        type: { in: expect.arrayContaining(['WIN_BID_NOTICE', 'WIN_NOTICE', 'PRE_WIN_NOTICE']) },
        status: 'PUBLISHED',
        relatedProjectCode: { in: expect.arrayContaining(['BID-INTERNAL-1', 'SWHI-TP-1']) },
      },
    });
  });

  it('通知书已发出 → 409 WINNER_LOCKED', async () => {
    const prisma = mkPrisma({ deliveredLetters: 1 });
    await expect(mkSvc(prisma).setEvaluationWinner('p1', 's1', true)).rejects.toBeInstanceOf(ConflictException);
  });

  it('结果行不存在 / 幂等同值 → 400 / 直接返回不写', async () => {
    const prisma = mkPrisma({ row: null });
    await expect(mkSvc(prisma).setEvaluationWinner('p1', 'sx', true)).rejects.toBeInstanceOf(BadRequestException);
    const prisma2 = mkPrisma({ row: { winner: true, disqualified: false } });
    const r = await mkSvc(prisma2).setEvaluationWinner('p1', 's1', true);
    expect(r.winner).toBe(true);
    expect(prisma2.bidEvaluationResult.update).not.toHaveBeenCalled();
  });
});

/** 接线与生成默认值绊线 */
describe('winner 列接线', () => {
  const results = stripComments(readFileSync(join(__dirname, 'bid-evaluation-results.service.ts'), 'utf8'));

  test('生成评标结果：rank1 非废标行默认 winner=true（与 recommended 并列落列）', () => {
    expect(results).toContain('winner: !r.disqualified && index === 0,');
    expect(results).toContain('recommended: !r.disqualified && index < winnerCount,');
  });

  test('controller：PATCH evaluation-results/winner 挂 AssignedHostGuard 并路由到 setEvaluationWinner', () => {
    const ctrl = stripComments(readFileSync(join(__dirname, 'bid.controller.ts'), 'utf8'));
    expect(ctrl).toContain("@Patch('projects/:id/evaluation-results/winner')");
    expect(ctrl).toContain('this.evalResults.setEvaluationWinner(');
  });
});
