// apps/api/scripts/check-expert-default-password.spec.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashSync } from 'bcryptjs';
import type { PrismaClient } from '@prisma/client';
import { stripComments } from '../test/helpers/strip-comments';
import { countLegacyDefaultPasswords, main } from './check-expert-default-password';

/** 存量口令核对（2026-12-08 审计第 4 处）：专家账号里口令仍是旧默认口令的有多少。
 *  只读、只出计数——不打印姓名、账号、口令，也不改任何一行。 */

const LEGACY = hashSync('expert@2026', 10);
const OTHER = hashSync('not-the-old-default-1', 10);

describe('countLegacyDefaultPasswords（纯函数，入参只有口令哈希）', () => {
  it('两个旧默认口令、一个别的口令、一个没有口令 → 4 / 2 / 1', () => {
    expect(countLegacyDefaultPasswords([
      { passwordHash: LEGACY },
      { passwordHash: hashSync('expert@2026', 10) }, // 同一个口令、另一个盐
      { passwordHash: OTHER },
      { passwordHash: null },
    ])).toEqual({ accounts: 4, legacyDefault: 2, noPassword: 1 });
  });

  it('口令等于身份证号的不算旧默认口令', () => {
    expect(countLegacyDefaultPasswords([{ passwordHash: hashSync('990000199001010011', 10) }]))
      .toEqual({ accounts: 1, legacyDefault: 0, noPassword: 0 });
  });

  it('没有账号 → 0 / 0 / 0', () => {
    expect(countLegacyDefaultPasswords([])).toEqual({ accounts: 0, legacyDefault: 0, noPassword: 0 });
  });

  it('空串当没有口令', () => {
    expect(countLegacyDefaultPasswords([{ passwordHash: '' } as { passwordHash: string | null }]))
      .toEqual({ accounts: 1, legacyDefault: 0, noPassword: 1 });
  });
});

describe('main（只查一次、只取口令哈希、打印的只有三个计数）', () => {
  it('查全部专家账号与临时需求方代表，只取口令哈希；多带的姓名与账号不会出现在输出里', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { passwordHash: LEGACY, displayName: '某甲', username: 'jia' },
      { passwordHash: OTHER, displayName: '某乙', username: 'yi' },
      { passwordHash: null, displayName: '某丙', username: 'bing' },
    ]);
    const $disconnect = jest.fn().mockResolvedValue(undefined);
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    let printed: string[] = [];
    try {
      await main({ user: { findMany }, $disconnect } as unknown as PrismaClient);
      printed = log.mock.calls.map(c => c.join(' ')); // restore 会清掉调用记录，先抄下来
    } finally {
      log.mockRestore();
    }

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { OR: [{ role: 'bid_expert' }, { isTempExpert: true }] },
      select: { passwordHash: true },
    });
    expect($disconnect).toHaveBeenCalledTimes(1);

    expect(printed).toEqual([
      '专家账号（含临时需求方代表）：3 个',
      '其中口令仍是旧默认口令：1 个',
      '其中没有口令：1 个',
    ]);
  });
});

describe('脚本只读（读源码）', () => {
  const src = stripComments(readFileSync(join(__dirname, 'check-expert-default-password.ts'), 'utf8'));

  it('不对专家账号与档案做任何写操作', () => {
    expect(src).not.toMatch(/\.(user|expertProfile)\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\b/);
    expect(src).not.toMatch(/\$executeRaw|\$queryRaw|\$transaction/);
    // 对照：读的那一次调用在
    expect(src).toMatch(/prisma\.user\.findMany\(/);
  });

  it('连接只在主流程里建：单测引入这个文件时不连库', () => {
    const mainAt = src.indexOf('export async function main(');
    expect(mainAt).toBeGreaterThan(-1);
    expect(src.indexOf('new PrismaClient(')).toBeGreaterThan(mainAt);
    // 主流程挂在文件末尾的那个判断里
    expect(src).toMatch(/if \(require\.main === module\) \{\s*main\(\)/);
  });

  it('入参类型只有口令哈希——拿不到姓名与账号，想输出也输出不了', () => {
    expect(src).toMatch(/export function countLegacyDefaultPasswords\(rows: Array<\{ passwordHash: string \| null \}>\)/);
  });
});
