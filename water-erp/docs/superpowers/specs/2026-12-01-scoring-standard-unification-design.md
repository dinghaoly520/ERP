# 评分标准一体化设计：采购文件编写 × 评分标准编制统一

- 日期：2026-12-01
- 状态：已评审（用户四项裁定：项目侧唯一权威 / 全套同构 / 弹窗直连+草稿落地 / headless hook 共用）
- 前置补丁：`6d43d25ff`（评分标准写入闸扩齐四类型——本设计落地后该写入路径整体退役）

## 1. 背景与问题

采购文件的「综合评分法评审（评）标标准」目前存在**两套互不相通的数据**：

| | 采购文件编写侧 | 项目管理·评分标准编制侧 |
|---|---|---|
| 存储 | `draft.scoringItems`（前端草稿，旧四列 `{factor,score,criteria,note}`） | `BidScoreItem` + `BidScorePoint`（Prisma 权威模型） |
| 形状 | 扁平四列表（评分因素/分值/评分标准/说明） | 五类目（QUALIFICATION/RESPONSIVE/BUSINESS/TECHNICAL/PRICE）+ 评分项（名称/满分/评分细则/评审要点）+ 得分点（名称/满分/客观性/要点） |
| 消费 | 仅导出时注入 docx 表格 | 专家打分矩阵、Σ=100 闸、03 阶段完成闸、模板库、OCR 提取 |
| 入口 | :3005 `/tender-write` 全局台 + 项目弹窗 evaluation 章节 | :3005 项目 03 阶段「评分标准」面板 + 开标确认面板 |

现实代价：同一份评分标准要做两遍（写文件填表 → 03 阶段再录或 OCR 提取碰运气），且两侧可能不一致——文件里的表和评标实际用的标准是两份数据。

2026-11-24 评分必填扩面（`SCORING_REQUIRED_TYPES` 四类型）时写入闸漏改导致三类型静默丢行/丢 AI 结果（已由前置补丁修复），暴露此区域的结构性脆弱。

## 2. 目标与非目标

**目标**

1. `BidScoreItem`/`BidScorePoint` 成为评分标准唯一权威；采购文件编写侧的评分表变为它的编辑视图。
2. 编辑器全套同构：五类目 + 评分项 + 得分点一次录完即是完整可评标的标准，消灭二次录入。
3. docx 评分表从权威数据（项目内）或同构草稿快照（全局台）渲染，模板锚点不动。
4. AI 生成升级为结构化生成（形状与权威模型同构），与模板库、OCR 提取并列为编辑器三入口。
5. 存量旧四列草稿无感迁移。

**非目标（明确不做）**

- `BidScoreItem`/`BidScorePoint`/`ScoreTemplate` 模型改动与数据库迁移（零 schema 变更）。
- 专家门户、开评标执行侧（打分矩阵/评标结果）任何改动。
- docx 模板文件改动（锚点「综合评分法评审标准」表与 `fillScoringStandardTable` 定位逻辑保持）。
- 公告直建轨、平台公告轨。

## 3. 数据权威与流转

### 3.1 快照形状 v2（唯一交换形状）

新增共享类型 `ScoringStandardSnapshot`（落 `packages/shared`，纯类型——草稿、模板、AI、导出四方共用）：

```ts
{
  items: Array<{
    category: 'QUALIFICATION' | 'RESPONSIVE' | 'BUSINESS' | 'TECHNICAL' | 'PRICE';
    name: string;
    maxScore: number;            // 通过性类目恒 0
    scoringCriteria?: string;    // 评分细则（BidScoreItem.scoringCriteria）
    evidenceHint?: string;       // 评审要点（BidScoreItem.evidenceHint）
    points: Array<{              // 得分点（BidScorePoint）
      name: string;
      fullScore: number;
      evidenceHint?: string;
      objective?: boolean;       // 缺省 true
    }>;
  }>;
}
```

- 与 `BidScoreItem`/`BidScorePoint` 一一对应（live 模式直接互转）。
- 与 `ScoreTemplate.payload` 形状兼容：模板项缺 `scoringCriteria`/`evidenceHint`，应用后留空待补（模板模型不动）。
- 草稿键沿用 `draft.scoringItems`（`storage.ts` 的 `STRUCTURED_DRAFT_FIELDS` 已按结构化原样保留，自动随 UserDraft 跨设备同步）。

### 3.2 存量懒迁移

打开评分章节时检测 `draft.scoringItems` 为旧形状（行含 `factor` 键）→ 自动映射为 v2 并回写草稿：

- `factor`→`name`，`parseFloat(score)`→`maxScore`，`criteria`→`scoringCriteria`，`note`（非「/」时）→`evidenceHint`；
- 类目关键词推断：名称含「价格/报价」→PRICE、「商务」→BUSINESS、「资格」→QUALIFICATION、「符合/响应」→RESPONSIVE，其余默认 TECHNICAL；
- 无得分点 → 生成一个默认得分点 `{name: 同评分项名, fullScore: maxScore}`（保证通过完整性校验的最低形态）；
- 迁移纯函数落 `packages/shared`，单测覆盖（含畸形行跳过）。

### 3.3 同步规则（按挂载场景）

| 场景 | 读取 | 写入 |
|---|---|---|
| 项目弹窗（03 阶段打开，有 PMI/round 上下文） | 打开时 `ensureBidProject` + `listScoreItems` 实时载入 | 编辑直接落现有 bid API（`createScoreItem`/`updateScoreItem`/`deleteScoreItem`/`batchCreateScorePoints`），权威实时 |
| 全局台 `/tender-write`（无项目上下文） | 草稿 v2 快照 | 只写草稿；评分区顶部「未关联项目」徽标 + 「带入项目」按钮 |
| 03 阶段「评分标准」面板（现状保留） | 现有载入链路 | 不变（同一编辑器视图） |

**「带入项目」动作**（全局台按钮 / 项目弹窗打开时草稿有标准而 BidScoreItem 为空的引导）：

1. 选 PMI 项目（选择器，按登录人公司隔离）→ `ensureBidProject`；
2. 项目已有评分标准 → 弹三选：**覆盖**（删现有评分项后按快照重建，二次确认）/ **合并**（同名项跳过，其余新建——`@@unique([projectId, name])` 约束下的安全增量）/ **跳过**；
3. 落库后走现有 `ScoreStandardValidator` 完整性校验，不完整项在编辑器内标红提示（不阻断带入，03 完成闸兜底）。

### 3.4 docx 导出渲染

- `ExportTenderWriteDto` 增加可选 `pmiProjectId` + `round`（弹窗导出携带 PMI 项目 id 与轮次；全局台不带）。服务端按 `ensureBidProject` 同口径解析 BidProject——解析不到（该 PMI 尚无 BP）按无项目路径走草稿，不凭空建 BP（与 viewOnly 幽灵 BP 防呆同口径）。
- 服务端渲染输入源优先级：**带 pmiProjectId 且 BP 存在 → 读该项目 BidScoreItem/Points 归一为快照**（权威）；否则 → 读 `answers.scoringItems`（v2 快照直用，旧形状先过迁移函数）。
- 两种来源归一为同一快照形状后走**同一个渲染函数**注进现有模板锚点表：
  - 通过性类目行：分值列=「通过制」；
  - 打分类行：分值列=maxScore；评分标准列=scoringCriteria，得分点以「①点名(满分X)：要点」逐条追加于细则之后；
  - 表尾合计=打分类 Σ 满分（=100）；
  - 说明列=evidenceHint（空则「/」）。
- 导出闸（`tender-write.service.ts` 现行为）升级：`SCORING_REQUIRED_TYPES` 四类型按快照口径校验——打分类 Σ=100（±0.05 容差）且每打分类项 ≥1 得分点；旧形状草稿先迁移再校验。前端 `hasValidScoringRows`/`scoringTotal`（`scoring-items-editor.tsx`、`progress.ts`）同步换 v2 版纯函数。

## 4. 编辑器架构（headless 抽取）

### 4.1 数据层：`useScoreStandardEditor` hook

```
useScoreStandardEditor({ mode: 'live', projectId, round })
useScoreStandardEditor({ mode: 'local', value, onChange })
```

- **live 模式**：载入/增删改走现有 bid API；完整性提示用 shared 纯函数（见 4.2）；写入失败按 `userFacingMessage` 出中文说明。
- **local 模式**（全局台）：纯前端态 + onChange 回调（草稿写入走既有 `updateDraftScoringItems` 通道，写入闸已由前置补丁扩齐四类型）。
- 两模式暴露同一接口：`items`（归一快照）、增删改评分项/得分点、类目合计与三条闸的实时校验结果、busy/错误态。

### 4.2 校验纯函数（shared）

`packages/shared` 新增 `validateScoringSnapshot(snapshot)`：返回 `{ok, problems[]}`，三条规则与 `ScoreStandardValidator` 同口径同文案：

1. 打分类 ΣmaxScore=100（±0.05 容差）；
2. 每个打分类项 ≥1 得分点；
3. 每个打分类项得分点 ΣfullScore=maxScore（双向，±0.05）；通过性类目满分恒 0。

服务端 `ScoreStandardValidator` 保持权威不改动；前端纯函数只做实时提示与 local 模式预检，文案逐字对齐。

### 4.3 视图层：`ScoreStandardEditorView`

- 现 `ScoreStandardEditor`（`apps/web/src/components/projects/score-standard/`）的 UI 原样搬入视图组件：类目分组、得分点展开、增删改、模板库弹窗、OCR 提取审核弹窗、锁定态。
- 数据与动作全部由 hook 注入，组件不再直接调 API。
- 三个挂载点挂同一视图：
  1. 03 阶段「评分标准」面板（live，现状迁移）；
  2. 项目弹窗 evaluation 章节（live，替换现 `ScoringItemsEditor` 位置；`viewOnly`/锁定语义沿用现面板口径）；
  3. 全局台 evaluation 章节（local + 「带入项目」）。
- `viewOnly`（U1 查看模式）与开评标后锁定闸由挂载方计算传入，视图内只呈现。

## 5. AI 能力统一（编辑器工具栏三入口，三场景同款）

1. **模板库**——现有 `ScoreTemplate` 按采购方式/项目类型维度过滤（现能力平移）。
2. **AI 按项目生成**（新）：
   - 新端点（`ai` 模块）`POST /ai/scoring-standard-generate`：入参=文档类型/采购方式/项目名称/采购需求文本（弹窗场景从 PMI 采购需求章节取，全局台从草稿对应字段取）；
   - LLM 结构化输出（形状=快照），经 `LlmOutputValidator` + 服务端 `validateScoringSnapshot` 双重校验（Σ=100 不合则自动重试修正，上限内失败即明确报错不静默）；
   - 返回快照 → 前端**预览确认**（ diff 展示：新增项/改动项）→ 确认后写入 live（API）或草稿（local）；
   - 现有四列文本生成通路（`tender-field-generate` 的 `scoringItems` fieldKey + `parseScoringTextToItems`）退役。
3. **OCR 提取**——现有 `extractAllScorePoints`（`scorePointExtractor`）平移进视图工具栏，仅在挂载方提供附件源时显示（弹窗/03 面板有采购文件附件；全局台无源不显示）。

## 6. 一致性与闸门

- **编辑锁定**：开评标开始后锁定（复用现面板 stage 闸合成）；`viewOnly` 同口径。
- **盖章版一致性提示**（不硬拦）：导出成功时前端把 `Date.now()` 记为该项目「采购文件导出时间」；03 面板对比 BidScoreItem 最近更新时间晚于导出时间 → 显示「评分标准已变更，请重新导出采购文件并更新盖章版」。简化口径，不引入指纹哈希。
- **前置章节闸**：evaluation 章节仍置于采购需求之后（`tenderSectionPrereq` 不变）；完整性即 BidScoreItem 完整性，与 03 完成闸（`assertScoreStandardComplete`）天然一致——消除「文件有表但 BidScoreItem 空」错位。
- **导出闸**：见 3.4；服务端对旧形状的兼容迁移保留至存量草稿消化期结束（后续清理项，不在本专项）。

## 7. 退役清单

| 对象 | 处置 |
|---|---|
| `scoring-items-editor.tsx`（ScoringItemsEditor/parseScoringTextToItems/scoringTotal/hasValidScoringRows） | 删除；消费方（tender-section-editor、progress.ts、page.tsx 导出闸提示）换 v2 纯函数与新视图 |
| `tender-section-editor.tsx` 的 `handleScoringAiGenerate`（四列文本通路） | 删除，换新视图三入口 |
| `updateDraftScoringItems`（page.tsx / tender-write-modal.tsx） | 保留（local 模式写入通道），形状参数改 v2 快照 |
| `SCORING_REQUIRED_TYPES`/`isScoringRequiredType` | 保留不动 |

## 8. 测试与验收

- **shared 纯函数单测**：`validateScoringSnapshot` 三闸（正/反例、容差边界）；旧→v2 迁移映射（含畸形行、类目推断、默认得分点）。
- **AI 生成端点单测**：mock LLM 输出形状校验、Σ≠100 重试修正、失败明确报错。
- **导出渲染单测**：BidScoreItem→快照归一；v2/旧形状草稿→归一；docx 表格数据（通过制/合计/得分点拼接）。
- **既有闸回归**：`score-standard-gate.spec.ts`、导出闸、专家打分矩阵 e2e 不动必须仍绿。
- **验收路径**（手动）：① 全局台选谈判/邀请招标/公开招标 → 添加评分因素/AI 生成/模板库/带入项目全链路；② 项目弹窗编辑 → 03 面板与专家侧同源可见；③ 旧草稿打开评分章节自动迁移无感；④ 四类型导出 docx 评分表与屏上数据一致。

## 9. 实施提示（非计划）

落地顺序建议：shared 类型+纯函数 → hook 抽取与 03 面板迁移（行为不变）→ 弹窗/全局台换装 → AI 结构化生成 → 导出渲染与闸 → 退役清理。每步独立可验证、可提交；详细任务拆分由实施计划（writing-plans）承担。
