# 审计第 6 处：账号与密码审批安全加固实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 闭环封堵 2026-11-23 安全审计报告第 6 处全部漏洞（P6-1、P6-2、J3-1、P5-1、P5-2、P6-3、P5-3）：忘记密码改由服务端向账号预留手机发码并按账号核销、管理端 9 个安全审批端点收归 `admin` 且防自审/跨口径审批、供应商重置审批补公司归属过滤、`AuthGuard` 按库内角色覆盖令牌角色、`passwordVault` 仅限供应商账号、删账号先全表校验业务数据并断链保 `AuditLog`、账号管理写操作全落审计、`PATCH /auth/me` 补齐国密 PII 密封与盲索引。

**Architecture:** 零数据库迁移（`AuditLog.userId` 已于 2026-11-09 可空，`PasswordResetRequest` 复用现有列）；后端收口在 `apps/api/src/auth/` 与 `apps/api/src/verification/`，前端同步改造 `:3005`（`apps/web`）与 `:3004`（`apps/supplier-portal-next`）两个忘记密码弹窗及 `:3005` 账号管理改密弹窗。所有开发在隔离 worktree 内以严格 TDD（先看红再实现）分 9 个任务推进，收尾做全分支对抗评审 + 本地 28 步 `verify-ci-local.sh` + 隔离 e2e 全绿。

**Tech Stack:** NestJS 11 + Prisma 6.19 + Redis (ioredis) + bcryptjs + SM4/SM3 字段加密（`sm-field-crypto.ts`）+ Next.js 16（`:3005` / `:3004`）+ Jest / `node:test` / `tsx --test`

**Spec:** `water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md` §3.6（2026-11-24 用户已批准）

---

## Global Constraints

- **零数据库迁移**：不改动 `prisma/schema.prisma`；存量未审重置申请仍可在 `:3005` 查看/驳回/批准。
- **用户裁定（2026-11-24）**：
  - 重置批准后**沿用申请人填写的新密码**（`CLAUDE.md` 中「一次性临时密码」同步改为与实现一致）。
  - 管理端安全审批（`auth/password-requests.controller.ts` 9 个端点：改密、重置、资料变更）**全部收归 `@Roles('admin')`**。
  - 供应商管理中心重置入口（`auth/supplier-password-reset.controller.ts` 3 个端点）维持 `@Roles('admin', 'leader', 'staff')`，**仅新增公司归属校验**（对齐 `SupplierScopeGuard` 口径：主归属或 `APPROVED`/`DISABLED` `SupplierCompanyLink` ∈ 操作人公司，admin 全量）。
- **防枚举铁律**：`POST /auth/password-reset-code` 无论账号不存在、资格不符、无预留手机、处于 60 秒冷却还是超每日上限，一律返回同一 `200` 形状；仅 IP 级 `@Throttle`（5 次/分/IP）返回 429。
- **防误用铁律**：`POST /verification/send-registration-code` 场景白名单移除 `management_password_reset` / `supplier_password_reset`（仅保留注册两场景），关闭旧渠道向任意手机发重置短信的旁路。
- **中文报错与日志规范**：所有对外错误消息纯中文、不得泄露内部字段/表名/枚举名；`POST /api/auth/password-reset-code` 登记进 `port-routes.ts`（`operation-log/sanitize.util.ts:4-7` 已全局内置 `verificationcode`/`password` 脱敏，无需在 `sensitive-routes.ts` 重复登记裸键）；绝不向真实董事长手机号或真实外部号码发测试短信。
- **部署顺序**：前后端须同批部署（旧版前端发 `{ applicantContact }` 在新版 `whitelist: true` 下虽被剥离，但旧前端走旧 `send-registration-code` 场景会被拒，故 API 与 `:3005`/`:3004` 同批上线）；另交付 `apps/api/scripts/purge-internal-password-vault.ts`（默认 `--dry-run`）清理生产库内部账号存量 `passwordVault`。

## Review Focus

以下 5 类边界/故障模式是实测与对抗评审的重点核查对象，每一类均在对应任务落有回归用例：

1. **防枚举与跨账号验证码盗用**：给账号 A 发重置码后，用该码提交重置账号 B（即使 B 是 admin、甚至在 dev 开了 `SMS_DEBUG_BYPASS=true`），必须被拒绝且不能凭返回文案/状态码区分「无此账号 / 未预留手机 / 冷却中 / 超日上限」。
2. **令牌角色滞后**：账号原持 `role='admin'` 的有效 JWT，管理员将其降权为 `staff`（未改密、未顶会话）后，下一请求在 `AuthGuard` 即时按库内 `staff` 覆写 `req.user.role` 并重走 `checkPortRole` 与 `RolesGuard`（管理端 9 端点立即 403）。
3. **非供应商 `passwordVault` 全写路径清零**：通过注册、管理员新建、管理员重置、改密申请/审批、重置申请/审批 5 条路径操作非供应商账号后，`User.passwordVault` 恒为 `null`（审批通过时主动清空旧副本），且 `GET /auth/admin/accounts/:id/password` 对非供应商返回 403。
4. **删账号绝不级联毁坏业务/审计数据**：被删账号即使只有 `onDelete: Cascade` 关联（如 `BidExpert`、`Supplier`、`ExpertProfile`、`WorkArrangement`、`ChatMessage`）或无外键关联（`Announcement.authorId`），也必须先被事务内显式检查拦成 409 `ACCOUNT_HAS_DATA`；无业务数据但有 `AuditLog` 时，先断链置 `userId=null` 再删用户，审计总条数不变。
5. **审批双入口严格对称 + 防自审**：admin 审批自己提交的改密/重置/资料变更 → 403 `SELF_APPROVAL_FORBIDDEN`；管理端审批供应商重置申请 → 403 `NOT_INTERNAL_REQUEST`；供应商端审批他司供应商或内部账号重置申请 → 403 `COMPANY_SCOPE_FORBIDDEN` / `NOT_SUPPLIER_REQUEST`。

---

## 与 11-24 设计文档的核对出入（开工前待确认）

回读 `ba560943c` 现行代码后，核出以下 5 项设计稿留白或现行代码差异，本计划已给出推荐口径：

| # | 事项 | 现行代码事实 | 本计划推荐口径 |
|---|------|-------------|---------------|
| 1 | 忘记密码每日发码上限 | 设计 §3.6 留给实施定数值 | **每账号 5 次 / 自然日（北京时间）**，超限静默返同款 200 不发短信 |
| 2 | `PasswordResetRequest.applicantName` 非空列与审批表展示 | schema 中 `applicantName`/`applicantContact` 均非空；`:3005` 两个审批表都渲染这两列 | 前端去掉「联系方式」与「申请人姓名」输入（表单仅账号 + 验证码 + 新密码/确认新密码，对齐 spec `{ username, verificationCode, newPassword }`）；DTO 中 `applicantName` 改为可选兼容字段，服务端缺省写入账号姓名/供应商主联系人姓名，`applicantContact` 写入**服务端解析到的预留手机密文**（零迁移、审批表照常可读） |
| 3 | `submitProfileChange` 供应商申请人的通知收件人 | `password-requests.service.ts:480-496` 当前给供应商归属公司的 `leader/staff` 发通知，但链接指向 `/admin/accounts?...`（收紧后 `leader/staff` 403） | 按 11-24 裁定「资料变更全由 admin 审」，**顺手统一改发给 `admin` 全体**，避免给无权访问 `/admin/accounts` 的 `leader/staff` 派死待办 |
| 4 | `:3005` 账号管理「修改密码」弹窗原密码读口 | `account-management-panel.tsx:1055` 对采购中心内部账号打开改密弹窗也调 `revealAccountPassword` 并提示「重置一次后就可以查看」 | 改为**仅 `account.role === 'supplier'` 时调用并展示原密码盒**，内部账号不发必 403 请求、去掉误导文案 |
| 5 | 忘记密码的账号查找与同名多角色消歧 | `User` 唯一约束为 `@@unique([username, role])`；旧 `submitReset` 裸用 `findFirst` 无确定性排序，且未兼容供应商企业全称/信用代码别名 | 新增确定性 `resolveResetTargetUser(username)`：优先 `username` 命中（按固定角色优先级 + `createdAt asc, id asc` 消歧，跳过未入库供应商），未命中兼容按 `Supplier.creditCode`/`Supplier.name` 反查 `APPROVED` 供应商，保证发码与核销 100% 命中同一 `User.id` |
| 6 | **【代码审查新抓出】** `POST /auth/password-reset-requests` 防枚举 vs `RESET_NOT_ELIGIBLE` | 旧实现先查账号抛 `400 RESET_NOT_ELIGIBLE` 再验码；若保留该差异，攻击者盲发假码 `000000` 即可凭返回码区分账号存在与否，击穿 `password-reset-code` 的防枚举 | **推荐**：账号不存在、资格不符或验证码错误/过期时，统一返回同一 `400 CODE_EXPIRED`（「验证码无效或已过期，请核对账号后重新获取」），彻底闭合全链路枚举预言机（同步修订 2026-11-23 `RESET_NOT_ELIGIBLE` 断言） |
| 7 | **【代码审查新抓出】** 供应商重置审批角标与审批中心深链同步 | `supplier.service.ts:2962` 的 `myPendingReviewCount.resets` 未按公司隔离；`workflow.service.ts:66` 给供应商重置件也配了 `/admin/accounts` 深链 | Task 3 抽共用 `buildSupplierResetCompanyWhere` 同步收口角标计数，防止他司员工角标亮红点进为空；`workflow.service.ts:66` 供应商件 deepLink 改指 `/supplier/approval` |

---

### Task 1: `AuthGuard` 从库内覆盖会话角色 + `PATCH /auth/me` PII 密封与盲索引（P5-1、P5-3）

**Files:**
- Modify: `water-erp/apps/api/src/auth/auth.guard.ts:57-111`
- Modify: `water-erp/apps/api/src/auth/auth.service.ts:652-703`
- Modify: `water-erp/apps/api/src/auth/auth.guard.spec.ts`
- Modify: `water-erp/apps/api/src/auth/pairing-integration.spec.ts:28-34`（现行 `USER_ROW` 桩缺 `role` 字段，不补会在覆写角色后误炸 403 `PORT_ROLE_MISMATCH`）
- Create: `water-erp/apps/api/src/auth/auth.service.update-profile.spec.ts`

**Interfaces:**
- Produces: `AuthGuard` 挂载的 `req.user.role` 恒等于数据库 `User.role`（用于后续 `RolesGuard`、`checkPortRole` 与日志身份）；`AuthService.updateProfile` 将 `email`/`phone` 经 `sealPii` 密文落库并同步 `phoneIdx = blindIndexPii(phone)`，返回拆封明文。

- [ ] **Step 1: Write failing tests in `auth.guard.spec.ts` and `auth.service.update-profile.spec.ts`**
  - `auth.guard.spec.ts`:
    1. 既有 `userRow` 补 `role: 'staff'`；
    2. 新增：JWT 内 `role: 'admin'`、库内 `role: 'staff'` 时，`req.user.role === 'staff'` 且日志身份 `role === 'staff'`；
    3. 新增：JWT 内 `role: 'staff'`、库内被改为 `role: 'supplier'`、请求来自 `X-Portal: web` 时，`checkPortRole` 按库内 `supplier` 判为 403 `PORT_ROLE_MISMATCH`。
  - `auth.service.update-profile.spec.ts`:
    1. `updateProfile` 传 `email`/`phone` → `prisma.user.update` 写入 `isSealedFieldSm(email) === true`、`isSealedFieldSm(phone) === true`、`phoneIdx === blindIndexPii(phone)`，且返回值拆封回明文；
    2. 传空串 `phone: ''` / `email: ''` → 写入 `phone: null, phoneIdx: null, email: null`；
    3. `phoneIdx` 撞 `P2002` → 抛 `ConflictException`（409 `PHONE_ALREADY_USED`）。

- [ ] **Step 2: Run tests to verify RED**
  Run: `TZ=UTC pnpm --filter api test -- src/auth/auth.guard.spec.ts src/auth/auth.service.update-profile.spec.ts`
  Expected: FAIL（`req.user.role` 仍为 `'admin'`、`email`/`phone` 明文写入未密封、`phoneIdx` 缺失）。

- [ ] **Step 3: Implement minimal changes in `auth.guard.ts` and `auth.service.ts`**
  - `auth.guard.ts`: `prisma.user.findUnique` 的 `select` 加 `role: true`；`effectiveRole = user?.role ?? payload.role`；日志身份与 `checkPortRole` 改用 `effectiveRole`；`(req as any).user = { ...payload, role: user.role }`。
  - `auth.service.ts`: `updateProfile` 对 `email`/`phone` 走 `sealPii` 与 `blindIndexPii`（空串置 `null`），捕获 `P2002` 转 409 `PHONE_ALREADY_USED`，返回前对 `email`/`phone` 调 `openPii`。

- [ ] **Step 4: Verify GREEN & zero warnings**
  Run: `TZ=UTC pnpm --filter api test -- src/auth/auth.guard.spec.ts src/auth/auth.service.update-profile.spec.ts && pnpm --filter api exec eslint --max-warnings 0 src/auth/auth.guard.ts src/auth/auth.guard.spec.ts src/auth/auth.service.update-profile.spec.ts`
  Expected: PASS (0 warnings).

- [ ] **Step 5: Commit**
  `git add apps/api/src/auth/auth.guard.ts apps/api/src/auth/auth.guard.spec.ts apps/api/src/auth/auth.service.ts apps/api/src/auth/auth.service.update-profile.spec.ts && git commit -m "fix(auth): AuthGuard 以库内角色覆盖令牌角色并加密 PATCH /auth/me 敏感字段"`

---

### Task 2: 账号绑定的密码重置验证码（`VerificationService` + `POST /auth/password-reset-code` + 场景收口）（P6-1 前半段）

**Files:**
- Modify: `water-erp/apps/api/src/verification/verification.service.ts`
- Modify: `water-erp/apps/api/src/verification/verification.controller.ts`
- Modify: `water-erp/apps/api/src/verification/sms-provider.ts`
- Modify: `water-erp/apps/api/src/auth/password-requests.service.ts`
- Modify: `water-erp/apps/api/src/auth/password-requests.controller.ts`
- Modify: `water-erp/apps/api/src/auth/port-routes.ts`
- Create: `water-erp/apps/api/src/verification/password-reset-code.spec.ts`
- Modify: `water-erp/apps/api/src/auth/password-requests.spec.ts`

**Interfaces:**
- Produces:
  - `VerificationService.sendPasswordResetCode(userId: string, phone: string): Promise<{ sent: boolean; reason?: 'cooldown' | 'daily_limit' }>`（Redis 键 `verification:password-reset:{userId}` TTL 300s、冷却键 `verification:cooldown:password-reset:{userId}` TTL 60s、北京时间自然日计数键 `verification:daily:password-reset:{userId}:{yyyy-MM-dd}` 上限 5 次；短信失败回滚验证码与日计数）
  - `VerificationService.verifyPasswordResetCode(userId: string, code: string): Promise<{ ok: true }>`（按 `userId` 原子 Lua 消费，错 5 次作废；非生产 `SMS_DEBUG_BYPASS=true` 亦要求该 `userId` 存在已发码记录，防未发码或跨账号绕过）
  - `POST /api/auth/password-reset-code`（`@Public()`，`@Throttle({ default: { limit: 5, ttl: 60000 } })`，体 `{ username: string }`，恒返回 `200 { ok: true, message: string }`）
  - `POST /api/auth/password-reset-requests`（体 `{ username, verificationCode, newPassword, applicantName? }`，服务端解析目标账号与预留手机，按 `matched.id` 核销验证码）
  - `VerificationController` 的 `SendRegistrationCodeDto.scene` 收窄为 `['supplier_registration', 'management_registration']`。

- [ ] **Step 1: Write failing tests (`password-reset-code.spec.ts` + `password-requests.spec.ts`)**
  - `VerificationService`:
    1. 发码写入 `verification:password-reset:{userId}`（TTL 300）、冷却 60s 内再次发码返回 `{ sent: false, reason: 'cooldown' }` 不调 `sms.send`；
    2. 同一北京时间日内第 6 次返回 `{ sent: false, reason: 'daily_limit' }` 不调 `sms.send`；
    3. `sms.send` 失败回滚验证码键与日计数；
    4. 给 `userA` 发码后，用该码校验 `userB` 必失败（即使 `SMS_DEBUG_BYPASS=true` 用 `123456` 对未发码的 `userB` 亦失败）；正确 `userA` + 正确码一次性原子消费成功、重放失败；连续输错 5 次销毁。
  - `PasswordRequestsService`:
    1. `requestResetCode(username)` 预留手机解析顺序：内部账号 `User.phone` → 专家 `ExpertProfile.phone` 回退 `User.phone` → 供应商主联系人 `SupplierContact(isPrimary=true).phone` 回退首个联系人再回退 `User.phone`（均经 `openPii` 拆封）；
    2. 账号不存在 / 未激活 / 未入库供应商 / 无预留手机 / 冷却中 / 超日上限 → 全部返回完全一致的 `{ ok: true, message }` 且不发短信；
    3. `submitReset({ username, verificationCode, newPassword })` 校验 `verifyPasswordResetCode(matched.id, verificationCode)`，自动填充密封预留手机到 `applicantContact`、账号姓名到 `applicantName`（或保留可选传入）。
  - `VerificationController`: `SendRegistrationCodeDto` 拒绝 `management_password_reset` / `supplier_password_reset`。

- [ ] **Step 2: Run tests to verify RED**
  Run: `TZ=UTC pnpm --filter api test -- src/verification/password-reset-code.spec.ts src/auth/password-requests.spec.ts`
  Expected: FAIL（方法与路由不存在）。

- [ ] **Step 3: Implement code & register route metadata**
  - `verification.service.ts` + `sms-provider.ts`（`renderMsg` 识别 `'password_reset'` 场景）+ `verification.controller.ts`（收窄 scene）。
  - `password-requests.service.ts` 新增 `resolveResetTarget(username)`、`resolveReservedPhone(user)`、`requestResetCode(username)`，改造 `submitReset`。
  - `password-requests.controller.ts` 新增 `POST /auth/password-reset-code`，更新 `SubmitResetDto`（去掉 `applicantContact`，`applicantName` 改为 `@IsOptional()`）。
  - `port-routes.ts` 的 `PUBLIC_ROUTE_PREFIXES` 增加 `'/api/auth/password-reset-code'`（`verificationCode`/`newPassword` 已在 `operation-log/sanitize.util.ts` 全局 `CREDENTIAL_KEYS` 脱敏，无需重复登记 `sensitive-routes.ts`）。
  - `resolveResetTargetUser(username)` 按确定性角色优先级 + `createdAt asc, id asc` 消歧同名多角色账号，且 `submitReset` 对账号不存在/资格不符/未发码统一返回同一 400 防枚举。

- [ ] **Step 4: Verify GREEN & port-routes spec**
  Run: `TZ=UTC pnpm --filter api test -- src/verification/ src/auth/password-requests.spec.ts src/auth/port-routes.spec.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add apps/api/src/verification/ apps/api/src/auth/password-requests.controller.ts apps/api/src/auth/password-requests.service.ts apps/api/src/auth/password-requests.spec.ts apps/api/src/auth/port-routes.ts && git commit -m "feat(auth): 忘记密码验证码改由服务端向账号预留手机发送并按账号核销"`

---

### Task 3: 安全审批权限收口（管理端 9 端点仅 `admin` + 防自审 + 双向范围守卫 + 供应商重置公司隔离与角标/深链同步 + 审批审计）（P6-1 后半段、P6-2、J3-1）

**Files:**
- Modify: `water-erp/apps/api/src/auth/password-requests.controller.ts`
- Modify: `water-erp/apps/api/src/auth/supplier-password-reset.controller.ts`
- Modify: `water-erp/apps/api/src/auth/password-requests.service.ts`
- Create: `water-erp/apps/api/src/auth/supplier-reset-scope.util.ts`（共用 `buildSupplierResetCompanyWhere(companyIds)`，供重置列表与审批角标复用）
- Modify: `water-erp/apps/api/src/supplier/supplier.service.ts:2962`（`myPendingReviewCount.resets` 改用同源公司过滤，消除跨司角标虚高）
- Modify: `water-erp/apps/api/src/workflow/workflow.service.ts:66-115`（审批中心供应商重置件 deepLink 指 `/supplier/approval`，避免跳 `/admin/accounts` 403）
- Modify: `water-erp/apps/api/src/auth/password-requests.spec.ts`
- Modify: `water-erp/apps/api/src/workflow/workflow.service.spec.ts`

**Interfaces:**
- Produces:
  - `PasswordRequestsController` 9 个管理端端点 `@Roles('admin')`（移除 `'leader'`）；
  - `PasswordRequestsService`:
    - `approveChange` / `rejectChange` / `approveReset` / `rejectReset` / `approveProfileChange` / `rejectProfileChange` 统一校验目标用户 `targetUserId === reviewerId` → `403 SELF_APPROVAL_FORBIDDEN`；
    - `approveReset` / `rejectReset` 管理端（`scope === 'internal'`）遇供应商账号 → `403 NOT_INTERNAL_REQUEST`；供应商端（`scope === 'supplier'`）遇非供应商账号 → `403 NOT_SUPPLIER_REQUEST`；
    - 供应商端 `listPendingResets('supplier', reviewer)`、`approveReset(id, reviewer, 'supplier')`、`rejectReset(id, reviewer, note, 'supplier')` 按 `CompanyScopeService.resolveScope(reviewer)` 校验供应商主归属或 `APPROVED`/`DISABLED` `SupplierCompanyLink`（admin 不限；非 admin 且 `companyScope` 未注入时 fail-closed 拒放行；越权 403 `COMPANY_SCOPE_FORBIDDEN`）；
    - `SupplierService.myPendingReviewCount` 复用 `buildSupplierResetCompanyWhere` 同步过滤角标；`WorkflowService.pending` 按 `matchedUser.role === 'supplier'` 区分 deepLink（`/supplier/approval` vs `/admin/accounts`）；
    - 全部 6 个审批写动作均落 `AuditLog`；`submitProfileChange` 通知统一发给 `admin`（对齐 11-24 裁定）。

- [ ] **Step 1: Write failing tests in `password-requests.spec.ts`**
  1. 路由元数据守卫：读取 `PasswordRequestsController` 9 个管理端方法的 `ROLES_KEY`，全部严格等于 `['admin']`；`SupplierPasswordResetController` 3 个方法等于 `['admin', 'leader', 'staff']`；
  2. 防自审：admin 批准或拒绝自己的改密/重置/资料变更 → 403 `SELF_APPROVAL_FORBIDDEN`；
  3. 双向口径守卫：管理端批准/拒绝供应商重置 → 403 `NOT_INTERNAL_REQUEST`；供应商端批准/拒绝内部账号重置 → 403 `NOT_SUPPLIER_REQUEST`；
  4. 供应商端公司隔离：`staff`（公司 A）列表仅见公司 A 供应商（含 `APPROVED`/`DISABLED` link）；`staff`（公司 A）批准/拒绝公司 B 供应商重置 → 403 `COMPANY_SCOPE_FORBIDDEN`；批准本公司供应商 → 成功；`admin` 跨公司放行；
  5. 全部 6 个审批写动作均调用 `prisma.auditLog.create` 留痕；
  6. `submitProfileChange` 供应商申请人提交后通知 `admin`（不通知无权进 `/admin/accounts` 的 `leader`/`staff`）。

- [ ] **Step 2: Run tests to verify RED**
  Run: `TZ=UTC pnpm --filter api test -- src/auth/password-requests.spec.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement controller & service changes**
  - `password-requests.controller.ts`：9 处 `@Roles('admin', 'leader')` → `@Roles('admin')`。
  - `supplier-password-reset.controller.ts`：传入 `@CurrentUser() reviewer: AuthenticatedUser` 至 `listPendingResets('supplier', reviewer)` / `approveReset` / `rejectReset`。
  - 新增 `supplier-reset-scope.util.ts`：`buildSupplierResetCompanyWhere(companyIds)` 供 `password-requests.service.ts` 与 `supplier.service.ts:2962`（`myPendingReviewCount.resets`）共用。
  - `password-requests.service.ts`：抽 `assertNotSelfReview`、`assertResetScopeAndCompany`（非 admin 且 `companyScope` 缺失时 fail-closed 抛错）、统一补写 `AuditLog`（`PASSWORD_CHANGE_APPROVED`/`PASSWORD_CHANGE_REJECTED`/`PASSWORD_RESET_APPROVED`/`PASSWORD_RESET_REJECTED`/`PROFILE_CHANGE_APPROVED`/`PROFILE_CHANGE_REJECTED`）、更新 `submitProfileChange` 通知收件人。
  - `workflow.service.ts:66-115`：含 `matchedUser: { select: { role: true } }`，供应商重置件 deepLink 指 `/supplier/approval?requestId=...`，内部件指 `/admin/accounts?tab=password&requestId=...`。

- [ ] **Step 4: Verify GREEN**
  Run: `TZ=UTC pnpm --filter api test -- src/auth/password-requests.spec.ts src/workflow/workflow.service.spec.ts src/supplier/supplier.delegated-review.spec.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add apps/api/src/auth/password-requests.controller.ts apps/api/src/auth/supplier-password-reset.controller.ts apps/api/src/auth/password-requests.service.ts apps/api/src/auth/supplier-reset-scope.util.ts apps/api/src/auth/password-requests.spec.ts apps/api/src/supplier/supplier.service.ts apps/api/src/workflow/workflow.service.ts apps/api/src/workflow/workflow.service.spec.ts && git commit -m "fix(auth): 安全审批收归 admin、补防自审/跨口径守卫与供应商公司隔离及角标深链同步"`

---

### Task 4: `passwordVault` 仅限供应商账号 + 存量内部副本清理脚本（P5-2）

**Files:**
- Modify: `water-erp/apps/api/src/auth/auth.service.ts:121`（注册停写 `passwordVault` + `approveUser` 激活内部账号时同步清空发版前存量 `passwordVault: null`）
- Modify: `water-erp/apps/api/src/auth/account-admin.controller.ts:264-286,386,443-462`
- Modify: `water-erp/apps/api/src/auth/password-requests.service.ts:66,120,248-258,335-344`
- Create: `water-erp/apps/api/scripts/purge-internal-password-vault.ts`
- Modify: `water-erp/apps/api/src/auth/account-admin.controller.spec.ts`
- Modify: `water-erp/apps/api/src/auth/password-requests.spec.ts`
- Modify: `water-erp/apps/api/src/auth/auth.service.register-rules.spec.ts`

**Interfaces:**
- Produces:
  - 所有非 `supplier` 账号写入路径一律写 `passwordVault: null` / `requestedPasswordVault: null`，并在改密/重置审批通过及管理员重置时显式将非供应商账号的 `passwordVault` 置 `null`；
  - `GET /auth/admin/accounts/:id/password` 对非供应商账号抛 `403 ForbiddenException({ error: '仅供应商账号支持查看存档密码', code: 'PASSWORD_VAULT_SUPPLIER_ONLY' })`；
  - `apps/api/scripts/purge-internal-password-vault.ts`（默认 dry-run，传 `--execute` 将非供应商 `User.passwordVault` 与对应待审请求 `requestedPasswordVault` 置空）。

- [ ] **Step 1: Write failing tests**
  - `account-admin.controller.spec.ts`:
    1. `create`（内部角色）不写 `passwordVault`（为 `null`）；
    2. `resetPassword` 对内部角色置 `passwordVault: null`，对 `supplier` 角色写加密 `passwordVault`；
    3. `revealPassword` 对非 `supplier` 账号抛 403 `PASSWORD_VAULT_SUPPLIER_ONLY`，对 `supplier` 账号解密返回并写审计。
  - `password-requests.spec.ts`:
    1. `submitChange` / `submitReset` 对内部账号写 `requestedPasswordVault: null`，对 `supplier` 账号写密文；
    2. `approveChange` / `approveReset` 对内部账号显式传 `passwordVault: null`（清除历史残留），对 `supplier` 账号写 `requestedPasswordVault`。
  - `auth.service.register-rules.spec.ts`：管理端注册 `role='internal_user'` 落库 `passwordVault: null`。

- [ ] **Step 2: Run tests to verify RED**
  Run: `TZ=UTC pnpm --filter api test -- src/auth/account-admin.controller.spec.ts src/auth/password-requests.spec.ts src/auth/auth.service.register-rules.spec.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement vault restrictions + dry-run purge script**
  - 更新上述 3 个服务/控制器文件；编写 `apps/api/scripts/purge-internal-password-vault.ts`（带 `--dry-run` 默认模式与 `--execute` 显式执行，只打印计数不打印任何密文/明文）。

- [ ] **Step 4: Verify GREEN**
  Run: `TZ=UTC pnpm --filter api test -- src/auth/account-admin.controller.spec.ts src/auth/password-requests.spec.ts src/auth/auth.service.register-rules.spec.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add apps/api/src/auth/auth.service.ts apps/api/src/auth/account-admin.controller.ts apps/api/src/auth/password-requests.service.ts apps/api/src/auth/account-admin.controller.spec.ts apps/api/src/auth/password-requests.spec.ts apps/api/src/auth/auth.service.register-rules.spec.ts apps/api/scripts/purge-internal-password-vault.ts && git commit -m "fix(auth): passwordVault 仅限供应商账号写入与查看并补存量内部副本清理脚本"`

---

### Task 5: 删账号全表业务数据校验 + `AuditLog` 断链保痕 + 账号管理写操作全补审计（P6-3）

**Files:**
- Create: `water-erp/apps/api/src/auth/account-delete-guard.util.ts`
- Modify: `water-erp/apps/api/src/auth/account-admin.controller.ts`
- Modify: `water-erp/apps/api/src/auth/account-admin.controller.spec.ts`

**Interfaces:**
- Produces:
  - `findUserBusinessDataHolders(tx, userId): Promise<string[]>`（按 `schema.prisma` 全量覆盖 25 类业务关联：Supplier / ExpertProfile / ExpertCert / BidExpert / BidProject(assignedHostUserId) / ExpertEvaluation(受评或参评) / SupplierEvaluation / SupplierApprovalRecord / SupplierInvitation / QualificationAlertAck / BusinessTag(reviewedById) / ProjectManagementItem(createdById/terminatedById) / ProjectTeamMember / ProcurementProject / ProcurementRound(createdById/updatedById) / ImportBatch / ReviewTask / TenderDocumentHistory / Announcement(authorId) / FileAsset(uploaderId) / Attachment(uploadedById) / AttachmentVersion(createdById) / WorkArrangement / WorkArrangementTemplate / ChatMessage(senderId/receiverId) / 审批留痕 PasswordChangeRequest(approvedById)·PasswordResetRequest(reviewedById)·ProfileChangeRequest(reviewedById)）；
  - `AccountAdminController.remove` 事务内：查不存在 404 → 查业务数据非空 409 `ACCOUNT_HAS_DATA` → 先 `tx.auditLog.updateMany({ where: { userId: id }, data: { userId: null } })` + `tx.passwordResetRequest.updateMany({ where: { matchedUserId: id }, data: { matchedUserId: null } })` → `tx.user.delete` → 写删号 `AuditLog`；
  - `AccountAdminController` 的 `create` / `update` / `resetPassword` / `freeze` / `unfreeze` / `remove` 6 个写端点全部落 `AuditLog`（脱敏摘要，绝不记录密码明文/哈希）。

- [ ] **Step 1: Write failing tests in `account-admin.controller.spec.ts`**
  1. `remove` 遇到 `BidExpert`、`Announcement(authorId)`、`WorkArrangement`、`Supplier` 等任意业务记录（即便是 schema 级联表或无外键表）→ 抛 409 `ACCOUNT_HAS_DATA`，且不调用 `user.delete`；
  2. `remove` 遇到无业务数据但有 `AuditLog` 的账号 → 事务内先 `auditLog.updateMany({ where: { userId }, data: { userId: null } })` 再 `user.delete`，并写删号审计；
  3. `create` / `update` / `resetPassword` / `freeze` / `unfreeze` / `remove` 全部写入 `auditLog.create`，且 `details` 不包含密码字段；
  4. **读源码/schema 守卫**：对照 `schema.prisma` 校验 `User` 所有非个人辅助外键关系均已登记在 `account-delete-guard.util.ts` 白名单或业务阻断表中（防止未来新增业务表后漏检）。

- [ ] **Step 2: Run tests to verify RED**
  Run: `TZ=UTC pnpm --filter api test -- src/auth/account-admin.controller.spec.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `account-delete-guard.util.ts` & update `account-admin.controller.ts`**
  - 实现事务内全表业务数据检查与 `AuditLog` 断链保痕；
  - `create` / `resetPassword` / `unfreeze` 补 `@CurrentUser() user: AuthenticatedUser`，全部 6 写操作统一调用私有 helper `recordAdminAudit` 落审计日志。

- [ ] **Step 4: Verify GREEN**
  Run: `TZ=UTC pnpm --filter api test -- src/auth/account-admin.controller.spec.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add apps/api/src/auth/account-delete-guard.util.ts apps/api/src/auth/account-admin.controller.ts apps/api/src/auth/account-admin.controller.spec.ts && git commit -m "fix(auth): 删账号事务内全表业务校验与 AuditLog 断链保痕并补齐账号管理写审计"`

---

### Task 6: 前端改造 —— `:3005`（`apps/web`）忘记密码弹窗与账号管理改密弹窗

**Files:**
- Modify: `water-erp/apps/web/src/lib/password-reset.ts`
- Modify: `water-erp/apps/web/src/lib/password-reset.test.ts`
- Modify: `water-erp/apps/web/src/lib/api/auth.ts`
- Modify: `water-erp/apps/web/src/components/login/forgot-password-dialog.tsx`
- Modify: `water-erp/apps/web/src/components/admin/account-management-panel.tsx:1048-1138`

**Interfaces:**
- Consumes: `POST /api/auth/password-reset-code` (`{ username }`)、`POST /api/auth/password-reset-requests` (`{ username, verificationCode, newPassword }`)、`GET /api/auth/admin/accounts/:id/password`（仅 `role === 'supplier'`）。

- [ ] **Step 1: Update `apps/web/src/lib/password-reset.test.ts` (RED)**
  - `PasswordResetForm` 去掉 `applicantContact` / `applicantName` 必填，校验 `username` + `verificationCode`（6 位数字）+ `newPassword`（口令策略）+ `confirmPassword`；
  - `normalizePasswordResetRequest` 输出 `{ username, verificationCode, newPassword }`（不含 `applicantContact`）；
  - 新增读源码守卫：确认 `forgot-password-dialog.tsx` 调用 `sendPasswordResetCode` 而非 `sendRegistrationCode`/`checkRegistrationCode`，且 `account-management-panel.tsx` 仅在 `account.role === 'supplier'` 时调用 `revealAccountPassword`。

- [ ] **Step 2: Run web test to verify RED**
  Run: `pnpm --filter web exec tsx --test src/lib/password-reset.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `:3005` API client & UI updates**
  - `apps/web/src/lib/api/auth.ts`：新增 `sendPasswordResetCode(username: string)` 调 `POST /api/auth/password-reset-code`；更新 `requestPasswordReset` 入参类型去掉 `applicantContact` / `applicantName`（或保持 `applicantName?`）。
  - `apps/web/src/components/login/forgot-password-dialog.tsx`：去掉「申请人姓名」「申请人联系方式」输入与 `checkRegistrationCode` 预检；「获取验证码」按钮按已填写的 `username` 调 `sendPasswordResetCode`，并将发码成功提示改为独立中性提示态（顺带修复原有 `setErrorMessage("验证码已发送，请查收")` 把成功提示染红的缺陷），统一提示「若账号存在且已预留手机号，验证码将发送至该账号预留手机」；遵守 `apps/web:cgzxui` 与 `copy-lint` 规则（禁止手写类冲突色与英文报错）。
  - `apps/web/src/components/admin/account-management-panel.tsx`：`ResetPasswordModal` 仅当 `account.role === 'supplier'` 时请求 `revealAccountPassword` 并渲染「原密码」区块；内部账号隐藏该区块。

- [ ] **Step 4: Verify GREEN + tsc + copy-lint + hand-class-color**
  Run: `pnpm --filter web exec tsx --test src/lib/password-reset.test.ts && pnpm --filter web exec tsc --noEmit && bash scripts/copy-lint.sh && node scripts/check-hand-class-color.mjs --ci`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add apps/web/src/lib/password-reset.ts apps/web/src/lib/password-reset.test.ts apps/web/src/lib/api/auth.ts apps/web/src/components/login/forgot-password-dialog.tsx apps/web/src/components/admin/account-management-panel.tsx && git commit -m "feat(web): 忘记密码改向账号预留手机发码且改密弹窗仅供应商查存档密码"`

---

### Task 7: 前端改造 —— `:3004`（`apps/supplier-portal-next`）忘记密码弹窗

**Files:**
- Modify: `water-erp/apps/supplier-portal-next/src/lib/password-reset.ts`
- Modify: `water-erp/apps/supplier-portal-next/src/lib/__tests__/password-reset.test.ts`
- Modify: `water-erp/apps/supplier-portal-next/src/lib/api/auth.ts`
- Modify: `water-erp/apps/supplier-portal-next/src/components/auth/password-reset-request-dialog.tsx`

**Interfaces:**
- Consumes: `POST /api/auth/password-reset-code` (`{ username }`)、`POST /api/auth/password-reset-requests` (`{ username, verificationCode, newPassword }`)。

- [ ] **Step 1: Update `apps/supplier-portal-next/src/lib/__tests__/password-reset.test.ts` (RED)**
  - 与 Task 6 同口径：校验 `username` + `verificationCode`（6 位数字）+ `newPassword` + `confirmPassword`，去掉 `applicantContact`/`applicantName`；增加读源码守卫确认不再调用 `sendRegistrationCode("...", "supplier_password_reset")` 与 `checkRegistrationCode`。

- [ ] **Step 2: Run supplier-portal-next test to verify RED**
  Run: `pnpm --filter supplier-portal-next exec tsx --test src/lib/__tests__/password-reset.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `:3004` API client & dialog updates**
  - `apps/supplier-portal-next/src/lib/api/auth.ts`：新增 `sendPasswordResetCode(username: string)`，更新 `PasswordResetRequestParams`。
  - `apps/supplier-portal-next/src/components/auth/password-reset-request-dialog.tsx`：去掉「申请人姓名」「联系方式」输入与 `checkRegistrationCode` 预检；「获取验证码」凭 `form.username` 发码并以独立中性提示态展示（顺带修复原有 `setError("验证码已发送到该手机号，请查收")` 把成功提示染红的缺陷）；遵守 `cgzxui` 与 `copy-lint`。

- [ ] **Step 4: Verify GREEN + tsc + gates**
  Run: `pnpm --filter supplier-portal-next exec tsx --test src/lib/__tests__/password-reset.test.ts && pnpm --filter supplier-portal-next exec tsc --noEmit && bash scripts/copy-lint.sh && node scripts/check-hand-class-color.mjs --ci`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add apps/supplier-portal-next/src/lib/password-reset.ts apps/supplier-portal-next/src/lib/__tests__/password-reset.test.ts apps/supplier-portal-next/src/lib/api/auth.ts apps/supplier-portal-next/src/components/auth/password-reset-request-dialog.tsx && git commit -m "feat(supplier): 忘记密码弹窗改向账号预留手机发码并移除手填手机号"`

---

### Task 8: 端到端集成测试（覆盖 §3.6 全部 7 条验收条款）

**Files:**
- Create: `water-erp/apps/api/test/audit-b1-06-account-password-approval.e2e-spec.ts`

- [ ] **Step 1: Write comprehensive e2e spec**
  按 spec §3.6 验收清单覆盖真实 HTTP 全栈（包含真 `AuthGuard` + `RolesGuard` + `ValidationPipe` + Redis + Prisma，测试结束清理自建测试数据并 `$disconnect()`）：
  1. `leader` / `staff` 访问管理端 9 个 `/api/auth/admin/*-requests*` 端点 → 全部 403；
  2. `admin` 批准/拒绝自己账号的改密与资料变更申请 → 403 `SELF_APPROVAL_FORBIDDEN`；
  3. 供应商重置入口 `/api/supplier/password-reset-requests`：`staff` 批他司供应商 → 403 `COMPANY_SCOPE_FORBIDDEN`；批本司供应商 → 200；批内部账号 → 403 `NOT_SUPPLIER_REQUEST`；管理端批供应商申请 → 403 `NOT_INTERNAL_REQUEST`；
  4. 忘记密码身份证明：给测试账号 A 发码，用该码重置 admin 账号 → 400 失败；`POST /auth/password-reset-code` 对存在账号、不存在账号、无手机账号返回完全相同 200；给测试供应商与内部账号真实发码→提交重置→审批通过→新密码登录成功（且原密码/旧 token 立即 401 `PASSWORD_CHANGED`）；
  5. 角色实时覆盖：签发带 `role:'admin'` 的测试账号令牌后改库为 `staff`，立刻请求管理端端点 → 403；
  6. 删账号：有审计记录无业务数据的测试账号删后成功且 `AuditLog` 行留存（`userId=null`）；有业务数据（如发布过公告或有 `BidExpert`）的账号删 → 409 `ACCOUNT_HAS_DATA`；
  7. `passwordVault`：非供应商账号调 `GET /api/auth/admin/accounts/:id/password` → 403；`PATCH /api/auth/me` 写手机/邮箱后库内为国密密文且 `phoneIdx` 同步。

- [ ] **Step 2: Run e2e spec on isolated test environment & confirm PASS**
  Run: 隔离测试库运行 `audit-b1-06-account-password-approval.e2e-spec.ts`（确保零污染开发库、连接池无泄漏）。
  Expected: 全部用例 PASS。

- [ ] **Step 3: Commit**
  `git add apps/api/test/audit-b1-06-account-password-approval.e2e-spec.ts && git commit -m "test(auth): 新增审计第 6 处账号与密码审批全链路 e2e 验收套件"`

---

### Task 9: 文档同步 + 全分支独立对抗评审 + 全量 28 步验证与真浏览器实测

**Files:**
- Modify: `CLAUDE.md`（修正「一次性临时密码」为与实现一致的「沿用申请人填写的新密码」，补充第 6 处密码重置发码、审批仅 admin、防自审、`AuthGuard` 库内角色、`passwordVault` 仅供应商、删账号业务校验与审计断链口径）

- [ ] **Step 1: Sync `CLAUDE.md`（注意按记忆走 Bash 修改或核对守卫）并提交**
- [ ] **Step 2: 全分支独立对抗评审 + 修复 Critical/Important（TDD RED→GREEN）**
- [ ] **Step 3: 真实无头 Chrome 走查 `:3005` / `:3004` 忘记密码弹窗与 `:3005` 账号管理改密弹窗（不发真短信、隔离 stub）**
- [ ] **Step 4: 全量 28 步 `TZ=UTC bash scripts/verify-ci-local.sh` + `pnpm build:api` 全绿后汇报待合入**

---

## 上线前生产核对清单（只读）

1. 查询生产库 `User` 表中 `role != 'supplier' AND "passwordVault" IS NOT NULL` 的行数；部署本批代码后运行 `npx tsx scripts/purge-internal-password-vault.ts`（先默认 dry-run 核对，确认后加 `--execute` 清理内部账号旧副本）。**（2026-12-21 作废：订正脚本已删，这一项不要再做——见「执行记录」的补记。）**
2. 检查生产 `.env` 中 `SMS_DEBUG_BYPASS` 未开启且 `RYD_APPID` / `RYD_APPKEY` / `RYD_SIGN_NAME` 就绪（新场景 `password_reset` 文案与原重置文案一致、≤70 字单条计费）。
3. 部署顺序：**API 与 `:3005`/`:3004` 前端同批发布**（零数据库迁移）。
4. 升级前提交、仍待审的忘记密码重置申请照常可审（规范 §3.6-1），列表带「升级前提交·未经预留手机验证」标记——申请留下的手机与账号预留手机对不上。上线后到「账号管理 · 安全审批」与「供应商审批」把带标记的逐条核实，核实不了身份的驳回、请申请人重新申请。另一种做法是切换版本时把带标记的全部驳回、请申请人重新走新流程（终审的建议），两种由上线时定——见「执行记录」终审第 3 条。
5. 确认生产 `NODE_ENV=production`（生产环境不认万能码 123456）。

---

## 执行记录（2026-12-15）

**执行方式**：同一会话内逐任务做，每一步先红后绿。隔离工作树 `.claude/worktrees/audit-batch1-06-account-password`，分支 `worktree-audit-batch1-06-account-password`，基线 main `ba560943c`（等于远端 main）。零数据库迁移。九个任务全部完成；各任务的裁定与证据逐条记在执行台账里，这里只留结论。

| 提交 | 内容 |
|---|---|
| `0fba203b3` | T1 `AuthGuard` 以库内角色覆盖令牌角色；`PATCH /auth/me` 手机、邮箱密文落库并同步盲索引，带 `*` 的掩码回声按未修改 |
| `0f8c0dc5a` | T2 忘记密码验证码按账号发到预留手机、按账号核销；两个公开接口命中与否同一个响应 |
| `57fe7eb0d` | T3 安全审批九个端点收归 admin；防自审；两个入口各守各的口径；非 admin 限本公司供应商；角标与深链同步 |
| `316762377` | T4 口令副本只给供应商账号；存量内部副本清理脚本 `purge-internal-password-vault.ts` |
| `8ccdfcf82` | T5 删账号事务内按模型关系列查业务数据，审计与申请先断链再删以保住留痕；账号管理六个写操作补审计 |
| `10109c839` | T2 跟进：生产环境不认万能码 123456 |
| `79d687ca4` | T6 :3005 忘记密码弹窗与账号管理改密弹窗 |
| `e71e68048` | T7 :3004 忘记密码弹窗 |
| `26671738f` | T8 端到端验收套件（覆盖 §3.6 七条验收） |
| `9e0630c6a` | T9 CLAUDE.md 同步 |
| `85b87e7aa` | 终审修复 I-2：资料变更通知对没有审批权的收件人按告知件显示 |
| `f7e734128` | 终审修复 I-3：升级前提交的重置申请带标记，批准前提醒先核实身份 |
| `aa81dab2f` | 本文件补执行记录与上线清单 |

**与规范、计划不一致处的裁定**

- 规范压过计划的一处：资料变更申请的通知**收件人不变**（规范 §3.6-2）——供应商申请人仍发给归属公司的 leader 与 staff；计划写的是只通知 admin。
- 规范留给实施的三项：失败码与每日上限——提交口查无账号、资格不符、没有预留手机、验证码不对或过期统一 400 `CODE_INVALID_OR_EXPIRED`；每个账号每个自然日（北京时间）至多发 5 次，冷却 60 秒；业务数据的表清单按「三张登记表」落（下面）。
- 防枚举做到发码接口上：不等短信网关回包（命中与否响应耗时一致），网关失败只进服务端日志，冷却照常保留。
- 供应商的预留手机取主联系人手机，取不到回退账号手机；不是 `^1\d{10}$` 的号码按没有预留手机处理（不发短信，响应不变）。
- 删账号的口径：三张登记表（业务数据列、个人数据级联列、删前断链的两列）；建了外键的业务数据一律拦截——只有工作安排或聊天消息的账号也只能冻结，不能删除；申请人自己提的改密、资料变更申请随账号删除，审批人一侧的列拦截。
- 口令副本：供应商列表只下发 `hasVault`，不再下发密文；一键回填内部账号副本的 `scripts/backfill-staff-vault.ts` 与新口径矛盾，已删（git 可恢复）。
- 账号管理的审计：删号那一条在事务里（写不进就回滚），其余五条尽力写；手机、邮箱只记「填了 / 改了 / 清空」，口令与口令哈希不进审计。
- 门户：发码后的提示取接口那句话（防枚举措辞只有一处）；去掉验证码 ✓/✗ 预检；底部说明改成普通段落（原文说的是「验证码发到你填的手机号」）。

**2026-12-21 补记：T4 已被用户裁定推翻。** 12-17 发版后用户报「账号管理的『改密』窗口看不见密码了，以前都能看见」——按钮只在工作人员列表里有，T6 把窗口收窄成只有供应商账号才查之后，窗口里的「原密码」对任何账号都到不了。用户 2026-12-21 裁定恢复：内部账号的存档密码重新可查看（写入点、查看口、工作台窗口一并恢复），专家账号不存副本；T4 交付的订正脚本 `purge-internal-password-vault.ts` 与恢复后的口径相反，已删——**上线清单第 1 项作废，不要再跑**（再跑一次会把内部账号的副本清空）。已被清掉的旧密码不回填，账号重置一次密码后可以再查到。编号更正：审计报告 2026-11-23 里「可逆口令副本覆盖内部账号」是 **P5-1**（P1 级），本计划 T4 与提交说明记成了 P5-2（P5-2 是删账号级联删审计）。设计与实施见 `docs/superpowers/specs/2026-12-21-internal-password-vault-restore-design.md` 与同名计划。

**独立终审**（全新上下文，范围 `ba560943c..9e0630c6a`）：结论「With fixes」，没有 Critical。Important 三条：

1. **删账号校验漏掉二十余列没有外键的账号列，没有修，另票裁定。** 例如 `KnowledgeBase.ownerId`、`ProjectPlanItem.ownerUserId`、`ProjectTenderDraft.createdById`、`BidSignPacket.generatedById`。规范 §3.6-1 把范围定在「按模型关系列全」；这些列哪些算业务数据、哪些只是留痕，要人来定。与合入前相比没有变差（合入前删账号不查任何业务数据）。CLAUDE.md 已写明这个缺口。
2. **审批收归 admin 之后，通知页的处理窗对 leader、staff 成了死路——已修**（`85b87e7aa`）。点通过调用的列表接口回 403，被吞成「可能已被其他审批人处理」；跳转又落到 admin 专属的账号管理页。现在处理窗按登录角色定界面：资料变更类对非管理员只显示「资料变更申请由平台管理员审批……」，保留「关闭」「标记已办」；管理员照旧进审批窗。评审者同时点出根因在收件人——要不要把这类通知改成只发给 admin（计划原意），由用户裁定；规范 §3.6-2 写的是收件人不变，本批没有动。
3. **升级前提交、仍待审的重置申请在审批面上与新流程的分不出来——按「标记」处理**（`f7e734128`）。风险：旧流程下任何人都能给任意账号提重置申请，验证码发到自己填的手机上；这类申请如果上线时仍待审，管理员顺手一批准，账号口令就换成了对方设的值。评审者的修法是上线动作——切换版本时把它们全部驳回。规范 §3.6-1 写的是「存量未审申请照常可审」、展示方式留给实施，所以本批做的是标记与提醒：两个审批入口的列表带 `reservedPhoneVerified`——申请留下的手机与账号当前的预留手机对不上为 false；界面上标「升级前提交·未经预留手机验证」，批准确认框先提醒核实身份，供应商入口点了「通过」先弹确认。上线时两种做法由用户定：逐条核实后审（规范字面），或把带标记的全部驳回、请申请人重新申请新流程（评审者建议）。

终审时自己另外发现并修掉的两处：列表用严格口径拆封联系方式，遇到密封上线前留下的明文老申请会让整张列表报 500（合入前即如此）；e2e 对供应商查看存档口令只断言了状态码，没走明文路径。

**评审者列为「不作判断」、由执行方裁定的行为**（都没有改）

- WebSocket 握手仍只信令牌：`token_bid` 不带会话编号、握手不查库。规范 §3.6-3 只管 HTTP 请求的 `AuthGuard`。降了角色或被冻结的主持人，在令牌过期前仍能收到已入房间的推送——后续候选。
- 注册接口回 `USERNAME_EXISTS` / `REGISTRATION_PENDING`，登录只对存在的账号算 bcrypt：另一个功能，规范的防枚举条款只覆盖重置的两个接口——后续候选。
- 每个账号每天 5 次、每个 IP 每分钟 5 次（规范的数值）：同一个办公室共用出口 IP 时共用这一份额度；知道用户名的人可以耗尽他人当天的额度，并让对方收到 5 条短信——后续候选是加一道按 IP 或全局的每日上限。
- 万能码 123456 只在非生产环境认，而且必须先给该账号发过码；生产环境把它当普通验证码。
- `SMS_DEBUG_BYPASS` 不拦真发短信，只有 `SMS_PROVIDER=console` 才不发——开发环境验证这条链路只能用测试账号或切到 console（已写进 CLAUDE.md）。
- 升级前的供应商申请没有带副本时，批准后不动账号现有的副本。
- 批准重置时「写入新口令」与「申请置为已通过」是两条语句、不在一个事务里：中间崩溃会留下口令已换、申请仍待审，再批一次写入的是同一个哈希。
- 同一个用户名对应多个角色的账号时，按固定的角色优先级解析到一个账号。
- 冻结的账号仍能走完忘记密码（验证码只发到它自己的预留手机），但解冻前照样登不上。
- `scripts/backfill-supplier-vault-company.ts` 保留：它是 2026-09-14 的一次性回填（给全部供应商账号写 `supplier@2026` 的口令副本，文件头写着「run 后可删」），只动供应商账号，与本批规则不冲突；要不要一并删由用户定。
- 删账号时 `AuditLog.userId`、`PasswordResetRequest.matchedUserId` 置空以保住留痕：这些行还在，操作人按 id 对不上了。
- e2e 给自己的应用实例开了 trust proxy 并轮换 `X-Forwarded-For`：只影响用例，CI 与生产的默认值不动。

**终审留下、没有修的次要项**

- 账号管理六个写操作的审计写失败时被静默吞掉（`.catch(() => undefined)` 与空 catch），应当记日志，或与业务写入同一个事务。
- 删账号的事务没有先锁住 `User` 行再数业务数据。
- 读 `schema.prisma` 的绊线正则只认单行的 `@relation` 属性。
- 文案：安全审批里「请务必线下转达并提醒申请人立即登录修改」已经不成立（新口令是申请人自己填的）；账号管理的「……或者不是供应商账号」是半句走不到的文案；服务里有一条过时注释。
- `submitProfileChange` 的收件人口径（供应商申请人发给归属公司 leader/staff，其余发给 admin）没有用例钉住。
- 同一个账号可以同时有多条待审的重置申请，旧的不自动关闭。
- `PATCH /auth/me` 的手机号没有格式校验（合入前即如此；本批给它加了盲索引，任意串都会进盲索引）。同一个情形在账号管理那边（盲索引撞库）回的是「同名同角色账号已存在」，也是合入前即如此，与本批给 `/auth/me` 的 `PHONE_ALREADY_USED` 不一致。
- 发码冷却在 Redis 里是先查后写，不是原子操作。

评审者建议本批顺手修其中四条（审计写失败至少记一条日志、绊线解析、三处文案、补一条收件人用例，都很小）。按「次要项不进修复波」的流程没有动，等用户定。

**走查时看到、没有动的两处**

- 管理端「忘记密码重置」表里，升级前那一行因为多了标记，后面的申请时间与操作两格比别的行靠右约 30 像素（这种表的各行不共用列宽）。带标记的申请处理完就不再出现。
- 管理员在通知页打开的审批窗里，每条的副行仍是裸英文字段名（「变更字段：displayName」）。

**评审者其余建议的处置**

- 删账号的裸账号列请用户二选一：现在把这些列按「有业务数据即拦」登记进去，或明确立后续票。
- 上线清单：订正脚本先 dry-run 再 `--execute`、确认生产 `NODE_ENV=production` 且 `SMS_DEBUG_BYPASS` 未开——都在清单里；「上线时驳回升级前的待审重置申请」作为第二种做法写进清单第 4 条。
- 开发环境验证只能用测试账号，或把短信通道切到 console——已写进 CLAUDE.md。
- 计划文件随分支提交、补做真浏览器走查与全量验证——都已做。
- 发码网关失败那条 `logger.error` 建议在运维侧配告警（仓库里没有可改的告警配置）。
- 对台账裁定有两处保留意见，都落在上面：规范写审计「一律写」而实现是尽力写（次要项第一条）；`submitProfileChange` 收件人不变是终审第 2 条的根。

**后续候选**

- WebSocket 握手按库内角色与账号状态校验。
- 发码加一道按 IP 或全局的每日上限。
- 注册接口的枚举出口（`USERNAME_EXISTS`、`REGISTRATION_PENDING`）与登录的 bcrypt 计时差。
- 账号管理里改手机号撞库时的错误码（见次要项）。
- 通知页审批窗副行的裸英文字段名（见上一节）。

**验证结论**（代码的最终提交是 `f7e734128`，其后的提交只改文档；整套验证另在加上本文件的 `aa81dab2f` 上重跑过一遍，同样 28 步全绿。e2e 跑在 `f7e734128` 上，之后没有重跑）

- `TZ=UTC bash scripts/verify-ci-local.sh` 28 步全绿：接口单测 482 套件 7319/7319；工作台 520 通过（4 条既有跳过）；供应商门户 747/747；九个门户 `tsc --noEmit` 无输出；copy-lint、手写类颜色闸、红牌闸通过。`pnpm build:api` 退出码 0。
- 私有隔离栈（库 `water_erp_e2e_a06`、Redis `:6393`、桶 `water-erp-e2e-a06`、短信通道 console）上 e2e 24/24。
- 每条修复的用例都先红后绿。「临时改坏产品代码」核对过拦得住回归——T8 十处（角色放开、去掉防自审、去掉公司校验、管理端入口收供应商申请、令牌角色生效、删号跳过业务数据校验、非供应商可查看存档口令、发码对查无账号另给响应、删号不写审计、手机明文落库），终审修复十五处（通知窗的跳转、角色、属性传递、说明；重置申请的管理端标记、管理端确认框、供应商确认框、供应商标记；接口恒为 true、严格拆封、不比对预留手机；e2e 的存档口令两处与升级前未标记一处）。改坏的代码都已还原。
- 真实无头 Chrome 走查两轮（私有栈，非 GET 请求一律先过白名单）：忘记密码弹窗与账号管理改密弹窗 43/43；终审修复 35/35——领导打开资料变更通知只看到说明与「关闭」「标记已办」，不发列表请求；供应商密码重置列表里升级前提交的那行带标记、点「通过」先确认（取消不发请求），新流程的直接批；管理端安全审批同理，两次批准后各用提交的新口令登录成功；管理员打开同类通知仍是审批窗。两轮白名单外写请求 0 条、其余 4xx/5xx 0 条。
- 清理脚本在私有库上真跑过：先 DRY-RUN 1/1/1 → `--execute` → 0/0/0，供应商的副本不受影响（T4 的单测把 Prisma 桩掉了，这是唯一一次真跑）。
- 隔离核对：开发 `.env` 的指纹（哈希、修改时间、大小）前后一致；只读扫描开发库里本计划的夹具行，九张表都是 0。

**合入前状态**

- 分支 14 个提交（十二个代码与文档提交，加上本文件的两个提交：`aa81dab2f` 与其后的一次补记），领先远端 main（`ba560943c`，拉取后未动），落后 0。
- 本地 main 是 `2f7724bcd`（另一条线的 10 个未推送提交），本分支基于远端 main——合入本地 main 要先变基再快进；推送到远端可以直接快进。
