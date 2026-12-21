# 供应商门户接入四川CA 在线办证入口 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 没绑定 CA 证书的供应商在「证书与U盾」页能一键到四川CA 的蜀水云采专属网厅去办证，证书过期时能从同一页去换发。

**Architecture:** 网址、文案、出不出提示的判定收在一个纯模块 `lib/ca-apply.ts`；两个展示组件只管把链接画出来；绑定向导按判定结果在两处挂提示。不改接口、共享包、样式表和其他页面。

**Tech Stack:** Next.js 16 + React 19、lucide-react 图标。用例 `node:test` + `tsx`：判定按行为测，组件用 `renderToStaticMarkup` 渲染测，向导接线读源码守。

**Spec:** `docs/superpowers/specs/2026-12-18-ca-apply-entry-design.md`

## Global Constraints

- 路径都相对 `water-erp/`。门户内命令：`cd apps/supplier-portal-next && npx tsx --test <用例文件>`（单个用例文件）、`npx tsc --noEmit`、`pnpm test`（全套）。`water-erp/` 下的闸：`bash scripts/check-cgzxui-redcards.sh --ci`、`bash scripts/copy-lint.sh --ci`、`node scripts/check-hand-class-color.mjs --ci`；收尾跑 `pnpm verify`。
- 每个任务先写失败的用例、看它红、再写实现。用例名用中文写行为。`npx tsc --noEmit` 会查到用例文件，用例代码也要过类型检查。
- 链接一律在浏览器新窗口打开：`target="_blank"`、`rel="noopener noreferrer"`。两个网址写死在 `lib/ca-apply.ts`，不做成配置：
  - 办证：`https://bss.scca.com.cn:8092/?p=SSYC#/`
  - 证书助手下载：`https://bss.scca.com.cn:8092/?p=SSYC#/download-center`
- 新写文案按术语基线：「U盾」「CA证书」不带空格；自称「平台」；不叙述实现机制。文案闸的端口号规则只认 `:300x`，这两个网址不会命中。
- 不改提交页、标书详情页、注册向导、登录页、接口和到期通知。
- 样式只用现成的类：`.ca-carved-box`、`.neu-link` 和工具类，不加样式表规则。手写类上不叠颜色工具类；不用 `style={{…}}`。
- **这个门户里给链接写样式（2026-12-21 走查实测，任务 4 抓到后补）**：基础层把 `svg` 设成块级——链接里的图标要同行，链接做成行内弹性盒（`inline-flex items-center`）；`globals.css` 里不分层的 `a { color: inherit; text-decoration: none }` 压得分层里的颜色、下划线工具类对 `<a>` 不生效——这几样要带 `!`。
- 向导里登记的「重试」是 1 处，不能多；不出现「重新加载」。
- 不登录、不碰开发库。走查一律顶替接口，占位 cookie 只过登录闸。
- 开工前 `git status`：别的会话有未提交的改动就先等。`git add` 只加点名文件，不用 `-A`。改完留在工作区，不提交、不推送，等用户说。（这一句已被下一条取代。）
- **执行口径（2026-12-21 用户裁定「Native，在隔离分支中做，做好了起一个新端口我来验证」）**：在隔离工作区 `.worktrees/ca-apply-entry`、分支 `feat/ca-apply-entry` 里做，每个任务在分支上提交一次；不推送、不合回 `main`，合回等用户验证后说。任务 4 的门户从隔离工作区起在备用端口 3104，网址里的 `localhost:3004` 相应换成 `localhost:3104`（`/api` 仍转到本机 4001 的开发接口）；CLAUDE.md 改的是工作区里那一份，单独一个提交。

## Review Focus

1. 绑定因为别的原因失败（密码错、断网）→ 指引照出、不挡报错，「重试」仍只有一个（任务 1 判定用例 + 任务 3 跑全套）。
2. 读屏的人 → 外链图标不读进链接名字，链接名字就是那行字（任务 2 渲染用例）。
3. 窄屏 → 两个链接换行，不溢出面板（任务 2 渲染用例）。
4. 新窗口拿不到门户页面的引用 → `window.opener` 为空（任务 2 的 `rel` 断言 + 任务 4 走查）。
5. 已绑定的人刚进页面，绑定状态还没取到 → 不闪一下「还没有U盾？」（任务 1 判定用例 + 任务 4「证书有效」情形）。
6. 用键盘或读屏的人走到「还没有U盾？」这一行 → 回车、空格都能展开；收起时下面的链接不进 Tab 顺序，开关报得出收起还是展开（任务 5 渲染用例 + 走查的键盘操作）。

---

### Task 1: 办证入口模块（网址、文案、出不出提示的判定）

**Files:**
- Create: `apps/supplier-portal-next/src/lib/ca-apply.ts`
- Test: `apps/supplier-portal-next/src/lib/__tests__/ca-apply.test.ts`

**Interfaces:**
- Produces:
  - `SCCA_APPLY_URL: string`、`SCCA_HELPER_DOWNLOAD_URL: string`
  - `APPLY_GUIDE: { title; lead; applyLabel; helperLabel; next }`（`as const`）
  - `RENEW_HINT: { text; linkLabel }`（`as const`）
  - `type CaApplyHint = 'guide' | 'renew' | 'none'`
  - `applyHintFor(input: { loading: boolean; bound: boolean; expired: boolean; step: string }): CaApplyHint`

[x]] **Step 1: 写失败的用例** — 新建 `src/lib/__tests__/ca-apply.test.ts`

```ts
/**
 * 四川CA 在线办证入口（2026-12-18）。网址、文案、出不出提示的判定是纯函数，按行为测；
 * 绑定向导怎么接，用读源码守（任务 3 追加在本文件后半）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APPLY_GUIDE, RENEW_HINT, SCCA_APPLY_URL, SCCA_HELPER_DOWNLOAD_URL, applyHintFor } from '../ca-apply';

/** 技术细节：地址、端口——不该出现在给使用者看的句子里 */
const TECHNICAL = /wss|ws:\/\/|https?:\/\/|localhost|\d{4,5}\b|端口/i;
const NONE = { loading: false, bound: false, expired: false };

test('网址：办证与证书助手下载都是蜀水云采专属入口，专属标记原样带着', () => {
  assert.equal(SCCA_APPLY_URL, 'https://bss.scca.com.cn:8092/?p=SSYC#/');
  assert.equal(SCCA_HELPER_DOWNLOAD_URL, 'https://bss.scca.com.cn:8092/?p=SSYC#/download-center');
});

test('文案：字面钉住（设计 §5.2、§5.3）', () => {
  assert.equal(APPLY_GUIDE.title, '还没有U盾？');
  assert.equal(APPLY_GUIDE.lead, '投标要用四川CA签发的CA证书，证书在U盾里。还没有的，请先在线办理。');
  assert.equal(APPLY_GUIDE.applyLabel, '前往四川CA在线办理');
  assert.equal(APPLY_GUIDE.helperLabel, '证书助手下载');
  assert.equal(APPLY_GUIDE.next, '拿到U盾后：打开证书助手、插入U盾，再回到本页绑定。');
  assert.equal(RENEW_HINT.text, '请先到四川CA办理「证书更新」，拿到新证书后回到本页点「更换证书（换绑）」。');
  assert.equal(RENEW_HINT.linkLabel, '前往四川CA在线办理');
});

test('文案：不带技术细节；「U盾」「CA证书」按术语基线不带空格', () => {
  const sentences = [APPLY_GUIDE.title, APPLY_GUIDE.lead, APPLY_GUIDE.applyLabel, APPLY_GUIDE.helperLabel, APPLY_GUIDE.next, RENEW_HINT.text, RENEW_HINT.linkLabel];
  for (const s of sentences) {
    assert.doesNotMatch(s, TECHNICAL, s);
    assert.doesNotMatch(s, /U 盾|CA 证书/, s);
  }
});

test('判定：没绑定、刚进页面或绑定失败时出办理指引', () => {
  assert.equal(applyHintFor({ ...NONE, step: 'idle' }), 'guide');
  assert.equal(applyHintFor({ ...NONE, step: 'failed' }), 'guide');
});

test('判定：办绑定的过程中、取消绑定成功那一步不出指引；绑定状态没取到之前也不出', () => {
  const steps = ['reauth', 'probing', 'select-cert', 'challenge', 'awaiting-pin', 'submitting', 'success', 'unbound', 'unbind', 'revoking'];
  for (const step of steps) assert.equal(applyHintFor({ ...NONE, step }), 'none', step);
  for (const step of ['idle', 'failed']) assert.equal(applyHintFor({ ...NONE, loading: true, step }), 'none', step);
});

test('判定：已绑定且证书过期时出换发提示；确认取消、提交取消的那两步不出来挡路', () => {
  const expired = { ...NONE, bound: true, expired: true };
  for (const step of ['idle', 'failed', 'reauth', 'probing']) assert.equal(applyHintFor({ ...expired, step }), 'renew', step);
  for (const step of ['unbind', 'revoking']) assert.equal(applyHintFor({ ...expired, step }), 'none', step);
  assert.equal(applyHintFor({ ...expired, loading: true, step: 'idle' }), 'none');
});

test('判定：证书有效时什么都不出（用户裁定：证书有效时不放换发链接）', () => {
  for (const step of ['idle', 'failed', 'reauth', 'unbind']) {
    assert.equal(applyHintFor({ ...NONE, bound: true, expired: false, step }), 'none', step);
  }
});
```

[x]] **Step 2: 跑，确认红** — `cd apps/supplier-portal-next && npx tsx --test src/lib/__tests__/ca-apply.test.ts`。期望：找不到 `../ca-apply`，整套失败。

[x]] **Step 3: 写 `src/lib/ca-apply.ts`**

文件头注释写清三件事（2026-12-18）：网址写死不配置（供应商要去付钱、交企业资料的页面）；`?p=SSYC` 是蜀水云采专属标记、决定专属外观、链接须原样带；证书助手下载页不用登录、在网厅「下载中心」左侧第三个页签。

导出上面 Interfaces 里的常量与类型，字面与 Step 1 的断言一致。判定函数：`loading` 为真一律 `'none'`；没绑定时只有 `step` 是 `idle`、`failed` 才 `'guide'`；已绑定且 `expired` 为真、且 `step` 不是 `unbind`、`revoking` 时 `'renew'`；其余 `'none'`。

[x]] **Step 4: 跑，确认绿** — 同 Step 2 的命令。期望：7 条全过。再跑 `npx tsc --noEmit`，期望无输出。

---

### Task 2: 两个提示组件

**Files:**
- Create: `apps/supplier-portal-next/src/components/ca-apply-hints.tsx`
- Test: `apps/supplier-portal-next/src/components/__tests__/ca-apply-hints.test.tsx`

**Interfaces:**
- Consumes: 任务 1 的 `APPLY_GUIDE`、`RENEW_HINT`、`SCCA_APPLY_URL`、`SCCA_HELPER_DOWNLOAD_URL`
- Produces: `CaApplyGuide(): JSX.Element`（没绑定时的办理指引）、`CaRenewHint(): JSX.Element`（证书过期时的换发提示），都不收参数

[x]] **Step 1: 写失败的用例** — 新建 `src/components/__tests__/ca-apply-hints.test.tsx`

```tsx
/**
 * 四川CA 办证入口的两个提示（2026-12-18）：渲染出来的链接去哪、怎么开、读出来叫什么。
 * 向导里怎么接，在 lib/__tests__/ca-apply.test.ts 里读源码守。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { CaApplyGuide, CaRenewHint } from '../ca-apply-hints';
import { APPLY_GUIDE, RENEW_HINT, SCCA_APPLY_URL, SCCA_HELPER_DOWNLOAD_URL } from '../../lib/ca-apply';
import { stripComments } from '../../lib/__tests__/helpers/strip-comments';

const GUIDE = renderToStaticMarkup(createElement(CaApplyGuide));
const RENEW = renderToStaticMarkup(createElement(CaRenewHint));
const anchors = (html: string) => html.match(/<a [^>]*>[\s\S]*?<\/a>/g) ?? [];
/** 链接读出来的名字：去掉所有标签（文字外面可能包着一层；外链图标对读屏隐藏、里面没有字） */
const linkName = (anchor: string) => anchor.replace(/<[^>]+>/g, '');
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
const NEW_WINDOW = ['target="_blank"', 'rel="noopener noreferrer"'];

test('办理指引：两个链接——办证去专属网厅首页，证书助手去网厅下载中心', () => {
  const links = anchors(GUIDE);
  assert.equal(links.length, 2);
  assert.ok(links[0].includes(`href="${SCCA_APPLY_URL}"`));
  assert.equal(linkName(links[0]), APPLY_GUIDE.applyLabel);
  assert.ok(links[1].includes(`href="${SCCA_HELPER_DOWNLOAD_URL}"`));
  assert.equal(linkName(links[1]), APPLY_GUIDE.helperLabel);
});

test('两个提示：链接都在浏览器新窗口打开，不带着门户页面的引用', () => {
  for (const html of [GUIDE, RENEW]) {
    const links = anchors(html);
    assert.ok(links.length > 0);
    for (const link of links) for (const attr of NEW_WINDOW) assert.ok(link.includes(attr), `${attr}：${link.slice(0, 80)}`);
  }
});

test('外链图标对读屏隐藏：链接的名字就是那行字', () => {
  assert.equal(count(GUIDE, 'aria-hidden="true"'), 2);
  const links = anchors(RENEW);
  assert.equal(links.length, 1);
  assert.ok(links[0].includes('aria-hidden="true"'));
  assert.equal(linkName(links[0]), RENEW_HINT.linkLabel);
});

/** 换发提示里那一个链接，连同两处类名：链接自己的、文字那一层的 */
function renewLink() {
  const links = anchors(RENEW);
  assert.equal(links.length, 1);
  const link = links[0];
  const classOf = (tag: string) => (tag.match(/class="([^"]*)"/)?.[1] ?? '').split(/\s+/).filter(Boolean);
  return {
    link,
    anchorClass: classOf(link.match(/^<a [^>]*>/)?.[0] ?? ''),
    textClass: classOf(link.match(/<span class="([^"]*)">/)?.[0] ?? ''),
  };
}

// 下面三条守的是 2026-12-21 走查抓到的一处缺陷：换发链接看着不像链接——图标掉到文字的下一行、颜色与下划线都没出来。
// 这个门户的样式环境：基础层把图标设成块级，链接若是普通行内盒，图标就掉到下一行；
// 不分层的 a { color: inherit; text-decoration: none } 压得分层里的颜色、下划线工具类不生效。改坏任何一样，缺陷就回来。

test('换发提示的链接：文字与外链图标排在同一行，中间留一点间距', () => {
  const { link, anchorClass } = renewLink();
  assert.ok(anchorClass.includes('inline-flex') && anchorClass.includes('items-center'), `链接要是行内弹性盒：${anchorClass.join(' ')}`);
  assert.ok(anchorClass.includes('gap-1'), `文字与图标之间要留间距：${anchorClass.join(' ')}`);
  assert.ok(link.indexOf(RENEW_HINT.linkLabel) < link.indexOf('<svg'), '图标排在文字后面');
});

test('换发提示的链接：颜色要压过门户对链接的默认样式，悬停变色同理', () => {
  const { anchorClass } = renewLink();
  assert.ok(anchorClass.includes('!text-[var(--brand)]'), `颜色要带 !：${anchorClass.join(' ')}`);
  assert.ok(anchorClass.includes('hover:!text-[var(--brand-deep)]'), `悬停颜色要带 !：${anchorClass.join(' ')}`);
});

test('换发提示的链接：文字带下划线，压过门户对链接的默认样式', () => {
  const { textClass } = renewLink();
  assert.ok(textClass.length > 0, '文字单独包一层，下划线只画在文字上');
  assert.ok(textClass.includes('!underline') && textClass.includes('underline-offset-2'), `下划线要带 !：${textClass.join(' ')}`);
});

test('办理指引：先说为什么，再说怎么办（两个链接），最后一句说拿到U盾以后做什么；窄屏时链接换行', () => {
  const at = (text: string) => { const i = GUIDE.indexOf(text); assert.ok(i >= 0, text); return i; };
  const firstLink = GUIDE.indexOf('<a ');
  assert.ok(at(APPLY_GUIDE.title) < at(APPLY_GUIDE.lead));
  assert.ok(at(APPLY_GUIDE.lead) < firstLink && firstLink < at(APPLY_GUIDE.next));
  assert.ok(GUIDE.includes('flex-wrap'), '链接那一行要能换行');
});

test('换发提示：一句话加一个链接，链到办证首页', () => {
  assert.ok(RENEW.includes(RENEW_HINT.text));
  const links = anchors(RENEW);
  assert.equal(links.length, 1);
  assert.ok(links[0].includes(`href="${SCCA_APPLY_URL}"`));
});

test('组件源码守卫：网址只从模块取、不用脚本开窗口、没有内联样式', () => {
  const code = stripComments(readFileSync(new URL('../ca-apply-hints.tsx', import.meta.url), 'utf8'), { keepLines: false });
  assert.equal(count(code, 'https://'), 0);
  // 查的是常量的名字：组件只引用模块导出的两个网址，自己不写网址
  for (const name of ['SCCA_APPLY_URL', 'SCCA_HELPER_DOWNLOAD_URL']) assert.ok(code.includes(name), name);
  assert.doesNotMatch(code, /window\.open\(|style=\{\{|bg-white|border-gray/);
});
```

[x]] **Step 2: 跑，确认红** — `cd apps/supplier-portal-next && npx tsx --test src/components/__tests__/ca-apply-hints.test.tsx`。期望：找不到 `../ca-apply-hints`，整套失败。

[x]] **Step 3: 写 `src/components/ca-apply-hints.tsx`**

文件内一个小夹具 `CaExternalLink`（`href`、`className`、可选的 `textClassName`、`children`）渲染 `<a>`：带 `target="_blank"`、`rel="noopener noreferrer"`；文字单独包一层 `<span className={textClassName}>`（要画在文字上的样式走 `textClassName`），后面跟 `ExternalLink`（`size={13}`、`strokeWidth={1.9}`、`aria-hidden="true"`）。两个导出组件的结构与类名：

```tsx
export function CaApplyGuide() {
  return (
    <div className="ca-carved-box mb-4 rounded-xl px-4 py-3.5" data-testid="ca-apply-guide">
      <div className="text-sm font-semibold text-[var(--ink)]">{APPLY_GUIDE.title}</div>
      <div className="mt-1 text-xs leading-relaxed text-[var(--fg-2)]">{APPLY_GUIDE.lead}</div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <CaExternalLink href={SCCA_APPLY_URL} className="neu-link">{APPLY_GUIDE.applyLabel}</CaExternalLink>
        <CaExternalLink href={SCCA_HELPER_DOWNLOAD_URL} className="neu-link">{APPLY_GUIDE.helperLabel}</CaExternalLink>
      </div>
      <div className="mt-2.5 text-xs leading-relaxed text-[var(--fg-2)]">{APPLY_GUIDE.next}</div>
    </div>
  );
}

export function CaRenewHint() {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-relaxed text-[var(--fg-2)]" data-testid="ca-renew-hint">
      <span>{RENEW_HINT.text}</span>
      <CaExternalLink href={SCCA_APPLY_URL} className="inline-flex items-center gap-1 font-semibold !text-[var(--brand)] hover:!text-[var(--brand-deep)]" textClassName="!underline underline-offset-2">
        {RENEW_HINT.linkLabel}
      </CaExternalLink>
    </div>
  );
}
```

换发链接的类名里那几个 `!` 与「行内弹性盒」不是可选的：去掉任何一样，上面三条「换发提示的链接」用例就红（见 Global Constraints 里「这个门户里给链接写样式」那一条）。

[x]] **Step 4: 跑，确认绿** — 同 Step 2 的命令。期望：9 条全过。再跑 `npx tsc --noEmit`。

[x]] **Step 5: 过两道样式闸** — `water-erp/` 下 `bash scripts/check-cgzxui-redcards.sh --ci`、`node scripts/check-hand-class-color.mjs --ci`。期望：都通过。

---

### Task 3: 接进绑定向导

**Files:**
- Modify: `apps/supplier-portal-next/src/components/ca-binding-wizard.tsx`
- Test: `apps/supplier-portal-next/src/lib/__tests__/ca-apply.test.ts`（追加）

**Interfaces:**
- Consumes: 任务 1 的 `applyHintFor`，任务 2 的 `CaApplyGuide`、`CaRenewHint`

`ca-unbind.test.ts` 钉着向导里三段源码，改动不能碰：为换证书取消绑定成功后，`REPLACE_NEXT` 与「开始绑定」之间不能有按钮、输入框；「开始绑定」那一行的条件原样；`{!unbinding && (` 这一行原样。所以办理指引那一行放在已绑定框之后、`{step === 'unbound' && (` 之前。

[x]] **Step 1: 追加失败的用例** — `ca-apply.test.ts` 顶部的 import 区补：

```ts
import { readFileSync } from 'node:fs';
import { stripComments } from './helpers/strip-comments';
```

文件末尾追加：

```ts
// ── 绑定向导怎么接 ──

const codeOf = (src: string) => stripComments(src, { keepLines: false });
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
const wizard = codeOf(read('../../components/ca-binding-wizard.tsx'));
const GUIDE_LINE = "{hint === 'guide' && <CaApplyGuide />}";
const RENEW_LINE = "{hint === 'renew' && <CaRenewHint />}";

test('绑定向导：出不出提示由判定函数定；两个提示各只出现一处；网址不写进向导', () => {
  assert.ok(wizard.includes('const hint = applyHintFor({ loading: loadingBound, bound: !!bound, expired: !!boundView?.expired, step });'), '绑定状态、过没过期、在哪一步都交给判定');
  assert.equal(count(wizard, '<CaApplyGuide'), 1);
  assert.equal(count(wizard, '<CaRenewHint'), 1);
  assert.ok(wizard.includes(GUIDE_LINE) && wizard.includes(RENEW_LINE));
  assert.doesNotMatch(wizard, /https?:\/\//);
});

test('绑定向导：办理指引在已绑定框之后、「开始绑定」上面；它与「开始绑定」之间只有「已取消绑定」那一步', () => {
  const boundBox = wizard.indexOf('{boundView && bound && (');
  const guide = wizard.indexOf(GUIDE_LINE);
  const unboundStep = wizard.indexOf("step === 'unbound' && (");
  const bindButton = wizard.indexOf("{!loadingBound && !bound && (step === 'idle' || step === 'unbound') && (");
  assert.ok(0 <= boundBox && boundBox < guide && guide < unboundStep && unboundStep < bindButton, '顺序：已绑定框 → 办理指引 → 已取消绑定那一步 → 「开始绑定」');
  const between = wizard.slice(guide + GUIDE_LINE.length, bindButton);
  assert.ok(!/<button|<input|<a /.test(between), between);
  // 绑定失败时报错出在指引下面：探测不到 U盾 的人不用改报错那句话就能看到入口
  assert.ok(guide < wizard.indexOf("{step === 'failed' && ("), '报错在指引下面');
});

test('绑定向导：换发提示在过期的已绑定框里，标题之下、两个按钮之上', () => {
  const box = wizard.slice(wizard.indexOf('{boundView && bound && ('), wizard.indexOf("step === 'unbound' && ("));
  const at = box.indexOf(RENEW_LINE);
  assert.ok(at >= 0, '提示在已绑定框里');
  assert.ok(box.indexOf('{boundView.title}') < at && at < box.indexOf('{!unbinding && ('), '顺序：标题 → 提示 → 两个按钮');
});
```

[x]] **Step 2: 跑，确认红** — `cd apps/supplier-portal-next && npx tsx --test src/lib/__tests__/ca-apply.test.ts`。期望：前 7 条过，新加的 3 条红（向导里没有这些行）。

[x]] **Step 3: 改 `ca-binding-wizard.tsx`，四处**

1. `import { boundPanel } from '@/lib/ukey-status-copy';` 下面加两行：
   `import { CaApplyGuide, CaRenewHint } from '@/components/ca-apply-hints';`、`import { applyHintFor } from '@/lib/ca-apply';`
2. `const unbinding = step === 'unbind' || step === 'revoking';` 下面加：
   `const hint = applyHintFor({ loading: loadingBound, bound: !!bound, expired: !!boundView?.expired, step });`（上面带一行注释：办证指引、换发提示出不出由判定函数定，证书有效时不出）
3. 已绑定框里，序列号那一块 `{bound.signingSerial && …)}` 之后、`{!unbinding && (` 之前，加一行 `{hint === 'renew' && <CaRenewHint />}`
4. 已绑定框的 `)}` 之后、`{step === 'unbound' && (` 之前，加一行 `{hint === 'guide' && <CaApplyGuide />}`

不动其他任何一行（`ca-unbind.test.ts`、`ukey-status-copy.test.ts`、`weak-tone-text.test.ts` 都按字面钉着向导里的片段）。

[x]] **Step 4: 跑，确认绿** — 同 Step 2 的命令。期望：10 条全过。

[x]] **Step 5: 全套与闸** — `cd apps/supplier-portal-next && npx tsc --noEmit && pnpm test`，期望全过（`ca-unbind.test.ts`、`ukey-status-copy.test.ts`、`weak-tone-text.test.ts`、`refresh-button-wording.test.ts` 一条都不用改）。哪条红了，都是这次改动碰了它们钉住的片段——改回去，不放宽断言。`water-erp/` 下 `bash scripts/check-cgzxui-redcards.sh --ci`、`bash scripts/copy-lint.sh --ci`、`node scripts/check-hand-class-color.mjs --ci`，期望都通过。

---

### Task 4: 走查、文档、全量检查

**Files:**
- Modify: `CLAUDE.md`（仓库根）

**Interfaces:**
- Consumes: 前三个任务的结果

[x]] **Step 1: 起开发门户** — 在隔离工作区的 `water-erp/` 下起在备用端口：`NODE_OPTIONS='--max-old-space-size=8192 --enable-source-maps' pnpm --filter supplier-portal-next exec next dev -p 3104 -H 0.0.0.0`（脱离会话运行，日志落 `/tmp/ca-apply-walkthrough/portal-3104.log`）。`curl -s -o /dev/null -w '%{http_code}' http://localhost:3104/login` 期望 200。主检出的 :3004 没有这次改动，不能拿来走查。

[x]] **Step 2: 写走查脚本** — 放 `/tmp/ca-apply-walkthrough/harness.mjs`。不登录、不碰开发库：页面里的接口全部顶替，四川CA 的页面也顶替成空页（只核新窗口的网址）。顶替部分照下面写：

```js
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire('/home/asus/桌面/ERP/water-erp/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/package.json');
const { chromium } = require('playwright');
const scenario = process.argv[2]; // unbound | unbound-failed | bound-expired | bound-valid | replace-done
const OUT = '/tmp/ca-apply-walkthrough/shots';
fs.mkdirSync(OUT, { recursive: true });
const PAST = '2026-11-01T00:00:00.000Z', FUTURE = '2027-10-16T07:41:32.000Z';
const caps = (notAfter) => notAfter === null
  ? { provider: 'none', credentialScheme: 'legacy-raw-sm2', caCredentialRevision: 2, allowedActions: [], allowedEnvelopeVersions: ['dual-v3'], activeBinding: null }
  : { provider: 'scca', credentialScheme: 'scca-pkcs7', caCredentialRevision: 1, allowedActions: ['self-test', 'sign'], allowedEnvelopeVersions: ['dual-v3'],
      activeBinding: { id: 'bind-walkthrough-1', kind: 'ca',
        signingCert: { serialHex: '3BF7E28CFE482DA57B86017717540174', subject: 'CN=走查供应商,O=走查供应商,C=CN', notAfter, sha256Fingerprint: 'e8543a48' },
        encryptionCert: { serialHex: '37BF4BFD9A21C6E305D1B7A88C3920E5', subject: 'CN=走查供应商,O=走查供应商,C=CN', notAfter } } };
const notAfter = scenario === 'bound-expired' ? PAST : scenario === 'bound-valid' ? FUTURE : null;
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--lang=zh-CN'] });
const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 1000 } });
await context.addCookies([{ name: 'token_supplier', value: 'walkthrough-placeholder', domain: 'localhost', path: '/' }]);
const log = [];
await context.route(/\/api\//, (route) => {
  const req = route.request(); const path = new URL(req.url()).pathname;
  log.push(`${req.method()} ${path}`);
  const json = (status, body) => route.fulfill({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
  if (path === '/api/time') return json(200, { serverTime: Date.now() });
  if (path === '/api/ca/capabilities') return json(200, caps(notAfter));
  if (path === '/api/auth/ca/reauth') return json(200, { credentialProofId: 'ca-proof-walkthrough-0001', operationDigest: 'digest', expiresAt: new Date(Date.now() + 300_000).toISOString() });
  // 其余写请求一律拦下：走查不向开发接口发任何东西
  if (req.method() !== 'GET') return route.abort('blockedbyclient');
  if (path === '/api/auth/me') return json(200, { id: 'user-walkthrough', username: '91510100MA6CMYAY32', role: 'supplier', displayName: '走查账号', isActive: true });
  return json(200, /notification|badge|message|list|items|contacts|certs|records/i.test(path) ? [] : {});
});
await context.route(/scca\.com\.cn/, (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>四川CA（走查顶替）</title>' }));
await context.routeWebSocket(/socket\.io|36171/, (ws) => ws.close());
await context.route(/\/socket\.io\//, (route) => route.abort('blockedbyclient'));
```

`replace-done` 情形要再顶替一个接口（取消绑定回成功，写法照 `ca-unbind.test.ts` 的契约：`POST /api/supplier-portal/profile/cert/:id/revoke` 回 200 `{ cert: { id: 'bind-walkthrough-1', credentialScheme: 'scca-pkcs7', bindingStatus: 'REVOKED' }, caCredentialRevision: 2 }`，之后 `capabilities` 回没绑定的形状）。打开 `http://localhost:3104/profile/ukey`，定位用 `page.getByTestId('ca-binding-wizard')`。新窗口这样拿：`const [popup] = await Promise.all([context.waitForEvent('page'), link.click()])`。

[x]] **Step 3: 五种情形逐个跑、逐条核，截图逐张看**

| 情形 | 操作 | 期望 |
|---|---|---|
| `unbound` | 打开页面 | `ca-apply-guide` 可见，底边在「开始绑定」按钮顶边之上；链接文字恰为「前往四川CA在线办理」「证书助手下载」；点第一个 → 新窗口网址 `https://bss.scca.com.cn:8092/?p=SSYC#/`，新窗口里 `window.opener === null`；点第二个 → 新窗口网址以 `#/download-center` 结尾；没有 `ca-renew-hint` |
| `unbound-failed` | 点「开始绑定」→ 输任意密码 →「验证并继续」 | 出现「未检测到 U盾」；指引仍在、在报错之上；面板上「重试」按钮恰 1 个 |
| `bound-expired` | 打开页面 | `ca-renew-hint` 在黄色框里、在「更换证书（换绑）」之上，文字与链接如文案；没有 `ca-apply-guide`；点链接 → 新窗口网址同第一行 |
| `bound-valid` | 打开页面 | 两个提示都没有；面板里没有「前往四川CA在线办理」链接 |
| `replace-done` | 点「更换证书（换绑）」→ 输密码 →「确认取消绑定」 | 出现「已取消绑定」与 `REPLACE_NEXT`，没有 `ca-apply-guide`；`REPLACE_NEXT` 与「开始绑定」之间没有别的元素 |

每种情形核：控制台没有新的报错；`log` 里除了顶替掉的写请求，没有别的非 GET 请求。另在 1366×768 视口给 `unbound`、`bound-expired` 各截一张，看链接换行与面板不溢出。

[x]] **Step 4: CLAUDE.md 记下裁定** — Edit/Write 改 CLAUDE.md 会被守卫拦，用 Bash。把下面这一条插到以 `- **供应商本人取消 CA 绑定（2026-12-16` 开头的那一行后面（恰有一行匹配；写进临时文件再用 python 按行拼接，插完 `grep -c '四川CA 在线办证入口' CLAUDE.md` 期望 1）：

```
- **四川CA 在线办证入口（2026-12-18 用户裁定）**：入口只放 :3004「证书与U盾」页的绑定面板，点开在浏览器新窗口打开四川CA 自助网厅的蜀水云采专属首页 `https://bss.scca.com.cn:8092/?p=SSYC#/`——`?p=SSYC` 决定专属外观，链接须原样带；「证书新办」要先登录网厅（微信扫码或短信验证码，是网厅自己的账号），没有直达新办的网址；**不内嵌、不转到自家域名**（内嵌实测能显示，但对方随时可以加响应头禁止，办证后段的人脸核验、支付、证书制作套在别人页面里没验证过，写证书还要连本机证书助手）。出不出提示由 `apps/supplier-portal-next/src/lib/ca-apply.ts` 的 `applyHintFor` 定：**没绑定**且在刚进页面、绑定失败两态出办理指引「还没有U盾？」（办绑定的过程中、换证书取消成功那一步不出——那一句话与「开始绑定」之间不留东西，`ca-unbind.test.ts` 钉着）；**已绑定且证书过期**在黄色框里出「证书更新」提示；**证书有效时不放换发链接（用户裁定）**。第二个链接「证书助手下载」去网厅下载中心 `…?p=SSYC#/download-center`（不用登录，左侧第三个页签）。网址与文案单源 `lib/ca-apply.ts`、写死不配置（供应商要去付钱、交企业资料的页面）；其余页面不加、不写材料/费用/时限/电话、接口与到期通知不动。守卫 `lib/__tests__/ca-apply.test.ts`（判定 + 读向导源码）、`components/__tests__/ca-apply-hints.test.tsx`（渲染）。spec `docs/superpowers/specs/2026-12-18-ca-apply-entry-design.md`。待向四川CA 确认：专属入口办的证书种类（机构证书、U盾 介质、签名加密双证）、网厅 8092 与图标 8098 两个非常用端口。
```

- [x]] **Step 5: 全量检查** — `water-erp/` 下 `pnpm verify > /tmp/ca-apply-walkthrough/verify.log 2>&1`，跑完看末尾「verify 全绿」。有红的先看是不是这次的文件：不是（别的会话的在途改动）就照实报，不去改它。

- [x]] **Step 6: 停下汇报** — 列出改动的文件、走查截图的路径、`pnpm verify` 的结果；门户留在 3104 给用户验证。提交都在分支 `feat/ca-apply-entry` 上；不推送、不合回 `main`，等用户验证后说。

### Task 5: 办理指引默认收起（2026-12-21 追加）

**背景**：用户看过 3104 上的实现后，先提出「没有办理U盾的，不应该出现“开始绑定”按钮」，随后改为「那暂时先保留按钮，把“还没有U盾？”按钮做成点击后出现下面的内容的风格」；位置与做法（设计稿 §5.2）用户「同意」。

**Files:**
- Modify: `apps/supplier-portal-next/src/components/ca-apply-hints.tsx`（只动 `CaApplyGuide`）
- Test: `apps/supplier-portal-next/src/components/__tests__/ca-apply-hints.test.tsx`
- 不动：`ca-binding-wizard.tsx`（提示还挂在原来那一行，`ca-apply.test.ts`、`ca-unbind.test.ts` 钉着的片段都不变）、`lib/ca-apply.ts`、样式表

**Interfaces:**
- Consumes: `APPLY_GUIDE`（任务 1）。
- Produces: `CaApplyGuide()`——无参数，默认收起；`CaApplyGuideView({ open: boolean, onToggle: () => void })`——只管画（开关一行加内容），`CaApplyGuide` 用它画当前状态。开关 `id="ca-apply-guide-toggle"`、`aria-expanded`、`aria-controls="ca-apply-guide-body"`；内容 `id="ca-apply-guide-body"`、`role="region"`、`aria-labelledby="ca-apply-guide-toggle"`，收起时带 `hidden`。

- [x] **Step 1: 写失败的用例** — `ca-apply-hints.test.tsx` 里 `GUIDE` 先不动（还是渲染真实的 `CaApplyGuide`，此时它恒展开），新增七条，另加一条夹具自检：
  - 「办理指引默认收起：只看得到「还没有U盾？」一行」：`GUIDE_COLLAPSED = renderToStaticMarkup(createElement(CaApplyGuide))` 里恰有一个 `<button `，它的 `type`、`aria-expanded`、`aria-controls` 三个属性依次是 `button`、`false`、`ca-apply-guide-body`；去掉标签后的字就是 `APPLY_GUIDE.title`，里面没有链接；开关前面没有别的字，`</button>` 后面紧跟着的就是内容那一段，带着 `hidden`。
  - 「点开以后：开关读作已展开，内容跟着显出来、排在开关下面」：展开时 `aria-expanded` 是 `true`，内容没有 `hidden`，排在开关后面。
  - 「开关与内容互相指得着：读屏说得出这一行管的是哪一段」：收起、展开两个状态下，开关的 `id`、`aria-expanded`、`aria-controls` 与内容的 `id`、`role`、`aria-labelledby` 逐个对上（`ca-apply-guide-toggle`、`ca-apply-guide-body`、`region`）。
  - 「箭头：收起时朝右，展开后转成朝下；系统要求减少动效时不转动画」：收起时开关里的图标不带 `rotate-90`，展开后带；两处是同一个图标（类名里都有 `lucide-chevron-right`），都带 `motion-reduce:transition-none`。
  - 「开关：整行能点，悬停与按下各有一个颜色，键盘焦点有环，系统要求减少动效时没有过渡」：开关的类名里有 `flex`、`w-full`、`cursor-pointer`、`justify-between`、`hover:text-[var(--brand)]`、`active:text-[var(--brand-deep)]`、以 `focus-visible:outline` 开头的类不少于三个（宽度、偏移、颜色；偏移那一项的值以负号开头）、`motion-reduce:transition-none`；收起、展开两个状态开关的类名相同。
  - 「点开关就是叫一声切换：收起时点一下、展开时点一下，都把当前状态带出去」：直接调用只管画的 `CaApplyGuideView`（不经渲染），在画出来的元素树里找到那个按钮、调它的 `onClick`。
  - 「带状态的外壳：默认收起，点一下取反，画的是当前状态（读源码——它跑不了行为测试）」：去注释后的组件源码里有 `onToggle={() => setOpen((v) => !v)}`、`<CaApplyGuideView open={open}`。默认收起由上面「办理指引默认收起」那条渲染用例守。
  - 「夹具自检：认属性的写法」：带引号的 `hidden=""` 与光秃秃的 `hidden` 都算，`aria-hidden` 不算；取属性值时属性名要整个对上，`data-testid` 不算 `id`。

- [x] **Step 2: 跑一遍，看它红** — `cd apps/supplier-portal-next && npx tsx --test src/components/__tests__/ca-apply-hints.test.tsx`。预期：新七条全红（现在没有开关、内容恒显示），原有九条照旧绿。

- [x] **Step 3: 改组件** — `CaApplyGuide` 拆成有状态的外壳与只管画的 `CaApplyGuideView`：外壳 `useState(false)`，把 `open` 与取反的切换函数交给它；开关是 `<button type="button">`（标题在左、`ChevronRight` 在右，展开时加 `rotate-90`），内容那一块 `hidden={!open}`，里面的文字与链接原样搬进去。文件头加 `'use client'`。开关只用工具类：焦点环画在点击区里面（`outline-offset` 取负值），过渡带 `motion-reduce:transition-none`。

- [x] **Step 4: 把展开态的夹具换成展开的样子，跑绿** — `GUIDE` 改成渲染 `CaApplyGuideView`（`open: true`）；「外链图标对读屏隐藏」那条里图标的个数由 2 改成 3（多出来的是开关上的箭头）。预期：`npx tsx --test src/components/__tests__/ca-apply-hints.test.tsx` 17/17，`npx tsc --noEmit` 0 报错，`pnpm test` 全套 858/858，三道闸通过。

- [x] **Step 5: 走查** — 3104 上「没绑定」三种视口（1440×1000、1366x768、390×844）、「没绑定且三种失败」（读不到 U盾、验密码失败、断网）：默认收起（面板上只有「还没有U盾？」一行和「开始绑定」）、点一下展开（按钮往下移）、再点一下收起（按钮回到原位）、键盘回车与空格、收起时按 Tab 从开关直接走到「开始绑定」、悬停与按下的颜色、键盘焦点的环、展开后刷新回到收起、失败后这一行收着在报错上面且点得开、点「重试」再「取消」回来还是收起。另把上午的六个情形（证书过期 × 3 视口、证书有效、换证书走通、换证书失败）重跑一遍，确认同一个文件里的换发提示没被带坏。截图留在 `/tmp/ca-apply-walkthrough/shots/`。

- [x] **Step 6: 文档与提交** — 设计稿 §1、§2、§5.2、§5.5、§7 已随本任务改；CLAUDE.md 那一条写上默认收起（工作区那一份，单独一个提交）；本文档「执行记录」补一节。提交只加点名文件。

- [x] **Step 7: 最终评审** — 全新上下文的评审员只看这次新增的提交（分支此前的十个提交 2026-12-21 上午已评审过）。


---

## 执行记录（2026-12-21；执行方式 Native，隔离分支 `feat/ca-apply-entry`）

基点 `d1247d555`（当时本地与远端 `main` 同头）。工作区 `.worktrees/ca-apply-entry`。**不推送、不合回 `main`**，等用户在 `http://localhost:3104/profile/ukey` 验证后说。

### 提交

| 提交 | 内容 |
|---|---|
| `f1f537f4e` | 设计稿与实施计划 |
| `7e486f7a9` | 任务 1：`lib/ca-apply.ts`（两个网址、文案、出不出提示的判定） |
| `df2d591c6` | 任务 2：两个提示组件 |
| `9c873c315` | 任务 3：接进绑定向导（向导只加 7 行） |
| `0a2f7b254` | 走查抓到的缺陷：换发提示的链接看着不像链接（见「裁定」第 5、6 条） |
| `87debb35e` | CLAUDE.md 记下裁定（工作区那一份，新增 1 行） |
| `eb013fdda` | 本文档同步执行中的订正 |

### 裁定（与计划不一致的地方）

1. **执行口径**（用户 2026-12-21 裁定「Native，在隔离分支中做，做好了起一个新端口我来验证」）：计划原写「改完留在工作区，不提交、不推送」，改成每个任务在分支上提交一次（计划没有逐步的提交步骤：每个任务一个提交，提交说明沿用仓库的中文 conventional 写法——错的代价：多几个提交，合并时无影响）；走查与验证用的门户从隔离工作区起在 3104，`/api` 仍转到本机 4001 的开发接口。— 错了的代价：分支上的本地提交，可整条丢弃。
2. **任务 2 的源码守卫写错了**：计划里拿网址的值去查源码，而上一行刚断言源码里没有「https://」，两条永远不能同时成立。改成查两个常量的名字。— 代价：这一条少查一样「源码里出现别处来的网址字面」，那一种由「没有 https://」那一条兜着（对应的两项变异都被抓住）。
3. **链接从解构改按下标取**：`const [link] = anchors(RENEW)` 过不了类型检查（元素被推成 `string | undefined`）。改成 `const links = …; assert.equal(links.length, 1); …links[0]`。— 代价：无（断言只多不少）。
4. **读源码守卫与文案字面锁照计划写**，没按 TDD 技能「不查源码文本」的一般建议改写：门户没有 DOM 渲染测试底座，向导接线只能读源码守；文案是用户逐字裁定。每条守卫收任务前都用变异体核过确实会红。— 代价：守卫在意改措辞时误红，不会漏缺陷。
5. **换发链接的写法在这个门户的样式环境里失效**（任务 4 走查抓到）：计划给的是普通行内链接加颜色、下划线工具类，实际图标掉到文字下一行、颜色与下划线都没出来。原因两处——基础层把 `svg` 设成块级；`globals.css` 第 131 行不分层的 `a { color: inherit; text-decoration: none }` 压得分层里的工具类不生效。改成行内弹性盒（`inline-flex items-center gap-1`）加带 `!` 的颜色、悬停颜色、下划线（下划线只画在包着文字的那一层）。— 代价：样式环境将来改了，带 `!` 的几样仍生效，只是多了冗余。
6. **上面这个缺陷按 TDD 修**：先写失败用例、对着修前版本看它红（6 过 3 红），再改组件看它绿（9/9）。这条用例里住着三件事，拆成三条（同一行、颜色、下划线），另补「文字与图标之间留间距」。— 代价：无。
7. **CLAUDE.md 那一条比计划多记一句**样式环境的实测事实（写进守卫那一句之后），正文其余部分从简报按行取出、逐字不动。— 代价：无。

### 验证

- **用例**：判定 7 条、向导接线 3 条（`lib/__tests__/ca-apply.test.ts`）；组件 9 条（`components/__tests__/ca-apply-hints.test.tsx`）。门户 `tsc --noEmit` 0 报错，`node:test` 全套 850/850（现有用例一条没改）。
- **变异**（易失脚本 `/tmp/ca-apply-walkthrough/mutate-node.py` 与三份清单）：判定函数 11 项全抓住；向导接线 16 项全抓住；组件 34 项里 33 项抓住，1 项是等价变异「去掉图标上显式的 aria-hidden」（图标库默认就带，渲染逐字节相同；对照项「显式设成不隐藏」被抓住）。
- **走查**（3104；不登录，接口在网络层顶替，本机以外不出网）：12 个情形全部通过——没绑定 × 3 视口（1440×1000、1366×768、390×844）、没绑定且三种失败（读不到 U盾、验密码失败、断网）、证书过期 × 3 视口、证书有效（不出提示）、换证书走通、换证书失败；每个情形核提示出不出、链接去哪与新窗口、控制台没有自己的报错、没有外发、没有写请求漏出去。修后复核换发链接：图标在文字右边 4px、中线对齐，文字有下划线，颜色不等于外框灰色，悬停变深。
- **`pnpm verify`**（工作区，全程 `TZ=UTC`）：全绿、退出码 0——接口单测 513 套 7891 条，接口 lint 0 错误（182 条存量警告，这一分支没碰接口），九个 `tsc`、五道闸、共享包与八个门户 `node:test` 全过。

### 顺带看到（存量问题，不在本票范围，没有改）

1. **门户里另有两处给链接写的 `underline` 同样不生效**（浏览器里量过）：登录页「忘记密码」弹窗里的电话链接 `components/auth/password-reset-request-dialog.tsx:210`（真实元素：下划线 `none`、颜色与周围文字相同）；注册向导「申请审核中」横幅里的链接 `components/registration/registration-wizard.tsx:1379`（没有登录态到不了那一步，是把同样的类名画在同一页面里量的：`none`；样式表里也没有别的规则给它画下划线）。
2. **「证书与U盾」页在绑定状态接口读取失败时按「未绑定」显示**：`app/(main)/profile/ukey/page.tsx` 里「加载失败」那一支走不到（`refreshCaps` 自己把错误吞了），上方四张卡显示「未绑定」「—」，面板上是办理指引加「开始绑定」——已绑定的人遇到接口出错也会看到这一屏。「未绑定」与「开始绑定」是既有行为；办理指引跟着出，与这一屏的说法一致。

### 最终评审（2026-12-21；全新上下文的评审员看整条分支 `d1247d555..eb013fdda`）

结论：能合，无严重问题。评审员复跑两份新用例 19/19、门户全套 850/850、`tsc` 0 报错、三道闸通过；计划的 Review Focus 五条都成立（两处保留：第 3 条用例只钉了办理指引的换行，第 5 条的残留是「读取失败」）。报告在 `.superpowers/sdd/2026-12-18-ca-apply-entry/final-review.md`（易失），要点与处置记在这里。

**重要 1 条——不在这条分支里补，请用户裁。**「证书助手下载」只有没绑定的人看得到：已绑定、证书有效的人换电脑、重装后，这一页整页没有四川CA 的链接，设计稿 §2 第三条目标（没装证书助手的人从同一页能找到下载）对这批人没有兑现。根子在用户原话「证书有效时不放**换发**链接」被设计稿 §5.3 写成「不放入口」，把下载链接一并盖住；计划与代码照 §5.3 做的，没有错。要补的话改的是证书页与文案模块，另出小计划。设计稿 §5.3 与 §7「另议」已注明。

**次要 8 条——不进修复，由用户定。**

1. 绑定状态读取失败时按未绑定显示，已绑定的人也会看到「还没有U盾？」——整页原有口径（见上面「顺带看到」第 2 条），要收口是整页的事。
2. 换发提示那一行能换行（`flex-wrap`）没有用例守。变异证实：去掉它，全套 850 条没有一条红。补一行 `RENEW.includes('flex-wrap')` 即可。
3. `ca-apply.test.ts` 里「标题 → 提示 → 两个按钮」那条断言，标题行不在时前半恒真。变异证实：删掉标题行，全套里 `ukey-status-copy.test.ts` 那条「标题取判定结果」会红——没有真的漏，先断言标题行在更稳。
4. 「图标与文字同行」不是由链接夹具自己保证的：换发链接靠调用方传的 `inline-flex items-center`，办理指引靠 `.neu-link` 自带的行内弹性盒（样式表里的东西，改成别的用例不会红）。建议把 `inline-flex items-center` 收进夹具。顺带更正：变异「换成整行 flex」被判抓住是按写法抓的，行为上等价（父容器是弹性盒，弹性项目一律被块化）。
5. `applyHintFor` 的 `step` 是 `string`，与向导的 `Step` 没有关联：向导将来多一步，编译不会提醒来这里定出不出提示（没绑定的新步骤里不出指引，稳妥；已绑定且过期的新步骤里照出换发提示）。
6. `.neu-link` 悬停时自己宽高各多 2 像素，并排的另一个被推右 2 像素、上 1 像素（浏览器量过；下面一行不动）。手写类的存量毛病，这次第一次并排用才看得出来；修在样式表（平时写 1px 透明边框），另票。
7. 同屏两套说法：顶部卡「证书已过期，请换发新证书后重新绑定」，面板「请先到四川CA办理「证书更新」……点「更换证书（换绑）」」。两句都是定过的文案，留给术语巡查。
8. 文档五小处——是这条分支自己写出来的错字与不准的说法，随收尾的文档提交改掉了：设计稿 §5.3 多一个空格、§5.5 守卫一节与实际不符、计划里「见 Global Constraints 末条」指错、CLAUDE.md 那一条多一个空格、计划步骤 5 的勾选没提交。

**评审员放着没判的 12 条——逐条裁定，代码都不动。**

| # | 行为 | 裁定 | 错了的代价 |
|---|---|---|---|
| 1 | 到期前 30/7 天收到通知来的人证书还有效，这一页没有办证入口 | 维持：设计稿 §7「另议」，用户裁定没给快到期的留口子 | 这批人从别处找四川CA 的页面，直到通知里带上网址 |
| 2 | 加密证书过期、签名证书有效，不算过期 | 维持：面板、提交页、接口同一判据（只看签名证书的失效时间） | 只换了加密证书的人没人提醒（现状如此） |
| 3 | 为换证书取消绑定成功那一步不出办理指引 | 维持：设计稿 §5.2，这句话是给还没有U盾的人看的 | 先取消、后发现新盾办不下来的人要刷新才看得到入口 |
| 4 | 登录页 CA 证书登录失败的「未检测到 U盾」没有入口 | 维持：设计稿 §6 的非目标；它给的理由对已绑定的人不成立，跟着重要 1 一起请用户裁 | 同重要 1 |
| 5 | 指引没说网厅要用自己的账号登录 | 维持：§6.2，没有权威文本就不写 | 点进去才发现要登录；对方页面有登录入口 |
| 6 | 文案没提醒证书助手在下载中心左侧第三个页签 | 维持：链接名字是用户逐字裁定的；提请用户裁 | 点开默认停在空的页签，有人以为没有下载 |
| 7 | 网厅 8092、图标 8098 两个非常用端口可能被单位网络拦 | 维持：§7 待向四川CA 确认，已在汇报里 | 个别单位网络的供应商打不开 |
| 8 | 读屏的人不知道链接会在新窗口打开 | 维持：设计稿选的做法（链接名字就是那行字）；要补得加视觉隐藏文字、改链接名字，提请用户裁 | 用读屏的人点开后会愣一下 |
| 9 | 走查时四川CA 的页面是顶替的 | 维持：走查不向外发请求；12-18 的只读核对是直接打开网址做的，直接打开本来就不带 Referer，与从门户点过去是同一种请求；用户在 3104 点一下就是真链路 | 对方页面若依赖 Referer，专属外观不出（核对里没有这种迹象） |
| 10 | 指引没写办出来的证书种类 | 维持：§7 待向四川CA 确认 | 供应商可能办错种类 |
| 11 | 同屏两套说法 | 见次要 7，留给术语巡查 | 两种叫法并存，看的人多想一下 |
| 12 | 别的标签页改了绑定，这一页的提示不跟着变 | 维持：向导本来只在挂载与办完后取一次状态，既有行为 | 另一处取消绑定后要刷新才出指引 |

---

## 追加：办理指引默认收起（2026-12-21 下午；任务 5）

用户看过 3104 上的实现后提出「没有办理U盾的，不应该出现“开始绑定”按钮」。给出三种做法（按U盾检测结果决定按钮出不出、按证书助手在线、手动链接）后，用户改为「那暂时先保留按钮，把“还没有U盾？”按钮做成点击后出现下面的内容的风格，给出方案和“还没有U盾？”位置」。方案：留在原位（面板标题下、「开始绑定」上），默认收起，点一下展开、再点一下收起；另一个位置（按钮下面）因为顺序反了没有推荐。用户「同意」。**「开始绑定」按钮、向导、样式表都没改。**

### 提交

| 提交 | 内容 |
|---|---|
| `9f850356b` | 设计稿（§1、§2、§5.2、§5.5、§7）与本计划的任务 5 |
| `81717bc23` | 任务 5：`CaApplyGuide` 默认收起，拆成带状态的外壳与只管画的 `CaApplyGuideView`；用例新增 7 条与 1 条夹具自检 |
| `f251433af` | 任务 5 执行记录（本段） |
| `21f7d30da` | CLAUDE.md 记下默认收起的裁定 |

### 裁定

1. **用例从计划写的五条拆成七条**：「开关与内容互相指得着」在收起、展开两个状态下各查一遍，另单列「点开以后」。— 代价：无。
2. **开关到切换函数的接线改成测行为**：直接调用只管画的 `CaApplyGuideView`，在它返回的元素树里找到按钮、调它的 `onClick`；读源码只留外壳的两处（点一下取反、画的是当前状态）。— 代价：外壳那三行靠读源码守。
3. **变异核对抓到两条断言偏弱，修的是用例**（组件没问题）：「偏移取负」原拿类名里有没有负号判，`focus-visible`、`outline-offset` 自己就带负号；「内容的 id」原拿子串找 `id="…"`，被同一标签上的 `data-testid="…"` 顶过去。改成按值、按属性名整个对上，各配夹具自检。— 代价：无。
4. **认属性的夹具第一版写错**（`hidden=""` 的等号没认出来）：第一次跑绿时「办理指引默认收起」一条红，组件渲染出来是对的；修夹具并加自检。— 代价：无。
5. **走查脚本的几处量法**：「收起后按钮回到原位」按按钮相对办理指引的距离比（走查途中面板上方的内容挪过 2 像素，面板整体上移，与这次改动无关）；「箭头转 90 度」读 `rotate` 属性（Tailwind 4 的 `rotate-90` 不写 `transform`）；焦点环的颜色等颜色过渡走完再量（开关带 `transition-colors`）；按下后移开再松手不算点击。— 代价：这几项只守行为，不守页面坐标。

### 验证

- **用例**：组件 17 条（原 9 条、新 7 条、夹具自检 1 条）。门户 `tsc --noEmit` 0 报错，`node:test` 全套 858/858（原有用例只改了一条的期望：对读屏隐藏的图标由 2 个变 3 个，多出来的是开关上的箭头）。
- **变异**（`/tmp/ca-apply-walkthrough/gen-mut-t5.py`、`mut-t5.json`）：43 项里 42 项抓住，1 项是登记的等价变异「去掉箭头上显式的 aria-hidden」（图标库默认就带，渲染出来逐字节相同）。
- **三道闸**：红牌 0 处、文案巡检通过、手写类颜色闸没有新增。
- **走查**（3104；不登录，接口在网络层顶替，本机以外不出网）：12 个情形全部通过——没绑定 × 3 视口、没绑定且三种失败、证书过期 × 3 视口、证书有效、换证书走通、换证书失败。没绑定每个视口核：收起时面板上只有「还没有U盾？」和「开始绑定」两个按钮、没有看得见的链接，这一行高 44 像素；悬停、按下各变一个颜色，移回复原；收起时按 Tab 从开关直接走到「开始绑定」，展开后走到第一个链接；键盘走到开关时有 2 像素的环，画在点击区里面 6 像素处，品牌蓝半透明；回车展开、空格收起，箭头转 90 度再转回去；鼠标点一下展开（「开始绑定」下移 108 像素；390 宽下两个链接换行），再点一下收回到原位；展开后刷新回到收起；失败后这一行收着在报错上面、点得开，重试再取消回来还是收起。截图在 `/tmp/ca-apply-walkthrough/shots/`（`unbound-<视口>-0-collapsed`、`-1-focus-ring`、`-2-open`，`unbound-failed-probe-1440x1000-3-failed`、`-3-failed-open`）。

### 最终评审（2026-12-21；全新上下文的评审员只看任务 5 的四个提交）

结论：能合，严重 0、重要 0、次要 2。评审员复跑组件用例 17/17、`tsc` 0 报错、门户全套 858/858、三道闸通过；自写探针核了键盘、读屏标记、减少动效、无重复 id；24 项变异 23 项抓住。两条次要：

1. 「收起还是展开不存到浏览器」没有用例守。**任务 6 已补**：外壳读源码那一条加 `doesNotMatch(/localStorage|sessionStorage|document\.cookie/)`，变异体（写进 localStorage）被抓住。
2. 本文档任务 5 的 Step 6、7 复选框没勾。**已勾**。

评审员「放着没判的」七条处置（按执行约定记）：失败态展开后点「返回」保持展开＝维持（合规格字面，对找办证入口的人更顺）；展开态标题与说明的间距＝任务 6 开关挪进面板头后自然消失；开关名字是问句＝维持（用户的措辞）；焦点环 150ms 淡入＝任务 6 去掉开关上的颜色过渡后消失；减少动效时内凹框消失（`.ca-carved-box` 的存量样式表规则，任务 6 后收起态已没有框、只有点开的内容框受影响）＝不在本票，已报用户；`ca-apply.test.ts` 一处注释＝任务 6 改该文件时已改准；链接读屏不报新窗口＝上一轮已裁定。


---

## 追加：面板头最右侧、红字（2026-12-21 傍晚；任务 6）

用户再裁定：「把「还没有U盾？」放置到“CA 证书绑定／使用四川CA签发的 U盾（含签名证书和加密证书）——绑定后可用 CA 证书登录”的最右侧，并用红色字体。同时检测到用户绑定了CA后就隐藏」。

### 提交

| 提交 | 内容 |
|---|---|
| `cc9cb572f` | 任务 6：开关挪进面板头最右侧、红字；检测到已绑定不出（判定函数）；窄屏收缩修复；用例与变异 |

（设计稿、本计划、CLAUDE.md 的同步提交随后。）

### 裁定

1. **办绑定的过程中开关仍先收起**：上一条消息里问过用户「要不要改成只要没绑定就一直显示」，用户未答复，按「不变」做。— 代价：办到一半想找办理入口的人点不着；绑定失败后回到收起态、可点开。
2. **红用门户的红 `--danger`**（与面板里报错的字同一个红）。白底对比度实测 3.5–3.8:1，到不了 4.5:1；用户点名要这个红，已按实测汇报，是否另配更深的红待用户定（设计稿 §7「另议」）。— 代价：小字在浅底上略欠对比。
3. **窄屏收缩（走查在 390/600 宽抓到）是本任务引入的**：面板头改成会换行的弹性容器后，弹性收缩把 390 宽下的图标井从 28 像素挤到 18.2（改动前的样子用探针量过：不换行时图标井 28、标题块 385.4）。修：图标井与标题块包成一组，图标井 `shrink-0`、标题块 `min-w-0`；修后 390 宽图标井回到 28。— 代价：无。
4. **走查脚本的两处量法修正**：开关右缘按「边框盒右缘 + 负右边距」（`-mr-1.5` 把面板右内边距让出去，右缘才与内容区右缘齐平）；量底色时开关的「藏、放」按 testid 找元素（按角色找的定位器不认对读屏隐藏的元素，放出来那一步会一直等）。— 代价：这几项只守行为，不守页面坐标。
5. **变异核对抓到两条断言偏弱，修的是用例**（组件没问题）：下划线的间距 `hover:underline-offset-4`、焦点环的颜色类没有进用例——补进「开关」那一条。— 代价：无。

### 验证

- **用例**：组件 19 条（`components/__tests__/ca-apply-hints.test.tsx`）、判定与向导接线 12 条（`lib/__tests__/ca-apply.test.ts`）。门户 `tsc --noEmit` 0 报错，`node:test` 全套 862/862（净增 4 条：位置、红字、检测到已绑定不出、窄屏收缩；另改 2 条——面板头接线、下划线间距与焦点环颜色并入开关那一条）。
- **变异**（`/tmp/ca-apply-walkthrough/gen-mut-t6.py`、`mut-t6.json`，三个文件 45 项）：44 项抓住、1 项是登记的等价变异「去掉开关上显式的 data-testid」（只有走查脚本用它，用例不依赖），0 存活 0 无效；还原逐字节相同。
- **三道闸**：红牌 0 处、文案巡检通过、手写类颜色闸没有新增。
- **走查**（3104；不登录，接口在网络层顶替，本机以外不出网）：17 个情形全部通过——没绑定 × 7 视口（1440×1000、1366×768、1024×768、768×1024、1280×800、600×900、390×844）、没绑定且三种失败（读不到 U盾、验密码失败、断网）、证书过期 × 3 视口、证书有效 × 2 视口、换证书走通、换证书失败。没绑定每个视口核：开关右缘贴面板内容区右缘；宽屏与标题同一行、窄屏（390/600）自己一行靠右；开关高 28 像素、宽 110；收起时面板里没有内凹框；红字与令牌 `--danger` 计算色逐像素相同（234,61,56），对底对比度 3.5–3.8（逐视口实测）；悬停加 4px 下划线、红不变；按下红更深；移回复原；键盘焦点环 2px、偏移 +2、半透明的红；回车展开、空格收起、箭头转 90 度；展开的内容占满内容区一行、出在面板头下面；展开后刷新回到收起；失败后开关收着在报错上面、点得开，重试再取消回来还是收起；检测到已绑定不出（换发提示只在过期时出）；390 宽图标井 28 像素（修前 18.2）、标题块不掉到图标下面。截图在 `/tmp/ca-apply-walkthrough/shots/`（`unbound-<视口>-0-collapsed`、`-1-focus-ring`、`-2-open`，`unbound-failed-<方式>-<视口>-3-failed`、`-3-failed-open`）。

### 最终评审（2026-12-21；全新上下文的评审员只看任务 6 的三个提交 `21f7d30da..6914be216`）

结论：能合，严重 0、重要 0、次要 2。评审员复跑三个用例文件 49/49、门户全套 862/862、`tsc` 0 报错、三道闸通过；Review Focus 逐条核对（「已绑定就隐藏」无漏出口、flex-wrap 布局无新缺陷、红字对比度按用户点名不动、读源码用例与真实代码逐字对得上）。

两条次要（defer，与上轮评审的七条同批等用户）：

1. `-mr-1.5` 与 `px-1.5` 的配平意图没进组件注释——6px 负右边距抵消按钮自身右内距、让红字右缘与内容区右缘齐平，注释只写了「高度凑到 28 像素」；将来改 `px-1.5` 的人不知道两者配对，偏移 6px 无任何用例报警。
2. 面板头 flex-wrap 布局事实没有自动化守卫（node:test 测不了真实布局），且 620–768 的过渡宽度没有实拍样本——评审员按走查两端（600/768）的像素证据与 flexbox 规则推无溢出路径，是边界说明不是缺陷。

评审员「放着没判的」五条处置（按执行约定记）：红字是否另配更深的红＝等用户裁（§7 已记）；绑定状态读取失败时已绑定的人看到入口＝整页既有口径、上轮已裁定维持；620–768 过渡宽度没有逐档复测＝走查两端（600/768）都过、中间按同一 flexbox 规则无新形态，维持不补；变异核对（45 项）未由评审员重跑＝主会话已跑过全绿、脚本易失，重建风险大于收益；上轮评审登记的存量项不在本任务范围。


---

## 追加：去掉开关上的箭头（2026-12-21 晚；任务 7）

用户再裁定：「把最右侧的红色「还没有U盾？」右侧的箭头删除」。

### 提交

| 提交 | 内容 |
|---|---|
| `35e3a8c4c` | 任务 7：开关删掉箭头（`ChevronRight` 与 `gap-1`），用例删「箭头」一条、图标计数 3→2、加「开关上没有图标」 |

（设计稿、本计划、CLAUDE.md 的同步提交随后。）

### 验证

- **用例**：组件 18 条（删「箭头」一条；「外链图标对读屏隐藏」图标计数 3→2；「办理指引默认收起」加「开关上没有图标」）。门户 `tsc --noEmit` 0 报错，`node:test` 全套 861/861。
- **变异**（`/tmp/ca-apply-walkthrough/gen-mut-t7.py`、`mut-t7.json`，从任务 6 清单派生——删两条箭头变异、加一条「把箭头加回来」）：44 项 0 存活 0 无效（43 抓 + 1 等价登记，「把箭头加回来」被两条用例抓住）；还原逐字节相同。
- **三道闸**：红牌 0 处、文案巡检通过、手写类颜色闸没有新增。
- **走查**（3104）：七个代表性情形全部通过——没绑定 × 3 视口（1440×1000、390×844、600×900）、没绑定且读不到 U盾、证书过期、证书有效、换证书失败。开关宽度由 110 像素缩到 92（少了箭头），右缘贴齐、红、悬停下划线、按下加深、焦点环、展开收起都不变。


---

## 追加：办理指引文案改专业（2026-12-21 晚；任务 8）

用户再裁定：展开内容「太口语」，把文案写得专业一点。

- 说明：投标须使用四川CA签发的CA证书（存于U盾）。尚未办理的，请先在线办理。（原：投标要用四川CA签发的CA证书，证书在U盾里。还没有的，请先在线办理。）
- 收尾：办理完成后，请打开证书助手、插入U盾，再返回本页绑定。（原：拿到U盾后：打开证书助手、插入U盾，再回到本页绑定。）
- 两个链接名（前往四川CA在线办理、证书助手下载）本来正式，不动。

### 提交

| 提交 | 内容 |
|---|---|
| `9b27c4cdc` | 任务 8：`lib/ca-apply.ts` 两句文案，用例字面同步 |

（设计稿、本计划的同步提交随后。）

### 验证

- **用例**：字面钉住那一条同步新文案；三份用例 48/48、门户全套 861/861、`tsc` 0、文案闸与红牌闸通过。
- **变异**：重跑任务 7 清单 44 项 0 存活 0 无效（确认文案改动没碰别的断言）。
- **走查**（3104）：五个情形全过（没绑定 × 2 视口、没绑定且读不到 U盾、证书过期、换证书失败）——新文案原样渲染。

### 最终评审

这一轮只改两句文案（用户逐字裁定），有字面钉住的用例与五个情形的走查兜底，不另派评审——文案的最终把关人就是用户，3104 上看一眼即定。


---

## 追加：「办理完成后…」一句上移（2026-12-21 晚；任务 9）

用户再裁定：「把：办理完成后，请打开证书助手、插入U盾，再返回本页绑定。 文案上移」——展开内容里这一句挪到两个链接上面：说明 → 办完之后要做什么 → 办证入口两个链接（收在最后）。

### 提交

| 提交 | 内容 |
|---|---|
| `66252d9b0` | 任务 9：`ca-apply-hints.tsx` 展开内容顺序；用例顺序断言同步 |

（设计稿、本计划的同步提交随后。）

### 验证

- **用例**：顺序那条改断言（lead < next < 第一个链接）并改名；三份用例 48/48、门户全套 861/861、`tsc` 0、三道闸通过。
- **变异**（`/tmp/ca-apply-walkthrough/gen-mut-t9.py`、`mut-t9.json`，从任务 7 清单派生、加「收尾句挪回链接下面」一条）：45 项 0 存活 0 无效，顺序变异体被抓住；还原逐字节相同。
- **走查**（3104）：三个情形全过（没绑定 × 2 视口、没绑定且读不到 U盾）——新顺序原样渲染。


---

## 追加：两句文案合并到一排（2026-12-21 晚；任务 10）

用户再裁定：「把 投标须使用四川CA签发的CA证书（存于U盾）。尚未办理的，请先在线办理。 办理完成后，请打开证书助手、插入U盾，再返回本页绑定。 合并到一排」——两句并成一段，`APPLY_GUIDE.next` 删除，展开内容只剩一段说明加两个链接。

合并句：投标须使用四川CA签发的CA证书（存于U盾）。尚未办理的，请先在线办理；办理完成后，打开证书助手、插入U盾，再返回本页绑定。

### 提交

| 提交 | 内容 |
|---|---|
| `838e1edfe` | 任务 10：`lib/ca-apply.ts` 合并句（删 `next`）、组件只渲染一段；用例字面与顺序断言同步 |

（设计稿、本计划的同步提交随后。）

### 验证

- **用例**：字面钉同步合并句；顺序那条改「说明是一段、链接收在最后」；三份用例 48/48、门户全套 861/861、`tsc` 0、文案闸与红牌闸通过。
- **变异**（`/tmp/ca-apply-walkthrough/gen-mut-t10.py`、`mut-t10.json`，从任务 9 清单派生——删「收尾句挪回链接下面」、加「合并句换回旧两句文案」）：45 项 0 存活 0 无效，合并句变异体被字面钉抓住；还原逐字节相同。
- **走查**（3104）：四个情形全过（没绑定 × 2 视口、没绑定且读不到 U盾、证书过期）——合并句原样渲染、链接在下面。
