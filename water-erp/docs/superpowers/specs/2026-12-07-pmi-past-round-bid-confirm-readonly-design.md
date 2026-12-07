# 流标二轮后旧轮「开标评标」只读回看开标确认面板 — 设计（2026-12-07）

## 背景与问题

:3005 项目管理中，项目流标后开启第二轮（reproc）时，旧轮步骤全部锁定（`isPastRound` 轮次锁，2026-10-23 统一流）。旧轮「开标评标」步骤卡显示「已完成 🔒」，**没有任何入口能打开开标确认面板**——用户想回看第一轮的开标情况（供应商投标状态、专家确认、开标进度、监督时间线、归档留痕等）无从查看。

先例：03「采购文件」步骤的已完成卡已有只读回看入口「查看评分标准」（U1，2026-11-23——解决同类「想看不能看」问题），且查看型入口不受 `actionsDisabled`（归档/终止/非创建人只读）限制。

## 用户裁定

1. **只读防线 = 前端只读 + 后端硬闸**（防 API 直写旧轮 BidProject）。
2. **入口 = 步骤卡按钮**（旧轮「开标评标」已完成卡按钮位加「查看开标确认」，对齐 U1 先例）。
3. **面板内容 = 全区块展示**（导出/下载保留），只隐藏/禁用修改类按钮；顶部加「历史轮次 · 只读」提示条。

## 设计

### 1. 入口（`project-stage-timeline.tsx` + `project-detail-panel.tsx`）

- `ProjectStageTimeline` 新增 prop `onViewBidConfirm?: (round: number) => void`。
- 旧轮（`currentRound != null && entry.round < currentRound`）「开标评标」**已完成卡**的按钮位渲染「查看开标确认」——与「查看评分标准」同位同模式，不受 `actionsDisabled` 限制（leader/admin 查看者可用）。
- 父面板新增 `bidConfirmViewOnly` state：查看入口打开时置 true；既有两条打开路径（进行中步骤卡快捷操作、流标提示条「打开开标确认面板」）恒置 false。

### 2. 面板只读（`bid-confirm-panel.tsx` 新增 `viewOnly` prop）

顶部横幅位：viewOnly 时渲染「历史轮次 · 只读查看」提示条（替代开标临近预警——旧轮为终态，该预警无意义）。

全区块展示，修改入口收口（展示/导出/下载全保留）：

| 收口点 | 处理 |
|---|---|
| `load()` 里 `syncProjectInfo` 回写 PMI 基本信息 | viewOnly 时跳过 |
| `ensureBidProject` 兜底（refs 找不到时懒建 BP） | viewOnly 时不建，提示「该轮次尚未建立投标项目」 |
| 替换/补抽专家按钮 | viewOnly 时不渲染（ABORTED 终态本已隐藏，双保险） |
| 商谈报告填写（直接采购）、唱标字段配置编辑 | viewOnly 时隐藏填写/编辑入口，唱标字段只读展示字段清单；唱标字段卡工具行（含「存为模板/管理模板库」——不受阶段锁禁用）整行收起；档案清单对标卡「批量登记」（archive-manual-item 写径）收起；上级平台推送清单勾选禁用 |
| 归档区块「开标归档/完整归档」按钮 | viewOnly 时隐藏（CSV/JSON 导出、指纹复制、清单保留） |
| 监督推送/上级平台推送的推送与配置按钮 | viewOnly 时隐藏（状态与日志留痕保留） |
| 档案移交登记、中标通知书发出、阳光采购推送 | viewOnly 时隐藏（监管数据包导出保留） |
| 底部开标决策栏（区块9） | viewOnly 时不渲染 |

子组件新增 `readOnly` prop：`ArchiveBlock`、`SupervisionPushBlock`、`PlatformPushBlock`、`OpeningFieldConfigCard`（编辑工具行与行内编辑入口不渲染）、`PublicityBanner`。

### 3. 后端硬闸

`apps/api/src/bid/` 新增 `assertBidProjectNotPastRound(prisma, projectId)`：BP 挂 PMI（`projectManagementItemId` 非空）且 `(bp.round ?? 1) < (pmi.currentRound ?? 1)` → 409 `PAST_ROUND_READONLY`「该项目属已完成的历史轮次，仅供查看」；无 PMI 挂载的存量 BP 跳过（无轮次概念）。

接入端点（面板可达且终态下仍可写的；其余 bid 写端点依赖阶段状态机，旧轮恒为 ABORTED/ARCHIVED 终态已天然挡住）：

- `POST /bid/projects/:id/archive-all`（BidService.archiveAll）
- `PUT /bid/projects/:id/opening-field-config`
- `POST /bid/projects/:id/archive-transfer`、`POST /bid/projects/:id/archive-manual-item`
- `POST /bid/projects/:id/award-letter/deliver`、`POST /bid/projects/:id/sunshine-award-result/push`
- `POST /supervision-push/projects/:id/push`
- `PATCH /bid/projects/:id`（updateProject，2026-12-07 稳健性补强：ABORTED「流标重启前修正」的正当窗口仅指当前轮——再采后旧轮行再 PATCH 即污染历史；闸放在 providedAnyField 分支内，全 null PATCH 无实义写入、维持其零查询不变量）

**实施时剔除两项**（2026-12-07 落地细化）：`swap-expert` 不加——终态（ABORTED/ARCHIVED/EVALUATING）已被 `EXPERT_SWAP_LOCKED` 阶段闸双保险拦截，旧轮恒为终态，再加闸是死代码；`platform-push/dispatch` 不加——其条目模型是公告/合同域（`announcement:`/`contract:`/`plan:` 前缀，383 号文法定报送），旧轮流标公告本身仍是可报事项，按轮硬闸会误伤合法报送，且条目解析不走轮次域（前端 viewOnly 已收起旧轮推送入口）。`bond-return`/`bond-ledger` 亦不设闸——流标后退还旧轮供应商保证金是合法收尾业务。

**闸的边界语义**：BP 不存在时静默返回——各调用方自带存在性检查与错误契约（400/404 各异），不由闸代管；无 PMI 挂载的存量 BP 无轮次概念，放行。

### 4. 测试

- 后端：guard 单测（旧轮 409 / 当前轮放行 / 无 PMI 放行 / 无 BP 404）+ 读源码绊线（目标服务方法体内含 guard 调用）。
- 前端：读源码守卫用例——时间轴旧轮卡入口、面板 viewOnly 下修改类入口不渲染、提示条存在；父面板打开路径正确置 viewOnly。

## 边界与不做

- 同轮（当前轮）已完成「开标评标」不在本范围（用户可走既有路径）。
- 旧轮面板保留 WS/轮询刷新（无害，终态数据不再变化）。
- 不改 PMI 侧既有 `PAST_ROUND_READONLY` 闸（附件上传/阶段推进等已覆盖）。
