# 登录输入框右侧圆角 + 大屏登录卡加大留白 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修掉供应商门户登录页（:3004 `/login`）输入框自动填充时右侧露直角的问题，并让登录卡在够高的桌面窗口里加大留白、变高一些。

**Architecture:** 只改一份样式表（`globals.css`）：输入框那几条规则就地改，大屏留白写成一块带条件的规则加在登录页规则末尾。页面结构不动。样式跑不了行为测试，用读源码的用例守着；效果在无头 Chrome 里实测。

**Tech Stack:** CSS（Next.js 16 门户的 `globals.css`）、`node:test` + `tsx`。

**Spec:** `docs/superpowers/specs/2026-12-21-supplier-login-input-corners-and-tall-screen-spacing-design.md`

## Global Constraints

- 只改 `apps/supplier-portal-next/src/app/globals.css`，`login/page.tsx` 不动；不写内联样式（红牌闸 `bash scripts/check-cgzxui-redcards.sh --ci`）；本计划不加阴影。
- 大屏那一块的条件逐字：`@media (min-width: 861px) and (min-height: 820px)`。
- 读源码用例去注释只用 `src/lib/__tests__/helpers/strip-comments.ts`，用例文件和 helpers 下别的文件里不再自己写一份（`strip-comments.test.ts` 有绊线）。
- 多会话共用一个工作区：提交只 `git add` 明确路径；提交前 `git -C /home/asus/桌面/ERP branch --show-current` 确认在 `main`；提交后核对 `git -C /home/asus/桌面/ERP show --stat HEAD`；不推送。
- 提交信息末尾：`Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 跑用例一律在 `cd /home/asus/桌面/ERP/water-erp` 下：`pnpm --filter supplier-portal-next exec tsx --test <文件>`。
- 走查用无头 Chrome（`--no-proxy-server`、地址用 `localhost`），不登录真实账号，只放行 GET。

## Review Focus

用例管不到、最容易伤到使用人的五种情形（任务 3 逐步实测）：

1. **窄屏而够高的窗口**（竖屏手机 390×844、竖屏平板 768×1024）：应当和改前一项不差——间距不放大、卡片位置不动。
2. **桌面窗口可用高度 869–937px 时开着「CA 证书登录」面板**（1536×864、1600×900）：卡片底部出屏，要滚得到、滚得回来，页面不能卡死或横向溢出。
3. **自动填充的「预览」态**（鼠标停在下拉建议上那一项）与**密码显示成明文**时：输入框样子应当和平时一样。
4. **窗口高度在 820 上下拖动**：只在跨线那一刻切换，不出现半截放大的中间态。
5. **不是 Chrome 内核的浏览器**：不认 `:-webkit-autofill`，圆角照样跟外框走，底色可能还是浏览器自己的浅色——不算回归。

---

### Task 1: 登录输入框右侧圆角与自动填充

**Files:**
- Create: `apps/supplier-portal-next/src/lib/__tests__/helpers/login-stylesheet.ts`
- Create: `apps/supplier-portal-next/src/lib/__tests__/login-input-autofill.test.ts`
- Modify: `apps/supplier-portal-next/src/app/globals.css`（`.lp-input-wrap` 与 `.lp-input-wrap input` 两条规则，3068–3083 行一带）

**Interfaces:**
- Consumes: `./helpers/strip-comments` 的 `stripComments(src, { keepLines })`。
- Produces: `helpers/login-stylesheet.ts`——`Rule { selector; selectors; body; media: string[]; at }`、`parseRules(css)`、`stylesheet`（去过注释的 `globals.css`）、`stylesheetRules`（全部规则，按先后）、`rulesFor(selector, media = [])`、`declaration(rule, name)`、`effective(rules, name)`。任务 2 的用例直接用。

- [x] **Step 1: 写读样式表的辅助模块** `helpers/login-stylesheet.ts`

```ts
/**
 * 登录页样式表的读法（登录页那几个读源码用例共用）：把 globals.css 拆成一条条规则，带上它在哪几段条件查询里。
 * 读之前先去注释（共用的那一份）——注释里写到的选择器不算规则。
 */
import { readFileSync } from 'node:fs';
import { stripComments } from './strip-comments';

export interface Rule {
  /** 选择器，空白压成一个空格 */
  selector: string;
  /** 选择器按逗号拆开的各项 */
  selectors: string[];
  /** 花括号里的正文 */
  body: string;
  /** 所在的条件查询，从外到内（各自是 @media 那一行、空白压成一个空格）；不在条件查询里是空数组 */
  media: string[];
  /** 在样式表里的位置，用来比先后 */
  at: number;
}

/** 从 from 起找第一个落在 chars 里的字符；引号里的内容不算。 */
function scanTo(text: string, from: number, chars: string): number {
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      for (i += 1; i < text.length && text[i] !== ch; i += 1) if (text[i] === '\\') i += 1;
      i += 1;
    } else if (chars.includes(ch)) return i;
    else i += 1;
  }
  return i;
}

const squish = (text: string) => text.replace(/\s+/g, ' ').trim();

/** 读 from 起一段样式表的内容，直到和它配对的收尾花括号之后；读到的规则放进 out。回下一个起点。 */
function parseBlock(css: string, from: number, media: string[], out: Rule[]): number {
  let i = from;
  while (i < css.length) {
    const mark = scanTo(css, i, '{};');
    const head = squish(css.slice(i, mark));
    if (mark >= css.length) return mark;
    if (css[mark] === '}') return mark + 1;
    if (css[mark] === ';') { i = mark + 1; continue; }
    if (head.startsWith('@')) {
      // 带花括号的 @ 规则（@media、@keyframes、@layer…）里面还有规则；只有 @media 决定「在什么条件下生效」
      i = parseBlock(css, mark + 1, head.startsWith('@media') ? [...media, head] : media, out);
    } else {
      const end = scanTo(css, mark + 1, '}');
      out.push({ selector: head, selectors: head.split(',').map((item) => item.trim()), body: css.slice(mark + 1, end), media, at: i });
      i = end + 1;
    }
  }
  return i;
}

export function parseRules(css: string): Rule[] {
  const out: Rule[] = [];
  parseBlock(css, 0, [], out);
  return out;
}

/** 登录页所在的样式表，去过注释（注释占的行保留，行号不变）。 */
export const stylesheet = stripComments(readFileSync(new URL('../../app/globals.css', import.meta.url), 'utf8'));

/** 这本样式表里的全部规则，按先后顺序。 */
export const stylesheetRules = parseRules(stylesheet);

/** 某个选择器的全部规则，按先后顺序。media 是它所在的条件查询（从外到内）；不给就是不带条件的规则。 */
export function rulesFor(selector: string, media: string[] = []): Rule[] {
  return stylesheetRules.filter(
    (rule) => rule.selectors.includes(selector) && rule.media.length === media.length && rule.media.every((m, k) => m === media[k]),
  );
}

/** 规则里某条声明的值；这条规则没写返回 undefined。 */
export function declaration(rule: Rule, name: string): string | undefined {
  return new RegExp(`(?:^|[;\\s])${name}\\s*:\\s*([^;]+?)\\s*(?:;|$)`).exec(rule.body)?.[1];
}

/** 同一个选择器几条规则叠起来的最终值：后写的赢。 */
export function effective(rules: Rule[], name: string): string | undefined {
  let value: string | undefined;
  for (const rule of rules) value = declaration(rule, name) ?? value;
  return value;
}
```

- [x] **Step 2: 写失败的用例** `login-input-autofill.test.ts`

```ts
/**
 * 登录页账号、密码输入框右侧的圆角（2026-12-21 用户提出「右侧不是圆角」）。
 * 浏览器自动填了保存的账号密码时，输入框自己被刷上底色——直角露在外框的圆角外面。
 * 那层底色和文字颜色是浏览器内置样式，作者样式写了 !important 也盖不掉，只能把它裁进文字笔画里藏起来。
 * 样式跑不了行为测试，用「读源码」守着。
 * 设计：docs/superpowers/specs/2026-12-21-supplier-login-input-corners-and-tall-screen-spacing-design.md
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effective, rulesFor } from './helpers/login-stylesheet';

const WRAP = '.lp-input-wrap';
const INPUT = '.lp-input-wrap input';

/** border-radius 的值拆成「左上、右上、右下、左下」四个角（一到四个值的简写按样式表的规则展开）。 */
function corners(value: string): string[] {
  const parts = value.split(/\s+/);
  assert.ok(parts.length >= 1 && parts.length <= 4, `认不出的 border-radius 写法：${value}`);
  const [top, right = top, bottom = top, left = right] = parts;
  return [top, right, bottom, left];
}

test('登录输入框：外框的圆角半径只写一处，输入框右侧两个角跟它同圆角', () => {
  const wrap = rulesFor(WRAP);
  assert.ok(wrap.length > 0, `样式表里找不到规则：${WRAP}`);
  const radius = effective(wrap, '--lp-input-radius');
  assert.ok(radius, `${WRAP} 没有定义 --lp-input-radius（半径写成变量，输入框才跟得上外框）`);
  assert.equal(effective(wrap, 'border-radius'), 'var(--lp-input-radius)', '外框自己的圆角要用这个变量');
  const input = effective(rulesFor(INPUT), 'border-radius');
  assert.ok(input, `${INPUT} 没有写 border-radius——浏览器给它刷上底色时，右侧会露出直角`);
  const [, rightTop, rightBottom] = corners(input);
  assert.equal(rightTop, 'var(--lp-input-radius)', '输入框右上角的半径');
  assert.equal(rightBottom, 'var(--lp-input-radius)', '输入框右下角的半径');
});

test('登录输入框：浏览器自动填充时不显示浏览器给的底色，文字颜色还是门户自己的', () => {
  // 鼠标停上去、点进去、按住不放的时候浏览器会各刷一次，四个状态都要管到
  for (const state of ['', ':hover', ':focus', ':active']) {
    const rules = rulesFor(`${INPUT}:-webkit-autofill${state}`);
    assert.ok(rules.length > 0, `样式表里找不到规则：${INPUT}:-webkit-autofill${state}`);
    const how = state === '' ? '平时' : state.slice(1);
    // 底色盖不掉（浏览器内置样式的优先级更高），只能裁进文字笔画里——写成 background / background-color 是没用的
    assert.equal(effective(rules, '-webkit-background-clip') ?? effective(rules, 'background-clip'), 'text', `${how}：没有把底色裁进文字笔画`);
    assert.equal(effective(rules, '-webkit-text-fill-color'), 'var(--ink)', `${how}：文字颜色没有取门户自己的`);
  }
});
```

- [x] **Step 3: 跑用例，确认是红的**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter supplier-portal-next exec tsx --test src/lib/__tests__/login-input-autofill.test.ts`
Expected: 两条都失败——第一条「`.lp-input-wrap` 没有定义 --lp-input-radius」，第二条「样式表里找不到规则：.lp-input-wrap input:-webkit-autofill」。

- [x] **Step 4: 改 `globals.css` 的 `.lp-input-wrap` 那几条规则**

`.lp-input-wrap` 第一行加 `--lp-input-radius: 14px;`，`border-radius: 14px` 改成 `border-radius: var(--lp-input-radius)`；`.lp-input-wrap input` 里加一行右侧圆角；`input::placeholder` 那条规则之前新增自动填充的一条：

```css
/* 输入框右侧两个角跟外框同一个圆角（2026-12-21 用户提出「右侧不是圆角」）：半径只写在 --lp-input-radius 这一处。
   平时输入框是透明的，看不出角来；浏览器自动填了保存的账号密码时，输入框自己被刷上底色，直角会露到外框的圆角外面。
   左侧贴着图标那一头保持直角。 */
…
  border-radius: 0 var(--lp-input-radius) var(--lp-input-radius) 0;
…
/* 浏览器自动填充时给的浅蓝底色和黑色文字是浏览器内置样式，作者样式写了 !important 也盖不掉；
   把底色裁到文字笔画里、再用门户自己的文字颜色把笔画填满，底色就看不见了，外框的内凹阴影也还在。
   悬停、聚焦、按下三个状态各写一遍——浏览器在每个状态下都会再刷一次。 */
.lp-input-wrap input:-webkit-autofill,
.lp-input-wrap input:-webkit-autofill:hover,
.lp-input-wrap input:-webkit-autofill:focus,
.lp-input-wrap input:-webkit-autofill:active {
  -webkit-background-clip: text;
  -webkit-text-fill-color: var(--ink);
  caret-color: var(--ink);
}
```

- [x] **Step 5: 跑用例，确认是绿的**

Run: 同 Step 3。
Expected: 两条都通过。

- [x] **Step 6: 跑门户全部用例，确认没带坏别的**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter supplier-portal-next test`
Expected: 全部通过，`strip-comments.test.ts` 的绊线也通过。

- [x] **Step 7: 提交**

```bash
git -C /home/asus/桌面/ERP add water-erp/apps/supplier-portal-next/src/app/globals.css \
  water-erp/apps/supplier-portal-next/src/lib/__tests__/helpers/login-stylesheet.ts \
  water-erp/apps/supplier-portal-next/src/lib/__tests__/login-input-autofill.test.ts
git -C /home/asus/桌面/ERP commit -m "fix(supplier): 登录输入框自动填充时右侧露直角——右侧圆角跟外框走、底色裁进文字笔画"
```

---

### Task 2: 大屏登录卡加大留白

**Files:**
- Create: `apps/supplier-portal-next/src/lib/__tests__/login-tall-screen-spacing.test.ts`
- Modify: `apps/supplier-portal-next/src/app/globals.css`（登录页规则末尾，`.lp-register-option` 焦点环那行之后，4409 行一带）
- Modify: `apps/supplier-portal-next/src/lib/__tests__/login-onboarding-collapsed.test.ts`（只改对比度用例里的注释）
- Modify: `docs/superpowers/specs/2026-12-18-supplier-login-onboarding-collapsed-design.md`（「已知限制」一条末尾补一句指向）

**Interfaces:**
- Consumes: 任务 1 的 `helpers/login-stylesheet.ts`（`stylesheetRules`、`rulesFor`、`declaration`、`effective`）。

- [x] **Step 1: 写失败的用例** `login-tall-screen-spacing.test.ts`

```ts
/**
 * 登录卡在大屏上加大留白（2026-12-21 用户从两种做法里选定「方案二」）：
 * 窗口可用高度 820px 起、并且是双列布局（宽 861px 起）时，卡片里的间距整体放大、输入框和登录按钮加高；
 * 矮屏幕不变，窄屏（宽 860px 及以下的单列布局——手机、竖屏平板）也不变。
 * 设计：docs/superpowers/specs/2026-12-21-supplier-login-input-corners-and-tall-screen-spacing-design.md
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { declaration, effective, stylesheetRules, rulesFor } from './helpers/login-stylesheet';

/** 双列布局从 861px 起；820 = 卡片 675 + 面板上下内边距 136 + 9（设计稿「820 的来历」）。 */
const TALL = '@media (min-width: 861px) and (min-height: 820px)';
const SPACING: Record<string, Record<string, string>> = {
  '.lp-card': { padding: '48px 32px 40px' },
  '.lp-head': { 'margin-bottom': '34px' },
  '.lp-divider': { margin: '22px auto 6px' },
  '.lp-field': { 'margin-bottom': '24px' },
  '.lp-input-wrap': { height: '60px' },
  '.lp-form .lp-primary': { 'margin-top': '8px', height: '60px' },
  '.lp-foot': { 'margin-top': '20px' },
  '.lp-onboarding': { 'margin-top': '20px' },
};
const isLogin = (selector: string) => /(^|[\s>+~(])\.lp-/.test(selector);
const byHeight = () => stylesheetRules.filter((rule) => rule.selectors.some(isLogin) && rule.media.some((m) => /height/.test(m)));

test('登录卡：窗口够高、又是双列布局时，间距放大、输入框和登录按钮加高', () => {
  for (const [selector, props] of Object.entries(SPACING)) {
    const tall = rulesFor(selector, [TALL]);
    assert.ok(tall.length > 0, `样式表里找不到 ${TALL} 下的规则：${selector}`);
    for (const [name, value] of Object.entries(props)) {
      assert.equal(effective(tall, name), value, `${TALL} 下 ${selector} 的 ${name}`);
    }
  }
});

test('登录卡：按视口高度生效的登录页规则都限定在双列布局里——窄屏（手机、竖屏平板）不变', () => {
  const conditioned = byHeight();
  assert.ok(conditioned.length > 0, '样式表里没有按视口高度生效的登录页规则');
  for (const rule of conditioned) {
    assert.ok(
      rule.media.some((m) => /min-width:\s*861px/.test(m)),
      `${rule.selector}（${rule.media.join(' / ')}）按视口高度生效，却没有限定双列布局——窄屏的可用高度也会过线，间距放大后卡片会顶到品牌标下面`,
    );
  }
});

test('登录卡：大屏那一块排在它盖掉的原有规则之后（后写的才生效）', () => {
  const tallAt = Math.min(...stylesheetRules.filter((rule) => rule.media.includes(TALL)).map((rule) => rule.at));
  assert.ok(Number.isFinite(tallAt), `样式表里找不到 ${TALL} 这一块`);
  for (const [selector, props] of Object.entries(SPACING)) {
    for (const name of Object.keys(props)) {
      // 只比不带条件的规则：大屏那一块生效时别的条件查询本来也可能同时生效，各管各的
      const base = stylesheetRules.filter((rule) => rule.media.length === 0 && rule.selectors.includes(selector) && declaration(rule, name) !== undefined);
      for (const rule of base) {
        assert.ok(rule.at < tallAt, `${selector} 的 ${name} 在大屏那一块之后还有一条规则，大屏的值会被它盖回去`);
      }
    }
  }
});
```

- [x] **Step 2: 跑用例，确认是红的**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter supplier-portal-next exec tsx --test src/lib/__tests__/login-tall-screen-spacing.test.ts`
Expected: 三条都失败——「样式表里找不到 @media (min-width: 861px) and (min-height: 820px) 下的规则：.lp-card」「样式表里没有按视口高度生效的登录页规则」「样式表里找不到 … 这一块」。

- [x] **Step 3: 在 `globals.css` 登录页规则末尾加大屏那一块**

位置：`.lp-eye:focus-visible, .lp-register-option:focus-visible, …` 那一行之后、`reg-seg` 的注释之前。

```css
/* 大屏加大留白（2026-12-21 用户从两种做法里选定，设计 2026-12-21-supplier-login-input-corners-and-tall-screen-spacing-design.md）：
   双列布局（宽 861px 起）且窗口可用高度 820px 起时，登录卡上下留白拉开、输入框和登录按钮加高，卡片 606 → 675px；
   矮屏幕和窄屏（单列布局的手机、竖屏平板）不变。
   820 = 卡片 675 + 面板上下内边距 136（96 + 40）+ 9：够到这条线的窗口，默认收起时卡片一定放得下。
   这一块盖掉的属性在样式表里前后有两份规则（.lp-foot、.lp-onboarding），必须排在它们之后才生效；往前挪要连着看。 */
@media (min-width: 861px) and (min-height: 820px) {
  .lp-card { padding: 48px 32px 40px; }
  .lp-head { margin-bottom: 34px; }
  .lp-divider { margin: 22px auto 6px; }
  .lp-field { margin-bottom: 24px; }
  .lp-input-wrap { height: 60px; }
  .lp-form .lp-primary { margin-top: 8px; height: 60px; }
  .lp-foot { margin-top: 20px; }
  .lp-onboarding { margin-top: 20px; }
}
```

- [x] **Step 4: 跑用例，确认是绿的**

Run: 同 Step 2。
Expected: 三条都通过。

- [x] **Step 5: 给 12-18 的对比度用例补注释**（`login-onboarding-collapsed.test.ts`，基准 `0.41` 不动）

在「改卡片渐变时回来按新量到的数重定基准。」那行之后加：

```ts
  // 2026-12-21 大屏加大留白后复量（三张背景 × 八种视口 × 三种状态，设计稿 2026-12-21-supplier-login-input-corners-and-tall-screen-spacing-design.md）：
  // 卡片放得下时最暗 0.4764（第 3 张背景、1440×820 开查询面板），矮屏幕各视口的数不变，基准不用动；
  // 放不下的多了一种——1440×820 开 CA 面板 0.1715，同属上面那条已知限制。
```

- [x] **Step 6: 给 12-18 设计稿的「已知限制」补一句指向**

那一条末尾加：「**2026-12-21 起**双列布局、可用高度 820px 起的窗口里登录卡加高到 675px，大屏上的复量见 `2026-12-21-supplier-login-input-corners-and-tall-screen-spacing-design.md`；上面两个视口是矮屏幕，卡片没变。」

- [x] **Step 7: 跑门户全部用例**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter supplier-portal-next test`
Expected: 全部通过（`login-onboarding-collapsed.test.ts` 7 条照旧）。

- [x] **Step 8: 提交**

```bash
git -C /home/asus/桌面/ERP add water-erp/apps/supplier-portal-next/src/app/globals.css \
  water-erp/apps/supplier-portal-next/src/lib/__tests__/login-tall-screen-spacing.test.ts \
  water-erp/apps/supplier-portal-next/src/lib/__tests__/login-onboarding-collapsed.test.ts \
  water-erp/docs/superpowers/specs/2026-12-18-supplier-login-onboarding-collapsed-design.md
git -C /home/asus/桌面/ERP commit -m "feat(supplier): 登录卡在大屏上加大留白（用户选定方案二）"
```

---

### Task 3: 浏览器实测与全量验证

**Files:**
- Modify: `docs/superpowers/plans/2026-12-21-supplier-login-input-corners-and-tall-screen-spacing.md`（文末「执行记录」）

走查脚本是一次性的，放仓库外的临时目录，不入库。

- [x] **Step 1: 强制出自动填充状态，核对输入框**

无头 Chrome 里给 `#lp-username` / `#lp-password` 强制 `autofill`（CDP `CSS.forcePseudoState`），不注入任何样式，直接量 `:3004`：
Expected: 两个输入框的计算样式 `border-radius` 是 `0px 14px 14px 0px`，外框 `14px`；自动填充状态下与平时状态在同一位置逐像素比，最大差不超过 4/255；强制成「预览」态（`autofill-previewed`）后样子与平时一致；全选时选区高亮在；密码显示成明文时文字颜色是 `var(--ink)`（Review Focus 第 3 条）。

- [x] **Step 2: 核对 Review Focus 第 1 条——窄屏而够高的窗口不变**

跑 `rects.mjs`（视口 `390x844,412x915,768x1024`，状态 `default,onboarding,query,ca`），与改前抄下的 `before.json` 逐项比。
Expected: 卡片、各块的位置只有输入框圆角一项计算样式不同（`0px` → `0px 14px 14px 0px`），位置与尺寸一项不差。

- [x] **Step 3: 核对矮屏幕不变**

`rects.mjs` 视口 `1366x657,1280x720,1440x819`，同上比对。
Expected: 同 Step 2，一项不差。

- [x] **Step 4: 核对大屏生效与 820 这条线**

`rects.mjs` 视口 `1440x820,1536x864,1920x950`。
Expected: 卡片高 675（默认收起）、输入框与登录按钮高 60px；1440×819 与 1440×820 一线之隔，前者不变、后者放大（Review Focus 第 4 条）。

- [x] **Step 5: 核对 Review Focus 第 2 条——面板打开放不下时滚得到**

视口 `1536x864`、`1600x900` 开「CA 证书登录」面板：`main.lp` 的 `scrollHeight > clientHeight`，滚到底后卡片下沿在窗口内，`document.documentElement.scrollWidth` 不超过窗口宽度。
Expected: 四项都成立。

- [x] **Step 6: 对比度复量**

`contrast.mjs`（三张背景 × 八种视口 × 三种状态，样式参数 `none`——量的是落地的样式）。
Expected: 与设计稿第三节的表一致（默认收起最低 5.48:1、查询面板 5.31:1、CA 面板放得下时 6.28:1）。

- [x] **Step 7: 全量验证**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm verify`
Expected: 全绿。

- [x] **Step 8: 记录并提交**

把实测结果写进本计划文末「执行记录」，连同设计稿、本计划一起提交：

```bash
git -C /home/asus/桌面/ERP add water-erp/docs/superpowers/specs/2026-12-21-supplier-login-input-corners-and-tall-screen-spacing-design.md \
  water-erp/docs/superpowers/plans/2026-12-21-supplier-login-input-corners-and-tall-screen-spacing.md
git -C /home/asus/桌面/ERP commit -m "docs(supplier): 登录输入框圆角与大屏留白——设计稿与实施计划"
```

## 执行记录（2026-12-21，就地实施在 `main`）

**提交**：`97831f8e9`（任务 1）、`23f1577b9`（任务 2），设计稿与本计划是 `850bbdf09`，终审记录另有一次提交。未推送。

**与计划的出入**

- 读样式表的辅助模块在 `helpers/` 下、比用例深一层，样式表路径是 `../../../app/globals.css`（计划里写成了 `../../`，按计划写读不到文件）。
- 设计稿里大屏那一块的条件比预览端口上多一句宽度（`min-width: 861px`），是实施前量了竖屏手机后加的，设计稿第二节有说明。
- 变异自查脚本的预期一开始写窄了（「应失败 1 条」），条件一改、定位那一块的三条用例会一起红——是用例杀得对，脚本改成「至少红一条」。

**用例**

- 任务 1：两条用例先红（「`.lp-input-wrap` 没有定义 --lp-input-radius」「样式表里找不到规则：.lp-input-wrap input:-webkit-autofill」），改完 2/2 绿。
- 任务 2：三条用例先红（「样式表里找不到 @media (min-width: 861px) and (min-height: 820px) 下的规则：.lp-card」「样式表里没有按视口高度生效的登录页规则」「样式表里找不到 … 这一块」），改完 3/3 绿。
- 门户全部用例 836 条全过。`pnpm verify` 全绿（接口单测 513 套 7891 条；红牌闸、文案巡检闸、手写类颜色闸都过）。
- 变异自查 20 项：对照 2 项全过；17 个变异体都被对应的用例杀掉（不写圆角、外框写死 14px、不定义变量、自动填充漏 `:focus` / 漏 `:hover` `:active` / 整条删掉、底色不裁进文字、拿 `background-color` 去盖、文字写成黑色、高度线 840、去掉宽度条件、宽度线 860、`max-height`、数值写错、少一条、整块往前挪、另加一条只按高度生效的规则）；1 个等价存活（输入框四个角都圆——左侧贴着图标，透明或裁进笔画后看不出）。

**浏览器实测**（无头 Chrome，`--no-proxy-server`，量的是 `:3004` 落地的样式，不注入）

1. 下发的样式：`--lp-input-radius` 为 14px，输入框 `border-radius` 为 `0px 14px 14px 0px`；1440×900、1440×820、861×1000 下大屏那一块生效（卡片 675、输入框与登录按钮 60px），1440×819、860×1000 下不生效（卡片 606、56px）。
2. 强制出自动填充（CDP `CSS.forcePseudoState`）与同一状态未自动填充时逐像素比，账号框四个状态：平时 2800 像素、悬停 2800、聚焦 3511、按下 2800 有差，最大差 4/255（都在文字边缘）；密码框 364 像素、密码显示成明文 1219 像素，最大差都是 4/255；计算到的文字填充颜色都是门户自己的，光标颜色同；全选时选区高亮在。
3. Review Focus 第 1 条、第 3 步——不该变的 28 项（1366×657、1280×720、1440×819、390×844、412×915、768×1024、360×800 × 默认 / 展开两张卡 / 查询面板 / CA 面板）：各块位置与尺寸一项不差，只有输入框圆角从 `0px` 变成 `0px 14px 14px 0px`。
4. Review Focus 第 4 条——大屏 12 项：卡片高 675（默认收起）、757（展开两张卡）、755（查询面板）、881.5（CA 面板），卡片左右沿不动；一线之隔的 1440×819 不变、1440×820 放大。
5. Review Focus 第 2 条——1536×864、1600×900、1440×850、1440×820 开「CA 证书登录」面板：卡片下沿出屏（897.8 / 915.8 / 890.8 / 875.8），滚到底后都在窗口内（863.8 / 897.8 / 849.8 / 819.8），滚回顶 `scrollTop` 归 0。横向没有新增溢出：`main.lp` 比窗口宽 29–32px 是背景层 `.lp-bg` 放大 2% 造成的，1440×819（旧版式）与 1440×820（新版式）一个样，文档本身不横向滚动。
6. 对比度复量（三张背景 × 八种视口 × 三种状态）与预览时注入的数逐项相同：默认收起最低 5.48:1、查询面板 5.31:1、CA 面板放得下时 6.28:1、1440×820 开 CA 面板放不下 2.24:1。另加测 1707×833（2K 屏 150% 缩放）与 1440×830、1440×840，数在设计稿第三节。
7. 终审后补量（1440 宽、开「CA 证书登录」面板，可用高度 828 / 829 / 830 / 831 / 832 / 833）：卡片上沿 −1.73 / −1.23 / −0.73 / −0.23 / +0.27 / +0.77。上沿出屏的是 820–831px 这一段（820 时 −5.73），832 起回到窗口内。面板打开时卡片比「居中溢出」模型算的高 3px（默认收起时模型与实测一致），所以这段比按模型推的 820–825 宽。

**没实测到的**

- Review Focus 第 3 条里的「预览」态：强制成 `autofill-previewed` 后计算值与平时一样、截图 0 差异；真实的预览态要有保存的密码和下拉建议才出得来，无头环境里出不来。机制上 `:-webkit-autofill` 只对应「已选中」态，不匹配预览态——真实的预览态如果被浏览器着色，看到的是右侧圆角的浅色底（比改前的直角好，但不是「和平时一样」）。Review Focus 第 3 条与任务 3 第 1 步写的「和平时一样」比机制能给的强，以这里为准。
- Review Focus 第 5 条（非 Chrome 内核）：本机只装了 Chrome，没量。

**走查时踩到的**：dev 服务下发的样式一度只有输入框那几条、没有大屏那一块（Turbopack 改 CSS 后不重编的变体），第一次复量白跑——按「同 inode 原地改写」触发重编、`curl` 下发的 css 核对三样都在了才重测。另：走查脚本 `scroll-check.mjs`（不入库）的「放不下」是按 `scrollHeight > clientHeight` 判的，被背景层 `.lp-bg` 放大 2% 撑成恒真——日志里「查询审核进度」面板那几条是假标签（卡片下沿 834.5 / 852.5 / 827.5 / 812.5 都在窗口内）。上面第 5 条只引了「CA 证书登录」面板的数，没被带偏；以后量「放不放得下」按卡片矩形判。

## 终审记录（2026-12-21）

另起上下文的评审者看了 `9485a05c0..850bbdf09`（三个提交）：Critical 0、Important 0、Minor 7，结论可以合。门户全部用例 836 条绿；设计稿与执行记录里的数逐个对到了走查产物里的原值，没把没实测的写成实测；Review Focus 五条里第 1、2、4 条成立，第 3 条密码明文成立、预览态没真测到，第 5 条没量；账本里实施时的五条裁定都站得住。

**随终审记录改掉的三条**（只动文档，代码与用例没动）：

- 设计稿第三节表里「默认收起」那格写成「≥ 811」，和同表「卡片高 + 56」的口径对不上（应为 675 + 56 = 731）。已改成 731，并补一段「不到 820 不放大、门槛同原来——只有 CA 面板多了 869–937 这一段」。
- 设计稿「取舍与已知限制」漏了一条：可用高度 820–831px 开「CA 证书登录」面板时卡片上沿也出屏、滚不回来（上面浏览器实测第 7 条）。已补。
- 对「预览」态的期望写强了。已在「没实测到的」里写明机制与实际能给到的样子。

**留着没改的四条**（今天都不影响使用的人；要不要改由用户定）：

1. `src/lib/__tests__/helpers/login-stylesheet.ts` 有三处今天不触发的读错：第 51 行按逗号拆选择器，会把 `:is(a, b)` 这类拆断——`globals.css` 4387 行的 `.sp-empty-actions :is(button, a)` 现在就被读成两截，只是用例不找它；`@supports`、`@container` 与 `@layer` 一样被当成无条件（`@layer` 里的规则实际低一级，样式表里只有 136 行的 `@layer base`）；第 79 行取声明值时，值里带分号的引号串会被截断（3903 行的 `url("data:image/svg+xml;charset=…")`）。另外 CSS 原生嵌套会读丢内层（样式表里没有嵌套）。改法：文件头注释写明这几条边界，或把按逗号拆改成按括号深度拆、再加一条「选择器里不许有 `:;{}`」的绊线（加绊线时 4387 行那条会先红，两处一起改）。
2. `login-tall-screen-spacing.test.ts` 第 23 行的 `isLogin` 漏掉根选择器：正则要求 `lp` 后面跟连字符，`.lp`、`.lp::before` 都判否，第二条用例因此看不到「按视口高度生效的 `.lp` 根选择器规则」。今天样式表里没有这种规则。改法：正则改成 `/(^|[\s>+~(])\.lp(-|\b)/`。
3. 同文件第 53 行，第三个用例只比不带条件的规则（注释里写了这个取舍）。漏的是将来有人在大屏那一块之后的条件查询里写 `.lp-card { padding: … }`。要补的话把「不带条件」放宽成「条件里不含 `max-width`」；不要改成所有条件查询都比——`prefers-reduced-motion` 那些块在大屏生效时同时成立、各管各的，一律比会误报。
4. 走查脚本 `scroll-check.mjs` 的「放不下」标签口径偏宽（见上面「走查时踩到的」）。脚本不入库，产物已随临时目录删除，没有要改的文件。

**评审不下结论、实施时维持现状的十一条**：

- 「查询审核进度」面板里的手机号、验证码两个输入框（`.lp-query-input`）自动填充时仍是浏览器的浅蓝底黑字：不在 `.lp-input-wrap` 里、自带 10px 圆角不露直角；用户只提了账号和密码两个框；改前就有，不在范围。
- 卡片比面板高时滚到底，卡片贴着视口下沿（底部 40px 内边距看着没了）：`.lp` 是定高网格，内容行被 `min-height: 100vh` 卡住不随内容长；改前 1280×720 开 CA 面板就是 791 / 791。
- 登录页恒可上下滚约 2%（`.lp-bg` 放大）：改前 1440×819 默认收起就是 819 / 835。
- `.lp-input-wrap select`（3990 行）、`.lp-field.has-err`（3994 行）是没人用的差异类，既有、不在范围。
- Chrome 生成强密码的内置样式（`:-webkit-autofill-strong-password`）：登录表单不触发，内置的 `!important` 也盖不掉。
- 不是 Chrome 内核的浏览器自动填充时的底色：没量。圆角那一半与厂商无关，最坏情形是底色没藏住（改前也没有），不算回归。评审建议顺手补一行标准写法 `background-clip: text`——没加：本机没有别的内核可验（dev 服务下发的样式里现在只有带前缀的那一行）。
- 自动填充后把输入框清空、自动填充状态若残留会把占位文字染深：登录页代码不会程序化清空这两个框，只能是使用者自己删字，Chrome 一改值就清这个状态；没测。想上保险可以加一行 `.lp-input-wrap input:-webkit-autofill::placeholder { -webkit-text-fill-color: oklch(0.66 0.02 252); }`。
- 提交信息与 CSS 注释里的英文标识符（`.lp-input-wrap`、`--lp-input-radius`）：不是用户可见文案，不在「不出现英文」的范围内。
- 直接提交在 `main`、没开分支：见实施时的第一条裁定。
- 另一个会话在检出里的改动：不属于这次的工作，没动。
- 面板打开态卡片比模型高 3px（CA、查询面板都是）：不影响任何结论；上沿被裁的高度段已按实测写成 820–831。

**生效线 820 还是 850——留给用户**。可用高度 820–845px 左右、又够宽的窗口，开着「CA 证书登录」面板时「首次使用此平台？」那行字对比度掉到 2.2–2.4:1；把线提到 850 能避开量到的这几处，代价是那个高度段的窗口（如 2K 屏 150% 缩放，视口约 1707×833）拿不到放大后的留白。评审的意见是保持 820：用户是对着 820 的预览选的方案二；对比度掉下来要「够宽、高度在那一小段、开着 CA 面板、再去看首次注册入口那行字」四件事同时成立，点开 CA 面板的是持证的老用户，那行字是给首次注册的人看的；并且它属于 2026-12-18 设计稿「已知限制」、用户当天裁定维持现状的那一类。改法是 `globals.css` 大屏那一块条件里的一个数，配套改 `login-tall-screen-spacing.test.ts` 的 `TALL` 常量。
