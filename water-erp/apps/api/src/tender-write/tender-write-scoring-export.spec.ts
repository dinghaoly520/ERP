import { BadRequestException } from '@nestjs/common';
import { TenderWriteService } from './tender-write.service';
import type { ScoringStandardSnapshot } from '@water-erp/shared';

/** 导出评分链（2026-12-01 一体化 spec Task 4）：PMI 权威优先、草稿迁移兜底、三闸导出闸。 */
describe('TenderWriteService 评分导出链', () => {
  const build = (prisma: Record<string, any>) =>
    new TenderWriteService({} as any, {} as any, prisma as any);

  const snapshot: ScoringStandardSnapshot = {
    items: [
      { category: 'QUALIFICATION', name: '资格审查', maxScore: 0, points: [] },
      { category: 'TECHNICAL', name: '技术方案', maxScore: 60, scoringCriteria: '完全响应满分', points: [{ name: '施工组织', fullScore: 40 }, { name: '参数响应', fullScore: 20 }] },
      { category: 'PRICE', name: '价格部分', maxScore: 40, scoringCriteria: '价格分=（评审基准价/评审报价）×40', points: [{ name: '价格分', fullScore: 40 }] },
    ],
  };

  it('resolveDraftScoringSnapshot：v2 直用、旧形状迁移、畸形拒识', () => {
    const svc = build({});
    expect(svc.resolveDraftScoringSnapshot({ scoringItems: snapshot.items })).toEqual(snapshot);
    expect(svc.resolveDraftScoringSnapshot({ scoringItems: [{ factor: '价格部分', score: '40', criteria: '公式', note: '/' }] })?.items[0].name).toBe('价格部分');
    expect(svc.resolveDraftScoringSnapshot({ scoringItems: '垃圾' })).toBeNull();
    expect(svc.resolveDraftScoringSnapshot({})).toBeNull();
  });

  it('tryLoadScoringSnapshotFromPmi：BP 存在 → BidScoreItem 归一快照', async () => {
    const prisma = {
      bidProject: { findFirst: jest.fn().mockResolvedValue({ id: 'bp1' }) },
      bidScoreItem: {
        findMany: jest.fn().mockResolvedValue([
          { category: 'TECHNICAL', name: '技术方案', maxScore: '60', scoringCriteria: '细则', evidenceHint: null,
            points: [{ name: '施工组织', fullScore: '40', evidenceHint: '要点', objective: true, seq: 0 }] },
        ]),
      },
    };
    const svc = build(prisma);
    const snap = await svc.tryLoadScoringSnapshotFromPmi('pmi-1', 2);
    expect(prisma.bidProject.findFirst).toHaveBeenCalledWith({ where: { projectManagementItemId: 'pmi-1', round: 2 }, select: { id: true } });
    expect(snap?.items[0].maxScore).toBe(60);
    expect(snap?.items[0].points[0].fullScore).toBe(40);
  });

  it('BP 不存在 → null（不凭空建 BP）', async () => {
    const prisma = { bidProject: { findFirst: jest.fn().mockResolvedValue(null) } };
    const svc = build(prisma);
    expect(await svc.tryLoadScoringSnapshotFromPmi('pmi-x', 1)).toBeNull();
  });

  it('assertExportScoringReady：完整标准放行；未填/不完整分别报错', () => {
    const svc = build({});
    expect(() => svc.assertExportScoringReady(snapshot)).not.toThrow();
    expect(() => svc.assertExportScoringReady(null)).toThrow(BadRequestException);
    const incomplete: ScoringStandardSnapshot = { items: [{ category: 'TECHNICAL', name: '技术', maxScore: 100, points: [] }] };
    expect(() => svc.assertExportScoringReady(incomplete)).toThrow(/未设置得分点/);
  });

  it('scoringSnapshotToDocxRows：类目前缀/通过制/得分点圈号拼接/说明列', async () => {
    const { scoringSnapshotToDocxRows } = await import('@water-erp/shared');
    const rows = scoringSnapshotToDocxRows(snapshot);
    expect(rows[0].score).toBe('通过制');
    expect(rows[1].factor).toBe('技术评审·技术方案');
    expect(rows[1].score).toBe('60');
    expect(rows[1].criteria).toContain('完全响应满分');
    expect(rows[1].criteria).toContain('①施工组织（满分40）');
    expect(rows[1].criteria).toContain('②参数响应（满分20）');
    expect(rows[2].criteria).toContain('价格分=（评审基准价/评审报价）×40');
    expect(rows[0].note).toBe('/');
  });
});
