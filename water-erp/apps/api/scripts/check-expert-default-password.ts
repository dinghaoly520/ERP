// apps/api/scripts/check-expert-default-password.ts
/**
 * 存量口令核对（2026-12-08 审计第 4 处）：专家账号里，口令仍是旧默认口令的有多少。
 *
 * 背景：录入专家的口令缺省等于身份证号；身份证号此前可空，不填时口令落到一个固定的默认值上。
 * 录入与 CSV 导入现在都必须带证号，本脚本只看存量——只读、只出计数：
 *   - 不打印姓名、账号、口令；查询只取口令哈希，拿到手里的也只有哈希；
 *   - 不改任何行。要处理，走管理端的密码审批逐个重置。
 * 范围：全部专家账号（含停用、待审核）与临时需求方代表。
 *
 * 用法（只读，没有执行开关）：
 *   cd apps/api && node --env-file=.env ./node_modules/tsx/dist/cli.mjs scripts/check-expert-default-password.ts
 * 连接串只从进程环境读（生产由 compose 的 env_file 给，开发机用命令行的 --env-file 给）。
 * 逐个账号比对一次 bcrypt，账号多时要跑一两分钟。
 */
import { compareSync } from 'bcryptjs';
import { PrismaClient } from '@prisma/client';

/** 录入与 CSV 导入不再带的那个默认口令——全库只在这里比对 */
const LEGACY_DEFAULT_PASSWORD = 'expert@2026';

/** 只数数：一共几个账号、几个仍是旧默认口令、几个没有口令 */
export function countLegacyDefaultPasswords(rows: Array<{ passwordHash: string | null }>): {
  accounts: number;
  legacyDefault: number;
  noPassword: number;
} {
  let legacyDefault = 0;
  let noPassword = 0;
  for (const { passwordHash } of rows) {
    if (!passwordHash) { noPassword++; continue; }
    if (compareSync(LEGACY_DEFAULT_PASSWORD, passwordHash)) legacyDefault++;
  }
  return { accounts: rows.length, legacyDefault, noPassword };
}

/** 主流程：查一次、数一遍、打印三行。连接默认在这里才建（单测引入本文件时不连库）。 */
export async function main(prisma: Pick<PrismaClient, 'user' | '$disconnect'> = new PrismaClient()): Promise<void> {
  const rows = await prisma.user.findMany({
    where: { OR: [{ role: 'bid_expert' }, { isTempExpert: true }] },
    select: { passwordHash: true },
  });
  const counts = countLegacyDefaultPasswords(rows);
  console.log(`专家账号（含临时需求方代表）：${counts.accounts} 个`);
  console.log(`其中口令仍是旧默认口令：${counts.legacyDefault} 个`);
  console.log(`其中没有口令：${counts.noPassword} 个`);
  await prisma.$disconnect();
}

/** 报错原文里若带连接串，口令那一段打掉再打印 */
function safeMessage(err: unknown): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return raw.replace(/:\/\/[^\s/@]+@/g, '://***@');
}

if (require.main === module) {
  main().catch(err => { console.error(`核对没有跑完：${safeMessage(err)}`); process.exit(1); });
}
