/**
 * 门户里读源码的用例共用的「去注释」（./helpers/strip-comments.ts）自己要有用例守着，别的用例文件也不能再自己写一份。
 *
 * 2026-12-03 之前有 10 个用例文件各带一份去注释的写法（这个文件的第一条用例原在 refresh-button-wording.test.ts 里），
 * 其中 9 份的块注释那一步没有「前面紧挨着字母、数字或星号时不当成注释的开头」这个条件：注释里、字符串里出现「斜杠星号」
 * （image 后面那种通配写法、接口地址的通配写法）会被当成一块注释的开头，一直吃到下一个块注释的结尾，把中间的代码一起抹掉，
 * 用例照绿（136k 第八批第二轮评审指出）。统一前只有一份会读到有这种行的文件（企业资料页，一行注释里写着 image/*），
 * 被抹掉的那一段里恰好没有它要找的东西，所以也照绿。用户同意「顺手统一」：以后只有 helpers 下那一份。
 * 文件末尾从「跨门户段起点」那一行起，与其余五个门户的这份用例逐字相同（六份 helper 相同由那段里的用例守着），改一处同步其余五份。
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { stripComments } from './helpers/strip-comments';

const SRC = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

test('去注释：先去掉整行的双斜杠注释；注释里、字符串里出现的「斜杠星号」不当成块注释的开头；行数不变', () => {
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

test('去注释：乘号、字符串里的斜杠星号、星号后面不是斜杠，都不当成注释', () => {
  const out = stripComments([
    'const a = 1; // 2*3=6，见 a*b',
    'const b = 2 * 3;',
    'const c = "x/*y";',
    'const d = 4 * 5; /* 乘完以后 */ const e = 6;',
  ].join('\n'));
  const lines = out.split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[0], 'const a = 1; // 2*3=6，见 a*b', '行尾注释里的乘号、星号都不动');
  assert.equal(lines[1], 'const b = 2 * 3;', '乘号两边的空格不被当成注释');
  assert.equal(lines[2], 'const c = "x/*y";', '字符串里的斜杠星号前面是字母，不当成注释的开头');
  assert.equal(lines[3], 'const d = 4 * 5;  const e = 6;', '同一行的块注释照常去掉（留两个空格），前后的代码都在');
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

test('去注释：整行的双斜杠注释只去自己那一行——前面的空行、连同它们之间的换行都不动，行数不变', () => {
  // 多行模式下「行首」后面的空白要是写成「任意空白」，注释前面的空行会连同换行一起被吞掉，行数就变了
  // （第九批评审交回的变异体：改坏以后另外几条样本全绿，所以单列一组）
  const out = stripComments([
    '',
    '// 整行注释',
    'const a = 1;',
    '',
    '',
    '  // 缩进两个空格的整行注释',
    '',
    '\t// 缩进一个制表符的整行注释',
    '',
    'const b = 2;',
    '   ',
    '// 上面一行是三个空格',
    'const c = 3;',
  ].join('\n'));
  assert.deepEqual(out.split('\n'), [
    '',
    '',
    'const a = 1;',
    '',
    '',
    '',
    '',
    '',
    '',
    'const b = 2;',
    '   ',
    '',
    'const c = 3;',
  ]);
});

test('去注释：样式表也用它（按规则断言的用例先去掉注释）', () => {
  const out = stripComments([
    '/* 标题色：四条色调规则各一条 */',
    '.b-alert--info .b-alert-title { color: red; }',
    '.b-alert-title { /* 短标题设色 */ color: blue; }',
    '.b-alert--readable .b-alert-title { -webkit-text-fill-color: currentColor; }',
  ].join('\n'));
  const rules = [...out.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => `${m[1].trim()}{${m[2].replace(/\s+/g, ' ').trim()}}`);
  assert.deepEqual(rules, [
    '.b-alert--info .b-alert-title{color: red;}',
    '.b-alert-title{color: blue;}',
    '.b-alert--readable .b-alert-title{-webkit-text-fill-color: currentColor;}',
  ]);
  assert.equal(out.split('\n').length, 4, '行数不变');
});

test('keepLines: false——注释占的行一并去掉，输出更紧凑（按代码片段数的用例用这种；统一前那 9 份的输出就是这种）', () => {
  const src = [
    'const a = 1; /* 说明',
    '   还有一行 */ const b = 2;',
    'const c = 3;',
    '// 整行注释',
    'const d = 4; {/* x',
    '   y */}',
  ].join('\n');
  assert.equal(
    stripComments(src, { keepLines: false }),
    ['const a = 1;  const b = 2;', 'const c = 3;', '', 'const d = 4; '].join('\n'),
    '块注释、JSX 注释连同里面的换行一起去掉：被它隔开的两行接成一行；整行的双斜杠注释只去内容、留换行',
  );
  assert.equal(
    stripComments(src),
    ['const a = 1; ', ' const b = 2;', 'const c = 3;', '', 'const d = 4; ', ''].join('\n'),
    '默认保留注释原占的行：行数不变',
  );
  assert.equal(
    stripComments('const p = "image/*";\nconst q = 2;', { keepLines: false }),
    'const p = "image/*";\nconst q = 2;',
    '紧凑输出同样有「前面是字母就不算注释开头」这个条件',
  );
});

/** 门户里的用例文件（.test.ts、.test.tsx）与 __tests__ 目录下的其它文件：相对 src 的路径 */
function testFiles(dir = SRC, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) testFiles(full, out);
    else if (/\.test\.tsx?$/.test(entry.name) || full.includes('/__tests__/')) out.push(full.slice(SRC.length + 1));
  }
  return out;
}

/** 正则的写法里，「块注释的开头」长这样：斜杠、星号——各自前面可以带着转义用的反斜杠（写进正则字面或字符串要转义） */
const OPENER = /\\?\/\\{0,2}\*/;
/** 「块注释的结尾」长这样：转义的星号、斜杠。星号前面必须有转义的反斜杠——紧跟在别的量词后面的「星号、斜杠」
 *  （比如「任意空白后跟一个斜杠」）是两个别的记号，不是注释的结尾 */
const CLOSER = /\\{1,2}\*\\?\//;

/** 一份源码里，正则字面与直接传给 RegExp 的字符串中，「开头、结尾都认得」的有几处——自己写去注释都是这么写的。
 *  只看正则，不看普通字符串（样本代码里写着真注释的用例不算）；写在注释里的也不算 */
function commentRegexCount(sourceText: string, fileName: string): number {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const isCommentRegex = (pattern: string) => OPENER.test(pattern) && CLOSER.test(pattern);
  let count = 0;
  const visit = (node: ts.Node) => {
    if (ts.isRegularExpressionLiteral(node)) {
      // 只看两头斜杠之间的写法：开头的斜杠是正则自己的定界符，后面跟着转义的星号时看着像注释的开头，其实不是
      const raw = node.getText(source);
      if (isCommentRegex(raw.slice(1, raw.lastIndexOf('/')))) count += 1;
    } else if (
      (ts.isCallExpression(node) || ts.isNewExpression(node))
      && ts.isIdentifier(node.expression) && node.expression.text === 'RegExp'
    ) {
      for (const arg of node.arguments ?? []) {
        if (ts.isStringLiteralLike(arg) && isCommentRegex(arg.text)) count += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return count;
}

const HELPER = 'lib/__tests__/helpers/strip-comments.ts';

test('「自己写了一份去注释」怎么认：正则字面、传给 RegExp 的字符串里，块注释的开头和结尾都认得才算；样本里的真注释、注释里写的、只认一半的都不算', () => {
  const count = (code: string) => commentRegexCount(code, 'x.test.ts');
  assert.equal(count(String.raw`src.replace(/\/\*[\s\S]*?\*\//g, '')`), 1, '统一前七份的写法');
  assert.equal(count(String.raw`const css = read().replace(/\/\*[\s\S]*?\*\//g, '');`), 1, '两处样式表上现写的那句');
  assert.equal(count(String.raw`.replace(/\{\/\*[\s\S]*?\*\/\}/g, '')`), 1, 'JSX 注释那一步');
  assert.equal(count(String.raw`const re = /\/\*.*?\*\//s;`), 1, '中间换成别的「任意字符」也认得');
  assert.equal(count(String.raw`const re = new RegExp('/\\*[\\s\\S]*?\\*/', 'g');`), 1, '用字符串写的也认得');
  assert.equal(count(String.raw`const re = RegExp('/\\*[\\s\\S]*?\\*/');`), 1, '不当 new 用也认得');
  assert.equal(count(String.raw`/* 说明：以前写作 src.replace(/\/\*[\s\S]*?\*\//g, '') */`), 0, '写在注释里的不算');
  assert.equal(count(String.raw`const sample = 'a {/* <X /> */} b\n// <Y />\nc /* d */ e';`), 0, '样本代码里写着真注释，不算');
  assert.equal(count(String.raw`const g = "**/*.tsx"; const re = /\/\*[\s\S]*?TODO/;`), 0, '只认得开头的（找某句注释用的）不算');
  assert.equal(count(String.raw`assert.match(css, /\*\/\s*\{/)`), 0, '只认得结尾的不算');
  assert.equal(count(String.raw`assert.match(shellSource, /catch\s*\{\s*\/\*\s*静默/)`), 0, '找一句具体的注释用的（只认开头、后面跟着那句话）不算');
  assert.equal(count(String.raw`assert.match(shellSource, /statusError && pathname !== "\/dashboard"/)`), 0, '转义的斜杠不算什么');
  assert.equal(count(String.raw`const re = new RegExp(maybePattern);`), 0, '传变量进来的看不到，不算');
  assert.equal(count('// 一行注释 ' + String.raw`/*/` + '\n' + String.raw`x.replace(/\/\*[\s\S]*?\*\//g, '')`), 1, '同一份里一处在注释里、一处在代码里：只数代码里那一处');
});

test('门户里读源码的用例只用这一份去注释：别的用例文件里不再自己写一份', () => {
  const files = testFiles();
  assert.ok(files.includes(HELPER), '共用的那一份在 helpers 下');
  assert.ok(files.includes('lib/__tests__/refresh-button-wording.test.ts'), '用例文件都数到了');
  assert.ok(files.includes('components/__tests__/bid-alert-readability.test.tsx'), '__tests__ 下的 .tsx 也数到了');
  assert.equal(
    commentRegexCount(readFileSync(join(SRC, HELPER), 'utf8'), HELPER),
    2,
    '共用的那一份里：JSX 注释、块注释各一步（这条用例认得的就是这种写法）',
  );
  const carriers = files
    .filter((file) => file !== HELPER)
    .filter((file) => commentRegexCount(readFileSync(join(SRC, file), 'utf8'), file) > 0)
    .map((file) => `${file}：自己写了一份去注释`);
  assert.deepEqual(
    carriers,
    [],
    '读源码的用例先去注释就用 lib/__tests__/helpers/strip-comments.ts 那一份。自己再写一份的话，'
    + '「前面是字母、数字就不算注释开头」这个条件容易漏（漏了用例照绿，只是把代码抹掉了一段）。'
    + '确实不是在去注释、只是要找一句注释的：认开头或认结尾写一半，别两个都写。',
  );
});

// —— 跨门户段起点 ——（从这一行到文件末尾，六个门户的 strip-comments.test.ts 逐字相同；下面最后一条用例守着）
/** 六个门户各自维护一份 lib/__tests__/helpers/strip-comments.ts，代码体须保持逐字相同 */
const PORTALS_WITH_HELPER = [
  'bid-portal',
  'expert-portal',
  'mobile-portal',
  'public-portal',
  'supplier-portal-next',
  'web',
];
/** 这份用例文件在各门户的位置（相对 src）：信息门户、工作台放在 src/lib/，其余四个在 src/lib/__tests__/。须与上面那份门户清单对得上 */
const TEST_FILES: Record<string, string> = {
  'bid-portal': 'lib/__tests__/strip-comments.test.ts',
  'expert-portal': 'lib/__tests__/strip-comments.test.ts',
  'mobile-portal': 'lib/__tests__/strip-comments.test.ts',
  'public-portal': 'lib/strip-comments.test.ts',
  'supplier-portal-next': 'lib/__tests__/strip-comments.test.ts',
  web: 'lib/strip-comments.test.ts',
};
/** 跨门户那一段的起点：最上面那行注释的前半句。它只许出现在那一个位置——出现在更前面，取出来的就不是这一段了 */
const CROSS_PORTAL_HEAD = '// —— 跨门户段起点 ——';

/** 取出文件里全部顶层语句的代码体（跳过开头的文档注释与末尾空白），并确认里面确实导出了 stripComments */
function helperCodeBody(sourceText: string, fileName: string): string {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const first = sf.statements[0];
  const last = sf.statements[sf.statements.length - 1];
  if (!first || !last) {
    throw new Error(`${fileName} 里没有任何代码语句`);
  }
  const hasExport = sf.statements.some(
    (st) => ts.isFunctionDeclaration(st)
      && st.name?.text === 'stripComments'
      && st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
  );
  if (!hasExport) {
    throw new Error(`${fileName} 里找不到 export function stripComments`);
  }
  return sourceText.slice(first.getStart(sf, false), last.end);
}

/**
 * 把「哪几份一样、和谁不一样」说清楚：按内容分组，内容相同的门户名归在一组，组与组之间写「与」。
 * 全部相同只有一组时返回 null。不预设哪一份是基准——基准那一份自己变了的时候，不该把守规矩的那几份报成嫌疑。
 */
function describeGroups(portals: string[], contentOf: (portal: string) => string): string | null {
  const groups = new Map<string, string[]>();
  for (const portal of portals) {
    const content = contentOf(portal);
    groups.set(content, [...(groups.get(content) ?? []), portal]);
  }
  const names = [...groups.values()].map((members) => `[${members.join('、')}]`);
  return names.length <= 1 ? null : names.join(' 与 ');
}

test('取代码体：开头文档注释不同、函数体相同则判同；函数体改一字或多一条语句则判异；缺 export function stripComments 报错', () => {
  const body = 'export function stripComments(src: string): string { return src; }';
  assert.equal(
    helperCodeBody(`/** 文档 A */\n${body}\n`, 'a.ts'),
    helperCodeBody(`/** 另一份沿革说明\n * 第二行 */\n${body} // 尾注\n`, 'b.ts'),
  );
  assert.notEqual(
    helperCodeBody(`/** 文档 */\n${body}\n`, 'a.ts'),
    helperCodeBody(`/** 文档 */\nexport function stripComments(src: string): string { return src.trim(); }\n`, 'b.ts'),
  );
  assert.notEqual(
    helperCodeBody(`/** 文档 */\n${body}\n`, 'a.ts'),
    helperCodeBody(`/** 文档 */\nconst EXTRA = 1;\n${body}\n`, 'b.ts'),
  );
  assert.throws(() => helperCodeBody('/* 只有注释 */\n', 'empty.ts'), /没有任何代码语句/);
  assert.throws(() => helperCodeBody('function stripComments(s: string) { return s; }\n', 'no-export.ts'), /找不到 export function stripComments/);
  assert.throws(() => helperCodeBody('export const stripComments = (s: string) => s;\n', 'arrow.ts'), /找不到 export function stripComments/);
});

test('按内容分组：全部相同返回 null；一份不同就写成「哪几份 与 哪一份」（内容先出现在哪个门户，哪一组排前面）', () => {
  assert.equal(describeGroups(['a', 'b', 'c'], () => 'same'), null);
  assert.equal(describeGroups(['a', 'b', 'c'], (p) => (p === 'c' ? 'x' : 'y')), '[a、b] 与 [c]');
  assert.equal(describeGroups(['a', 'b', 'c'], (p) => (p === 'a' ? 'x' : 'y')), '[a] 与 [b、c]');
  assert.equal(describeGroups(['a', 'b', 'c'], (p) => p), '[a] 与 [b] 与 [c]');
});

test('六个门户的 helpers/strip-comments.ts 代码体保持逐字相同，也不漏算新增的门户副本', () => {
  const appsDir = resolve(SRC, '../..');
  const discovered = readdirSync(appsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(appsDir, entry.name, 'src', HELPER)))
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(
    discovered,
    PORTALS_WITH_HELPER,
    '有门户新增或删掉了 lib/__tests__/helpers/strip-comments.ts：同步更新六门户列表与各门户用例文件的位置表（两处都在这段里，六个门户都要改）',
  );
  assert.deepEqual(
    Object.keys(TEST_FILES).sort(),
    PORTALS_WITH_HELPER,
    '用例文件位置表里的门户应与上面那份门户清单一致：新门户两处都要登记',
  );
  const grouping = describeGroups(discovered, (portal) => {
    const filePath = join(appsDir, portal, 'src', HELPER);
    return helperCodeBody(readFileSync(filePath, 'utf8'), `${portal}/src/${HELPER}`);
  });
  assert.equal(
    grouping,
    null,
    `门户去注释副本不一致（内容相同的归一组：${grouping}）——六个门户各维护一份 lib/__tests__/helpers/strip-comments.ts，改一处须同步其余五份`,
  );
});

test('跨门户那一段用例本身六个门户各一份：从起点那一行到文件末尾逐字相同（守六份相同的用例，自己不能先分叉）', () => {
  const appsDir = resolve(SRC, '../..');
  /**
   * 起点那一行在文件里的位置。这一行字样只许出现一次、并且在行首——
   * 标记行被删掉以后，同样的字样还剩常量定义里那一处（不在行首），从那里取出来的就不是这一段了；在更前面多写一行的同理。
   */
  const startOf = (text: string, where: string): number => {
    const needle = `\n${CROSS_PORTAL_HEAD}`;
    const hits = text.split(needle).length - 1;
    assert.equal(hits, 1, `${where} 里跨门户那一段的起点那一行应恰好出现一次（行首）：${CROSS_PORTAL_HEAD}——实际 ${hits} 次`);
    return text.indexOf(needle) + 1;
  };
  // 门户 → 这一段的正文。键取自位置表，位置一定有值
  const tails = new Map<string, string>();
  const grouping = describeGroups(Object.keys(TEST_FILES), (portal) => {
    const text = readFileSync(join(appsDir, portal, 'src', TEST_FILES[portal]), 'utf8');
    const tail = text.slice(startOf(text, `${portal}/src/${TEST_FILES[portal]}`));
    tails.set(portal, tail);
    return tail;
  });
  if (grouping !== null) {
    // 把头两份不一样的摆在一起比：断言失败时带逐行差异，看得出差在哪一行
    const first = tails.entries().next().value;
    if (first) {
      const other = [...tails].find(([, tail]) => tail !== first[1]);
      if (other) {
        assert.equal(
          other[1],
          first[1],
          `strip-comments.test.ts 里跨门户那一段不一致（内容相同的归一组：${grouping}）——这一段六个门户逐字相同，改一处须同步其余五份。下面是「${other[0]}」与「${first[0]}」这两份的差异`,
        );
      }
    }
  }
});
