/**
 * 投标页面标签与提示条小字的对比度（本地票 136i）：标签 `.b-tag` 四个色调的文字色沿用一组浅色
 * （灰约 2.8:1、橙约 2.0:1、绿约 2.1:1、红约 2.6:1，要求 4.5:1）——详情页回执卡的「未签署」
 * 「重验签未通过（存档与签名不符）」这种整句标签读不清；提交页「检测到本地草稿」提示条里的小字
 * 显式用了弱化的辅助文字色，绿色底上只有 3.66:1。
 *
 * 改法：标签的文字统一用常规文字色（底色、边框仍按色调区分）；那一句小字去掉弱化色、继承提示条的常规文字色。
 * 页面带路由和接口，跑不了行为测试——用「读源码」守着：
 *  - 样式表：门户所有样式表、所有层（条件块里也算）里，给标签本身设文字颜色的只有基础类那一条，值是常规文字色；
 *    四个色调的变体在顶层各有规则，底色和边框还在；
 *  - 页面：标签的类名直接写在标签的 className 上，每一种结果（三元里每一支）都带着某个色调的变体类；
 *    全门户写到标签的源码文件都在清单里；
 *  - 提交页：草稿恢复提示条里面没有任何元素带自己的文字颜色，也不写内联样式。
 *
 * 样式表先经共用的去注释，再按花括号配对切块（字符串里的不算），按规则看：只认管标签本身的那些规则（选择器最后一段
 * 写着标签的类名），里面设的文字颜色（同名属性后者覆盖，设了 -webkit-text-fill-color 的以它为准）。共用的去注释是按
 * TypeScript 的规矩写的、不认字符串，有两三种写法放到样式表里会把规则吃掉——所以先看一眼原文，有这种写法的报「读不了」。
 * 页面的类名从 TypeScript 的语法树上取：字符串、模板串、三元都列出所有结果，经过变量、函数调用的认不出。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { stripComments } from '../../lib/__tests__/helpers/strip-comments';

const SRC = new URL('../../', import.meta.url);
/** 门户里用到标签的源码文件（相对 src）；新增用标签的文件时在这里加一行 */
const TAG_FILES = [
  'app/(main)/bids/[id]/clarifications/page.tsx',
  'app/(main)/bids/[id]/page.tsx',
  'app/(main)/bids/[id]/submit/page.tsx',
  'app/(main)/my-bids/page.tsx',
  'components/tender-clarification-card.tsx',
];
const SUBMIT = 'app/(main)/bids/[id]/submit/page.tsx';
const TAG_TONES = ['info', 'warning', 'success', 'danger'] as const;

/** 文本里写到标签的类名（基础类 b-tag，或变体 b-tag--…）：按记号认，b-tags、xb-tag 不算 */
const mentionsTagClass = (text: string): boolean => /(?:^|[^\w-])b-tag(?!\w)/.test(text);

/** 门户 src 下的源码文件（不含测试）：[相对 src 的路径, 文件地址]，按路径排序 */
function sourceFiles(extensions: string[]): Array<[string, URL]> {
  const out: Array<[string, URL]> = [];
  const walk = (dir: URL, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '__tests__' || /\.(test|spec)\.tsx?$/.test(entry.name)) continue;
      const next = `${rel}/${entry.name}`;
      const url = new URL(entry.isDirectory() ? `${entry.name}/` : entry.name, dir);
      if (entry.isDirectory()) walk(url, next);
      else if (extensions.some((ext) => entry.name.endsWith(ext))) out.push([next.slice(1), url]);
    }
  };
  walk(SRC, '');
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

// ───────────── 样式表 ─────────────

/** 样式表原文里共用的去注释会认错的地方（这份用例读不了，遇见就报出来）：
 *  - 字符串里的「斜杠星号」，前面不是字母、数字、星号——会被当成注释的开头，一直吃到下一个注释结尾；
 *  - 左花括号紧挨着一段注释的开头、这段注释（或后面某段注释）的结尾又紧挨着右花括号，中间还有别的块——
 *    整块会被当成 JSX 注释去掉 */
function unreadableInRaw(raw: string): string[] {
  const out: string[] = [];
  // 这一位是不是「会被当成注释开头」的斜杠星号（与共用的去注释同一条判法）
  const commentStart = (i: number): boolean => raw[i] === '/' && raw[i + 1] === '*' && !/[A-Za-z0-9*]/.test(raw[i - 1] ?? '');
  let quote = '';
  let literal = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (!quote && ch === '{' && commentStart(i + 1)) {
      // 从这里到下一个「注释结尾紧挨着右花括号」为止会被整段去掉：中间还有别的块就报出来
      const close = raw.indexOf('*/}', i + 3);
      const span = raw.slice(i, close < 0 ? i : close + 3);
      if (close >= 0 && span.includes('{', 1)) out.push(span.slice(0, 40));
    }
    if (!quote && commentStart(i)) {
      // 真注释：跳到注释结尾（注释里的引号不是字符串的开头）
      const end = raw.indexOf('*/', i + 2);
      i = end < 0 ? raw.length : end + 1;
      continue;
    }
    if (quote) {
      if (ch === '\\' && i + 1 < raw.length) { literal += raw.slice(i, i + 2); i += 1; continue; }
      if (ch === quote) { quote = ''; literal = ''; }
      else if (commentStart(i)) out.push(literal + raw.slice(i, i + 2));
      else literal += ch;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
  }
  return out;
}

type Block = { head: string; body: string; depth: number; children: number };

/** 样式表按花括号配对切块：每一块是它前面那一段（选择器，或 @ 开头的语句）、块里直接写的声明、外面套了几层、
 *  里面又套了几块。字符串里的花括号不算；花括号配不上对直接报错 */
function cssBlocks(file: string, text: string): Block[] {
  const out: Block[] = [];
  const heads: string[] = [];
  const bodies: string[] = [];
  const children: number[] = [];
  let head = '';
  let quote = '';
  const put = (piece: string) => {
    head += piece;
    if (bodies.length) bodies[bodies.length - 1] += piece;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && i + 1 < text.length) { put(text.slice(i, i + 2)); i += 1; continue; }
      if (ch === quote) quote = '';
      put(ch);
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; put(ch); continue; }
    if (ch === '{') {
      heads.push(head.trim());
      bodies.push('');
      children.push(0);
      if (children.length > 1) children[children.length - 2] += 1;
      head = '';
      continue;
    }
    if (ch === '}') {
      const closing = heads.pop();
      assert.ok(closing !== undefined, `${file}：多一个右花括号`);
      out.push({ head: closing, body: bodies.pop() ?? '', depth: heads.length, children: children.pop() ?? 0 });
      head = '';
      continue;
    }
    if (ch === ';' && heads.length === 0) { head = ''; continue; } // 顶层的 @import …; 这类语句
    put(ch);
  }
  assert.equal(heads.length, 0, `${file}：花括号配不上对，少 ${heads.length} 个右花括号`);
  return out;
}

/** 规则体里的声明：属性名（小写）→ 值。按分号切（字符串、括号里的分号不算），同名属性后者覆盖 */
function declarations(body: string): Map<string, string> {
  const out = new Map<string, string>();
  const pieces: string[] = [];
  let piece = '';
  let quote = '';
  let parens = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      piece += ch;
      if (ch === '\\' && i + 1 < body.length) { piece += body[i + 1]; i += 1; }
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; piece += ch; continue; }
    if (ch === '(') parens += 1;
    if (ch === ')') parens = Math.max(0, parens - 1);
    if (ch === ';' && parens === 0) { pieces.push(piece); piece = ''; continue; }
    piece += ch;
  }
  pieces.push(piece);
  for (const p of pieces) {
    const m = p.trim().match(/^([-\w]+)\s*:\s*([\s\S]*)$/);
    if (m) out.set(m[1].toLowerCase(), m[2].trim());
  }
  return out;
}

/** 按分隔符切几段，括号（圆括号、方括号）里面的不算 */
function splitTopLevel(text: string, isSeparator: (ch: string) => boolean): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    if (depth === 0 && isSeparator(ch)) { parts.push(current); current = ''; continue; }
    current += ch;
  }
  parts.push(current);
  return parts;
}
const byComma = (text: string): string[] => splitTopLevel(text, (ch) => ch === ',').map((part) => part.trim());
/** 选择器的最后一段——管的是哪个元素本身：按组合符（空格 > + ~）切，取最后一段 */
const subjectOf = (selector: string): string => splitTopLevel(selector, (ch) => /[\s>+~]/.test(ch)).map((part) => part.trim()).filter(Boolean).pop() ?? '';

/** 类名记号：标签的基础类或某个变体（.b-tag、.b-tag--danger） */
const TAG_CLASS = /\.b-tag(?:--[\w-]+)?(?![\w-])/;
/** 这条规则管的是不是标签本身：选择器（逗号分开的每一段）最后一段里写着标签的类名 */
const targetsTag = (head: string): boolean => byComma(head).some((part) => TAG_CLASS.test(subjectOf(part)));

/** 门户所有样式表里，给标签本身设文字颜色的声明：[文件, 选择器, 生效的值]。条件块里的也算 */
function tagTextColors(): Array<[string, string, string]> {
  const out: Array<[string, string, string]> = [];
  for (const [file, url] of sourceFiles(['.css'])) {
    const raw = readFileSync(url, 'utf8');
    assert.deepEqual(unreadableInRaw(raw), [], `${file}：有共用的去注释会认错的写法，这份用例读不了`);
    for (const block of cssBlocks(file, stripComments(raw))) {
      if (block.head.startsWith('@') || !targetsTag(block.head)) continue;
      // 设了 -webkit-text-fill-color 的话文字用它（它盖过 color）
      const props = declarations(block.body);
      const value = props.get('-webkit-text-fill-color') ?? props.get('color');
      if (value === undefined && block.children === 0) continue; // 不设文字颜色、里面也没套规则：与这里无关
      assert.ok(!block.head.includes('/*') && !block.head.includes('*/'), `${file}：选择器里还留着注释的记号（${block.head}），这份用例读不了`);
      assert.equal(block.children, 0, `${file}：标签的规则里又套了规则（${block.head}），这份用例读不了`);
      if (value !== undefined) out.push([file, block.head, value]);
    }
  }
  return out;
}

test('样式：给标签设文字颜色的只有基础类那一条，用常规文字色（哪个样式表、哪一层都算）', () => {
  assert.deepEqual(
    tagTextColors(),
    [['styles/pages/bids.css', '.b-tag', 'var(--foreground)']],
    '只有 bids.css 里基础类那一条，值是常规文字色',
  );
});

test('样式：四个色调的变体在顶层各有规则，底色和边框照旧按色调区分', () => {
  const top = sourceFiles(['.css']).flatMap(([file, url]) => cssBlocks(file, stripComments(readFileSync(url, 'utf8'))).filter((b) => b.depth === 0));
  for (const tone of TAG_TONES) {
    // 同选择器的几条规则按先后合并，同名属性写在后面的生效
    const props = new Map(top.filter((b) => byComma(b.head).includes(`.b-tag--${tone}`)).flatMap((b) => [...declarations(b.body)]));
    assert.ok(props.size > 0, `${tone} 的变体规则还在（顶层）`);
    assert.match(props.get('background') ?? '', /\S/, `${tone} 的底色还在——色调靠底色区分`);
    assert.match(props.get('border-color') ?? '', /\S/, `${tone} 的边框色还在`);
  }
});

// ───────────── 页面 ─────────────

const trees = new Map<string, ts.SourceFile>();
/** 源码文件的语法树（同一份只解析一次） */
function tree(file: string): ts.SourceFile {
  let sf = trees.get(file);
  if (!sf) {
    sf = ts.createSourceFile(file, readFileSync(new URL(file, SRC), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    trees.set(file, sf);
  }
  return sf;
}
const lineOf = (sf: ts.SourceFile, node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
/** 字符串字面量、不带表达式的模板串、模板串的各段字面 */
const isLiteralText = (node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateHead | ts.TemplateMiddle | ts.TemplateTail =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);

/** className 的取值：字符串、模板串、三元——列出所有可能的结果。经过变量、函数调用、拼接的认不出，结果是 null */
function classLists(expr: ts.Expression | undefined, used: Set<ts.Node>): Array<string | null> {
  if (!expr) return [null];
  if (ts.isParenthesizedExpression(expr)) return classLists(expr.expression, used);
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    used.add(expr);
    return [expr.text];
  }
  if (ts.isConditionalExpression(expr)) return [...classLists(expr.whenTrue, used), ...classLists(expr.whenFalse, used)];
  if (ts.isTemplateExpression(expr)) {
    used.add(expr.head);
    let out: Array<string | null> = [expr.head.text];
    for (const span of expr.templateSpans) {
      used.add(span.literal);
      const options = classLists(span.expression, used);
      out = out.flatMap((prefix) => options.map((part) => (prefix === null || part === null ? null : prefix + part)));
    }
    return out;
  }
  return [null];
}

/** 一个 JSX 标签上的 className：每一种结果；没写 className 的按空算 */
function classNamesOf(sf: ts.SourceFile, node: ts.JsxOpeningElement | ts.JsxSelfClosingElement, used: Set<ts.Node>): Array<string | null> {
  const attr = node.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === 'className');
  const init = attr?.initializer;
  if (!init) return [''];
  if (ts.isStringLiteral(init)) return classLists(init, used);
  return ts.isJsxExpression(init) ? classLists(init.expression, used) : [null];
}

/** 一个文件里所有写到标签的 className：在第几行、类名的每一种结果 */
function tagClassNames(file: string): { found: Array<{ line: number; outcomes: Array<string | null> }>; used: Set<ts.Node> } {
  const sf = tree(file);
  const used = new Set<ts.Node>();
  const found: Array<{ line: number; outcomes: Array<string | null> }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const outcomes = classNamesOf(sf, node, used);
      if (outcomes.some((o) => o !== null && mentionsTagClass(o)) || mentionsTagClass(node.getText(sf))) found.push({ line: lineOf(sf, node), outcomes });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { found, used };
}

test('页面：标签都带着色调的变体类（三元里每一种结果都要带）', () => {
  for (const file of TAG_FILES) {
    const { found } = tagClassNames(file);
    assert.ok(found.length > 0, `${file} 里有标签`);
    for (const { line, outcomes } of found) {
      for (const outcome of outcomes) {
        assert.ok(outcome !== null, `${file} 第 ${line} 行：标签的类名认不出（只认字符串、模板串和三元）——把类名直接写在标签上，或者先改这份用例`);
        const classes = outcome.split(/\s+/).filter(Boolean);
        if (classes.includes('b-tag')) {
          assert.ok(classes.some((c) => /^b-tag--[\w-]+$/.test(c)), `${file} 第 ${line} 行：标签没带色调的变体类（${outcome}）`);
        }
      }
    }
  }
});

test('页面：标签的类名直接写在标签的 className 上（不经过变量、常量、函数）', () => {
  for (const file of TAG_FILES) {
    const sf = tree(file);
    const { used } = tagClassNames(file);
    const elsewhere: number[] = [];
    const visit = (node: ts.Node) => {
      if (isLiteralText(node) && mentionsTagClass(node.text) && !used.has(node)) elsewhere.push(lineOf(sf, node));
      ts.forEachChild(node, visit);
    };
    visit(sf);
    assert.deepEqual(elsewhere, [], `${file}：有标签的类名不是直接写在标签的 className 上`);
  }
});

test('清单没有漏：全门户写到标签的源码文件都在上面那份清单里', () => {
  const files = sourceFiles(['.ts', '.tsx'])
    .filter(([, url]) => {
      const raw = readFileSync(url, 'utf8');
      return raw.includes('b-tag') && mentionsTagClass(stripComments(raw));
    })
    .map(([file]) => file);
  assert.deepEqual(files, TAG_FILES);
});

// ───────────── 提交页：草稿恢复提示条 ─────────────

/** 类名里设文字颜色的工具类：text- 后面跟的不是字号、对齐这些。带条件前缀的（sm:、hover:）也算；
 *  方括号里写死的字号（text-[11px]）不算，别的方括号写法都当是颜色 */
function textColorClasses(outcome: string): string[] {
  const notColor = /^(?:xs|sm|base|lg|xl|\d?xl|left|center|right|justify|start|end|nowrap|wrap|balance|pretty|ellipsis|clip)$/;
  const size = /^\[(?:(?:length|size):)?[\d.]+[a-z%]*\]$/;
  /** 去掉条件前缀（sm:、hover:、[&:hover]:）以后的那一段：方括号外面的冒号前面都是前缀 */
  const utilityOf = (token: string): string => {
    for (;;) {
      let depth = 0;
      const colon = [...token].findIndex((ch) => {
        if (ch === '[') depth += 1;
        else if (ch === ']') depth = Math.max(0, depth - 1);
        return ch === ':' && depth === 0;
      });
      if (colon < 0) return token;
      token = token.slice(colon + 1);
    }
  };
  return outcome
    .split(/\s+/)
    .filter(Boolean)
    .filter((token) => {
      const utility = utilityOf(token);
      const rest = utility.slice(5);
      return utility.startsWith('text-') && !notColor.test(rest) && !size.test(rest);
    });
}

test('提交页：草稿恢复提示条里的文字不带自己的颜色，继承提示条的常规文字色', () => {
  const sf = tree(SUBMIT);
  let alert: ts.JsxElement | ts.JsxSelfClosingElement | undefined;
  const titleOf = (node: ts.JsxOpeningElement | ts.JsxSelfClosingElement) =>
    node.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === 'title');
  const find = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && titleOf(node)?.getText(sf).includes('检测到本地草稿')) {
      alert = ts.isJsxOpeningElement(node) ? (ts.isJsxElement(node.parent) ? node.parent : undefined) : node;
    }
    ts.forEachChild(node, find);
  };
  find(sf);
  assert.ok(alert, '找到草稿恢复提示条（title 里写着「检测到本地草稿」的那个组件）');

  const lines: number[] = [];
  const unknown: number[] = [];
  const colored: string[] = [];
  const inlineStyled: number[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const line = lineOf(sf, node);
      lines.push(line);
      for (const outcome of classNamesOf(sf, node, new Set())) {
        if (outcome === null) unknown.push(line);
        else {
          const colors = textColorClasses(outcome);
          if (colors.length) colored.push(`第 ${line} 行 ${colors.join(' ')}`);
        }
      }
      if (node.attributes.properties.some((p) => ts.isJsxAttribute(p) && p.name.getText(sf) === 'style')) inlineStyled.push(line);
    }
    ts.forEachChild(node, visit);
  };
  visit(alert);
  assert.ok(lines.length >= 2, '提示条里还有内容——这份用例守的辅助小字没了的话，确认后改用例');
  assert.deepEqual(unknown, [], '提示条里的类名认不出（只认字符串、模板串和三元）');
  assert.deepEqual(colored, [], '提示条里的文字不带自己的文字颜色');
  assert.deepEqual(inlineStyled, [], '提示条里不写内联样式');
});
