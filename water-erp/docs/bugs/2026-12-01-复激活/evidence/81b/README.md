# 81b 证据 — 已完结项目「我的报价」补双信封轨道

**票面**：已完结项目里没有评标结果行的投递人，「我的报价」显示「—」（S3，#81 评审遗留派生）。
**根因**：双信封投递的报价只在 `SupplierBidSubmission.decryptedPrice`（万元裸数字，开标解密时回写），`listCompletedProjects` / `getMyOutcome` 在没有结果行时只回退读旧轨密封列 `bidPrice`（dual 新轨恒空）→ 恒 null。
**修复提交**：`ee61d9fbb`（变基后；评审补强 `ec806927d`）。

## 修法

- 新纯函数 `submissionAmountUnit(envelopeVersion)`（`opening-amount-unit.util.ts`）：dual-v2/v3 → `'万元'`，其余 null——与 `resolveOpeningAmountUnitMap` 同源，但**不整表 400**（列表场景不能因个别未知版本拒整个请求）。
- `supplier-portal.service.ts` 私有 `ownSubmittedPrice(sub)`：双信封行 `parseAmountToYuan(decryptedPrice, { unitHint })`（不裸乘一万；未解密 → null，密封设计，开标前流标照旧「—」）；旧轨行 `openField(bidPrice)` 原文直出（既有行为零漂移）。
- 两个读端 `listCompletedProjects` / `getMyOutcome`：`f?.myEvalBidPrice ?? ownSubmittedPrice(sub)`——**结果行优先**，无结果行才回落投递价；select 补 `decryptedPrice` / `envelopeVersion` 两列。
- 评审补强（`ec806927d`）：`getMyOpeningRecord` 内联版本串比对收口为 `submissionAmountUnit`；前端 `CompletedProjectRow.myBidPrice` 类型补 `number`；`my-outcome.spec` 投递假库按 select 裁列（pickRow），将来生产 select 漏列会红。

## 截图（:3004，离线令牌只读探测——不登录、不顶会话）

| 文件 | 时点 | 判定（DOM 文本核过，非目测） |
|---|---|---|
| `修前-3004-我的投标-已完成.png` | 修前 | DMGY-YQ-2026102901 行「我的报价」＝「—」 |
| `修前-3004-项目详情结果卡.png` | 修前 | 详情页结果卡「我的报价」＝「—」 |
| `修后-3004-我的投标-已完成.png` | 修后 | DMGY-YQ-2026102901 → **1.00 万元**（decryptedPrice '1' 万元 → 10000 元，前端按万元格式化）；流标行 DMGY-TP-2026110501 → 22.00 万元、DMGY-TP-2026103005 → 11.00 万元；**受邀·未投递行与未解密行仍「—」**（无投递/密封中，符合设计） |
| `修后-3004-项目详情结果卡.png` | 修后 | 详情页「我的报价」＝「1.00 万元」 |

## 测试

- `my-outcome.spec.ts`：新增 6 例——dual 行 decryptedPrice '1'→10000、'11111'→111110000、未解密→null、结果行优先于投递价、旧轨密封列解封、假库按 select 裁列（评审 Important）。
- `opening-amount-unit.util.spec.ts`：`submissionAmountUnit` 覆盖 dual-v2/v3/dual-v4→null/undefined→null；dualSet 过滤改经它。
- 变基后树上：API 全量 6761 项、`supplier-portal-next` tsc 通过。

## 已知边界

- 未解密（开标前流标、解密失败）恒「—」——密封设计使然，非本票范围。
- 唱标金额单位铁律遵守：换算只经 `parseAmountToYuan` 的 unitHint，无裸乘。
