// 调试单个场景：把某个变异体在镜像里跑一遍，打印 TAP 里失败那几段。用法：node /tmp/136sc/dbgcase.mjs <变异体编号，如 S6> [场景编号，如 base]
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const W = '/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp';
const NM = '/tmp/136sc/mut/_nm_dbg';
const root = '/tmp/136sc/mut/dbg';
const TS_MAIN = createRequire(join(W, 'package.json')).resolve('typescript');
const which = process.argv[2] || 'S6';
const scen = process.argv[3] || 'base';
const src = readFileSync('/tmp/136sc/mutate.mjs', 'utf8');
// 从自查脚本里把变异体表与场景表原样取出来执行（不另抄一份，免得两边不一致）
const pick = (name) => {
  const m = src.match(new RegExp(`const ${name} = (\\[[\\s\\S]*?\\n\\]);`));
  if (!m) throw new Error(`取不到 ${name}`);
  return m[1];
};
const L1 = String.raw`    .replace(/^[ \t]*\/\/.*$/gm, '')`;
const L2 = String.raw`    .replace(/\{\/\*[\s\S]*?\*\/\}/g, instead)`;
const L3 = String.raw`    .replace(/(?<![A-Za-z0-9*])\/\*[\s\S]*?\*\//g, instead);`;
const LOOK = String.raw`(?<![A-Za-z0-9*])`;
const KEEP = String.raw`keepLines ? (m) => m.replace(/[^\n]/g, '') : () => ''`;
function rep(text, old, neo) {
  const n = text.split(old).length - 1;
  if (n !== 1) throw new Error(`变异的锚点出现了 ${n} 次：${old}`);
  return text.replace(old, () => neo);
}
const HELPER_MUTANTS = eval(pick('HELPER_MUTANTS'));
const TEST_MUTANTS = eval(pick('TEST_MUTANTS'));
const T = 'src/lib/__tests__';
const PLACEHOLDER = "import test from 'node:test';\ntest('占位', () => {});\n";
const CARRIER_ONE = [
  "import test from 'node:test';",
  "const clean = (s: string) => s.replace(/\\/\\*[\\s\\S]*?\\*\\//g, '');",
  "test('占位', () => { void clean; });",
  '',
].join('\n');
const SCENARIOS = eval(pick('SCENARIOS'));

rmSync(NM, { recursive: true, force: true });
rmSync(root, { recursive: true, force: true });
mkdirSync(NM, { recursive: true });
symlinkSync(dirname(dirname(TS_MAIN)), join(NM, 'typescript'), 'dir');
const app = join(root, 'apps', 'expert-portal');
mkdirSync(app, { recursive: true });
symlinkSync(NM, join(root, 'node_modules'), 'dir');
const put = (rel, text) => { mkdirSync(dirname(join(app, rel)), { recursive: true }); writeFileSync(join(app, rel), text); };
let helper = readFileSync(join(W, 'apps/expert-portal/src/lib/__tests__/helpers/strip-comments.ts'), 'utf8');
let test = readFileSync(join(W, 'apps/expert-portal/src/lib/__tests__/strip-comments.test.ts'), 'utf8');
const hm = HELPER_MUTANTS.find((m) => m[0].startsWith(which + ' '));
const tm = TEST_MUTANTS.find((m) => m[0].startsWith(which + ' '));
if (hm) helper = hm[1](helper);
if (tm) test = tm[1](test);
put('src/lib/__tests__/helpers/strip-comments.ts', helper);
put('src/lib/__tests__/strip-comments.test.ts', test);
for (const k of ['src/lib/__tests__/refresh-button-wording.test.ts', 'src/lib/__tests__/api-forward.test.ts']) put(k, PLACEHOLDER);
const s = SCENARIOS.find((x) => x[0].startsWith(scen + ' '));
if (s && s[1]) put(s[1], s[2]);
const r = spawnSync('node', ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--test-reporter=tap', '--test', 'src/lib/__tests__/strip-comments.test.ts'], { cwd: app, encoding: 'utf8' });
rmSync(root, { recursive: true, force: true });
rmSync(NM, { recursive: true, force: true });
const out = (r.stdout || '') + (r.stderr || '');
const lines = out.split('\n');
const keep = new Set();
lines.forEach((l, i) => {
  if (/not ok/.test(l)) for (let k = i; k < Math.min(lines.length, i + 22); k += 1) keep.add(k);
});
console.log([...keep].sort((a, b) => a - b).map((k) => lines[k]).join('\n').split('\n').filter((l) => !/duration_ms|type:|location:|failureType|^\s*\.\.\.$|^\s*---$/.test(l)).join('\n'));
console.log((out.match(/^# (tests|pass|fail) \d+$/gm) || []).join('  '));
