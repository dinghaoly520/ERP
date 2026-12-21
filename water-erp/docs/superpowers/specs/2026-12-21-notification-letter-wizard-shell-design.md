# 通知书弹窗对齐公告向导壳＋文件递送页优化

- 日期：2026-12-21
- 状态：设计定稿（用户确认：系统录入编辑页与中标公告「完全一样」——含页面大小与预览等操作；文件递送页优化）
- 范围：仅 `apps/web/src/components/tender-write/notification-letter-dialog.tsx`（纯壳与版式重构）＋绊线测试更新。业务逻辑零改动。

## 1. 壳重构（对齐 AnnouncementPublishWizard）

弃用 workbench `Modal`，改向导同款**近全屏大壳**：

- 外层 `fixed inset-0 z-[500] flex flex-col`＋蒙层（`oklch(0.975 0.012 258 / 0.72)`＋blur(5px)，点击关闭）；
- 面板 `mx-5 my-5 flex flex-1 flex-col overflow-hidden rounded-[28px]`，瓷面渐变＋方向性双影（与向导逐参数同款）；
- **头部**：图标井（h-10 w-10 rounded-[11px]，Mail）＋标题「中标通知书」＋副行（按步：选择编制方式／系统录入 · 内容编辑／发布配置／文件递送）＋**步骤指示**＋X 关闭（`neu-btn-soft !p-2`）；
  - 系统录入轨：`○ 选择方式 → ○ 内容编辑 → ○ 发布配置`；
  - 文件递送轨（step==='deliver'）：`○ 选择方式 → ○ 文件递送`；
  - 当前步 `text-[var(--accent)] font-semibold`，其余 muted（与向导 `○ →` 形态一致）；
- **体**：`flex-1 min-h-0 overflow-y-auto px-6 py-5`，内凹浅底（`oklch(0.975 0.012 258 / 0.32)`＋inset 双影）——四步内容原样置入；
- **底栏**：`px-6 py-3.5` 渐变＋上 hairline，按钮沿用现有语义与 disabled 条件、统一 `!h-[34px]`（upload：关闭；edit：预览切换组＋返回＋下一步／导出；publish：返回编辑＋生成并发出；deliver：返回选择方式）。

## 2. 编辑页对齐公告编辑器

- 编辑区头部补**进度条**：`{filledCount}/{totalCount} 项已填写`＋「还差 N 项即可完成通知书填写」＋进度条（h-1.5 圆角轨道＋百分比，满额绿色/进行品牌渐变，与公告同款）；
- 字段行：根元素加 `border-b border-[oklch(0.6_0.04_258_/_0.12)] py-3.5` hairline 分割；状态徽标 `rounded-full` → `rounded-[5px]`（对齐 AnnouncementFieldEditor）；
- 双栏结构（编辑区 wb-panel flex-1＋预览 aside flex-[1.1]）与预览操作（通知书/台账切换）保持。

## 3. 文件递送页优化（置入新壳体）

- 公示状态收成**紧凑状态条**（Clock＋一句话，浅底内高光单行卡）；
- 逐家行改**单容器列表**：白瓷容器卡（`oklch(1 0 0 / 0.48)`＋inset 高光）内含表头行（中标人／中标金额／送达状态／操作，12px muted）＋行间 hairline 分割＋四列 grid 对齐（名称弹性／金额 `tabular-nums` 右对齐／状态徽标／按钮）＋行 hover 轻染；
- 状态徽标语义色：未发＝品牌蓝、已发未签收＝橙（warning）、已签收＝灰（muted）；已签收整行置灰＋操作不可达（沿用 `r.disabled` 锁）；
- 行级报错文案与空态（含 winnersLoaded 防误报）逻辑不动。

## 4. 不改的部分

- 全部业务逻辑：系统录入链、公告优先带入、批量连发、锁金额、金额缺失跳过、文件递送链（校验→FileAsset→挂步骤→发出→刷新）、按钮 disabled 语义、状态机（upload/edit/publish/deliver）与切换条件；
- 绊线锚串保持：`step === "deliver"`、`uploadFile(file, 'contract_document'`、`uploadProjectStageAttachment(p.id, 'AWARD_DECISION'`、`disabled={r.disabled || deliverBusyId !== null}`、`winnersLoaded` 等；
- AwardFileMaker 调用面（isOpen/onClose/onPublished/project/tenderType/tenderDraft）不变——壳替换是组件内部事。

## 5. 测试

`notification-letter-delivery-modes.test.ts` 追加/更新读源码断言：壳锚（`fixed inset-0 z-[500]`、`rounded-[28px]`、步骤指示文案「选择方式」「内容编辑」「发布配置」「文件递送」）、进度条锚（还差、progressPercent）、递送列表锚（表头「送达状态」、`rounded-[5px]` 徽标可并入）。全量回归＋tsc＋lint＋文案闸。

## 6. 验收路径

1. 定标 → 中标通知书：弹窗为近全屏大壳，头部步骤指示随轨切换；
2. 系统录入 → 编辑页与中标公告编辑页同尺寸同版式（进度条／字段行／双栏预览）；
3. 发布配置／文件递送页在新壳内呈现（递送为表头＋行列表）；
4. 全部操作行为与重构前一致（发出／批量／锁金额／递送）。
