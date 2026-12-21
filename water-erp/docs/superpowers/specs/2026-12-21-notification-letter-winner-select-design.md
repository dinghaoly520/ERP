# 中标通知书——中标人选择化＋批量连发＋公告优先带入

- 日期：2026-12-21
- 状态：设计定稿（用户已确认三项裁定：形态=每家一份＋批量连发，维持 2026-12-08 每家一份裁定；选择器数据源=定标 winner 集合；自动填入=中标公告优先、评标结果回退）
- 范围：仅 :3005 前端（`apps/web`，`notification-letter-dialog.tsx` 为主）。后端零改动、无迁移。

## 1. 背景与现状

通知书制作弹窗（项目管理 → 定标 → 文件制作 → 中标通知书，`NotificationLetterDialog`）当前：

1. **「中标人名称」是纯文本输入**（`fields` 静态配置无类型，可随手打任何字）——与发布硬闸 `WINNER_MISMATCH`（接收人必须 ∈ 定标 winner 集合）不匹配，手错名字要到发布那一步才被拦；
2. **多家选择器只在 ≥2 家时出现**（chip 单选切换「当前编制家」），单家时没有任何选择控件；
3. **自动填入只取 winner 集合首位**，不读中标公告；用户期望「自动从中标公告录入中标人」。

有利条件：`getPublicityStatus(bpId)`（`lib/api/bid.ts:434`）一次返回 `announcement`（已发布公示载体）＋ `winners`（中标人全集，含 supplierId/supplierName/bidPrice）——公告优先链不需要新接口。

## 2. 改动一：「中标人名称」字段选择化（常驻、原生 select）

- 编辑步字段配置改为**随 winnerOptions 计算**（useMemo）：有集合（≥1 家）时该字段为 `type: "select"`，选项=集合各家（supplierName，选中回填中标金额＋大写，复用 `pickWinner` 逻辑）；**单家也显示**（默认选中）。
- 下拉用**原生 select**（tender-write/notice 域裁定：禁瓷片化）。
- 无集合时（独立编制入口无项目／无评标结果）**回退现有文本输入**——该入口没有集合可选。
- 删除现有「≥2 家才出现的 chip 切换块」（被常驻选择器取代，避免两套控件做同一件事）。

## 3. 改动二：批量连发（发布配置步）

- 发布步新增「逐家发出」清单：winner 集合每家一行（checkbox＋名称＋金额＋状态徽标）。
  - 状态来源 `getAwardLetterStatus(bpId)`（`AwardLetterDelivery` 送达/签收记录）；
  - **已签收**：置灰不可选（后端 `AWARD_LETTER_ALREADY_SIGNED` 硬闸）；
  - **已发未签收**：默认不勾，手勾=重发换文件（后端 update 路径覆盖文件并清回执）；
  - **未发**：默认全勾。
- 「确认发布」：勾 1 家＝现行为（单家定向发出）；勾多家＝**循环逐家**「生成 docx → 上传 FileAsset → deliverAwardLetter → 回传定标阶段附件」，每家独立 try/catch、**失败继续下一家**，结束汇总提示（成功 N 家／失败 M 家＋首个失败原因）；全部处理完才关弹窗，有失败则停在发布步展示结果。
- 逐家金额取 winner 集合该家 `bidPrice`（缺失时沿用当前草稿值）；每家克隆当前 draft、只覆盖中标人三家字段（名称/金额/大写）。**用户手改金额只在单家路径生效**——批量以集合各家金额为准（多家金额各自）。
- 单家路径与循环共用同一个「逐家发出」函数；台账导出（`exportNotificationLedger`）在循环结束后统一导一次（现行单家路径发布后导一次留档的行为不变）。
- 阳光 SCM0005：弹窗发布链本就不带 `sunshineResult`，维持不动（补推在开标确认面板签收卡）。

## 4. 改动三：自动填入公告优先

- 抽公共函数 `loadWinnerOptions(bpId)`：先 `getPublicityStatus(bpId)`——`hasPublicity && winners?.length` 时返回公告公示口径的 winner 集合；否则回退 `getBidProjectDetail` 的评标结果 `filter(r => r.winner)`（现行为）。
- `handleAutoFill` 的 winner 部分改用该函数：公告带入时提示「已按中标公告带入 N 家中标人」；回退时维持「已按项目数据与评标结果自动填入」。
- 弹窗的 `winnerOptions`（选择器与批量清单共用数据源）同走该链。
- 默认选中集合首位（按名次）；`draft.winnerName` 仍承载**当前编制家**（单值），多家体现在选择器与批量清单，不把多家人名拼进一个字段。

## 5. 不改的部分

- 后端 `deliverAwardLetter`（每家一份＋`WINNER_MISMATCH`/`AWARD_LETTER_ALREADY_SIGNED`/重发语义）与 `AwardLetterDelivery` 模型；
- 通知书 docx 模板与导出接口；
- 开标确认面板 `PublicityBanner` 的发出框（逐家上传现成文件模式，另一入口）；
- 2026-12-08「每家一份、抬头金额各自」的文书形态裁定。

## 6. 边界情形

| 情形 | 行为 |
|---|---|
| 独立编制入口（无项目） | 字段回退文本输入；无批量清单（无集合）；终点动作=导出落盘（现行） |
| 无评标结果/无 winner | 同上回退；发布仍被后端「缺少定标记录」拦 |
| 公告未发布 | 自动填入回退评标结果；发布步公示闸照常拦截 |
| 公告与定标偏离（联合体全称等） | winner 集合仍=定标事实（发布硬闸同源），公告带入名匹配不上的不在集合内、不出现 |
| 批量中某家生成/上传/发出失败 | 该家记失败原因，继续下一家；已成功的不回滚 |
| 全部已签收 | 清单无可选项，「确认发布」禁用并提示 |
| 重发（已发未签收手勾） | 后端覆盖文件并清回执；已签收家永不可选 |

## 7. 测试（web 门户 node:test，读源码绊线）

`apps/web/src/lib/notification-letter-winner-select.test.ts`（引用本门户 `__tests__/helpers/strip-comments.ts`）：

1. 字段选择化：`winnerName` 字段配置随 winnerOptions 计算、有集合时为 select、无集合回退文本输入；chip 块已删（源码不再含 `多家并列中标（{winnerOptions.length} 家）` 旧锚）；
2. 批量连发：发布步存在逐家清单与状态规则（已签收置灰/已发默认不勾/未发默认全勾）；逐家循环「失败继续下一家」与结束汇总；
3. 公告优先：`loadWinnerOptions` 存在且先 `getPublicityStatus`、`winners` 回退 `evaluationResults` 过滤链。

## 8. 验收路径

1. 多家中标项目 → 定标 → 中标通知书 → 自动填入：提示「已按中标公告带入 N 家中标人」（公告已发布时），「中标人名称」为下拉、可切换各家（金额随动）；
2. 发布配置步：清单列出各家、未发默认全勾、已签收置灰；勾多家确认 → 逐家发出、失败家继续、结束汇总；供应商门户各家各收到一份；
3. 单家项目：字段为下拉（仅一项、默认选中），发布行为与现行一致；
4. 独立编制入口：字段回退文本输入、可正常导出落盘。
