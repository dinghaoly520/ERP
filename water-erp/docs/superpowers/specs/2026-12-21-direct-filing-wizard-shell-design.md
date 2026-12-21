# 直接采购备案表编写——套用通知书向导壳 UI（同款设计第 2 例）

- 日期：2026-12-21
- 状态：定稿（用户指令「按相同的 ui 设计优化」——沿用 2026-12-21-notification-letter-wizard-shell-design 已批准设计，零新裁定）
- 范围：仅 `apps/web/src/components/projects/direct-filing-dialog.tsx`＋新绊线测试。业务逻辑零改动。

## 改动（与通知书同款逐一对应）

1. **壳**：弃 workbench `Modal` → 向导近全屏大壳（`fixed inset-0 z-[500]`＋蒙层点击关闭〔沿用 busy 守卫〕＋`mx-5 my-5 rounded-[28px]` 瓷面面板）；头部＝图标井（ClipboardList）＋「直接采购备案表 · 备案表编写」＋副行「集团采购管理办法 附件6」＋X（`neu-btn-soft !p-2`）；单步流程不设步骤 chips；体＝内凹浅底滚动区（双栏原样置入）。
2. **编辑区头部**：`{filledCount}/{totalCount} 项已填写`＋勾选提示＋**填写进度条**（还差 N 项＋h-1.5 条＋%，满额绿/进行品牌渐变——同款）。
3. **字段行**：去「带边框字段卡」→ `border-b border-[oklch(0.6_0.04_258_/_0.12)] py-3.5` hairline 平铺行；徽标 `rounded-full`→`rounded-[5px]`；勾选行（RADIO_ROWS）同样去卡改 hairline 行、「已勾选」徽标方形化。
4. **底栏**：渐变＋上 hairline＋`justify-end`；取消＝`neu-btn-soft !h-[34px]`、生成备案表并上传＝`neu-btn-primary !h-[34px] disabled:opacity-50`（icon 去包装直排）。
5. **不改**：RADIO_ROWS 语义、`handleGenerateAndUpload`、必填闸、大写联动、预览 aside（flex-[1.05]）、既有法定用词（绊线 `announcement-legal-wording` 须保持绿）。

## 测试

新 `apps/web/src/lib/direct-filing-wizard-shell.test.ts`（读源码）：壳锚（`fixed inset-0 z-[500]`、`rounded-[28px]`）、进度条锚（`progressPercent`、「还差」）、hairline 行锚、方形徽标锚（`rounded-[5px] px-2 py-0.5`、无 `rounded-full px-2 py-0.5`）、底栏 34px 锚。
