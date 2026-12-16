# 审计第 6 处·评审修复遗留小项（7 条）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把评审修复收口时记下没修的 7 条小项修掉——实际是 6 件（第 2、7 条是同一件），每条先有会红的用例，再在私有栈上复验。另加干跑时新发现的三条（Task 6～8，2026-12-16 你说「新发现拉进这份计划」）。

**Architecture:** 接在分支 `worktree-audit-batch1-06-account-password`（头 `dbc42329c`）上做，零迁移、零新接口、零新页面。接口三处：两处手机查重挪到按名字建档之前；验证码核销脚本把「没有有效期的在途码」归到过期、发码去掉一句冗余的冷却键写入；删账号事务先删本人提的申请行，与三个批准事务同一个加锁顺序。工作台两处：安全审批面板去掉走不到的领导分支；通知页处理窗里申请已被别人办掉时与面板同口径。并进来的三条都在接口：一份认得出真死锁的共用判法（公告那把「死锁转 409」的锁接上它）；出口闸对 Prisma 没归类的错误不再按「有没有汉字」放行；专家库「清空名单」的事务与删账号、批准事务同一个加锁顺序（用的是删账号那份清单）。

**Tech Stack:** NestJS 11 + Prisma（交互式事务、级联删除）、Redis 7 Lua、Next.js 16 + React 19；jest（接口单测；e2e 用真库真 Redis）、node:test 读源码用例（工作台）。

**Spec:** `water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md` §3.6。这一批没有单独的规范条目，依据是评审修复计划「执行记录·没修、另票的小项」（`water-erp/docs/superpowers/plans/2026-12-15-audit-batch1-06-review-fix-pass.md`）与终审报告的次要项 M-1～M-5。

## 2026-12-16 按实际代码核实（七条各自的实情）

结案汇报里的 7 条对着分支头 `dbc42329c` 逐条核过，有三条当时的说法不准，以这里为准：

| # | 结案汇报里的说法 | 按代码核出来的实情 | 任务 |
|---|---|---|---|
| 1 | 批准事务与删账号的加锁顺序相反 | 属实，但只在改密、资料变更两个批准事务上：它们先占申请行、再改账号；删号是先锁账号行、再级联到申请行。忘记密码那个批准事务不受影响（删号对它是先断「匹配到本人」的链、再删账号行，顺序本来就一致） | Task 3 |
| 2、7 | 通知页处理窗里申请已被别人办掉时仍是红字、不移行 | 属实，两条是同一件。处理窗 `act()` 的 catch 只红字提示接口那句话，没有面板的「已处理」分流 | Task 5 |
| 3 | 手机查重排在按名字建档与部门查找之后 | 只有编辑账号、`PATCH /auth/me` 两处是这样；账号新增、资料变更的提交与批准三处本来就是查重在先 | Task 1 |
| 4 | 发码里第二次设置冷却键是冗余的旧句 | 属实（占位那句在动当日计数之前，第二句只是把计时起点挪后几毫秒） | Task 2 |
| 5 | 核销脚本对没有有效期的在途键归类不准 | 属实。对外响应看不出区别（提交口把验证码类错误归成同一句 `CODE_INVALID_OR_EXPIRED`），是服务层的归类 | Task 2 |
| 6 | 领导登录时安全审批面板仍拉三个列表、403 被吞成空态 | **页面上走不到**：父页面 `AccountManagementPanel` 对非管理员先拦（`if (currentUser !== "admin")` 在渲染子面板之前），上一轮走查实测领导直达只看到「当前账号不是管理员」、零个管理接口调用。面板里留着的是一段走不到的领导分支 | Task 4 |

## 口径（2026-12-16 你已确认：四条都按「建议」一栏做，备选留档）

| # | 口径 | 建议 | 备选 |
|---|---|---|---|
| 1 | 加锁顺序怎么改 | **改删号事务**：删账号行之前，先把本人提的改密、资料变更申请显式删掉——它们本来随账号级联删除，终态不变，只是把加锁顺序摆成与批准事务一致的「申请行 → 账号行」。三个批准事务不动（刚过终审与并发 e2e） | 改批准事务（先锁账号行再占申请行）：要动三个刚验过的事务，且忘记密码那条会反过来与删号冲突 |
| 2 | 没有有效期的在途验证码 | **一律按过期处理**：输对的码也不认，记录删掉。写键的入口恒带有效期，走到这里说明记录不对劲 | 只改输错那一路的归类，输对的码照常放行 |
| 3 | 通知页处理窗里申请已被别人办掉 | **与安全审批面板同口径**：窗内这一行移出、蓝字「这条申请已被处理，已从待审列表移出。」、窗口留着——窗里别的待审项接着办；列表空了显示现成的「当前没有待处理项（可能已被其他审批人处理）」 | 关窗并刷新通知列表：少一次点击，但窗里别的待审项得重新点开 |
| 4 | 在哪条分支上做 | **接在当前分支上做**：七条改的都是这条分支刚动过的文件，合入时一起变基、重验一次 | 等这批合入后另起分支：要再建一次私有栈、再跑一轮全量验证 |

**2026-12-16 并进来的三条（你说「新发现拉进这份计划」；干跑时记在「新发现」里、原打算另票）：**

| # | 干跑新发现 | 实情 | 任务 |
|---|---|---|---|
| 1 | 公告「死锁转 409」的先例认不出真死锁 | `runInProjectRowLock` 只判 `e?.code === 'P2034'`，用例是造的错误对象；私有库上真撞出来的是另外两种形态 | Task 6 |
| 2 | 出口闸按「有没有汉字」放行 Prisma 的原始报错 | `describeException`、`userFacingReason` 对 `PrismaClientUnknownRequestError` 没有专门一支；本机路径里的「桌面」让它整段对外 | Task 7 |
| 3 | 专家库「清空名单」与批准事务同款加锁顺序 | `clearExpertRoster` 先删账号行、再级联到申请行；三个批准事务都是先占申请行 | Task 8 |

原来收尾的那一件（浏览器复验、全量验证、文档）顺延成 Task 9。

**不做（说明理由）：**

- 删账号、批准申请这两条路撞上别的死锁时把 500 换成 409「请重试」——不做：口径 1 选的是只把加锁顺序摆正，摆正之后这两条路上已知的死锁源头没了。判法 Task 6 有了，哪天要加，各补一句 catch 就行。
- 放宽领导进安全审批面板——不做。三类申请只有管理员能审是你 2026-11-24 的裁定，Task 4 只是把面板自己的判法改成与接口一致。
- 开发万能码那一路（`SMS_DEBUG_BYPASS`，非生产才认）不看有效期——不做：只在开发与测试环境认万能码，生产不进这条路。
- e2e「九个端点」那一段，资料变更拒绝的请求体写的是 `{ note: 'e2e' }`（真的键是 `decisionNote`）——留着：只用在一条 403 用例里（角色守卫先拒，走不到校验管道），不影响判定。
- `userFacingReason` 对「已知码的 Prisma 错误」也还是按有没有汉字判（原始消息是英文时回兜底；消息里带汉字的情形这次没查到会出现的路径）——不动，只收 Prisma 没归类的这一种。
- 专家门户两处手机查重、注册与手机登录的验证码同款写法、通知入口五处等其余小项——仍另票，不在本计划。

## Global Constraints

- 仍在隔离工作区 `.claude/worktrees/audit-batch1-06-account-password`、同一分支上做；不 `git add -A`，不自动合入、不自动推送。
- 应用与 e2e 只在私有栈上起（库 `water_erp_e2e_a06`、Redis `water-erp-redis-e2e-a06`、桶 `water-erp-e2e-a06`、接口 :4099、工作台 :3305；供应商门户代码不动，终版浏览器复验时为第四幕临时起 :3404），短信通道必须是 `console`；绝不动开发库与常驻开发链。起栈时记下开发 `.env` 的指纹当对照值。
- 提交信息末尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 读源码的用例：接口侧去注释一律经 `apps/api/test/helpers/strip-comments`，工作台经本门户的 `src/lib/__tests__/helpers/strip-comments`，不自己写。
- 接口单测在 `water-erp/apps/api` 下用 `./node_modules/.bin/jest <spec>`；工作台用 `./node_modules/.bin/tsx --test <文件>`。
- e2e 夹具手机号用没人用过的号——现有用例占着 `13900001061`～`13900001081` 里的 18 个和 `13900001099`，本计划的新号 `13900001082` 归 Task 2、`13900001083` 归 Task 1，同一个号不能给两组夹具；用例里自己开的数据库事务必须走完（提交或回滚），不留悬挂事务占连接。
- 通知页源码里 `function HandleModal(`、`const TONE_VAR: Record<string, string> = {` 是读源码用例的定位锚点；`<HandleModal item={handleItem} onClose={() => setHandleItem(null)} onDone={() => { setHandleItem(null); load(); }} roleState={roleState} onReloadRole={reloadRole} />` 这一行逐字不变（被 `notification-review-access.test.ts` 钉着）。
- 「这条申请已被处理，已从待审列表移出。」只有 `ALREADY_REVIEWED_TEXT` 一处出字；页面不自己拼业务码字面量。
- 收尾跑 `pnpm verify`（全程 `TZ=UTC`，脚本自带）。
- e2e 里 `eventually(probe, ok, what)` 等不到时会把最后一次探测结果 `JSON.stringify` 进报错——探测函数交回带 `bigint` 的行，报错自己先抛「Do not know how to serialize a BigInt」，把真正的原因盖住。探测函数一律交回数字或字符串。
- supertest 的请求是惰性的：没接 `.then`、没 `await` 就不会发出去。要「先发出去、晚点再看结果」的请求写成 `request(…).…then((res) => res)`，结果另存。
- 用例与实现按任务切在 `/tmp/e2e-harness-audit06/dry/patches.py`（`t1_tests`、`t1_impl`……锚点对不上会直接报错；`restore` 把 12 个文件还原到分支头）。执行时照下面的步骤手写或用它落位都行，先后次序不变：先落用例、看它红，再落实现、看它绿。Task 6～8 是干跑之后并进来的，不在 `patches.py` 里，照步骤手写。
- **e2e 里造真死锁，谁被回滚**：每个等锁的事务只查一次环——开始等锁满 `deadlock_timeout`（默认 1 秒）时查，查到环的那一边被中止；先等的一边过 1 秒时环还没成，之后不再查（私有库 PostgreSQL 16.14 实测，后等的一边隔 1.5 秒、2.6 秒才开等，被中止的都是它）。所以：
  - 要被测的一方**一定**被中止（修完之后还要撞出死锁的用例，Task 6）：让另一方先等，并且等满 1.5 秒之后被测的一方才去等——与机器快慢无关。
  - 只要求「旧代码上会撞、新代码上不撞」的用例（Task 3、Task 8）：照 Task 3 的写法——被测的一方先等，等到它真的在等锁（`pg_stat_activity`）再放行另一边；旧代码上被中止的是它（放行在 1 秒之内），新代码上根本不成环。
- 新的 e2e 文件自带环境护栏与轮询函数：`assertIsolatedEnvironment`、`eventually` 每个 e2e 文件各有一份，没有共用的；起整套应用的文件收尾断开连接池（`prisma.$disconnect()`）。
- 出口闸的口径（CLAUDE.md「报错出口约定」）不变：业务异常消息含中文才透传；Task 7 只是把 Prisma 没归类的错误从「普通 Error」那一支里拿出来，不让它走到按汉字判的那一道。

## Review Focus

1. 编辑账号时同时填新公司名和别人的手机号：回 409，公司表不多出记录（Task 1 e2e）。
2. Redis 里一条没有有效期的验证码记录，用户输的是对的码：也按过期处理，不放行（Task 2 e2e）。
3. 删掉那句冗余的冷却键写入之后，短信网关失败：冷却仍在，验证码与当日计数回滚（Task 2：现有用例「短信发送失败 → 回滚…」已断言冷却保留，改后必须照旧绿）。
4. 批准改密、批准资料变更停在「占了申请行、还没改账号」时删这个账号：两边都不被数据库判成死锁，删号照常成功（两种申请各一条，Task 3 e2e）。
5. 通知页处理窗里只剩一条待审、被别人办掉后本人点「撤回」：这一行移出、显示「当前没有待处理项」、蓝字说明、窗口不关（Task 5 浏览器探针）。
6. 公告那把锁里真撞上死锁（临界区里的模型查询、原生查询两种）：回 409 `TX_CONFLICT`「操作与其他请求冲突，请重试」，不是 500；外部事务照常提交，这一边先写的没落下（Task 6 e2e）。
7. 原始报错里的源码路径带汉字（本机工作区在「桌面」下）与不带汉字（生产容器的 `/app`）两种：对外都是同一句通用话；放进 200 响应或落库字段的失败原因也不取原始报错（Task 7 单测与 e2e）。
8. 批准忘记密码停在「占了申请行、还没改账号」时清空这个专家：清空照常成功，忘记密码申请留着、「匹配到本人」的链断开（Task 8 e2e）。

---

## 准备：重建私有栈

- [ ] 按 `local-e2e-isolated-harness-seed-gotchas`「2026-12-15 晚」一节的配方重建（脚本在 `/tmp/e2e-harness-audit06/`：`migrate.sh`、`seed.sh`、`start-stack.sh`；工作区 `apps/api/.env` 换成真·私有文件）。
  - 2026-12-16 干跑重建时走的是一条龙 `dry/stack-up.sh`（建库、Redis 容器、桶 → `dry/make-private-env.py` 落私有 `.env` → `migrate.sh --execute` → `selfcheck.cjs`），再 `seed.sh`；单测与 e2e 不需要接口和门户进程，浏览器探针才要（`dry/start-two.sh` 只起接口 :4099 与工作台 :3305）。
- [ ] 自报核三样：`pg_stat_activity` 只有 `water_erp_e2e_a06`；日志里短信只有 `[ConsoleSmsProvider]`；接口进程的 Prisma 客户端真实路径在工作区内。
- [ ] 跑一遍基线：e2e `audit-b1-06-account-password-approval` 38/38、`auth` 20/20，确认起点干净。

---

### Task 1：手机查重挪到按名字建档之前（第 3 条）

**Files:**
- Modify: `water-erp/apps/api/src/auth/account-admin.controller.ts`（`update`）
- Modify: `water-erp/apps/api/src/auth/auth.service.ts`（`updateProfile`）
- Test: `water-erp/apps/api/src/auth/account-admin.controller.spec.ts`（「预留手机查重」那一段）
- Test: `water-erp/apps/api/src/auth/auth.service.update-profile.spec.ts`
- Test: `water-erp/apps/api/test/audit-b1-06-account-password-approval.e2e-spec.ts`（「预留手机查重：五个写入口」那一段）

**口径：** 只读校验先做完，再按名字建档。各入口原有的报错先后不变——账号不存在仍先回 404、`PATCH /auth/me` 的部门不存在仍先回 404。

- [ ] **Step 1: 写会红的用例**
  - `account-admin.controller.spec.ts`，describe「AccountAdminController — 预留手机查重」里加：
    ```ts
    it('编辑时同时填新公司名和别人的手机号 → 先查重 409，不按名字建出公司记录', async () => {
      prisma.user.findFirst.mockResolvedValue({ id: 'u-other' });
      const resolve = jest.fn().mockResolvedValue({ id: 'c-new', name: '一家新公司' });
      (controller as unknown as { companyScope: { resolveCompanyRecord: unknown } }).companyScope.resolveCompanyRecord = resolve;

      const err: any = await controller.update('u1', { company: '一家新公司', phone: '13800138000' }, ADMIN).catch((e: unknown) => e);

      expect(err.getResponse()).toEqual(TAKEN);
      expect(resolve).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    });
    ```
  - `auth.service.update-profile.spec.ts`，describe「AuthService.updateProfile 预留手机查重」里加两条（引入里补 `NotFoundException`）：
    ```ts
    it('同时填新公司名和别人的手机号 → 先查重 409，不按名字建出公司记录', async () => {
      const update = echoUpdate();
      const { service } = mk(update, { id: 'u-other' });
      const resolve = jest.fn().mockResolvedValue({ id: 'c9', name: '一家新公司' });
      (service as unknown as { companyScope: unknown }).companyScope = { resolveCompanyRecord: resolve };

      const err: unknown = await service.updateProfile('u1', { phone: '13900139000', company: '一家新公司' } as UpdateProfileDto).catch((e: unknown) => e);

      expect((err as ConflictException).getResponse()).toEqual(TAKEN);
      expect(resolve).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it('护栏：部门不存在仍先回 404（只读校验的先后不变）', async () => {
      const update = echoUpdate();
      const { service, prisma } = mk(update);
      prisma.department.findUnique.mockResolvedValue(null);

      const err: unknown = await service.updateProfile('u1', { departmentId: 'no-dept', phone: '13900139000' } as UpdateProfileDto).catch((e: unknown) => e);

      expect((err as NotFoundException).getStatus()).toBe(404);
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
    });
    ```
  - e2e，describe「预留手机查重：五个写入口」的末尾加两条（放在最后：这一段前面的用例共用 `targetId`）：
    ```ts
    /** 下面两条建出来的公司名字带这个前缀，用完按前缀清（清理函数只认甲、乙两家公司） */
    const COMPANY_MARK = 'E2E-A06-查重之后才建档';
    const companiesNamed = () => prisma.company.count({ where: { name: { startsWith: COMPANY_MARK } } });
    const dropCompanies = () => prisma.company.deleteMany({ where: { name: { startsWith: COMPANY_MARK } } });

    // 2026-12-16 评审遗留小项：查重排在按名字建档之前——此前会先建出一条公司记录再被拦下
    it('编辑账号时同时填新公司名和别人的手机号 → 409，不按名字建出公司记录；换成没人用的号才建档', async () => {
      const ownId = await mkUser(`${PREFIX}phone-with-company`, 'staff');
      const before = await companiesNamed();
      try {
        const blocked = await api().patch(`/api/auth/admin/accounts/${ownId}`).set(as(adminCookie))
          .send({ company: `${COMPANY_MARK}甲`, phone: HOLDER_PHONE });
        expect({ status: blocked.status, code: blocked.body.code }).toEqual({ status: 409, code: 'PHONE_ALREADY_USED' });
        expect(await companiesNamed()).toBe(before);

        const ok = await api().patch(`/api/auth/admin/accounts/${ownId}`).set(as(adminCookie))
          .send({ company: `${COMPANY_MARK}甲`, phone: '13900001083' });
        expect(ok.status).toBe(200);
        expect(await companiesNamed()).toBe(before + 1);
      } finally {
        await prisma.user.delete({ where: { id: ownId } }); // 先删账号：公司记录还被它引用着
        await dropCompanies();
      }
    });

    // 清理也要放进 finally：跑红的那一次（先建档后被拦）会把公司记录留在库里
    it('PATCH /auth/me 同时填新公司名和别人的手机号 → 409，不按名字建出公司记录', async () => {
      const me = await prisma.user.findUniqueOrThrow({ where: { id: adminId }, select: { companyId: true } });
      const before = await companiesNamed();
      try {
        const blocked = await api().patch('/api/auth/me').set(as(adminCookie)).send({ company: `${COMPANY_MARK}乙`, phone: HOLDER_PHONE });

        expect({ status: blocked.status, code: blocked.body.code }).toEqual({ status: 409, code: 'PHONE_ALREADY_USED' });
        expect(await companiesNamed()).toBe(before);
      } finally {
        expect((await prisma.user.findUniqueOrThrow({ where: { id: adminId }, select: { companyId: true } })).companyId).toBe(me.companyId);
        await dropCompanies(); // 回归时（先建档后被拦）管理员并没有挂到这条公司上，直接按前缀清
      }
    });
    ```
- [ ] **Step 2: 跑红**
  - Run: `./node_modules/.bin/jest src/auth/account-admin.controller.spec.ts src/auth/auth.service.update-profile.spec.ts` → 两条新用例红在 `expect(resolve).not.toHaveBeenCalled()`（旧代码先建档）；护栏那条绿。
  - Run（私有栈）: `./node_modules/.bin/jest --config test/jest-e2e.json audit-b1-06 -t '不按名字建出公司记录'` → 两条红在公司记录数多了 1。
- [ ] **Step 3: 实现**
  - `account-admin.controller.ts` 的 `update`：顺序改成 取现状（404）→ 掩码回声剔除（连注释）→ `assertPhoneNotUsed` → `resolveCompanyRecord` → 写库；查重那行的注释补一句「排在按名字建档之前——同时填新公司名和别人的手机号时，不然会先建出一条公司记录再被拦下」。
  - `auth.service.ts` 的 `updateProfile`：`assertPhoneNotUsed` 连注释挪到「改公司全链路联动」那段之前（部门查找留在最前）。
- [ ] **Step 4: 跑绿**：Step 2 的两个命令全过，整份 e2e 40/40；`./node_modules/.bin/tsc --noEmit -p tsconfig.json` 0。
- [ ] **Step 5: 提交** `fix(auth): 手机查重挪到按名字建档之前——同时填新公司名和别人的手机号不再先建出公司记录`

---

### Task 2：忘记密码验证码两处（第 4、5 条）

**Files:**
- Modify: `water-erp/apps/api/src/verification/verification.service.ts`（`RESET_CODE_VERIFY_SCRIPT`、`sendPasswordResetCode`）
- Test: `water-erp/apps/api/src/verification/password-reset-code.spec.ts`
- Test: `water-erp/apps/api/test/audit-b1-06-account-password-approval.e2e-spec.ts`（「忘记密码验证码：同刻并发（真 Redis）」那一段）

**说明：** 单测里的假 Redis 只是模拟——它能跑绿不代表脚本对；脚本本身由 e2e 在真 Redis 上证明。

- [ ] **Step 1: 写会红的用例**
  - 读源码那一段：
    - 「发码：冷却键先占位…」用例里加一行：`expect(body.split('this.redis.set(this.resetCooldownKey(userId)').length - 1).toBe(1); // 冷却键只写这一次（占位）`
    - 加一条：
      ```ts
      it('核销脚本：在途验证码没有有效期时按过期处理（返回 -2），不归到「连错用完」', () => {
        const start = source.indexOf('const RESET_CODE_VERIFY_SCRIPT = `');
        const script = source.slice(start, source.indexOf('`;', start));
        expect(script.length).toBeGreaterThan(200); // 对照：真的切到了脚本正文

        expect(script).toContain("local ttl = redis.call('PTTL', KEYS[1])\nif ttl <= 0 then\n  redis.call('DEL', KEYS[1])\n  return -2\nend");
        expect(script.indexOf('if ttl <= 0 then')).toBeLessThan(script.indexOf('if record.code == ARGV[1] then'));
        expect(script).not.toContain('or ttl <= 0');
      });
      ```
    - 假 Redis 的 `evalResetCodeVerify` 跟着契约改：解析出记录之后先判 `entry.expiresAt === null` → 删键、回 `-2`，再比码；记错分支去掉 `|| entry.expiresAt === null`。
    - 核销那一段加一条行为用例「在途验证码没有有效期：输对的码也按已过期处理，记录清掉」（不带过期时间 `redis.set(CODE_KEY, JSON.stringify({ code: '135790', phone: PHONE_A, attempts: 0 }))`，输 `135790` → `CODE_EXPIRED`，键没了）。
  - e2e：`RACE` 表加一项 `ttl: { username: \`${PREFIX}race-ttl\`, phone: '13900001082' }`；`beforeAll` 里 `ids` 的初值跟着补一项 `ttl: ''`（它是 `Record<keyof typeof RACE, string>`，少一项类型检查就红 TS2741，整套 e2e 跑不起来）；加一条：
    ```ts
    it('Redis 里躺着一条没有有效期的验证码记录：输对的码也按过期处理，记录清掉', async () => {
      const verifier = (app.get(PasswordRequestsService) as unknown as { verificationService: VerificationService }).verificationService;
      const record = JSON.stringify({ code: '135790', phone: RACE.ttl.phone, attempts: 0 });

      await redis().set(codeKey(ids.ttl), record); // 故意不带过期时间——写键的入口恒带，这条模拟记录不对劲
      await expect(verifier.verifyPasswordResetCode(ids.ttl, '000000')).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
      expect(await redis().exists(codeKey(ids.ttl))).toBe(0);

      await redis().set(codeKey(ids.ttl), record);
      await expect(verifier.verifyPasswordResetCode(ids.ttl, '135790')).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
      expect(await redis().exists(codeKey(ids.ttl))).toBe(0);
    });
    ```
- [ ] **Step 2: 跑红**
  - Run: `./node_modules/.bin/jest src/verification/password-reset-code.spec.ts` → 读源码两条红（冷却键写了两次；脚本里 `-1` 与 `ttl <= 0` 同在一支），2 不过 27 过。新加的行为用例这时是绿的——假 Redis 已按新契约改过，服务层对 `-2` 的归类本来就有；它是护栏，脚本对不对由 e2e 证。
  - Run（私有栈）: `./node_modules/.bin/jest --config test/jest-e2e.json audit-b1-06 -t '没有有效期的验证码记录'` → 红在第一段：抛的是 `ATTEMPTS_EXCEEDED`（第一段的断言就失败，走不到「对的码被放行」那一段）。
- [ ] **Step 3: 实现**
  - 脚本：解码成功之后先看有效期——`local ttl = redis.call('PTTL', KEYS[1])`，`if ttl <= 0 then redis.call('DEL', KEYS[1]) return -2 end`，放在比码之前；记错分支只留 `if attempts >= tonumber(ARGV[2]) then`。脚本上方的注释把 `-2` 补全：「没有在途验证码（含记录读不出来、在途键没有有效期——写键的入口恒带有效期，走到了按过期处理，对的码也不认）」。
  - `sendPasswordResetCode`：删掉写验证码之后那句 `await this.redis.set(this.resetCooldownKey(userId), '1', 'EX', COOLDOWN_TTL);`。
- [ ] **Step 4: 跑绿**：Step 2 的两个命令全过（单测 29/29；e2e 这一段原 4 条照旧绿、5/5，整份 41/41（Task 1 之后的 40 条加新增 1 条）；单测「短信发送失败 → 回滚…」那条断言了冷却保留，也照旧绿）。
- [ ] **Step 5: 提交** `fix(verification): 忘记密码验证码——没有有效期的在途码按过期处理，去掉冗余的冷却键重置`

---

### Task 3：删账号与批准申请同一个加锁顺序（第 1 条）

**Files:**
- Modify: `water-erp/apps/api/src/auth/account-delete-guard.util.ts`（新清单 `DELETE_BEFORE_ACCOUNT_REFS`）
- Modify: `water-erp/apps/api/src/auth/account-admin.controller.ts`（`remove`）
- Test: `water-erp/apps/api/src/auth/account-admin.controller.spec.ts`（与 Task 1 同文件、不同段落）
- Test: `water-erp/apps/api/test/audit-b1-06-account-password-approval.e2e-spec.ts`（「删账号」那一段）

**Interfaces:**
- Produces: `export const DELETE_BEFORE_ACCOUNT_REFS: readonly UserRef[] = [{ model: 'passwordChangeRequest', field: 'userId' }, { model: 'profileChangeRequest', field: 'userId' }]`——删号事务在删账号行之前先显式删掉的申请行。它是 `PERSONAL_CASCADE_REFS` 的子集，不是第四张登记表（覆盖 schema 的那条绊线不把它算进去）。

- [ ] **Step 1: 写会红的用例**
  - `account-admin.controller.spec.ts`，describe「删号：先查业务数据，再断审计链」：
    - `beforeEach` 给事务桩补两个方法（照 `tx.passwordResetRequest.updateMany` 的写法，记进 `order`）：`tx.passwordChangeRequest.deleteMany`、`tx.profileChangeRequest.deleteMany`，都回 `{ count: 0 }`。
    - 「只有个人数据与审计记录的账号 → …」期望的 `order` 最前面加两项：`['passwordChangeRequest.deleteMany', { where: { userId: 'u1' } }]`、`['profileChangeRequest.deleteMany', { where: { userId: 'u1' } }]`。
    - `it.each` 那条（有业务数据 → 409）补两句：两个 `deleteMany` 都没被调（拦下时一条申请都不删）。
    - 加一条：
      ```ts
      it('先删本人提的改密与资料变更申请（与批准事务同一个加锁顺序：申请行 → 账号行），再断审计链、删号', async () => {
        await controller.remove('u1', ADMIN);

        const at = (mark: string) => order.findIndex((o) => o === mark || (Array.isArray(o) && o[0] === mark));
        expect(tx.passwordChangeRequest.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
        expect(tx.profileChangeRequest.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
        // 两类申请行都排在断审计链之前；断完留痕链才删账号行
        expect(Math.max(at('passwordChangeRequest.deleteMany'), at('profileChangeRequest.deleteMany'))).toBeLessThan(at('auditLog.updateMany'));
        expect(at('auditLog.updateMany')).toBeLessThan(at('user.delete'));
      });
      ```
    - describe「账号关系登记（读 schema.prisma）」加一条（引入里补 `DELETE_BEFORE_ACCOUNT_REFS`）：
      ```ts
      it('删号时先显式删掉的申请行：每一项都是 schema 里随账号级联删除的关系（显式删与级联删等价），且登记在个人数据那张表里', () => {
        expect(DELETE_BEFORE_ACCOUNT_REFS).toEqual([
          { model: 'passwordChangeRequest', field: 'userId' },
          { model: 'profileChangeRequest', field: 'userId' },
        ]);
        for (const r of DELETE_BEFORE_ACCOUNT_REFS) {
          expect(PERSONAL_CASCADE_REFS).toContainEqual(r);
          const block = new RegExp(`^model ${r.model.charAt(0).toUpperCase() + r.model.slice(1)} \\{[\\s\\S]*?^\\}`, 'm').exec(schema)?.[0] ?? '';
          expect(new RegExp(`^\\s+\\w+\\s+User\\s+@relation\\([^\\n]*fields: \\[${r.field}\\], references: \\[id\\], onDelete: Cascade\\)`, 'm').test(block)).toBe(true);
        }
      });
      ```
  - e2e，describe「删账号」加一组（两条 `it.each`，改密、资料变更各跑一遍，共四条）：
    ```ts
    /**
     * 批准改密、批准资料变更都是「先占申请行、再改账号」的事务；删号事务原先先锁账号行、再级联到申请行——
     * 两边各持一半互相等死（数据库判成死锁、回滚一边，用户看到 500）。现在删号先删本人提的这两类申请行。
     */
    const LOCK_ORDER = [
      {
        kind: '改密',
        tag: 'change',
        table: 'PasswordChangeRequest',
        approvePath: (id: string) => `/api/auth/admin/password-change-requests/${id}/approve`,
        mkRequest: (userId: string) =>
          prisma.passwordChangeRequest.create({ data: { userId, requestedPasswordHash: hashSync(NEW_PASSWORD, 10) }, select: { id: true } }),
        row: (id: string) => prisma.passwordChangeRequest.findUnique({ where: { id } }),
      },
      {
        kind: '资料变更',
        tag: 'profile',
        table: 'ProfileChangeRequest',
        approvePath: (id: string) => `/api/auth/admin/profile-change-requests/${id}/approve`,
        mkRequest: (userId: string) =>
          prisma.profileChangeRequest.create({ data: { userId, payload: { displayName: 'e2e-a06-加锁顺序' } }, select: { id: true } }),
        row: (id: string) => prisma.profileChangeRequest.findUnique({ where: { id } }),
      },
    ];

    it.each(LOCK_ORDER)('批准$kind停在「占了申请行、还没改账号」时删这个账号：不互相等死，删号照常成功', async (r) => {
      const userId = await mkUser(`${PREFIX}lock-order-${r.tag}`, 'staff');
      const req = await r.mkRequest(userId);
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let locked = () => {};
      const lockedP = new Promise<void>((resolve) => { locked = resolve; });
      // 模拟一个停在两步之间的批准事务（与两个批准事务同一个加锁顺序：先占申请行，再改账号）
      const approving = prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "${r.table}" SET "status" = 'APPROVED' WHERE "id" = $1`, req.id);
        locked(); // 申请行占住了，告诉外面可以发删号
        await gate; // 等外面发话，再走第二步
        await tx.user.update({ where: { id: userId }, data: { displayName: 'e2e-a06-批准中' } });
      }, { timeout: 15000 });
      approving.catch(() => undefined); // 后面等不到锁而抛错时，别让它成了没人接的拒绝

      await lockedP;
      const deleting = request(app.getHttpServer()).delete(`/api/auth/admin/accounts/${userId}`)
        .set('Cookie', adminCookie).set('X-Portal', 'web').then((res) => res); // 接上 then 请求才发得出去
      try {
        // 等删号真的在等锁（批准事务还占着申请行）。探针交回数字——eventually 等不到时要把最后取到的值拼进报错，
        // 交回带 bigint 的行会让那句报错自己先抛「Do not know how to serialize a BigInt」
        const waitingOnLock = () =>
          prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
            .then((rows) => Number(rows[0]?.n ?? 0));
        await eventually(waitingOnLock, (n) => n >= 1, '删号在等锁');
      } finally {
        release();
      }
      // 批准事务的第二步（改账号）不该被删号挡住；它提交之后，删号接着做完
      await approving;
      const res = await deleting;

      expect([res.status, res.body]).toEqual([200, { ok: true }]);
      expect(await prisma.user.findUnique({ where: { id: userId } })).toBeNull();
      expect(await r.row(req.id)).toBeNull();
    }, 20000);

    it.each(LOCK_ORDER)('护栏：同一账号「批准$kind」与「删号」同刻到达，连来 5 轮——两边都不回 500，终态自洽', async (r) => {
      for (let round = 0; round < 5; round += 1) {
        const userId = await mkUser(`${PREFIX}lock-race-${r.tag}-${round}`, 'staff');
        const req = await r.mkRequest(userId);
        const [approved, removed] = await Promise.all([
          request(app.getHttpServer()).post(r.approvePath(req.id)).set('Cookie', adminCookie).set('X-Portal', 'web').send({}),
          request(app.getHttpServer()).delete(`/api/auth/admin/accounts/${userId}`).set('Cookie', adminCookie).set('X-Portal', 'web'),
        ]);
        // 谁先谁后都行：批准可能是 201（先到）、400 已处理或 404（申请随账号没了）；删号最后总是成功——这个账号没有业务数据
        expect([201, 400, 404]).toContain(approved.status);
        expect(removed.status).toBe(200);
        expect(await prisma.user.findUnique({ where: { id: userId } })).toBeNull();
        expect(await r.row(req.id)).toBeNull();
      }
    }, 30000);
    ```
- [ ] **Step 2: 跑红**
  - Run: `./node_modules/.bin/jest src/auth/account-admin.controller.spec.ts` → 整套件跑不起来（TS2305：`DELETE_BEFORE_ACCOUNT_REFS` 还没有导出）。逐条看红要加 `--transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}'`：3 不过 78 过——登记用例（清单不存在）、原有那条顺序用例「只有个人数据与审计记录的账号 → …」（期望的 `order` 最前面多了两项）、新加的顺序用例（两个 `deleteMany` 没被调）。
  - Run（私有栈）: `./node_modules/.bin/jest --config test/jest-e2e.json audit-b1-06 -t '删账号'` → 两条死锁用例都红（改密、资料变更各一条）：删号回 500 `INTERNAL_ERROR`——数据库把删号这一边判成死锁（40P01，出在 `tx.user.delete()`），模拟的批准事务照常走完。本机回包里还连着原始报错全文（路径、行号），是下面「干跑记录」新发现 2 说的那件事，别照抄进文档。两条护栏用例不要求红（旧代码上也绿，它们守的是改完之后的并发）。
- [ ] **Step 3: 实现**
  - `account-delete-guard.util.ts`：加 `DELETE_BEFORE_ACCOUNT_REFS`，注释写清三件事——这些行本来随账号级联删除；提前到删账号行之前是为了与批准事务（先占申请行、再改账号）同一个加锁顺序；忘记密码申请不在其中（删号对它是先断「匹配到本人」的链，顺序本来就一致）。再写一句「新加『先占申请行、再改账号』的审批事务时要同步登记」。
  - `account-admin.controller.ts` 的 `remove`：业务数据校验之后、断留痕链之前，按清单逐项 `deleteMany({ where: { [ref.field]: id } })`（照断留痕链那个循环的写法）。
- [ ] **Step 4: 跑绿**：Step 2 的两个命令全过（单测 81/81；e2e「删账号」一段 6/6，两条死锁用例连跑 5 遍都绿）；`tsc` 0。
- [ ] **Step 5: 提交** `fix(auth): 删账号与批准申请同一个加锁顺序——删号事务先删本人提的申请行`

---

### Task 4：安全审批面板只认管理员（第 6 条）

**Files:**
- Modify: `water-erp/apps/web/src/components/admin/password-requests-panel.tsx`（`loadRequests`、渲染前的闸）
- Test: `water-erp/apps/web/src/lib/password-requests-review.test.ts`

- [ ] **Step 1: 写会红的用例**（`password-requests-review.test.ts` 加一条）
  ```ts
  test("the approval panel is for admins only, like its three list endpoints and the page that mounts it", () => {
    // 列表：不是管理员一行都不拉（三个列表接口只有管理员能调）
    assert.match(panel, /if \(user\.role !== "admin"\) \{\s*setChangeRequests\(\[\]\);/);
    assert.doesNotMatch(panel, /user\.role !== "leader"/);
    // 渲染前的闸同理；无权限提示那句话不变
    assert.match(panel, /if \(role !== "admin"\) \{/);
    assert.doesNotMatch(panel, /role !== "leader"/);
    assert.ok(panel.includes("当前账号无密码审批权限，请使用管理员账号登录。"));
    // 父页面自己的闸还在——领导本来就到不了这个面板
    const parent = stripComments(readFileSync(new URL("../components/admin/account-management-panel.tsx", import.meta.url), "utf8"));
    assert.match(parent, /if \(currentUser !== "admin"\) \{/);
  });
  ```
- [ ] **Step 2: 跑红**：`./node_modules/.bin/tsx --test src/lib/password-requests-review.test.ts` → 新用例红在第一个断言（列表闸那句对不上——旧代码是 `user.role !== "admin" && user.role !== "leader"`）。
- [ ] **Step 3: 实现**：两处条件去掉 `&& … !== "leader"`；`loadRequests` 上方补一句注释「三类申请只有管理员能审（接口 `@Roles('admin')`）；领导进不到这个面板，父页面对非管理员先拦」。
- [ ] **Step 4: 跑绿**：Step 2 的命令全过；`./node_modules/.bin/tsc --noEmit` 0（在 `water-erp/apps/web`）。
- [ ] **Step 5: 提交** `fix(web): 安全审批面板只认管理员——去掉走不到的领导分支`

---

### Task 5：通知页处理窗——申请已被别人办掉时移出列表、蓝字说明（第 2、7 条）

**Files:**
- Modify: `water-erp/apps/web/src/app/(main)/notifications/page.tsx`（`HandleModal` 的 `act` 与三个资料变更动作）
- Test: `water-erp/apps/web/src/lib/password-requests-review.test.ts`
- Test: `water-erp/apps/web/src/lib/password-request-withdraw.test.ts`（一处钉着撤回调用形式的断言跟着改）
- 探针: `/tmp/e2e-harness-audit06/probe-reviewed-notify.cjs`（2026-12-16 干跑时已写好并核过，照 `probe-double-approve-v2.cjs` 的做法）

- [ ] **Step 1: 浏览器探针先在旧代码上跑出红**（私有栈；沿用现有探针的请求白名单——计划外的写请求一律拦下并计数，应为 0）
  - 探针 `probe-reviewed-notify.cjs` 2026-12-16 干跑时已写好并核过，不用重写。两幕：①窗内只有本人提的一条资料变更，别的管理员抢先驳回后，本人在通知页处理窗点「撤回」（Review Focus 5）；②窗内有待审的甲、乙两条，选中甲，别的管理员抢先批准甲后，管理员在处理窗点「通过」。
  - 每幕记下：请求的回包、提示的种类与计算色（读 sonner 的 `data-sonner-toast` 上的 `data-type`：`error` 红、`info` 蓝、`success` 绿）、窗口关没关、窗内列表还剩几行与选中哪条；连同落库与「只发了一笔审批」，共 10 项核对。
  - 页面上的几个名字（写探针时踩过，别再找）：处理窗是 `role="dialog"`、名字以「处理 ·」开头；「撤回」的确认框是共享的 `useConfirm`，角色是 `alertdialog`、名字「撤回申请」，按钮「取消」「确认」；抢先驳回的请求体里理由的键是 `decisionNote`（写成 `note` 会被校验管道悄悄剥掉）。
  - Run（接口 :4099 与工作台 :3305 起着，在 `/tmp/e2e-harness-audit06/` 下）: `node probe-reviewed-notify.cjs <轮次号> old` → 6 过 4 不过：两幕都是红字「该申请已处理」（`rgb(230, 0, 0)`）、窗口留着、这一行还在。第二个参数进结果文件与截图的名字（`results/`、`shots/`），修前修后各一轮互不覆盖。
- [ ] **Step 2: 写会红的用例**（`password-requests-review.test.ts` 加）
  ```ts
  const page = stripComments(readFileSync(new URL("../app/(main)/notifications/page.tsx", import.meta.url), "utf8"));

  test("the notification window treats an already-reviewed request like the panel does: the row leaves the window's list and it is not shown as a failure", () => {
    const start = page.indexOf("const act = async (");
    const act = page.slice(start, page.indexOf("\n  };", start));
    assert.match(act, /const act = async \(fn: \(\) => Promise<unknown>, okMsg: string, requestId\?: string\) => \{/);
    const reviewedAt = act.indexOf("if (requestId && isAlreadyReviewed(e)) {");
    assert.ok(reviewedAt > -1, "处理窗的动作没有按「已处理」分流");
    assert.match(act, /setRows\(\(prev\) => \(prev \? prev\.filter\(\(r\) => r\.id !== requestId\) : prev\)\);/);
    assert.match(act, /toast\.info\(ALREADY_REVIEWED_TEXT\);/);
    assert.ok(reviewedAt < act.indexOf("toast.error("), "先判「已处理」，其余才按失败提示");
    // 「已处理」不关窗——窗里别的待审项接着办
    assert.doesNotMatch(act.slice(act.indexOf("} catch (e: any) {")), /onDone\(\)/);
    // 业务码只在 act 里判一次；资料变更的三个动作把自己的申请编号传进去
    assert.equal(page.split("isAlreadyReviewed(").length - 1, 1);
    assert.doesNotMatch(page, /"ALREADY_REVIEWED"/);
    assert.ok(page.includes("act(() => approveProfileChange(cur.id), '已通过', cur.id)"));
    assert.ok(page.includes("act(() => rejectProfileChange(cur.id, reason.trim()), '已拒绝', cur.id)"));
    assert.ok(page.includes("act(() => rejectProfileChange(cur.id, WITHDRAW_NOTE), WITHDRAW_DONE, cur.id)"));
  });
  ```
  同时把 `password-request-withdraw.test.ts` 里 `rejectProfileChange(cur.id, WITHDRAW_NOTE), WITHDRAW_DONE)` 这一处钉着的断言改成带 `cur.id` 的新形式。
- [ ] **Step 3: 跑红**：`./node_modules/.bin/tsx --test src/lib/password-requests-review.test.ts src/lib/password-request-withdraw.test.ts` → 两条红：新用例（`act` 的签名与分流），以及 `password-request-withdraw.test.ts` 里跟着改的那一处（它钉着撤回的调用形式，旧代码还是两个参数的写法）。
- [ ] **Step 4: 实现**
  - `page.tsx`：从 `@/lib/password-requests-review` 引入 `ALREADY_REVIEWED_TEXT`、`isAlreadyReviewed`。
  - `act` 加第三个参数 `requestId?: string`；catch 里先判 `if (requestId && isAlreadyReviewed(e))` → `setRows` 过滤掉这一行、`toast.info(ALREADY_REVIEWED_TEXT)`，其余照旧 `toast.error(userFacingMessage(e, '操作失败'))`。`act` 上方注释：「接口回『已处理』＝这条申请已被别的审批人办掉：从窗内列表移出、蓝字说明，不当这次操作失败（与安全审批面板同口径）；资料变更的三个动作才会回这个码」。
  - 资料变更的通过、拒绝、撤回三个调用把自己的 `cur.id` 传进去；注册待审与供应商的动作不动。
- [ ] **Step 5: 跑绿**：Step 3 的命令全过；工作台全量 `./node_modules/.bin/tsx --test "src/**/*.test.ts"` 0 不过；tsc 0；Step 1 的探针转绿（`node probe-reviewed-notify.cjs <轮次号> new`，10/10）——两幕都是「400、蓝字（`rgb(9, 115, 220)`）、窗口留着、这一行不在了」，第一幕窗内显示「当前没有待处理项（可能已被其他审批人处理）」，第二幕乙还在并处于选中。
- [ ] **Step 6: 提交** `fix(web): 通知页处理窗——申请已被别人办掉时移出列表、蓝字说明`

---

### Task 6：真死锁认得出——共用判法，公告那把锁接上（新发现 1）

**Files:**
- Create: `water-erp/apps/api/src/common/prisma-errors.util.ts`
- Modify: `water-erp/apps/api/src/announcement/announcement.service.ts`（`runInProjectRowLock`）
- Test: `water-erp/apps/api/src/common/prisma-errors.util.spec.ts`（新）
- Test: `water-erp/apps/api/src/announcement/announcement.service.spec.ts`（「建行加锁」那一段末尾那条用例）
- Test: `water-erp/apps/api/test/db-deadlock.e2e-spec.ts`（新）

**Interfaces:**
- Produces: `isDeadlockError(e: unknown): boolean`（`src/common/prisma-errors.util.ts`）——认三种形态：`e.code === 'P2034'`（公告先例原来认的那一种）；`e.code === 'P2010'` 且 `e.meta?.code === '40P01'`（原生查询）；`Prisma.PrismaClientUnknownRequestError` 且消息里有 `code: "40P01"`（交互式事务里的模型查询）。其余一律 false。

**背景：** 公告「锁项目行后执行」的 catch 只判 `e?.code === 'P2034'`，用例是拿 `Object.assign(new Error(…), { code: 'P2034' })` 造的对象。私有库上（PostgreSQL 16.14、Prisma 6.19.3、`prisma-client-js`、没有驱动适配器）真撞出来的是后两种形态，`P2034` 一次都没出现——先例在真死锁上不成立，用户看到的是 500。

- [ ] **Step 1: 写会红的用例**
  - 新建 `prisma-errors.util.spec.ts`（夹具照真·死锁抓到的消息形态写，路径换成假的）：
    ```ts
    import { Prisma } from '@prisma/client';
    import { isDeadlockError } from './prisma-errors.util';

    /** 在私有库上造真死锁、抛到事务回调里的那种（交互式事务里的模型查询）。路径换成参数，其余照录 */
    const unknownShaped = (sqlstate: string, path: string) =>
      new Prisma.PrismaClientUnknownRequestError(
        `Invalid \`tx.company.update()\` invocation in\n${path}:68:43\n\n  67 try {\n→ 68   const model = (tx, row) => tx.company.update(\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${sqlstate}", message: "deadlock detected", severity: "ERROR", detail: Some("Process 437618 waits for ShareLock on transaction 1651526; blocked by process 437617."), column: None, hint: Some("See server log for query details.") }), transient: false })`,
        { clientVersion: '6.19.3' },
      );
    /** 原生查询那一种：Prisma 把它归成 P2010，SQLSTATE 在 meta 里 */
    const rawFailed = (sqlstate: string) =>
      new Prisma.PrismaClientKnownRequestError('Invalid `prisma.$executeRaw()` invocation in\n\n\nRaw query failed. Code: `' + sqlstate + '`.', { code: 'P2010', clientVersion: '6.19.3', meta: { code: sqlstate, message: 'ERROR: deadlock detected' } });

    describe('isDeadlockError（2026-12-16 遗留小项 Task 6）', () => {
      it('原生查询撞死锁：P2010，SQLSTATE 40P01 在 meta 里', () => {
        expect(isDeadlockError(rawFailed('40P01'))).toBe(true);
      });

      it('事务里的模型查询撞死锁：PrismaClientUnknownRequestError，没有码，消息里带 code: "40P01"', () => {
        expect(isDeadlockError(unknownShaped('40P01', '/home/asus/桌面/ERP/water-erp/apps/api/src/announcement/announcement.service.ts'))).toBe(true);
      });

      it('Prisma 归成写冲突的 P2034 照旧认（公告先例原来只认这一种）', () => {
        expect(isDeadlockError(Object.assign(new Error('Transaction failed due to a write conflict or a deadlock'), { code: 'P2034' }))).toBe(true);
      });

      it('不是死锁的不认：别的 SQLSTATE、别的 Prisma 错误、消息里提到死锁的普通报错、空值', () => {
        expect(isDeadlockError(rawFailed('23505'))).toBe(false);
        expect(isDeadlockError(unknownShaped('40001', '/home/asus/桌面/x.ts'))).toBe(false); // 序列化失败
        expect(isDeadlockError(unknownShaped('55P03', '/home/asus/桌面/x.ts'))).toBe(false); // 锁等待超时
        expect(isDeadlockError(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: '6.19.3', meta: { target: ['username'] } }))).toBe(false);
        expect(isDeadlockError(new Prisma.PrismaClientUnknownRequestError('Transaction already closed', { clientVersion: '6.19.3' }))).toBe(false);
        for (const e of [new Error('deadlock detected'), new Error('Raw query failed. Code: `40P01`.'), Object.assign(new Error('x'), { code: 'P2010' })]) {
          expect(isDeadlockError(e)).toBe(false); // 不是 Prisma 抛的，光消息像不算
        }
        for (const weird of [null, undefined, '40P01', 42, {}]) expect(isDeadlockError(weird)).toBe(false);
      });
    });
    ```
  - `announcement.service.spec.ts`：末尾那条「create：锁等待被数据库判为死锁（P2034）→ 409…」换成下面一组（`Prisma` 引入文件里已有）：
    ```ts
    // 这把锁的 409 原先只认 e.code === 'P2034'，私有库上真撞出来的死锁是后两种形态（2026-12-16 遗留小项 Task 6）
    const DEADLOCKS: Array<[string, () => unknown]> = [
      ['P2034', () => Object.assign(new Error('Transaction failed due to a write conflict or a deadlock'), { code: 'P2034' })],
      ['原生查询', () => new Prisma.PrismaClientKnownRequestError('Raw query failed. Code: `40P01`.', { code: 'P2010', clientVersion: 'test', meta: { code: '40P01' } })],
      ['事务里的模型查询', () => new Prisma.PrismaClientUnknownRequestError('… PostgresError { code: "40P01", message: "deadlock detected" } …', { clientVersion: 'test' })],
    ];

    it.each(DEADLOCKS)('create：锁等待被数据库判成死锁（%s）→ 409 TX_CONFLICT 提示重试，不裸露 500', async (_, mk) => {
      prisma.$transaction.mockRejectedValue(mk());
      await expect(service.create(scheduledDto(), 'u1', {})).rejects.toMatchObject({ response: { code: 'TX_CONFLICT' } });
    });

    it('create：别的数据库报错不转 409——原样上抛，交给异常过滤器', async () => {
      const other = new Prisma.PrismaClientKnownRequestError('Raw query failed. Code: `23505`.', { code: 'P2010', clientVersion: 'test', meta: { code: '23505' } });
      prisma.$transaction.mockRejectedValue(other);
      await expect(service.create(scheduledDto(), 'u1', {})).rejects.toBe(other);
    });
    ```
  - 新建 e2e `test/db-deadlock.e2e-spec.ts`。环境护栏与轮询函数照 `audit-b1-06-account-password-approval.e2e-spec.ts` 各抄一份（每个 e2e 文件自带），应用照那份的写法起（`setGlobalPrefix('api')`、`ValidationPipe`）。正文：
    ```ts
    /**
     * 真死锁的形态、判法与出口（2026-12-16 遗留小项 Task 6、7）端到端。单测里的死锁是照着抓到的形态造的对象；
     * 这里在真库上真撞——判法认得出真的，公告那把「死锁转 409」的锁在真死锁上成立，出口闸不把原始报错整段对外。
     *
     * 谁被回滚：每个等锁的事务只查一次环——开始等锁满 deadlock_timeout（默认 1 秒）时查，查到环的那一边被中止；
     * 先等的一边过 1 秒时环还没成，之后不再查（PostgreSQL 16.14 实测）。所以这里让外部事务先等，等满 1.5 秒之后
     * 被测的这一边才去等：它那一次查的时候环已经在了，被中止的一定是它，与机器快慢无关。
     *
     * 夹具只有两行自己建的公司记录（`e2e-ddl-` 前缀），beforeAll 开头与 afterAll 都按前缀清。
     */
    const PREFIX = 'e2e-ddl-';
    const NAME_A = `${PREFIX}死锁甲`;
    const NAME_B = `${PREFIX}死锁乙`;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    /** 等锁的连接数。交回数字——eventually 等不到时要把最后取到的值拼进报错 */
    const lockWaits = () =>
      prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' // 探针交回数字
        .then((rows) => Number(rows[0]?.n ?? 0));
    /** 被测事务最后那一句——真库里撞死锁的只会是这一句，两种写法各跑一遍 */
    const LAST = [
      { kind: '模型查询', run: (tx: Prisma.TransactionClient, b: string) => tx.company.update({ where: { id: b }, data: { name: `${NAME_B}·本事务` } }) },
      { kind: '原生查询', run: (tx: Prisma.TransactionClient, b: string) => tx.$executeRaw`UPDATE companies SET name = ${`${NAME_B}·本事务`} WHERE id = ${b}` },
    ];

    /**
     * 外部事务先等：占着乙，等被测的这一边占住甲（调 holdA）之后来等甲。
     * releaseWhenOutsideIsWaiting()：等到它真的在等锁、并且等满 1.5 秒（它那一次查环已经过去）再放行被测的这一边。
     */
    async function outsideWaitsFirst() {
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let aHeld = () => {};
      const aHeldP = new Promise<void>((resolve) => { aHeld = resolve; });
      let bHeld = () => {};
      const bHeldP = new Promise<void>((resolve) => { bHeld = resolve; });
      const outside = prisma.$transaction(async (t1) => {
        await t1.$executeRawUnsafe('UPDATE companies SET name = name WHERE id = $1', bId); // 占乙
        bHeld();
        await aHeldP;
        await t1.$executeRawUnsafe('UPDATE companies SET name = name WHERE id = $1', aId); // 先等：等甲
      }, { timeout: 30000 }).then(() => '提交', () => '被中止');
      await bHeldP;
      return {
        holdA: aHeld,
        go: gate,
        outside,
        releaseWhenOutsideIsWaiting: async () => {
          await eventually(lockWaits, (n) => n >= 1, '外部事务在等甲');
          await sleep(1500);
          release();
        },
      };
    }

    it.each(LAST)('真死锁抛到事务里的异常（$kind）：判法认得出', async (last) => {
      const setup = await outsideWaitsFirst();
      let caught: unknown;
      const mine = prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('UPDATE companies SET name = name WHERE id = $1', aId); // 占甲
        setup.holdA();
        await setup.go;
        await last.run(tx, bId); // 后等：等乙 → 被中止的一定是这一边
      }, { timeout: 30000 }).then(() => '提交', (e: unknown) => { caught = e; return '被中止'; });
      await setup.releaseWhenOutsideIsWaiting();

      expect([await setup.outside, await mine]).toEqual(['提交', '被中止']);
      expect(isDeadlockError(caught)).toBe(true);
    }, 30000);

    it.each(LAST)('公告「锁项目行后执行」里撞上真死锁（$kind）→ 409 TX_CONFLICT；外部事务照常提交，这一边先写的没落下', async (last) => {
      const service = app.get(AnnouncementService) as unknown as {
        runInProjectRowLock: (code: string, fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => Promise<unknown>;
      };
      const setup = await outsideWaitsFirst();
      const wrapped = service
        .runInProjectRowLock(`${PREFIX}没有这个项目`, async (tx) => {
          await tx.company.update({ where: { id: aId }, data: { name: `${NAME_A}·本事务` } }); // 占甲
          setup.holdA();
          await setup.go;
          await last.run(tx, bId); // 等乙 → 死锁，这一边被中止
        })
        .then(() => '没抛', (e: unknown) => e); // 接上 then 才发得出去
      await setup.releaseWhenOutsideIsWaiting();
      expect(await setup.outside).toBe('提交');

      const caught = await wrapped;
      expect(caught).toBeInstanceOf(ConflictException);
      expect(caught.getStatus()).toBe(409);
      expect(caught.getResponse()).toEqual({ error: '操作与其他请求冲突，请重试', code: 'TX_CONFLICT' });
      // 被中止的这一边整体回滚：它先写的那一句（甲的名字）没落下
      expect((await prisma.company.findUniqueOrThrow({ where: { id: aId } })).name).toBe(NAME_A);
    }, 30000);
    ```
    第二条用例直接调服务里那个私有方法：编号用对不上任何项目的（那一把 `FOR UPDATE` 无行可锁，走的还是同一个事务壳）。收尾先 `app.close()` 再 `prisma.$disconnect()`（同一个 jest 进程里后面的套件还要连库）。
- [ ] **Step 2: 跑红**
  - Run: `./node_modules/.bin/jest src/common/prisma-errors.util.spec.ts src/announcement/announcement.service.spec.ts` → 新 spec 整套件跑不起来（TS2307：模块还不存在。隔离转译也救不了——运行时找不到模块；执行时先落一个只回 false 的桩才逐条看到红）；公告 spec 2 不过——`it.each` 的后两种形态（抛出去的是原始的 Prisma 错误，不是 409）。护栏那条这时是绿的。
  - Run（私有栈）: `./node_modules/.bin/jest --config test/jest-e2e.json db-deadlock` → 整套件跑不起来（TS2307；隔离转译也一样是运行时找不到模块，同上先落桩）。加 `--transform '{"^.+\\.(t|j)s$":["ts-jest",{"isolatedModules":true}]}'` 逐条看：四条都红——第一条红在 `isDeadlockError(caught)`（桩只回 false），第二条抛出去的是原始的 Prisma 错误、不是 `ConflictException`。
- [ ] **Step 3: 实现**
  - `prisma-errors.util.ts`：
    ```ts
    import { Prisma } from '@prisma/client';

    /** PostgreSQL 的死锁 SQLSTATE */
    const DEADLOCK_SQLSTATE = '40P01';

    /**
     * 这个异常是不是数据库判成的死锁（2026-12-16 遗留小项 Task 6）。同一个死锁抛到应用里有三种形态，只认一种都会漏：
     * - `P2034`：Prisma 归成「写冲突或死锁」的已知错误；
     * - `P2010` 且 `meta.code` 是 `40P01`：原生查询（`$queryRaw`／`$executeRaw`）撞上的；
     * - `PrismaClientUnknownRequestError`、没有码、消息里带 `code: "40P01"`：交互式事务里的模型查询撞上的。
     * 后两种是在私有库上真撞出来抓到的（PostgreSQL 16.14、Prisma 6.19.3，没有驱动适配器；用例 `test/db-deadlock.e2e-spec.ts`
     * 在真库上守着）；`P2034` 那一次没有造出来，留着是因为公告那边本来就在认。
     * 认不出的一律 false——调用方照旧按 500 出，别把别的数据库报错也说成「请重试」。
     */
    export function isDeadlockError(e: unknown): boolean {
      if (!e || typeof e !== 'object') return false;
      const err = e as { code?: unknown; meta?: { code?: unknown } | null };
      if (err.code === 'P2034') return true;
      if (err.code === 'P2010' && err.meta?.code === DEADLOCK_SQLSTATE) return true;
      return e instanceof Prisma.PrismaClientUnknownRequestError && e.message.includes(`code: "${DEADLOCK_SQLSTATE}"`);
    }
    ```
  - `runInProjectRowLock`：`if (e?.code === 'P2034')` 换成 `if (isDeadlockError(e))`；上方注释改成「锁等待被数据库判成死锁（`isDeadlockError`，三种形态）时转 409 提示重试，不裸露 500；事务超时（P2028）由异常过滤器映射」。
- [ ] **Step 4: 跑绿**：Step 2 的两个命令全过（新 spec 4/4；公告 spec 那一段 4 条全绿、其余照旧；e2e `db-deadlock` 4/4，连跑 3 遍都绿）；`./node_modules/.bin/tsc --noEmit -p tsconfig.json` 0。
- [ ] **Step 5: 提交** `fix(common): 真死锁认得出——共用判法 isDeadlockError，公告那把锁在真死锁上也转 409`

---

### Task 7：出口闸——Prisma 没归类的错误不再按「有没有汉字」放行（新发现 2）

**Files:**
- Modify: `water-erp/apps/api/src/common/filters/describe-exception.util.ts`（`describeException`、`userFacingReason`）
- Test: `water-erp/apps/api/src/common/filters/describe-exception.util.spec.ts`
- Test: `water-erp/apps/api/test/db-deadlock.e2e-spec.ts`（Task 6 建的，第一条用例里加两句）

**背景：** `describeException` 对 `Prisma.PrismaClientUnknownRequestError` 没有专门一支，落到「普通 Error」：消息里有汉字就原样对外。Prisma 的原始报错带源码路径——本机工作区在「桌面」下，这两个字让它整段放行（路径、行号、驱动栈全给浏览器）；路径纯英文时（CI、生产容器的 `/app/…`）才落到中文兜底句。`userFacingReason`（放进 200 响应或落库字段的失败原因）是同一道闸。

**Interfaces:**
- Consumes: Task 6 的 e2e 文件（真死锁的原始报错）。
- Produces: 无（不改响应码——这类错误照旧 500 `INTERNAL_ERROR`，只换对外那句话）。

- [ ] **Step 1: 写会红的用例**
  - `describe-exception.util.spec.ts` 末尾加：
    ```ts
    // ── 2026-12-16 遗留小项 Task 7：Prisma 没归类的错误 ──
    describe('PrismaClientUnknownRequestError：原始报错不按「有没有汉字」放行', () => {
      /** 真死锁抛到事务里的那种（照私有库上抓到的形态，路径换成参数） */
      const raw = (path: string) => new Prisma.PrismaClientUnknownRequestError(
        `Invalid \`tx.user.delete()\` invocation in\n${path}:1:1\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "40P01", message: "deadlock detected" }), transient: false })`,
        { clientVersion: '6.19.3' },
      );

      it('消息里带汉字（本机路径里有「桌面」）：对外只给通用句，原文留在 rawMessage，响应码照旧', () => {
        const d = describeException(raw('/home/asus/桌面/ERP/water-erp/apps/api/src/auth/account-admin.controller.ts'));
        expect(d).toMatchObject({ status: 500, code: 'INTERNAL_ERROR', logCode: 'INTERNAL_ERROR', message: '数据操作失败，请稍后重试。' });
        expect(d.message).not.toContain('桌面');
        expect(d.message).not.toContain('.ts');
        expect(d.rawMessage).toContain('40P01'); // 排查线索还在
      });

      it('路径纯英文（CI、生产容器的 /app/…）：同一句', () => {
        expect(describeException(raw('/app/dist/auth/account-admin.controller.js')).message).toBe('数据操作失败，请稍后重试。');
      });

      it('对照：不是 Prisma 抛的、消息本身是中文的普通异常，照旧原样透传', () => {
        expect(describeException(new Error('截标须为开标前 10 分钟')).message).toBe('截标须为开标前 10 分钟');
        expect(userFacingReason(new Error('截标须为开标前 10 分钟'), '兜底')).toBe('截标须为开标前 10 分钟');
      });

      it('放进 200 响应或落库字段的失败原因同理：不取原始报错，用调用方的中文兜底', () => {
        expect(userFacingReason(raw('/home/asus/桌面/ERP/x.ts'), '联动未完成，请联系管理员')).toBe('联动未完成，请联系管理员');
      });
    });
    ```
  - e2e `db-deadlock.e2e-spec.ts` 第一条用例末尾加（引入 `describeException`、`userFacingReason`）：
    ```ts
    // 出口闸（Task 7）：真·原始报错——消息里有源码路径、行号、驱动栈，一句都不对外
    const shown = describeException(caught);
    expect(shown.message).toBe('数据操作失败，请稍后重试。');
    expect(userFacingReason(caught, '联动未完成，请联系管理员')).toBe('联动未完成，请联系管理员');
    ```
- [ ] **Step 2: 跑红**
  - Run: `./node_modules/.bin/jest src/common/filters/describe-exception.util.spec.ts` → 3 不过：带汉字路径那条（对外是原始报错全文）、纯英文路径那条（是「服务器内部错误…」不是「数据操作失败…」）、`userFacingReason` 那条；对照那条绿。
  - Run（私有栈）: `./node_modules/.bin/jest --config test/jest-e2e.json db-deadlock -t '判法认得出'` → 模型查询那一条红在 `shown.message`（原始报错全文）；原生查询那一条绿（它走 P2010 那一支，本来就是通用句）。
- [ ] **Step 3: 实现**
  - `describeException`：在「普通 Error」那一支之前加一支——`exception instanceof Prisma.PrismaClientUnknownRequestError` → `message = '数据操作失败，请稍后重试。'`；不带业务码，响应码照旧按状态码取 `INTERNAL_ERROR`；`rawMessage` 本来就留原文。
  - `userFacingReason`：同一个判断 → 直接回 `safeFallback`。
- [ ] **Step 4: 跑绿**：Step 2 的两个命令全过（单测那份全绿；e2e `db-deadlock` 4/4）；`src/common/filters` 下其余 spec 照旧绿；`tsc` 0。
- [ ] **Step 5: 提交** `fix(common): 出口闸——Prisma 没归类的错误对外只给通用句，不按「有没有汉字」放行`

---

### Task 8：清空专家名单与批准事务同一个加锁顺序（新发现 3）

**Files:**
- Modify: `water-erp/apps/api/src/expert/expert-admin.service.ts`（`clearExpertRoster` 的事务）
- Test: `water-erp/apps/api/src/expert/expert-admin.clear-roster.spec.ts`
- Test: `water-erp/apps/api/test/expert-roster-guard.e2e-spec.ts`（「清空名单」那一段）

**Interfaces:**
- Consumes: Task 3 的 `DELETE_BEFORE_ACCOUNT_REFS`（`src/auth/account-delete-guard.util`）——清单与删账号同一份，不另列。

**背景：** `clearExpertRoster` 的事务是「断审计链 → 删审查任务 → 删账号行 → 级联到申请行」。三个批准事务都是「先占申请行、再改账号」。专家提着待审申请、同一刻被批准、同时有人在清名单，两边各持一半互相等死，清名单这一边回 500。忘记密码申请的外键是删号时置空（迁移 `20260701030336`），清名单删账号行时要改这一行——同样会等。

- [ ] **Step 1: 写会红的用例**
  - `expert-admin.clear-roster.spec.ts`：`beforeEach` 的事务桩补三个方法（都回 `{ count: 0 }`）：`passwordChangeRequest.deleteMany`、`profileChangeRequest.deleteMany`、`passwordResetRequest.updateMany`；加两条（读源码那条经 `test/helpers/strip-comments`）：
    ```ts
    it('加锁顺序与删账号、三个批准事务一致：申请行 → 留痕链 → 账号行（2026-12-16 遗留小项 Task 8）', async () => {
      await service.clearExpertRoster('op-admin', '清空', ['e1', 'e2', 'e1']); // 勾选去重后是两人
      expect(tx.passwordChangeRequest.deleteMany).toHaveBeenCalledWith({ where: { userId: { in: ['e1', 'e2'] } } });
      expect(tx.profileChangeRequest.deleteMany).toHaveBeenCalledWith({ where: { userId: { in: ['e1', 'e2'] } } });
      expect(tx.passwordResetRequest.updateMany).toHaveBeenCalledWith({ where: { matchedUserId: { in: ['e1', 'e2'] } }, data: { matchedUserId: null } });
      const at = (fn: jest.Mock) => fn.mock.invocationCallOrder[0];
      // 两类申请行排在最前；审计链与「匹配到本人」那条链的先后与删账号同序（UNLINK_BEFORE_DELETE_REFS：审计在前）
      expect(Math.max(at(tx.passwordChangeRequest.deleteMany), at(tx.profileChangeRequest.deleteMany))).toBeLessThan(at(tx.auditLog.updateMany));
      expect(at(tx.auditLog.updateMany)).toBeLessThan(at(tx.passwordResetRequest.updateMany));
      expect(at(tx.auditLog.updateMany)).toBeLessThan(at(tx.user.deleteMany));
    });

    it('先删的那两类申请行与删账号是同一份清单（读源码）：清空名单引用 account-delete-guard 的清单，不自己另列', () => {
      const source = stripComments(readFileSync(path.join(__dirname, 'expert-admin.service.ts'), 'utf8'));
      const start = source.indexOf('async clearExpertRoster(');
      const end = source.indexOf('REVEALABLE_EXPERT_FIELDS = [', start); // 下一个成员（代码里的锚点——注释已剥掉）
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const body = source.slice(start, end);
      expect(source).toContain("from '../auth/account-delete-guard.util'");
      expect(body).toContain('for (const ref of DELETE_BEFORE_ACCOUNT_REFS)');
      expect(body).toContain('tx.passwordResetRequest.updateMany');
    });
    ```
    「混选：一人上过项目 → 整单拒绝」那条补三句：三个新方法都没被调。
  - e2e `expert-roster-guard.e2e-spec.ts`：加一份 `eventually`（照审计 e2e 的写法）与 `lockWaits`；`purgeFixtures` 开头加一句 `await prisma.passwordResetRequest.deleteMany({ where: { requestedUsername: { startsWith: PREFIX } } });`；describe「清空名单」加一组：
    ```ts
    /**
     * 三个批准事务都是「先占申请行、再改账号」；清空名单原先先删账号行、再级联到申请行——两边各持一半互相等死
     * （数据库判成死锁、回滚清名单这一边，管理员看到 500）。现在清名单先删本人提的改密、资料变更申请，
     * 先断「匹配到本人」的忘记密码申请，再删账号行（清单与顺序同删账号）。
     */
    let resetSeq = 0;
    // 各项的 mkRequest、row 回包按申请种类不同——要带显式类型标注（不带时 TS2339：联合类型上没有 matchedUserId）
    const APPROVAL_LOCKS = [
      {
        kind: '改密', tag: 'change', table: 'PasswordChangeRequest',
        approvePath: (id: string) => `/api/auth/admin/password-change-requests/${id}/approve`,
        mkRequest: (userId: string) => prisma.passwordChangeRequest.create({ data: { userId, requestedPasswordHash: hashSync(PASSWORD, 10) }, select: { id: true } }),
        row: (id: string) => prisma.passwordChangeRequest.findUnique({ where: { id } }),
      },
      {
        kind: '资料变更', tag: 'profile', table: 'ProfileChangeRequest',
        approvePath: (id: string) => `/api/auth/admin/profile-change-requests/${id}/approve`,
        mkRequest: (userId: string) => prisma.profileChangeRequest.create({ data: { userId, payload: { displayName: 'e2e-rg-批准中' } }, select: { id: true } }),
        row: (id: string) => prisma.profileChangeRequest.findUnique({ where: { id } }),
      },
      {
        kind: '忘记密码', tag: 'reset', table: 'PasswordResetRequest',
        approvePath: (id: string) => `/api/auth/admin/password-reset-requests/${id}/approve`,
        // 管理端批准口只看「匹配到内部账号、带着新口令、待审」——直接建行，不走发码（发码口每分钟每 IP 限 5 次）
        mkRequest: (userId: string) => prisma.passwordResetRequest.create({
          data: { requestedUsername: `${PREFIX}重置-${(resetSeq += 1)}`, applicantName: 'e2e-rg-申请人', applicantContact: 'e2e-rg', matchedUserId: userId, requestedPasswordHash: hashSync(PASSWORD, 10) },
          select: { id: true },
        }),
        row: (id: string) => prisma.passwordResetRequest.findUnique({ where: { id } }),
      },
    ];

    it.each(APPROVAL_LOCKS)('批准$kind停在「占了申请行、还没改账号」时清空这个专家：不互相等死，清空照常成功', async (r) => {
      const { phone, idNumber } = nextIdentity();
      const expert = await mkExpert(`e2e-rg-清名单-${r.tag}`, companyAId, phone, idNumber);
      const req = await r.mkRequest(expert.id);
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let locked = () => {};
      const lockedP = new Promise<void>((resolve) => { locked = resolve; });
      // 模拟一个停在两步之间的批准事务（与三个批准事务同一个加锁顺序：先占申请行，再改账号）
      const approving = prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "${r.table}" SET "status" = 'APPROVED' WHERE "id" = $1`, req.id);
        locked(); // 申请行占住了，告诉外面可以清名单
        await gate; // 等外面发话，再走第二步
        await tx.user.update({ where: { id: expert.id }, data: { displayName: 'e2e-rg-批准中' } });
      }, { timeout: 15000 });
      approving.catch(() => undefined);

      await lockedP;
      const clearing = clearRoster([expert.id]).then((res) => res); // 接上 then 请求才发得出去
      try {
        await eventually(lockWaits, (n) => n >= 1, '清空名单在等锁');
      } finally {
        release();
      }
      await approving;
      const res = await clearing;

      expect([200, 201]).toContain(res.status);
      expect(res.body?.clearedExperts).toBe(1);
      expect(await prisma.user.findUnique({ where: { id: expert.id } })).toBeNull();
      // 改密、资料变更申请随账号一起没了；忘记密码申请留着（留痕），「匹配到本人」的链断开
      if (r.tag === 'reset') expect(await r.row(req.id)).toMatchObject({ status: 'APPROVED', matchedUserId: null });
      else expect(await r.row(req.id)).toBeNull();
    }, 20000);

    it.each(APPROVAL_LOCKS)('护栏：同一专家「批准$kind」与「清空名单」同刻到达，连来 3 轮——两边都不回 500，终态自洽', async (r) => {
      for (let round = 0; round < 3; round += 1) {
        const { phone, idNumber } = nextIdentity();
        const expert = await mkExpert(`e2e-rg-清名单竞速-${r.tag}-${round}`, companyAId, phone, idNumber);
        const req = await r.mkRequest(expert.id);
        const [approved, cleared] = await Promise.all([post(adminCookie, r.approvePath(req.id), {}), clearRoster([expert.id])]);
        // 谁先谁后都行：批准可能是 201（先到）、400 已处理或没匹配到账号、404（申请或账号没了）；清名单最后总是成功
        expect([201, 400, 404]).toContain(approved.status);
        expect([200, 201]).toContain(cleared.status);
        expect(await prisma.user.findUnique({ where: { id: expert.id } })).toBeNull();
        if (r.tag === 'reset') expect((await r.row(req.id))?.matchedUserId ?? null).toBeNull();
        else expect(await r.row(req.id)).toBeNull();
      }
    }, 30000);
    ```
    专家一律经接口录入、不绑项目（从没上过项目的专家才清得掉），姓名带 `e2e-rg-` 前缀——清理函数按前缀认。
- [ ] **Step 2: 跑红**
  - Run: `./node_modules/.bin/jest src/expert/expert-admin.clear-roster.spec.ts` → 2 不过：顺序用例（两类申请行没被显式删）、读源码那条（没引用清单）。
  - Run（私有栈）: `./node_modules/.bin/jest --config test/jest-e2e.json expert-roster-guard -t '清空这个专家'` → 三条都红（改密、资料变更、忘记密码各一条）：清名单回 500，模拟的批准事务照常走完。护栏用例不要求红。
- [ ] **Step 3: 实现**：`clearExpertRoster` 的事务改成五步，并从 `../auth/account-delete-guard.util` 引入清单：
  1. 按 `DELETE_BEFORE_ACCOUNT_REFS` 逐项 `deleteMany({ where: { [ref.field]: { in: ids } } })`（照 `remove` 里那个循环的强转写法）——本人提的改密、资料变更申请，本来随账号级联删除，提前到删账号行之前；
  2. 断审计链（原样）；
  3. 删审查任务（原样）；
  4. `tx.passwordResetRequest.updateMany({ where: { matchedUserId: { in: ids } }, data: { matchedUserId: null } })`——外键本来就是删号时置空，提前的理由同第 1 步；
  5. 删账号行（原样）。

  事务上方与各步的注释写清：加锁顺序与删账号、三个批准事务一致（申请行 → 留痕链 → 账号行）；清单与删账号是同一份，新加「先占申请行、再改账号」的审批事务时在那里登记、这里自动跟上。
- [ ] **Step 4: 跑绿**：Step 2 的两个命令全过（单测全绿；e2e 新增 6 条、原有的照旧绿）；`tsc` 0。
- [ ] **Step 5: 提交** `fix(expert): 清空专家名单与批准事务同一个加锁顺序——先删本人提的申请行，再删账号行`

---

### Task 9：浏览器复验、全量验证、文档

**Files:**
- Modify: `CLAUDE.md`（安全审批、公告建行加锁、报错出口约定、专家库清空名单几处；ARS 守卫拦 Edit，走 Bash 脚本改）
- Modify: `water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md`（§3.6 的验收清单后补一行）
- Modify: 本计划（文末「执行记录」）

- [ ] **Step 1: 浏览器复验**（私有栈另起一轮夹具）
  - 四幕重跑（`run-final.sh`）：工作台忘记密码 18、账号管理 22、安全审批与通知页 37、供应商门户 24（供应商门户只为这一幕临时起）→ 全过。
  - 探针：角色回包慢 4、个人中心重复手机号 7、拒绝理由与本人撤回 9、两个人同时审批 12、申请已被别人办掉（Task 5 的新探针）→ 全过；白名单外写请求 0、页面异常 0。
  - 领导直达回归：领导打开 `/admin/accounts?tab=password&section=reset` → 只看到「当前账号不是管理员」，接口日志里三张列表接口零次。
- [ ] **Step 2: 全量验证**：`pnpm verify` 30 步全绿；`pnpm build:api` 0；e2e `audit-b1-06` 45/45、`auth` 20/20、`db-deadlock` 4/4、`expert-roster-guard`（新增 6 条、原有的照旧绿），本机时区与 `TZ=UTC` 各一遍；`bash scripts/copy-lint.sh` 过。干跑时前两道的数见下面「干跑记录」（整份 `pnpm verify` 干跑时没有跑，留到这一步；Task 6～8 的数执行时才有）。
- [ ] **Step 3: 文档**
  - `CLAUDE.md`：①核销脚本那句的 `-2` 补「含记录读不出来、没有有效期的在途码——对的码也不认」；②预留手机查重那句补「查重排在该入口里所有会写库的步骤之前」；③删账号那句补「事务里先显式删掉本人提的改密与资料变更申请（`DELETE_BEFORE_ACCOUNT_REFS`）再删账号行——与三个批准事务同一个加锁顺序；新加『先占申请行、再改账号』的审批事务时要同步登记」；④公告「锁等待被数据库判为死锁（P2034）→ 409」那句改成「锁等待被数据库判成死锁（`common/prisma-errors.util.ts` 的 `isDeadlockError`：`P2034`、原生查询的 `P2010`＋`40P01`、事务里模型查询的未知请求错误三种形态——只判 `P2034` 认不出真死锁）→ 409」，并补一句「e2e 里造真死锁：被回滚的是开始等锁满 1 秒时查到环的那一边，每个事务只查一次」；⑤「报错出口约定」①补「Prisma 没归类的错误（`PrismaClientUnknownRequestError`）对外恒『数据操作失败，请稍后重试。』、不按有没有汉字放行，原始报错只进日志——它带源码路径，路径里有汉字就整段放行」；⑥专家库「清空名单」①补「事务的加锁顺序与删账号、三个批准事务一致：先删本人提的改密与资料变更申请、断『匹配到本人』的忘记密码申请，再删账号行（清单与删账号同一份）」。
  - 规范 §3.6 验收清单后补一行「2026-12-16 遗留小项」。
  - 本计划文末写「执行记录」：提交、验证数字、先红后绿、裁定。
- [ ] **Step 4: 提交** `docs(auth): 审计第 6 处遗留小项——文档同步与执行记录`
- [ ] **Step 5: 拆栈**：`teardown.sh` 后独立核对（端口、库、容器、桶、私有 `.env`、开发 `.env` 指纹未变）。

## 干跑记录（2026-12-16，执行前按实际代码过了一遍）

你确认四条口径后，这份计划在私有栈上原样干跑了一遍：每个任务先把用例落到真实路径、在旧代码上看红，再落实现、看绿。脚本与日志都在 `/tmp/e2e-harness-audit06/`（`dry/` 是这一轮的：`patches.py`、`all-final.diff`〔12 个文件、+325 −24〕、`u-*.log`、`e-*.log`、`w-*.log`、`probe-rn-*.out`）。

| 任务 | 旧代码上跑红 | 落实现后跑绿 |
|---|---|---|
| 基线（分支头 `dbc42329c`，没动过） | — | 审计 e2e 38/38、auth e2e 20/20 |
| Task 1 | 单测 2 不过 92 过（红在 `expect(resolve).not.toHaveBeenCalled()`，护栏那条绿）；e2e 2 条都红在公司记录数多了 1 | 单测 94/94；e2e 这一段 2/2、整份 40/40；tsc 0 |
| Task 2 | 读源码 2 条红（冷却键写了两次；脚本里 `-1` 与 `ttl <= 0` 同在一支），行为那条绿；e2e 红在第一段（`ATTEMPTS_EXCEEDED`） | 单测 29/29；e2e 这一段 5/5（真 Redis）、整份 39/39 |
| Task 3 | 单测整套件跑不起来（TS2305），隔离转译看 3 不过 78 过；e2e 两条死锁用例都红（删号 500，40P01 出在 `tx.user.delete()`），两条护栏用例绿 | 单测 81/81；e2e「删账号」6/6，死锁用例连跑 5 遍都绿 |
| Task 4 | 红在第一个断言 | 过 |
| Task 5 | 单测两条红（新用例、跟着改的那一处钉）；探针 6 过 4 不过（两幕都是红字「该申请已处理」、这一行还在） | 单测过；探针 10/10 |
| 全部补丁落位 | — | 接口单测 483 套件 7395 用例全过（比分支头多 7 条）；接口 eslint 无新增、用例文件类型检查 0；审计 e2e 45/45、auth 20/20（本机时区与 `TZ=UTC` 各一遍）；工作台用例 541 过 0 不过 4 跳过、tsc 0、eslint 告警与分支头相同；copy-lint、hand-class-color、cgzxui 红牌闸都过 |

**原计划里不对、已经订正的地方：**

1. Task 3 的死锁用例原写法跑不出要的结果：删号请求没接 `.then`、也没 `await`，根本没发出去（supertest 是惰性的），接着 `eventually` 等不到锁；它的报错还被「`Do not know how to serialize a BigInt`」盖住（探针交回的是带 `bigint` 的行）。就算请求发出去了，原写法在事务回调里 `await deleting`——修好之后删号要等批准事务提交，批准事务又在等这个回调，自己把自己挂住。现在改成：模拟的批准事务占住申请行后发信号，外面发删号、等到它真的在等锁再放行；并且改密、资料变更两种申请各一条。
2. 跑红的形态三处写错：Task 3 不是「`tx.user.update` 抛 `P2034`」，是删号这一边 500；Task 3 单测是整套件跑不起来；Task 2 的 e2e 红在第一段、行为单测在旧代码上是绿的。
3. Task 2 给 `RACE` 表加了一项，`ids` 的初值没跟着补——类型检查 TS2741，整套 e2e 跑不起来。
4. Task 1 第二条 e2e 没有清理（第一条有）：跑红的那一次会把公司记录留在库里。
5. Task 3 顺序用例只断言了「申请行在账号行之前」，没管断审计链那一步；现在多断言一句。
6. Task 5 的探针补上了页面上的几个名字与用法（见 Step 1）。

**新发现（干跑时不在计划里、原打算另票；2026-12-16 你说「新发现拉进这份计划」，前三条已并进来——Task 6～8）：**

1. **公告那边「死锁转 409」的先例认不出真死锁。** `announcement.service.ts` 的 `runInProjectRowLock` 只判 `e?.code === 'P2034'`，它的用例是用 `Object.assign(new Error(...), { code: 'P2034' })` 造的。在私有库上（PostgreSQL 16.14、Prisma 6.19.3）造真死锁，抛出来的是：

   | 撞死锁的那一句 | 异常 | `e.code` | 出口闸对外 |
   |---|---|---|---|
   | 原生查询（`$executeRaw`／`$queryRaw`） | `PrismaClientKnownRequestError` | `P2010`（`e.meta.code` 是 `40P01`） | 500 `P2010`「数据操作失败，请稍后重试。」 |
   | 模型查询（交互式事务里） | `PrismaClientUnknownRequestError` | 没有 | 500 `INTERNAL_ERROR`，消息见下一条 |

   `P2034` 什么时候出现这次没有造出来；先例在自己那条路径上也没有端到端复现（上面是按「撞死锁的是哪一种语句」造的）。结论只到「`e.code === 'P2034'` 对这两种形态都不成立」。要修的话：一份共用的判法加一条真库用例，别再拿造出来的错误对象当依据。
2. **出口闸的英文兜底是按「消息里有没有汉字」判的。** `describeException` 对 `PrismaClientUnknownRequestError` 没有专门一支，落到「普通 Error」：消息里有汉字就原样对外。Prisma 的原始报错带源码路径——本机工作区在 `/home/asus/桌面/…` 下，「桌面」两个字让它整段放行（Task 3 跑红时回包里连路径带行号）；路径纯英文时（CI、生产容器的 `/app/…`）落到中文兜底句「服务器内部错误，请稍后重试或联系管理员」。生产上会不会有别的原始报错带着汉字，这次没查。
3. `clearExpertRoster` 与两个批准事务的同款顺序（Task 8）。

**并进来之后又核过的事实（Task 6～8 没有整段干跑，先红后绿留到执行时记进「执行记录」；探针 `dry/deadlock-victim-rule.cjs`、结果 `dry/deadlock-victim-rule.out`）：**

1. **真死锁里谁被回滚。** 每个等锁的事务只查一次环——开始等锁满 `deadlock_timeout`（私有库是 1000 毫秒）时查，查到环的那一边被中止；先等的一边过 1 秒时环还没成，之后不再查。实测：后等的一边隔 0 毫秒开等，被中止的是先等的；隔 1500、2600 毫秒开等，被中止的是后等的。所以要被测的一方**一定**被中止，就让另一方先等、等满 1.5 秒之后它再去等（Task 6 的 e2e）；Task 3、Task 8 只要求旧代码上会撞，照「被测的一方先等、看到它在等锁就放行」的写法即可。
2. 两种形态的原始报错全文都照录在 `.out` 里。模型查询那一种带源码路径与行号（本机在「桌面」下），出口闸对外的消息就是这一整段；原生查询那一种出口闸给的是「数据操作失败，请稍后重试。」、码 `P2010`。
3. 这条分支没有驱动适配器（`prisma-client-js`、`provider = "postgresql"`、接口依赖里没有 `@prisma/adapter-*`）——生产连金仓也是同一条路，形态相同。
4. `PasswordResetRequest.matchedUserId` 的外键是删号时置空（迁移 `20260701030336`）；管理端批准口只看「匹配到内部账号、带着新口令、待审」，夹具可以直接建行，不必走发码（发码口每分钟每 IP 限 5 次，护栏用例要连来 3 轮）。

**收尾：** 干跑完已把 12 个文件还原到分支头（`git status` 只剩本计划）、按分支头重建了接口的构建产物、拆了私有栈并独立核对（:4099、:3305 无监听；库 `water_erp_e2e_a06`、Redis 容器 `water-erp-redis-e2e-a06`、桶 `water-erp-e2e-a06` 都没了；工作区里的私有 `.env` 已删；开发 `.env` 指纹 `9d492364c0d714b3` 与起栈时相同）。

## 上线

- 接口与 :3005 同批部署。这一批前五处改动两端各自独立，谁先谁后都不出错；没有迁移，不需要数据订正。
- 并进来的三条（Task 6～8）都只在接口，随接口镜像走，同样没有迁移。Task 7 会让「Prisma 没归类的错误」对外那句话变掉：生产容器路径纯英文，现在是兜底句「服务器内部错误，请稍后重试或联系管理员」，之后是「数据操作失败，请稍后重试。」；响应码不变（`INTERNAL_ERROR`）。Task 6 之后公告的建行请求撞上真死锁回 409 `TX_CONFLICT`「操作与其他请求冲突，请重试」——工作台照常显示接口给的那句说明，前端不动。
- 上一轮计划「上线」一节的核对语句照旧有效，这里不新增。

## 执行记录

（2026-12-16，按你说的「开干 Native，新发现拉进这份计划」：同一个会话里逐任务做，每个任务先写用例、看红、再落实现、看绿；最后的整体评审与修复、拆栈记在本节末尾。脚本与日志都在 `/tmp/e2e-harness-audit06/`——这一轮执行的在 `dry/`（`u-*`、`e-*`、`w-*`、`tt-*`、`verify-exec.log`），浏览器那一轮的输出在 `results-exec/`、`results/`、`shots/`。）

**提交（分支 `worktree-audit-batch1-06-account-password`，基点 `dbc42329c`；当时没有合、没有推，合入与推送见本节末尾）**

| 任务 | 提交 | 先红后绿 |
|---|---|---|
| 按实际代码核实计划；并进三条 | `a3111fd17`、`cacf24963` | — |
| Task 1 手机查重挪到建档之前 | `cb40b4610` | 单测 2 不过 92 过（红在「按名字建档被调过」，护栏那条绿）→ 94/94；e2e 两条都红在公司记录数多了 1 → 整份 40/40 |
| Task 2 忘记密码验证码 | `f29f82e66` | 读源码 2 条红、行为那条旧代码上绿 → 29/29；e2e 红在第一段（`ATTEMPTS_EXCEEDED`）→ 整份 41/41 |
| Task 3 删账号加锁顺序 | `dc5fbb857` | 单测整套件跑不起来（TS2305），隔离转译 3 不过 78 过 → 81/81；e2e 两条死锁用例都红（删号 500，`40P01` 出在 `tx.user.delete()`）→ 整份 45/45，死锁用例连跑 5 遍 |
| Task 4 安全审批面板只认管理员 | `bd1c006d8` | 红在第一个断言 → 两份用例 16/16 |
| Task 5 通知页处理窗 | `ca1e20ca0` | 单测两条红 → 17/17，工作台全量 541 过 0 不过 4 跳过；浏览器探针修前 6 过 4 不过 → 修后 10/10 |
| Task 6 真死锁认得出 | `c0308ee6c` | 先落一个只回 false 的桩看红：判法 3 不过 1 过、公告那把锁 2 不过 229 过 → 235/235；e2e `db-deadlock` 4 条都红 → 4/4，连跑 3 遍 |
| Task 7 出口闸 | `367ad99df` | 新 4 条里 3 不过 → 22/22，`common/filters` 66/66；e2e 模型查询那条红在对外消息是原始报错全文 → 4/4，连跑 3 遍 |
| Task 8 清空专家名单 | `f61e3f6e1` | 单测 2 不过 14 过 → 16/16（把「断审计链」与「断忘记密码链」对调的变异体上顺序用例变红，还原后逐字一致）；e2e 三条真死锁用例红（清名单 500）→ 整份 20/20 |
| Task 9 文档与本记录 | 本提交 | 见下面三段 |

**全量验证（Task 9 Step 2）**

- `pnpm verify`：30 步全绿。接口单测 484 套件 7408 用例；node:test——共享包 82、供应商门户 747、工作台 541（跳过 4）、信息门户 73、专家门户 151、开评标管理端 84、助手 2、大屏 15、移动驾驶舱 35，都是 0 不过；红牌、文案巡检、手写类颜色三道闸与它们各自的自测都过。
- e2e（私有栈）：审计 45、auth 20、`db-deadlock` 4、`expert-roster-guard` 20——四个套件放进同一个 jest 进程（与 CI 同款），本机时区与 `TZ=UTC` 各一遍，都是 89/89。
- `pnpm build:api` 0；接口 eslint 0 错 187 告警、工作台 eslint 0 错 987 告警（与干跑时相同）。

**浏览器复验（Task 9 Step 1，按 Task 8 之后的代码重建接口）**

- 四幕：工作台忘记密码 18/18、账号管理 22/22、安全审批与通知页 37/37、供应商门户 24/24；四个探针：角色回包慢 4/4、个人中心重复手机号 7/7、拒绝理由与本人撤回 9/9、两个人同时审批 12/12。白名单外写请求 0、页面异常 0，接口日志里 429 与 ERROR/FATAL 都是 0 行。
- 通知页处理窗遇到已被别人办掉的申请（Task 5 的探针）：10/10。
- 领导直达回归（Task 4）：领导打开 `/admin/accounts?tab=password&section=reset` 停在原处，页面只有父页面那句「当前账号不是管理员」，三张列表接口浏览器侧 0 次、接口日志 0 行；阳性对照（管理员打开同一个地址）浏览器侧 6 次、接口日志 6 行——对照数得到，领导那一次的「零次」才算数。

**裁定（执行时定的，按先后；每条带错的代价）**

1. Task 6：计划说逐条看红用 TS2305＋隔离转译；实际新模块不存在时是 TS2307，隔离转译也跑不起来（运行时找不到模块）——先落一个只回 false 的桩看红，再写实现。桩不进提交，红是在旧判法（只认 `P2034`）的行为上看到的。错的代价：没有，只影响「红」是怎么看到的。
2. Task 8：e2e 的 `APPROVAL_LOCKS` 按计划原样不带类型时 TS2339（联合类型上没有 `matchedUserId`）——给数组补显式类型标注。计划漏了，行为不变。错的代价：没有。
3. Task 8：计划 Step 1 的顺序断言写的是「忘记密码链在审计链之前」，与 Step 3 的实现顺序、删账号 `remove()` 的顺序（`UNLINK_BEFORE_DELETE_REFS`：审计链在前）相反——以 Step 3 与删账号为准，单测断言随实现订正。两种相对顺序都把申请行排在账号行之前，都不成环（e2e 忘记密码那条真死锁用例绿）。错的代价：只是钉住的相对顺序不同，功能上无差别。
4. Task 8：读源码用例的尾界锚点计划写的是一句注释（去注释后找不到）——换成代码锚点 `REVEALABLE_EXPERT_FIELDS = [` 并断言找得到。错的代价：没有。
5. Task 9：四幕第一轮 s3、s4 与两个探针连着失败，接口日志里 11 次 `POST /api/auth/login` 429——登录限流默认 10 次/分/IP，私有 `.env` 漏了「放宽登录限流」的两个键。补上（`THROTTLE_LOGIN_LIMIT=1000`、`THROTTLE_LIMIT=6000`），重灌种子、重启后重跑全过。错的代价：浏览器复验看不到限流，而限流本来就不在这一幕里验。
6. Task 9：s1 那一条断言把密文钥号的首字母写死成开发回退钥（`sm1:d/…`）；私有 `.env` 带自己的 `FIELD_ENC_SECRET`，钥号首字母不是 d——断言改成与钥匙无关的判法（生效钥密封＋拆开等于账号预留手机）。原断言验的是「落的是密文」，新判法更严。错的代价：没有。
7. Task 9：Task 5 的探针要求处理窗里只有它自己的申请，四幕会留下待审的资料变更申请——四幕之后直接跑是 6 过 4 不过（行为那几条都过，红的是「窗内只有本人一条」这类前置断言）。重灌种子后先跑它，10/10；四幕的数用重灌前那一轮，探针的数用重灌后那一轮，不在同一个库上。错的代价：没有，两边各自在干净的库上。
8. Task 9：领导直达回归的探针补了一条阳性对照——第一版读接口日志那段按字符数切文件（文件大小是字节数），恒数到 0，「接口日志零次」是空过；对照把它跑了出来，改成按字节切之后对照数到 6 行、领导那一次 0 行。计划只写了「接口日志里三张列表接口零次」，没写对照。错的代价：没有，对照是加出来的。

**计划里订正的地方（执行时发现的，正文已改）**

1. Task 6 的跑红形态写成 TS2305＋隔离转译，实际是 TS2307、隔离转译也跑不起来——先落桩。
2. Task 8 单测的顺序断言与 Step 3、删账号的顺序相反——按 Step 3 改（裁定 3）。
3. Task 8 读源码用例的尾界锚点是一句注释——换成代码锚点（裁定 4）。
4. Task 8 e2e 的数组要带显式类型（裁定 2）。
5. Task 2 的整份数写成 39/39，执行时数的是 41/41（Task 1 的 40 条加新增 1 条）；上面「干跑记录」那一行是当时量到的数，没动。

**最后评审与拆栈**

**最后评审（2026-12-16，新开的评审员读整条分支的 11 个提交，报告留在 `/tmp/e2e-harness-audit06/final-review-minors.md`）**

- 结论：能合入。严重 0、要紧 0、次要 4，放下去没判 7 条。每一条都回到代码上核过再重新定级：没有要进修复这一轮的，修复这一轮是空的。
- 延后的次要项（三条，要不要另票由你定）：
  1. 批准资料变更在抢闸之前、事务之外按名字建公司记录（`password-requests.service.ts` 的 `approveProfileChange`）——两个管理员同刻批同一条改公司名的申请，后到者 400 而公司表多一条没人引用的记录。与 Task 1 同族的第三个入口；触发窗口极窄，那条记录按名字可以复用。
  2. 三份 e2e 的等锁探针数的是全库的等锁连接——CI 并行跑套件时别的等锁会让等待提前满足，死锁窗口没真正压到（终态断言仍真，不产生假红）。
  3. `clearExpertRoster` 的注释说「与删账号一致」，严格说多一步删审查任务——两处共享的子序列同序，注释可以说得更准。
- 顺手改的文档（次要第 4 条）：CLAUDE.md 补一句「通知页处理窗同口径」；规范那一行里「两条真死锁用例」订正成「Task 3、Task 8 各一组」。
- 放下没判的七条，逐条裁定（每条带错的代价）：
  1. 删账号、批准申请两条路撞上别的死锁不转 409——不做（口径 1）：顺序摆正之后没有已知的反序对；真撞上时数据库回滚一边、出口闸给通用句、`claimReview` 的条件写入挡住重复生效。错的代价：未知的死锁对上使用者看到的是 500「数据操作失败，请稍后重试。」而不是 409「请重试」。
  2. 挡闸查询与删除事务之间的时间窗（清空名单与删账号都有，既有设计、不在本计划范围）——删账号这边漏掉的关联被外键拦下回 409；**清空名单这边 `BidExpert` 的外键是级联，窗口里刚落的工作位会随账号一起删掉**。窗口是毫秒级，且要恰好是被清空的专家同一刻被确认进项目。修法要另行设计（事务里先锁账号行再复查，或外键改 Restrict）——留给你另票。错的代价：极小概率丢一条刚建的工作位与随之的评审记录。
  3. 通知页处理窗按「已处理」分流后不刷新外层列表与角标——口径 3 要的是窗口留着，而 `onDone` 会关窗；这一页没有轮询，外层要等下一次进页面或别的操作之后才更新；再点进去是空态加同一句蓝字说明，不会误批。错的代价：外层列表多显示一会儿已被办掉的那条。
  4. 注册审核、供应商审批中心没接「已处理」分流——后端只有三类申请的审批口回 `ALREADY_REVIEWED`，没有可接的行为。错的代价：没有。
  5. e2e 的环境护栏在 `CI=true` 时放行任意库名——CI 的一次性容器库与开发库同名，靠 CI 标记放行，与其余 e2e 套件同一惯例。错的代价：有人在本机把 `CI` 设成 `true` 去跑才会连到开发库。
  6. `eventually` 30×100ms（3 秒）的上限——被测请求到等锁点只要几十毫秒，窗口够宽。错的代价：极慢的 runner 上偶发一条红（「在等锁」超时），重跑即过。
  7. CLAUDE.md 没写通知页处理窗同口径——已补（见上）。

**拆栈（2026-12-16 12:29，拆后独立核对）**：`:4099`、`:3305`、`:3404`、`:6393` 都没有监听；库 `water_erp_e2e_a06`、Redis 容器 `water-erp-redis-e2e-a06`、桶 `water-erp-e2e-a06` 都没了；工作区里的私有 `.env` 已删；开发 `.env` 指纹 `9d492364c0d714b3`（6367 字节，2026-12-15 15:01:34）与起栈时相同；共用的库、容器、桶没动。账本留了一份在 `/tmp/e2e-harness-audit06/ledger-progress-minors.md`。

**合入与推送（2026-12-16 下午，按你说的「延后的次要项另票，推送」）**

- **取合并、没有变基**：远端 `main` 从分叉点 `ba560943c` 往前走了 115 个提交（到 `9528be25e`），上面那张表引用的 36 个提交编号要保住。合并提交 `9f076a79e`（本分支 36 提交 × 远端 115 提交）。推送是从这条分支快进到 `main`，不经过本地 `main`——主检出里本地 `main` 上有别的会话两个没推的提交。
- **两边都改过的文件 16 个，内容冲突 2 处**（合并前的旧式预演报的是 0 处，不作数）：
  - `account-admin.controller.ts`「查看账号密码」的接口摘要：取本分支的「查看供应商账号密码（非供应商账号不存副本，403）」——合并后的代码对非供应商账号是 403 `PASSWORD_VAULT_SUPPLIER_ONLY`，远端那句「内部人员账号无副本返回空」说的是改之前的行为。
  - `forgot-password-dialog.tsx`：取本分支的结构（申请人两栏已换成验证码去向的说明条）；远端在旧栏里把「发送中...」改成「发送中…」，把保留下来的「获取验证码」按钮同步成同一写法。
- **远端带进来的东西**：两条迁移（资格条款流 `20261211150000`、供应商投递附加唱标项 `20261214180000`；私有库从空库重放，272 条全过）、共享包源码改动（四个包重建）、整条术语巡查线（你 12-14 裁定的全系统口径）。按《术语基线》的「不再使用」各列把本分支新增的行扫了一遍：用户可见的只有上面那一处半角省略号，其余命中都在注释、展开语法与运维脚本的控制台输出里，没动。
- **远端 `main` 自己是红的**：`9528be25e` 的 CI（run 49725624218）validate 第 18 步接口单测不过——`ca-v3-decrypt.spec.ts` 5 条、`tender-text.service.spec.ts` 1 条，是两条线合并后留下的过期断言（解密监督日志的动作名已按采购方式取词，夹具是询比采购；取文调识别已带页数参数、来源与文档名），不是本分支引入的。合并树上本地复现了同样的 6 条。只动这两份用例，把它们同步到现行行为（提交 `fce1c48ad`，两套件 33 条转绿）；产品代码没改。
- **合并后的树上重验**（头 `fce1c48ad`）：
  - `pnpm verify`：30 步全绿。接口单测 503 套件 7749 用例；node:test——共享包 93、供应商门户 800、工作台 610（跳过 4）、信息门户 73、专家门户 163、开评标管理端 111、助手 2、大屏 15、移动驾驶舱 35，都是 0 不过；红牌、文案巡检、手写类颜色三道闸与它们各自的自测都过。
  - e2e（私有栈）：全量 31 套件 354 条全过。本计划的四个套件放进同一个 jest 进程（与 CI 同款），本机时区与 `TZ=UTC` 各一遍都是 89/89；`announcement-tender-source-key` 那一条只肯在名叫 `water_erp_e2e` 的库或 `CI=true` 下跑，在私有栈上带 `CI=true` 单独补跑 1/1（跑完自报仍是私有库）。
  - `pnpm build:api` 0。
  - 浏览器复验（按合并后的代码重建接口）：四幕 18/18、22/22、37/37、24/24；四个探针 4/4、7/7、9/9、12/12；通知页处理窗 10/10；领导直达 6 过 0 不过，对照数得到。白名单外写请求 0、页面异常 0，接口日志里 429 与 ERROR/FATAL 都是 0 行。账号管理那一幕里「（我）」的括号按远端的写法认全角、半角两种——这一条看的是本行有标记且两个按钮不可点。
- **延后的次要项**：按你的意思另票，不在这份计划里做。最后评审留下的三条（批准资料变更在抢闸之前、事务之外建公司记录；三份 e2e 的等锁探针数的是全库；清空名单的注释）与放下没判的那条时间窗（清空名单的挡闸查询与删除事务之间，`BidExpert` 外键是级联），位置与修法见上面「最后评审」一节。
- **本记录所在的提交之后**：再跑一遍 `pnpm verify`，取一次远端确认 `main` 没再动，然后推送，推送后拆栈。推送后的头与 CI 结论，仓库里的文档带不上自己的提交号，记在记忆里。
