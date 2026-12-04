/**
 * 本门户里「把数据重新读一遍」的按钮统一叫「刷新」（2026-12-03 用户裁定，本地票 136n：别的门户里单独成词的「重试」
 * 一并改成「刷新」；「重新加载」和「刷新」两种叫法统一）。
 * 这一轮改了 21 个按钮：各页读取失败后重新读的那一个（18 处）、个人中心重新载入整页的那一个、评标回流包的两个，
 * 原来写「重试」或「重新加载」；两个悬浮提示与一句说明（「加载失败，请点击刷新」）里指路的名字跟着改。
 * 留着「重试」的：重试一个动作的按钮——重新归档、导入准备、流标、重发通知、关联开评标项目、重新上传、把失败的分析任务重新入队、
 * 重新解析文件、大模型生成（供应商画像、资格分析、风险简报）；以及操作日志里的一个动作名、服务端的一句内部日志。
 * 这个文件里的用例守着：
 * - 「重新加载」不再出现（块注释与整行的 // 注释不算——注释里说的「模块重新加载」是另一回事；行尾注释算，宁可多报一处）；
 * - 改过名的按钮，文字都还是「刷新」（按文件数只数下限；写在花括号里的字面、前面带一句说明的也数得到）；
 * - 「重试」只剩登记在册的那些——重试的是一个动作的按钮，以及不是按钮的文字（提示句、审计里的动作名、内部日志）。
 *   分三路找：单独成词的「重试」；按钮里面的文字（连着别的字写也算，写在花括号里的字面也算）；
 *   按钮的名字（aria-label）与按钮上的悬浮提示（title）。登记按行、不按文件（写上文件、那一行、处数、为什么留着）：
 *   同一文件里改过名的按钮照旧受查；登记的那一行后来改了、删了、多了一处、用不上了，用例会红。
 *   连着别的字写的「请稍后重试」这类提示句、挂在别的元素上的悬浮提示、经变量转一道的按钮文字，都不在此列。
 * 「按钮」指 <button>（本门户里重新读数据的按钮都是这一种）。
 * 做法与供应商门户的 lib/__tests__/refresh-button-wording.test.ts 相同（那边的登记按文件数个数，这边按行）。
 * 去注释、取源码文件、取按钮属性与文字、一个按钮算不算「文字是刷新」、找「重试」的三路、登记的核对，各有用例拿样例试过（拿本门户真实源码跑的是最后两条）。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

/** 去掉注释：先去整行的 // 注释，再去块注释（JSX 注释连花括号一起去）。行数不变——报出来的行号对得上源码。
 *  「/*」的前面紧挨着字母、数字或 * 时不当成注释的开头——「image/*」「/api/*」是写在注释或字符串里的通配，不是注释；
 *  当成注释的话它会一直吃到下一个块注释的结尾（星号加斜杠），把中间的代码一起抹掉。
 *  行尾的 // 注释不去掉：剥它要认得出字符串里的 `//`（网址里就有），认不准；留着最多是多报一处。
 *  与供应商门户 lib/__tests__/helpers/strip-comments.ts 默认的那种输出逐字相同（那边读源码的用例多，抽成了共用的文件） */
const stripComments = (src: string) => src
  .replace(/^[ \t]*\/\/.*$/gm, '')
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, (m) => m.replace(/[^\n]/g, ''))
  .replace(/(?<![A-Za-z0-9*])\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''));

test('去注释：先去掉整行的双斜杠注释；注释里、字符串里出现的「斜杠星号」不当成块注释的开头；行数不变', () => {
  // 与供应商门户 strip-comments.test.ts 的头两条是同一份样本（那边抽成共用的文件以后，这边各门户自带一份去注释，样本也跟着带一份）
  const out = stripComments([
    '// 转发 /api/* 到后端',
    "const a = '重试';",
    '/* 一段说明',
    '  还有一行 */',
    'const b = 2;',
    '<input accept="image/*" hidden />',
    'const c = 3;',
    '// 以前什么都放行，见 /* 旧说明',
    'const e = 5;',
    '/* 真注释 */ const f = 6;',
    '{/* 一段 JSX 注释 */}<button>刷新</button>',
    'const d = 4; // 行尾注释留着',
  ].join('\n'));
  const lines = out.split('\n');
  assert.equal(lines.length, 12, '行数不变（报出来的行号才对得上）');
  assert.equal(lines[0].trim(), '', '整行的双斜杠注释去掉了');
  assert.equal(lines[1], "const a = '重试';", '注释里出现的斜杠星号没有把后面的代码一起抹掉');
  assert.equal(`${lines[2]}${lines[3]}`.trim(), '', '真正的块注释去掉了');
  assert.equal(lines[4], 'const b = 2;', '块注释后面的代码还在');
  assert.equal(lines[5], '<input accept="image/*" hidden />', '字符串里的斜杠星号还在，它后面的代码也还在');
  assert.equal(lines[6], 'const c = 3;');
  assert.equal(lines[7].trim(), '', '整行的双斜杠注释先去掉，哪怕里面写着一个像块注释开头的斜杠星号');
  assert.equal(lines[8], 'const e = 5;', '上一行注释里的斜杠星号没有张开成一块、把这一行吃掉');
  assert.equal(lines[9], ' const f = 6;', '真正的块注释去掉了（只留换行，不补空格），同一行后面的代码还在');
  assert.equal(lines[10], '<button>刷新</button>', 'JSX 注释连花括号一起去掉');
  assert.equal(lines[11], 'const d = 4; // 行尾注释留着', '行尾注释不去（宁可多报一处）');
});

test('去注释：通配写法里的斜杠星号（前面是星号或数字）、制表符缩进的整行注释、同一段里的第二处 JSX 注释，都照规矩来', () => {
  // 两处通配后面故意再放一段真块注释：通配要是被当成了注释的开头，会一直吃到那段真注释的结尾，中间的代码全没了
  const out = stripComments([
    '\t// 用制表符缩进的整行注释',
    'const g = "**/*.tsx";',
    'const h = "v2/*.json";',
    '{/* 第一处 */}<a>1</a>',
    '{/* 第二处 */}<a>2</a>',
    '/* 真注释 */ const y = 8;',
    'const z = 9;',
  ].join('\n'));
  assert.deepEqual(out.split('\n'), [
    '',
    'const g = "**/*.tsx";',
    'const h = "v2/*.json";',
    '<a>1</a>',
    '<a>2</a>',
    ' const y = 8;',
    'const z = 9;',
  ]);
});

test('去注释：写成几行的块注释、写成几行的 JSX 注释，只留换行——行数不变', () => {
  assert.deepEqual(stripComments(['<a>1</a>', '{/* 第一行', '    第二行 */}', '<a>2</a>', '/* 说明', '   接着写 */', '<a>3</a>'].join('\n')).split('\n'),
    ['<a>1</a>', '', '', '<a>2</a>', '', '', '<a>3</a>']);
});

test('去注释：整行的双斜杠注释只去自己那一行——前面的空行、连同它们之间的换行都不动，行数不变', () => {
  // 多行模式下「行首」后面的空白要是写成「任意空白」，注释前面的空行会连同换行一起被吞掉，行数就变了
  // （供应商门户第九批评审交回的变异体：样本里没有「空行紧挨着整行注释」的组合时，改坏了没人抓）
  assert.deepEqual(
    stripComments(['', '// 整行注释', 'const a = 1;', '', '', '  // 缩进两个空格的整行注释', '', 'const b = 2;', '   ', '// 上面一行是三个空格', 'const c = 3;'].join('\n')).split('\n'),
    ['', '', 'const a = 1;', '', '', '', '', 'const b = 2;', '   ', '', 'const c = 3;'],
  );
});

/** 进不进扫描：__tests__、node_modules 两个目录不进去 */
const isSourceDir = (name: string) => name !== '__tests__' && name !== 'node_modules';
/** 算不算源码文件：.ts、.tsx、.js、.jsx、.mjs；类型声明（.d.ts）与用例（.test.ts、.test.tsx）不算 */
const isSourceFile = (name: string) => /\.([jt]sx?|mjs)$/.test(name) && !/\.d\.ts$/.test(name) && !/\.test\.[jt]sx?$/.test(name);

/** 源码文件：目录一层层找进去；相对 root 的路径 → 去掉注释以后的内容 */
function sourceFiles(dir: string = SRC, out: Record<string, string> = {}, root: string = dir): Record<string, string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!isSourceDir(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, out, root);
    } else if (isSourceFile(entry.name)) {
      out[full.slice(root.length + 1)] = stripComments(readFileSync(full, 'utf8'));
    }
  }
  return out;
}

test('取源码文件：目录一层层找进去；用例、类型声明、别的扩展名不要；内容去过注释', () => {
  // 拿一个临时目录试：想放什么文件就放什么文件，不往门户里添样本文件
  const root = mkdtempSync(join(tmpdir(), 'refresh-button-wording-'));
  try {
    const put = (rel: string, text = 'const x = 1;') => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    put('page.tsx', '// 整行注释\nconst a = 1;');
    put('lib/util.ts');
    put('lib/deep/nested/x.mjs');
    put('x.d.ts');
    put('y.test.ts');
    put('z.test.tsx');
    put('__tests__/helper.ts');
    put('node_modules/pkg/index.js');
    put('style.css');
    put('README.md');
    assert.deepEqual(sourceFiles(root), {
      'lib/deep/nested/x.mjs': 'const x = 1;',
      'lib/util.ts': 'const x = 1;',
      'page.tsx': '\nconst a = 1;',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('不再有「重新加载」这个叫法：源码（块注释与整行注释不算）里一处都没有', () => {
  const leftovers = Object.entries(sourceFiles())
    .flatMap(([file, src]) => src.split('\n')
      .map((line, i) => (line.includes('重新加载') ? `${file}:${i + 1}` : null))
      .filter((hit): hit is string => hit !== null));
  assert.deepEqual(leftovers, [], '重新读一遍的按钮、提示里都叫「刷新」，不再写「重新加载」（报出来的那一处要是在行尾注释里，把注释挪成整行）');
});

type Part = { line: number; endLine: number; attrs: string; text: string; quoted: string[]; body: string };

/** 源码里每个 <button>：开始标签所在行、闭合标签所在行（自闭合的两头是同一行），属性段，
 *  它和闭合标签之间的文字（去掉里面嵌的标签和花括号里的写法），
 *  以及它里面的字面（单引号、双引号、反引号；按钮文字写成 {cond ? '重试一下' : '刷新'} 时，「重试一下」只在字面里看得到）。
 *  body 是开始标签与闭合标签之间的原文（自闭合的是空串）。
 *  找标签的结尾要认得属性里的引号和花括号——`onClick={() => load()}` 里那个 `>` 不是标签的结尾；
 *  自闭合的（<button … />，/ 与 > 之间有空格也算）没有文字、只有属性，记下后紧挨着往下找，不要拿它去和后面某个闭合标签配成一对。
 *  属性段读不懂时不悄悄跳过——跳过等于这个按钮不查——而是报错：花括号对不上（属性里的正则字面量带了 }，这里分不清）、
 *  到文件结尾都没找到标签的结尾。找不到闭合标签的不算（字符串里写着玩的「<button」就没有闭合标签；写坏了的代码轮不到这里来管）。
 *  各种写法另有一条用例守着（下面）。与供应商门户的 refresh-button-wording.test.ts 是同一个做法（那边还认 <SpButton>，不记闭合行） */
function buttonParts(src: string): Part[] {
  const out: Part[] = [];
  const open = /<(button)\b/g;
  for (let m = open.exec(src); m; m = open.exec(src)) {
    const line = src.slice(0, open.lastIndex).split('\n').length;
    let i = open.lastIndex;
    let depth = 0;
    let quote: string | null = null;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (quote) { if (ch === quote) quote = null; } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth < 0) break; }
      else if (ch === '>' && depth === 0) break;
    }
    if (i >= src.length || depth < 0) {
      throw new Error(`读不懂第 ${line} 行开始的 <${m[1]}> 的属性段：花括号对不上（属性里的正则字面量带了 }？），或者到文件结尾都没找到标签的结尾`);
    }
    const rawAttrs = src.slice(open.lastIndex, i);
    const selfClosing = /\/\s*$/.test(rawAttrs);
    const part: Part = { line, endLine: line, attrs: selfClosing ? rawAttrs.replace(/\s*\/\s*$/, '') : rawAttrs, text: '', quoted: [], body: '' };
    if (selfClosing) {
      out.push(part);
      open.lastIndex = i + 1;
      continue;
    }
    // 闭合标签的 > 前可以有空格（</button >），也认
    const closing = new RegExp(String.raw`</${m[1]}\s*>`).exec(src.slice(i + 1));
    if (!closing) { open.lastIndex = i + 1; continue; }
    const close = i + 1 + closing.index;
    const body = src.slice(i + 1, close);
    // 字面（单引号、双引号、反引号）先换掉再剥花括号——字符串里的花括号不算
    const literals = /'[^'\n]*'|"[^"\n]*"|`[^`]*`/g;
    part.quoted = [...body.matchAll(literals)].map(([literal]) => literal.slice(1, -1));
    part.text = body.replace(literals, ' ').replace(/<[^>]*>/g, ' ').replace(/\{[\s\S]*?\}/g, ' ');
    part.endLine = src.slice(0, close + closing[0].length).split('\n').length;
    part.body = body;
    out.push(part);
    open.lastIndex = close + closing[0].length;
  }
  return out;
}

test('取按钮属性与文字的那个函数：下面几种写法都取得对（绊线靠它，它自己也要有用例守着）', () => {
  const tidy = (parts: Part[]) => parts.map((part) => ({
    line: part.line,
    endLine: part.endLine,
    attrs: part.attrs.replace(/\s+/g, ' ').trim(),
    text: part.text.replace(/\s+/g, ' ').trim(),
    quoted: part.quoted,
  }));
  // 开始行、闭合行、属性段、文字、字面
  const one = (line: number, endLine: number, attrs: string, text: string, quoted: string[] = []) =>
    [{ line, endLine, attrs, text, quoted }];
  const cases: Array<[what: string, src: string, expected: ReturnType<typeof tidy>]> = [
    ['属性里的箭头函数带 >，不是标签的结尾', '<button onClick={() => load()}>刷新</button>', one(1, 1, 'onClick={() => load()}', '刷新')],
    ['属性的引号里有 >，也不是标签的结尾', '<button title="a>b" onClick={retry}>重试</button>', one(1, 1, 'title="a>b" onClick={retry}', '重试')],
    ['自闭合的只有属性，不拿它去和后面的闭合标签配成一对', '<button onClick={retry} />\n<span>请稍后重试</span>\n<button>刷新</button>',
      [...one(1, 1, 'onClick={retry}', ''), ...one(3, 3, '', '刷新')]],
    ['自闭合的 / 与 > 之间有空格，也认', '<button onClick={retry} / >\n<p>请稍后重试</p>\n<button onClick={x}>刷新</button>',
      [...one(1, 1, 'onClick={retry}', ''), ...one(3, 3, 'onClick={x}', '刷新')]],
    ['跨行写的：行号是开始标签那一行，闭合行是闭合标签那一行', '<div>\n<button\n  onClick={retry}\n>\n  刷新\n</button>', one(2, 6, 'onClick={retry}', '刷新')],
    ['文字里有图标：只留文字', '<button onClick={retry}><RotateCcw size={10} /> 重试</button>', one(1, 1, 'onClick={retry}', '重试')],
    ['文字是花括号里的写法：不当文字，里面的字面另记', "<button onClick={retry}>{loading ? '刷新中' : '刷新'}</button>",
      one(1, 1, 'onClick={retry}', '', ['刷新中', '刷新'])],
    ['文字是花括号里连着写的「重试」：字面里找得到', "<button onClick={retry}>{loadError ? '重试一下' : '刷新'}</button>",
      one(1, 1, 'onClick={retry}', '', ['重试一下', '刷新'])],
    ['字面用双引号、反引号写的也一样', "<button onClick={retry}>{cond ? \"重试一下\" : `重试${n}次`}</button>",
      one(1, 1, 'onClick={retry}', '', ['重试一下', '重试${n}次'])],
    ['闭合标签的 > 前有空格，也配得上', '<button>刷新</button >\n<button>重试</button>', [...one(1, 1, '', '刷新'), ...one(2, 2, '', '重试')]],
    ['找不到闭合标签的那一个跳过，接着往下找', '<button onClick={retry}>\n<button title="x" />', one(2, 2, 'title="x"', '')],
    ['名字相近的标签不算（<buttons>、<buttonX>，自闭合的和成对的）', '<buttons onClick={retry} />\n<buttonX>重试</buttonX>', []],
    ['属性里的字符串以斜杠结尾，不是自闭合', '<button title="a/">重试</button>', one(1, 1, 'title="a/"', '重试')],
    // 按钮文字里写着「<button」这几个字（在字面里）：它不是又一个按钮，配完这一个以后从闭合标签往后接着找
    ['文字的字面里写着 <button，不当成又一个按钮', '<button onClick={a}>{"<button>重试"}</button>\n<button onClick={b}>刷新</button>',
      [...one(1, 1, 'onClick={a}', '', ['<button>重试']), ...one(2, 2, 'onClick={b}', '刷新')]],
    ['属性跨好几行写的：属性段原样带着换行，闭合行是最后一行', '<button\n  onClick={a}\n  title="说明"\n>\n  <X /> 刷新\n</button>', one(1, 6, 'onClick={a} title="说明"', '刷新')],
  ];
  for (const [what, src, expected] of cases) {
    assert.deepEqual(tidy(buttonParts(src)), expected, what);
  }
  // 读不懂的属性段不悄悄跳过，要报错——悄悄跳过等于这个按钮不查：
  // 花括号对不上（属性里的正则字面量带了 }，这里分不清）、到文件结尾都没找到标签的结尾
  assert.throws(
    () => buttonParts("<button onClick={() => v.replace(/\\}/g, '')}>重试</button>"),
    /读不懂[\s\S]*第 1 行/,
    '属性里的正则带 }：要报错',
  );
  assert.throws(() => buttonParts('<span>说明</span>\n<button onClick={() => load('), /读不懂[\s\S]*第 2 行/, '到文件结尾都没找到标签的结尾：要报错');
});

/** 一份去过注释的源码：文件、按行切开的内容、里面的按钮。属性段读不懂时报错并带上文件名——悄悄跳过等于这个文件不查 */
function scanSource(file: string, stripped: string): { file: string; lines: string[]; parts: Part[] } {
  const lines = stripped.split('\n');
  try {
    return { file, lines, parts: buttonParts(stripped) };
  } catch (e) {
    throw new Error(`${file}：${(e as Error).message}`);
  }
}
type Scanned = ReturnType<typeof scanSource>;

test('一份源码读不懂按钮的属性段时报错，带上文件名——不悄悄跳过（悄悄跳过等于这个文件不查）', () => {
  assert.throws(() => scanSource('x/page.tsx', '<span>说明</span>\n<button onClick={() => load('), /x\/page\.tsx：[\s\S]*第 2 行/);
});

/** 按钮里写在文字位置的字面：花括号里的写法里面的字面（{busy ? '刷新中…' : '刷新'}）。
 *  嵌在里面的标签（图标这一类）属性里的字面不算——那是图标的属性，不是这个按钮的文字。
 *  跳过标签的办法与找开始标签的结尾一样：属性里的引号、花括号里的 > 都不是标签的结尾。
 *  文字里的一个引号没有闭合（同一行里找不到另一个）时当文字，不算字面 */
function labelLiterals(body: string): string[] {
  const out: string[] = [];
  const literal = /'[^'\n]*'|"[^"\n]*"|`[^`]*`/y;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '<' && /[A-Za-z/!]/.test(body[i + 1] ?? '')) {
      let depth = 0;
      let quote: string | null = null;
      let j = i + 1;
      for (; j < body.length; j++) {
        const c = body[j];
        if (quote) { if (c === quote) quote = null; }
        else if (c === '"' || c === "'" || c === '`') quote = c;
        else if (c === '{') depth++;
        else if (c === '}') depth--;
        else if (c === '>' && depth === 0) break;
      }
      i = j;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      literal.lastIndex = i;
      const m = literal.exec(body);
      if (m) {
        out.push(m[0].slice(1, -1));
        i += m[0].length - 1;
      }
    }
  }
  return out;
}

/** 这个按钮的文字是不是「刷新」。两种写法算：
 *  文字（去掉里面嵌的图标、空白）以「刷新」结尾——就是「刷新」，或者前面带一句说明（「加载失败 · 刷新」）；
 *  文字写在花括号里，字面都以「刷新」开头、其中一个就是「刷新」（{busy ? '刷新中…' : '刷新'}）。
 *  「刷新数据」这种后面连着别的字的不算；花括号里有别的字（{loadError ? '重试一下' : '刷新'}）也不算 */
function saysRefresh(part: Part): boolean {
  const text = part.text.replace(/\s+/g, '');
  if (text.endsWith('刷新')) return true;
  const labels = labelLiterals(part.body);
  return labels.includes('刷新') && labels.every((label) => label.startsWith('刷新'));
}

test('按钮里写在文字位置的字面：花括号里的算，嵌在里面的标签属性里的不算；标签的结尾认得属性里的引号与花括号', () => {
  const cases: Array<[what: string, body: string, expected: string[]]> = [
    ['没有字面', '刷新', []],
    ['花括号里的字面', "{busy ? '刷新中…' : '刷新'}", ['刷新中…', '刷新']],
    ['图标属性里的字面不算（双引号写的）', '<RefreshCw className="spin" /> 刷新', []],
    ['图标属性里的字面不算（花括号里写的）', "<RefreshCw className={busy ? 'animate-spin' : ''} />\n{busy ? '刷新中…' : '刷新'}", ['刷新中…', '刷新']],
    ['属性里的箭头函数带 >，不是标签的结尾', '<Icon onClick={() => x()} title="展开" />{busy ? \'刷新中\' : \'刷新\'}', ['刷新中', '刷新']],
    ['属性里的引号里有 >，不是标签的结尾', '<Icon title="a>b" data-x="说明" /> 刷新', []],
    ['成对的标签：开头、结尾都跳过，中间的文字不算字面', '<span className="num">3</span> 刷新', []],
    ['文字里的一个引号没闭合，不算字面', "刷新'列表\n{busy ? '刷新' : '—'}", ['刷新', '—']],
    ['反引号字面', '{`刷新${n}次`}', ['刷新${n}次']],
    ['花括号里的比较号后面不是标签，不当成标签', "{count < 3 ? '少' : '多'}", ['少', '多']],
  ];
  for (const [what, body, expected] of cases) {
    assert.deepEqual(labelLiterals(body), expected, what);
  }
});

test('一个按钮的文字是不是「刷新」：就是「刷新」、带图标、前面带一句说明、写在花括号里的字面，都算；连着别的字写的不算', () => {
  const cases: Array<[what: string, src: string, expected: boolean]> = [
    ['就是「刷新」', '<button onClick={load}>刷新</button>', true],
    ['文字单独一行、前后有空白', '<button onClick={load}>\n  刷新\n</button>', true],
    ['文字里有图标', '<button onClick={load}><RefreshCw size={12} /> 刷新</button>', true],
    ['前面带一句说明', '<button onClick={load}>加载失败 · 刷新</button>', true],
    ['写在花括号里：字面都以「刷新」开头', "<button onClick={load}>{busy ? '刷新中…' : '刷新'}</button>", true],
    ['写在花括号里，前面有图标、图标属性里也有字面', "<button onClick={load} disabled={busy}>\n  <RefreshCw size={12} className={busy ? 'animate-spin' : ''} />\n  {busy ? '刷新中…' : '刷新'}\n</button>", true],
    ['写在花括号里：有一个字面是别的字', "<button onClick={load}>{loadError ? '重试一下' : '刷新'}</button>", false],
    ['写在花括号里：读着的时候显示的是别的字', "<button onClick={load}>{busy ? '重连中…' : '刷新'}</button>", false],
    ['写在花括号里：平时显示的是别的字', "<button onClick={load}>{busy ? '刷新中…' : '重新整理'}</button>", false],
    ['写在花括号里：没有一个字面就是「刷新」', "<button onClick={load}>{busy ? '刷新中…' : null}</button>", false],
    ['后面连着别的字', '<button onClick={load}>刷新数据</button>', false],
    ['别的叫法', '<button onClick={load}>重试</button>', false],
    ['图标加别的叫法', '<button onClick={load}><RefreshCw size={12} /> 重试</button>', false],
    ['自闭合的、只有悬浮提示写着「刷新」', '<button onClick={load} title="刷新" />', false],
  ];
  for (const [what, src, expected] of cases) {
    assert.deepEqual(buttonParts(src).map(saysRefresh), [expected], what);
  }
});

test('改过名的按钮，文字都是「刷新」（按文件数，只数下限）', () => {
  // 只数下限：以后再加「刷新」按钮不用改这里；少一个、或者哪一个换成了别的叫法（不只是「重试」「重新加载」），这里会红
  // 数的是文字是「刷新」的 <button>（怎么算，见上面两条用例）：写在花括号里的字面（{busy ? '刷新中…' : '刷新'}）、
  // 前面带一句说明的（「加载失败 · 刷新」）都数得到
  const expected: Array<[file: string, atLeast: number]> = [
    ["app/(main)/admin/compliance-rules/page.tsx", 1],
    ["app/(main)/admin/health/page.tsx", 1],
    ["app/(main)/expert/[id]/page.tsx", 3],
    ["app/(main)/expert/ranking/page.tsx", 1],
    ["app/(main)/expert/repository/page.tsx", 1],
    ["app/(main)/expert/statistics/page.tsx", 1],
    ["app/(main)/procurements/page.tsx", 1],
    ["app/(main)/supplier/dashboard/page.tsx", 1],
    ["app/(main)/supplier/repository/page.tsx", 1],
    ["components/admin/health/operation-log-tab.tsx", 1],
    ["components/contracts/contract-stage-modal.tsx", 1],
    ["components/expert/expert-evaluation-dialog.tsx", 1],
    ["components/home/dashboard-home.tsx", 1],
    ["components/profile/personal-center-page.tsx", 1],
    ["components/progress/progress-content.tsx", 1],
    ["components/projects/bid-confirm-panel.tsx", 1],
    ["components/projects/bid-confirm/handover-preview.tsx", 2],
    ["components/supplier/participation-tab.tsx", 1],
  ];
  const files = sourceFiles();
  for (const [file, atLeast] of expected) {
    const found = scanSource(file, files[file] ?? '').parts.filter(saysRefresh).length;
    assert.ok(found >= atLeast, `${file}：文字是「刷新」的按钮有 ${found} 个，应不少于 ${atLeast} 个`);
  }
});

/** 「重试」单独成一个词：前后都不是汉字（U+4E00–U+9FFF 是汉字区）。连着别的字写的（「请重试」「重试中」）不算 */
const isStandaloneRetry = (text: string) => /(^|[^一-鿿])重试(?=[^一-鿿]|$)/.test(text);
/** 满足条件的行号（从 1 数） */
const linesWith = (lines: string[], pred: (line: string) => boolean) => lines.flatMap((line, i) => (pred(line) ? [i + 1] : []));
/** 按钮里带着「重试」的文字：去掉嵌的标签与花括号里的写法以后剩的文字，和它里面的字面 */
const labelsSayingRetry = (part: Part) => [part.text.replace(/\s+/g, ' ').trim(), ...part.quoted].filter((label) => label.includes('重试'));
const labelOf = (part: Part) => [part.text.replace(/\s+/g, ' ').trim(), ...part.quoted].filter(Boolean).join('」「');

// 属性的值里带「重试」，四种写法都认：双引号、单引号、反引号、花括号里当行写下的
const buttonNameSaysRetry = /\b(?:aria-label|title)\s*=\s*(?:"[^"]*重试|'[^']*重试|`[^`]*重试|\{[^\n]*重试)/;
const ariaLabelSaysRetry = /\baria-label\s*=\s*(?:"[^"]*重试|'[^']*重试|`[^`]*重试|\{[^\n]*重试)/;

test('「重试」单独成一个词：前后都不是汉字才算', () => {
  assert.deepEqual(['重试', '> 重试 <', '「重试」', "'重试'", '重试，或「重拍」'].filter(isStandaloneRetry), ['重试', '> 重试 <', '「重试」', "'重试'", '重试，或「重拍」']);
  assert.deepEqual(['请重试', '点击重试', '重试中', '重试摄像头', '重新试'].filter(isStandaloneRetry), []);
});

test('属性值里带「重试」的四种写法都认：双引号、单引号、反引号、花括号里当行写下的；别的属性、值里没有的不算', () => {
  const lines = [
    'title="请重试"',
    "title='请重试'",
    'title=`请重试${n}次`',
    "title={x ? '请重试' : '刷新'}",
    'aria-label="重试"',
    "aria-label='重试'",
    'aria-label={`重试${n}次`}',
    'aria-label={x ? "请重试" : "刷新"}',
    'data-tip="请重试"',
    'title="刷新"',
    'subtitle="请重试"',
    'onClick={() => retry()}',
  ];
  assert.deepEqual(lines.filter((line) => buttonNameSaysRetry.test(line)), lines.slice(0, 8));
  assert.deepEqual(lines.filter((line) => ariaLabelSaysRetry.test(line)), [lines[4], lines[5], lines[6], lines[7]]);
});

/** 在去过注释的源码里找「重试」，三路各报各的；登记过的（registeredLines：文件、那一行）不算。
 *  ① 单独成一个词的「重试」：写在文字节点里的（单独一行也算）、写在字符串里的按钮名——报「文件:行号：那一行」
 *  ② 按钮里面的文字带「重试」，前后有没有别的字都算（「重试一下」「点击重试」）；写在花括号里的字面也算——报「文件:开始标签的行号：「文字」」
 *  ③ 按钮的名字（aria-label）与按钮上的悬浮提示（title）；别的元素上的 aria-label 查那一行（title 不查，那都是说明）——报「文件:行号」
 *  登记按行、不按文件：那一行单独成词的「重试」不算数；按钮占的那几行（开始标签到闭合标签）里有一行登记过，
 *  这个按钮就算登记了（文字、名字、悬浮提示一并算） */
function retryHits(files: Scanned[], registeredLines: Array<[file: string, line: string, ...unknown[]]>) {
  const registry = new Set(registeredLines.map(([file, line]) => `${file}\u0000${line}`));
  const isRegistered = (file: string, text: string) => registry.has(`${file}\u0000${text}`);
  // 取不到那一行（行号算错了）时当空串：让红落在断言上——对不上的那一行看得见；不然是用例自己抛错，看不出哪里不对
  const trimmed = (item: Scanned, line: number) => (item.lines[line - 1] ?? '').trim();
  const isRegisteredButton = (item: Scanned, part: Part) =>
    item.lines.slice(part.line - 1, part.endLine).some((text) => isRegistered(item.file, text.trim()));
  return {
    standalone: files.flatMap((item) => linesWith(item.lines, isStandaloneRetry)
      .filter((line) => !isRegistered(item.file, trimmed(item, line)))
      .map((line) => `${item.file}:${line}：${trimmed(item, line)}`)),
    inButtons: files.flatMap((item) => item.parts
      .filter((part) => labelsSayingRetry(part).length > 0 && !isRegisteredButton(item, part))
      .map((part) => `${item.file}:${part.line}：「${labelOf(part)}」`)),
    inNames: [...new Set(files.flatMap((item) => [
      ...item.parts.filter((part) => buttonNameSaysRetry.test(part.attrs) && !isRegisteredButton(item, part)).map((part) => `${item.file}:${part.line}`),
      ...linesWith(item.lines, (line) => ariaLabelSaysRetry.test(line)).filter((line) => !isRegistered(item.file, trimmed(item, line))).map((line) => `${item.file}:${line}`),
    ]))],
  };
}

test('找「重试」的三路：拿几行样例源码试——哪些报、报成什么、登记了的不报、登记认文件', () => {
  const src = stripComments([
    "export const label = '重试';",                                     // 1  单独成词的字符串
    "export const hint = '请稍后重试';",                                 // 2  连着别的字写的提示句：三路都不报
    "export const hint2 = '请点击「确认签到」重试，或「重拍」';",           // 3  前后是引号、标点：单独成词
    'export const A = () => <button onClick={load}>重试</button>;',      // 4  按钮文字单独成词：①②都报
    'export const B = () => <button onClick={load}>点击重试</button>;',   // 5  按钮文字连着写：②报
    "export const C = () => <button onClick={load}>{x ? '重试一下' : '刷新'}</button>;", // 6  写在花括号里的字面：②报
    'export const D = () => <button onClick={load} title="重试">刷新</button>;',          // 7  按钮上的悬浮提示：①③都报（属性值里也是单独成词的「重试」）
    'export const E = () => (',                                           // 8
    '  <button',                                                          // 9  多行的按钮：开始标签
    '    onClick={load}',                                                 // 10
    '    title="请重试"',                                                  // 11 多行按钮的悬浮提示
    '  >',                                                                // 12
    '    重试摄像头',                                                      // 13 多行按钮的文字
    '  </button>',                                                        // 14
    ');',                                                                 // 15
    'export const F = () => <button onClick={load}>刷新</button>;',      // 16 什么都没有
    'export const G = () => <span aria-label="重试" />;',                 // 17 别的元素上的 aria-label：①③都报
    'export const H = () => <span title="请重试" />;',                    // 18 别的元素上的悬浮提示：不查
    '// 整行注释里的「重试」',                                              // 19
    'export const I = () => <button onClick={load} />;',                 // 20 自闭合的，什么都没有
    'export const J = () => <button onClick={load} title="重试归档" />;', // 21 自闭合的也查名字
    'export const K = () => (',                                           // 22 多行的按钮：
    '  <button onClick={load}>',                                          // 23
    '    重试',                                                            // 24 文字单独一行、单独成词：①②都报
    '  </button>',                                                        // 25
    ');',                                                                 // 26
  ].join('\n'));
  const files: Scanned[] = [{ file: 'a.tsx', lines: src.split('\n'), parts: buttonParts(src) }];
  const all = retryHits(files, []);
  assert.deepEqual(all.standalone, [
    "a.tsx:1：export const label = '重试';",
    "a.tsx:3：export const hint2 = '请点击「确认签到」重试，或「重拍」';",
    'a.tsx:4：export const A = () => <button onClick={load}>重试</button>;',
    'a.tsx:7：export const D = () => <button onClick={load} title="重试">刷新</button>;',
    'a.tsx:17：export const G = () => <span aria-label="重试" />;',
    'a.tsx:24：重试',
  ]);
  assert.deepEqual(all.inButtons, ['a.tsx:4：「重试」', 'a.tsx:5：「点击重试」', 'a.tsx:6：「重试一下」「刷新」', 'a.tsx:9：「重试摄像头」', 'a.tsx:23：「重试」']);
  // 顺序：先按钮上的（按出现的先后），再别的元素上的 aria-label 那一行
  assert.deepEqual(all.inNames, ['a.tsx:7', 'a.tsx:9', 'a.tsx:21', 'a.tsx:17']);
  // 登记认文件、认那一行（去掉首尾空白）；按钮占的那几行里有一行登记过，这个按钮的文字、名字一并算登记了
  const some = retryHits(files, [
    // 文件、那一行（后面的处数、为什么这里用不着）
    ['a.tsx', "export const hint2 = '请点击「确认签到」重试，或「重拍」';"],
    ['a.tsx', 'export const A = () => <button onClick={load}>重试</button>;'],
    ['a.tsx', 'export const B = () => <button onClick={load}>点击重试</button>;'],
    ['a.tsx', 'export const D = () => <button onClick={load} title="重试">刷新</button>;'],
    ['a.tsx', '重试摄像头'],
    ['a.tsx', 'export const G = () => <span aria-label="重试" />;'],
    ['a.tsx', '重试'],
    ['a.tsx', 'export const J = () => <button onClick={load} title="重试归档" />;'],
    // 登记在别的文件名下的不认：b.tsx 里登记了这两行，a.tsx 里的照旧报
    ['b.tsx', "export const label = '重试';"],
    ['b.tsx', "export const C = () => <button onClick={load}>{x ? '重试一下' : '刷新'}</button>;"],
  ]);
  assert.deepEqual(some.standalone, ["a.tsx:1：export const label = '重试';"]);
  assert.deepEqual(some.inButtons, ['a.tsx:6：「重试一下」「刷新」'], '多行按钮登记了文字那一行，整个按钮算登记了');
  assert.deepEqual(some.inNames, [], '多行按钮的悬浮提示跟着文字那一行的登记一并算登记了；别的元素上 aria-label 那一行登记了也不报');
  // 登记开始标签那一行，也算登记了整个按钮
  const byOpenTag = retryHits(files, [['a.tsx', '<button']]);
  assert.deepEqual(byOpenTag.inButtons, ['a.tsx:4：「重试」', 'a.tsx:5：「点击重试」', 'a.tsx:6：「重试一下」「刷新」', 'a.tsx:23：「重试」']);
  assert.deepEqual(byOpenTag.inNames, ['a.tsx:7', 'a.tsx:21', 'a.tsx:17'], '没登记的按钮照旧报');
});

/** 登记的每一行（文件、那一行去掉首尾空白、处数）都还在、处数对得上、还用得上。返回不对的地方，都对就是空数组。
 *  用不上 = 这几行里没有要查的「重试」了（不是单独成词的、不在带「重试」的按钮里、也不是带「重试」的 aria-label）——留着就是白留的一个口子 */
function registryProblems(files: Scanned[], registered: Array<[file: string, line: string, count: number, ...unknown[]]>): string[] {
  const problems: string[] = [];
  for (const [file, line, count] of registered) {
    const entry = files.find((item) => item.file === file);
    if (!entry) { problems.push(`${file}：登记在册的文件不在了，把登记去掉`); continue; }
    const at = linesWith(entry.lines, (text) => text.trim() === line);
    if (at.length !== count) {
      problems.push(`${file}：登记的这一行现在有 ${at.length} 处，登记的是 ${count} 处——把登记同步改掉：${line}`);
      continue;
    }
    const needed = at.some((n) => {
      const text = (entry.lines[n - 1] ?? '').trim();
      return isStandaloneRetry(text) || ariaLabelSaysRetry.test(text)
        || entry.parts.some((part) => part.line <= n && n <= part.endLine && (labelsSayingRetry(part).length > 0 || buttonNameSaysRetry.test(part.attrs)));
    });
    if (!needed) problems.push(`${file}：登记的这一行用不上了（里面已经没有要查的「重试」），把登记去掉：${line}`);
  }
  return problems;
}

test('登记的核对：每一行都还在、处数对得上、还用得上', () => {
  const scan = (file: string, lines: string[]): Scanned => ({ file, lines, parts: buttonParts(lines.join('\n')) });
  const sample = [
    "export const hint = '请点击「确认签到」重试';",                      // 1  不是按钮的文字：单独成词，查得到
    'export const B = () => <button onClick={run}>重试归档</button>;',   // 2  同一行的按钮，连着写
    'export const E = () => (',                                          // 3
    '  <button',                                                         // 4
    '    title="请重试"',                                                 // 5  多行按钮的悬浮提示
    '  >',                                                               // 6
    '    重试所选',                                                       // 7  多行按钮的文字
    '  </button>',                                                       // 8
    ');',                                                                // 9
    'export const glue = "点击重试";',                                   // 10 连着写、不在按钮里：三路都不查
    'export const N = () => <span aria-label="请重试" />;',                // 11 别的元素上的 aria-label，连着写：只有这一路查得到
    'export const P = () => (',                                          // 12 多行的按钮：文字里没有「重试」，悬浮提示里连着写
    '  <button',                                                         // 13
    '    onClick={run}',                                                 // 14
    '    title="请重试一次"',                                              // 15 只有「按钮上的悬浮提示」这一路查得到
    '  >',                                                               // 16
    '    发送',                                                           // 17
    '  </button>',                                                       // 18
    ');',                                                                // 19
  ];
  const files = [scan('a.tsx', sample)];
  const hint = "export const hint = '请点击「确认签到」重试';";
  const row2 = 'export const B = () => <button onClick={run}>重试归档</button>;';
  const problems = (...registered: Array<[string, string, number]>) => registryProblems(files, registered);
  assert.deepEqual(problems(['a.tsx', hint, 1], ['a.tsx', row2, 1], ['a.tsx', 'title="请重试"', 1], ['a.tsx', '重试所选', 1], ['a.tsx', sample[10], 1], ['a.tsx', 'title="请重试一次"', 1]), []);
  // 文件不在了
  assert.deepEqual(problems(['zz.tsx', hint, 0]), ['zz.tsx：登记在册的文件不在了，把登记去掉']);
  // 这一行改了、删了
  assert.deepEqual(problems(['a.tsx', 'export const hint = "请点击「确认签到」重试";', 1]),
    ['a.tsx：登记的这一行现在有 0 处，登记的是 1 处——把登记同步改掉：export const hint = "请点击「确认签到」重试";']);
  // 处数对不上：多了一处、少了一处都算
  const twice = [sample[0], sample[0], ...sample.slice(1)];
  assert.deepEqual(registryProblems([scan('a.tsx', twice)], [['a.tsx', hint, 1]]),
    [`a.tsx：登记的这一行现在有 2 处，登记的是 1 处——把登记同步改掉：${hint}`]);
  assert.deepEqual(problems(['a.tsx', hint, 2]), [`a.tsx：登记的这一行现在有 1 处，登记的是 2 处——把登记同步改掉：${hint}`]);
  // 用不上：这一行里没有要查的「重试」
  assert.deepEqual(problems(['a.tsx', sample[9], 1]), [`a.tsx：登记的这一行用不上了（里面已经没有要查的「重试」），把登记去掉：${sample[9]}`]);
  // 处数照样本里数（样本改了这里不用跟着改）；这一条看的是「用不上」那句
  assert.deepEqual(problems(['a.tsx', ');', sample.filter((text) => text === ');').length]),
    ['a.tsx：登记的这一行用不上了（里面已经没有要查的「重试」），把登记去掉：);']);
});

test('「重试」只剩登记在册的那些：重试的是一个动作的按钮，以及不是按钮的文字（提示句、审计里的动作名、内部日志）', async (t) => {
  // 以后再出现一个「重试」，先想清楚它重试的是动作还是读数据。读数据的叫「刷新」；是动作的按钮、不是按钮的文字才登记到下面。
  // 登记按行、不按文件：写上文件、那一行（去掉首尾空白）、这样的行有几处、为什么留着「重试」。同一个文件里改过名的按钮照旧受查。
  // 按钮的登记：按钮占的那几行里有一行登记过，这个按钮就算登记了（文字、名字、悬浮提示一并算）。
  // 登记的那一行后来改了、删了、多了一处、或者用不上了，这里会红——把登记同步改掉，别留着不管。
  // 三路怎么找、登记怎么核对，各有用例在前面守着（拿几行样例源码试）；这里拿本门户的真实源码跑一遍，结果都该是空的
  const registered: Array<[file: string, line: string, count: number, why: string]> = [
    ["app/(main)/expert/[id]/page.tsx", "<button onClick={() => retryTab('risk')} className=\"neu-btn-xs is-info\"><RefreshCw size={12} />重试</button>", 1, "风险简报由大模型生成——重试的是「再生成一次」这个动作，不是重新读数据（页面写着「正在生成风险简报」）"],
    ["app/(main)/notifications/page.tsx", "BID_AI_RETRY_BIDDERS: '重试 AI 投标方分析',", 1, "操作日志里的动作名（审计动作码的中文名），不是按钮"],
    ["components/assistant/knowledge-panel.tsx", "<RotateCw size={12} />重试", 1, "重新解析失败的知识库文件（重新入队）——重试的是一个动作"],
    ["components/procurements/history-import-wizard.tsx", "<button type=\"button\" onClick={() => void runApply()} className=\"neu-btn-soft !h-[38px]\">重试归档</button>", 1, "重新执行历史数据归档——重试的是一个动作"],
    ["components/procurements/history-import-wizard.tsx", "<button type=\"button\" onClick={() => void runPrepare()} className=\"neu-btn-soft !h-[38px]\">重试</button>", 1, "重新执行导入准备——重试的是一个动作"],
    ["components/projects/bid-confirm/abort-dialog.tsx", "<button type=\"button\" onClick={() => setStep('idle')} className=\"neu-btn-soft\">重试</button>", 1, "流标失败后回到第一步重来——重试的是一个动作"],
    ["components/projects/bid-confirm-panel.tsx", "<BellRing size={14} /> 重试通知", 1, "重新发送通知——重试的是一个动作"],
    ["components/projects/score-standard-card.tsx", "重试", 1, "重新关联开评标项目——重试的是一个动作"],
    ["components/supplier/portrait-tab.tsx", "<button onClick={() => fetchPortrait(true)} className=\"neu-btn-xs\">重试</button>", 1, "供应商画像由大模型分析——重试的是「再分析一次」这个动作（页面写着「AI 正在分析」）"],
    ["components/supplier/qualification-analysis-panel.tsx", "<RefreshCw size={12} /> 重试", 1, "资格分析由大模型生成——重试的是「再分析一次」这个动作"],
    ["components/upload/upload-progress-list.tsx", "<RotateCcw size={10} /> 重试", 2, "重新上传这一个文件——重试的是一个动作"],
    ["components/admin/health/overview-tab.tsx", "<button onClick={() => setConfirmAct({ kind: 'retry', queue: key, failed: q.failed })} className=\"neu-btn-xs is-warning\" disabled={busy}>重试失败</button>", 1, "把队列里失败的分析任务重新入队——重试的是一个动作"],
    ["components/admin/health/overview-tab.tsx", "{confirmAct?.kind === 'retry' ? '确认重试' : '确认移除'}", 1, "确认把失败的任务重新入队——重试的是一个动作"],
    ["components/tender-review/files-panel-compact.tsx", "title={file.error ? `失败原因：${file.error}（点击重试）` : '重新解析'}", 1, "重新解析失败的文件——重试的是一个动作（图标按钮，说明在悬浮提示里）"],
    ["proxy.ts", "console.warn(`[proxy] upstream 响应体中断，重试 GET ${targetUrl}`);", 1, "服务端内部日志，不给人看"],
  ];
  const files = Object.entries(sourceFiles()).map(([file, src]) => scanSource(file, src));
  const hits = retryHits(files, registered);
  // 三路各报各的：第一路红了，另两路报的是什么也一并看得到
  await t.test('① 单独成词的「重试」，每一处都登记在册', () => {
    assert.deepEqual(
      hits.standalone,
      [],
      '重新读数据的按钮叫「刷新」，「重试」不再单独成一个词出现。报出来的那一处：读数据的按钮改名；重试的是一个动作、或者不是按钮的文字，'
        + '就把那一行（去掉首尾空白）登记到下面。要是在行尾注释里，把注释挪成整行',
    );
  });
  await t.test('② 按钮里的文字带「重试」的，这个按钮登记在册', () => {
    assert.deepEqual(hits.inButtons, [], '重新读数据的按钮叫「刷新」——连着别的字写（「重试一下」「点击重试」）、写进花括号里也不行。重试的是一个动作的按钮，把它占的那几行里的一行登记到下面');
  });
  await t.test('③ 按钮的名字（aria-label）与按钮上的悬浮提示（title）里不写「重试」，除非这个按钮登记在册', () => {
    assert.deepEqual(hits.inNames, [], '按钮的名字（aria-label）、按钮上的悬浮提示（title）里也不写「重试」');
  });
  await t.test('登记的每一行都还在、处数对得上、还用得上', () => {
    assert.deepEqual(registryProblems(files, registered), []);
  });
});
