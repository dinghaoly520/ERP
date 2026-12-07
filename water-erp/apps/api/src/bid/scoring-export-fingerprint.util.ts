import { createHash } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import type { ScoringStandardSnapshot } from '@water-erp/shared';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * 评分标准导出一致性指纹（2026-12-07 用户裁定：导出后只改评分标准 → 与文件内评分表不一致，
 * 开标/启动评标双点硬拦；重导出即刷新放行）。
 *
 * - 记录时点：采购文件编写导出成功生成文档时（四评分必填类型 + 已关联 BP），指纹 = 本次
 *   写入文件的评分标准快照哈希，落 SystemConfig `scoring-export-fingerprint:<bpId>`（整条覆盖）。
 * - 比对时点：startOpening / startEvaluation——当前库内评分标准指纹 ≠ 记录值 → 409
 *   SCORING_EXPORT_STALE。无记录（未导出过/手动上传轨道/存量项目）不拦。
 * - 指纹口径与 scoringSnapshotToDocxRows 渲染一致（trim 后的实质内容）；remark 不入指纹
 *   （编写域内部备注，不入盖章版文书——2026-12-07 裁定，只改备注不算与文件不一致）。
 */

const configKey = (bpId: string) => `scoring-export-fingerprint:${bpId}`;

type FingerprintRow = { items: ScoringStandardSnapshot['items'] };

/** 与导出读路径同序（category asc + createdAt asc；points seq asc + createdAt asc）——
 *  记录与比对两侧同 loader，顺序漂移不误报。 */
export async function loadBpScoringSnapshot(prisma: PrismaService, bpId: string): Promise<ScoringStandardSnapshot | null> {
  const items = await prisma.bidScoreItem.findMany({
    where: { projectId: bpId },
    include: { points: { orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }] } },
    orderBy: [{ category: 'asc' }, { createdAt: 'asc' }],
  });
  if (items.length === 0) return null;
  return {
    items: items.map((it) => ({
      category: it.category as ScoringStandardSnapshot['items'][number]['category'],
      name: it.name,
      maxScore: Number(it.maxScore),
      scoringCriteria: it.scoringCriteria ?? undefined,
      evidenceHint: it.evidenceHint ?? undefined,
      points: (it.points ?? []).map((p) => ({
        name: p.name,
        fullScore: Number(p.fullScore),
        evidenceHint: p.evidenceHint ?? undefined,
        remark: p.remark ?? undefined,
        objective: p.objective,
      })),
    })),
  };
}

export function buildScoringFingerprint(snapshot: ScoringStandardSnapshot | null): string {
  const canonical: FingerprintRow = { items: (snapshot?.items ?? []).map((it) => ({
    category: it.category,
    name: it.name.trim(),
    maxScore: Number(it.maxScore) || 0,
    scoringCriteria: it.scoringCriteria?.trim() || '',
    evidenceHint: it.evidenceHint?.trim() || '',
    points: (it.points ?? []).map((p) => ({
      name: p.name.trim(),
      fullScore: Number(p.fullScore) || 0,
      evidenceHint: p.evidenceHint?.trim() || '',
      objective: p.objective !== false,
    })),
  })) };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export async function recordScoringExportFingerprint(
  prisma: PrismaService,
  bpId: string,
  snapshot: ScoringStandardSnapshot | null,
): Promise<void> {
  const value = JSON.stringify({ fingerprint: buildScoringFingerprint(snapshot), exportedAt: new Date().toISOString() });
  await prisma.systemConfig.upsert({
    where: { key: configKey(bpId) },
    create: { key: configKey(bpId), value },
    update: { value },
  });
}

export async function getScoringExportStatus(
  prisma: PrismaService,
  bpId: string,
): Promise<{ exportedAt: string | null; matches: boolean | null }> {
  const row = await prisma.systemConfig.findUnique({ where: { key: configKey(bpId) } });
  if (!row) return { exportedAt: null, matches: null };
  let record: { fingerprint?: string; exportedAt?: string };
  try {
    record = JSON.parse(row.value);
  } catch {
    return { exportedAt: null, matches: null };
  }
  if (typeof record.fingerprint !== 'string') return { exportedAt: null, matches: null };
  const current = await loadBpScoringSnapshot(prisma, bpId);
  return { exportedAt: record.exportedAt ?? null, matches: buildScoringFingerprint(current) === record.fingerprint };
}

/** 开标/启动评标硬闸（2026-12-07 用户裁定）：导出后评分标准又改过 → 拦下引导重新导出。 */
export async function assertScoringMatchesLatestExport(prisma: PrismaService, bpId: string): Promise<void> {
  const status = await getScoringExportStatus(prisma, bpId);
  if (status.exportedAt && status.matches === false) {
    throw new ConflictException({
      error: '评分标准在导出采购文件后已变更，请重新导出并更新盖章版后再继续',
      code: 'SCORING_EXPORT_STALE',
    });
  }
}
