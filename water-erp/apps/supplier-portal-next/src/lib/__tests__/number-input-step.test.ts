/**
 * 数字输入框的步长（136h，2026-12-04）。
 *
 * `type="number"` 的输入框不写步长时，浏览器按「步长 1」校验：填 88.66 这类小数，原生的校验状态是「无效」，
 * 无障碍树里带着 invalid 标记，读屏软件靠它播报。页面没有 <form>、不触发原生校验，所以不影响投递——
 * 这里守的是「浏览器判无效」的状态不要再出现。
 *
 * 步长取多少跟接口走：取接口接受的最小单位。
 * - 提交页投标报价：万元。保存草稿的接口（apps/api/src/supplier-portal/dto/bid-submission.dto.ts 里
 *   SaveBidDraftDto.bidPrice 的正则，旧轨递交也用它）限「不超过 4 位小数」→ 0.0001（精确到元）。双信封 v3 递交时
 *   报价封在信封里，递交接口不看小数位。写成 0.01 不够：153.8998、1260.0123 这类接口认可的报价仍会被判无效。
 * - 多轮报价页：元，接口限 2 位小数 → 0.01。
 * 接口规则改了小数位，这里的数要跟着改。
 *
 * 查的范围：门户源码里每个原生 `<input>`，加上登记的包装件（`<SpInput …>`——它内部把属性原样转给 <input>，type 由调用方给）
 * 和登记的辅助函数（注册页的 `inp(…)`——那个 <input> 展开的是它的一个参数，调用处当输入框查）。
 * 包装件、辅助函数内部那个 <input> 自己写明的属性也并进来算：展开之前写的排在调用处的属性前面（调用处盖得掉），
 * 展开之后写的排在后面（调用处盖不掉）。不并进来的话，内部写死了 type="number"、调用处没写步长的，就当成文本框放过了。
 *
 * 输入框和属性从 TypeScript 的语法树上取（typescript 是门户的开发依赖），不手写扫描：手写的认不出属性里的正则字面量，
 * 引号配错了对会让标签收早，写在后面的 type 读不到，数字输入框就被悄悄放过（2026-12-04 评审给的样本，实跑确认）。
 *
 * 判不了的不悄悄放过：要么登记，要么报错——
 * - type 是看不出取值的动态值（登记时带依据）；
 * - type 由展开属性决定：没写 type 而带展开属性，或者展开属性排在 type 的后面（JSX 里后面的属性盖掉前面的）；
 * - 步长看不出是多少，或者展开属性排在步长的后面；
 * - 辅助函数内部的 <input> 不止一个展开属性、辅助函数被导出（别的文件里的调用这里查不到）、
 *   登记的包装件内部找不到那个把属性展开转给 <input> 的 <input>；
 * - 源文件语法不对、不经过 JSX 造的 input（createElement / jsx，直接从 react/jsx-runtime 引的 import 也算）。
 *
 * 报价框不出步进按钮、上下键不改值（2026-12-04 用户裁定去掉箭头微调）也在这里守着：类名、按键处理、两处引入都从语法树上读
 * （写在标签里的注释不算属性）；样式表按规则看（cssDeclarations）——只认顶层的规则、同一个属性后面的盖过前面的、注释写在哪儿都是注释。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { stripComments } from "./helpers/strip-comments";
import { ignoreStepKeys } from "../ignore-step-keys";

const SRC = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const SUBMIT_PAGE = "app/(main)/bids/[id]/submit/page.tsx";
const QUOTE_PAGE = "app/(main)/bids/[id]/round-quote/page.tsx";

type Source = { file: string; raw: string; src: string };

/** 源码文件（.ts、.tsx、.js、.jsx、.mjs；不算用例和类型声明）：相对 src 的路径、原文（语法树用它建）、去掉注释以后的（按文本查的东西用它） */
function sourceFiles(dir = SRC, out: Source[] = []): Source[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, out);
    } else if (
      /\.([jt]sx?|mjs)$/.test(entry.name)
      && !/\.d\.[cm]?ts$/.test(entry.name)
      && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)
    ) {
      const raw = readFileSync(full, "utf8");
      out.push(remember({ file: full.slice(SRC.length + 1), raw, src: stripComments(raw) }));
    }
  }
  return out;
}
/** 扫描过的源码，按文件名记着：登记的包装件内部那个 <input> 在登记的文件里，写 <包装件 …> 的页面要用到它 */
const known = new Map<string, Source>();
function remember(source: Source): Source {
  known.set(source.file, source);
  return source;
}
const sample = (file: string, raw: string): Source => remember({ file, raw, src: raw });

/** type 由调用方给的原生 `<input>`。登记三项：文件；调用处怎么写；为什么。
 *  - 包装件写它的标签名：用例把 `<标签名 …>` 当输入框查，属性是内部那个 <input> 写明的加上调用处写的。那个文件里得有一个叫这个名字的函数
 *    （function 标签名(…) {…}，或者 const 标签名 = (…) => …），把属性展开转给 <input> 的那一个 <input> 写在它的函数体里——
 *    包装件改了名、换了写法，登记要跟着改，不然调用处报错。
 *  - 页面里当函数调用的辅助函数留空：用例找到那个「属性整个展开」的 <input> 所在的函数，看它展开的是第几个参数，把本文件里对它的
 *    每次调用当输入框查（那个参数得是对象字面量，不然判不了）。它只能展开这一个参数、不能导出（别的文件里的调用这里查不到）；
 *    本文件里得有对它的函数调用，并且没有把它当组件写在 JSX 里（`<名字 …>` 这样写，调用处那一条路查不到）——是组件的写标签名。
 *  没登记的报错让人来看（放行按「那一处」认，不按文件认——已登记文件里另外冒出没登记的 `<input {...other} />` 当场报错）。
 *  留空的登记另按文件比数目（那个文件里多出一个辅助函数、或者登记的那个不在了），「判不了的输入框都登记了」那条用例会红；
 *  带标签名的登记不比数目——包装件还在不在、内部还展不展开，由 wrapperInner 把关。 */
const TYPE_FROM_CALLER: Array<[file: string, wrapperTag: string, why: string]> = [
  ["components/ui.tsx", "SpInput", "SpInput 的内部实现：把 rest 原样转给 <input>"],
  ["components/registration/registration-wizard.tsx", "", "inp 辅助函数：那个 <input> 展开的是它的一个参数（2026-12-10 注册向导抽成共用组件，转正同用）"],
  ["app/register-temporary/page.tsx", "", "inp 辅助函数：同注册页"],
];
/** 样本那条用例（排在最后、查那几个取属性的函数）自带的登记：样本靠它，不靠真实登记表。不然两条报错会来回打架——「判不了的都登记了」那条按真实登记
 *  叫人改登记、删登记，改完样本这条跟着红（样本里写死了 SpInput、注册页的 inp 这些名字，文件名也和真实的同名）。
 *  样本那条用例一开始跑就把登记表整个换成这一份，跑完还原（登记表清空、缓存清空，见那条用例里的 t.after）；前面几条查的都是真实登记表 */
const sampleEntries: Array<[file: string, wrapperTag: string, why: string]> = [];
/** 查的时候用的登记表：真实的；样本那条用例跑样本的时候是样本自带的 */
const registry = () => (sampleEntries.length ? sampleEntries : TYPE_FROM_CALLER);
/** 登记了标签名的包装件 */
const wrapperTags = (): string[] => registry().map(([, tag]) => tag).filter(Boolean);
/** 留空登记过的文件（TYPE_FROM_CALLER 第二项不写的：注册页的 inp 这类辅助函数所在的文件） */
const blankRegistered = (file: string) => registry().some(([f, tag]) => f === file && !tag);

/** type 写在花括号里、又看不出取值的输入框（`<input type={type}>`）：登记它为什么不会是数字输入框。
 *  登记四项：文件；花括号里的写法；依据——那个文件里这个组件的属性把 type 限定成哪几种的写法（锚在函数定义上），
 *  要一直找得到；说明。
 *  没登记的用例直接报错——判不了不等于不是。依据找不到了、同一种写法多出来一个，「判不了的输入框都登记了」那条用例会红。 */
const DYNAMIC_TYPE_NOT_NUMBER: Array<[file: string, expr: string, proof: RegExp, why: string]> = [
  ["components/ui.tsx", "type", /function SpDateInput\(\{[^}]*\}: [^{]*\{ type\?: "date" \| "datetime-local" \| "time" \| "month"(?!\s*\|)/, "SpDateInput：属性把 type 限定为 date / datetime-local / time / month"],
];

/** 一个属性：没写（位置记 -1——排在任何展开属性的前面）；写成字符串（`type="number"`、`type={'number'}`，text 是去掉引号的值）；
 *  写在花括号里的别的写法（`type={kind}`、`step={0.5}`——text 是花括号里的原文，literals 是它可能的取值，判不了是 null）。
 *  at 是它在属性列表里排第几个——JSX 里后面的属性盖掉前面的。 */
type Attr =
  | { kind: "none"; at: -1 }
  | { kind: "string"; text: string; at: number }
  | { kind: "expr"; text: string; at: number; literals: string[] | null };
type InputTag = { file: string; tag: string; line: number; pos: number; text: string; spreads: number[]; attr: (name: string) => Attr };
const NONE: Attr = { kind: "none", at: -1 };

const trees = new Map<string, ts.SourceFile>();

/** 建语法树。文件语法不对时报错，不猜——猜出来的属性靠不住：解析不了的文件，语法树里少的那一截就没人查了。
 *  同一份源码只解析一次。有没有语法错误问的是 transpileModule（只报语法这一类；带 reportDiagnostics 的转译是 typescript 对外的接口） */
function tree(source: Source): ts.SourceFile {
  const key = `${source.file}\n${source.raw}`;
  const hit = trees.get(key);
  if (hit) return hit;
  const bad = ts.transpileModule(source.raw, {
    fileName: source.file,
    reportDiagnostics: true,
    compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).diagnostics?.[0];
  if (bad) {
    const row = bad.file ? bad.file.getLineAndCharacterOfPosition(bad.start ?? 0).line + 1 : 1;
    throw new Error(
      `读不懂 ${source.file}:${row}：语法不对（${ts.flattenDiagnosticMessageText(bad.messageText, " ")}）——这份用例从语法树上取属性，解析不了的文件判不了`,
    );
  }
  const kind = /\.(tsx|jsx)$/.test(source.file) ? ts.ScriptKind.TSX : /\.(js|mjs)$/.test(source.file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(source.file, source.raw, ts.ScriptTarget.Latest, true, kind);
  trees.set(key, sf);
  return sf;
}

const line = (sf: ts.SourceFile, node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

/** 花括号里的 type 能判定的取值：整个是一个字符串字面，或者「条件 ? 取值一 : 取值二」（两头的分支都判得了，条件里是什么不管；
 *  分支还可以再套一层三元；整个包在括号里的也一样）。判不了返回 null——`type={kind}`、`type={type ?? "text"}` 都算判不了：判不了不等于不是 */
function literalsOf(e: ts.Expression): string[] | null {
  if (ts.isStringLiteral(e)) return [e.text];
  if (ts.isParenthesizedExpression(e)) return literalsOf(e.expression);
  if (ts.isConditionalExpression(e)) {
    const yes = literalsOf(e.whenTrue);
    const no = literalsOf(e.whenFalse);
    return yes && no ? [...yes, ...no] : null;
  }
  return null;
}

/** 属性列表（JSX 标签的、或者对象字面量的）里的一项：属性名和它的值。展开属性（JSX 的 `{...rest}`、对象字面量里的 `...rest`）、
 *  属性名判不了的（计算键）返回 null——按展开算 */
function attrOfProperty(p: ts.Node, at: number, sf: ts.SourceFile): [string, Attr] | null {
  if (ts.isJsxAttribute(p)) {
    const init = p.initializer;
    if (!init) return [p.name.getText(sf), { kind: "string", text: "", at }];
    if (ts.isStringLiteral(init)) return [p.name.getText(sf), { kind: "string", text: init.text, at }];
    // type={}（花括号里是空的）没有表达式可读，也当判不了
    if (ts.isJsxExpression(init)) {
      return [p.name.getText(sf), init.expression ? exprAttr(init.expression, at, sf) : { kind: "expr", text: "", at, literals: null }];
    }
    // 属性值直接是个 JSX 元素（label=<图标 /> 这种写法，typescript 5.9 起认）：不是字符串，判不了
    return [p.name.getText(sf), { kind: "expr", text: init.getText(sf), at, literals: null }];
  }
  if (ts.isPropertyAssignment(p)) {
    const name = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name) ? p.name.text : null;
    if (!name) return null;
    const init = p.initializer;
    return [name, ts.isStringLiteral(init) ? { kind: "string", text: init.text, at } : exprAttr(init, at, sf)];
  }
  if (ts.isShorthandPropertyAssignment(p)) return [p.name.text, { kind: "expr", text: p.name.text, at, literals: null }];
  if (ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) {
    return [p.name.getText(sf), { kind: "string", text: "", at }];
  }
  return null;
}
function exprAttr(e: ts.Expression, at: number, sf: ts.SourceFile): Attr {
  return ts.isStringLiteral(e) ? { kind: "string", text: e.text, at } : { kind: "expr", text: e.getText(sf), at, literals: literalsOf(e) };
}

/** 一组属性和它们所在的语法树（包装件的属性来自两个文件：内部那个 <input> 的、调用处的） */
type Group = { props: readonly ts.Node[]; sf: ts.SourceFile };

function makeTag(file: string, tag: string, atLine: number, pos: number, text: string, groups: readonly Group[]): InputTag {
  const attrs = new Map<string, Attr>();
  const spreads: number[] = [];
  groups
    .flatMap(({ props, sf }) => props.map((p) => ({ p, sf })))
    .forEach(({ p, sf }, at) => {
      const got = attrOfProperty(p, at, sf);
      if (got) attrs.set(got[0], got[1]); // 同名属性后面的盖掉前面的，留后面的
      else spreads.push(at);
    });
  return { file, tag, line: atLine, pos, text, spreads, attr: (name) => attrs.get(name) ?? NONE };
}

/** 把属性展开转给 <input> 的那个原生 <input>——包装件、辅助函数的内部实现：所在的函数叫什么（function 名字(…) 的名字，或者
 *  const 名字 = (…) => … 的那个名字；取不到的是空串）、展开的是哪几个表达式、展开属性之前写了哪些属性（before）、之后写了哪些（after）。
 *  JSX 里 `{...{ 对象字面量 }}` 的属性看得见，拆开算属性，不算展开 */
type Inner = { name: string; line: number; pos: number; before: ts.Node[]; after: ts.Node[]; spreads: string[]; paramAt: number };
const inners = new Map<string, Inner[]>();

function spreadInputs(source: Source): Inner[] {
  const key = `${source.file}\n${source.raw}`;
  const hit = inners.get(key);
  if (hit) return hit;
  const sf = tree(source);
  const out: Inner[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(sf) === "input") {
      const before: ts.Node[] = [];
      const after: ts.Node[] = [];
      const spreads: string[] = [];
      let seenSpread = false;
      for (const p of node.attributes.properties) {
        if (ts.isJsxSpreadAttribute(p)) {
          if (ts.isObjectLiteralExpression(p.expression)) (seenSpread ? after : before).push(...p.expression.properties);
          else {
            seenSpread = true;
            spreads.push(p.expression.getText(sf));
          }
        } else (seenSpread ? after : before).push(p);
      }
      if (spreads.length) {
        const fn = enclosingFunction(node);
        const name = fn && fn.name ? fn.name.getText(sf) : fn && fn.parent && ts.isVariableDeclaration(fn.parent) ? fn.parent.name.getText(sf) : "";
        out.push({ name, line: line(sf, node), pos: node.getStart(sf), before, after, spreads, paramAt: fn ? fn.parameters.findIndex((p) => p.name.getText(sf) === spreads[0]) : -1 });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  inners.set(key, out);
  return out;
}

/** 这个文件里归「留空的登记」管的那些内部 <input>：留空登记过的文件里，不叫已登记包装件名字的、把属性展开转给 <input> 的 <input>。
 *  三处用的都是这一份——fromHelperCalls 把它们的调用处当输入框查（展开的不是参数、没人调用、被导出的，那里报错）；
 *  numberInputs 对它们放行（按位置）；「判不了的都登记了」那条按文件比数目（只数 type 由调用方给的那几个，见 typeFromCallerInner） */
function blankHelperInners(source: Source): Inner[] {
  if (!blankRegistered(source.file)) return [];
  const wrappers = wrapperTags();
  return spreadInputs(source).filter((inner) => !wrappers.includes(inner.name));
}

/** 这个内部 <input> 的 type 是不是由调用方给：展开属性后面没有写 type——没写 type，或者 type 写在展开属性的前面（会被展开属性盖掉，说了不算）。
 *  展开属性后面自己写了 type 的（`<input {...extra} type="number" step={0.5} />`），type 是它自己的，不用靠登记担保，按文件比数目时不数它；
 *  调用处的属性照样并进来算（fromHelperCalls）——步长没写在展开属性后面的，还得看调用处给没给 */
const typeFromCallerInner = (inner: Inner) =>
  !inner.after.some(
    (p) => (ts.isJsxAttribute(p) ? (ts.isIdentifier(p.name) ? p.name.text : "") : ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : "") === "type",
  );

/** 调用处的属性夹在内部那个 <input> 展开之前写的和展开之后写的中间：调用处的盖得住前面的，盖不住后面的 */
function merged(inner: Inner, sf: ts.SourceFile, callSite?: Group): Group[] {
  const groups: Group[] = [{ props: inner.before, sf }];
  if (callSite) groups.push(callSite);
  groups.push({ props: inner.after, sf });
  return groups;
}

/** 对象字面量里的 `...{ … }`（展开的又是一个对象字面量）：里面的属性看得见，拆开算属性，不算展开属性——
 *  和 JSX 调用处（fromJsx 里的 {...{ … }}）同一个口径，两边别再各写各的。只拆一层：再往里还是展开的，照旧当展开属性 */
function visibleProps(props: readonly ts.Node[]): ts.Node[] {
  return props.flatMap((p) => (ts.isSpreadAssignment(p) && ts.isObjectLiteralExpression(p.expression) ? [...p.expression.properties] : [p]));
}

/** 登记的包装件内部那个 <input>，连同它所在的语法树。找不到、不止一个的报错——找不到的话，内部写死的 type 就没人管 */
function wrapperInner(tag: string): { inner: Inner; sf: ts.SourceFile } {
  const entry = registry().find(([, t]) => t === tag);
  const source = entry ? known.get(entry[0]) : undefined;
  const found = source ? spreadInputs(source).filter((inner) => inner.name === tag) : [];
  if (!entry || !source || found.length !== 1) {
    throw new Error(
      `登记的包装件 ${tag}（${entry?.[0] ?? ""}；${entry?.[2] ?? ""}）内部找不到那个把属性展开转给 <input> 的 <input>（应恰好一个，写在 function ${tag}( … ) 的函数体里）——包装件改了名、换了写法，登记要跟着改`,
    );
  }
  if (found[0].spreads.length > 1) {
    throw new Error(
      `${entry[0]}:${found[0].line}：${tag} 内部的 <input> 不止一个展开属性（${found[0].spreads.map((s) => `{...${s}}`).join("、")}），这里判不了调用处的属性盖不盖得住——只展开一个`,
    );
  }
  return { inner: found[0], sf: tree(source) };
}

/** 文件里导出的名字：export const / function（写在函数体里的也算——那种写法编译不过，解析器不报，这里照认）、
 *  export default 名字、export { a, b as c } */
function exportedNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const isExported = (node: ts.Node) => ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword);
  const visit = (node: ts.Node) => {
    if (isExported(node) && ts.isVariableStatement(node)) for (const d of node.declarationList.declarations) if (ts.isIdentifier(d.name)) names.add(d.name.text);
    if (isExported(node) && ts.isFunctionDeclaration(node) && node.name) names.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) for (const e of st.exportClause.elements) names.add((e.propertyName ?? e.name).text);
    if (ts.isExportAssignment(st) && ts.isIdentifier(st.expression)) names.add(st.expression.text);
  }
  return names;
}

/** 改名导入的包装件：`import { SpInput as X } from …` 以后写的是 <X …>。本文件里改名导入的登记过的标签名：写出来的名字 → 原名 */
function wrapperAliases(source: Source): Map<string, string> {
  const out = new Map<string, string>();
  for (const st of tree(source).statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause?.namedBindings || !ts.isNamedImports(st.importClause.namedBindings)) continue;
    for (const e of st.importClause.namedBindings.elements) {
      if (e.propertyName && wrapperTags().includes(e.propertyName.text)) out.set(e.name.text, e.propertyName.text);
    }
  }
  return out;
}

/** 源码里每个 <input …>，连同登记的包装件 <SpInput …>（改名导入的也算）：所在文件、标签名、行、属性、展开属性的位置。
 *  JSX 里 `{...{ type: "number" }}` 这种展开的是一个对象字面量的，里面的属性看得见，直接算属性（辅助函数实参里的对象展开也拆，见 visibleProps，两处同一个口径）。
 *  包装件的属性是内部那个 <input> 写明的加上调用处写的（见 merged）——只看调用处的话，内部写死了 type="number"、调用处没写 type 的，就当成文本框放过了 */
function fromJsx(source: Source): InputTag[] {
  const sf = tree(source);
  const out: InputTag[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const written = node.tagName.getText(sf);
      const tag = wrapperAliases(source).get(written) ?? written;
      if (tag === "input" || wrapperTags().includes(tag)) {
        const props: ts.Node[] = [];
        for (const p of node.attributes.properties) {
          if (ts.isJsxSpreadAttribute(p) && ts.isObjectLiteralExpression(p.expression)) props.push(...p.expression.properties);
          else props.push(p);
        }
        if (tag === "input") out.push(makeTag(source.file, tag, line(sf, node), node.getStart(sf), node.attributes.getText(sf), [{ props, sf }]));
        else {
          const { inner, sf: innerSf } = wrapperInner(tag);
          out.push(makeTag(source.file, tag, line(sf, node), node.getStart(sf), node.attributes.getText(sf), merged(inner, innerSf, { props, sf })));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function enclosingFunction(node: ts.Node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) || ts.isArrowFunction(p) || ts.isFunctionExpression(p) || ts.isMethodDeclaration(p)) return p;
  }
  return undefined;
}

/** 登记留空的那些文件（注册页的 inp 这类辅助函数）：那个「属性整个展开」的 <input> 展开的得是所在函数的一个参数——
 *  本文件里对它的每次调用就当输入框查，那个参数（对象字面量）和内部写明的属性一起是它的属性。
 *  判不了的报错：不止一个展开属性的；展开的不是参数的（调用处没法查）；本文件里一次都没调用它、或者把它当组件写在 JSX 里的
 *  （<名字 …> 这样写，调用处那一条路查不到——该按包装件登记标签名）；导出的（别的文件里的调用这里查不到） */
function fromHelperCalls(source: Source): InputTag[] {
  if (!blankRegistered(source.file)) return [];
  const sf = tree(source);
  const calls: ts.CallExpression[] = [];
  const tagsInJsx = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) calls.push(node);
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) tagsInJsx.add(node.tagName.getText(sf));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  // 按包装件登记了标签名的，到调用处（<标签名 …>）去查，不走这一条
  const helpers = blankHelperInners(source);
  const exported = exportedNames(sf);
  for (const { name, line, spreads, paramAt } of helpers) {
    if (spreads.length > 1) {
      throw new Error(`${source.file}:${line}：<input> 不止一个展开属性（${spreads.map((s) => `{...${s}}`).join("、")}），这里判不了哪个参数管 type——只展开一个参数`);
    }
    if (paramAt < 0 || !name) {
      throw new Error(
        `${source.file}:${line}：<input> 的属性是展开传进来的（{...${spreads[0]}}），但展开的不是所在函数的参数——登记（TYPE_FROM_CALLER 里留空的那种）管不了它，调用处查不到 type。把要传的属性作为函数的参数展开，或者直接写 type 和步长`,
      );
    }
    // 留空的登记只管「当函数调用」的辅助函数：本文件里一次都没调用它、或者把它当组件写在 JSX 里（<名字 …>），
    // 调用处那一条路就查不到——让人按包装件登记标签名
    const asComponent = tagsInJsx.has(name);
    if (asComponent || !calls.some((c) => c.expression.getText(sf) === name)) {
      throw new Error(
        `${source.file}:${line}：${name} 里那个 <input> 的属性是展开传进来的，但本文件里${asComponent ? `把它当组件写在 JSX 里（<${name} …>）` : "没有对它的函数调用"}——留空的登记（TYPE_FROM_CALLER 的第二项不写）只管当函数调用的辅助函数，调用处的参数才是属性。是组件就在 TYPE_FROM_CALLER 里登记它的标签名，用例把 <${name} …> 当输入框查`,
      );
    }
    if (exported.has(name)) {
      throw new Error(
        `${source.file}:${line}：${name} 被导出了，别的文件里对它的调用这里查不到 type——留空的登记只管本文件里的调用；要让别的页面也用，就写成组件、在 TYPE_FROM_CALLER 里登记它的标签名`,
      );
    }
  }
  const out: InputTag[] = [];
  for (const call of calls) {
    for (const inner of helpers) {
      if (call.expression.getText(sf) !== inner.name) continue;
      const arg = call.arguments[inner.paramAt];
      let callSite: Group | undefined; // 没传那个参数：只有内部写明的属性（内部写死了 type="number" 的照样是数字输入框）
      if (arg) {
        if (!ts.isObjectLiteralExpression(arg)) {
          throw new Error(`${source.file}:${line(sf, call)}：${inner.name}(…) 的第 ${inner.paramAt + 1} 个参数不是对象字面量（${arg.getText(sf)}），这里判不了有没有传 type——写成对象字面量`);
        }
        callSite = { props: visibleProps(arg.properties), sf };
      }
      out.push(makeTag(source.file, `${inner.name}(…)`, line(sf, arg ?? call), (arg ?? call).getStart(sf), arg ? arg.getText(sf) : call.getText(sf), merged(inner, sf, callSite)));
    }
  }
  return out;
}

const tags = new Map<string, InputTag[]>();

/** 源码里的输入框：JSX 写的（原生的 <input>、登记的包装件）加上登记的辅助函数的调用处 */
function inputTags(source: Source): InputTag[] {
  // 包装件的属性来自「登记的文件」加「调用处」两处，缓存键要把登记表和登记的包装件文件内容带上，
  // 避免同路径换了内容、或者换了一份登记表（样本那条用例自带一份），读到旧缓存
  const registrySig = registry().map(([f, t]) => `${f}:${t}`).join("\0");
  const wrapperSig = registry().filter(([, t]) => t).map(([f]) => known.get(f)?.raw ?? "").join("\0");
  const key = `${source.file}\n${source.raw}\0${registrySig}\0${wrapperSig}`;
  const hit = tags.get(key);
  if (hit) return hit;
  const out = [...fromJsx(source), ...fromHelperCalls(source)];
  tags.set(key, out);
  return out;
}

/** 这个输入框的 type 由调用方给，这里判不了是不是数字输入框：没写 type、属性里有展开属性；或者有展开属性排在 type 的后面
 *  （JSX 里后面的属性盖掉前面的，前面写的 type 说了不算）。展开属性全都排在 type 前面的不算——type 写在后面，是它说了算。
 *  看不出取值的动态 type 到不了这里：numberInputs 先把它交给另一张登记表（DYNAMIC_TYPE_NOT_NUMBER），登记过的在那儿就走了 */
function typeFromCaller(tag: InputTag): boolean {
  const type = tag.attr("type");
  return tag.spreads.some((at) => at > type.at);
}

const isNumberType = (s: string) => s.toLowerCase() === "number"; // HTML 的 type 不分大小写

/** 步长写得算不算数——按浏览器认不认来定（Chrome 153 实测，离页面的同类输入框）。
 *  没写、undefined、null 都算没写；写了要是「大于 0 的浮点数字面」或 any。别的值——0、负数、不是数的字符串、带空格
 *  （前后带空格、制表、换行）、带加号（+0.5）——浏览器都不认，按默认步长 1 算，等于没写。浏览器认的写法：0.01、.5、
 *  5e-1、0.50、ANY（不分大小写）。写在花括号里、又看不出是多少的（step={STEP}）判不了，报错让人写成字面。 */
function stepOf(tag: InputTag): string {
  const step = tag.attr("step");
  if (step.kind === "none") return "";
  const value = step.text;
  if (value === "undefined" || value === "null") return "";
  if (/^any$/i.test(value)) return "any";
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) {
    const n = Number(value);
    return n > 0 ? String(n) : "";
  }
  if (step.kind === "string") return "";
  throw new Error(`${tag.file}:${tag.line}：<${tag.tag}> 的步长写在花括号里、这里看不出是多少（step={${value}}）：写成字面 step={0.01} 或 step="0.01"，用例才认得`);
}

/** 这个文件里，确实归登记管的那几个原生 `<input>` 的位置（字符偏移，同一行两个也分得开）：
 *  - 带标签名的登记（包装件）：只认那个叫该标签名的函数体里的 `<input>`（由 wrapperInner 找，找不到直接抛错）；
 *  - 留空的登记（辅助函数）：只认 blankHelperInners 的那几个（留空登记过的文件里、名字不是已登记包装件的、把属性展开转给 <input> 的 <input>；
 *    它们够不够格当辅助函数——有没有函数调用、有没有被导出——由 fromHelperCalls 查，不对就报错。numberInputs 先查后放行，所以两处都过不了关才轮得到放行）。
 *  同一文件里另外冒出来一个没登记的 `<input {...other} />` 不在这个集合里，numberInputs 当场报错——不靠「按文件比数目」兜底。 */
function registeredFromCallerPos(source: Source): Set<number> {
  const positions = new Set<number>();
  for (const [file, wrapperTag] of registry()) {
    if (file === source.file && wrapperTag) positions.add(wrapperInner(wrapperTag).inner.pos);
  }
  for (const inner of blankHelperInners(source)) positions.add(inner.pos);
  return positions;
}

/** 门户里全部数字输入框（JSX 写的、登记的辅助函数的调用处），各带它写得算数的步长（没写、写了不算数都是空串）。 */
function numberInputs(sources: Source[]): Array<InputTag & { step: string }> {
  for (const s of sources) remember(s);
  const out: Array<InputTag & { step: string }> = [];
  for (const source of sources) {
    let allowed: Set<number> | undefined;
    for (const tag of inputTags(source)) {
      const type = tag.attr("type");
      if (type.kind === "expr" && !type.literals) {
        const known = DYNAMIC_TYPE_NOT_NUMBER.some(([file, expr]) => file === tag.file && expr === type.text);
        if (!known) {
          throw new Error(`${tag.file}:${tag.line}：<${tag.tag}> 的 type 是动态值（${type.text}），这里判不了是不是数字输入框——是数字的就写明步长，不是的在 DYNAMIC_TYPE_NOT_NUMBER 里登记`);
        }
        // 登记担保的是这一个输入框；排在 type 后面的展开属性也一并算在内（登记的那一处内部就是这样写的）
        continue;
      }
      if (typeFromCaller(tag)) {
        if (tag.tag !== "input") {
          throw new Error(`${tag.file}:${tag.line}：<${tag.tag}> 的属性是展开传进来的，type 可能跟着进来，这里判不了是不是数字输入框——把 type 写出来，写在展开属性的后面`);
        }
        allowed ??= registeredFromCallerPos(source);
        if (!allowed.has(tag.pos)) {
          throw new Error(`${tag.file}:${tag.line}：<input> 的属性是展开传进来的，type 可能跟着进来，这里判不了是不是数字输入框——展开属性排在 type 后面时，前面写的 type 不算；是包装件或辅助函数的内部实现就在 TYPE_FROM_CALLER 里登记；是数字输入框就把 type 写到展开属性的后面、写上步长`);
        }
        continue; // type 由调用方给，到调用处去查（那里也在这一份扫描里）
      }
      const isNumber = type.kind === "string" ? isNumberType(type.text) : type.kind === "expr" ? (type.literals as string[]).some(isNumberType) : false;
      if (!isNumber) continue;
      const step = tag.attr("step");
      if (tag.spreads.some((at) => at > step.at)) {
        throw new Error(`${tag.file}:${tag.line}：<${tag.tag}> 是数字输入框，展开属性排在步长的后面，步长可能被它盖掉、或者由它给——把 step 写到展开属性的后面`);
      }
      out.push({ ...tag, step: stepOf(tag) });
    }
  }
  return out;
}

/** 不经过 JSX 造的 input：createElement("input", …)、jsx("input", …)、React.createElement(tag, …)——标签名是个变量的也算，
 *  不知道造出来的是什么。这份用例从 JSX 里取属性，这种写法看不到。
 *  `document.createElement(…)` 是 DOM 接口：标签是别的元素、或者是变量的不拦（造提示层这类界面元素的小工具），造 input 的拦。
 *  改了名导入的按函数名查不到，所以连 import 一起认：从 react 引 createElement（`import { createElement as h }`）、
 *  从 react/jsx-runtime 引东西（`import { jsx as h } from "react/jsx-runtime"`） */
function nonJsxInputs(all: Source[]): string[] {
  const out: string[] = [];
  for (const source of all) {
    const sf = tree(source);
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const imported = node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings) ? node.importClause.namedBindings.elements : [];
        if (/jsx(-dev)?-runtime$/.test(node.moduleSpecifier.text) || imported.some((e) => (e.propertyName ?? e.name).text === "createElement")) {
          out.push(`${source.file}:${line(sf, node)}`);
        }
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const bare = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
        if (bare === "createElement" || bare === "jsx" || bare === "jsxs") {
          const first = node.arguments[0];
          const isInput = !!first && ts.isStringLiteral(first) && first.text.toLowerCase() === "input";
          const dom = ts.isPropertyAccessExpression(callee) && /(document|DOM)$/i.test(callee.expression.getText(sf));
          if (isInput || (!dom && !isInput && !(first && ts.isStringLiteral(first)))) out.push(`${source.file}:${line(sf, node)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

/** 「type 由调用方给」的原生 <input> 的登记对不对得上——只查留空的登记（辅助函数），按文件比数目：
 *  那个文件里归留空登记管的内部 <input>（blankHelperInners）里 type 由调用方给的，比登记的多，或者登记了却一个都没有
 *  （展开属性后面自己写了 type 的辅助函数不数——它的 type 不是调用方给的，照着报错去「直接写 type 和步长」也消不掉这条）。
 *  带标签名的登记（包装件）不在这里比数目：包装件还在不在、内部还展不展开，由 wrapperInner 把关（找不到就报错）。
 *  比包装件的坏处：包装件改成在展开属性后面写死 type 以后，这里会叫人删登记；登记一删，页面上 <包装件 …> 的调用处就没人查了。
 *  返回每一条问题，没有问题是空数组。登记表取 registry()：真实源码上就是真实登记 */
function registryProblems(all: Source[]): string[] {
  const inside: Record<string, number> = {};
  for (const s of all) inside[s.file] = blankHelperInners(s).filter(typeFromCallerInner).length;
  const registered: Record<string, number> = {};
  for (const [file, wrapperTag] of registry()) if (!wrapperTag) registered[file] = (registered[file] || 0) + 1;
  const notRegistered = Object.keys(inside).filter((f) => inside[f] > (registered[f] || 0));
  const noLonger = Object.keys(registered).filter((f) => registered[f] > (inside[f] || 0));
  return [
    notRegistered.length ? `「属性展开传进来、自己不写 type」的原生 <input> 比登记的多（${notRegistered.join("、")}）——多出来的那一个要么在 TYPE_FROM_CALLER 里登记，要么直接写 type 和步长` : "",
    noLonger.length ? `登记的「type 由调用方给」的 <input>（${noLonger.join("、")}）已经不是这种写法——登记用不上了，删掉` : "",
  ].filter(Boolean);
}

test("提交页投标报价框的步长是 0.0001（万元保留 4 位小数，精确到元，与保存草稿的接口规则一致）", () => {
  const price = numberInputs(sourceFiles().filter((s) => s.file === SUBMIT_PAGE)).filter((t) => /\bbidPrice\b/.test(t.text));
  assert.equal(price.length, 1, "提交页里取 form.bidPrice 的数字输入框应恰好一个——取不到或取到多个，先看是不是换了写法");
  assert.equal(
    price[0].step,
    "0.0001",
    `提交页 ${SUBMIT_PAGE}:${price[0].line} 的投标报价框步长是「${price[0].step || "没写"}」：保存草稿的接口允许 4 位小数（万元，精确到元），步长要是 0.0001——不写步长，带小数的报价会被浏览器判成「无效」；写成 0.01，4 位小数的报价仍会被判无效`,
  );
});

test("多轮报价页报价框的步长是 0.01（元，接口限 2 位小数）", () => {
  const price = numberInputs(sourceFiles().filter((s) => s.file === QUOTE_PAGE)).filter((t) => /\bquotePriceText\b/.test(t.text));
  assert.equal(price.length, 1, "多轮报价页里取 quotePriceText 的数字输入框应恰好一个——取不到或取到多个，先看是不是换了写法");
  assert.equal(price[0].step, "0.01", `多轮报价页 ${QUOTE_PAGE}:${price[0].line} 的报价框步长是「${price[0].step || "没写"}」：接口限 2 位小数（元），步长要是 0.01`);
});

test("扫描不算类型声明文件：本机开发服务生成的 next-env.d.ts 在的时候，扫描照常能跑", () => {
  // 这类文件不入库（.gitignore），流水线上没有；本机起过开发服务就有。原来的排除写法对不上「.d.ts」结尾
  // （要求 .ts 后面还有一段扩展名），纯声明文件进了扫描——转译器对它不出产物，整份用例直接报错
  const scanned = sourceFiles().map((s) => s.file);
  assert.deepEqual(
    scanned.filter((f) => /\.d\.[cm]?ts$/.test(f)),
    [],
    "类型声明文件不进扫描——里面没有输入框；进了扫描，建语法树那一步就会出错",
  );
});

/** 语法树里叫这个名字的标识符有几个：引入、使用、另定义一个同名的都算；字符串里的不算 */
function identifierCount(sf: ts.SourceFile, name: string): number {
  let n = 0;
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node.text === name) n += 1;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}

/** 顶层的运行时 import：从哪个模块引入（moduleSpecifier 的原文）、按名字引了哪些——[引进的名字, 本文件里写出来的名字]（没改名的前后一样）；纯类型引入（import type / 只带内联 type 的具名引入）运行期不在，不算 */
function importsOf(source: Source): Array<{ from: string; names: Array<[string, string]> }> {
  return tree(source).statements.flatMap((st) => {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || st.importClause?.isTypeOnly) return [];
    const bindings = st.importClause?.namedBindings;
    const names = bindings && ts.isNamedImports(bindings) ? bindings.elements.filter((e) => !e.isTypeOnly).map((e): [string, string] => [(e.propertyName ?? e.name).text, e.name.text]) : [];
    // 非副作用导入（写了 importClause）却既无默认导入、又无命名空间导入、过滤掉内联 type 后也没有具名导入：编译期会被整条擦除，运行期不加载该模块
    if (st.importClause && !st.importClause.name && !(bindings && ts.isNamespaceImport(bindings)) && names.length === 0) return [];
    return [{ from: st.moduleSpecifier.text, names }];
  });
}

/** import 里写的路径换成相对 src 的路径：`@/x/y` 是 `x/y`（tsconfig 的 paths），相对路径从所在文件算起；包名原样返回 */
function resolveImport(from: string, file: string): string {
  if (from.startsWith("@/")) return from.slice(2);
  if (from.startsWith("./") || from.startsWith("../")) return posix.normalize(posix.join(posix.dirname(file), from));
  return from;
}

/** 一份样式表里，每个选择器的属性最终算什么值：选择器 → 属性名（小写）→ 值（空白收拢、去掉结尾的 !important）。
 *  只为「报价框不出步进按钮」那一处写的，按样式表的规矩来：
 *  - 注释写在哪儿都是注释，紧跟在数字后面的也是（和 TypeScript 的规矩不一样，所以不用共用的那一份去注释）；
 *  - 只认顶层的规则——包在 @media、@supports 这类条件块里的不算（条件不成立时它就不生效，不能拿它当数）；
 *  - 同一个选择器、同一个属性写了几遍，后面的盖过前面的。
 *  特异度高低、别的选择器命中同一个元素、!important 的强弱，不在这里算 */
function cssDeclarations(css: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  const squash = (text: string) => text.replace(/\s+/g, " ").trim();
  let selectors = [""]; // 顶层正在攒的选择器（逗号分开）；或者 @import、@charset 这类以分号结束的语句
  let declarations: string[] = []; // 顶层规则体里的声明（分号分开）
  let inBody = false;
  let parens = 0; // 括号套了几层：括号里的逗号、分号不是分隔符
  let skipping = 0; // 大于 0：在顶层条件块（@media 等）里，整块不要（记着套了几层）
  let nested = 0; // 大于 0：在规则体内的嵌套块（&:focus { … } 等）里，整块跳过、不提前结束外层规则
  for (let i = 0; i < css.length; i += 1) {
    const c = css[i];
    if (c === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      // 注释换成空格，避免把拆开的标识符拼成一个有效属性名（如 ap/**/pearance）
      if (!skipping && !nested) {
        if (inBody) declarations[declarations.length - 1] += " ";
        else selectors[selectors.length - 1] += " ";
      }
      i = end < 0 ? css.length : end + 1;
    } else if (c === '"' || c === "'") {
      // 字符串原样留着：里面的逗号、分号、花括号，和看着像注释的，都不算数
      let j = i + 1;
      while (j < css.length && css[j] !== c) j += css[j] === "\\" ? 2 : 1;
      if (!skipping && !nested) {
        if (inBody) declarations[declarations.length - 1] += css.slice(i, j + 1);
        else selectors[selectors.length - 1] += css.slice(i, j + 1);
      }
      i = j;
    } else if (skipping) {
      if (c === "{") skipping += 1;
      else if (c === "}") skipping -= 1;
    } else if (nested) {
      if (c === "{") nested += 1;
      else if (c === "}") nested -= 1;
    } else if (!inBody) {
      if (c === "{") {
        if (selectors[0].trimStart().startsWith("@")) {
          skipping = 1; // @media、@supports 这类带块的条件语句：里面的规则要条件成立才生效，不当数
          selectors = [""];
        } else {
          inBody = true;
          declarations = [""];
          parens = 0;
        }
      } else if (c === ";" && parens <= 0 && selectors[0].trimStart().startsWith("@")) selectors = [""]; // @import、@charset：以分号结束（括号里的分号不算），不是选择器
      else if (c === "}") selectors = [""]; // 游离的右括号（上一条规则没收严）：丢掉
      else if (c === "," && parens <= 0) selectors.push("");
      else {
        if (c === "(" || c === "[") parens += 1;
        else if (c === ")" || c === "]") parens -= 1;
        selectors[selectors.length - 1] += c;
      }
    } else if (c === "{") {
      nested = 1;
      declarations[declarations.length - 1] = ""; // 嵌套块前面的子选择器（如 &:focus）不是声明，丢掉
    } else if (c === "}") {
      for (const raw of selectors) {
        const selector = squash(raw);
        if (!selector) continue;
        for (const decl of declarations) {
          const colon = decl.indexOf(":");
          if (colon > 0) {
            const props = out.get(selector) ?? new Map<string, string>();
            props.set(decl.slice(0, colon).trim().toLowerCase(), squash(decl.slice(colon + 1).replace(/!\s*important\s*$/i, ""))); // 同名属性后面的盖过前面的
            out.set(selector, props);
          }
        }
      }
      inBody = false;
      selectors = [""];
    } else if (c === ";" && parens <= 0) declarations.push("");
    else {
      if (c === "(" || c === "[") parens += 1;
      else if (c === ")" || c === "]") parens -= 1;
      declarations[declarations.length - 1] += c;
    }
  }
  return out;
}

test("提交页报价框不出步进按钮、上下键不改值（步长只用来对齐接口的小数位，不拿来步进）", () => {
  const page = sourceFiles().find((s) => s.file === SUBMIT_PAGE);
  assert.ok(page, `没有扫到提交页 ${SUBMIT_PAGE}——路径变了就改用例里的 SUBMIT_PAGE`);
  const price = numberInputs([page]).filter((t) => /\bbidPrice\b/.test(t.text));
  assert.equal(price.length, 1, "提交页里取 form.bidPrice 的数字输入框应恰好一个——取不到或取到多个，先看是不是换了写法");
  const where = `提交页 ${SUBMIT_PAGE}:${price[0].line} 的报价框`;
  // 类名、按键处理都从语法树上读属性（写在标签里的注释不算属性；同名属性写了两遍，后面的盖掉前面的）。
  // 它们后面不能再跟展开属性——展开属性可能把这两个盖掉
  const className = price[0].attr("className");
  const onKeyDown = price[0].attr("onKeyDown");
  for (const [attr, what] of [
    [className, "className"],
    [onKeyDown, "onKeyDown"],
  ] as const) {
    if (attr.kind !== "none") assert.ok(!price[0].spreads.some((at) => at > attr.at), `${where}的 ${what} 后面跟了展开属性，可能被它盖掉——把 ${what} 写到展开属性的后面`);
  }
  assert.ok(className.kind === "string" && className.text.split(/\s+/).includes("b-inp-no-spin"), `${where}的 className 要带 b-inp-no-spin（写成字面的类名）——步进按钮靠样式表里这个类藏掉，不写的话每点一次加减 1 元`);
  assert.equal(onKeyDown.kind === "expr" ? onKeyDown.text : "", "ignoreStepKeys", `${where}要把 onKeyDown 接到 ignoreStepKeys——不接的话按上下键一次加减 1 元`);
  const imports = importsOf(page);
  const resolved = (from: string) => resolveImport(from, page.file);
  assert.ok(
    imports.some((im) => resolved(im.from) === "lib/ignore-step-keys" && im.names.some(([imported, local]) => imported === "ignoreStepKeys" && local === "ignoreStepKeys")),
    `${where}用的 ignoreStepKeys 要从 @/lib/ignore-step-keys 按这个名字引入——不引入，页面渲染到这个输入框就找不到这个函数`,
  );
  // 页面里叫 ignoreStepKeys 的应恰好两处：引入一处、报价框上用一处。多出来的是页面里另定义了一个同名的（把引入的那个盖住了，接上去的是别的函数）
  assert.equal(identifierCount(tree(page), "ignoreStepKeys"), 2, `${where}接的 ignoreStepKeys 不是从 @/lib/ignore-step-keys 引入的那一个——页面里叫这个名字的应恰好两处（引入一处、用一处），现在是 ${identifierCount(tree(page), "ignoreStepKeys")} 处`);
  assert.ok(imports.some((im) => resolved(im.from) === "styles/pages/bids.css"), "提交页要引入 @/styles/pages/bids.css——b-inp-no-spin 的规则写在这份样式表里，页面不引入的话直接打开提交页时步进按钮藏不掉");
  // 样式表按规则看（cssDeclarations）：只认顶层的规则，同一个选择器、同一个属性后面的盖过前面的
  const css = cssDeclarations(readFileSync(join(SRC, "styles/pages/bids.css"), "utf8"));
  const valueOf = (selector: string, prop: string) => css.get(selector)?.get(prop) ?? "";
  const missing = "现在没有，或者被写在后面的规则改成了别的值";
  assert.equal(valueOf(".b-inp-no-spin", "appearance"), "textfield", `bids.css 顶层要有 .b-inp-no-spin 的 appearance: textfield（Firefox 靠它不出步进按钮）——${missing}`);
  assert.equal(valueOf(".b-inp-no-spin", "-moz-appearance"), "textfield", `bids.css 顶层要有 .b-inp-no-spin 的 -moz-appearance: textfield（Firefox 的老版本只认带前缀的写法）——${missing}`);
  for (const [pseudo, which] of [
    ["::-webkit-inner-spin-button", "里面那一侧的"],
    ["::-webkit-outer-spin-button", "外面那一侧的"],
  ]) {
    assert.equal(valueOf(`.b-inp-no-spin${pseudo}`, "-webkit-appearance"), "none", `bids.css 顶层要有 .b-inp-no-spin${pseudo} 的 -webkit-appearance: none（Chrome、Safari 靠它藏掉${which}步进按钮）——${missing}`);
  }
  // 别的规则不许再动这个类的外观：选择器里带着 b-inp-no-spin 的规则，设 appearance 的只能是上面这几处
  const allowed = new Set([".b-inp-no-spin|appearance", ".b-inp-no-spin|-moz-appearance", ".b-inp-no-spin::-webkit-inner-spin-button|-webkit-appearance", ".b-inp-no-spin::-webkit-outer-spin-button|-webkit-appearance"]);
  for (const [selector, props] of css) {
    if (!selector.includes("b-inp-no-spin")) continue;
    for (const prop of props.keys()) {
      assert.ok(!/^(?:-webkit-|-moz-)?appearance$/.test(prop) || allowed.has(`${selector}|${prop}`), `bids.css 的 ${selector} 也设了 ${prop}——报价框的外观只由 .b-inp-no-spin 那几条规则管，别的规则可能把步进按钮放回来`);
    }
  }
  // 上下键：浏览器对数字输入框按步长加减取值，报价框上拦下（preventDefault）；别的键不碰。
  // 桩上另带一个空的 stopPropagation：拦错了方法（写成不冒泡）要按「没拦」比出来，不是让用例自己读 undefined 崩掉
  const stopPropagation = () => {};
  const blockedTimes = (key: string) => {
    let times = 0;
    const event: Pick<KeyboardEvent, "key" | "preventDefault"> & { stopPropagation?: () => void } = {
      key,
      preventDefault: () => {
        times += 1;
      },
      stopPropagation,
    };
    ignoreStepKeys(event);
    return times;
  };
  assert.deepEqual(
    ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Tab", "Enter", "Backspace", "Delete", "a", "1", ""].map((key) => `${key || "（空）"}:${blockedTimes(key)}`),
    ["ArrowUp:1", "ArrowDown:1", "ArrowLeft:0", "ArrowRight:0", "Home:0", "End:0", "PageUp:0", "PageDown:0", "Tab:0", "Enter:0", "Backspace:0", "Delete:0", "a:0", "1:0", "（空）:0"],
    "ignoreStepKeys 只拦上下键（各 preventDefault 一次），左右键、Home／End、翻页、Tab、回车、退格、删除、字符、空键名都不碰",
  );
});

test("门户里每个数字输入框都写明步长（提交页、多轮报价页都要扫到）", () => {
  const all = sourceFiles();
  const found = numberInputs(all);
  const missing = found.filter((t) => !t.step).map((t) => `${t.file}:${t.line}`);
  assert.deepEqual(
    missing,
    [],
    "数字输入框没有写步长——浏览器按步长 1 校验，带小数的值在原生校验里是「无效」；数字输入框都写 step，取接口接受的最小单位。步长写成 undefined、null、0、负数、带空格或不是数的值，浏览器同样按 1 算，也算没写",
  );
  for (const file of [SUBMIT_PAGE, QUOTE_PAGE]) {
    assert.ok(found.some((t) => t.file === file), `没有扫到 ${file} 的数字输入框——扫描漏了文件，或者那一处换了写法`);
  }
  // 不经过 JSX 造的 input 这份扫描看不到，出现了就报错，让人改回 JSX，或者给这份用例补上这种写法
  assert.deepEqual(
    nonJsxInputs(all),
    [],
    '有不经过 JSX 造的 input（createElement("input", …)、jsx("input", …)，或者标签名是个变量；改了名导入的——从 react 引 createElement、从 react/jsx-runtime 引东西——也算）——这份用例从 JSX 里取属性，这种写法查不到步长：改回 JSX，或者给这份用例补上这种写法',
  );
});

test("判不了的输入框都登记了，登记的还在用", () => {
  const all = sourceFiles();
  const sourceOf = (file: string) => all.find((s) => s.file === file);
  // type 是看不出取值的动态值：登记替它担保「不是数字输入框」，担保的依据是那个文件里的属性限定——依据要还在；
  // 登记只管一个输入框，同一种写法多出来一个，那一个没人担保
  for (const [file, expr, proof, why] of DYNAMIC_TYPE_NOT_NUMBER) {
    const source = sourceOf(file);
    assert.ok(
      proof.test(source?.src ?? ""),
      `登记「${file} 里 type={${expr}}：${why}」的依据找不到了（那个文件里找不到 ${proof}）——那一处不再限定成这几种，登记担保不了：是数字输入框就写明步长，不是的改登记`,
    );
    const same = source
      ? inputTags(source).filter((t) => {
          const type = t.attr("type");
          return type.kind === "expr" && type.text === expr;
        })
      : [];
    assert.equal(
      same.length,
      1,
      same.length > 1
        ? `登记「${file} 里 type={${expr}}：${why}」只管一个输入框，现在有 ${same.length} 个——多出来的那一个另登记（它的情况未必一样），或者直接写 type 和步长`
        : `登记「${file} 里 type={${expr}}：${why}」的那一处已经不是这个写法——登记用不上了，删掉`,
    );
  }
  // 「type 由调用方给」的原生 <input> 都登记了，登记的那几处还在（按文件比数目，见 registryProblems）
  assert.deepEqual(registryProblems(all), []);
  // 带标签名的那些（包装件）：那个文件里还得有这个名字的函数、里面还得有那个把属性展开转给 <input> 的 <input>——
  // 包装件改了名、换了写法，就算页面里现在一个调用处也没有，这里也立刻红
  for (const [, wrapperTag] of TYPE_FROM_CALLER) {
    if (wrapperTag) wrapperInner(wrapperTag); // 显式只查真实登记里的包装件（这条用例排在样本那条前面，那时 registry() 就是真实登记表）
  }
});

test("取输入框属性的那几个函数：下面几种写法都认得（上面几条靠它们）", (t) => {
  const steps = (raw: string) => numberInputs([sample("样本.tsx", raw)]).map((t) => `${t.line}:${t.step}`);
  // 样本自带的登记（见 sampleEntries）：下面的样本写的是 SpInput、注册页的 inp，靠这几条被认出来，和真实登记表无关
  // （临时注册页那一条是给 problemsOf 的样本用的）
  sampleEntries.push(["components/ui.tsx", "SpInput", "样本里的包装件"], ["app/register/page.tsx", "", "样本里的辅助函数"], ["app/register-temporary/page.tsx", "", "样本里的辅助函数"]);
  // 跑完还原，排在后面的用例查的仍是真实登记：样本自带的登记清空；样本借用了真实的文件名（见 sample），缓存里不留样本的源码。
  // 挂在 t.after 上：这条用例中途断言挂了也会还原
  t.after(() => {
    sampleEntries.length = 0;
    known.clear();
  });
  assert.deepEqual(
    steps(
      [
        '<input type="number" min={0} value={form.bidPrice} />',
        "<input type='number' placeholder=\"a > b\" step={0.5} />",
        '<input type={showPwd ? "text" : "password"} />',
        "<input type={'number'} onChange={(e) => { if (e) { go(e); } }} step='0.01' />",
        "<input\n  type=\"number\"\n  step={0.0001}\n/>",
        "<INPUT type=\"number\" step={1} />",
        '<input data-inputtype="number" />',
        "<input disabled />",
        '<input type="text" step={1} />',
        "<input onChange={(e) => set((f) => ({ ...f, name: e.target.value }))} />",
        '<input type="number" step="0.25" />',
        `<input onChange={(e) => set(v.replace(/'/g, ''))} placeholder='} >' type="number" />`,
        `<input onChange={(e) => go(/'/)} placeholder={'}>'} type="number" />`,
        `<input onChange={(e) => go(/'/)} placeholder={cond ? '} >' : ''} type="number" />`,
        '<input placeholder="C:\\" type="number" step={0.5} />',
        '<input placeholder={"a\\">b"} type="number" step={0.5} />',
        '<input type="Number" step={0.5} />',
        '<input {...{ type: "number", step: 0.5 }} />',
        '<input type="text" {...{ className: "x" }} />',
        "<input {...a} type=\"number\" step={0.5} />",
        '<input type="number" type="text" step={0.5} />',
        '<input type="text" type="number" />',
      ]
        .map((l) => `${l};`)
        .join("\n"),
    ),
    ["1:", "2:0.5", "4:0.01", "5:0.0001", "14:0.25", "15:", "16:", "17:", "18:0.5", "19:0.5", "20:0.5", "21:0.5", "23:0.5", "25:"],
    "属性从语法树上取：引号里的 > 不是结尾（第 2 行的步长在引号后面也读得到）、花括号里的 > 不是结尾（第 4 行的步长在箭头函数后面也读得到）、步长写成 {0.5}、'0.01'、{0.0001}、\"0.25\" 都算数、密码框那种在文字与密码之间切的动态 type 不算数字、没有 type 的按文本框不算、文本框带着 step 也不算、标签名大写的（JSX 里是组件引用，不是原生标签）不算、属性名以 type 结尾的不算、事件处理函数里的对象展开不算展开属性（第 13 行——算的话这个没登记的文件会报错）。属性里的正则字面量带了引号、后面属性值里又有 > 的三种写法（第 15–17 行，评审给的样本）都读得到 type，按没写步长报出来——手写扫描时它们被悄悄放过。属性字符串里的反斜杠不是转义（第 18 行，placeholder 的值是 C:\\）；花括号里的 JS 字符串才是（第 19 行）。type 不分大小写（第 20 行）。展开的是一个对象字面量的，里面的属性看得见：是数字的照查步长（第 21 行）、不是的不算展开属性（第 22 行）。展开属性排在 type 和步长前面的照常判（第 23 行——算成「由调用方给」的话这个没登记的文件会报错）。同名属性写了两遍的，后面的盖掉前面的（第 24 行按文本框不算、第 25 行按数字输入框算）",
  );
  assert.deepEqual(
    steps(
      [
        '<input type="number" step={undefined} />',
        '<input type="number" step={null} />',
        '<input type="number" step={-1} />',
        '<input type="number" step={0} />',
        '<input type="number" step="abc" />',
        '<input type="number" step="any" />',
        '<input type="number" step={1e-4} />',
        '<input type="number" step=".5" />',
        '<input type="number" step="ANY" />',
        '<input type="number" step=" 0.25" />',
        '<input type="number" step="0.5 " />',
        '<input type="number" step="+0.5" />',
        '<input type="number" step=" any " />',
        '<input type="number" step={ 0.75} />',
      ]
        .map((l) => `${l};`)
        .join("\n"),
    ),
    ["1:", "2:", "3:", "4:", "5:", "6:any", "7:0.0001", "8:0.5", "9:any", "10:", "11:", "12:", "13:", "14:0.75"],
    "步长写了要算数，按浏览器认不认来定：undefined、null、负数、0、不是数的字符串都当没写；any 算写了（不分大小写）；写成 1e-4、.5 都按数值认；字符串里带空格、带加号的浏览器不认，当没写；写在花括号里的空格不算",
  );
  assert.deepEqual(
    steps(
      [
        '<input type={showPwd ? "text" : "password"} />',
        '<input type={mode === "num" ? "number" : "text"} step={0.5} />',
        '<input type={a ? "text" : b ? "number" : "password"} step="0.01" />',
        '<input type={(a ? "text" : "password")} />',
        '<input type={(mode === "num" ? "number" : "text")} step={0.25} />',
        '<input type={a?.b ?? c ? "text" : "password"} />',
        '<input type={mode === "a?b" ? "number" : "text"} step={0.5} />',
        '<input type={("a)")} />',
      ]
        .map((l) => `${l};`)
        .join("\n"),
    ),
    ["2:0.5", "3:0.01", "5:0.25", "7:0.5"],
    "动态 type 整个是一个字面、或者两头的分支都是字面（分支再套一层三元、整个包在括号里也算）才判得了——是数字的照查步长（第 2、3、5、7 行），不是的放过（第 1、4、6、8 行）；条件里的 ?. 和 ??、引号里的 ? 和括号都不影响",
  );
  const wrapper = [
    'export function SpInput({ className, ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {',
    '  return <input className={cn("neu-input", className)} {...rest} />;',
    "}",
    '<SpInput type="number" min={0} />;',
    "<SpInput type={'number'} step={0.5} />;",
    '<SpInput type="password" />;',
    '<SpInput {...props} type="password" />;',
  ].join("\n");
  // 故意把调用处放在包装件文件前面传进去——numberInputs 里的顺序随磁盘目录走，不能靠包装件文件先被读到
  assert.deepEqual(
    numberInputs([sample("app/other/page.tsx", 'import { SpInput as X } from "@/components/ui";\n<X type="number" />;'), sample("components/ui.tsx", wrapper)]).map(
      (t) => `${t.file}:${t.line}:${t.step}`,
    ),
    ["app/other/page.tsx:2:", "components/ui.tsx:4:", "components/ui.tsx:5:0.5"],
    "登记的包装件按输入框查：调用处和内部那个 <input> 不在一个文件里也算——内部写明了什么，去登记的文件里找（app/other/page.tsx 第 2 行没写步长，报出来的是调用处那一行）；改名导入的也认（那个文件里写的是 <X …>）；包装件内部那一个不在这里判（第 2 行）；包装件上的密码框不算（第 6 行）；展开属性排在 type 前面的照常判（第 7 行）",
  );
  const typedWrapper = [
    "export function SpInput({ className, ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {",
    '  return <input type="number" className={className} {...rest} />;',
    "}",
    '<SpInput placeholder="数量" />;',
    "<SpInput step={0.25} />;",
    '<SpInput type="text" />;',
  ].join("\n");
  assert.deepEqual(
    numberInputs([sample("components/ui.tsx", typedWrapper)]).map((t) => `${t.line}:${t.step}`),
    ["4:", "5:0.25"],
    "包装件内部写死的属性也并进来算：内部写死了 type=\"number\"，调用处没写 type 的也是数字输入框（第 4 行没写步长、第 5 行写了）；调用处写了 type 的盖掉内部的（第 6 行是文本框，不算）；内部那一个自己不在这里判（第 2 行）",
  );
  const plainInner = 'export function SpInput({ ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {\n  return <input {...rest} />;\n}';
  const inlineInner = 'export function SpInput({ ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {\n  return <input {...{ type: "number" }} {...rest} />;\n}';
  assert.deepEqual(
    [
      numberInputs([sample("app/other/page.tsx", "<SpInput />;"), sample("components/ui.tsx", plainInner)]),
      numberInputs([sample("app/other/page.tsx", "<SpInput />;"), sample("components/ui.tsx", inlineInner)]),
    ].map((found) => found.map((t) => `${t.line}:${t.step}`)),
    [[], ["1:"]],
    "内部展开的是一个对象字面量的，里面的属性也看得见（type 在第 2 行的对象字面量里，调用处就是数字输入框）；调用处那个文件两次都一样、换的是包装件内部——第二次不能读第一次的缓存",
  );
  const helper = [
    'const inp = (v, set, ph, extra = {}, hint = "") => (',
    '  <input className="reg-inp" value={v} placeholder={ph} title={hint} {...extra} />',
    ");",
    'const a = inp(basic.name, set, "提示");',
    'const b = inp(basic.name, set, "提示", { onBlur: check });',
    'const c = inp(basic.name, set, "提示", { type: "number" });',
    'const d = inp(basic.name, set, "提示", { type: "number", step: 0.5 });',
    'const e = inp(basic.name, set, "提示", { maxLength: 18 });',
    'const f = inp(basic.name, set, "提示", { "type": "number", step: 0.5 });',
    'const z = label(basic.name, set, "提示", { type: "number" });',
  ].join("\n");
  assert.deepEqual(
    numberInputs([sample("app/register/page.tsx", helper)]).map((t) => `${t.line}:${t.step}`),
    ["6:", "7:0.5", "9:0.5"],
    "登记的辅助函数：函数里那个 <input> 不在这里判（第 2 行），它的每一次调用当输入框查——没传那个参数的（第 4 行）、传了别的属性的（第 5、8 行）是普通文本框；传了 type=\"number\" 的按数字输入框查步长（第 6 行没写、第 7 行写了）；键加了引号的 { \"type\": \"number\" } 也算（第 9 行）；别的函数传了一样的参数不算（第 10 行的 label——只认对 inp 的调用）；展开的是第几个参数是从函数定义上读出来的（hint 排在 extra 后面，调用处都没传它）",
  );
  const typedHelper = [
    'const num = (v: string, set: (s: string) => void, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (',
    '  <input type="number" value={v} onChange={(e) => set(e.target.value)} {...extra} />',
    ");",
    "const a = num(form.amount, setAmount);",
    'const b = num(form.amount, setAmount, { placeholder: "数量" });',
    'const c = num(form.amount, setAmount, { step: 0.5 });',
    'const d = num(form.amount, setAmount, { type: "text" });',
    "const pct = (v: string, set: (s: string) => void, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (",
    '  <input {...extra} type="number" step={0.5} value={v} />',
    ");",
    "const e = pct(form.rate, setRate);",
    'const f = pct(form.rate, setRate, { step: 1 });',
    'const g = pct(form.rate, setRate, { type: "text" });',
  ].join("\n");
  assert.deepEqual(
    numberInputs([sample("app/register/page.tsx", typedHelper)]).map((t) => `${t.line}:${t.step}`),
    ["9:0.5", "4:", "5:", "6:0.5", "11:0.5", "12:0.5", "13:0.5"],
    "辅助函数内部写死的属性也并进来算：num 内部写死了 type=\"number\"，没传那个参数的调用（第 4 行）、传了别的属性的调用（第 5 行）都是数字输入框，步长跟着调用处（第 6 行）；调用处写了 type 的盖掉内部的（第 7 行是文本框，不算）。展开之后写的属性调用处盖不掉：pct 内部在展开属性后面写了 type 和步长，传了别的步长、别的 type 的调用（第 12、13 行）步长还是 0.5；内部那一个自己也按数字输入框查（第 9 行）",
  );
  const helperLiteralSpread = [
    helper,
    'const g = inp(basic.name, set, "提示", { ...{ maxLength: 18 } });',
    'const h = inp(basic.name, set, "提示", { ...{ type: "number", step: 0.5 } });',
    'const i = inp(basic.name, set, "提示", { placeholder: "数量", ...{ type: "number" } });',
    'const j = inp(basic.name, set, "提示", { ...{ type: "number" }, type: "text" });',
    'const k = inp(basic.name, set, "提示", { type: "text", ...{ type: "number" } });',
  ].join("\n");
  assert.deepEqual(
    numberInputs([sample("app/register/page.tsx", helperLiteralSpread)]).map((t) => `${t.line}:${t.step}`),
    ["6:", "7:0.5", "9:0.5", "12:0.5", "13:", "15:"],
    "辅助函数实参里展开的是对象字面量的（{ ...{ … } }），里面的属性看得见，和 JSX 调用处同一个口径：不是数字的不算（第 11 行）；是数字的照查步长（第 12 行写了、第 13 行没写）；排在前面的被后面的盖掉（第 14 行后面的 type 盖掉展开里的，是文本框；第 15 行展开里的盖掉前面的，是数字输入框）",
  );
  // 按文件比数目只比留空的登记（辅助函数）；包装件不比——它在不在、内部还展不展开，由 wrapperInner 把关。
  // 比包装件的话，包装件改成在展开属性后面写死 type 时会叫人删登记；登记一删，页面上 <包装件 …> 的调用处就没人查了
  // 另两个留空登记的文件在每一样本里都带上正常的（被测的那个文件除外），不然它们「不在样本里」也会被报成登记用不上了
  const registerOk = sample("app/register/page.tsx", helper);
  const temporaryOk = sample("app/register-temporary/page.tsx", 'const tmp = (p: object) => <input {...p} />;\nconst a = tmp({ placeholder: "提示" });');
  const problemsOf = (file: string, raw: string) => registryProblems([sample(file, raw), ...[registerOk, temporaryOk].filter((s) => s.file !== file)]);
  assert.deepEqual(
    [
      problemsOf("components/ui.tsx", 'export function SpInput({ ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {\n  return <input {...rest} type="text" />;\n}'),
      problemsOf("components/ui.tsx", `${wrapper}\n<input type="text" {...rest} />;`),
      problemsOf("app/register/page.tsx", helper),
      problemsOf("app/register/page.tsx", `${helper}\nconst __x = (p: object) => <input {...p} />;\nconst __y = __x({ placeholder: "提示" });`),
      problemsOf("app/register/page.tsx", "const label = (v: string) => <input value={v} />;"),
      problemsOf("app/register/page.tsx", `${helper}\nconst __n = (p: object) => <input {...p} type="number" step={0.01} />;\nconst __u = __n({ placeholder: "数" });`),
    ],
    [
      [],
      [],
      [],
      ["「属性展开传进来、自己不写 type」的原生 <input> 比登记的多（app/register/page.tsx）——多出来的那一个要么在 TYPE_FROM_CALLER 里登记，要么直接写 type 和步长"],
      ["登记的「type 由调用方给」的 <input>（app/register/page.tsx）已经不是这种写法——登记用不上了，删掉"],
      [],
    ],
    "按文件比数目只管留空的登记：包装件改成在展开属性后面写死 type（第 1 个）、包装件的文件里另有一个没登记的 <input>（第 2 个，numberInputs 当场报错）都不比；登记的辅助函数还在（第 3 个）没有问题；多出一个（第 4 个）报「比登记的多」；登记的那个不在了（第 5 个）报「登记用不上了」；展开属性后面自己写了 type 的辅助函数不数（第 6 个，type 不是调用方给的——不然照着前一条的提示写了 type 和步长，这一条也消不掉）",
  );
  const undecidable: Array<[file: string, raw: string, expected: RegExp]> = [
    ["样本.tsx", '<input type="number" step={STEP} />;', /样本\.tsx:1：<input> 的步长写在花括号里、这里看不出是多少.*step=\{STEP\}/],
    ["样本.tsx", "<input type={kind} />;", /样本\.tsx:1：<input> 的 type 是动态值（kind）.*DYNAMIC_TYPE_NOT_NUMBER/],
    ["样本.tsx", '<input type={mode ? kind : "text"} />;', /样本\.tsx:1：<input> 的 type 是动态值.*DYNAMIC_TYPE_NOT_NUMBER/],
    ["样本.tsx", '<input type={"number" as const} />;', /样本\.tsx:1：<input> 的 type 是动态值.*DYNAMIC_TYPE_NOT_NUMBER/],
    ["样本.tsx", "<input type={} />;", /样本\.tsx:1：<input> 的 type 是动态值（）.*DYNAMIC_TYPE_NOT_NUMBER/],
    ["样本.tsx", "<input type=<b /> />;", /样本\.tsx:1：<input> 的 type 是动态值（<b \/>）.*DYNAMIC_TYPE_NOT_NUMBER/],
    ["样本.tsx", "<input {...props} />;", /样本\.tsx:1.*展开传进来.*TYPE_FROM_CALLER/],
    ["样本.tsx", '<input type="text" {...props} />;', /样本\.tsx:1.*展开传进来.*TYPE_FROM_CALLER/],
    ["样本.tsx", '<input {...a} type="number" step={0.5} {...b} />;', /样本\.tsx:1.*展开传进来.*TYPE_FROM_CALLER/],
    ["样本.tsx", '<input step="0.01" {...rest} type="number" />;', /样本\.tsx:1.*展开属性排在步长的后面.*把 step 写到展开属性的后面/],
    ["样本.tsx", '<input {...a} type="number" />;', /样本\.tsx:1.*展开属性排在步长的后面.*把 step 写到展开属性的后面/],
    ["样本.tsx", '<input type="number" step={0.5} {...rest} />;', /样本\.tsx:1：<input> 的属性是展开传进来.*TYPE_FROM_CALLER/],
    ["components/ui.tsx", `${wrapper}\n<SpInput type={kind} {...p} />;`, /components\/ui\.tsx:8：<SpInput> 的 type 是动态值（kind）.*DYNAMIC_TYPE_NOT_NUMBER/],
    ["app/register/page.tsx", "const k = (p: string, kind: string) => <input type={kind} {...p} />;", /app\/register\/page\.tsx:1：k .*没有对它的函数调用.*TYPE_FROM_CALLER/],
    ["components/ui.tsx", `${wrapper}\n<SpInput type={kind} />;`, /components\/ui\.tsx:8：<SpInput> 的 type 是动态值.*DYNAMIC_TYPE_NOT_NUMBER/],
    ["components/ui.tsx", `${wrapper}\n<SpInput {...props} />;`, /components\/ui\.tsx:8：<SpInput> 的属性是展开传进来.*把 type 写出来/],
    ["components/ui.tsx", `${wrapper}\n<SpInput type="text" {...props} />;`, /components\/ui\.tsx:8：<SpInput> 的属性是展开传进来.*把 type 写出来/],
    ["components/ui.tsx", `${wrapper}\n<input type="text" {...rest} />;`, /components\/ui\.tsx:8：<input> 的属性是展开传进来.*TYPE_FROM_CALLER/],
    [
      "components/ui.tsx",
      'export function SpInput({ ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {\n  return <input {...rest} type="text" />;\n}\nexport const SpNum = (props: React.InputHTMLAttributes<HTMLInputElement>) => <input type="number" {...props} />;',
      /components\/ui\.tsx:4：<input> 的属性是展开传进来.*TYPE_FROM_CALLER/,
    ],
    ["app/register/page.tsx", `${helper}\nconst f = inp(basic.name, set, "提示", { type: props.kind });`, /app\/register\/page\.tsx:11：<inp\(…\)> 的 type 是动态值（props\.kind）.*DYNAMIC_TYPE_NOT_NUMBER/],
    ["app/register/page.tsx", `${helper}\nconst f = inp(basic.name, set, "提示", extra);`, /app\/register\/page\.tsx:11：inp\(…\) 的第 4 个参数不是对象字面量（extra）/],
    ["app/register/page.tsx", `${helper}\nconst f = inp(basic.name, set, "提示", { ...extra });`, /app\/register\/page\.tsx:11：<inp\(…\)> 的属性是展开传进来.*把 type 写出来/],
    ["app/register/page.tsx", 'const inp = (v, set, ph) => (\n  <input className="reg-inp" {...props.row} />\n);', /app\/register\/page\.tsx:2：<input> 的属性是展开传进来的（\{\.\.\.props\.row\}）.*展开的不是所在函数的参数/],
    ["app/register/page.tsx", `${helper}\nconst v = <inp value={basic.name} />;`, /app\/register\/page\.tsx:2：inp .*把它当组件写在 JSX 里.*TYPE_FROM_CALLER/],
    ["app/register/page.tsx", 'const inp = (v: string, extra: React.InputHTMLAttributes<HTMLInputElement>) => <input value={v} {...extra} />;', /app\/register\/page\.tsx:1：inp .*没有对它的函数调用.*TYPE_FROM_CALLER/],
    ["app/register/page.tsx", "const two = (v: string, a: object, extra: object) => (\n  <input value={v} {...a} {...extra} />\n);", /app\/register\/page\.tsx:2：<input> 不止一个展开属性（\{\.\.\.a\}、\{\.\.\.extra\}）.*只展开一个参数/],
    ["app/register/page.tsx", `export ${helper}`, /app\/register\/page\.tsx:2：inp 被导出了.*别的文件里对它的调用这里查不到/],
    ["app/register/page.tsx", `${helper}\nexport { inp as field };`, /app\/register\/page\.tsx:2：inp 被导出了/],
    ["app/register/page.tsx", `${helper}\nexport default inp;`, /app\/register\/page\.tsx:2：inp 被导出了/],
    ["app/register/page.tsx", 'export function inp(v: string, extra: React.InputHTMLAttributes<HTMLInputElement>) {\n  return <input value={v} {...extra} />;\n}\nconst a = inp(basic.name, { maxLength: 18 });', /app\/register\/page\.tsx:2：inp 被导出了/],
    ["app/register/page.tsx", 'export function Page() {\n  export const inp = (v: string, extra: object) => <input value={v} {...extra} />;\n  return inp(basic.name, { maxLength: 18 });\n}', /app\/register\/page\.tsx:2：inp 被导出了/],
    ["components/ui.tsx", '<SpInput type="number" />;', /登记的包装件 SpInput（components\/ui\.tsx；.*）内部找不到/],
    ["components/ui.tsx", 'export function SpInput({ ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {\n  return <input {...base} {...rest} />;\n}\n<SpInput />;', /components\/ui\.tsx:2：SpInput 内部的 <input> 不止一个展开属性（\{\.\.\.base\}、\{\.\.\.rest\}）/],
    ["components/ui.tsx", `${typedWrapper}\n<SpInput {...p} />;`, /components\/ui\.tsx:7：<SpInput> 的属性是展开传进来.*把 type 写出来/],
    ["app/register/page.tsx", `${typedHelper}\nconst h = num(form.amount, setAmount, { ...p });`, /app\/register\/page\.tsx:14：<num\(…\)> 的属性是展开传进来.*把 type 写出来/],
    ["样本.tsx", '<input placeholder="a\\">b" type="number" />;', /读不懂 样本\.tsx:1：语法不对/],
  ];
  for (const [file, raw, expected] of undecidable) {
    assert.throws(() => numberInputs([sample(file, raw)]), expected, `判不了的要报错指出文件、行和登记处：${raw.split("\n")[0]}`);
  }
  assert.deepEqual(
    nonJsxInputs([
      sample("a.tsx", 'export const a = createElement("div", {});\nexport const b = document.createElement(tag);\nexport const c = jsx("span", {});'),
      sample("b.tsx", 'export const d = createElement("input", { type: "number" });'),
      sample("c.tsx", "export const e = React.createElement(tag, {});"),
      sample("d.tsx", 'export const f = document.createElement("input");'),
      sample("e.tsx", 'import { jsx as h } from "react/jsx-runtime";\nexport const g = h("input", {});'),
      sample("f.tsx", 'import { createElement as h } from "react";\nexport const k = h("input", {});'),
    ]),
    ["b.tsx:1", "c.tsx:1", "d.tsx:1", "e.tsx:1", "f.tsx:1"],
    "不经过 JSX 造 input 的写法要报出来：标签名是 input 的（b.tsx 第 1 行）、标签名是个变量的（c.tsx 第 1 行）、document.createElement 造 input 的（d.tsx 第 1 行）、改了名导入的——从 react/jsx-runtime 引的 import（e.tsx 第 1 行）、从 react 引 createElement（f.tsx 第 1 行）：按函数名查不到，所以连 import 一起认；造别的元素的、document.createElement 带变量的不算（a.tsx）",
  );
  // ── 报价框那条用例靠的几个函数（第六轮评审后加的），各有样本 ──
  const cssOf = (css: string) =>
    [...cssDeclarations(css)].map(([selector, props]) => `${selector}{${[...props].map(([prop, value]) => `${prop}=${value}`).join(";")}}`);
  assert.deepEqual(
    cssOf(
      [
        '@charset "utf-8";',
        "/* 头上的注释 { } ; appearance: none */",
        '@import url("a;b.css");',
        "@import url(data:text/css;base64,AAA);",
        '.a { margin: 0/* 紧跟在数字后面的注释 ; { } */; COLOR: Red; font: 12px/1.5 "x;y{z}" }',
        ".a { color: blue; }",
        ".b,\n  .c  ,\n.d:not(.e, .f) { color: red; }",
        "@media print { .a { color: green } .b { color: green } }",
        "@supports (display: grid) { .g { color: black; } }",
        "@page { margin: 1cm; }",
        ".h { background: url(data:image/png;base64,AAAA); width: calc(1px + 2px) !important; }",
        '.i::after { content: "a,{/*b}c\\"d"; }',
        ".j { color: red; color: blue; }",
        ".k { &:focus { outline: none; } color: blue; }",
        ".m { ap/**/pearance: text/**/field; color: red; }",
      ].join("\n"),
    ),
    [
      '.a{margin=0;color=blue;font=12px/1.5 "x;y{z}"}',
      ".b{color=red}",
      ".c{color=red}",
      ".d:not(.e, .f){color=red}",
      ".h{background=url(data:image/png;base64,AAAA);width=calc(1px + 2px)}",
      '.i::after{content="a,{/*b}c\\"d"}',
      ".j{color=blue}",
      ".k{color=blue}",
      ".m{ap pearance=text field;color=red}",
    ],
    "样式表按规则看：注释写在哪儿都换成空格去掉（头上的、紧跟在数字后面的——里面的分号花括号不算数，拆开的字也不拼成有效属性名）；@charset、@import（含无引号 url 里的分号）和 @media、@supports 这类条件块不要；规则体里的嵌套块（&:focus { … }）整块跳过、不提前结束外层规则；逗号分开的选择器各算一个（括号里的逗号不算，.d:not(.e, .f) 是一个）；属性名不分大小写；同一个选择器同一个属性后面的盖过前面的（.a、.j）；块末不写分号也行；值里的空白收拢、结尾的 !important 去掉、大小写不动；字符串里的逗号分号花括号和看着像注释的都原样留着；括号里的分号不是分隔符（url 里那个）",
  );
  assert.deepEqual(
    [
      identifierCount(tree(sample("样本.tsx", 'import { ignoreStepKeys } from "@/lib/ignore-step-keys";\nexport const a = () => <input onKeyDown={ignoreStepKeys} />;')), "ignoreStepKeys"),
      identifierCount(tree(sample("样本.tsx", 'function Page() {\n  const ignoreStepKeys = () => {};\n  return <input data-x={"ignoreStepKeys"} />;\n}')), "ignoreStepKeys"),
    ],
    [2, 1],
    "数的是语法树里的标识符：引入一处、用一处是 2；函数体里另定义一个同名的也算（那一处把引入的盖住了），字符串里的不算——是 1",
  );
  const from = "app/(main)/x/page.tsx";
  assert.deepEqual(
    importsOf(
      sample(
        from,
        'import "@/styles/pages/bids.css";\nimport { type Unused } from "@/styles/pages/other.css";\nimport type { A } from "@/a";\nimport { type T, ignoreStepKeys as block, other } from "@/lib/ignore-step-keys";\nimport "../y.css";\nimport fs from "fs";\nimport * as ns from "path";\nexport const lazy = () => import("./lazy");\n',
      ),
    ).map((im) => `${resolveImport(im.from, from)}←${im.names.map(([imported, local]) => (imported === local ? imported : `${imported} as ${local}`)).join(",")}`),
    ["styles/pages/bids.css←", "lib/ignore-step-keys←ignoreStepKeys as block,other", "app/(main)/y.css←", "fs←", "path←"],
    "顶层的运行时 import：路径按 @/ 和相对路径换算成相对 src 的（包名原样）；按名字引了哪些、改没改名；纯类型引入（import type / 只带内联 type 的具名引入 / 混在具名引入里的 type T）和动态 import() 都不算",
  );
  const innerTypeFromCaller = (raw: string) => typeFromCallerInner(spreadInputs(sample("a.tsx", raw))[0]);
  assert.deepEqual(
    [
      innerTypeFromCaller("const f = (p) => <input {...p} />;"),
      innerTypeFromCaller('const f = (p) => <input type="text" {...p} />;'),
      innerTypeFromCaller('const f = (p) => <input {...p} type="number" />;'),
      innerTypeFromCaller('const f = (p) => <input {...p} {...{ type: "number" }} />;'),
      innerTypeFromCaller('const f = (p) => <input {...p} {...{ "type": "number" }} />;'),
    ],
    [true, true, false, false, false],
    "内部 <input> 的 type 是不是调用方给：没写 type、或者写在展开属性前面的，是；写在展开属性后面的（直接写，或者写在后面展开的对象字面量里，键带引号也算），不是",
  );
});

test("样本那条用例跑完不留下东西：登记表回到真实的，缓存里只剩真实源码", () => {
  assert.equal(registry(), TYPE_FROM_CALLER, "样本自带的登记表（sampleEntries）跑完要清空——不清的话排在后面的用例查的就是样本的登记");
  for (const [file, source] of known) {
    const onDisk = existsSync(join(SRC, file)) ? readFileSync(join(SRC, file), "utf8") : null;
    assert.ok(onDisk !== null && onDisk === source.raw, `缓存里 ${file} 上留着样本的源码（磁盘上没有这个文件，或者和磁盘上的不一样）——后面的用例会把它当成这个文件的真实内容`);
  }
});
