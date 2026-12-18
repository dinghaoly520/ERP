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

/** 取样式表里某个选择器的规则正文（第一处；规则里没有嵌套的花括号）。 */
function cssRule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `样式表里找不到规则：${selector}`);
  const open = css.indexOf('{', start);
  return css.slice(open + 1, css.indexOf('}', open));
}

test('登录页：首次使用那一段默认收起，入口是一行文字「首次使用此平台？」', () => {
  assert.match(src, /const \[onboardingOpen, setOnboardingOpen\] = useState\(false\)/, '默认收起');
  const { tag, end } = openTag('button', 'lp-onboarding-toggle');
  assert.match(tag, /\btype="button"/, '是按钮，不是跳转链接');
  assert.equal(src.slice(end, src.indexOf('</button>', end)).trim(), '首次使用此平台？', '入口文字');
  assert.match(tag, /aria-expanded=\{onboardingOpen\}/, '带展开状态');
  assert.match(tag, /aria-controls="lp-register-options"/, '指向两张卡所在的容器');
  assert.match(tag, /onClick=\{\(\) => setOnboardingOpen\(\(?v\) => !v\)?\)\}/, '再点一下收起');
});

test('登录页：入口不是胶囊——不带胶囊的类，它的类也不画底色和边框', () => {
  const classes = entryClasses();
  assert.ok(!classes.includes('lp-foot-pill'), '入口带了 lp-foot-pill');
  for (const name of classes) {
    const rule = cssRule(`.${name}`);
    assert.match(rule, /background:\s*(none|transparent)/, `.${name} 画了底色`);
    assert.match(rule, /border:\s*(0|none)/, `.${name} 画了边框`);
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
  assert.match(cssRule('.lp-register-options[hidden]'), /display:\s*none/, 'hidden 要压得过 display: grid');
});

test('登录页：旧的小标题与副题不再出现', () => {
  for (const old of ['首次使用平台？', '选择适合的注册方式', 'lp-onboarding-head']) {
    assert.ok(!src.includes(old), `页面上还有旧的内容：${old}`);
    assert.ok(!css.includes(old), `样式表里还有旧的规则：${old}`);
  }
});

test('登录页：文字入口平时没有下划线，悬停有下划线，键盘焦点有焦点环', () => {
  const base = cssRule(`.${entryClasses()[0]}`);
  assert.match(base, /text-decoration:\s*none/, '平时没有下划线');
  assert.match(base, /cursor:\s*pointer/, '指针是手型');
  assert.match(cssRule(`.${entryClasses()[0]}:hover`), /text-decoration:\s*underline/, '悬停有下划线');
  assert.match(cssRule(`.${entryClasses()[0]}:focus-visible`), /outline:\s*[^;\s]/, '键盘焦点有焦点环');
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
  // 登录卡下半部是半透明的，背景照片会透出来。2026-12-18 实测三张背景 × 四种视口，
  // 文字正后方最暗的底色相对亮度是 0.483（第 3 张背景、1366×768）；品牌蓝 var(--brand) 在那里只有 3.09:1。
  const darkestBackground = 0.483;
  const declared = /color:\s*([^;]+);/.exec(cssRule(`.${entryClasses()[0]}`))?.[1].trim();
  assert.ok(declared, '入口规则里没有写 color');
  const token = /^var\(--([\w-]+)\)$/.exec(declared);
  const literal = token ? new RegExp(`--${token[1]}:\\s*([^;]+);`).exec(css)?.[1].trim() : declared;
  const parts = /^oklch\(([\d.]+)\s+([\d.]+)\s+([\d.]+)\)$/.exec(literal ?? '')?.slice(1).map(Number) ?? [];
  assert.equal(parts.length, 3, `认不出的颜色写法：${declared}`);
  const text = luminanceOfOklch(parts[0], parts[1], parts[2]);
  const contrast = (darkestBackground + 0.05) / (text + 0.05);
  assert.ok(contrast >= 4.5, `对比度只有 ${contrast.toFixed(2)}:1`);
});
