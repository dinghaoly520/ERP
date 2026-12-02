/**
 * 「证书与U盾」这一页在供应商门户里只有一个名字——菜单、工作台瓷片、页面标题都这么叫。
 * 后端提示供应商去这一页时必须用同一个名字，否则供应商拿着提示里的名字在菜单里找不到
 * （2026-12-02 之前页面标题和后端十几条提示叫它「U盾管理」，菜单却叫「证书与U盾」）。
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

const SRC_ROOT = join(__dirname, '..');
/** 把这一页叫别的名字的写法：带书名号当名字用，或「U盾管理页」 */
const OLD_NAME = /「U盾管理」|U盾管理页/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [full] : [];
  });
}

describe('后端提示里点名供应商门户的证书页', () => {
  test('源码里没有哪里把这一页叫「U盾管理」', () => {
    const hits = sourceFiles(SRC_ROOT)
      .filter((file) => OLD_NAME.test(readFileSync(file, 'utf8')))
      .map((file) => file.slice(SRC_ROOT.length + 1));
    expect(hits).toEqual([]);
  });

  test('点名时用的是菜单上的名字「证书与U盾」', () => {
    const named = sourceFiles(SRC_ROOT)
      .filter((file) => readFileSync(file, 'utf8').includes('「证书与U盾」'))
      .map((file) => file.slice(SRC_ROOT.length + 1));
    // 至少投递入口与到期提醒两处会点名这一页；一处都没有说明名字又被改掉了
    expect(named).toEqual(expect.arrayContaining(['supplier-portal/supplier-portal.service.ts', 'scheduler/scheduler.service.ts']));
  });
});
