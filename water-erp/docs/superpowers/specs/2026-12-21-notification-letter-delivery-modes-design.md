# 中标通知书入口两轨改造——系统录入＋文件递送，删审批表轨，独立入口下线

- 日期：2026-12-21
- 状态：设计定稿（用户已确认：两轨形态；文件来源=弹窗内新传；独立编制入口下线——推翻同日早前「留：改空白编制」的初步选择；系统录入副行文案按用户口述）
- 范围：仅 :3005 前端（`apps/web`）。后端零改动、无迁移。

## 1. 背景与现状

通知书制作弹窗（`notification-letter-dialog.tsx`）入口步现有两卡：「自动填入」（项目+评标结果直填）与「上传定标审批表」（PDF 经 `/tender-write/extract-notification-data` AI 提取后进编辑步）。此外 `tender-write` 页工具栏有「公告」「通知书」两枚**独立入口**按钮（无项目上下文）。

裁定改为两轨：**系统录入**（＝原自动填入）与**文件递送**（线下现成文书上传后按中标人定向发出）；审批表提取轨整条删除；工具栏独立入口两枚按钮下线。

## 2. 改动一：入口步重排（step "upload"）

- 卡 1 标题「自动填入」→**「系统录入」**，`handleAutoFill` 链路（公告优先带入/下拉/批量连发/锁金额等已落地能力）不动；副行文案＝用户口述：「按项目数据与评标结果（第一中标候选人）直接生成，无需上传文件」。
- 卡 2 **「文件递送」**（新）→ 进入新 step `"deliver"`（文件递送页）。
- **删除审批表轨**：上传卡、`handleFileSelected`、`extractNotificationData` 调用与 import（`lib/api/announcement.ts` 中该函数无其他消费方，一并删除；后端端点不动）、提取相关 state（`extracting`/`storedExtractedText`）与由提取驱动的 AI 候选链（`aiCandidates`/`aiLoading`/候选块 UI/`FieldCandidate` 引用——以「仅提取在用」为删前核对条件）；旧文案锚点（「正在识别定标审批表…」「请改用上传审批表或手动填写」等）改为两轨口径。

## 3. 改动二：文件递送页（新 step "deliver"）

- **顶部公示期状态行**：复用现有 publicity 拉取——公示未满时先行亮出（逐行发出仍会被后端 `PUBLICITY_NOT_ENDED` 拦，前端提示避免死点）。
- **逐家中标人行**：数据源复用 `winnerOptions`＋`getAwardLetterStatus`＋`mergeDeliveryState`——每行＝供应商名＋金额＋状态徽标（未发／已发未签收／已签收**置灰**）＋「选择文件并发出」。
- **行内发出链**：点选文件 → `validateAwardLetterFile`（`lib/api/bid.ts:490`，与开标确认面板同口径：PDF/Word、≤20MiB）→ `uploadFile(file, 'contract_document')` 登记发出用 FileAsset → `uploadProjectStageAttachment(project.id, 'AWARD_DECISION', file, 当前轮)`（「上传到定标步骤」）→ `deliverAwardLetter(bpId, { winnerName, winnerSupplierId, letterAssetId, content })` → 行状态刷新（复用 `refreshBatch`）。**每家一份、逐家独立、失败只报该行**。
- 已发未签收＝可再传新文件**重发覆盖**（后端 update 路径清回执）；已签收置灰不可再发。
- **不经编辑/预览步**：无 docx 生成、无台账导出；单家项目同样一行可用。
- 该页仅项目入口可达（有 `project`）。

## 4. 改动三：独立入口下线

- 删除 `tender-write` 工具栏**「公告」「通知书」两枚按钮**及 `AnnouncementDialog`/`NotificationHubDialog` 的挂载与相关 state/import（`tender-write/page.tsx:657-663` 一带）。
- 正路不受影响：公告＝项目 04 步发布向导；通知书＝定标步骤「文件制作」。
- 弹窗内「无项目」防御分支（`handleExportOnly` 等）随入口**不可达**——保留不动，不做清理面。

## 5. 不改的部分

- 后端全部接口与数据模型（含 `/tender-write/extract-notification-data` 端点——前端删函数、后端留置）；
- 开标确认面板 `PublicityBanner` 发出框（另一入口，同款逐家上传模式）；
- 系统录入轨全部已落地能力（公告优先带入、下拉、批量连发、锁金额、金额缺失跳过）。

## 6. 边界情形

| 情形 | 行为 |
|---|---|
| 公示未满 | 前端顶部亮状态；行内发出被后端 `PUBLICITY_NOT_ENDED` 拦，行级报错 |
| 文件类型/大小不符 | `validateAwardLetterFile` 行级前置拦截，不上传 |
| 上传/挂步骤/发出任一步失败 | 该行报错（`userFacingMessage`），不影响其他行 |
| 已签收 | 置灰不可再发 |
| 重发（已发未签收） | 新文件覆盖、清回执（后端既有语义） |
| 无 winner 集合 | 文件递送页无可行行，提示先在 :3007 生成评标结果 |

## 7. 测试（web 门户 node:test 读源码绊线）

`apps/web/src/lib/notification-letter-delivery-modes.test.ts`（引用本门户 strip-comments helper）：

1. 入口步两卡：标题含「系统录入」「文件递送」，系统录入副行含用户口述句；
2. 审批表轨清零：源码不含「上传定标审批表」「正在识别定标审批表」「extractNotificationData」；
3. 文件递送页：存在 step `"deliver"` 分支，行内链含 `validateAwardLetterFile`→`uploadFile(file, 'contract_document'`→`uploadProjectStageAttachment`→`deliverAwardLetter`，已签收置灰；
4. 独立入口下线：`tender-write/page.tsx` 不再含 `NotificationHubDialog`/两枚按钮锚（`setShowNotificationDialog`/`setShowAnnouncementDialog`）。

## 8. 验收路径

1. 项目定标步骤 → 中标通知书：入口见两卡；「系统录入」行为与现自动填入一致（含下拉/批量/锁金额）；
2. 「文件递送」→ 逐家行（状态正确）→ 某家选择 PDF → 该家门户收到该文件、定标步骤出现该附件、行状态变「已发未签收」；再传新文件＝重发；已签收家置灰；
3. 公示未满时顶部状态亮出、行级发出被拦；
4. 工具栏「采购文件编写」不再有「公告」「通知书」按钮；项目 04 步公告向导与定标通知书正路正常。
