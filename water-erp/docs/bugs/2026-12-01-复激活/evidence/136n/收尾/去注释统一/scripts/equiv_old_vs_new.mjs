// 「换过去读到的内容变没变」——按逐字节核（只读）：
//   旧的写法不是在这里重抄一遍，而是从基点提交里把 8 个用例文件各自内嵌的那一段定义原文取出来，
//   转译以后原样执行；新的写法取隔离工作区里每个门户的那一份 helpers/strip-comments.ts。
//   两边各跑一遍五个门户 src 下全部源码与样式文件（不含用例、.d.ts、__tests__），逐字节比。
// 用法：node /tmp/136sc/equiv_old_vs_new.mjs <隔离工作区根> <基点提交>
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const WT = process.argv[2];
const BASE = process.argv[3];
const W = join(WT, 'water-erp');
const ts = createRequire(join(W, 'package.json'))('typescript');

const PORTALS = {
  'public-portal': 'lib',
  web: 'lib',
  'expert-portal': 'lib/__tests__',
  'bid-portal': 'lib/__tests__',
  'mobile-portal': 'lib/__tests__',
};
const CARRIERS = {
  'public-portal': ['refresh-button-wording.test.ts', 'home-announce-block.test.ts'],
  web: ['refresh-button-wording.test.ts', 'compliance-rules-retry.test.ts'],
  'expert-portal': ['refresh-button-wording.test.ts'],
  'bid-portal': ['refresh-button-wording.test.ts'],
  'mobile-portal': ['refresh-button-wording.test.ts', 'dashboard-retry.test.ts'],
};

function load(tsSource, label) {
  const js = ts.transpileModule(`${tsSource}\nexport default stripComments;\n`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', js)(mod, mod.exports);
  const fn = mod.exports.default;
  if (typeof fn !== 'function') throw new Error(`${label}：没取到函数`);
  return fn;
}

function oldDefinition(text, label) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => /^(const stripComments = |function stripComments\()/.test(l));
  if (at < 0) throw new Error(`${label}：基点上没有内嵌的定义`);
  const out = [];
  for (let i = at; i < lines.length; i += 1) {
    out.push(lines[i]);
    const l = lines[i];
    const done = (lines[at].startsWith('const') && l.endsWith(';')) || (lines[at].startsWith('function') && i > at && l === '}');
    if (done) break;
    if (i - at > 30) throw new Error(`${label}：定义取不到结尾`);
  }
  return out.join('\n');
}

function walkSrc(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '__tests__' || e.name === 'node_modules' || e.name === '.next') continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walkSrc(full, out);
    else if (/\.([jt]sx?|mjs|css)$/.test(e.name) && !/\.d\.ts$/.test(e.name) && !/\.test\.[jt]sx?$/.test(e.name)) out.push(full);
  }
  return out;
}

let bad = 0;
let totalFiles = 0;
const perPortal = [];
for (const p of Object.keys(PORTALS)) {
  const srcDir = join(W, 'apps', p, 'src');
  const files = walkSrc(srcDir).sort();
  totalFiles += files.length;
  const raws = files.map((f) => [f.slice(srcDir.length + 1), readFileSync(f, 'utf8')]);
  // 六个门户的那一份都在 src/lib/__tests__/helpers/ 下——信息门户、工作台的用例放在 src/lib/，辅助文件仍放 __tests__（那两个门户的叫法用例不扫 __tests__）
  const fresh = load(readFileSync(join(srcDir, 'lib/__tests__/helpers/strip-comments.ts'), 'utf8'), `${p}/新`);
  const rows = [];
  for (const carrier of CARRIERS[p]) {
    const rel = `water-erp/apps/${p}/src/${PORTALS[p]}/${carrier}`;
    const oldText = execFileSync('git', ['-C', WT, 'show', `${BASE}:${rel}`], { encoding: 'utf8' });
    const old = load(oldDefinition(oldText, rel), rel);
    const diffs = raws.filter(([, raw]) => old(raw) !== fresh(raw)).map(([n]) => n);
    rows.push({ carrier, diffs });
    if (diffs.length) bad += 1;
  }
  const kinds = new Set(CARRIERS[p].map((c) => c));
  void kinds;
  perPortal.push({ p, n: files.length, rows });
}

console.log(`基点 ${BASE}；五个门户 src 下源码与样式文件共 ${totalFiles} 个（不含用例、__tests__、.d.ts）`);
for (const { p, n, rows } of perPortal) {
  console.log(`  ${p}：${n} 个文件`);
  for (const r of rows) console.log(`      旧写法出自 ${r.carrier}：与新的那一份输出不同的文件 ${r.diffs.length} 个${r.diffs.length ? `［${r.diffs.join('；')}］` : ''}`);
}
console.log(`合计：8 份旧写法 × ${totalFiles} 个文件；有差异的 ${bad} 份`);
process.exit(bad ? 1 : 0);
