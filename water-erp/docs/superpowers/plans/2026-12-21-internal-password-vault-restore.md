# 内部账号存档密码恢复可查看 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 :3005 账号管理「改密」窗口重新显示内部账号的存档密码（专家账号除外），并把这条口径钉进代码、用例与文档。

**Architecture:** 口令副本归谁收成一个判法 `keepsPasswordVault(role)`，六个写入口与查看口都从它判；工作台窗口去掉按角色的闸。无迁移，接口先于工作台部署。

**Tech Stack:** NestJS + Prisma（`apps/api`，jest 单测与 e2e）；Next.js + React（`apps/web`，`tsx --test` 读源码用例）。

**Spec:** `water-erp/docs/superpowers/specs/2026-12-21-internal-password-vault-restore-design.md`

## Global Constraints

- **零数据库迁移**：`prisma/schema.prisma` 只改注释；改完 `cd apps/api && npx prisma validate` 须过。
- 判「口令副本归谁」只许 `keepsPasswordVault(role)` 一处；写入点只调 `encryptPasswordVaultFor(角色, 口令)`，不直接调 `encryptPasswordVault`。
- 读源码绊线保留：直接调 `encryptPasswordVault(` 的只许 `supplier/supplier.service.ts` 3 处、`supplier-portal/supplier-portal.service.ts` 1 处。
- 用户可见文案不出现英文；`@ApiOperation` 摘要不含英文（`logging/api-operation-summary.spec.ts`）；异常消息不夹枚举名、字段名、角色名。
- 副本的密钥 `PASSWORD_VIEW_SECRET` 由各组用例自己给（`beforeAll` 设、`afterAll` 还原）——单测别依赖 `apps/api/.env`。
- 只在 `water-erp/` 根目录跑 `pnpm --filter api test -- <pattern>`（`apps/api` 目录内不跑 pnpm）。
- **开发链在跑**（:4001 带监听重编译）：每次保存都要能编译——先加新函数、后改调用方，不改函数签名。
- 提交只 `git add` 任务里列的路径；提交后核 `git diff --cached --stat` 为空。**不推送**（等用户说）。

## Review Focus

1. **查看一个没有副本的内部账号**（旧副本已被清）——窗口该说「没有存档的密码……重置一次后就可以查看」，不该报错。→ 任务 2 用例「查看没有副本的内部账号」。
2. **申请不带副本、账号上还有旧副本**——批准后必须清空，否则窗口把改之前的旧密码当成当前密码。→ 任务 4 用例「改密申请不带副本 → 批准时清空」「忘记密码申请不带副本 → 批准时清空」。
3. **专家账号走查看口**——403，且不留「已查看」审计。→ 任务 2 用例「查看专家账号的密码」、任务 6 e2e。
4. **改角色之后**——口令没变，旧副本要留着（仍是当前密码）。→ 任务 2 用例「改角色不动口令副本」。
5. **生产没配 `PASSWORD_VIEW_SECRET`**——内部账号与供应商一样不存，不抛错。→ 任务 1 用例「没配密钥 → 谁都不存」。

---

### Task 1: 口令副本归谁——单一判法

**Files:**
- Modify: `water-erp/apps/api/src/auth/password-vault.util.ts`
- Test: `water-erp/apps/api/src/auth/password-vault.util.spec.ts`
- Modify（只改注释）: `water-erp/apps/api/prisma/schema.prisma:142`

**Interfaces:**
- Produces: `keepsPasswordVault(role: string | null | undefined): boolean`——供应商、`INTERNAL_ROLES`（admin／leader／staff／bid_host）、`internal_user` 为真，其余为假；`encryptPasswordVaultFor(role, plain): string | null` 签名不变，改按它判。

- [ ] **Step 1: 写失败的用例**——`password-vault.util.spec.ts` 里把 `describe('encryptPasswordVaultFor')` 换成下面两组，文件头的说明改成「口令副本归供应商与内部账号（2026-12-21 用户裁定恢复），专家不存」：

```ts
describe('encryptPasswordVaultFor', () => {
  // beforeAll / afterAll 原样保留（给 PASSWORD_VIEW_SECRET）

  it.each(['admin', 'leader', 'staff', 'bid_host', 'internal_user', 'supplier'])(
    '%s 账号 → 存密文，能解回原密码',
    (role) => {
      const vault = encryptPasswordVaultFor(role, 'Passw0rd123');
      expect(vault).toEqual(expect.any(String));
      expect(vault).not.toContain('Passw0rd123');
      expect(decryptPasswordVault(vault)).toBe('Passw0rd123');
    },
  );

  it.each(['bid_expert', undefined])('专家账号或缺角色（%s）→ 不存副本', (role) => {
    expect(encryptPasswordVaultFor(role, 'Passw0rd123')).toBeNull();
  });

  it('没配密钥 → 谁都不存（与原加密函数的降级行为一致）', () => {
    const saved = process.env.PASSWORD_VIEW_SECRET;
    delete process.env.PASSWORD_VIEW_SECRET;
    try {
      expect(encryptPasswordVaultFor('supplier', 'Passw0rd123')).toBeNull();
      expect(encryptPasswordVaultFor('staff', 'Passw0rd123')).toBeNull();
    } finally {
      process.env.PASSWORD_VIEW_SECRET = saved;
    }
  });
});

describe('keepsPasswordVault', () => {
  it('供应商、四类内部角色、待审核的内部注册 → 存；专家、空、缺、未知角色 → 不存', () => {
    expect(['supplier', ...INTERNAL_ROLES, 'internal_user'].every(keepsPasswordVault)).toBe(true);
    expect(['bid_expert', '', undefined, null, 'root'].map((role) => keepsPasswordVault(role))).toEqual([false, false, false, false, false]);
  });
});
```

  `describe('口令副本写入点')` 原样保留。引入处补 `keepsPasswordVault` 与 `INTERNAL_ROLES`（`./auth-scope`）。

- [ ] **Step 2: 跑一遍，确认是红的**

Run: `pnpm --filter api test -- password-vault.util`
Expected: FAIL——`keepsPasswordVault` 未导出；红的原因是缺函数与新口径，不是别的。

- [ ] **Step 3: 实现**——`password-vault.util.ts` 头注释改成现行口径（含一句：这是用户裁定的产品决策，2026-12-15 审计整改曾收窄、2026-12-21 用户裁定恢复；要改口径须用户裁定），加 `keepsPasswordVault`，`encryptPasswordVaultFor` 改为 `return keepsPasswordVault(role) ? encryptPasswordVault(plain) ?? null : null;`

- [ ] **Step 4: `schema.prisma:142` 的注释改口径**——`passwordVault String? // 存档密码副本：AES-256-GCM 加密（供应商与内部账号，改密同步更新；专家账号只存哈希——2026-12-21 用户裁定）`

- [ ] **Step 5: 跑用例、校验表结构**

Run: `pnpm --filter api test -- password-vault.util && (cd apps/api && npx prisma validate)`
Expected: 用例全过；`schema.prisma is valid 🚀`（`prisma format` 不许跑）。

- [ ] **Step 6: 提交**——`git add` 上面三个文件；`fix(auth): 口令副本归供应商与内部账号——单一判法 keepsPasswordVault（2026-12-21 用户裁定恢复）`

---

### Task 2: 账号管理——建号、改角色、查看口

**Files:**
- Modify: `water-erp/apps/api/src/auth/account-admin.controller.ts`（头注释 32–33、`revealPassword` 296–323、`create` 424–426、`update` 477–478、`resetPassword` 注释 505 与 512–514）
- Test: `water-erp/apps/api/src/auth/account-admin.controller.spec.ts:136-264`

**Interfaces:**
- Consumes: 任务 1 的 `keepsPasswordVault`。
- Produces: `GET /auth/admin/accounts/:id/password` 对专家账号 403 `{ error: '这类账号不保存密码副本，无法查看', code: 'PASSWORD_VAULT_NOT_STORED' }`；其余角色 `{ password: string | null, hasVault: boolean }`。`PASSWORD_VAULT_SUPPLIER_ONLY` 废除。

- [ ] **Step 1: 把用例翻成新口径**——describe 改名 `AccountAdminController — 口令副本：供应商与内部账号存、专家不存`，头注释写明 12-15 收窄、12-21 用户裁定恢复。逐条：

```ts
  it('建号（采购中心角色）存口令副本', …)             // decryptPasswordVault(data.passwordVault) === 'Passw0rd123'
  it.each(['admin', 'leader', 'staff', 'bid_host'])('管理员重置 %s 账号的密码 → 口令副本随新密码更新', …)   // 解出 'NewPassw0rd123'
  it('管理员重置专家账号的密码 → 不存口令副本', …)       // data.passwordVault === null
  // 「重置供应商账号 → 存」「重置的账号不存在」「查看供应商账号 → 解密返回并写审计」「不改角色的资料修改」「供应商账号列表只下发 hasVault」五条不动

  it.each(['admin', 'leader', 'staff', 'bid_host', 'internal_user'])('查看 %s 账号的密码 → 解密返回并写审计', async (role) => {
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', username: 'cgzx01', role, passwordVault: encryptPasswordVault('Passw0rd123') });

    await expect(controller.revealPassword('u1', ADMIN)).resolves.toEqual({ password: 'Passw0rd123', hasVault: true });
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: '查看账号密码', resourceId: 'u1', details: { target: 'cgzx01', role, hit: true } }),
    }));
  });

  it('查看没有副本的内部账号 → password 为空、hasVault 为 false，审计记没查到', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', username: 'cgzx01', role: 'staff', passwordVault: null });

    await expect(controller.revealPassword('u1', ADMIN)).resolves.toEqual({ password: null, hasVault: false });
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ details: { target: 'cgzx01', role: 'staff', hit: false } }),
    }));
  });

  it('查看专家账号的密码 → 403 PASSWORD_VAULT_NOT_STORED，不留「已查看」审计', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'e1', username: '某专家', role: 'bid_expert', passwordVault: encryptPasswordVault('Passw0rd123') });

    await expect(controller.revealPassword('e1', ADMIN)).rejects.toMatchObject({ response: { code: 'PASSWORD_VAULT_NOT_STORED' } });
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('改角色不动口令副本——口令没变，旧副本仍是当前密码', async () => {
    prisma.user.update.mockResolvedValue(row({ role: 'leader' }));

    await controller.update('u1', { role: 'leader' }, ADMIN);

    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ role: 'leader' });
    expect(prisma.user.update.mock.calls[0][0].data).not.toHaveProperty('passwordVault');
  });
```

- [ ] **Step 2: 跑一遍，确认是红的**

Run: `pnpm --filter api test -- account-admin.controller.spec`
Expected: FAIL——红的应是「建号存口令副本」（建行根本没带副本）、「查看五类账号」「查看没有副本的内部账号」（仍 403）、「查看专家账号」（码还是 `PASSWORD_VAULT_SUPPLIER_ONLY`）、「改角色不动口令副本」；「重置四类角色」「重置专家」两条在任务 1 之后已是绿的，不算。逐条红的原因都是口径。

- [ ] **Step 3: 实现**——`revealPassword` 的闸换成 `if (!keepsPasswordVault(account.role))`、摘要改「查看账号存档密码（专家账号不存副本，403）」；`create` 的建行加 `passwordVault: encryptPasswordVaultFor(dto.role, dto.password)`；`update` 删掉清副本那一行与它的注释；头注释补一行 2026-12-21 的口径；`resetPassword` 只改注释。

- [ ] **Step 4: 跑到绿**

Run: `pnpm --filter api test -- account-admin.controller.spec api-operation-summary exception-copy`
Expected: 全过（后两份是摘要与文案的守卫）。

- [ ] **Step 5: 提交**——`git add` 上面两个文件；`fix(auth): 账号管理恢复内部账号存档密码——建号存、改角色不清、查看口放行（专家 403）`

---

### Task 3: 管理端注册与注册审核

**Files:**
- Modify: `water-erp/apps/api/src/auth/auth.service.ts`（`register` 建行 120–123、`approveUser` 471–473）
- Test: `water-erp/apps/api/src/auth/auth.service.register-rules.spec.ts:69-122`

- [ ] **Step 1: 写失败的用例**——describe 改名「管理端注册存口令副本；审核通过不动副本」：

```ts
  it('register：账号落库带口令副本', async () => {
    const { prisma, service } = mkService();

    await service.register({ ...dtoPayload } as RegisterDto);

    const data = prisma.user.create.mock.calls[0][0].data;
    expect(data.role).toBe('internal_user');
    expect(decryptPasswordVault(data.passwordVault)).toBe('Passw0rd123');
    expect(data.passwordHash).toEqual(expect.any(String));
  });

  it('approveUser：激活时不动口令副本', async () => {
    const { prisma, service } = mkService();
    prisma.user.findUnique.mockResolvedValue({ /* 原样 */ });

    await service.approveUser('u1', { id: 'adm-1' });

    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ isActive: true, role: 'staff' });
    expect(prisma.user.update.mock.calls[0][0].data).not.toHaveProperty('passwordVault');
  });
```

- [ ] **Step 2: 跑一遍，确认是红的**

Run: `pnpm --filter api test -- register-rules`
Expected: FAIL——注册不带副本、审核通过把副本清空。

- [ ] **Step 3: 实现**——`register` 建行加 `passwordVault: encryptPasswordVaultFor('internal_user', dto.password)` 并补回引入；`approveUser` 的 `data` 改回 `{ isActive: true, role: finalRole }`。

- [ ] **Step 4: 跑到绿**

Run: `pnpm --filter api test -- auth.service`
Expected: `auth.service` 下各份用例全过。

- [ ] **Step 5: 提交**——`git add` 上面两个文件；`fix(auth): 管理端注册存口令副本，注册审核通过不再清空`

---

### Task 4: 审批通过——随申请更新，申请不带副本就清空

**Files:**
- Modify: `water-erp/apps/api/src/auth/password-requests.service.ts`（`approveChange` 566–569、`approveReset` 666–668，及两处提交的注释 143、303）
- Test: `water-erp/apps/api/src/auth/password-requests.spec.ts:863-997`

**Interfaces:**
- Consumes: 任务 1 的 `keepsPasswordVault`。
- Produces: 两处审批通过写 `passwordVault = keepsPasswordVault(账号角色) ? (申请里的副本 ?? null) : null`。

- [ ] **Step 1: 把用例翻成新口径**——describe 改名「口令副本：供应商与内部账号存、专家不存」，`INTERNAL` 只留 admin／leader／staff／bid_host：

```ts
  it.each(INTERNAL)('%s 账号提交改密申请 → 存口令副本')                       // 解出 'New12345'
  it('专家账号提交改密申请 → 不存口令副本')
  it.each(INTERNAL)('批准 %s 账号的改密申请 → 副本随申请更新')                 // 解出 'New12345'
  it('批准专家账号的改密申请 → 口令副本置空')
  it.each([...INTERNAL, 'supplier'])('%s 账号的改密申请不带副本 → 批准时清空账号上的旧副本', …)   // toMatchObject({ passwordVault: null })
  it.each(INTERNAL)('%s 账号提交忘记密码申请 → 存口令副本')
  it.each(INTERNAL)('批准 %s 账号的忘记密码申请 → 副本随申请写入')
  it('批准专家账号的忘记密码申请 → 口令副本置空')
  it.each([...INTERNAL, 'supplier'])('%s 账号的忘记密码申请不带副本 → 批准时清空账号上的旧副本', …)
  // 「供应商提交改密／忘记密码 → 存」「批准供应商的改密／忘记密码 → 副本随新密码」四条不动
  // 原「供应商的旧申请没有副本 → 不动账号上的副本」两条即上面 it.each 里的 supplier 一档
```

- [ ] **Step 2: 跑一遍，确认是红的**

Run: `pnpm --filter api test -- password-requests.spec`
Expected: FAIL——内部账号批准后置空（应为随申请更新）、不带副本时不动（应为清空）。

- [ ] **Step 3: 实现**——两处审批的展开换成一句 `passwordVault: keepsPasswordVault(<账号角色>) ? <申请里的副本> ?? null : null`（改密用 `req.user?.role`／`req.requestedPasswordVault`，忘记密码用 `req.matchedUser?.role`），注释写明「不带副本就清空」的原因；两处提交只改注释。

- [ ] **Step 4: 跑到绿**

Run: `pnpm --filter api test -- password-requests`
Expected: 全过（含同文件后面的并发、防重复处理几组）。

- [ ] **Step 5: 提交**——`git add` 上面两个文件；`fix(auth): 审批通过恢复内部账号口令副本；申请不带副本时清空旧副本`

---

### Task 5: 删掉与现行口径相反的订正脚本

**Files:**
- Delete: `water-erp/apps/api/scripts/purge-internal-password-vault.ts`
- Delete: `water-erp/apps/api/scripts/purge-internal-password-vault.spec.ts`

- [ ] **Step 1: 删两个文件**——`git rm` 这两个路径。

- [ ] **Step 2: 核对没有别处引用**

Run: `git grep -n "purge-internal-password-vault" -- ':!*.md'`
Expected: 无输出（文档里的历史记载由任务 8 补注）。

Run: `pnpm --filter api test -- password-vault`
Expected: 全过。

- [ ] **Step 3: 提交**——`chore(auth): 删掉清内部账号口令副本的订正脚本——与 2026-12-21 裁定相反`

---

### Task 6: 端到端——查看存档密码、重置后可查

**Files:**
- Modify: `water-erp/apps/api/test/audit-b1-06-account-password-approval.e2e-spec.ts:696-717`

- [ ] **Step 1: 把那条用例翻过来，并补一条「重置后可查」**

```ts
  describe('口令副本：供应商与内部账号存、专家不存；个人资料密封', () => {
    it('查看存档密码：工作人员与供应商都拿到明文；专家账号哪怕库里留着副本也 403', async () => {
      // 三家都先写上副本；查看口按角色判，不看有没有副本
      // staffAId / supplierAId → 200 { password: OLD_PASSWORD, hasVault: true }
      // expertId → { status: 403, code: 'PASSWORD_VAULT_NOT_STORED' }
      // 供应商列表只下发「有没有副本」——原断言保留
      // finally 把 staffAId、expertId 的副本置回 null
    });

    it('管理员重置工作人员的密码 → 存档密码随之可查', async () => {
      // 现建一个工作人员账号（mkUser，夹具同款），reset-password 到 'Reset#a06Pass1'
      // 再查 → { status: 200, password: 'Reset#a06Pass1' }；finally 删掉这个账号
    });
```

- [ ] **Step 2: 在隔离环境跑这一份**——e2e 会清库重灌，**不许连开发库**。按记忆「本地 e2e 隔离环境配方」用 `/tmp/e2e-harness/`（库名须是 `water_erp_e2e`；脚本不在了就照配方重建；库落后于当前迁移先重建）。

Run: `bash /tmp/e2e-harness/run.sh audit-b1-06-account-password-approval`
Expected: 这一份全过（含新加的一条）。跑不成（环境搭不起来或共享库被占）就如实记下，留给 CI，不连开发库硬跑。

- [ ] **Step 3: 提交**——`git add` 上面一个文件；`test(auth): 端到端——内部账号可查看存档密码、专家 403、重置后可查`

---

### Task 7: 工作台「改密」窗口

**Files:**
- Modify: `water-erp/apps/web/src/components/admin/account-management-panel.tsx:1048-1063、1109-1142`
- Modify（只改注释）: `water-erp/apps/web/src/lib/api/accounts.ts:75`、`water-erp/apps/web/src/app/(main)/notifications/page.tsx:297`
- Test: `water-erp/apps/web/src/lib/password-reset.test.ts:101-127`

- [ ] **Step 1: 写失败的用例**——那条读源码的用例改名并换断言（`flat` 会去注释、压空白）：

```ts
test("账号管理改密弹窗：进窗口即查存档密码并显示「原密码」", () => {
  // panel / modal 的取法原样
  assert.ok(!modal.includes("canReveal"), "不按角色决定查不查——「改密」只在工作人员列表里有，按角色判等于永远不显示");
  assert.match(modal, /useEffect\(\(\) => \{ let alive = true; revealAccountPassword\(account\.id\)/, "进窗口就查存档密码");
  assert.equal(modal.split("revealAccountPassword(").length - 1, 1, "弹窗里只有这一处调用");
  assert.ok(
    modal.includes('<span className="mb-1.5 block text-xs font-medium text-[color:var(--muted-foreground)]"> 原密码（系统存档的当前密码）'),
    "「原密码」区块不在任何条件里",
  );
  assert.ok(modal.includes("查不到；重置一次后就可以查看。"), "没有副本时提示重置一次后就可以查看");
  // 供应商列表 hasVault 的两条断言原样保留
});
```

- [ ] **Step 2: 跑一遍，确认是红的**

Run: `pnpm --filter web test`
Expected: FAIL——只这一条红（源码里还有 `canReveal`）。

- [ ] **Step 3: 实现**——窗口改回 12-15 之前的样子：去掉 `canReveal` 与效果里的提前返回、「原密码」区块不再包在条件里、没有副本的说明补回「；重置一次后就可以查看。」；两处注释写明 2026-12-21 用户裁定恢复。`accounts.ts` 与通知页的注释去掉「仅供应商账号」「工作人员账号无副本」的说法。

- [ ] **Step 4: 跑到绿**

Run: `pnpm --filter web test`
Expected: 全过。

- [ ] **Step 5: 提交**——`git add` 上面四个文件；`feat(web): 账号管理改密窗口恢复显示内部账号的存档密码（2026-12-21 用户裁定）`

---

### Task 8: 文档——把这次裁定记进去

**Files:**
- Modify: `CLAUDE.md:318`（仓库根；ARS 守卫拦编辑工具，**用 Bash 改**）
- Modify: `water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md`（§3.6 设计第 4 条后）
- Modify: `water-erp/docs/superpowers/plans/2026-12-14-audit-batch1-06-account-password-approval.md`（执行记录「与规范、计划不一致处的裁定」后）
- Modify: 本计划文末（执行记录）

- [ ] **Step 1: CLAUDE.md**——把「**口令副本只给供应商账号**：……`--execute` 才清）。」整句换成：口令副本归供应商与内部账号（四类内部角色与待审核的内部注册），专家不存；归谁只看 `keepsPasswordVault(role)`；建号、管理端注册、管理员重置、提交与审批通过都存，改角色不动副本；申请不带副本时批准后清空旧副本；查看口对专家 403 `PASSWORD_VAULT_NOT_STORED`；供应商列表只下发 `hasVault` 照旧；**这是产品决策不是漏洞**（审计报告 2026-11-23 的 P5-1 曾据此收窄，12-17 发版后用户报「改密看不见密码」），审计再提、改口径须用户裁定；订正脚本已删勿恢复；指向本次 spec。

- [ ] **Step 2: 审计设计稿与旧计划各补一段**——设计稿 §3.6 第 4 条末尾加「**2026-12-21 用户裁定恢复**」一句并指向本次 spec；旧计划的执行记录里注明 T4 与订正脚本已被本次裁定推翻、脚本已删。

- [ ] **Step 3: 提交**——`git add` 上面四个文件；`docs(auth): 记下 2026-12-21 裁定——内部账号存档密码恢复可查看，审计 P5-1 自此是产品决策`

---

### Task 9: 收尾校验

- [ ] **Step 1: 全量校验**——不在主检出跑 `pnpm verify`（开发链在跑会重启风暴）；按记忆「拉取main配方」在隔离副本里用 CI 同款 `.env` 跑 `pnpm verify`，28 步全绿。跑不成就把跑过的闸逐项列出来。
- [ ] **Step 2: :3005 实走**——无头浏览器登 :3005（换用户不在用的种子管理员账号，查完即登出），工作人员列表点「改密」：有副本的账号显示「原密码」并可点眼睛显示；再重置一次、重开窗口，显示的是新密码。只关 socket.io 与证书助手的长连接，别关全部长连接（页面会不水合）。
- [ ] **Step 3: 独立评审**——一个没看过这次改动的评审者读整段差异（安全口径回退，值得换一双眼睛）； findings 逐条核实后处置。
- [ ] **Step 4: 提交计划文末的执行记录**；向用户报：提交清单、未推送数、上线要点（接口先于工作台；哪些账号立刻能看、哪些要再改一次密；生产库只读核对语句）。

## 执行记录（2026-12-21）

**执行方式**：同一会话内逐任务做（不派实施子代理），每一步先红后绿；直接落在主检出的 `main` 上（不另开隔离工作树，见下面裁定 1）。零数据库迁移（`prisma/schema.prisma` 只改注释，`prisma validate` 通过）。逐任务的红绿证据在执行台账里，这里只留结论。

| 提交 | 内容 |
|---|---|
| `d00b7235c` | 设计稿 |
| `657dc9a97` | 实施计划（本文件） |
| `9d793ec6a` | 任务 1：单一判法 `keepsPasswordVault(role)`（供应商、四类内部角色、待审核的内部注册），`encryptPasswordVaultFor` 按它判 |
| `926320b23` | 任务 2：建号存副本、改角色不清、查看口对专家 403 `PASSWORD_VAULT_NOT_STORED` |
| `9344e8bcb` | 任务 3：管理端注册存副本，注册审核通过不清 |
| `5ae5045c6` | 任务 4：两处审批——存副本的角色随申请更新，申请不带副本时清空旧副本；专家置空 |
| `5f8a1d41c` | 任务 5：删订正脚本与其用例 |
| `73bac2e5e` | 任务 6：端到端——内部账号可查看、专家 403、重置后可查、建号即可查、忘记密码批准后存档密码跟着换 |
| `4804ec445` | 任务 7：工作台「改密」窗口恢复「原密码」 |
| `b3dc9629c` | 任务 7 期间：接口被拒的提示改用用户口径（文案巡检闸拦下「密码副本」） |
| 本提交 | 任务 8：文档 |

**验证**

- 单测：`password-vault.util.spec` 12 条；任务 2 三份 92 条；任务 3、4 认证目录回归 22 份 485 条；任务 5 12 条。
- 端到端（隔离库 `water_erp_e2e`，私有挂载命名空间）：新用例配改动前的实现 5 红 42 过（把 `657dc9a97` 的接口源码归档到对照目录跑）；旧用例配旧实现 45 过作对照；新用例配新实现 47 过。
- 工作台：全套 654 条（650 过、4 跳过）；类型检查、代码检查、文案巡检闸通过。

**与设计、计划不一致处的裁定**

1. 在主检出的 `main` 上做，不另开隔离工作树——仓库里同类小改动都直接落 `main`，开发链在跑、:3005 可直接实走。代价：别的会话同时在主检出开工时会卷入半成品（只 `git add` 明确路径、提交前查状态兜住）。
2. 任务 3、4 的实现合在同一批存盘里——叠树还在，每存一次盘接口重启一次。代价：这两个任务的红绿没有分开看（两份同跑 12 红、154 绿）。
3. 端到端「查看存档密码」拆成两条用例（工作人员与供应商拿到明文／专家 403）——每条只说一件事、各自单独看红。
4. 端到端里「忘记密码批准后内部账号不留副本」那条在新实现上也红（申请提交时就按角色存了新密码的副本），翻成「批准后管理员查到的是新密码」。日后若裁定改成批准时清副本，要先改这里。
5. 端到端「账号管理写动作留痕」那条里补两句：建号后即可查、重置后查到新密码——建号存副本是用户抱怨的另一半，此前端到端没覆盖。
6. 工作台读源码用例里「『原密码』区块不在任何条件里」的断言加强成精确比较正文容器到标签之间的全部文字——计划里给的断言在收窄后的源码上也是绿的。
7. 旧计划的「上线前核对清单」第 1 项（跑订正脚本）标明作废——脚本已删、口径相反；计划只说了在它的执行记录里补记。
8. 文案：接口被拒的提示原写「不保存密码副本」，文案巡检闸把「密码副本」列为研发黑话——改成「这类账号不存档密码，无法查看」。

**过程中的一件事：开发链叠树。** 改接口源码时主检出上叠了 22 棵监听重编译的树，一起重编译、抢同一个 `dist` 与 4001 端口，开发接口断了约 3 分钟；停下问用户，用户选「现在清树重启」，按 `dev:kill` 后重起 `pnpm dev` 恢复。根因在守护脚本 `scripts/dev-api-guard.sh`：每 10 秒探活、连续 3 次失败（30 秒）就补种一棵且不清旧树，而接口冷启动约 100 秒、热重启 30–50 秒——重启超过 30 秒就多一棵。本次没有改守护脚本，另票处理。

## 终审与修复（2026-12-21）

**独立评审**（全新上下文的评审者读整段差异 `615c42ca6..163fc20cf`，亲跑接口四份单测 249 条、三份守卫 12 条、工作台读源码用例 6 条与 `prisma validate`）：结论「能合并」。五条 Review Focus 逐条守住，全库扫 `passwordVault` 读写与账号整行出口无漏网，台账 Ruling 逐条掂过都成立。

**严重 0 ｜ 重要 1 ｜ 次要 6。重要那一条已修（先红后绿）：**

- **专家档案接口整行回出**（`expert/expert.service.ts` 的 `GET/PATCH /expert/profile`）：原只剥 `passwordHash`，`passwordVault`/`webSessionId`/`sessionMeta`/`phoneIdx` 随响应回给专家本人。已把五列一并剥掉；新用例两条先红（响应里还带着副本密文）后绿，`expert.service.spec` 291 条全过。
- **专家账号的存量残留没有清理路径**：设计稿「部署与存量」补上三条只读核对与「只动 `bid_expert`」的置空语句（与已删的订正脚本不同——那个清内部账号，与恢复后的口径相反）；CLAUDE.md 专家那句旁注「存量如残留副本须订正」。生产有没有残留取决于 12-15 的订正脚本是否跑过，上线时按语句核对即可。
- 顺带修掉评审指出的漂移注释（`password-requests.service.ts:545`「口令副本只给供应商账号」）。

**次要 6 条全部暂缓**（记在执行台账）：①改密窗口 `.catch` 把 403/网络错误与「没有副本」合流、提示重置（恢复前就是如此，设计稿说改回原样）；②「没有存档的密码」文案覆盖不全（seed 账号、手机号登录的 admin 不属文案说的两种）；③绊线不认「拷现成密文」的写法；④`expert-admin.service.ts:740` 录入专家的**新建**响应同样整行回出（敏感列在新建行上恒为 null，今天不漏真数据）；⑤通知页「查看账号密码」审计的 `role` 值以英文角色名裸出；⑥供应商列表 toast「或者不是供应商账号」措辞陈旧。

**e2e 全量（隔离库空库重灌，TZ=UTC）**：首次 32 套件 362 条，4 红在 `bid.e2e-spec.ts` 与 `sealed-bid-backup.e2e-spec.ts`（旧轨投递期望 `LEGACY_TRACK_CLOSED` 实际 `INTENT_REQUIRED`）——远端 12-18 的意向闸改动（`2c080a0c7`，「意向闸先于既有闸门」）没同步这两份 e2e（自 10-18 起没改过），与本线无关。2026-12-21 用户指示「把 4 条旧红修掉」：两份套件的旧轨用例改为先直建 `SupplierBidIntent` 意向行再提交（意向确认链路本身由 `supplier.e2e` 资格条款链路覆盖），全量复跑全绿。
