/**
 * 本门户里「把数据重新读一遍」的按钮统一叫「刷新」（2026-12-03 用户裁定，本地票 136n：别的门户里单独成词的「重试」
 * 一并改成「刷新」；「重新加载」和「刷新」两种叫法统一）。
 * 这一轮改了 21 个按钮：各页读取失败后重新读的那一个（18 处）、个人中心重新载入整页的那一个、评标回流包的两个，
 * 原来写「重试」或「重新加载」；两个悬浮提示与一句说明（「加载失败，请点击刷新」）里指路的名字跟着改。
 * 留着「重试」的：重试一个动作的按钮——重新归档、导入准备、流标、重发通知、关联开评标项目、重新上传、把失败的分析任务重新入队、
 * 重新解析文件、大模型生成（供应商画像、资格分析、风险简报）；以及操作日志里的一个动作名、服务端的一句内部日志。
 * 这个文件里的用例守着：
 * - 「重新加载」不再出现（块注释与整行的 // 注释不算——注释里说的「模块重新加载」是另一回事；行尾注释算，宁可多报一处）；
 * - 改过名的按钮文字都在；
 * - 「重试」只剩登记在册的那些——重试的是一个动作的按钮，以及不是按钮的文字（提示句、审计里的动作名、内部日志）。
 *   分三路找：单独成词的「重试」；按钮里面的文字（连着别的字写也算，写在花括号里的字面也算）；
 *   按钮的名字（aria-label）与按钮上的悬浮提示（title）。登记按行、不按文件（写上文件、那一行、处数、为什么留着）：
 *   同一文件里改过名的按钮照旧受查；登记的那一行后来改了、删了、多了一处、用不上了，用例会红。
 *   连着别的字写的「请稍后重试」这类提示句、挂在别的元素上的悬浮提示、经变量转一道的按钮文字，都不在此列。
 * 「按钮」指 <button>（本门户里重新读数据的按钮都是这一种）。
 * 做法与供应商门户的 lib/__tests__/refresh-button-wording.test.ts 相同（那边的登记按文件数个数，这边按行）；去注释、取按钮属性与文字的两个函数各有一条用例守着。
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

/** 源码文件（.ts、.tsx、.js、.jsx、.mjs；不算用例）：相对 src 的路径 → 去掉注释以后的内容 */
function sourceFiles(dir = SRC, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, out);
    } else if (/\.([jt]sx?|mjs)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) && !/\.test\.[jt]sx?$/.test(entry.name)) {
      out[full.slice(SRC.length + 1)] = stripComments(readFileSync(full, 'utf8'));
    }
  }
  return out;
}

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

test('不再有「重新加载」这个叫法：源码（块注释与整行注释不算）里一处都没有', () => {
  const leftovers = Object.entries(sourceFiles())
    .flatMap(([file, src]) => src.split('\n')
      .map((line, i) => (line.includes('重新加载') ? `${file}:${i + 1}` : null))
      .filter((hit): hit is string => hit !== null));
  assert.deepEqual(leftovers, [], '重新读一遍的按钮、提示里都叫「刷新」，不再写「重新加载」（报出来的那一处要是在行尾注释里，把注释挪成整行）');
});

test('改过名的按钮，文字都是「刷新」（按文件数，只数下限）', () => {
  // 只数下限：以后再加「刷新」按钮不用改这里；少一个、或者哪一个又改回别的叫法，这里会红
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
    const found = (files[file] ?? '').split(/>\s*刷新\s*</).length - 1;
    assert.ok(found >= atLeast, `${file}：文字是「刷新」的按钮有 ${found} 个，应不少于 ${atLeast} 个`);
  }
});

/** 源码里每个 <button>：所在行、属性段，它和闭合标签之间的文字（去掉里面嵌的标签和花括号里的写法），
 *  以及它里面的字面（单引号、双引号、反引号；按钮文字写成 {cond ? '重试一下' : '刷新'} 时，「重试一下」只在字面里看得到）。
 *  找标签的结尾要认得属性里的引号和花括号——`onClick={() => load()}` 里那个 `>` 不是标签的结尾；
 *  自闭合的（<button … />，/ 与 > 之间有空格也算）没有文字、只有属性，记下后紧挨着往下找，不要拿它去和后面某个闭合标签配成一对。
 *  记下开始标签那一行与闭合标签那一行（自闭合的两头是同一行）：这个按钮占了哪几行。
 *  属性段读不懂时不悄悄跳过——跳过等于这个按钮不查——而是报错：花括号对不上（属性里的正则字面量带了 }，这里分不清）、
 *  到文件结尾都没找到标签的结尾。找不到闭合标签的不算（字符串里写着玩的「<button」就没有闭合标签；写坏了的代码轮不到这里来管）。
 *  各种写法另有一条用例守着（下面）。与供应商门户的 refresh-button-wording.test.ts 是同一个做法（那边还认 <SpButton>，不记闭合行） */
function buttonParts(src: string): Array<{ line: number; endLine: number; attrs: string; text: string; quoted: string[] }> {
  type Part = { line: number; endLine: number; attrs: string; text: string; quoted: string[] };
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
    const part: Part = { line, endLine: line, attrs: selfClosing ? rawAttrs.replace(/\s*\/\s*$/, '') : rawAttrs, text: '', quoted: [] };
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
    out.push(part);
    open.lastIndex = close + closing[0].length;
  }
  return out;
}

test('取按钮属性与文字的那个函数：下面几种写法都取得对（绊线靠它，它自己也要有用例守着）', () => {
  const tidy = (parts: ReturnType<typeof buttonParts>) => parts.map((part) => ({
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

test('「重试」只剩登记在册的那些：重试的是一个动作的按钮，以及不是按钮的文字（提示句、审计里的动作名、内部日志）', async (t) => {
  // 以后再出现一个「重试」，先想清楚它重试的是动作还是读数据。读数据的叫「刷新」；是动作的按钮、不是按钮的文字才登记到下面。
  // 登记按行、不按文件：写上文件、那一行（去掉首尾空白）、这样的行有几处、为什么留着「重试」。同一个文件里改过名的按钮照旧受查。
  // 按钮的登记：按钮占的那几行里有一行登记过，这个按钮就算登记了（文字、名字、悬浮提示一并算）。
  // 登记的那一行后来改了、删了、多了一处、或者用不上了，这里会红——把登记同步改掉，别留着不管。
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
  // 前后都不是汉字的「重试」（U+4E00–U+9FFF 是汉字区）
  const isStandaloneRetry = (text: string) => /(^|[^一-鿿])重试(?=[^一-鿿]|$)/.test(text);
  // 属性的值里带「重试」，四种写法都认：双引号、单引号、反引号、花括号里当行写下的
  const buttonNameSaysRetry = /\b(?:aria-label|title)\s*=\s*(?:"[^"]*重试|'[^']*重试|`[^`]*重试|\{[^\n]*重试)/;
  const ariaLabelSaysRetry = /\baria-label\s*=\s*(?:"[^"]*重试|'[^']*重试|`[^`]*重试|\{[^\n]*重试)/;
  const files = Object.entries(sourceFiles()).map(([file, src]) => {
    try {
      return { file, lines: src.split('\n'), parts: buttonParts(src) };
    } catch (e) {
      throw new Error(`${file}：${(e as Error).message}`);
    }
  });
  const registry = new Map(registered.map(([file, line]) => [`${file}\u0000${line}`, true] as const));
  const isRegistered = (file: string, text: string) => registry.has(`${file}\u0000${text}`);
  const trimmed = ({ lines }: { lines: string[] }, line: number) => lines[line - 1].trim();
  const linesWith = (lines: string[], pred: (line: string) => boolean) => lines.flatMap((line, i) => (pred(line) ? [i + 1] : []));
  const labelsSayingRetry = (part: { text: string; quoted: string[] }) => [part.text.replace(/\s+/g, ' ').trim(), ...part.quoted]
    .filter((label) => label.includes('重试'));
  const labelOf = (part: { text: string; quoted: string[] }) => [part.text.replace(/\s+/g, ' ').trim(), ...part.quoted].filter(Boolean).join('」「');
  // 这个按钮占的那几行里有一行登记过
  const isRegisteredButton = (item: { file: string; lines: string[] }, part: { line: number; endLine: number }) =>
    item.lines.slice(part.line - 1, part.endLine).some((text) => isRegistered(item.file, text.trim()));
  // ① 单独成一个词的「重试」（前后都不是汉字）：写在文字节点里的（单独一行也算）、写在字符串里的按钮名
  const standalone = files.flatMap(({ file, lines }) => linesWith(lines, isStandaloneRetry)
    .map((line) => ({ file, line, text: lines[line - 1].trim() })));
  // ② 按钮里面的文字带「重试」，前后有没有别的字都算（「重试一下」「点击重试」）；写在花括号里的字面也算
  const inButtons = files.flatMap((item) => item.parts
    .filter((part) => labelsSayingRetry(part).length > 0 && !isRegisteredButton(item, part))
    .map((part) => `${item.file}:${part.line}：「${labelOf(part)}」`));
  // ③ 按钮的名字（aria-label）和按钮上的悬浮提示（title）里也不写「重试」。按钮上的 title 也查：按钮写着「刷新」、悬浮提示
  //    还说「重试」的对不上也要抓。所以 title 里是一句说明（「提交失败后可直接重试」）也会报到这里，换个说法就行。
  //    别的元素上的 title 不查——那都是说明，不是按钮名。别的元素上的 aria-label 查那一行。
  const inNames = [...new Set(files.flatMap((item) => [
    ...item.parts.filter((part) => buttonNameSaysRetry.test(part.attrs) && !isRegisteredButton(item, part)).map((part) => `${item.file}:${part.line}`),
    ...linesWith(item.lines, (line) => ariaLabelSaysRetry.test(line)).filter((line) => !isRegistered(item.file, trimmed(item, line))).map((line) => `${item.file}:${line}`),
  ]))];
  // 三路各报各的：第一路红了，另两路报的是什么也一并看得到
  await t.test('① 单独成词的「重试」，每一处都登记在册', () => {
    assert.deepEqual(
      standalone.filter((hit) => !isRegistered(hit.file, hit.text)).map((hit) => `${hit.file}:${hit.line}：${hit.text}`),
      [],
      '重新读数据的按钮叫「刷新」，「重试」不再单独成一个词出现。报出来的那一处：读数据的按钮改名；重试的是一个动作、或者不是按钮的文字，'
        + '就把那一行（去掉首尾空白）登记到下面。要是在行尾注释里，把注释挪成整行',
    );
  });
  await t.test('② 按钮里的文字带「重试」的，这个按钮登记在册', () => {
    assert.deepEqual(inButtons, [], '重新读数据的按钮叫「刷新」——连着别的字写（「重试一下」「点击重试」）、写进花括号里也不行。重试的是一个动作的按钮，把它占的那几行里的一行登记到下面');
  });
  await t.test('③ 按钮的名字（aria-label）与按钮上的悬浮提示（title）里不写「重试」，除非这个按钮登记在册', () => {
    assert.deepEqual(inNames, [], '按钮的名字（aria-label）、按钮上的悬浮提示（title）里也不写「重试」');
  });
  await t.test('登记的每一行都还在、处数对得上、还用得上', () => {
    for (const [file, line, count] of registered) {
      const entry = files.find((item) => item.file === file);
      assert.ok(entry !== undefined, `${file}：登记在册的文件不在了，把登记去掉`);
      const at = linesWith(entry.lines, (text) => text.trim() === line);
      assert.equal(at.length, count, `${file}：登记的这一行现在有 ${at.length} 处，登记的是 ${count} 处——把登记同步改掉：${line}`);
      // 用不上 = 这一行里没有要查的「重试」了（不在按钮里、也不是单独成词的），留着就是白留的一个口子
      const needed = at.some((n) => {
        const text = trimmed(entry, n);
        return isStandaloneRetry(text) || ariaLabelSaysRetry.test(text)
          || entry.parts.some((part) => part.line <= n && n <= part.endLine && (labelsSayingRetry(part).length > 0 || buttonNameSaysRetry.test(part.attrs)));
      });
      assert.ok(needed, `${file}：登记的这一行用不上了（里面已经没有要查的「重试」），把登记去掉：${line}`);
    }
  });
});
