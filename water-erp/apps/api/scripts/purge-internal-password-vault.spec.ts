// apps/api/scripts/purge-internal-password-vault.spec.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { stripComments } from '../test/helpers/strip-comments';
import { main } from './purge-internal-password-vault';

/** 存量订正（审计第 6 处 P5-2）：口令副本只给供应商账号——把非供应商账号留着的副本置空。
 *  缺省只数不改；打印的只有计数，不带账号名，也不带密文。 */

const mkPrisma = (users: unknown[], changes: unknown[], resets: unknown[]) => ({
  user: { findMany: jest.fn().mockResolvedValue(users), updateMany: jest.fn().mockResolvedValue({ count: users.length }) },
  passwordChangeRequest: { findMany: jest.fn().mockResolvedValue(changes), updateMany: jest.fn().mockResolvedValue({ count: changes.length }) },
  passwordResetRequest: { findMany: jest.fn().mockResolvedValue(resets), updateMany: jest.fn().mockResolvedValue({ count: resets.length }) },
  $disconnect: jest.fn().mockResolvedValue(undefined),
});

/** 跑一遍，把打印出来的行抄回来（恢复 spy 会清掉调用记录） */
const run = async (prisma: unknown, execute = false) => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  let printed: string[] = [];
  try {
    await main(prisma as PrismaClient, execute);
    printed = log.mock.calls.map(c => c.join(' '));
  } finally {
    log.mockRestore();
  }
  return printed;
};

describe('main：查什么', () => {
  it('三处都只取 id 与角色——账号、改密申请、忘记密码申请；查询不带任何账号名，也取不到副本', async () => {
    const prisma = mkPrisma(
      [{ id: 'u1', role: 'staff' }],
      [{ id: 'c1' }],
      [{ id: 'r1' }],
    );

    await run(prisma);

    expect(prisma.user.findMany).toHaveBeenCalledWith({
      where: { passwordVault: { not: null }, role: { not: 'supplier' } },
      select: { id: true, role: true },
    });
    expect(prisma.passwordChangeRequest.findMany).toHaveBeenCalledWith({
      where: { requestedPasswordVault: { not: null }, user: { role: { not: 'supplier' } } },
      select: { id: true },
    });
    // 没匹配到账号的忘记密码申请说不清是哪种账号，一并算进来
    expect(prisma.passwordResetRequest.findMany).toHaveBeenCalledWith({
      where: { requestedPasswordVault: { not: null }, OR: [{ matchedUser: { role: { not: 'supplier' } } }, { matchedUserId: null }] },
      select: { id: true },
    });
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
  });
});

describe('main：缺省只数不改', () => {
  it('打印模式与三处计数（账号按角色分开数），一行都不改', async () => {
    const prisma = mkPrisma(
      [{ id: 'u1', role: 'staff' }, { id: 'u2', role: 'admin' }, { id: 'u3', role: 'leader' }, { id: 'u4', role: 'bid_host' }],
      [{ id: 'c1' }, { id: 'c2' }],
      [{ id: 'r1' }],
    );

    const printed = await run(prisma);

    expect(printed).toEqual([
      '模式：DRY-RUN（只数不改；确认后加 --execute 才落库）',
      '非供应商账号的口令副本：4 个（admin 1 · bid_host 1 · leader 1 · staff 1）',
      '改密申请里的口令副本：2 条',
      '忘记密码申请里的口令副本：1 条',
      'dry-run 没有改任何数据。',
    ]);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.passwordChangeRequest.updateMany).not.toHaveBeenCalled();
    expect(prisma.passwordResetRequest.updateMany).not.toHaveBeenCalled();
  });

  it('没有要清的 → 计数都是 0', async () => {
    const printed = await run(mkPrisma([], [], []));

    expect(printed).toEqual([
      '模式：DRY-RUN（只数不改；确认后加 --execute 才落库）',
      '非供应商账号的口令副本：0 个',
      '改密申请里的口令副本：0 条',
      '忘记密码申请里的口令副本：0 条',
      'dry-run 没有改任何数据。',
    ]);
  });
});

describe('main：--execute 落库', () => {
  it('三处置空；条件里再卡一道「不是供应商」——数完到改之间账号变成供应商了，也不误清', async () => {
    const prisma = mkPrisma([{ id: 'u1', role: 'staff' }, { id: 'u2', role: 'admin' }], [{ id: 'c1' }], [{ id: 'r1' }]);

    const printed = await run(prisma, true);

    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['u1', 'u2'] }, role: { not: 'supplier' }, passwordVault: { not: null } },
      data: { passwordVault: null },
    });
    expect(prisma.passwordChangeRequest.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['c1'] }, user: { role: { not: 'supplier' } }, requestedPasswordVault: { not: null } },
      data: { requestedPasswordVault: null },
    });
    expect(prisma.passwordResetRequest.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['r1'] }, OR: [{ matchedUser: { role: { not: 'supplier' } } }, { matchedUserId: null }], requestedPasswordVault: { not: null } },
      data: { requestedPasswordVault: null },
    });
    expect(printed).toEqual([
      '模式：EXECUTE（落库）',
      '非供应商账号的口令副本：2 个（admin 1 · staff 1）',
      '改密申请里的口令副本：1 条',
      '忘记密码申请里的口令副本：1 条',
      '已置空：账号 2 个、改密申请 1 条、忘记密码申请 1 条。重新登录与改密不受影响（登录只认哈希）。',
    ]);
  });

  it('没有要清的 → 不发任何更新', async () => {
    const prisma = mkPrisma([], [], []);

    await run(prisma, true);

    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.passwordChangeRequest.updateMany).not.toHaveBeenCalled();
    expect(prisma.passwordResetRequest.updateMany).not.toHaveBeenCalled();
  });

  it('打印出来的只有计数：行里带着账号名也不会出现', async () => {
    const printed = await run(mkPrisma(
      [{ id: 'u1', role: 'staff', username: 'cgzx05' }],
      [{ id: 'c1', username: 'cgzx05' }],
      [{ id: 'r1', username: 'cgzx05' }],
    ), true);

    expect(printed.join('\n')).not.toContain('cgzx05');
  });
});

describe('脚本口径（读源码）', () => {
  const src = stripComments(readFileSync(join(__dirname, 'purge-internal-password-vault.ts'), 'utf8'));

  it('写操作只有三条 updateMany，写的都是置空；不删行、不建行、不逐个账号 update', () => {
    expect(src).not.toMatch(/\.(delete|deleteMany|create|createMany|upsert)\b/);
    expect(src).not.toMatch(/\.\$update\(|\.user\.update\(|passwordChangeRequest\.update\(|passwordResetRequest\.update\(/);
    expect(src).not.toMatch(/\$executeRaw|\$queryRaw|\$transaction/);
    // 对照：三条更新在
    expect(src).toMatch(/user\.updateMany\(/);
    expect(src).toMatch(/passwordChangeRequest\.updateMany\(/);
    expect(src).toMatch(/passwordResetRequest\.updateMany\(/);
  });

  it('落库只认 --execute 这一个开关', () => {
    expect(src).toMatch(/process\.argv\.includes\('--execute'\)/);
  });

  it('连接只在主流程的缺省参数里建：单测引入这个文件时不连库', () => {
    const mainAt = src.indexOf('export async function main(');
    expect(mainAt).toBeGreaterThan(-1);
    expect(src.indexOf('new PrismaClient(')).toBeGreaterThan(mainAt);
    expect(src).toMatch(/if \(require\.main === module\) \{\s*main\(\)/);
  });
});
