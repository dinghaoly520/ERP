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

  // ── 3. 基线：基线内的不算新增 ──
  console.log(C('\n[3] 基线'));
  const base = path.join(root, 'base.txt');
  const first = CASES[0];
  const inBase = `# 注释行不算条目\n${demoRel}|btn|${ACC}\n`;
  fs.writeFileSync(base, inBase);
  const r3 = spawnSync(process.execPath, [SCRIPT, '--root', root, '--baseline', base, '--json'], { encoding: 'utf8' });
  const d3 = JSON.parse(r3.stdout);
  const baseKey = (f) => `${f.file}|${f.hand}|${f.token}`;
  check('基线内的不算新增', d3.new.length > 0 && d3.new.every((f) => baseKey(f) !== `${demoRel}|btn|${ACC}`));
  check('基线内的仍列在 findings 里', d3.findings.some((f) => baseKey(f) === `${demoRel}|btn|${ACC}`));
  check('基线文件里的注释行不当成条目', !d3.stale.includes('# 注释行不算条目'));
  void first;

  const r4 = spawnSync(process.execPath, [SCRIPT, '--root', root, '--baseline', base, '--write-baseline'], { encoding: 'utf8' });
  const written = fs.readFileSync(base, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
  const allKeys = [...new Set(r1.data.findings.map(baseKey))].sort();
  check('--write-baseline 写出全部（去重、排序）', r4.status === 0 && written.join('\n') === allKeys.join('\n'), `      写出 ${written.length} 行，应为 ${allKeys.length} 行`);
  const r5 = spawnSync(process.execPath, [SCRIPT, '--root', root, '--baseline', base, '--ci'], { encoding: 'utf8' });
  check('全部在基线内时退出码为 0', r5.status === 0, `      实际退出码 ${r5.status}\n${(r5.stdout + r5.stderr).slice(0, 400)}`);

  fs.writeFileSync(base, `# 注释行不算条目\n${demoRel}|btn|${ACC}\napps/demo/src/gone.tsx|btn|text-[var(--danger)]\n`);
  const r6 = spawnSync(process.execPath, [SCRIPT, '--root', root, '--baseline', base, '--prune-baseline'], { encoding: 'utf8' });
  const pruned = fs.readFileSync(base, 'utf8');
  check('--prune-baseline 删掉已修的、保留还在的', r6.status === 0 && pruned.includes(`${demoRel}|btn|${ACC}`) && !pruned.includes('gone.tsx') && pruned.includes('# 注释行不算条目'), `      基线现在：${JSON.stringify(pruned)}`);
} catch (e) {
  failed += 1;
  console.log(R(`\n自测自己出错：${e && e.stack ? e.stack : e}`));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${failed ? R(`未通过 ${failed} 项`) : G('全部通过')}，通过 ${passed} 项`);
process.exit(failed ? 1 : 0);
