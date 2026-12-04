import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const W = '/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp';
const req = createRequire(join(W, 'package.json'));
const ts = req('typescript');

const OPENER = /\\?\/\\{0,2}\*/;
const CLOSER = /\\{1,2}\*\\?\//;
function commentRegexCount(sourceText, fileName) {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const isCommentRegex = (pattern) => OPENER.test(pattern) && CLOSER.test(pattern);
  const hits = [];
  const visit = (node) => {
    if (ts.isRegularExpressionLiteral(node)) {
      const raw = node.getText(source);
      if (isCommentRegex(raw.slice(1, raw.lastIndexOf('/')))) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        hits.push(`L${line}: ${raw}`);
      }
    } else if (
      (ts.isCallExpression(node) || ts.isNewExpression(node))
      && ts.isIdentifier(node.expression) && node.expression.text === 'RegExp'
    ) {
      for (const arg of node.arguments ?? []) {
        if (ts.isStringLiteralLike(arg) && isCommentRegex(arg.text)) {
          const line = source.getLineAndCharacterOfPosition(arg.getStart(source)).line + 1;
          hits.push(`L${line}: RegExp(${arg.text})`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

function walkTests(dir, root, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walkTests(full, root, out);
    else if (/\.test\.tsx?$/.test(e.name) || full.includes('/__tests__/')) {
      out.push(full.slice(root.length + 1));
    }
  }
  return out;
}

const portals = ['public-portal', 'web', 'expert-portal', 'bid-portal', 'mobile-portal', 'supplier-portal-next', 'assistant', 'bigscreen'];
for (const p of portals) {
  const appDir = join(W, 'apps', p);
  const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'));
  const tscPath = join(appDir, 'tsconfig.json');
  const tsc = ts.parseConfigFileTextToJson(tscPath, readFileSync(tscPath, 'utf8')).config;
  const srcDir = join(appDir, 'src');
  const files = walkTests(srcDir, srcDir).sort();
  console.log(`\n=== ${p} ===`);
  console.log(`  test script: ${pkg.scripts?.test ?? '(none)'}`);
  console.log(`  tsconfig: moduleResolution=${tsc.compilerOptions?.moduleResolution} allowImportingTsExtensions=${tsc.compilerOptions?.allowImportingTsExtensions} noEmit=${tsc.compilerOptions?.noEmit} exclude=${JSON.stringify(tsc.exclude)}`);
  console.log(`  test/__tests__ files (${files.length}):`);
  for (const f of files) {
    const content = readFileSync(join(srcDir, f), 'utf8');
    const hits = commentRegexCount(content, f);
    const relImports = [...content.matchAll(/from\s+['"](\.[^'"]+)['"]/g)].map(m => m[1]);
    const hitStr = hits.length ? `  [COMMENT-RE x${hits.length}: ${hits.join('; ')}]` : '';
    const impStr = relImports.length ? `  imports=[${relImports.join(', ')}]` : '';
    console.log(`    ${f}${hitStr}${impStr}`);
  }
}
