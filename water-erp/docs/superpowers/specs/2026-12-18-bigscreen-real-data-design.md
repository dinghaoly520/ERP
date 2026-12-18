# 大屏 ：3010 真实数据接入与页面优化（2026-12-18）

## 背景与目标

大屏（`apps/bigscreen`，:3010，`page.html` 静态页 + 原生 JS）目前只有「供应商库分析」「专家库结构分析」两个面板接了真实数据（`GET /api/supplier/bigscreen`、`GET /api/expert-admin/bigscreen-stats`），其余全部是写死的演示数字：顶部 KPI 行、金额趋势、采购方式分布、采购类型、项目分配、项目阶段分布、合同履约、AI 终端五行、跑马灯十条。其中「采购类型」「合同履约」两面板在库里没有对应数据（PMI 类别字段几乎全是「其他」、Contract 表 0 行），「右上角组织选择器」是假交互。

**目标**（2026-12-18 用户裁定）：换成有真实数据的主题、保留静态页骨架与全部动效、单一公开聚合端点、全集团汇总口径。屏幕上的每个数字都来自库里的真实数据；0 就显示 0，算不出的行不显示；接口失败降级提示而不假造。

## 方案

1. **新增公开聚合端点** `GET /api/bigscreen/overview`（新模块 `apps/api/src/bigscreen/`）：一次返回大屏全部数据，数字同源、单一快照。
2. **`page.html` 数据绑定**：新增数据模块 `apps/bigscreen/public/bigscreen-data.js`（ESM，浏览器里由 `<script type="module">` 自执行；纯函数导出供 node:test 复用），逐面板把写死值替换成真数据，动效全保留。
3. **两处换主题**（2026-12-18 用户裁定）：「采购类型」→「采购部门分布」；「合同履约」→「开评标动态」。
4. **删假交互**：右上角组织选择器收成静态「集团总部」标签。

## 数据口径（全部沿用 canon，不新立口径）

| 维度 | 口径 |
|------|------|
| 项目数 / 阶段分布 | PMI 在办（status=ACTIVE，回收站不算） |
| 金额趋势 / 方式 / 部门 / 结果状态 / 最近成交 | 台账轮次 ProcurementRound（`isRecycled=false`，同台账列表回收站排除） |
| 节资 | **同 getStats 收口口径**：仅 AWARDED 且 budget>0、award>0、budget≥award 参与差值；节资率分母 = 参与轮的预算合计 |
| 总预算 / 成交总额 | 总预算=全量轮次预算合计；成交总额=全量 awardAmount 合计（AWARDED 才有值，同 getStats） |
| 供应商 / 专家 | 复用 `SupplierService.getBigscreenStats()` / `ExpertAdminService.getBigscreenStats()`（口径单源，服务注入不重写） |
| 公告 | Announcement 表计数（PUBLISHED=已发布） |
| 投标项目 | BidProject：进行中=SUBMIT/OPENING/EVALUATING；已流标=ABORTED |

dev 库实况（2026-12-18）：轮次 167（已成交 154/待处理 8/已取消 5，2026-02~11 月度齐全）、PMI 在办 7（采购文件 5/供应商邀请 1/专家抽取 1）、公告 13（已发布 9）、投标项目 10（进行中 4/流标 6）、合同 0、供应商 502、专家 180（可用率 97.2%）。

## 端点契约

`GET /api/bigscreen/overview`（`@Public()`；`BigscreenController` + `BigscreenService`；`BigscreenModule` import `SupplierModule`/`ExpertModule` 复用两家服务，PrismaService 全局注入）：

```jsonc
{
  "kpi": {
    "rounds":   { "total": 167, "awarded": 154, "pending": 8, "cancelled": 5, "budgetTotal": 197271840, "awardTotal": 156995453 },
    "savings":  { "amount": 27971389, "ratePct": 15.1 },          // AWARDED 收口口径
    "pmi":      { "active": 7, "archived": 0, "terminated": 5 },
    "announcements": { "total": 13, "published": 9 },
    "bids":     { "total": 10, "inProgress": 4, "aborted": 6 },
    "supplier": { "total": 502, "approved": 501, "pending": 5 },  // 复用现有服务
    "expert":   { "total": 180, "available": 175, "availableRate": 97.2 }
  },
  "monthly":      [{ "month": "2026-02", "budget": 3428730, "award": 3213148 }],  // 有数据的月份，近 12 个月
  "methods":      [{ "name": "谈判采购", "count": 59, "budget": …, "award": … }],// 全部方式按 count 降序
  "departments":  [{ "name": "数字信息化院", "count": 26, "award": 531556640 }],  // Top5+其他（服务端截断）
  "resultStatus": [{ "key": "AWARDED", "label": "已成交", "count": 154 }],       // 非零的状态
  "stages":       { "total": 7, "items": [{ "key": "TENDER_DOCUMENT", "label": "采购文件", "count": 5 }] },
  "bids":         [{ "name": "…", "stageLabel": "投标中", "openDate": "2026-12-31" }],   // 进行中的（含阶段标签）
  "announcements":[{ "title": "…", "publishDate": "2026-12-07", "typeLabel": "公开招标公告" }], // 最新已发布 8
  "awardedRecent":[{ "date": "2026-11-13", "supplierName": "四川星海数创科技有限公司", "amount": 9580000 }] // 最近 8
}
```

- 金额一律**元**（整数），前端格式化（亿两位小数 / 万整数）。
- 标签服务端出（`PMI_STAGE_LABEL`、`PROJECT_MANAGEMENT_STATUS_LABEL`、ResultStatus 中文标签），前端不再自拼。
- 数据最小化：只回聚合与公示级字段（公告标题、成交供应商名+金额本就是中标公示同源数据）；**无 PII、无手机号、无公司拆分明细、无内部主键**（bids/announcements 不回 id，前端不需要跳转）。

## 面板映射

| 面板 | 处理 | 真实数据（dev 库示例值） |
|------|------|------------------------|
| 顶部 KPI 8 卡 | 换真值（主值+副行全真实） | 总预算 ¥1.97 亿·「共 167 轮次」；成交总额 ¥1.57 亿·「已成交 154 轮次」；节资率 15.1%·「节约 ¥0.28 亿」；供应商 502·「已入库 501 家」；专家库 180·「可用率 97.2%」；已归档 0·「另有已终止 5 个」；正在采购 7·「开评标进行中 4 个」；公告 13·「已发布 9 条」 |
| 采购项目金额趋势 | 换真值 | 近 12 个月真实月度预算/成交两条线；X 轴真实月份标签；Y 轴按数据最大值取整自适应；悬浮提示真实值；差额柱=预算−成交（提示文案改「差额」，不叫节资率） |
| 采购方式分布（横条） | 换真值 | Top5+其他（谈判 59/竞价 32/邀请招标 23/询比 21/直接 12+其他 20）；脚注「总计 167 轮次 · 覆盖 M 种方式」；底部预算额/成交总额=真实合计 |
| **采购类型 → 采购部门分布**（环形） | 换主题 | Top5 部门+其他（数字信息化院 26/工程设计院 25/工程勘察院 23/科技创新部 15/水电科研院 14+其他）；中心=总轮次 |
| **项目分配 → 采购结果分布**（环形） | 换主题 | 已成交 154/待处理 8/已取消 5（只显示非零状态）；中心=总轮次 |
| 项目阶段分布（九格+进度桥） | 换真值 | PMI 在办真实分布（0 的格照常显示 0）；标题「（N 个项目 · 采购流程 9 阶段）」真实 N；进度桥位置=Σ(阶段序×数)/（N×9） |
| **合同履约 → 开评标动态** | 换主题 | 三列=投标项目 10/进行中 4/已流标 6；比例条真实占比；循环行=真实项目名+阶段标签+开标日期（5 秒轮播） |
| 供应商库分析 | **不动** | 已真实 |
| 专家库结构分析 | **不动** | 已真实 |
| AI 终端 5 行 | 内容换真 | 实时=真实汇总；异常=真实待办（N 项待处理轮次·N 家待审供应商·N 个流标项目）；趋势=真实环比（本月 vs 上月成交）；建议=真实待办规则化（催办待处理轮次/审核待审供应商）；数据=开评标真实状态+最新公告日期。**全为 0 或算不出的行整行不显示** |
| 跑马灯 10 条 | 素材换真 | 最近成交 4+最新公告 4+在办投标项目 2，首尾重复闭环保持无缝滚动 |
| 右上选择器 | **删假下拉** | 收成静态「集团总部」标签（删除 selectOrg 与点击处理器） |

## 前端实现要点

- `apps/bigscreen/public/bigscreen-data.js`（ESM；`<script type="module">` 引入，模块尾 `typeof document !== 'undefined'` 时自执行——node:test 导入纯函数无副作用）：
  - **纯函数**（node:test 覆盖）：`niceAxisMax`（Y 轴取整）、`trendGeometry`（月度数据→平滑曲线路径+节点坐标）、`donutSegments`（环形分段 dasharray/offset）、`groupTop5PlusOther`、`stageBridgePct`（加权进度）、`tickerItems`（素材组装）、`formatYi`/`formatWan`、`aiTerminalLines`（规则化五行，含省略逻辑）、`momTrend`（环比）。
  - **DOM 应用**：`renderOverview(payload, {firstRender})` 把数据填进现有 DOM（`data-to`/文本/SVG path/innerHTML），首次渲染走入场 count-up，60 秒刷新只更新文本不重播。
  - 刷新：`setInterval(loadOverview, 60000)`。
  - 降级：fetch 失败→顶部「数据同步」徽章转黄「连接中断」（保留面板已有内容）；成功→恢复。数据为 0 的面板照常显示 0。
  - 删除：供应商/专家两面板的现有内联 IIFE **不动**；阶段九格标签已是 canon 不动；地图区保持视频装饰不动。

## 安全与合规

- 公开端点暴露面检查：聚合计数 + 公告标题/日期 + 成交供应商名+金额（与中标公示同源、已在公开门户可见）+ 台账汇总金额。**不含**：PII、手机号、公司拆分明细、内部主键、草稿/隐藏公告（只回 PUBLISHED）、回收站轮次。
- 措辞全中文，标签走共享包单源；不出现「投标文件」等被裁定术语（跑马灯用「投标项目/开标」系词）。

## 测试

1. `apps/api/src/bigscreen/bigscreen.service.spec.ts`（jest 单测，mock prisma 按既有模式）：节资收口口径（负值/缺额不计）、月度分桶、方式分组降序、部门 Top5+其他、结果状态非零过滤、PMI 阶段分布、公告计数与 PUBLISHED 过滤、投标项目进行中判定、**空库全 0 不抛错**、回收站排除。
2. `apps/bigscreen/src/lib/bigscreen-data.test.ts`（node:test，同 `api-forward.test.ts` 模式 import 纯函数）：trendGeometry 输出形状、donutSegments 合计=环长、groupTop5PlusOther 截断、stageBridgePct 算术、aiTerminalLines 省略规则、环比方向、格式化。

## 部署

- API 与 bigscreen 同批部署：旧页配新接口=静态数字照旧；新页配旧接口=三面板走降级（不空白）。
- 生产 bigscreen 无子域（端口访问）；`api-forward` 走本机回环——与现状一致，无新配置。

## 不做的事

- 地图区保持视频装饰（无真实地理数据源）。
- 不加大屏登录（显示屏场景）。
- 不动已真实的供应商/专家两面板与其端点。
- 轮询即可，不上 WebSocket。