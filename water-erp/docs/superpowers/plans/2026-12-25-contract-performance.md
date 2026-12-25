# 合同履约管理实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 合同校验 AI 顺带拆分履约条款为节点提案，经办核对生成台账节点，到期只提醒项目创建人，全部完成后放行合同步骤完成。

**Architecture:** 复用 `ContractFulfillment` 台账与既有完成端点；校验流程内新增一次对全文的拆分调用（提案存入校验结论 SystemConfig，不落库）；新增 batch 生成端点、updateStage 完成闸、每日提醒调度与通知类型；:3005 合同步骤面板加「合同履约」按钮与弹窗。

**Tech Stack:** NestJS 11 + Prisma（零迁移，String 列加枚举值）、LlmService.chatJson、@nestjs/schedule、Next.js 16 + workbench Modal。

**Spec:** `docs/superpowers/specs/2026-12-25-contract-performance-design.md`（六项裁定见 §用户裁定）。

## Global Constraints

- 界面/通知/异常文案不出现英文与研发黑话（只放行格式名与产品名）；通知类型必须在 `packages/shared/src/notification-registry.ts` 登记。
- 后端异常走 `{ statusCode, code, error }` 归一；模型不可用 503、读不出文本 500（对齐 contract-verify 既有口径）。
- 通知只发项目创建人：`resolveProjectCreatorId`（`apps/api/src/bid/bid-project-notify.util.ts`），解析失败跳过不占坑。
- 每任务收尾：`cd apps/api && npx tsc --noEmit`（或对应门户）；提交带路径 `git commit -- <files>`，风格 `feat(contract-performance): …`。
- 测试命令：`cd apps/api && npx jest <pattern>`；web 用例 `cd apps/web && node --import tsx --test <file>`。
- 设计偏差说明：spec 写「一次调用」，实施为校验流程内**第二次**拆分调用——校验判定只送首尾 7k+5k 字，履约条款在正文中部会漏；拆分调用独立送全文（30k 字截断）。

---

### Task 1: 校验结论扩展 + 履约拆分（AI 提案，失败降级不拖垮校验）

**Files:**
- Modify: `apps/api/src/project-management/contract-verify.util.ts`
- Modify: `apps/api/src/project-management/project-management.service.ts`（verifyContract 内、judgeContractWithLlm 旁新增 private 方法）
- Test: `apps/api/src/project-management/contract-performance-split.spec.ts`（新建）

**Interfaces（Produces，后续任务依赖）:**
```ts
// contract-verify.util.ts 导出
export interface ContractPerformanceProposal {
  type: 'delivery' | 'payment' | 'acceptance' | 'milestone';
  title: string;            // 以合同原文为基底，≤120 字
  dueDate: string | null;   // 'YYYY-MM-DD' 绝对日期；无法换算为 null
  anchorKnown: boolean;     // 相对期限锚不明（如「验收合格后12个月」）→ false，人工补
  evidence: string;         // 原文依据片段（≤80 字）
}
// ContractVerifyRecord 增两键：
performanceNodes: ContractPerformanceProposal[];  // 拆分失败/无履约 = []
performanceSplit: 'ok' | 'none' | 'failed';
```

- [ ] **Step 1: 写失败测试**（`contract-performance-split.spec.ts`）——纯函数测试：`coercePerformanceNodes(raw, signDate)` 的换算/降级。用例：
  1. 模型回 `[{type:'delivery',title:'合同签订后30日内交付全部货物',dueInDays:30,evidence:'…'}]` + signDate `'2026-12-01'` → `[{type:'delivery',title:…,dueDate:'2026-12-31',anchorKnown:true,evidence:…}]`；
  2. 锚不明条目 `{title:'验收合格后12个月内免费维保',dueInDays:null,anchor:'验收合格'}` → `dueDate:null, anchorKnown:false`；
  3. 非数组/空数组 → `{ nodes: [], split: 'none' }`；数组但全条目解析失败 → `split:'failed'`；
  4. type 归类：`'交付'|'delivery'`→delivery，`'付款'|'payment'`→payment，`'验收'|'acceptance'`→acceptance，其余→milestone；
  5. signDate 为 null 且条目有 dueInDays → `dueDate:null, anchorKnown:false`（无锚不编造）。
- [ ] **Step 2: 跑测试确认红**：`npx jest contract-performance-split`（函数不存在）。
- [ ] **Step 3: 实现**：
  - `contract-verify.util.ts`：加上述类型；`export function coercePerformanceNodes(raw: unknown, signDate: string | null): { nodes: ContractPerformanceProposal[]; split: 'ok'|'none'|'failed' }`——模型输出条目形如 `{type, title, dueInDays?: number|null, dueDate?: 'YYYY-MM-DD'|null, anchorKnown?: boolean, evidence?}`；日期换算用 `new Date(signDate)` 加天数（本地时区，格式 YYYY-MM-DD）；title 去空白截 120 字；evidence 截 80 字。
  - `ContractVerifyRecord` 接口补 `performanceNodes: ContractPerformanceProposal[]; performanceSplit: 'ok'|'none'|'failed';`（读取旧记录无此二键时 `readContractVerifyRecord` 兜底 `[] / 'none'`）。
  - `project-management.service.ts` 新增 `private async splitPerformanceWithLlm(text: string, signDate: string | null, fileName: string): Promise<{ nodes: ContractPerformanceProposal[]; split: 'ok'|'none'|'failed' }>`：全文 `text.slice(0, 30_000)` 送 `this.llm.chatJson`（system 同校验；userPrompt 要求「从合同文本中逐条拆分履约义务节点（交付时间/付款节点/验收/培训/质保/保险等），每条给 type/title/dueInDays 或 dueDate/anchorKnown/evidence；只依据原文，禁概括改写；无履约内容回空数组」；输出 json `{"nodes":[…]}`）；**任何异常 catch 返回 `{nodes:[],split:'failed'}` 并 logger.warn**（不抛——不拖垮校验）；`coerceContractVerifyLlmResult` 解析出的 `contractSignDate` 作锚。
  - `verifyContract` 组装 record 前调用：`const perf = await this.splitPerformanceWithLlm(text, result.contractSignDate ?? null, attachment.fileName);` record 加 `performanceNodes: perf.nodes, performanceSplit: perf.split`。manual-pass 路径（confirmContractVerifyManual 等写 record 处）补 `performanceNodes: [], performanceSplit: 'none'`。
- [ ] **Step 4: 跑测试确认绿** + `npx tsc --noEmit`。
- [ ] **Step 5: 提交** `git commit -m "feat(contract-performance): 校验 AI 顺带拆分履约节点提案（失败降级不拖垮校验）" -- <files>`。

---

### Task 2: milestone 类型 + batch 生成端点 + 来源留痕 + 完成消解

**Files:**
- Modify: `apps/api/src/contract/contract.service.ts`（FULFILLMENT_TYPES、新增 batchFulfillments、updateFulfillment 消解钩子）
- Modify: `apps/api/src/contract/contract.controller.ts`（路由）
- Test: `apps/api/src/contract/contract-performance.service.spec.ts`（新建）

**Interfaces:**
- Consumes: Task 1 的 `ContractPerformanceProposal`。
- Produces: `POST /api/contract/:id/fulfillments/batch`，body `{ items: Array<{type;title;dueDate?:string|null;note?:string}>, source?: { promptVersion?: string; masterAttachmentId?: string } }` → `{ created: number }`。

- [ ] **Step 1: 写失败测试**：`contract-performance.service.spec.ts`——直接构造 service（`Object.create(ContractService.prototype)`，挂 prisma/systemConfig/notificationService mock，参照 `apps/api/src/announcement/bid-document.service.spec.ts` 的 mk 模式）：
  1. `batchFulfillments`：合同已有 fulfillments（`prisma.contractFulfillment.count` 回 1）→ 409 `PERFORMANCE_ALREADY_GENERATED`；
  2. 无既有节点 → 事务内 `createMany` 收到全部条目、SystemConfig upsert 键 `contract_perf_source:<id>`、合同置 performing；
  3. items 空 → 400 `BAD_PARAMS`；
  4. `updateFulfillment` 置 done → `notificationService.resolveActionable` 以 `('CONTRACT_PERFORMANCE_DUE', '/projects?projectId=<pmiId>')` 被调（合同 mock 带 `projectManagementItemId`）。
- [ ] **Step 2: 红**：`npx jest contract-performance.service`。
- [ ] **Step 3: 实现**：
  - `FULFILLMENT_TYPES` 加 `'milestone'`（校验错误文案同步「delivery|payment|acceptance|milestone」）。
  - `async batchFulfillments(id, dto, actor)`：`this.get(id, this.companyWhere(actor))`；`assertContractCanPerform`；count 既有 >0 → ConflictException 409 `{error:'该合同已生成履约节点，追加请用单条新增', code:'PERFORMANCE_ALREADY_GENERATED'}`；事务：`updateMany` 置 performing（乐观锁同 addFulfillment 684-701 写法）+ `contractFulfillment.createMany({ data: items.map(f => ({ contractId: id, type: f.type, title: f.title.trim(), dueDate: f.dueDate ? new Date(f.dueDate) : null })) })` + 事务外 `systemConfig.upsert({ where:{key:`contract_perf_source:${id}`}, … value: JSON.stringify({ at: new Date().toISOString(), ...dto.source }) })`。
  - `updateFulfillment` 现有置 done 分支（`status:'done', doneDate`）后追加（best-effort `.catch(()=>{})`）：合同有 `projectManagementItemId` → `this.notification.resolveActionable('CONTRACT_PERFORMANCE_DUE', '/projects?projectId=' + contract.projectManagementItemId)`（service 里若未注入 NotificationService 则补 `@Optional() private readonly notification?: NotificationService`，参照 bid.service 模式）。
  - controller：`@Post(':id/fulfillments/batch')` + `@ApiOperation({ summary: '批量生成履约节点（合同履约核对后落库；仅当尚无节点）' })`，转发 service，actor 解析同 addFulfillment。
- [ ] **Step 4: 绿 + tsc**。
- [ ] **Step 5: 提交**。

---

### Task 3: 合同步骤完成闸（有节点才卡 + exception 不计 + 豁免）

**Files:**
- Modify: `apps/api/src/project-management/project-management.service.ts`（updateStage CONTRACT 块 ~4267 后）
- Test: `apps/api/src/project-management/contract-performance-gate.spec.ts`（新建）

**Interfaces:**
- Produces: 409 `CONTRACT_PERFORMANCE_PENDING`，error 文案：`合同履约尚未完成：还有 N 个节点未确认（最近到期 YYYY-MM-DD）。请到「合同履约」逐条确认已完成；节点拆分有误可在该弹窗删除后完成，或勾选豁免并填写理由。`

- [ ] **Step 1: 写失败测试**：直接调私有闸 `assertContractPerformanceDone(pmiId, waived)`（`(service as any)` 触发，prisma mock）：
  1. 无合同/合同无 fulfillments → 放行；
  2. pending 2 条（最早 dueDate 2026-12-30）→ 抛 ConflictException，`getResponse().code === 'CONTRACT_PERFORMANCE_PENDING'` 且文案含「2 个节点」；
  3. 全 done/exception → 放行；
  4. `waived=true` → 放行（豁免日志 warn 含「履约豁免」）。
- [ ] **Step 2: 红**。
- [ ] **Step 3: 实现**：`private async assertContractPerformanceDone(projectId: string, waived: boolean)`——`prisma.contract.findMany({ where: { projectManagementItemId: projectId, status: { not: 'terminated' } }, select: { id: true } })` → 无则 return；`prisma.contractFulfillment.findMany({ where: { contractId: { in: ids }, status: 'pending' }, select: { dueDate: true } })` → 空则 return；waived → `this.logger.warn('[contract-performance] 项目 ' + projectId + ' 履约完成闸豁免：剩余 ' + rows.length + ' 条未确认')` return；否则按文案抛（最近到期取 dueDate 非空最小值格式化 YYYY-MM-DD，全空则略去括号）。updateStage 的 CONTRACT 块改为 `await this.assertContractVerified(projectId, targetRound); await this.assertContractPerformanceDone(projectId, dto.waiveArchiveGate === true);`（豁免复用 waiveArchiveGate+note 通道，与归档豁免同款——spec §完成闸）。
- [ ] **Step 4: 绿 + tsc**。
- [ ] **Step 5: 提交**。

---

### Task 4: 通知类型登记 + 每日提醒调度 + 覆盖声明

**Files:**
- Modify: `packages/shared/src/notification-registry.ts`
- Modify: `apps/api/src/scheduler/scheduler.service.ts`（新增 `remindContractPerformance`）
- Modify: `apps/api/src/notification/notification-resolution-coverage.spec.ts`（PERSONAL_EXIT 声明）
- Test: `apps/api/src/scheduler/contract-performance-remind.spec.ts`（新建）

**Interfaces:**
- Produces: 通知类型 `CONTRACT_PERFORMANCE_DUE`（label「合同履约到期提醒」，actionable，受众 PROJECT_CREATOR，in_app，link `/projects`）；scheduler cron `'35 8 * * *'`。

- [ ] **Step 1: 写失败测试**（参照本仓 `scheduler.service.spec.ts` makeScheduler 模式）：
  1. pending+dueDate=明天 → sendToUser(creator) 一条 `CONTRACT_PERFORMANCE_DUE`，marker upsert 键 `contract_perf_remind:<fid>:pre`；
  2. 同档 marker 已存在 → 跳过；
  3. 今天到期 → 档 `due`；逾期 8 天 → `overdue:2`（第 2 个 7 天）；逾期 3 天 → `overdue:1`；
  4. 合同 status `drafting` 或 PMI 非 ACTIVE（join 查询 mock）→ 不扫；
  5. 创建人解析失败（projectManagementItem.findUnique 回 null）→ 不发送不写 marker。
- [ ] **Step 2: 红**。
- [ ] **Step 3: 实现**：
  - registry 条目（置于 BOND_REFUND_DUE 条目之后，注明 2026-12-25）：`{ code:'CONTRACT_PERFORMANCE_DUE', label:'合同履约到期提醒', domain:'contract', icon:'CalendarClock', tone:'orange', actionable:true, audiences:[{kind:'PROJECT_CREATOR'}], channels:IN_APP, link:()=>'/projects' }`。
  - scheduler `@Cron('35 8 * * *') async remindContractPerformance()`：`prisma.contractFulfillment.findMany({ where: { status: 'pending', dueDate: { not: null } }, select: { id, dueDate, title, type, contract: { select: { id, projectManagementItemId, status, projectCode, supplierName } } }, take: 500 })`；逐条过滤 `['signed','performing','accepted'].includes(contract.status) && projectManagementItemId`；查 PMI `status:'ACTIVE'`；分档（本地时区日差：diff=days(dueDate−today)，diff===1→pre、0→due、<0→`overdue:${Math.floor(-diff/7)+1}` 且 `-diff%7===0?`——逾期只在每满 7 天那天发：`-diff>0 && -diff%7===0`）；marker `systemConfig.findUnique` 命中跳过；`resolveProjectCreatorId(this.prisma, contract.projectManagementItemId)`；`notification.sendToUser(creatorId, ['in_app'], { type:'CONTRACT_PERFORMANCE_DUE', title:\`合同履约提醒：${节点title.slice(0,30)}\`, content:\`项目 ${contract.projectCode} 的履约节点「${title}」${档位文案}，请到项目管理-合同步骤「合同履约」确认完成。\`, link:\`/projects?projectId=${contract.projectManagementItemId}\` })` 成功后 upsert marker。档位文案：pre=「明天到期」、due=「今天到期」、overdue=「已逾期 N 天」。
  - coverage spec：PERSONAL_EXIT 数组加 `'CONTRACT_PERFORMANCE_DUE', // 创建人在合同履约逐条确认（Task 2 消解钩子 + 本人 resolveOwn）`。
- [ ] **Step 4: 绿（含 coverage spec）+ shared tsc + api tsc**。
- [ ] **Step 5: 提交**（registry + scheduler + 两 spec）。

---

### Task 5: :3005 面板——履约按钮/弹窗/完成禁用

**Files:**
- Create: `apps/web/src/components/projects/contract-performance-modal.tsx`
- Modify: `apps/web/src/components/projects/project-detail-panel.tsx`（按钮 + 弹窗挂载 + canCompleteStage）
- Modify: `apps/web/src/lib/api/contract.ts`（batch 端点 + 类型；若无此文件则创建，含 by-project 既有调用形状对齐）
- Test: `apps/web/src/lib/__tests__/contract-performance-wiring.test.ts`（新建，读源码守卫）

**Interfaces:**
- Consumes: `GET /api/contract/by-project?pmiId=`（既有，回合同+fulfillments）；`POST /api/contract/:id/fulfillments/batch`（Task 2）；校验记录 `GET /project-management/:id/contract-verify`（既有，现含 performanceNodes）。
- Produces: 弹窗组件 `ContractPerformanceModal({ open, onClose, project, contractId, verifyRecord, onChanged })`。

- [ ] **Step 1: 写失败测试**（读源码，`stripComments` helper 同仓模式）：
  1. 面板源码含 `performanceNodes?.length > 0` 的按钮出现条件，且无提案时不渲染「合同履约」按钮；
  2. 完成按钮 disabled 条件包含 `performancePending`（与 contractVerifyRequired 并列）；
  3. 弹窗源码：已生成（fulfillments>0）时无「确认生成/batch」入口（仅列表+单条操作），未生成时核对表可编辑且提交走 batch 端点；
  4. 通知/按钮文案无英文（词表同 copy-lint 口径抽查本组件）。
- [ ] **Step 2: 红**。
- [ ] **Step 3: 实现**：
  - `lib/api/contract.ts`：`export async function batchFulfillments(contractId: string, items: Array<{type:string;title:string;dueDate?:string|null;note?:string}>, source?: {…})`（client.put/post 走 `@/lib/api` 基座，写请求禁 raw——memory `client-raw-write-trap` 同源约束）；类型 `ContractPerformanceProposal` 镜像后端。
  - 弹窗：workbench `Modal`（open/onClose/size="lg"，icon CalendarClock）两态——**核对态**（fulfillments 空）：`performanceNodes` 渲染可编辑行（类型下拉四值、内容 input、到期日 date input、anchorKnown=false 行黄条「该节点的期限依赖前一节点完成，请人工推算填写」、删行、加行）底栏「返回」「确认生成（N 条）」→ batch → onChanged 刷新；**台账态**：节点列表（徽章 待履约/已完成/逾期/异常 + 标题 + 到期日 + 类型标签，逾期=dueDate<今天且 pending）+ 进度 `n/m` + 行操作「已完成」（可选备注 input，调既有 update 端点）「重新打开」「编辑」「删除」（均既有 `POST /contract/:id/fulfillments/:fid`），手动「新增节点」行。
  - 面板：CONTRACT 阶段流程卡区（合同校验卡旁，~3465 附近）加 `<button>合同履约</button>`，`disabled={!verifyRecord || verifyRecord.performanceNodes?.length === 0}`（title 提示「合同校验未拆出履约节点」——按裁定 3 无提案不出按钮：条件渲染而非 disabled，按钮行 `{verifyRecord?.performanceNodes?.length ? <button/> : null}`）；挂弹窗；面板加载既有 by-project 合同数据，`performancePending = fulfillments.some(f => f.status === 'pending')`，并入完成按钮 disabled 与 title（剩余条数文案与后端闸一致）。
- [ ] **Step 4: 绿 + `cd apps/web && npx tsc --noEmit` + eslint 两文件**。
- [ ] **Step 5: 提交**。

---

### Task 6: 收尾——CLAUDE.md 注记 + 全量验证

**Files:**
- Modify: `CLAUDE.md`（「合同履约管理」小节，置于合同校验段之后）
- 无代码。

- [ ] **Step 1: CLAUDE.md 注记**：六项裁定摘要 + 关键口径（拆分在校验流程内第二次调用全文 30k、失败不拖垮校验、无提案无按钮无闸、batch 仅无节点可用、重新校验覆盖提案不动已生成节点、通知只发创建人 08:35 marker 去重、闸复用 waiveArchiveGate 豁免、milestone 类型值）。
- [ ] **Step 2: 全量验证**：`cd apps/api && npx jest src/project-management/contract-performance src/contract/contract-performance src/scheduler/contract-performance` + `pnpm --filter api test` + `cd ../web && node --import tsx --test src/lib/__tests__/contract-performance-wiring.test.ts` + 两端 tsc。
- [ ] **Step 3: 提交**。

---

## Self-Review 记录

- 覆盖：spec 六裁定→Task1(裁定1/2)、Task2(2)、Task3(3/4)、Task4(5/6)、Task5(按钮条件/禁用)✓；YAGNI 未建手动无提案入口（spec 明示）✓。
- 类型一致：`ContractPerformanceProposal` 四处（util/service/spec/web 镜像）签名一致；通知 link `/projects?projectId=<pmiId>` 在 Task2 消解与 Task4 发送一致 ✓。
- 已知取舍：spec「一次调用」→ 实施为流程内第二次调用（首尾截断会漏正文履约条款，Global Constraints 已注明）。
