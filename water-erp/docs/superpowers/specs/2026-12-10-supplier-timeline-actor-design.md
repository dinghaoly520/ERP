# 供应商详情「画像与动态」时间轴补全 + 审批人结构化栏 设计文档（v2·全量行为）

- 日期：2026-12-10
- 状态：已确认（用户两次裁定：展示形态=「结构化审批人栏」；范围=「供应商的所有行为都需记录」，v1 生命周期域收口被推翻扩面为 v2 全量行为）
- 影响面：`apps/api/src/supplier/supplier.service.ts`（getSupplierTimeline + approve 审计写点）、`apps/web/src/components/supplier/timeline.tsx`、`apps/web/src/lib/api/supplier.ts`

## 1. 背景与问题

:3005 供应商详情「画像与动态」tab 的生命周期时间轴（`GET /supplier/:id/timeline`）存在两类问题：

1. **审批事件只记录节点和时间**——时间轴查询已 select `user.displayName` 却没有拼进事件，
   「初审通过 / 退回补正 / 变更通过」等审批事件看不出是谁审的。
2. **动态严重不全**——只覆盖注册审批/变更审批结果/评价/参与项目四类；撤回注册被白名单
   跳过；变更与转正的提交动作缺失；归属公司链审批查不到；邀请回执、意向、投递、报价、
   澄清、异议、评标结果、通知书签收等供应商行为全部不在时间轴上。

## 2. 范围与形态裁定（用户 2026-12-10）

- **范围 = 供应商全量行为**：不只审批——供应商在平台上的所有行为（资料域、邀请意向域、
  投标域、履约域）都进时间轴。
- **展示形态 = 结构化审批人栏**：事件对象增加 `actor` 字段，前端在事件行 label 下方独立
  渲染「审批人 张三 · 领导」，不采用行内文字拼接。

## 3. 事件目录（数据源 × 事件）

### 3.1 资料与审批域

| # | 数据源 | 事件 | 说明 |
|---|---|---|---|
| 1 | `Supplier.createdAt` | 注册提交 / 临时注册 | 不变 |
| 2 | `SupplierChangeRecord`（**新增查询**） | 提交变更申请（label=字段中文名+原因括号）；`fieldName=convertToRegular` → 提交转正申请 | 补缺 |
| 3 | `AuditLog`（resourceType=supplier） | 审批/治理事件，**每条带 actor** | labelMap 补 `SUPPLIER_WITHDRAWN`（撤回注册）；`SUPPLIER_APPROVED` 按 `details.stage==='ADMIN'` 显示「终审通过」（存量无 stage 仍「审核通过」） |
| 4 | `AuditLog`（resourceType=supplier_company_link，**新增查询**：先查 link 行取 id/companyId，再查审计、联查公司名） | 归属公司链审批（labelMap 见 §5.2） | 补缺 |

水叮当 PII 访问留痕（中文 action 的 supplier 资源 AuditLog）**继续被白名单过滤**——访问日志
不是供应商动态；未知 action 同样跳过（白名单机制保留）。

### 3.2 邀请与意向域（全部新增）

| 数据源 | 事件 | 时间戳 |
|---|---|---|
| `InvitationRsvpLog`（完整轨迹日志） | 收到邀请（NOTIFIED）；回执确认参加/婉拒（RESPONDED，供应商自答）；工作人员代回应（STAFF_MARKED，带经办 actor 与变更前后）；超时自动弃权（AUTO_DECLINED） | `createdAt`（actorName 内嵌） |
| `SupplierBidIntent`（project 联查） | 确认参与意向 | `confirmedAt` |
| `SupplierBidNoShow`（project 联查） | 确认未投递事故（系统标记，履约黑点） | `createdAt` |

### 3.3 投标域（全部新增）

| 数据源 | 事件 | 时间戳 |
|---|---|---|
| `BidSupplier` | 列入投标名单（原「参与项目」保留为锚点）；获取采购文件 | `createdAt`；`lastDownloadAt`（仅最近一次，近似） |
| `SupplierBidSubmission`（project 联查） | 投递标书（detail 带报价） | `serverSubmittedAt ?? submittedAt`（status=submitted） |
| `BidQuote`（经 bidSupplier id 集查，round 联查轮次） | 多轮报价（第 N 轮 · 金额） | `submittedAt` |
| `BidClarification`（project 联查） | 收到澄清要求；答复澄清 | `createdAt`；已答复时 `updatedAt`（**无专列，近似值**） |
| `SupplierObjection` | 提交异议（title/projectCode 自带）；异议被答复（actor=answeredByName） | `createdAt`；`answeredAt` |
| `BidEvaluationResult`（project 联查） | 评标结果：**中标**（winner=true）/ 第 N 名 / **废标**（disqualified+原因） | `generatedAt` |
| `AwardLetterDelivery`（project 联查） | 中标通知书送达；供应商签收 | `deliveredAt`；`signedAt` |

### 3.4 履约域

- `SupplierEvaluation` 绩效评价——评价人从 detail 迁到 actor 栏（detail 改放关联项目名，
  select 补 project.name，无项目则「综合履约评价」）；±5s 双源去重逻辑不动。

### 3.5 已知边界（不造事件）

- **投标撤回**（`SupplierBidSubmission.status='withdrawn`'）无专门时间戳列——不基于
  `updatedAt` 造事件（不可靠）；留痕待后续需要时加专列。
- `BidSupplier.lastDownloadAt` 只有最近一次，获取文件事件以最近一次为准（近似）。

## 9. 实施勘误与跟进项（2026-12-11 终审补记）

**实施中确认的数据面事实（修正本 spec §3.3/§5 原文）**：
- `SupplierBidSubmission.bidPrice` **落库即密封**（sealField），新轨承诺价在 `decryptedPrice`（bidPrice 恒 null）。投递报价事件走拆封闸：`decryptStatus=SUCCESS` 才出报价（decryptedPrice 经单位工具），旧轨 `openField` 解封直出——与主持端既有读点同款；直接读 bidPrice 会把 `v1:…` 密文当自由文本直出。
- 报价轮（BidQuote）金额只在 `status='opened'`（主持端公布）后显示；密封期只出「第 N 轮报价」事件不带金额。
- `SupplierEvaluation` 无 project 关联（projectId 裸列）——评价事件的项目名经 bidProject 联查解析。
- 归属公司链审批事件按查看人公司收窄（2026-12-10 用户裁定，修正 §5.1 原「不收窄」的默认）：非 admin 只见本公司相关链事件。

**跟进项（另票，终审分诊均可延后）**：
1. SupplierBidIntent / BidClarification / BidEvaluationResult / AwardLetterDelivery 四表补 `supplierId` 索引（一个迁移）——当前量级顺序扫描无感，数据增长后放大。
2. :3011 移动端供应商详情弹层：TIMELINE_TONE 扩新 type + actor 一行渲染（现降级灰色调、不显审批人，不炸不漏）。
3. `rsvp_notified` 是否显示工作人员 actorName 待产品裁定。

## 4. 事件结构（前后端契约）

```ts
type TimelineEvent = {
  type: string; label: string; detail: string; at: string; grade?: string;
  actor?: { name: string; role?: string };   // 结构化审批人栏
}
```

- **actor 来源**：`auditLog.user`（select 补 `role`）；`InvitationRsvpLog` 的 STAFF_MARKED
  用内嵌 actorName；`SupplierObjection.answeredByName` 同。AuditLog 自始写 userId，历史行
  全覆盖；user 已删或 displayName 空 → 不带 actor，前端不渲染该栏。
- **供应商自提交事件不设 actor**（注册/重新提交/撤回/变更提交/转正提交/投递/报价/回执自答/
  意向确认）——动作主体就是供应商本身，detail 文案已表达；避免供应商账号 username
  （=信用代码）泄漏到界面。
- **原因/意见维持 detail 括号形态**（`（原因：…）`），不另设 opinion 字段。
- 响应只增可选字段与新增 type，向后兼容。

## 5. 后端实现要点

### 5.1 查询

`getSupplierTimeline` 重构：原 4 查询 + 新增 `supplierChangeRecord`、`supplierCompanyLink`→
link 审计、`supplierBidIntent`、`supplierBidSubmission`、`bidQuote`、`bidEvaluationResult`、
`awardLetterDelivery`、`invitationRsvpLog`（rsvp 联查 title）、`bidClarification`、
`supplierObjection`、`supplierBidNoShow` —— 全部 `Promise.all` 并发（均按 supplierId 或
外键索引，轻查询）。事件统一 `at` ISO 串后按时间升序排序（现有逻辑不变）。

### 5.2 归属公司链 labelMap

| action | label |
|---|---|
| `SUPPLIER_LINK_PASSED_STAFF` / `_LEADER` | 加入公司初审通过 / 加入公司复审通过 |
| `SUPPLIER_LINK_APPROVED` | 加入公司审核通过 |
| `SUPPLIER_LINK_REJECTED` | 加入公司被拒 |
| `SUPPLIER_LINK_LEAVE_PASSED_STAFF` / `_LEADER` | 退出公司初审通过 / 退出公司复审通过 |
| `SUPPLIER_LINK_LEAVE_APPROVED` | 退出公司审核通过 |
| `SUPPLIER_LINK_LEAVE_REJECTED` | 退出公司被拒 |
| `SUPPLIER_LINK_DISABLED` / `SUPPLIER_LINK_ENABLED` | 公司归属停用 / 公司归属恢复 |

detail：`公司：${公司名}` + 既有 reason 括号；actor=操作人（审批人栏）。

### 5.3 写点补漏（唯一后端写路径改动）

`approve()` 终审分支的审计调用补 `reason`：

```ts
this.audit(userId, 'SUPPLIER_APPROVED', id, { name: supplier.name, stage, reason: trimmed })
```

终审同意缘由此前只落 SupplierApprovalRecord——历史行无 reason 属已知边界（仍显示审批人，
仅无意见括号）。

## 6. 前端实现要点（apps/web/src/components/supplier/timeline.tsx）

- `typeConfig` 每类新增 `actorLabel: '审批人' | '经办人' | '评价人'`：
  - 审批流（初审/复审/终审/审核/退回/不通过/变更通过/驳回/转正/归属链审批）→「审批人」
  - 治理类（停用/黑名单/解除/恢复/重新激活/标签更新/代回应/异议答复）→「经办人」
  - 评价 →「评价人」
- 事件行 label 行下方渲染独立审批人栏：`审批人 张三 · 领导`——角色经
  `lib/role-labels.ts` 的 `ROLE_LABELS` 映射中文，小号 chip 形态、cgzxui 口径。
- 新 typeConfig 条目：`SUPPLIER_WITHDRAWN`（激活既有死配置）、`change_submitted`、
  `SUPPLIER_LINK_*` 全家族、`rsvp_notified`/`rsvp_responded`/`rsvp_staff_marked`/
  `rsvp_auto_declined`、`bid_intent`、`bid_noshow`、`doc_download`、`bid_submitted`、
  `bid_quote`、`clarification_received`/`clarification_replied`、`objection_filed`/
  `objection_answered`、`bid_result_win`/`bid_result_rank`/`bid_result_invalid`、
  `award_letter_delivered`/`award_letter_signed`。
- 既有 `bid`（参与项目=列入投标名单锚点）条目保留不动。
- `apps/web/src/lib/api/supplier.ts` 的 `TimelineEvent` 类型同步加 `actor?`。
- 月份分组渲染不变；事件量大时仍按月分组滚动（不加过滤器，YAGNI）。

## 7. 方案取舍

- **auditLog 为主源**（采用）vs 改读 SupplierApprovalRecord/ChangeRecord 为主源（否决）：
  审计表历史全覆盖、单源无去重负担；后者造成双源去重（评价表同款问题再现），且 info tab
  「审核与变更记录」已承载快照详情展开。
- **白名单保留**（采用）vs 全量透出审计 action（否决）：水叮当访问留痕等非生命周期
  action 不能进时间轴。
- **行为域读各业务表一手数据**（采用）vs 全部埋审计（否决）：邀请/投标/回执各表自带
  精确时间戳与冗余名，补埋审计属重复留痕且存量无数据。

## 8. 测试

后端 spec（沿 `supplier.timeline-dedup.spec.ts` 的 mock 模式，另立
`supplier.timeline-actor.spec.ts`）：

1. 审批事件带 actor（audit user displayName+role → `actor.name/role`）；
2. `SUPPLIER_WITHDRAWN` 不再被跳过；
3. 变更/转正提交事件生成（label 区分、原因括号）；
4. link 审计 → 归属公司事件（公司名 join + actor）；
5. 评价事件 actor 迁移：detail 不再含「评价人：」，actor.name=evaluator displayName；
6. 未知中文 action（水叮当留痕形态）仍被过滤；
7. 邀请回执轨迹（NOTIFIED/RESPONDED/STAFF_MARKED 带 actor/AUTO_DECLINED）事件化；
8. 投标域事件：意向/投递（报价 detail）/报价轮（轮次+金额）/评标结果三态
   （中标·名次·废标）/通知书送达与签收/澄清两态/异议两态/未投递事故；
9. 既有 ±5s 去重用例同步适配（detail 断言改 actor 断言）。

前端：tsc + 视觉核验（web 门户无组件测试惯例）。
