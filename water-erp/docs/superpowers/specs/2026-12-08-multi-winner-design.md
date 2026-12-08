# 中标单位多家支持（并列中标/联合体/分标段）— 设计（2026-12-08）

## 用户裁定

1. **多家并列中标的事实源头在评标结果层**：`BidEvaluationResult` 新增 `winner` 列（定标事实=中标人集合，可多行）；不在公告勾选层另立口径。
2. **第六点金额各自**：多家并列时各家用各自报价/折扣。
3. **中标通知书每家一份**：抬头各自「贵单位」、金额各自；台账多行；供应商门户各家各自签收。
4. **联合体与分标段不改代码**：联合体=第五点第一名填联合体全称一行（备注写牵头方）；分标段=每标段独立建项目各自发公告。本 spec 附操作指引。

## 数据模型

- `BidEvaluationResult.winner Boolean @default(false)`（迁移 `20261208090000_bid_evaluation_result_winner`，存量回填 rank1 推荐非废标行）。
- 语义分层：`recommended` = 评标委员会推荐（原语义不变，不再是定标依据）；`winner` = 定标事实（生成时默认 rank1 非废标行唯一）。
- **单一读入口** `bid/bid-winner.util.ts` `winnersOf(prisma, projectId)`（按名次序）+ `winnerNamesText`（顿号连接，PMI/台账显示口径）。全库「谁是中标人」读端一律走它，勿再裸查 `rank=1 && recommended`。

## 并列中标操作（:3007 评标管理 → 评标结果）

- 端点 `PATCH /bid/projects/:id/evaluation-results/winner`（AssignedHostGuard，与生成同口径）；service `setEvaluationWinner`。
- 闸：废标行不可标（400）；取消后至少保留一家（400 `WINNER_LAST_ONE`）；**锁定**——本项目已发布 WIN_NOTICE（公示载体=中标公告单轨）或已发出任一中标通知书 → 409 `WINNER_LOCKED`（更正走数据修正流程）。监督日志（中风险）+ 审计。
- UI：结果行加「中标」金徽（区别于「中标候选人」星徽）+「标为中标/取消中标」按钮（官方结果已生成且非废标行）。
- 重生成评标结果：winner 重置回默认 rank1（数据修正语义，文档化）。

## 读端切换（13 处 `rank=1 && recommended` → winner 集合）

| 读端 | 多家行为 |
|---|---|
| 中标公告第六点（预览+导出） | 列举：「中标单位为甲、乙，中标金额分别为人民币A元、人民币B元」；折扣模式各家折扣直出；单家句式与存量完全一致 |
| 中标通知书制作（:3005 定标文件） | winner 集合循环：每家一份（模板抬头/金额各自）；台账多行 |
| `deliverAwardLetter` | WINNER_MISMATCH 闸改为「∈中标人集合」；逐家调用（前端循环） |
| PublicityBanner（开标确认面板） | winner 列表逐家：各自上传通知书文件、各自发出；签收状态列表已有 per-supplier |
| 供应商门户「已中标」判定 | `mine.winner` |
| PMI `awardedSupplier` 回写 | `winnerNamesText`（顿号连接全列） |
| 合同订立供应商解析 | winner 集合（多家中标=多份合同，解析按名+集合校验） |
| 保证金退还（bid-bond） | winner 集合 |
| 平台推送·中标结果公示 | winner 集合列举 |
| 阳光采购 SCM0005 | `winnings` 数组一条推多家（接口已核实支持数组）；预填/状态读集合 |
| WIN_NOTICE 公告元数据 winner | winners 列表 |

## 中标公告编写联动

- `BidderEditor` 增加「从评标结果带入」：winner 集合（各家名称/报价或折扣/名次）一键预填行，winner 行自动勾「中标」；手工行可勾/取消（draft 键 `bidderNWinner`）。
- 第六点以「勾选了中标的行」为准生成；**无任何勾选时回退第一名**（存量草稿零变化）；发布/导出校验至少一行中标。

## 操作指南（不改代码的两情形）

- **联合体**：第五点第一名「投标单位名称」填联合体全称（如「甲公司与乙公司联合体」），备注写牵头方；第六点/通知书/导出自动一致。评标结果中该联合体作为一个投标主体一行。
- **分标段**：每标段独立建项目（标段键唯一），各自评标、各自发中标公告与通知书。

## 测试

- 后端：`setEvaluationWinner` 单测（标记/取消/最后一家/废标行/锁定闸）+ `winnersOf`；读端切换处逐域单测；读源码绊线——winner 语义读端清零 `rank=1 && recommended` 裸查。
- 前端：第六点多家句式（预览+导出）、通知书循环、勾选回填守卫用例。

## 迁移与兼容

- 新列 default false + 回填，存量单中标人行为零变化；`winner` 未落库的旧客户端读 `recommended` 兜底不引入（API 全量下发 winner）。
