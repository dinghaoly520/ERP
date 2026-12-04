import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const W = '/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp';

// 1. Check typescript resolution from each portal + check other readFileSync tests
const portals = ['public-portal', 'web', 'expert-portal', 'bid-portal', 'mobile-portal'];

console.log('=== 1. typescript resolution per portal ===');
for (const p of portals) {
  const appDir = join(W, 'apps', p);
  const req = createRequire(join(appDir, 'package.json'));
  try {
    const resolved = req.resolve('typescript');
    console.log(`  ${p}: OK (${resolved.replace(W + '/', '')})`);
  } catch (e) {
    console.log(`  ${p}: FAIL (${e.message})`);
  }
}

// 2. Scan all test files in the 5 portals for readFileSync / comment-stripping mentions
console.log('\n=== 2. Other readFileSync or replace(comment) in test files ===');
function walkTests(dir, root, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walkTests(full, root, out);
    else if (/\.test\.tsx?$/.test(e.name) || full.includes('/__tests__/')) out.push(full);
  }
  return out;
}
for (const p of portals) {
  const srcDir = join(W, 'apps', p, 'src');
  for (const full of walkTests(srcDir, srcDir).sort()) {
    const rel = full.slice(srcDir.length + 1);
    const txt = readFileSync(full, 'utf8');
    if (txt.includes('readFileSync') || /stripComment|去注释|\/\*|\/\//.test(txt) && txt.includes('.replace(')) {
      const hasRead = txt.includes('readFileSync');
      const hasReplaceSlash = /\.replace\([^)]*\\\//.test(txt);
      if (hasRead || hasReplaceSlash) {
        console.log(`  ${p}/${rel}: readFileSync=${hasRead} replaceSlash=${hasReplaceSlash}`);
      }
    }
  }
}

// 3. Equivalence check across all source files of the 5 portals:
//    - helper (supplier's exact body, keepLines: true)
//    - old refresh-button-wording embedded copy
//    - old 3-file embedded copy (home-announce-block / compliance-rules-retry / dashboard-retry)
const helperStrip = (src) => src
  .replace(/^[ \t]*\/\/.*$/gm, '')
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, (m) => m.replace(/[^\n]/g, ''))
  .replace(/(?<![A-Za-z0-9*])\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''));

const oldThreeFileStrip = (raw) => raw
  .replace(/^[ \t]*\/\/[^\n]*/gm, '')
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, (m) => m.replace(/[^\n]/g, ''))
  .replace(/(^|[^A-Za-z0-9_*])\/\*[\s\S]*?\*\//g, (m, pre) => pre + m.slice(pre.length).replace(/[^\n]/g, ''));

function walkSrc(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '__tests__' || e.name === 'node_modules') continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walkSrc(full, out);
    else if (/\.([jt]sx?|mjs|css)$/.test(e.name) && !/\.d\.ts$/.test(e.name) && !/\.test\.[jt]sx?$/.test(e.name)) {
      out.push(full);
    }
  }
  return out;
}

console.log('\n=== 3. Equivalence check ===');
const threeTargets = [
  ['public-portal', 'app/home-client.tsx'],
  ['web', 'app/(main)/admin/compliance-rules/page.tsx'],
  ['mobile-portal', 'app/(main)/dashboard/page.tsx'],
];
for (const [p, rel] of threeTargets) {
  const raw = readFileSync(join(W, 'apps', p, 'src', rel), 'utf8');
  const a = oldThreeFileStrip(raw);
  const b = helperStrip(raw);
  console.log(`  target ${p}/src/${rel}: identical=${a === b} (len=${b.length}, lines=${b.split('\n').length})`);
}

for (const p of portals) {
  const srcDir = join(W, 'apps', p, 'src');
  const files = walkSrc(srcDir);
  let diffThree = 0;
  const diffFiles = [];
  for (const f of files) {
    const raw = readFileSync(f, 'utf8');
    if (oldThreeFileStrip(raw) !== helperStrip(raw)) {
      diffThree += 1;
      diffFiles.push(f.slice(srcDir.length + 1));
    }
  }
  console.log(`  portal ${p}: ${files.length} files scanned; oldThreeFile vs helper diffs=${diffThree}${diffFiles.length ? ' [' + diffFiles.join(', ') + ']' : ''}`);
}
