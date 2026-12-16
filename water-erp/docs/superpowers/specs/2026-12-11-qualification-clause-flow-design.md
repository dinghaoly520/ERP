# 采购公告资格条件条款流设计（:3005 发布前提取确认 → :3004 拟参与逐条确认）

- 日期：2026-12-11
- 状态：已裁定（用户八项裁定见 §2），待实施
- 实施方式：子代理执行（用户指示 2026-12-11）

## 1. 需求

**A 端（:3005 项目管理 → 04 公告发布向导 → Step3「预览确认」右栏）**

1. 新增「资格条件条款」面板：AI 读取 03 步「采购文件」阶段标记的**正式盖章版**（`officialTenderAttachmentId` 指针，即「用户确认的采购文件版本」——2026-09-26 裁定指针即真相，向导内不可另选），定位资格条件部分，**完全遵从原文**：只允许断句拆分，禁止概括、改写、补造、合并。
2. AI 将该部分拆成逐条条款；发布人可逐条编辑、删除、新增。
3. 面板提供确认勾选；**勾选确认后「确认发布/确认定时发布」按钮才可用**（仅当存在条款草稿时此闸生效）。确认稿随发布落库，供 :3004 消费。

**B 端（:3004 项目机会 →「拟参与」）**

4. 点「拟参与」→ 先经过现有「确认参与意向」提示窗（黑名单/营业范围/24h 三段警示**原样保留**）→「确认参与」后进入**第二窗「资格条件确认」**：AI 对照条款与供应商资料检验，判「不符合」的条款标红。
5. 供应商须**逐条勾选**（自我声明满足），全部勾选后「确认参与」可用，完成拟参与。
6. 窗内提示：请根据真实情况勾选；不满足可到「资料信息」（/profile）补充材料，否则可能存在资格审查不通过的情况。

## 2. 用户裁定（2026-12-11）

| # | 裁定 |
|---|------|
| 1 | 三种异常情形（03 未标记正式盖章版／AI 未识别到资格条件节／AI 提取失败超时）**都不拦发布**；确认勾选只在「已提取出条款」时出现；无条款的公告在 :3004 拟参与维持现状弹窗 |
| 2 | **仅 PMI 向导首发采购公告**适用；流标再采新一轮首发自然适用；变更/补遗公告不重新提取（:3004 恒用首发条款）；存量已发布公告不回填；信息发布中心直发不适用 |
| 3 | :3004 标红条款**仅警示**，供应商仍可勾选并继续完成拟参与（风险自担，提示补材料） |
| 4 | :3004 AI 检验失败/超时**降级放行**：条款照常展示、无红标，仍须逐条勾选；提供「重新检验」 |
| 5 | **后端硬闸 + 逐条落库**：confirm-intent 校验「有条款集时请求必须携带全量逐条确认记录」，落库留痕供资格审查/审计追溯 |
| 6 | :3005 Step3 **进入即自动触发**提取（面板内 loading+失败重试） |
| 7 | AI 三态呈现：**仅「不符合」标红**；「待核实」中性提示（引导补材料/自行核对）；「符合」不标色；三者勾选义务相同 |
| 8 | 勾选确认记录与 AI 检验结果**初版仅落库**；:3007/:3005 评标端展示另票 |

## 3. 总体流程

```
:3005 PMI 04 向导                                    :3004 拟参与
─────────────────────                               ─────────────────────
进入 Step3 → 面板自动触发提取                         点「拟参与」→ 现有提示窗（不动）
  ↓ @PmiPending 202/轮询                              ↓ 「确认参与」
  ↓ TenderTextService 取正式盖章版正文                 有条款集 → 第二窗「资格条件确认」：
  ↓ LLM 定位资格条件节 + 逐条抄录                        · GET 条款集（公告上的确认稿）
  ↓ 原文核对后处理（未核对标黄）                          · POST AI 检验（同步，几秒，@Throttle）
→ 逐条展示（可编辑/删/增）                               · 不符合=红+一句理由；待核实=中性提示
→ 勾「已核对确认」→ 发布按钮亮                           · 顶部提示句 +「查看资料」链接(/profile)
→ POST /api/announcements 带 qualificationClauses      · AI 失败→降级（无红标）+「重新检验」
→ 服务端落条款表（发布后不可变）                          · 全部勾选 →「确认参与」可点
                                                       ↓ confirm-intent 带 clauseAcks
                                                       → 后端硬校验全覆盖 + 逐条落留痕 → 完成
```

## 4. 数据模型与迁移

新增两张表（一次迁移）：

```prisma
model AnnouncementQualificationClause {
  id             String    @id @default(cuid())
  announcementId String    @unique        // 仅首发采购公告（BID_NOTICE）会有
  announcement   Announcement @relation(...)
  clauses        Json                     // [{id:"q1", content, origin:"ai"|"manual",
                                           //   isEdited, aiOriginalContent?,
                                           //   sourceExcerpt?, sourcePage?}]（按序）
  provenance     Json?                    // {model, promptVersion, extractedAt,
                                           //   verified:[{id,ok}]}（AI 侧留痕）
  confirmedById  String?                  // 发布人（确认稿提交人）
  confirmedAt    DateTime?
  createdAt      DateTime  @default(now())
}

model SupplierIntentClauseAck {
  id             String    @id @default(cuid())
  supplierId     String    // 软关联 Supplier，不级联删
  announcementId String
  acks           Json                     // [{clauseId, content快照, aiStatus?(客户端上报),
                                           //   checkedAt}]
  confirmedAt    DateTime  @default(now())
  confirmedIp    String?
  @@index([supplierId, announcementId])
}
```

要点：

- **条款集发布落库后不可变**：管理端公告编辑（发布人编辑闸八端点）不改条款集；改条款=撤回重发新公告。clause id 由服务端按顺序分配 `q1..qn`。
- **留痕不挂 intentId 硬外键**：24h 取消意向会删 `SupplierBidIntent` 行，留痕必须保留；取消后重新确认=新落一行，历史可溯。意向已存在时的重复确认若带 clauseAcks 也落新行。
- 供应商端「谁是条款集」解析口径：**复用 :3004 详情页当前有效公告的解析口径**（`project.announcement` 同源），读其条款集；无→空。变更公告不带条款集。

## 5. A 端设计（:3005）

### 5.1 提取端点（不落库，草稿态）

`POST /api/project-management/:projectId/qualification-clauses/extract`

- `@PmiPending('资格条件提取')`（项目管理慢接口契约，2026-11-25；前端 `pm-pending.ts` 封装自动长轮询，调用方无感）；另加 `@Throttle` 3/min。
- 权限：与 `/analyze` 同款——创建人 + 本公司 leader + admin（只读分析 POST 白名单先例）。
- 请求体 `{ sourceAttachmentId?: string }`：缺省取当前轮 03 阶段 `officialTenderAttachmentId`；显式传入时经 `TenderTextService.resolveTenderAttachment`（`apps/api/src/local-ai/tender-text.service.ts:35-99`）校验归属，越权拒绝。
- 正文：`TenderTextService.getTenderText`（`extractedText` DB 懒缓存，二次进入秒回）。
- 服务：新建 `project-management/qualification-clause-extract.service.ts`（ProjectManagementModule 已依赖 local-ai 同族服务）。

响应（PmiPending 包装后）：

```
{ status:'ok', sourceAttachmentId, sourceFileName,
  clauses:[{content, sourceExcerpt?, sourcePage?, verified:boolean}],
  provenance:{model, promptVersion, extractedAt} }
| { status:'no_source' }      // 03 未标记正式盖章版
| { status:'not_found' }      // 仅 AI 显式返回 {"none":true}（确无资格条件节；禁止空数组或空文本伪装）
```

失败（有附件但未取到正文、模型返回空 items／无效结构、LLM/解析异常）均走 PmiPending 任务失败路径，前端显示原因+「重新提取」。

### 5.2 提示词与原文核对

- 提示词新建 `project-management/prompts/qualification-clauses.prompt.ts`，借 `ai-bid-analysis/prompts/tender-requirements.prompt.ts` 的逐字抄录约束风格：定位「投标人资格要求/资格条件」章节 → 每条**独立**资格要求逐字抄录（只允许断句拆分，禁止概括/改写/补造/合并），输出 `{content, sourceExcerpt, sourcePage}`；正文确无资格条件节时输出显式标记而非空数组。版本号 = kind-sha256 前 8 位（先例）。
- token 闸：单发前 `assertInputWithinBudget`（`ai-bid-analysis/utils/token-budget.ts`）；超窗按页分块（借 `tender-chunks.ts` 几何：80 页/48000 字/重叠 3 页）只提资格类再按归一化内容去重合并。
- 输出过 `retryChatJson`（`local-ai/llm-output-validator.ts:281`）schema 校验；条数上限 100、单条 ≤2000 字。
- **原文核对后处理**：每条 content 归一化（全半角/空白/换行差异容忍）后须能在正文找到（子串匹配）；找不到的条目保留但 `verified:false`，UI 标黄「未在原文核对到此条，请人工核对」——不静默丢弃、不拦发布（裁定 1）。
- LLM 全走 `LlmService.chatJson`（temp 0、deterministicSeed）。

### 5.3 Step3 面板 UI

位置：`apps/web/src/components/projects/announcement-publish-wizard.tsx` Step3 右栏，「发布配置摘要」与「引用采购文件预览」之间。

- 未引用正式盖章版（向导已知的 `officialTender` 为空）→ 面板显示说明条（照常发布，无勾选闸）。
- 进入 Step3 自动触发提取（裁定 6）；**草稿保留在向导 state**，Step 间来回导航不清空；仅以下情形清空重提：向导重开、点「重新提取」（点击时确认提示会覆盖已编辑内容）、`sourceAttachmentId` 与当前 03 指针不一致（03 被他人重新标记，面板提示「采购文件已变化，请重新提取」）。
- 提取中：进度提示（PmiPending 轮询，上限 20 分钟；2026-12-14 裁定：有正式盖章版且首次提取在途时禁用「确认发布」，超限转失败态后自然放行）；`not_found`：显示「未识别到资格条件」，无勾选闸；失败：原因+「重新提取」。
- 条款区：逐条卡片（序号+正文多行可编辑+删除；底部「新增条款」origin=manual）；`verified:false` 条带黄色警示。
- 底部勾选框：「已逐条核对资格条件条款，确认与采购文件一致」——**未勾选时「确认发布/确认定时发布」按钮 disabled**（仅当存在条款草稿时生效；现状 `busy` 禁用叠加）。
- 样式走 cgzxui；无新弹窗（面板内联）。

### 5.4 发布落库

- `POST /api/announcements`（`apps/web/src/lib/api/announcement.ts:208-218` 封装）载荷新增：
  - `qualificationClauses?: { content, origin:'ai'|'manual', isEdited?, aiOriginalContent?, sourceExcerpt?, sourcePage? }[]`
  - `qualificationClauseProvenance?: Json`（模型/提示词版本/提取时间/逐条核对结果，来自提取响应）
- 服务端（`announcement.service.ts` create）：**仅 type=BID_NOTICE 接受**，其他类型带此载荷 → 400 `QUALIFICATION_CLAUSES_NOT_APPLICABLE`；校验 ≤100 条、逐条 trim 非空 ≤2000 字；按序分配 id `q1..qn`；落 `AnnouncementQualificationClause`（confirmedById=登录人，confirmedAt=now）。定时发布草稿建行时同样落（供应商端只见已发布公告，草稿不可见）。
- 服务端**不对「是否确认勾选」硬闸**（裁定 1——发布闸是向导前端语义；三个异常情形不拦）。

## 6. B 端设计（:3004）

### 6.1 端点（SupplierPortalModule，均 `@Roles('supplier')` + 既有项目可见性闸 `assertProjectVisibleToSupplier`）

1. `GET /supplier-portal/bid-projects/:id/qualification-clauses`
   → `{ announcementId, clauses:[{id, content, orderIndex}] }`；无条款集 → `{ clauses: [] }`（前端跳过第二窗，直接走现状 confirm-intent）。
2. `POST /supplier-portal/bid-projects/:id/qualification-clauses/check`（`@Throttle` 3/min，同步；正常与降级均照常成功响应，Nest POST 默认 201）
   → 正常 `{ degraded:false, results:[{clauseId, status:'符合'|'不符合'|'待核实', note, refs?}] }`（照常成功响应，Nest POST 默认 201）；
   → LLM 失败/超时 `{ degraded:true, reason }`（照常成功响应，Nest POST 默认 201，前端降级，裁定 4）。
3. `POST /supplier-portal/bid-projects/:id/confirm-intent` 载荷扩展 `clauseAcks?: [{clauseId, checked, aiStatus?}]`：
   - 该公告**有条款集时硬闸**（裁定 5）：clauseAcks 必填且逐条全覆盖（缺→400 `CLAUSE_ACK_REQUIRED`；部分/含未勾→400 `CLAUSE_ACK_INCOMPLETE`；clauseId 不属该集→400 `CLAUSE_ACK_MISMATCH`）；通过后才走既有意向闸（阶段/截标/黑名单/公开项目判定等**全部不动**），成功时落 `SupplierIntentClauseAck`（acks 含服务端条款内容快照+客户端上报 aiStatus+勾选时间，confirmedIp 取请求 IP）。
   - **无条款集 → 载荷可空，行为与现状完全一致**（存量公告/邀请制/信息发布中心直发公告不受影响）。

### 6.2 AI 检验（复用既有比对服务）

- 从 `apps/api/src/ai/supplier-qualification-match.service.ts` 抽共享核心（提示词构建+响应解析+取数形状）到 `apps/api/src/ai/qualification-match-core.ts`，AiModule 的既有端点与本端点共用，行为不变。
- 供应商本人视角数据面：工商基本信息（名称/经营范围/注册资本/企业类型/行业/地区）+ 资质清单（名称/类型/有效期/过期标记）+ 业绩（最近 8 条摘要）。**去掉 evaluations（内部评价不透给供应商本人）**——落读源码绊线用例钉住。
- 比对基准=公告条款集逐条（已是离散条款，不经 splitRequirements 拆分）。
- LLM 失败不回退关键词粗判（:3004 语义是「辅助提示」而非决策，降级即可；:3005 既有端点的回退逻辑不动）。

### 6.3 两窗 UI

- 现有 `BidIntentDialog`（`apps/supplier-portal-next/src/components/bid-intent-dialog.tsx`）「确认参与」不再直接调 confirm-intent：GET 条款集→无条款走现状直调；有条款→打开第二窗 `BidIntentClauseDialog`（新组件，弹窗规范 A 版五件套）。
- 第二窗：逐条 checkbox + AI 徽标（不符合=红「AI 检验：不符合」+一句 note；待核实=中性「资料不足以判定，请自行核对或到资料信息补充」；符合=不标色）；顶部提示句（按需求原文：请根据真实情况逐条勾选；若存在不满足的情况可到资料信息中补充材料，否则可能存在资格审查不通过的情况）+「查看资料」链接（/profile）；AI 检验中 loading、失败「重新检验」；红条款可勾选（裁定 3）；全部勾选后「确认参与」亮起 → confirm-intent（带 clauseAcks）→ 成功关闭两窗。
- 列表页（`bids/page.tsx`）与详情页（`bids/[id]/page.tsx`）两入口共用；`goToSubmit` 的「未确认意向先弹确认」链路同样经两窗。
- 24h 取消后重新确认：重新走两窗，留痕新增一行。

## 7. 边界与不变量

- 无条款集的拟参与（存量公告、邀请制回执、信息发布中心直发）行为与现状逐字节一致。
- 公开投影/两门户字段表白名单**零改动**（独立表+独立端点，不进公告 metadata）。
- AI 检验与专家评标互不干扰（不读专家评分/表决/评标结果；留痕仅落库，裁定 8）。
- LLM 全走 `LlmService`；token 预算闸、截断翻倍、并发信号量既有语义全继承。
- 操作日志：新端点低频，不进排除表；PmiPending 轮询沿用 pending-jobs 既有口径。
- 文案：全中文、无端口号/研发黑话/机制泄露（copy-lint 闸）；错误提示走 `userFacingMessage`。
- PII：送 LLM 的供应商数据面与既有 `supplier-qualification-match` 先例一致（去 evaluations 更收窄）；本流程不新增明文出口。

## 8. 测试策略

- **API 单测**：提示词契约（mock LlmService）与原文核对归一匹配（全半角/换行容忍）；extract 三态响应；分块回退触发；create 落库校验（类型/条数/长度/400 码）；confirm-intent 硬闸三码+无条款集放行；check 降级路径；**取数面不含 evaluations 的读源码绊线**（读 `qualification-match-core` 消费点）。
- **:3005 node:test**：面板五态（未引用/提取中/失败/not_found/已提取）与发布按钮启用逻辑（无草稿不闸、有草稿未勾 disabled、勾选后放行）；草稿在 Step 间保留、指针变化清空。
- **:3004 node:test**：两窗流转（无条款直发/有条款先提示窗后条款窗/红条款可勾选/全勾才亮/降级无红标+重新检验）；去注释用本门户 `src/lib/__tests__/helpers/strip-comments.ts`。
- **e2e**（`apps/api/test/`）：发布带条款 → 供应商 GET → check（CI 无 LLM→degraded）→ confirm-intent 带 clauseAcks 落留痕 → 库内断言；反向：缺勾选 400。

## 9. 部署注记

- 一次迁移（两张新表，纯新增、无数据回填）。
- **前后端同批部署**（新门户配旧接口：条款面板调不到端点、confirm-intent 不认 clauseAcks——但无条款集公告不受影响，风险窗口小；旧门户配新接口无影响）。
- 涉改文件横跨 api/web/supplier-portal-next 三端 + prisma schema（迁移随附）；`pnpm verify` 收尾。

## 10. 明确不做（另票）

- 变更/补遗公告的条款更新（:3004 恒用首发条款）。
- 评标端（:3007/:3005）展示勾选确认记录与 AI 检验结果。
- 信息发布中心直发公告的条款流程（无 03 采购文件，需另定条款来源）。
- 存量已发布公告回填条款。
- AI 检验结果缓存（按次实时；后续量大再议）。
