# 供应商投标意向确认与履约管理 设计文档

- 日期：2026-11-12
- 状态：已评审（用户逐项裁定，见「已定口径」）
- 涉及门户：供应商门户 :3004（项目机会）、采购管理工作台 :3005（公告投标情况 / 项目管理供应商参与 / 开标确认面板 / 供应商管理参与情况）、API :4001

## 1. 背景与定位

采购公告「报名方式」文案已向供应商承诺流程为「注册、查询项目、**确认投标意向**和文件投递」（`apps/web/src/components/announcement-dialog.tsx:285` 保底常量、`apps/web/src/lib/announcement-templates.ts:125` AI prompt），但后端零实现。本功能落地该承诺，并延伸为供应商履约管理闭环：

```
公开项目：确认参与意向（拟参与按钮）──┐
                                      ├─→ 投递标书 ─→ 开标后未投递计事故 ─→ 满 3 次自动拉黑+通知
邀请项目：回执确认参加（既有 RSVP）──┘（邀请项目不加按钮，回执即承诺）
```

意向确认是**公开项目投递标书的必经前置步骤**（后端硬闸），同时作为新维度并入 :3005 三处既有视图，并在供应商管理中心沉淀供应商参与情况全史。

## 2. 已定口径（用户裁定，勿翻案）

| # | 口径 | 裁定 |
|---|------|------|
| 1 | 数据模型 | 独立意向表 `SupplierBidIntent`（不污染 BidSupplier 名册语义——`submitBid` 会给公开投递人也建名册行，名册不能作邀请制判定） |
| 2 | 供应商端家数 | 不展示。供应商只见自己的确认状态；参与家数仅 :3005 可见 |
| 3 | 意向撤回 | ~~不允许（单向确认，与黑名单警示配套；误点联系采购中心人工处理）~~ **2026-12-09 用户裁定推翻**：确认后 24 小时内可自行取消，见 §15 |
| 4 | 投递前置 | 只有确认了意向才能投递标书（公开项目后端硬闸；邀请制项目豁免——回执即承诺） |
| 5 | 邀请制项目 | 不采用拟参与按钮（其「确认参加」= 既有邀请回执机制） |
| 6 | 拉黑计数 | 两轨合并：公开「确认意向未投递」+ 邀请「回执确认参加未投递」 |
| 7 | 拉黑阈值 | 累计满 3 次触发（第 3 次即拉黑） |
| 8 | 存量追溯 | 历史确认未投递只入表展示、不触发拉黑；仅部署后新发生的第 3 次拉黑 |

## 3. 适用范围判定（intentApplicable）

**项目级**判定，单一事实源在后端，随各读端返回，前端不自行推断：

- 适用（公开项目）：该项目关联 `BidDocument.accessScope === 'OPEN'`；
- 不适用（邀请制）：`accessScope ∈ {INVITED, DESIGNATED}`，或项目无 BidDocument（谈判项目恒无——采购文件走 Redis negotiation-config 交付）；直接采购无供应商面，天然不涉及。

实现约束：判定查询必须与 `listBidProjects` 的 BidDocument 富化（`supplier-portal.service.ts:1516/:1591/:1665-1690` scopeMap）**同源同口径**，防止同一项目两处判定漂移。

## 4. 数据模型（新增两表）

```prisma
model SupplierBidIntent {
  id          String   @id @default(cuid())
  projectId   String
  supplierId  String
  confirmedAt DateTime @default(now())
  createdAt   DateTime @default(now())
  project     BidProject @relation(fields: [projectId], references: [id], onDelete: Cascade)
  supplier    Supplier   @relation(fields: [supplierId], references: [id], onDelete: Cascade)
  @@unique([projectId, supplierId]) // 幂等锚点（并发双击兜底）
  @@index([projectId])
}

model SupplierBidNoShow {
  id         String   @id @default(cuid())
  projectId  String
  supplierId String
  track      String   // INTENT=公开意向 | RSVP=邀请回执
  detectedAt DateTime @default(now()) // 事故成立（项目开标后）被扫到的时刻
  legacy     Boolean  @default(false) // 存量回填标记：展示计入、不触发拉黑
  project    BidProject @relation(fields: [projectId], references: [id], onDelete: Cascade)
  supplier    Supplier   @relation(fields: [supplierId], references: [id], onDelete: Cascade)
  @@unique([projectId, supplierId]) // 每项目每家最多一条事故
  @@index([supplierId])
}
```

- 迁移：`prisma migrate dev --create-only` → `prisma db execute` → `prisma migrate resolve --applied`（本机 drift 铁律；CI 全新库重放自动覆盖）。
- 种子：`seed-data/SupplierBidIntent.json`（英雄项目已投递供应商补意向，三视图演示有数据）；给一家种子供应商 2 条 `legacy=true` 事故（参与情况全史演示、不触发拉黑）；`seed.ts` TRUNCATE 清单纳入两新表。

## 5. 后端 · 确认端点（公开项目）

`POST /supplier-portal/bid-projects/:id/confirm-intent`（类级 `@Roles('supplier')` 已覆盖；**幂等**——已有记录直接 200 返回，不报错）。取消端点 `POST …/cancel-intent` 见 §15（2026-12-09）。

闸门顺序（`supplier-portal.service.ts` 新增 `confirmBidIntent`）：

| 序 | 闸门 | 失败码 |
|---|------|--------|
| 0 | 项目 intentApplicable | 400 `INTENT_NOT_APPLICABLE`（邀请制走回执） |
| 1 | `assertProjectVisibleToSupplier`（归属∪受邀∪本人投递，复用既有读闸 :1972-1984） | 403 `COMPANY_SCOPE_FORBIDDEN` |
| 2 | 供应商非黑名单（同 submitBid :2276 口径） | 403 `SUPPLIER_BLACKLISTED` |
| 3 | 阶段 ∈ {DOWNLOAD, SUBMIT} | 409 `INTENT_STAGE_CLOSED` |
| 4 | 截标未过（deadline 空则只看阶段） | 409 `INTENT_DEADLINE_PASSED` |
| 5 | upsert 落库 | — |

临时供应商（isTemporary）不加过期闸：临时过期供应商确认意向后未转正 → 事故照计（对应真实信用代码实体，威慑成立）。

## 6. 后端 · 投递前置闸

`saveBidDraft` 与 `submitBid` 前置校验：**项目 intentApplicable 且该供应商无 SupplierBidIntent** → 400 `INTENT_REQUIRED`「请先确认参与意向，再投递标书」。

- 邀请制项目（定向/谈判）豁免——回执即承诺；
- 意向窗口（截标前+DOWNLOAD/SUBMIT）与投递窗口重合，能投递的时刻必能先补确认，**无死锁**；
- 谈判多轮报价 `submitQuote` 不加闸（开标后动作，必有初始投递在前）；
- 存量已投递记录不受影响（闸只挡写）；
- 撤回（withdrawn）后重投：意向记录仍在，闸自然放行。

## 7. 后端 · 读端合并

| 读端 | 改动 |
|------|------|
| `listBidProjects` | 每项增 `intentApplicable`、`myIntent: boolean`、`intentConfirmable: boolean`（按 §5 闸门同口径派生）；当页项目一次 `findMany` 转 map，防 N+1；**不返家数** |
| `getBidProject` | 增 `intentApplicable`、`myIntentConfirmedAt: string \| null`、`intentConfirmable` |
| `getParticipants`（`announcement.service.ts:1683`，公告「投标情况」） | 合并集 = 下载者(BidDocumentAccess) ∪ 名册(BidSupplier) ∪ 投递 ∪ **意向集**，每家带 `intentConfirmedAt`；意向-only 行 join Supplier 取名；轮界收口逻辑不动 |
| `getProjectParticipants`（:1847，项目「供应商参与」） | 同上合并——公开招标/询比/竞价/谈判项目的「供应商参与」自动含意向供应商（前端拉取范围本就覆盖公开招标，零改动） |
| `GET /bid/projects/:id/workspace`（开标确认面板） | 名册行附 `intentConfirmedAt`；意向-only 供应商（确认但不在名册/未下载）补行（业务标签「自主确认」，downloadStatus/submitStatus 填默认「待下载/待提交」）；头部统计加「已确认意向 N」 |
| **新** `GET /supplier/:id/participation`（供应商管理，§9） | 履约聚合 |

**顺手补缺**：`downloadNegotiationFile`（`supplier-portal.service.ts:1884-1947`）现零留痕——补写 `BidSupplier.downloadStatus='已下载'` + `lastDownloadAt=now`（该端点本就名册命中才放行，直接更新），谈判项目下载情况在投标情况/开标面板不再失真。

## 8. 履约机制 · 三次不投递自动拉黑

### 8.1 事故判定（供应商 s × 项目 p，唯一键去重）

成立条件（全部满足）：

1. p.stage ∈ {OPENING, EVALUATING, ARCHIVED}（开过标——以阶段集合为权威，不依赖具体流转路径；即便罕见跳步推进，cron 兜底扫描也会覆盖）；**ABORTED 流标不计数**（非供应商责任）；
2. s 在 p 无 `status='submitted'` 的 SupplierBidSubmission（**withdrawn 撤回视同未投递**；撤回后重投成功则最终 submitted、不计）；
3. 承诺信号成立，track 取值：
   - `INTENT`：存在 SupplierBidIntent（p 为公开项目）——优先；
   - `RSVP`：s 在 p 的全部 `InvitationRsvp`（projectId 非空）中，**按 `respondedAt` 最新一条** status=ACCEPTED（同项目多批次以最后回应为准；尊重代变更——被工作人员改为婉拒则不计；代回应 ACCEPTED 计入，代回应必有理由留痕）。

### 8.2 写入时机（双触发，均幂等）

- **每日 Scheduler 兜底扫描（真正的保证）**：凌晨低峰（参照 scanSupplierCertExpiry 03-08 点档），扫 stage∈{OPENING,EVALUATING,ARCHIVED} 且无事故行的 (p,s) 组合，补写事故行。**首次运行即完成存量回填，全部标 `legacy=true`**（此后新增 legacy=false）。
- **即时钩子（求时效）**：阶段推进到 OPENING+ 的已知写点（按时开标确认为主入口；启动评标/归档推进点）后置 fire-and-forget 扫该项目（失败仅记日志，不影响流转；漏挂由次日 cron 补扫）。实施时 grep bid 模块 stage 写点清单收口。

### 8.3 拉黑动作（仅在**新建**事故行时触发检查；幂等）

该供应商 `legacy=false` 事故数 ≥3 且 `Supplier.status ≠ BLACKLIST` → 事务内：

1. **复用既有拉黑不变式**（与人工 `blacklistSupplier`（`supplier.service.ts:3401`）同一内核：状态占用更新防并发 + `disableReason` 注明「累计 3 次确认参与采购项目但未投递投标/响应文件」+ 三个项目名与时间 + **账号联动停用 isActive=false**）。人工端点的角色守卫与状态闸不动；自动路径为无用户调用、幂等跳过（已在黑名单/PENDING/RETURNED 待审核态跳过并记日志，cron 不得抛死）；
2. `SupplierPenalty` 自动留痕（文号 `AUTO-YYYYMMDD-NNN` 随机防撞重试，机关=采购中心，decisionDate=now，penaltyContent=同理由）——cron 路径不经 HTTP 无 OperationLog，**留痕权威=处罚表+disableReason**；
3. 通知该供应商**全部关联账号**（现 Supplier.userId 1:1，按关联账号查询实现、兼容将来多账号）：`sendToUser(uid, ['in_app'], {...})`，**复用既有已注册类型 `SUPPLIER_BLACKLISTED`**（人工拉黑同款，零 registry 改动），内容注明「系统自动」与理由、项目清单；
4. **账号联动停用遵 2026-10-15 平台既有裁定**（黑名单必须立刻丧失登录能力——防被拉黑仍可登录投标）：供应商解黑走既有 `unblacklistSupplier`（联动恢复账号 isActive），届时可见上述通知；申诉渠道=线下联系采购中心（通知文案同人工款「如有异议请联系采购中心」）。

人工恢复通道已现成：`POST /supplier/:id/unblacklist`（:692），零新增。

## 9. :3005 供应商管理 · 参与情况

供应商管理中心详情新增**「参与情况」卡片**（新端点 `GET /supplier/:id/participation`，角色随 supplier 模块既有口径）：

- KPI：确认参与（意向）次数 / 回执确认次数 / **实际投递次数** / **确认未投递次数（红色突出，含历史）** / 履约进度「n/3——再次确认未投递将自动列入黑名单」（n=非 legacy 事故数，n≥1 才显示）；
- 明细表：逐条事故——项目名/编号、track 标签（公开意向/邀请回执）、项目当前阶段、承诺确认时间（意向 confirmedAt / 回执 respondedAt）、检出时间、legacy 标记「历史」；
- 拉黑状态条：BLACKLIST 时显示 disableReason + 处罚留痕（SupplierPenalty 列表），旁挂既有解黑操作入口。

## 10. :3004 前端

**确认弹窗**（`SpDialog`+icon 参数，弹窗规范 A 版；`apps/supplier-portal-next/src/components/ui.tsx:102`）：

- 标题「确认参与意向」+ 项目名；
- 正文红色警示（cgzxui 警示色 token，禁裸红），两句（2026-12-09 第二句为新增，用户给定原句）：
  **「若多次确认投标意向却未参与，则可能会被移入黑名单。」**
  **「请确认本单位的营业范围是否与该项目匹配，若涉嫌非正常参与或投递标书，将可能被移入黑名单。」**
- 灰字辅助（2026-12-09 改写，原「确认后不可撤回；…」）：**「确认后 24 小时内可取消参与意向，逾期不可取消；确认参与意向后方可投递标书。」**
- 按钮：取消 / 确认参与。

| 位置 | 交互 |
|------|------|
| 列表行（`/bids` `bids/page.tsx`） | `intentApplicable` 才显示「拟参与」按钮；已确认 → 窗口内「取消参与」（§15）/ 窗口外禁用「已确认参与」；不可确认（阶段过/已截标）→ 不显示 |
| 详情页操作条（`bid-act-card`，`bids/[id]/page.tsx`） | 完整文案「拟参与本次采购/招标」——按 procurementMethod 含「招标」自适应（遵 2026-11-03 采购口径裁定：招标不得泛指）；已确认 → 窗口内「取消参与」/ 窗口外禁用「已确认参与」 |
| 详情页「提交标书」按钮 | 未确认时点击 → 弹同一确认弹窗（附提示行「确认参与意向后方可投递标书」），确认成功直接跳 `/bids/[id]/submit` |
| 投递页（`/bids/[id]/submit`） | 前端按 `myIntentConfirmedAt` 判断入口；后端 `INTENT_REQUIRED` 兜底提示 |

按钮形态的判定只有一份（`apps/supplier-portal-next/src/lib/bid-intent-button.ts` `intentButtonState`，列表行与详情操作条共用）：拟参与 / 取消参与 / 已确认参与 / 不显示。

## 11. :3005 前端（四处）

1. **公告列表「投标情况」弹窗**（`notice/page.tsx:579-700`）：KPI 行增「已确认意向」；供应商表增「意向」列（已确认+时间 / 未确认）；
2. **公告详情投标情况卡**（`notice/[id]/page.tsx:428-460`）：逐家加意向标记与确认时间；
3. **项目管理「供应商参与」**（`project-detail-panel.tsx:876`）：后端合并后自动带出，前端零改动；
4. **开标确认面板「供应商投标状态」**（`bid-confirm-panel.tsx:649-720`）：表增「意向」列与确认时间；头部统计加「已确认意向」；意向-only 行标「自主确认」。

另 §9 供应商管理参与情况卡。所有新 UI 遵 cgzxui 体系（无裸色/无平阴影/1px 发丝线）。

## 12. 明确不做（YAGNI 留档）

- ~~意向撤回端点（口径 #3）~~ 2026-12-09 起有取消端点，见 §15；
- 供应商端参与家数展示（口径 #2）；
- 拉黑通知给 :3005 管理员（现仅通知该单位账号；将来可加）；
- DECLINED/未回执计数（仅 ACCEPTED 算承诺）；
- `submitQuote` 意向闸；
- 自动解黑（人工走既有 unblacklist）；
- 催促未投递扩展到意向-only 供应商（nudge 现挂名册；公开项目催促将来可扩）；
- :3004 公告中心详情页加入口（项目机会列表+详情已覆盖主路径）。

## 13. 测试与兼容

- **单测**（co-located，`supplier-portal.service.spec.ts` 新 describe 等）：
  - confirm-intent：闸门五例 + 幂等 + 邀请项目 400；
  - 投递前置闸：OPEN 项目要求意向 / 邀请·谈判豁免 / 意向后放行；
  - 事故判定：INTENT 轨 / RSVP 轨 / 多批次最新回应 / 代变更不计 / 流标排除 / 撤回视同未投递 / 撤回重投不计 / 同项目两轨去重；
  - 拉黑：满 3 触发 / legacy 豁免（2 legacy+1 新不触发、3 新触发）/ 幂等不重复拉黑 / 通知发送 / 复用 blacklistSupplier 路径；
  - participation 聚合口径；listBidProjects 批量 myIntent/intentApplicable。
- **e2e**：既有提交流程套件（`bid` / `bid-v3` / `clarification-reply` / `opening-hall`）中 **OPEN 项目**提交前补 confirm-intent 调用（谈判/受邀套件无需）；新增两条链路：「未确认提交 → 400 INTENT_REQUIRED → 确认 → 投递成功」；「回执确认 ×3 未投递 → 开标 → 自动拉黑+通知+处罚留痕」。CI 无独立 selfcheck 脚本（已随 040df9a8 删除），兼容面即上述套件。
- **构建链**：通知复用既有 `SUPPLIER_BLACKLISTED` 类型，无 shared/registry 改动；迁移入链后 CI 全新库重放自动覆盖。

## 14. 部署注意

- 上线后首个凌晨 cron 完成存量回填（legacy）；存量供应商不会被追溯拉黑（口径 #8）；
- 供应商门户 https 前提不变（本功能无新增 WebCrypto 依赖，无额外要求）；
- 拉黑威慑文案与实际机制一致：警示语「可能会被移入黑名单」= 满 3 次自动执行，无人工缓冲。

## 15. 2026-12-09 修订：确认后 24 小时内可取消 + 营业范围警示

用户裁定两条：①确认弹窗的提示里加一句「请确认本单位的营业范围是否与该项目匹配，若涉嫌非正常参与或投递标书，将可能被移入黑名单。」；②「拟参与」按钮增加取消设计——点击后 24 小时内可以取消，并把这一条写进弹出提示。②推翻口径 #3（意向不可撤回）与 §12「不做撤回端点」。

### 15.1 取消端点

`POST /supplier-portal/bid-projects/:id/cancel-intent`（类级 `@Roles('supplier')`）：

| 序 | 闸门 | 结果 |
|---|------|------|
| 0 | 项目不存在 / 影子项目 | 404 `NOT_FOUND` |
| 1 | 无意向行 | **幂等成功**（201 `cancelled: true`，不删行；并发双击兜底） |
| 2 | 阶段 ∉ {DOWNLOAD, SUBMIT} | 409 `INTENT_CANCEL_STAGE_CLOSED`「项目已开标，参与意向不能取消」——开标后承诺已进入履约计数（§8），窗口未满也不可取消 |
| 3 | 当前时刻 > `confirmedAt` + 24 小时 | 409 `INTENT_CANCEL_WINDOW_CLOSED`「确认参与意向已超过 24 小时，不能取消」（恰满 24 小时仍可取消） |
| 4 | 该供应商在本项目有 `status='submitted'` 的标书 | 409 `INTENT_CANCEL_SUBMITTED`「贵单位已投递标书，不能取消参与意向；如需退出，请先撤回标书」 |
| 5 | 删除意向行 | 201 `{ cancelled: true, intentConfirmable, intentCancellable: false, intentCancelDeadline: null }` |

口径与实现取舍：

- **窗口只卡确认后的时长、不卡截标**：截标后到开标前仍在 24 小时内的照常可取消（此时取消后不能再确认）。按「截标↔开标 10 分钟」规则这段通常只有 10 分钟。是否改成截标后即不可取消，未裁定。
- **删行、不设撤回态**：全部读端（列表/详情/投标情况/工作区/参与情况/时间线/未投递扫描/延时通知，共 11 处）都以「有意向行」为已确认；删行即回到未确认，不必逐处加过滤——漏一处的后果是把已取消的意向当成承诺计事故。留痕走操作日志（写请求默认入 `OperationLog`，带操作人与时间）。
- **取消后可在截标前重新确认，24 小时自再次确认时重新起算**（新行新 `confirmedAt`/`confirmedIp`）。即每次点击「拟参与」都有各自的 24 小时；「每个项目只能取消一次」或「以首次点击计时」需要保留取消记录，未做、未裁定。
- 不加可见性闸、不加黑名单闸：取消只减少自己的承诺；持有意向行的账号即可取消。
- 草稿不受影响：取消只删意向行，`status='draft'` 的标书草稿保留；重新确认后可接着投递。已保存草稿的在取消弹窗里不另说明。

### 15.2 读端派生态（单一实现）

`SupplierPortalService.intentStateOf`：确认/取消两个端点的返回、`listBidProjects` 每项、`getBidProject` 都带——

- `intentConfirmable`：可确认（未确认 ∧ 阶段 ∈ {DOWNLOAD, SUBMIT} ∧ 未截标）；
- `intentCancellable`：已确认 ∧ 未投递 ∧ 未开标 ∧ 读的时候还在 24 小时内；
- `intentCancelDeadline`：`confirmedAt` + 24 小时（ISO），未确认为 null。

闸门与派生态同源（`intentCancelBlocker`）：读端显示的与端点放行的不会各说各话。列表/详情不返家数的口径不变（只是多了状态字段）。

### 15.3 :3004 前端

| 位置 | 已确认后的形态 |
|------|------|
| 列表行 | 窗口内「取消参与」；窗口外禁用「已确认参与」 |
| 详情操作条 | 同上；页面开着跨过取消截止时刻的，由既有的 30 秒重算按服务器时间翻回「已确认参与」 |
| 「取消参与」 | 常规次按钮样式（不及「拟参与」的红色强调）；点了先弹确认 |

**取消确认弹窗**（`BidIntentCancelDialog`，与确认弹窗同文件同样式）：标题「取消参与意向」+ 项目名；正文「取消后不能投递标书；如需继续参与，请在投标截止时间前重新确认参与意向。」——投标截止时间已过的换成「取消后不能投递标书；投标截止时间已过，不能再重新确认参与意向。」；按钮「暂不取消 / 确认取消」（返回按钮不叫「取消」，免得与「取消参与」撞词）。成功后 toast「已取消参与意向」，按钮就地回到「拟参与」（能否重新确认取接口返回），不整页重读。

确认弹窗文案见 §10。按钮形态判定 `intentButtonState`（`src/lib/bid-intent-button.ts`）：服务端判定可取消**且**取消截止时刻未到才出「取消参与」；截止时刻读不出来的按不可取消处理（不给点了会被拒的按钮）。

### 15.4 测试

- 单测：`supplier-portal.service.spec.ts`「cancelBidIntent」八例（窗口内删行 / 恰满 24 小时 / 超窗口 / 已开标 / 已投递 / 无意向幂等 / 截标后仍可取消 / 404）与派生态（列表、详情、确认返回）；门户 `bid-intent-button.test.ts`（形态判定按行为）、`bid-intent-cancel-wiring.test.ts`（弹窗文案与两页接线，读源码）。
- e2e：`test/supplier.e2e-spec.ts`「投标意向确认链路」新增一例——确认 → 取消 → 投递回 `INTENT_REQUIRED` → 重新确认 → 重复取消幂等 → 回拨 `confirmedAt` 至 25 小时前 409 → 置 OPENING 409。

## 16. 2026-12-11 修订：取消窗口改为「开标前 24 小时」

用户裁定：取消参与从「确认后 24 小时内」改为**开标前 24 小时随时可取消**——距开标时间不足 24 小时起不可取消（恰满 24 小时那一刻即不可），相应的说明与提示同步修改。窗口只看开标时间，与确认时刻无关。

### 16.1 口径

- 取消截止 = `openTime − 24 小时`（常量 `INTENT_CANCEL_BEFORE_OPENING_MS` 替换 `INTENT_CANCEL_WINDOW_MS`）；`intentCancelDeadline` 返回该时刻（ISO），未排开标或未确认为 null。
- **openTime 为空（未排开标）→ 可取消**（2026-12-11 裁定）：只受阶段闸与已投递闸约束；开标时间排定后按上式收口。
- §15.1 闸门表的 0/1/2/4/5 行（不存在/幂等/已开标/已投递/删行）不变；第 3 行改为「openTime 非空且当前时刻 ≥ `openTime` − 24 小时 → 409 `INTENT_CANCEL_WINDOW_CLOSED`『距开标时间不足 24 小时，参与意向不能取消』」。
- §15 遗留的两条「未裁定」边界随之消解：①截标后——按「截标 = 开标 − 10 分钟」规则，截标后距开标必不足 24 小时 → 不可取消（旧口径「截标后 24 小时内仍可取消」作废）；②重新确认不再涉及「24 小时重算」——窗口与 `confirmedAt` 无关（确认幂等不刷新 `confirmedAt` 的行为保留，履约计数仍以首次确认为准）。
- 确认侧不动（可确认至投标截止）：意向是投递前置，开标前最后 24 小时内仍须能确认才能投递；此时确认即处于不可取消窗口，弹窗说明已覆盖。

### 16.2 变更面

- 服务端：`intentCancelBlocker` 不再吃 `confirmedAt`，按 16.1 改窗口闸；`intentStateOf` 入参补 `openTime`；confirm/cancel 端点的 select 补 `openTime`（列表/详情已选）。
- 前端 `intentButtonState`：截止时刻有值按时刻判（页面开着跨点翻回「已确认参与」）；**为 null（未排开标）时凭服务端 `intentCancellable` 放行**——改掉 §15.3「截止时刻读不出不放行」的保守口径：现在 null = 未排开标而非「读不出」，服务端闸门必放行，不存在点了会被拒的按钮。
- 确认弹窗第三句改为「开标前 24 小时前可随时取消参与意向，此后不可取消；确认参与意向后方可投递标书。」；取消弹窗正文（按投标截止切换去向说明）不变。

### 16.3 测试

- 单测 `supplier-portal.service.spec.ts`：取消窗口用例组按新边界重写（距开标 >24h 可取消 / <24h → 409 / openTime 为空可取消 / 已开标 / 已投递 / 幂等 / 404）；列表、详情、确认返回的 `intentCancelDeadline` 断言改 `openTime − 24h`。
- 门户：`bid-intent-button.test.ts` 补「截止 null 且可取消 → 取消参与」；`bid-intent-cancel-wiring.test.ts` 的 `WINDOW_NOTE` 换新句。
- e2e `test/supplier.e2e-spec.ts`：夹具 `openTime` 挪到 now+48 小时（原 now+24 小时恰压在新边界上=不可取消）；「超窗口」步从回拨 `confirmedAt` 改为把 `openTime` 改到 now+10 小时；deadline 断言改 `openTime − 24h`。
