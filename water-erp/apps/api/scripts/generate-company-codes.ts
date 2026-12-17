/**
 * 为缺码公司生成公司编码（2026-12-17 用户裁定：62 家全级次单位都要有编码，允许后续在
 * 公司信息管理页改动，各家唯一——数据库 code @unique 与保存口 DUPLICATE_CODE 闸兜底）。
 *
 * 规则：
 * - 只补 code 为空的公司；既有语义码（SWDG 集团 / SWHI 设计院 / SFJS / SFTZ 等人工维护值）一律不动
 * - 生成形态 SW+两位序号（SW01…，跳过已占用号段）；名单内公司按集团全级次名单顺序分配，
 *   名单外（历史注册建档）按名称序殿后——同一库上重复执行结果一致（幂等）
 * - 编码格式与保存口同口径：大写字母与数字、≤20 位（project-code.util 消费）
 *
 * 运行：cd apps/api && node --env-file=.env ./node_modules/tsx/dist/cli.mjs scripts/generate-company-codes.ts
 */
import { PrismaClient } from '@prisma/client';
import { SASAC_UNITS } from '@water-erp/shared';

const prisma = new PrismaClient();

async function main() {
  const companies = await prisma.company.findMany({ select: { id: true, name: true, code: true } });
  const existing = new Set(
    companies.filter((c) => c.code).map((c) => c.code!.trim().toUpperCase()),
  );
  // 分配顺序：名单内按名单序，名单外按名称序（localeCompare zh，与名册展示一致）
  const rankOfName = new Map(SASAC_UNITS.map((u, i) => [u.name, i]));
  const uncoded = companies
    .filter((c) => !c.code || !c.code.trim())
    .sort((a, b) =>
      (rankOfName.get(a.name) ?? SASAC_UNITS.length) - (rankOfName.get(b.name) ?? SASAC_UNITS.length)
      || a.name.localeCompare(b.name, 'zh'));

  let seq = 1;
  const nextCode = (): string => {
    let code: string;
    do {
      code = `SW${String(seq).padStart(2, '0')}`;
      seq++;
    } while (existing.has(code));
    existing.add(code);
    return code;
  };

  console.log(`公司总数 ${companies.length}，缺码 ${uncoded.length} 家，开始分配：`);
  for (const c of uncoded) {
    const code = nextCode();
    await prisma.company.update({ where: { id: c.id }, data: { code } });
    console.log(`  ${c.name} → ${code}`);
  }
  if (uncoded.length === 0) console.log('  （无缺码公司，跳过）');
  console.log(`完成：本次分配 ${uncoded.length} 家；编码可在我方系统「公司信息管理」页修改，全局唯一。`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
