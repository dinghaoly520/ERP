// 「各份相同」的核对（只读）：
//  1. 五份共用文件逐字相同；函数体与供应商门户那份逐字相同
//  2. 五份 strip-comments.test.ts 从「门户差异到此为止」那一行起逐字相同
//  3. 五份叫法用例：头注释、引入、SRC、两份登记表以外逐字相同
//  4. 五个门户的用例文件里，块注释开头结尾都认得的正则只剩共用文件里那两处
// 用法：node /tmp/136sc/sameness.mjs
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const W = '/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp/apps';
const PORTALS = {
  'public-portal': 'lib',
  web: 'lib',
  'expert-portal': 'lib/__tests__',
  'bid-portal': 'lib/__tests__',
  'mobile-portal': 'lib/__tests__',
};
const read = (rel) => readFileSync(join(W, rel), 'utf8');
let bad = 0;
const check = (label, ok) => { console.log(`  ${ok ? '✓' : '✗'} ${label}`); if (!ok) bad += 1; };

console.log('== 1. 共用文件');
const helpers = Object.keys(PORTALS).map((p) => read(`${p}/src/lib/__tests__/helpers/strip-comments.ts`));
const supplier = read('supplier-portal-next/src/lib/__tests__/helpers/strip-comments.ts');
check('五份共用文件逐字相同', helpers.every((h) => h === helpers[0]));
const body = (t) => t.slice(t.indexOf('export function stripComments'));
check('函数体（自 export 起）与供应商门户那份逐字相同', helpers.every((h) => body(h) === body(supplier)));

console.log('== 2. strip-comments.test.ts');
const MARK = '// —— 门户差异到此为止 ——\n';
const tests = Object.keys(PORTALS).map((p) => read(`${p}/src/${PORTALS[p]}/strip-comments.test.ts`));
check('每份里「门户差异到此为止」恰好一处', tests.every((t) => t.split(MARK).length === 2));
const tails = tests.map((t) => t.split(MARK)[1]);
check('五份从「门户差异到此为止」起逐字相同', tails.every((t) => t === tails[0]));
const HEAD_MARK = "import assert from 'node:assert/strict';\n";
const middles = tests.map((t) => t.slice(t.indexOf(HEAD_MARK), t.indexOf(MARK)).split('\n').filter((l) => !l.startsWith('// @ts-expect-error') && !l.startsWith("import { stripComments }") && !l.startsWith('const SRC = ') && !l.startsWith("  '") && !l.startsWith('const KNOWN')).join('\n'));
check('差异段去掉「引入那一行、SRC、KNOWN 的条目」后逐字相同', middles.every((t) => t === middles[0]));

console.log('== 3. 叫法用例 refresh-button-wording.test.ts');
const wordings = Object.keys(PORTALS).map((p) => read(`${p}/src/${PORTALS[p]}/refresh-button-wording.test.ts`));
function wordingBody(t) {
  // 正文 = 第一条用例起到结尾；抹掉两份登记表（多行的写到收尾的「  ];」，单行的空数组是「= [];」）
  const first = t.indexOf("test('取源码文件");
  if (first < 0) throw new Error('找不到第一条用例');
  return t.slice(first)
    .replace(/^  const (expected|registered): Array<[^\n]*= \[\n[\s\S]*?^  \];\n/gm, '<登记表>\n')
    .replace(/^  const (expected|registered): Array<[^\n]*= \[\];\n/gm, '<登记表>\n');
}
const wb = wordings.map(wordingBody);
check('正文（第一条用例起、两份登记表以外）五份逐字相同', wb.every((t) => t === wb[0]));
check('正文里两份登记表都抹到了（各恰好一处）', wb.every((t) => t.split('<登记表>\n').length === 3));
const WANT_IMPORT = {
  'public-portal': "'./__tests__/helpers/strip-comments.ts'",
  web: "'./__tests__/helpers/strip-comments'",
  'expert-portal': "'./helpers/strip-comments.ts'",
  'bid-portal': "'./helpers/strip-comments.ts'",
  'mobile-portal': "'./helpers/strip-comments.ts'",
};
let importOk = true;
Object.keys(PORTALS).forEach((p, i) => {
  const ls = wordings[i].split('\n');
  const at = ls.flatMap((l, n) => (l.startsWith('import { stripComments }') ? [n] : []));
  const expectDirective = p !== 'web' && p !== 'expert-portal';
  const ok = at.length === 1
    && ls[at[0]] === `import { stripComments } from ${WANT_IMPORT[p]};`
    && ls[at[0] - 1].startsWith('// @ts-expect-error') === expectDirective
    && ls[at[0] - (expectDirective ? 2 : 1)] === "import { fileURLToPath } from 'node:url';";
  if (!ok) importOk = false;
});
check('引入那一行各一份、紧跟在 node:url 那行之后；带 .ts 而配置不许的三个门户上面压一行编译指令', importOk);
check('叫法用例里不再有去注释的定义', wordings.every((t) => !/^(const stripComments|function stripComments)/m.test(t)));

console.log('== 4. 门户里还带不带内嵌的去注释');
const req = createRequire(join(W, '..', 'package.json'));
const ts = req('typescript');
const OPENER = /\\?\/\\{0,2}\*/;
const CLOSER = /\\{1,2}\*\\?\//;
function commentRegexCount(sourceText, fileName) {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const isCommentRegex = (pattern) => OPENER.test(pattern) && CLOSER.test(pattern);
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
}
function walk(dir, root, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, root, out);
    else if (/\.([jt]sx?|mjs)$/.test(e.name)) out.push(full);
  }
  return out;
}
for (const p of [...Object.keys(PORTALS), 'supplier-portal-next']) {
  const src = join(W, p, 'src');
  const hits = walk(src, src).map((f) => [f.slice(src.length + 1), commentRegexCount(readFileSync(f, 'utf8'), f)]).filter(([, n]) => n > 0);
  const onlyHelper = hits.length === 1 && hits[0][0] === 'lib/__tests__/helpers/strip-comments.ts' && hits[0][1] === 2;
  check(`${p}：${hits.map(([f, n]) => `${f}×${n}`).join('、') || '（无）'}${onlyHelper ? '——只剩共用文件那两处' : ''}`, onlyHelper);
}
console.log(bad ? `✗ 有 ${bad} 项不成立` : '✓ 全部成立');
process.exit(bad ? 1 : 0);
