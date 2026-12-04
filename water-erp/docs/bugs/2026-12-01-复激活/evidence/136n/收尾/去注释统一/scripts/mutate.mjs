// 「去注释每个门户收成一份」的变异自查。全部在 /tmp 的镜像里做，不碰工作区。
//   镜像 = 共用文件 + 它的用例（从隔离工作区原样抄来，按需要改坏）+ 确定有的用例文件的占位 + 按场景塞进去的「别的用例文件」。
//   两种运行方式：专家门户那种（Node 原生 --test、引入带 .ts）、工作台那种（tsx、引入不带扩展名）。
// 每个变异体、每个场景跑一次，结果写成 JSON；红绿从 JSON 里数。
// 用法：node /tmp/136sc/mutate.mjs
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const W = '/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp';
const RUN = '/tmp/136sc/mut/run';
const NM = '/tmp/136sc/mut/_nm';
const OUT = '/tmp/136sc/logs/mutation-results.json';
const TSX_CLI = createRequire(join(W, 'apps/web/package.json')).resolve('tsx/cli');
// 镜像里接哪一份 typescript：按门户自己解析到的那一份（从门户目录解析）——真实运行时用例里 `import ts from 'typescript'` 拿到的就是它
// （工作区根上另有一份别的版本，第一遍自查接的是那一份；最终提交上按真实解析路径重跑）
const TS_MAIN = createRequire(join(W, process.env.MUT_TS_FROM || 'apps/expert-portal/package.json')).resolve('typescript');
console.log(`镜像里的 typescript：${TS_MAIN.replace(W + '/', '')}`);

rmSync(NM, { recursive: true, force: true });
rmSync(RUN, { recursive: true, force: true });
mkdirSync(NM, { recursive: true });
symlinkSync(dirname(dirname(TS_MAIN)), join(NM, 'typescript'), 'dir');

const HELPER_REL = 'src/lib/__tests__/helpers/strip-comments.ts';
const FLAVORS = {
  expert: {
    portal: 'expert-portal', runner: 'native', test: 'src/lib/__tests__/strip-comments.test.ts',
    known: ['src/lib/__tests__/refresh-button-wording.test.ts', 'src/lib/__tests__/api-forward.test.ts'],
  },
  web: {
    portal: 'web', runner: 'tsx', test: 'src/lib/strip-comments.test.ts',
    known: ['src/proxy.test.ts', 'src/lib/refresh-button-wording.test.ts', 'src/lib/compliance-rules-retry.test.ts', 'src/components/app-shell.test.ts', 'src/app/(main)/tender-write/page.test.ts'],
  },
};
const HELPER_TEXT = readFileSync(join(W, 'apps/expert-portal', HELPER_REL), 'utf8');
const TEST_TEXT = {
  expert: readFileSync(join(W, 'apps/expert-portal', FLAVORS.expert.test), 'utf8'),
  web: readFileSync(join(W, 'apps/web', FLAVORS.web.test), 'utf8'),
};

function rep(text, old, neo) {
  const n = text.split(old).length - 1;
  if (n !== 1) throw new Error(`变异的锚点出现了 ${n} 次（应为 1）：${old}`);
  return text.replace(old, () => neo);
}
const L1 = String.raw`    .replace(/^[ \t]*\/\/.*$/gm, '')`;
const L2 = String.raw`    .replace(/\{\/\*[\s\S]*?\*\/\}/g, instead)`;
const L3 = String.raw`    .replace(/(?<![A-Za-z0-9*])\/\*[\s\S]*?\*\//g, instead);`;
const LOOK = String.raw`(?<![A-Za-z0-9*])`;
const KEEP = String.raw`keepLines ? (m) => m.replace(/[^\n]/g, '') : () => ''`;

/** 共用文件的变异体：[编号与说明, 改法, 必须变红的用例序号（空数组＝预期存活，另拿语料作对照）] */
const HELPER_MUTANTS = [
  ['H1 块注释那一步去掉「前面是字母、数字、星号就不算开头」', (t) => rep(t, LOOK, ''), [1, 2, 3]],
  ['H2 那个条件里去掉星号', (t) => rep(t, LOOK, String.raw`(?<![A-Za-z0-9])`), [3]],
  ['H3 去掉「整行的双斜杠注释」那一步', (t) => rep(t, L1 + '\n', ''), [1, 3, 4, 6]],
  ['H4 行首的空白写成「任意空白」', (t) => rep(t, String.raw`/^[ \t]*\/\/.*$/gm`, String.raw`/^\s*\/\/.*$/gm`), [4]],
  ['H5 块注释那一步挪到整行注释那一步前面', (t) => rep(t, L1 + '\n' + L2 + '\n' + L3, L2 + '\n' + L3.slice(0, -1) + '\n' + L1 + ';'), [1]],
  ['H6 去掉 JSX 注释那一步', (t) => rep(t, L2 + '\n', ''), [1, 6]],
  ['H7 输出不看 keepLines、恒保留行', (t) => rep(t, KEEP, String.raw`(m) => m.replace(/[^\n]/g, '')`), [6]],
  ['H8 输出恒去掉整行', (t) => rep(t, KEEP, String.raw`() => ''`), [1, 3, 4, 5]],
  ['H9 keepLines 默认成 false', (t) => rep(t, '{ keepLines = true }', '{ keepLines = false }'), [1, 3, 4, 5, 6]],
  ['H10 整行注释连换行一起去', (t) => rep(t, String.raw`/^[ \t]*\/\/.*$/gm`, String.raw`/^[ \t]*\/\/.*\n?/gm`), [1, 4, 6]],
  ['H11 块注释的匹配改成贪多', (t) => rep(t, String.raw`\/\*[\s\S]*?\*\//g, instead);`, String.raw`\/\*[\s\S]*\*\//g, instead);`), [1, 5, 6]],
  ['H12 整行注释那一步去掉多行标志', (t) => rep(t, String.raw`/^[ \t]*\/\/.*$/gm`, String.raw`/^[ \t]*\/\/.*$/g`), [1, 3, 4]],
  ['H13 JSX 注释那一步不认花括号、也不带那个条件', (t) => rep(t, String.raw`/\{\/\*[\s\S]*?\*\/\}/g`, String.raw`/\/\*[\s\S]*?\*\//g`), [1, 2, 3, 6]],
  ['H14 整行注释那一步的「任意字符」换成「非换行」（预期存活，另拿语料对照）', (t) => rep(t, String.raw`/^[ \t]*\/\/.*$/gm`, String.raw`/^[ \t]*\/\/[^\n]*$/gm`), []],
  ['H18 那个条件里去掉数字', (t) => rep(t, LOOK, String.raw`(?<![A-Za-z*])`), [3]],
  ['H19 那个条件里去掉字母', (t) => rep(t, LOOK, String.raw`(?<![0-9*])`), [1, 2, 3]],
  ['H21 行尾的双斜杠注释也去掉', (t) => rep(t, String.raw`/^[ \t]*\/\/.*$/gm`, String.raw`/\/\/.*$/gm`), [1, 2]],
];

/** 绊线那条用例与「怎么认」的变异体：[编号与说明, 改法] */
const TEST_MUTANTS = [
  ['S1 绊线不比了（恒过空数组）', (t) => rep(t, '    carriers,\n    [],', '    [],\n    [],')],
  ['S2 找用例文件时不进子目录', (t) => rep(t, '    if (entry.isDirectory()) testFiles(full, out);\n    else if (', '    if (')],
  ['S3 只认 .test.ts、不认 .test.tsx', (t) => rep(t, String.raw`/\.test\.tsx?$/.test(entry.name)`, String.raw`/\.test\.ts$/.test(entry.name)`)],
  ['S4 不把共用文件自己排除出去', (t) => rep(t, '    .filter((file) => file !== HELPER)\n', '')],
  ['S5 共用文件里认出的处数写成 1', (t) => rep(t, "    2,\n    '共用的那一份里", "    1,\n    '共用的那一份里")],
  ['S6 认出一处不算、要两处才报', (t) => rep(t, "readFileSync(join(SRC, file), 'utf8'), file) > 0", "readFileSync(join(SRC, file), 'utf8'), file) > 1")],
  ['S7 只认开头', (t) => rep(t, 'OPENER.test(pattern) && CLOSER.test(pattern)', 'OPENER.test(pattern)')],
  ['S7b 只认结尾', (t) => rep(t, 'OPENER.test(pattern) && CLOSER.test(pattern)', 'CLOSER.test(pattern)')],
  ['S8 不把 __tests__ 目录下的其它文件当用例文件', (t) => rep(t, " || full.includes('/__tests__/')", '')],
  ['T1 不看正则字面', (t) => rep(t, 'if (ts.isRegularExpressionLiteral(node)) {', 'if (false) {')],
  ['T2 不看传给 RegExp 的字符串', (t) => rep(t, "node.expression.text === 'RegExp'", "node.expression.text === 'RegExpX'")],
  ['T3 正则字面连两头自己的斜杠一起看', (t) => rep(t, "raw.slice(1, raw.lastIndexOf('/'))", 'raw')],
  ['T5 「结尾」不要求星号前面有转义的反斜杠', (t) => rep(t, String.raw`const CLOSER = /\\{1,2}\*\\?\//;`, String.raw`const CLOSER = /\\{0,2}\*\\?\//;`)],
];

const PLACEHOLDER = "import test from 'node:test';\ntest('占位', () => {});\n";
const CARRIER_ONE = [
  "import test from 'node:test';",
  "const clean = (s: string) => s.replace(/\\/\\*[\\s\\S]*?\\*\\//g, '');",
  "test('占位', () => { void clean; });",
  '',
].join('\n');
const T = 'src/lib/__tests__';
/** 场景：[编号与说明, 相对 src 的文件, 内容, 原版应当（红／绿）] */
const SCENARIOS = [
  ['base 不塞别的文件', null, null, '绿'],
  ['I1 塞一个用例：正则字面写的一份（一处）', `${T}/zz-probe.test.ts`, CARRIER_ONE, '红'],
  ['I2 塞一个用例：字符串传给 new RegExp', `${T}/zz-probe.test.ts`, "import test from 'node:test';\nconst re = new RegExp('/\\\\*[\\\\s\\\\S]*?\\\\*/', 'g');\ntest('占位', () => { void re; });\n", '红'],
  ['I3 塞一个用例：只有 JSX 注释那一步', `${T}/zz-probe.test.ts`, "import test from 'node:test';\nconst f = (s: string) => s.replace(/\\{\\/\\*[\\s\\S]*?\\*\\/\\}/g, '');\ntest('占位', () => { void f; });\n", '红'],
  ['I4 塞一个用例：原来内嵌的那种（两处）', `${T}/zz-probe.test.ts`, "import test from 'node:test';\nconst f = (s: string) => s\n  .replace(/\\{\\/\\*[\\s\\S]*?\\*\\/\\}/g, '')\n  .replace(/(?<![A-Za-z0-9*])\\/\\*[\\s\\S]*?\\*\\//g, '');\ntest('占位', () => { void f; });\n", '红'],
  ['I5 塞在 lib 以外、与源码并排的用例文件里', 'src/components/zz-probe.test.ts', CARRIER_ONE, '红'],
  ['I6 塞在 __tests__/helpers 下的辅助文件里（不是用例文件名）', 'src/lib/__tests__/helpers/zz-probe.ts', "export const clean = (s: string) => s.replace(/\\/\\*[\\s\\S]*?\\*\\//g, '');\n", '红'],
  ['I7 塞一个与源码并排的 .test.tsx', 'src/components/zz-probe.test.tsx', CARRIER_ONE, '红'],
  ['C1 只认开头的（找某句注释用的）', `${T}/zz-probe.test.ts`, "import test from 'node:test';\nconst find = (s: string) => s.replace(/\\/\\*[\\s\\S]*?TODO/, '');\ntest('占位', () => { void find; });\n", '绿'],
  ['C2 只认结尾的', `${T}/zz-probe.test.ts`, "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('占位', () => { assert.match('x', /\\*\\/\\s*\\{/); });\n", '绿'],
  ['C3 两头都写、但写在注释里', `${T}/zz-probe.test.ts`, "import test from 'node:test';\n// 以前写作 s.replace(/\\/\\*[\\s\\S]*?\\*\\//g, '')\n/* 说明：s.replace(/\\/\\*[\\s\\S]*?\\*\\//g, '') */\ntest('占位', () => {});\n", '绿'],
  ['C4 两头都写、但写在样本字符串里', `${T}/zz-probe.test.ts`, "import test from 'node:test';\nconst sample = String.raw`src.replace(/\\/\\*[\\s\\S]*?\\*\\//g, '')`;\nconst sample2 = 'a {/* <X /> */} b\\nc /* d */ e';\ntest('占位', () => { void sample; void sample2; });\n", '绿'],
  ['C5 正常引用共用的那一份', `${T}/zz-probe.test.ts`, "import test from 'node:test';\nimport { stripComments } from './helpers/strip-comments.ts';\ntest('占位', () => { void stripComments('a'); });\n", '绿'],
];

let seq = 0;
const results = [];
function runCase(flavorName, { helperMut = null, testMut = null, scenario = null } = {}) {
  const fl = FLAVORS[flavorName];
  const id = `${String(++seq).padStart(3, '0')}`;
  const root = join(RUN, id);
  const app = join(root, 'apps', fl.portal);
  mkdirSync(root, { recursive: true });
  symlinkSync(NM, join(root, 'node_modules'), 'dir');
  const put = (rel, text) => {
    mkdirSync(dirname(join(app, rel)), { recursive: true });
    writeFileSync(join(app, rel), text);
  };
  let helperText = HELPER_TEXT;
  let testText = TEST_TEXT[flavorName];
  if (helperMut) helperText = helperMut[1](helperText);
  if (testMut) testText = testMut[1](testText);
  put(HELPER_REL, helperText);
  put(fl.test, testText);
  for (const k of fl.known) put(k, PLACEHOLDER);
  if (scenario && scenario[1]) put(scenario[1], scenario[2]);
  let r;
  if (fl.runner === 'native') {
    r = spawnSync('node', ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--test-reporter=tap', '--test', fl.test], { cwd: app, encoding: 'utf8', timeout: 90000 });
  } else {
    r = spawnSync('node', [TSX_CLI, '--test-reporter=tap', '--test', fl.test], { cwd: app, encoding: 'utf8', timeout: 90000 });
  }
  rmSync(root, { recursive: true, force: true });
  const out = (r.stdout || '') + (r.stderr || '');
  const tap = out.includes('TAP version 13');
  const num = (re) => {
    const m = out.match(re);
    return m ? Number(m[1]) : NaN;
  };
  const tests = tap ? num(/^# tests (\d+)$/m) : num(/^ℹ tests (\d+)$/m);
  const pass = tap ? num(/^# pass (\d+)$/m) : num(/^ℹ pass (\d+)$/m);
  const fail = tap ? num(/^# fail (\d+)$/m) : num(/^ℹ fail (\d+)$/m);
  const failHits = tap ? [...out.matchAll(/^(?:not ok|    not ok) (\d+) - (.+)$/gm)] : [...out.matchAll(/^✖ (.+?) \([\d.]+ms\)$/gm)].map((m) => ['', m[1]]);
  const failing = [...new Set(failHits.map((m) => m[2].trim()))];
  const failingIdx = [...new Set(failHits.map((m) => Number(m[1])).filter((n) => Number.isFinite(n) && n >= 1 && n <= 8))].sort((a, b) => a - b);
  const named = [...new Set([...out.matchAll(/([^\s'"\n：]+)：自己写了一份去注释/g)].map((m) => m[1]))].sort();
  const crash = !Number.isFinite(tests) || r.status === null;
  const red = crash || fail > 0 || r.status !== 0;
  results.push({
    id, flavor: flavorName, runner: fl.runner,
    helperMut: helperMut ? helperMut[0] : null, testMut: testMut ? testMut[0] : null, scenario: scenario ? scenario[0] : null,
    status: r.status, tests, pass, fail, red, crash, failing, failingIdx, named,
    head: crash || (!tap && !Number.isFinite(tests)) ? out.slice(0, 600) : undefined,
  });
}

// ── 共用文件的变异体：两种运行方式各跑一遍（不塞别的文件） ──
for (const flavor of Object.keys(FLAVORS)) {
  runCase(flavor);
  for (const m of HELPER_MUTANTS) runCase(flavor, { helperMut: m });
}
// ── 绊线的矩阵：专家门户那种运行方式，原版与四个变异体 × 全部场景 ──
const scenarioList = Object.fromEntries(SCENARIOS.map((s) => [s[0], s]));
for (const s of SCENARIOS) runCase('expert', { scenario: s });
for (const key of ['S1 ', 'S6 ', 'S7 ', 'S7b ']) {
  const m = TEST_MUTANTS.find((x) => x[0].startsWith(key));
  for (const s of SCENARIOS) runCase('expert', { testMut: m, scenario: s });
}
// ── 其余变异体：不塞别的文件各跑一遍；S3 另加 I7 ──
for (const key of ['S2 ', 'S3 ', 'S4 ', 'S5 ', 'S8 ', 'T1 ', 'T2 ', 'T3 ', 'T5 ']) {
  const m = TEST_MUTANTS.find((x) => x[0].startsWith(key));
  runCase('expert', { testMut: m });
  if (key === 'S3 ') runCase('expert', { testMut: m, scenario: scenarioList['I7 塞一个与源码并排的 .test.tsx'] });
}
// ── 工作台那种运行方式（tsx、引入不带扩展名、确定有的文件里有带空格和括号的路径）：原版 × 几个场景、S2、S3+I7 ──
for (const key of ['base ', 'I1 ', 'I5 ', 'I6 ', 'I7 ', 'C1 ']) runCase('web', { scenario: SCENARIOS.find((s) => s[0].startsWith(key)) });
runCase('web', { testMut: TEST_MUTANTS.find((x) => x[0].startsWith('S2 ')) });
runCase('web', { testMut: TEST_MUTANTS.find((x) => x[0].startsWith('S3 ')), scenario: scenarioList['I7 塞一个与源码并排的 .test.tsx'] });

rmSync(NM, { recursive: true, force: true });
writeFileSync(OUT, JSON.stringify(results, null, 1));

// ── 对照：两个预期存活的变异体拿真实语料比 ──
const corpus = { helperFiles: 0, helperSame: 0, recognizerFiles: 0, recognizerSame: 0, helperDiff: [], recognizerDiff: [] };
{
  const ts = (await import('file://' + TS_MAIN)).default;
  const origStrip = (src) => src
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, (m) => m.replace(/[^\n]/g, ''))
    .replace(/(?<![A-Za-z0-9*])\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''));
  const mutStrip = (src) => src
    .replace(/^[ \t]*\/\/[^\n]*$/gm, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, (m) => m.replace(/[^\n]/g, ''))
    .replace(/(?<![A-Za-z0-9*])\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''));
  const walk = (dir, out = []) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.next') continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full, out);
      else out.push(full);
    }
    return out;
  };
  for (const p of ['public-portal', 'web', 'expert-portal', 'bid-portal', 'mobile-portal']) {
    for (const f of walk(join(W, 'apps', p, 'src'))) {
      if (!/\.(ts|tsx|js|jsx|mjs|css)$/.test(f)) continue;
      corpus.helperFiles += 1;
      const raw = readFileSync(f, 'utf8');
      if (origStrip(raw) === mutStrip(raw)) corpus.helperSame += 1;
      else corpus.helperDiff.push(f.slice(W.length + 1));
    }
  }
  const OPENER = /\\?\/\\{0,2}\*/;
  const countWith = (closer, sourceText, fileName) => {
    const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
    const isCommentRegex = (pattern) => OPENER.test(pattern) && closer.test(pattern);
    let count = 0;
    const visit = (node) => {
      if (ts.isRegularExpressionLiteral(node)) {
        const raw = node.getText(source);
        if (isCommentRegex(raw.slice(1, raw.lastIndexOf('/')))) count += 1;
      } else if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression) && node.expression.text === 'RegExp') {
        for (const arg of node.arguments ?? []) if (ts.isStringLiteralLike(arg) && isCommentRegex(arg.text)) count += 1;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return count;
  };
  for (const p of ['public-portal', 'web', 'expert-portal', 'bid-portal', 'mobile-portal', 'supplier-portal-next']) {
    for (const f of walk(join(W, 'apps', p, 'src'))) {
      if (!/\.test\.tsx?$/.test(f) && !f.includes('/__tests__/')) continue;
      corpus.recognizerFiles += 1;
      const text = readFileSync(f, 'utf8');
      const a = countWith(/\\{1,2}\*\\?\//, text, f);
      const b = countWith(/\\{0,2}\*\\?\//, text, f);
      if (a === b) corpus.recognizerSame += 1;
      else corpus.recognizerDiff.push(`${f.slice(W.length + 1)} 原版 ${a}、变异 ${b}`);
    }
  }
  // 回车换行的样本：两个输出的行数一样，只差行尾多留的一个回车
  const crlf = '// 注释\r\nconst a = 1;\r\n';
  corpus.crlf = { sameLines: origStrip(crlf).split('\n').length === mutStrip(crlf).split('\n').length, orig: JSON.stringify(origStrip(crlf)), mutant: JSON.stringify(mutStrip(crlf)) };
}
writeFileSync('/tmp/136sc/logs/mutation-corpus.json', JSON.stringify(corpus, null, 1));
console.log(`用例 ${results.length} 次，结果在 ${OUT}；语料对照在 /tmp/136sc/logs/mutation-corpus.json`);
