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

---

## 执行记录（2026-12-18）

**提交**：`f1efbc629`（页面、样式、用例）、`4af3877f0`（文字颜色改深蓝、对比度用例、设计稿补记）。

**与计划的偏差**

1. **文字颜色不用 `var(--brand)`，改成 `oklch(0.37 0.12 258)`；按下 `oklch(0.3 0.1 258)`。** 浏览器实测发现登录卡下半部是半透明的，背景照片会透出来。量文字正后方的底色：三张登录背景 × 四种视口（1440×900、1920×1080、1366×768、390×844）共 12 种，品牌蓝最低 3.09:1、9 种不到 4.5:1；`--brand-deep` 最低 4.40:1、1 种不到；深蓝最低 5.38:1。设计稿已同步。
2. **对比度的量法**：计划写的是「文字左右两侧取样」，实际改成「文字正后方每个 x 列（字形框上下 2px）取最坏」。左右各 40px 的环带量到的是离字 37px、卡片更透明的地方，不是字压着的底色。
3. **用例按行为判，不逐字钉写法**：入口的类名从它的标签里取，取值认同义写法（`none`/`transparent`、`0`/`none`）；拆成五条，后加一条按颜色算对比度的（回到品牌蓝就红，红 3.10:1 → 绿 5.37:1）。
4. **样式多一条 `:active`**（按下文字加深）——文字级元素也要有按下反馈。
5. 在主检出的 `main` 上直接做，没有另开 worktree（项目约定；浏览器实测要靠主检出上在跑的 :3004）。

**验证**

- 新用例先红后绿；16 个变异体全部被拦（默认展开、去 `aria-expanded`、去 `hidden`、去 `[hidden]` 规则、加胶囊类、加底色、加边框、悬停无下划线、平时有下划线、指针非手型、去焦点环、点了不翻转、改链接、旧副题与旧规则回来、颜色改回品牌蓝）。
- 门户全量用例 826 条通过；`pnpm verify` 全绿。
- 无头浏览器走查 32 条断言全过（收起、鼠标、键盘、对比度、窄屏、与「查询审核进度」面板并存），三张背景各截了收起与展开的图。

**走查里踩到的坑**

- 登录页每次「新进入」随机抽背景并 307 重投。走查要钉住某一张，种 `supplier_bg` 的同时要带瞬态标记 `supplier_bg_pending=1`，否则被重抽盖掉（第一遍矩阵因此作废）。
- 改 `globals.css` 后开发服务有一回没有重编（Turbopack 的老毛病）：同 inode 原地改写一次即恢复；判别只认页面里量到的计算样式。
- 变异自查脚本第一轮作废：两个变异体之间没还原文件，后面的叠在前面的改动上跑；`cursor: pointer;` 在样式表里不唯一，替换要带足够长的锚点。

**范围外的发现（没有改，已报告）**

390 宽的手机上整张登录卡比屏幕宽：`.lp-card` 写死 `width: 460px`、没有 `max-width`，卡片 x 18–478，右侧约 88px 被裁掉，`body` 又是 `overflow-x: hidden`——标题右端、密码眼睛按钮、「忘记密码？」、临时注册卡的右半都够不着。与这次改动无关。

---

## 终审记录（2026-12-18）

全新上下文的评审子代理（fable）看完 `bcb7540fd..4af3877f0`：可合入，无 Critical / Important，四条 Minor（都在用例上），另列八条不下结论的观察。四条 Minor 逐条核实属实，连同焦点环压线一起修掉，提交 `a9245d364`。

**修了什么**

1. **焦点环压到分隔线和两张卡**。原先 `outline-offset: 1px`，环画在 44px 的点击区外面：收起时贴着分隔线，展开时压到两张卡的上沿 3px。改成 `-6px`（环宽 2px），整条画在点击区里面——离分隔线和两张卡各 4px，离文字 6–8px（收起、展开两态各量过）。`-4px` 时只剩 2px，看上去还像贴着，三档截图比较后取 `-6px`。
2. **焦点环的断言放过 `outline: none` / `0`**。改成取值判断；另加一条「|outline-offset| 要大于环宽」——环的内沿离点击区边 |offset|，再往外画环宽那么宽，取 `-1px` 配 2px 宽会露出一半。
3. **点击区 44px 没有常驻用例**。新增一条（上下内边距 + 行高，另有 `min-height` 时取大者）。
4. **对比度基准 0.483 偏松**。那是默认收起时的下限；查询面板打开、两张卡展开后卡片变高，文字落到更暗处（实测 0.467，1280×720）。基准降到 0.43。
5. **`cssRule` 只读第一处同名规则、`aria-labelledby` 没校验**。这本样式表里登录页的规则前后有两份，改成取全部、按叠起来的最终值判；加 `aria-labelledby` 指向入口的断言。「不画底色和边框」也从带前瞻的正则改成取值判断——那种写法回溯之后会把 `border: 1px solid` 放过去。

**流程上的一处偏差**：这四条按效果评级都是 Minor（今天没有用户看得见的问题，是用例的缺口），按执行技能应当只记账、不进修复轮。这里直接修了：这条用例是这次改动唯一的回归防线，评审者点名第 1、2 条值得做，改动只有一个样式值和一份用例，单独成一个提交，不想要回退它即可。

**验证**

- 新断言先红后绿（焦点环那条在旧样式上红：`焦点环画到了点击区外面：outline-offset: 1px`）；门户全量用例 827 条通过；`pnpm verify` 全绿（15:53:25–15:54:46，期间 HEAD 未变）；门户 lint 只剩改动前就有的那条警告（`page.tsx` 里没用到的 `nowMs`）。
- 变异自查改在临时副本上做（不动工作区的真文件，每个变异体一套新目录）：32 项全部符合预期，26 个拦住、6 个按设计放过。同一批 30 个变异体，库里那版旧用例拦住 9 个，新版拦住 26 个。其间抓到用例一处漏洞——`outline` 的宽度关键字不在简写第一位时没被认出（`outline: solid thick …` 按默认 3px 算），已修。
- 浏览器：原先那套 32 条走查重跑全过、控制台 0 报错；焦点环另写一段量了收起、展开两态（上、下、左、右各离点击区边 4px）。

**又踩到的坑**

- Turbopack 不重编样式时，「原地改写」要真的改内容：追加一行注释、等几秒、再原地写回。追加后立刻截回同一个字节，监听看不到变化。判别仍然只认开发服务实际下发的样式（`curl` 页面引用的那个 css）。
- 环的外沿离盒边是 `|outline-offset| − 环宽`，不是 `|outline-offset|`——第一版走查公式写反，量出来的数偏了 2px。

---

## 复核记录（2026-12-18，评审子代理又发来一遍结果之后）

评审子代理空闲时把同一份结果又发了一遍。逐条对下来只有一处和我记的数对不上：它的副本量到面板打开时文字背后最暗的底色是 0.439，我记的是默认 0.483、查询面板打开 0.467。回头重量，换了更干净的量法，有三处更正。

**量法**：把入口文字临时设成透明，截文字所在的那一块；每一列只在「有笔画的行上下各放宽 2px」里取最暗的像素。原先量的是字形框上下 2px 的整条环带，数偏高。字被屏幕下沿裁到时先把登录页根节点滚到字完整露出来再量——只露顶上几像素时，有笔画的行只有那几行，量到的位置偏高、偏亮（补量 1366×657 时先出过一组 5.70 的错数，滚到位后是 2.85）。视口补了常见笔记本扣掉浏览器界面后的实际尺寸（1366×657、1440×789、1536×730、1600×789、1920×969、1280×600）。

**更正**

1. **之前报的对比度偏高。** 默认收起态最暗处 4.92:1（不是 5.38:1），底色 0.438（不是 0.483）；「查询审核进度」面板打开后最暗 4.68:1，底色 0.413（不是 0.467）。用例的基准 0.43 比真实量到的 0.413 还高，守不住——降到 0.41；用例注释、样式表注释、设计稿里的数一并改掉。卡片放得下屏幕的 126 种组合（三张背景 × 十一种视口 × 六种面板状态）全部 ≥ 4.68:1。
2. **矮屏幕上「页面滚不动」是错的。** 登录页根节点 `main.lp` 是 `height: 100vh; overflow-y: auto`（样式表里 `main.lp, main.reg, main.rv` 那一条，盖过了前面的 `overflow: hidden`），内容比屏幕高时在它里面滚；文档高度恒等于视口，只看文档高度会误判。1366×657 展开后往下滚 44px，两张卡完整露出来。
3. **390 宽那一条重新核过，仍然成立**，但拦着的是根节点：`main.lp` 的 `overflow-x` 算出来是 `hidden`，手指拖不动；卡片 x 18–478，密码眼睛按钮（412–440）、「忘记密码？」胶囊的右端（到 435）都在屏幕外；卡片里 `.lp-head` 的品牌字也横向溢出 34px。

**已知限制（没有改，已报用户）**

面板打开、卡片比屏幕高时，这一行字贴到卡片最透的那一角、压在照片最暗的地方，对比度掉到 4.5:1 以下：

| 状态（字完整可见） | 1 号背景 | 2 号背景 | 3 号背景 |
|---|---|---|---|
| 1366×657，开着「查询审核进度」 | 5.16 | **3.54** | **2.85** |
| 1280×720，开着「CA 证书登录」并展开两张卡 | **3.68** | **4.11** | **2.54** |

任何蓝色都到不了 4.5:1（最暗处底色 0.202，纯黑才 5.04:1）。把卡片底部渐变最后一档的不透明度从 0.24 提到 0.55 的话，第一行变 6.25 / 5.06 / 4.75，第二行变 5.54 / 5.54 / 4.38——这是改登录卡的样子。2026-12-21 用户裁定：维持现状，卡片不动。

**验证**：用例 7/7；变异 8 项符合预期（新旧基准之间的颜色 `oklch(0.382 0.12 258)` 在 0.41 上 4.41:1 被拦、在 0.43 上 4.79:1 放过；另复跑 5 条旧的变异体都还拦得住）；门户全量与 `pnpm verify` 的结果记在提交说明里。

**又踩到的坑**

- 把所有非 GET 请求和所有 WebSocket 都拦掉，开发模式的页面完不成水合；只拦 `/api/` 下的写请求和发往本门户以外的请求（CA 面板会去探本机的 U 盾中间件）。
- Playwright 的点击会先把元素滚进视图（`main.lp` 的滚动位置因此变过），同一种状态在不同脚本里位置差十几像素；要量「没滚动时」的位置用键盘操作。
- 整块矩形里最暗的一颗像素不是「文字背后的底色」——可能落在没有笔画的行上；按笔画所在的行取才对。
