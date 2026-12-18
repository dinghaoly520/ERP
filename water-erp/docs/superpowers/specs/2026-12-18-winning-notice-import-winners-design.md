# 中标公告直接引入定标结果——自动带入中标行 + 带入按钮 + 发布软提醒

- 日期：2026-12-18
- 状态：设计定稿（用户已确认三项裁定：引入形态=自动带入＋保留按钮；一致性校验=软提醒；公告定位维持现状——公告公示的就是评标结果生成时已落定的定标集合）
- 范围：仅 :3005 前端（`apps/web`）。无后端改动、无迁移、无共享包改动、无部署顺序约束。

## 1. 背景与现状

中标公告（WIN_BID_NOTICE）经 定标步骤「文件制作」→ `AwardFileMaker` → `AnnouncementPublishWizard(initialCategory='winning_bid')` 编制发布。第六点的中标人来自「中标行勾选」（draft 键 `bidderNWinner`，勾选行集合生成列举句，**无勾选回退第一名**——2026-12-08 多家中标裁定，存量草稿零变化约束）。

对比中标通知书（打开即自动拉定标 winner 集合、发布时前后端双闸 `WINNER_MISMATCH`），公告侧现状有三个缺口：

1. **向导已自动导入候选行但不勾中标行**：打开向导的「导入评标结果」步骤（`announcement-publish-wizard.tsx` 约 1004–1045 行，`importPromise`）按名次预填 `bidderNName/bidderNPrice` 与评标方式备注，但从不写 `bidderNWinner`——中标勾选永远为空，落到「回退第一名」。该导入也**不过滤废标行**。
2. **「从评标结果带入」是死代码**：`announcement-dialog.tsx:1503` 的 `handleImportFromEvaluation`（重取当前轮评标结果、过滤废标、按名次整表覆盖候选行、按公示列模式取数、定标事实 winner 行自动勾「中标」、toast「已带入 N 家候选（中标 M 家）」）自引入提交 96c32f013（2026-12-08）起就没有接按钮——`onImportWinners`/`importingWinners` 传进了 `BidderEditor`，界面上无任何触发口。
3. **发布无一致性校验**：勾谁发谁，可能与定标集合（=通知书接收人）不一致。

### 概念口径（对话已对齐）

系统内「定标」不是公告之后的动作：定标事实 = `BidEvaluationResult.winner` 集合，:3007 生成评标结果时落定（默认 rank1，可标记并列），早于归档与公告；公告发布后 winner 标记锁定（`WINNER_LOCKED`）。传统「候选人公示 → 定标 → 通知书」两段式已在 2026-11-20 裁定中并为中标公告单轨。故「公告引入定标结果」方向成立。

## 2. 改动一：向导自动带入中标行

文件：`apps/web/src/components/projects/announcement-publish-wizard.tsx`，winning_bid 的 `importPromise`（步骤 2「导入评标结果（投标人与备注）」）。

- 在现有 `if (!fd.bidder1Name?.trim())` 闸内的 `forEach` 写入处，同步写 `next[`bidder${i+1}Winner`] = r.winner ? '1' : ''`；
- 该导入对齐 `handleImportFromEvaluation` 的既有口径：**过滤废标行（`!r.disqualified`）、按 `rank` 升序排序**后再填充（现状两者皆无，废标行会进公告候选列表）；
- `bidderCount` 取过滤后的行数；
- 「已手动填过投标单位则不覆盖」闸维持不变——缓存恢复/草稿场景零扰动，存量草稿仍走「无勾选回退第一名」；
- `results.length === 0` 早退（保留 `awardedSupplier` 单行兜底）维持不变；
- 不新增 toast（aiFill 进度步骤已表达「导入评标结果」，勾选状态在编辑页可见）。

## 3. 改动二：接活「从评标结果带入」按钮

文件：`apps/web/src/components/tender-write/announcement-dialog.tsx`，`BidderEditor` 头部操作行（现「从审批表导入」「添加」旁）。

- 新增按钮「从评标结果带入」，`onClick={onImportWinners}`、`disabled={importingWinners}`、进行中显示「带入中…」——prop 与调用点（1757 行）均已就绪，只补渲染；样式与「添加」同款朴素 `tender-btn`，配 ListChecks 图标；
- `handleImportFromEvaluation` 本身零改动（过滤废标/按名次/按公示列模式取数/整表覆盖/自动勾中标/toast 均已实现）——定标标记在 :3007 变更后，经办可一键重取；
- 空态提示「暂无投标人，点击『从审批表导入』或『添加』」补上「从评标结果带入」。

## 4. 改动三：发布软提醒

### 纯函数

新文件 `apps/web/src/lib/winning-notice-winner-match.ts`：

```ts
export function diffWinnerMarks(checkedNames: string[], definitiveNames: string[]): {
  ok: boolean;
  onlyInNotice: string[];   // 公告勾了、定标没有
  onlyInDefinitive: string[]; // 定标有、公告没勾
}
```

trim、去空后按集合比对（全等字符串匹配，不做模糊/包含）。

### 挂点

`announcement-publish-wizard.tsx` 的 `handlePublish`（唯一发布咽喉点，即时/定时共用）开头：

- 仅 `category === 'winning_bid'` 且有项目关联时执行；
- 拉当前轮评标结果（`getPmBidProject` + `getBidProjectDetail`），定标集合 = `evaluationResults.filter(r => r.winner)` 按 rank 排序的 `supplierName`；
- 公告侧 = `bidderNWinner === '1'` 各行的 `bidderNName`（trim）；
- `diffWinnerMarks` 不一致 → 弹确认框（向导现有确认弹窗样式）：列出两侧差异；**勾选为空时特别说明「未勾选中标行，第六点将按第一名生成」**；固定附注「若为联合体全称等如实填写情形，可继续发布」；确认 → 继续原发布流，取消 → 中止；
- 拉取失败 / 无关联投标项目 / 无评标结果 → **跳过提醒直接发布**（不阻塞，不报错）；
- 后端不加任何闸（软提醒仅前端）。

## 5. 不改的部分

- 第六点生成逻辑（勾选集合 + 无勾选回退第一名）；
- `WINNER_LOCKED`（公告发布/通知书发出后锁定 winner 标记）；
- 后端全部接口与数据模型；
- 通知书链路（已是直接引入 + 硬闸）。

## 6. 边界情形

| 情形 | 行为 |
|---|---|
| 缓存恢复/草稿已有投标人 | 自动带入整体跳过（既有闸），勾选不动 |
| 无关联投标项目 / 无评标结果 | 自动路径静默保留兜底；按钮 toast 报错（既有文案）；软提醒跳过 |
| 多家并列中标 | 多行自动勾选；比对按集合 |
| 联合体全称 | 名称与定标集合对不上 → 软提醒触发，附注指引继续 |
| 定标标记发布前变更 | 重开向导（全新预填路径）或点「从评标结果带入」重取 |
| 软提醒拉取接口异常 | 跳过提醒照常发布 |

## 7. 测试

- `apps/web/src/lib/winning-notice-winner-match.test.ts`：纯函数——双侧一致 ok；trim/空串过滤；仅公告多/仅定标多；公告空勾选（回退第一名语义下 onlyInDefinitive 非空）。
- `apps/web/src/lib/winning-notice-import.test.ts`（读源码型，引用 `apps/web/src/lib/__tests__/helpers/strip-comments.ts`）：
  1. 向导 `importPromise` 段写入 `bidder${i+1}Winner` 且位于 `!fd.bidder1Name` 闸内、含 `disqualified` 过滤；
  2. `BidderEditor` 渲染触发 `onImportWinners` 的按钮（防死代码复发）；
  3. `handlePublish` 含 winning_bid 的 `diffWinnerMarks` 前置拦截（软提醒挂点存在）。

## 8. 验收路径

1. 有评标结果的项目 → 定标步骤「文件制作」→ 中标公告：全新打开（无缓存）后候选行带中标勾选（定标几家勾几家，废标行不出现）；
2. 编辑页点「从评标结果带入」→ 整表刷新、toast「已带入 N 家候选（中标 M 家）」；
3. 手动改勾选致与定标不一致 → 确认发布时弹软提醒列差异；确认后照发；
4. 恢复草稿（缓存）场景 → 勾选不被自动带入覆盖。
