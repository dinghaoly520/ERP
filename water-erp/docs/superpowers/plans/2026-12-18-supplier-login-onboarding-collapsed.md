# 供应商门户登录页「首次使用此平台？」默认收起 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** :3004 登录卡底部的「正式注册」「临时注册」两张卡改为点击一行文字「首次使用此平台？」后才出现，再点一下收起。

**Architecture:** 登录页组件加一个布尔状态；那一段的小标题换成文字按钮（`aria-expanded` + `aria-controls`），两张卡常驻渲染、收起时整块 `hidden`。样式只在 `globals.css` 的 `lp-*` 一族里加类，不写内联样式。

**Tech Stack:** Next.js 16 App Router + React 19；样式在 `apps/supplier-portal-next/src/app/globals.css`；用例走 `node:test`（`tsx --test`），读源码前去注释用本门户的 `helpers/strip-comments.ts`；浏览器实测用无头 Chrome（playwright）。

**Spec:** `docs/superpowers/specs/2026-12-18-supplier-login-onboarding-collapsed-design.md`

## Global Constraints

- 入口文字是「首次使用此平台？」；旧小标题「首次使用平台？」与副题「选择适合的注册方式」不再出现。
- 不要胶囊：入口不带 `lp-foot-pill`，没有底色、没有边框。
- 两张卡的链接目标（`/register`、`/register-temporary`）、文案、样式不变；分隔线保留。
- 每次打开登录页都是收起态，不记忆；与「CA 证书登录」「查询审核进度」不做互斥。
- 不写内联样式（红牌闸）；手写类的基础规则里可以直接写颜色，类名上不叠加颜色工具类（手写类颜色闸）。
- 用户可见文案不出现英文。
- 只改 `apps/supplier-portal-next`；不改注册页、临时注册页、接口。
- 提交只带明确路径（`git commit -m … -- <路径>`），提交前后核对分支与提交构成；不推送。

## Review Focus

1. **收起态两张卡仍被画出来**——`hidden` 属性管不住样式表里的 `display: grid`。期望：看不见、Tab 不到。
2. **键盘用户 Tab 到那一行字看不到焦点**——页面的焦点环是按类名逐个列的。期望：有焦点环，回车、空格都能展开与收起。
3. **一行蓝字太淡**——13px 的字在卡片底色上。期望：对比度不低于 4.5:1。
4. **触屏点不中**——可点范围只有字那么高。期望：点击区高度不低于 44px。
5. **窄屏（390px）那一行字换行或顶出卡片**。期望：单行、在卡片内。

---

### Task 1: 读源码用例 + 登录页与样式

**Files:**
- Create: `apps/supplier-portal-next/src/lib/__tests__/login-onboarding-collapsed.test.ts`（Test）
- Modify: `apps/supplier-portal-next/src/app/login/page.tsx`（`caOpen` 状态附近；底部 `<section className="lp-onboarding">`）
- Modify: `apps/supplier-portal-next/src/app/globals.css`（两处 `.lp-onboarding-head` 规则：约 2903–2907 行、约 4378–4380 行——样式表里这一族有两份）

**Interfaces:**
- Consumes: 无。
- Produces: 组件内状态 `onboardingOpen: boolean`（默认 `false`）；文档标识 `lp-onboarding-toggle`（按钮）、`lp-register-options`（两张卡容器）；样式类 `.lp-onboarding-toggle`。

- [ ] **Step 1: 写用例（应当失败）**

`login-onboarding-collapsed.test.ts` 全文：

```ts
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

/** 取带这个 id 的开始标签。属性里有花括号（`onClick={() => …}`），收尾的 `>` 要在花括号外找。 */
function openTag(tag: string, id: string): string {
  const at = src.indexOf(`id="${id}"`);
  assert.notEqual(at, -1, `页面上找不到 id="${id}"`);
  const start = src.lastIndexOf(`<${tag}`, at);
  assert.notEqual(start, -1, `id="${id}" 不在 <${tag}> 上`);
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') depth -= 1;
    else if (src[i] === '>' && depth === 0) return src.slice(start, i + 1);
  }
  assert.fail(`<${tag} id="${id}"> 的开始标签没有收尾`);
}

/** 取样式表里某个选择器的规则正文（第一处；规则里没有嵌套的花括号）。 */
function cssRule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `样式表里找不到规则：${selector}`);
  const open = css.indexOf('{', start);
  return css.slice(open + 1, css.indexOf('}', open));
}

test('登录页：首次使用那一段默认收起，入口是一行文字「首次使用此平台？」', () => {
  assert.ok(src.includes('const [onboardingOpen, setOnboardingOpen] = useState(false);'), '默认收起');
  const button = openTag('button', 'lp-onboarding-toggle');
  assert.ok(button.includes('type="button"'), '是按钮，不是跳转链接');
  assert.ok(button.includes('className="lp-onboarding-toggle"'), '用的是文字入口的类');
  assert.ok(!button.includes('lp-foot-pill'), '不是胶囊');
  assert.ok(button.includes('aria-expanded={onboardingOpen}'), '带展开状态');
  assert.ok(button.includes('aria-controls="lp-register-options"'), '指向两张卡所在的容器');
  assert.ok(button.includes('onClick={() => setOnboardingOpen((v) => !v)}'), '再点一下收起');
  assert.ok(src.includes('首次使用此平台？'), '入口文字');
});

test('登录页：两张卡在入口下方，收起时整块隐藏，链接目标不变', () => {
  const options = openTag('div', 'lp-register-options');
  assert.ok(options.includes('className="lp-register-options"'), '容器类名不变');
  assert.ok(options.includes('hidden={!onboardingOpen}'), '收起时整块 hidden');
  assert.ok(
    src.indexOf('id="lp-onboarding-toggle"') < src.indexOf('id="lp-register-options"'),
    '入口在两张卡上方',
  );
  assert.ok(src.includes('<Link href="/register" className="lp-register-option">'), '正式注册');
  assert.ok(src.includes('<Link href="/register-temporary" className="lp-register-option">'), '临时注册');
});

test('登录页：旧的小标题与副题不再出现', () => {
  for (const old of ['首次使用平台？', '选择适合的注册方式', 'lp-onboarding-head']) {
    assert.ok(!src.includes(old), `页面上还有旧的内容：${old}`);
    assert.ok(!css.includes(old), `样式表里还有旧的规则：${old}`);
  }
});

test('登录页：文字入口没有底色和边框，悬停有下划线，键盘焦点有焦点环；hidden 压得过 display: grid', () => {
  const base = cssRule('.lp-onboarding-toggle');
  for (const decl of ['background: none', 'border: 0', 'text-decoration: none', 'cursor: pointer']) {
    assert.ok(base.includes(decl), `.lp-onboarding-toggle 缺 ${decl}`);
  }
  assert.ok(cssRule('.lp-onboarding-toggle:hover').includes('text-decoration: underline'), '悬停下划线');
  assert.ok(cssRule('.lp-onboarding-toggle:focus-visible').includes('outline'), '焦点环');
  assert.match(cssRule('.lp-register-options[hidden]'), /display:\s*none/, 'hidden 要压得过 display: grid');
});
```

- [ ] **Step 2: 跑用例，确认是失败**

Run（工作区根）: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter supplier-portal-next exec tsx --test src/lib/__tests__/login-onboarding-collapsed.test.ts`
Expected: 四条用例全部 FAIL（「页面上找不到 id="lp-onboarding-toggle"」「样式表里找不到规则」一类的断言失败），不是编译错误。

- [ ] **Step 3: 改 `page.tsx`**

`caOpen` 状态下一行加 `const [onboardingOpen, setOnboardingOpen] = useState(false);`。

底部 `<section className="lp-onboarding">` 里：`aria-labelledby` 改指 `lp-onboarding-toggle`；`<div className="lp-onboarding-head">`（h2 + span）整个换成

```tsx
<button
  id="lp-onboarding-toggle"
  type="button"
  className="lp-onboarding-toggle"
  aria-expanded={onboardingOpen}
  aria-controls="lp-register-options"
  onClick={() => setOnboardingOpen((v) => !v)}
>
  首次使用此平台？
</button>
```

外面留一行注释说明这是 2026-12-18 用户裁定的默认收起入口（不做胶囊、不与上面的面板互斥、每次打开都是收起态）。两张卡的容器改成 `<div id="lp-register-options" className="lp-register-options" hidden={!onboardingOpen}>`，两个 `<Link>` 原样不动。

- [ ] **Step 4: 改 `globals.css`**

约 2905–2907 行的三条 `.lp-onboarding-head …` 规则删掉，在原处（`.lp-onboarding` 那行下面）换成下面这一段；约 4378–4380 行的另一份 `.lp-onboarding-head …` 一并删掉、不补。两处的注释「首次使用：同层级双入口，不与登录主按钮竞争」保留。

```css
/* 入口是一行文字，默认收起（2026-12-18 用户裁定）：点一下才出现下面两张卡，再点一下收起。
   点击区上下各撑开一些（整高 44px，方便触屏），用负外边距抵掉，版面占位与原先的小标题一行相同。 */
.lp-onboarding-toggle {
  display: flex; width: fit-content; align-items: center; justify-content: center;
  margin: -14px auto -12px; padding: 14px 12px 12px; border: 0; background: none;
  font: inherit; font-size: 13px; font-weight: 700; line-height: 18px;
  color: var(--brand); text-decoration: none; cursor: pointer;
}
.lp-onboarding-toggle:hover { text-decoration: underline; text-underline-offset: 3px; }
.lp-onboarding-toggle:focus-visible { outline: 2px solid oklch(0.5 0.16 258 / 0.55); outline-offset: 1px; border-radius: 8px; }
.lp-onboarding-toggle + .lp-register-options { margin-top: 12px; }
/* hidden 要显式压过上面的 display: grid——样式表里的规则优先于浏览器默认的 [hidden] */
.lp-register-options[hidden] { display: none; }
```

- [ ] **Step 5: 跑用例，确认通过**

Run: 同 Step 2。
Expected: `pass 4`、`fail 0`。

- [ ] **Step 6: 提交**

```bash
cd /home/asus/桌面/ERP && git branch --show-current   # 须是 main
cd /home/asus/桌面/ERP && git add water-erp/apps/supplier-portal-next/src/lib/__tests__/login-onboarding-collapsed.test.ts
cd /home/asus/桌面/ERP && git diff --cached --name-only   # 只有这一个文件
cd /home/asus/桌面/ERP && git commit -m "feat(supplier): 登录页「首次使用此平台？」默认收起，点一下才出现两张注册卡（2026-12-18 用户裁定）" -- water-erp/apps/supplier-portal-next/src/lib/__tests__/login-onboarding-collapsed.test.ts water-erp/apps/supplier-portal-next/src/app/login/page.tsx water-erp/apps/supplier-portal-next/src/app/globals.css
cd /home/asus/桌面/ERP && git show --stat HEAD   # 恰好三个文件
```

---

### Task 2: 浏览器实测与闸

**Files:**
- 无新增入库文件（走查脚本与截图放 `/tmp` 下自己的目录，验完删掉）。实测后发现间距要调的，改 `globals.css` 那一段并补一个提交。

**Interfaces:**
- Consumes: Task 1 的 `lp-onboarding-toggle`、`lp-register-options`、`onboardingOpen`。

- [ ] **Step 1: 写走查脚本并跑**

无头 Chrome（playwright，`channel: 'chrome'`，`--no-proxy-server`，地址用 `http://localhost:3004/login`），拦掉所有非 GET 的 `/api` 请求与 socket.io。桌面视口 1440×900，等到入口按钮上出现 `__reactFiber` 键（已水合）再量。逐条断言：

- **收起态**：`getComputedStyle(#lp-register-options).display === 'none'`；入口 `aria-expanded === 'false'`、文字 `trim()` 等于「首次使用此平台？」；入口 `getBoundingClientRect().height >= 44`（Review Focus 4）；计算样式 `backgroundImage === 'none'`、背景色透明、`borderTopWidth === '0px'`、`textDecorationLine === 'none'`、`cursor === 'pointer'`；入口文字块顶边到分隔线的距离约 14px、文字块底边到卡片底边约 30px（与原来的小标题同一位置）。
- **鼠标**：点入口 → `aria-expanded === 'true'`、容器 `display === 'grid'`、两条链接的 `href` 是 `/register`、`/register-temporary`，文字含「正式注册」「临时注册」；再点 → 回到收起态。`page.hover(入口)` 后 `textDecorationLine` 含 `underline`。
- **键盘**（Review Focus 1、2）：Tab 到入口时 `matches(':focus-visible')` 为真且 `outlineStyle` 不是 `none`；回车 → 展开；Tab → 焦点落在第一条卡；再 Tab → 第二条卡；Shift+Tab 两次回到入口；空格 → 收起；再 Tab → 焦点不在任何 `.lp-register-option` 上。
- **对比度**（Review Focus 3）：截图中入口文字左右两侧的底色取样，与文字的解析色算 WCAG 对比度，不低于 4.5。
- **窄屏**（Review Focus 5）：视口 390×844，入口文字用 `Range.getClientRects()` 量只有一行，入口的外接矩形在卡片外接矩形内。
- 两个视口各截收起、展开两张图，肉眼核对居中、间距、没有多出来的框。

Expected: 全部断言通过，截图里收起态卡片底部只有一行居中的蓝字。

- [ ] **Step 2: 跑闸**

Run（工作区根 `cd /home/asus/桌面/ERP/water-erp`）:

```bash
pnpm --filter supplier-portal-next test
pnpm --filter supplier-portal-next exec tsc --noEmit
pnpm --filter supplier-portal-next exec eslint src/app/login/page.tsx src/lib/__tests__/login-onboarding-collapsed.test.ts
bash scripts/check-cgzxui-redcards.sh --ci
bash scripts/copy-lint.sh --ci
node scripts/check-hand-class-color.mjs --ci
```

Expected: 门户用例全过（`fail 0`）；tsc、eslint 无输出；三道闸都通过、基线不变。

- [ ] **Step 3: 整体验证**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm verify`
Expected: 每一步都是通过。有红先看是不是这次改动引起的（文件路径在不在 Task 1 的三个文件里），不是就如实报告是哪一步、谁的改动。

- [ ] **Step 4: 收尾**

删掉 `/tmp` 下自己的走查目录；`git status --short` 里不留下这次的文件；向用户报告提交号、未推送的提交数、实测结论。
