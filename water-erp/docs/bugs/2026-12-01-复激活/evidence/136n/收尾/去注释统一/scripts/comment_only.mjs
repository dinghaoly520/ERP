// 核对「只改了注释」：把每个改动文件在 HEAD 与工作区两版都用语法树打印出来（不带注释），逐字比。只读。
// 用法：node /tmp/136sc/comment_only.mjs <工作区根> [HEAD]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const WT = process.argv[2];
const REV = process.argv[3] || 'HEAD';
const ts = createRequire(join(WT, 'water-erp/package.json'))('typescript');
const files = execFileSync('git', ['-C', WT, '-c', 'core.quotepath=false', 'diff', '--name-only', REV], { encoding: 'utf8' }).split('\n').filter(Boolean);
const print = (name, text) => {
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  if (sf.parseDiagnostics && sf.parseDiagnostics.length) throw new Error(`${name}：解析报错 ${sf.parseDiagnostics.length} 处`);
  return ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }).printFile(sf);
};
let bad = 0;
for (const f of files) {
  const head = execFileSync('git', ['-C', WT, 'show', `${REV}:${f}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const work = readFileSync(join(WT, f), 'utf8');
  const same = print(f, head) === print(f, work);
  if (!same) bad += 1;
  console.log(`  ${same ? '✓' : '✗'} ${f}：不带注释的语法树打印${same ? '逐字相同' : '不同'}（${head.length} → ${work.length} 字符）`);
}
console.log(`共 ${files.length} 个改动文件；去掉注释以后不同的 ${bad} 个`);
process.exit(bad ? 1 : 0);
