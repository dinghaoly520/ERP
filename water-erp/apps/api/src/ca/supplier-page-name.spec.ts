/**
 * 「证书与U盾」这一页在供应商门户里只有一个名字——菜单、工作台瓷片、页面标题都这么叫。
 * 后端提示供应商去这一页时必须用同一个名字，否则供应商拿着提示里的名字在菜单里找不到
 * （2026-12-02 之前页面标题和后端十几条提示叫它「U盾管理」，菜单却叫「证书与U盾」）。
 * 只看代码、不看注释：注释里提到旧名字（比如交代沿革）不算数。
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

const SRC_ROOT = join(__dirname, '..');
/** 把这一页叫别的名字的写法：带书名号当名字用，或「U盾管理页」 */
const OLD_NAME = /「U盾管理」|U盾管理页/;
/** 页面在菜单上的名字 */
const PAGE_NAME = '「证书与U盾」';

/** 去掉注释（块注释、整行与行尾的 // 注释），字符串原样保留——网址里的 // 不会被当成注释起点 */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += c;
      i++;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\') { out += src[i]; i++; }
        if (i < src.length) { out += src[i]; i++; }
      }
      if (i < src.length) { out += src[i]; i++; }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function sourceCode(dir: string): Array<[string, string]> {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceCode(full);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts')
      ? [[full.slice(SRC_ROOT.length + 1), stripComments(readFileSync(full, 'utf8'))] as [string, string]]
      : [];
  });
}

describe('后端提示里点名供应商门户的证书页', () => {
  test('代码里没有哪里把这一页叫「U盾管理」', () => {
    const hits = sourceCode(SRC_ROOT).filter(([, code]) => OLD_NAME.test(code)).map(([file]) => file);
    expect(hits).toEqual([]);
  });

  test('点名时用的是菜单上的名字「证书与U盾」', () => {
    const named = sourceCode(SRC_ROOT).filter(([, code]) => code.includes(PAGE_NAME)).map(([file]) => file);
    // 至少投递入口与到期提醒两处会点名这一页；一处都没有说明名字又被改掉了
    expect(named).toEqual(expect.arrayContaining(['supplier-portal/supplier-portal.service.ts', 'scheduler/scheduler.service.ts']));
  });

  test('只看代码：注释里提到旧名字不算数（否则沿革只能绕着写），字符串里的算', () => {
    const commentsOnly = [
      '// 旧「U盾管理」页',
      '/* U盾管理页 */',
      "const s = 'x'; // 「U盾管理」",
      "const url = 'https://example.com/a'; // 行尾注释",
    ].join('\n');
    const code = stripComments(commentsOnly);
    expect(code).not.toMatch(OLD_NAME);
    expect(code).toContain('https://example.com/a'); // 网址里的 // 不被当成注释起点
    expect(stripComments("const s = '请先在「U盾管理」页绑定'; // 这一行算数的在字符串里")).toMatch(OLD_NAME);
  });
});
