# 审计第 6 处·评审修复遗留小项（7 条）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把评审修复收口时记下没修的 7 条小项修掉——实际是 6 件（第 2、7 条是同一件），每条先有会红的用例，再在私有栈上复验。

**Architecture:** 接在分支 `worktree-audit-batch1-06-account-password`（头 `dbc42329c`）上做，零迁移、零新接口、零新页面。接口三处：两处手机查重挪到按名字建档之前；验证码核销脚本把「没有有效期的在途码」归到过期、发码去掉一句冗余的冷却键写入；删账号事务先删本人提的申请行，与三个批准事务同一个加锁顺序。工作台两处：安全审批面板去掉走不到的领导分支；通知页处理窗里申请已被别人办掉时与面板同口径。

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

**不做（说明理由）：**

- 撞上别的死锁时把 500 换成 409「请重试」——不在本计划，理由干跑后改了。原写「照公告先例（`P2034` → `TX_CONFLICT`）各加一个 catch」，可是在私有库上造出真死锁，**先例那句 `e?.code === 'P2034'` 两种形态都认不出**（见「干跑记录」新发现 1）。要做得先有一份认得出真死锁的判法和一条真库用例，另票。
- 放宽领导进安全审批面板——不做。三类申请只有管理员能审是你 2026-11-24 的裁定，Task 4 只是把面板自己的判法改成与接口一致。
- 开发万能码那一路（`SMS_DEBUG_BYPASS`，非生产才认）不看有效期——不做：只在开发与测试环境认万能码，生产不进这条路。
- 专家库「清空名单」（`clearExpertRoster`）对同一批账号是「断审计链 → 删账号行 → 级联到申请行」，与两个批准事务理论上也有同款死锁——不做：得有一个从没上过项目的专家正好提着待审申请、同一刻被批准、同时有人在清名单；改动在 `expert-admin.service.ts`（这条分支没动过），另票。
- 出口闸把原始报错整段回给浏览器（见「干跑记录」新发现 2）——另票：那是 `describeException` 通用映射的事，影响面是全接口。
- e2e「九个端点」那一段，资料变更拒绝的请求体写的是 `{ note: 'e2e' }`（真的键是 `decisionNote`）——留着：只用在一条 403 用例里（角色守卫先拒，走不到校验管道），不影响判定。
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
- 用例与实现按任务切在 `/tmp/e2e-harness-audit06/dry/patches.py`（`t1_tests`、`t1_impl`……锚点对不上会直接报错；`restore` 把 12 个文件还原到分支头）。执行时照下面的步骤手写或用它落位都行，先后次序不变：先落用例、看它红，再落实现、看它绿。

## Review Focus

1. 编辑账号时同时填新公司名和别人的手机号：回 409，公司表不多出记录（Task 1 e2e）。
2. Redis 里一条没有有效期的验证码记录，用户输的是对的码：也按过期处理，不放行（Task 2 e2e）。
3. 删掉那句冗余的冷却键写入之后，短信网关失败：冷却仍在，验证码与当日计数回滚（Task 2：现有用例「短信发送失败 → 回滚…」已断言冷却保留，改后必须照旧绿）。
4. 批准改密、批准资料变更停在「占了申请行、还没改账号」时删这个账号：两边都不被数据库判成死锁，删号照常成功（两种申请各一条，Task 3 e2e）。
5. 通知页处理窗里只剩一条待审、被别人办掉后本人点「撤回」：这一行移出、显示「当前没有待处理项」、蓝字说明、窗口不关（Task 5 浏览器探针）。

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
- [ ] **Step 4: 跑绿**：Step 2 的两个命令全过（单测 29/29；e2e 这一段原 4 条照旧绿、5/5，整份 39/39；单测「短信发送失败 → 回滚…」那条断言了冷却保留，也照旧绿）。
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

### Task 6：浏览器复验、全量验证、文档

**Files:**
- Modify: `CLAUDE.md`（安全审批那一段里的三句；ARS 守卫拦 Edit，走 Bash 脚本改）
- Modify: `water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md`（§3.6 的验收清单后补一行）
- Modify: 本计划（文末「执行记录」）

- [ ] **Step 1: 浏览器复验**（私有栈另起一轮夹具）
  - 四幕重跑（`run-final.sh`）：工作台忘记密码 18、账号管理 22、安全审批与通知页 37、供应商门户 24（供应商门户只为这一幕临时起）→ 全过。
  - 探针：角色回包慢 4、个人中心重复手机号 7、拒绝理由与本人撤回 9、两个人同时审批 12、申请已被别人办掉（Task 5 的新探针）→ 全过；白名单外写请求 0、页面异常 0。
  - 领导直达回归：领导打开 `/admin/accounts?tab=password&section=reset` → 只看到「当前账号不是管理员」，接口日志里三张列表接口零次。
- [ ] **Step 2: 全量验证**：`pnpm verify` 30 步全绿；`pnpm build:api` 0；e2e `audit-b1-06` 45/45、`auth` 20/20，本机时区与 `TZ=UTC` 各一遍；`bash scripts/copy-lint.sh` 过。干跑时这几道的数见下面「干跑记录」（整份 `pnpm verify` 干跑时没有跑，留到这一步）。
- [ ] **Step 3: 文档**
  - `CLAUDE.md`：①核销脚本那句的 `-2` 补「含记录读不出来、没有有效期的在途码——对的码也不认」；②预留手机查重那句补「查重排在该入口里所有会写库的步骤之前」；③删账号那句补「事务里先显式删掉本人提的改密与资料变更申请（`DELETE_BEFORE_ACCOUNT_REFS`）再删账号行——与三个批准事务同一个加锁顺序；新加『先占申请行、再改账号』的审批事务时要同步登记」。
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

**新发现（都不在本计划里，另票）：**

1. **公告那边「死锁转 409」的先例认不出真死锁。** `announcement.service.ts` 的 `runInProjectRowLock` 只判 `e?.code === 'P2034'`，它的用例是用 `Object.assign(new Error(...), { code: 'P2034' })` 造的。在私有库上（PostgreSQL 16.14、Prisma 6.19.3）造真死锁，抛出来的是：

   | 撞死锁的那一句 | 异常 | `e.code` | 出口闸对外 |
   |---|---|---|---|
   | 原生查询（`$executeRaw`／`$queryRaw`） | `PrismaClientKnownRequestError` | `P2010`（`e.meta.code` 是 `40P01`） | 500 `P2010`「数据操作失败，请稍后重试。」 |
   | 模型查询（交互式事务里） | `PrismaClientUnknownRequestError` | 没有 | 500 `INTERNAL_ERROR`，消息见下一条 |

   `P2034` 什么时候出现这次没有造出来；先例在自己那条路径上也没有端到端复现（上面是按「撞死锁的是哪一种语句」造的）。结论只到「`e.code === 'P2034'` 对这两种形态都不成立」。要修的话：一份共用的判法加一条真库用例，别再拿造出来的错误对象当依据。
2. **出口闸的英文兜底是按「消息里有没有汉字」判的。** `describeException` 对 `PrismaClientUnknownRequestError` 没有专门一支，落到「普通 Error」：消息里有汉字就原样对外。Prisma 的原始报错带源码路径——本机工作区在 `/home/asus/桌面/…` 下，「桌面」两个字让它整段放行（Task 3 跑红时回包里连路径带行号）；路径纯英文时（CI、生产容器的 `/app/…`）落到中文兜底句「服务器内部错误，请稍后重试或联系管理员」。生产上会不会有别的原始报错带着汉字，这次没查。
3. `clearExpertRoster` 与两个批准事务的同款顺序（见「不做」）。

**收尾：** 干跑完已把 12 个文件还原到分支头（`git status` 只剩本计划）、按分支头重建了接口的构建产物、拆了私有栈并独立核对（:4099、:3305 无监听；库 `water_erp_e2e_a06`、Redis 容器 `water-erp-redis-e2e-a06`、桶 `water-erp-e2e-a06` 都没了；工作区里的私有 `.env` 已删；开发 `.env` 指纹 `9d492364c0d714b3` 与起栈时相同）。

## 上线

- 接口与 :3005 同批部署。这一批五处改动两端各自独立，谁先谁后都不出错；没有迁移，不需要数据订正。
- 上一轮计划「上线」一节的核对语句照旧有效，这里不新增。

## 执行记录

（执行后填）
