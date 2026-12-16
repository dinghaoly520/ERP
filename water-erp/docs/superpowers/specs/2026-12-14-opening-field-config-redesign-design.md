# 唱标字段配置卡片与模板库全面优化设计

日期：2026-12-14  
状态：**已批准（2026-12-14，方案 A + 实际代码复审 6 项修订 + 方向 ① 监管导出闭环）**  
范围：`:3005` 采购管理工作台「开标确认面板 → 唱标字段配置」卡片、配套「开标记录模板库」弹窗、后端唱标字段/模板校验报错文案，以及 `bid.service.ts` 监管 CSV 导出在生效模板仅含 `fields` 时的导出列自动派生。

---

## 1. 意图与背景

采购管理工作台（`:3005/projects`）项目详情 → 开标确认面板中的「唱标字段配置」卡片，当前以开发者视角组织界面，对采购经办人极不友好：

1. **直接暴露内部字段键（`key`）**：表格第二列叫「字段键」，法定四项直接展示 `amount`、`period`、`qualityTarget`、`bondStatus`；新增自定义项要求经办人手填「建议英文键」，再填一遍中文「标签」。
2. **模板库编辑暴露裸 JSON**：打开「管理模板库」点击编辑，直接弹出 `<textarea>` 要求编辑 JSON 数组，并附带 `{ key, label, type, options, required, prefillFrom }` 开发者注释；模板列表只显示字段数量，看不出具体包含哪些唱标项。
3. **技术词汇外泄到业务文案与报错**：卡片底部说明写着 `值落开标记录 customFields`；前后端校验报错混有 `key`、`label`、`options`、`text/number/select`、`kind+name`、`content.fields`、`fromTemplateId`；模板库底部存在病句「存为当前项目配置为模板」。
4. **布局与高频场景倒挂**：80% 的项目保持默认四项不变，另外 20% 只需顺手加 1～2 个项目专属唱标项；现状却固定渲染 7 列 `min-w-[760px]` 宽表（容易撑出横向滚动条），`!h-8` 输入框与 38px `NeuSelect` 上下错位，下拉选项靠手敲逗号分隔字符串。
5. **模板「设为生效」与监管导出脱节**：界面承诺「设为生效后监管导出按此模板输出」，但「存为模板」仅写 `{ fields }` 不写 `columns`，而 `bid.service.ts:6185` 监管 CSV 导出只读 `content.columns`，导致生效唱标模板无法驱动导出列。

**核心目标**：将其彻底改造成**完全面向采购经办人的中文业务配置界面**，清除所有开发者概念，修补上述代码隐患，同时保持后端数据结构、`:3007` 开标大厅、`:3004` 供应商开标大厅、开标确认签名与历史项目数据 100% 向后兼容。

---

## 2. 目标、非目标与反目标

### 目标（Goals）
- 界面零「字段键」概念与零英文技术标识；法定四项绑定固定内置键，新增自定义项由系统自动生成稳定内部键且改名时不变。
- 主卡片采用「法定默认项紧凑摘要 + 自定义唱标项独立配置 + 常用项一键快添」的上下分区布局，消除 760px 横向滚动。
- 下拉选项改用可视化标签式输入（支持回车/逗号拆分、点击删除、自动去重、失焦及提交统一收口，绝不丢最后一个选项）。
- 模板库列表展示可读的字段摘要标签；编辑模板在同弹窗内切换到可视化编辑视图（彻底移除裸 JSON 文本框），无损保留模板既有导出列（`content.columns`），并修正前端 `columns` 类型定义。
- 监管 CSV 导出闭环（方向 ①）：保留 `content.columns` 优先；当生效模板未配置 `columns` 但配置了 `fields` 时，自动派生导出列（`供应商` + 模板 `fields` + `解密结果` + `确认状态`）。
- 前端提示、前端预检与后端校验报错全部中文化；清除 `scripts/copy-lint-baseline.txt` 中本文件存量 S3 违规。
- 顺带修复草稿在 WS 推送 / 30s 断线轮询时被清空的既有隐患。

### 非目标（Non-goals）
- 不修改数据库 schema、REST API 路由路径或 `{ fields: OpeningFieldDef[] }` 契约形状。
- 不修改 `:3007` 开标大厅、`:3004` 供应商大厅、开标确认签名哈希计算逻辑（`:3004` 法定四列维持其固定显示名称契约）。
- 不新增底部「开标表头实时预览」条。
- 不新增监管导出列（`WorkTemplate.content.columns`）的独立手工配置 UI。

### 反目标（Anti-goals）
- 任何可见文本、占位符、按钮提示、报错中残留 `key`、`label`、`customFields`、`options`、`prefillFrom`、`amount`/`period`/`qualityTarget`/`bondStatus`、`JSON` 等开发者词汇。
- 编辑已有自定义项名称时改写其内部 `key`。
- 编辑含 `content.columns` 的存量 `opening_record` 模板时丢失 `columns`。
- 破坏历史轮次只读闸门（`apps/web/src/lib/past-round-bid-confirm-readonly.test.ts`）或开标后锁定态（`OPENING`/`EVALUATING`/`ARCHIVED`）。
- 触犯 cgzxui 红牌、手写类颜色覆写闸或文案巡检闸（含 U6 禁 emoji、S3 `title` 不得 ≥12 汉字）。

---

## 3. 备选方案对比（Approaches）

| 方案 | 形态 | 权衡 | 结论 |
|---|---|---|---|
| **方案 A（选定）** | 上下分区：法定四项收成紧凑摘要条（按需折叠改名）+ 自定义项独立行卡 + 常用项一键快添 + 模板库复用可视化编辑器 | 契合 80% 不改默认四项 / 20% 顺手加 1～2 项的高频行为；卡片紧凑无横向滚动；法定四项不默认暴露输入框，也契合 `:3004` 法定列固定名称现状。代价是不再支持将自定义项插排到法定四项中间（实际开标唱标几乎无此需求）。 | **已选定** |
| 方案 B | 保留单表结构，仅删掉「字段键」与独立选项列，法定与自定义在同一清单中编辑并可互调顺序 | 保留自定义项穿插法定四项的能力，改动更直接；但默认未改动的项目仍长期占 4 行表单高度，主次不如方案 A 分明。 | 放弃 |
| 方案 C | 方案 A + 底部「开标表头实时预览」条 | 增加所见即所得反馈，但多占面板纵向空间；开标确认面板已有多个卡片，偏向过度装饰。 | 放弃 |

---

## 4. 详细设计

### 4.1 数据兼容、受控草稿形状与内部键策略

数据结构与接口沿用现有 `OpeningFieldDef`（`{ key, label, type, options?, required?, prefillFrom? }`）与 `PUT /bid/projects/:id/opening-field-config`。

1. **受控草稿数据结构（纯数据流，无子组件内部隐态）**：
   - 编辑器草稿行类型：`EditableOpeningField = OpeningFieldDef & { pendingOption?: string }`；
   - 其中 `pendingOption` 保存某条下拉选择项的选项输入框里「已打字、尚未按回车」的草稿文本；
   - 统一纯函数 `materializeOpeningFields(draft: EditableOpeningField[]): OpeningFieldDef[]`：
     - 将每条 `select` 项的 `pendingOption` 按中英文逗号（`,` / `，`）拆解、与既有 `options` 合并，逐项 `.trim()`、过滤空串、保序去重；
     - 非 `select` 项剥离 `options`；
     - 所有字段的 `label` 做 `.trim()`，并剥离 `pendingOption` 临时字段；
     - 按 `[...法定四项, ...自定义项]` 顺序输出最终提交数组；
   - **「保存配置」「存为模板」「保存模板编辑」三处全部统一经 `materializeOpeningFields()` 出口**，彻底杜绝「输入完选项直接点保存或存为模板导致最后一个选项丢失」的问题。

2. **读写分组与归一化指纹**：
   - 法定四键固定为 `STATUTORY_OPENING_KEYS = ['amount', 'period', 'qualityTarget', 'bondStatus']`。
   - `normalizeOpeningFields(fields)` 将任意合法输入（含 `null`/`undefined`）拆分为法定四项（按 `amount → period → qualityTarget → bondStatus` 固定顺序，保留已保存 `label`，锁定 `type`、`required: true`、`prefillFrom` 与保证金 `options`）+ 自定义项（保留原相对顺序与原 `key`）。
   - **同步指纹与脏检查基准**：`serverSignature = JSON.stringify(normalizeOpeningFields(bidProject.openingFieldConfig?.fields))`。
     - 脏检查：`JSON.stringify(materializeOpeningFields(draft)) !== serverSignature`。
     - `null` 与显式保存默认 4 项拥有完全一致的归一化指纹，避免等价抖动；极少数曾把自定义项插在法定项前的存量项目打开时也不会误亮「保存配置」。

3. **内部键自动生成规则（纯函数，对用户完全不可见）**：
   - **普通新增自定义项**：生成 `custom_<8位小写字母数字>`（优先 `crypto.randomUUID().replace(/-/g, '').slice(0, 8)`，兜底 `Math.random().toString(36).slice(2, 10)`），与当前列表已有 `key` 碰撞时循环重试。
   - **常用项一键快添**：优先使用 4.2 节的内置语义键；若当前列表已存在该键，则自动退化为 `custom_<8位>` 避撞。
   - **键稳定性铁律**：自定义项一旦进入草稿（来自服务端回读、模板加载、快添或手动新增），后续修改名称、填写方式、选项、必填或上下调序，**严禁改写其 `key`**。

---

### 4.2 常用唱标项快捷预设（已批准）

内置 5 个采购开标高频预设：

| 显示名称 | 内置内部键 | 填写方式 | 预设可选项 | 默认必填 |
|---|---|---|---|---|
| 项目经理 | `projectManager` | 文本（`text`） | — | 否 |
| 质保期 | `warrantyPeriod` | 文本（`text`） | — | 否 |
| 付款方式 | `paymentTerms` | 下拉选择（`select`） | `一次性付清`、`按进度付款`、`验收后付款` | 否 |
| 是否含税 | `taxIncluded` | 下拉选择（`select`） | `含税`、`不含税` | 否 |
| 偏离说明 | `responseDeviation` | 文本（`text`） | — | 否 |

交互规则：
- 点击预设胶囊 → 向自定义唱标项列表末尾追加一条完整预填项（仍可自由改名、改填写方式、改选项、改必填、调序或删除）。
- 判重：若当前列表已有 `label.trim()` 与预设名称相同的项，该预设胶囊置灰禁用并显示 Lucide `<Check />` 图标，防重复添加。
- 锁定/只读态（`locked === true`）：不渲染快捷添加区。

---

### 4.3 共用可视化编辑器组件：`OpeningFieldEditor`

新建共用组件 `apps/web/src/components/projects/opening-field-editor.tsx`，同时服务于主卡片 `OpeningFieldConfigCard` 与模板库弹窗 `OpeningTemplateLibraryDialog` 的编辑视图。

#### 分区细则

1. **上半区：默认必唱项（固定 4 项）**
   - 标题行：左侧「默认必唱项」+ 可见辅助说明「系统固定，不可删除」（**不藏在 `title` 属性里**，消除 `copy-lint` S3）。
   - 摘要态（默认收起）：`flex-wrap` 四联紧凑标签块，每项用 Lucide `<Lock size={12} />`（**严禁使用 emoji 图标，遵守 copy-lint U6**）+ 当前 `label` + 方式说明（前 3 项「自动提取」、保证金「下拉选择」）。
   - **折叠「调整显示名」入口（已批准）**：
     - 仅在 `!locked` 时显示切换按钮「调整显示名」（若已有法定项名称偏离默认值，附标「已自定义」）。
     - 展开后呈 2×2 响应式网格（窄屏单列），每格标出系统标准名（报价/工期/质量承诺/保证金）+ 标准 `.workbench-input`（`maxLength={20}`），并附可见说明：「自定义名称仅用于开标大厅录入与唱标表展示，供应商门户此四列保持标准名称。」以及「还原默认名称」轻按钮（仅在有偏离时展示）。
     - 锁定态若存在已改名的法定项，摘要卡片直接展示已保存名称。

2. **下半区：附加唱标项（自定义项）**
   - 标题行：左侧「附加唱标项」+ 辅助说明「开标时由主持人人工录入」；非空时右侧展示「共 N 项」。
   - **空态**：
     - `!locked`：「当前仅使用默认 4 项唱标；如需补充其他唱标内容，可点选下方常用项，或添加自定义项。」
     - `locked`：由宿主传入文案（主卡片默认「本项目未配置附加唱标项。」；模板视图「该模板未配置附加唱标项。」）。
   - **单条自定义项行卡**（`flex-wrap` 布局，常规宽度与窄面板均无横向滚动）：
     - **主行对齐规范（实际代码复审修订）**：
       - 序号徽标（`1, 2…`，`tabular-nums`）；
       - 唱标项名称输入框：使用标准 **38px** `.workbench-input`（不加 `!h-8`，与 `NeuSelect` 38px 完美等高对齐），`placeholder="如：项目经理、质保期"`，`maxLength={20}`，手动点击「添加自定义项」产生的新行自动聚焦；
       - 填写方式选择器：`NeuSelect`，显式传 **`panelMinWidth={132}`**（避免默认 280px 弹层遮挡右侧控件），宽度约 `w-[116px]`，三项：文本 / 数字 / 下拉选择；
       - 必填复选框：`.neu-checkbox` 配可点击 `<label>`「必填」；
       - 排序与删除按钮（`!locked` 时渲染）：上移（`ArrowUp`，`title="上移"`）、下移（`ArrowDown`，`title="下移"`）、删除（`Trash2` 或 `X`，`is-danger`，`title="删除"`）；首项禁上移、末项禁下移。所有按钮 `title` ≤8 汉字。
     - **下拉可选项区（仅 `type === 'select'` 时展开）**：
       - 已添加的选项以 `.neu-tag is-on` 标签胶囊横向折行展示，未锁定时每项带 `.neu-tag__x` 删除按钮；
       - 未锁定时尾部提供受控输入框（绑定 `field.pendingOption ?? ''`，`placeholder="输入选项后按回车"`）与「添加」轻按钮；
       - 交互规则：
         - 按 `Enter` 或点「添加」调用纯函数拆分（支持中英文逗号 `,` / `，` 一次添加多项）、`trim()`、去重，并清空 `pendingOption`；命中重复时 toast 轻提示「选项已存在」；
         - `pendingOption` 为空时按 `Backspace` 删除最后一个选项标签；
         - `onBlur` 失焦时自动将非空 `pendingOption` 提交为选项标签；
       - 当前 `options` 为空且 `pendingOption` 为空、未锁定时，下方显示一行提示「请至少添加 1 个可选项」；锁定态仅只读展示已配置选项胶囊。
   - **底部添加区**（仅 `!locked` 渲染）：
     - 「常用快速添加：」行 + 5 个预设项胶囊（Lucide `<Plus />` / `<Check />`）；
     - 「+ 添加自定义项」按钮。

---

### 4.4 主卡片外壳：`OpeningFieldConfigCard`

文件：`apps/web/src/components/projects/opening-field-config-card.tsx`

- **Props 与历史轮次只读闸门契约（必须保留以下 3 处断言锚点）**：
  - `const locked = LOCKED_STAGES.includes(bidProject.stage) || readOnly;`
  - 锁定横幅：`readOnly` 态 `历史轮次只读——唱标字段配置仅供查看。`；阶段锁定态 `开标已开始，唱标字段配置已锁定（《招标投标法》开标程序确定性）`。
  - 顶部工具行保持由 `{!readOnly && (` 包裹（满足 `past-round-bid-confirm-readonly.test.ts`）。
- **防误清草稿加固（已批准）**：
  - `useEffect` 同步草稿依赖改为 `[bidProject.id, serverSignature]`（归一化配置快照指纹），彻底避免宿主 `BidConfirmPanel` 在 WS 推送或 30s 断线轮询调用 `refreshDetail()` 时重置未保存草稿。
- **顶部工具行**：
  - 左侧：`存为模板…`、`管理模板库`、`恢复默认`（`disabled={locked || isAlreadyDefault}`，保留确认弹窗「恢复为默认 4 项唱标字段？现有附加项及自定义显示名将被清空，保存后生效。」）；
  - 右侧：`保存配置`（`neu-btn-primary`，`disabled={locked || saving || !dirty}`，简短 `title` 如 `无修改` / `配置已锁定`）。
- **前端校验（纯中文，主卡片与模板编辑器共用纯函数）**：
  1. 法定四项齐全且每项名称 `trim()` 非空（提示「默认必唱项「报价」的显示名称不能为空」）、≤20 字；
  2. 每个附加项名称 `trim()` 非空（提示「第 N 个附加唱标项的名称不能为空」）、≤20 字（提示「唱标项「xxx」的名称不能超过 20 个字」）；
  3. **名称判重**（全字段 `label.trim()` 比对）：提示「唱标项名称「xxx」重复，请修改后再保存」；
  4. 下拉选择类（经 `materializeOpeningFields` 收口后）至少有 1 个非空选项：提示「唱标项「xxx」为下拉选择，请至少添加 1 个可选项」。

---

### 4.5 模板库弹窗：`OpeningTemplateLibraryDialog` 与前端类型修正

文件：
- `apps/web/src/components/projects/opening-template-library-dialog.tsx`
- `apps/web/src/lib/api/bid.ts`

1. **修正 `WorkTemplateRef` 类型定义（`apps/web/src/lib/api/bid.ts:927,940,945`）**：
   - 将 `columns?: string[]` 修正为 `columns?: Array<{ key: string; label: string }>`，与后端 `bid.service.ts:6185` 对齐。
2. **弹窗双视图设计（实际代码复审修订，不叠二层 Modal）**：
   - **列表视图（默认）**：
     - 顶部说明横幅：「应用」= 将模板的唱标字段套用到当前项目（开标开始后锁定）；「生效中」模板供监管导出使用，同类同时仅一个生效，生效中不可删除。
     - 每张模板卡片展示：
       - 名称 + 「生效中」徽标 + 更新时间 + 「含导出列预设」标注（若有 `columns`）；
       - **字段可视化摘要**：展示「默认 4 项」+ 附加唱标项名称小标签（如 `项目经理`、`付款方式`）；若仅有默认 4 项显示「仅默认 4 项（报价、工期、质量承诺、保证金）」；若无 `fields` 警告「未配置唱标字段，暂不可应用」；
       - 操作按钮：应用 / 设为生效 / 编辑 / 删除（所有按钮 `title` 严格 ≤8 汉字，如 `应用到此项目` / `设为生效` / `编辑模板` / `删除模板`，杜绝 S3 风险）。
     - 底部「存为模板」区：
       - 修正病句：「将当前唱标配置存为模板：」；
       - 副文：「将当前配置的 N 项唱标字段（含未保存修改）存为可复用模板，模板名称不可重复。」；
       - 保存前执行共用中文校验（接收的 `currentFields` 已由主卡片经 `materializeOpeningFields` 统一收口，防未回车选项遗漏与空白行提交）。
   - **编辑视图（点击某模板「编辑」后在同弹窗内切换）**：
     - 顶部提供「← 返回模板列表」按钮 + 模板名称输入框（`maxLength={50}`）；
     - 正文直接渲染 `<OpeningFieldEditor locked={false} ... />`；若存量模板原本无 `fields`（仅含 `columns`），以默认 4 项起底；
     - 底部使用 `Modal` 固定 `footer` 放「取消」与「保存模板」；
     - 保存时走 `materializeOpeningFields()` + 共用中文校验，提交 `{ name: name.trim(), content: { ...(original?.content ?? {}), fields } }`，无损保留既有 `columns`（存量仅含 `columns` 的模板保存后一并补齐 `fields` 并转为可应用模板）；
     - 彻底删除 `JSON.parse`、`fieldsDraft` 与开发者注释。

---

### 4.6 后端改动：报错文案中文化 + 下拉选项兜底 + 监管 CSV 导出闭环（方向 ①）

1. **`apps/api/src/bid/opening-field-config.util.ts`**：
   - 新增内部映射：法定四键 → 中文名（`报价 / 工期 / 质量承诺 / 保证金`），填写方式 → 中文名（`文本 / 数字 / 下拉选择`）。
   - 校验报错中文化（错误码保持 `OPENING_FIELD_CONFIG_INVALID`）：
     - 配置为空：`唱标字段配置不能为空`
     - `key` 为空：`唱标项「${label}」缺少内部标识，请重新添加后再试`
     - `key` 重复：`存在重复的唱标项标识，请刷新后重试`
     - `label` 为空：`唱标项名称不能为空`
     - `label.length > 20`：`唱标项「${label.slice(0, 20)}」的名称不能超过 20 个字`
     - `type` 非法：`唱标项「${label}」的填写方式无效，仅支持文本、数字或下拉选择`
     - 法定项 `type` 被改：`默认必唱项「${statutoryName}」的填写方式不可修改（固定为${typeLabel}）`
     - `select` 选项兜底收紧：拒绝非数组、空数组、或含非字符串/纯空白项的 `options`（`!Array.isArray(f.options) || f.options.length === 0 || f.options.some((o) => typeof o !== 'string' || !o.trim())`），报错 `唱标项「${label}」为下拉选择，请至少提供 1 个非空可选项`
     - `prefillFrom` 非法：`唱标项「${label}」的自动提取来源配置无效`
     - 缺法定项：`默认必唱项「${statutoryName}」不可从配置中删除`

2. **`apps/api/src/bid/work-template.service.ts`**：
   - `TEMPLATE_DUPLICATE`（`create` / `update` 两处）：`同名模板已存在，请更换模板名称`
   - `TEMPLATE_NO_FIELDS`：`该模板未配置唱标字段，无法应用`

3. **`apps/api/src/bid/bid.controller.ts`**：
   - `OPENING_FIELD_CONFIG_BODY_INVALID`（736 / 745 行）：
     - `唱标字段配置与模板不能同时提交`
     - `请提供唱标字段配置或选择要应用的模板`

4. **监管 CSV 导出列派生闭环（方向 ①，`apps/api/src/bid/bid.service.ts:6184-6193`）**：
   - 保留既有 `openingTpl.content.columns` 最高优先级（存量配了 `columns` 的模板零变化）；
   - 当 `openingCols` 缺失/为空、但 `openingTpl.content.fields` 为非空数组时，自动派生导出列：
     ```ts
     [
       { key: 'supplierName', label: '供应商' },
       ...openingFields.map((f) => ({ key: f.key, label: f.label })),
       { key: 'decryptResult', label: '解密结果' },
       { key: 'confirmStatus', label: '确认状态' },
     ]
     ```
   - 仍沿用现有取值行（先取记录法定专属列，未命中回退 `customFields[c.key]`，仍无则空串）；
   - 当既无 `columns` 也无 `fields`（或无生效模板）时，照旧回退默认 7 列。
   - 补充单元测试至 `bid-export-archive.spec.ts`：覆盖「有 `columns` 走 `columns`」「无 `columns` 有 `fields` 自动派生列并取 `customFields` 值」「无生效模板回退默认 7 列」三条分支。

---

### 4.7 视觉规范、测试与验收

- **视觉规范（cgzxui）**：沿用 `apps/web/src/app/globals.css` 既有令牌与类；零 `bg-white`、零 `border-gray-*`、零内联 `boxShadow`、零 emoji（U6）、零手写类裸颜色覆写、按钮 `title` ≤8 汉字（S3）；运行 `bash scripts/copy-lint.sh --prune-baseline` 清除本文件历史 S3 基线。
- **自动化测试**：
  - 前端新增纯逻辑与源码契约单测（位于 `apps/web/src/lib/`）：覆盖内部 `key` 自动生成与避撞、改名保键、归一化指纹防误脏、5 个常用项快添与防重、标签式选项拆分/trim/去重/`pendingOption` 统一收口、中文校验与同名判重、组件与模板弹窗的可见文本/占位符/校验文案无英文技术词且无 JSON 编辑器；
  - 保持 `apps/web/src/lib/past-round-bid-confirm-readonly.test.ts` 与 `refresh-button-wording.test.ts` 全绿；
  - 后端单测：补齐中文化报错断言、`select` 含空白选项拒收用例、以及 `bid-export-archive.spec.ts` 的生效模板 `fields` 派生导出列用例；
  - 全量 `pnpm verify`（`TZ=UTC`）全绿。
- **真实界面验视**：在 `:3005/projects` 打开测试项目 `SWHI-YQ-2026120901` 的开标确认面板，实测默认态、折叠展开法定改名、常用项一键快添、新增下拉自定义项（标签增删/逗号拆分/不回车直接点保存与存为模板）、模板库预览与可视化编辑、保存后刷新回读、无横向滚动与零控制台报错。

---

## 5. 已确认的裁定记录

1. 法定四项保留折叠式「调整显示名」入口（展开区明示仅影响开标大厅，供应商门户四列维持标准名）。
2. 常用项快添预设 5 项：项目经理、质保期、付款方式、是否含税、偏离说明。
3. 前端新增「唱标项名称不可重复」校验；后端不强加名称唯一约束。
4. 防误清草稿加固：草稿同步依赖改为 `(projectId, 归一化配置指纹)`。
5. 后端下拉选项拒绝空白项 + 汉化控制器两条参数错误文案。
6. 存量仅含导出列的模板在可视化编辑保存时保留 `columns` 并补齐 `fields`。
7. 监管 CSV 导出在生效模板无 `columns` 但有 `fields` 时自动派生导出列，并修正前端 `WorkTemplateRef.content.columns` 类型。
