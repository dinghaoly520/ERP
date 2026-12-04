// 只读核对：评审建议的 />\s*[^<]*重试/ 在现有源码上会不会误伤提示文字
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const SRC = process.argv[2];
const stripComments = (src) => src
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, (m) => m.replace(/[^\n]/g, ''))
  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''))
  .replace(/^[ \t]*\/\/.*$/gm, '');
function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '__tests__' || e.name === 'node_modules' || e.name === '.next') continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push([full.slice(SRC.length + 1), stripComments(readFileSync(full, 'utf8'))]);
  }
  return out;
}
const rules = {
  '评审建议 / >\\s*[^<]*重试/': /([a-zA-Z>])\s*>\s*[^<]*重试/g,
  '以「重试」开头的文字节点 / >\\s*重试/': />\s*重试/g,
  '可访问名字 aria-label|title 的值里带「重试」': /\b(?:aria-label|title)=(?:"[^"]*重试|'[^']*重试|`[^`]*重试|\{[^\n]*重试)/g,
};
for (const [label, re] of Object.entries(rules)) {
  let n = 0; const files = new Set();
  for (const [file, src] of walk(SRC)) {
    const m = src.match(re);
    if (m) { n += m.length; files.add(file); }
  }
  console.log(`${label}：命中 ${n} 处，分布在 ${files.size} 个文件`);
  if (label.startsWith('评审建议')) for (const f of files) console.log('   ', f);
}
