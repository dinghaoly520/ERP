/**
 * 门户里「把数据重新读一遍」的按钮统一叫「刷新」（2026-12-03 用户裁定「「重新加载」和「刷新」两种叫法统一」，本地票 136k 第七批；
 * 同日第八批，用户同意「重新读数据的『重试』也改叫『刷新』」）。
 * 此前 16 个按钮写「重新加载」（含外壳提示条上那个，分布在 14 个文件），开标大厅卡片右上角写「刷新」——同一件事两个叫法；
 * 各处提示里说的又都是「请刷新重试」。第七批把那 16 个改成「刷新」。
 * 第八批之前还有 6 个重新读数据的按钮写「重试」（异议、资格预审、合同、框架协议四个页面读取失败后的那一个，开标大厅首屏读取失败、
 * 会话加载失败的两个）——与已改名的那 12 个页面是同一种错误画面，却两种按钮名；第八批也改成「刷新」。
 * 留着「重试」的是「把刚才失败的那个动作再做一次」的两个按钮（证书登录、绑定向导启动失败后）。
 * 这条用例守三件事：旧叫法不再出现（块注释与整行的 // 注释不算——注释里说的「模块重新加载」是另一回事；行尾注释算，宁可多报一处）；
 * 改过名的 22 个按钮文字都在；文字是「重试」的按钮只有那两个。
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

/** 去掉注释：块注释（含 JSX 注释）与整行的 // 注释。行数不变——报出来的行号对得上源码。
 *  行尾的 // 注释不去掉：剥它要认得出字符串里的 `//`（网址里就有），认不准；留着最多是多报一处 */
const stripComments = (src: string) => src
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, (m) => m.replace(/[^\n]/g, ''))
  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''))
  .replace(/^[ \t]*\/\/.*$/gm, '');

/** 源码文件（不算用例）：相对 src 的路径 → 去掉注释以后的内容 */
function sourceFiles(dir = SRC, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, out);
    } else if (/\.tsx?$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) {
      out[full.slice(SRC.length + 1)] = stripComments(readFileSync(full, 'utf8'));
    }
  }
  return out;
}

test('门户里不再有「重新加载」这个叫法：源码（块注释与整行注释不算）里一处都没有', () => {
  const leftovers = Object.entries(sourceFiles())
    .flatMap(([file, src]) => src.split('\n')
      .map((line, i) => (line.includes('重新加载') ? `${file}:${i + 1}` : null))
      .filter((hit): hit is string => hit !== null));
  assert.deepEqual(leftovers, [], '重新读一遍的按钮、提示里都叫「刷新」，不再写「重新加载」（报出来的那一处要是在行尾注释里，把注释挪成整行）');
});

test('改过名的那 22 个按钮，文字都是「刷新」（按文件数，下限）', () => {
  // 只数下限：以后再加「刷新」按钮不用改这里；少一个、或者哪一个又改回别的叫法，这里会红
  const expected: Array<[file: string, atLeast: number]> = [
    ['app/(main)/bids/page.tsx', 1],
    ['app/(main)/bids/[id]/page.tsx', 1],
    ['app/(main)/bids/[id]/submit/page.tsx', 1],
    ['app/(main)/bids/[id]/clarifications/page.tsx', 1],
    ['app/(main)/change-records/page.tsx', 1],
    // 下面四个是第八批由「重试」改名的（页面读取失败后的那一个）
    ['app/(main)/objections/page.tsx', 1],
    ['app/(main)/prequal/page.tsx', 1],
    ['app/(main)/contracts/page.tsx', 1],
    ['app/(main)/frameworks/page.tsx', 1],
    ['app/(main)/dashboard/page.tsx', 1],
    ['app/(main)/announcements/page.tsx', 1],
    ['app/(main)/announcements/[id]/page.tsx', 1],
    ['app/(main)/profile/page.tsx', 3],
    ['app/(main)/my-bids/page.tsx', 1],
    ['app/(main)/notifications/page.tsx', 1],
    ['app/(main)/completed-projects/page.tsx', 1],
    ['components/own-archives-panel.tsx', 1],
    ['components/shell/app-shell.tsx', 1],
    // 开标大厅卡片右上角原本就叫「刷新」（没改名）；首屏读取失败、会话加载失败的两个第八批由「重试」改名
    ['app/(main)/my-bids/[projectId]/opening-hall/page.tsx', 3],
  ];
  const files = sourceFiles();
  for (const [file, atLeast] of expected) {
    const found = (files[file] ?? '').split(/>\s*刷新\s*</).length - 1;
    assert.ok(found >= atLeast, `${file}：文字是「刷新」的按钮有 ${found} 个，应不少于 ${atLeast} 个`);
  }
});

test('文字是「重试」的按钮只剩两个：证书登录、绑定向导启动失败后的那两个（重试的是一个动作，不是读数据）', () => {
  // 「重试」单独成一个词才算（前后都不是汉字）——「请稍后重试」「请刷新重试」这类提示里也有这两个字，不是按钮名。
  // 重新读数据的按钮都叫「刷新」；以后再添一个「重试」按钮，先想清楚它重试的是动作还是读数据，是动作才登记到这里
  const actionRetryOnly = ['components/ca-login-card.tsx', 'components/ca-binding-wizard.tsx'];
  const isStandaloneRetry = (line: string) => /(^|[^一-鿿])重试(?=[^一-鿿]|$)/.test(line);
  const files = sourceFiles();
  const retryLines = (file: string) => (files[file] ?? '').split('\n').flatMap((line, i) => (isStandaloneRetry(line) ? [i + 1] : []));
  const elsewhere = Object.keys(files)
    .filter((file) => !actionRetryOnly.includes(file))
    .flatMap((file) => retryLines(file).map((line) => `${file}:${line}`));
  assert.deepEqual(elsewhere, [], '重新读数据的按钮叫「刷新」，不叫「重试」（报出来的那一处要是在行尾注释里，把注释挪成整行）');
  for (const file of actionRetryOnly) {
    assert.equal(retryLines(file).length, 1, `${file}：动作失败后的「重试」留着，共一处`);
  }
});
