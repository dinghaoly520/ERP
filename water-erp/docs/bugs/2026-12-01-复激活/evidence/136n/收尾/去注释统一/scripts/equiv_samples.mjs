// 从叫法用例里挪走的四条样本用例，断言有没有丢——差分核对（只在 /tmp 的镜像里跑，不动工作区）：
//   旧的一组 = 基点上 refresh-button-wording.test.ts 里那四条样本用例原文（让它引用新的那一份）；
//   新的一组 = 现在 strip-comments.test.ts 里守着去注释的那几条样本用例（第 1–6 条）。
//   把那一份逐处改坏，看有没有「旧的红、新的绿」的——有，就是挪走的时候丢了断言。
// 用法：node /tmp/136sc/equiv_samples.mjs <隔离工作区根> <基点提交>
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const WT = process.argv[2];
const BASE = process.argv[3];
const W = join(WT, 'water-erp');
const TS_MAIN = createRequire(join(W, 'package.json')).resolve('typescript');
const root = '/tmp/136sc/eqs';
const NM = join(root, '_nm');
const app = join(root, 'apps', 'x');
const T = 'src/lib/__tests__';

const oldWording = execFileSync('git', ['-C', WT, 'show', `${BASE}:water-erp/apps/web/src/lib/refresh-button-wording.test.ts`], { encoding: 'utf8' });
const a = oldWording.indexOf("test('去注释：先去掉整行的双斜杠注释；");
const b = oldWording.indexOf('/** 进不进扫描');
if (a < 0 || b < 0) throw new Error('基点的叫法用例里取不到那四条样本用例');
const oldSamples = `${oldWording.slice(a, b).trim()}\n`;
if ((oldSamples.match(/^test\(/gm) || []).length !== 4) throw new Error('旧样本不是四条');

const guard = readFileSync(join(W, 'apps/bid-portal/src/lib/__tests__/strip-comments.test.ts'), 'utf8');
const helperReal = readFileSync(join(W, 'apps/bid-portal/src/lib/__tests__/helpers/strip-comments.ts'), 'utf8');

const L = String.raw`    .replace(/^[ \t]*\/\/.*$/gm, '')`;
const J = String.raw`    .replace(/\{\/\*[\s\S]*?\*\/\}/g, instead)`;
const B = String.raw`    .replace(/(?<![A-Za-z0-9*])\/\*[\s\S]*?\*\//g, instead)`;
const INSTEAD = String.raw`keepLines ? (m) => m.replace(/[^\n]/g, '') : () => ''`;
const fn = (l, j, bb, instead) => `export function stripComments(src: string, { keepLines = true }: { keepLines?: boolean } = {}): string {
  const instead: (m: string) => string = ${instead};
  return src
${l}
${j}
${bb};
}
`;
// 重建出来的「原版」必须与工作区里那一份的函数体逐字相同，否则这个核对不成立
const body = (t) => t.slice(t.indexOf('export function stripComments'));
if (body(fn(L, J, B, INSTEAD)) !== body(helperReal)) throw new Error('重建的原版与工作区那一份不相同');

const MUTANTS = [
  ['L1 去掉整行注释那一步', ['', J, B, INSTEAD]],
  ['L2 行首空白改成任意空白', [L.replace(String.raw`[ \t]*`, String.raw`\s*`), J, B, INSTEAD]],
  ['L3 行首空白只认空格', [L.replace(String.raw`[ \t]*`, ' *'), J, B, INSTEAD]],
  ['L5 整行注释那一步去掉多行标志', [L.replace('gm', 'g'), J, B, INSTEAD]],
  ['L6 整行注释那一步去掉全局标志', [L.replace('gm', 'm'), J, B, INSTEAD]],
  ['L7 整行注释去掉行首的锚', [L.replace('^[ \\t]*', ''), J, B, INSTEAD]],
  ['L11 行首空白至少一个', [L.replace(String.raw`[ \t]*`, String.raw`[ \t]+`), J, B, INSTEAD]],
  ['L12 行首空白不认制表符', [L.replace(String.raw`[ \t]`, ' '), J, B, INSTEAD]],
  ['L13 整行注释连换行一起去', [L.replace(String.raw`.*$/gm`, String.raw`[^\n]*(?:\n|$)/g`), J, B, INSTEAD]],
  ['L14 整行注释的内容至少一个字符', [L.replace('.*$', '.+$'), J, B, INSTEAD]],
  ['J1 去掉 JSX 注释那一步', [L, '', B, INSTEAD]],
  ['J2 JSX 注释那一步不带花括号', [L, J.replace(String.raw`\{\/\*`, String.raw`\/\*`).replace(String.raw`\*\/\}`, String.raw`\*\/`), B, INSTEAD]],
  ['J3 JSX 注释只认单行', [L, J.replace(String.raw`[\s\S]*?`, String.raw`[^\n]*?`), B, INSTEAD]],
  ['J4 JSX 注释改成贪多', [L, J.replace(String.raw`[\s\S]*?`, String.raw`[\s\S]*`), B, INSTEAD]],
  ['J5 JSX 注释那一步去掉全局标志', [L, J.replace('/g,', '/,'), B, INSTEAD]],
  ['J6 JSX 注释只认开头的花括号、不管结尾', [L, J.replace(String.raw`\*\/\}`, String.raw`\*\/`), B, INSTEAD]],
  ['B1 块注释那一步去掉前面那个条件', [L, J, B.replace(String.raw`(?<![A-Za-z0-9*])`, ''), INSTEAD]],
  ['B2 条件里去掉星号', [L, J, B.replace('A-Za-z0-9*', 'A-Za-z0-9'), INSTEAD]],
  ['B3 条件里去掉数字', [L, J, B.replace('A-Za-z0-9*', 'A-Za-z*'), INSTEAD]],
  ['B4 条件里去掉字母', [L, J, B.replace('A-Za-z0-9*', '0-9*'), INSTEAD]],
  ['B5 条件里加上下划线', [L, J, B.replace('A-Za-z0-9*', 'A-Za-z0-9_*'), INSTEAD]],
  ['B6 块注释改成贪多', [L, J, B.replace(String.raw`[\s\S]*?`, String.raw`[\s\S]*`), INSTEAD]],
  ['B7 块注释只认单行', [L, J, B.replace(String.raw`[\s\S]*?`, String.raw`[^\n]*?`), INSTEAD]],
  ['B8 块注释那一步去掉全局标志', [L, J, B.replace('/g,', '/,'), INSTEAD]],
  ['B9 条件换成吃掉前一个字符的写法（旧的三份就是这种）', [L, J, String.raw`    .replace(/(^|[^A-Za-z0-9_*])\/\*[\s\S]*?\*\//g, (m, pre: string) => pre + m.slice(pre.length).replace(/[^\n]/g, ''))`, INSTEAD]],
  ['B10 去掉块注释那一步', [L, J, '', INSTEAD]],
  ['B11 块注释的结尾多认一个空格', [L, J, B.replace(String.raw`\*\/`, String.raw`\*\s\/`), INSTEAD]],
  ['C1 两种输出反过来', [L, J, B, INSTEAD.replace(String.raw`keepLines ? (m) => m.replace(/[^\n]/g, '') : () => ''`, String.raw`keepLines ? () => '' : (m) => m.replace(/[^\n]/g, '')`)]],
  ['C2 留行的输出换成空格', [L, J, B, INSTEAD.replace(String.raw`m.replace(/[^\n]/g, '')`, String.raw`m.replace(/[^\n]/g, ' ')`)]],
  ['C3 两种输出都留一个空格', [L, J, B, "() => ' '"]],
  ['C4 留行的输出什么都不动', [L, J, B, INSTEAD.replace(String.raw`keepLines ? (m) => m.replace(/[^\n]/g, '') : () => ''`, '(m) => m')]],
  ['C5 keepLines 默认成 false', fn(L, J, B, INSTEAD).replace('keepLines = true', 'keepLines = false')],
  ['C6 紧凑输出只去换行', [L, J, B, INSTEAD.replace("() => ''", String.raw`(m) => m.replace(/\n/g, '')`)]],
  ['C7 紧凑输出换成一个换行', [L, J, B, INSTEAD.replace("() => ''", String.raw`() => '\n'`)]],
  ['C8 两种输出都不看 keepLines、都紧凑', [L, J, B, "() => ''"]],
  ['P1 JSX 注释挪到整行注释前面', [J, L, B, INSTEAD]],
  ['P2 块注释挪到最前', [B, L, J, INSTEAD]],
  ['P3 块注释、JSX 注释、整行注释', [B, J, L, INSTEAD]],
  ['P4 JSX 注释、块注释、整行注释', [J, B, L, INSTEAD]],
  ['P5 整行注释、块注释、JSX 注释', [L, B, J, INSTEAD]],
];

function run(helperText) {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(NM, { recursive: true });
  symlinkSync(dirname(dirname(TS_MAIN)), join(NM, 'typescript'), 'dir');
  mkdirSync(app, { recursive: true });
  symlinkSync(NM, join(root, 'node_modules'), 'dir');
  const put = (rel, text) => { mkdirSync(dirname(join(app, rel)), { recursive: true }); writeFileSync(join(app, rel), text); };
  put(`${T}/helpers/strip-comments.ts`, helperText);
  put(`${T}/old-samples.test.ts`, "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { stripComments } from './helpers/strip-comments.ts';\n\n" + oldSamples);
  put(`${T}/strip-comments.test.ts`, guard);
  for (const k of [`${T}/refresh-button-wording.test.ts`, `${T}/api-forward.test.ts`]) put(k, "import test from 'node:test';\ntest('占位', () => {});\n");
  const out = {};
  for (const [key, file] of [['old', `${T}/old-samples.test.ts`], ['neu', `${T}/strip-comments.test.ts`]]) {
    const r = spawnSync('node', ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--test-reporter=tap', '--test', file], { cwd: app, encoding: 'utf8', timeout: 90000 });
    const raw = `${r.stdout}${r.stderr}`;
    if (process.env.EQS_DEBUG) console.log(`----- ${key}\n${raw}\n-----`);
    const lines = raw.split('\n');
    const total = Number((lines.find((l) => /^# tests \d+$/.test(l)) || '').split(' ')[2]);
    // 用例红了退出码本来就不是 0；只拦「没跑起来」的——没有汇总行、或者进程被信号结束
    if (!Number.isFinite(total) || r.status === null || (key === 'old' ? total !== 4 : total !== 8)) throw new Error(`镜像里没跑起来（${key}，退出码 ${r.status}）：\n${raw.slice(0, 800)}`);
    const red = lines.filter((l) => /^\s*not ok \d+ - /.test(l)).map((l) => l.replace(/^\s*not ok \d+ - /, '').trim()).filter((n) => !/^src\//.test(n));
    out[key] = { total, red };
  }
  rmSync(root, { recursive: true, force: true });
  return out;
}

const base = run(fn(L, J, B, INSTEAD));
console.log(`原版：旧的四条样本 ${base.old.total - base.old.red.length}/${base.old.total} 过（红 ${JSON.stringify(base.old.red)}）；新的一份 ${base.neu.total - base.neu.red.length}/${base.neu.total} 过（红 ${JSON.stringify(base.neu.red)}）`);
if (base.old.total !== 4 || base.old.red.length || base.neu.total !== 8 || base.neu.red.length) throw new Error('原版在镜像里没有全绿，先查镜像');

const short = (n) => n.replace(/^去注释：/, '').replace(/——.*$/, '').slice(0, 26);
let lost = 0; let both = 0; let onlyOld = 0; let onlyNew = 0; let neither = 0;
const rows = [];
for (const [name, parts] of MUTANTS) {
  const text = typeof parts === 'string' ? parts : fn(...parts);
  // 替换串没命中时变异体就等于原版，会被记成「存活」——先拦下（第一遍就出了两个这样的：查找串里的反斜杠 n 写成了真换行）
  if (text === fn(L, J, B, INSTEAD)) throw new Error(`变异体没有改动任何地方：${name}`);
  const r = run(text);
  const o = r.old.red.length > 0; const n = r.neu.red.length > 0;
  const verdict = o && n ? (both += 1, '两边都红') : o && !n ? (lost += 1, onlyOld += 1, '【旧红新绿】') : !o && n ? (onlyNew += 1, '只有新红') : (neither += 1, '两边都绿');
  rows.push(`${verdict}  ${name}  ｜ 旧红 ${r.old.red.length}/4 ${JSON.stringify(r.old.red.map(short))} ｜ 新红 ${r.neu.red.length}/8 ${JSON.stringify(r.neu.red.map(short))}`);
}
console.log(rows.join('\n'));
console.log(`\n共 ${MUTANTS.length} 个：两边都红 ${both}、只有新红 ${onlyNew}、旧红新绿 ${onlyOld}、两边都绿 ${neither}`);
process.exit(lost ? 1 : 0);
