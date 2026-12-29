# 项目管理 AI 辅助质量强化设计（AI 权威化 + 改写事实保全）

- 日期：2026-12-29
- 状态：已与用户对齐方向（本文件为定稿 spec）
- 范围：`apps/api/src/project-management/`（后端为主）+ `apps/web` 采购文件编辑器润色面板（一处小改）

## 1. 背景与裁定

用户对系统 AI 能力的总体痛点：幻觉、生成质量不佳、生成内容不匹配、AI 生成/优化模糊不清。本次从项目管理（PMI）的 AI 辅助功能入手。

**2026-12-29 用户裁定（本设计的根本约束）：**

1. **不允许纯正则提取**——PMI 提取链路里所有纯正则/正则优先/正则兜底都要翻转为 AI 能力参与；
2. **必须以 AI 生成的结果为准**——不拿机械规则结果顶替或覆盖 AI 产出；
3. **原文拾取不到或原文有错时，授权 AI 依据上下文构建最可能值**——这是系统 AI 优势的体现，禁止照抄明显错误的原文值。

与「构建授权」并行的边界：**改写类**（润色/优化/摘要）仍须保事实——提取是「把事实拿出来（可以构建）」，改写是「把文字改好（不该动事实）」。两者不矛盾。

前期讨论中「引用核验不过则弃用不写」的方案已被上述裁定推翻：提取值不做「必须在原文中出现」的机械闸，改为 provenance 透明留痕。

## 2. 现状盘点（13 处正则提取）

| # | 面 | 正则来源 | 所在流程 | 写入去向 |
|---|---|---|---|---|
| 1 | 立项字段提取 | `extractInitiationFieldsFromText`（service 私有） | `POST /project-management/extract-initiation`（创建向导第一步，`@PmiPending` 契约） | 同步返回 fields，表单确认后建项 |
| 2 | 立项时间回填 | 同上 | INITIATION 阶段补传附件（后台） | `initiationDate`（仅空值回填） |
| 3 | 招标/投标单位 | `extractBiddingUnitsFromText` | AWARD_DECISION / BID_EVALUATION 阶段附件（后台） | `biddingUnits` |
| 4 | 中标供应商（定标审批表） | `extractAwardedSupplierFromAwardTable` | AWARD_DECISION 阶段附件（后台） | `awardedSupplier` |
| 5 | 中标供应商（中标通知书） | `extractAwardedSupplierFromText` | 文件名含「中标/通知书」（后台） | `awardedSupplier` |
| 6 | 专家信息 | `extractExpertInfoFromText` | EXPERT_SELECTION 抽取结果单（后台） | `expertInfo` |
| 7 | 项目概况（自动路径） | `extractProjectOverviewFromText` 正则优先、AI 兜底 | TENDER_DOCUMENT 阶段附件（后台） | `projectOverview` |
| 8 | 开标时间（自动路径） | `extractBidOpeningTimeFromText`（service 私有）正则优先、无 AI 兜底 | 同上 | `bidOpeningTime`（含 BidProject 联动） |
| 9 | 项目概况（API） | 同 #7；手动「AI 提取」AI 优先但落空回退正则 | `POST :id/extract-tender-fields`（含 dryRun 变更弹窗预填） | `projectOverview` |
| 10 | 开标时间（API） | 同 #8，正则优先 → AI 兜底 | 同上 | `bidOpeningTime` |
| 11 | 合同编号/金额兜底 | `extractContractNumberFromText` / `extractContractAmountFromText` | 合同阶段附件：AI 失败后的回退 | 仅日志（写入已停，待合同校验确认） |
| 12 | 合同供应商 | `extractAwardedSupplierFromContract` / `FromText` 纯正则（注释明言「沿用正则」） | 同上 | 仅日志 |
| 13 | 公告核对供应商 | `extractAwardedSupplierFromText` 纯正则 | `checkSupplierChange`（公告向导「核对供应商」，只读 API） | 不写库，返回对比结果 |

已合规无需改动：历史导入 `runImportExtract`（LLM 失败→回退人工填写，无正则）；公告字段 `aiExtractAnnouncementField`/`parseAnnouncementFields`（AI 直提）；手工字段识别 `aiIdentifyField`（AI 候选+置信度）。`capOverviewLength` 是长度闸（输出契约）不是提取，保留。

## 3. 设计

### 3.1 统一提取机制（新建）

**`apps/api/src/project-management/prompts/extraction.prompt.ts`**

- `CONSTRUCTION_RULE`：构建授权规则段，所有提取提示词共用——
  - 原文无法直接拾取、或原文有明显错误（OCR 乱码、错别字、格式残缺、日期缺年份等）时，依据上下文推理构建最可能值，并在 `provenance` 说明依据；
  - 禁止照抄明显错误的原文值；确实无从判断时该字段输出 null（不编造无依据值）。
- `extractFieldsPrompt(fieldSpecs, context?)`：按字段规格组提示词——每个字段给名称、类型（string/date/number/text）、取值要点、示例；输出契约统一：

```json
{
  "fields": {
    "<字段名>": {
      "value": "…",
      "provenance": "verbatim | normalized | inferred",
      "quote": "原文连续片段（verbatim 时必填，逐字摘录 15-50 字）",
      "note": "归一方式或构建依据（normalized/inferred 时必填，一句话）"
    }
  }
}
```

**`apps/api/src/project-management/ai-field-extract.service.ts`**（新 provider，注册进 ProjectManagementModule）

- `extractFieldsWithAi(text, fieldSpecs, opts): Promise<Record<string, ExtractedField>>`
  - 走 `LlmService.chatJson`（沿用并发信号量/重试/超时基建）；
  - `LlmOutputValidator` 强校验：value 类型、provenance 枚举白名单、verbatim 必带 quote、日期字段可解析、数值字段 `Number.isFinite`、长度上限；quote/note 缺失按 provenance 规则判错；
  - **自修复重试一次**：校验错误清单回喂模型（附上一次原始输出）重试；仍不过→该字段置 null、错误进日志；
  - 空值约束沿用各字段现有口径（如合同「无则 null」）。
- 提取结果（含 provenance）由调用方落 `aiProvenance.extractedFields`（形状：`{ [attachmentId 或阶段键]: { [字段名]: { provenance, quote?, note?, at } } }`，Json 载荷，合并写不改既有键）。**本批只落库+日志，UI 标记下一批。**

### 3.2 13 处翻转

全部改调 `extractFieldsWithAi`，正则调用删除：

- **#1/#2 立项**：一次调用提齐立项字段集（事项名称/立项事由/供方要求/预算/类别/方式/立项时间等，即 `extractInitiationFieldsFromText` 现返回的字段集）；#2 保持「仅空值回填」与本地零点补 `T00:00:00` 口径。
- **#3–#6 阶段附件**：按阶段一次调用提齐该阶段字段（定标/评标：biddingUnits+awardedSupplier 合并一提；专家抽取：expertInfo），文件名路由条件（定标/中标/抽取结果单）保留作为「提哪些字段」的上下文传入提示词，不再作为正则分支。
- **#7–#10 采购文件**：概况与开标时间恒 AI 优先；#8/#10 提取后仍过 `aiNormalizeBidOpeningTime` 归一；#7/#9 概况免二次抛光的口径不变（AI 直出即干净）；`capOverviewLength` 终极闸保留。
- **#11/#12 合同**：编号/金额/支付履约/供应商并入同一次 AI 调用（原来分两段），AI 失败→自修复重试→仍败置空，**正则兜底删除**；文件名括号编号优先的既有口径保留（归档命名规范是事实来源，非正则猜测）。
- **#13 核对供应商**：AI 提取 + provenance，返回体加 `provenance/quote/note` 字段（本批只加返回体；公告向导前端的依据展示随下一批 provenance UI 一并做）；「未能提取」文案保留。

**防复活绊线**：`docx/field-extractor.ts` 中被删调用点的纯提取函数（`extractBiddingUnitsFromText`、`extractAwardedSupplierFromText`、`extractAwardedSupplierFromAwardTable`、`extractAwardedSupplierFromContract`、`extractContractNumberFromText`、`extractContractAmountFromText`、`extractExpertInfoFromText`、`extractProjectOverviewFromText`）连同实现删除（`capOverviewLength` 保留）；service 私有 `extractInitiationFieldsFromText`、`extractBidOpeningTimeFromText` 删除。新增读源码用例守「project-management 模块内不再 import/定义这些提取函数」。

### 3.3 C 类：改写事实保全（四处）

**`prompts/common.prompt.ts`**——`FACT_PRESERVATION_RULE` 共用规则段：

> 保留原文全部数字、日期、金额、百分比、编号、单位与专有名词，除非修改要求明确指向该项；不得新增原文没有的事实（数字、名称、条款、承诺）；输出长度与原文相当（超出 50% 须有明确理由）；只改表达，不改事实。

接入：`aiPolishAttachmentSelection`（选中段润色）、`aiMinimalPolish`（概况抛光）、`optimizeInitiationFields`（立项理由优化）、`generateProjectSummary`（项目摘要）。

**漂移检测（程序算，管形状不管真假）**：新建 `ai-fact-drift.util.ts`——`factTokens(text)`（数字串/日期/金额/百分比/字母数字编号 ≥4 位）+ `factDrift(original, revised)`（集合差：lost/added）。`aiPolishAttachmentSelection` 返回体加 `{ drift, lengthRatio }`；摘要在服务端自检：输出丢了输入里的关键数字 token → 重试一次，仍丢 → 照用但日志记。

### 3.4 前端（一处小改）

`apps/web/src/components/projects/tender-file-editor-modal.tsx` 润色 diff 相位：顶部加事实漂移警示条——`drift.lost/added` 非空时红条列出「原文 30 → 改后 3」式对照并提示「请核对数字与日期是否为有意修改」；为空不渲染。样式走 cgzxui 既有警示条（`.reason-card warning` 同族）。

## 4. 性能与错误处理

- 翻转后的提取都在既有异步契约内：上传后台任务 / `@PmiPending` 202+轮询 / `checkSupplierChange` 同步 API（单次调用，60s 超时档）——界面不阻塞；
- LLM 并发信号量（`LLM_MAX_CONCURRENCY`）兜上传高峰；阶段字段合并单次调用控制调用量（原来 2–3 段的正则逻辑并成 1 次调用）；
- AI 失败/校验不过的终态=字段置 null + 日志（含 provenance 缺失原因），不再出现正则假值；
- OCR 文本质量差的文件由构建授权 + inferred 留痕覆盖，事后可从 `aiProvenance` 追查。

## 5. 测试策略

1. `ai-field-extract.service.spec.ts`：mock LlmService——正常提取/校验失败触发自修复重试（断言第二次调用带错误清单）/仍败置空/provenance 白名单；
2. `ai-fact-drift.util.spec.ts`：token 化（全半角、日期两种写法同 token）、集合差、长度比；
3. 翻转点 spec（改造 `project-management.service.spec.ts` / `stage-attachment-extraction.spec.ts` 等既有用例）：断言走 `extractFieldsWithAi`、正则函数不再被调；
4. 读源码绊线：模块内无纯正则提取函数引用；
5. 提示词约束断言：`CONSTRUCTION_RULE`/`FACT_PRESERVATION_RULE` 出现在对应提示词组;
6. 前端 `tender-file-editor-modal` 漂移警示条读源码用例（drift 非空渲染、为空不渲染）。

## 6. 不做（本批范围外）

- 提取字段 provenance 的 UI 标记（「AI 摘录/归一/构建」小标）——下一批，本批先落数据；
- 采购文件草稿生成（tender-draft 问卷→文书链）的强化——形态不同另批；
- `aiIdentifyField` 候选列表的原文依据展示增强（已带 location/confidence，够用）；
- LlmOutputValidator 全局自修复环（本批只在 PMI 提取链内做，验证成熟后再推广）。

## 7. 部署注意

- 纯后端+一处前端改动，无迁移、无新依赖；接口与 :3005 同批部署即可；
- 上线后上传类提取的 LLM 调用量上升（原来零成本的正则路径变为 AI 调用），关注 `LLM_MAX_CONCURRENCY` 与 DeepSeek 用量。
