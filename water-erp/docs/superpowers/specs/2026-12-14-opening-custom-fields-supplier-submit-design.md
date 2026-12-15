# 附加唱标项供应商投递填报与加密自动唱标设计文档

> 日期：2026-12-14  
> 范围：`@water-erp/ukey` · `apps/api` · `apps/web (:3005)` · `apps/supplier-portal-next (:3004)` · `apps/bid-portal (:3007)`  
> 前置规格：`water-erp/docs/superpowers/specs/2026-12-14-opening-field-config-redesign-design.md`

---

## 1. 背景与目标

### 1.1 现状问题
此前唱标字段配置（A-113）将附加唱标项（`customFields`）定位为「开标后由主持人在 `:3007` 开标大厅翻看投标文件手工录入」：
1. 供应商投递页（`:3004`）的 `dual-v3` 信封结构只密封 `price` / `deliveryPeriod` / `qualityCommitment` 三个固定字段，不会展示或采集项目配置的附加唱标项；
2. 唱标字段配置入口仅位于「开标确认」面板，经办人往往在供应商投递之后才进入该面板，如果期望附加项由供应商在投递时结构化填报，存在明显的入口靠后与时序错位；
3. 现网 `dual-v3` 供应商解密即自动生成状态为「待供应商确认」的开标记录，若供应商在主持人补录附加项前抢先确认，记录会立即锁死，导致附加项实际无法写入。

### 1.2 目标
1. **供应商投递填报**：项目配置的全部附加唱标项在 `:3004` 投递页动态渲染，支持草稿暂存（本地 + 服务端）与提交前强校验。
2. **双信封防篡改承诺**：附加唱标项随 `V3Fields` 一起经供应商 U 盾加密封装并纳入 `fieldsCommit`，开标前服务端零明文可见；开标解密验签通过后自动写入 `SupplierBidSubmission.customFields` 与 `BidOpeningRecord.customFields`。
3. **开标只读自动公布**：在 `:3007` 开标大厅，来自 `dual-v3` 加密承诺的附加唱标项与报价 / 工期 / 质量承诺同口径展示于「来自加密承诺 · 自动公布」只读区，主持人不可修改（仅保留「保证金」补充判定）；对升级前已投递的存量标书自动回退允许主持人补录。
4. **入口前移与首投即锁**：在 `:3005` 项目管理 03「采购文件」步骤前移配置入口（开标确认面板保留同源入口）；一旦项目出现首家已提交投标（`SupplierBidSubmission.status = 'submitted'`）或进入 `OPENING` 及后续阶段，立即锁定唱标字段配置；并用配置指纹防住「供应商开着旧页签期间经办人新增字段」的陈旧提交竞态。

### 1.3 非目标（Non-Goals）
- 不新建 `dual-v4` 信封版本：复用 `dual-v3` 外层信封与 `canonicalJson` 递归哈希机制，保证无附加项项目与存量标书 100% 向后兼容。
- 不改变供应商门户对法定 4 项（报价 / 工期 / 质量承诺 / 保证金）的既有标签与校验规则（保持零漂移）。
- 不改造 `confirmOpening` 对「保证金判定（`bondStatus`）」是否允许空确认的既有门控（另案评估，不混入本改造）。
- 不在 03「采购文件」完成向导（`OfficialTenderWizard`）中增加强制拦截步骤（默认 4 项项目保持零额外阻力）。
- 不做「供应商填报 vs 主持人录入」二元字段来源开关（用户已裁定：全部由供应商填报，解密后只读公布）。

---

## 2. 方案对比与决策记录

### 2.1 方案选型（用户已裁定）
- **整体定位**：在三种方向（1 维持主持人手录补竞态 / 2 维持手录前移锁定 / 3 供应商投递填报 + 解密自动唱标）中，用户选定 **方案 3**。
- **配置入口与锁定时点**：用户选定 **方案 A**——在 03「采购文件」增加配置入口（开标确认面板保留同步入口），**出现首家已提交投标（`status='submitted'`）或进入开标阶段即锁定**（0 家投递或全部撤回后仍允许调整）。
- **开标大厅可编辑性**：用户选定 **选项 1**——全部附加唱标项均由供应商投递时填报并进入加密承诺，解密后在 `:3007` 只读公布、主持人不可修改；升级前已投递且信封不含 `customFields` 的存量标书回退允许主持人补充。

### 2.2 协议演进方式（本设计方案选择）
- **选定方案：扩展 `dual-v3` 内部 `V3Fields` 可选属性 `customFields?: Record<string, string>` + 服务端配置指纹 `openingFieldConfigHash`**
  - 理由：`packages/ukey/src/canonical.ts` 的 `canonicalJson()` 本身支持任意嵌套对象递归键排序，外层 `DualV3Envelope` 结构、`validateV3Envelope()`、`reupload-v3` 与 `fieldsCommit` 算法均无需破坏性升版；无附加项时省略 `customFields` 键，与历史 `dual-v3` 信封逐字节一致。
- **舍弃方案：升级为 `dual-v4` 新信封版本**
  - 舍弃理由：需要全链路复制 `submitBid` / `reupload` / `decryptUpload` / `opening-confirm` 轨道分派逻辑，增大回归风险且无额外密码学收益。

---

## 3. 全局约束与不变量

1. **盲投保密性不变量**：`dual-v3` 提交成功后，数据库不得在开标解密前残留供应商草稿明文 `customFields`（提交事务内强制清空为 `Prisma.JsonNull`）。
2. **存量逐字节兼容不变量**：当项目未配置任何附加唱标项（仅法定 4 项）时，`:3004` 构造的 `V3Fields` **不得包含 `customFields` 键**，确保 `canonicalJson(fields)` 与历史信封完全等价。
3. **存量提交回退不变量**：升级前已提交的 `dual-v3` 信封解密后 `fields.customFields === undefined`，服务端保持 `SupplierBidSubmission.customFields = null`，`:3007` 据此判定 `customFieldsReadOnly = false`，保留主持人手工补录通道。
4. **新提交权威只读标记不变量**：当项目配置了 ≥1 个附加唱标项时，`:3004` 构造 `V3Fields` **恒定携带 `customFields` 对象**（全部选填留空时为 `{}`）；解密验签通过后，服务端将清洗后的对象（包括 `{}`）原样写入 `SupplierBidSubmission.customFields`（非 `null`），作为 `:3007` 判定 `customFieldsReadOnly = true` 的唯一权威标记。
5. **并发串行化不变量**：`setOpeningFieldConfig` 与 `submitBidV3` 均在数据库事务内对同一行 `"BidProject"` 执行 `SELECT id FROM "BidProject" WHERE id = $1 FOR UPDATE`，消除「首投并发改配置」与「陈旧页签漏填新字段」两类竞态。
6. **部署顺序要求**：接口与 `:3004` / `:3005` / `:3007` 须同批构建部署（`@water-erp/ukey` 构建产物须先编译）。
7. **既有契约守卫不破坏**：
   - `apps/web/src/lib/past-round-bid-confirm-readonly.test.ts` 的只读锚点（`OpeningFieldConfigCard` 的 `readOnly` 收口逻辑与文案）；
   - `apps/supplier-portal-next/src/lib/__tests__/opening-fields.test.ts` 的法定四列标签零漂移契约；
   - `copy-lint` / `check-cgzxui-redcards --ci` / `check-hand-class-color --ci` 与全量 `pnpm verify`（`TZ=UTC`）。

---

## 4. 分层详细设计

### 4.1 共享密码学包 `@water-erp/ukey`

**文件**：`packages/ukey/src/dual-v3.ts`

1. 扩展 `V3Fields` 接口：
   ```ts
   export interface V3Fields {
     price: string;
     amountUnit: '万元';
     currency: 'CNY';
     deliveryPeriod: string;
     qualityCommitment: string;
     /** 附加唱标项（仅项目配置了非固定项时携带；无附加项时省略该键以保持与存量信封逐字节一致） */
     customFields?: Record<string, string>;
   }
   ```
2. `computeV3FieldsCommit(fields, nonceHex)` 保持 `sha256Hex(`${canonicalJson(fields)}:${nonceHex}`)` 不变；补充单测锁定：
   - 不含 `customFields` 与历史固定向量输出完全一致；
   - 含 `customFields` 时，键序不同但键值相同的对象产出相同哈希，改任一键值哈希立即变化；
   - 含 `customFields: {}` 与不含 `customFields` 产出不同哈希（语义区分明确）。
3. `validateV3Envelope()` 无需放宽或改版（外层结构不变）。
4. 修改后执行 `pnpm --filter @water-erp/ukey build`。

---

### 4.2 数据库模型与迁移（`apps/api/prisma`）

**模型变更**（`apps/api/prisma/schema.prisma`）：
- 在 `SupplierBidSubmission` 增加一列：
  ```prisma
  /// 附加唱标项：草稿态保存供应商暂存值；dual-v3 提交时清为 null 保密；
  /// 解密验签通过后回填承诺值（非 null 对象亦作「来自加密承诺、主持人只读」标记；存量旧信封为 null）
  customFields          Json?
  ```
- **迁移脚本**：按金仓/PostgreSQL 规范手写单语句 `ALTER TABLE "SupplierBidSubmission" ADD COLUMN "customFields" JSONB;`，无回填、零锁表风险。

---

### 4.3 后端 API（`apps/api`）

#### 4.3.1 配置指纹与附加项清洗工具（`apps/api/src/bid/opening-field-config.util.ts`）
新增 3 个纯函数（供 `bid` 与 `supplier-portal` 共用，避免多份口径漂移）：
1. `computeOpeningFieldConfigHash(project: { openingFieldConfig?: unknown } | null | undefined): string`
   - 对 `resolveOpeningFieldConfig(project).fields` 做 `canonicalJson` 后计算 SHA-256（64 位小写 hex）。
   - `openingFieldConfig = null` 与显式传入默认 4 项得出同一指纹。
2. `getDynamicOpeningFields(project: { openingFieldConfig?: unknown } | null | undefined): OpeningFieldDef[]`
   - 返回 `resolveOpeningFieldConfig(project).fields` 中剔除 `STATUTORY_OPENING_KEYS` 后的数组。
3. `sanitizeDraftCustomFields(fields: OpeningFieldDef[], input: unknown): Record<string, string>` 与 `sanitizeRevealedCustomFields(fields: OpeningFieldDef[], input: unknown): { values: Record<string, string>; anomalies: string[] }`
   - 共同规则：仅保留配置中存在的非固定键；值须为字符串、去首尾空格、超 200 字符截断；空串不写入 `values`（全部留空时返回 `{}`）。
   - **草稿保存**走 `sanitizeDraftCustomFields`（宽松清洗，允许草稿尚未填完必填项）。
   - **解密回填**走 `sanitizeRevealedCustomFields`（忠实揭示 `fieldsCommit` 覆盖的原始值，绝不因某项缺失或格式偏差而将合法签名标书误判为篡改 `DANGER`）；同时收集异常说明 `anomalies`（仅在绕过浏览器端预检的异常 API 投递时触发）：
     - 存在配置外未知键被忽略；
     - 存在超 200 字被截断的项；
     - 存在必填附加项为空、`number` 非有效数值或 `select` 不在可选项内的项。
   - 若 `anomalies.length > 0`，`decryptUpload` 仍在「标书解密」监督日志（`BidSupervisionLog`）中附加摘要并将 `riskFlag` 置为 `'中'`（对齐既有 `priceNote/periodNote` 留痕口径），确保 `fieldsCommit` 与 `BidOpeningRecord.customFields` 若有偏差必有完整监督审计痕迹。

#### 4.3.2 配置写径首投即锁与行锁串行化（`apps/api/src/bid/bid-opening-record.service.ts`）
改造 `setOpeningFieldConfig(projectId, fields, actor, source)`（`PUT /bid/projects/:id/opening-field-config` 与 `POST /bid/work-templates/:id/apply` 的唯一写径）：
1. 前置校验：先执行 `assertValidOpeningFieldConfig(fields)`（无 DB 副作用）与 `assertBidProjectNotPastRound` / 公司隔离检查。
2. 事务内加 `"BidProject"` 行锁并复核双锁定闸：
   ```ts
   await this.prisma.$transaction(async (tx) => {
     await tx.$queryRaw`SELECT id FROM "BidProject" WHERE id = ${projectId} FOR UPDATE`;
     const project = await tx.bidProject.findUnique({
       where: { id: projectId },
       select: { stage: true, name: true, companyId: true },
     });
     // 1) 阶段闸
     if (OPENING_FIELD_CONFIG_LOCKED_STAGES.includes(project.stage)) {
       throw new ConflictException({ error: '开标已开始，唱标字段配置已锁定', code: 'OPENING_FIELDS_LOCKED' });
     }
     // 2) 首投闸（仅计 status='submitted'；草稿/已撤回不锁）
     const submittedCount = await tx.supplierBidSubmission.count({
       where: { projectId, status: 'submitted' },
     });
     if (submittedCount > 0) {
       throw new ConflictException({
         error: `已有 ${submittedCount} 家供应商提交投标，唱标字段配置已锁定`,
         code: 'OPENING_FIELDS_LOCKED',
       });
     }
     // 3) 写入 openingFieldConfig + 监督日志 + 审计日志
   });
   ```
3. **项目详情透出计数**（`apps/api/src/bid/bid.service.ts` `getProject`）：
   - 复用该方法内已查询的 `dualSubs`，在返回对象增加 `submittedBidCount: dualSubs.filter((s) => s.status === 'submitted').length`（零额外查询）。

#### 4.3.3 供应商侧项目读取、草稿、提交与解密（`apps/api/src/supplier-portal/`）
1. **`GET /supplier-portal/bid-projects/:id`**（`getBidProject`）：
   - `select` 新增 `openingFieldConfig: true`。
   - 返回对象新增：
     - `openingFieldConfig: resolveOpeningFieldConfig(project)`
     - `openingFieldConfigHash: computeOpeningFieldConfigHash(project)`
2. **DTO 扩展**（`apps/api/src/supplier-portal/dto/bid-submission.dto.ts`）：
   - `SaveBidDraftDto` 新增 `@IsOptional() @IsObject() customFields?: Record<string, string>;`（遵守 `ValidationPipe({ whitelist: true })` 铁律，必须带装饰器！）。
   - `SubmitBidDto` 新增 `@IsOptional() @IsString() @Length(64, 64) openingFieldConfigHash?: string;`。
3. **草稿保存与读取**（`saveBidDraft` / `getSubmission`）：
   - `saveBidDraft` 读取项目 `openingFieldConfig`，若传入 `data.customFields`，经 `sanitizeDraftCustomFields` 清洗后写入 `SupplierBidSubmission.customFields`（空对象落 `Prisma.JsonNull`；未传 `customFields` 时不覆盖，传 `{}` 时清空）。
   - `getSubmission` 查询默认返回 `customFields`（整行返回，已 `omit: { submittedIp: true }`）；草稿态前端直接用于表单回显；已提交未解密态该列为 `null`，不泄露明文。
4. **双信封提交防陈旧配置闸与草稿清密**（`submitBidV3`）：
   - 在 MinIO 备份暂存**之前**做一次快速预检（避免配置已变时白传大文件备份），并在 **`SELECT id FROM "BidProject" WHERE id = ${projectId} FOR UPDATE` 事务内复检**：
     - 取出 `freshGate.openingFieldConfig`，计算 `currentHash = computeOpeningFieldConfigHash(freshGate)` 与 `hasDynamic = getDynamicOpeningFields(freshGate).length > 0`。
     - 若 `(data.openingFieldConfigHash && data.openingFieldConfigHash !== currentHash) || (!data.openingFieldConfigHash && hasDynamic)`：
       抛 `ConflictException({ error: '项目唱标字段配置已更新，请刷新页面核对并补充填写后再提交', code: 'OPENING_FIELD_CONFIG_CHANGED' })`。
   - 同一提交事务更新 `SupplierBidSubmission` 时，显式写 `customFields: Prisma.JsonNull`，清除草稿态明文残留（与 `envelopeVersion: 'dual-v3'` 同写）。
5. **开标解密自动回填**（`decryptUpload`）：
   - 在 `computeV3FieldsCommit(fields, nonce) === envelope.fieldsCommit` 通过之后：
     - 读取 `project.openingFieldConfig`（当前 `decryptUpload` 顶部 `project` 查询补选 `openingFieldConfig: true`）。
     - 判断 `const rawCustom = (fields as unknown as Record<string, unknown>).customFields;`
     - 判断 `const hasSealedCustom = rawCustom !== null && typeof rawCustom === 'object' && !Array.isArray(rawCustom);`
     - 若 `hasSealedCustom`：
       - `const { values: revealedCustom, anomalies: customAnomalies } = sanitizeRevealedCustomFields(resolveOpeningFieldConfig(project).fields, rawCustom);`
       - `SupplierBidSubmission.update` 写入 `customFields: revealedCustom as unknown as Prisma.InputJsonValue`（注意：即使 `{}` 也写 JSON 对象 `{}`，**不写 `Prisma.JsonNull`**，保留「已随加密承诺揭示」标记）。
       - `BidOpeningRecord.upsert` 的 `recordData` 写入 `customFields: Object.keys(revealedCustom).length > 0 ? (revealedCustom as unknown as Prisma.InputJsonValue) : Prisma.JsonNull`。
       - 若 `customAnomalies.length > 0`，在「标书解密」的 `BidSupervisionLog` `result` 末尾追加 `（附加唱标项提示：${customAnomalies.join('；')}）`，并将 `riskFlag` 置为 `'中'`。
       - 事务提交后发射 WS 事件：`notifyOpeningRecordUpdated` 同步透传 `customFields`（修复既有漏传），`notifySupervisionLog` 复用与数据库落库一致的 `supervisionResult` 与 `riskFlag`。
     - 若 `!hasSealedCustom`（存量旧 `dual-v3` 信封）：
       - `SupplierBidSubmission.update` 不写非空 `customFields`（保持 `null`）；`BidOpeningRecord.upsert` 保持现行行为不变。

#### 4.3.5 开标记录签字页 PDF 与开标移交文件包（法定证据链补齐）
1. **开标记录纸面签字页**（`apps/api/src/bid/opening-sign.service.ts`）：
   - `buildSnapshot` 补选 `bidProject.openingFieldConfig` 与 `bidOpeningRecord.customFields`，将 `dynamicFields: Array<{ key: string; label: string }>` 写入快照，`records[]` 携带 `customFields`。
   - `buildDocx`：表格列头在「保证金」之后、「确认状态」之前按配置顺序追加 `snap.dynamicFields` 各列，每行输出 `r.customFields?.[f.key] || '—'`；无附加项时表格与原版完全一致。
2. **开标文件包 JSON**（`apps/api/src/bid/bid.service.ts` `buildHandoverPackage`）：
   - `projectDetail` 补选 `openingFieldConfig`，`bidOpeningRecord` 补选 `customFields`（`recordsWithUnit` 自动透出 `customFields`）；
   - `body` 附带 `openingFieldConfig: resolveOpeningFieldConfig(projectDetail)`（纳入包指纹计算；`rebuildHandoverWithSignatures` 下载原包追加 `signatures` 天然保留）。

#### 4.3.4 主持人开标草稿与只读保护（`apps/api/src/bid/bid-opening-record.service.ts`）
1. **`getOpeningRecordDraft(projectId, bidSupplierId)`**：
   - `submission` 查询补选 `customFields: true`。
   - 新增返回字段：`customFieldsReadOnly: Boolean(submission?.envelopeVersion === 'dual-v3' && submission.customFields !== null)`。
   - `customFields` 取值：`(existingRecord?.customFields as Record<string, string> | null) ?? (submission?.customFields as Record<string, string> | null) ?? null`。
2. **`enterOpeningRecord(projectId, dto)`**：
   - `submission` 查询补选 `customFields: true`。
   - 判定 `const sealedCustomLocked = isDualV3 && submission?.customFields !== null && submission?.customFields !== undefined;`
   - 若 `sealedCustomLocked`：
     - 权威值取自 `sanitizeDraftCustomFields(resolveOpeningFieldConfig(project).fields, submission.customFields)`（空对象转 `null` 供落库）。
     - 若调用方显式传入了 `dto.customFields`，将其清洗后与权威值做 `canonicalJson` 比对；不一致则抛 `ConflictException({ error: '附加唱标项来自供应商加密承诺，不可修改', code: 'SEALED_CUSTOM_FIELDS_READONLY' })`；一致或未传 `dto.customFields` 时，原样沿用权威值落库（放行主持人只保存 `bondStatus`）。
   - 若 `!sealedCustomLocked`（存量旧信封或非 `dual-v3`）：保持现行 `this.sanitizeCustomFields(...)` 逻辑不变。

---

### 4.4 采购管理工作台 `:3005`（`apps/web`）

#### 4.4.1 03「采购文件」前移配置入口
- **`project-stage-timeline.tsx`**：
  - 在 `stageKey === 'TENDER_DOCUMENT' && !isDirectTender && (entry.isInProgress || entry.isCompleted)` 的操作按钮组中（紧邻「评分标准」/「查看评分标准」；未开始步骤不显示）：
    - 增加「唱标字段」（可编辑态）或「查看唱标字段」（只读态）按钮。
    - 可编辑态判定（由父组件传入布尔或两个回调，与 `评分标准` 一致）：当前轮次 + 非 `actionsDisabled` + 对应 `BidProject` 未进入 `LOCKED_STAGES` 且 `submittedBidCount === 0`（含尚未建 BP）。注意：**即使 03 步骤已标记完成，只要还没人提交投标且未开标，当前轮仍允许点「唱标字段」进入编辑**（覆盖「公告刚发、0 家投递前补配」高频场景）。
    - 只读态：旧轮次、非项目创建人（`actionsDisabled`）、已有供应商提交或已开标时显示「查看唱标字段」。
  - **卡片标题行允许换行（2026-12-15 浏览器走查）**：步骤卡是六列网格，1600px 以下每张内容宽不足 170px；加入口后标题列被按钮列挤成两行/竖排（1280px 下宽度为 0）。改为行 `flex-wrap`、标题列 `min-w-0 grow basis-max`——以标题列的内容宽度为换行基准，放得下（1920px）仍与按钮同行，放不下时按钮整列落到标题下方，标题始终单行。代价是窄屏下卡片变高（1440px 创建人三按钮 276→326px，同一行网格等高）。
- **`project-detail-panel.tsx`**：
  - 新增 `openingFieldsPanelRound: number | null` 与 `openingFieldsPanelViewOnly: boolean`，采用与 `scorePanelRound` 完全一致的 `z-[500]` 全屏浮层壳（`wb-overlay-backdrop` + `wb-overlay-panel`），确保内部 `OpeningTemplateLibraryDialog` / `Modal`（`z-[600]`）层级叠放正常、支持 `Esc` 关闭。
  - **进入即绑定**（与 `ScoreStandardCard` 同口径）：
    - `!viewOnly` 且该轮尚无 `BidProject` 且该轮 `BID_EVALUATION` 未完成时，挂载自动调 `ensureBidProject(item.id, round)` 建链后展示 `<OpeningFieldConfigCard>`；失败给重试提示。
    - `viewOnly` 且该轮无 `BidProject` 时短路 `ensure`，展示简洁提示「该轮尚未关联开评标项目，默认使用 4 项必唱字段（报价、工期、质量承诺、保证金）」。
- **`bid-confirm-panel.tsx`**：
  - 保留既有「唱标字段配置」`SectionCard` 与 `<OpeningFieldConfigCard>`（同一份数据源 `detail ?? bidProject`，两处实时一致）。

#### 4.4.2 锁定横幅与帮助提示
- **`apps/web/src/lib/api/bid.ts`**：`BidProjectDetail` 增加 `submittedBidCount?: number`。
- **`apps/web/src/components/projects/opening-field-config-card.tsx`**：
  - 锁定态与警示横幅出字同源于 `apps/web/src/lib/opening-field-lock.ts` 的 `resolveOpeningFieldLock({ stage, submittedBidCount, readOnly, readOnlyMessage })`（2026-12-15 浏览器走查后收口，配 `opening-field-lock.test.ts` 行为用例），返回 `{ editLocked, banner }`：
    - `editLocked = readOnly || 阶段属 OPENING/EVALUATING/ARCHIVED || 已有供应商提交`。
    - 横幅按下列顺序取第一条命中者：
      1. 旧轮回看（`readOnly` 且未传 `readOnlyMessage`）→ `历史轮次只读——唱标字段配置仅供查看。`
      2. 阶段属 `OPENING/EVALUATING/ARCHIVED` → `开标已开始，唱标字段配置已锁定（《招标投标法》开标程序确定性）`
      3. `submittedBidCount > 0` → ``已有 ${submittedBidCount} 家供应商提交投标，唱标字段配置已锁定``
      4. 非创建人查看尚未锁定的当前轮（传了 `readOnlyMessage`）→ `当前为只读视图——唱标字段配置仅供查看。`
    - 即**项目级锁定原因优先于查看者只读提示**：项目已因首投或开标锁定时，创建人与非创建人看到同一句原因——回答的是「为什么不能改」，而不只是「你不能改」。
  - 锁定阶段表量 `OPENING_FIELD_LOCKED_STAGES` 是时间轴入口可编辑判定与配置卡的唯一来源。
  - `<OpeningFieldEditor locked={editLocked} />`、`<OpeningTemplateLibraryDialog locked={editLocked} />`、「恢复默认」与「保存配置」均按 `editLocked` 禁用。
- **`apps/web/src/components/projects/opening-field-editor.tsx`**：
  - 在「附加唱标项」标题旁增加同款 `.pm-help-dot`（`?`）+ `.pm-help-tip` 悬浮气泡：`供应商投递时填写并加密提交，开标解密后自动唱标`（与「默认必唱项」的 `?` 气泡对称统一，不增加正文文字噪声）。

---

### 4.5 供应商门户 `:3004`（`apps/supplier-portal-next`）

#### 4.5.1 纯逻辑模块（`src/lib/submit-custom-fields.ts`）
将动态唱标字段校验、草稿归一、密封构造抽成纯函数，全部配 `node:test` 覆盖：
- `getDynamicOpeningFields(config)`: 过滤掉法定 4 键，保留配置序。
- `validateDynamicField(field, raw)`:
  - `required && !trimmed` → `{ ok: false, blocking: true, detail: '未填写' }`
  - `!required && !trimmed` → `{ ok: false, blocking: false, detail: '未填写' }`
  - `trimmed.length > 200` → `{ ok: false, blocking: true, detail: '不能超过 200 字' }`
  - `type === 'number' && !/^-?\d+(\.\d+)?$/.test(trimmed)` → `{ ok: false, blocking: true, detail: '须填写有效数字' }`
  - `type === 'select' && !(options ?? []).includes(trimmed)` → `{ ok: false, blocking: true, detail: '所选选项已失效，请重新选择' }`
  - 通过 → `{ ok: true, blocking: false, detail: trimmed }`
- `buildSealedCustomFields(dynamicFields, values)`:
  - `dynamicFields.length === 0` → `undefined`（不写入 `V3Fields`，零漂移）
  - `dynamicFields.length > 0` → 返回仅含非空 `trim()` 值的对象（可为 `{}`）。
- `normalizeFormCustomFields(raw)`: 安全兜底旧本地草稿缺失 `customFields` 字段。

#### 4.5.2 投递页面改造（`src/app/(main)/bids/[id]/submit/page.tsx`）
1. **表单状态**：`BidForm` 增加 `customFields: Record<string, string>`，`EMPTY_FORM.customFields = {}`。
2. **动态表单项渲染**（置于「质量承诺」之后、「提交方式」之前，仅当 `dynamicFields.length > 0` 时渲染）：
   - 按配置顺序逐项渲染 `.b-form-item`：
     - `<label className={f.required ? 'b-required' : undefined}>{f.label}</label>`
     - `type === 'text'`：`<SpInput value={val} disabled={formDisabled} maxLength={200} placeholder={f.required ? `请填写${f.label}` : `选填，请填写${f.label}`} />`
     - `type === 'number'`：`<SpInput type="number" step="any" className="b-inp-no-spin" value={val} disabled={formDisabled} onKeyDown={ignoreStepKeys} placeholder={f.required ? `请填写${f.label}（数字）` : `选填，请填写数字`} />`
     - `type === 'select'`：`<SpSelect value={val} disabled={formDisabled}>`（首项 `<option value="">请选择…</option>` + 配置选项）。
3. **草稿读写与撤回重投提示**：
   - 本地 `useAutoSave` 自动序列化 `form.customFields`；恢复旧草稿时缺省补 `{}`。
   - `saveDraft()` 仅在 `dynamicFields.length > 0` 时于 `supplierApi.saveBidDraft` 载荷中附带 `customFields`（无附加项项目请求体与现状一致）。
   - 初始加载回填服务端草稿时，若 `!isSealedSubmission(sub)`，同步回填 `customFields: normalizeFormCustomFields(sub.customFields)`。
   - **撤回重投提示**：因保密不变量（提交时清空草稿明文、本地草稿随之清空），当 `canSubmit && existingSubmission?.status === 'withdrawn' && dynamicFields.length > 0` 时，在既有已撤回提示条（`WITHDRAWN_BID_HINT`）下明确补充一行提示：「重新投递时，标书文件与附加唱标项需重新选择和填写」，防止供应商漏填选填附加项。
4. **提交前检查（`preflightItems`）**：
   - 每项带唯一 `id`（法定项 `statutory:*`、附加项 `custom:${f.key}`）作为 React `key`，并显式带 `fixable: boolean`（取代易因附加项重名产生冲突的 `PREFLIGHT_FIXABLE` 字符串集合）；
   - 在「质量承诺」之后追加各附加唱标项检查行：`required` 设为 `res.blocking || !!f.required`（确保选填项填写了非法数字或失效下拉值时同样阻断提交，选填留空时仅橙色提示不阻断），`fixable: true`。
5. **前置轻校验 + 加密提交与陈旧配置自愈**：
   - **前置轻校验**（点击「正式提交标书」打开检查弹窗前）：先调 `bidApi.getProject(projectId)` 核对 `openingFieldConfigHash`；若已变更，立刻原地 `setProject(fresh)`（保留已填 `form` 与已选文件）并 toast 提示「项目唱标字段配置已更新，已刷新最新填写项，请核对补充后再提交」，不进入检查弹窗、U 盾 PIN 与大文件加密上传。
   - **提交终极防线（`doSubmit`）**：构造 `V3Fields` 时按 `buildSealedCustomFields` 附带 `customFields`，调 `supplierApi.submitBid` 携带 `openingFieldConfigHash: project.openingFieldConfigHash`；`catch` 命中 `OPENING_FIELD_CONFIG_CHANGED` 时同样原地刷新 `project` 并保留 `form` 与已选文件。
6. **解密与补传组件**：
   - `ca-opening-decrypt-card.tsx` 与 `ca-bid-reupload-card.tsx` 复用更新后的 `@water-erp/ukey` `V3Fields` 类型，原逻辑天然透传 `fields.customFields` 参与 `computeV3FieldsCommit`、`decryptUpload` 与补传重封，仅需补充单测验证 `customFields` 完整闭环。

---

### 4.6 开评标管理端 `:3007`（`apps/bid-portal`）

**文件**：`apps/bid-portal/src/lib/api/bid.ts`、`apps/bid-portal/src/components/opening-hall.tsx`

1. `getOpeningDraft` 返回类型与 `recordDraft` 状态新增 `customFieldsReadOnly: boolean`（默认 `false`）。
2. 当 `recordEntry.readOnly`（即 `dual-v3`）打开「查看唱标信息」弹窗时：
   - **新提交（`recordDraft.customFieldsReadOnly === true`）**：
     - 顶部副文案：`唱标值由加密承诺验证生成，不可修改；主持人仅补充保证金判定。`
     - 顶部「来自加密承诺 · 自动公布」只读摘要区：在 3 个法定密封字段之后，按 `entryFields` 顺序追加展示全部附加唱标项（`f.label` + 值，空显 `—`）。
     - 下方「主持人补充」区：仅渲染「保证金」选择器（与台账比对提示、凭证下载链接），不再渲染附加唱标项输入框。
     - `handleEnterRecord`：跳过只读附加唱标项的前端必填/数值校验，提交 `enterOpeningRecord` 时不携带 `customFields`（由服务端原样保留承诺值）。
   - **存量旧提交（`recordDraft.customFieldsReadOnly === false`）**：
     - 完全保持既有行为（顶部仅展示 3 个法定字段，下方「主持人补充」保留保证金 + 可编辑附加唱标项）。

---

## 5. 我方默认技术裁定清单（供审批复核）

以下设计细节由本设计直接定案，如有异议请在审批时提出：

1. **03 入口形态**：在 03「采购文件」步骤卡上紧邻「评分标准」新增独立「唱标字段 / 查看唱标字段」按钮，点击打开同款 `z-[500]` 浮层（不挤进「评分标准」内部，也不加入 03 完成向导的强制步骤，避免影响默认 4 项项目效率）。
2. **03 完成后仍可修改（首投前）**：即使 03 步骤已标完成，只要当前轮尚无已提交投标且未开标，经办人仍可从 03 按钮或「开标确认」面板直接调整唱标字段，减少重开步骤的摩擦。
3. **锁定错误码沿用 `OPENING_FIELDS_LOCKED`**：首投锁定与开标阶段锁定共用 `409 OPENING_FIELDS_LOCKED`，通过中文文案区分原因（`已有 N 家供应商提交投标，唱标字段配置已锁定` vs `开标已开始，唱标字段配置已锁定`）。
4. **陈旧页签保护**：通过 `openingFieldConfigHash` 在 `submitBidV3` 的 `BidProject FOR UPDATE` 行锁内校验，命中 `409 OPENING_FIELD_CONFIG_CHANGED` 时 `:3004` 原地刷新字段配置并保留已填数据与已选文件。
5. **只读标记实现**：不新增布尔列，直接以 `SupplierBidSubmission.customFields !== null`（解密揭示后非 `null`，即便 `{}`）区分「新提交加密承诺揭示」与「存量旧提交未密封 `customFields`」。
6. **选填项留空展示**：供应商选填附加项留空时，解密自动回填写入 `BidOpeningRecord.customFields` 为缺省空值，`:3007` 只读摘要与开标总表统一显示 `—`；不因选填留空阻断解密或保存保证金。
7. **撤回重投保密优先 + 显式提示**：保持提交时清零 `SupplierBidSubmission.customFields` 的盲投保密底线；撤回重投且项目含附加项时，在 `:3004` 既有撤回提示条内显式提醒「标书文件与附加唱标项需重新选择和填写」，同时提交前检查清单逐项展示各附加项状态。
8. **异常解密值审计留痕**：若非正常客户端绕过预检提交了与锁定配置不符的附加项（未知键/超 200 字/必填为空或格式不符），解密仍如实放行不误报 `DANGER`，但自动在「标书解密」监督日志（`BidSupervisionLog`）写入异常摘要并标 `riskFlag='中'`，保证证据链可追溯。

---

## 6. 留给实施计划的边界

- 迁移文件的精确时间戳命名、各模块单元测试夹具组织、以及 5 端构建/验证任务拆解顺序由实施计划（`writing-plans`）决定。
- `:3004` 投递页动态字段的 CSS 微调沿用 `apps/supplier-portal-next/src/styles/pages/bids.css` 既有 `.b-form-item` 体系，不新增独立视觉风格。
- E2E/联调验证范围：至少覆盖「03 配置附加项 → `:3004` 渲染/草稿/陈旧配置 409 恢复/加密提交 → `:3005` 首投后锁定 → 解密验签回填 → `:3007` 只读展示与仅保存保证金 → 存量旧信封回退可编」全链路单测与契约测。
