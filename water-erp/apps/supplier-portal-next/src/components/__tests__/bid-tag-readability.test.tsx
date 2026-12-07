/**
 * 投标页面标签与提示条小字的对比度（本地票 136i）：标签 `.b-tag` 四个色调的文字色沿用一组浅色
 * （灰约 2.8:1、橙约 2.0:1、绿约 2.1:1、红约 2.6:1，要求 4.5:1）——详情页回执卡的「未签署」
 * 「重验签未通过（存档与签名不符）」这种整句标签读不清；提交页「检测到本地草稿」提示条里的小字
 * 显式用了弱化的辅助文字色，绿色底上只有 3.66:1。
 *
 * 改法：标签的文字统一用常规文字色（底色、边框仍按色调区分）；那一句小字去掉弱化色、继承提示条的常规文字色。
 * 页面带路由和接口，跑不了行为测试——用「读源码」守着：
 *  - 样式表：门户所有样式表、所有层（条件块里也算）里，给标签本身设文字颜色的只有基础类那一条，值是常规文字色、
 *    是顶层规则；四个色调的变体各有规则，底色和边框还在、四个两两不同；
 *  - 页面：标签的类名直接写在标签的 className 上，每一种结果（三元里每一支）都带着某个色调的变体类；标签自己不带带 ! 的文字颜色
 *    工具类、不带自带文字颜色的手写类、不写内联样式、不展开属性；全门户写到标签的源码文件都在清单里，清单里的文件中标签的类名只写在
 *    标签的 className 上（写成 HTML 的 class，放进现成的 HTML——dangerouslySetInnerHTML——里出现了，也算写到别处；地址——href、src——里
 *    放着一段样式的才算，文件名里碰巧有 b-tag 的不算）；
 *  - 提交页：草稿恢复提示条里面没有任何元素带自己的文字颜色、带透明度，不写内联样式，不在标签上写颜色。提示条里面 = 提示条组件的
 *    调用处、它自己的内容区、里面用到的本文件组件（包在 memo()、forwardRef() 里的、类组件、转了几道的），和顺着取值跟过去的本文件里的
 *    定义：放着元素的常量——带 as、satisfies 的，调本文件函数得来的，放在 state 里的，对象的一个属性（RECOVERY_NOTES.short），数组里的，
 *    在 if 的两支里赋值的；本文件的函数和对象上的方法，花括号里的和 title={…} 这种属性里的都跟（children、render 属性里的算花括号里的）。
 *    读不了的写法报「认不出」：类名经过变量、函数，属性展开，用 jsx()、createElement()、cloneElement() 造元素。从别的文件引入的组件、
 *    函数、常量读不到，和返回文字的调用（dayjs(…).format() 这些）一样不进去查、也不报；
 *    提示条组件根节点的类名里拼进去的字面部分不带带 ! 的文字颜色工具类、不带自带文字颜色的手写类、不写内联样式；
 *    外面再包着几层的（是本文件组件的，算它定义里包着 children 的那几层元素）只拦带 ! 的和给里面的元素设颜色的（*:、**:、[&_x]:；不带 !
 *    的压不过提示条根节点自己的文字色）、带透明度的、内联样式里改 --foreground 的，和类名在样式表里有给里面的元素设文字颜色、改
 *    --foreground 的规则的（.x * { color }、.x { --foreground: … }）；样式表里给提示条里面的元素设文字颜色的规则（.b-alert-body span
 *    { color }，和不带上下文、只按标签选的 span { color }）只许对着短标题和图标；
 *    它继承的是提示条根节点的文字色，而根节点上设文字颜色的规则里，常规文字色那一条是顶层规则、排在四个色调的规则之后（权重相同，
 *    写在后面才生效），放正文的容器自己不设文字颜色。
 *
 * 样式表先经共用的去注释，再按花括号配对切块（字符串里的不算；嵌套写的 & 换成完整的选择器，嵌套规则、条件块后面
 * 直接写的声明也算外层规则的），按规则看：只认管标签本身（或提示条根节点、正文容器）的那些规则——选择器最后一段里
 * 直接写着它的类名，或 :is()、:where()、:nth-child(… of S) 里写着（of 后面那一段套在 :is()、:not() 里的也算）；
 * :not()、:has() 里直接写的类、:has() 里面再嵌套的是说别的元素，伪元素上的颜色管的是生成的内容，都不算。
 * 规则里设的文字颜色按声明看（同名属性后者覆盖，设了 -webkit-text-fill-color 的以它为准，
 * 重新定义 --foreground 也算改文字颜色）。只有顶层规则之间的先后才是生效的先后——条件块里、分层里的规则照样列出来，
 * 但要求守着的那一条在顶层。属性名、类名里的转义（col\or、.b-t\61 g）按样式表的规矩换回原字再认。
 * 共用的去注释是按 TypeScript 的规矩写的、不认字符串：注释紧贴着字母、数字写的它不认，字符串里的斜杠星号会被当成
 * 注释的开头（下一个注释结尾在它外面时），左花括号紧挨着注释开头时整段会被当成 JSX 注释去掉——所以读每份样式表之前
 * 先把它去完注释的文本和按样式表的规矩去注释的结果比（两边都不留空白、字符串内容、注释、JSX 注释、整行的双斜杠），
 * 应当一字不差：对不上的、原文里字符串没收口（样式表的字符串不能跨行）的、去完还留着记号的，报「读不了」，不猜——
 * 认漏了会拿少了规则的文本去判断，认多了样式表就读不了，两头都拿样本校准。
 * 最后两条用例核对共用的那一份的规矩，那一份改了，这里会红。
 * 页面的类名从 TypeScript 的语法树上取：字符串、模板串、三元都列出所有结果，经过变量、函数调用的认不出。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { stripComments } from '../../lib/__tests__/helpers/strip-comments';

const SRC = new URL('../../', import.meta.url);
/** 门户里用到标签的源码文件（相对 src）：新增用标签的文件时在这里加一行 */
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
/** 是不是标签的类名：基础类，或某个变体 */
const isTagClassName = (name: string): boolean => name === 'b-tag' || /^b-tag--[\w-]+$/.test(name);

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

// ───────────── 样式表：原文里共用的去注释会认错的写法 ─────────────

type Spot = { line: number; what: string; snippet: string };

/** 第几个字符在第几行 */
const lineOfIndex = (text: string, index: number): number => text.slice(0, index).split('\n').length;
/** 这一位是不是共用的去注释会当成「注释开头」的斜杠星号：前面不是字母、数字、星号（与那一份同一条判法，最后一条用例拿样本对过） */
const commentStart = (text: string, i: number): boolean => text[i] === '/' && text[i + 1] === '*' && !/[A-Za-z0-9*]/.test(text[i - 1] ?? '');
/** 从 from 起找一段注释的结尾，回结尾下一位；找不到回 -1 */
const afterComment = (text: string, from: number): number => {
  const end = text.indexOf('*/', from + 2);
  return end < 0 ? -1 : end + 2;
};
/** 从 at 起是一段字符串的开头（引号）：回它在哪一位收口（收口的那个引号的下一位）。样式表的字符串不能跨行——
 *  转义的字符（引号、换行）不算，没到行尾就断了、或者到文件结尾都没收口的回 -1 */
function afterString(text: string, at: number): number {
  for (let i = at + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') i += 1;
    else if (ch === text[at]) return i + 1;
    else if (ch === '\n') return -1;
  }
  return -1;
}

/** 这一位是不是整行双斜杠注释的开头：行首（前面只有空格、制表符）的两个斜杠。样式表里这是语法错误，浏览器不认这一行 */
const lineSlashesStart = (text: string, i: number): boolean => {
  if (text[i] !== '/' || text[i + 1] !== '/') return false;
  return !/[^\s]/.test(text.slice(text.lastIndexOf('\n', i - 1) + 1, i));
};

/** 一份样式表按样式表的规矩整理成能互相比较的样子：空白不留，字符串只留一对引号（里面的内容不留），
 *  注释不留（紧挨着一对花括号的注释是 JSX 注释，连花括号一起不留），整行的双斜杠不留（共用的去注释最先去掉这种行）；
 *  每留一个字，记下它在原文里的下标。字符串没收口、注释到文件结尾没收口的，closed 为假——后面的字不一定是样式，也比不出东西来 */
function skeleton(text: string): { out: string; at: number[]; closed: boolean; openAt: number; unclosed: 'string' | 'comment' | null } {
  const kept: string[] = [];
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = afterString(text, i);
      if (end < 0) return { out: kept.join(''), at, closed: false, openAt: i, unclosed: 'string' };
      kept.push(ch, ch);
      at.push(i, end - 1);
      i = end - 1;
      continue;
    }
    if (commentStart(text, i)) {
      const end = afterComment(text, i);
      if (end < 0) return { out: kept.join(''), at, closed: false, openAt: i, unclosed: 'comment' };
      // 刚留了一个左花括号、这段注释的结尾又紧挨着右花括号：JSX 注释，连花括号一起不留
      if (text[end] === '}' && text[i - 1] === '{' && at[at.length - 1] === i - 1) {
        kept.pop();
        at.pop();
        i = end;
      } else i = end - 1;
      continue;
    }
    if (lineSlashesStart(text, i)) {
      const eol = text.indexOf('\n', i);
      if (eol < 0) break;
      i = eol - 1;
      continue;
    }
    if (ch === '\\') i += 1;
    else if (!/\s/.test(ch)) {
      kept.push(ch);
      at.push(i);
    }
  }
  return { out: kept.join(''), at, closed: true, openAt: -1, unclosed: null };
}

/** 原文第 index 个字符在哪一行：行号，和那一行的头几十个字 */
const spotAt = (text: string, index: number): Spot => {
  const line = lineOfIndex(text, index);
  return { line, what: '', snippet: (text.split('\n')[line - 1] ?? '').trim().slice(0, 70) };
};
/** 样式表原文经共用的去注释，和按样式表的规矩去注释比：两边都不留空白、字符串内容、注释、JSX 注释、整行的双斜杠，
 *  应当一字不差。对不上的地方就是它会吃掉规则的地方（认漏了，下面就是拿少了规则的文本在判断）：回原文里第一个对不上的字
 *  在哪一行、那一行写了什么。原文里字符串没收口、注释没收口的也比不出来（what 里写明） */
function eatenByStripper(raw: string, stripped: string): Spot | null {
  const truth = skeleton(raw);
  if (!truth.closed) return { ...spotAt(raw, truth.openAt), what: truth.unclosed === 'string' ? '字符串没收口（样式表的字符串不能跨行）' : '注释到文件结尾没收口' };
  const got = skeleton(stripped);
  const size = Math.min(truth.out.length, got.out.length);
  for (let k = 0; k < size; k++) {
    if (truth.out[k] === got.out[k]) continue;
    return spotAt(raw, truth.at[k]);
  }
  if (truth.out.length === got.out.length) return null;
  // 有一边先到头了：另一边多出来的第一个字（去完注释的文本行数不变，行号对得上原文）
  const [text, more] = truth.out.length > got.out.length ? [raw, truth] : [stripped, got];
  return spotAt(text, more.at[size]);
}

/** 去掉注释以后的文本里（字符串外）还留着注释记号的位置：注释紧贴着字母、数字写的时候，共用的去注释不认它 */
function leftoverMark(text: string): Spot | null {
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
    } else if (ch === '\\') i += 1; // 字符串外的反斜杠转义下一个字（和切块那一段同一个规矩）
    else if (ch === '"' || ch === "'") quote = ch;
    else if (text.startsWith('/*', i) || text.startsWith('*/', i)) {
      return { line: lineOfIndex(text, i), what: '', snippet: text.slice(Math.max(0, i - 24), i + 24).replace(/\s+/g, ' ') };
    }
  }
  return null;
}

const strippedCache = new Map<string, string>();
/** 一份样式表去掉注释以后的文本（行数与原文相同，行号对得上）。共用的去注释会吃掉它里面的规则、或者去完还留着记号的，报「读不了」 */
function stylesheet(file: string, url: URL): string {
  const cached = strippedCache.get(file);
  if (cached !== undefined) return cached;
  const raw = readFileSync(url, 'utf8');
  const stripped = stripComments(raw);
  const eaten = eatenByStripper(raw, stripped);
  if (eaten?.what) assert.fail(`${file} 第 ${eaten.line} 行：${eaten.what}（${eaten.snippet}）——后面的字不一定是样式，这份用例读不了`);
  assert.equal(
    eaten,
    null,
    `${file} 第 ${eaten?.line} 行：共用的去注释会吃掉这一行起的内容（${eaten?.snippet}）——它按 TypeScript 的规矩写、不认字符串：左花括号别紧挨着注释的开头写，字符串里别写斜杠星号，注释里别写整行的双斜杠。这份用例读不了`,
  );
  const mark = leftoverMark(stripped);
  assert.equal(mark, null, `${file} 第 ${mark?.line} 行：注释紧贴着字母、数字写（${mark?.snippet}），共用的去注释认不出它、去完还留着记号，这份用例读不了`);
  strippedCache.set(file, stripped);
  return stripped;
}

// ───────────── 样式表：按规则看 ─────────────

/** 按分隔符切几段，括号（圆括号、方括号）里面的不算，反斜杠转义的字不算 */
function splitTopLevel(text: string, isSeparator: (ch: string) => boolean): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < text.length; i++) {
    // 反斜杠转义下一个字（.b-t\61 g 里那个空格不是分隔符）：原样带过去
    const escaped = /^\\(?:[0-9a-fA-F]{1,6}[ \t\n\r\f]?|[\s\S])/.exec(text.slice(i));
    if (escaped) {
      current += escaped[0];
      i += escaped[0].length - 1;
      continue;
    }
    const ch = text[i];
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
/** 字符串里第一个顶层的这个字符在哪（方括号、圆括号里面的不算）；找不到回 -1 */
function topLevelIndex(text: string, ch: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && c === ch) return i;
  }
  return -1;
}

/** :nth-child(… of S)、:nth-last-child(… of S) 的括号里有没有顶层的 of 这个词（of 后面写的是这个元素自己） */
function hasOfKeyword(text: string, open: number): boolean {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']') {
      depth -= 1;
      if (depth === 0) return false;
    } else if (depth === 1 && /^of(?![\w-])/.test(text.slice(i)) && !/[\w-]$/.test(text.slice(0, i))) return true;
  }
  return false;
}

/** 一段复合选择器（没有组合符）里，管到元素本身的那些类名；后面带着伪元素（::before 这些）的回 null——那管的是生成的内容，
 * 不是元素自己的文字。:is()、:where() 里写的类也算（说的是这个元素自己），:nth-child(… of S)、:nth-last-child(… of S) 里
 * of 后面写的也算——这一段套在 :is()、:where()、:not() 里的也算（:not(:nth-child(2n of S)) 管的是 S 里不排在偶数位的那些）；
 * :not()、别的括号里直接写的类不算，:has() 里面写的、再嵌套的都不算（说的是别的元素） */
function ownClasses(compound: string): string[] | null {
  const names: string[] = [];
  /** 每一层括号里要不要算类名 */
  const inside: boolean[] = [];
  /** 每一层括号是不是 :has() 的 */
  const hasParens: boolean[] = [];
  /** 套在 :has() 里面的层数：里面写的都是别的元素 */
  let hasDepth = 0;
  /** 刚读到的是 :is、:where——它后面那对括号里的是说这个元素自己 */
  let listParens = false;
  /** 刚读到的是 :has——它后面那对括号里的是别的元素 */
  let has = false;
  /** 刚读到的是 :nth-child、:nth-last-child——它后面那对括号里 of 后面的是说这个元素自己 */
  let nthOf = false;
  for (let i = 0; i < compound.length; i++) {
    const ch = compound[i];
    if (ch === '[') {
      const end = compound.indexOf(']', i + 1);
      if (end < 0) break;
      i = end;
      continue;
    }
    // :is()、:where() 嵌在别的括号里（:not(:is(…))）时，里面写的类说的是别的元素，不算；of 后面那一段说的是这个元素自己
    // （它得是这个元素），套在 :is()、:not() 里的也一样管得到它
    if (ch === '(') {
      const ofList = nthOf && hasOfKeyword(compound, i);
      inside.push(hasDepth === 0 && (ofList || (listParens && (inside.length === 0 || inside[inside.length - 1]))));
      hasParens.push(has);
      if (has) hasDepth += 1;
      listParens = false;
      has = false;
      nthOf = false;
      continue;
    }
    if (ch === ')') {
      inside.pop();
      if (hasParens.pop()) hasDepth -= 1;
      continue;
    }
    if (ch === ':') {
      const m = /^(::?[\w-]+)/.exec(compound.slice(i));
      if (!m) continue;
      if (m[1].startsWith('::') || /^:(before|after|first-line|first-letter)$/i.test(m[1])) return null;
      listParens = /^:(is|where)$/i.test(m[1]);
      has = /^:has$/i.test(m[1]);
      nthOf = /^:nth-(?:last-)?child$/i.test(m[1]);
      i += m[1].length - 1;
      continue;
    }
    if (ch === '.') {
      const m = /^(?:\\[0-9a-fA-F]{1,6}[ \t\n\r\f]?|\\[\s\S]|[-\w])+/.exec(compound.slice(i + 1));
      if (!m) continue;
      if (!inside.length || inside[inside.length - 1]) names.push(unescapeCss(m[0]));
      i += m[0].length;
    }
  }
  return names;
}

type Layer = { head: string; at: boolean };

/** 嵌套写的选择器换成完整的：&（写在前面或后面）换成外面那条规则的选择器；不带 & 的是外面那条规则的子孙。
 *  外面没有普通规则的（最外层，或者只在条件块里）原样 */
function expand(h: string, layers: Layer[]): string {
  let style: string | undefined;
  for (let k = layers.length - 1; k >= 0; k--) {
    if (!layers[k].at) { style = layers[k].head; break; }
  }
  if (style === undefined) return h;
  const outer = byComma(style);
  return (h.includes('&') ? outer.map((p) => h.replace(/&/g, p)) : outer.map((p) => `${p} ${h}`)).join(', ');
}

type Block = { head: string; body: string; /** 外面套了几层 @ 开头的块（条件、分层）——0 是顶层 */ depth: number; /** 选择器所在的行 */ line: number };

/** 样式表按花括号配对切块：每一块是它的选择器（或 @ 开头的语句）、块里直接写的声明、外面套了几层条件块、所在的行。
 * 字符串里的花括号不算；花括号配不上对直接报错。嵌在普通规则里的条件块，块里直接写的声明算在那条规则头上；
 * 嵌套写的规则（& 开头的）换成完整的选择器，算它自己的一条；嵌套规则、条件块的后面直接写的声明（前面没有分号，
 * CSS 里合法）也算外层规则的 */
function cssBlocks(file: string, text: string): Block[] {
  const out: Block[] = [];
  const layers: Layer[] = [];
  const bodies: string[] = [];
  const lines: number[] = [];
  let head = '';
  let headLine = 0;
  let line = 1;
  let quote = '';
  const put = (piece: string) => {
    if (!head.trim() && piece.trim()) headLine = line;
    head += piece;
    if (bodies.length) bodies[bodies.length - 1] += piece;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && i + 1 < text.length) { put(text.slice(i, i + 2)); i += 1; continue; }
      if (ch === quote) quote = '';
      if (ch === '\n') line += 1;
      put(ch);
      continue;
    }
    if (ch === '\\') { put(text.slice(i, i + 2)); i += 1; continue; } // 字符串外的反斜杠转义下一个字（转义的引号是个标识符，不是字符串的开头）
    if (ch === '"' || ch === "'") { quote = ch; put(ch); continue; }
    if (ch === '{') {
      const h = head.trim();
      // 嵌套写的选择器、@ 语句的开头不留在外层规则的声明里：它后面直接写的声明（前面没有分号，CSS 里合法）才认得出来
      if (bodies.length) bodies[bodies.length - 1] = bodies[bodies.length - 1].slice(0, bodies[bodies.length - 1].length - head.length);
      layers.push({ head: expand(h, layers), at: h.startsWith('@') });
      bodies.push('');
      lines.push(headLine);
      head = '';
      continue;
    }
    if (ch === '}') {
      const closing = layers.pop();
      assert.ok(closing, `${file} 第 ${line} 行：多一个右花括号`);
      const body = bodies.pop() ?? '';
      const atDepth = layers.filter((l) => l.at).length;
      const ruleLine = lines.pop() ?? 0;
      head = '';
      if (!closing.at) {
        out.push({ head: closing.head, body, depth: atDepth, line: ruleLine });
        continue;
      }
      // 条件块自己不算规则；嵌在普通规则里、块里直接写了声明的，声明算在那条规则头上
      const owner = [...layers].reverse().find((l) => !l.at);
      if (declarations(body).size > 0 && owner) out.push({ head: owner.head, body, depth: atDepth, line: ruleLine });
      continue;
    }
    if (ch === ';') { put(ch); head = ''; continue; } // 分号以后才是下一条的选择器（嵌套写在规则里的也一样）：分号本身留在声明里
    if (ch === '\n') line += 1;
    put(ch);
  }
  assert.equal(layers.length, 0, `${file}：花括号配不上对，少 ${layers.length} 个右花括号`);
  return out;
}

/** 样式表里标识符的转义换回原字：反斜杠后面 1–6 位十六进制（可以再跟一个空白）是那个码位，后面是别的字就是那个字
 *  （col\\or 就是 color，.b-t\\61 g 就是 .b-tag）。只用来认属性名、类名；切块、比结果那两段照旧按原字走 */
function unescapeCss(text: string): string {
  return text.replace(/\\([0-9a-fA-F]{1,6})[ \t\n\r\f]?|\\([\s\S])/g, (_whole: string, hex: string | undefined, ch: string | undefined): string => {
    if (ch !== undefined) return ch;
    const code = parseInt(hex ?? '', 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

/** 规则体里的声明：属性名（小写，转义换回原字）→ 值。按分号切（括号里的分号不算），同名属性后者覆盖、带 !important 的压过后写的。
 *  字符串里的分号照切（宁可多认出一条颜色，也不漏） */
function declarations(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of splitTopLevel(body, (ch) => ch === ';')) {
    const m = p.trim().match(/^((?:\\[0-9a-fA-F]{1,6}[ \t\n\r\f]?|\\[\s\S]|[-\w])+)\s*:\s*([\s\S]*)$/);
    if (!m) continue;
    const key = unescapeCss(m[1]).toLowerCase();
    const value = m[2].trim();
    // 同名后者覆盖，除非前一条带 !important 而后一条不带
    const important = (v: string): boolean => /!\s*important/i.test(v);
    if (!out.has(key) || important(value) || !important(out.get(key) ?? '')) out.set(key, value);
  }
  return out;
}

const blocksCache = new Map<string, Block[]>();
/** 一份样式表切成块（同一份只切一次） */
function blocksOf(file: string, url: URL): Block[] {
  let blocks = blocksCache.get(file);
  if (!blocks) {
    blocks = cssBlocks(file, stylesheet(file, url));
    blocksCache.set(file, blocks);
  }
  return blocks;
}
/** 门户所有样式表切成块，按文件路径排：[文件, 块] */
const allBlocks = (): Array<[string, Block]> => sourceFiles(['.css']).flatMap(([file, url]) => blocksOf(file, url).map((b): [string, Block] => [file, b]));

/** 一条给某类元素设了文字颜色的规则 */
type ColorRule = {
  file: string;
  head: string;
  line: number;
  color?: string;
  fill?: string;
  /** 规则里重新定义了 --foreground（常规文字色取的是它）时的值 */
  foreground?: string;
  important: boolean;
  depth: number;
};

/** 门户所有样式表里，给「选择器最后一段里带着 isOwn 认得的类名」的元素设文字颜色的规则，按出现的先后（样式表之间按路径排） */
function colorRulesOn(isOwn: (className: string) => boolean): ColorRule[] {
  const out: ColorRule[] = [];
  for (const [file, block] of allBlocks()) {
    if (block.head.startsWith('@') || !byComma(block.head).some((part) => (ownClasses(subjectOf(part)) ?? []).some(isOwn))) continue;
    const props = declarations(block.body);
    const color = props.get('color');
    const fill = props.get('-webkit-text-fill-color');
    const foreground = props.get('--foreground');
    const listed = color !== undefined || fill !== undefined || foreground !== undefined;
    if (!listed) continue; // 不设文字颜色：与这里无关
    out.push({
      file,
      head: block.head,
      line: block.line,
      color,
      fill,
      foreground,
      important: [color, fill, foreground].some((v) => v !== undefined && /!\s*important/i.test(v)),
      depth: block.depth,
    });
  }
  return out;
}
/** 文字实际用的颜色：设了 -webkit-text-fill-color 的话用它（它盖过 color）；带不带 !important 不改变颜色 */
const effective = (r: ColorRule): string | undefined => (r.fill ?? r.color)?.replace(/!\s*important/i, '').trim();
/** 一条规则写到报错的话里的样子 */
const describe = (r: ColorRule): string =>
  `${r.file} 第 ${r.line} 行 ${r.head} {${r.color === undefined ? '' : ` color: ${r.color};`}${r.fill === undefined ? '' : ` -webkit-text-fill-color: ${r.fill};`}${
    r.foreground === undefined ? '' : ` --foreground: ${r.foreground};`
  } }`;

test('样式：给标签设文字颜色的只有基础类那一条，用常规文字色（哪个样式表都算，但要是顶层规则）', () => {
  const rules = colorRulesOn(isTagClassName);
  assert.deepEqual(
    rules.map((r) => [r.head, effective(r), r.foreground, r.depth]),
    [['.b-tag', 'var(--foreground)', undefined, 0]],
    `给标签本身设文字颜色的只有基础类那一条，值是常规文字色、不改它取的变量、是顶层规则（挪进条件块、分层里就不算）——实际：${
      rules.map(describe).join('；') || '一条也没有'
    }`,
  );
});

/** 等于没写颜色的值 */
const NOTHING = /^(?:none|transparent|initial|inherit|unset|revert|revert-layer)$/i;
/** 合并后的几条规则里，底色、边框色的属性还在：简写、拆开写都认 */
const hasBackground = (props: Map<string, string>): boolean => [...props].some(([k, v]) => /^(?:background|background-color)$/.test(k) && !NOTHING.test(v));
const hasBorderColor = (props: Map<string, string>): boolean => [...props].some(([k, v]) => /^border(?:-(?:top|right|bottom|left))?(?:-color)?$/.test(k) && !NOTHING.test(v));

test('样式：四个色调的变体各有规则，底色和边框照旧按色调区分（嵌套写在基础类里也算）', () => {
  /** 每个色调的底色、边框色 */
  const looks: string[] = [];
  for (const tone of TAG_TONES) {
    // 顶层的规则按先后合并，同名属性写在后面的生效
    const props = new Map(allBlocks().filter(([, b]) => b.depth === 0 && byComma(b.head).includes(`.b-tag--${tone}`)).flatMap(([, b]) => [...declarations(b.body)]));
    assert.ok(props.size > 0, `${tone} 的变体规则还在（顶层）`);
    assert.ok(hasBackground(props), `${tone} 的底色还在——色调靠底色区分`);
    assert.ok(hasBorderColor(props), `${tone} 的边框色还在`);
    looks.push(JSON.stringify([...props].filter(([k, v]) => !NOTHING.test(v) && (/^(?:background|background-color)$/.test(k) || /^border(?:-(?:top|right|bottom|left))?(?:-color)?$/.test(k)))));
  }
  // 文字统一成常规文字色以后，色调只靠底色和边框区分：四个要两两不同
  assert.equal(new Set(looks).size, TAG_TONES.length, '四个色调的底色、边框两两不同——都改成同一种，标签就分不出色调了');
});

// ───────────── 页面：语法树 ─────────────

const trees = new Map<string, ts.SourceFile>();
/** 源码文件的语法树（同一份只解析一次）：扩展名决定按哪种语法解析 */
function tree(file: string): ts.SourceFile {
  let sf = trees.get(file);
  if (!sf) {
    const url = new URL(file, SRC);
    assert.ok(existsSync(url), `清单里的文件不在了：${file}——文件挪了位置，就把清单里的路径改成新的`);
    const kind = /\.(?:js|jsx|mjs|cjs)$/.test(file) ? ts.ScriptKind.JSX : file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    sf = ts.createSourceFile(file, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, true, kind);
    trees.set(file, sf);
  }
  return sf;
}
const lineOf = (sf: ts.SourceFile, node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
/** 字符串字面量、不带表达式的模板串、模板串的各段字面 */
const isLiteralText = (node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateHead | ts.TemplateMiddle | ts.TemplateTail =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
const isElement = (node: ts.Node): node is ts.JsxOpeningElement | ts.JsxSelfClosingElement => ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node);
const tagNameOf = (sf: ts.SourceFile, el: ts.JsxElement | ts.JsxSelfClosingElement): string => (ts.isJsxSelfClosingElement(el) ? el.tagName : el.openingElement.tagName).getText(sf);

/** className 的取值：字符串、模板串、三元——列出所有可能的结果。经过变量、函数调用、拼接的认不出，结果是 null */
function classLists(expr: ts.Expression, used: Set<ts.Node>): Array<string | null> {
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
      // 表达式后面、下一段前面的那一段字面也是类名的一部分
      const literal = span.literal.text;
      out = out.flatMap((prefix) => options.map((part) => (prefix === null || part === null ? null : prefix + part + literal)));
    }
    return out;
  }
  return [null];
}

/** 一个属性取值里写着的那几段字面：字符串、模板串的各段、括号里包着的、加号连起来的各段。别的写法不算 */
function literalPieces(expr: ts.Node | undefined): string[] {
  if (!expr) return [];
  if (isLiteralText(expr)) return [expr.text];
  if (ts.isJsxExpression(expr) || ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr)) return literalPieces(expr.expression);
  if (ts.isTemplateExpression(expr)) return [expr.head.text, ...expr.templateSpans.map((span) => span.literal.text)];
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) return [...literalPieces(expr.left), ...literalPieces(expr.right)];
  return [];
}
/** 地址（href、src）里是不是放着一段样式：样式表的地址（<link> 的）、data:text/css，或者带着花括号 */
const LOOKS_LIKE_CSS = /data:text\/css|[{]/i;
/** 一个 JSX 元素上 className 的每一种结果；没写 className 的按空算。用到的字面量记进 used */
function classNamesOf(sf: ts.SourceFile, node: ts.JsxOpeningElement | ts.JsxSelfClosingElement, used: Set<ts.Node>): Array<string | null> {
  const attr = node.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === 'className');
  const init = attr?.initializer;
  if (!init) return [''];
  if (ts.isStringLiteral(init)) return classLists(init, used);
  return ts.isJsxExpression(init) && init.expression ? classLists(init.expression, used) : [null];
}
const hasStyleAttribute = (sf: ts.SourceFile, node: ts.JsxOpeningElement | ts.JsxSelfClosingElement): boolean =>
  node.attributes.properties.some((p) => ts.isJsxAttribute(p) && p.name.getText(sf) === 'style');
/** 写着类名、现成的 HTML、内嵌文档的几个属性：这些里面出现了标签的类名才算用到标签（别的属性——data-*、title、aria-*——里写了的
 *  不是类名）；地址 href、src 另算——里面放着一段样式的才算 */
const CLASS_BEARING_ATTR = new Set(['className', 'class', 'dangerouslySetInnerHTML', 'href', 'src', 'srcDoc']);
/** 隔着这些也算直接放在那个位置上：括号、三元、!、as、satisfies、&&、||、?? */
const passesThrough = (node: ts.Node): boolean =>
  ts.isParenthesizedExpression(node) || ts.isConditionalExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ||
  (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind));
/** 这个表达式放在什么位置上。会渲染出元素的位置（'render'）：JSX 的子表达式（花括号里的；隔着括号、三元、!、as、satisfies、&&、||、?? 的也算；
 *  空片 <>…</> 里的也一样），或者名叫 children、render 的属性的值。别的属性的值是 'attr' */
function positionOf(sf: ts.SourceFile, node: ts.Expression): 'render' | 'attr' | undefined {
  let inner: ts.Node = node;
  for (let up: ts.Node | undefined = node.parent; up; up = up.parent) {
    if (passesThrough(up) && !(ts.isConditionalExpression(up) && up.condition === inner)) {
      inner = up;
      continue;
    }
    if (ts.isJsxExpression(up) && up.expression === inner) {
      const owner = up.parent;
      if (ts.isJsxAttribute(owner)) return /^(?:children|render)$/.test(owner.name.getText(sf)) ? 'render' : 'attr';
      return ts.isJsxElement(owner) || ts.isJsxFragment(owner) ? 'render' : undefined;
    }
    return undefined;
  }
  return undefined;
}

/** 一个文件里所有写到标签的 JSX 元素：在第几行、类名的每一种结果、带没带内联样式、有没有展开属性。used 是被这些 className 用到的字面量 */
type TagElement = { line: number; outcomes: Array<string | null>; styled: boolean; spread: boolean };
function tagElements(file: string): { found: TagElement[]; used: Set<ts.Node> } {
  const sf = tree(file);
  const used = new Set<ts.Node>();
  const found: TagElement[] = [];
  const visit = (node: ts.Node) => {
    if (isElement(node)) {
      const outcomes = classNamesOf(sf, node, used);
      if (outcomes.some((o) => o !== null && mentionsTagClass(o)) || mentionsTagClass(node.getText(sf))) {
        found.push({ line: lineOf(sf, node), outcomes, styled: hasStyleAttribute(sf, node), spread: node.attributes.properties.some(ts.isJsxSpreadAttribute) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { found, used };
}

test('页面：标签都带着色调的变体类，自己不带带 ! 的文字颜色工具类和自带颜色的手写类、不写内联样式、不展开属性（三元里每一种结果都要查）', () => {
  let total = 0;
  // 样式表里自己带文字颜色的手写类
  const ownColor = classesWithOwnColor();
  for (const file of TAG_FILES) {
    for (const { line, outcomes, styled, spread } of tagElements(file).found) {
      total += 1;
      for (const outcome of outcomes) {
        assert.ok(outcome !== null, `${file} 第 ${line} 行：标签的类名认不出（只认字符串、模板串和三元）——把类名直接写在标签上，或者先改这份用例`);
        const classes = outcome.split(/\s+/).filter(Boolean);
        if (classes.includes('b-tag')) {
          assert.ok(classes.some((c) => /^b-tag--[\w-]+$/.test(c)), `${file} 第 ${line} 行：标签没带色调的变体类（${outcome}）`);
        }
        // 不带 ! 的文字色工具类压不过 .b-tag 自己那条规则（它没进分层），带了 ! 的压得过
        const forced = textColorClasses(outcome, true);
        assert.deepEqual(forced, [], `${file} 第 ${line} 行：标签自己带了带 ! 的文字颜色工具类（${forced.join(' ')}）——会盖过样式里的常规文字色`);
        // 手写的类自己带文字颜色的也会盖过去（标签自己的基础类不在此：它的颜色、先后由样式那两条用例守着）
        const toned = classes.filter((c) => c !== 'b-tag' && ownColor.has(c));
        assert.deepEqual(toned, [], `${file} 第 ${line} 行：标签自己带了自带文字颜色的手写类（${toned.join(' ')}）——会盖过样式里的常规文字色`);
      }
      assert.ok(!styled, `${file} 第 ${line} 行：标签上写了内联样式——会盖过样式里的常规文字色`);
      assert.ok(!spread, `${file} 第 ${line} 行：标签上展开了属性（{...}）——里面的类名、样式这份用例认不出`);
    }
  }
  assert.ok(total > 0, '清单里至少有一个文件用到标签');
});

test('页面：标签的类名直接写在标签的 className 上（不经过变量、常量、函数）', () => {
  for (const file of TAG_FILES) {
    const sf = tree(file);
    const { used } = tagElements(file);
    const elsewhere: number[] = [];
    const visit = (node: ts.Node) => {
      // 别的属性（data-*、title、aria-* 这些）里写着标签的类名不是类名；写着类名、现成的 HTML 的那几个里面写了的算
      const attrName = ts.isJsxAttribute(node) ? node.name.getText(sf) : '';
      if (attrName && !CLASS_BEARING_ATTR.has(attrName)) return;
      // 地址里放着一段样式的才算（<link> 的样式表、data:text/css…）；文件名里碰巧有 b-tag 的不算
      if (attrName === 'href' || attrName === 'src') {
        const init = (node as ts.JsxAttribute).initializer;
        const address = literalPieces(init).join('');
        if (init && LOOKS_LIKE_CSS.test(address) && mentionsTagClass(address)) elsewhere.push(lineOf(sf, init));
        return;
      }
      if (isLiteralText(node) && mentionsTagClass(node.text) && !used.has(node)) elsewhere.push(lineOf(sf, node));
      ts.forEachChild(node, visit);
    };
    visit(sf);
    assert.deepEqual(
      elsewhere,
      [],
      `${file}：有标签的类名不是直接写在标签的 className 上（第 ${elsewhere.join('、')} 行）——注释里提到的不算；确实要写在别处的（比如查询用的选择器），先改这份用例`,
    );
  }
});

/** 语法树里写着标签类名的字面量：字符串、模板串的各段、正则。注释不算，别的属性里写着的（data-testid="b-tag"）、
 *  地址里只是文件名带着 b-tag 的（href="/help/b-tag.html"）也不算 */
function mentionsTagInTree(sf: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttribute(node) && !CLASS_BEARING_ATTR.has(node.name.getText(sf))) return;
    if (ts.isJsxAttribute(node) && (node.name.getText(sf) === 'href' || node.name.getText(sf) === 'src')) {
      const address = literalPieces(node.initializer).join('');
      if (LOOKS_LIKE_CSS.test(address) && mentionsTagClass(address)) found = true;
      return;
    }
    if (isLiteralText(node) || ts.isRegularExpressionLiteral(node)) {
      if (mentionsTagClass(node.text)) found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

test('清单没有漏：全门户写到标签的源码文件都在上面那份清单里', () => {
  const files = sourceFiles(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
    .filter(([file]) => mentionsTagInTree(tree(file)))
    .map(([file]) => file);
  assert.deepEqual(files, TAG_FILES, '清单与全门户写到标签的文件对不上（多出来的从清单里删掉，少掉的加进去）');
});

// ───────────── 提交页：草稿恢复提示条 ─────────────

const SIZE_NAME = /^(?:xs|sm|base|lg|xl|\d?xl)$/;
const ALIGN_NAME = /^(?:left|center|right|justify|start|end|nowrap|wrap|balance|pretty|ellipsis|clip|truncate)$/;
/** 等于继承的颜色 */
const INHERITS = /^(?:current|inherit|currentcolor|unset|revert|revert-layer)$/i;
const isLength = (value: string): boolean => /^(?:[\d.]+(?:[a-z%]+)?|calc\(.+\)|min\(.+\)|max\(.+\)|clamp\(.+\))$/.test(value);

/** 去掉条件前缀以后的那一段：方括号、圆括号外面的冒号前面都是前缀（sm:、hover:、[&:hover]:、@md:） */
function withoutVariants(token: string): string {
  for (;;) {
    const colon = topLevelIndex(token, ':');
    if (colon < 0) return token;
    token = token.slice(colon + 1);
  }
}

/** text- 后面那一段是不是文字颜色。方括号、圆括号里写着 color、-webkit-text-fill-color 的是；不写类型的那一种，变量按颜色算
 *  （text-[var(--x)]、text-(--x)），长度是字号（text-[12px]、text-[calc(…)]、text-[12px]/5）。颜色的名字、色值是；
 *  字号、对齐、换行、文字阴影、描边、带行高修饰符的（text-xs/4）不是，等于继承的（text-current）也不是 */
function isTextColorUtility(rest: string): boolean {
  if (rest.startsWith('[') || rest.startsWith('(')) {
    const inner = rest.slice(1, rest.indexOf(rest[0] === '[' ? ']' : ')'));
    const colon = topLevelIndex(inner, ':');
    if (colon >= 0) {
      const kind = inner.slice(0, colon).trim().toLowerCase();
      if (kind !== 'color' && kind !== '-webkit-text-fill-color') return false; // [length:12px]、[font-family:…] 这些不是文字颜色
      return !INHERITS.test(inner.slice(colon + 1).trim());
    }
    if (inner.startsWith('--')) return true;
    const slash = topLevelIndex(inner, '/');
    if (slash >= 0 && isLength(inner.slice(0, slash))) return false;
    return !isLength(inner) && !INHERITS.test(inner);
  }
  const named = rest.slice(0, rest.indexOf('/') >= 0 ? rest.indexOf('/') : undefined);
  return named !== '' && !SIZE_NAME.test(named) && !ALIGN_NAME.test(named) && !INHERITS.test(named) && !named.startsWith('shadow') && !named.startsWith('stroke');
}

/** 类名里设文字颜色的工具类：text- 开头的，和不带前缀的方括号任意属性（[color:…]、[-webkit-text-fill-color:…]）。
 *  ! 可以写在最前面、条件前缀的前后、最后，认不出的 text- 开头的写法一律当成颜色（宁可多报）；onlyImportant 只留带 ! 的 */
function textColorClasses(outcome: string, onlyImportant = false): string[] {
  const out: string[] = [];
  for (const raw of outcome.split(/\s+/).filter(Boolean)) {
    let utility = raw;
    let important = false;
    for (let round = 0; round < 2; round++) {
      for (;;) {
        if (utility.startsWith('!')) { important = true; utility = utility.slice(1); continue; }
        if (utility.endsWith('!')) { important = true; utility = utility.slice(0, -1); continue; }
        break;
      }
      utility = withoutVariants(utility);
    }
    // 不带 text- 前缀的方括号任意属性（[color:var(--fg-3)]、[-webkit-text-fill-color:var(--fg-3)]）也设文字颜色
    if (utility.startsWith('[')) {
      if (onlyImportant && !important) continue;
      if (isTextColorUtility(utility)) out.push(raw);
      continue;
    }
    if (!utility.startsWith('text-') || (onlyImportant && !important)) continue;
    if (isTextColorUtility(utility.slice(5))) out.push(raw);
  }
  return out;
}

/** 函数、类、方法：引用它的名字不会被渲染成元素 */
const isFunctionLike = (node: ts.Node): boolean =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node) ||
  ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
const LOGICAL = [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken];
const ASSIGNMENT = [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken];
/** 一个 JSX 元素（开标签，或者自闭合的那个） */
type El = ts.JsxOpeningElement | ts.JsxSelfClosingElement;
/** 用调用造元素、改元素的那几个：jsx()、jsxs()、_jsx()、createElement()、cloneElement()（带不带 React. 前缀都算） */
const MAKERS = /(?:^|\.)(?:_?jsxs?|createElement|cloneElement)$/;
/** 括号、as、satisfies、! 包着的：里面那个表达式 */
const peel = (node: ts.Node): ts.Node => {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
  return node;
};

/** 这个节点的值往外流：它是一个声明的初始值、对象的属性值（{ X } 这种简写的也算）、赋值的右边、返回值、箭头函数的值，括号、as、satisfies、!
 *  包着的，展开（...X）出来的，数组的元素，条件、与或的两边，调用的参数，或者取属性、取下标的那个对象（RECOVERY_NOTES.short 的
 *  RECOVERY_NOTES）。比较的两边、条件、下标、模板串里的不算 */
function flowsOut(node: ts.Node): boolean {
  const p = node.parent;
  if (!p) return false;
  if (ts.isVariableDeclaration(p)) return p.initializer === node;
  if (ts.isPropertyAssignment(p)) return p.initializer === node;
  if (ts.isReturnStatement(p)) return p.expression === node;
  if (ts.isArrowFunction(p)) return p.body === node;
  if (ts.isSpreadElement(p)) return p.expression === node;
  if (ts.isSpreadAssignment(p)) return p.expression === node;
  if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p)) return p.expression === node;
  if (ts.isArrayLiteralExpression(p)) return true;
  if (ts.isShorthandPropertyAssignment(p)) return p.name === node;
  if (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) return p.expression === node;
  if (ts.isConditionalExpression(p)) return node !== p.condition;
  if (ts.isBinaryExpression(p)) return LOGICAL.includes(p.operatorToken.kind) || (ASSIGNMENT.includes(p.operatorToken.kind) && p.right === node);
  if (ts.isCallExpression(p) || ts.isNewExpression(p)) return p.arguments?.includes(node as ts.Expression) ?? false;
  return false;
}

/** 本文件里的定义：名字 → 定义它的节点。function X、class X 是声明本身（只有签名、没有函数体的不算）；const X = … 是等号右边那段
 *  （解构出来的每一项也算，值从那段里来）；x = … 赋值是右边那段。只按名字对，不看作用域；从别的文件引入的不在里面 */
function localDefinitions(sf: ts.SourceFile): Map<string, ts.Node[]> {
  const out = new Map<string, ts.Node[]>();
  const add = (name: ts.Identifier | undefined, node: ts.Node | undefined): void => {
    if (!name || !node) return;
    const list = out.get(name.text) ?? [];
    if (!list.includes(node)) list.push(node);
    out.set(name.text, list);
  };
  /** 解构出来的名字：[a, b] = …、{ a, b: { c } } = … 里的每一项 */
  const bind = (pattern: ts.BindingName, init: ts.Expression): void => {
    if (ts.isIdentifier(pattern)) return add(pattern, init);
    for (const el of pattern.elements) if (ts.isBindingElement(el)) bind(el.name, init);
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name && (ts.isClassDeclaration(node) || node.body)) add(node.name, node);
    else if (ts.isVariableDeclaration(node) && node.initializer) bind(node.name, node.initializer);
    else if (ts.isBinaryExpression(node) && ASSIGNMENT.includes(node.operatorToken.kind) && ts.isIdentifier(node.left)) add(node.left, node.right);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** 取的是哪个属性（RECOVERY_NOTES.short、RECOVERY_NOTES["short"]）：对象是本文件里的对象字面量（或者就写在这儿）时，是对象里那一项
 *  （属性赋值、方法）。认不出回 undefined——这时整个对象都进去查 */
function memberInit(node: ts.PropertyAccessExpression | ts.ElementAccessExpression, definitions: Map<string, ts.Node[]>): ts.Node | undefined {
  const object = peel(node.expression);
  const literals: ts.ObjectLiteralExpression[] = [];
  if (ts.isObjectLiteralExpression(object)) literals.push(object);
  else if (ts.isIdentifier(object)) {
    for (const def of definitions.get(object.text) ?? []) if (ts.isObjectLiteralExpression(peel(def))) literals.push(peel(def) as ts.ObjectLiteralExpression);
  }
  const key = ts.isPropertyAccessExpression(node) ? node.name.text : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
  if (key === undefined) return undefined;
  const nameOf = (p: ts.ObjectLiteralElementLike): string => {
    const name = p.name;
    return name === undefined ? '' : ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : name.getText(node.getSourceFile());
  };
  for (const literal of literals) {
    const member = literal.properties.find((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p)) && nameOf(p) === key);
    if (member) return member;
  }
  return undefined;
}

/** 类名里设透明度的工具类（opacity-60、opacity-[0.6]、[opacity:0.6]、/[opacity:0.6]）：整段变淡，和文字颜色变浅是一个效果 */
function opacityClasses(outcome: string): string[] {
  const out: string[] = [];
  for (const raw of outcome.split(/\s+/).filter(Boolean)) {
    let utility = raw;
    for (let round = 0; round < 2; round++) {
      utility = utility.replace(/^!/, '').replace(/!$/, '');
      utility = withoutVariants(utility);
    }
    if (/^(?:opacity-|\[opacity:)|^\/\[/.test(utility)) out.push(raw);
  }
  return out;
}

/** 一条规则，设了文字颜色（color、-webkit-text-fill-color）、或者改了 --foreground 才算；等于继承的不算。没设回 undefined */
function colorRuleOf(file: string, block: Block): ColorRule | undefined {
  const props = declarations(block.body);
  const color = props.get('color');
  const fill = props.get('-webkit-text-fill-color');
  const foreground = props.get('--foreground');
  const value = (fill ?? color)?.replace(/!\s*important/i, '').trim();
  if ((value === undefined || INHERITS.test(value)) && (foreground === undefined || INHERITS.test(foreground))) return undefined;
  return {
    file,
    head: block.head,
    line: block.line,
    color,
    fill,
    foreground,
    important: [color, fill, foreground].some((v) => v !== undefined && /!\s*important/i.test(v)),
    depth: block.depth,
  };
}

/** 草稿恢复提示条：showRecovery 为真时渲染的第一个组件（{showRecovery && (<… />)}，或者三元里为真的那支）。
 *  同一个开关后面还带着别的（比如小字挪到提示条外面另起一段）的不算——只认排在最前面的那一个 */
function recoveryAlert(sf: ts.SourceFile): ts.JsxElement | ts.JsxSelfClosingElement | undefined {
  let found: ts.JsxElement | ts.JsxSelfClosingElement | undefined;
  const unwrap = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e);
  const renders = (e: ts.Expression | undefined): void => {
    if (!e || found) return;
    const yes = unwrap(e);
    if (ts.isJsxElement(yes) || ts.isJsxSelfClosingElement(yes)) found = yes;
  };
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isConditionalExpression(node) && node.condition.getText(sf) === 'showRecovery') renders(node.whenTrue);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && node.left.getText(sf) === 'showRecovery') renders(node.right);
    if (found) return;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** 提示条组件里保留色调色的两处：图标，和加粗的短标题（136d 的用例守着那两条规则的先后） */
const ALERT_TONE_KEEPERS = ['b-alert-ico', 'b-alert-title'];
/** 是不是提示条根节点会带的那些类（.b-alert、.b-alert--success、.b-alert--readable） */
const isAlertRootClassName = (name: string): boolean => name === 'b-alert' || /^b-alert--[\w-]+$/.test(name);

/** 样式表里自己带文字颜色的手写类：类名 → 设颜色的那几条规则。只认选择器最后一段里管到元素本身的类；等于继承的不算 */
function classesWithOwnColor(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of colorRulesOn(() => true)) {
    if (INHERITS.test(effective(r) ?? '')) continue;
    for (const part of byComma(r.head)) {
      for (const name of ownClasses(subjectOf(part)) ?? []) out.set(name, [...(out.get(name) ?? []), describe(r)]);
    }
  }
  return out;
}

/** 元素上 className 属性的取值（没写回 undefined） */
const classNameInitializer = (sf: ts.SourceFile, node: ts.JsxOpeningElement | ts.JsxSelfClosingElement): ts.JsxAttributeValue | undefined =>
  node.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === 'className')?.initializer;
/** 一段类名里拼进去的字面部分：字符串，或模板串的各段字面；别的写法回空 */
function literalParts(init: ts.JsxAttributeValue | undefined): string[] {
  if (!init) return [];
  if (ts.isStringLiteral(init)) return [init.text];
  if (ts.isJsxExpression(init) && init.expression && ts.isTemplateExpression(init.expression)) {
    return [init.expression.head.text, ...init.expression.templateSpans.map((span) => span.literal.text)];
  }
  return [];
}
/** 这个工具类是不是也给里面的元素设颜色：任意变体里 & 后面还写着别的（[&_span]:、[&>.x]:），或者是 *:、**: 前缀 */
function reachesInside(raw: string): boolean {
  let token = raw.replace(/^!/, '').replace(/!$/, '');
  for (;;) {
    const colon = topLevelIndex(token, ':');
    if (colon < 0) return false;
    const variant = token.slice(0, colon);
    if (variant === '*' || variant === '**') return true;
    // [&]: 说的是这一层自己；[&_span]:、[&>.x]: 才是里面的元素
    const inner = variant.startsWith('[') && variant.endsWith(']') ? variant.slice(1, -1) : variant;
    const amp = inner.indexOf('&');
    if (amp >= 0 && inner.slice(amp + 1).trim() !== '') return true;
    token = token.slice(colon + 1);
  }
}

/** 样式表里给提示条里面的元素设文字颜色的规则：选择器前面写着提示条的类（.b-alert span、.b-alert-body > *），或者不带上下文、
 *  只按标签选的（span { … }，标签是提示条里面现写的元素的小写标签名；* { … } 和 :not(…) { … }、:is(…) { … } 这些不带标签、谁都有份的
 *  也一样；属性选择器不算，同标签那边）。带着别的上下文的（.x span）提示条在不在这个上下文里面看不出来，也不算。
 *  只许对着短标题和图标（它们保留色调色） */
function colorRulesInside(tags: Set<string>): ColorRule[] {
  const out: ColorRule[] = [];
  for (const [file, block] of allBlocks()) {
    if (block.head.startsWith('@')) continue;
    const rule = colorRuleOf(file, block);
    if (!rule) continue;
    for (const part of byComma(block.head)) {
      const subject = subjectOf(part);
      const context = part.slice(0, part.length - subject.length);
      const own = ownClasses(subject);
      if (own === null || own.some((c) => ALERT_TONE_KEEPERS.includes(c))) continue; // 伪元素上的颜色管的是生成的内容；短标题和图标保留色调色
      // 选择器前面那一段以组合符结尾（空格、>、+、~）、里面写着提示条的类：说的是提示条里面的元素。:is(.b-alert).x 这种写在同一段里的，说的是根节点自己
      const inside = /\s$/.test(context) && /(?:^|[^\w-])\.b-alert[\w-]*/.test(context);
      const type = /^([a-zA-Z][\w-]*)/.exec(subject)?.[1];
      const bare = context.trim() === '' && own.length === 0 && (type !== undefined ? tags.has(type.toLowerCase()) : subject.startsWith('*') ? tags.size > 0 : /:(?:not|is|where|has)\(/.test(subject));
      if (inside || bare) {
        out.push(rule);
        break;
      }
    }
  }
  return out;
}

/** 样式表里提到这几个类名的规则：选择器前面写着它们、给它们里面的元素设文字颜色的（.x *、.x span），和最后一段里写着它们、
 *  又改了 --foreground 的（.x { --foreground: … }：它里面的元素取的都是这个） */
function colorRulesReaching(classes: Set<string>): ColorRule[] {
  const out: ColorRule[] = [];
  const escaped = [...classes].map((c) => new RegExp(`(?:^|[^\\w-])\\.${c.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}(?![\\w-])`));
  if (!escaped.length) return out;
  for (const [file, block] of allBlocks()) {
    if (block.head.startsWith('@')) continue;
    const rule = colorRuleOf(file, block);
    if (!rule) continue;
    for (const part of byComma(block.head)) {
      const subject = subjectOf(part);
      const context = part.slice(0, part.length - subject.length);
      if (escaped.some((re) => re.test(context)) || (rule.foreground !== undefined && (ownClasses(subject) ?? []).some((c) => classes.has(c)))) {
        out.push(rule);
        break;
      }
    }
  }
  return out;
}

test('提交页：草稿恢复提示条里的文字不带自己的颜色，继承提示条的常规文字色', () => {
  const sf = tree(SUBMIT);
  const rendered = recoveryAlert(sf);
  assert.ok(rendered, '找到草稿恢复提示条（showRecovery 为真时渲染的那一段）——换了开关的名字时一并改这里');
  const definitions = localDefinitions(sf);
  const ownColor = classesWithOwnColor();
  /** 定义里排在前面的第一个元素 */
  const firstElementIn = (def: ts.Node): El | undefined => {
    let found: El | undefined;
    const visit = (node: ts.Node): void => {
      if (found) return;
      if (isElement(node)) {
        found = node;
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(def);
    return found;
  };
  /** 这个定义是不是提示条组件：最外层的元素带 b-alert 类 */
  const isAlertDef = (def: ts.Node): boolean => {
    const first = firstElementIn(def);
    return first !== undefined && literalParts(classNameInitializer(sf, first)).some((part) => part.split(/\s+/).includes('b-alert'));
  };
  /** 从渲染出来的那一段到提示条组件调用处的这条链：最后一个是调用处，前面的是外面包着的几层 */
  const chain: El[] = [];
  const locate = (node: ts.Node): boolean => {
    if (ts.isJsxElement(node)) {
      chain.push(node.openingElement);
      if ((definitions.get(node.openingElement.tagName.getText(sf)) ?? []).some(isAlertDef)) return true;
      const found = node.children.some((child) => locate(child));
      if (!found) chain.pop();
      return found;
    }
    if (ts.isJsxSelfClosingElement(node)) {
      chain.push(node);
      if ((definitions.get(node.tagName.getText(sf)) ?? []).some(isAlertDef)) return true;
      chain.pop();
      return false;
    }
    return ts.forEachChild(node, (child) => locate(child)) === true;
  };
  assert.ok(locate(rendered), 'showRecovery 为真时渲染的那一段里没找到提示条组件（本文件里定义、最外层的元素带 b-alert 类的那个）——提示条换了个写法时一并改这里');
  const last = chain[chain.length - 1];
  // 调用处那个元素本身：开标签的父母是整个元素，自闭合的就是它自己
  const usage: ts.JsxElement | ts.JsxSelfClosingElement = ts.isJsxOpeningElement(last) ? last.parent : last;
  const alertTag = tagNameOf(sf, usage);
  const alertDef = (definitions.get(alertTag) ?? []).find(isAlertDef);
  /** 提示条组件自己最外层的那个元素：类名是组件拼的，不按「类名直接写在外层元素上」查 */
  const alertRoot = alertDef ? firstElementIn(alertDef) : undefined;
  assert.ok(alertDef && alertRoot, `提示条组件 ${alertTag} 的定义里没找到元素`);

  /** 调用处（它的属性、它的子元素）里现写的元素：这份用例守的小字在这里面 */
  const content: number[] = [];
  const unknown: number[] = [];
  const colored: string[] = [];
  const handwritten: string[] = [];
  const inlineStyled: number[] = [];
  const dimmed: string[] = [];
  /** 提示条里面现写的元素的小写标签名（div、span 这些；组件渲染出来的是什么标签，这里认不出） */
  const tagsInside = new Set<string>();

  /** 元素上的内联样式改没改 --foreground（提示条根节点的颜色取的就是它）：none 没写；plain 写了、没改；foreground 改了；unknown 认不出 */
  const styleEffect = (node: El): 'none' | 'plain' | 'foreground' | 'unknown' => {
    const init = node.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === 'style')?.initializer;
    if (!init) return 'none';
    if (ts.isStringLiteral(init)) return /--foreground/i.test(init.text) ? 'foreground' : 'plain';
    const object = ts.isJsxExpression(init) ? peel(init.expression ?? init) : init;
    if (!ts.isObjectLiteralExpression(object)) return 'unknown';
    let effect: 'plain' | 'foreground' = 'plain';
    for (const p of object.properties) {
      if (!ts.isPropertyAssignment(p)) return 'unknown';
      if (/^['"]?--foreground['"]?$/i.test(p.name.getText(sf))) effect = 'foreground';
    }
    return effect;
  };

  /** 外面一层（包着提示条的）元素：类名经属性展开的报认不出；不带 ! 的文字颜色压不过提示条根节点自己的文字色，不拦；带 ! 的、给里面的元素设颜色的（*:、**:、[&_x]:）、
   *  带透明度的、内联样式里改 --foreground 的拦；它的类名在样式表里有给里面的元素设文字颜色、改 --foreground 的规则
   *  （.x * { color }、.x { --foreground: … }）的也拦 */
  const checkOuterElement = (outer: El): void => {
    const line = lineOf(sf, outer);
    if (outer.attributes.properties.some(ts.isJsxSpreadAttribute)) unknown.push(line);
    const classes = new Set<string>();
    for (const outcome of classNamesOf(sf, outer, new Set())) {
      if (outcome === null) {
        unknown.push(line);
        continue;
      }
      const forced = textColorClasses(outcome).filter((raw) => textColorClasses(raw, true).length > 0 || reachesInside(raw));
      if (forced.length) colored.push(`第 ${line} 行 ${forced.join(' ')}（外面包着的一层）`);
      const faint = opacityClasses(outcome);
      if (faint.length) dimmed.push(`第 ${line} 行 ${faint.join(' ')}（外面包着的一层）`);
      outcome.split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    }
    const effect = styleEffect(outer);
    if (effect !== 'none' && effect !== 'plain') colored.push(`第 ${line} 行 style（外面包着的一层，${effect === 'foreground' ? '改了 --foreground' : '认不出'}）`);
    for (const r of colorRulesReaching(classes)) colored.push(`${describe(r)}——外面包着的一层的类名，这条规则管到了里面的元素`);
  };

  /** 这一层是本文件里定义的组件时，它定义里的每个元素都按外面的规矩查；定义里再用到本文件组件的接着查（同一个只查一遍） */
  const checkOuterTree = (def: ts.Node, seen: Set<ts.Node>): void => {
    seen.add(def);
    const visit = (node: ts.Node): void => {
      if (isElement(node)) {
        checkOuterElement(node);
        for (const inner of definitions.get(node.tagName.getText(sf)) ?? []) if (!seen.has(inner)) checkOuterTree(inner, seen);
      }
      ts.forEachChild(node, visit);
    };
    visit(def);
  };
  /** 本文件组件包着 children 的那几层元素：{children}、{props.children} 所在位置的祖先元素，里面再用到本文件组件的接着找（同一个只找一遍）。
   *  和提示条并排的元素够不着提示条里面的文字，不算。children 不是这样直接渲染出来的（传给了别的组件、改过、没渲染）回 null——分不清，按全部元素查 */
  const enveloping = (def: ts.Node, seen: Set<ts.Node>): El[] | null => {
    if (seen.has(def)) return [];
    seen.add(def);
    /** 这个标识符是不是只当名字用（参数、属性名、声明）：不是在取它的值 */
    const isName = (id: ts.Identifier): boolean => {
      const p = id.parent;
      return (ts.isBindingElement(p) || ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isNamedTupleMember(p)) && (p as ts.NamedDeclaration).name === id;
    };
    const spots: ts.Node[] = [];
    let other = false;
    const find = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === 'children' && !isName(node)) {
        const holder = ts.isPropertyAccessExpression(node.parent) ? node.parent : node;
        const at = holder.parent;
        if (at && ts.isJsxExpression(at) && at.expression === holder && (ts.isJsxElement(at.parent) || ts.isJsxFragment(at.parent))) spots.push(at);
        else other = true;
      }
      ts.forEachChild(node, find);
    };
    find(def);
    if (!spots.length) return null;
    const out: El[] = [];
    for (const spot of spots) {
      for (let up: ts.Node | undefined = spot.parent; up; up = up.parent) {
        if (ts.isJsxElement(up)) {
          out.push(up.openingElement);
          continue;
        }
        if (ts.isJsxFragment(up) || ts.isConditionalExpression(up) || ts.isParenthesizedExpression(up) || (ts.isBinaryExpression(up) && LOGICAL.includes(up.operatorToken.kind))) continue;
        // 放在属性里传给别的组件的（body={<div>{children}</div>}）：那个组件怎么渲染它，这里看不出来
        if (ts.isJsxExpression(up)) {
          if (ts.isJsxAttribute(up.parent)) other = true;
          continue;
        }
        break;
      }
    }
    for (const el of out) {
      for (const inner of definitions.get(el.tagName.getText(sf)) ?? []) {
        const deeper = enveloping(inner, seen);
        if (deeper === null) other = true;
        else out.push(...deeper);
      }
    }
    return other ? null : out;
  };
  /** 定义里用 jsx()、createElement()、cloneElement() 造元素、改 children：类名认不出 */
  const makersIn = (def: ts.Node): void => {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && MAKERS.test(node.expression.getText(sf))) unknown.push(lineOf(sf, node));
      ts.forEachChild(node, visit);
    };
    visit(def);
  };
  for (const outer of chain.slice(0, -1)) {
    checkOuterElement(outer);
    for (const def of definitions.get(outer.tagName.getText(sf)) ?? []) {
      makersIn(def);
      const wrap = enveloping(def, new Set<ts.Node>());
      if (wrap === null) checkOuterTree(def, new Set<ts.Node>());
      else wrap.forEach(checkOuterElement);
    }
  }

  /** 提示条里面的一个元素。类名认不出的、展开属性的、在标签上写颜色的（color 属性、<font>）报认不出；带自己的文字颜色的、带透明度的、
   *  内联样式的记下来；手写的类自己带文字颜色的也算；图标和短标题保留色调色 */
  const checkElement = (node: El): void => {
    const line = lineOf(sf, node);
    const tag = node.tagName.getText(sf);
    if (/^[a-z][\w-]*$/.test(tag)) tagsInside.add(tag);
    if (node.attributes.properties.some(ts.isJsxSpreadAttribute)) unknown.push(line);
    if (tag.toLowerCase() === 'font' || node.attributes.properties.some((p) => ts.isJsxAttribute(p) && p.name.getText(sf).toLowerCase() === 'color')) unknown.push(line);
    for (const outcome of classNamesOf(sf, node, new Set())) {
      if (outcome === null) {
        unknown.push(line);
        continue;
      }
      const own = textColorClasses(outcome);
      if (own.length) colored.push(`第 ${line} 行 ${own.join(' ')}`);
      const faint = opacityClasses(outcome);
      if (faint.length) dimmed.push(`第 ${line} 行 ${faint.join(' ')}`);
      const toned = outcome.split(/\s+/).filter((c) => ownColor.has(c) && !ALERT_TONE_KEEPERS.includes(c));
      if (toned.length) handwritten.push(`第 ${line} 行 ${toned.join(' ')}`);
    }
    if (hasStyleAttribute(sf, node)) inlineStyled.push(line);
  };

  /** 提示条组件自己最外层的那个元素：类名是组件拼的，只看拼进去的字面部分——那里写了带 ! 的文字颜色工具类，每一个提示条都跟着变；
   *  不带 ! 的压不过样式里可读修饰类那条规则，不算。拼进去的手写类自己带文字颜色的、设透明度的、内联样式同样会盖过去 */
  let rootChecked = false;
  const checkAlertRoot = (def: ts.Node): void => {
    const visit = (node: ts.Node): void => {
      if (!isElement(node)) {
        ts.forEachChild(node, visit);
        return;
      }
      const line = lineOf(sf, node);
      if (hasStyleAttribute(sf, node)) inlineStyled.push(line);
      const parts = literalParts(classNameInitializer(sf, node));
      const forced = parts.flatMap((part) => textColorClasses(part, true));
      if (forced.length) colored.push(`第 ${line} 行 ${forced.join(' ')}`);
      const faint = parts.flatMap((part) => opacityClasses(part));
      if (faint.length) dimmed.push(`第 ${line} 行 ${faint.join(' ')}`);
      // 拼进去的手写类自己带文字颜色的也算（提示条自己的那几个类不在此：它们的先后由下一条用例守着；图标和短标题保留色调色，同里面逐个元素查的那一段）
      const tonedRoot = parts.flatMap((part) => part.split(/\s+/)).filter((c) => c !== '' && !isAlertRootClassName(c) && !ALERT_TONE_KEEPERS.includes(c) && ownColor.has(c));
      if (tonedRoot.length) handwritten.push(`第 ${line} 行 ${tonedRoot.join(' ')}`);
    };
    visit(def);
  };

  /** 引用所在的位置按哪种规矩查：'render' 是会渲染出元素的位置（JSX 的花括号里、children 和 render 属性里，定义里面值往外流的地方沿用
   *  进来时的那一种）——本文件的组件、函数、放着元素的常量都进去查；'attr' 是别的属性里的——放着元素的常量、调本文件的函数进去查，
   *  写着函数名字的不进去（多半是事件处理）；undefined 是别的属性里的函数的返回值——不渲染在提示条里，里面不跟着引用查 */
  type Realm = 'render' | 'attr' | undefined;
  /** 进过的定义：同一种规矩下只进一遍（互相引用成环的也转得出来） */
  const entered = new Set<string>();
  const enter = (def: ts.Node | undefined, realm: Realm): void => {
    if (!def) return;
    const key = `${realm}\v${def.pos}`;
    if (entered.has(key)) return;
    entered.add(key);
    visit(def, realm);
  };
  /** JSX 里的按位置（花括号里、children、render 属性里是 'render'，别的属性是 'attr'）；定义里面值往外流的地方沿用进来时的那一种 */
  const placeOf = (node: ts.Node, realm: Realm): Realm => positionOf(sf, node as ts.Expression) ?? (flowsOut(node) ? realm : undefined);
  /** 走一段语法树：现写的元素逐个查；引用、调用、取属性按所在位置的规矩跟到定义里去（见 Realm）；调别的函数的（返回文字的居多）
   *  返回什么读不到，不进去查也不报——和从别的文件引入的组件一样；参数里写的照常往下看 */
  const visit = (node: ts.Node, realm: Realm): void => {
    if (ts.isIdentifier(node)) {
      const place = placeOf(node, realm);
      if (place) for (const def of definitions.get(node.text) ?? []) if (place !== 'attr' || !isFunctionLike(peel(def))) enter(def, place);
      return;
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      if (ts.isCallExpression(node) && MAKERS.test(node.expression.getText(sf))) {
        unknown.push(lineOf(sf, node));
        return;
      }
      const place = placeOf(node, realm);
      if (ts.isCallExpression(node) && place) {
        // 调的是本文件里的函数、本文件里对象上的方法：进去查
        const callee = node.expression;
        const targets = ts.isIdentifier(callee) ? definitions.get(callee.text) ?? [] : ts.isPropertyAccessExpression(callee) ? [memberInit(callee, definitions)] : [];
        targets.forEach((def) => enter(def, place));
        // 立刻执行的函数：函数本身就写在调用里
        if (!targets.length && !ts.isIdentifier(callee) && !ts.isPropertyAccessExpression(callee)) visit(callee, place);
      }
      for (const arg of node.arguments ?? []) if (!ts.isSpreadElement(arg)) visit(arg, realm);
      return;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const place = placeOf(node, realm);
      if (!place) return;
      const member = memberInit(node, definitions);
      if (member) return enter(member, place);
      return visit(node.expression, place);
    }
    if (ts.isShorthandPropertyAssignment(node)) return visit(node.name, realm);
    // 花括号里展开（{...x}）：里面渲染不出元素，类名也认不出
    if (ts.isJsxExpression(node) && node.dotDotDotToken) {
      unknown.push(lineOf(sf, node));
      return;
    }
    if (isElement(node) || ts.isJsxFragment(node)) {
      if (isElement(node)) {
        if (node === alertRoot) {
          if (!rootChecked) {
            rootChecked = true;
            checkAlertRoot(alertDef);
          }
        } else {
          checkElement(node);
          for (const def of definitions.get(node.tagName.getText(sf)) ?? []) enter(def, placeOf(node, realm) ?? 'render');
        }
      }
    } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const inner = positionOf(sf, node) === 'attr' ? undefined : realm;
      ts.forEachChild(node, (child) => visit(child, inner));
      return;
    }
    ts.forEachChild(node, (child) => visit(child, realm));
  };
  visit(usage, 'render');
  // 调用处里现写的元素：开标签的属性里、子元素里
  const countContent = (node: ts.Node): void => {
    if (isElement(node)) content.push(lineOf(sf, node));
    ts.forEachChild(node, countContent);
  };
  if (ts.isJsxElement(usage)) {
    ts.forEachChild(usage.openingElement, countContent);
    usage.children.forEach(countContent);
  }

  assert.deepEqual(unknown, [], `提示条里的类名、写法认不出（只认 JSX 写法，类名只认字符串、模板串和三元；属性不展开，不在标签上写颜色；用 jsx()、createElement()、cloneElement() 造元素、改 children 的认不出）：第 ${unknown.join('、')} 行`);
  assert.ok(content.length >= 1, '提示条里还有内容——这份用例守的辅助小字没了的话，确认后改用例');
  assert.deepEqual(colored, [], '提示条里的文字不带自己的文字颜色（图标要带色调色的，像提示条自己的图标那样用登记过的手写类——这份用例分不清组件渲染出来的是图标还是文字）');
  assert.deepEqual(handwritten, [], '提示条里的文字不用自带文字颜色的手写类（图标和短标题除外）——确实要用的，先量对比度、再改这份用例');
  assert.deepEqual(inlineStyled, [], `提示条里不写内联样式：第 ${inlineStyled.join('、')} 行`);
  assert.deepEqual(dimmed, [], `提示条里面、外面包着的几层不带透明度（整段变淡，和文字颜色变浅是一个效果）：${dimmed.join('；')}`);
  assert.deepEqual(
    colorRulesInside(tagsInside).map(describe),
    [],
    '样式表里给提示条里面的元素设文字颜色的规则，只许对着短标题和图标（.b-alert-body span { color } 这种对着提示条里面的，和 span { color } 这种不带上下文、只按标签选的）——小字会跟着变；确实要加的，先量对比度、再改这份用例',
  );
});

// ───────────── 提交页：小字继承的那一条 ─────────────

/** 提示条的样式所在的文件；根节点上只许出现的几条简单规则的选择器：四个色调的，加可读修饰类的 */
const BIDS_CSS = 'styles/pages/bids.css';
const ALERT_ROOT_HEADS = ['.b-alert--info', '.b-alert--warning', '.b-alert--success', '.b-alert--error', '.b-alert--readable'];

test('提交页：小字继承的是提示条根节点的文字色——常规文字色那条是顶层规则，排在四个色调的规则之后', () => {
  // 根节点同时带着色调类和可读修饰类，两条规则权重相同，写在后面的才生效：常规文字色那条排到前面去、挪进条件块里，
  // 或者多出一条权重更高、带 !important、带填充色的色调规则，小字就跟着根节点继承色调的浅色（绿色底上 2.08:1）
  const rules = colorRulesOn(isAlertRootClassName);
  const last = rules[rules.length - 1];
  assert.deepEqual(
    last && [last.file, last.head, effective(last)],
    [BIDS_CSS, '.b-alert--readable', 'var(--foreground)'],
    `排在最后的是可读修饰类那一条，值是常规文字色——权重与四个色调的规则相同，写在后面才生效（实际：${rules.map(describe).join('；') || '一条也没有'}）`,
  );
  assert.equal(last?.depth, 0, '它是顶层规则——条件块里、分层里的先后不等于生效的先后');
  // 它前面的只许是四个色调的规则（值不论、先后不论、重复不论），以及可读修饰类那一条再写一遍
  assert.deepEqual(
    rules
      .slice(0, -1)
      .filter((r) => !(r.file === BIDS_CSS && ALERT_ROOT_HEADS.includes(r.head) && r.fill === undefined && r.foreground === undefined && !r.important)),
    [],
    '它前面只有四个色调的规则和它自己，各是单个类的选择器、只写 color、不改 --foreground、不带 !important——多了别的规则，或者色调规则改成了权重更高的写法，先确认根节点的文字色还是常规文字色，再改用例',
  );
  // 小字放在正文容器里，经它继承根节点的颜色：容器自己不设文字颜色
  assert.deepEqual(
    colorRulesOn((name) => name === 'b-alert-body').filter((r) => !INHERITS.test(effective(r) ?? '')),
    [],
    '放正文的容器自己不设文字颜色——设了，小字继承的就不是根节点的颜色',
  );
});

// ───────────── 校准 ─────────────

test('校准：共用的去注释对几个样本的处理，和这份用例按它推出来的一致——那一份以后改了规矩，这里会红，跟着改', () => {
  const strip = (source: string): string => stripComments(source);
  assert.equal(strip('a{/* 说明 */ color: red /* 旧色 */}b'), 'ab', '左花括号紧挨注释开头：到第一个「注释结尾紧挨右花括号」为止整段去掉');
  assert.equal(strip('{/* 说明 */ color: red}'), '{ color: red}', '后面没有紧挨右花括号的注释结尾：这段去不掉，注释照常去掉');
  assert.equal(strip('.a/* 说明 */ { color: red }'), '.a/* 说明 */ { color: red }', '注释开头紧贴着字母、数字的不算注释，留着记号');
  assert.equal(strip('color/* 说明 */: red'), 'color/* 说明 */: red', '属性名和冒号之间的也一样');
  assert.equal(strip('.x { content: "' + '/*' + '"; } .b-tag { color: red } ' + '/* 尾注 */'), '.x { content: "', '字符串里的斜杠星号会被当成注释的开头，吃到下一个注释结尾');
  assert.equal(strip('image/* x */'), 'image/* x */', '通配的写法不算注释');
  assert.equal(strip('a "**/*' + '.{ts,tsx}" b ' + '/* 尾注 */'), 'a "**/*.{ts,tsx}" b ', '斜杠星号前面是星号的不算注释的开头（通配的 **/* 写法）');
  assert.equal(strip('// 整行\nx // 行尾'), '\nx // 行尾', '整行的双斜杠注释去掉，行尾的不去');
});

test('校准：样式表原文里会被共用的去注释吃掉规则的写法，读样式表之前这份用例认得出；看着像、其实吃不掉的不报', () => {
  const where = (source: string): string => {
    const spot = eatenByStripper(source, stripComments(source));
    return spot ? `第 ${spot.line} 行：${spot.what ? spot.what + '：' : ''}${spot.snippet}` : '';
  };
  // 认漏了：拿少了规则的文本去判断，设了颜色的规则看不见，用例照样绿
  assert.equal(
    where('a {/* 说明 */ color: red }\nb { padding: 0 /* 尾注 */}'),
    '第 1 行：a {/* 说明 */ color: red }',
    '左花括号紧挨注释开头，后面另有一处注释结尾紧挨右花括号：中间整段被当成 JSX 注释去掉',
  );
  assert.equal(
    where('a { background: url("{/*"); }\nb { padding: 0 /* 尾注 */}'),
    '第 1 行：a { background: url("{/*"); }',
    '写在字符串里的也一样——共用的去注释不认字符串',
  );
  assert.equal(
    where('.x { content: "' + '/*' + '"; }\n.b-tag { color: red } ' + '/* 尾注 */'),
    '第 1 行：.x { content: "/*"; }',
    '字符串里的斜杠星号被当成注释的开头，吃到字符串外面的下一个注释结尾',
  );
  assert.equal(
    where('.x { content: "' + '/*' + '"; }\n.b-tag--danger { color: #f56c6c; }\n.y { content: "' + '*/' + '"; }\n.c { padding: 0 }'),
    '第 1 行：.x { content: "/*"; }',
    '字符串里的斜杠星号吃掉后面几行：报的是起头的那一行（去完注释的文本里还剩它那个没收口的引号）',
  );
  assert.equal(
    where('.p { margin: 0 }\na {/* 说明 */ padding: 0 }\n.b-tag--danger { color: #f56c6c; }\n.c { padding: 0 }\n.d { margin: 0 }\n.e { border: 0 }\n.x { padding: 0 /* 尾注 */}\n.q { padding: 0 }'),
    '第 2 行：a {/* 说明 */ padding: 0 }',
    '吃掉的是中间一段、后面还剩着别的：报的是第一个被吃掉的字所在的行，不是后面剩下的第一个字',
  );
  assert.equal(
    where('/* 说明\n// 结束 */\n.b-tag { color: red } /* 尾注 */'),
    '第 3 行：.b-tag { color: red } /* 尾注 */',
    '整行的双斜杠注释最先去掉——写在注释里的也被去掉，这段注释就收不住口了',
  );
  assert.equal(where('.x { content: "没收口'), '第 1 行：字符串没收口（样式表的字符串不能跨行）：.x { content: "没收口', '字符串到文件结尾没收口的，比不出东西来');
  assert.equal(
    where('.x { content: "跨行\n"; }\n.b-tag { color: red }'),
    '第 1 行：字符串没收口（样式表的字符串不能跨行）：.x { content: "跨行',
    '样式表的字符串不能跨行：没到行尾就断了的，后面的字不一定是样式',
  );
  assert.equal(where('/* 没收口'), '第 1 行：注释到文件结尾没收口：/* 没收口', '注释到文件结尾没收口的，也比不出东西来');
  // 认多了：样式表读不了，用例白红
  const harmless: Array<[string, string]> = [
    ['a {/* 纯注释 */}\nb { padding: 0 }', '左花括号紧挨注释开头、这段注释的结尾紧挨右花括号：去掉的只有注释本身'],
    ['a {/* 说明 */ color: red }\nb { padding: 0 }', '左花括号紧挨注释开头，但后面没有紧挨右花括号的注释结尾：整段去不掉，注释照常去掉'],
    ['a { /* 说明 */ color: red }\nb { padding: 0 /* 尾注 */}', '左花括号和注释开头之间有空格：不算 JSX 注释'],
    ['a { color: red /* 旧色 */}\nb { padding: 0 }', '注释结尾紧挨右花括号、前面没有左花括号紧挨注释开头的：不算'],
    ['/* 说明 */ a { color: red /* 旧色 */}\nb { padding: 0 }', '注释写在选择器前面、另一条注释的结尾紧挨右花括号：不算'],
    ['a {/* 说明 */}\nb { padding: 0 /* 尾注 */}', '去掉的只有一段纯 JSX 注释，后面那处注释结尾紧挨右花括号不碍事'],
    ['.x { content: "' + '/* x */' + '"; }\n.b-tag { color: red }', '字符串里的斜杠星号、注释结尾在同一个字符串里：只吃掉字符串里的一段，规则不少'],
    ['.x { font-family: "Foo /* Bar"; }\n.b-tag--danger { color: #f56c6c; }', '字符串里的斜杠星号后面到文件结尾都没有注释结尾：去注释动不了它'],
    ['.x { content: "{"; }\n.y { content: "}"; }\n.b-tag { color: red }', '字符串里的花括号不算'],
    ['.x { content: "\\"{"; }\n.b-tag--danger { color: #f56c6c; }\n', '字符串里转义的引号，后面还跟着花括号'],
    ['@font-face { font-family: "X"; src: url(a.woff); }\n.b-tag--danger { color: #f56c6c; }\n', '不带引号的 url'],
    ['.a {/* 一 */} {/* 二 */}\n.b { padding: 0 }', '连着两段纯 JSX 注释'],
    ['// 整行的双斜杠\n.b-tag { color: red }', '整行的双斜杠：共用的去注释最先去掉，浏览器也不认这一行，两边一样'],
    ['  // 行首带空格的也是\n.b-tag { color: red }', '行首带空格的整行双斜杠'],
    ['.x { content: "a\\"b"; }\n.b-tag { color: red }', '字符串里转义的引号'],
    ['.x { content: "a\\\\"; }\n.b-tag { color: red }', '字符串收口前面是转义的反斜杠'],
    [".x { font-family: 'Foo Bar'; }\n.b-tag { color: red }", '单引号的字符串'],
    [".x[data-x='//'] { padding: 0 }\n.b-tag { color: red }", '双斜杠不在行首'],
  ];
  for (const [source, why] of harmless) assert.equal(where(source), '', why);
});
