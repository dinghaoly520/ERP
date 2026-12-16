// apps/api/scripts/purge-internal-password-vault.ts
/**
 * 存量订正（审计第 6 处 P5-2）：口令副本只给供应商账号——把非供应商账号留着的副本置空。
 *
 * 背景：User.passwordVault 的注释一直写「仅供应商」，实际建号、管理员重置、注册、改密与
 * 忘记密码的提交和审批对内部账号也写，admin 能原样查看工作人员的口令。2026-12-15 起写入点
 * 只对供应商账号存，查看口对非供应商账号 403；上线前留在库里的副本由本脚本清掉。
 *
 * 清三处（都只置空，不删行）：
 *   ① 非供应商账号的 User.passwordVault（含待审核的 internal_user 与专家账号）
 *   ② 改密申请 PasswordChangeRequest.requestedPasswordVault——申请人不是供应商的；
 *      已办结的申请也带着密文，一并清
 *   ③ 忘记密码申请 PasswordResetRequest.requestedPasswordVault——匹配到的账号不是供应商的；
 *      没匹配到账号的说不清是哪种账号，一并算
 * 不动供应商账号的任何副本。登录与改密只认哈希，置空不影响使用。
 *
 * 只打印计数：不带账号名，也不带密文；查询只取 id 与角色，密文不进内存。
 *
 * 用法（在 apps/api 目录下）：
 *   node --env-file=.env ./node_modules/tsx/dist/cli.mjs scripts/purge-internal-password-vault.ts            # dry-run（缺省）：只数不改
 *   node --env-file=.env ./node_modules/tsx/dist/cli.mjs scripts/purge-internal-password-vault.ts --execute  # 落库
 * 连接串只从进程环境读（生产由 compose 的 env_file 给，开发机用命令行的 --env-file 给）。
 * 幂等：清过再跑，三处计数都是 0。
 */
import { PrismaClient } from '@prisma/client';

/** 「不是供应商」只在这一处判断；账号与两类申请的关联都按它筛 */
const NOT_SUPPLIER = { role: { not: 'supplier' } };

/** 忘记密码申请：匹配到的账号不是供应商，或压根没匹配到账号 */
const RESET_NOT_SUPPLIER = { OR: [{ matchedUser: NOT_SUPPLIER }, { matchedUserId: null }] };

/** 按角色数一遍：「4 个（admin 1 · staff 3）」；角色名按字符序排，两次运行好对照；一个都没有就不带括号 */
export function countLine(rows: Array<{ role: string }>): string {
  if (rows.length === 0) return '0 个';
  const byRole = new Map<string, number>();
  for (const { role } of rows) byRole.set(role, (byRole.get(role) ?? 0) + 1);
  const parts = [...byRole.keys()]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((role) => `${role} ${byRole.get(role)}`);
  return `${rows.length} 个（${parts.join(' · ')}）`;
}

/** 主流程：查三处、打印计数；带 execute 才落库。连接默认在这里才建（单测引入本文件时不连库）。 */
export async function main(
  prisma: Pick<PrismaClient, 'user' | 'passwordChangeRequest' | 'passwordResetRequest' | '$disconnect'> = new PrismaClient(),
  execute = process.argv.includes('--execute'),
): Promise<void> {
  const [users, changes, resets] = await Promise.all([
    prisma.user.findMany({ where: { passwordVault: { not: null }, ...NOT_SUPPLIER }, select: { id: true, role: true } }),
    prisma.passwordChangeRequest.findMany({ where: { requestedPasswordVault: { not: null }, user: NOT_SUPPLIER }, select: { id: true } }),
    prisma.passwordResetRequest.findMany({ where: { requestedPasswordVault: { not: null }, ...RESET_NOT_SUPPLIER }, select: { id: true } }),
  ]);

  console.log(execute ? '模式：EXECUTE（落库）' : '模式：DRY-RUN（只数不改；确认后加 --execute 才落库）');
  console.log(`非供应商账号的口令副本：${countLine(users)}`);
  console.log(`改密申请里的口令副本：${changes.length} 条`);
  console.log(`忘记密码申请里的口令副本：${resets.length} 条`);

  if (!execute) {
    console.log('dry-run 没有改任何数据。');
  } else if (users.length || changes.length || resets.length) {
    // 三处各一条 updateMany；条件里再卡一道「不是供应商」且「副本还在」——数完到改之间
    // 账号变成了供应商、或已被别处清掉的，都不会被误改
    const [u, c, r] = await Promise.all([
      prisma.user.updateMany({
        where: { id: { in: users.map((x) => x.id) }, ...NOT_SUPPLIER, passwordVault: { not: null } },
        data: { passwordVault: null },
      }),
      prisma.passwordChangeRequest.updateMany({
        where: { id: { in: changes.map((x) => x.id) }, user: NOT_SUPPLIER, requestedPasswordVault: { not: null } },
        data: { requestedPasswordVault: null },
      }),
      prisma.passwordResetRequest.updateMany({
        where: { id: { in: resets.map((x) => x.id) }, ...RESET_NOT_SUPPLIER, requestedPasswordVault: { not: null } },
        data: { requestedPasswordVault: null },
      }),
    ]);
    console.log(`已置空：账号 ${u.count} 个、改密申请 ${c.count} 条、忘记密码申请 ${r.count} 条。重新登录与改密不受影响（登录只认哈希）。`);
  }
  await prisma.$disconnect();
}

/** 报错原文里若带连接串，口令那一段打掉再打印 */
function safeMessage(err: unknown): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return raw.replace(/:\/\/[^\s/@]+@/g, '://***@');
}

if (require.main === module) {
  main().catch((err) => { console.error(`订正没有跑完：${safeMessage(err)}`); process.exit(1); });
}
