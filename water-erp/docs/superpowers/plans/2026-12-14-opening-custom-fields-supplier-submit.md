# 附加唱标项供应商投递填报与加密自动唱标 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将项目配置的附加唱标项改造为「03 采购文件前移配置 + 首家已提交投标即锁定 → 供应商 `:3004` 投递页动态填报并纳入 `dual-v3` 加密承诺 → 开标解密自动回填 → `:3007` 只读公布（存量旧信封平滑回退可补录）」。

**Architecture:** 复用既有 `dual-v3` 外层信封与 `canonicalJson` 递归哈希机制，仅在内部 `V3Fields` 增加可选属性 `customFields?: Record<string, string>`（无附加项省略键，与存量逐字节兼容）；数据库在 `SupplierBidSubmission` 增加单列 `customFields Json?` 同时承载草稿暂存（提交时清零保密）与解密揭示后的权威只读标记（非 `null` 对象含 `{}` = 新提交已密封，主持人不可改；`null` = 存量旧信封回退可补录）；`setOpeningFieldConfig` 与 `submitBidV3` 共用 `"BidProject" FOR UPDATE` 行锁配合 `openingFieldConfigHash` 消除首投并发与陈旧页签漏填竞态。

**Tech Stack:** TypeScript · `@water-erp/ukey` (Jest) · NestJS 11 + Prisma + Kingbase/PostgreSQL (Jest) · Next.js 16 + React 19 + Tailwind v4 + cgzxui (`tsx --test` / `node --test`)

**Spec:** `water-erp/docs/superpowers/specs/2026-12-14-opening-custom-fields-supplier-submit-design.md`

## Global Constraints

- **盲投保密性不变量**：`submitBidV3` 提交事务内必须显式清空 `SupplierBidSubmission.customFields` 为 `Prisma.JsonNull`，禁止开标前库中残留草稿明文。
- **存量逐字节兼容不变量**：项目无附加项（仅法定 4 项）时，`:3004` 构造的 `V3Fields` 不得包含 `customFields` 键，确保 `fieldsCommit` 哈希与存量 `dual-v3` 信封完全一致。
- **新旧只读分流不变量**：有附加项的新提交恒带 `customFields` 对象（全选填留空为 `{}`），解密后以非 `null` JSON 对象写入 `SupplierBidSubmission.customFields`（`customFieldsReadOnly = true`）；存量旧信封解密时 `fields.customFields === undefined`，保持 `null`（`customFieldsReadOnly = false`，回退允许主持人补充）。
- **行锁串行化不变量**：`setOpeningFieldConfig` 与 `submitBidV3` 同锁 `"BidProject"` 行（`SELECT id FROM "BidProject" WHERE id = $1 FOR UPDATE`），避免死锁并完全串行化首投锁与配置指纹检查。
- **金仓迁移与 DTO 铁律**：迁移手写标准 SQL（不靠 `migrate dev` 自动生成）；DTO 新增字段必须带 `class-validator` 装饰器防止全局 `ValidationPipe({ whitelist: true })` 静默剥落；改 `schema.prisma` 后必须执行 `prisma validate` 与 `prisma generate`。
- **共享包构建铁律**：修改 `packages/ukey/src/` 后必须先执行 `pnpm --filter @water-erp/ukey build`，下游 `api` 与 `supplier-portal-next` 才能消费新类型。
- **文案与样式硬闸**：不出现开发者术语/emoji；保持 `past-round-bid-confirm-readonly.test.ts` 中 `OpeningFieldConfigCard` 的 3 处锚点；通过 `copy-lint`、`check-cgzxui-redcards --ci`、`check-hand-class-color --ci` 与全量 `pnpm verify`（`TZ=UTC`）。

## Review Focus

1. **无附加项零漂移**：0 附加项项目在 `:3004` 构造的 `V3Fields` 不带 `customFields` 键，且 `computeV3FieldsCommit` 输出与历史固定向量逐字节一致（Task 1 & Task 5 覆盖）。
2. **撤回后首投锁语义**：全部投递撤回（`status='withdrawn'`，0 条 `submitted`）后仍允许修改唱标字段配置；只要仍有任 1 条 `status='submitted'` 即返回 `409 OPENING_FIELDS_LOCKED`（Task 2 覆盖）。
3. **陈旧页签并发提交竞态**：供应商打开投递页后经办人新增附加项，供应商带旧 `openingFieldConfigHash` 提交被 `409 OPENING_FIELD_CONFIG_CHANGED` 拦截且不写库/不建备份；`:3004` 捕获后原地刷新项目配置并保留已填表单与已选文件（Task 3 & Task 5 覆盖）。
4. **选填全空新提交 vs 存量旧信封的只读分流**：新提交全部选填留空时密封 `customFields: {}`，解密后落库非 `null` `{}` → `:3007` 判 `customFieldsReadOnly = true` 并拒绝 `enterOpeningRecord` 篡改（`409 SEALED_CUSTOM_FIELDS_READONLY`）；存量旧信封无 `customFields` 键 → 落库 `null` → `:3007` 判 `customFieldsReadOnly = false` 允许主持人补录（Task 2、Task 3、Task 6 覆盖）。
5. **异常客户端解密值证据链留痕**：绕过前端预检提交的配置外键/超 200 字截断/必填缺失或格式不符的 `customFields`，解密不误报 `DANGER`，但清洗落库并在「标书解密」`BidSupervisionLog` 记入摘要且 `riskFlag = '中'`（Task 2 & Task 3 覆盖）。

---

### Task 1: `@water-erp/ukey` 扩展 `V3Fields.customFields` 与数据库迁移

**Files:**
- Modify: `water-erp/packages/ukey/src/dual-v3.ts:15-24`
- Test: `water-erp/packages/ukey/src/dual-v3.spec.ts`
- Modify: `water-erp/apps/api/prisma/schema.prisma:2149-2195`
- Create: `water-erp/apps/api/prisma/migrations/20261214180000_supplier_bid_submission_custom_fields/migration.sql`

**Interfaces:**
- Consumes: `canonicalJson`, `sha256Hex` in `packages/ukey/src/canonical.ts`
- Produces:
  - `V3Fields.customFields?: Record<string, string>` (exported from `@water-erp/ukey`)
  - `SupplierBidSubmission.customFields: Json?` (Prisma client generated type)

- [ ] **Step 1: 在 `packages/ukey/src/dual-v3.spec.ts` 编写 RED 测试**

覆盖三点：① `V3Fields` 携带 `customFields` 时，`computeV3FieldsCommit` 对嵌套键顺序无关（`{ a: '1', b: '2' }` 与 `{ b: '2', a: '1' }` 同哈希），改任一值哈希立即变化；② 不带 `customFields` 与历史基线向量一致；③ `customFields: {}` 与省略 `customFields` 产出不同哈希（区分新提交全空与存量旧信封）。

- [ ] **Step 2: 运行 `@water-erp/ukey` 单测确认 RED（类型未扩展编译报错或断言未过）**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter @water-erp/ukey test`
Expected: FAIL（`V3Fields` 不存在 `customFields` 属性导致 TS 编译失败）

- [ ] **Step 3: 扩展 `packages/ukey/src/dual-v3.ts` 中 `V3Fields` 并构建 `@water-erp/ukey`**

在 `V3Fields` 接口增加可选属性 `customFields?: Record<string, string>;`，注释写明无附加项时省略该键以保持逐字节兼容。随后运行 `pnpm --filter @water-erp/ukey build` 生成最新 `dist/`。

- [ ] **Step 4: 运行 `@water-erp/ukey` 单测确认 GREEN**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter @water-erp/ukey test && pnpm --filter @water-erp/ukey build`
Expected: PASS，全部测试通过且 `dist/` 构建成功

- [ ] **Step 5: 在 `schema.prisma` 新增 `SupplierBidSubmission.customFields` 并手写金仓兼容迁移**

1. 在 `apps/api/prisma/schema.prisma` 的 `model SupplierBidSubmission` 中新增 `customFields Json?`。
2. 创建 `apps/api/prisma/migrations/20261214180000_supplier_bid_submission_custom_fields/migration.sql`：
   ```sql
   -- 附加唱标项：草稿态暂存值 → dual-v3 提交时清零保密 → 解密承诺揭示后回填（非 null 即作主持人只读标记）
   ALTER TABLE "SupplierBidSubmission" ADD COLUMN "customFields" JSONB;
   ```
3. 运行校验与客户端生成：
   `cd /home/asus/桌面/ERP/water-erp/apps/api && npx prisma validate && npx prisma generate`
   Expected: `The schema at prisma/schema.prisma is valid 🚀` 且客户端生成成功

- [ ] **Step 6: 提交 Task 1**

```bash
git -C /home/asus/桌面/ERP add \
  water-erp/packages/ukey/src/dual-v3.ts \
  water-erp/packages/ukey/src/dual-v3.spec.ts \
  water-erp/apps/api/prisma/schema.prisma \
  water-erp/apps/api/prisma/migrations/20261214180000_supplier_bid_submission_custom_fields/migration.sql
git -C /home/asus/桌面/ERP commit -m "feat(ukey,prisma): 扩展 V3Fields 可选 customFields 并为投标表新增 customFields 列"
```

---

### Task 2: 后端配置指纹、附加项清洗、首投即锁与主持人只读保护（`apps/api/src/bid/`）

**Files:**
- Modify: `water-erp/apps/api/src/bid/opening-field-config.util.ts`
- Create: `water-erp/apps/api/src/bid/opening-field-config.util.spec.ts`
- Modify: `water-erp/apps/api/src/bid/bid-opening-record.service.ts:51-342`
- Modify: `water-erp/apps/api/src/bid/bid.service.ts:638-665`
- Modify: `water-erp/apps/api/src/bid/bid-opening-field-config.endpoint.spec.ts`
- Modify: `water-erp/apps/api/src/bid/bid-opening-record.service.spec.ts`

**Interfaces:**
- Consumes: `canonicalJson` from `@water-erp/ukey`; `SupplierBidSubmission.customFields` from Task 1
- Produces:
  - `computeOpeningFieldConfigHash(project?: { openingFieldConfig?: unknown } | null): string`
  - `getDynamicOpeningFields(project?: { openingFieldConfig?: unknown } | null): OpeningFieldDef[]`
  - `sanitizeDraftCustomFields(fields: OpeningFieldDef[], input: unknown): Record<string, string>`
  - `sanitizeRevealedCustomFields(fields: OpeningFieldDef[], input: unknown): { values: Record<string, string>; anomalies: string[] }`
  - `BidOpeningRecordService.setOpeningFieldConfig`: 行锁 + `status='submitted'` 首投锁定（`409 OPENING_FIELDS_LOCKED`）
  - `BidOpeningRecordService.getOpeningRecordDraft`: 返回新增 `customFieldsReadOnly: boolean`
  - `BidOpeningRecordService.enterOpeningRecord`: 加密承诺已揭示的 `customFields` 只读保护（篡改 `409 SEALED_CUSTOM_FIELDS_READONLY`）
  - `BidService.getProject`: 返回新增 `submittedBidCount: number`

- [ ] **Step 1: 为 `opening-field-config.util.ts`、`setOpeningFieldConfig` 首投锁、及 `getOpeningRecordDraft`/`enterOpeningRecord` 只读保护编写 RED 测试**

1. 新建 `apps/api/src/bid/opening-field-config.util.spec.ts`：
   - `computeOpeningFieldConfigHash` 对 `null` / `{}` / 显式默认 4 项产出相同 64-hex 指纹；增改附加项后指纹变化。
   - `getDynamicOpeningFields` 过滤法定 4 键并保序。
   - `sanitizeDraftCustomFields` 仅留配置非固定键、trim、超 200 字截断、过滤空值与非字符串。
   - `sanitizeRevealedCustomFields` 对正常值返回空 `anomalies`；对未知键、超 200 字截断、必填为空、非法 `number`、越界 `select` 分别产出准确中文 `anomalies` 且返回清洗后 `values`。
2. 更新 `apps/api/src/bid/bid-opening-field-config.endpoint.spec.ts`：
   - 为 mock `prisma` 补 `$transaction` / `$queryRaw` / `supplierBidSubmission.count`（默认返回 `0`）。
   - 新增用例：存在 1 家 `status='submitted'` 投标 → `PUT` 与 `apply` 均 `409 OPENING_FIELDS_LOCKED`（文案含 `已有 1 家供应商提交投标`），不写库；`submittedCount = 0`（草稿/全部撤回场景）放行。
3. 在 `apps/api/src/bid/bid-opening-record.service.spec.ts` 新增用例：
   - `getOpeningRecordDraft`：`dual-v3` 且 `submission.customFields = { projectManager: '张三' }` 或 `{}` → `customFieldsReadOnly: true`；`dual-v3` 且 `submission.customFields = null`（存量旧信封）→ `customFieldsReadOnly: false`。
   - `enterOpeningRecord`：`dual-v3` 且 `submission.customFields = { projectManager: '张三' }` 时，仅传 `bondStatus`（省略 `customFields`）或原样回传 → 成功并保留原承诺值；尝试改写为 `{ projectManager: '李四' }` → `409 SEALED_CUSTOM_FIELDS_READONLY`；`submission.customFields = {}`（选填全空新提交）时尝试填入值 → `409 SEALED_CUSTOM_FIELDS_READONLY`；存量旧信封（`submission.customFields = null`）→ 放行主持人手录。

- [ ] **Step 2: 运行目标单测确认 RED**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter api test -- "opening-field-config.util.spec|bid-opening-field-config.endpoint.spec|bid-opening-record.service.spec"`
Expected: FAIL（新增函数与锁定/只读逻辑尚未实现）

- [ ] **Step 3: 实现 `opening-field-config.util.ts`、`bid-opening-record.service.ts` 与 `bid.service.ts`**

1. `apps/api/src/bid/opening-field-config.util.ts`：实现并导出 `computeOpeningFieldConfigHash`、`getDynamicOpeningFields`、`sanitizeDraftCustomFields`、`sanitizeRevealedCustomFields`（校验数值用 `/^-?\d+(\.\d+)?$/`，长度上限 200 常量 `MAX_CUSTOM_FIELD_VALUE_LEN = 200`）。
2. `apps/api/src/bid/bid-opening-record.service.ts`：
   - `setOpeningFieldConfig`：前置校验 `assertValidOpeningFieldConfig(fields)`、`assertBidProjectNotPastRound` 与公司隔离；事务内执行 `SELECT id FROM "BidProject" WHERE id = ${projectId} FOR UPDATE` → 复查 `OPENING_FIELD_CONFIG_LOCKED_STAGES` → 查 `tx.supplierBidSubmission.count({ where: { projectId, status: 'submitted' } }) > 0` → `409 OPENING_FIELDS_LOCKED` → 更新并写监督日志与审计日志。
   - `getOpeningRecordDraft`：`submission` `select` 补 `customFields: true`；返回 `customFieldsReadOnly: Boolean(submission?.envelopeVersion === 'dual-v3' && submission.customFields !== null)`，`customFields` 回退 `existingRecord?.customFields ?? submission?.customFields ?? null`。
   - `enterOpeningRecord`：`submission` `select` 补 `customFields: true`；当 `isDualV3 && submission?.customFields !== null && submission?.customFields !== undefined` 时，计算权威承诺值 `committed = sanitizeDraftCustomFields(resolvedFields, submission.customFields)`，若 `dto.customFields !== undefined` 且清洗后 `canonicalJson` 不等于 `canonicalJson(committed)` 则抛 `ConflictException({ error: '附加唱标项来自供应商加密承诺，不可修改', code: 'SEALED_CUSTOM_FIELDS_READONLY' })`，否则原样写入 `Object.keys(committed).length > 0 ? committed : null`。
3. `apps/api/src/bid/bid.service.ts`：`getProject` 复用既有 `dualSubs`，在返回值新增 `submittedBidCount: dualSubs.filter((s) => s.status === 'submitted').length`。

- [ ] **Step 4: 运行相关 API 单测确认 GREEN（含回归检查）**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter api test -- "opening-field-config|bid-opening-record|bid-past-round|bid\.service\.spec"`
Expected: PASS，全部通过

- [ ] **Step 5: 提交 Task 2**

```bash
git -C /home/asus/桌面/ERP add \
  water-erp/apps/api/src/bid/opening-field-config.util.ts \
  water-erp/apps/api/src/bid/opening-field-config.util.spec.ts \
  water-erp/apps/api/src/bid/bid-opening-record.service.ts \
  water-erp/apps/api/src/bid/bid.service.ts \
  water-erp/apps/api/src/bid/bid-opening-field-config.endpoint.spec.ts \
  water-erp/apps/api/src/bid/bid-opening-record.service.spec.ts
git -C /home/asus/桌面/ERP commit -m "feat(bid): 新增唱标配置指纹、首投行锁锁定与加密承诺附加项只读保护"
```

---

### Task 3: 后端供应商侧配置下发、草稿存储、陈旧配置闸与解密回填（`apps/api/src/supplier-portal/`）

**Files:**
- Modify: `water-erp/apps/api/src/supplier-portal/dto/bid-submission.dto.ts:9-60`
- Modify: `water-erp/apps/api/src/supplier-portal/supplier-portal.service.ts`（`getBidProject`、`saveBidDraft`、`submitBidV3`、`decryptUpload`）
- Modify: `water-erp/apps/api/src/ca/ca-v3-submit.spec.ts`
- Modify: `water-erp/apps/api/src/ca/ca-v3-decrypt.spec.ts`
- Modify: `water-erp/apps/api/src/supplier-portal/supplier-portal.service.spec.ts`

**Interfaces:**
- Consumes: `computeOpeningFieldConfigHash`, `getDynamicOpeningFields`, `resolveOpeningFieldConfig`, `sanitizeDraftCustomFields`, `sanitizeRevealedCustomFields` from `apps/api/src/bid/opening-field-config.util.ts`
- Produces:
  - `GET /supplier-portal/bid-projects/:id`: 返回新增 `openingFieldConfig: { fields: OpeningFieldDef[] }` 与 `openingFieldConfigHash: string`
  - `SaveBidDraftDto.customFields?: Record<string, string>`
  - `SubmitBidDto.openingFieldConfigHash?: string`（陈旧不符 → `409 OPENING_FIELD_CONFIG_CHANGED`）
  - `decryptUpload`: 将经 `fieldsCommit` 验签的 `fields.customFields` 回填 `SupplierBidSubmission.customFields`（非 `null`）与 `BidOpeningRecord.customFields`，异常写入监督日志 `riskFlag='中'`

- [ ] **Step 1: 为 `submitBidV3`、`decryptUpload`、`getBidProject`、`saveBidDraft` 编写 RED 测试**

1. `apps/api/src/ca/ca-v3-submit.spec.ts`：
   - 带匹配的 `openingFieldConfigHash` 提交成功，且事务内 `tx.supplierBidSubmission.update` 显式写 `customFields: Prisma.JsonNull` 清除草稿明文；
   - 带陈旧 `openingFieldConfigHash`（项目已新增附加项）提交 → `409 OPENING_FIELD_CONFIG_CHANGED`，不建备份、不写 `submissionVersion`；
   - 项目已配附加项但未传 `openingFieldConfigHash` → `409 OPENING_FIELD_CONFIG_CHANGED`；无附加项项目不传仍向后兼容通过。
2. `apps/api/src/ca/ca-v3-decrypt.spec.ts`：
   - 新提交带 `customFields: { projectManager: '张三' }` 解密过 `fieldsCommit` → `SupplierBidSubmission.update` 写 `customFields: { projectManager: '张三' }`，`BidOpeningRecord.upsert` 写 `customFields: { projectManager: '张三' }`，监督日志 `riskFlag: '无'`；
   - 新提交选填全空带 `customFields: {}` 解密 → `SupplierBidSubmission.update` 写 `customFields: {}`（非 `Prisma.JsonNull`），`BidOpeningRecord.upsert` 写 `customFields: Prisma.JsonNull`；
   - 存量旧信封（`fields` 不含 `customFields` 键）解密 → `SupplierBidSubmission.update` 不写非空 `customFields`，`BidOpeningRecord.upsert` 行为与现状一致；
   - 异常客户端提交未知键/必填为空/超长值 → 解密仍 `SUCCESS`（不误报 `DANGER`），清洗落库且 `BidSupervisionLog.create` 带 `riskFlag: '中'` 与中文异常摘要。
3. `apps/api/src/supplier-portal/supplier-portal.service.spec.ts`：
   - `getBidProject` 返回 `openingFieldConfig` 与 `openingFieldConfigHash`；
   - `saveBidDraft` 传入 `customFields` 时仅留项目配置非固定键并落库，空对象落 `Prisma.JsonNull`。

- [ ] **Step 2: 运行目标单测确认 RED**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter api test -- "ca-v3-submit.spec|ca-v3-decrypt.spec|supplier-portal.service.spec"`
Expected: FAIL（新增逻辑尚未实现）

- [ ] **Step 3: 实现 DTO 与 `SupplierPortalService` 四处改造**

1. `apps/api/src/supplier-portal/dto/bid-submission.dto.ts`：
   - `SaveBidDraftDto` 新增 `@IsOptional() @IsObject() customFields?: Record<string, string>;`。
   - `SubmitBidDto` 新增 `@IsOptional() @IsString() @Length(64, 64) openingFieldConfigHash?: string;`。
2. `apps/api/src/supplier-portal/supplier-portal.service.ts`：
   - `getBidProject`：`select` 增 `openingFieldConfig: true`；返回对象附 `openingFieldConfig: resolveOpeningFieldConfig(project)`、`openingFieldConfigHash: computeOpeningFieldConfigHash(project)`。
   - `saveBidDraft`：若 `data.customFields !== undefined`，读取项目 `openingFieldConfig` 并经 `sanitizeDraftCustomFields` 清洗后写入 `customFields`（空对象写 `Prisma.JsonNull`）。
   - `submitBidV3`：
     - 抽取校验帮助函数 `assertOpeningFieldConfigFresh(projectLike, openingFieldConfigHash)`：比较 `computeOpeningFieldConfigHash` 与 `getDynamicOpeningFields().length > 0`，不符抛 `ConflictException({ error: '项目唱标字段配置已更新，请刷新页面核对并补充填写后再提交', code: 'OPENING_FIELD_CONFIG_CHANGED' })`；
     - 在 MinIO 备份暂存前调用一次（读取项目 `openingFieldConfig` 快速失败），并在 `SELECT id FROM "BidProject" WHERE id = ${projectId} FOR UPDATE` 事务内查 `openingFieldConfig` 后复检一次；
     - 事务更新 `SupplierBidSubmission` 时追加 `customFields: Prisma.JsonNull`。
   - `decryptUpload`：
     - 顶部 `project` 查询原本未带 `select`（已含 `openingFieldConfig`）；
     - `fieldsCommit` 通过后检查 `fields.customFields` 是否为非数组对象；若是则调用 `sanitizeRevealedCustomFields`，写非 `null` 对象到 `SupplierBidSubmission.customFields`、写非空对象或 `Prisma.JsonNull` 到 `BidOpeningRecord.customFields`，有 `anomalies` 时追加到「标书解密」监督日志并置 `riskFlag: '中'`；
     - 事务提交后 `notifyOpeningRecordUpdated` 补传 `customFields: (createdRecord.customFields as Record<string, string> | null) ?? null`，`notifySupervisionLog` 复用与事务内一致的 `supervisionResult` 与 `supervisionRiskFlag`（不再写死 `'无'`）。

- [ ] **Step 4: 运行供应商/CA 相关单测确认 GREEN**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter api test -- "ca-v3-submit.spec|ca-v3-decrypt.spec|supplier-portal.service.spec"`
Expected: PASS，全部通过

- [ ] **Step 5: 提交 Task 3**

```bash
git -C /home/asus/桌面/ERP add \
  water-erp/apps/api/src/supplier-portal/dto/bid-submission.dto.ts \
  water-erp/apps/api/src/supplier-portal/supplier-portal.service.ts \
  water-erp/apps/api/src/ca/ca-v3-submit.spec.ts \
  water-erp/apps/api/src/ca/ca-v3-decrypt.spec.ts \
  water-erp/apps/api/src/supplier-portal/supplier-portal.service.spec.ts
git -C /home/asus/桌面/ERP commit -m "feat(supplier-portal): 下发唱标字段配置与指纹，支持草稿/防陈旧闸与解密自动回填"
```

---

### Task 4: 采购管理工作台 `:3005` 03 前移配置入口与首投锁定态（`apps/web`）

**Files:**
- Modify: `water-erp/apps/web/src/lib/api/bid.ts`（`BidProjectDetail.submittedBidCount?: number`）
- Modify: `water-erp/apps/web/src/components/projects/opening-field-editor.tsx`（附加唱标项 `?` 帮助气泡）
- Modify: `water-erp/apps/web/src/components/projects/opening-field-config-card.tsx`（`submittedLocked` 横幅与禁用态）
- Modify: `water-erp/apps/web/src/components/projects/project-stage-timeline.tsx`（03 步骤新增「唱标字段 / 查看唱标字段」按钮）
- Modify: `water-erp/apps/web/src/components/projects/project-detail-panel.tsx`（`openingFieldsPanelRound` `z-[500]` 浮层与自动 `ensureBidProject`）
- Modify: `water-erp/apps/web/src/lib/opening-field-ui-contract.test.ts`

**Interfaces:**
- Consumes: `BidProjectDetail.submittedBidCount` (Task 2), `ensureBidProject` from `@/lib/api/bid`
- Produces:
  - 03「采购文件」步骤卡「唱标字段 / 查看唱标字段」入口及 `z-[500]` 浮层
  - `OpeningFieldConfigCard` 首投锁定提示与禁用态（保留既有 `past-round-bid-confirm-readonly.test.ts` 3 处锚点）

- [ ] **Step 1: 在 `apps/web/src/lib/opening-field-ui-contract.test.ts` 编写 RED 契约测试**

断言：
1. `opening-field-config-card.tsx` 同时支持 `submittedBidCount` 首投锁定（含文案 `家供应商提交投标，唱标字段配置已锁定`）并保留 `past-round-bid-confirm-readonly.test.ts` 原锚点；
2. `opening-field-editor.tsx` 在「附加唱标项」旁使用 `.pm-help-dot` + `.pm-help-tip` 展示 `供应商投递时填写并加密提交，开标解密后自动唱标`；
3. `project-stage-timeline.tsx` 在 `TENDER_DOCUMENT` 且 `!isDirectTender` 下提供「唱标字段」/「查看唱标字段」入口，`project-detail-panel.tsx` 挂载 `<OpeningFieldConfigCard` 浮层并支持 `ensureBidProject` 自动建链与 `viewOnly` 短路。

- [ ] **Step 2: 运行 `:3005` 契约单测确认 RED**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter web exec tsx --test src/lib/opening-field-ui-contract.test.ts src/lib/past-round-bid-confirm-readonly.test.ts`
Expected: FAIL（新断言未满足）

- [ ] **Step 3: 实现 `:3005` 五处修改**

1. `apps/web/src/lib/api/bid.ts`：`BidProjectDetail` 增加 `submittedBidCount?: number;`。
2. `apps/web/src/components/projects/opening-field-editor.tsx`：「附加唱标项」标题旁添加同款 `.pm-help-anchor` / `.pm-help-dot`（`?`）/ `.pm-help-tip` 气泡：`供应商投递时填写并加密提交，开标解密后自动唱标`。
3. `apps/web/src/components/projects/opening-field-config-card.tsx`：
   - 扩展 `bidProject` prop 类型加 `submittedBidCount?: number`；
   - 保留 `const locked = LOCKED_STAGES.includes(bidProject.stage) || readOnly;`；
   - 派生 `const submittedLocked = !locked && (bidProject.submittedBidCount ?? 0) > 0;` 与 `const editLocked = locked || submittedLocked;`；
   - 顶部警示横幅在 `editLocked` 时展示对应三态文案；编辑器、模板库、恢复默认、保存按钮均消费 `editLocked`。
4. `apps/web/src/components/projects/project-stage-timeline.tsx`：
   - 新增 props `onOpenOpeningFields?: (round: number, viewOnly: boolean) => void` 与 `isOpeningFieldsEditable?: (round: number) => boolean`；
   - 在 `stageKey === 'TENDER_DOCUMENT' && !isDirectTender && (entry.isInProgress || entry.isCompleted) && onOpenOpeningFields` 处渲染 `pm-stage-action-btn`：可编时显示「唱标字段」，只读时显示「查看唱标字段」。
5. `apps/web/src/components/projects/project-detail-panel.tsx`：
   - 计算 `isOpeningFieldsEditable(round)`：`!actionsDisabled && round === currentRound && !LOCKED_STAGES.includes(stage) && (detail?.submittedBidCount ?? 0) === 0`；
   - 新增 `openingFieldsPanelRound` / `openingFieldsPanelViewOnly` 状态、Esc 关闭监听与 `z-[500]` 浮层（内嵌一个轻量 `OpeningFieldStageWrapper` 复刻 `ScoreStandardCard` 的「进入即绑定 `ensureBidProject`，`viewOnly` 短路、失败重试」逻辑，绑定成功后渲染 `<OpeningFieldConfigCard>`）。

- [ ] **Step 4: 运行 `:3005` 测试、类型检查、ESLint 与样式/文案闸门确认 GREEN**

Run:
```bash
cd /home/asus/桌面/ERP/water-erp && \
pnpm --filter web exec tsx --test src/lib/opening-field-helpers.test.ts src/lib/opening-field-ui-contract.test.ts src/lib/past-round-bid-confirm-readonly.test.ts && \
pnpm --filter web exec tsc --noEmit && \
(cd apps/web && npx eslint src/lib/api/bid.ts src/components/projects/opening-field-editor.tsx src/components/projects/opening-field-config-card.tsx src/components/projects/project-stage-timeline.tsx src/components/projects/project-detail-panel.tsx src/lib/opening-field-ui-contract.test.ts) && \
bash scripts/copy-lint.sh --ci && \
bash scripts/check-cgzxui-redcards.sh --ci && \
node scripts/check-hand-class-color.mjs --ci
```
Expected: 全部 PASS，0 error / 0 warning / 0 红牌

- [ ] **Step 5: 提交 Task 4**

```bash
git -C /home/asus/桌面/ERP add \
  water-erp/apps/web/src/lib/api/bid.ts \
  water-erp/apps/web/src/components/projects/opening-field-editor.tsx \
  water-erp/apps/web/src/components/projects/opening-field-config-card.tsx \
  water-erp/apps/web/src/components/projects/project-stage-timeline.tsx \
  water-erp/apps/web/src/components/projects/project-detail-panel.tsx \
  water-erp/apps/web/src/lib/opening-field-ui-contract.test.ts
git -C /home/asus/桌面/ERP commit -m "feat(web): 03 采购文件前移唱标字段配置入口并接入首投锁定态"
```

---

### Task 5: 供应商门户 `:3004` 动态唱标项填报、草稿与防陈旧提交（`apps/supplier-portal-next`）

**Files:**
- Create: `water-erp/apps/supplier-portal-next/src/lib/submit-custom-fields.ts`
- Create: `water-erp/apps/supplier-portal-next/src/lib/__tests__/submit-custom-fields.test.ts`
- Create: `water-erp/apps/supplier-portal-next/src/lib/__tests__/submit-custom-fields-ui-contract.test.ts`
- Modify: `water-erp/apps/supplier-portal-next/src/lib/api/supplier.ts`（`saveBidDraft`、`submitBid` 参数类型）
- Modify: `water-erp/apps/supplier-portal-next/src/components/submitted-bid-summary.tsx`（`SubmittedBidRecord.customFields?: Record<string, string> | null`）
- Modify: `water-erp/apps/supplier-portal-next/src/app/(main)/bids/[id]/submit/page.tsx`

**Interfaces:**
- Consumes: `V3Fields` from `@water-erp/ukey` (Task 1); `OpeningFieldDef`, `isStatutoryKey` from `src/lib/opening-fields.ts`; `GET /supplier-portal/bid-projects/:id` (`openingFieldConfig`, `openingFieldConfigHash`), `saveBidDraft(customFields)`, `submitBid(openingFieldConfigHash)` (Task 3)
- Produces:
  - `getDynamicOpeningFields(config)`
  - `validateDynamicField(field, raw)`
  - `buildSealedCustomFields(dynamicFields, values)`
  - `normalizeFormCustomFields(raw)`
  - `:3004` `/bids/[id]/submit` 完整动态表单、草稿、提交前检查、撤回重投提示与 `OPENING_FIELD_CONFIG_CHANGED` 自愈刷新

- [ ] **Step 1: 编写纯逻辑单测与 UI 契约 RED 测试**

1. 新建 `apps/supplier-portal-next/src/lib/__tests__/submit-custom-fields.test.ts`：
   - `getDynamicOpeningFields` 过滤法定 4 键并保持顺序；
   - `validateDynamicField` 覆盖必填为空（blocking）、选填为空（不阻断）、数字格式（含负数/小数通过、字母阻断）、下拉选项越界（阻断）、超 200 字（阻断）；
   - `buildSealedCustomFields`：0 附加项返回 `undefined`（零漂移）；有附加项且全部留空返回 `{}`；有值则 trim 并仅含非空键；
   - `normalizeFormCustomFields` 兼容 `undefined`/`null`/非法值安全返回 `{}`。
2. 新建 `apps/supplier-portal-next/src/lib/__tests__/submit-custom-fields-ui-contract.test.ts`（使用本门户 `helpers/strip-comments`）：
   - 断言 `submit/page.tsx` 消费 `getDynamicOpeningFields`、`buildSealedCustomFields`、`openingFieldConfigHash`、`OPENING_FIELD_CONFIG_CHANGED`；
   - 断言 `submit/page.tsx` 包含撤回重投提示「标书文件与附加唱标项需重新选择和填写」；
   - 断言数字型附加项使用 `b-inp-no-spin` 与 `ignoreStepKeys`；
   - 断言 `unwrapSealedFields`（`dual-v3-client.ts`）解封含 `customFields` 的 `V3Fields` 时完整保留 `customFields`（行为级加密→解封闭环单测）。

- [ ] **Step 2: 运行 `:3004` 单测确认 RED**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter supplier-portal-next exec tsx --test src/lib/__tests__/submit-custom-fields.test.ts src/lib/__tests__/submit-custom-fields-ui-contract.test.ts`
Expected: FAIL（模块与页面接线尚未实现）

- [ ] **Step 3: 实现 `submit-custom-fields.ts`、API 类型与 `submit/page.tsx` 改造**

1. 创建 `apps/supplier-portal-next/src/lib/submit-custom-fields.ts` 实现上述 4 个纯函数。
2. `apps/supplier-portal-next/src/lib/api/supplier.ts` 与 `submitted-bid-summary.tsx`：补充 `customFields` 与 `openingFieldConfigHash` 可选类型。
3. `apps/supplier-portal-next/src/app/(main)/bids/[id]/submit/page.tsx`：
   - `BidForm` 增加 `customFields: Record<string, string>`（`EMPTY_FORM.customFields = {}`），`acceptRecovery` 与旧 localStorage 草稿恢复统一经 `normalizeFormCustomFields` 兜底，`confirmDeleteDraft` 重置新建 `{ ...EMPTY_FORM, customFields: {} }`；
   - 从 `project?.openingFieldConfig` 派生 `dynamicOpeningFields = getDynamicOpeningFields(project?.openingFieldConfig)`；
   - 在「质量承诺」后、「提交方式」前渲染动态 `.b-form-item`（`text` → `SpInput`、`number` → `SpInput` + `b-inp-no-spin` + `ignoreStepKeys`、`select` → `SpSelect`）；
   - `saveDraft` 仅在 `dynamicOpeningFields.length > 0` 时携带清洗后的 `customFields`；回填服务端草稿同步恢复 `customFields`；
   - 撤回重投提示条：当 `canSubmit && existingSubmission?.status === 'withdrawn' && dynamicOpeningFields.length > 0` 时追加一行说明「重新投递时，标书文件与附加唱标项需重新选择和填写」；
   - `preflightItems` 每项带唯一 `id`（`statutory:*` / `custom:${f.key}`）与 `fixable: boolean`（不再按易重名的 `label` 做 React `key` 或 `PREFLIGHT_FIXABLE` 集合），在「质量承诺」后为每个附加项生成一行（必填空或填了非法值均设 `required: true` 阻断；选填空设 `required: false` 橙色提示）；
   - 点击「正式提交标书」前增加前置轻校验：先拉 `bidApi.getProject(projectId)` 比对 `openingFieldConfigHash`，变化则原地 `setProject(fresh)` 保留 `form` 与文件并 toast 提示补填（不进检查窗/PIN/加密上传）；未变则照常打开检查弹窗；
   - `doSubmit` 构造 `V3Fields` 按 `buildSealedCustomFields` 条件附带 `customFields`，调 `supplierApi.submitBid` 传 `openingFieldConfigHash: project?.openingFieldConfigHash`；
   - `catch` 分支处理 `errCode === 'OPENING_FIELD_CONFIG_CHANGED'`：弹 toast 提示、静默重拉 `bidApi.getProject(projectId)` 更新 `project` 状态（不清空已填 `form` 与已选文件）。

- [ ] **Step 4: 运行 `:3004` 全量单测、tsc、ESLint 与门户文案/红牌检查确认 GREEN**

Run:
```bash
cd /home/asus/桌面/ERP/water-erp && \
pnpm --filter supplier-portal-next test && \
pnpm --filter supplier-portal-next exec tsc --noEmit && \
(cd apps/supplier-portal-next && npx eslint src/lib/submit-custom-fields.ts src/lib/api/supplier.ts src/components/submitted-bid-summary.tsx "src/app/(main)/bids/[id]/submit/page.tsx") && \
bash scripts/copy-lint.sh --ci
```
Expected: 全部 PASS，0 error / 0 warning

- [ ] **Step 5: 提交 Task 5**

```bash
git -C /home/asus/桌面/ERP add \
  water-erp/apps/supplier-portal-next/src/lib/submit-custom-fields.ts \
  water-erp/apps/supplier-portal-next/src/lib/__tests__/submit-custom-fields.test.ts \
  water-erp/apps/supplier-portal-next/src/lib/__tests__/submit-custom-fields-ui-contract.test.ts \
  water-erp/apps/supplier-portal-next/src/lib/api/supplier.ts \
  water-erp/apps/supplier-portal-next/src/components/submitted-bid-summary.tsx \
  "water-erp/apps/supplier-portal-next/src/app/(main)/bids/[id]/submit/page.tsx"
git -C /home/asus/桌面/ERP commit -m "feat(supplier-portal): 投递页支持动态附加唱标项填报、草稿与加密承诺提交"
```

---

### Task 6: 开标记录签字页 PDF 与开标移交文件包纳入附加唱标项（`apps/api/src/bid/`）

**Files:**
- Modify: `water-erp/apps/api/src/bid/opening-sign.service.ts:14-80, 285-336`
- Modify: `water-erp/apps/api/src/bid/opening-sign.service.spec.ts`
- Modify: `water-erp/apps/api/src/bid/bid.service.ts:1452-1600`
- Modify: `water-erp/apps/api/src/bid/bid-handover.spec.ts`

**Interfaces:**
- Consumes: `getDynamicOpeningFields`, `resolveOpeningFieldConfig` from `apps/api/src/bid/opening-field-config.util.ts`
- Produces:
  - `OpeningSignService.buildSnapshot` / `buildDocx`: 快照含 `dynamicFields` 与 `records[].customFields`，docx 表格按配置顺序在「保证金」与「确认状态」间动态追加列（无附加项时表格与原版完全一致）
  - `BidService.buildHandoverPackage`: 移交包 JSON 含 `openingFieldConfig` 与 `openingRecords[].customFields`（并随指纹校验，签字重建包自动保留）

- [ ] **Step 1: 在 `opening-sign.service.spec.ts` 与 `bid-handover.spec.ts` 编写 RED 测试**

1. `opening-sign.service.spec.ts`：
   - 配置了附加项（如「项目经理」「付款方式」）的项目，`buildSnapshot` 返回 `dynamicFields` 与 `records[0].customFields`，`buildDocx` 打包成 XML/文本后包含动态列头与值（空值显 `—`）；
   - 未配置附加项的项目，`dynamicFields` 为 `[]`，`buildDocx` 仍保持既有 6 列标题。
2. `bid-handover.spec.ts`：
   - `completeOpening` 生成的开标文件包 JSON 包含 `openingFieldConfig` 与 `openingRecords[i].customFields`。

- [ ] **Step 2: 运行目标单测确认 RED**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter api test -- "opening-sign.service.spec|bid-handover.spec"`
Expected: FAIL（新增字段与动态列尚未输出）

- [ ] **Step 3: 实现 `opening-sign.service.ts` 与 `bid.service.ts` `buildHandoverPackage`**

1. `opening-sign.service.ts`：
   - `buildSnapshot` 在 `bidProject.select` 补 `openingFieldConfig: true`，在 `bidOpeningRecord.select` 补 `customFields: true`；
   - 计算 `dynamicFields = getDynamicOpeningFields(project).map(f => ({ key: f.key, label: f.label }))`，落入 `OpeningSignSnapshot`，每条 `record` 附 `customFields: (r.customFields as Record<string, string> | null) ?? null`；
   - `buildDocx` 按 `snap.dynamicFields` 动态扩展表头与每行单元格（空显 `—`），有附加项时节标题显示附加项名，无附加项时保持原 6 列与原标题。
2. `bid.service.ts` `buildHandoverPackage`：
   - `projectDetail` `select` 补 `openingFieldConfig: true`；
   - `bidOpeningRecord.findMany` `select` 补 `customFields: true`；
   - `body` 附 `openingFieldConfig: resolveOpeningFieldConfig(projectDetail)`。

- [ ] **Step 4: 运行单测确认 GREEN**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter api test -- "opening-sign.service.spec|bid-handover.spec"`
Expected: PASS，全部通过

- [ ] **Step 5: 提交 Task 6**

```bash
git -C /home/asus/桌面/ERP add \
  water-erp/apps/api/src/bid/opening-sign.service.ts \
  water-erp/apps/api/src/bid/opening-sign.service.spec.ts \
  water-erp/apps/api/src/bid/bid.service.ts \
  water-erp/apps/api/src/bid/bid-handover.spec.ts
git -C /home/asus/桌面/ERP commit -m "feat(bid): 开标记录签字页 PDF 与开标移交文件包纳入附加唱标项"
```

---

### Task 7: 开评标管理端 `:3007` 只读展示与存量回退 + 全量 CI 闸验收（`apps/bid-portal`）

**Files:**
- Modify: `water-erp/apps/bid-portal/src/lib/api/bid.ts:190-208`
- Modify: `water-erp/apps/bid-portal/src/components/opening-hall.tsx:180-195, 518-605, 1485-1610`
- Create: `water-erp/apps/bid-portal/src/lib/__tests__/opening-custom-fields-readonly.test.ts`

**Interfaces:**
- Consumes: `GET /bid/projects/:id/opening-records/draft` (`customFieldsReadOnly: boolean`) and `POST /bid/projects/:id/opening-records` (`SEALED_CUSTOM_FIELDS_READONLY`) from Task 2
- Produces: `:3007` 开标大厅对新提交附加唱标项的只读展示与对存量旧信封的自动回退编辑

- [ ] **Step 1: 在 `apps/bid-portal/src/lib/__tests__/opening-custom-fields-readonly.test.ts` 编写 RED 契约测试**

使用本门户 `helpers/strip-comments`（遵循跨门户单份去注释规范，注意 `bid-portal` 走 Node 原生 `--test` 需加 `// @ts-expect-error` + `.ts` 扩展名），断言：
1. `api/bid.ts` 的 `OpeningDraftResult` 包含 `customFieldsReadOnly?: boolean`；
2. `opening-hall.tsx` 的 `recordDraft` 同步读取 `draft.customFieldsReadOnly`；
3. 当 `recordEntry.readOnly && recordDraft.customFieldsReadOnly` 时：顶部「来自加密承诺 · 自动公布」摘要区渲染动态附加唱标项，底部「主持人补充」区跳过动态附加项输入，且 `handleEnterRecord` 跳过只读动态项校验并不提交可篡改的 `customFields`；
4. `recordDraft.customFieldsReadOnly === false`（存量旧信封）仍保留底部动态项可编辑分支。

- [ ] **Step 2: 运行 `:3007` 单测确认 RED**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter bid-portal test`
Expected: FAIL（新用例未满足）

- [ ] **Step 3: 实现 `apps/bid-portal/src/lib/api/bid.ts` 与 `apps/bid-portal/src/components/opening-hall.tsx`**

1. `apps/bid-portal/src/lib/api/bid.ts`：`OpeningDraftResult` 增加 `customFieldsReadOnly?: boolean;`。
2. `apps/bid-portal/src/components/opening-hall.tsx`：
   - `recordDraft` 状态增加 `customFieldsReadOnly: boolean`（默认 `false`），`openRecordEntry` 读取 `Boolean(draft.customFieldsReadOnly)`；
   - 派生 `const sealedCustomReadOnly = Boolean(recordEntry?.readOnly && recordDraft.customFieldsReadOnly);`；
   - 顶部副文案按 `sealedCustomReadOnly || dynamicFields.length === 0` 分流为 `唱标值由加密承诺验证生成，不可修改；主持人仅补充保证金判定。` vs 存量回退文案；
   - 顶部只读 `bid-tile`：当 `sealedCustomReadOnly` 时，紧接法定 3 项后遍历 `entryFields.filter(f => !isStatutoryKey(f.key))` 只读展示每项 `f.label` 与 `recordDraft.customFields[f.key]?.trim() || '—'`；
   - 下方「主持人补充」遍历 `entryFields` 时，若 `sealedCustomReadOnly && !isStatutoryKey(f.key)` 返回 `null`；
   - `handleEnterRecord`：当 `sealedCustomReadOnly` 时跳过动态字段必填/数值校验，调用 `enterOpeningRecord` 时传 `customFields: undefined`（由后端沿用加密承诺权威值）。

- [ ] **Step 4: 运行 `:3007` 测试、tsc、ESLint 与全量 `pnpm verify`（`TZ=UTC`）确认 GREEN**

Run:
```bash
cd /home/asus/桌面/ERP/water-erp && \
pnpm --filter bid-portal test && \
pnpm --filter bid-portal exec tsc --noEmit && \
(cd apps/bid-portal && npx eslint src/lib/api/bid.ts src/components/opening-hall.tsx) && \
pnpm verify
```
Expected: 全部 PASS，`pnpm verify` 28 步全绿

- [ ] **Step 5: 提交 Task 7**

```bash
git -C /home/asus/桌面/ERP add \
  water-erp/apps/bid-portal/src/lib/api/bid.ts \
  water-erp/apps/bid-portal/src/components/opening-hall.tsx \
  water-erp/apps/bid-portal/src/lib/__tests__/opening-custom-fields-readonly.test.ts
git -C /home/asus/桌面/ERP commit -m "feat(bid-portal): 加密承诺附加唱标项开标大厅只读公布并保留存量回退"
```
