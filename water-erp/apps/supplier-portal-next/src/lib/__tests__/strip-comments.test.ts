/**
 * 门户里读源码的用例共用的「去注释」（./helpers/strip-comments.ts）自己要有用例守着，别的用例文件也不能再自己写一份。
 *
 * 2026-12-03 之前有 10 个用例文件各带一份去注释的写法（这个文件的第一条用例原在 refresh-button-wording.test.ts 里），
 * 其中 9 份的块注释那一步没有「前面紧挨着字母、数字或星号时不当成注释的开头」这个条件：注释里、字符串里出现「斜杠星号」
 * （image 后面那种通配写法、接口地址的通配写法）会被当成一块注释的开头，一直吃到下一个块注释的结尾，把中间的代码一起抹掉，
 * 用例照绿（136k 第八批第二轮评审指出）。统一前只有一份会读到有这种行的文件（企业资料页，一行注释里写着 image/*），
 * 被抹掉的那一段里恰好没有它要找的东西，所以也照绿。用户同意「顺手统一」：以后只有 helpers 下那一份。
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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
