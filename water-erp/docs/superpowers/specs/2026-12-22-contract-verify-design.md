# 合同步骤改造——「合同编制」改「合同校验」：AI 判定签字盖章终版＋双方单位核对，确认后写入

- 日期：2026-12-22
- 状态：设计定稿（用户裁定：不通过=重试＋人工兜底留痕；结构化合同弹窗彻底下线；确认写入=三字段）
- 范围：`apps/api`（project-management 域）＋ `apps/web`（项目详情）。**含后端改动**（新端点＋完成闸＋关自动写入）。

## 1. 现状与问题

- CONTRACT 步骤卡快捷入口「合同编制」（`project-stage-timeline.tsx:93` 标签；`project-detail-panel.tsx:1906` 打开 `ContractStageModal` 结构化弹窗：草拟→一致性校验→内审→签署→履行→验收）——实际不用；
- 上传合同文件到 CONTRACT 步骤即 LLM 提取并**自动写入**基本信息（`project-management.service.ts:2290-2340`：合同编号/合同金额/支付及履约内容，评审表分流）——用户要求改为**确认后写入**；
- 无签字盖章终版判定、无双方单位核对、完成步骤无闸。

## 2. 后端

### 2.1 新端点（ProjectManagementController，`@Roles('leader','admin','staff')` 与既有同款）

1. **`POST /project-management/:id/contract-verify`** body `{ masterAttachmentId: string }`（round 取项目 currentRound）：
   - 校验：附件存在、属本项目当前轮 CONTRACT 步骤（`ProjectStageAttachment` 经 Attachment 归属核对）；
   - 取文本：`resolveLocalAttachmentPath` → 既有文档解析（与 analyze 同链；扫描件走 OCR）；
   - **单次 LLM 判定**（`llm.chatJson`，temperature 0.1，60s/1 次重试）：输出
     `{ signedSealed: bool, signedSealedEvidence: string, partyA: string|null, partyB: string|null, contractNumber: string|null, contractAmount: number|null, paymentPerformance: string|null }`
     ——判定「是否签字盖章版最终合同」（依据：文中签字/盖章/骑缝章描述、OCR 可见的签章迹象、落款处双方名称）；提取甲方（采购人/发包方）与乙方（供应商/中标人/承包方）全称；
   - 比对：`partyAExpected`=项目 `companyName`、`partyBExpected`=`awardedSupplier`（顿号多名时含子串即过）；产出三项判定 `signedSealedOk / partyAOk / partyBOk`；
   - 落痕：SystemConfig 键 `pmi:contract-verify:<pmiId>:r<round>` = `{ status: 'verified-pass' | 'verified-fail', result: {...}, masterAttachmentId, verifiedAt, verifiedBy }`（verified-pass 仅当三项全过；失败不写基本信息）；
   - 返回判定结果＋期望值对照。
2. **`POST /project-management/:id/contract-verify/confirm`** body `{ contractNumber?, contractAmount?, paymentPerformance? }`：
   - 前置：当前轮 verdict `status==='verified-pass'`（否则 409 `CONTRACT_VERIFY_NOT_PASSED`）；
   - 写入三字段（仅传且非空的；`contractAmount` number）＋ verdict 置 `status:'confirmed'`、记确认人与时刻＋AuditLog（`CONTRACT_VERIFY_CONFIRM`）。
3. **`POST /project-management/:id/contract-verify/manual-pass`** body `{ reason: string }`（trim 后非空，≤200 字）：
   - verdict 置 `status:'manual-passed'`＋reason＋操作人＋AuditLog（`CONTRACT_VERIFY_MANUAL_PASS`）——AI 误判的人工兜底。
4. **`GET /project-management/:id/contract-verify`**：回当前轮 verdict（弹窗回显/闸态显示）。

### 2.2 完成闸

`updateStage` 对 `stageKey==='CONTRACT'` 且目标动作是完成（status→COMPLETED）时：读当前轮 verdict，`status ∈ {confirmed, manual-passed}` 才放行，否则 409 `CONTRACT_VERIFY_REQUIRED`（文案指路「合同校验」）。补录/历史导入路径（`allowIncomplete`+importedAt）不受此闸。

### 2.3 关自动写入

`extractStageAttachmentFields` 的合同提取块（:2290-2340）：stageKey=CONTRACT 时**不再写** `updateData`（三字段），只留日志「已提取、待合同校验确认后写入」——评审表/审批表同样停（同属 CONTRACT 步骤附件）。其他阶段不动。

## 3. 前端（apps/web）

### 3.1 入口与下线

- `project-stage-timeline.tsx:93`：`CONTRACT: '合同编制'` → `'合同校验'`；
- `project-detail-panel.tsx:1906`：CONTRACT 分支改开新 `ContractVerifyDialog`；删除 `ContractStageModal` 的 import/state/挂载（:68/:3417 一带）；组件文件无他引则删；
- 步骤描述（:2478 CONTRACT 分支文案）改为「请上传合同文件后点击流程卡『合同校验』：AI 判定签字盖章终版并核对双方单位，确认后写入合同信息」。

### 3.2 ContractVerifyDialog（新组件，向导壳同款近全屏或 A 版大弹窗——与通知书壳一致形态）

1. **文件选择**：列当前轮 CONTRACT 步骤附件（名称/时间），单选「合同正本」（radio）；无附件时提示先经步骤上传区上传；「附件」无需标记（仅正本参与校验）。
2. **校验中/结果**：三项判定逐条显示（签字盖章终版／甲方=自身单位〔期望值vs实取〕／乙方=中标人）＋证据摘要＋提取的三字段（可编辑文本域，作为确认写入值）。
3. **动作**：
   - 三项全过 → 主按钮「确认并写入基本信息」（调 confirm，成功 toast＋刷新项目）；
   - 有不过 → 「重新校验」（换文件/重跑）＋「人工确认通过」（必填理由，调 manual-pass，留痕提示）；
   - 已 confirmed/manual-passed 再入：显示既有结论与写入状态，可重新校验（重跑覆盖 verdict，confirm 后再写需重确认）。
4. **完成闸镜像**：CONTRACT 步骤「标记本阶段完成」按钮在 verdict 未过时禁用，title 指路「请先完成合同校验」。

## 4. 不改

- 附件上传链本身（PmiStageUploadService 落盘/挂步骤）；`awardedSupplier` 写入链（中标链路）；其他阶段提取写入；ContractStageModal 的一致性校验等逻辑随文件下线一并移除（无消费方）。

## 5. 边界

| 情形 | 行为 |
|---|---|
| 正本读不出文本（解析失败） | 500 语义错误提示「文件解析失败，请确认上传的是合同文件」 |
| LLM 不可用/超时 | 503 降级提示可重试（不写 verdict） |
| 乙方多名（顿号） | 实取名含任一期望名即过 |
| 单位名含「（）」注记差异 | 比对前剥全半角括号注记再比 |
| 重新校验 | 覆盖 verdict（confirmed 状态回 verified-*，需重新确认） |
| 流标重采 | verdict 按轮键隔离；新轮需重新校验 |

## 6. 测试

- 后端：updateStage 完成闸单测（无 verdict/未过 409；confirmed/manual-passed 放行）；提取块不再写入（stageKey=CONTRACT 时 updateData 为空）；confirm 前置闸。
- 前端：读源码绊线——入口标签「合同校验」、ContractStageModal 零挂载、完成闸镜像、confirm/manual-pass 调用接线。

## 7. 部署

API 与 web 同批部署（旧门户配新接口：校验按钮 404；新门户配旧接口：闸缺失——均不破坏数据）。
