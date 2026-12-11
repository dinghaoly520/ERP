# 81a 证据 — 中标人读端改按 winner 列（候选人≠中标人）

**票面**：把「中标候选人」当成中标人——水叮当「最近成交结果」与按项目查排名、供应商画像、移动端供应商详情（S2，#81 评审遗留派生）。
**根因**：`recommended` 是委员会「中标候选人」标记（默认办法最多 3 名），2026-12-08 多家中标裁定后定标事实在 `BidEvaluationResult.winner` 列；四处读端只看「被推荐」。
**修复提交**：`0068c4d4f`（变基后）。

## 修法（四处读端）

| 读端 | 修前 | 修后 |
|---|---|---|
| `assistant/tools/award.tool.ts` by_project 备注 | `recommended ? '推荐中标'` | `废标→中标人(winner)→中标候选人(recommended)→'-'` |
| 同上 recent 查询 | `where:{recommended:true}`（行=项目×候选人，多家候选全算成交） | `where:{winner:true}`（行=项目×中标人，可多行=并列中标） |
| `supplier.service.ts listEvaluationProjects` | 只透传 `recommended` | select+透传 `winner`（前端可区分） |
| 移动端 `supplier-detail-sheet.tsx` 徽标 | `recommended → 绿色「第一候选人」` | `废标→红「已废标」/ winner → 金「中标」/ recommended → 绿「中标候选人」` |
| `pmi-step-analysis-sources.ts`（步骤分析素材） | 事实/结论按 recommended 拼中标句 | facts 标 `（中标人）/（中标候选人）/（不合格）`；conclusions 按 winner 集合出「中标人：X（报价 N 元）」/多家「（并列中标）」/无「评审结果未产生中标人（流标或未定标）」 |

供应商画像「中标次数」已于 2026-12-08 多家中标批次改按 `winner` 列数，本票未再动。

## 截图（DOM 文本核过，非目测）

| 文件 | 时点 | 判定 |
|---|---|---|
| `修前-3011-供应商详情-参与情况.png` | 修前 | 弘沣（DMGY-YQ-2026102901 第 2 名、未中标）行挂绿色「**第一候选人**」+「排名 2 报价 ¥10,000」 |
| `修后-3011-供应商详情-参与情况.png` | 修后 | 同一行改为「**中标候选人** 排名 2 报价 ¥10,000」——「第一候选人」文案废弃 |
| `修前-3008-水叮当最近成交结果.png` | 修前 | 「最近定标的成交结果共 2 个项目、**4 条记录**、涉及 4 家供应商」——两家各 2 名候选人都算成交记录，弘沣（未中标）在列；数据模式展开见「成交供应商」列 |
| `修后-3008-水叮当最近成交结果.png` | 修后 | 「最近定标的成交结果是 **2 项**」——只列中标人（中科院、世纪远景），备注列出现「**中标人**」 |

## 取证口径备注（复现要点）

- **:3008 匿名访客看不到本工具**——`AssistantService.PUBLIC_TOOLS` 只放行 `announcement`，`award` 仅内部角色（admin/leader/staff/bid_host）可见。取证时以 `X-Web-Token` 头带内部角色令牌聊天（与 :3011 水叮当 Tab 的领导视角同构）；匿名问「谁中标」模型只能按公告作答、不会调 award——这是工具门禁设计，非缺陷。
- :3011 弹层参与行显示项目名（「邀请招标公告 — 合同及编」）不带编号，判定按徽标文本。

## 测试

- `award.tool.spec.ts` 重写：recent 按 where 过滤（winner:true）钉查询形状 + by_project 备注三段链。
- `supplier.evaluation-projects.spec.ts`：winner 透传。
- `pmi-step-analysis-sources.spec.ts`：结论三种形态（单中标/并列/流标）。
- 移动端 `supplier-detail-winner-badge.test.ts`：徽标链字面 + 类型镜像含 `winner` + 「第一候选人」不回归。
- 变基后树上：API 全量 6761 项、web 461 项、mobile 35 项、三端 tsc、eslint 0 错。

## 评审 Nit（2026-12-10 用户裁定「统一修」，均已改）

1. recent 卡标题「最近成交结果（N 项）」在并列中标时 N=行数≠项目数 → 改「（N **条**）」，用例钉字面。
2. :3005 工作台供应商「评价记录」弹窗只显「中标候选」 → 行尾改三段链 `废标→中标→中标候选`（与移动端同序，`supplier-evaluation-dialog.tsx`）。
3. `winner` 类型镜像 nullable 口径不一 → mobile 统一为 `boolean`（schema `Boolean @default(false)` 非空），用例改钉非空镜像。
