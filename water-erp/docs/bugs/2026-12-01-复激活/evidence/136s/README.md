# 136s 证据目录：供应商门户同类浅色字加深

修复提交：`6b834e6e6`（本地 main，未推送）。票面：`docs/bugs/2026-12-01-复激活/票修队列.md` 行 34。

## 根因与修法（口径沿用 136i/136q）

供应商门户残留一批 Element Plus 浅色调文字（#909399 / #999 / #aaa / #529b2e / #e6a23c / #b88230 / #409eff / #67c23a）与两处 `text-warning`（门户无深色 warning 令牌，136i 已定用括号工具类 `text-[#895700]`，先例 `text-[#b3261e]`）。纯灰弱色一律换 `var(--fg-2)`（oklch(0.47 0.025 258)，136q 起 `--muted-foreground` 即其别名）；带色相的按底色实测加深到 ≥4.6:1；底色/边框/布局不动；图标色不动（奖杯图标豁免，票面已裁定）。

改动面（8 个文件）：

| 文件 | 改动 |
|---|---|
| `src/styles/pages/opening.css` | 11 处 color：`.presence`/`.presence .num` #529b2e→#015d2d；`.records-count`/`.stage-hint`/`.hall-table-empty`/`.rq-tag--info-plain` #909399→var(--fg-2)；`.empty` #999→var(--fg-2)；`.mismatch` #e6a23c→#895700；`.rq-alert--success` #529b2e→#015d2d；`.rq-alert--warning` #b88230→#7a4d00；`.rq-input-number:disabled` #aaa→var(--fg-2) |
| `src/app/(main)/bids/[id]/round-quote/page.tsx` | statusColors 五态：pending/closed→var(--fg-2)、open→#1e55a4、sealed→#7a4d00、published→#006731（同时作文字与边框色） |
| `src/app/(main)/award-letters/page.tsx` | 5 处 `text-gray-400` 字段名→`text-muted-foreground`（=fg-2） |
| `src/app/(main)/announcements/[id]/page.tsx` | 删除 `metaLabelColor` 分支着色函数 + 去掉行内 color |
| `src/styles/pages/announcements.css` | `.meta-chip-label` 补 `color: var(--fg-2)` |
| `src/app/(main)/my-bids/[projectId]/opening-hall/page.tsx` | 异议弹窗「请填写异议原因」text-warning→text-[#895700] |
| `src/app/(main)/profile/page.tsx` | 「资质与联系人修改保存后立即生效（不走审核）」text-warning→text-[#895700] |
| `src/lib/__tests__/weak-tone-text.test.ts` | 新增 8 条用例（11 处选择器逐个锁值、opening.css 弱值黑名单清扫、statusColors 精确锁、round-quote 无漏网弱值、award-letters 断言、公告双文件断言、列表 muted 保持、两处 text-[#895700]） |

## 对比度实测（oklch→LMS→线性 sRGB→WCAG 相对亮度，算术为权威）

底色取各元素真实底色：#f0f9eb（success 提示条/在线徽标）、#fdf6ec（warning 提示条）、#ecf5ff（rq-tag 底）、#f5f7fa（禁用输入框）、白（text-[#895700] 两处）、chip 底=55% 白叠页底（≈rgb 249,251,255）。

| 位置 | 改前 | 改后 |
|---|---|---|
| rq-tag 待开放/已结束 #909399 on #ecf5ff | 2.80 | fg-2 6.19 |
| rq-tag 报价中 #409eff on #ecf5ff | 2.55* | #1e55a4 6.57 |
| rq-tag 已截止 #e6a23c on #ecf5ff | 1.99 | #7a4d00 6.61 |
| rq-tag 已公布 #67c23a on #ecf5ff | 2.05* | #006731 6.37 |
| rq-alert--success #529b2e on #f0f9eb | 3.52 | #015d2d 7.44 |
| rq-alert--warning #b88230 on #fdf6ec | 3.65 | #7a4d00 6.78 |
| presence 在线/实时 #529b2e on #f0f9eb | 3.52 | #015d2d 7.44 |
| mismatch（大厅三处）#e6a23c on 白 | 2.28 | #895700 6.13 |
| 禁用输入框 #aaa on #f5f7fa | ≈2.4 | fg-2 6.19 |
| 灰字 #909399/#999 on 白 | 2.85/2.85 | fg-2 6.82 |
| 公告 chips 预算/金额标签 --success(oklch .64) on chip 底 | 3.05 | fg-2 6.60 |
| 公告 chips 日期标签 --warning(oklch .72) on chip 底 | 2.47 | fg-2 6.60 |
| 异议原因/资质提示 text-warning(oklch .72) on 白 | 2.33 | #895700 6.13 |

*改前值为参照记录（这两态本轮才显式化）；其余改前值即修复前真实渲染值。

## 测试与闸门（测试先行）

- RED：8 条用例先写，改前 5 红（11 处锁值、黑名单、statusColors、award-letters、公告双文件）；修复后 8/8 绿。
- 门户全量 `tsx --test` 666/666 绿；`tsc --noEmit` 0 错；`node scripts/check-hand-class-color.mjs --ci`「没有新增（基线内存量 24 处）」；`bash scripts/copy-lint.sh` ✓。

## 证据文件

| 文件 | 说明 |
|---|---|
| 样张-改前改后对照-多轮报价与大厅.png | 两列样张：真实 opening.css 经 file:// 直载，改前列行内复刻旧值、改后列真实现值；round-quote 标签为 statusColors 真值行内呈现。经视觉模型逐项核对：两列元素齐全、左浅右深、底色未动、无溢出断裂 |
| 样张-改前改后对照-公告详情字段名.png | chips 两列样张：改前复刻 metaLabelColor 旧分支（--success/--warning/灰），改后走真实 announcements.css（fg-2）。开发库无可达真实样本（见下），故出样张 |
| 真实页-公告列表-公示期满徽标muted不变.png | 蜀通登录公告列表：首行「公示期满」徽标 computed color = --fg-2 = --muted-foreground（136q 起同值，本轮未动 muted 语义） |
| 真实页-个人中心-变更弹窗资质提示行.png | 「申请资料变更」弹窗资质 tab 页脚提示行，computed color = rgb(137,87,0)=#895700 ✓ |
| 真实页-成交履约-空态页渲染正常.png | 蜀通无中标通知书 → 空态页正常渲染（页面不炸；字段名行属有数据形态，由用例+样张覆盖） |

**真实页可达性受限说明**（只读探查开发库）：

- 多轮报价页成员闸：DMGY 项目成员「四川水网大岷管业有限公司」无 User 行（运行期供应商、口令未知），登录不进 → 样张替代。
- 开标大厅：库内无 OPENING 阶段项目 → 大厅元素以样张覆盖（CSS 与页面共用 opening.css，锁值用例逐选择器钉死）。
- 成交通知书有数据行属「成都世纪远景汽车贸易有限公司」（非种子、口令未知，不重置他人口令）→ 空态实截 + 用例锁字段名类名。
- 公告详情 chips：带字段表的未过公示期公告都不在蜀通可见公司（公司隔离）→ 样张替代。

登录走查均为只读操作（开关 tab、打开弹窗未提交），fetch 登出收尾；单设备预检：登录前核 webSessionId=null、最近操作为 13:07 登出。

## 范围外遗留（票面裁定或另票）

- `.hall-desc__group th` #8a97ab（2.75:1）：A-113 刻意分组表头设计，136i 已裁定不动。
- `.hall-desc th` / `.hall-table th` #5a6d8a：实测 4.99 / 4.89 ≥4.5，达标未动。
- `.top-badge` danger 变体（--danger 白底 ≈4.03、浅红底 ≈3.8）：红语义、非纯灰弱色，票面未列。
- `text-danger` 8 处（--danger on 白 4.03）：同上。
- 奖杯/装饰图标（award-letters 🏆）：票面裁定豁免——图标非阅读文字。
