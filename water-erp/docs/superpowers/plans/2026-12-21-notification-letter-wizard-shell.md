# 通知书向导壳对齐 实现计划（内联执行）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 通知书弹窗换公告向导同款近全屏壳（头部步骤指示＋内凹体＋底栏），编辑页对齐公告编辑器（进度条＋hairline 行），文件递送页列表化。

**Spec:** `docs/superpowers/specs/2026-12-21-notification-letter-wizard-shell-design.md`

## Global Constraints

- 仅 `notification-letter-dialog.tsx`＋`notification-letter-delivery-modes.test.ts`；业务逻辑/状态机/按钮 disabled 语义零改动。
- 绊线锚串保持（`step === "deliver"`、`uploadFile(file, 'contract_document'`、`uploadProjectStageAttachment(p.id, 'AWARD_DECISION'`、`disabled={r.disabled || deliverBusyId !== null}`、`winnersLoaded`）。
- 向导壳参数逐款照抄 `announcement-publish-wizard.tsx:1738-1810/2289-2310`（z-[500]/rounded-[28px]/头部渐变+hairline/内凹体/底栏渐变+34px 按钮组）。
- 图标井/卡片用向导同款内联样式常量（壳本体允许，与向导一致；禁扁平 shadow/bg-white/外框线）。
- git 提交带路径；测试 `cd apps/web && npx tsx --test <文件>`；收尾全量＋tsc＋lint＋copy-lint。

## Task 1: 壳重构

- [ ] 失败测试先行：delivery-modes 追加壳锚断言（`fixed inset-0 z-[500]`、`rounded-[28px]`、chips 文案「选择方式」「内容编辑」「发布配置」）→ 跑红
- [ ] 弃 `Modal`：`if (!isOpen) return null`＋外层 `fixed inset-0 z-[500]`＋蒙层（点击 onClose）＋`mx-5 my-5 rounded-[28px]` 瓷面面板（渐变/双影照抄向导）
- [ ] 头部：Mail 图标井（h-10 rounded-[11px] accent 染底）＋「中标通知书」＋按步副行＋步骤 chips（deliver 轨两步/其余三步，当前步 accent 加粗）＋`neu-btn-soft !p-2` X
- [ ] 体：`flex-1 min-h-0 overflow-y-auto px-6 py-5`＋内凹浅底（inset 双影），四步分支原样置入
- [ ] 底栏：渐变＋上 hairline；按钮语义沿用、主按钮 `neu-btn-primary !h-[34px]`、次按钮 `neu-btn-soft !h-[34px]`；edit 步预览切换组留左（justify-between）；「← 返回上传」改「← 返回选择方式」
- [ ] 跑测试绿＋tsc；提交

## Task 2: 编辑页对齐公告编辑器

- [ ] 失败断言：「还差」、`progressPercent`、`rounded-[5px]` → 红
- [ ] 编辑区头部：`{filledCount}/{totalCount} 项已填写`＋`还差 N 项即可完成通知书填写`＋进度条（h-1.5 轨道＋%，满额 `oklch(0.6 0.13 164)`/进行品牌渐变——照抄公告 ：1722-1741）
- [ ] 字段行根元素 `border-b border-[oklch(0.6_0.04_258_/_0.12)] py-3.5`；徽标 `rounded-full`→`rounded-[5px]`
- [ ] 跑绿＋tsc；提交

## Task 3: 文件递送列表化＋绊线收口

- [ ] 失败断言：表头「送达状态」 → 红
- [ ] 公示状态紧凑条（Clock＋一句话浅底单行卡）；逐家行改单容器列表：白瓷容器＋表头行（中标人/中标金额/送达状态/操作 12px muted）＋行 hairline＋`grid-cols-[minmax(0,1fr)_auto_auto_auto]` 对齐＋金额 tabular-nums 右对齐＋状态 pill（未发 accent/已发未签收 warning/已签收 muted）＋行 hover 轻染；行级报错/空态/锁逻辑不动
- [ ] 全量＋tsc＋lint＋copy-lint；提交
