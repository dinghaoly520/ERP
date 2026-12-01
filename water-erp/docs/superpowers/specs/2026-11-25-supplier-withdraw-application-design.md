# 供应商「撤销申请」（撤回壳 + 数据回填 + 3 次上限）— 设计

**日期**：2026-11-25
**状态**：已批准（用户裁定：供应商侧撤销、撤后重新申请；撤回最多 3 次；撤回壳保留完整数据供信用代码回填；入口注册页为主）

## 1. 背景与裁定

思诺旺类卡死件：申请被退回补正后供应商一直未重提（叠加缺陷推进级），办公侧既不能通过也不能退回，生产不便执行 SQL。用户裁定：

- **不做办公侧撤销设计**；给**供应商**加「撤销申请」——撤销后本次申请作废，凭信用代码重新申请；
- **撤回最多允许 3 次**（跨轮累计）；
- **撤回后，注册页输入信用代码即可加载之前填写的完整数据**（→ 撤回壳保留完整业务数据，不复用驳回壳的数据清洗）；
- 入口以注册页为主，登录页指路文案引导。

## 2. 状态机

```
PENDING（审核中） ──撤回──▶ WITHDRAWN（已撤回壳） ──同信用代码重新注册──▶ PENDING（新申请，STAFF 起）
RETURNED（补正中） ──撤回──▶ WITHDRAWN                          （壳重开，子表按新申请重建）
```

- 可撤范围仅 PENDING/RETURNED；APPROVED 走停用流程，REJECTED 壳本就可重注册，均不涉撤回。
- `WITHDRAWN` 为新枚举值（「已撤回」），与「审核不通过」（REJECTED）区分——审批统计与驳回口径不受污染。
- 上限：`Supplier.withdrawCount Int @default(0)`，撤回成功 +1，**跨轮累计不清零**（壳重开保留）。提交时 ≥3 → 400
  `WITHDRAW_LIMIT_REACHED`「撤回次数已达上限，如有疑问请联系采购中心」。达上限后仍可正常重新申请，只是不能再撤。

## 3. 后端（公开端点，镜像补正流三段式）

- `POST /supplier/withdraw-request` `{name, creditCode}`：定位 status∈{PENDING,RETURNED} 的行 → 向主联系人手机发
  注册场景验证码；未命中返回同形响应（`maskedPhone: null`）防枚举；限流沿用 sendRegistrationCode。
- `POST /supplier/withdraw-verify` `{name, creditCode, code}`：核验 → `{ withdrawToken, expiresIn }`（assertRegistrationSession 会话）。
- `POST /supplier/withdraw-submit` `{token, name, creditCode}`：
  1. assertRegistrationSession → 按 creditCode 定位 → 验证手机与主联系人一致（补正同款 `WITHDRAW_PHONE_MISMATCH`）；
  2. 闸：status∈{PENDING,RETURNED} 否则 400 `INVALID_STATUS`；`withdrawCount >= 3` → 400 `WITHDRAW_LIMIT_REACHED`；
  3. 原子认领：`updateMany({ id, status: { in: ['PENDING','RETURNED'] } }, { status:'WITHDRAWN', returnReason:null, withdrawCount:{ increment:1 } })`，
     count=0 → `CONFLICT`（并发天然安全：第二方认领必失败）；
  4. 账号清理（轻量，非 purge）：`User.passwordHash=null`、`isActive=false`（登录天然拒绝）；
  5. `clearSupplierPendingTodos(id)`；`notifyStageApprovers(stage, companyId, 「供应商已撤回申请」)`；
  6. `audit(supplier.userId, 'SUPPLIER_WITHDRAWN', id, { name, withdrawCount })`；
     `recordApproval(id, 'WITHDRAWN', userId, '供应商自行撤回申请', stage)`（recordApproval action 联合扩展 'WITHDRAWN'）；
  7. `consumeRegistrationSession(token)`。
  - **业务数据与子表全部保留**（回填前提），不复用 purgeRejectedSupplier。
- `POST /supplier/withdraw-draft` `{token, name, creditCode}`：会话内核验（手机一致校验同上）→ 仅 WITHDRAWN 可取 →
  返回完整申请草稿（形状=buildCorrectionDraft 同构：主档+联系人+资质+银行+业绩+tags；PII 解封本人场景明文，与补正
  回填同口径）→ 注册向导逐段回填。
- 公开进度查询（getRegisterStatusByCreditCode / ByName 投影）加 `withdrawCount` 透出（前端显示「已撤回 N/3」）。

## 4. Schema 与迁移

- `SupplierStatus` 枚举加 `WITHDRAWN`；`Supplier` 加 `withdrawCount Int @default(0)`。
- 迁移 SQL：`ALTER TYPE "SupplierStatus" ADD VALUE 'WITHDRAWN';` + `ALTER TABLE "Supplier" ADD COLUMN "withdrawCount" INTEGER NOT NULL DEFAULT 0;`
- 提交前 `prisma validate`（仓库铁律）；本机走 diff → db execute → resolve --applied（memory 口径）。
- shared `SUPPLIER_STATUS_LABEL` 补 `WITHDRAWN: '已撤回'`。

## 5. register 壳重开扩展

- 壳重开谓词（:296）：`status !== 'REJECTED'` → `!['REJECTED','WITHDRAWN'].includes(status)`（WITHDRAWN 不再被
  `DUPLICATE_CREDIT_CODE` 拦）；
- 壳重开认领（:241）：`where status: 'REJECTED'` → `{ in: ['REJECTED', 'WITHDRAWN'] }`；重开 data 防御性清
  `returnReason: null`；`withdrawCount` 不动（累计）。

## 6. 前端（:3004）

> **2026-11-30 修订：撤销入口已迁至登录页「查询审核进度」，本节首条按 §10 为准。**

- 注册页状态检测扩展为三态横幅：
  - PENDING/RETURNED：~~「撤销申请」按钮~~（已迁出，见 §10）→ 仅提示「不想继续本次申请？请到登录页「查询审核进度」中撤销」；
  - WITHDRAWN：「重新申请」引导 +「加载之前填写的数据」按钮 → 填注册手机号 → 短信核验 → 草稿回填向导（复用补正回填的赋值机制）→
    用户修改后正常提交（走 register 壳重开）。
- 登录页 RETURNED 指路文案补一句「如需放弃本次申请，可在下方撤销后重新注册」。
- 审批历史/时间线标签：WITHDRAWN → 「供应商撤回申请」。

## 7. 边界

- 撤回后审批中心列表/角标/待办自动消失（状态驱动，无残留）；供应商补正横幅随状态消失。
- 撤回壳不出现在审批任何 tab；供应商库「全部」列表与 REJECTED 壳同待遇。
- 回填与撤回是两次独立操作、各自短信会话（可能隔天）。
- 防枚举：三段式端点未命中同形响应；限流沿用注册场景。
- 旧缺陷 ✓ 与退回历史保留在壳的留痕里不删。

## 8. 测试（TDD）

- withdraw-submit：状态闸（APPROVED/REJECTED/WITHDRAWN → 400）、次数闸（3 次后 400）、乐观锁 CONFLICT、手机不匹配、
  User 清理（passwordHash null）、子表与业务字段保留、todos 清理、审批人通知、审计、recordApproval WITHDRAWN、计数 +1。
- register 壳重开：WITHDRAWN 壳 → PENDING/STAFF、returnReason 清、withdrawCount 保留；WITHDRAWN 不被
  DUPLICATE_CREDIT_CODE 拦。
- withdraw-draft：仅 WITHDRAWN 可取；PII 明文回填形态；手机不匹配拒绝。
- 公开进度投影含 withdrawCount。
- e2e 不加（单测覆盖）。

## 9. 不在本次范围

- 撤回上限的后台重置通道。
- 撤回壳过期自动清理。
- :3005 审批中心对撤回件的专门展示（撤回即从审批面消失，历史在审批历史弹窗可查）。

## 10. 2026-11-30 修订：入口迁至登录页进度查询 + 注册手机号核验（用户裁定）

**问题**：§6 把「撤销申请」放在注册页步骤 1，而步骤 1 之前必须先过步骤 0（手机验证 + 密码），
且步骤 0 不能输入公司名称——审核中/补正中的供应商到不了撤回入口。

**裁定**：撤回申请按钮放在登录页「查询审核进度」中；通过**联系人手机号 + 短信验证**确认是本人操作
——供应商填写注册时的手机号（注册口径「主联系人手机号 = 短信验证手机号」，`REGISTRATION_PHONE_CONTACT_MISMATCH`
闸保证二者一致），验证码发往该手机。

### 10.1 入口与流程（登录页 · 查询审核进度，公开无需登录）

1. 查询命中且 status ∈ {PENDING, RETURNED} → 在「催促审核」旁显示「撤销申请」（已撤回 N/3 随附；N≥3 不显示按钮，
   改提示「撤回次数已达上限，如有疑问请联系采购中心」）；
2. 点开 → 填注册时的手机号 → 「发送验证码」（60s 重发冷却，与注册页同款）；
3. 填 6 位验证码 → 「确认撤回」；
4. 成功 → 重新查询 → 面板转「已撤回：本次申请已撤销，可重新注册；注册时填写公司名称可加载撤回前填写的资料」+「前往注册页重新申请 →」；
5. 换查询词或重新查询即整段重置（验证码不得跨申请复用）；名称查询命中时信用代码取返回值（与催促审核同法）。

### 10.2 后端（一处改动）

- `POST register/withdraw/request` 新增必填 `phone`（`WithdrawRequestDto`，`/^1[3-9]\d{9}$/`）；
- 发码前比对 `openPii(主联系人.phone) === phone.trim()`：**不符 / 无联系人 / 未命中三者同形返回 `maskedPhone: null`**，
  对外不可区分（防枚举主联系人手机号）；前端提示合并为「手机号与申请主联系人不一致，或未找到对应申请」；
- verify / submit / draft 不变：会话手机号仍锚定库内主联系人（`WITHDRAW_PHONE_MISMATCH` 闸保留）。

### 10.3 注册页配套（最小改动）

- 步骤 1 的 PENDING/RETURNED 横幅：删掉撤销控件，改为指路「不想继续本次申请？请到登录页「查询审核进度」中撤销后重新填报」；
- 步骤 1 的 WITHDRAWN 横幅「加载之前填写的数据」：点开后同样填注册手机号再发码（共用同一发码端点与验证链路）。

### 10.4 测试

- 单测：`requestWithdraw` 手机号一致 → 发码；不一致 → 同形 null 零发码；无联系人 → 同形 null；未命中 → 同形 null。
- 实测（2026-11-30，dev 种子行 SUP-000504，SMS console 旁路，事后复原）：登录页 PENDING 命中 → 撤销按钮 →
  错号不发码 → 正确注册手机号发码（137****0231）→ 123456 → 已撤回态 + 重新申请链接 + 时间线「初审·撤回申请」；
  注册页 WITHDRAWN 横幅 → 加载之前填写的数据 → 错号不发码 → 正确手机号 → 回填信用代码成功；零页面错误。

### 10.5 撤回后再注册：查重不拦（2026-11-30 用户裁定「撤回 = 没注册成功，不应该查重」）

撤回壳与驳回壳不同：purge 已清空驳回壳资料，撤回壳**完整保留**法人证号/联系人证号/手机号盲索引——查重预检若不
自排除，撤回后重新注册必被自己的旧数据拦死。口径：**壳（REJECTED/WITHDRAWN）不占用任何查重项**。

- `checkDuplicate`（公开预检）：按信用代码命中的壳 → 法人证号 `NOT: { id: 壳 }`、联系人证号 `NOT: { supplierId: 壳 }`
  自排除；手机号按壳状态整体排除 `User.supplier isNot status in (REJECTED, WITHDRAWN)`（失焦预检不带信用代码无从
  自排除；无供应商的 User 如内部账号仍算占用）；`creditCodeStatus=WITHDRAWN` 透出供前端放行。
- `register()` / `registerTemporary()` 的 `User.phoneIdx` 查重：同样排除壳 User（他人撤回壳持有的号也不拦；真被在库
  账号占用仍 400 `DUPLICATE_PHONE`）；`submitCorrection` 两处手机号查重同口径。
- :3004 注册页：信用代码失焦 `blocking` 对 WITHDRAWN 放行；提交前查重 WITHDRAWN 与 REJECTED 同待遇；手机号两处
  豁免含 WITHDRAWN；撤回壳下法人证失焦带信用代码让后端自排除（信用代码未填则跳过）。
- e2e `supplier.e2e-spec.ts` 全链末段：驳回壳重开 → 撤回 → 同手机号/法人证/联系人证 `check-duplicate` 四项不报占用
  → 同号再注册 201（壳重开、withdrawCount 累计）。

### 10.6 稳健性收口（2026-11-30「确保稳健」）

- **回填后旧附件可直接重报**：`register()` 原要求每个附件「未认领 + 本手机号命名空间」，而撤回壳的旧附件已归壳
  User——注册页回填后原样提交必报 `REGISTRATION_ASSET_INVALID`、被迫全部重传。壳重开分支对齐补正流 keepIds/claimIds：
  附件满足「匿名 + 本手机号命名空间」**或**「uploaderId=壳 User」即放行（仍按 category 校验），事务内只认领匿名子集；
  他人账号已认领的资产两类都不命中 → 仍无效。e2e 9b 改为复用壳旧执照重报。
- **存量未密封行容错**：撤回链路（发码核验/验证/确认/回填）与 `buildCorrectionDraft` 拆封改走 `openPiiForMask`
  （未密封原样返回），严格 `openPii` 遇明文行会抛错 → 公开端点 500、注册页只见「验证失败」。
- **登录页在途守卫**：换查询词/重查即递增 epoch，重置后才到的发码响应一律丢弃（否则旧申请的「验证码已发送至」
  会挂到新目标上）；同步 ref 挡状态更新前的连点；撤回成功按**目标信用代码**精确重查（不经查询框，途中输入框可能已被改）。
- **注册页**：回填小流同样加在途/换目标守卫（`correctionKeyRef` 跟踪当前信用代码）；法人证失焦查重只要信用代码有效就
  一并带上（后端仅在命中壳时自排除），不再依赖「公司名已识别为撤回壳」。
- 提示文案补「如有疑问请联系采购中心」（申请无联系人行时无法凭手机号自撤，留人工出口）。
- 已知非问题：同一手机号 60s 发码冷却由服务端 `TOO_FREQUENT` 兜底（e2e/实测连续两链需清 Redis 冷却键
  `verification:cooldown:registration:<phone>`）；撤回壳公开进度查询不设 3 日关闭（回填依赖它，§9 过期清理仍未做）。
