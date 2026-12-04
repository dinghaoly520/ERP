#!/usr/bin/env node
/**
 * 契约自测（2026-12-04）：`scripts/check-hand-class-color.mjs` 自己坏了会静默放行——
 * 与文案巡检闸同一个道理（2026-11-30 copy-lint 的豁免曾因先剥注释而形同虚设，自测首日抓出）。
 *
 * 在临时目录里搭一个最小应用（样式表 + 组件），逐条核对脚本报什么、放过什么、基线怎么处理。
 * CI 的 validate job 先跑本文件，再跑闸本身。
 *
 * 用法：node scripts/check-hand-class-color.selftest.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-hand-class-color.mjs');
const C = (s) => `\x1b[36m${s}\x1b[0m`;
const G = (s) => `\x1b[32m${s}\x1b[0m`;
const R = (s) => `\x1b[31m${s}\x1b[0m`;

const CSS = `
.btn { display: inline-flex; color: var(--muted-foreground); font-size: 12px; }
.btn.is-danger { color: var(--danger); }
a.lnk2 { color: var(--danger); }
.card { background: oklch(1 0 0 / 0.6); }
.card2 { background: linear-gradient(105deg, oklch(1 0 0) 0%, transparent 70%); }
.inset { background: oklch(0.99 0.004 258); background-color: oklch(0.99 0.004 258); }
.plain { display: flex; }
.chip.on { color: var(--accent); }
.parent .kid { color: var(--accent); }
.kid { display: block; }
.tag:hover { color: var(--danger); }
.tag:disabled { color: var(--danger); }
.content-demo { content: "a; color: red"; display: block; }
@layer components { .lnk { color: red; } .lay { background: red; } }
@media (min-width: 640px) { .mq { color: var(--danger); } }
@media print { .mqp { color: var(--danger); } }
@supports (display: grid) { .sup { color: var(--danger); } }
@theme {
  --color-brand: oklch(0.5 0.16 258);
  --font-sans: sans-serif;
}
.outer { .nested { color: red; } }
.outer2 { color: var(--accent); .nested2 { color: red; } }
.style-at { @media (hover: hover) { color: red; } }
.style-nest-media { @media print { .snm { color: red; } } }
.applied { @apply text-white bg-black; display: block; }
.applied-size { @apply text-sm; color: var(--accent); }
.applied-only-size { @apply text-sm; display: block; }
:where(.wa) { color: red; }
.wb:where(.extra) { color: red; }
.nc:not(.flat) { color: red; }
:not(.flat).nd { color: red; }
.ne:not([data-x]) { color: red; }
.na:not(.flat, .fold) { color: red; }
`;
const PAGE_CSS = `.pg { color: var(--danger); }\n`;

const ACC = 'text-[var(--accent)]';
const CASES = [
  { name: '文字颜色·任意值', jsx: `<button className="btn ${ACC}">a</button>`, expect: [['btn', ACC, 'color']] },
  { name: '文字颜色·带不透明度', jsx: '<button className="btn text-red-500/50">a</button>', expect: [['btn', 'text-red-500/50', 'color']] },
  { name: '文字颜色·color 提示', jsx: '<button className="btn text-[color:var(--danger)]">a</button>', expect: [['btn', 'text-[color:var(--danger)]', 'color']] },
  { name: '文字颜色·变量简写', jsx: '<button className="btn text-(--brand)">a</button>', expect: [['btn', 'text-(--brand)', 'color']] },
  { name: '文字颜色·调色板', jsx: '<button className="btn text-red-500">a</button>', expect: [['btn', 'text-red-500', 'color']] },
  { name: '文字颜色·调色板灰阶', jsx: '<button className="btn text-gray-400">a</button>', expect: [['btn', 'text-gray-400', 'color']] },
  { name: '文字颜色·主题色令牌', jsx: '<button className="btn text-brand">a</button>', expect: [['btn', 'text-brand', 'color']] },
  { name: '文字颜色·关键字', jsx: '<button className="btn text-white">a</button>', expect: [['btn', 'text-white', 'color']] },
  { name: '背景·任意值', jsx: '<div className="card bg-[oklch(0.97_0.03_83_/_0.35)]">a</div>', expect: [['card', 'bg-[oklch(0.97_0.03_83_/_0.35)]', 'background-color']] },
  { name: '背景·简写只写了渐变也算', jsx: '<div className="card2 bg-[var(--x)]">a</div>', expect: [['card2', 'bg-[var(--x)]', 'background-color']] },
  { name: '背景·悬浮变体同样不生效', jsx: '<div className="card hover:bg-[var(--x)]">a</div>', expect: [['card', 'hover:bg-[var(--x)]', 'background-color']] },
  { name: '背景·调色板', jsx: '<div className="card bg-red-50">a</div>', expect: [['card', 'bg-red-50', 'background-color']] },
  { name: '背景·color-mix', jsx: '<div className="inset bg-[color-mix(in_oklch,var(--danger)_12%,oklch(0.99_0.004_258))]">a</div>', expect: [['inset', 'bg-[color-mix(in_oklch,var(--danger)_12%,oklch(0.99_0.004_258))]', 'background-color']] },
  { name: '响应式变体同样不生效', jsx: '<button className="btn sm:text-[var(--x)]">a</button>', expect: [['btn', 'sm:text-[var(--x)]', 'color']] },
  { name: '置灰变体同样不生效', jsx: '<button className="btn disabled:text-[var(--x)]">a</button>', expect: [['btn', 'disabled:text-[var(--x)]', 'color']] },
  { name: '二选一·只有一侧写了', jsx: `<button className={\`btn \${open ? '${ACC}' : ''}\`}>a</button>`, expect: [['btn', ACC, 'color']] },
  { name: '二选一·两侧各算各的', jsx: "<button className={`btn ${open ? 'text-[var(--accent)]' : 'text-[var(--danger)]'}`}>a</button>", expect: [['btn', 'text-[var(--accent)]', 'color'], ['btn', 'text-[var(--danger)]', 'color']] },
  { name: 'cn 写法·条件拼进去的', jsx: "<button className={cn('btn', active && 'text-red-500')}>a</button>", expect: [['btn', 'text-red-500', 'color']] },
  { name: '常量引用', jsx: `<button className={\` \${BASE} ${ACC}\`}>a</button>`, expect: [['btn', ACC, 'color']] },
  { name: '带类型选择器的基础规则', jsx: `<a className="lnk2 ${ACC}">a</a>`, expect: [['lnk2', ACC, 'color']] },
  { name: '另一份样式表里的类', jsx: `<span className="pg ${ACC}">a</span>`, expect: [['pg', ACC, 'color']] },
  { name: '两个手写类都声明了颜色', jsx: `<span className="btn is-danger ${ACC}">a</span>`, expect: [['btn', ACC, 'color']] },
  // ── 以下都应放过 ──
  { name: '变体类替代', jsx: '<button className="btn is-danger">a</button>', expect: [] },
  { name: '带 ! 前缀', jsx: `<button className="btn !${ACC}">a</button>`, expect: [] },
  { name: '带 ! 后缀', jsx: '<button className="btn text-[var(--accent)]!">a</button>', expect: [] },
  { name: '变体里带 !', jsx: '<button className="card hover:!bg-[var(--x)]">a</button>', expect: [] },
  { name: '字号·数值', jsx: '<button className="btn text-[11px]">a</button>', expect: [] },
  { name: '字号·关键字', jsx: '<button className="btn text-xs">a</button>', expect: [] },
  { name: '字号·calc', jsx: '<button className="btn text-[calc(1rem+2px)]">a</button>', expect: [] },
  { name: '字号·length 提示', jsx: '<button className="btn text-[length:var(--x)]">a</button>', expect: [] },
  { name: '对齐', jsx: '<button className="btn text-left">a</button>', expect: [] },
  { name: '背景·铺放方式', jsx: '<div className="inset bg-cover">a</div>', expect: [] },
  { name: '背景·图片', jsx: '<div className="inset bg-[url(/a.png)]">a</div>', expect: [] },
  { name: '背景·渐变', jsx: '<div className="inset bg-gradient-to-r">a</div>', expect: [] },
  { name: '背景·size 提示', jsx: '<div className="inset bg-[size:10px]">a</div>', expect: [] },
  { name: '背景·position 提示', jsx: '<div className="inset bg-[position:bottom]">a</div>', expect: [] },
  { name: '背景·手写类只声明文字颜色', jsx: '<button className="btn bg-[var(--x)]">a</button>', expect: [] },
  { name: '文字颜色·手写类只声明背景', jsx: '<div className="card text-[var(--x)]">a</div>', expect: [] },
  { name: '分层里的手写类', jsx: `<a className="lnk ${ACC}">a</a>`, expect: [] },
  { name: '分层里的手写类·背景', jsx: '<div className="lay bg-[var(--x)]">a</div>', expect: [] },
  { name: '只在悬浮时声明', jsx: `<span className="tag ${ACC}">a</span>`, expect: [] },
  { name: '媒体查询里声明', jsx: `<span className="mq ${ACC}">a</span>`, expect: [] },
  { name: 'print 媒体查询里声明', jsx: `<span className="mqp ${ACC}">a</span>`, expect: [] },
  { name: 'supports 里声明', jsx: `<span className="sup ${ACC}">a</span>`, expect: [] },
  { name: '变体类里才声明', jsx: `<span className="chip on ${ACC}">a</span>`, expect: [] },
  { name: '后代选择器里声明', jsx: `<span className="kid ${ACC}">a</span>`, expect: [] },
  { name: '样式表里没有的类名', jsx: `<button className="unknown-btn ${ACC}">a</button>`, expect: [] },
  { name: '字符串里的分号不当成声明', jsx: `<span className="content-demo ${ACC}">a</span>`, expect: [] },
  // ── 2026-12-04 评审补：原生嵌套、@apply、:where()/:not()、任意值带不透明度 ──
  { name: '任意值后面带不透明度', jsx: '<span className="btn text-[var(--x)]/50">a</span>', expect: [['btn', 'text-[var(--x)]/50', 'color']] },
  { name: '任意值带 color 提示、后面带不透明度', jsx: '<span className="btn text-[color:var(--x)]/50">a</span>', expect: [['btn', 'text-[color:var(--x)]/50', 'color']] },
  { name: '背景任意值后面带不透明度', jsx: '<div className="card bg-[var(--x)]/50">a</div>', expect: [['card', 'bg-[var(--x)]/50', 'background-color']] },
  { name: '调色板带任意不透明度', jsx: '<span className="btn text-red-500/[2.5%]">a</span>', expect: [['btn', 'text-red-500/[2.5%]', 'color']] },
  { name: '@apply 进来的文字颜色工具类也算类自带', jsx: '<span className="applied text-black">a</span>', expect: [['applied', 'text-black', 'color']] },
  { name: '@apply 进来的背景工具类也算类自带', jsx: '<div className="applied bg-[var(--x)]">a</div>', expect: [['applied', 'bg-[var(--x)]', 'background-color']] },
  { name: '@apply 的不是颜色、但自己声明了文字颜色', jsx: `<span className="applied-size ${ACC}">a</span>`, expect: [['applied-size', ACC, 'color']] },
  { name: ':where() 包着的单个类', jsx: '<span className="wa text-white">a</span>', expect: [['wa', 'text-white', 'color']] },
  { name: ':not() 里的类不在场时就是类自带', jsx: '<span className="nc text-white">a</span>', expect: [['nc', 'text-white', 'color']] },
  { name: ':not() 写在前面', jsx: '<span className="nd text-white">a</span>', expect: [['nd', 'text-white', 'color']] },
  { name: ':not() 里列了两个类', jsx: '<span className="na text-white">a</span>', expect: [['na', 'text-white', 'color']] },
  { name: '外层规则里、嵌套规则之前写的声明仍算', jsx: '<span className="outer2 text-white">a</span>', expect: [['outer2', 'text-white', 'color']] },
  { name: '原生嵌套里的类不算类自带', jsx: '<span className="nested text-white">a</span>', expect: [] },
  { name: '外层自己声明过、嵌套里的那个类仍不算', jsx: '<span className="nested2 text-white">a</span>', expect: [] },
  { name: '嵌套在条件里的类不算类自带', jsx: '<span className="snm text-white">a</span>', expect: [] },
  { name: '类里面再套条件查询才声明的颜色不算', jsx: '<span className="style-at text-white">a</span>', expect: [] },
  { name: ':where() 里另带了别的类（两个都在场才生效）', jsx: '<span className="wb text-white">a</span>', expect: [] },
  { name: ':not() 里的类正好在场', jsx: '<span className="nc flat text-white">a</span>', expect: [] },
  { name: ':not() 里列的两个类有一个在场', jsx: '<span className="na fold text-white">a</span>', expect: [] },
  { name: ':not() 里是属性选择器（看不出来在不在场）不算类自带', jsx: '<span className="ne text-white">a</span>', expect: [] },
  { name: '@apply 的只是字号（没声明颜色）', jsx: `<span className="applied-only-size ${ACC}">a</span>`, expect: [] },
  { name: '不是类名属性的字符串不当成类名', jsx: '<Widget label="btn text-white" />', expect: [] },
  { name: '名字以 class 开头、但不是类名的属性', jsx: '<Widget classId="btn text-white" />', expect: [] },
];

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hand-class-color-selftest-'));
let failed = 0;
let passed = 0;
const check = (name, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`  ${G('✓')} ${name}`); } else { failed += 1; console.log(`  ${R('✗')} ${name}${detail ? `\n${detail}` : ''}`); }
};

try {
  // ── 搭最小应用 ──
  const app = path.join(root, 'apps', 'demo', 'src');
  fs.mkdirSync(path.join(app, 'other'), { recursive: true });
  fs.mkdirSync(path.join(root, 'apps', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps', 'demo', 'package.json'), '{}\n');
  fs.writeFileSync(path.join(app, 'globals.css'), CSS);
  fs.writeFileSync(path.join(app, 'other', 'page.css'), PAGE_CSS);
  const lines = ["const BASE = 'btn';", 'declare function cn(...parts: unknown[]): string;', 'export function Demo({ open, active }: { open: boolean; active: boolean }) {', '  return (', '    <div>'];
  for (const c of CASES) { c.line = lines.length + 1; lines.push(`      ${c.jsx}`); }
  // 豁免注释两种位置：写在类名那一行；写在类名属性的上一行
  const allowSame = lines.length + 1;
  lines.push(`      <button className="btn ${ACC}">{/* hand-color-allow: 同一行豁免 */}</button>`);
  const allowPrev = lines.length + 2;
  lines.push('      <button', '        // hand-color-allow: 上一行豁免', `        className="btn ${ACC}"`, '      >', '        a', '      </button>');
  const allowNext = lines.length + 2;
  lines.push('      <button', `        className="btn ${ACC}"`, '        // hand-color-allow: 下一行不算豁免', '      >', '        a', '      </button>');
  lines.push('    </div>', '  );', '}');
  const demoRel = 'apps/demo/src/demo.tsx';
  fs.writeFileSync(path.join(root, demoRel), `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(root, 'apps/demo/src/const.ts'), "export const SEG = 'btn text-[var(--accent)]';\n");
  fs.mkdirSync(path.join(root, 'apps', 'demo', 'src', '__tests__'));
  fs.writeFileSync(path.join(root, 'apps/demo/src/__tests__/helper.ts'), "export const A = 'btn text-[var(--accent)]';\n");
  fs.writeFileSync(path.join(root, 'apps/demo/src/skip.test.ts'), "export const A = 'btn text-[var(--accent)]';\n");
  // 没有样式表的应用：没有「手写类」可言，不扫
  fs.mkdirSync(path.join(root, 'apps', 'no-css', 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps/no-css/src/a.tsx'), `export const A = () => <button className="btn ${ACC}">a</button>;\n`);

  const expected = new Set();
  for (const c of CASES) for (const [hand, token, prop] of c.expect) expected.add(`${demoRel}|${c.line}|${hand}|${token}|${prop}`);
  expected.add(`${demoRel}|${allowNext}|btn|${ACC}|color`);
  expected.add('apps/demo/src/const.ts|1|btn|text-[var(--accent)]|color');
  const keyOf = (f) => `${f.file}|${f.line}|${f.hand}|${f.token}|${f.prop}`;

  // ── 1. 报出与放过 ──
  console.log(C('\n[1] 报出与放过'));
  const r1 = (() => {
    const r = spawnSync(process.execPath, [SCRIPT, '--root', root, '--json'], { encoding: 'utf8' });
    try { return { code: r.status, data: JSON.parse(r.stdout), text: r.stdout }; } catch { return { code: r.status, data: null, text: `${r.stdout}\n${r.stderr}` }; }
  })();
  if (!r1.data) {
    check('脚本输出可解析的 JSON', false, `      退出码 ${r1.code}：${r1.text.slice(0, 600).trim()}`);
  } else {
    const actual = new Set(r1.data.findings.map(keyOf));
    const missing = [...expected].filter((k) => !actual.has(k));
    const unexpected = [...actual].filter((k) => !expected.has(k));
    check(`应报 ${expected.size} 条、应放过 ${CASES.filter((c) => !c.expect.length).length + 2} 种写法`, missing.length === 0 && unexpected.length === 0,
      [...missing.map((k) => `      少报：${k}`), ...unexpected.map((k) => `      多报：${k}`)].join('\n'));
    check('findings 每条带 file/line/hand/token/prop', r1.data.findings.every((f) => ['file', 'line', 'hand', 'token', 'prop'].every((k) => f[k] !== undefined)));
  }

  // ── 2. 退出码与提示 ──
  console.log(C('\n[2] 退出码与提示'));
  const r2 = spawnSync(process.execPath, [SCRIPT, '--root', root, '--ci'], { encoding: 'utf8' });
  check('有新增时退出码为 1', r2.status === 1, `      实际退出码 ${r2.status}\n${(r2.stdout + r2.stderr).slice(0, 400)}`);
  check('退出码 1 是因为报了新增（不是脚本自己出错）', /新增 \d+ 处/.test(r2.stdout) && !r2.stderr.trim(), `      标准错误：${r2.stderr.slice(0, 300).trim()}`);
  check('输出里写了改法（变体类 / 加 !）', /变体类/.test(r2.stdout) && /!/.test(r2.stdout));
  check('输出里写了豁免写法（hand-color-allow）', /hand-color-allow/.test(r2.stdout));
  check('输出里点名了位置（文件:行号）', /apps\/demo\/src\/demo\.tsx:\d+/.test(r2.stdout));

  // ── 3. 基线：只盖住登记的那几处，只减不增 ──
  console.log(C('\n[3] 基线'));
  const base = path.join(root, 'base.txt');
  const keyOf3 = (f) => `${f.file}|${f.hand}|${f.token}`;
  const TARGET = `${demoRel}|btn|${ACC}`; // 这一种写法在样例里出现在好几行
  const CONST_KEY = 'apps/demo/src/const.ts|btn|text-[var(--accent)]'; // 现存 1 处
  const ABSENT_KEY = 'apps/demo/src/other/page.tsx|pg|text-[var(--accent)]'; // 现存 1 处
  const runBase = (...args) => {
    const r = spawnSync(process.execPath, [SCRIPT, '--root', root, '--baseline', base, ...args], { encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const withKey = (list, key) => list.filter((f) => keyOf3(f) === key);
  const occurrences = withKey(r1.data.findings, TARGET);
  const notes = (o) => `      退出码 ${o.code}\n${(o.out + o.err).slice(0, 500).trim()}`;

  fs.writeFileSync(base, `# 注释行不算条目\n${TARGET}\n`); // 不写次数＝1 处
  const r3 = runBase('--json');
  const d3 = JSON.parse(r3.out);
  const kept3 = withKey(d3.baselined, TARGET);
  const extra3 = withKey(d3.new, TARGET);
  check('基线只盖住登记的那一处（同一种写法在别的行再写算新增）', occurrences.length >= 3 && kept3.length === 1 && extra3.length === occurrences.length - 1
    && kept3[0].line === Math.min(...occurrences.map((f) => f.line)), `      这一写法现存 ${occurrences.length} 处，盖住 ${kept3.length} 处、算新增 ${extra3.length} 处`);
  check('别的写法照常算新增', d3.new.some((f) => keyOf3(f) !== TARGET));
  check('基线文件里的注释行不当成条目', !d3.stale.includes('# 注释行不算条目'));

  fs.writeFileSync(base, `# 注释行不算条目\n${TARGET} ×2\n`); // 写了次数＝盖住这么多处
  const d3b = JSON.parse(runBase('--json').out);
  check('基线里写了次数就盖住那么多处', withKey(d3b.baselined, TARGET).length === 2 && withKey(d3b.new, TARGET).length === occurrences.length - 2);

  const before = fs.readFileSync(base, 'utf8');
  const rc = runBase('--ci', '--write-baseline');
  check('--ci 不改基线（退出码 2、文件没动）', rc.code === 2 && fs.readFileSync(base, 'utf8') === before, notes(rc));
  const ru = spawnSync(process.execPath, [SCRIPT, '--root', root, '--no-such-flag'], { encoding: 'utf8' });
  check('不认识的参数：退出码 2', ru.status === 2 && !ru.stdout.trim(), `      退出码 ${ru.status}\n${ru.stdout.slice(0, 300)}`);

  const rw = runBase('--write-baseline');
  check('--write-baseline 不把基线写大（存量要登记得加 --force）', rw.code === 1 && fs.readFileSync(base, 'utf8') === before, notes(rw));
  const rf = runBase('--write-baseline', '--force');
  const written = fs.readFileSync(base, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
  const counts = new Map();
  for (const f of r1.data.findings) counts.set(keyOf3(f), (counts.get(keyOf3(f)) || 0) + 1);
  const expectedLines = [...counts.keys()].sort().map((k) => (counts.get(k) > 1 ? `${k} ×${counts.get(k)}` : k));
  check('--write-baseline --force 按当前全部条目重建（去重、排序、多处带次数）', rf.code === 0 && written.join('\n') === expectedLines.join('\n'),
    `      写出 ${written.length} 行，应为 ${expectedLines.length} 行`);
  const r5 = runBase('--ci');
  check('全部在基线内时退出码为 0', r5.code === 0, notes(r5));

  // 基线比现存多、有已修的、有没登记的：只删、只降，不升、不加
  fs.writeFileSync(base, `# 注释行不算条目\n${TARGET} ×2\napps/demo/src/gone.tsx|btn|text-[var(--danger)]\n${CONST_KEY} ×5\n`);
  const r6 = runBase('--prune-baseline');
  const pruned = fs.readFileSync(base, 'utf8');
  check('--prune-baseline 删掉已修的、次数只降不升、不往里加', r6.code === 0
    && pruned.includes(`\n${TARGET} ×2\n`) // 现存比 2 多：仍是 2，不升
    && !pruned.includes('gone.tsx')
    && pruned.includes(`\n${CONST_KEY}\n`) && !pruned.includes(`${CONST_KEY} ×`) // 现存 1 处：从 5 降到 1
    && !pruned.includes(ABSENT_KEY) // 现存但没登记：不加进去
    && pruned.includes('# 注释行不算条目'), `      基线现在：${JSON.stringify(pruned)}`);
  const r7 = runBase('--prune-baseline'); // 再跑一次：没有可删可降的，文件不动
  const after = JSON.parse(runBase('--json').out);
  check('之后再跑 --prune-baseline 不动文件；盖住的正好是登记的处数', r7.code === 0 && fs.readFileSync(base, 'utf8') === pruned
    && withKey(after.baselined, TARGET).length === 2 && withKey(after.baselined, CONST_KEY).length === 1
    && after.baselined.length === 3 && after.new.length === r1.data.findings.length - 3 && after.stale.length === 0,
    `      盖住 ${after.baselined.length} 处、新增 ${after.new.length} 处、已修 ${after.stale.length} 种（现存共 ${r1.data.findings.length} 处）`);
} catch (e) {
  failed += 1;
  console.log(R(`\n自测自己出错：${e && e.stack ? e.stack : e}`));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${failed ? R(`未通过 ${failed} 项`) : G('全部通过')}，通过 ${passed} 项`);
process.exit(failed ? 1 : 0);
