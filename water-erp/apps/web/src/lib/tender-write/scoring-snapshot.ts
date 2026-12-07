import { draftScoringToSnapshot, isLegacyScoringItems, type ScoringStandardSnapshot } from '@water-erp/shared';
import type { BidScoreItem, BidScorePoint } from '@/lib/api/bid';

/** v2 快照 ↔ 视图行（BidScoreItem 形状）双向桥（一体化 spec §4：视图统一说 BidScoreItem 方言，
 *  local 模式由本文件适配）。合成 id 仅存在于 local 会话内，不落库。
 *  草稿归一复用 shared 的 draftScoringToSnapshot（旧四列迁移/畸形拒识与服务端导出同源）。 */

export function snapshotToViewItems(snapshot: ScoringStandardSnapshot | null | undefined): BidScoreItem[] {
  if (!snapshot?.items?.length) return [];
  return snapshot.items.map((it, i) => ({
    id: `local-item-${i}`,
    projectId: 'local',
    category: it.category,
    name: it.name,
    maxScore: String(it.maxScore),
    scoringCriteria: it.scoringCriteria ?? null,
    evidenceHint: it.evidenceHint ?? null,
    criteriaSource: null,
    points: (it.points ?? []).map((p, j) => ({
      id: `local-p-${i}-${j}`,
      scoreItemId: `local-item-${i}`,
      name: p.name,
      fullScore: String(p.fullScore),
      seq: j,
      evidenceHint: p.evidenceHint ?? null,
      remark: p.remark ?? null,
      objective: p.objective !== false,
      createdAt: '',
    })) satisfies BidScorePoint[],
    createdAt: '',
  }));
}

export function viewItemsToSnapshot(items: BidScoreItem[]): ScoringStandardSnapshot {
  return {
    items: items.map((it) => ({
      category: it.category,
      name: it.name,
      maxScore: Number(it.maxScore) || 0,
      scoringCriteria: it.scoringCriteria?.trim() || undefined,
      evidenceHint: it.evidenceHint?.trim() || undefined,
      points: (it.points ?? []).map((p) => ({
        name: p.name,
        fullScore: Number(p.fullScore) || 0,
        evidenceHint: p.evidenceHint?.trim() || undefined,
        remark: p.remark?.trim() || undefined,
        objective: p.objective !== false,
      })),
    })),
  };
}

/** 草稿懒迁移入口（一体化 spec §3.2）：旧四列自动转 v2；v2 直用；畸形拒识。
 *  migrated 标记供调用方决定是否立即回写（读时迁移、写时落定为 v2）。 */
export function ensureScoringSnapshotV2(value: unknown): {
  snapshot: ScoringStandardSnapshot | null;
  migrated: boolean;
} {
  return { snapshot: draftScoringToSnapshot(value), migrated: isLegacyScoringItems(value) };
}
