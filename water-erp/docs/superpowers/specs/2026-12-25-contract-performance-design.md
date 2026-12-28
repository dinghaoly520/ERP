# 合同履约管理设计（2026-12-25）

## 背景与目标

合同步骤（CONTRACT）现有「合同校验」流程卡（2026-12-22 spec `2026-12-22-contract-verify-design.md`：选正本→AI 三项判定→确认写入）。本设计新增「**合同履约**」：**合同校验的 AI 判定顺带拆分履约条款**为逐条节点提案，经办核对生成后到期提醒、逐条确认完成，全部完成才放行合同步骤完成——补齐 GB/T 43711 7.6 合同履行管理的执行闭环。

## 用户裁定（2026-12-25）

1. **拆分在 AI 校验时进行**（修订：不再是履约弹窗里的独立 AI 入口）——合同校验的模型判定一次产出三项判定 + 履约节点提案。
2. **AI 提案 + 人工核对**：提案存入校验结论，「合同履约」按钮进入核对表，经办可改内容/改时间/删/增，「确认生成」才落库（资格条款流同款先例）。
3. **合同不存在履约内容或拆分失败 → 不生成「合同履约」按钮，也无完成闸**：校验通过即可点击完成步骤（按钮出现条件=提案有节点；**终审 I-2/M-g 修订**：提案有节点**或**已生成节点，且校验结论为 confirmed/manual-passed，详见 §前端）。人工兜底（manual-passed）分两形：**从未校验直接人工通过**（无模型判定）→ 无提案无按钮；**verified-* 后人工通过** → 保留既有拆分提案（不丢 AI 工作，生成仍需经办在核对表主动确认）。（2026-12-25 Task 1 评审修订：原「manual-passed 一律无提案」的枚举与本条前半句「按钮出现条件=提案有节点」自相矛盾，取唯一自洽读法。）
4. **有节点才卡**：已生成节点存在 `pending` → 不可完成步骤；exception 视同已处置；豁免口（note 理由留痕）。
5. **临期 + 逾期重复提醒**：到期日前 1 天 + 到期日当天各一条；逾期后每 7 天一条直至确认。marker 去重。
6. **通知只发项目创建人**（`resolveProjectCreatorId`；解析失败不发送不占坑，绝不按角色广播）。

## 总体流程

```
合同校验：选正本 → AI 一次校验（两次模型调用：三项判定 + 履约条款拆分提案）
  ↓ 结论落 SystemConfig（含 performanceNodes 提案 / performanceSplit: ok|none|failed）
确认写入（校验既有动作，不含履约；同事务建合同行，面板随之重读合同台账）
  ↓ 提案有节点或已生成节点、且校验已确认写入（confirmed/manual-passed）→ 流程卡出现「合同履约」按钮；否则 → 无按钮无闸
「合同履约」弹窗：核对表（改/删/增/补锚不明日期）→ 确认生成（落 ContractFulfillment）
  ↓ 履约期：到期提醒（只发创建人）→ 逐条「已完成」
  ↓ 全部完成 → 「完成该步骤」放行（与校验闸并存）
```

## 数据模型（零新建表）

复用 `ContractFulfillment`（C3 台账，端点已在）：

- `type` 新增值 **`milestone`**（通用履约节点；String 列无迁移）。AI 归类优先 delivery/payment/acceptance，归不上落 milestone；前端类型标签表补「履约节点」。
- AI 来源留痕：SystemConfig 键 `contract_perf_source:<contractId>`（提示词版本、正本 attachmentId、生成时刻）。
- 排序沿用 createdAt；`dueDate` 可空（无期限节点仅做清单勾完成，不提醒）。
- `ContractVerifyRecord` 扩展（SystemConfig JSON 内，无迁移）：`performanceNodes: Array<{type,title,dueDate?,anchorKnown,原文依据}>`、`performanceSplit: 'ok'|'none'|'failed'`。

## AI 判定（verifyContract 扩展，校验流程内两次模型调用）

- **两次调用**（终审 M-i 修订措辞）：三项判定沿用既有的首尾截取输入（首 7k + 尾 5k 字）；履约条款拆分另送全文前 30k 字——一次调用会漏正文中的履约条款。
- 提示词在既有三项判定基础上并出履约节点拆分：逐条含 类型（delivery/payment/acceptance/milestone）、内容（以合同原文为基底，禁概括改写）、绝对到期日或空、`anchorKnown`（相对期限以合同签订时间换算；锚不明如「验收合格后12个月」置 false 交人工补）。
- **拆分失败不拖垮校验**：三项判定正常、`performanceSplit:'failed'`（拆分部分解析失败/模型未按格式回）——按钮不出现、无闸，语义同「无履约」。
- 重新校验整体覆盖结论（既有语义）：提案随之覆盖；**已生成节点不受重新校验影响**（提案仅用于首次生成——「确认生成」仅当该合同尚无 fulfillments 时可用，防重拆清掉已完成进度；追加走手动新增）。
- 模型不可用 503、读不出文本 500（既有口径，整体失败不写结论）。

## API（contract 模块）

| 端点 | 语义 |
|---|---|
| `POST /contract/:id/fulfillments/batch` | 核对后的批量生成（一次事务；复用 addFulfillment 字段校验；仅当该合同无既有 fulfillments） |
| 既有 `POST /contract/:id/fulfillments` / `/:fid` | 手动增改、点已完成（doneDate+操作人）、重开、异常——复用 |

确认节点完成时消解该合同的到期通知（`resolveActionable` 按深链前缀）。

## 完成闸（updateStage CONTRACT→COMPLETED）

- 查该 PMI 关联合同（`Contract.projectManagementItemId`，status 非 terminated）的 fulfillments：存在 `pending` >0 → 409 `CONTRACT_PERFORMANCE_PENDING`（文案列剩余条数与最近到期日，指路「合同履约」）。
- 无 fulfillments → 放行（裁定 3/4 自动成立）；exception 不计。
- 豁免口：`waiveArchiveGate` 同款——显式豁免 + note 理由留痕。
- 既有合同校验闸（confirmed/manual-passed）不变，两闸并存。

## 提醒调度（scheduler）

每日 **08:35** 扫描：

- 范围：fulfillments `pending` + `dueDate` 非空 + 合同 status ∈ {signed, performing, accepted} + 所属 PMI `ACTIVE`。
- 分档：`pre`（到期前 1 天）、`due`（当日）、`overdue:<weekN>`（逾期第 N 个 7 天）。marker 键 `contract_perf_remind:<fid>:<档>` 一档一条；`pre` 错过不补（当日才扫到只发 due）。
- 通知类型 `CONTRACT_PERFORMANCE_DUE`（registry：actionable、受众 PROJECT_CREATOR、in_app）；深链 `/projects?projectId=<PMI>`（**不带** `&tab=contract`——resolveActionable 为 link 精确匹配，发送与消解两侧必须逐字一致；2026-12-25 Task 2 评审前裁定，对齐开标移交/保证金提醒先例）；确认/删除节点时按该合同维度消解；重开不消解（会清掉其他节点的在途提醒）。

## 前端（:3005 合同步骤面板）

- 流程卡「**合同履约**」按钮：出现条件 = 提案有节点**或**已生成节点，且校验结论为 confirmed/manual-passed；verified-pass（未确认）不出——点进去是尚无合同死胡同（终审 I-2/M-g 修订：确认写入同事务才建合同行；已生成节点=未终止合同任一 fulfillments>0）。无提案且未生成（none/failed/从未校验的 manual-passed/未校验）不出按钮、无闸；verified-\* 后人工通过保留提案（裁定 3 修订版）。
- 合同校验「确认写入」后（`onConfirmed`）除刷新项目外重读合同台账——确认写入同事务才建合同行，不重读则面板开着时看不到、弹窗恒显「尚无合同记录」（终审 I-1）。
- **未生成**（有提案、无 fulfillments）：弹窗 z-600 展示核对表（类型/内容/到期日可编辑、删行、手动加行、`anchorKnown:false` 高亮补日期）→「确认生成」调 batch。
- **已生成**：节点列表（待履约/已完成/逾期/异常徽章 + 到期日 + 类型）+ 进度 n/m + 操作：已完成（备注非必填）、重新打开（步骤完成前）、编辑、删除、手动新增。
- 「完成该步骤」disabled 条件并入 `performancePending`（与 `contractVerifyRequired` 并列，title 提示剩余条数）。

## 不做的（YAGNI）

- 供应商侧履约上报/凭证强制上传（`proofAssetId` 字段在，后续再开）。
- 履约金额对账（付款节点 amount 仅记录展示）。
- 无提案时的手动建节点入口（要跟踪的合同让校验拆出来；确需手动的另票）。

## 验证

- 单测：AI 判定并出提案的解析/锚点换算/拆分失败降级（不拖垮三项判定）；batch 仅无节点时可生成；完成闸（有节点才卡/exception 不计/豁免）；调度分档与 marker 去重；通知只发创建人。
- 前端读源码守卫：按钮出现条件绑定 performanceNodes 或已生成节点、且校验通过（confirmed/manual-passed）、确认写入后重读台账、已生成后无 AI 入口、完成按钮 disabled 含 performancePending。
