/**
 * 弱化文字色不许用在字上（本地票 136q，2026-12-09）。
 *
 * 门户的弱化辅助文字色 `--fg-3`（oklch 0.6）落在白底上只有 3.95:1、卡片上 3.66–3.67:1、证书页的绿底盒里 3.26:1
 * （按计算颜色量；取截图像素量是 3.7–3.9 与 3.2–3.4），不到正文要求的 4.5:1。U 盾相关界面有 22 处文字用它——自检弹窗里
 * 每一项的结果说明（出错原因）、弹窗里的提醒（「签名后不可撤销」「PIN 仅用于本次盾签名，不缓存」）、「取消」「返回」、
 * 进行中的进度行。这 22 处改用次级文字色 `--fg-2`（实测 5.6–6.8:1）。图标不是字，留着这个颜色（不小于 3:1 就够，
 * 白底上 3.95:1）。只有图标的 2 处没动；图标和字写在同一个元素上的 6 处（「处理中」行的转圈、绑定向导的箭头），
 * 图标跟着字一起变成次级文字色。
 *
 * 这里守着的是：全门户的源码里，弱化色的工具类只许出现在图标上。写法按前缀认（text- 后面不隔空白写着 --fg-3 的都算：
 * text-[var(--fg-3)]、带 ! 的、带条件前缀的、text-(--fg-3)、text-[color:var(--fg-3)]、带回落值的 text-[var(--fg-3,gray)]；
 * 不带前缀的方括号属性 [color:var(--fg-3)]、[-webkit-text-fill-color:var(--fg-3)] 也算）。
 * 按 TypeScript 的语法树认，注释里写的不算：
 * - 写着它的字符串、模板串的各段，得是某个 JSX 元素 className（或 class）属性里的。写在变量里、函数调用的参数里、
 *   别的属性里的，报「认不出」——那个元素是谁、里面有没有字，这里看不见；
 * - 那个元素自己得是图标：从 lucide-react 引进来的组件，或者里面只画着图形的 svg（属性里的表达式不算字；
 *   有文字、有 text/tspan/foreignObject、子节点位置上有花括号表达式、带现成的 HTML 的 svg 不算图标）；
 * - 不是自闭合的、自己又不是图标的，它的子节点只有图标。标签之间写着字的、花括号里有表达式的（表达式可能渲染出文字）、
 *   里面是别的组件的（分不清它画的是图标还是字），都算用在字上。
 *   只有图标又要带条件、带循环的（{cond && <Check />}、{list.map(…)}、<Check />{' '}），把弱化色写在图标自己的 className 上。
 *
 * 看不见的写法（口径，可以改）：
 * - 类名经过别的变量、函数得来的，弱化色写在那个变量里而不在任何 className 属性上：报「认不出」；
 *   弱化色是在别的文件里拼进类名、再引进来的，读不到；令牌名在模板串里被拆开的（`text-[var(--fg-${x})]`），看不见；
 * - 换了别的浅色写法（别的颜色工具类、内联样式、样式表规则）不在这里管；
 * - 令牌 `--fg-3`、`--fg-2` 自己的值变了，这里不管。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SRC = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
/** 图标从这个库里来：从它引进来的组件当作图标 */
const ICON_LIBRARY = 'lucide-react';
/** 弱化色的文字颜色工具类在一个字面量里的写法：text- 后面不隔空白、引号、反引号写着 --fg-3 的（text-[var(--fg-3)]、带 ! 的、带条件前缀的、
 *  text-(--fg-3)、text-[color:var(--fg-3)]、带回落值的 text-[var(--fg-3,gray)]），和不带前缀的方括号属性（[color:var(--fg-3)]、
 *  [-webkit-text-fill-color:var(--fg-3)]——同一个颜色的另一种写法）。--fg-33 这种后面还接着字的不是；方括号、圆括号里隔着空白的不算
 *  （类名按空白分开，那样写不成一个类） */
const WEAK_TEXT_CLASS = /text-[^"'`\s]*--fg-3(?![\w-])|\[\s*(?:color|-webkit-text-fill-color)\s*:[^\]]*--fg-3(?![\w-])/;

type Verdict = '图标' | '文字' | '认不出';
type Use = { file: string; line: number; verdict: Verdict; why: string };

/** 字符串字面量、不带表达式的模板串、模板串的各段字面 */
const isLiteralText = (node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateHead | ts.TemplateMiddle | ts.TemplateTail =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
/** 门户 src 下的源码文件（不算用例和类型声明）：[相对 src 的路径, 原文]，按路径排序 */
function sourceFiles(dir = SRC, out: Array<[string, string]> = [], rel = ''): Array<[string, string]> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    const next = `${rel}/${entry.name}`;
    if (entry.isDirectory()) sourceFiles(full, out, next);
    else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
      out.push([next.slice(1), readFileSync(full, 'utf8')]);
    }
  }
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

type Element = ts.JsxElement | ts.JsxSelfClosingElement;
const isElement = (node: ts.Node): node is Element => ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node);
const tagNameOf = (sf: ts.SourceFile, el: Element): string => (ts.isJsxSelfClosingElement(el) ? el.tagName : el.openingElement.tagName).getText(sf);

/** 一份源码里从图标库引进来的名字：具名引入的（换过名字的按引进以后的名字算），和名字空间（import * as X） */
function iconImports(sf: ts.SourceFile): { names: Set<string>; namespaces: Set<string> } {
  const names = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== ICON_LIBRARY) continue;
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const specifier of clause.namedBindings.elements) names.add(specifier.name.text);
    }
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) namespaces.add(clause.namedBindings.name.text);
  }
  return { names, namespaces };
}

/** 这个 JSX 元素是不是图标：从图标库引进来的组件（Icons.X 这种经名字空间取的也算），或者里面只画着图形的 svg */
function isIcon(el: Element, sf: ts.SourceFile, icons: { names: Set<string>; namespaces: Set<string> }): boolean {
  const tag = tagNameOf(sf, el);
  if (icons.names.has(tag)) return true;
  const dot = tag.lastIndexOf('.');
  if (dot > 0 && icons.namespaces.has(tag.slice(0, dot))) return true;
  if (tag !== 'svg') return false;
  let drawsText = false;
  const visit = (node: ts.Node): void => {
    if (drawsText) return;
    if (ts.isJsxText(node) && node.text.trim()) drawsText = true;
    else if (isElement(node) && ['text', 'tspan', 'foreignObject'].includes(tagNameOf(sf, node))) drawsText = true;
    // 子节点位置上的花括号表达式可能渲染出字；属性里的（d={d}、width={w}）渲染不出
    else if (ts.isJsxExpression(node) && node.expression && ts.isJsxElement(node.parent)) drawsText = true;
    // 现成的 HTML：里面有没有字这里看不见
    else if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'dangerouslySetInnerHTML') drawsText = true;
    if (!drawsText) ts.forEachChild(node, visit);
  };
  visit(el);
  return !drawsText;
}

/** 弱化色落在这个元素上时，这个元素是不是只有图标。是就回 true，不是就回一句原因 */
function holdsOnlyIcons(el: Element, sf: ts.SourceFile, icons: { names: Set<string>; namespaces: Set<string> }): true | string {
  // 自己就是图标的（图标库的组件，或者里面只画着图形的 svg）：弱化色写在它身上没事
  if (isIcon(el, sf, icons)) return true;
  if (ts.isJsxSelfClosingElement(el)) return `<${tagNameOf(sf, el)} /> 不是图标`;
  if (tagNameOf(sf, el) === 'svg') return 'svg 里不只是图形（有文字、画字的元素、花括号里的表达式，或者现成的 HTML）';
  for (const child of el.children) {
    if (ts.isJsxText(child)) {
      if (child.text.trim()) return '元素里写着字';
    } else if (isElement(child)) {
      if (!isIcon(child, sf, icons)) return `里面的 <${tagNameOf(sf, child)}> 不是图标`;
    } else if (ts.isJsxExpression(child)) {
      // {/* 注释 */} 这种只有注释的不算；有表达式的可能渲染出字
      if (child.expression) return '元素里有花括号里的表达式，可能渲染出字';
    } else return '元素里有认不出的子节点';
  }
  return true;
}

/** 一份源码里每一处弱化色的工具类：落在图标上，还是落在字上，还是认不出它落在哪 */
function weakUses(file: string, text: string): Use[] {
  const kind = /\.jsx?$/.test(file) ? ts.ScriptKind.JSX : file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const icons = iconImports(sf);
  const out: Use[] = [];
  const visit = (node: ts.Node): void => {
    if (isLiteralText(node) && WEAK_TEXT_CLASS.test(node.text)) {
      const base = { file, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 };
      let attr: ts.Node | undefined = node.parent;
      while (attr && !ts.isJsxAttribute(attr)) attr = attr.parent;
      if (!attr) {
        out.push({ ...base, verdict: '认不出', why: '弱化色不是写在 JSX 的 className 属性里（变量里、函数调用的参数里）' });
      } else {
        const name = attr.name.getText(sf);
        // 属性挂在「属性列表」上（JsxAttributes），属性列表才挂在开标签、自闭合标签上；带子节点的元素再往上一层才是它
        const holder: ts.Node | undefined = attr.parent?.parent;
        const owner: Element | undefined =
          holder && ts.isJsxSelfClosingElement(holder) ? holder : holder && ts.isJsxOpeningElement(holder) && ts.isJsxElement(holder.parent) ? holder.parent : undefined;
        if ((name === 'className' || name === 'class') && owner) {
          const holds = holdsOnlyIcons(owner, sf, icons);
          out.push(holds === true ? { ...base, verdict: '图标', why: '' } : { ...base, verdict: '文字', why: holds });
        } else {
          out.push({ ...base, verdict: '认不出', why: `弱化色写在 ${name} 属性里，不是 className` });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const describeUse = (u: Use): string => `${u.file} 第 ${u.line} 行：${u.verdict}——${u.why}`;

test('弱化文字色只出现在图标上：全门户的源码里，text-[var(--fg-3)] 这一类（含方括号属性 [color:var(--fg-3)] 的写法）不许用在字上', () => {
  const bad = sourceFiles().flatMap(([file, text]) => weakUses(file, text)).filter((u) => u.verdict !== '图标');
  assert.deepEqual(
    bad.map(describeUse),
    [],
    '弱化文字色落在字上（白底 3.95:1、卡片上 3.66:1，不到 4.5:1）——文字改用次级文字色 text-[var(--fg-2)]（实测 5.6–6.8:1）；确实只是图标的旁边带了字、或者确实是图标而这里认不出的，先改这份用例',
  );
});

test('校准：弱化色落在哪儿，这份用例按样本认——该报的报、只有图标的不报、注释里的不算', () => {
  const LUCIDE = "import { ChevronRight, KeyRound } from 'lucide-react';\n";
  const weak = (body: string, imports = LUCIDE): string[] => weakUses('样本.tsx', imports + body).map((u) => `${u.verdict}｜${u.why}`);
  const W = 'text-[var(--fg-3)]';
  // 该报的：落在字上
  const onText: Array<[string, string]> = [
    [`<span className="text-xs ${W}">待测</span>`, '文字｜元素里写着字'],
    [`<p className="mt-1 text-xs ${W}">{note || '处理中…'}</p>`, '文字｜元素里有花括号里的表达式，可能渲染出字'],
    [`<button onClick={cancel} className="text-xs ${W}">取消</button>`, '文字｜元素里写着字'],
    [`<div className={cond ? '${W}' : ''}>查询绑定状态…</div>`, '文字｜元素里写着字'],
    ["<p className={`mt-1 text-xs ${x ? '" + W + "' : ''}`}>大文件约需 1 分钟</p>", '文字｜元素里写着字'],
    [`<span className={cn('a', on && '${W}')}>已选文件.pdf</span>`, '文字｜元素里写着字'],
    [`<span className="a ${W}"><Note /></span>`, '文字｜里面的 <Note> 不是图标'],
    [`<span className="a ${W}"><svg><path d="M0 0" /><text>字</text></svg></span>`, '文字｜里面的 <svg> 不是图标'],
    [`<span className="a ${W}"><svg><path d="M0 0" />{label}</svg></span>`, '文字｜里面的 <svg> 不是图标'],
    [`<span className="a ${W}">箭头<ChevronRight size={14} /></span>`, '文字｜元素里写着字'],
    [`<span className="a ${W}">{<ChevronRight size={14} />}</span>`, '文字｜元素里有花括号里的表达式，可能渲染出字'],
    [`<span className="a !${W}">带感叹号的</span>`, '文字｜元素里写着字'],
    [`<span className="a hover:${W}">带条件前缀的</span>`, '文字｜元素里写着字'],
    [`<span className="a text-(--fg-3)">圆括号的写法</span>`, '文字｜元素里写着字'],
    [`<span className="a text-[color:var(--fg-3)]">写着 color 的</span>`, '文字｜元素里写着字'],
    [`<span className="a text-[var(--fg-3,gray)]">带回落值的</span>`, '文字｜元素里写着字'],
    [`<div className="text-xs ${W}">写在引号里的</div>`, '文字｜元素里写着字'],
    [`<div class="text-xs ${W}">写成 HTML 的 class 的</div>`, '文字｜元素里写着字'],
    [`<span className="a ${W}" />`, '文字｜<span /> 不是图标'],
    [`const cls = '${W}';\n<span className={cls}>文字</span>`, '认不出｜弱化色不是写在 JSX 的 className 属性里（变量里、函数调用的参数里）'],
    [`<span data-note="${W}">文字</span>`, '认不出｜弱化色写在 data-note 属性里，不是 className'],
    [`<span className="a ${W}"><KeyRound />和字</span>`, '文字｜元素里写着字'],
    [`<span className="a ${W}">{/* 说明 */}文字</span>`, '文字｜元素里写着字'],
    [`<span className="a [color:var(--fg-3)]">方括号里只写 color 的</span>`, '文字｜元素里写着字'],
    [`<span className="a ![-webkit-text-fill-color:var(--fg-3)]">方括号里写填充色的</span>`, '文字｜元素里写着字'],
    [`<svg className="a ${W}"><path d="M0 0" /><text>字</text></svg>`, '文字｜svg 里不只是图形（有文字、画字的元素、花括号里的表达式，或者现成的 HTML）'],
    [`<svg className="a ${W}"><path d="M0 0" />{label}</svg>`, '文字｜svg 里不只是图形（有文字、画字的元素、花括号里的表达式，或者现成的 HTML）'],
    [`<svg className="a ${W}"><g dangerouslySetInnerHTML={{ __html: "<text>字</text>" }} /></svg>`, '文字｜svg 里不只是图形（有文字、画字的元素、花括号里的表达式，或者现成的 HTML）'],
    [`<svg className="a ${W}"><path d="M0 0" /><tspan /></svg>`, '文字｜svg 里不只是图形（有文字、画字的元素、花括号里的表达式，或者现成的 HTML）'],
    [`<svg className="a ${W}"><foreignObject /></svg>`, '文字｜svg 里不只是图形（有文字、画字的元素、花括号里的表达式，或者现成的 HTML）'],
  ];
  for (const [body, expected] of onText) assert.deepEqual(weak(body), [expected], body);
  // 不该报的：只有图标
  const onIcon: string[] = [
    `<span className="flex items-center text-xs ${W}"><ChevronRight size={14} /></span>`,
    `<KeyRound size={13} strokeWidth={1.75} className="ml-2 shrink-0 ${W}" />`,
    `<span className="a ${W}">{/* 说明 */}<ChevronRight size={14} /></span>`,
    `<span className="a ${W}"><svg width="10" height="10"><path d="M0 0" /></svg></span>`,
    `<span className="a ${W}"><Icons.ChevronRight size={14} /></span>`,
    `<span className="a ${W}">\n  <ChevronRight size={14} />\n</span>`,
    `<svg width="10" className="a ${W}"><path d="M0 0" /></svg>`,
    `<svg className="a ${W}" width={w} height={h}><path d={d} fill="none" stroke="currentColor" strokeWidth={1.5} /></svg>`,
    `<svg className="a ${W}"><g><circle cx={cx} cy="2" r="1" /></g><defs><path id="a" d="M0 0" /></defs></svg>`,
    `<ChevronRight size={14} className="a ${W}"></ChevronRight>`,
  ];
  for (const body of onIcon) assert.deepEqual(weak(body, "import * as Icons from 'lucide-react';\n" + LUCIDE), ['图标｜'], body);
  assert.deepEqual(weak(`<Arrow size={14} className="a ${W}" />`, "import { ChevronRight as Arrow } from 'lucide-react';\n"), ['图标｜'], '换个名字引进来的，按引进以后的名字算');
  // 算不出的：没有从图标库引进来的组件不当图标
  assert.deepEqual(weak(`<span className="a ${W}"><ChevronRight size={14} /></span>`, ''), ['文字｜里面的 <ChevronRight> 不是图标'], '不是从图标库引进来的，不当图标');
  assert.deepEqual(weak(`<span className="a ${W}"><ChevronRight size={14} /></span>`, "import { ChevronRight } from './icons';\n"), ['文字｜里面的 <ChevronRight> 不是图标'], '从别的文件引进来的同名组件，不当图标');
  // 不算的：注释里的、不是弱化色的
  assert.deepEqual(weak(`// ${W}\n{/* ${W} */}\n/* ${W} */`), [], '注释里写的不算');
  assert.deepEqual(weak('<span className="text-xs text-[var(--fg-2)]">次级文字色</span>\n<span className="text-xs text-[var(--fg-33)]">别的变量</span>\n<span data-x="text- --fg-3">隔着空白的不算</span>'), [], '次级文字色、别的变量、隔了空白的都不算');
  assert.deepEqual(weak('<span className="a [background-color:var(--fg-3)]">底色</span>\n<span className="a [color:var(--fg-33)]">别的变量</span>'), [], '设底色的方括号属性、别的变量不算');
});
