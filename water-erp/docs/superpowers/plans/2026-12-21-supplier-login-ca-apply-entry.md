# 登录页「CA办理」入口 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 供应商门户登录页（:3004 `/login`）「首次使用此平台？」点开后，在「正式注册」「临时注册」旁边多一张同款的卡「CA办理」，点了在新窗口打开四川CA 在线办证入口 `https://bss.scca.com.cn:8092/?p=SSYC#/`。

**Architecture:** 只改登录页（`login/page.tsx`）和它的样式表（`globals.css`）。第三个入口是原生 `<a>`（外站、新窗口），复用前两张卡的类名；三张并排后卡里放不下原来那一列箭头，箭头挪到标题那一行的右端，卡的高度不变。样式跑不了行为测试，用读源码的用例守着；效果在无头 Chrome 里实测。

**Tech Stack:** Next.js 16 + React 19、`globals.css`（手写类）、lucide-react、`node:test` + `tsx`。

**Spec:** `docs/superpowers/specs/2026-12-21-supplier-login-ca-apply-entry-design.md`

## Global Constraints

- 只改 `apps/supplier-portal-next/src/app/login/page.tsx`、`apps/supplier-portal-next/src/app/globals.css`，新增一个用例文件；接口、共享包、`lib/ca-apply.ts`（在分支 `feat/ca-apply-entry` 上，没合回来）不动。
- 不写内联样式，不加阴影；样式只写进 `globals.css`。这一族规则在样式表里前后有两份（`.lp-register-options`、`.lp-register-option`、`.lp-register-option__copy` 及其 `strong`/`small`，2925 行一带与 4411 行一带），两份一起改，新增的 `.lp-register-option__arrow` 两份里各写一条。
- 用户可见文案：标题逐字「CA办理」；「CA证书」不带空格（术语基线）；不出现网址、端口。
- 读源码用例去注释只用 `src/lib/__tests__/helpers/strip-comments.ts`，样式表用 `src/lib/__tests__/helpers/login-stylesheet.ts` 读；用例文件里不再自己写一份去注释。
- 多会话共用一个工作区：提交只 `git add` 明确路径（`git -C /home/asus/桌面/ERP add <路径>`）；提交前 `git -C /home/asus/桌面/ERP branch --show-current` 确认在 `main`；提交后核对 `git -C /home/asus/桌面/ERP show --stat HEAD`；不推送。工作区里别的会话的未提交改动（`apps/web/**`）不碰。
- 提交信息末尾：`Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 跑命令一律在 `cd /home/asus/桌面/ERP/water-erp` 下。**不在主检出跑 `pnpm verify`**（接口监听树叠着，它会重新生成 Prisma 客户端、触发重启风暴）。
- 走查用无头 Chrome（`--no-proxy-server`、地址用 `localhost`），不登录真实账号，只放行 GET；发往外站的请求一律拦下，不真连四川CA 的网厅；实时通道只关 `/socket.io` 与本机证书助手 36171。

## Review Focus

用例管不到、最容易伤到使用人的六种情形（任务 2 逐步实测）：

1. **手机竖屏 390×844**：登录卡右侧本来就被裁掉一截（既有问题）。第三张卡落在被裁的那一侧——要看还看不看得见、点不点得到，并如实记下。
2. **矮屏 1366×657**（展开后卡片比窗口高）：要滚得到底，三张卡都完整，不横向溢出。
3. **1440×900 与 1920×950**（大屏留白生效）：展开后登录卡的高度与改前一样（757px 一类），默认收起时一个像素都不差。
4. **键盘**：Tab 的顺序是入口文字 → 正式注册 → 临时注册 → CA办理；焦点环完整、没被相邻的卡压住。
5. **点了以后**：新窗口去的是那个网址，本页不动、不发任何请求到本站接口。
6. **换了字体**（Windows 的微软雅黑一类的宋黑）：标题列 51.7px 对四个字 48px，余量只有 3.7px——汉字恒为一个字宽，量不了别的字体，按这个道理记下，不当成量过。

---

### Task 1: 读源码用例（先红）与入口

**Files:**
- Create: `apps/supplier-portal-next/src/lib/__tests__/login-ca-apply-entry.test.ts`
- Modify: `apps/supplier-portal-next/src/app/login/page.tsx`（「首次使用入口」那一段，570–601 行；`lucide-react` 的 import 加 `ArrowUpRight`、`BadgeCheck`）
- Modify: `apps/supplier-portal-next/src/app/globals.css`（两份：2925–2938 行一带、4411–4424 行一带）

**Interfaces:**
- Consumes: `./helpers/strip-comments` 的 `stripComments(src, { keepLines })`；`./helpers/login-stylesheet` 的 `rulesFor(selector)`、`declaration(rule, name)`、`effective(rules, name)`。
- Produces: 页面上 `#lp-register-options` 里第三个入口（`<a className="lp-register-option">`，文字「CA办理」「投标要用，先办CA证书」）；样式类 `.lp-register-option__arrow`（箭头，放在 `.lp-register-option__copy` 这个两列网格的第 2 列第 1 行）。

- [ ] **Step 1: 写会红的用例**

用例文件头上写明来历与设计稿路径。六个用例，名字与断言：

| 用例名 | 断言 |
|---|---|
| 登录页：「CA办理」与正式注册、临时注册在同一个容器里、排在最后，是链接、用同一组类名 | `#lp-register-options` 里面正好三个入口；前两个仍是 `<Link href="/register" …>`、`<Link href="/register-temporary" …>`；第三个以 `<a` 开头、带 `className="lp-register-option"`；容器里没有 `<button` |
| 登录页：「CA办理」去四川CA 在线办证入口，新窗口打开、不带本页的引用 | `href` 逐字等于 `https://bss.scca.com.cn:8092/?p=SSYC#/`（写成 `{SCCA_APPLY_URL}` 且从 `@/lib/ca-apply` 引入也算对）；`target="_blank"`；`rel` 里有 `noopener` 和 `noreferrer` |
| 登录页：「CA办理」的标题按用户原话；说明不带技术细节，「CA证书」不带空格 | `<strong>` 里是「CA办理」；`<small>` 非空、不含网址/端口/`CA 证书`/`U 盾`；入口里的每个图标都带 `aria-hidden="true"` |
| 登录页：入口那一排三列等宽；卡里只有图标和文字两列，箭头不再单独占一列 | `.lp-register-options` 的每份规则 `grid-template-columns` 都是 `repeat(3, minmax(0, 1fr))`（且不止一份）；`.lp-register-option` 的每份规则都是 `30px minmax(0, 1fr)` |
| 登录页：箭头在标题那一行的右端、说明占满文字区；三张卡的箭头带同一个类 | `.lp-register-option__copy` 每份都是 `display: grid`、`minmax(0, 1fr) 12px`；`.lp-register-option__arrow` 在第 2 列第 1 行；`strong` 在第 1 列第 1 行；`small` 占 `1 / -1`；页面里 `className="lp-register-option__arrow"` 正好三处，「CA办理」用的是 `<ArrowUpRight`、另两张是 `<ArrowRight`；每个入口里箭头排在 `<strong>` 之后、`<small>` 之前 |
| 登录页：三张并排后标题放得进一行、说明不超过两行（卡的高度才不变） | 尺寸全从样式表读（卡宽与左右内边距、列数与列间距、卡的内边距与边框、图标列、箭头列与列间距、标题与说明的字号），算出标题列宽与说明列宽；汉字按一个字宽、大写字母按 0.72 个字宽、数字 0.56、空格 0.28 估文字宽；三个入口的标题宽 ≤ 标题列宽，说明按逐字折行不超过两行 |

- [ ] **Step 2: 跑它，确认是红的**

Run: `pnpm --filter supplier-portal-next exec tsx --test src/lib/__tests__/login-ca-apply-entry.test.ts`
Expected: 六条里前面几条红——「容器里应当正好三个入口，实际 2 个」「页面上找不到 `.lp-register-option__arrow` 的规则」一类的断言失败（不是编译错误、不是导入错误）。

- [ ] **Step 3: 页面加第三个入口，箭头挪进文字区**

`login/page.tsx` 那一段：
- 两个 `<Link>` 里把 `<ArrowRight … />` 挪进 `.lp-register-option__copy`、放在 `<strong>` 之后，写成 `<ArrowRight size={12} className="lp-register-option__arrow" aria-hidden="true" />`；「临时注册」的说明写成 `已获邀请，凭 8&nbsp;位邀请码办理`（不断行空格只加在数字和量词之间——整段 73px 超过说明宽 68.7px，两个不断行空格会折成三行）。
- 「临时注册」之后加：

```tsx
<a
  href="https://bss.scca.com.cn:8092/?p=SSYC#/"
  target="_blank"
  rel="noopener noreferrer"
  className="lp-register-option"
>
  <span className="lp-register-option__icon" aria-hidden="true"><BadgeCheck size={17} strokeWidth={1.8} /></span>
  <span className="lp-register-option__copy">
    <strong>CA办理</strong>
    <ArrowUpRight size={12} className="lp-register-option__arrow" aria-hidden="true" />
    <small>投标要用，先办CA证书</small>
  </span>
</a>
```

- 那一段上面的注释改成三个入口的说法，写明网址与分支 `feat/ca-apply-entry` 的 `SCCA_APPLY_URL` 是同一个、合回来后改成引用它。

- [ ] **Step 4: 样式表两份一起改**

每一份里：
- `.lp-register-options`：`repeat(2, …)` → `repeat(3, minmax(0, 1fr))`。
- `.lp-register-option`：`grid-template-columns: 30px minmax(0, 1fr) 14px` → `30px minmax(0, 1fr)`。
- `.lp-register-option__copy`：`{ min-width: 0; }` → `{ min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr) 12px; column-gap: 5px; align-items: center; }`。
- `.lp-register-option__copy strong`：加 `grid-column: 1; grid-row: 1;`。
- `.lp-register-option__copy small`：加 `grid-column: 1 / -1;`。
- 新增 `.lp-register-option__arrow { grid-column: 2; grid-row: 1; }`。
- 两份上面的注释里「两张卡」的说法跟着改。

- [ ] **Step 5: 跑它，确认是绿的；相邻的三个登录页用例照样过**

Run: `pnpm --filter supplier-portal-next exec tsx --test src/lib/__tests__/login-ca-apply-entry.test.ts src/lib/__tests__/login-onboarding-collapsed.test.ts src/lib/__tests__/login-tall-screen-spacing.test.ts src/lib/__tests__/login-input-autofill.test.ts`
Expected: 全部通过。

- [ ] **Step 6: 提交**

```bash
git -C /home/asus/桌面/ERP add water-erp/apps/supplier-portal-next/src/lib/__tests__/login-ca-apply-entry.test.ts water-erp/apps/supplier-portal-next/src/app/login/page.tsx water-erp/apps/supplier-portal-next/src/app/globals.css
git -C /home/asus/桌面/ERP commit
```

提交说明：`feat(supplier): 登录页「首次使用此平台？」里加「CA办理」入口，三张并排（2026-12-21 用户提出）`。

---

### Task 2: 闸与走查

**Files:**
- Modify: 本计划文末追加「执行记录」「终审记录」。

- [ ] **Step 1: 闸**

在 `cd /home/asus/桌面/ERP/water-erp` 下逐条跑，都要过：

| 命令 | 看什么 |
|---|---|
| `pnpm --filter supplier-portal-next exec tsc --noEmit` | 没有类型错误 |
| `pnpm --filter supplier-portal-next test` | 全量通过（已知偶发：`src/utils/__tests__/crypto-engine.test.ts`「错钥 → error 帧」，红了单独重跑三遍确认） |
| `bash scripts/check-cgzxui-redcards.sh --ci` | 红牌 0 |
| `bash scripts/copy-lint.sh --ci` | 文案巡检过 |
| `node scripts/check-hand-class-color.mjs --ci` | 手写类上的颜色工具类 0 新增 |

- [ ] **Step 2: 走查（Review Focus 六条逐条实测）**

无头 Chrome 打开 `http://localhost:3004/login`，键盘展开那一段，逐条量、截图，结果记进文末「执行记录」：改前改后卡片高度、三张卡的位置与尺寸、标题是不是一行、说明是不是两行、焦点环、新窗口的网址（外站请求拦下后看新页面的地址）。

- [ ] **Step 3: 终审与收尾**

整套提交过一遍终审（`code-reviewer.md`）；Critical/Important 当场修（先红后绿），Minor 记进「终审记录」留给用户定。

- [ ] **Step 4: 提交文档**

```bash
git -C /home/asus/桌面/ERP add water-erp/docs/superpowers/specs/2026-12-21-supplier-login-ca-apply-entry-design.md water-erp/docs/superpowers/plans/2026-12-21-supplier-login-ca-apply-entry.md
git -C /home/asus/桌面/ERP commit
```

---

## 执行记录

**任务 1**（提交 `a73d3b1e3`）：用例先红后绿——7 条里 6 红（第 4、5、7 条红在版式与尺寸账上，第 1–3 条红在「容器里只有 2 个入口」上，1 条绿是自带折行算法的自测）。两处与计划的偏差已记进账本：`&nbsp;` 只加在数字和量词之间（计划写了两处，照写会多一行）；用例多一条折行算法自测。19 条登录页相关用例全绿。

**任务 2 走查**（无头 Chrome，外站请求全部拦在本机、未真连四川CA）：

| 视口 | 结果 |
|---|---|
| 1440×900（大屏留白生效） | 默认收起卡高 675 → 展开后 757，与改前一样；三张卡各 127×70，标题一行（18px）、说明两行；Tab 顺序 入口 → 正式注册 → 临时注册 → CA办理，三链接焦点环 3px；点「CA办理」新窗口地址逐字 `https://bss.scca.com.cn:8092/?p=SSYC#/`（`?p=SSYC#/` 原样带着），本页不动、无任何非 GET 接口请求 |
| 1920×950 | 同 1440×900，卡高 757 |
| 1366×657（矮屏） | 滚到底后三张卡完整在视口内，无横向溢出 |
| 390×844（手机竖屏） | 无横向溢出；「CA办理」卡右 56px 被裁（可见 71/127）——登录卡右侧被裁约 88px 是既有问题（用户已知、未裁决），现在被裁的是第三张卡，前两张注册卡完整可见 |

**2026-12-21 晚间用户改文案**：「CA办理」的说明改成「办理平台专用四川CA数字证书」（用户原文）——10 个字仍是两行（办理平台专用／四川CA数字证书），卡高不变；「四川」两个字包成不断行（`whitespace-nowrap`，不包会断成「办理平台专用四／川CA数字证书」）。用例第 3 条钉住原文与这个包法，浏览器复量过（70px、两行）。

**换字体**（Review Focus 6）：标题列 51.7px 对四个字 48px，余量 3.7px。汉字一个字恒为一个字宽，换字体改不了这个比例——这条是道理上的保证，没有（也量不了）逐字体实测。

## 终审记录

（2026-12-21 终审代理：**0 Critical / 0 Important / 7 Minor，总评 Ready**。Critical/Important 没有；Minor 不进修复，逐条处置如下）

- **Minor 1（不修，转告）**：安全响应头设计稿（`docs/superpowers/specs/2026-12-21-portal-security-response-headers-design.md`）写「HSTS 有效期与接口下发的相同（一年）」——接口 helmet 的默认 HSTS 是 180 天（15552000 秒），不是一年；门户自己这条规则才是一年（31536000 秒）。那是另一个会话的文档，只转告用户、没动。
- **Minor 2（已改）**：设计稿没提 390 竖屏下被裁的是「CA办理」卡——设计稿补了一句，把「被裁的是第三张卡」随既有问题留给用户裁。
- **Minor 3（记录）**：用例 `optionsInner()` 靠「第一个 `</div>`」取容器内容——容器里加嵌套 div 的合法改动会让用例以「实际 2 个」的误导信息红掉（不会静默绿），注释已写明假设。接受。
- **Minor 4（记录）**：用例锁定精确 JSX 形态（属性顺序、逐字图标标签）——格式化/属性重排会红；本仓库读源码用例的既定代价，且所有绕过写法都只红不绿。
- **Minor 5（已改）**：计划 Task 1 Step 3 的代码片段仍写着两个 `&nbsp;`（照抄会折成三行）——已改成一个，与执行记录一致。
- **Minor 6（不修，留待定）**：读屏听不出会开新窗口——「↗」对读屏隐藏、链接名不含提示。要不要加 sr-only「（新窗口打开）」由用户定。
- **Minor 7（记录）**：尺寸账只读不带条件的规则——将来在媒体块里改卡宽/左右内边距会静默漏检；当前媒体块只动上下内边距，无风险。留一行提醒（即本条）。

**排除不评的（我的裁定，各一条理由）**：样式表两份规则的既存分叉（border/背景，后写的赢——改动前就有，本次同步改了相同声明，不属本计划）；分支 `feat/ca-apply-entry` 合回与 CLAUDE.md 改口（另一会话的活，只核了「网址相同」属实）；390×844 登录卡右裁 88px 根治（用户已知未裁定的既有问题）；矮屏入口文字对比度掉 4.5:1 以下（既有设计记录的已知限制）；安全响应头文档其余内容（前一会话已终审，只核了新句事实面）。
