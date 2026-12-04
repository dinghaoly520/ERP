/**
 * 接口（apps/api）里读源码的测试共用的「去注释」——全接口测试只此一份
 * （src/common/strip-comments.spec.ts 守着：别的测试文件不再自己写一份）。
 *
 * 与六个门户各自维护的正则版去注释不同：门户要同时去 .tsx 与 .css（样式表不是 TypeScript），
 * 且故意不去行尾 // 注释；接口这边只扫 .ts，且需要剥掉行尾 // 注释同时保住字符串里的网址
 * （https://...）和正则字面量（/^[\s"']+/g、/Edg\// 等）。
 *
 * 做法：用 TypeScript 自己的解析器把源码分成叶子 token，每个叶子 token 之前的 trivia 段
 * （[node.pos, node.getStart(sf, false)]）里只含空白与注释，再用词法扫描器按精确区间剥掉
 * SingleLineCommentTrivia 与 MultiLineCommentTrivia；字符串、模板正文与正则字面量内的
 * // 与 /* 不会被误伤，模板插值 ${...} 内的注释照常剥掉。
 *
 * 放在 test/helpers/ 而非 src/：避免 nest build 把仅用于测试且依赖 typescript（devDependency）
 * 的文件编进 dist/。
 *
 * 输出有两种：
 * - 默认 keepLines: true 保留多行注释里的换行，行数不变（报出来的行号与原文件对得上）；
 * - keepLines: false 连同注释里的换行一并去掉。
 */
import * as ts from 'typescript';

export function stripComments(
  src: string,
  { keepLines = true }: { keepLines?: boolean } = {},
): string {
  const sf = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, false);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard);
  const ranges: Array<{ pos: number; end: number }> = [];

  const visit = (node: ts.Node) => {
    if (node.kind === ts.SyntaxKind.JSDoc) return;
    const children = node.getChildren(sf);
    if (children.length === 0) {
      if (node.kind === ts.SyntaxKind.SyntaxList) return;
      const start = node.getStart(sf, false);
      if (start > node.pos) {
        scanner.setText(src, node.pos, start - node.pos);
        for (;;) {
          const tok = scanner.scan();
          if (tok === ts.SyntaxKind.EndOfFileToken) break;
          if (
            tok === ts.SyntaxKind.SingleLineCommentTrivia
            || tok === ts.SyntaxKind.MultiLineCommentTrivia
          ) {
            ranges.push({ pos: scanner.getTokenPos(), end: scanner.getTextPos() });
          }
        }
      }
      return;
    }
    for (const child of children) visit(child);
  };
  visit(sf);

  if (ranges.length === 0) return src;
  let out = '';
  let last = 0;
  for (const r of ranges) {
    out += src.slice(last, r.pos);
    if (keepLines) out += src.slice(r.pos, r.end).replace(/[^\n]/g, '');
    last = r.end;
  }
  out += src.slice(last);
  return out;
}
