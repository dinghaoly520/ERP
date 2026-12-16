# 审计第 6 处·评审修复（走查与代码审查查出的 6 条）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把第 6 处（账号与密码审批）在同日代码审查与浏览器走查里查出的 6 条问题修掉——3 条本批引入、3 条原有——每条都先有会红的用例，再在私有栈上复验。

**Architecture:** 全部落在现有分支 `worktree-audit-batch1-06-account-password` 上，零迁移、零新接口。后端四处：验证码核销改成一段 Redis 原子脚本、发码冷却先占位；六个审批口把「待审→终态」的写入当闸、生效动作与闸同事务；本人可撤回自己的申请；预留手机查重抽成一个应用层检查、接到五个调用点。前端三处：通知页处理窗在角色没取到前不定界面；安全审批里自己那一行出「撤回」（通知页处理窗同口径）；并发输家那一行自动移出列表。

**Tech Stack:** NestJS 11 + Prisma（交互式事务、带条件的 `updateMany`）、Redis 7 Lua（ioredis `eval`、`SET … NX`）、Next.js 16 + React 19；jest（接口）、node:test 读源码用例（工作台）。

**Spec:** `water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md` §3.6；上一轮计划与执行记录 `water-erp/docs/superpowers/plans/2026-12-14-audit-batch1-06-account-password-approval.md`。

## 2026-12-15 按实际代码复审（相对上一版的改动）

- **基点**：远端 main 仍是 `ba560943c`；本地 main 到了 `b13bcc3fd`（领先 15 个提交，带一条 Prisma 迁移），没有动本计划涉及的任何文件，也没动依赖清单。
- **改法不变、三处细节订正**：①批准重置的提示显示 `undefined`——前端封装的类型里本来就写着 `requestedUsername`，是接口没回；维持「接口补回这一项」，另把拒绝封装的类型里多写的一项去掉。②并发审批的闸放在事务第一步（先占住申请行，再改账号），没抢到时账号完全不动。③手机号查重按落库的同一个字符串算盲索引，不去空格——接口的手机号字段只有 `@IsString()`，落库本身不归一（页面提交前去了空格）。
- **现有用例受影响的范围逐个核过**：接口单测里四个造假库的帮手（`mkApprove`、`mkSvc` 连同一处内联覆盖、`mkReview`、`mkChange`）和一处断言要改；`auth.service.update-profile.spec.ts` 的假库补一个 `findFirst`；账号管理那份单测不用改；本批 e2e 夹具的手机号互不相同，别的 e2e 套件不打这五个入口。
- **新增三处范围（不要可以砍）**：(a) 通知页处理窗里管理员自己提的资料变更也只出「撤回」——否则那里还留着点了会 403 的「通过」；(b) 并发审批的输家那一行从列表里移出；(c) e2e 多几条——万能码并发提交只成一次、真实验证码核销、没有供应商档案的内部账号占用的手机号也算占用。
- **规范要跟着改**：§3.6 第 2 条「admin 不能审自己账号的申请」在允许本人撤回后不再准确，口径 1 获批时一并改写并注明修订日期。

## 需要你裁定的口径

| # | 口径 | 建议 | 备选 |
|---|---|---|---|
| 1 | 管理员自己提的申请（改密、资料变更、忘记密码重置）关不掉——与供应商撤回投标、撤回注册无关 | **本人可以撤回**：走现有的「拒绝」口（三个拒绝口对本人放行，备注「本人撤回」，不给自己发通知）；「批准」照旧 403。**只有管理员有这个入口**——安全审批里自己那一行、通知页处理窗里自己提的资料变更都只出「撤回」。审批权不变：仍是你 2026-11-24 定的全由管理员审；供应商忘记密码的重置申请照旧由管理员或归属公司的领导、员工审。员工没有撤回入口，只能重新提交一条把旧的顶掉，否则等管理员处理 | 让员工也能撤回：加专门的撤回接口和 :3005 个人中心的按钮，工作量约两倍。供应商的忘记密码申请提的时候人登不进来，要撤回得再验一次预留手机上的验证码，另算 |
| 2 | 并发审批输家的回包 | 400 `ALREADY_REVIEWED`「该申请已处理」——与现在处理一条已办申请的回包一致；页面同时把这一行移出列表 | 409 |
| 3 | 预留手机查重的范围与口径 | 接到**四个写入口、五个调用点**（账号新增、账号编辑、`PATCH /auth/me`、资料变更的提交与批准）。别的账号占用即拒（409 `PHONE_ALREADY_USED`）；**没有供应商档案的内部账号占用也算占用**；撤回／驳回的供应商壳不算（与注册查重、2026-11-30 裁定同口径）；未激活、冻结的账号算占用。存量重复的手机不受影响——账号管理编辑回填的是掩码，原样保存不触发查重；`PATCH /auth/me` 没有页面在用（管理员直调接口的通道），原样再交一个库里已被别的账号占着的号码会被拦，提示属实 | 只接走查点名的三个入口（会漏掉「资料变更批准时落库」） |
| 4 | 验证码原子化的范围 | 只改忘记密码这一处；注册、手机登录里同款写法另票 | 一并改（动到生产注册链路，要单独走查） |
| 5 | 小项 | 全部另票，已入记忆（「审计第 6 处评审遗留小项」）；本轮只同步本批新增口径到 CLAUDE.md 与规范 §3.6，不改那两处过时文档 | — |

**已知限制（不在本轮）：** 应用层查重拦得住页面操作，拦不住同一瞬间并发写同一个手机号。库里 `User.phoneIdx` 现在是普通索引（`schema.prisma` 标了唯一，迁移 `20261015120000` 因存量一组重复值把唯一化推迟了）；根治是订正存量后加唯一索引，另票。Task 6 带一条上线前的只读核对语句。

## Global Constraints

- 实现仍在隔离工作区 `.claude/worktrees/audit-batch1-06-account-password`、同一分支上做；不 `git add -A`，不自动合入、不自动推送。
- 应用与 e2e 只在私有栈上起（库 `water_erp_e2e_a06`、Redis `water-erp-redis-e2e-a06`、桶 `water-erp-e2e-a06`、接口 :4099、工作台 :3305、供应商门户 :3404），短信通道必须是 `console`；绝不动开发库与常驻开发链。
- 提交信息末尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 按钮文案：把数据重新读一遍的按钮叫「刷新」，不叫「重试」；失败说明走 `userFacingMessage`，不直接拼 `e.message`。
- 异常文案不带内部枚举名、表名、字段名、环境变量名（`exception-copy.spec.ts` 兜底）。
- 审计里永不进口令与口令哈希；手机、邮箱只记「改了／清空」，不记值。
- 收尾跑 `pnpm verify`（全程 `TZ=UTC`，脚本自带）。
- 通知页源码里 `function HandleModal(` 与 `const TONE_VAR: Record<string, string> = {` 是读源码用例的定位锚点，改处理窗时保留。
- 审计明细的键与值不得出现 `password`、`hash`、`vault`、「口令」「密码」（「六个审批动作都留审计」用例逐字匹配）——本人撤回的标记用 `selfWithdrawn`。
- 面板里 `isLegacyResetRequest(request) && (`、`{LEGACY_RESET_BADGE}`、`{LEGACY_RESET_BADGE_TITLE}` 这几段被 `reset-request-provenance.test.ts` 钉着，原样保留。
- 读源码的用例：接口侧去注释一律经 `apps/api/test/helpers/strip-comments`，工作台经本门户的 `src/lib/__tests__/helpers/strip-comments`，不自己写。

## Review Focus

1. 管理员在通知页点开自己提的资料变更：只出「撤回」，没有点了会 403 的「通过」（Task 4 读源码用例）。
2. 手机号被一个没有供应商档案的内部账号占着：也算占用（Task 5 e2e）。
3. `/auth/me` 一直不回：处理窗只给「关闭」，不出告知件、不出「标记已办」、不拉列表（Task 1）。
4. 冷却占位后短信网关失败：验证码与当日计数回滚、冷却保留（Task 2）。
5. 同一申请一批准一拒绝同时到：终态只有一个，账号口令与终态一致（Task 3 e2e）。

---

## 准备：重建私有栈

- [ ] 按 `local-e2e-isolated-harness-seed-gotchas` 主题文件「2026-12-15 二次」的配方重建私有栈（工作区 `apps/api/.env` 换成真·私有文件；迁移重放；`node dist/main.js` 起 :4099；`next dev` 起 :3305、:3404）。起栈时记下开发 `.env` 的指纹当对照值。
- [ ] 自报核三样：`pg_stat_activity` 只有 `water_erp_e2e_a06`；日志里短信只有 `[ConsoleSmsProvider]`；接口进程的 Prisma 客户端真实路径在工作区内。
- [ ] 这份私有 `.env` 留到全量验证跑完再拆——`pnpm verify` 生成 Prisma 客户端时要读库地址（CI 也是先写 `.env` 再生成）。

---

### Task 1：通知页处理窗——角色没取到前不定界面（本批引入）

**Files:**
- Modify: `water-erp/apps/web/src/lib/notification-review-access.ts`
- Modify: `water-erp/apps/web/src/app/(main)/notifications/page.tsx`（`fetchCurrentUser` 那个 effect、`isOrgScope`、`<HandleModal>`、`HandleModal`）
- Test: `water-erp/apps/web/src/lib/notification-review-access.test.ts`

**Interfaces:**
- Produces: `type RoleState = { status: "loading" } | { status: "failed" } | { status: "ready"; role: string; id: string }`（`id` 给 Task 4 判「是不是本人提的」）；`type ReviewWindowMode = "review" | "admin-only" | "role-loading" | "role-failed" | "none"`；`reviewWindowMode(type, roleState): ReviewWindowMode`；两句文案常量 `ROLE_LOADING_TEXT`、`ROLE_FAILED_TEXT`。`notificationReviewAccess` 删除（唯一调用方是这个页面）。
- 口径：只有 admin 能审的类型在角色没取到时给 `role-loading`／`role-failed`；谁都能审的类型不看角色，直接 `review`。

- [ ] **Step 1: 写会红的用例**（`notification-review-access.test.ts`）
  - `reviewWindowMode` 表：`PROFILE_CHANGE_PENDING` 配 loading／failed／ready+admin／ready+leader → `role-loading`／`role-failed`／`review`／`admin-only`；`USER_REGISTRATION_PENDING`、`SUPPLIER_PENDING` 配任意状态 → `review`；其余类型 → `none`。
  - 读源码四条：① 处理窗拉列表的 effect 依赖是 `[item.type, supplierId, linkRequestId, isApproval]`；② 底栏结构是 `{isApproval ? (` … `) : roleUnknown ? (` … `) : (`，且「标记已办」在最后一个分支里（对上 Review Focus 3：角色没定下来时没有任何可点的动作）；③ 页面把角色状态传给处理窗：`<HandleModal item={handleItem} onClose={() => setHandleItem(null)} onDone={() => { setHandleItem(null); load(); }} roleState={roleState} onReloadRole={reloadRole} />`；④ 取角色失败落 `failed`：`.catch(() => setRoleState({ status: "failed" }))`；`reloadRole` 一进来先置 `loading`。
- [ ] **Step 2: 跑红**：`pnpm --filter web test` → 新用例失败（函数不存在、依赖数组里没有 `isApproval`）。
- [ ] **Step 3: 实现**
  - `notification-review-access.ts`：按 Interfaces 改写；`ADMIN_ONLY_REVIEW_NOTE`、`ADMIN_ONLY_REVIEW_TYPES`、`REVIEWABLE_TYPES` 不动。
  - 页面：`roleState` 状态；进页面那一次取角色写成异步自调函数、不在效果里同步置 `loading`（初始态就是 `loading`，仓库里已有同款先例，免一条 `react-hooks/set-state-in-effect` 警告）；「刷新」用的 `reloadRole` 先置 `loading` 再取，失败落 `failed`。`isOrgScope` 只在 ready 时按角色判（操作历史开窗时角色早就到了，行为不变）。`<HandleModal>` 多传两个属性。
  - `HandleModal`：`const mode = reviewWindowMode(item.type, roleState)`，`isApproval`／`adminOnly`／`roleUnknown` 都从 `mode` 来；effect 依赖加 `isApproval`；`roleUnknown` 时正文出「正在确认」或失败说明（失败时给「刷新」按钮，调 `onReloadRole`），底栏只有「关闭」（失败时多一个「刷新」）。
- [ ] **Step 4: 跑绿**：`pnpm --filter web test` → 全过。
- [ ] **Step 5: 提交** `fix(web): 通知页处理窗——角色没取到前不定界面，取到后重新拉列表`

---

### Task 2：忘记密码验证码——核销与计数原子化、发码冷却先占位（本批引入）

**Files:**
- Modify: `water-erp/apps/api/src/verification/verification.service.ts`（`sendPasswordResetCode`、`verifyPasswordResetCode`）
- Test: `water-erp/apps/api/src/verification/password-reset-code.spec.ts`
- Test (e2e): `water-erp/apps/api/test/audit-b1-06-account-password-approval.e2e-spec.ts`

**Interfaces:**
- Produces: `RESET_CODE_VERIFY_SCRIPT`（模块级常量，入参 `KEYS[1]`＝验证码键、`ARGV[1]`＝用户填的码、`ARGV[2]`＝最多连错次数；返回 `1`＝核销成功，`-2`＝没有在途验证码（含记录读不出来），`-1`＝连错次数用完已作废，其余正整数＝已错次数）；`EXISTS_AND_DELETE_SCRIPT`（只在非生产的万能码分支用）。脚本写成与键无关的通用形态，注册、手机登录以后可以照接。
- `sendPasswordResetCode` 的签名与返回值不变；`verifyPasswordResetCode` 抛出的三个业务码不变（`CODE_EXPIRED`／`ATTEMPTS_EXCEEDED`／`CODE_INVALID`）。

- [ ] **Step 1: 写会红的用例**
  - 单测（假 Redis 补 `SET … NX`／`PX` 与新脚本的模拟，模拟与上面的返回值契约一致；模拟只是让单测能跑，脚本本身对不对由 e2e 证明——私有栈与 CI 都是真 Redis）：
    - 读源码两条：① `sendPasswordResetCode` 里冷却键用 `NX` 占位，位置在动当日计数之前，且不再有「先查冷却键」的 `get`；② `verifyPasswordResetCode` 函数体里没有 `record.attempts += 1`、没有对验证码键的 `set(` 回写，核销只经 `RESET_CODE_VERIFY_SCRIPT`。
    - 行为：「占位失败时不查当日计数、不发短信」；「输错后验证码的剩余时间不变」（假时钟拨 100 秒后输错，TTL 约 200 而不是 300）；「记录读不出来 → 验证码已过期，不抛解析错误」；现有「短信失败：回滚验证码与当日计数」用例保持通过，并加断言「冷却键还在」（对上 Review Focus 4）。顺序调用的结果都不变，现有用例照旧过。
  - e2e（真 Redis；发码与提交两个口各限 5 次/分/IP，现有 `publicPost` 每次换一个来源 IP——加一个「指定来源 IP 发请求」的小帮手）：
    ①「同一账号并发发码 5 次（同一个来源 IP）：短信只发 1 条、当日计数是 1、冷却键在」——数短信钉在通道那一层（审批服务手里那个 `verificationService` 的 `sms.send`），不数 `sendPasswordResetCode`（发码不等短信回包，五个请求都会调到它）；用 `eventually` 等后台那次发码落定再数。
    ②「并发 5 个错码（来源 IP 甲）：验证码作废；之后正确的码（来源 IP 乙）也提交不了」——真码从 `sms.send` 的入参里取。
    ③「真实验证码核销成功一次，同一个码再用失败」；④「万能码并发提交两次：一次 201、一次 400」。
- [ ] **Step 2: 跑红**：`pnpm --filter api test -- password-reset-code` → 新用例失败；私有栈上跑 e2e → ①②④ 失败（当日计数 5；错码之后验证码还在；万能码两次都成）。
- [ ] **Step 3: 实现**
  - `sendPasswordResetCode`：第一步 `set(冷却键, '1', 'EX', COOLDOWN_TTL, 'NX')`，没拿到就回 `{ sent: false, reason: 'cooldown' }`；后面的当日计数、写码、发短信、失败回滚都不动（冷却保留）。到当日上限时冷却键不删（对外仍是同一句）。
  - `verifyPasswordResetCode`：一次 `eval(RESET_CODE_VERIFY_SCRIPT, 1, key, code, String(MAX_ATTEMPTS))`，按返回值抛对应业务码；脚本里记错用 `PTTL`＋`SET … PX` 保留剩余时间，`PTTL<=0` 或记录读不出来直接删。万能码分支改用 `EXISTS_AND_DELETE_SCRIPT`。
  - `COMPARE_AND_DELETE_SCRIPT` 留给注册、手机登录（另票）。
- [ ] **Step 4: 跑绿**：单测全过；私有栈 e2e 四条新用例通过；重跑 `probe-code-race.cjs` → 并发 5 个错码后验证码作废、并发发码 5 次只到 1 条短信。
- [ ] **Step 5: 提交** `fix(verification): 忘记密码验证码核销与计数原子化，发码冷却先占位`

---

### Task 3：审批口防重复处理；批准重置的回包带账号名（原有）

**Files:**
- Modify: `water-erp/apps/api/src/auth/password-requests.service.ts`（`approveChange`、`rejectChange`、`approveReset`、`rejectReset`、`approveProfileChange`、`rejectProfileChange`）
- Modify: `water-erp/apps/web/src/lib/api/auth.ts`（`rejectPasswordResetRequest` 的返回类型去掉接口不回的 `requestedUsername`）
- Modify: `water-erp/apps/web/src/components/admin/password-requests-panel.tsx`（回包是 `ALREADY_REVIEWED` 时把这一行移出列表；批准重置的提示留一个兜底）
- Test: `water-erp/apps/api/src/auth/password-requests.spec.ts`、`water-erp/apps/api/test/audit-b1-06-account-password-approval.e2e-spec.ts`、`water-erp/apps/web/src/lib/password-requests-review.test.ts`（新建，读面板源码）

**Interfaces:**
- 保留现有前置检查与业务码（`NOT_FOUND`、`ALREADY_REVIEWED`、自审、`NO_MATCHED_USER`、`NO_REQUESTED_PASSWORD`、两个入口的口径守卫），顺序不变。
- Produces（类内私有）：`claimReview(table, id, data)`——`updateMany({ where: { id, status: 'PENDING' }, data })`，`count === 0` 抛 400 `ALREADY_REVIEWED`「该申请已处理」。
- 批准三类：闸在交互式事务的第一步——`this.prisma.$transaction(async (tx) => { await this.claimReview(tx.<申请表>, id, 终态); await tx.user.update(…); })`。没抢到时账号没动，通知、待办消解、审计都不做；抢到之后这三样在提交之后做。资料变更批准里的公司归一（`resolveCompanyRecord`）仍在闸之前（按名字建档，重复调用无副作用）。
- 拒绝三类：先过 `claimReview`（不开事务），之后才是通知、待办消解、审计。
- 回包由入参拼出，形状不变：改密／资料的批准 `{ id, status, reviewedAt }`（资料另带 `username`）、拒绝 `{ id, status, reviewedAt, decisionNote }`；重置的批准 `{ id, status, reviewedById, reviewedAt, requestedUsername }`，拒绝 `{ id, status, reviewedAt, decisionNote }`。

- [ ] **Step 1: 写会红的用例**
  - 单测：每个方法一条「闸没抢到 → `ALREADY_REVIEWED`，不改账号、不发通知、不落审计」（假库的 `updateMany` 回 `{ count: 0 }`——旧代码走 `update` 会放行，用例因此是红的）；「抢到闸才改账号」；「批准重置的回包带 `requestedUsername`」；「闸抢到后通知抛错：审批结果不变、审计照写、通知只有一次」。
    现有用例要动的只有五处：`mkApprove`、`mkSvc`（连同它那一处内联覆盖）、`mkReview`、`mkChange` 四个帮手的假库补 `$transaction`（回调拿到的就是同一个假库）与三个申请表的 `updateMany`（回 `{ count: 1 }`）；「reject 供应商重置申请」那条里的 `update` 断言改成 `updateMany`、条件里有 `status: 'PENDING'`。
  - e2e：①「同一申请并发批准两次：一次 201、一次 400 `ALREADY_REVIEWED`；审计一条、申请人通知一条」；②「并发一批准一拒绝：终态只有一个，账号口令与终态一致」（对上 Review Focus 5）。
  - 工作台（读面板源码两条）：回包业务码是 `ALREADY_REVIEWED` 时调了移出列表那一句；批准重置的提示在回包没有账号名时退到行里的 `requestedUsername`。
- [ ] **Step 2: 跑红**：`pnpm --filter api test -- password-requests` → 新用例失败；私有栈 e2e → 两条新用例失败（两次都 201）；`pnpm --filter web test` → 新用例失败。
- [ ] **Step 3: 实现**：按 Interfaces 改六个方法；面板两处小改。
- [ ] **Step 4: 跑绿**：单测全过；e2e 两条通过；浏览器重跑 `dbg-reset-toast` → 提示里是账号名而不是 `undefined`；重跑 `probe-double-approve` → 一次成功一次「已处理」。
- [ ] **Step 5: 提交** `fix(auth): 审批口防重复处理——终态写入带条件做闸，生效动作同事务；批准重置回包带账号名`

---

### Task 4：本人可以撤回自己提交的申请（本批引入）

**Files:**
- Create: `water-erp/apps/web/src/lib/password-request-withdraw.ts`（「这一行是不是本人提的」与三句文案）
- Modify: `water-erp/apps/api/src/auth/password-requests.service.ts`（三个拒绝方法；`assertNotSelfReview` 改名 `assertNotSelfApproval`，只留在三个批准方法里）
- Modify: `water-erp/apps/web/src/components/admin/password-requests-panel.tsx`
- Modify: `water-erp/apps/web/src/app/(main)/notifications/page.tsx`（`HandleModal` 里资料变更列表的行带上申请人 id）
- Test: `water-erp/apps/api/src/auth/password-requests.spec.ts`、`water-erp/apps/api/test/audit-b1-06-account-password-approval.e2e-spec.ts`、`water-erp/apps/web/src/lib/password-request-withdraw.test.ts`（新建）

**Interfaces:**
- Consumes：Task 1 的 `RoleState`（`ready` 带账号 id）、Task 3 的 `claimReview`。
- 后端口径：三个**批准**口对本人照旧 403 `SELF_APPROVAL_FORBIDDEN`；三个**拒绝**口对本人放行。本人拒绝时：没填理由 → 备注落「本人撤回」；填了 → 理由原样保留；不给申请人（也就是自己）发通知；待办消解照做；审计照写，明细多一项 `selfWithdrawn: true`。
- 前端：`isOwnPasswordRequest(row, myId)`——改密、资料两段看 `row.user?.id`，重置那段看 `row.matchedUser?.id`。文案常量 `WITHDRAW_NOTE`（「本人撤回」）、`WITHDRAW_TITLE`（「撤回申请」）、`WITHDRAW_DONE`（「已撤回你提交的申请。」）。自己那一行只出「撤回」，点了先过确认框，确认后调对应的拒绝接口并带 `WITHDRAW_NOTE`。
- 范围：安全审批面板三段列表＋通知页处理窗的资料变更列表（选中的是本人提的就只出「关闭」「撤回」）。只有管理员有这个入口。
- `loadRequests` 里那句走不到的 leader 判断不动（小项另票）。

- [ ] **Step 1: 写会红的用例**
  - 单测：「审批人不能审自己账号的申请」只留三条批准用例（仍 403，断言 `updateMany` 与 `user.update` 都没被调）；新 describe「本人可以撤回自己提交的申请」——三个拒绝口各两条：不填理由 → `REJECTED`、备注「本人撤回」、没有通知、审计明细带 `selfWithdrawn`；填了理由 → 理由保留。加「别人拒绝照旧发通知、明细没有 `selfWithdrawn`」。
  - e2e：两条自审用例改成「自己批 403、口令或资料不变；自己撤回成功、申请关闭、没有给自己发通知、有一条审计」；加「自己账号的忘记密码申请：自己批 403、自己撤回成功」（给管理员夹具一个预留手机）；「自审被拒后没有留下审批留痕」改成只针对自批。
  - 工作台：`isOwnPasswordRequest` 表（三段行、是本人／不是本人／`matchedUser` 为空）；读面板源码——三段列表里自己那一行走「撤回」、不出「批准／通过／拒绝」，撤回调的拒绝接口带 `WITHDRAW_NOTE`，确认框标题是 `WITHDRAW_TITLE`；读通知页源码——资料变更列表的行带申请人 id，选中的是本人提的时底栏只有「关闭」「撤回」（对上 Review Focus 1）。
- [ ] **Step 2: 跑红**：三个套件各自失败。
- [ ] **Step 3: 实现**：后端按口径改；面板里把 `fetchCurrentUser()` 的账号 id 存下来，三段列表按 `isOwnPasswordRequest` 分支；通知页处理窗按同一个判法分支。
- [ ] **Step 4: 跑绿**：单测、e2e、工作台用例全过；浏览器走一遍「管理员在个人中心提改密申请 → 安全审批里自己那一行点撤回 → 行消失、库里是已拒绝、审计在、没有给自己发通知」，再走一遍通知页那条。
- [ ] **Step 5: 提交** `feat(auth): 本人可撤回自己提交的申请（批准仍禁止自审）`

---

### Task 5：预留手机查重接到五个调用点（原有）

**Files:**
- Create: `water-erp/apps/api/src/auth/phone-uniqueness.util.ts`
- Modify: `water-erp/apps/api/src/auth/account-admin.controller.ts`（`create`、`update`）
- Modify: `water-erp/apps/api/src/auth/auth.service.ts`（`updateProfile` 及两处注释）
- Modify: `water-erp/apps/api/src/auth/password-requests.service.ts`（`submitProfileChange`、`approveProfileChange`）
- Test: `water-erp/apps/api/src/auth/phone-uniqueness.util.spec.ts`、`account-admin.controller.spec.ts`、`auth.service.update-profile.spec.ts`、`password-requests.spec.ts`、`water-erp/apps/api/test/audit-b1-06-account-password-approval.e2e-spec.ts`

**Interfaces:**
- Produces: `assertPhoneNotUsed(prisma, phone, excludeUserId?, message?)`——按落库用的同一个字符串算盲索引（不去空格、不做格式归一），查别的账号，命中抛 409 `{ error: message, code: 'PHONE_ALREADY_USED' }`（`message` 缺省「该手机号已被其他账号使用」）；空手机号不查。查的条件：同盲索引、不是 `excludeUserId`、且（没有供应商档案，或供应商不在撤回／驳回状态）——写成显式的 `OR: [{ supplier: null }, { supplier: { status: { notIn: […] } } }]`，不照抄现有几处的 `supplier: { isNot: {…} }`（它对「没有供应商档案的账号」算不算占用没有实测过）。
- 调用点：账号新增（掩码处理之后）、账号编辑（排除自己）、`PATCH /auth/me`（排除自己）、资料变更提交（申请里有手机且非空时，排除自己；在自动关闭旧申请之前）、资料变更批准（落库前再查一次，排除申请人；在闸之前，被占用时申请仍是待审，提示「该手机号已被其他账号占用，无法通过这条申请，请驳回」）。
- `updateProfile` 里现有的 `P2002 → PHONE_ALREADY_USED` 保留当第二道；两处注释改成实情（库里是普通索引，唯一化迁移推迟，靠应用层查重）。

- [ ] **Step 1: 写会红的用例**
  - `phone-uniqueness.util.spec.ts`：命中抛 409；不命中放行；排除自己；查的条件形状（显式 `OR`，没有 `isNot`）；空手机号不查；带空格的号码按原字符串算索引；读源码绊线——三个文件里 `assertPhoneNotUsed(` 的调用数（控制器 ≥2、`auth.service` ≥1、`password-requests.service` ≥2）。
  - 控制器：新增、编辑填了别人在用的手机号 → 409；编辑时原样保存自己的手机号 → 放行；手机号留空 → 不查。（现有假库都带 `findFirst`，不用改。）
  - `updateProfile`：同上两条（假库 `mk` 补 `user.findFirst`）。
  - `password-requests`：提交时手机号已被占用 → 409、不建申请、旧的待审申请没被关；批准时手机号已被别人占用 → 409、闸没走、申请仍是待审。
  - e2e：五个调用点各一条 → 409 `PHONE_ALREADY_USED`；「手机号被一个没有供应商档案的内部账号占着 → 409」（对上 Review Focus 2）；「手机号只被一个已驳回的供应商壳占着 → 放行」。
- [ ] **Step 2: 跑红**：各套件失败（现在都是放行）。
- [ ] **Step 3: 实现**：新建 util，接到五个调用点。
- [ ] **Step 4: 跑绿**：单测、e2e 全过；浏览器重跑账号管理那一幕 → 之前不过的 2 项通过（弹窗不关、写明原因）。
- [ ] **Step 5: 提交** `fix(auth): 预留手机查重接到五个调用点（应用层软约束）`

---

### Task 6：文档同步与整体验证

**Files:**
- Modify: `CLAUDE.md`（经 Bash 改）：安全审批一段补四句——本人可撤回（只有管理员有入口）、审批口防重复处理、预留手机查重是应用层软约束（新增写 `User.phone` 的入口必须调 `assertPhoneNotUsed`）、忘记密码验证码核销是一段原子脚本且冷却先占位；通知页处理窗口径一句。
- Modify: `water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md` §3.6 第 2 条与验收里「admin 不能审自己账号的申请」——改成「不能批准；可以通过拒绝口撤回本人提交的申请」，注明 2026-12-15 修订。
- Modify: 本文件末尾「执行记录」。

- [ ] **Step 1**: 提交本计划 `docs(plan): 审计第 6 处——评审修复计划`（实施前）。
- [ ] **Step 2**: 全量验证 `pnpm verify`（`TZ=UTC`，脚本自带）全绿；`build:api` 退出码 0。
- [ ] **Step 3**: 私有栈 e2e：`audit-b1-06-account-password-approval` 与 `auth` 两个套件全过，本机时区与 `TZ=UTC` 各跑一遍。
- [ ] **Step 4**: 浏览器复验四幕（账号管理 22/22、安全审批与通知页、供应商门户 24/24、工作台忘记密码 18/18）＋三个探针（角色回包慢、并发发码与错码、并发连批）；短信只有控制台桩。
- [ ] **Step 5**: 上线前只读核对语句（记进小项⑥，不在私有栈上跑）：
  ```sql
  SELECT "phoneIdx", count(*) AS n FROM "User"
  WHERE "phoneIdx" IS NOT NULL AND "phoneIdx" <> ''
  GROUP BY 1 HAVING count(*) > 1;
  ```
- [ ] **Step 6**: 顺手核实、只记结论不改代码：现有四处手机查重用的 `supplier: { isNot: {…} }` 在真库上对「没有供应商档案的账号」算不算占用——私有栈上各查一次，结论写进记忆小项⑥。
- [ ] **Step 7**: 拆私有栈并核对；更新记忆；给结论与合入／推送的选项。

## 执行记录

2026-12-15，原生执行（用户「1按推荐，234按建议，直接开干」）。进度账是临时件（`.superpowers/sdd/` 下本计划的目录），终审通过后删除；结论都记在这里。

**提交**（分支 `worktree-audit-batch1-06-account-password`，基点＝远端 main `ba560943c`；没有迁移）

| 提交 | 内容 |
|---|---|
| `af52269e2` | 本计划（按实际代码复审后的版本） |
| `6ff980bf7` | 任务 1：通知页处理窗——角色没取到前不定界面 |
| `2a891fa63` | 任务 2：忘记密码验证码——核销与计错改成一段原子脚本，发码冷却先占位 |
| `82969678f` | 任务 3：审批口防重复处理；批准重置的回包带账号名 |
| `170c7b93a` | 任务 4：本人可以撤回自己提交的申请（批准仍禁止自审） |
| `2af71cccc` | 任务 5：预留手机查重接到五个调用点 |
| `37cfead62` | 任务 6 走查补修：工作台的请求通道带上业务码（见下面两条里的第一条） |
| `ecc6f0c40` | 终审修复：拒绝资料变更的理由没送到后端（见下面第二条） |
| （文档提交） | 任务 6 文档：`CLAUDE.md`、规范 §3.6、本节（含终审结论） |

**验证数字**（终版代码，头 `ecc6f0c40`；其后只有文档提交）

- 接口：`pnpm verify`（`TZ=UTC`）30 步全绿——接口单测 483 套件 7388 项、接口与八个门户的类型检查、接口 lint、五道闸、各门户与共享包的 node:test；`pnpm build:api` 退出码 0。接口代码自任务 5（`2af71cccc`）之后没再动。
- 私有栈 e2e（隔离库与 Redis，不碰开发库）：`audit-b1-06-account-password-approval` 38/38、`auth` 20/20，本机时区与 `TZ=UTC` 各跑一遍（终版代码上重跑过）。
- 工作台：node:test 543 项 539 过、0 不过、4 跳过；tsc 0；eslint 0 错误（改动文件里的警告与改前逐条相同）；copy-lint 通过。
- 浏览器复验（私有栈，另起一轮夹具；短信只有控制台桩——接口日志 26 条桩、真实通道 0 行）：四幕 101/101——工作台忘记密码 18、账号管理 22、安全审批与通知页 37、供应商门户 24；四个探针 32/32——角色回包慢 4、个人中心填了别人在用的手机号 7、拒绝理由与本人撤回 9、两个人同时审批 12；白名单外写请求 0、页面异常 0。
- 只打接口的探针：并发发码与错码 7 条行为核对全过（同一账号并发发码 5 次只发 1 条短信、当日额度只占 1 次；并发 4 个错码记满 4 次；第 5 次作废；作废后正确的码也被拒；正确核销 200 且一次性消费）。

**先红后绿与变异核对**（每条修复都先看过红；行为用例的红是「模块不存在」时另做变异核对）

| 任务 | 旧代码上的红 | 变异核对 |
|---|---|---|
| 1 处理窗不定界面 | 读源码用例红（「处理窗拿到角色状态和重新取角色的入口」等断言） | — |
| 2 验证码原子化 | 单测 7 项；e2e 实况——同一账号并发发码发出 5 条短信、5 个并发错码只记 2 次、万能码成了 2 次（正确的码那一路旧代码已是原子脚本，绿＝现状刻画） | — |
| 3 并发审批 | 单测 15 项、e2e 两项都是 `[201, 201]`、工作台读源码 3 项 | 去掉业务码判断、调换账号名回退顺序，各被抓到 |
| 4 本人撤回 | 单测 6 项与 e2e 3 项撤回回 403、工作台读源码 4 项 | 7 个（按钮分支互换、不传本人账号编号、撤回不带固定备注、确认框被取消仍继续、先调接口后确认等），全部被抓到 |
| 5 手机查重 | 空壳实现上 util 9 项、三个调用点套件 10 项、旧代码 e2e 4 项（该拦的四处都回了 200／201） | 9 个（去掉供应商状态条件、不排除本人、先去空格再算索引、空白号也查、空号不拦、批准的查重挪到闸之后等），全部被抓到，源文件按字节还原 |
| 终审 拒绝理由的键名 | 新增用例红（抓到的请求体是 `{"note":"理由丙"}`）；私有栈上对照——旧写法回 201、落库的理由是空 | — |
| 6 请求通道带业务码 | 新增 3 段里 2 段红（抛出的错是普通 `Error`、业务码为 undefined）；网络报错那段旧代码就过，留作护栏 | — |

**走查与终审补出来的两条（重要，已修）**

工作台「这条申请已被处理，已从待审列表移出」的分流在浏览器里从来不触发：审批走的是 `apps/web/src/lib/api/auth.ts` 的请求通道，它把一切报错包成不带业务码的普通 `Error`，`isAlreadyReviewed` 恒判否——两个人同时审批，后到的那个红字报错、这一行留在待审列表里。任务 3 的用例只拿手工造的 `ApiError` 试判法、再按正则核面板接线，拦不住请求层丢码。修法：`parseJsonResponse` 的 JSON 错误体改经 `@water-erp/client` 的 `toApiError` 构造，`requestJson` 对 `ApiError` 只换中文消息、状态码与业务码照带；补了三段走真实请求函数（替换 fetch 回包）的用例，先红后绿。教训记进了 `CLAUDE.md`：按业务码分流的用例要走真实请求函数。

**拒绝资料变更的理由没送到后端（存量，终审查出，`ecc6f0c40`）。** 工作台 `rejectProfileChange` 的请求体写成 `{ note }`，接口收的是 `decisionNote`，被全局校验管道的 whitelist 剥掉——管理员填的理由从来到不了后端：申请人收到的通知不带理由、审计里的原因是空；本轮新增的本人撤回正走这个函数，此前靠后端「本人、没填理由」的回退才落成「本人撤回」。修法一行：键名改成 `decisionNote`；`auth.test.ts` 补一段抓请求体的用例（三个拒绝函数填的理由都要带出去），先红后绿；浏览器复验 9/9（请求体、落库、审计原因、申请人通知都带着理由；本人撤回不受影响）。同文件其余带请求体的写请求逐个对过接口字段名，只有这一处不对。

**裁定里要你知道的几条**（全量见结案汇报）

- 任务 2 的原子脚本返回值：`0`＝成功、正整数＝已错次数、`-1` 用完、`-2` 没有在途码——计划里写的「1＝成功」与「第 1 次输错」撞值。
- 面板上本人提交的行除「撤回」外加一枚「本人提交」标记；通知页处理窗的撤回也先过确认框。
- 「空手机号不查」按去掉首尾空白后为空判。
- 探针与走查脚本的几处适配只影响脚本（个人中心的「基本资料与安全」是弹窗、重置审批的审计按申请人账号名挂资源、短信条数的期望值笔误）。

**上线**

- 接口与 :3005 同批部署，先接口后工作台。新门户配旧接口时本人撤回会 403；旧门户配新接口一切照旧，只是没有撤回入口、「已被处理」仍按红字提示。没有迁移，不需要数据订正。
- 上线前在生产库跑一次只读核对，结果只记不改：
  ```sql
  SELECT "phoneIdx", count(*) AS n FROM "User"
  WHERE "phoneIdx" IS NOT NULL AND "phoneIdx" <> ''
  GROUP BY 1 HAVING count(*) > 1;
  ```
  查的是「同一个手机号被几个账号占用」。有结果＝存量有串号，这次修复不回填、也不动存量（查重是应用层软约束，`User.phoneIdx` 在库里只有普通索引）；逐组核实后在「phoneIdx 唯一化」那张票里订正，订正清零才能加唯一索引。
- 顺手数一下「升级前提交、至今仍待审」的资料变更申请里手机号还是明文的：批准时 `openPii` 严格拆封会 500（存量行为，本轮没引入）。有的话驳回、让申请人重提（私有库上 0 行）：
  ```sql
  SELECT count(*) FROM "ProfileChangeRequest"
  WHERE status = 'PENDING' AND payload->>'phone' IS NOT NULL
    AND position('sm1:' in payload->>'phone') <> 1;
  ```
- `isNot` 与显式 `OR` 两种写法只在 PostgreSQL（私有库）上对过，结果一致；金仓上没验，上线后抽一个「没有供应商档案的账号」与一个「已驳回的供应商壳」各试一次改手机号即可。

**没修、另票的小项**

- 通知页处理窗里，申请已被别人办掉时仍是红字提示接口那句话（「该申请已处理」），不移行、不刷新列表——不误导。
- 批准类事务的加锁顺序（申请行 → 账号行）与删账号级联（账号行 → 申请行）相反：同一账号一边删号、一边批它的申请，极小概率死锁，数据库会回滚其中一方，原子性不受影响。
- 终审的次要项（都没改）：手机查重排在按名字建档与部门查找之后（同时填新公司名和别人的手机号，会先建出一条本来就会建的公司记录再被拦）；发码里第二次设置冷却键是旧句、纯冗余；核销脚本对没有有效期的在途键归类不准（写键的入口恒带有效期，走不到）；领导登录时安全审批面板仍去拉只有管理员能调的列表、403 被吞成空态。
- 专家门户写手机号的两处（`expert.service.ts` 的 `confirmContact`、`updateProfile`）没接手机查重——在本轮裁定圈定的五个调用点之外，另票。

**终审**

另起一个全新上下文的评审者，范围 `9c375c0c7..750e42f07`（8 个提交、23 个文件），逐任务三遍读完；相关单测在工作区实跑（接口五份 262/262、工作台四份 46/46），文案巡检与手写类颜色两道闸实跑通过；e2e 按约束没跑、只读了用例（执行时在私有栈上实跑，终版代码上又跑了一遍）。结论「修完再合」：严重 0、重要 1、次要 5。

- 重要 1 条已修（`ecc6f0c40`，见上面第二条）：先红后绿，私有栈上接口层对照与浏览器复验都过。
- 次要 5 条都没改，记在上面「没修、另票的小项」。
- 评审者列了 9 条「考虑过但没有判」的，逐条裁定、都维持原样：①专家门户两处写手机号没接查重——另票；②注册审核只许 admin 与 leader、通知页处理窗不看角色——这种通知只发给 admin 与 leader，员工走不到；③拒绝忘记密码申请不通知申请人——另票；④手机号在接口层没有格式校验——裁定 3 已接受；⑤批准升级前的明文资料变更申请会 500——下一行基点就有同款抛法，上线前核对语句见「上线」；⑥发码接口的查库耗时可被用来探账号是否存在——既有设计，有限流；⑦批准类事务与删账号级联的加锁顺序相反——极小概率死锁；⑧超过当日上限后仍占 60 秒冷却、计数继续加——计划明写、对外响应一致；⑨e2e 没跑——见上。


