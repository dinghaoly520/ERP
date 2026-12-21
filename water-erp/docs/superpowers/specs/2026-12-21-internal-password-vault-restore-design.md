# 内部账号的存档密码恢复可查看（「改密」窗口）设计

日期：2026-12-21｜状态：用户已裁定并批准实施（「恢复」→「按建议」）

## 来由

- **现象**：生产 `/admin/accounts` 工作人员列表的「改密」窗口不再显示「原密码」（用户 2026-12-21 报，以前能看见）。
- **原因**：审计整改第 6 处把口令副本收窄成「只给供应商账号」——接口 `316762377`、工作台 `79d687ca4`（均 2026-12-15），随 12-17 发版（`dac419172`）上线。这一条在审计报告（2026-11-23）里的编号是 **P5-1、P1 级**；12-15 的提交说明与代码注释里记成了 P5-2，以报告为准。
- **当时没有单独请示**：用户 2026-11-24 裁定的是另外三件（重置沿用申请人填的密码、审批收归管理员、供应商入口加公司校验）；口令副本这一条是按审计 P1 项直接修的。
- **一个事实**：「改密」按钮只在工作人员列表（admin／leader／staff／bid_host）里有，所以收窄之后窗口里的「原密码」对任何账号都到不了，窗口里也没写原因，看着像坏了。

## 裁定（2026-12-21）

- **恢复**内部账号的存档密码可查看：写入点、查看口、工作台窗口。
- **专家账号不存副本**（方案选型时用户采纳）。
- **申请里不带副本时，批准后清空账号上的旧副本**——供应商一侧同样适用。
- **12-15 加的订正脚本删除。**
- **已被清掉的旧密码不回填。**

自此「管理员可查看内部账号的存档密码」是**用户裁定的产品决策，不是漏洞**；审计再提，改口径须用户裁定。

## 方案取舍

| 方案 | 结论 |
|------|------|
| A 照 12-15 之前原样：所有角色都存副本、查看口不设限 | 专家账号改密时也会存一份可解密的口令。专家没有查看入口，口令又是身份证号——只有风险没有用处。否决 |
| **B（采纳）供应商与内部账号存、专家不存** | 恢复的六个写入口与查看口，行为与之前一致；只有「判角色」的一处把专家排除 |
| C 不存副本，改成设新密码后显示一次 | 满足不了「事后查当前密码」。否决 |

## 改动点：接口（`apps/api`）

- **`auth/password-vault.util.ts`**：新增 `keepsPasswordVault(role)`，口令副本归谁只有这一处判断——供应商账号 ∪ `INTERNAL_ROLES` ∪ 待审核的内部注册（`internal_user`）。`encryptPasswordVaultFor(角色, 口令)` 按它判；各写入点照旧只调它。
- **`auth/account-admin.controller.ts`**
  - 建号：存副本。
  - 改角色：不再清副本——新角色恒为内部角色，口令没变，旧副本仍是当前密码。
  - 重置：不改代码（已走 `encryptPasswordVaultFor`）。
  - 查看口：不存副本的角色 403 `PASSWORD_VAULT_NOT_STORED`（`PASSWORD_VAULT_SUPPLIER_ONLY` 废除）；其余角色解密返回并写审计，留痕口径不变。
- **`auth/auth.service.ts`**：管理端注册建行时存副本；注册审核通过不再清副本。
- **`auth/password-requests.service.ts`**：批准改密、批准忘记密码两处——
  - 存副本的角色：申请带副本就随申请更新；不带就把账号上的副本清空（否则窗口会把改之前的旧密码当成当前密码显示——12-17 之后提交的内部账号申请都不带副本）。
  - 不存副本的角色：照旧置空。
  - 两处提交不改代码（已走 `encryptPasswordVaultFor`）。
- **删除** `scripts/purge-internal-password-vault.ts` 与其用例：与恢复后的口径相反，再跑一次会把内部账号的副本清空。
- **`prisma/schema.prisma`** 的 `passwordVault` 注释改口径（只改注释，无迁移）。
- **不动**：供应商账号列表只下发 `hasVault`（密文不出接口）；`common/user-relation-whole-row.spec.ts` 的整行绊线；`supplier.service` 三处注册与 `supplier-portal.service` 自助改密的直接调用。

## 改动点：工作台（`apps/web`）

- **`components/admin/account-management-panel.tsx` 改密窗口**：去掉按角色判的 `canReveal`，进窗口即查存档密码并显示「原密码」；没有副本时的说明补回「重置一次后就可以查看」。
- **注释同步**：`lib/api/accounts.ts`、`app/(main)/notifications/page.tsx`。

## 不做的事

- 不回填已被清掉的旧密码：哈希不可逆；口令仍是默认约定的账号按约定即知，改过的本来就查不回来。
- 不恢复 9 月的一次性回填 `backfill-staff-vault.ts`：它写进去的值未必是当前口令。
- 不给专家账号加存档或查看入口。

## 部署与存量

- 无迁移。**接口先于 :3005 部署**——新工作台配旧接口时，窗口会说「没有存档的密码」，而且这时做的改密不存副本。
- 生产须配着 `PASSWORD_VIEW_SECRET`（供应商「密码」列能看，就说明配着）。
- **上线后哪些账号立刻能看**：库里旧副本还在的那些。已被清掉的（订正脚本跑过；或 12-17 之后做过一次改密、保存过带角色的资料、审批通过过）要再改一次密才有。
- **专家账号的存量残留（2026-12-21 终审补）**：12-15 之前专家可能经「管理员重置／改密申请批准／忘记密码批准」三条路拿到过副本（那时都不看角色）；本方案只保证不再写、不再出。上线时先只读核对，三条都为 0 就不用管；不为 0 按下面置空（只动 `bid_expert`，与删掉的订正脚本不同——那个清的是内部账号，与恢复后的口径相反）：

  ```sql
  SELECT count(*) FROM "User" WHERE role='bid_expert' AND "passwordVault" IS NOT NULL;
  SELECT count(*) FROM "PasswordChangeRequest" c WHERE c."requestedPasswordVault" IS NOT NULL AND c."userId" IN (SELECT id FROM "User" WHERE role='bid_expert');
  SELECT count(*) FROM "PasswordResetRequest" r WHERE r."requestedPasswordVault" IS NOT NULL AND r."matchedUserId" IN (SELECT id FROM "User" WHERE role='bid_expert');
  ```

  ```sql
  UPDATE "User" SET "passwordVault" = NULL WHERE role='bid_expert' AND "passwordVault" IS NOT NULL;
  UPDATE "PasswordChangeRequest" c SET "requestedPasswordVault" = NULL WHERE c."requestedPasswordVault" IS NOT NULL AND c."userId" IN (SELECT id FROM "User" WHERE role='bid_expert');
  UPDATE "PasswordResetRequest" r SET "requestedPasswordVault" = NULL WHERE r."requestedPasswordVault" IS NOT NULL AND r."matchedUserId" IN (SELECT id FROM "User" WHERE role='bid_expert');
  ```

  置空不影响专家登录与改密（登录只认哈希）；专家改一次密后本来也不会再存。
- **专家档案接口不再整行回出**（2026-12-21 终审修复）：`GET/PATCH /expert/profile` 除 `passwordHash` 外，`passwordVault`/`webSessionId`/`sessionMeta`/`phoneIdx` 一并剥掉——专家账号即使残留副本，密文也不会经本人档案接口出去。

## 验收

- 单测按新口径翻过来：`password-vault.util.spec.ts`、`account-admin.controller.spec.ts`、`password-requests.spec.ts`、`auth.service.register-rules.spec.ts`；读源码绊线（直接调 `encryptPasswordVault` 的只许供应商两条链路）保留。
- e2e：`audit-b1-06-account-password-approval.e2e-spec.ts`「查看存档密码」一条翻过来。
- 工作台：`lib/password-reset.test.ts` 的读源码用例翻过来；:3005 实走「改密」窗口。
- 文档：CLAUDE.md、审计整改设计稿 §3.6、实施计划执行记录补记本次裁定。
