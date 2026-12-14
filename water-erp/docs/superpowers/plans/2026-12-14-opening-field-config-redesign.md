# 唱标字段配置卡片与模板库全面优化 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 `:3005` 开标确认面板的「唱标字段配置」卡片与「开标记录模板库」弹窗彻底改造成面向采购经办人的纯中文可视化配置界面（隐藏所有内部键、消灭裸 JSON 编辑器、中文化全链路报错），并补齐生效唱标模板驱动监管 CSV 导出的闭环。

**Architecture:** 前端抽离纯逻辑模块 `opening-field-helpers.ts`（统一承载受控草稿 `pendingOption` 收口、自动生成稳定内部 `key`、归一化指纹防轮询清草稿、5 项常用预设与中文校验）和共用可视化组件 `OpeningFieldEditor`（上半区法定四项紧凑标签+折叠改名，下半区自定义行卡+标签式下拉选项输入+常用项一键快添），供主卡片 `OpeningFieldConfigCard` 与模板库弹窗 `OpeningTemplateLibraryDialog`（弹窗内切换编辑视图）共同复用。后端保持全部错误码与 API 形状不变，中文化校验/模板/控制器报错、收紧下拉选项非空校验，并让 `BidService.exportArchivePackage` 在生效模板无 `columns` 但有 `fields` 时自动派生 CSV 导出列。

**Tech Stack:** Next.js 16 + React 19 + Tailwind CSS v4 (cgzxui) + Lucide + Sonner (`apps/web`, `tsx --test`); NestJS 11 + Prisma + Jest (`apps/api`).

**Spec:** `water-erp/docs/superpowers/specs/2026-12-14-opening-field-config-redesign-design.md`

## Global Constraints

- 所有仓库命令从 `/home/asus/桌面/ERP/water-erp` 执行；禁用 `git add -A` / `git add .`，每次只暂存显式文件路径；未获用户明确指示不 `git push`。
- 不改数据库 schema、不改 API 路径与 `{ fields: OpeningFieldDef[] }` 契约形状、不改 `:3007` 与 `:3004` 渲染代码；后端全部错误码（`OPENING_FIELD_CONFIG_INVALID` / `OPENING_FIELD_CONFIG_BODY_INVALID` / `TEMPLATE_DUPLICATE` / `TEMPLATE_NO_FIELDS`）保持原值不变。
- 可见文案、占位符、按钮提示、校验报错中不得出现任何开发者英文词（`key`、`label`、`customFields`、`options`、`prefillFrom`、`amount`、`period`、`qualityTarget`、`bondStatus`、`fromTemplateId`、`kind+name`、`content.fields`、`JSON`）。
- 视觉严守 cgzxui：`apps/web/src/app/globals.css` 既有类优先（`.workbench-input`、`NeuSelect`、`.neu-checkbox`、`.neu-tag`、`.neu-tag__x`、`.neu-btn-xs`、`.neu-btn-soft`、`.neu-btn-primary`、`.wb-alert`、`Modal`）；零 `bg-white`、零 `border-gray-*`、零内联 `boxShadow`、零 emoji（`copy-lint` U6 禁 `🔒` 等，统一 Lucide 图标）、零手写类裸色覆写；所有按钮 `title` ≤8 汉字（`copy-lint` S3 阈值 12 汉字）；`NeuSelect` 显式传 `panelMinWidth={132}` 且同行 `.workbench-input` 用标准 38px 高度对齐。
- 历史轮次只读守卫 `apps/web/src/lib/past-round-bid-confirm-readonly.test.ts` 三处锚点必须完整保留在 `opening-field-config-card.tsx` 中：`const locked = LOCKED_STAGES.includes(bidProject.stage) || readOnly;`、`历史轮次只读——唱标字段配置仅供查看`、`{!readOnly && (`。
- 前端读源码测试必须引用共用去注释模块 `apps/web/src/lib/__tests__/helpers/strip-comments`（不带 `.ts` 扩展名），不得自写去注释正则。

## Review Focus

1. **存量混排顺序不误脏**：若既有项目曾把自定义项排在法定四项中间，编辑器加载后按「法定 4 项在前 + 自定义项在后」展示，但未做任何操作时 `isDirty` 必须为 `false`（保存按钮禁用）；修改其他项并保存后归一且保留原 `key`（归属 Task 2 测试）。
2. **未按回车的待提交下拉选项不丢失**：用户在下拉选项框键入 `含税，不含税` 后不按回车直接点击「保存配置」或「存为模板…」，`materializeOpeningFields` 必须将其拆分、`trim`、去重并合入 `options`，绝不报「请至少添加 1 个可选项」或丢失最后一项（归属 Task 2 测试）。
3. **带空格重名与改名保键**：自定义项命名为 `" 报价 "`（去空格后与法定项重名）或两个附加项重名时，前端校验必须拦截；而将已有自定义项改名、改类型或调序时，其既有 `key` 必须保持不变（归属 Task 2 测试）。
4. **常用项快添键碰撞退化与删后可复选**：当已有字段占用预设键 `projectManager` 但显示名不是「项目经理」时，点快添「项目经理」必须退化生成不冲突的 `custom_<8位>` 键；删除已快添项后该预设须恢复未添加态（归属 Task 2 测试）。
5. **监管 CSV 导出无 `columns` 有 `fields` 的空值与优先级**：生效模板无 `columns` 但有含自定义项的 `fields` 时，记录 `customFields` 为 `null` 或缺键必须导出空串（不崩、不出 `"null"`/`"undefined"`）；同时存在 `columns` 与 `fields` 时仍以 `columns` 为准（归属 Task 1 测试）。

---

### Task 1: 后端校验中文化、下拉选项空白兜底与监管 CSV 导出列派生闭环

**Files:**
- Modify: `water-erp/apps/api/src/bid/opening-field-config.util.ts:1-110`
- Modify: `water-erp/apps/api/src/bid/work-template.service.ts:32-38,65-77,92-98`
- Modify: `water-erp/apps/api/src/bid/bid.controller.ts:729-747`
- Modify: `water-erp/apps/api/src/bid/bid.service.ts:6183-6194`
- Test: `water-erp/apps/api/src/bid/bid-opening-record.service.spec.ts`
- Test: `water-erp/apps/api/src/bid/bid-opening-field-config.endpoint.spec.ts`
- Test: `water-erp/apps/api/src/bid/work-template.service.spec.ts`
- Test: `water-erp/apps/api/src/bid/bid-export-archive.spec.ts`

**Interfaces:**
- Produces (unchanged public signatures, tightened behavior & Chinese error text):
  - `assertValidOpeningFieldConfig(fields: OpeningFieldDef[]): void` — 仍抛 `BadRequestException({ error, code: 'OPENING_FIELD_CONFIG_INVALID' })`，所有 `error` 为纯中文且拒绝 `options` 含非字符串/纯空白项。
  - `WorkTemplateService.create / update / getOpeningFieldsFromTemplate` — `TEMPLATE_DUPLICATE` / `TEMPLATE_NO_FIELDS` 错误文本纯中文。
  - `BidController.setOpeningFieldConfig` — `OPENING_FIELD_CONFIG_BODY_INVALID` 错误文本纯中文。
  - `BidService.exportArchivePackage(id, 'csv', ...)` — 生效 `opening_record` 模板无 `columns` 但有非空 `fields` 时自动派生导出列 `[supplierName, ...fields, decryptResult, confirmStatus]`。

- [ ] **Step 1: 为后端报错中文化、空白选项拒收与 CSV 派生列写失败测试**

在四个既有测试文件中分别追加用例：

1. `water-erp/apps/api/src/bid/bid-opening-record.service.spec.ts`（在 `assertValidOpeningFieldConfig` describe 内）：
```ts
it('select 选项含纯空白或非字符串 → 400 OPENING_FIELD_CONFIG_INVALID', () => {
  for (const badOpts of [[''], ['  ', '正常'], [123 as any]]) {
    expect(() =>
      assertValidOpeningFieldConfig([...DEFAULT_OPENING_FIELDS, { key: 'x', label: '付款方式', type: 'select', options: badOpts }]),
    ).toThrow(BadRequestException);
  }
});

it('全部校验报错文案不含英文技术标识（key/label/options/type/prefillFrom/法定英文键）', () => {
  const cases: OpeningFieldDef[][] = [
    [],
    DEFAULT_OPENING_FIELDS.filter((f) => f.key !== 'amount'),
    [{ ...DEFAULT_OPENING_FIELDS[0], type: 'number' }, ...DEFAULT_OPENING_FIELDS.slice(1)],
    [...DEFAULT_OPENING_FIELDS, { key: '', label: '空键', type: 'text' }],
    [...DEFAULT_OPENING_FIELDS, { key: 'amount', label: '重键', type: 'text' }],
    [...DEFAULT_OPENING_FIELDS, { key: 'x', label: '', type: 'text' }],
    [...DEFAULT_OPENING_FIELDS, { key: 'x', label: '超'.repeat(21), type: 'text' }],
    [...DEFAULT_OPENING_FIELDS, { key: 'x', label: '坏类型', type: 'date' as any }],
    [...DEFAULT_OPENING_FIELDS, { key: 'x', label: '空选项', type: 'select', options: [] }],
    [...DEFAULT_OPENING_FIELDS, { key: 'x', label: '坏来源', type: 'text', prefillFrom: 'rogue' as any }],
  ];
  const techWord = /\b(key|label|options|type|prefillFrom|text|number|select|amount|period|qualityTarget|bondStatus)\b/i;
  for (const fields of cases) {
    let msg = '';
    try {
      assertValidOpeningFieldConfig(fields);
    } catch (e: any) {
      msg = e?.getResponse?.()?.error ?? '';
    }
    expect(msg).not.toBe('');
    expect(msg).not.toMatch(techWord);
  }
});
```

2. `water-erp/apps/api/src/bid/work-template.service.spec.ts` 与 `bid-opening-field-config.endpoint.spec.ts`：断言 `TEMPLATE_DUPLICATE`、`TEMPLATE_NO_FIELDS`、`OPENING_FIELD_CONFIG_BODY_INVALID` 的 `response.error` 不匹配 `/\b(kind|name|fields|fromTemplateId|content)\b/i`。

3. `water-erp/apps/api/src/bid/bid-export-archive.spec.ts`（新增 describe `exportArchivePackage — 生效开标记录模板导出列`）：
```ts
it('生效模板无 columns 但有 fields → 自动按 供应商+fields+解密结果+确认状态 派生列，缺 customFields 输出空串', async () => {
  const prisma = makePrismaMock();
  const svc = await buildService(prisma);
  prisma.workTemplate.findFirst.mockResolvedValue({
    id: 'wt1', kind: 'opening_record', isActive: true,
    content: {
      fields: [
        { key: 'amount', label: '投标报价', type: 'text', required: true },
        { key: 'period', label: '工期', type: 'text', required: true },
        { key: 'qualityTarget', label: '质量承诺', type: 'text', required: true },
        { key: 'bondStatus', label: '保证金', type: 'select', options: ['已缴纳'], required: true },
        { key: 'projectManager', label: '项目经理', type: 'text' },
      ],
    },
  });
  prisma.bidProject.findUnique.mockResolvedValue({
    ...mkProject('ARCHIVED'),
    openingRecords: [
      { id: 'r1', bidSupplierId: 'bs1', supplierName: '甲公司', amount: '100', amountUnit: '万元', period: '90天', qualityTarget: '合格', bondStatus: '已缴纳', decryptResult: '解密成功', confirmStatus: '供应商已确认', customFields: { projectManager: '张工' } },
      { id: 'r2', bidSupplierId: 'bs2', supplierName: '乙公司', amount: '120', amountUnit: '万元', period: '90天', qualityTarget: '合格', bondStatus: '已缴纳', decryptResult: '解密成功', confirmStatus: '待供应商确认', customFields: null },
    ],
  });
  const csv = await svc.exportArchivePackage('p1', 'csv', 'full') as string;
  expect(csv).toContain('"供应商","投标报价","工期","质量承诺","保证金","项目经理","解密结果","确认状态"');
  expect(csv).toContain('"甲公司","100 万元","90天","合格","已缴纳","张工","解密成功","供应商已确认"');
  expect(csv).toContain('"乙公司","120 万元","90天","合格","已缴纳","","解密成功","待供应商确认"');
  expect(csv).not.toContain('undefined');
});

it('生效模板同时存在 columns 与 fields → 仍以 columns 为准', async () => {
  const prisma = makePrismaMock();
  const svc = await buildService(prisma);
  prisma.workTemplate.findFirst.mockResolvedValue({
    id: 'wt2', kind: 'opening_record', isActive: true,
    content: {
      columns: [{ key: 'supplierName', label: '投标人' }, { key: 'amount', label: '总价' }],
      fields: [{ key: 'projectManager', label: '项目经理', type: 'text' }],
    },
  });
  prisma.bidProject.findUnique.mockResolvedValue({
    ...mkProject('ARCHIVED'),
    openingRecords: [
      { id: 'r1', bidSupplierId: 'bs1', supplierName: '甲公司', amount: '100', amountUnit: null, period: '90天', qualityTarget: '合格', bondStatus: '已缴纳', decryptResult: '解密成功', confirmStatus: '供应商已确认', customFields: { projectManager: '张工' } },
    ],
  });
  const csv = await svc.exportArchivePackage('p1', 'csv', 'full') as string;
  expect(csv).toContain('"投标人","总价"');
  expect(csv).not.toContain('"项目经理"');
});
```

- [ ] **Step 2: 运行测试确认新用例全部失败（RED）**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter api test -- bid-opening-record.service.spec bid-opening-field-config.endpoint.spec work-template.service.spec bid-export-archive.spec`
Expected: FAIL（新增的中文文案、空白选项拒收与 CSV `fields` 派生列断言全部红）。

- [ ] **Step 3: 实现 4 处后端修改**

1. `water-erp/apps/api/src/bid/opening-field-config.util.ts`：
   - 新增内部映射 `STATUTORY_LABEL_BY_KEY`（`amount→报价 / period→工期 / qualityTarget→质量承诺 / bondStatus→保证金`）与 `TYPE_LABEL_BY_TYPE`（`text→文本 / number→数字 / select→下拉选择`）；
   - 将 `assertValidOpeningFieldConfig` 的全部报错替换为 spec §4.6 规定的精确纯中文文案；
   - 将 `select` 选项校验收紧为 `!Array.isArray(f.options) || f.options.length === 0 || f.options.some((o) => typeof o !== 'string' || !o.trim())`。
2. `water-erp/apps/api/src/bid/work-template.service.ts`：
   - `TEMPLATE_DUPLICATE`（`create`/`update` 两处）改为 `同名模板已存在，请更换模板名称`；
   - `TEMPLATE_NO_FIELDS` 改为 `该模板未配置唱标字段，无法应用`。
3. `water-erp/apps/api/src/bid/bid.controller.ts`：
   - `OPENING_FIELD_CONFIG_BODY_INVALID` 两处（736 / 745 行）改为 `唱标字段配置与模板不能同时提交` 与 `请提供唱标字段配置或选择要应用的模板`。
4. `water-erp/apps/api/src/bid/bid.service.ts:6183-6194`：
   - 读取 `openingTpl?.content as { columns?: Array<{ key: string; label: string }>; fields?: Array<{ key: string; label: string }> } | null`；
   - 计算 `effectiveOpeningCols`：`columns` 非空用 `columns`，否则若 `fields` 非空则派生 `[{ key: 'supplierName', label: '供应商' }, ...fields.map((f) => ({ key: f.key, label: f.label })), { key: 'decryptResult', label: '解密结果' }, { key: 'confirmStatus', label: '确认状态' }]`；均为空时维持原默认 7 列分支。

- [ ] **Step 4: 运行后端测试与异常文案守卫确认全绿（GREEN）**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter api test -- bid-opening-record.service.spec bid-opening-field-config.endpoint.spec work-template.service.spec bid-export-archive.spec exception-copy.spec`
Expected: PASS（5 个 suite 全部通过）。

- [ ] **Step 5: 提交 Task 1**

```bash
git -C /home/asus/桌面/ERP add \
  water-erp/apps/api/src/bid/opening-field-config.util.ts \
  water-erp/apps/api/src/bid/work-template.service.ts \
  water-erp/apps/api/src/bid/bid.controller.ts \
  water-erp/apps/api/src/bid/bid.service.ts \
  water-erp/apps/api/src/bid/bid-opening-record.service.spec.ts \
  water-erp/apps/api/src/bid/bid-opening-field-config.endpoint.spec.ts \
  water-erp/apps/api/src/bid/work-template.service.spec.ts \
  water-erp/apps/api/src/bid/bid-export-archive.spec.ts
git -C /home/asus/桌面/ERP commit -m "feat(bid): 中文化唱标字段与模板校验文案并支持生效模板按 fields 派生监管导出列"
```

---

### Task 2: 前端纯逻辑模块 `opening-field-helpers.ts` 与 `WorkTemplateRef` 类型修正

**Files:**
- Modify: `water-erp/apps/web/src/lib/api/bid.ts:922-948`
- Create: `water-erp/apps/web/src/lib/opening-field-helpers.ts`
- Test: `water-erp/apps/web/src/lib/opening-field-helpers.test.ts`

**Interfaces:**
- Consumes: `OpeningFieldDef`, `OpeningFieldType`, `StatutoryOpeningKey`, `STATUTORY_OPENING_KEYS`, `DEFAULT_OPENING_FIELDS` from `@/lib/api/bid`.
- Produces (exported from `water-erp/apps/web/src/lib/opening-field-helpers.ts` for Task 3):
  - `export type EditableOpeningField = OpeningFieldDef & { pendingOption?: string };`
  - `export interface OpeningFieldPreset { label: string; preferredKey: string; type: OpeningFieldType; options?: readonly string[]; required: boolean; }`
  - `export const OPENING_FIELD_PRESETS: readonly OpeningFieldPreset[]`（spec §4.2 的 5 项精确值）
  - `export const STATUTORY_DEFAULT_LABELS: Record<StatutoryOpeningKey, string>`（`报价 / 工期 / 质量承诺 / 保证金`）
  - `export function isStatutoryKey(key: string): key is StatutoryOpeningKey`
  - `export function generateCustomFieldKey(existingKeys: Iterable<string>, preferredKey?: string): string`
  - `export function normalizeOpeningFields(fields?: readonly OpeningFieldDef[] | null): OpeningFieldDef[]`
  - `export function openingFieldsSignature(fields?: readonly OpeningFieldDef[] | null): string`
  - `export function toEditableOpeningFields(fields?: readonly OpeningFieldDef[] | null): EditableOpeningField[]`
  - `export function splitOptionTokens(raw: string): string[]`
  - `export function appendOptionTokens(existing: readonly string[] | undefined, raw: string): { options: string[]; added: number; duplicates: string[] }`
  - `export function materializeOpeningFields(draft: readonly EditableOpeningField[]): OpeningFieldDef[]`
  - `export function isDefaultOpeningConfig(fields: readonly OpeningFieldDef[]): boolean`
  - `export function hasCustomizedStatutoryLabels(fields: readonly OpeningFieldDef[]): boolean`
  - `export function addPresetField(draft: readonly EditableOpeningField[], preset: OpeningFieldPreset): EditableOpeningField[]`
  - `export function addBlankCustomField(draft: readonly EditableOpeningField[]): EditableOpeningField[]`
  - `export function validateOpeningFields(fields: readonly OpeningFieldDef[]): string | null`
  - `export function summarizeTemplateFields(fields?: readonly OpeningFieldDef[] | null): { hasFields: boolean; customLabels: string[]; statutoryCustomized: boolean; totalCount: number }`

- [ ] **Step 1: 写 `opening-field-helpers.test.ts` 失败测试（覆盖核心逻辑 + Review Focus #1–#4）**

在 `water-erp/apps/web/src/lib/opening-field-helpers.test.ts` 编写以下测试用例（`node:test` + `node:assert/strict`）：
1. `generateCustomFieldKey`：无 `preferredKey` 时产出 `/^custom_[a-z0-9]{8}$/`；碰撞时自动避撞；有 `preferredKey` 且未被占用时直接用，已被占用时退化为 `custom_<8位>`（Review Focus #4）。
2. `normalizeOpeningFields` & `openingFieldsSignature`：
   - `null`、`undefined`、`[]` 与显式默认 4 项产生完全相同的 `openingFieldsSignature`；
   - 存量把自定义项插在法定四项中间的配置，归一化后变为「法定 4 项在前 + 自定义项在后」且保留自定义项原 `key`，与 `materializeOpeningFields(toEditableOpeningFields(raw))` 序列化严格相等——确保 `isDirty === false`（Review Focus #1）。
3. `appendOptionTokens` & `materializeOpeningFields`：
   - 支持中英文逗号拆分、自动 `trim()`、过滤空串、保序去重并返回 `duplicates`；
   - 下拉项在 `pendingOption: '含税，不含税, 含税'` 未按回车状态下调用 `materializeOpeningFields`，输出 `options: ['含税', '不含税']` 且剥除 `pendingOption`（Review Focus #2）；
   - 非 `select` 项剥除 `options`；所有 `label` 做 `.trim()`；自定义项改名后 `key` 保持不变（Review Focus #3）。
4. `addPresetField` & `addBlankCustomField`：
   - 5 个预设（项目经理、质保期、付款方式、是否含税、偏离说明）的字段与选项匹配 spec §4.2；
   - 已有字段占用 `projectManager` 键但名称为「负责人」时，快添「项目经理」退化生成新 `custom_*` 键不碰撞；删除后再次快添可重新添加（Review Focus #4）。
5. `validateOpeningFields`：
   - 法定项名称为空 → 含「默认必唱项「报价」的显示名称不能为空」；
   - 附加项名称为空 → 含「第 1 个附加唱标项的名称不能为空」；
   - 名称超 20 字 → 含「不能超过 20 个字」；
   - 附加项命名为 `" 报价 "`（去空格后与法定项重名）或两附加项重名 → 含「重复」（Review Focus #3）；
   - 下拉无有效选项 → 含「请至少添加 1 个可选项」；
   - 全部错误文案不匹配 `/\b(key|label|options|type|prefillFrom|customFields|amount|period|qualityTarget|bondStatus)\b/i`。
6. `summarizeTemplateFields` / `isDefaultOpeningConfig` / `hasCustomizedStatutoryLabels`：
   - 空/缺失返回 `hasFields: false`；仅默认 4 项返回 `customLabels: []`、`isDefaultOpeningConfig === true`；含自定义项返回对应中文名数组；修改法定显示名后 `hasCustomizedStatutoryLabels === true`、`isDefaultOpeningConfig === false`。

- [ ] **Step 2: 运行测试确认失败（RED）**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter web exec tsx --test src/lib/opening-field-helpers.test.ts`
Expected: FAIL（`opening-field-helpers` 模块不存在）。

- [ ] **Step 3: 修正 `bid.ts` 的 `columns` 类型并实现 `opening-field-helpers.ts`**

1. `water-erp/apps/web/src/lib/api/bid.ts:922-948`：
   - 定义 `export interface OpeningExportColumn { key: string; label: string }`；
   - 将 `WorkTemplateRef.content.columns`、`createWorkTemplate`、`updateWorkTemplate` 中的 `columns?: string[]` 改为 `columns?: OpeningExportColumn[]`。
2. `water-erp/apps/web/src/lib/opening-field-helpers.ts`：
   - 按 Interfaces 块精确实现全部导出类型、常量与纯函数；
   - `generateCustomFieldKey` 优先使用 `globalThis.crypto?.randomUUID?.().replace(/-/g, '').slice(0, 8)`，兜底 `Math.random().toString(36).slice(2, 10)`，确保 Node 测试环境与浏览器环境一致可用；
   - 法定四项在 `normalizeOpeningFields` 中始终取 `DEFAULT_OPENING_FIELDS` 为骨架，仅沿用输入中的非空 `label`（缺省用默认名），防止脏数据污染法定项类型或选项。

- [ ] **Step 4: 运行单测确认全部通过（GREEN）**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter web exec tsx --test src/lib/opening-field-helpers.test.ts`
Expected: PASS（全部用例通过）。

- [ ] **Step 5: 提交 Task 2**

```bash
git -C /home/asus/桌面/ERP add \
  water-erp/apps/web/src/lib/api/bid.ts \
  water-erp/apps/web/src/lib/opening-field-helpers.ts \
  water-erp/apps/web/src/lib/opening-field-helpers.test.ts
git -C /home/asus/桌面/ERP commit -m "feat(web): 新增唱标字段纯逻辑模块并修正模板导出列类型"
```

---

### Task 3: 共用可视化编辑器、重构主卡片与模板库弹窗 + 源码契约测试与基线清理

**Files:**
- Create: `water-erp/apps/web/src/components/projects/opening-field-editor.tsx`
- Modify: `water-erp/apps/web/src/components/projects/opening-field-config-card.tsx`
- Modify: `water-erp/apps/web/src/components/projects/opening-template-library-dialog.tsx`
- Create: `water-erp/apps/web/src/lib/opening-field-ui-contract.test.ts`
- Modify: `water-erp/scripts/copy-lint-baseline.txt`（通过 `bash scripts/copy-lint.sh --prune-baseline` 自动裁剪，不手改）

**Interfaces:**
- Consumes: Task 2 导出的 `opening-field-helpers.ts` 全部类型与函数；`@/components/workbench` 的 `Modal`、`NeuSelect`；`@/lib/api/bid` 的工作模板与项目配置 API。
- Produces:
  - `OpeningFieldEditor(props: { fields: EditableOpeningField[]; onChange: (next: EditableOpeningField[]) => void; locked: boolean; emptyCustomHint?: string }): JSX.Element`
  - `OpeningFieldConfigCard(props: { bidProject: { id: string; stage: BidStage; openingFieldConfig?: { fields?: OpeningFieldDef[] } | null }; onChanged: () => void; readOnly?: boolean }): JSX.Element`（props 与外部调用完全不变）
  - `OpeningTemplateLibraryDialog(props: { open: boolean; intent: 'manage' | 'save'; onClose: () => void; projectId: string; locked: boolean; currentFields: OpeningFieldDef[]; onChanged: () => void }): JSX.Element`（props 与外部调用完全不变）

- [ ] **Step 1: 编写源码契约测试 `opening-field-ui-contract.test.ts`（RED）**

创建 `water-erp/apps/web/src/lib/opening-field-ui-contract.test.ts`（引入 `./__tests__/helpers/strip-comments`）：
1. 校验 `opening-field-editor.tsx`、`opening-field-config-card.tsx`、`opening-template-library-dialog.tsx` 三个文件（去注释后）：
   - 不包含 `字段键`、`建议英文键`、`customFields`、`prefillFrom`、`kind+name`、`content.fields`、`存为当前项目配置为模板`；
   - `opening-template-library-dialog.tsx` 不包含 `JSON.parse`、`fieldsDraft`、`<textarea`；
   - 三文件不含 `bg-white`、`border-gray-`、内联 `boxShadow`、以及 U6 禁用 emoji（`/🔒|🔓|⚠|✅|⬜|✏|⭐/`）；
   - `opening-field-editor.tsx` 中 `NeuSelect` 显式传入 `panelMinWidth=`，且主行名称框不用 `!h-8`。
2. 校验 `opening-field-config-card.tsx` 草稿同步加固：
   - 包含 `openingFieldsSignature(` 调用且同步 `useEffect` 依赖数组不包含裸 `[bidProject]`；
   - 提交保存与传入弹窗 `currentFields` 均经 `materializeOpeningFields(`。
3. 校验 `opening-template-library-dialog.tsx` 保留既有 `columns`：
   - 更新模板时保留 `...(original?.content ?? {})`，不覆盖丢弃 `columns`。

- [ ] **Step 2: 运行源码契约测试确认失败（RED）**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter web exec tsx --test src/lib/opening-field-ui-contract.test.ts`
Expected: FAIL（`opening-field-editor.tsx` 尚未创建，且现有组件含 `字段键`、`customFields`、`JSON.parse` 等）。

- [ ] **Step 3: 实现 `OpeningFieldEditor`（`apps/web/src/components/projects/opening-field-editor.tsx`）**

严格按 spec §4.3 与 Global Constraints 实现：
- 上半区「默认必唱项」：
  - 标题行：「默认必唱项」+ 可见辅助文字「系统固定，不可删除」；`!locked` 时右侧显示「调整显示名」（若 `hasCustomizedStatutoryLabels` 则附「已自定义」徽标）折叠切换按钮；
  - 默认摘要态：`flex flex-wrap gap-2` 展示 4 项紧凑胶囊，每项用 Lucide `<Lock size={12} />` + `f.label` + 方式小字（前 3 项「自动提取」、保证金「下拉选择」）；
  - 展开改名区：2×2 响应式网格（`grid-cols-1 sm:grid-cols-2 gap-2.5`），每格标出默认标准名（`STATUTORY_DEFAULT_LABELS[key]`）+ 标准 `.workbench-input`（`maxLength={20}`）；底部展示可见提示「自定义名称仅用于开标大厅录入与唱标表展示，供应商门户此四列保持标准名称。」以及「还原默认名称」按钮（有修改时显示）。
- 下半区「附加唱标项」：
  - 标题行：「附加唱标项」+「开标时由主持人人工录入」+ 非空时显示 `共 N 项`；
  - 空态区分 `!locked` 引导文案与 `locked` 只读文案（`emptyCustomHint ?? '本项目未配置附加唱标项。'`）；
  - 每条附加项使用轻量内嵌行卡（cgzxui `bg-[var(--surface)]` + 顶部内高光，无 `min-w-[760px]` 宽表、零横向滚动）：
    - 主行 `flex flex-wrap items-center gap-2`：等宽序号 + 标准 38px `.workbench-input`（`flex-1 min-w-[160px]`，手动点击新增时用 ref 自动聚焦新行名称框）+ `<NeuSelect className="w-[116px]" panelMinWidth={132}>`（文本 / 数字 / 下拉选择）+ `<label>` 包裹 `.neu-checkbox` +「必填」+ `!locked` 时上移/下移/删除（`is-danger`）三按钮（`title` 分别为 `上移` / `下移` / `删除`）；
    - `type === 'select'` 时行卡内次行展开标签式可选项编辑器：已有选项渲染为 `.neu-tag is-on`（`!locked` 时带 `.neu-tag__x` 删钮），尾部配受控输入框（绑定 `f.pendingOption ?? ''`，`placeholder="输入选项后按回车"`，支持 `Enter` 提交、逗号拆分、`Backspace` 空框删尾项、`onBlur` 自动收口）+「添加」轻按钮；重复选项用 `toast.info('选项已存在')` 提示；无选项且无待输入文字时展示可见提示「请至少添加 1 个可选项」。
  - `!locked` 底部添加区：「常用快速添加：」+ 5 个 `OPENING_FIELD_PRESETS` 按钮（同名已存在时禁用并显示 Lucide `<Check size={12} />`，否则 `<Plus size={12} />`）+「添加自定义项」按钮。

- [ ] **Step 4: 重构 `OpeningFieldConfigCard`（`apps/web/src/components/projects/opening-field-config-card.tsx`）**

按 spec §4.4 实现：
- 保留 3 处 `past-round-bid-confirm-readonly.test.ts` 锚点：
  - `const locked = LOCKED_STAGES.includes(bidProject.stage) || readOnly;`
  - 锁定横幅含 `历史轮次只读——唱标字段配置仅供查看。`
  - 顶部工具行由 `{!readOnly && (` 包裹
- 用 `const serverSignature = useMemo(() => openingFieldsSignature(bidProject.openingFieldConfig?.fields), [bidProject.openingFieldConfig]);` 与 `useEffect(..., [bidProject.id, serverSignature])` 同步重置草稿，彻底防轮询清草稿；
- `const materialized = useMemo(() => materializeOpeningFields(fields), [fields]);`
- `const dirty = useMemo(() => JSON.stringify(materialized) !== serverSignature, [materialized, serverSignature]);`
- `const alreadyDefault = useMemo(() => isDefaultOpeningConfig(materialized), [materialized]);`
- 工具行左侧：「存为模板…」「管理模板库」「恢复默认」（`disabled={locked || alreadyDefault}`，确认弹窗文案中文化）；右侧：「保存配置」（`disabled={locked || saving || !dirty}`，`title` 不超过 8 字：`配置已锁定` / `无修改`）；
- 保存时直接校验 `validateOpeningFields(materialized)` 并提交 `setOpeningFieldConfig(bidProject.id, { fields: materialized })`；
- 嵌入 `<OpeningFieldEditor fields={fields} onChange={setFields} locked={locked} />`；
- 将 `materialized` 传给 `<OpeningTemplateLibraryDialog currentFields={materialized} ... />`（确保未回车选项在存为模板时同样生效）。

- [ ] **Step 5: 重构 `OpeningTemplateLibraryDialog`（`apps/web/src/components/projects/opening-template-library-dialog.tsx`）**

按 spec §4.5 实现：
- 彻底删除 `JSON.parse`、`fieldsDraft`、`<textarea>` 与开发者注释；
- 支持同弹窗内 `editing` 双视图切换：
  - 列表视图（`editing === null`）：
    - 顶部纯中文说明横幅；
    - 每张模板卡展示名称、「生效中」徽标、更新时间、「含导出列预设」（若有 `columns`）、以及 `summarizeTemplateFields(t.content.fields)` 渲染的可视化字段摘要胶囊（`默认 4 项` + 附加项名称小标签；无 `fields` 提示「未配置唱标字段，暂不可应用」）；
    - 操作按钮保留应用 / 设为生效 / 编辑 / 删除，所有 `title` 控制在 ≤8 汉字（`应用到此项目`、`设为生效`、`编辑模板`、`删除模板`）；
    - 底部「将当前唱标配置存为模板：」区，提交前调用 `validateOpeningFields(currentFields)` 拦截不完整草稿。
  - 编辑视图（`editing !== null`）：
    - 弹窗标题或顶部栏带「← 返回模板列表」按钮；
    - 模板名称输入框（`maxLength={50}`）；
    - 正文嵌入 `<OpeningFieldEditor fields={editing.fields} onChange={...} locked={false} emptyCustomHint="该模板未配置附加唱标项。" />`（若原模板无 `fields`，由 `toEditableOpeningFields(null)` 以默认 4 项起底）；
    - 使用 `Modal` 固定 `footer` 放「取消」「保存模板」；保存时走 `materializeOpeningFields` + `validateOpeningFields` + `updateWorkTemplate(editing.id, { name: editing.nameDraft.trim(), content: { ...(original?.content ?? {}), fields: nextFields } })` 保留原有 `columns`。

- [ ] **Step 6: 运行前端全部相关单测与四项门禁（含清理 S3 基线）**

Run:
```bash
cd /home/asus/桌面/ERP/water-erp
pnpm --filter web exec tsx --test \
  src/lib/opening-field-helpers.test.ts \
  src/lib/opening-field-ui-contract.test.ts \
  src/lib/past-round-bid-confirm-readonly.test.ts \
  src/lib/refresh-button-wording.test.ts
bash scripts/copy-lint.sh --prune-baseline
bash scripts/check-cgzxui-redcards.sh --files \
  apps/web/src/components/projects/opening-field-editor.tsx \
  apps/web/src/components/projects/opening-field-config-card.tsx \
  apps/web/src/components/projects/opening-template-library-dialog.tsx
node scripts/check-hand-class-color.mjs --ci
```
Expected:
- 4 个 web 单测文件全部 PASS；
- `copy-lint.sh --prune-baseline` PASS 且 `scripts/copy-lint-baseline.txt` 中 `opening-field-config-card.tsx` 的旧 S3 条目被移除（基线只减不增）；
- `check-cgzxui-redcards.sh` 0 处违规；
- `check-hand-class-color.mjs --ci` PASS。

- [ ] **Step 7: 提交 Task 3**

```bash
git -C /home/asus/桌面/ERP add \
  water-erp/apps/web/src/components/projects/opening-field-editor.tsx \
  water-erp/apps/web/src/components/projects/opening-field-config-card.tsx \
  water-erp/apps/web/src/components/projects/opening-template-library-dialog.tsx \
  water-erp/apps/web/src/lib/opening-field-ui-contract.test.ts \
  water-erp/scripts/copy-lint-baseline.txt
git -C /home/asus/桌面/ERP commit -m "feat(web): 唱标字段配置卡与模板库可视化重构，彻底去除英文键与裸 JSON"
```

---

### Task 4: 全量 `pnpm verify` 验证与 `:3005` 真实页面端到端走查

**Files:**
- 无代码改动（若验证发现问题则在对应文件修复并追加独立 fix 提交）

- [ ] **Step 1: 运行全量本地 CI 镜像验证（`pnpm verify`）**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm verify`
Expected: 全步通过（0 失败，包含 `TZ=UTC` 下全部单测、8 门户 tsc、copy-lint、cgzxui 红牌、hand-class-color）。

- [ ] **Step 2: 确认本地 `:3005` 与 `:4001` 运行中，并在真实浏览器走查 `SWHI-YQ-2026120901`**

核实项（走查完成后还原测试项目的 `openingFieldConfig` 与临时测试模板，保持测试项目干净）：
1. 登录 `:3005`（`Swhi-CGZX-05` / `Swhi-CGZX-05@2026`），打开项目 `SWHI-YQ-2026120901`（「开标确认面板测试项目」）→ 打开开标确认面板 → 滚动至「唱标字段配置」卡片；
2. 截屏并核验默认态：无「字段键」列、无英文标识、无横向滚动条（`scrollWidth <= clientWidth`）、法定 4 项紧凑标签可见、「保存配置」和「恢复默认」初始禁用；
3. 展开「调整显示名」核验 2×2 输入与说明文字、收起；
4. 点击常用项「+ 付款方式」一键快添：核验名称/下拉类型/3 个预设选项标签完整生成、常用项胶囊变灰带勾选；
5. 点击「+ 添加自定义项」新增一条下拉项，输入中文名，在选项输入框键入 `选项A，选项B` **不按回车**直接点「保存配置」：核验保存成功、刷新面板后 2 个附加项与 `选项A / 选项B` 完整回读，且无控制台报错；
6. 打开「管理模板库」：把当前配置存为临时模板 → 核验卡片展示可视化字段摘要标签 → 点击「编辑」进入同弹窗可视化编辑视图（无 JSON 文本框）修改保存 → 删除该临时模板 → 卡片点「恢复默认」并保存，清理还原测试项目。

- [ ] **Step 3: 汇报最终结果与未推送提交数**

提醒用户当前本地新增提交尚未推送，等待用户明确授权是否 `push`。
