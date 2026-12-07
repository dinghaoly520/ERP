import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertScoringMatchesLatestExport,
  buildScoringFingerprint,
  getScoringExportStatus,
  loadBpScoringSnapshot,
  recordScoringExportFingerprint,
} from './scoring-export-fingerprint.util';
import type { ScoringStandardSnapshot } from '@water-erp/shared';

/** 导出一致性指纹（2026-12-07 用户裁定：导出后只改评分标准 → 开标/启动评标双点硬拦）。 */
describe('scoring-export-fingerprint.util', () => {
  const snapshot = (over: Partial<ScoringStandardSnapshot['items'][number]> = {}): ScoringStandardSnapshot => ({
    items: [
      { category: 'TECHNICAL', name: '技术方案', maxScore: 60, scoringCriteria: '细则', points: [{ name: '施工组织', fullScore: 60 }] },
      { category: 'PRICE', name: '价格', maxScore: 40, points: [], ...over },
    ],
  });

  it('内容变更 → 指纹变；空白/数字归一不误报', () => {
    const a = buildScoringFingerprint(snapshot());
    expect(buildScoringFingerprint(snapshot())).toBe(a); // 稳定
    expect(buildScoringFingerprint(snapshot({ maxScore: 41 }))).not.toBe(a); // 改分值
    expect(buildScoringFingerprint(snapshot({ name: '价格分' }))).not.toBe(a); // 改名
    // trim 后等价（与 docx 渲染口径一致——scoringSnapshotToDocxRows 渲染前 trim；数字经 Number 归一）
    expect(buildScoringFingerprint({ items: [{ category: 'PRICE' as const, name: '价格 ', maxScore: 40, points: [] }] }))
      .toBe(buildScoringFingerprint({ items: [{ category: 'PRICE' as const, name: '价格', maxScore: 40.0, points: [] }] }));
  });

  it('remark 不入指纹——只改备注不算与文件不一致（2026-12-07 裁定）', () => {
    const withRemark = { items: [{ category: 'PRICE', name: '价格', maxScore: 40, points: [{ name: '价格分', fullScore: 40, remark: '内部备注' }] }] };
    const without = { items: [{ category: 'PRICE', name: '价格', maxScore: 40, points: [{ name: '价格分', fullScore: 40 }] }] };
    expect(buildScoringFingerprint(withRemark as never)).toBe(buildScoringFingerprint(without as never));
  });

  it('记录→比对：一致放行；改后 409 SCORING_EXPORT_STALE；无记录放行', async () => {
    const store = new Map<string, { value: string }>();
    const rows = [
      { category: 'TECHNICAL', name: '技术方案', maxScore: '60', scoringCriteria: '细则', evidenceHint: null,
        points: [{ name: '施工组织', fullScore: '60', evidenceHint: null, objective: true, seq: 0 }] },
    ];
    const prisma = {
      systemConfig: {
        findUnique: jest.fn(async ({ where: { key } }: { where: { key: string } }) => store.get(key) ?? null),
        upsert: jest.fn(async ({ where: { key }, create }: { where: { key: string }; create: { key: string; value: string } }) => {
          store.set(key, { value: create.value });
          return {};
        }),
      },
      bidScoreItem: { findMany: jest.fn().mockResolvedValue(rows) },
    } as never;

    // 记录的快照须与 mock 库内行一致（TECHNICAL 技术方案 60 + 施工组织 60）
    await recordScoringExportFingerprint(prisma, 'bp1', {
      items: [{ category: 'TECHNICAL', name: '技术方案', maxScore: 60, scoringCriteria: '细则', points: [{ name: '施工组织', fullScore: 60 }] }],
    });
    await expect(assertScoringMatchesLatestExport(prisma, 'bp1')).resolves.toBeUndefined(); // 未改 → 放行
    expect((await getScoringExportStatus(prisma, 'bp1')).matches).toBe(true);

    // 模拟导出后修改评分标准（库内已与导出时不同）
    (prisma as { bidScoreItem: { findMany: jest.Mock } }).bidScoreItem.findMany.mockResolvedValue([
      { ...rows[0], name: '技术方案（改）' },
    ]);
    await expect(assertScoringMatchesLatestExport(prisma, 'bp1')).rejects.toMatchObject({
      status: 409,
      response: { code: 'SCORING_EXPORT_STALE', error: '评分标准在导出采购文件后已变更，请重新导出并更新盖章版后再继续' },
    });
    expect((await getScoringExportStatus(prisma, 'bp1')).matches).toBe(false);

    // 无记录（未导出过/手动上传轨道/存量项目）→ 不设闸
    await expect(assertScoringMatchesLatestExport(prisma, 'bp-no-record')).resolves.toBeUndefined();
    expect((await getScoringExportStatus(prisma, 'bp-no-record')).exportedAt).toBeNull();
  });

  it('loadBpScoringSnapshot：与导出读路径同序（category asc + createdAt asc；points seq asc）', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { category: 'PRICE', name: '价格', maxScore: '40', points: [] },
      { category: 'TECHNICAL', name: '技术', maxScore: '60', points: [{ name: 'a', fullScore: '60', evidenceHint: null, objective: true }] },
    ]);
    const snap = await loadBpScoringSnapshot({ bidScoreItem: { findMany } } as never, 'bp1');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId: 'bp1' },
      orderBy: [{ category: 'asc' }, { createdAt: 'asc' }],
    }));
    expect(snap?.items.find((i) => i.name === '技术')?.points[0].fullScore).toBe(60);
  });
});

/** 静态闸（2026-12-07 用户裁定）：双点硬拦 + 导出记录不得被顺手删——删任一处即红。 */
describe('scoring-export-fingerprint 静态闸', () => {
  const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

  it('startOpening 与 startEvaluation 都调用一致性硬闸；导出成功记录指纹', () => {
    const bid = read('bid.service.ts');
    const openingCount = (bid.match(/assertScoringMatchesLatestExport\(this\.prisma, id\)/g) ?? []).length;
    expect(openingCount).toBeGreaterThanOrEqual(2); // startOpeningInternal + startEvaluation 双点
    const tw = read('../tender-write/tender-write.service.ts');
    expect(tw).toContain('recordScoringExportFingerprint(this.prisma, exportBpId, exportSnapshot)');
    expect(read('bid.controller.ts')).toContain('scoring-export-status'); // 琥珀提示读服务端
  });
});
