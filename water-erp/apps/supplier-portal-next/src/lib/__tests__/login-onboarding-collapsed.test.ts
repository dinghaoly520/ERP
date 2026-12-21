/**
 * 登录页「首次使用此平台？」默认收起（2026-12-18 用户裁定）：
 * 登录卡底部那一段只留一行文字，点一下才出现「正式注册」「临时注册」两张卡，再点一下收起；不要胶囊。
 * 页面本身带路由和接口，跑不了行为测试，用「读源码」守着；读之前先去注释（共用的那一份）。
 * 设计：docs/superpowers/specs/2026-12-18-supplier-login-onboarding-collapsed-design.md
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { stripComments } from './helpers/strip-comments';

const src = stripComments(
  readFileSync(new URL('../../app/login/page.tsx', import.meta.url), 'utf8'),
  { keepLines: false },
);
const css = readFileSync(new URL('../../app/globals.css', import.meta.url), 'utf8');

/** 取 `<tag … id="…">` 这个开始标签和它的收尾位置。
 *  属性里有花括号（`onClick={() => …}`），收尾的 `>` 要在花括号外找。 */
function openTag(tag: string, id: string): { tag: string; end: number } {
  const at = src.indexOf(`id="${id}"`);
  assert.notEqual(at, -1, `页面上找不到 id="${id}"`);
  const start = src.lastIndexOf(`<${tag}`, at);
  assert.notEqual(start, -1, `id="${id}" 不在 <${tag}> 上`);
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') depth -= 1;
    else if (src[i] === '>' && depth === 0) return { tag: src.slice(start, i + 1), end: i + 1 };
  }
  return assert.fail(`<${tag} id="${id}"> 的开始标签没有收尾`);
}

/** 入口按钮上写的类名（可能不止一个）。 */
function entryClasses(): string[] {
  const { tag } = openTag('button', 'lp-onboarding-toggle');
  const declared = /className="([^"]+)"/.exec(tag);
  assert.ok(declared, '入口按钮没有写 className');
  return declared[1].split(/\s+/);
}

/** 取样式表里某个选择器的**全部**规则正文，按先后顺序。
 *  这本样式表里登录页这一族的规则前后有两份，只看第一处会漏掉后面那份（后写的照样生效）。规则里没有嵌套的花括号。 */
function cssRules(selector: string): string[] {
  const marker = `${selector} {`;
  const rules: string[] = [];
  for (let at = css.indexOf(marker); at !== -1; at = css.indexOf(marker, at + marker.length)) {
    const open = css.indexOf('{', at);
    rules.push(css.slice(open + 1, css.indexOf('}', open)));
  }
  assert.ok(rules.length > 0, `样式表里找不到规则：${selector}`);
  return rules;
}

/** 规则正文里某个声明的值；这条规则没写返回 undefined。 */
function declaration(rule: string, name: string): string | undefined {
  return new RegExp(`(?:^|[;\\s])${name}:([^;]+);`).exec(rule)?.[1].trim();
}

/** 同一个选择器几处规则叠起来的最终值：后写的赢。 */
function effective(rules: string[], name: string): string | undefined {
  let value: string | undefined;
  for (const rule of rules) value = declaration(rule, name) ?? value;
  return value;
}

/** 规则里画了东西的那条声明（底色不是 none/transparent，或边框宽度不是 0）；没画返回 null。 */
function painted(rule: string, kind: '底色' | '边框'): string | null {
  const property = kind === '底色' ? /(?:^|[;\s])(background(?:-color|-image)?)\s*:\s*([^;]+);/g : /(?:^|[;\s])(border(?:-top|-right|-bottom|-left)?(?:-width)?)\s*:\s*([^;]+);/g;
  for (const [, name, value] of rule.matchAll(property)) {
    const shown = value.trim();
    const blank = kind === '底色' ? /^(?:none|transparent)$/.test(shown) : shown === 'none' || parseFloat(shown) === 0;
    if (!blank) return `${name}: ${shown}`;
  }
  return null;
}

test('登录页：首次使用那一段默认收起，入口是一行文字「首次使用此平台？」', () => {
  assert.match(src, /const \[onboardingOpen, setOnboardingOpen\] = useState\(false\)/, '默认收起');
  const { tag, end } = openTag('button', 'lp-onboarding-toggle');
  assert.match(tag, /\btype="button"/, '是按钮，不是跳转链接');
  assert.equal(src.slice(end, src.indexOf('</button>', end)).trim(), '首次使用此平台？', '入口文字');
  assert.match(tag, /aria-expanded=\{onboardingOpen\}/, '带展开状态');
  assert.match(tag, /aria-controls="lp-register-options"/, '指向两张卡所在的容器');
  assert.match(tag, /onClick=\{\(\) => setOnboardingOpen\(\(?v\) => !v\)?\)\}/, '再点一下收起');
  // 这一块的名称取自入口：入口的 id 改了名、这里没跟着改，读屏就念不出这一块是什么
  const start = src.indexOf('<section className="lp-onboarding"');
  assert.notEqual(start, -1, '页面上找不到 lp-onboarding 这一段');
  assert.match(src.slice(start, src.indexOf('>', start) + 1), /aria-labelledby="lp-onboarding-toggle"/, '这一块的名称取自入口');
});

test('登录页：入口不是胶囊——不带胶囊的类，它的每个类、每一处规则都不画底色和边框', () => {
  const classes = entryClasses();
  assert.ok(!classes.includes('lp-foot-pill'), '入口带了 lp-foot-pill');
  for (const name of classes) {
    for (const rule of cssRules(`.${name}`)) {
      for (const kind of ['底色', '边框'] as const) {
        const shown = painted(rule, kind);
        assert.equal(shown, null, `.${name} 画了${kind}：${shown}`);
      }
    }
  }
});

test('登录页：两张卡在入口下方，收起时整块隐藏，链接目标不变', () => {
  const { tag } = openTag('div', 'lp-register-options');
  assert.match(tag, /className="lp-register-options"/, '容器类名不变');
  assert.match(tag, /\bhidden=\{!onboardingOpen\}/, '收起时整块 hidden');
  assert.ok(
    src.indexOf('id="lp-onboarding-toggle"') < src.indexOf('id="lp-register-options"'),
    '入口在两张卡上方',
  );
  assert.ok(src.includes('<Link href="/register" className="lp-register-option">'), '正式注册');
  assert.ok(src.includes('<Link href="/register-temporary" className="lp-register-option">'), '临时注册');
  assert.match(effective(cssRules('.lp-register-options[hidden]'), 'display') ?? '', /none/, 'hidden 要压得过 display: grid');
});

test('登录页：旧的小标题与副题不再出现', () => {
  for (const old of ['首次使用平台？', '选择适合的注册方式', 'lp-onboarding-head']) {
    assert.ok(!src.includes(old), `页面上还有旧的内容：${old}`);
    assert.ok(!css.includes(old), `样式表里还有旧的规则：${old}`);
  }
});

test('登录页：入口的点击区上下撑到至少 44px（触屏点得中）', () => {
  // 外边距是负的、只管版面占位，不改变能点到的范围；能点到的范围 = 上下内边距 + 行高，另有 min-height 时取大者
  const rules = cssRules(`.${entryClasses()[0]}`);
  const padding = effective(rules, 'padding')?.split(/\s+/).map(parseFloat) ?? [];
  assert.ok(padding.every(Number.isFinite), '入口规则里的 padding 写得认不出');
  // padding 简写：1 个值四边同；2 个值是上下、左右；3 个值是上、左右、下；4 个值是上右下左
  const vertical = padding.length === 0 ? 0 : padding.length === 1 ? padding[0] * 2 : padding.length === 2 ? padding[0] * 2 : padding[0] + padding[2];
  const lineHeight = parseFloat(effective(rules, 'line-height') ?? '');
  const minHeight = parseFloat(effective(rules, 'min-height') ?? '0');
  const height = Math.max(minHeight || 0, vertical + (Number.isFinite(lineHeight) ? lineHeight : 0));
  assert.ok(height >= 44, `点击区高度只有 ${height}px（上下内边距 ${vertical} + 行高 ${lineHeight}）`);
});

test('登录页：入口平时没有下划线、指针是手型；悬停有下划线；键盘焦点有看得见的焦点环', () => {
  const entry = `.${entryClasses()[0]}`;
  const base = cssRules(entry);
  assert.match(effective(base, 'text-decoration') ?? '', /none/, '平时没有下划线');
  assert.match(effective(base, 'cursor') ?? '', /pointer/, '指针是手型');
  assert.match(effective(cssRules(`${entry}:hover`), 'text-decoration') ?? '', /underline/, '悬停有下划线');
  const focus = cssRules(`${entry}:focus-visible`);
  const outline = effective(focus, 'outline');
  assert.ok(outline, '焦点规则没有写 outline');
  // 写成 outline: none 或宽度 0 也算「写了 outline」——会把焦点环拆掉却照样通过
  assert.ok(!/^(?:none|hidden)\b/.test(outline) && !/^0(?:\.0+)?(?:px|rem|em)?(?:\s|$)/.test(outline), `焦点环看不见：outline: ${outline}`);
  // 焦点环整条画在点击区里面、不贴它的边：点击区上沿贴着分隔线、下沿贴着两张卡，画到外面会压到它们。
  // 环的内沿离点击区边 |offset|，再往外画「环宽」那么宽——所以 |offset| 要大于环宽，取 -1px 配 2px 宽就有一半露在外面
  const offset = effective(focus, 'outline-offset');
  assert.ok(offset !== undefined && parseFloat(offset) < 0, `焦点环画到了点击区外面：outline-offset: ${offset}`);
  // 环宽：写了像素取像素；没写取关键字 thin/medium/thick（1/3/5px，在简写里的位置不限）；都没写按浏览器默认 3px
  const widthToken = /(?:^|\s)([\d.]+)px(?:\s|$)/.exec(outline);
  const KEYWORD_WIDTH: Record<string, number> = { thin: 1, medium: 3, thick: 5 };
  const keyword = outline.split(/\s+/).find((word) => word in KEYWORD_WIDTH);
  const width = widthToken ? parseFloat(widthToken[1]) : KEYWORD_WIDTH[keyword ?? ''] ?? 3;
  assert.ok(-parseFloat(offset) > width, `焦点环贴着点击区的边（会压到分隔线和两张卡）：outline: ${outline}，outline-offset: ${offset}`);
});

/** oklch 颜色的相对亮度（OKLab → 线性 sRGB 的标准换算；算出来的值与浏览器取色一致）。 */
function luminanceOfOklch(L: number, C: number, hue: number): number {
  const a = C * Math.cos((hue * Math.PI) / 180);
  const b = C * Math.sin((hue * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = (k0: number, k1: number, k2: number) => k0 * l + k1 * m + k2 * s;
  return 0.2126 * linear(4.0767416621, -3.3077115913, 0.2309699292)
    + 0.7152 * linear(-1.2684380046, 2.6097574011, -0.3413193965)
    + 0.0722 * linear(-0.0041960863, -0.7034186147, 1.707614701);
}

test('登录页：入口文字压在卡片最暗的那片底色上，对比度也不低于 4.5:1', () => {
  // 登录卡下半部是半透明的，背景照片会透出来。2026-12-18 实测笔画正后方的底色相对亮度（三张背景 × 十一种视口 × 六种面板状态）：
  // 默认收起时最暗 0.438（第 3 张背景、1280×720）；「查询审核进度」面板打开后卡片变高、文字落到更暗处，0.413（同上）——
  // 这是卡片放得下屏幕的各种状态里最暗的一次。这里取 0.41 再留一点余量。品牌蓝 var(--brand) 在 0.438 上就只有 2.84:1。
  // 已知限制：面板打开、卡片比屏幕高时（1366×657 开查询面板，1280×720 开 CA 面板再展开），文字贴到卡片最透的那一角、
  // 压在照片最暗的地方，底色暗到 0.20–0.35，任何蓝色都到不了 4.5:1。那是卡片底部太透的问题，不在这个基准里；
  // 改卡片渐变时回来按新量到的数重定基准。
  // 2026-12-21 大屏加大留白后复量（三张背景 × 八种视口 × 三种状态，设计稿 2026-12-21-supplier-login-input-corners-and-tall-screen-spacing-design.md）：
  // 卡片放得下时最暗 0.4764（第 3 张背景、1440×820 开查询面板），矮屏幕各视口的数不变，基准不用动；
  // 放不下的多了一种——1440×820 开 CA 面板 0.1715，同属上面那条已知限制。
  const darkestBackground = 0.41;
  const declared = effective(cssRules(`.${entryClasses()[0]}`), 'color');
  assert.ok(declared, '入口规则里没有写 color');
  const token = /^var\(--([\w-]+)\)$/.exec(declared);
  const literal = token ? new RegExp(`--${token[1]}:\\s*([^;]+);`).exec(css)?.[1].trim() : declared;
  const parts = /^oklch\(([\d.]+)\s+([\d.]+)\s+([\d.]+)\)$/.exec(literal ?? '')?.slice(1).map(Number) ?? [];
  assert.equal(parts.length, 3, `认不出的颜色写法：${declared}`);
  const text = luminanceOfOklch(parts[0], parts[1], parts[2]);
  const contrast = (darkestBackground + 0.05) / (text + 0.05);
  assert.ok(contrast >= 4.5, `对比度只有 ${contrast.toFixed(2)}:1`);
});
