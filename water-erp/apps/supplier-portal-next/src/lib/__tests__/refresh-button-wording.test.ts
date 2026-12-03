/**
 * 门户里「把数据重新读一遍」的按钮统一叫「刷新」（2026-12-03 用户裁定「「重新加载」和「刷新」两种叫法统一」，本地票 136k 第七批；
 * 同日第八批，用户同意「重新读数据的『重试』也改叫『刷新』」）。
 * 此前 16 个按钮写「重新加载」（含外壳提示条上那个，分布在 14 个文件），开标大厅卡片右上角写「刷新」——同一件事两个叫法；
 * 各处提示里说的又都是「请刷新重试」。第七批把那 16 个改成「刷新」。
 * 第八批之前还有 6 个重新读数据的按钮写「重试」（异议、资格预审、合同、框架协议四个页面读取失败后的那一个，开标大厅首屏读取失败、
 * 会话加载失败的两个）——与第七批改名的那批按钮做的是同一件事（把数据重新读一遍），却还叫「重试」；第八批也改成「刷新」。
 * 留着「重试」的是「把刚才失败的那个动作再做一次」的两个按钮（证书登录、绑定向导启动失败后）。
 * 这条用例守三件事：旧叫法不再出现（块注释与整行的 // 注释不算——注释里说的「模块重新加载」是另一回事；行尾注释算，宁可多报一处）；
 * 改过名的 22 个按钮文字都在；文字是「重试」的按钮只有那两个——分三路找：单独成词的「重试」、按钮里面的文字、按钮的名字与悬浮提示。
 * 只认「单独成词」不够：「重试一下」「点击重试」这种与别的字连写的按钮名会漏（2026-12-03 评审指出，先写成变异体证实过），
 * 所以按钮里面的文字不问前后有没有别的字；提示文字（「请稍后重试」）不在按钮里，不牵连，挂在别的元素上的悬浮提示也不牵连。
 * 「按钮」指 <button> 和 <SpButton>（门户里重新读数据的按钮都是这两种）；别的元素不在这条里。
 * 取按钮属性与文字的那个函数（buttonParts）另有一条用例，按写法逐种守着。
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

/** 源码里每个 <button>、<SpButton>：所在行、属性段，以及它和闭合标签之间的文字（去掉里面嵌的标签和花括号里的写法）。
 *  找标签的结尾要认得属性里的引号和花括号——`onClick={() => load()}` 里那个 `>` 不是标签的结尾；
 *  自闭合的（<button … />）没有文字、只有属性，记下后紧挨着往下找，不要拿它去和后面某个闭合标签配成一对。
 *  找不到闭合标签的不算（写坏了的代码轮不到这里来管）。各种写法另有一条用例守着（下面） */
function buttonParts(src: string): Array<{ line: number; attrs: string; text: string }> {
  const out: Array<{ line: number; attrs: string; text: string }> = [];
  const open = /<(button|SpButton)\b/g;
  for (let m = open.exec(src); m; m = open.exec(src)) {
    let i = open.lastIndex;
    let depth = 0;
    let quote: string | null = null;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (quote) { if (ch === quote) quote = null; } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      else if (ch === '{') depth++;
      else if (ch === '}') depth--;
      else if (ch === '>' && depth === 0) break;
    }
    if (i >= src.length) continue;
    const part = { line: src.slice(0, open.lastIndex).split('\n').length, attrs: '', text: '' };
    if (src[i - 1] === '/') {
      part.attrs = src.slice(open.lastIndex, i - 1);
      out.push(part);
      open.lastIndex = i + 1;
      continue;
    }
    part.attrs = src.slice(open.lastIndex, i);
    // 闭合标签的 > 前可以有空格（</button >），也认
    const closing = new RegExp(String.raw`</${m[1]}\s*>`).exec(src.slice(i + 1));
    if (!closing) { open.lastIndex = i + 1; continue; }
    const close = i + 1 + closing.index;
    part.text = src.slice(i + 1, close).replace(/<[^>]*>/g, ' ').replace(/\{[\s\S]*?\}/g, ' ');
    out.push(part);
    open.lastIndex = close + closing[0].length;
  }
  return out;
}

test('取按钮属性与文字的那个函数：下面几种写法都取得对（绊线靠它，它自己也要有用例守着）', () => {
  const tidy = (parts: ReturnType<typeof buttonParts>) => parts.map((part) => ({
    line: part.line,
    attrs: part.attrs.replace(/\s+/g, ' ').trim(),
    text: part.text.replace(/\s+/g, ' ').trim(),
  }));
  const one = (line: number, attrs: string, text: string) => [{ line, attrs, text }];
  const cases: Array<[what: string, src: string, expected: ReturnType<typeof tidy>]> = [
    ['属性里的箭头函数带 >，不是标签的结尾', '<button onClick={() => load()}>刷新</button>', one(1, 'onClick={() => load()}', '刷新')],
    ['属性的引号里有 >，也不是标签的结尾', '<button title="a>b" onClick={retry}>重试</button>', one(1, 'title="a>b" onClick={retry}', '重试')],
    ['自闭合的只有属性，不拿它去和后面的闭合标签配成一对', '<SpButton onClick={retry} />\n<span>请稍后重试</span>\n<button>刷新</button>',
      [...one(1, 'onClick={retry}', ''), ...one(3, '', '刷新')]],
    ['跨行写的：行号是开始标签那一行', '<div>\n<SpButton\n  onClick={retry}\n>\n  刷新\n</SpButton>', one(2, 'onClick={retry}', '刷新')],
    ['文字里有图标：只留文字', '<button onClick={retry}><RotateCcw size={10} /> 重试</button>', one(1, 'onClick={retry}', '重试')],
    ['文字是写法（花括号）：去掉，不当作文字', "<SpButton onClick={retry}>{loading ? '刷新中' : '刷新'}</SpButton>", one(1, 'onClick={retry}', '')],
    ['闭合标签的 > 前有空格，也配得上', '<button>刷新</button >\n<button>重试</button>', [...one(1, '', '刷新'), ...one(2, '', '重试')]],
    ['找不到闭合标签的那一个跳过，接着往下找', '<button onClick={retry}>\n<button title="x" />', one(2, 'title="x"', '')],
    ['名字相近的标签不算（<buttons>、<SpButtonX>，自闭合的和成对的）', '<buttons onClick={retry} />\n<SpButtonX>重试</SpButtonX>', []],
  ];
  for (const [what, src, expected] of cases) {
    assert.deepEqual(tidy(buttonParts(src)), expected, what);
  }
});

test('文字是「重试」的按钮只剩两个：证书登录、绑定向导启动失败后的那两个（重试的是一个动作，不是读数据）', () => {
  // 重新读数据的按钮都叫「刷新」；以后再添一个「重试」按钮，先想清楚它重试的是动作还是读数据，是动作才登记到这里。
  // 分三路找，提示里的「请稍后重试」「请刷新重试」都不算按钮名：
  const actionRetryOnly = ['components/ca-login-card.tsx', 'components/ca-binding-wizard.tsx'];
  // 前后都不是汉字的「重试」（U+4E00–U+9FFF 是汉字区）
  const isStandaloneRetry = (text: string) => /(^|[^\u4e00-\u9fff])重试(?=[^\u4e00-\u9fff]|$)/.test(text);
  // 属性的值里带「重试」，四种写法都认：双引号、单引号、反引号、花括号里当行写下的
  const buttonNameSaysRetry = /\b(?:aria-label|title)\s*=\s*(?:"[^"]*重试|'[^']*重试|`[^`]*重试|\{[^\n]*重试)/;
  const ariaLabelSaysRetry = /\baria-label\s*=\s*(?:"[^"]*重试|'[^']*重试|`[^`]*重试|\{[^\n]*重试)/;
  const files = sourceFiles();
  const others = Object.entries(files).filter(([file]) => !actionRetryOnly.includes(file)).map(([file, src]) => ({ file, src, parts: buttonParts(src) }));
  const linesWith = (src: string, pred: (line: string) => boolean) => src.split('\n').flatMap((line, i) => (pred(line) ? [`${i + 1}`] : []));
  // ① 单独成一个词的「重试」（前后都不是汉字）：写在文字节点里的（单独一行也算）、写在字符串里的按钮名
  const standalone = others.flatMap(({ file, src }) => linesWith(src, isStandaloneRetry).map((line) => `${file}:${line}`));
  assert.deepEqual(standalone, [], '重新读数据的按钮叫「刷新」，不叫「重试」（报出来的那一处要是在行尾注释里，把注释挪成整行）');
  // ② 按钮里面的文字带「重试」，前后有没有别的字都算（「重试一下」「点击重试」）
  const inButtons = others.flatMap(({ file, parts }) => parts
    .filter((part) => part.text.includes('重试'))
    .map((part) => `${file}:${part.line}：「${part.text.replace(/\s+/g, ' ').trim()}」`));
  assert.deepEqual(inButtons, [], '重新读数据的按钮叫「刷新」——连着别的字写（「重试一下」「点击重试」）也不行');
  // ③ 按钮的名字（aria-label）和按钮的悬浮提示（title）里也不写「重试」。悬浮提示只看按钮上的：
  //    别的元素上的 title 是一句说明（「网络异常，可稍后重试」），不是按钮名，不在此列
  //    aria-label 两边都看得到（按钮的属性段、以及别的元素所在的行），同一处只报一次
  const inNames = [...new Set(others.flatMap(({ file, src, parts }) => [
    ...parts.filter((part) => buttonNameSaysRetry.test(part.attrs)).map((part) => `${file}:${part.line}`),
    ...linesWith(src, (line) => ariaLabelSaysRetry.test(line)).map((line) => `${file}:${line}`),
  ]))];
  assert.deepEqual(inNames, [], '按钮的名字（aria-label）、悬浮提示（title）里也不写「重试」');
  for (const file of actionRetryOnly) {
    const src = files[file] ?? '';
    assert.equal(linesWith(src, isStandaloneRetry).length, 1, `${file}：动作失败后的「重试」留着，共一处`);
    assert.equal(buttonParts(src).filter((part) => part.text.includes('重试')).length, 1, `${file}：这样的按钮共一个`);
  }
});
