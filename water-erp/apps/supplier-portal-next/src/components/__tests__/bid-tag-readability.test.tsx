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
 *  - 提交页：草稿恢复提示条里面没有任何元素带自己的文字颜色、带透明度、带让字变淡、变糊的滤镜和动画，不写内联样式，不在标签上写颜色（SVG 里面画字的
 *    text、tspan，和 svg 里面包着字的，自己设 fill、stroke、透明度的也算，写在哪儿都算——「包着字的」是字写在它自己的 JSX 里面的，或者是它里面用到的
 *    本文件组件、放着元素的常量渲染出来的〔<g fill="#8a8a8a"><DraftHint /></g>；里面画的是图标的不算〕；标签上的展示属性〔fill、stroke、fill-opacity、opacity，fillOpacity
 *    这种写法一样；filter、mask 也算〕、fill- stroke- 开头的工具类和 [fill:…] 方括号属性、[fill-opacity:0.5] 方括号属性、它和外面几层带着的类的样式表规则〔fill-opacity、
 *    stroke-opacity 也算〕、按标签选到它的规则〔不带上下文的 text { fill }、前面写着提示条的 .b-alert text { fill }〕；字在别的本文件组件里用 SVG 画时，
 *    进那个组件的定义以前包着的每一层〔引用处外面一层套一层进来的〕带的这些也算——fill、stroke、透明度是继承的，字跟着用；定义里包着字的那几层
    按用到它的地方判，在 svg 里面用到时带着 svg 进定义查，同一个组件在 svg 外面、里面各用到一处的各算各的）。图标保留色调色，别的字不放进图标的位置
 *    （直接写的字、非 svg/g 元素、children / dangerouslySetInnerHTML 属性〔自闭合元素也算〕、本文件里渲染文字的自闭合组件都算；图标位置放本文件以外的自闭合组件、裸子类继承基类 render 的认不出）。
 *    调用处、它自己的内容区、里面用到的本文件组件（包在 memo()、forwardRef() 里的、类组件、转了几道的），和顺着取值跟过去的本文件里的
 *    定义：放着元素的常量——带 as、satisfies 的，调本文件函数得来的，放在 state 里的，对象的一个属性（RECOVERY_NOTES.short），数组里的
 *    （按数字下标取一项的也算：STEPS[0]；越界的、下标取不到值的报认不出），在 if 的两支里赋值的；本文件的函数和对象上的方法，花括号里的
 *    和 title={…} 这种属性里的都跟（children、render 属性里的算花括号里的；别的属性里引用的本文件的函数、现写的函数（title={renderTitle}、
 *    icon={() => …}）也进去查；事件处理的属性〔名字是 on… 开头的，onClick={…}〕里写的整个不进去查——点了以后才跑，里面的元素渲染在别处；
 *    名字是 on… 开头、挂在本文件组件上、组件定义里把它当值用了的（onEmpty={() => …}，定义里在渲染的路上调用）不是事件处理，照别的属性
 *    进去查（当值用了 = 定义里在事件处理以外的地方取这个名字的值：解构出来换了名字的、props["onEmpty"] 这种写着的下标也算；分不清读没读的
 *    也当它读了——没解构的那个参数整个交出去的（{...props}、Object.values(props)）、下标不是写着的字符串的（props[key]）、解构时留着余下的
 *    （{ title, ...rest }，只认从 props 上解构的：参数上写的、等号右边是 props、this.props 的——类组件的构造器参数就是组件的那个参数；原样交给父类的
 *    super(props) 不算整个交出去；从数组、别的对象上解构的不相干）、往深一层解构的
 *    （{ onEmpty: { render } }））；外面几层的本文件组件里同理。「在事件处理里」= 写在事件处理的属性里，或者写在只在事件处理里用到的函数里——
 *    属性里写着名字的（onClick={exportCsv}、onClick={this.exportCsv}）、属性里现写的函数里调到的（onClick={() => fire(1)}；const fire = useCallback(() => …, [])
 *    这种包在调用里的也算）、只在它们里面才调到的（一层层往下算：按钮调 b、b 调 a，自己调自己的也算）；渲染的路上也用到那个函数的（{fmt()}、onClick={fmt}）
 *    不算，它里面写的字会在提示条里。用到的地方不算赋值号左边那一处（this.handleClick = …），不算把方法绑回它自己身上的那一处
 *    （this.handleClick = this.handleClick.bind(this)）；只是换个名字交给别处用的（const g = go、const bound = go.bind(this)），那个名字也算它的名字；
 *    赋值号右边直接写的函数（this.handleClick = () => …）按赋值号左边的名字叫。事件处理里用 jsx()、createElement()、cloneElement() 的不算——类组件的 this.×× 也算）。
 *    本文件的变量、函数按名字找定义，不分作用域：名字在本文件里定义了几处的（不同作用域里的同名变量也算），各处的值都算。
 *    读不了的写法报「认不出」：类名经过别的变量、函数（字面量用加号拼的、解构赋值对着字面量的那几项认得），属性展开（提示条根节点上的
 *    也算），用 React 的
 *    jsx()、createElement()、cloneElement() 造元素（document.createElement 这些是操作页面上别的节点的，不算），对象里用方括号取一项、
 *    下标取不到值的（RECOVERY_NOTES[kind]——进去查会把别的项也当成渲染出来的）。从别的文件引入的组件、
 *    函数、常量读不到，和返回文字的调用（dayjs(…).format() 这些）一样不进去查、也不报；
 *    2026-12-09 起文件末尾另守两组同类的标签和详情页结果卡的结果标签（本地票 136q）：公告标签 .ann-tag、大厅标签 .hall-tag
 *    （白底 2.04–3.08:1、灰底 2.80:1）改法同上——文字统一用常规文字色，色调靠底色和边框区分；规矩写在那一段的开头。
 *    提示条组件根节点的类名是组件拼的，拼出来的每一种结果都看（拼进去的本文件的变量、函数、组件参数跟进去取——之后又用 += 往上接过字的
 *    算接上去以后的，只算和它绑在同一处的〔同一个参数、同一个函数里声明的那个；别的函数里同名的参数、自己声明的同名变量上的不接〕；本文件的
 *    枚举成员取它的值，数组 join 出来的取不到；取不到的报认不出）：
 *    不带带 ! 的文字颜色工具类、不给里面的元素设颜色的工具类、不带自带文字颜色的手写类、不带透明度、滤镜、让字变淡的动画（opacity-60、[filter:blur(2px)]、
 *    blur-sm、brightness-50、grayscale、hue-rotate-90 这些滤镜工具类、[-webkit-filter:blur(2px)]，animate-pulse、animate-ping；主题里自定义的动画、[animation:…]、蒙版 [mask-image:…]
 *    认不出，也算〔带 -webkit- 前缀的写法、方括号里写的动画 animate-[fade_1s] 也一样〕；opacity-100、blur-none、hue-rotate-360、animate-[none] 这些等于不变的
 *    不算），不写内联样式（不带 ! 的文字颜色压不过样式里可读修饰类那条规则，不算）；
 *    外面再包着几层的（是本文件组件的，算它定义里包着 children 的那几层元素；children 放在属性里传给别的组件、经函数或调用转了一道的分不清，按定义里全部元素查，
 *    报出来的写「全查」、不说「外面包着的一层」）
 *    只拦带 ! 的和给里面的元素设颜色的（*:、**:、[&_x]:；不带 ! 的压不过提示条根节点自己的文字色）、带透明度、滤镜、动画的（等于不变的不算）、
 *    内联样式里改 --foreground 的，和类名在样式表里有给里面的元素设文字颜色、改 --foreground、设透明度滤镜的规则的
 *    （.x * { color }、.x { --foreground: … }、.x * { opacity }）；提示条里有 SVG 画的字时，这几层带着的 fill、stroke、字的透明度它也跟着用，同样拦；
 *    样式表里给提示条里面的元素设文字颜色的规则（.b-alert-body span { color }，和不带上下文、只按标签选的 span { color }）只许对着短标题和图标；
 *    让提示条根节点、正文容器、里面的元素变淡的规则（.b-alert--readable { opacity }、.b-alert-body { filter }、span { opacity }，里面的元素、根节点
 *    带着的类的 .b-draft-note { opacity }）不许有——图标那个位置的类不算「里面的元素带着的类」，选择器最后一段落在图标上的那一条（.b-alert-ico { opacity }、
 *    .b-alert-body .b-alert-ico { opacity }）不拦（图标里面画着 SVG 的字时照 SVG 的字查；挂在图标下面的如 .b-alert-ico > svg、.b-alert-ico path、.b-alert-ico span 和
 *    图标上另有别的类的如 .ico-x { opacity } 认不清、照拦；短标题的类照算）；滤镜只算让字变淡、变糊的（opacity(小于 1)、blur(不为 0)、brightness、contrast 不等于 1 的，
 *    和认不出效果的；只加投影的 drop-shadow(…)、等于不变的 blur(0)、hue-rotate 转整数圈的〔360deg、1turn〕不算）；动画（animation）、蒙版（mask）
 *    认不出里面改没改，设了就算〔带 -webkit- 前缀的写法也算；简写、长写好几个都写了的按写的先后，后写的赢——animation-name: none; animation: fade 1s 的
 *    动画是 fade〕；SVG 的字的 fill-opacity、stroke-opacity 也算，只对着画字的元素和它一路带着的类查（它自己的、所在那一段里往外每一层的、
 *    进本文件组件的定义时从引用处带下来的、提示条根节点的）。带着别的上下文的选择器不查：类上下文的（.x span）
 *    看不出提示条在不在那个上下文里；标签上下文的（section span { color }）判得出，这份用例没查；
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
 * 页面的类名从 TypeScript 的语法树上取：字符串、模板串、三元、字面量用加号拼的都列出所有结果，经过别的变量、函数调用的认不出
 * （提示条根节点拼类名的那一段、解构赋值对着字面量的那几项，跟着本文件里的定义取；之后用 += 接上去的、本文件的枚举成员也取得到）。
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

/** 规则体里的声明，按写的先后：[属性名（小写，转义换回原字）, 值]。按分号切（括号里的分号不算）；字符串里的分号照切（宁可多认出一条颜色，也不漏） */
function orderedDeclarations(body: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const p of splitTopLevel(body, (ch) => ch === ';')) {
    const m = p.trim().match(/^((?:\\[0-9a-fA-F]{1,6}[ \t\n\r\f]?|\\[\s\S]|[-\w])+)\s*:\s*([\s\S]*)$/);
    if (!m) continue;
    const key = unescapeCss(m[1]).toLowerCase();
    const value = m[2].trim();
    out.push([key, value]);
  }
  return out;
}
/** 规则体里的声明：属性名（小写，转义换回原字）→ 值。同名属性后者覆盖、带 !important 的压过后写的 */
function declarations(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of orderedDeclarations(body)) {
    // 同名后者覆盖，除非前一条带 !important 而后一条不带
    const important = (v: string): boolean => /!\s*important/i.test(v);
    if (!out.has(key) || important(value) || !important(out.get(key) ?? '')) out.set(key, value);
  }
  return out;
}
/** 这几个属性（animation 和 animation-name 这种简写、长写，带 -webkit- 前缀的写法）里最后生效的那个值：按写的先后，后写的赢——简写会把前面的长写重置掉
 *  （animation-name: none; animation: fade 1s 的，动画是 fade），反过来后写的长写压过前面的简写；带 !important 的压过不带的。回的值去掉了 !important，
 *  一条都没写回 undefined */
function lastOf(body: string, names: readonly string[]): string | undefined {
  let winner: string | undefined;
  let winnerImportant = false;
  for (const [name, raw] of orderedDeclarations(body)) {
    if (!names.includes(name)) continue;
    const value = raw.replace(/!\s*important/i, '').trim();
    const important = value !== raw;
    if (winner === undefined || important || !winnerImportant) {
      winner = value;
      winnerImportant = important;
    }
  }
  return winner;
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

/** className 的取值：字符串、模板串、三元、字面量用加号拼的——列出所有可能的结果。经过别的变量、函数调用的认不出，结果是 null */
function classLists(expr: ts.Expression, used: Set<ts.Node>): Array<string | null> {
  if (ts.isParenthesizedExpression(expr)) return classLists(expr.expression, used);
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    used.add(expr);
    return [expr.text];
  }
  if (ts.isConditionalExpression(expr)) return [...classLists(expr.whenTrue, used), ...classLists(expr.whenFalse, used)];
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = classLists(expr.left, used);
    const right = classLists(expr.right, used);
    return left.flatMap((a) => right.map((b) => (a === null || b === null ? null : a + b)));
  }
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
/** React 里用调用造元素、改元素的那几个：jsx()、jsxs()、_jsx()、createElement()、cloneElement()（带不带 React. 前缀都算）。
 *  document.createElement 这些是去操作页面上别的节点的，不算 */
const MAKERS = /^(?:React\.)?(?:_?jsxs?|createElement|cloneElement)$/;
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

/** 对象里名字叫 key 的那一项（属性赋值、简写、方法）；没有回 undefined */
const memberNamed = (literal: ts.ObjectLiteralExpression, key: string, sf: ts.SourceFile): ts.ObjectLiteralElementLike | undefined => {
  const nameOf = (p: ts.ObjectLiteralElementLike): string => {
    const name = p.name;
    return name === undefined ? '' : ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : name.getText(sf);
  };
  return literal.properties.find((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p)) && nameOf(p) === key);
};
/** 这个节点是对象、数组的字面量（括号、as 这些不算）；是一个名字时，看它在 lookup 里的定义是不是字面量 */
function literalValuesOf(init: ts.Node | undefined, lookup: (name: string) => ts.Node[]): Array<ts.ObjectLiteralExpression | ts.ArrayLiteralExpression> {
  const target = init && peel(init);
  if (target && (ts.isObjectLiteralExpression(target) || ts.isArrayLiteralExpression(target))) return [target];
  if (target && ts.isIdentifier(target)) return lookup(target.text).map(peel).filter((d): d is ts.ObjectLiteralExpression | ts.ArrayLiteralExpression => ts.isObjectLiteralExpression(d) || ts.isArrayLiteralExpression(d));
  return [];
}
/** 本文件里的定义：名字 → 定义它的节点。function X、class X 是声明本身（只有签名、没有函数体的不算）；const X = … 是等号右边那段
 *  （解构出来的每一项也算：初始值是对象、数组的字面量〔或者名字是本文件里定义的字面量〕时，每一项对到里面那一项——{ note } = OBJ 是
 *  OBJ.note，不是整个 OBJ；对不上的才用整个初始值）；x = … 赋值是右边那段。只按名字对，不看作用域；从别的文件引入的不在里面 */
function localDefinitions(sf: ts.SourceFile): Map<string, ts.Node[]> {
  const out = new Map<string, ts.Node[]>();
  const add = (name: ts.Identifier | undefined, node: ts.Node | undefined): void => {
    if (!name || !node) return;
    const list = out.get(name.text) ?? [];
    if (!list.includes(node)) list.push(node);
    out.set(name.text, list);
  };
  const literalsOf = (init: ts.Node | undefined): Array<ts.ObjectLiteralExpression | ts.ArrayLiteralExpression> => literalValuesOf(init, (name) => out.get(name) ?? []);
  /** 解构出来的名字：[a, b] = …、{ a, b: { c } } = … 里的每一项 */
  const bind = (pattern: ts.BindingName, init: ts.Node | undefined): void => {
    if (!init) return;
    if (ts.isIdentifier(pattern)) return add(pattern, init);
    if (ts.isObjectBindingPattern(pattern)) {
      for (const el of pattern.elements) {
        if (!ts.isBindingElement(el)) continue;
        const named = el.propertyName && (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)) ? el.propertyName : ts.isIdentifier(el.name) ? el.name : undefined;
        let target: ts.Node | undefined;
        if (named && !el.dotDotDotToken) {
          for (const literal of literalsOf(init)) {
            const member = ts.isObjectLiteralExpression(literal) ? memberNamed(literal, named.text, sf) : undefined;
            if (member) {
              target = member;
              break;
            }
          }
        }
        bind(el.name, target ?? init);
      }
      return;
    }
    for (const [index, el] of pattern.elements.entries()) {
      if (!ts.isBindingElement(el)) continue;
      let target: ts.Node | undefined;
      if (!el.dotDotDotToken) {
        for (const literal of literalsOf(init)) {
          const item = ts.isArrayLiteralExpression(literal) ? literal.elements[index] : undefined;
          if (item && !ts.isOmittedExpression(item)) {
            target = item;
            break;
          }
        }
      }
      bind(el.name, target ?? init);
    }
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

/** 本文件里用 += 往一个名字上接字的那些语句（rootCls += " opacity-60"）：名字 → 那些语句，按出现的先后。这里只按名字收、不看作用域；
 *  用的时候只算和用到这个名字的地方绑在同一处的（见 sameBinding） */
function localAppends(sf: ts.SourceFile): Map<string, ts.BinaryExpression[]> {
  const out = new Map<string, ts.BinaryExpression[]>();
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && ts.isIdentifier(node.left)) {
      const list = out.get(node.left.text) ?? [];
      list.push(node);
      out.set(node.left.text, list);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** 这个标识符只是一个声明的名字（变量、参数、函数、方法、类、对象的属性名、JSX 的属性名、解构出来的那一项），不是在取它的值。
 *  解构时换了名字的（{ onEmpty: show }）两个都算名字：onEmpty 是取哪一项，show 是取出来以后叫什么；对象里简写的 { show } 是在取它的值，不算 */
const isDeclarationName = (id: ts.Node): boolean => {
  const p = id.parent;
  if (ts.isBindingElement(p)) return p.name === id || p.propertyName === id;
  return (
    (ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p) ||
      ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isNamedTupleMember(p) || ts.isTypeParameterDeclaration(p) || ts.isClassDeclaration(p) ||
      ts.isClassExpression(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p) || ts.isEnumDeclaration(p) || ts.isModuleDeclaration(p) || ts.isJsxAttribute(p)) &&
    (p as ts.NamedDeclaration).name === id
  );
};
/** 一个函数叫什么：function 声明、对象里和类里的方法用它们自己的名字；别的看它是不是哪个声明的等号右边那段——const 定义的、类的属性、对象里的一项
 *  （const fire = () => …、go: () => …），隔着调用的括号、括号表达式、as 这些的也算（const onGo = useCallback(() => …, [])）；赋值号右边那段按赋值号左边
 *  那个名字叫（this.handleClick = () => …、obj.go = function () { … }）。认不出回 undefined */
function fnNameOf(fn: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) return fn.name && ts.isIdentifier(fn.name) ? fn.name.text : undefined;
  let node: ts.Node = fn;
  // 顺着包着它的往外走，走到声明那儿
  for (;;) {
    const p = node.parent;
    if (!p) return undefined;
    if (
      ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p) ||
      (ts.isCallExpression(p) && p.arguments.includes(node as ts.Expression))
    ) {
      node = p;
      continue;
    }
    // 赋值号右边那段（this.handleClick = () => …、obj.go = function () { … }）：按赋值号左边那个名字叫
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left !== node) {
      return ts.isIdentifier(p.left) ? p.left.text : ts.isPropertyAccessExpression(p.left) && ts.isIdentifier(p.left.name) ? p.left.name.text : undefined;
    }
    return (ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p)) && p.name && ts.isIdentifier(p.name) ? p.name.text : undefined;
  }
}
/** 本文件里的枚举：名字 → 成员 → 值。只收写成字符串的那几种（AlertTone.Success = "success"） */
function localEnums(sf: ts.SourceFile): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  const visit = (node: ts.Node): void => {
    if (ts.isEnumDeclaration(node) && node.name) {
      const members = new Map<string, string>();
      for (const m of node.members) if (ts.isEnumMember(m) && m.initializer && ts.isStringLiteralLike(m.initializer)) members.set(m.name.getText(sf), m.initializer.text);
      out.set(node.name.text, members);
    }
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

/** 去掉条件前缀、前后的 ! 以后的工具类 */
const bareUtility = (raw: string): string => {
  let utility = raw;
  for (let round = 0; round < 2; round++) {
    utility = utility.replace(/^!/, '').replace(/!$/, '');
    utility = withoutVariants(utility);
  }
  return utility;
};
/** 类名里给 SVG 的字设 fill、stroke 的工具类（fill-[#67c23a]、stroke-green-500、fill-red-500/50）；等于继承的（fill-current、fill-inherit）、透明的不算。
 *  方括号属性的（[fill:#67c23a]、[stroke:rgba(0,0,0,0.4)]）也算，值等于不画的（none）、跟着外面用的（currentColor）不算。
 *  fill-opacity-、stroke-opacity- 开头的不算颜色：Tailwind 4 里没有这种工具类，写了什么都不设 */
function paintClasses(outcome: string): string[] {
  return outcome.split(/\s+/).filter(Boolean).filter((raw) => {
    const utility = bareUtility(raw);
    const property = /^\[(fill|stroke):(.*)\]$/.exec(utility);
    if (property) return !NOTHING.test(property[2].trim()) && !CURRENT_COLOR.test(property[2].trim());
    if (/^(?:fill|stroke)-opacity-/.test(utility)) return false;
    return /^(?:fill|stroke)-/.test(utility) && !/^(?:fill|stroke)-(?:current|inherit|transparent|none)$/.test(utility);
  });
}
/** SVG 的 fill、stroke 等于跟着外面用的：currentColor */
const CURRENT_COLOR = /^(?:current|currentcolor)$/i;
/** 一条声明是不是给 SVG 的字设了颜色：设了 fill、stroke，值不是等于不画的（none）、跟着外面用的（currentColor） */
const paintsText = (props: Map<string, string>, name: 'fill' | 'stroke'): boolean => {
  const value = props.get(name)?.replace(/!\s*important/i, '').trim();
  return value !== undefined && !NOTHING.test(value) && !CURRENT_COLOR.test(value);
};
/** 样式表里给这几个类名的元素设 fill、stroke 的规则（SVG 里画字的元素带着这些类时，fill、stroke 就是字的颜色；外面几层带着的——svg、g，
 *  再往外的 div 也算，fill、stroke 是继承的——里面的字跟着用）：写到报错的话里的样子。等于不画的（none）、跟着外面用的（currentColor）不算 */
function paintRulesOn(classes: Set<string>): string[] {
  const out: string[] = [];
  if (!classes.size) return out;
  for (const [file, block] of allBlocks()) {
    if (block.head.startsWith('@') || !byComma(block.head).some((part) => (ownClasses(subjectOf(part)) ?? []).some((c) => classes.has(c)))) continue;
    const props = declarations(block.body);
    const paints = (['fill', 'stroke'] as const).filter((name) => paintsText(props, name));
    if (paints.length) out.push(`${file} 第 ${block.line} 行 ${block.head} {${paints.map((name) => ` ${name}: ${props.get(name)};`).join('')}}`);
  }
  return out;
}
/** 样式表里设了 fill、stroke、真的画了颜色的规则（按标签选到 SVG 画的字的那些用：text { fill }、.b-alert text { fill }） */
function paintRuleOf(file: string, block: Block): ColorRule | undefined {
  const props = declarations(block.body);
  return (['fill', 'stroke'] as const).some((name) => paintsText(props, name)) ? { file, head: block.head, line: block.line, important: false, depth: block.depth } : undefined;
}
/** 方括号里写的透明度等于没变的：1、100%，或者等于初始值的 */
const OPAQUE_ARBITRARY = /^(?:1(?:\.0*)?|100%|initial|inherit|unset|revert|revert-layer)$/i;
/** 滤镜的各个函数不写参数时的默认值（CSS 滤镜规范 6.1）：blur()、hue-rotate() 是 0，其余都是 1（灰度、乌贼墨、反相不写就是全效） */
const FILTER_DEFAULT: Record<string, number> = { blur: 0, 'hue-rotate': 0, grayscale: 1, sepia: 1, invert: 1, opacity: 1, brightness: 1, contrast: 1, saturate: 1 };
/** 滤镜的各个函数等于不变的那个数：blur、hue-rotate、灰度、乌贼墨、反相是 0，其余是 1 */
const FILTER_UNCHANGED: Record<string, number> = { blur: 0, 'hue-rotate': 0, grayscale: 0, sepia: 0, invert: 0, opacity: 1, brightness: 1, contrast: 1, saturate: 1 };
/** 一个数：百分数换成小数，像素（blur(2px)）也认；0 带什么单位都是 0（0px、0deg）。别的写法（变量、calc()、带别的单位的数）认不出 */
const TURNS = { deg: 1 / 360, grad: 1 / 400, rad: 1 / 2 / Math.PI, turn: 1 } as const;
/** hue-rotate 的角度是不是整数圈（360deg、-720deg、1turn、400grad、约 6.28rad）：整数圈颜色不变。不写是 0，只写 0 的也是；别的不带单位的、带小数的圈数都不算 */
const wholeTurns = (arg: string): boolean => {
  if (arg === '') return true;
  const m = /^-?(\d*\.?\d+)(deg|grad|rad|turn)$/.exec(arg);
  if (!m) return /^-?0+(?:\.0*)?$/.test(arg);
  const turns = (arg.startsWith('-') ? -1 : 1) * Number(m[1]) * TURNS[m[2] as keyof typeof TURNS];
  return Math.abs(turns - Math.round(turns)) < 1e-9;
};
const ratioOf = (arg: string): number | undefined => {
  const m = /^(\d*\.?\d+)([a-z%]*)$/.exec(arg);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (n === 0) return 0;
  return m[2] === '%' ? n / 100 : m[2] === '' || m[2] === 'px' ? n : undefined;
};
/** 滤镜里有没有让字变淡、变糊的：opacity 小于 1（整段变透明）、blur 不为 0（变糊）；brightness、contrast、饱和度不等于 1 的（变亮、变暗都算），
 *  灰度、乌贼墨、反相不为 0 的，hue-rotate 不是整数圈的——文字的颜色变了，和底色差多少看不出来，认不出效果的都算；不认识的函数、括号配不上的、
 *  变量也一样。只加投影的 drop-shadow(…)不算；等于不变的（blur(0)、opacity(1)、hue-rotate(0deg)、hue-rotate(360deg)）不算，none、inherit 这些等于没设的也不算 */
function filterDims(value: string): boolean {
  let rest = value.trim();
  // none、initial、inherit 这些等于没设滤镜
  if (NOTHING.test(rest)) return false;
  while (rest) {
    const m = /^([a-zA-Z-]*)(\([^()]*(?:\([^()]*\)[^()]*)*\))?\s*/.exec(rest);
    if (!m || m[0] === '') return true;
    rest = rest.slice(m[0].length);
    const name = m[1].toLowerCase();
    if (name === 'drop-shadow') continue;
    if (FILTER_UNCHANGED[name] === undefined) return true;
    const arg = (m[2] ?? '').slice(1, -1).trim();
    // hue-rotate 转了整数圈的（360deg、-720deg、1turn、400grad）颜色不变
    if (name === 'hue-rotate' && wholeTurns(arg)) continue;
    const ratio = arg === '' ? FILTER_DEFAULT[name] : ratioOf(arg);
    if (ratio === undefined || Math.abs(ratio - FILTER_UNCHANGED[name]) > 1e-9) return true;
  }
  return false;
}
/** 滤镜工具类换成 filter 里的那一个函数，交给 filterDims 看（blur-sm → blur(8px)、brightness-50 → brightness(50%)、grayscale → grayscale(100%)、
 *  hue-rotate-90 → hue-rotate(90deg)）；不是滤镜工具类回 undefined。写法按 Tailwind 4：名字后面不写的，blur 是 8px，灰度、反相、乌贼墨是全效；
 *  -数字 的，blur 是像素、hue-rotate 是度，其余是百分数；-[…] 方括号里的照写（下划线当空格）；-(…) 取变量的、-尺寸 的（blur-sm）认不出值，算；
 *  blur-none 等于不滤。brightness、contrast、saturate、hue-rotate 不带数字的写法 Tailwind 4 里没有，什么都不设 */
const filterOfUtility = (utility: string): string | undefined => {
  const m = /^(blur|brightness|contrast|grayscale|invert|saturate|sepia|hue-rotate)(?:-\[(.*)\]|-(.*))?$/.exec(utility);
  if (!m) return undefined;
  const [, name, bracket, tail] = m;
  const percent = name !== 'blur' && name !== 'hue-rotate';
  if (bracket !== undefined) return `${name}(${bracket.replace(/_/g, ' ')})`;
  if (tail === undefined) return name === 'blur' ? 'blur(8px)' : percent ? `${name}(100%)` : '';
  if (tail === 'none') return '';
  return `${name}(${tail}${name === 'blur' ? 'px' : name === 'hue-rotate' ? 'deg' : '%'})`;
};
/** 类名里设透明度的工具类（opacity-60、opacity-[0.6]、[opacity:0.6]、/[opacity:0.6]、[filter:opacity(0.6)]、[filter:blur(2px)]；滤镜工具类 blur-sm、
 *  brightness-50、grayscale、hue-rotate-90）：整段变淡、变糊，和文字颜色变浅是一个效果。不变淡的不算：opacity-100、opacity-[1]、[opacity:1]、
 *  [filter:blur(0)]、blur-none、brightness-100；认不出值的（变量、calc()）按会变淡算。
 *  动画：animate-pulse、animate-ping 让字一遍遍变淡、消失；主题里自定义的动画（animate-fade-in）和方括号里写的（[animation:fade 1s]）认不出，也算；
 *  animate-none、转圈和弹跳（animate-spin、animate-bounce）不算；方括号里写的（animate-[fade_1s]）当 animation 的值看，animate-[none] 不算。蒙版（[mask-image:linear-gradient(…,transparent)]）
 *  会把字的一部分盖掉，认不出也算，none 不算。带 -webkit- 前缀的写法（[-webkit-filter:blur(2px)]、[-webkit-mask-image:…]、[-webkit-animation:…]）也一样；
 *  带前缀的属性名大小写不分（[-WEBKIT-mask-image:…]）——Tailwind 带前缀的这么写也生成样式；不带前缀的属性名写大了 Tailwind 不生成样式，这里照样认（宁可多报）。
 *  svg = true 时（只对着 SVG 画的字看）再加 [fill-opacity:0.5]、[stroke-opacity:0.5]——它们就是字的透明度 */
function opacityClasses(outcome: string, svg = false): string[] {
  const out: string[] = [];
  for (const raw of outcome.split(/\s+/).filter(Boolean)) {
    const utility = bareUtility(raw);
    const filterUtility = filterOfUtility(utility);
    if (filterUtility !== undefined) {
      if (filterDims(filterUtility)) out.push(raw);
      continue;
    }
    // 方括号里直接写属性的（[filter:blur(2px)]、[opacity:0.6]、[animation:fade 1s]）
    const property = /^\/?\[([a-z-]+):(.*)\]$/i.exec(utility);
    if (property) {
      const [, spelled, written] = property;
      const name = spelled.toLowerCase();
      const value = written.replace(/!\s*important/i, '').trim();
      // 工具类里写空格用的下划线，换回空格（[filter:opacity(1)_blur(0)]）；滤镜带 -webkit- 前缀的写法一样算
      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);
      // 动画、蒙版（animation、animation-name、mask、mask-image；带 -webkit- 前缀的写法也一样）：值是 none 这些等于没设的不算
      else if (/^(?:-webkit-)?(?:animation(?:-name)?|mask(?:-image)?)$/.test(name) && !NOTHING.test(value)) out.push(raw);
      continue;
    }
    // 动画：animate-none、转圈和弹跳（animate-spin、animate-bounce）不动透明度，不算；其余的都算——animate-pulse、animate-ping 让字一遍遍变淡、消失，
    // 主题里自定义的（animate-fade-in）认不出。方括号里写的（animate-[fade_1s]）当 animation 的值看：none、inherit 这些等于没设的不算（animate-[none]）
    const bracketed = /^animate-\[(.*)\]$/.exec(utility);
    if (/^animate-(?!none$|spin$|bounce$)/.test(utility) && !(bracketed && NOTHING.test(bracketed[1].replace(/_/g, ' ').replace(/!\s*important/i, '').trim()))) {
      out.push(raw);
      continue;
    }
    const m = /^opacity-\[(.*)\]$|^opacity-([^[].*)$/i.exec(utility);
    if (!m) continue;
    const value = (m[1] ?? m[2] ?? '').replace(/!\s*important/i, '').trim();
    // 不带方括号的（opacity-60、opacity-100）是百分数：只有 100 是不变
    if (m[2] !== undefined ? value !== '100' : !OPAQUE_ARBITRARY.test(value)) out.push(raw);
    continue;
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
 *  也一样；属性选择器不算，同标签那边）。带着别的上下文的（.x span）提示条在不在这个上下文里面看不出来，也不算——标签上下文的（section span）
 *  判得出，这里也没查。
 *  只许对着短标题和图标（它们保留色调色）。设透明度、滤镜的规则按同一个口径找（pick 换成 dimRuleOf） */
function colorRulesInside(tags: Set<string>, pick: (file: string, block: Block) => ColorRule | undefined = colorRuleOf): ColorRule[] {
  const out: ColorRule[] = [];
  for (const [file, block] of allBlocks()) {
    if (block.head.startsWith('@')) continue;
    const rule = pick(file, block);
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

/** 一条规则，设了不等于 1 的透明度、或者让字变淡、变糊的滤镜（见 filterDims；只加投影的 drop-shadow 不算）：它管到的元素整段变淡、变糊，里面的字一起变。
 *  svg = true 时（只对着 SVG 画的字查）fill-opacity、stroke-opacity 也算——它们就是字的透明度；对着别的元素不算，图标的路径设了与字无关。
 *  动画（animation、animation-name）、蒙版（mask、mask-image）认不出里面改没改透明度、颜色、滤镜：设了就算，none 这些等于没设的不算；带 -webkit- 前缀的写法也算；
 *  简写、长写好几个都写了的按写的先后，后写的赢（见 lastOf） */
type DimRule = ColorRule & { opacity?: string; filter?: string; fillOpacity?: string; strokeOpacity?: string; animation?: string; mask?: string };
function dimRuleOf(file: string, block: Block, svg = false): DimRule | undefined {
  const props = declarations(block.body);
  const value = (name: string): string | undefined => props.get(name)?.replace(/!\s*important/i, '').trim();
  const opacity = value('opacity');
  const filter = lastOf(block.body, ['filter', '-webkit-filter']);
  const fillOpacity = svg ? value('fill-opacity') : undefined;
  const strokeOpacity = svg ? value('stroke-opacity') : undefined;
  // 简写、长写都写了的按写的先后，后写的赢（animation: none; animation-name: fade 的动画是 fade；animation-name: none; animation: fade 1s 的也是 fade）；
  // 带 -webkit- 前缀的写法一起算（见 lastOf）
  const animation = lastOf(block.body, ['animation', 'animation-name', '-webkit-animation', '-webkit-animation-name']);
  const mask = lastOf(block.body, ['mask', 'mask-image', '-webkit-mask', '-webkit-mask-image']);
  if (
    (opacity === undefined || OPAQUE_ARBITRARY.test(opacity)) &&
    (filter === undefined || NOTHING.test(filter) || !filterDims(filter)) &&
    (fillOpacity === undefined || OPAQUE_ARBITRARY.test(fillOpacity)) &&
    (strokeOpacity === undefined || OPAQUE_ARBITRARY.test(strokeOpacity)) &&
    (animation === undefined || NOTHING.test(animation)) &&
    (mask === undefined || NOTHING.test(mask))
  )
    return undefined;
  return { file, head: block.head, line: block.line, opacity, filter, fillOpacity, strokeOpacity, animation, mask, important: false, depth: block.depth };
}
const describeDim = (r: DimRule): string => {
  const written: Array<[string, string | undefined]> = [
    ['opacity', r.opacity],
    ['filter', r.filter],
    ['fill-opacity', r.fillOpacity],
    ['stroke-opacity', r.strokeOpacity],
    ['animation', r.animation],
    ['mask', r.mask],
  ];
  return `${r.file} 第 ${r.line} 行 ${r.head} {${written.filter(([, v]) => v !== undefined).map(([name, v]) => ` ${name}: ${v};`).join('')}}`;
};
/** 样式表里让「选择器最后一段里带着 isOwn 认得的类名」的元素自己变淡的规则（这个元素整段变淡，里面的都在里面） */
function dimRulesOn(isOwn: (className: string) => boolean, svg = false): DimRule[] {
  const out: DimRule[] = [];
  for (const [file, block] of allBlocks()) {
    if (block.head.startsWith('@')) continue;
    if (!byComma(block.head).some((part) => (ownClasses(subjectOf(part)) ?? []).some(isOwn))) continue;
    const rule = dimRuleOf(file, block, svg);
    if (rule) out.push(rule);
  }
  return out;
}
/** 样式表里让这几个类名的元素里面的东西变淡的规则：这些元素自己变淡（最后一段里写着它们），或者选择器前面写着它们（.x *、.x span） */
function dimRulesOf(classes: Set<string>, svg = false): DimRule[] {
  const out: DimRule[] = [];
  const escaped = [...classes].map((c) => new RegExp(`(?:^|[^\\w-])\\.${c.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}(?![\\w-])`));
  if (!escaped.length) return out;
  for (const [file, block] of allBlocks()) {
    if (block.head.startsWith('@')) continue;
    for (const part of byComma(block.head)) {
      const subject = subjectOf(part);
      const context = part.slice(0, part.length - subject.length);
      if (escaped.some((re) => re.test(context)) || (ownClasses(subject) ?? []).some((c) => classes.has(c))) {
        const rule = dimRuleOf(file, block, svg);
        if (rule) {
          out.push(rule);
          break;
        }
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
  const appends = localAppends(sf);
  const enums = localEnums(sf);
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
  /** 调用处写的属性 */
  const usageAttributes: ts.NodeArray<ts.JsxAttributeLike> = (ts.isJsxElement(usage) ? usage.openingElement : usage).attributes.properties;
  const usageAttr = (name: string): ts.JsxAttribute | undefined => usageAttributes.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === name);
  type Fn = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration;
  const isFn = (node: ts.Node | undefined): node is Fn => node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node));
  /** 声明变量的那一层：函数这几种，加类的构造方法、取值、赋值的方法 */
  const isScope = (node: ts.Node | undefined): boolean =>
    isFn(node) || (node !== undefined && (ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)));
  /** 提示条组件自己那个函数（包在 memo()、forwardRef() 里的，是里面那一个；类组件是 render 方法） */
  let componentFn: Fn | undefined;
  for (let up: ts.Node | undefined = alertRoot; up; up = up.parent) {
    if (isFn(up)) {
      componentFn = up;
      break;
    }
    if (up === alertDef) break;
  }
  /** 组件参数的名字（解构的按属性名）：定义里用到这些名字时，值取调用处的同名属性 */
  const defParams = new Set<string>();
  componentFn?.parameters.forEach((p) => {
    if (ts.isIdentifier(p.name)) defParams.add(p.name.text);
    else if (ts.isObjectBindingPattern(p.name)) {
      for (const el of p.name.elements) {
        if (!ts.isBindingElement(el)) continue;
        const named = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName : ts.isIdentifier(el.name) ? el.name : undefined;
        if (named) defParams.add(named.text);
      }
    }
  });
  /** 类组件里从 this.props 解构出来的名字：{ type, className } = this.props——名字 → 属性名 */
  const classProps = new Map<string, string>();
  if (ts.isClassDeclaration(alertDef)) {
    const find = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && peel(node.initializer).getText(sf) === 'this.props') {
        for (const el of node.name.elements) {
          if (!ts.isBindingElement(el)) continue;
          const named = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName : ts.isIdentifier(el.name) ? el.name : undefined;
          if (named) classProps.set(named.text, named.text);
        }
      }
      ts.forEachChild(node, find);
    };
    find(alertDef);
  }
  const unique = (list: string[]): string[] => [...new Set(list)];
  /** 拼出来的组合太多就不列了（按取不到算） */
  const STRINGS_CAP = 64;
  /** 调用处一个属性的取值：没写值的（只写了属性名）、写成字符串的、花括号里的 */
  const usageAttrStrings = (attr: ts.JsxAttribute | undefined, depth: number): string[] | undefined => {
    if (!attr) return undefined;
    if (!attr.initializer) return [''];
    return ts.isStringLiteral(attr.initializer) ? [attr.initializer.text] : stringsOf(attr.initializer, depth);
  };
  /** 对象里那一项的值 */
  const memberValue = (member: ts.ObjectLiteralElementLike): ts.Node | undefined =>
    ts.isPropertyAssignment(member) ? member.initializer : ts.isShorthandPropertyAssignment(member) ? member.name : undefined;
  /** 本文件里一个函数 return 的字：全部 return 合起来；箭头函数直接写的那个值也算；嵌套在里面的函数的 return 不算。
   *  有一支取不到就都取不到；一支 return 都没有的按空串算 */
  const returnsOf = (fn: Fn, depth: number): string[] | undefined => {
    if (ts.isArrowFunction(fn) && fn.body && !ts.isBlock(fn.body)) return stringsOf(fn.body, depth);
    const out: string[] = [];
    let bad = false;
    const visit = (node: ts.Node): void => {
      if (bad) return;
      if (ts.isReturnStatement(node)) {
        const value = node.expression ? stringsOf(node.expression, depth) : [''];
        if (value === undefined) bad = true;
        else out.push(...value);
        return;
      }
      if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) return;
      ts.forEachChild(node, visit);
    };
    if (fn.body) visit(fn.body);
    return bad ? undefined : unique(out.length ? out : ['']);
  };
  /** 本文件里一个定义能得出的字：函数取它 return 的；别的（变量）看等号右边那段 */
  const fromDef = (d: ts.Node, depth: number): string[] | undefined => (isFn(d) ? returnsOf(d, depth) : stringsOf(d, depth));
  /** 一个表达式能得出的全部字面量（去重）：字符串、模板串（每一段的取值拼出来的所有组合）、三元、加号拼接、括号和 as 这些；
   *  经过本文件里的变量（之后又用 += 往上接过字的，算接上去以后的——只算绑在同一处的）、本文件的函数（调它是为了拿它返回的字）、本文件的枚举成员、
   *  组件参数和 this.props.x（取调用处的属性）的跟进去取。别的取不到（从别的文件引入的、调别的函数得来的、参数、组合起来太多）回 undefined */
  const stringsOf = (node: ts.Node | undefined, depth: number): string[] | undefined => {
    if (!node || depth > 12) return undefined;
    const expr = ts.isJsxExpression(node) ? node.expression : peel(node);
    if (!expr) return undefined;
    if (ts.isStringLiteralLike(expr)) return [expr.text];
    if (expr.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(expr) && expr.text === 'undefined')) return [''];
    if (ts.isTemplateExpression(expr)) {
      let out = [expr.head.text];
      for (const span of expr.templateSpans) {
        const options = stringsOf(span.expression, depth + 1);
        if (!options) return undefined;
        out = out.flatMap((a) => options.map((b) => a + b + span.literal.text));
        if (out.length > STRINGS_CAP) return undefined;
      }
      return out;
    }
    if (ts.isConditionalExpression(expr)) {
      const yes = stringsOf(expr.whenTrue, depth + 1);
      const no = stringsOf(expr.whenFalse, depth + 1);
      return yes && no ? unique([...yes, ...no]) : undefined;
    }
    if (ts.isBinaryExpression(expr)) {
      const left = stringsOf(expr.left, depth + 1);
      const right = stringsOf(expr.right, depth + 1);
      if (!left || !right) return undefined;
      // 加号是拼起来；||、??、&& 是两支里的一支
      const out = expr.operatorToken.kind === ts.SyntaxKind.PlusToken ? left.flatMap((a) => right.map((b) => a + b)) : LOGICAL.includes(expr.operatorToken.kind) ? [...left, ...right] : undefined;
      return out && out.length <= STRINGS_CAP ? unique(out) : undefined;
    }
    if (ts.isIdentifier(expr)) {
      let out: string[] | undefined;
      if (defParams.has(expr.text)) out = usageAttrStrings(usageAttr(expr.text), depth + 1);
      else {
        const prop = classProps.get(expr.text);
        if (prop !== undefined) out = usageAttrStrings(usageAttr(prop), depth + 1);
        else {
          const values = (definitions.get(expr.text) ?? []).map((d) => fromDef(d, depth + 1));
          out = values.length && !values.some((v) => v === undefined) ? unique(values.flatMap((v) => v ?? [])) : undefined;
        }
      }
      // 之后又用 += 往上接了字的（rootCls += " opacity-60"；组件参数、this.props 上解构出来的也一样）：接上去的那一段跟着取，接在每一种取值的后面。
      // 只算和这里是同一个的——名字一样、绑在同一层声明的；别的函数里同名的参数、自己声明的同名变量上的 += 不接
      for (const append of appends.get(expr.text) ?? []) {
        if (!sameBinding(append.left, expr, expr.text)) continue;
        const tail = out && stringsOf(append.right, depth + 1);
        out = out && tail ? out.flatMap((a) => tail.map((b) => a + b)) : undefined;
        if (out && out.length > STRINGS_CAP) return undefined;
      }
      return out;
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      // 类组件里的 this.props.x：取调用处的属性
      if (ts.isPropertyAccessExpression(expr) && expr.expression.getText(sf) === 'this.props') return usageAttrStrings(usageAttr(expr.name.text), depth + 1);
      // 本文件的枚举成员（AlertTone.Success）：取它的值
      const member = ts.isPropertyAccessExpression(expr) ? enums.get(expr.expression.getText(sf))?.get(expr.name.text) : undefined;
      if (member !== undefined) return [member];
      // OBJ.key、OBJ[key]：对象是本文件里的对象字面量（或者就写在这儿）时，取里面那一项；方括号里是变量时，它的每一种取值各取一项，都取得到才算
      const literals = literalValuesOf(expr.expression, (name) => definitions.get(name) ?? []);
      const keys = ts.isPropertyAccessExpression(expr) ? [expr.name.text] : stringsOf(expr.argumentExpression, depth + 1);
      if (!keys || !literals.length) return undefined;
      const out: string[] = [];
      for (const key of keys) {
        const member = literals.map((d) => (ts.isObjectLiteralExpression(d) ? memberNamed(d, key, sf) : undefined)).find((m) => m !== undefined);
        const value = member ? stringsOf(memberValue(member), depth + 1) : undefined;
        if (!value) return undefined;
        out.push(...value);
      }
      return unique(out);
    }
    if (ts.isCallExpression(expr)) {
      if (MAKERS.test(expr.expression.getText(sf))) return undefined;
      const callee = expr.expression;
      const targets = ts.isIdentifier(callee) ? definitions.get(callee.text) ?? [] : ts.isPropertyAccessExpression(callee) ? [memberInit(callee, definitions)] : [];
      // 调的是本文件的函数、本文件里对象上的方法：取它 return 的
      const values = targets.map((d) => (d && isFn(d) ? returnsOf(d, depth + 1) : undefined));
      return values.length && !values.some((v) => v === undefined) ? unique(values.flatMap((v) => v ?? [])) : undefined;
    }
    return undefined;
  };

  /** 一段解构参数里有没有解构出来叫 name 的一个（{ className }、{ className: cls }、[className]） */
  const bindsName = (pattern: ts.Node, name: string): boolean =>
    ts.isIdentifier(pattern)
      ? pattern.text === name
      : ts.isObjectBindingPattern(pattern) || ts.isArrayBindingPattern(pattern)
        ? pattern.elements.some((el) => ts.isBindingElement(el) && ts.isIdentifier(el.name) && el.name.text === name)
        : false;
  /** 一个函数里有没有声明叫 name 的一个：参数上（解构出来叫 name 的也算），或者函数体里直接声明的变量、函数（嵌在里面的函数里声明的不算） */
  const declared = new Map<string, boolean>();
  const declares = (fn: ts.Node, name: string): boolean => {
    const key = `${fn.pos}\v${name}`;
    const cached = declared.get(key);
    if (cached !== undefined) return cached;
    let answer = false;
    const visit = (node: ts.Node): void => {
      if (answer) return;
      if (ts.isParameter(node)) answer = node.name !== undefined && bindsName(node.name, name);
      else if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name !== undefined && ts.isIdentifier(node.name)) answer = node.name.text === name;
      else if (node !== fn && isScope(node)) return;
      ts.forEachChild(node, visit);
    };
    visit(fn);
    declared.set(key, answer);
    return answer;
  };
  /** 名字叫 name 的这一个是在哪一层声明的：往外的第一个声明过这个名字的函数（组件的参数、函数体里的变量都算）；一层都没有的是整个文件的最外层 */
  const scopeOf = (node: ts.Node, name: string): ts.Node => {
    for (let up: ts.Node | undefined = node; up; up = up.parent) if (isScope(up) && declares(up, name)) return up;
    return sf;
  };
  /** 两处写着的同一个名字是不是同一个：绑在同一层声明的那个 */
  const sameBinding = (a: ts.Node, b: ts.Node, name: string): boolean => scopeOf(a, name) === scopeOf(b, name);
  /** 调用处（它的属性、它的子元素）里现写的元素：这份用例守的小字在这里面 */
  const content: number[] = [];
  const unknown: number[] = [];
  /** 认不出的写法具体是哪一段（根节点类名里取不到值的那一段） */
  const unknownWhy: string[] = [];
  /** 外面几层元素的类名（查样式表里有没有让它们、它们里面的东西变淡的规则） */
  const outerClasses = new Set<string>();
  const colored: string[] = [];
  const handwritten: string[] = [];
  const inlineStyled: number[] = [];
  const dimmed: string[] = [];
  /** 提示条里面现写的元素的小写标签名（div、span 这些；组件渲染出来的是什么标签，这里认不出） */
  const tagsInside = new Set<string>();
  /** 提示条里画着字的 SVG 元素的标签名（小写）：text、tspan，和里面画着字的 svg、g */
  const paintTags = new Set<string>();
  /** 提示条里面的元素带着的类名 */
  const innerClasses = new Set<string>();
  /** SVG 画的字一路带着的类名（见 textAncestors，加提示条根节点的） */
  const textClasses = new Set<string>();
  /** 进定义时从外面带下来的层，一层一个（每层是引用处外面每一层带着的类名，一种结果一个字符串）：定义里渲染出来的元素，在页面上是包在它们里面的 */
  const pathSets: string[][] = [];
  /** 现在走进的这一段在不在 svg 里面（引用处在 svg 里面，带进来的）：和 pathSets 一起进出 */
  const svgPaths: boolean[] = [];
  /** 包着别的本文件组件的那些层带着的类名（一种结果一个字符串；那些组件里用 SVG 画字，fill、stroke、透明度字跟着用） */
  const textOutcomes: string[] = [];
  /** 现在一路走进来的定义（调用处本身不算） */
  const defStack: ts.Node[] = [];
  /** 渲染出来带 SVG 画的字的定义：它的引用处外面带着的类，字也跟着用 */
  const defsRenderingText = new Set<ts.Node>();
  /** 提示条根节点拼出来的每一种结果里的类名 */
  const rootClasses = new Set<string>();
  /** 外面几层带的 fill、stroke（提示条里有 SVG 画的字、字跟着用时才算） */
  const outerPaint: string[] = [];
  /** 外面几层带的 SVG 的字的透明度（同上） */
  const outerFaint: string[] = [];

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
   *  带透明度的（opacity-100 这些等于不变的不算）、内联样式里改 --foreground 的拦；它的类名在样式表里有给里面的元素设文字颜色、改 --foreground 的规则
   *  （.x * { color }、.x { --foreground: … }）的也拦；类名记下来，最后查样式表里有没有让它、让它里面的东西变淡的规则。
   *  提示条里有 SVG 画的字时，它带着的 fill、stroke、字的透明度字也跟着用。
   *  whole：children 经函数、调用转了一道、分不清哪几层真包着它，按包着提示条的组件里全部元素查——并排的元素也查，报话里不说「外面包着的一层」 */
  const WHOLE = '（包着提示条的组件里，分不清哪几层真包着它，全查）';
  const checkOuterElement = (outer: El, whole = false): void => {
    const line = lineOf(sf, outer);
    const where = whole ? '包着提示条的组件里的元素' : '外面包着的一层';
    const mark = whole ? WHOLE : '（外面包着的一层）';
    if (outer.attributes.properties.some(ts.isJsxSpreadAttribute)) unknown.push(line);
    const classes = new Set<string>();
    for (const outcome of classNamesOf(sf, outer, new Set())) {
      if (outcome === null) {
        unknown.push(line);
        continue;
      }
      const forced = textColorClasses(outcome).filter((raw) => textColorClasses(raw, true).length > 0 || reachesInside(raw));
      if (forced.length) colored.push(`第 ${line} 行 ${forced.join(' ')}${mark}`);
      const faint = opacityClasses(outcome);
      if (faint.length) dimmed.push(`第 ${line} 行 ${faint.join(' ')}${mark}`);
      // 提示条里有 SVG 画的字时，这几层带着的 fill、stroke（fill-、stroke- 开头的工具类，[fill:…]）和字的透明度（[fill-opacity:0.5]）字也跟着用：先记下
      const paint = paintClasses(outcome);
      if (paint.length) outerPaint.push(`第 ${line} 行 ${paint.join(' ')}${mark}`);
      const faintText = opacityClasses(outcome, true).filter((c) => !faint.includes(c));
      if (faintText.length) outerFaint.push(`第 ${line} 行 ${faintText.join(' ')}${mark}`);
      outcome.split(/\s+/).filter(Boolean).forEach((c) => {
        classes.add(c);
        outerClasses.add(c);
      });
    }
    const effect = styleEffect(outer);
    if (effect !== 'none' && effect !== 'plain') colored.push(`第 ${line} 行 style（${where}，${effect === 'foreground' ? '改了 --foreground' : '认不出'}）`);
    for (const r of colorRulesReaching(classes)) colored.push(`${describe(r)}——${where}的类名，这条规则管到了里面的元素`);
  };

  /** 这一层是本文件里定义的组件时，它定义里的每个元素都按外面的规矩查；定义里再用到本文件组件的接着查（同一个只查一遍） */
  const checkOuterTree = (def: ts.Node, seen: Set<ts.Node>): void => {
    seen.add(def);
    const visit = (node: ts.Node): void => {
      if (isElement(node)) {
        checkOuterElement(node, true);
        for (const inner of definitions.get(node.tagName.getText(sf)) ?? []) if (!seen.has(inner)) checkOuterTree(inner, seen);
      }
      ts.forEachChild(node, visit);
    };
    visit(def);
  };
  /** 本文件组件包着 children 的那几层元素：{children}、{props.children} 所在位置的祖先元素，里面再用到本文件组件的接着找（同一个只找一遍）。
   *  和提示条并排的元素够不着提示条里面的文字，不算。children 不是这样直接渲染出来的（传给了别的组件、经函数或调用转了一道、改过、没渲染）
   *  回 null——分不清，按全部元素查 */
  const enveloping = (def: ts.Node, seen: Set<ts.Node>): El[] | null => {
    if (seen.has(def)) return [];
    seen.add(def);
    const spots: ts.Node[] = [];
    let other = false;
    const find = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === 'children' && !isDeclarationName(node)) {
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
        // 到了组件定义本身（箭头函数直接写的那个值），或者是在 return 的后面：就是这个组件渲染的，包着的都找齐了
        if (up === def || ts.isReturnStatement(up)) break;
        if (ts.isJsxElement(up)) {
          out.push(up.openingElement);
          continue;
        }
        if (ts.isJsxFragment(up) || ts.isConditionalExpression(up) || ts.isParenthesizedExpression(up) || ts.isArrayLiteralExpression(up) || ts.isAsExpression(up) || ts.isSatisfiesExpression(up) || ts.isNonNullExpression(up) || ts.isTypeAssertionExpression(up) || (ts.isBinaryExpression(up) && LOGICAL.includes(up.operatorToken.kind))) continue;
        // 只有花括号本身（{<div>{children}</div>}、{cond && <div>{children}</div>}）不算一层，接着往上找
        if (ts.isJsxExpression(up) && !ts.isJsxAttribute(up.parent)) continue;
        // children 放在属性里传给了别的组件（body={<div>{children}</div>}——那个组件怎么渲染它，这里看不出来）、经函数或调用转了一道
        // （放进 map 的回调里、传给了别的函数），或者放进了变量、对象里：哪几层真包着它分不清，按全部元素查
        other = true;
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
  /** 名字是 on… 开头的属性：事件处理 */
  const HANDLER_ATTR = /^on[A-Z]/;
  /** 定义里的事件处理：事件处理的属性（名字是 on… 开头的），和只在事件处理里用到的函数——属性里写着名字的（onClick={exportCsv}、onClick={this.exportCsv}）、
   *  属性里现写的函数里调到的（onClick={() => fire(1)}；const fire = useCallback(() => …, []) 这种包在调用里的也算）、只在它们里面才调到的（一层层往下算：
   *  按钮调 b、b 调 a；自己调自己的那一处不算用到）。用到它的地方有一处不在事件处理里的（渲染的路上也调它——{fmt()}），就不算：它里面写的字会在提示条里。
   *  按名字找用到的地方，不分作用域。用到的地方不算赋值号左边那一处、不算把方法绑回它自己身上的那一处；换个名字交给别处用的（const g = go、
   *  const bound = go.bind(this)），那个名字也算这个函数的名字。回「这个节点在不在事件处理里」 */
  const handlerScopeOf = (def: ts.Node): ((node: ts.Node) => boolean) => {
    const handlers: ts.Node[] = [];
    const collect = (node: ts.Node): void => {
      if (ts.isJsxAttribute(node) && HANDLER_ATTR.test(node.name.getText(sf)) && !renderPropOf(node)) handlers.push(node);
      ts.forEachChild(node, collect);
    };
    collect(def);
    const named = new Map<Fn, Set<string>>();
    /** 赋值号左边那个名字（go = …、this.go = …、obj.go = …）；不是这几种回 undefined */
    const assignedName = (left: ts.Node): string | undefined => (ts.isIdentifier(left) ? left.text : ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.name) ? left.name.text : undefined);
    /** 写进去的那一处（赋值号左边）：是在给它赋值，不是在用它的值 */
    const writtenHere = (id: ts.Node): boolean => {
      const p = id.parent;
      if (ts.isBinaryExpression(p) && p.left === id && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
      return ts.isPropertyAccessExpression(p) && p.name === id && writtenHere(p);
    };
    /** 这一处在取绑定副本（go.bind(this)、this.go.bind(this)、obj.go.bind(this)）：回被绑的那个名字；不是的回 undefined */
    const boundName = (call: ts.Node): string | undefined => {
      const dot = ts.isCallExpression(call) ? call.expression : undefined;
      if (!(dot && ts.isPropertyAccessExpression(dot))) return undefined;
      return ts.isIdentifier(dot.name) && dot.name.text === 'bind' ? assignedName(dot.expression) : undefined;
    };
    /** 这个标识符是在取它自己的绑定副本：回那一处调用；不是回 undefined */
    const bindCopyOf = (id: ts.Identifier): ts.Node | undefined => {
      const own = id.parent;
      const on = ts.isPropertyAccessExpression(own) && own.name === id ? own : id;
      const dot = on.parent;
      return ts.isPropertyAccessExpression(dot) && dot.expression === on && boundName(dot.parent) === id.text ? dot.parent : undefined;
    };
    /** 取绑定副本的那一处不算在这个地方用了它，只有两种：绑回它自己身上（this.handleClick = this.handleClick.bind(this)）、交给一个新变量（const bound = go.bind(this)——
     *  新名字下面另有算法）。交给别的属性、当参数传出去、当场就调的（go.bind(this)()——上面是调用，不是声明）照旧算用到（认不清后来在哪儿用，照旧报） */
    const rebinding = (id: ts.Identifier): boolean => {
      const copy = bindCopyOf(id);
      if (!copy) return false;
      const p = copy.parent;
      return ts.isVariableDeclaration(p) || (ts.isBinaryExpression(p) && p.right === copy && assignedName(p.left) === id.text);
    };
    /** 等号右边只是某个函数换了样子的，回那个函数的名字：标识符本身（const g = go，包着括号、as 的也算），或者它的绑定副本（const bound = go.bind(this)） */
    const aliasSource = (init: ts.Node | undefined): string | undefined => {
      const core = init ? peel(init) : undefined;
      return core && ts.isIdentifier(core) ? core.text : core && ts.isCallExpression(core) ? boundName(core) : undefined;
    };
    /** 这个标识符是某个变量声明的等号右边那个函数本身（const g = go、const g = (go as () => void)）：只是换个名字，不算在这个地方用了它 */
    const aliasing = (id: ts.Node): boolean => {
      let clad: ts.Node = id;
      for (;;) {
        const p = clad.parent;
        if (!(ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p))) break;
        clad = p;
      }
      const decl = clad.parent;
      return ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && peel(decl.initializer ?? id) === id;
    };
    /** 定义里的变量声明（换名字的那几处从这里找） */
    const decls: ts.VariableDeclaration[] = [];
    /** 每个名字在定义里当值用到的地方（声明的名字不算，赋值号左边的不算，取绑定副本的那两种不算，换个名字的等号右边不算） */
    const uses = new Map<string, ts.Node[]>();
    const walk = (node: ts.Node): void => {
      if (isFn(node)) {
        const name = fnNameOf(node);
        if (name !== undefined) named.set(node, new Set([name]));
      } else if (ts.isVariableDeclaration(node)) decls.push(node);
      else if (ts.isIdentifier(node) && !isDeclarationName(node) && !writtenHere(node) && !rebinding(node) && !aliasing(node)) uses.set(node.text, [...(uses.get(node.text) ?? []), node]);
      ts.forEachChild(node, walk);
    };
    walk(def);
    /** 换名字的几处 [新名字, 原来的名字]：const g = go、const g = (go as () => void)、const bound = go.bind(this) */
    const aliases: Array<[string, string]> = [];
    for (const decl of decls) {
      if (!ts.isIdentifier(decl.name)) continue;
      const source = aliasSource(decl.initializer);
      if (source !== undefined) aliases.push([decl.name.text, source]);
    }
    // 只是换个名字、换个绑定交给别处用的：那个名字也算这个函数的，算到不再增加为止
    for (let grew = true; grew; ) {
      grew = false;
      for (const [alias, source] of aliases) {
        for (const names of named.values()) {
          if (names.has(source) && !names.has(alias)) {
            names.add(alias);
            grew = true;
          }
        }
      }
    }
    /** 在不在 node 这一个里面 */
    const inside = (node: ts.Node, of: ts.Node): boolean => {
      for (let up: ts.Node | undefined = node; up; up = up.parent) if (up === of) return true;
      return false;
    };
    /** 事件处理用的函数 */
    const handlerFns = new Set<Fn>();
    /** 在事件处理的属性里，或者在事件处理用的函数里 */
    const inHandler = (node: ts.Node): boolean => {
      for (let up: ts.Node | undefined = node; up && up !== def; up = up.parent) {
        if (handlers.includes(up)) return true;
        if (isFn(up) && handlerFns.has(up)) return true;
      }
      return false;
    };
    // 一层层往下算：b 先算进来，才看得出只在 b 里用到的 a 也在事件处理里；算到不再增加为止
    for (let grew = true; grew; ) {
      grew = false;
      for (const [fn, names] of named) {
        if (handlerFns.has(fn)) continue;
        const outside = [...names].flatMap((name) => uses.get(name) ?? []).filter((use) => !inside(use, fn));
        if (outside.length && outside.every(inHandler)) {
          handlerFns.add(fn);
          grew = true;
        }
      }
    }
    return inHandler;
  };
  /** on… 开头的属性挂在本文件组件上、组件定义里把这个参数当值用了（见 readsProp）：这不是事件处理，是个渲染属性——里面写的东西渲染在提示条里，
   *  要进去查。挂在别的组件上的、定义读不到的、定义里只把它交给自己的事件处理的，照旧当事件处理 */
  const renderProps = new Map<ts.JsxAttribute, boolean>();
  const renderPropOf = (attr: ts.JsxAttribute): boolean => {
    const cached = renderProps.get(attr);
    if (cached !== undefined) return cached;
    renderProps.set(attr, false); // 组件互相引用成环时，这一处先当不是
    const holder = attr.parent.parent;
    const answer = holder !== undefined && isElement(holder) && (definitions.get(holder.tagName.getText(sf)) ?? []).some((def) => readsProp(def, attr.name.getText(sf)));
    renderProps.set(attr, answer);
    return answer;
  };
  /** 组件定义里把叫 name 的参数当值用了：解构出来的那个名字（{ onEmpty }、换了名字的 { onEmpty: show }——参数上、函数体里、类组件的 this.props 上、
   *  赋值的解构里的都一样）、props.onEmpty、props["onEmpty"]、类组件里的 this.props.onEmpty，在它自己的事件处理以外的地方取它的值（见 handlerScopeOf）。
   *  分不清读没读这一个属性的也当它读了：没解构的那个参数（props）整个交出去的（{...props}、Object.values(props)）、下标不是写着的字符串的
 *  （props[key]）、解构时留着余下的（{ title, ...rest }，之后交下去——只认从 props 上解构的：参数上写的、等号右边是 props、this.props 的，类组件的构造器参数
 *  就是组件的那个参数；从数组、
   *  别的对象上解构的不相干）、往深一层解构的（{ onEmpty: { render } }、{ onEmpty: [first] }）。按名字找，不分作用域 */
  const readsProp = (def: ts.Node, name: string): boolean => {
    // 定义里那个函数本身（包在 memo()、forwardRef() 里的是里面那一个）：顺着调用的括号往里找，第一个函数
    const fnOf = (node: ts.Node | undefined): Fn | undefined => {
      if (isFn(node)) return node;
      if (node && ts.isCallExpression(node)) for (const a of node.arguments) {
        const hit = fnOf(a);
        if (hit) return hit;
      }
      return undefined;
    };
    // 类组件的构造器就是「组件的那个函数」：它的参数就是组件的那个参数（constructor(props)、constructor({ onDone, ...rest })）
    const ctor = ts.isClassDeclaration(def) ? def.members.find((m) => ts.isConstructorDeclaration(m)) : undefined;
    const fn: { parameters: ts.NodeArray<ts.ParameterDeclaration> } | undefined = fnOf(def) ?? ctor;
    /** 没解构的那个参数的名字（props）：这一整个（类组件的 this.props 在 isWhole 里按写法认） */
    const whole = new Set<string>();
    for (const p of fn?.parameters ?? []) if (ts.isIdentifier(p.name)) whole.add(p.name.text);
    const isWhole = (node: ts.Node): boolean => node.getText(sf) === 'this.props' || (ts.isIdentifier(node) && whole.has(node.text));
    /** 解构时留着余下的那一项，是不是从 props 上解构的：这段解构是组件那个函数的参数，或者是一个声明的名字、等号右边是 props、this.props（嵌在别的项里的
     *  { box: { title, ...rest } } 顺着往外找） */
    const restOfProps = (el: ts.BindingElement): boolean => {
      let holder: ts.Node | undefined = el.parent;
      while (holder && ts.isObjectBindingPattern(holder)) {
        const outer: ts.Node = holder.parent;
        if (ts.isParameter(outer)) return outer.parent === fn;
        if (ts.isVariableDeclaration(outer)) return outer.initializer !== undefined && isWhole(peel(outer.initializer));
        if (!ts.isBindingElement(outer)) return false;
        holder = outer.parent;
      }
      return false;
    };
    const inHandler = handlerScopeOf(def);
    /** 定义里当这个名字用的：名字本身，和解构出来换了名字的（{ onEmpty: show } 里的 show） */
    const bound = new Set<string>([name]);
    /** 分不清、当它读了：往深一层解构的 */
    let deeper = false;
    /** 一段解构里对着 name 的那一项，在定义里叫什么（{ onEmpty } 这种没换名字的本来就在里面）；换成的不是单个名字的，是取它的里面的东西 */
    const bind = (pattern: ts.ObjectBindingPattern): void => {
      for (const el of pattern.elements) {
        if (!ts.isBindingElement(el)) continue;
        const prop = el.propertyName;
        if (prop && (ts.isIdentifier(prop) || ts.isStringLiteralLike(prop)) && prop.text === name) {
          if (ts.isIdentifier(el.name)) bound.add(el.name.text);
          else deeper = true;
        }
      }
    };
    // 先把各处解构出来换了名字的都记下（先用、后在下面解构的也认得），再找
    const collect = (node: ts.Node): void => {
      if (ts.isObjectBindingPattern(node)) bind(node);
      else if (ts.isBindingElement(node) && node.dotDotDotToken !== undefined && restOfProps(node)) deeper = true;
      ts.forEachChild(node, collect);
    };
    collect(def);
    if (deeper) return true;
    /** 取它的某一项（props.title、props["title"]、const { title } = props） */
    const memberOf = (id: ts.Node): boolean => {
      const p = id.parent;
      if (ts.isPropertyAccessExpression(p)) return p.expression === id;
      if (ts.isElementAccessExpression(p)) return p.expression === id && p.argumentExpression !== undefined && ts.isStringLiteralLike(p.argumentExpression);
      return ts.isVariableDeclaration(p) && p.initializer === id && ts.isObjectBindingPattern(p.name);
    };
    /** 构造器里原样交给父类的（super(props)）：交给的是 React.Component 自己，不是渲染的路上用了它，不算整个交出去 */
    const handedToSuper = (id: ts.Node): boolean => {
      const p = id.parent;
      return ts.isCallExpression(p) && p.expression.kind === ts.SyntaxKind.SuperKeyword && p.arguments.some((a) => a === id);
    };
    let found = false;
    const scan = (node: ts.Node): void => {
      if (found) return;
      if (ts.isIdentifier(node) && bound.has(node.text) && !isDeclarationName(node) && !inHandler(node)) found = true;
      // props["onEmpty"]()：下标是写着的字符串的
      else if (ts.isElementAccessExpression(node) && isWhole(node.expression) && node.argumentExpression !== undefined && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === name && !inHandler(node)) found = true;
      // 整个交出去的（{...props}、Object.values(props)）、下标不是写着的字符串的（props[key]）：分不清，当它读了
      else if (isWhole(node) && !isDeclarationName(node) && !memberOf(node) && !handedToSuper(node) && !inHandler(node)) found = true;
      if (!found) ts.forEachChild(node, scan);
    };
    scan(def);
    return found;
  };
  /** 定义里用 jsx()、createElement()、cloneElement() 造元素、改 children：类名认不出。事件处理里造的不算（见 handlerScopeOf）：
   *  点了以后才跑，造出来的节点不在包着提示条的元素里 */
  const makersIn = (def: ts.Node): void => {
    const inHandler = handlerScopeOf(def);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && MAKERS.test(node.expression.getText(sf)) && !inHandler(node)) unknown.push(lineOf(sf, node));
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
      else wrap.forEach((el) => checkOuterElement(el));
    }
  }

  /** 属性里写着一个名字是 name 的（不分大小写） */
  const attributeNamed = (node: El, name: string): ts.JsxAttribute | undefined => node.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf).toLowerCase() === name);
  /** 这一层自己的 JSX 里面画着字（SVG 的 text、tspan）：自闭合的里面没有东西 */
  const textWithin = (node: El): boolean => {
    let found = false;
    const visit = (n: ts.Node): void => {
      if (found) return;
      if (isElement(n) && /^(?:text|tspan)$/.test(n.tagName.getText(sf))) {
        found = true;
        return;
      }
      ts.forEachChild(n, visit);
    };
    if (ts.isJsxOpeningElement(node)) visit(node.parent);
    return found;
  };
  /** 事件处理的属性（名字是 on… 开头的）：里面写的东西点了以后才渲染，不在包着它的元素里面。挂在本文件组件上的渲染属性
   *  （onDone={() => <text />}，定义里当值用了）不是事件处理，照常往下看 */
  const handlerOnly = (n: ts.Node): boolean => ts.isJsxAttribute(n) && HANDLER_ATTR.test(n.name.getText(sf)) && !renderPropOf(n);
  /** 这个节点用到的是哪个本文件定义：本文件的组件（<DraftHint />），或者写着本文件名字的标识符（{el}、renderHint()）——声明里的名字不算 */
  const referencedName = (n: ts.Node): string | undefined => (isElement(n) ? n.tagName.getText(sf) : ts.isIdentifier(n) && !isDeclarationName(n) ? n.text : undefined);
  /** 画着 SVG 的字的本文件定义（按名字找定义，不分作用域）：定义的 JSX 里面直接有 text、tspan 的，和用到这些定义的——<DraftHint />、{el}、调它、
   *  取它的属性，一层套一层也算。里面画的是图标（path）的不算；事件处理里用到的不算（见 handlerOnly） */
  const defsDrawingText = new Set<ts.Node>();
  {
    /** 用到某个定义的定义们（反着查）：顺着「谁用到谁」把「画着字」往外传一遍 */
    const users = new Map<ts.Node, ts.Node[]>();
    for (const defs of definitions.values()) {
      for (const def of defs) {
        const look = (n: ts.Node): void => {
          if (isElement(n) && /^(?:text|tspan)$/.test(n.tagName.getText(sf))) defsDrawingText.add(def);
          else if (handlerOnly(n)) return;
          else {
            const name = referencedName(n);
            if (name !== undefined) {
              for (const d of definitions.get(name) ?? []) {
                if (d === def) continue; // 自己用到自己（递归的组件），传不出去什么
                users.set(d, [...(users.get(d) ?? []), def]);
              }
            }
          }
          ts.forEachChild(n, look);
        };
        look(def);
      }
    }
    for (const draws of defsDrawingText) for (const user of users.get(draws) ?? []) if (!defsDrawingText.has(user)) defsDrawingText.add(user);
  }
  /** 这一层里面画着字：写在它自己的 JSX 里面的（见 textWithin），或者是它里面用到的本文件组件、放着元素的常量渲染出来的（见 defsDrawingText）。
   *  事件处理的属性里写的不算（见 handlerOnly） */
  const svgTextWithin = (node: El): boolean => {
    let found = false;
    const visit = (n: ts.Node): void => {
      if (found) return;
      if (handlerOnly(n)) return;
      const name = referencedName(n);
      if ((isElement(n) && /^(?:text|tspan)$/.test(name ?? '')) || (name !== undefined && (definitions.get(name) ?? []).some((d) => defsDrawingText.has(d)))) {
        found = true;
        return;
      }
      ts.forEachChild(n, visit);
    };
    if (ts.isJsxOpeningElement(node)) visit(node.parent);
    return found;
  };
  /** 图标那个位置的类（b-alert-ico）包着字：字放进去就跟着图标用色调色。自闭合的图标（本文件以外的导入件、或者本文件里只画 svg/g/导入图标的组件）
   *  和 svg、g 不算（经空片 <>…</> 包着的也一样）；children / dangerouslySetInnerHTML 属性（含自闭合的 <span className="b-alert-ico" children="字" />）、
   *  空片里放着字、本文件里渲染文字的自闭合组件（<IcoTxt />）都算。图标位置放本文件以外的自闭合组件、裸子类继承基类 render 的认不出 */
  const iconKeeperWrapsText = (node: El): boolean => {
    const hasContentAttr = (el: El): boolean =>
      el.attributes.properties.some((p) => ts.isJsxAttribute(p) && (p.name.getText(sf) === 'children' || p.name.getText(sf) === 'dangerouslySetInnerHTML'));
    if (hasContentAttr(node)) return true;
    const element = ts.isJsxOpeningElement(node) ? node.parent : undefined;
    if (!element) return false;
    const seen = new Set<ts.Node>();
    /** 类组件里按名字找自己的成员（方法、属性初始值、getter），供 this.xxx() / this.xxx 解析 */
    const classMemberOf = (cls: ts.ClassLikeDeclaration | undefined, name: string): ts.Node | undefined => {
      if (!cls) return undefined;
      for (const m of cls.members) {
        if ((ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m)) && m.name.getText(sf) === name) return m;
        if (ts.isPropertyDeclaration(m) && m.name.getText(sf) === name && m.initializer) return m.initializer;
      }
      return undefined;
    };
    /** 节点是本文件里的表达式或返回值，会不会渲染出文字（fromReturn：写在函数 return 里的，查不到的标识符/属性/调用当作会渲染出字；顶层别名如 const MyIcon = Icon 不算） */
    const exprRendersText = (raw: ts.Node, fromReturn: boolean, cls?: ts.ClassLikeDeclaration): boolean => {
      const e = peel(raw);
      if (ts.isJsxElement(e) || ts.isJsxSelfClosingElement(e) || ts.isJsxFragment(e)) return holds(e);
      if (ts.isStringLiteralLike(e)) return e.text.trim() !== '';
      if (ts.isTemplateExpression(e) || ts.isNumericLiteral(e)) return true;
      if (e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.FalseKeyword || e.kind === ts.SyntaxKind.TrueKeyword) return false;
      if (ts.isConditionalExpression(e)) return exprRendersText(e.whenTrue, fromReturn, cls) || exprRendersText(e.whenFalse, fromReturn, cls);
      if (ts.isBinaryExpression(e)) {
        const k = e.operatorToken.kind;
        if (k === ts.SyntaxKind.AmpersandAmpersandToken) return exprRendersText(e.right, fromReturn, cls);
        if (k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.QuestionQuestionToken) return exprRendersText(e.left, fromReturn, cls) || exprRendersText(e.right, fromReturn, cls);
        if (k === ts.SyntaxKind.PlusToken) return fromReturn;
        return false;
      }
      if (ts.isArrayLiteralExpression(e)) return e.elements.some((el) => !ts.isOmittedExpression(el) && !ts.isSpreadElement(el) && exprRendersText(el, fromReturn, cls));
      if (ts.isIdentifier(e)) {
        if (e.text === 'undefined') return false;
        const defs = definitions.get(e.text);
        return defs ? defs.some((d) => defRendersText(d)) : fromReturn;
      }
      if (ts.isPropertyAccessExpression(e)) {
        if (e.expression.kind === ts.SyntaxKind.ThisKeyword) {
          const own = classMemberOf(cls, e.name.text);
          if (own) return defRendersText(own, cls);
        }
        const member = memberInit(e, definitions);
        return member ? defRendersText(member) : fromReturn;
      }
      if (ts.isElementAccessExpression(e)) {
        const member = memberInit(e, definitions);
        if (member) return defRendersText(member);
        const literals = literalValuesOf(e.expression, (name) => definitions.get(name) ?? []);
        if (literals.length) {
          return literals.some((lit) =>
            ts.isObjectLiteralExpression(lit)
              ? lit.properties.some((p) => (ts.isPropertyAssignment(p) ? exprRendersText(p.initializer, fromReturn, cls) : ts.isShorthandPropertyAssignment(p) ? exprRendersText(p.name, fromReturn, cls) : false))
              : lit.elements.some((el) => !ts.isOmittedExpression(el) && !ts.isSpreadElement(el) && exprRendersText(el, fromReturn, cls)),
          );
        }
        return fromReturn;
      }
      if (ts.isCallExpression(e)) {
        if (MAKERS.test(e.expression.getText(sf))) return true;
        const callee = peel(e.expression);
        if (ts.isIdentifier(callee)) {
          const defs = definitions.get(callee.text);
          if (defs) return defs.some((d) => defRendersText(d));
        }
        if (ts.isPropertyAccessExpression(callee)) {
          if (callee.expression.kind === ts.SyntaxKind.ThisKeyword) {
            const own = classMemberOf(cls, callee.name.text);
            if (own) return defRendersText(own, cls);
          }
          const member = memberInit(callee, definitions);
          if (member) return defRendersText(member);
        }
        if (isFunctionLike(callee)) return defRendersText(callee, cls);
        // 包在 memo() / forwardRef() / useMemo() / arr.map() 里的函数或本文件组件引用；
        // 都没解析到（如 return String(p.n)）时按 fromReturn 回退：return 位置认不出的调用保守算会渲染出字
        let inspected = false;
        for (const arg of e.arguments) {
          if (ts.isSpreadElement(arg)) continue;
          const a = peel(arg);
          if (isFunctionLike(a)) {
            inspected = true;
            if (defRendersText(a, cls)) return true;
          } else if (ts.isCallExpression(a) && /^(?:React\.)?(?:memo|forwardRef)$/.test(a.expression.getText(sf))) {
            inspected = true;
            if (exprRendersText(a, false, cls)) return true;
          } else if (ts.isIdentifier(a)) {
            const fnDefs = (definitions.get(a.text) ?? []).filter((d) => isFunctionLike(peel(d)));
            if (fnDefs.length) {
              inspected = true;
              if (fnDefs.some((d) => defRendersText(d))) return true;
            }
          }
        }
        return inspected ? false : fromReturn;
      }
      return false;
    };
    /** 本文件里一个定义（函数、类组件、memo/forwardRef、常量）渲染出来的东西有没有字 */
    const defRendersText = (raw: ts.Node, cls?: ts.ClassLikeDeclaration): boolean => {
      const def = ts.isExpression(raw) ? peel(raw) : raw;
      if (seen.has(def)) return false;
      seen.add(def);
      if (ts.isPropertyAssignment(def)) return defRendersText(def.initializer);
      if (ts.isShorthandPropertyAssignment(def)) return exprRendersText(def.name, false);
      if (ts.isArrowFunction(def) && !ts.isBlock(def.body)) return exprRendersText(def.body, true, cls);
      if (ts.isFunctionDeclaration(def) || ts.isFunctionExpression(def) || ts.isArrowFunction(def) || ts.isMethodDeclaration(def) || ts.isGetAccessorDeclaration(def)) {
        let found = false;
        const scan = (n: ts.Node): void => {
          if (found) return;
          if (n !== def && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n))) return;
          if (ts.isReturnStatement(n) && n.expression && exprRendersText(n.expression, true, cls)) { found = true; return; }
          ts.forEachChild(n, scan);
        };
        if (def.body) scan(def.body);
        return found;
      }
      if (ts.isClassDeclaration(def) || ts.isClassExpression(def)) {
        const render = classMemberOf(def, 'render');
        return render ? defRendersText(render, def) : false;
      }
      return exprRendersText(def, false, cls);
    };
    /** 这个子节点里放着字或者别的元素（空片算一层，看它里面放着的；自闭合组件查本文件定义里有没有渲染文字） */
    const holds = (child: ts.Node): boolean => {
      if (ts.isJsxText(child)) return child.text.trim() !== '';
      if (ts.isJsxExpression(child)) return child.expression !== undefined;
      if (ts.isJsxFragment(child)) return child.children.some(holds);
      if (ts.isJsxElement(child)) return hasContentAttr(child.openingElement) || !/^(?:svg|g)$/.test(tagNameOf(sf, child));
      if (ts.isJsxSelfClosingElement(child)) {
        if (hasContentAttr(child)) return true;
        if (ts.isPropertyAccessExpression(child.tagName)) {
          const member = memberInit(child.tagName, definitions);
          return member ? defRendersText(member) : false;
        }
        return (definitions.get(tagNameOf(sf, child)) ?? []).some((d) => defRendersText(d));
      }
      return false;
    };
    return element.children.some(holds);
  };
  /** 从 from 这个位置往外，它所在的那一段里包着它的元素带着的类名（每种结果一个字符串；在提示条组件、别的本文件组件的定义里，到定义本身为止；在调用处，到调用处
   *  那个元素为止——再往外的〔调用处的上头、文件里别的东西〕不是它的祖先），加上进定义时从外面带下来的那几层；from 自己是元素的话，它自己的类也在 */
  const textAncestors = (from: ts.Node): string[] => {
    const out: string[] = [];
    pathSets.forEach((level) => out.push(...level));
    for (let holder = from.parent; holder && holder !== enteredDef() && holder !== usage; holder = holder.parent) {
      const el = ts.isJsxElement(holder) ? holder.openingElement : ts.isJsxSelfClosingElement(holder) ? holder : undefined;
      if (el) for (const outcome of classNamesOf(sf, el, new Set())) if (outcome !== null) out.push(outcome);
    }
    if (isElement(from)) for (const outcome of classNamesOf(sf, from, new Set())) if (outcome !== null) out.push(outcome);
    return out;
  };
  /** 几种类名结果拆成类名 */
  const classesOf = (outcomes: string[]): Set<string> => new Set(outcomes.flatMap((o) => o.split(/\s+/)).filter(Boolean));
  /** SVG 的元素上写透明度的属性：opacity（整段）、fill-opacity、stroke-opacity（都是继承的，外面一层写了字跟着用）；JSX 里写成 fillOpacity、strokeOpacity 的也一样
   *  （属性名去掉连字符、不分大小写对） */
  const FAINT_SVG_ATTR = new Set(['opacity', 'fillopacity', 'strokeopacity']);
  /** 这个元素在不在 svg 里面（svg 自己也算）：往外找到提示条根节点为止 */
  const inSvg = (node: El): boolean => {
    if (node.tagName.getText(sf) === 'svg') return true;
    for (let holder = node.parent; holder; holder = holder.parent) {
      const opening = ts.isJsxElement(holder) ? holder.openingElement : undefined;
      if (opening === alertRoot) return opening.tagName.getText(sf) === 'svg';
      if (opening && opening.tagName.getText(sf) === 'svg') return true;
    }
    return false;
  };
  /** 提示条里面的一个元素。类名认不出的、展开属性的、在标签上写颜色的（color 属性、<font>）报认不出；带自己的文字颜色的（SVG 里面画字的
   *  text、tspan、包着字的 svg、g 自己设 fill、stroke 的也算）、带透明度的（SVG 的字上写的 fill-opacity、opacity 这些展示属性、filter、mask 也算）、内联样式的记下来；
   *  手写的类自己带文字颜色的也算；图标保留色调色——别的字不放进图标的位置（b-alert-ico 包着字）。
   *  短标题在可读修饰类之下用的也是常规文字色，不另管 */
  const checkElement = (node: El): void => {
    const line = lineOf(sf, node);
    const tag = node.tagName.getText(sf);
    const host = /^[a-z][\w-]*$/.test(tag);
    if (host) tagsInside.add(tag);
    if (node.attributes.properties.some(ts.isJsxSpreadAttribute)) unknown.push(line);
    // color 属性只认标签名是小写的（div、span、svg 这些）：组件的属性叫 color 的，是组件自己的事，不是在标签上写颜色
    if (tag.toLowerCase() === 'font' || (host && attributeNamed(node, 'color'))) unknown.push(line);
    // SVG 里画字的元素：text、tspan 自己，和 svg 里面包着字的（svg、g，别的容器也一样；fill、stroke、透明度都是继承的，字跟着用）——字写在这个元素自己的
    // JSX 里面的，或者是它里面用到的本文件组件、放着元素的常量渲染出来的（<g fill="#8a8a8a"><DraftHint /></g>）。自闭合的里面没有东西
    // 在 svg 里面：自己的 JSX 这么包着的，或者引用处在 svg 里面带进来的
    const svgHere = inSvg(node) || (svgPaths[svgPaths.length - 1] ?? false);
    const paints = tag === 'text' || tag === 'tspan' || (svgHere && svgTextWithin(node));
    // 字写在这个元素自己的 JSX 里面的：它带的 fill-、stroke- 工具类、[fill-opacity:…] 在这儿报；经本文件组件、常量渲染的字不在这儿报——走完按引用处
    // 外面带着的报一遍（见 textOutcomes），免得报两遍
    const drawsHere = tag === 'text' || tag === 'tspan' || (svgHere && textWithin(node));
    if (paints) {
      // 按标签选到它的规则（text { fill }）查样式表时用
      paintTags.add(tag.toLowerCase());
      for (const name of ['fill', 'stroke']) {
        const value = attributeNamed(node, name)?.initializer;
        if (!value) continue;
        if (ts.isStringLiteral(value) && (NOTHING.test(value.text.trim()) || CURRENT_COLOR.test(value.text.trim()))) continue;
        if (ts.isStringLiteral(value)) colored.push(`第 ${line} 行 ${name}=${value.text}（SVG 画的字）`);
        else unknown.push(line);
      }
      // 透明度：等于 1 的、跟外面的不算；小于 1 的报；认不出值的（变量、只写了属性名）报认不出
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || !FAINT_SVG_ATTR.has(attr.name.getText(sf).toLowerCase().replace(/-/g, ''))) continue;
        const init = attr.initializer;
        const text = !init ? undefined : ts.isStringLiteral(init) ? init.text.trim() : ts.isJsxExpression(init) && init.expression && ts.isNumericLiteral(init.expression) ? init.expression.text : undefined;
        const ratio = text === undefined ? undefined : OPAQUE_ARBITRARY.test(text) ? 1 : ratioOf(text);
        if (ratio === undefined) unknown.push(line);
        else if (ratio < 1 - 1e-9) dimmed.push(`第 ${line} 行 ${attr.name.getText(sf)}=${text}（SVG 的字）`);
      }
      // 滤镜、蒙版的展示属性和样式表里写的是一回事：filter 按参数看（见 filterDims），蒙版的设了就算、none 不算；取不到值的报认不出
      for (const name of ['filter', 'mask']) {
        const value = attributeNamed(node, name)?.initializer;
        if (!value) continue;
        if (!ts.isStringLiteral(value)) unknown.push(line);
        else if (name === 'filter' ? filterDims(value.text) : !NOTHING.test(value.text.trim())) dimmed.push(`第 ${line} 行 ${name}=${value.text}（SVG 的字）`);
      }
    }
    // 这个元素带着的类（类名的每一种结果里的）：看有没有图标的那个类（b-alert-ico），和样式表里给它设了 fill、stroke 的规则
    const keepers = new Set<string>();
    for (const outcome of classNamesOf(sf, node, new Set())) if (outcome !== null) outcome.split(/\s+/).forEach((c) => keepers.add(c));
    // 记下「里面的元素带着的类」——图标那个位置的类不算：图标不是字，样式表里只淡图标的规则（.b-alert-ico { opacity }）不拦。字放进图标的位置由下一行报；
    // 图标里面画着 SVG 的字时，它带着的类按 SVG 的字那一套查（textClasses）。短标题是字，照算
    keepers.forEach((c) => { if (c !== 'b-alert-ico') innerClasses.add(c); });
    // 图标那个位置包着字：字跟着图标用色调色
    if (keepers.has('b-alert-ico') && iconKeeperWrapsText(node)) handwritten.push(`第 ${line} 行 b-alert-ico 里放了字（那个位置的字是图标的色调色）`);
    // SVG 画的字一路带着的类（它自己的、所在的那一段里往外每一层的、进定义时从外面带下来的、提示条根节点的）只记下来，走完再查一遍样式表：
    // fill、stroke、透明度都是继承的，字跟着用——设了 fill、stroke 的规则是字的颜色，设了透明度的让它变淡。现在走进的这几个定义里画着字，记下：
    // 它们在别处被用到时，那里外面带着的类，这些字也跟着用
    if (paints) {
      defStack.forEach((d) => defsRenderingText.add(d));
      // 进定义时从外面带下来的那几层：工具类走完按 SVG 的字再查一遍（查元素那一处查不到——包着引用处的那一层，它自己的 JSX 里面没有 text）
      pathSets.forEach((level) => textOutcomes.push(...level));
      classesOf(textAncestors(node)).forEach((c) => textClasses.add(c));
      rootClasses.forEach((c) => textClasses.add(c));
    }
    for (const outcome of classNamesOf(sf, node, new Set())) {
      if (outcome === null) {
        unknown.push(line);
        continue;
      }
      const own = textColorClasses(outcome);
      if (own.length) colored.push(`第 ${line} 行 ${own.join(' ')}`);
      // SVG 的字：fill-、stroke- 开头的工具类也是字的颜色（只算写在自己 JSX 里的，见 drawsHere）
      const paint = drawsHere ? paintClasses(outcome) : [];
      if (paint.length) colored.push(`第 ${line} 行 ${paint.join(' ')}（SVG 画的字）`);
      const faint = opacityClasses(outcome);
      if (faint.length) dimmed.push(`第 ${line} 行 ${faint.join(' ')}`);
      // SVG 的字：方括号里写的字的透明度（[fill-opacity:0.5]）——同样只算写在自己 JSX 里的
      const faintText = drawsHere ? opacityClasses(outcome, true).filter((c) => !faint.includes(c)) : [];
      if (faintText.length) dimmed.push(`第 ${line} 行 ${faintText.join(' ')}（SVG 的字）`);
      const toned = outcome.split(/\s+/).filter((c) => ownColor.has(c) && !ALERT_TONE_KEEPERS.includes(c));
      if (toned.length) handwritten.push(`第 ${line} 行 ${toned.join(' ')}`);
    }
    if (hasStyleAttribute(sf, node)) inlineStyled.push(line);
  };

  /** 提示条组件自己最外层的那个元素：类名是组件拼的，拼出来的每一种结果都看。那里写了带 ! 的文字颜色工具类、给里面的元素设颜色的工具类，
   *  每一个提示条都跟着变；不带 ! 的文字颜色压不过样式里可读修饰类那条规则，不算。拼进去的手写类自己带文字颜色的、设透明度的、内联样式
   *  同样会盖过去。根节点上展开了属性的（{...ROOT_STYLE}）：带进来什么看不见，报认不出 */
  let rootChecked = false;
  const checkAlertRoot = (): void => {
    const line = lineOf(sf, alertRoot);
    if (alertRoot.attributes.properties.some(ts.isJsxSpreadAttribute)) {
      unknown.push(line);
      unknownWhy.push(`第 ${line} 行提示条根节点上展开了属性（带进来什么看不见）`);
    }
    if (hasStyleAttribute(sf, alertRoot)) inlineStyled.push(line);
    const init = classNameInitializer(sf, alertRoot);
    if (!init) return;
    const outcomes = stringsOf(init, 0);
    if (!outcomes) {
      unknown.push(line);
      unknownWhy.push(`第 ${line} 行 className 里有一段取不到值（${init.getText(sf).slice(0, 60)}）`);
      return;
    }
    for (const outcome of outcomes) {
      const classes = outcome.split(/\s+/).filter(Boolean);
      classes.forEach((c) => rootClasses.add(c));
      const forced = textColorClasses(outcome, true);
      if (forced.length) colored.push(`第 ${line} 行 ${forced.join(' ')}`);
      // 给里面的元素设颜色的工具类（*:text-…、[&_span]:text-…）
      const inside = classes.filter((c) => reachesInside(c));
      if (inside.length) colored.push(`第 ${line} 行 ${inside.join(' ')}（根节点上，给里面的元素设颜色）`);
      const faint = opacityClasses(outcome);
      if (faint.length) dimmed.push(`第 ${line} 行 ${faint.join(' ')}`);
      // 拼进去的手写类自己带文字颜色的也算（提示条自己的那几个类不在此：它们的先后由下一条用例守着；图标和短标题保留色调色）
      const tonedRoot = classes.filter((c) => !isAlertRootClassName(c) && !ALERT_TONE_KEEPERS.includes(c) && ownColor.has(c));
      if (tonedRoot.length) handwritten.push(`第 ${line} 行 ${tonedRoot.join(' ')}`);
    }
  };

  /** 引用所在的位置按哪种规矩查：'render' 是会渲染出元素的位置（JSX 的花括号里、children 和 render 属性里，定义里面值往外流的地方沿用
   *  进来时的那一种）——本文件的组件、函数、放着元素的常量都进去查；'attr' 是别的属性里的——放着元素的常量、调本文件的函数进去查，
   *  本文件的函数（调它的、写着名字的）进去查，函数按 'render' 查；undefined 是别的属性里的函数的返回值——不渲染在提示条里，
   *  里面不跟着引用查。事件处理的属性（名字是 on… 开头的，onClick={…}）里写的整个不进去查：点了以后才跑，里面的元素渲染在别处
   *  （挂在本文件组件上、组件定义里把它当值用了的渲染属性不算事件处理，照别的属性进去查，见 renderPropOf） */
  type Realm = 'render' | 'attr' | undefined;
  /** 进过的定义：同一种规矩下只进一遍（互相引用成环的也转得出来） */
  const entered = new Set<string>();
  /** 这些是「引用处在 svg 里面」进过的：头一遍从 svg 外面进过、后来又在 svg 里面用到的，带着 svg 再进一遍——定义里包着字的那几层只有在 svg 里面才管到字 */
  const enteredInSvg = new Set<string>();
  /** 现在走进的是哪个定义（调用处本身是 undefined；defStack 的顶）：查一个元素的祖先时到它为止 */
  const enteredDef = (): ts.Node | undefined => defStack[defStack.length - 1];
  /** 引用的那个地方在不在 svg 里面：从它往外到所在那一段的边上为止（同 textAncestors）有没有 svg。定义里渲染出来的元素，在页面上是包在它里面的 */
  const insideSvg = (from: ts.Node): boolean => {
    for (let holder = from.parent; holder && holder !== enteredDef() && holder !== usage; holder = holder.parent) {
      const el = ts.isJsxElement(holder) ? holder.openingElement : undefined;
      if (el && el.tagName.getText(sf) === 'svg') return true;
    }
    return false;
  };
  /** 进定义时带进去的「在不在 svg 里面」：外面带进来的，或者引用处自己在 svg 里面 */
  const fromInSvg = (from: ts.Node): boolean => (svgPaths[svgPaths.length - 1] ?? false) || insideSvg(from);
  /** 走进一个定义（from 是引用它的地方、用它的那个元素）。进来时把 from 外面带着的类带下去——定义里渲染出来的元素，在页面上是包在它们里面的；
   *  已经走进过的定义里画着字的话，from 外面带着的类那些字也跟着用，记下来 */
  const enter = (def: ts.Node | undefined, realm: Realm, from: ts.Node): void => {
    if (!def) return;
    const key = `${realm}\v${def.pos}`;
    const inSvg = fromInSvg(from);
    if (entered.has(key) && (!inSvg || enteredInSvg.has(key))) {
      if (defsRenderingText.has(def)) {
        const carried = textAncestors(from);
        carried.forEach((o) => textOutcomes.push(o));
        classesOf(carried).forEach((c) => textClasses.add(c));
      }
      return;
    }
    entered.add(key);
    if (inSvg) enteredInSvg.add(key);
    pathSets.push(textAncestors(from));
    svgPaths.push(inSvg);
    defStack.push(def);
    visit(def, realm);
    defStack.pop();
    pathSets.pop();
    svgPaths.pop();
  };
  /** JSX 里的按位置（花括号里、children、render 属性里是 'render'，别的属性是 'attr'）；定义里面值往外流的地方沿用进来时的那一种 */
  const placeOf = (node: ts.Node, realm: Realm): Realm => positionOf(sf, node as ts.Expression) ?? (flowsOut(node) ? realm : undefined);
  /** 这个节点是直接写在某个属性里的（属性值那一个节点，属性本身也算）：回那个属性；不是回 undefined。
   *  往里再走的节点到不了这儿——事件处理的属性，走到属性值那一个节点就回去了 */
  const attributeHolding = (node: ts.Node): ts.JsxAttribute | undefined => {
    const p: ts.Node | undefined = node.parent;
    if (p && ts.isJsxAttribute(p)) return p;
    if (p && ts.isJsxExpression(p) && p.parent !== undefined && ts.isJsxAttribute(p.parent)) return p.parent;
    return undefined;
  };
  /** 走一段语法树：现写的元素逐个查；引用、调用、取属性按所在位置的规矩跟到定义里去（见 Realm）；调别的函数的（返回文字的居多）
   *  返回什么读不到，不进去查也不报——和从别的文件引入的组件一样；参数里写的照常往下看 */
  const visit = (node: ts.Node, realm: Realm): void => {
    // 事件处理的属性里写的（onClick={…}，隔着括号、三元的、调用的、现写的函数的也算）：点了以后才跑，里面的元素渲染在别处——整个不进去查。
    // 名字是 on… 开头、可是挂在本文件组件上的渲染属性（onEmpty={() => …}）不是事件处理，照常往下查
    const holding = attributeHolding(node);
    if (holding && HANDLER_ATTR.test(holding.name.getText(sf)) && !renderPropOf(holding)) return;
    if (ts.isIdentifier(node)) {
      const place = placeOf(node, realm);
      // 属性里引用的本文件的函数（title={renderTitle}）：它渲染出来的东西在提示条里，按 'render' 查
      if (place) for (const def of definitions.get(node.text) ?? []) enter(def, place === 'attr' && isFunctionLike(peel(def)) ? 'render' : place, node);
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
        targets.forEach((def) => enter(def, place, node));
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
      if (member) return enter(member, place, node);
      // 对象是本文件里的对象字面量、方括号里的下标取得到值：进它指着的那一项（数组按数字下标也是）；取不到值的、越界的报认不出
      // （进整个对象会把别的项也当成渲染出来的，报出来的行还不在提示条里）
      const literals = ts.isElementAccessExpression(node) ? literalValuesOf(node.expression, (name) => definitions.get(name) ?? []) : [];
      if (ts.isElementAccessExpression(node) && literals.length) {
        const line = lineOf(sf, node);
        // 下标：数字字面量直接认（STEPS[0]），别的取它的值（NOTES["short"]、NOTES[kind]）
        const keys = ts.isNumericLiteral(node.argumentExpression) ? [node.argumentExpression.text] : stringsOf(node.argumentExpression, 0);
        // 下标是个数字：数组字面量取下标指着的那一项（越界的、这一项空着的、展开出来的认不出）；对象字面量照旧取这个名字的属性
        const index = keys?.length === 1 && /^(?:0|[1-9]\d*)$/.test(keys[0]) ? Number(keys[0]) : undefined;
        const members = index === undefined
          ? (keys ?? []).map((key) => (ts.isObjectLiteralExpression(literals[0]) ? memberNamed(literals[0], key, sf) : undefined))
          : literals.map((d) => {
              if (!ts.isArrayLiteralExpression(d)) return ts.isObjectLiteralExpression(d) && keys !== undefined ? memberNamed(d, keys[0], sf) : undefined;
              const item = d.elements[index];
              return item && !ts.isOmittedExpression(item) && !ts.isSpreadElement(item) ? item : undefined;
            });
        if (!keys || !members.length || members.some((m) => m === undefined)) {
          unknown.push(line);
          return;
        }
        for (const m of members) if (m) enter(m, place, node);
        return;
      }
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
            checkAlertRoot();
          }
        } else {
          checkElement(node);
          for (const def of definitions.get(node.tagName.getText(sf)) ?? []) enter(def, placeOf(node, realm) ?? 'render', node);
        }
      }
    } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      // 属性里现写的函数（icon={() => …}）：里面的元素在提示条里，按 'render' 查；事件处理的属性里写的，进这个函数之前就已经回去了
      const inner = positionOf(sf, node) === 'attr' ? 'render' : realm;
      ts.forEachChild(node, (child) => visit(child, inner));
      return;
    }
    ts.forEachChild(node, (child) => visit(child, realm));
  };
  visit(usage, 'render');
  // 提示条里有 SVG 画的字时，外面几层带着的 fill、stroke、字的透明度它也跟着用；样式表里按标签选到它的规则（不带上下文的 text { fill }、前面写着提示条的
  // .b-alert text { fill }）给它设了 fill、stroke 的，也是字的颜色
  if (paintTags.size) {
    // 包着别的本文件组件的那些层带的 fill、stroke 工具类、[fill:…]、[fill-opacity:…]、[stroke-opacity:…]（那些组件里用 SVG 画的字跟着用）；
    // 别的让字变淡的工具类（opacity-60、blur-sm 这些）那一层自己进 checkElement 时就报了，这里不重报
    for (const outcome of new Set(textOutcomes)) {
      const paint = paintClasses(outcome);
      if (paint.length) colored.push(`${outcome}——包着别的本文件组件的一层带的 ${paint.join(' ')}（里面用 SVG 画的字跟着用）`);
      const svgOnly = opacityClasses(outcome, true).filter((c) => opacityClasses(c, false).length === 0);
      if (svgOnly.length) dimmed.push(`${outcome}——包着别的本文件组件的一层带的 ${svgOnly.join(' ')}（里面用 SVG 画的字跟着变淡）`);
    }
    for (const r of paintRulesOn(outerClasses)) colored.push(`${r}——外面包着的几层的类名，这条规则给它设了 fill、stroke（SVG 画的字跟着用）`);
    colored.push(...outerPaint);
    dimmed.push(...outerFaint);
    for (const r of colorRulesInside(paintTags, paintRuleOf)) colored.push(`${r.file} 第 ${r.line} 行 ${r.head}——按标签选到 SVG 画的字的规则，给它设了 fill、stroke`);
  }
  // SVG 的字一路带着的类（见 textAncestors；里面包着它的本文件组件在别处被用到时，那里外面带着的类也算），样式表里给它设了 fill、stroke 的：也是字的颜色
  for (const r of paintRulesOn(textClasses)) colored.push(`${r}——SVG 画的字一路带着的类名，这条规则给它设了 fill、stroke`);
  // 调用处里现写的元素：开标签的属性里、子元素里
  const countContent = (node: ts.Node): void => {
    if (isElement(node)) content.push(lineOf(sf, node));
    ts.forEachChild(node, countContent);
  };
  if (ts.isJsxElement(usage)) {
    ts.forEachChild(usage.openingElement, countContent);
    usage.children.forEach(countContent);
  }

  // 样式表里让提示条根节点、正文容器、里面用到的标签变淡的规则（.b-alert--readable { opacity }、.b-alert-body { filter }、span { opacity }），
  // 和提示条根节点、里面的元素带着的类变淡的（.b-draft-note { opacity }）；提示条里有 SVG 画的字时，按标签选的、字一路带着的类里设了 fill-opacity 的也算
  const dimInside = [
    ...dimRulesOn((name) => rootClasses.has(name) || isAlertRootClassName(name) || name === 'b-alert-body'),
    ...dimRulesOn((name) => innerClasses.has(name)),
    ...colorRulesInside(tagsInside, (file, block) => dimRuleOf(file, block, paintTags.size > 0)),
    ...(paintTags.size ? dimRulesOn((name) => textClasses.has(name), true) : []),
  ];
  const dimOuter = dimRulesOf(outerClasses, paintTags.size > 0);
  assert.deepEqual(
    unknown,
    [],
    `提示条里的类名、写法认不出（只认 JSX 写法，类名只认字符串、模板串、三元和字面量用加号拼的；属性不展开——提示条根节点上的也不展开，不在标签上写颜色；用 jsx()、createElement()、cloneElement() 造元素、改 children 的认不出；对象里方括号的下标取不到值的、数组下标越界的认不出；提示条根节点的类名里拼进去的本文件的变量、函数、组件参数取不到值的认不出）：第 ${unknown.join('、')} 行${unknownWhy.length ? `——${unknownWhy.join('；')}` : ''}`,
  );
  assert.ok(content.length >= 1, '提示条里还有内容——这份用例守的辅助小字没了的话，确认后改用例');
  assert.deepEqual(
    unique(colored),
    [],
    '提示条里的文字不带自己的文字颜色，SVG 里画的字不自己设 fill、stroke（标签上、fill- stroke- 开头的工具类上和 [fill:…] 方括号属性上、它和外面几层带的类的样式表规则上、按标签选到它的规则上都不设；svg、g 上写 fill、stroke 属性、里面放本文件组件画的字的也算；图标要带色调色的，像提示条自己的图标那样用登记过的手写类——这份用例分不清组件渲染出来的是图标还是文字）',
  );
  assert.deepEqual(unique(handwritten), [], '提示条里的文字不用自带文字颜色的手写类，也不放进图标的位置（b-alert-ico 包着字；图标自己除外）——确实要用的，先量对比度、再改这份用例');
  assert.deepEqual(inlineStyled, [], `提示条里不写内联样式（不改颜色的也不写——这份用例分不清）：第 ${inlineStyled.join('、')} 行`);
  assert.deepEqual(
    unique(dimmed),
    [],
    `提示条里面、外面包着的几层、提示条根节点不带透明度（整段变淡，和文字颜色变浅是一个效果；让字变淡、变糊的滤镜工具类，让字变淡的动画，SVG 的字上的 fill-opacity、opacity 这些也算；标签上 filter、mask 属性包着字的也算）：${unique(dimmed).join('；')}`,
  );
  assert.deepEqual(
    dimInside.map(describeDim),
    [],
    '样式表里不设透明度、滤镜让提示条根节点、正文容器、里面的元素变淡（小字跟着变淡、变糊；里面的元素带着的类、SVG 的字的 fill-opacity 也算；动画、蒙版认不出里面改没改，设了就算）——确实要加的，先量对比度、再改这份用例',
  );
  assert.deepEqual(dimOuter.map(describeDim), [], '样式表里不设透明度、滤镜让外面包着的几层变淡——提示条整段跟着变淡');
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

// ───────────── 其余标签：公告标签、大厅标签、结果标签（本地票 136q）─────────────
//
// 公告标签 .ann-tag（公告中心、公告详情、中标通知书，七个变体）、大厅标签 .hall-tag（开标大厅，三个变体）的文字色
// 和 .b-tag 是同一组浅色：白底上 2.04–3.08:1、灰底上 2.80:1；大厅里按状态在行内写同色文字的两处是 2.14–3.17:1
// （待解密 2.14、解密成功 2.60、解密失败 3.17），带 text-success 的四处 2.60:1（正文要求 4.5:1）。
// 改法和 .b-tag 一样：文字统一用常规文字色，色调靠底色和边框区分。守着：
//  - 样式表：给这两组标签本身设文字颜色的只有各自基础类那一条（.ann-tag、.hall-tag），值是常规文字色、是顶层规则；
//    各变体的规则还在，底色和边框照旧按色调区分（大厅的「唱标 ≠ 投递」本来就是透明底，只看边框），
//    公告标签七个两两不同——文字统一了以后色调只靠它们；
//  - 页面：清单里每个用到这两组标签的文件，标签（className 的某一种结果里写着这组类名的元素）的类名每一种结果都认得出
//    （只认字符串、模板串、三元、字面量用加号拼的，和从本文件顶层的对照表里取的——那张表在本文件里只定义过一次、是顶层的 const、初值是对象字面量，
//    取一项时每一项都是字符串，取一项的某个属性时每一项都是对象字面量、要的那一项都是字符串；别的认不出——名字按名字找、不看作用域，
//    里层再声明一个同名的也算定义了两处）、带着基础类；
//    不带设文字颜色的工具类（带 ! 的会盖过样式里的常规文字色；不带 ! 的压不过它、不起作用，也不许带着）、
//    不带自带文字颜色的手写类（这组标签自己的类不算）；内联样式不写，或者只写底色和边框
//    （background、background-color、border、border-color、border-width、border-style——大厅里解密状态、确认状态两个标签的底色、边框色
//    是按状态算出来的，写在行内；文字颜色、透明度、滤镜、重新定义 --foreground 的都会让字不是常规文字色；写成字符串的、
//    经过变量函数的、对象里有展开的认不出）；不展开属性。这组标签的类名只写在标签的 className 上
//    （查询用的选择器、data-* 里写了的算写到别处）；
//    标签的边框色要有来源：带着设了色调的变体类，或者在行内样式里写边框色。基础类里写了 border 简写、又没有分层，
//    边框色跟着文字色走——文字改成常规文字色以后，「签名」「与投递一致」四个标签的边框就由绿变深了（评审抓到的）；
//    行内边框色的值得是直接写出来的（字符串、模板串、数字，每一支都写着的三元）；写成条件、变量、函数调用的，
//    没有值的那一支边框色又跟着文字色走——那样还得带着设了色调的变体类（第二轮评审指出的）；
//    空串、只有空白的字符串不算写着的——React 把它赋成空串，和没有值一样（第五轮评审指出的）；
//    写成 border 简写的，值里要看得见颜色（# 或括号：var(…)、color-mix(…) 这些）才算（第三轮评审指出，用户 2026-12-09 裁定收）——
//    看不见颜色的简写（border: "1px solid"；写颜色名字的 "1px solid red" 认不出、也算）一定生效，边框色跟着文字色走，
//    行内样式压过变体类：带着变体类也救不回来（第四轮评审指出的第一条）；
//    行内样式按写的顺序一项一项设下去：可能没有值的 border、borderColor 排在后面，挂到页面上以后会被赋成空串、把前面的边框色一起清掉
//    ——带着变体类的落回变体类，没有的落回基础类、就是深色的（第四轮评审指出的第二条）；
//    所以底色、边框不用工具类写：bg-、border- 开头的工具类压不过没分层的基础类和变体类，写和不写一样、或者只生效一半；
//  - 清单：全门户写到这两组标签的源码文件都在清单里；
//  - 项目详情页结果卡的结果标签（内联写法，没有自己的类）：文字颜色直接写常规文字色，不从结果对照表取
//    （对照表里「受邀 · 未投递」是弱化色），底色照旧从对照表取；不带设文字颜色的工具类和自带颜色的手写类，不展开属性。
//    它外面那层标题行（.bc-hd）自己设了次级文字色——去掉行内的文字颜色不会落回常规文字色，所以是明写。
// 口径（可以改）：从别的文件引入的变量、函数、组件里拼着的类名读不到；对照表按写下来的初值认，之后改它哪一项的（T.A = …）看不出来；
//  三元另一支里没有这组类名的（undefined、空串、别的类）不要求带基础类——那一支里它不是标签；
//  按容器、元素类型选到标签的选择器（.hall-desc td span）、按属性选到的（[class*="ann-tag"]）不查；
//  样式表里给标签里面的元素设颜色的规则不查，外面一层给里面的元素设颜色的（[&_span]:text-…）也不查；
//  让字变淡的透明度、滤镜（工具类和样式表规则）不在这里管；
//  内联样式只认底色、边框那六个属性，别的（圆角、内边距，值为 undefined 的也算）照拦——这份用例分不清哪些会让字变色；
//  条件块里（@media print）给标签设文字颜色照拦；结果标签的文字颜色只认 var(--foreground) 这一种写法（var(--fg) 值相同也拦）；
//  border 简写里写颜色名字的（"1px solid red"）、颜色在模板串的表达式里的，认不出、按看不见颜色报；写的是 none 或 transparent 的，
//  也按看不见颜色报（宁可多报，带着变体类也报）——这几种在简写里带上颜色，或者去掉这一项、改写 borderColor（带变体类救不回来）；
//  值整个从 CSS 变量来的（border: "var(--tag-border)"）里面有没有颜色看不见，按带着颜色算；括号不一定是颜色（calc(…) 也算写了颜色）；
//  border-top 这些分边简写不在底色、边框那六个属性里，照拦。

/** 公告标签：基础类 ann-tag，或变体 ann-tag--…（--sm、--lg 是尺寸，--primary 这些是色调） */
const isAnnTagClassName = (name: string): boolean => name === 'ann-tag' || /^ann-tag--[\w-]+$/.test(name);
/** 大厅标签：基础类 hall-tag，或变体 hall-tag--… */
const isHallTagClassName = (name: string): boolean => name === 'hall-tag' || /^hall-tag--[\w-]+$/.test(name);
/** 文本里写到公告标签的类名：按记号认，ann-tags、xann-tag 不算 */
const mentionsAnnTag = (text: string): boolean => /(?:^|[^\w-])ann-tag(?!\w)/.test(text);
/** 文本里写到大厅标签的类名 */
const mentionsHallTag = (text: string): boolean => /(?:^|[^\w-])hall-tag(?!\w)/.test(text);
/** 写到公告标签的源码文件（相对 src）：新增用到它的文件时在这里加一行 */
const ANN_TAG_FILES = ['app/(main)/announcements/[id]/page.tsx', 'app/(main)/announcements/page.tsx', 'app/(main)/award-letters/page.tsx'];
/** 写到大厅标签的源码文件（相对 src） */
const HALL_TAG_FILES = ['app/(main)/my-bids/[projectId]/opening-hall/page.tsx'];
/** 项目详情页（结果卡的结果标签在这里） */
const OUTCOME_PAGE = 'app/(main)/bids/[id]/page.tsx';
/** 标签上内联样式只许写的属性：底色、边框 */
const TAG_STYLE_OK = new Set(['background', 'backgroundColor', 'border', 'borderColor', 'borderWidth', 'borderStyle']);
/** 两组标签设了色调的变体：[选择器, 是不是有底色]（尺寸变体 --sm、--lg 不设色调，不在里面）。
 *  新增变体时在这里加一行——标签的边框色从这些变体来，或者在行内样式里写 */
const TAG_VARIANTS: Array<[string, boolean]> = [
  ['.ann-tag--primary', true],
  ['.ann-tag--success', true],
  ['.ann-tag--warning', true],
  ['.ann-tag--info', true],
  ['.ann-tag--light-success', true],
  ['.ann-tag--light-warning', true],
  ['.ann-tag--light-info', true],
  ['.hall-tag--success', true],
  ['.hall-tag--info', true],
  ['.hall-tag--warning-plain', false],
];
/** 类名里设底色、边框的工具类：bg-、border- 开头的（带 ! 的、带条件前缀的都算） */
function surfaceUtilities(outcome: string): string[] {
  return outcome.split(/\s+/).filter(Boolean).filter((raw) => /^(?:bg|border)-/.test(bareUtility(raw)));
}
/** 两组标签各一份：名称、清单、认类名的两个判法、基础类 */
const TAG_FAMILIES: Array<[string, string[], (text: string) => boolean, (name: string) => boolean, string]> = [
  ['公告标签', ANN_TAG_FILES, mentionsAnnTag, isAnnTagClassName, 'ann-tag'],
  ['大厅标签', HALL_TAG_FILES, mentionsHallTag, isHallTagClassName, 'hall-tag'],
];

test('其余标签·样式：给公告标签、大厅标签设文字颜色的只有各自基础类那一条，用常规文字色（哪个样式表都算，但要是顶层规则）', () => {
  for (const [label, , , isOwn, base] of TAG_FAMILIES) {
    const rules = colorRulesOn(isOwn);
    assert.deepEqual(
      rules.map((r) => [r.head, effective(r), r.foreground, r.depth]),
      [[`.${base}`, 'var(--foreground)', undefined, 0]],
      `${label}：给标签本身设文字颜色的只有基础类那一条，值是常规文字色、不改它取的变量、是顶层规则（挪进条件块、分层里就不算）——实际：${
        rules.map(describe).join('；') || '一条也没有'
      }`,
    );
  }
});

test('其余标签·样式：各变体的规则还在，边框照旧按色调区分，底色照旧（透明底的只看边框）；同组的几个两两不同', () => {
  /** 选择器 → 底色、边框 */
  const looks = new Map<string, string>();
  for (const [selector, filled] of TAG_VARIANTS) {
    // 顶层的规则按先后合并，同名属性写在后面的生效
    const props = new Map(allBlocks().filter(([, b]) => b.depth === 0 && byComma(b.head).includes(selector)).flatMap(([, b]) => [...declarations(b.body)]));
    assert.ok(props.size > 0, `${selector} 的规则还在（顶层）`);
    assert.ok(hasBorderColor(props), `${selector} 的边框色还在——文字统一成常规文字色以后色调靠它区分`);
    if (filled) assert.ok(hasBackground(props), `${selector} 的底色还在`);
    looks.set(
      selector,
      JSON.stringify([...props].filter(([k, v]) => !NOTHING.test(v) && (/^(?:background|background-color)$/.test(k) || /^border(?:-(?:top|right|bottom|left))?(?:-color)?$/.test(k)))),
    );
  }
  for (const [label, , , isOwn] of TAG_FAMILIES) {
    const mine = TAG_VARIANTS.map(([selector]) => selector).filter((selector) => isOwn(selector.slice(1)));
    assert.equal(new Set(mine.map((selector) => looks.get(selector))).size, mine.length, `${label}：几个变体的底色、边框两两不同——都改成同一种，标签就分不出色调了`);
  }
});

// ───────────── 页面：语法树 ─────────────

/** 一个名字在文件里的几处声明：变量（带初值、是不是 const、是不是写在文件顶层）、解构出来的、参数、catch 的、函数、类、枚举 */
type NameDecl = { init: ts.Expression | undefined; top: boolean; const: boolean };
function nameDeclarations(sf: ts.SourceFile): Map<string, NameDecl[]> {
  const out = new Map<string, NameDecl[]>();
  const add = (name: ts.Identifier, decl: NameDecl): void => {
    out.set(name.text, [...(out.get(name.text) ?? []), decl]);
  };
  /** 解构出来的名字：[a, b] = …、{ a, b: { c } } = … 里的每一项都算声明过了 */
  const bind = (name: ts.BindingName, decl: NameDecl): void => {
    if (ts.isIdentifier(name)) add(name, decl);
    else for (const element of name.elements) if (ts.isBindingElement(element) && !ts.isOmittedExpression(element)) bind(element.name, decl);
  };
  const visit = (node: ts.Node, top: boolean): void => {
    if (ts.isVariableDeclaration(node)) bind(node.name, { init: node.initializer, top, const: !!ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0 });
    else if (ts.isParameter(node)) bind(node.name, { init: undefined, top: false, const: false });
    else if (ts.isCatchClause(node) && node.variableDeclaration) bind(node.variableDeclaration.name, { init: undefined, top: false, const: false });
    else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isEnumDeclaration(node)) && node.name) add(node.name, { init: undefined, top: false, const: false });
    ts.forEachChild(node, (child) => visit(child, false));
  };
  for (const statement of sf.statements) {
    if (ts.isVariableStatement(statement)) statement.declarationList.declarations.forEach((d) => visit(d, true));
    else visit(statement, false);
  }
  return out;
}
const declsCache = new Map<string, Map<string, NameDecl[]>>();
const declsOf = (file: string): Map<string, NameDecl[]> => {
  let decls = declsCache.get(file);
  if (!decls) {
    decls = nameDeclarations(tree(file));
    declsCache.set(file, decls);
  }
  return decls;
};

/** 类名里的一段顺着本文件顶层的对照表取：写着名字的（TABLE）、从它取一项的（TABLE[k]）、取一项的某个属性的（TABLE[k].type、TABLE[k]?.type）。
 *  那张表在本文件里只定义过一次、是顶层的 const、初值是对象字面量才算得出——列出每一项的值（取一项时每一项都得是字符串，
 *  取一项的某个属性时每一项都得是对象字面量、要的那一项都是字符串）。别的写法回 null */
function tableValues(expr: ts.Expression, decls: Map<string, NameDecl[]>): string[] | null {
  let node = peel(expr) as ts.Expression;
  /** 从外往里要取的属性名 */
  const access: string[] = [];
  /** 是不是从表里取一项（TABLE[…]）；只写着名字的不算 */
  let indexed = false;
  for (;;) {
    if (ts.isPropertyAccessExpression(node)) {
      access.unshift(node.name.text);
      node = peel(node.expression) as ts.Expression;
    } else if (ts.isElementAccessExpression(node) && ts.isIdentifier(peel(node.expression))) {
      indexed = true;
      node = peel(node.expression) as ts.Expression;
    } else break;
  }
  if (!ts.isIdentifier(node)) return null;
  const found = decls.get(node.text) ?? [];
  const table = found.length === 1 && found[0].top && found[0].const && found[0].init ? peel(found[0].init) : undefined;
  if (!table || !ts.isObjectLiteralExpression(table)) return null;
  let values: ts.Expression[] = [table];
  if (indexed) {
    if (table.properties.length === 0) return null; // 空表：一项都没有，取出来是什么认不出
    values = [];
    for (const p of table.properties) {
      if (!ts.isPropertyAssignment(p)) return null; // 简写、展开、方法、计算出来的名字：认不出有哪些项
      values.push(p.initializer);
    }
  }
  for (const name of access) {
    const next: ts.Expression[] = [];
    for (const value of values) {
      const literal = peel(value);
      if (!ts.isObjectLiteralExpression(literal)) return null;
      const hit = literal.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === name);
      if (!hit) return null;
      next.push(hit.initializer);
    }
    values = next;
  }
  const out: string[] = [];
  for (const value of values) {
    const literal = peel(value);
    if (!ts.isStringLiteral(literal) && !ts.isNoSubstitutionTemplateLiteral(literal)) return null;
    out.push(literal.text);
  }
  return out;
}

/** className 的每一种结果：字符串、模板串、三元、字面量用加号拼的都列出所有结果；|| 、?? 两边都算，&& 只算右边（左边是条件，渲染不出类名）；
 *  undefined、null、true、false 当空。认不出的那一段记成 ?（经过别的变量、函数调用的）。用到的字面量记进 used */
function classOutcomes(expr: ts.Expression | undefined, used: Set<ts.Node>, decls: Map<string, NameDecl[]>): string[] {
  if (!expr) return [];
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr) || ts.isSatisfiesExpression(expr)) return classOutcomes(expr.expression, used, decls);
  if (isLiteralText(expr)) {
    used.add(expr);
    return [expr.text];
  }
  if ([ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(expr.kind)) return [''];
  // undefined 在语法树里是个名字、不是关键字：文件里没有自己声明过这个名字的，当空
  if (ts.isIdentifier(expr) && expr.text === 'undefined' && !decls.has('undefined')) return [''];
  if (ts.isConditionalExpression(expr)) return [...classOutcomes(expr.whenTrue, used, decls), ...classOutcomes(expr.whenFalse, used, decls)];
  if (ts.isBinaryExpression(expr)) {
    const kind = expr.operatorToken.kind;
    if (kind === ts.SyntaxKind.PlusToken) return classOutcomes(expr.left, used, decls).flatMap((a) => classOutcomes(expr.right, used, decls).map((b) => a + b));
    if (kind === ts.SyntaxKind.AmpersandAmpersandToken) return classOutcomes(expr.right, used, decls);
    if (kind === ts.SyntaxKind.BarBarToken || kind === ts.SyntaxKind.QuestionQuestionToken) return [...classOutcomes(expr.left, used, decls), ...classOutcomes(expr.right, used, decls)];
  }
  if (ts.isTemplateExpression(expr)) {
    used.add(expr.head);
    let out = [expr.head.text];
    for (const span of expr.templateSpans) {
      used.add(span.literal);
      const options = classOutcomes(span.expression, used, decls);
      out = out.flatMap((prefix) => options.map((part) => prefix + part + span.literal.text));
    }
    return out;
  }
  return tableValues(expr, decls) ?? ['?'];
}

/** 元素上某个属性（className、class、style）的取值：写成字符串的当字符串字面量，花括号里的取里面的表达式；没写回 undefined */
function attrExpression(sf: ts.SourceFile, node: El, name: string): ts.Expression | undefined {
  const init = node.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === name)?.initializer;
  return init ? (ts.isStringLiteral(init) ? init : ts.isJsxExpression(init) ? init.expression : undefined) : undefined;
}

/** 内联样式一项的值一定是写着的：字符串、模板串、数字（带负号的），外面套着括号、as、非空断言的，每一支都写着的三元。
 *  条件里有一支可能没有值的、变量、函数调用、属性访问、&& || ?? 的，都不算。
 *  空串、只有空白的字符串也不算——React 把它赋成空串，和没有值一样（第五位评审者指出的） */
function alwaysSet(expr: ts.Expression): boolean {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text.trim() !== '';
  if (ts.isTemplateExpression(expr) || ts.isNumericLiteral(expr)) return true;
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) return alwaysSet(expr.expression);
  if (ts.isPrefixUnaryExpression(expr)) return alwaysSet(expr.operand);
  if (ts.isConditionalExpression(expr)) return alwaysSet(expr.whenTrue) && alwaysSet(expr.whenFalse);
  return false;
}

/** 值的字面里写没写颜色：# 或括号（var(…)、color-mix(…)、oklch(…) 这些）。只看写得出来的那一部分——字符串、模板串各段的字面，
 *  套着括号、as、非空断言的，每一支都写着的三元；模板串里表达式算出来的颜色看不见，不算。写颜色名字的（"1px solid red"）这里认不出，
 *  不算——要写颜色名字就用长写法 borderColor（第三轮评审指出 border 简写里带不带颜色；用户 2026-12-09 裁定收） */
const HAS_COLOR = /[#(]/;
function writtenColor(expr: ts.Expression): boolean {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return HAS_COLOR.test(expr.text);
  if (ts.isTemplateExpression(expr)) return HAS_COLOR.test(expr.head.text + expr.templateSpans.map((span) => span.literal.text).join(''));
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) return writtenColor(expr.expression);
  if (ts.isConditionalExpression(expr)) return writtenColor(expr.whenTrue) && writtenColor(expr.whenFalse);
  return false;
}

/** 元素上的内联样式：没写；直接写的对象（列出各项的名字，值可能没有的那几项 unsure，和 border 简写里一定有值、却看不见颜色的那几项 plain）；
 *  认不出（写成字符串、经过变量函数、对象里有展开或有认不出的项） */
type InlineStyle = { kind: 'none' } | { kind: 'object'; props: string[]; unsure: string[]; plain: string[] } | { kind: 'unreadable'; why: string };
function styleOf(sf: ts.SourceFile, node: El): InlineStyle {
  const expr = attrExpression(sf, node, 'style');
  if (!expr) return { kind: 'none' };
  const inner = peel(expr);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return { kind: 'unreadable', why: '写成了字符串' };
  if (!ts.isObjectLiteralExpression(inner)) return { kind: 'unreadable', why: '不是直接写的对象（经过变量、函数调用，或者是三元）' };
  const props: string[] = [];
  const unsure: string[] = [];
  const plain: string[] = [];
  for (const p of inner.properties) {
    if (ts.isSpreadAssignment(p)) return { kind: 'unreadable', why: '的样式对象里有展开（{...}）' };
    if (!(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))) return { kind: 'unreadable', why: '的样式对象里有认不出的项' };
    const name = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : p.name.getText(sf);
    props.push(name);
    const value = ts.isPropertyAssignment(p) ? p.initializer : p.name;
    // 对象里简写的一项（{ borderColor }）：值就是那个名字
    if (!alwaysSet(value)) {
      unsure.push(name);
    } else if (name === 'border' && !writtenColor(value)) {
      // border 简写一定生效；里面看不见颜色（border: "1px solid"）的话，边框色跟着文字色走
      plain.push(name);
    }
  }
  return { kind: 'object', props, unsure, plain };
}

/** 一个文件里用到某一组标签的 JSX 元素：className 的某一种结果里写着这组类名的。used 是这些 className 用到的字面量 */
type FamilyElement = { line: number; outcomes: string[]; style: InlineStyle; spread: boolean };
function familyElements(file: string, mention: (text: string) => boolean): { found: FamilyElement[]; used: Set<ts.Node> } {
  const sf = tree(file);
  const decls = declsOf(file);
  const used = new Set<ts.Node>();
  const found: FamilyElement[] = [];
  const visit = (node: ts.Node): void => {
    if (isElement(node)) {
      const init = attrExpression(sf, node, 'className') ?? attrExpression(sf, node, 'class');
      const outcomes = init ? classOutcomes(init, used, decls) : [''];
      if (outcomes.some(mention)) {
        found.push({ line: lineOf(sf, node), outcomes, style: styleOf(sf, node), spread: node.attributes.properties.some(ts.isJsxSpreadAttribute) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { found, used };
}

/** 语法树里写着某一组类名的字面量：字符串、模板串的各段、正则。注释不算；别的属性里写着的（data-testid="ann-tag"）不算；
 *  地址里只是文件名带着的（href="/help/ann-tag.html"）也不算，放着一段样式的才算 */
function mentionsInTree(sf: ts.SourceFile, mention: (text: string) => boolean): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && !CLASS_BEARING_ATTR.has(node.name.getText(sf))) return;
    if (ts.isJsxAttribute(node) && (node.name.getText(sf) === 'href' || node.name.getText(sf) === 'src')) {
      const address = literalPieces(node.initializer).join('');
      if (LOOKS_LIKE_CSS.test(address) && mention(address)) found = true;
      return;
    }
    if (isLiteralText(node) || ts.isRegularExpressionLiteral(node)) {
      if (mention(node.text)) found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** 一组标签的认法：名称、文本里写到这组类名、是这组自己的类、基础类 */
type Family = { label: string; mention: (text: string) => boolean; isOwn: (name: string) => boolean; base: string };
const familyOf = ([label, , mention, isOwn, base]: (typeof TAG_FAMILIES)[number]): Family => ({ label, mention, isOwn, base });

/** 标签类名的一种结果里的问题，每一条是一句原因。不是标签的那一支（三元另一支的 undefined、空串，或者别的类）没有问题——那时它不是标签 */
function outcomeProblems(outcome: string, family: Family, ownColor: Map<string, string[]>): string[] {
  if (outcome.includes('?')) {
    return ['标签的类名认不出（只认字符串、模板串、三元、字面量用加号拼的，和从本文件顶层的对照表里取的）——把类名直接写在标签上，或者先改这份用例'];
  }
  if (!family.mention(outcome)) return [];
  const classes = outcome.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  if (!classes.includes(family.base)) out.push(`标签没带基础类 ${family.base}（${outcome}）——文字颜色是它设的`);
  const toning = textColorClasses(outcome);
  if (toning.length) out.push(`标签自己带了设文字颜色的工具类（${toning.join(' ')}）——带 ! 的会盖过样式里的常规文字色；不带 ! 的压不过它、不起作用`);
  const toned = classes.filter((c) => !family.isOwn(c) && ownColor.has(c));
  if (toned.length) out.push(`标签自己带了自带文字颜色的手写类（${toned.join(' ')}）——会盖过样式里的常规文字色`);
  const surfaces = surfaceUtilities(outcome);
  if (surfaces.length) {
    out.push(
      `标签的底色、边框用工具类写（${surfaces.join(' ')}）——基础类里写了 border 简写、又没有分层，border- 开头的工具类压不过它，写和不写一样；带底色的变体类也压过 bg- 的。底色和边框写在变体类里，按状态变的写在行内样式里`,
    );
  }
  return out;
}

/** 行内样式按写的顺序一项一项设下去，最后给边框色留下的是什么（只看 border、borderColor 两项，后面的盖前面的）：
 *  'none' 没写；'colour' 一定带着颜色；'plain' 是看不见颜色的 border 简写——它一定生效；
 *  'void' 可能没有值（写成条件、变量的，或者空串）——React 把没有值的项、空串赋成空串，行内边框色就没了，
 *  连排在它前面的 border、borderColor 写的一起清掉，落回类里的 */
type InlineBorder = 'none' | 'colour' | 'plain' | 'void';
function inlineBorder(style: InlineStyle): InlineBorder {
  let state: InlineBorder = 'none';
  if (style.kind !== 'object') return state;
  for (const p of style.props) {
    if (p !== 'border' && p !== 'borderColor') continue;
    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';
  }
  return state;
}

/** 标签的边框色没有来源时的一句原因。来源有两个：行内样式最后留下的一定带着颜色的边框色；标签的每一种结果里都带着这组设了色调的变体类
 *  （行内那一项可能没有值的时候它才救得回来——看不见颜色的 border 简写一定生效，压过它） */
function borderProblem(outcomes: string[], style: InlineStyle, family: Family): string | undefined {
  const state = inlineBorder(style);
  const toned = new Set(TAG_VARIANTS.map(([selector]) => selector.slice(1)).filter(family.isOwn));
  const tagOutcomes = outcomes.filter(family.mention);
  const variantBorder = tagOutcomes.length > 0 && tagOutcomes.every((o) => o.split(/\s+/).some((c) => toned.has(c)));
  if (state === 'colour' || (variantBorder && state !== 'plain')) return undefined;
  const whose = `（${outcomes.join(' ｜ ')}）`;
  if (state === 'plain') {
    return `标签的边框色没有来源${whose}——行内写的 border 简写里看不见颜色（border: "1px solid"，或者条件里有一支是这样；写 none、transparent 的连边框也没有了）。行内样式压过变体类，边框色跟着文字色走，就是深色的，带着设了色调的变体类也没用。简写里带上颜色，或者去掉这一项、改写 borderColor`;
  }
  if (state === 'void') {
    return `标签的边框色可能没有来源${whose}——行内边框色的值可能没有（写成条件、变量的，或者是空串）。挂在页面上以后，没有值的项、空串都会被赋成空串，行内边框色就没了——连排在它前面的 border、borderColor 写的颜色一起；没有变体类的边框色就落回基础类，跟着文字色走，就是深色的。值直接写出来（写 borderColor，或者简写里带上颜色），或者带一个设了色调的变体类`;
  }
  return `标签的边框色没有来源${whose}——带一个设了色调的变体类，或者在行内样式里写 borderColor。基础类里的 border 简写让边框色跟着文字色走，文字是常规文字色，边框就是深色的`;
}

/** 标签上的内联样式里的问题，每一条是一句原因。没写：没有问题；认不出的（写成字符串、经过变量函数、对象里有展开）报一条——
 *  里面有没有写文字颜色这里看不见；写得出的，只许写底色、边框那几个属性 */
function inlineStyleProblems(style: InlineStyle): string[] {
  if (style.kind === 'none') return [];
  if (style.kind === 'unreadable') return [`标签上的内联样式${style.why}——里面有没有写文字颜色，这份用例认不出`];
  return style.props
    .filter((p) => !TAG_STYLE_OK.has(p))
    .map((p) => `标签的内联样式里写了 ${p}——文字颜色、透明度、滤镜、改 --foreground 的都会让字不是常规文字色；内联样式只用来写按状态算出来的底色和边框`);
}

test('其余标签·页面：清单里的文件中，标签带着基础类、类名每一种结果都认得出、自己不带设文字颜色的工具类和自带颜色的手写类；内联样式只写底色和边框，不展开属性；边框色有来源，底色边框不用工具类写', () => {
  let total = 0;
  // 样式表里自己带文字颜色的手写类
  const ownColor = classesWithOwnColor();
  for (const entry of TAG_FAMILIES) {
    const family = familyOf(entry);
    for (const file of entry[1]) {
      for (const { line, outcomes, style, spread } of familyElements(file, family.mention).found) {
        total += 1;
        const at = `${family.label}·${file} 第 ${line} 行`;
        for (const outcome of outcomes) {
          const problems = outcomeProblems(outcome, family, ownColor);
          assert.deepEqual(problems, [], `${at}：${problems.join('；')}`);
        }
        for (const problem of inlineStyleProblems(style)) assert.fail(`${at}：${problem}`);
        const border = borderProblem(outcomes, style, family);
        assert.equal(border, undefined, `${at}：${border}`);
        assert.ok(!spread, `${at}：标签上展开了属性（{...}）——里面的类名、样式这份用例认不出`);
      }
    }
  }
  assert.ok(total > 0, '清单里至少有一个文件用到这两组标签');
});

test('其余标签·页面：这两组标签的类名只写在标签的 className 上（不经过变量、常量、函数）', () => {
  for (const [label, files, mention] of TAG_FAMILIES) {
    for (const file of files) {
      const sf = tree(file);
      const { used } = familyElements(file, mention);
      const elsewhere: number[] = [];
      const visit = (node: ts.Node): void => {
        // 别的属性（data-*、title、aria-* 这些）里写着标签的类名不是类名；写着类名、现成的 HTML 的那几个里面写了的算
        const attrName = ts.isJsxAttribute(node) ? node.name.getText(sf) : '';
        if (attrName && !CLASS_BEARING_ATTR.has(attrName)) return;
        // 地址里放着一段样式的才算（<link> 的样式表、data:text/css…）；文件名里碰巧有这组类名的不算
        if (attrName === 'href' || attrName === 'src') {
          const init = (node as ts.JsxAttribute).initializer;
          const address = literalPieces(init).join('');
          if (init && LOOKS_LIKE_CSS.test(address) && mention(address)) elsewhere.push(lineOf(sf, init));
          return;
        }
        if (isLiteralText(node) && mention(node.text) && !used.has(node)) elsewhere.push(lineOf(sf, node));
        ts.forEachChild(node, visit);
      };
      visit(sf);
      assert.deepEqual(
        elsewhere,
        [],
        `${label}·${file}：有标签的类名不是直接写在标签的 className 上（第 ${elsewhere.join('、')} 行）——注释里提到的不算；确实要写在别处的（比如查询用的选择器），先改这份用例`,
      );
    }
  }
});

test('其余标签·清单没有漏：全门户写到公告标签、大厅标签的源码文件都在上面那两份清单里', () => {
  for (const [label, listed, mention] of TAG_FAMILIES) {
    const files = sourceFiles(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
      .filter(([file]) => mentionsInTree(tree(file), mention))
      .map(([file]) => file);
    assert.deepEqual(files, listed, `${label}：清单与全门户写到这组标签的文件对不上（多出来的从清单里删掉，少掉的加进去）`);
  }
});

test('项目详情页：结果卡的结果标签文字直接用常规文字色，底色照旧按结果取；不带设文字颜色的工具类和自带颜色的手写类，不展开属性', () => {
  const sf = tree(OUTCOME_PAGE);
  const pills: El[] = [];
  const visit = (node: ts.Node): void => {
    if (isElement(node)) {
      const init = attrExpression(sf, node, 'style');
      const object = init ? peel(init) : undefined;
      // 内联样式里有一项 background、它的值里取了结果对照表（OUTCOME_META[…]）的，就是结果标签
      if (object && ts.isObjectLiteralExpression(object) && object.properties.some((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'background' && /OUTCOME_META\s*\[/.test(p.initializer.getText(sf)))) {
        pills.push(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  assert.equal(pills.length, 1, '结果标签（内联样式里底色取自结果对照表 OUTCOME_META 的那个元素）要恰好找一个——写成别的样子了，先改这份用例');
  const pill = pills[0];
  const object = peel(attrExpression(sf, pill, 'style') as ts.Expression) as ts.ObjectLiteralExpression;
  assert.ok(!pill.attributes.properties.some(ts.isJsxSpreadAttribute), `第 ${lineOf(sf, pill)} 行：结果标签上展开了属性——里面的类名、样式这份用例认不出`);
  assert.ok(!object.properties.some(ts.isSpreadAssignment), `第 ${lineOf(sf, pill)} 行：结果标签的样式对象里有展开`);
  assert.deepEqual(object.properties.map((p) => (p.name ? p.name.getText(sf) : '…')).sort(), ['background', 'color'], `第 ${lineOf(sf, pill)} 行：结果标签的内联样式只有文字颜色和底色两项`);
  const valueOf = (name: string): string | undefined =>
    object.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === name)?.initializer.getText(sf);
  assert.equal(
    valueOf('color'),
    '"var(--foreground)"',
    `第 ${lineOf(sf, pill)} 行：结果标签的文字颜色直接写常规文字色 var(--foreground)——实际：${valueOf('color')}。外面那层标题行自己设了次级文字色，不写会落到它上面；从结果对照表取会取到弱化色`,
  );
  assert.match(valueOf('background') ?? '', /OUTCOME_META\s*\[/, `第 ${lineOf(sf, pill)} 行：底色照旧按结果取`);
  const ownColor = classesWithOwnColor();
  for (const outcome of classOutcomes(attrExpression(sf, pill, 'className'), new Set(), declsOf(OUTCOME_PAGE))) {
    const toning = textColorClasses(outcome);
    assert.deepEqual(toning, [], `第 ${lineOf(sf, pill)} 行：结果标签自己带了设文字颜色的工具类（${toning.join(' ')}）`);
    const toned = outcome.split(/\s+/).filter((c) => ownColor.has(c));
    assert.deepEqual(toned, [], `第 ${lineOf(sf, pill)} 行：结果标签自己带了自带文字颜色的手写类（${toned.join(' ')}）`);
  }
});

/** 样本源码里第一个元素的 className 每一种结果、内联样式认成什么 */
function sampleElement(source: string): { outcomes: string[]; style: InlineStyle } {
  const sf = ts.createSourceFile('样本.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: El[] = [];
  const visit = (node: ts.Node): void => {
    if (isElement(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const first = found[0];
  const init = first ? attrExpression(sf, first, 'className') : undefined;
  return { outcomes: first && init ? classOutcomes(init, new Set(), nameDeclarations(sf)) : [], style: first ? styleOf(sf, first) : { kind: 'none' } };
}

test('校准：类名的每一种结果、内联样式（含各项的值是不是一定有、border 简写里写没写颜色）、底色边框的工具类、类名里的问题、边框色的来源，这份用例按样本认——认得出的列出所有结果，认不出的记成问号', () => {
  const SPAN = '<span className={EXPR} />';
  /** 把样本里的 EXPR 换成要试的写法，回 className 的每一种结果 */
  const outcomesOf = (expr: string, prelude = ''): string[] => sampleElement(prelude + SPAN.replace('EXPR', expr)).outcomes;
  // 认得出的：列出所有结果
  assert.deepEqual(outcomesOf('"ann-tag ann-tag--sm"'), ['ann-tag ann-tag--sm'], '字符串');
  assert.deepEqual(outcomesOf('`ann-tag ann-tag--${T[k] || "info"}`', 'const T = { A: "primary", B: "warning" };\n'), ['ann-tag ann-tag--primary', 'ann-tag ann-tag--warning', 'ann-tag ann-tag--info'], '模板串里从本文件顶层的对照表取一项，取不到的回落');
  assert.deepEqual(outcomesOf('`ann-tag--${M[k]?.type || "info"}`', 'const M = { A: { type: "success" }, B: { type: "info" } };\n'), ['ann-tag--success', 'ann-tag--info', 'ann-tag--info'], '取一项的某个属性：每一项都列出来（重复的留着）');
  assert.deepEqual(outcomesOf('cond ? "ann-tag" : "x"'), ['ann-tag', 'x'], '三元：两支都算');
  assert.deepEqual(outcomesOf('"ann-" + "tag" + (a ? "--sm" : "--lg")'), ['ann-tag--sm', 'ann-tag--lg'], '加号拼的：每种组合都算');
  assert.deepEqual(outcomesOf('`ann-tag--${T[k]} ml-1.5 ${cond ? "x" : "y"}`', 'const T = { A: "info" };\n'), ['ann-tag--info ml-1.5 x', 'ann-tag--info ml-1.5 y'], '模板串里表达式前后的字面都留着，每个表达式的结果都组合');
  assert.deepEqual(outcomesOf('cond && "ann-tag"'), ['ann-tag'], '&& 只算右边：左边是条件，渲染不出类名');
  assert.deepEqual(outcomesOf('(T[k] || "info") as string', 'const T = { A: "primary", B: "warning" };\n'), ['primary', 'warning', 'info'], '括号、as 不碍事');
  assert.deepEqual(outcomesOf('a ?? "ann-tag" || undefined', 'const T = { A: "primary", B: "warning" };\n'), ['?', 'ann-tag', ''], '?? 、|| 两边都算；undefined 当空；认不出的那一段记成问号');
  // 认不出的：那一段记成问号（模板串里别的段照留），结果只有这一种
  const unknown: string[] = ['?'];
  const unknownSuffix = ['ann-tag--?'];
  assert.deepEqual(outcomesOf('cls', 'const cls = "ann-tag";\n'), unknown, '经过变量的不跟');
  assert.deepEqual(outcomesOf('`ann-tag--${T[k]}`', 'const T = { A: "primary", B: "warning" };\nfunction f(T: object) { return 1; }\n'), unknownSuffix, '同一个名字在文件里定义了两处的（参数遮住了它），不跟');
  assert.deepEqual(outcomesOf('`ann-tag--${T[k]}`', 'const T = { A: "primary", B: "warning" };\nfunction f() { const T = {}; return 1; }\n'), unknownSuffix, '里层再声明一个同名变量的，不跟');
  assert.deepEqual(outcomesOf('`ann-tag--${T[k]}`', 'import { T } from "./t";\n'), unknownSuffix, '从别的文件引入的，读不到');
  assert.deepEqual(outcomesOf('`ann-tag--${T[k]}`', 'let T = { A: "primary" };\n'), unknownSuffix, '不是 const 的不认（let 的初值以后可能被改）');
  assert.deepEqual(outcomesOf('`ann-tag--${T[k]}`', 'function g() {\n  const T = { A: "primary" };\n  return <i className={`ann-tag--${T[k]}`} />;\n}\n'), unknownSuffix, '只在里层定义过的 const 不跟：这里按名字找、不看作用域，里层定义、里层用的也认不出（宁可多报）');
  assert.deepEqual(outcomesOf('`ann-tag--${T[k]}`', 'const T = { ...BASE, A: "primary" };\n'), unknownSuffix, '对照表里有展开的，认不出有哪些项');
  assert.deepEqual(outcomesOf('`ann-tag--${T[k]}`', 'const T = { A: "primary", B: M[k] };\nconst M = { X: "info" };\n'), unknownSuffix, '对照表里有不是字符串的项');
  assert.deepEqual(outcomesOf('`ann-tag--${T[k]}`', 'const T = {};\n'), unknownSuffix, '空表');
  assert.deepEqual(outcomesOf('`ann-tag--${M[k].type}`', 'const M = { A: { type: "success" }, B: { label: "x" } };\n'), unknownSuffix, '要的那一项不是每一项都有');
  assert.deepEqual(outcomesOf('T', 'const T = { A: "primary" };\n'), unknown, '只写着表的名字、没取项的');
  assert.deepEqual(outcomesOf('cn("ann-tag", on && "--sm")'), unknown, '函数调用的不跟');
  // 内联样式
  const styleOfSample = (attrs: string): InlineStyle => sampleElement(`<span ${attrs} />`).style;
  assert.deepEqual(styleOfSample(''), { kind: 'none' }, '没写内联样式');
  assert.deepEqual(styleOfSample('style={{ background: "x", borderColor: "y", borderWidth: 1 }}'), { kind: 'object', props: ['background', 'borderColor', 'borderWidth'], unsure: [], plain: [] }, '直接写的对象：列出各项');
  assert.deepEqual(styleOfSample('style={{ color: "red" }}'), { kind: 'object', props: ['color'], unsure: [], plain: [] }, '写了文字颜色的也列出来（拦不拦由用例判）');
  assert.deepEqual(styleOfSample('style="color:red"'), { kind: 'unreadable', why: '写成了字符串' }, '写成字符串的认不出');
  assert.deepEqual(styleOfSample('style={vars}'), { kind: 'unreadable', why: '不是直接写的对象（经过变量、函数调用，或者是三元）' }, '经过变量的认不出');
  assert.deepEqual(styleOfSample('style={{ ...base, background: "x" }}'), { kind: 'unreadable', why: '的样式对象里有展开（{...}）' }, '对象里有展开的认不出');
  assert.deepEqual(styleOfSample('style={cond ? { background: "x" } : undefined}'), { kind: 'unreadable', why: '不是直接写的对象（经过变量、函数调用，或者是三元）' }, '三元的认不出');
  assert.deepEqual(styleOfSample('style={{ [name]: "x", background: "y" }}'), { kind: 'object', props: ['[name]', 'background'], unsure: [], plain: [] }, '计算出来的属性名照原样列出来（拦不拦由用例判）');
  // 内联样式的规矩：只许写底色、边框；认不出的报出来
  const inline = (attrs: string): string[] => inlineStyleProblems(styleOfSample(attrs)).map((p) => p.split('（')[0].split('——')[0]);
  assert.deepEqual(inline(''), [], '没写内联样式');
  assert.deepEqual(inline('style={{ background: "x", borderColor: "y", borderWidth: 1 }}'), [], '只写底色和边框');
  assert.deepEqual(inline('style={{ borderRadius: 999 }}'), ['标签的内联样式里写了 borderRadius'], '写了别的属性（圆角）');
  assert.deepEqual(inline('style={{ color: "var(--foreground)" }}'), ['标签的内联样式里写了 color'], '写了文字颜色，值对也拦');
  assert.deepEqual(inline('style={{ opacity: undefined }}'), ['标签的内联样式里写了 opacity'], '值为 undefined 的也拦');
  assert.deepEqual(inline('style={{ [name]: "x" }}'), ['标签的内联样式里写了 [name]'], '计算出来的属性名不算底色、边框');
  assert.deepEqual(inline('style="color:red"'), ['标签上的内联样式写成了字符串'], '写成字符串的认不出');
  assert.deepEqual(inline('style={vars}'), ['标签上的内联样式不是直接写的对象'], '经过变量的认不出');
  assert.deepEqual(inline('style={{ ...base, background: "x" }}'), ['标签上的内联样式的样式对象里有展开'], '对象里有展开的认不出');
  assert.deepEqual(inline('style={cond ? { background: "x" } : undefined}'), ['标签上的内联样式不是直接写的对象'], '三元的认不出');
  // 内联样式各项的值：直接写的（字符串、模板串、数字，外面套着括号、as、非空断言的，每一支都直接写的三元）算一定有值；
  // 有一支可能没有值的三元、变量、函数调用、属性访问、&& || ?? 的，记进 unsure（值靠不住）
  const values = (props: string): string[] => {
    const style = styleOfSample(`style={{ ${props} }}`);
    return style.kind === 'object' ? style.unsure : ['认不出'];
  };
  assert.deepEqual(values('borderColor: "y"'), [], '字符串');
  assert.deepEqual(values('borderColor: `color-mix(in oklch, ${tone} 30%, transparent)`'), [], '模板串（大厅里的写法）');
  assert.deepEqual(values('borderWidth: 1, background: 0, borderStyle: "solid"'), [], '数字、带引号的属性名');
  assert.deepEqual(values('borderWidth: -1'), [], '带负号的数字');
  assert.deepEqual(values('borderColor: ("y" as string), background: ("x" as const)'), [], '括号、as 不碍事');
  assert.deepEqual(values('borderColor: ("y" as string)!, background: ((("x")))'), [], '括号套括号、非空断言不碍事');
  assert.deepEqual(values('borderColor: ok ? "y" : "z"'), [], '三元：两支都直接写的');
  assert.deepEqual(values('borderColor: ok ? `y` : (z ? "a" : "b")'), [], '三元套三元：每一支都直接写的');
  assert.deepEqual(values('borderColor: ok ? "y" : undefined'), ['borderColor'], '三元：有一支没有值');
  assert.deepEqual(values('borderColor: undefined ? undefined : "y"'), ['borderColor'], '三元：没有值的那一支写在前面也算');
  assert.deepEqual(values('borderColor: ok ? "y" : (z ? undefined : "b")'), ['borderColor'], '三元套三元：里面有一支没有值');
  assert.deepEqual(values('borderColor, background: "x"'), ['borderColor'], '简写的（值是变量）');
  assert.deepEqual(values('borderColor: tone.border'), ['borderColor'], '属性访问');
  assert.deepEqual(values('borderColor: STYLES[k]'), ['borderColor'], '按名字取一项');
  assert.deepEqual(values('borderColor: String(x)'), ['borderColor'], '函数调用');
  assert.deepEqual(values('borderColor: x && "y"'), ['borderColor'], '&&');
  assert.deepEqual(values('borderColor: x || undefined'), ['borderColor'], '||');
  assert.deepEqual(values('borderColor: "y" ?? undefined'), ['borderColor'], '??');
  assert.deepEqual(values('borderColor: undefined'), ['borderColor'], 'undefined');
  assert.deepEqual(values('background: undefined, borderColor: "y"'), ['background'], '底色的也照记（拦不拦由用例判）');
  // 行内写的是 border 简写：值里要看得见颜色才算带着颜色（简写里没写颜色，边框色跟着文字色走）。一定有值、却看不见颜色的记进 plain——
  // 这种简写一定生效（第四轮评审指出）；可能没有值的照旧记进 unsure，先后由边框色那条规矩按写的顺序算
  const plains = (props: string): string[] => {
    const style = styleOfSample(`style={{ ${props} }}`);
    return style.kind === 'object' ? style.plain : ['认不出'];
  };
  assert.deepEqual(values('border: "1px solid"'), [], '简写里没有写颜色的：值一定有，不算靠不住');
  assert.deepEqual(plains('border: "1px solid"'), ['border'], '简写里没有写颜色的记进看不见颜色');
  assert.deepEqual(plains('border: "1px solid var(--success)"'), [], '简写里带着颜色的不记');
  assert.deepEqual(plains('background: "x", borderWidth: 1'), [], '别的属性不看写没写颜色');
  assert.deepEqual(plains('borderColor: "y"'), [], '边框色长写法不看写没写颜色');
  assert.deepEqual(values('border: undefined'), ['border'], '可能没有值的简写记进靠不住的');
  assert.deepEqual(plains('border: undefined'), [], '可能没有值的简写不记进看不见颜色');
  assert.deepEqual(values('borderColor: "y", border: undefined'), ['border'], '可能没有值的简写排在 borderColor 后面：只记它自己');
  // 底色、边框的工具类
  assert.deepEqual(
    surfaceUtilities('hall-tag hall-tag--sm gap-1 bg-[color-mix(in_oklch,var(--success)_12%,transparent)] border-[color-mix(in_oklch,var(--success)_30%,transparent)]'),
    ['bg-[color-mix(in_oklch,var(--success)_12%,transparent)]', 'border-[color-mix(in_oklch,var(--success)_30%,transparent)]'],
    'bg-、border- 开头的工具类',
  );
  assert.deepEqual(surfaceUtilities('ann-tag !border-red-500 hover:border-[color:var(--x)] md:!bg-[#fff]'), ['!border-red-500', 'hover:border-[color:var(--x)]', 'md:!bg-[#fff]'], '带 ! 的、带条件前缀的都算');
  assert.deepEqual(surfaceUtilities('hall-tag hall-tag--sm ml-1.5 gap-1 self-tag font-semibold'), [], '别的工具类、手写类不算');
  // 标签类名的一种结果里的问题
  const ANN: Family = { label: '公告标签', mention: mentionsAnnTag, isOwn: isAnnTagClassName, base: 'ann-tag' };
  const HALL: Family = { label: '大厅标签', mention: mentionsHallTag, isOwn: isHallTagClassName, base: 'hall-tag' };
  const noOwn = new Map<string, string[]>();
  const heads = (problems: string[]): string[] => problems.map((p) => p.split('（')[0]);
  assert.deepEqual(outcomeProblems('ann-tag ann-tag--sm ann-tag--warning', ANN, noOwn), [], '标签的类名没有问题');
  assert.deepEqual(outcomeProblems('', ANN, noOwn), [], '三元另一支的空串：不是标签，不要求带基础类');
  assert.deepEqual(outcomeProblems('mismatch', ANN, noOwn), [], '三元另一支的别的类：不是标签');
  assert.deepEqual(outcomeProblems('ann-tag--sm', ANN, noOwn), ['标签没带基础类 ann-tag（ann-tag--sm）——文字颜色是它设的'], '写了这组类名、没带基础类');
  assert.deepEqual(heads(outcomeProblems('ann-tag text-[var(--success)]', ANN, noOwn)), ['标签自己带了设文字颜色的工具类'], '设文字颜色的工具类');
  assert.deepEqual(heads(outcomeProblems('ann-tag zz', ANN, new Map([['zz', ['color']]]))), ['标签自己带了自带文字颜色的手写类'], '自带文字颜色的手写类');
  assert.deepEqual(
    heads(outcomeProblems('hall-tag hall-tag--sm hall-tag--success bg-[#f0f9eb] !border-[#e1f3d8]', HALL, noOwn)),
    ['标签的底色、边框用工具类写'],
    '底色、边框用工具类写',
  );
  assert.equal(outcomeProblems('?', ANN, noOwn).length, 1, '认不出的记一条');
  // 边框色的来源
  const border = (outcomes: string[], style: InlineStyle, family: Family): string | undefined =>
    (borderProblem(outcomes, style, family) ?? '').split('（')[0] || undefined;
  assert.equal(border(['hall-tag hall-tag--sm hall-tag--success'], { kind: 'none' }, HALL), undefined, '带着设了色调的变体类');
  const written = (props: string[], unsure: string[] = [], plain: string[] = []): InlineStyle => ({ kind: 'object', props, unsure, plain });
  assert.equal(border(['hall-tag hall-tag--sm'], written(['background', 'borderColor']), HALL), undefined, '行内写了边框色');
  assert.equal(border(['hall-tag hall-tag--sm'], written(['border']), HALL), undefined, '行内写了边框简写');
  assert.equal(border(['hall-tag hall-tag--success', ''], { kind: 'none' }, HALL), undefined, '另一支是空串的，只看它是标签的那几支');
  assert.equal(border(['hall-tag hall-tag--sm'], { kind: 'none' }, HALL), '标签的边框色没有来源', '既没有变体类、行内也没写边框色');
  assert.equal(border(['hall-tag hall-tag--success', 'hall-tag hall-tag--sm'], { kind: 'none' }, HALL), '标签的边框色没有来源', '有一支没带变体类');
  assert.equal(border(['hall-tag ann-tag--success'], { kind: 'none' }, HALL), '标签的边框色没有来源', '别组的变体不算');
  assert.equal(border(['hall-tag hall-tag--sm'], written(['background', 'borderWidth']), HALL), '标签的边框色没有来源', '行内只写了边框宽度');
  // 行内边框色的值可能没有的（条件、变量）：那一支边框色跟着文字色走，不算来源
  assert.equal(border(['hall-tag hall-tag--sm'], written(['background', 'borderColor'], ['borderColor']), HALL), '标签的边框色可能没有来源', '行内边框色是条件、变量');
  assert.equal(border(['hall-tag hall-tag--sm'], written(['background', 'border'], ['border']), HALL), '标签的边框色可能没有来源', '边框简写也一样');
  assert.equal(border(['hall-tag hall-tag--sm'], written(['borderColor'], ['borderColor']), HALL), '标签的边框色可能没有来源', '只写了可能没有值的边框色');
  assert.equal(border(['hall-tag hall-tag--success', 'hall-tag hall-tag--sm'], written(['borderColor'], ['borderColor']), HALL), '标签的边框色可能没有来源', '有一支没带变体类');
  assert.equal(border(['hall-tag hall-tag--sm hall-tag--success'], written(['background', 'borderColor'], ['borderColor']), HALL), undefined, '行内边框色可能没有值，但带着设了色调的变体类：有来源');
  assert.equal(border(['hall-tag hall-tag--success', ''], written(['borderColor'], ['borderColor']), HALL), undefined, '带着变体类，另一支是空串的：有来源');
  assert.equal(border(['hall-tag hall-tag--sm'], written(['background', 'borderColor'], ['background']), HALL), undefined, '可能没有值的是底色，边框色直接写了');
  assert.equal(border(['hall-tag hall-tag--sm'], written(['borderColor', 'borderWidth'], ['borderWidth']), HALL), undefined, '可能没有值的是边框宽度');
  assert.equal(border(['hall-tag hall-tag--sm'], written(['borderStyle'], ['borderStyle']), HALL), '标签的边框色没有来源', '边框样式不算来源');
  assert.equal(border(['hall-tag hall-tag--sm'], written(['borderColor', 'borderWidth'], ['borderColor', 'borderWidth']), HALL), '标签的边框色可能没有来源', '写了两项、都可能没有值');
  // 行内写的是 border 简写（第三轮评审指出）：值里要看得见颜色才算来源——简写里没写颜色，边框色照样跟着文字色走。
  // 这种简写一定生效，行内样式压过变体类：带着设了色调的变体类也救不回来（第四位评审者指出的第一条，原来那条样本的期望翻了过来）
  const styled = (style: string): InlineStyle => styleOfSample(style);
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "1px solid" }}'), HALL), '标签的边框色没有来源', '边框简写里没有写颜色');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: `1px solid ${tone}` }}'), HALL), '标签的边框色没有来源', '边框简写是模板串、颜色在表达式里');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "1px solid red" }}'), HALL), '标签的边框色没有来源', '边框简写里写的是颜色名字：认不出，不算');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ borderColor: "var(--success)", border: "1px solid" }}'), HALL), '标签的边框色没有来源', '没写颜色的简写排在 borderColor 后面，把它盖掉了');
  assert.equal(border(['hall-tag hall-tag--sm hall-tag--success'], styled('style={{ border: "1px solid" }}'), HALL), '标签的边框色没有来源', '简写里没有写颜色：带着设了色调的变体类也救不回来');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "1px solid var(--success)" }}'), HALL), undefined, '简写里带着颜色（var）');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "1px solid #b3e19d" }}'), HALL), undefined, '简写里带着颜色（十六进制）');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: `1px solid color-mix(in oklch, ${tone} 30%, transparent)` }}'), HALL), undefined, '简写是模板串、字面里带着颜色（大厅里的写法）');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: ok ? "1px solid var(--success)" : "1px solid var(--danger)" }}'), HALL), undefined, '简写是三元、两支都带着颜色');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: ok ? "1px solid var(--success)" : "1px solid" }}'), HALL), '标签的边框色没有来源', '简写是三元、有一支没带颜色');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: ok ? "1px solid" : "1px solid var(--success)" }}'), HALL), '标签的边框色没有来源', '简写是三元、没带颜色的那一支写在前面也算');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: ("1px solid var(--success)" as string) }}'), HALL), undefined, '简写套着括号、as 不碍事');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: ("1px solid" as string)! }}'), HALL), '标签的边框色没有来源', '简写套着括号、非空断言：里面没有颜色照记');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "1px solid", borderColor: "var(--success)" }}'), HALL), undefined, 'borderColor 排在简写后面：盖不掉它');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "1px solid var(--success)", borderColor: undefined }}'), HALL), '标签的边框色可能没有来源', '可能没有值的 borderColor 排在后面：把简写里的颜色清掉了');
  // 这一条规矩的两头（给已有的行为补的样本，加上就是绿的）：简写里写 none、transparent 的按看不见颜色报，宁可多报；
  // 值整个从 CSS 变量来的，里面有没有颜色看不见，按带着颜色算——这份用例分不清变量里装的是一个颜色还是整个简写的值
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "none" }}'), HALL), '标签的边框色没有来源', '简写里写的是 none：按看不见颜色报（宁可多报）');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "1px solid transparent" }}'), HALL), '标签的边框色没有来源', '简写里写的是 transparent：按看不见颜色报（宁可多报）');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "var(--tag-border)" }}'), HALL), undefined, '简写的值整个从 CSS 变量来：里面有没有颜色看不见，按带着颜色算');
  // 按写的顺序一项一项往后算（第四位评审者指出的两条）：看不见颜色的简写一定生效，带着变体类也报；
  // 可能没有值的项排在后面，挂到页面上以后会被赋成空串、把前面的边框色清掉——带着变体类的落回变体类，没有的落回基础类
  assert.equal(border(['hall-tag hall-tag--sm hall-tag--success'], styled('style={{ border: "none" }}'), HALL), '标签的边框色没有来源', '写 none 的带着变体类也报：边框整个没了');
  assert.equal(border(['hall-tag hall-tag--sm hall-tag--success'], styled('style={{ border: "1px solid", borderColor: "var(--success)" }}'), HALL), undefined, '看不见颜色的简写后面又写了 borderColor：以后面的为准');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "1px solid var(--success)", borderColor: null }}'), HALL), '标签的边框色可能没有来源', '没有值的 borderColor 排在后面：写成 null 的也一样');
  assert.equal(border(['hall-tag hall-tag--sm hall-tag--success'], styled('style={{ border: "1px solid var(--success)", borderColor: undefined }}'), HALL), undefined, '可能没有值的 borderColor 排在后面，但带着变体类：落回变体类的边框色');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "1px solid var(--success)", borderWidth: undefined }}'), HALL), undefined, '可能没有值的是边框宽度：不影响边框色');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ borderColor: "var(--success)", border: undefined }}'), HALL), '标签的边框色可能没有来源', '可能没有值的简写排在 borderColor 后面');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ borderColor: "var(--success)", border: ok ? "1px solid" : undefined }}'), HALL), '标签的边框色可能没有来源', '简写有一支可能没有值、排在 borderColor 后面');
  assert.equal(border(['hall-tag hall-tag--sm hall-tag--success'], styled('style={{ border: ok ? "1px solid" : undefined }}'), HALL), undefined, '简写有一支可能没有值：没生效的那一支落回变体类的边框色');
  assert.equal(border(['hall-tag hall-tag--sm hall-tag--success', 'hall-tag hall-tag--sm'], styled('style={{ border: ok ? "1px solid" : undefined }}'), HALL), '标签的边框色可能没有来源', '简写有一支可能没有值，有一支结果没带变体类');
  // 判法里的三处，第四位评审者说没有样本钉着（给已有的行为补的样本，加上就是绿的）
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: `${w}px solid #b3e19d` }}'), HALL), undefined, '简写是模板串、颜色在后一段的字面里');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: ("1px solid var(--success)")! }}'), HALL), undefined, '简写套着非空断言、里面带着颜色：不碍事');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: `1px solid var(--success)` }}'), HALL), undefined, '简写是没有替换的模板串：和字符串一样看');
  // 三句原因各自指的路（第四位评审者指出：看不见颜色的简写那句原来建议「带一个设了色调的变体类」，照着做边框还是深色，会带偏人）。
  // 给已有的行为补的样本，加上就是绿的；每一句能不能红见变异自查记录
  const advice = (style: InlineStyle): string => borderProblem(['hall-tag hall-tag--sm'], style, HALL) ?? '';
  const says = (why: string, text: string): boolean => why.includes(text);
  const VARIANT_ADVICE = '带一个设了色调的变体类';
  assert.equal(says(advice(styled('style={{ border: "1px solid" }}')), VARIANT_ADVICE), false, '看不见颜色的简写：不建议带变体类（带着也没用）');
  assert.equal(says(advice(styled('style={{ border: "1px solid" }}')), '行内写的 border 简写里看不见颜色'), true, '看不见颜色的简写：说清是行内简写里看不见颜色');
  assert.equal(says(advice(styled('style={{ border: "1px solid var(--success)", borderColor: undefined }}')), VARIANT_ADVICE), true, '可能没有值的排在后面：建议带变体类（救得回来）');
  assert.equal(says(advice({ kind: 'none' }), VARIANT_ADVICE), true, '行内什么都没写：建议带变体类');
  // 按写的顺序算的另外三个方向（第五位评审者指出：可能没有值的项排在前面、后面又写了可靠来源的这一头没有样本钉着——
  // 把判法改成「可能没有值的状态一出现就不再被后面的项盖掉」，用例全绿）。期望都是在真实页面里量过的：
  // 挂到页面上以后，可能没有值的项被赋成空串、等于没写；看不见颜色的简写一定生效；没有值的项排在后面会把前面的边框色清掉。
  // 给已有的行为补的样本，加上就是绿的；能不能红见变异自查记录
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: undefined, borderColor: "var(--success)" }}'), HALL), undefined, '可能没有值的简写排在 borderColor 前面：后面的边框色是来源');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ borderColor: ok ? undefined : "var(--danger)", border: "1px solid var(--success)" }}'), HALL), undefined, '可能没有值的那一支写在前面：后面的简写是来源');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ borderColor: undefined, border: "1px solid" }}'), HALL), '标签的边框色没有来源', '可能没有值的边框色排在前面、后面是看不见颜色的简写：简写一定生效');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "1px solid", borderColor: undefined }}'), HALL), '标签的边框色可能没有来源', '看不见颜色的简写排在前面、后面是没有值的边框色：以后面的为准');
  assert.equal(border(['hall-tag hall-tag--sm hall-tag--success'], styled('style={{ border: "1px solid", borderColor: undefined }}'), HALL), undefined, '看不见颜色的简写排在前面、后面是没有值的边框色，带着变体类：落回变体类的边框色');
  // 值是空串、只有空白的：React 把它赋成空串，和没有值一样（第五位评审者指出的——原来当成写着的颜色，
  // 行内边框色写空串的标签挂上去就是深色边框，用例不报）
  assert.deepEqual(values('borderColor: ""'), ['borderColor'], '空串：和没有值一样');
  assert.deepEqual(values('borderColor: ``'), ['borderColor'], '空的模板串：和没有值一样');
  assert.deepEqual(values('borderColor: " "'), ['borderColor'], '只有空白的字符串：和没有值一样');
  assert.deepEqual(values('border: ""'), ['border'], '简写是空串：和没有值一样');
  assert.deepEqual(values('borderColor: ok ? "" : "var(--success)"'), ['borderColor'], '三元：有一支是空串');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ borderColor: "" }}'), HALL), '标签的边框色可能没有来源', '行内边框色是空串：可能没有来源');
  assert.equal(border(['hall-tag hall-tag--sm'], styled('style={{ border: "1px solid var(--success)", borderColor: "" }}'), HALL), '标签的边框色可能没有来源', '空串的边框色排在后面：把简写里的颜色清掉了');
});
