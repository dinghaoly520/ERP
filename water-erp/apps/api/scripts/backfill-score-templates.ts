/**
 * 评分模板种子补灌（Task 11 修复波，2026-12-01）：把 seed-data/ScoreTemplate.json 的
 * 公共模板（当前 7 份=新四份通用 + 恢复的旧三份 A-147）补进运行中库——免整库 db:seed。
 *
 * 非破坏语义：按「name + createdById 为空」逐份查重（findFirst），缺失才插入
 * （payload/维度/createdAt 均按快照原值），已存在跳过；只增不改不删，可重复执行（幂等）。
 * 用户自存模板（createdById 非空）不在查重与写入范围，不受影响。
 */
import { PrismaClient } from '@prisma/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const prisma = new PrismaClient();
const SEED = join(__dirname, '..', 'prisma', 'seed-data');

interface ScoreTemplateSeedRow {
  name: string;
  payload: unknown;
  createdById: string | null;
  createdByName: string | null;
  procurementMethod: string | null;
  projectCategory: string | null;
  createdAt: string;
}

async function main() {
  const rows: ScoreTemplateSeedRow[] = JSON.parse(
    readFileSync(join(SEED, 'ScoreTemplate.json'), 'utf8'),
  );
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('ScoreTemplate.json 为空或不是数组，请先核对种子文件');
  }

  let inserted = 0;
  let skipped = 0;
  for (const row of rows) {
    // 查重键与种子模板的公共语义对齐：createdById=null 的同名行即视为已存在
    const existing = await prisma.scoreTemplate.findFirst({
      where: { name: row.name, createdById: null },
      select: { id: true },
    });
    if (existing) {
      skipped++;
      continue;
    }
    await prisma.scoreTemplate.create({
      data: {
        name: row.name,
        payload: row.payload as object,
        createdById: null,
        createdByName: row.createdByName,
        procurementMethod: row.procurementMethod,
        projectCategory: row.projectCategory,
        // 种子行均带显式错峰 createdAt（排序稳定），缺失时退回列默认 now()
        createdAt: row.createdAt ? new Date(row.createdAt) : undefined,
      },
    });
    inserted++;
  }
  console.log(`评分模板补灌：插入 ${inserted} 份，跳过（已存在）${skipped} 份，共 ${rows.length} 份`);
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
