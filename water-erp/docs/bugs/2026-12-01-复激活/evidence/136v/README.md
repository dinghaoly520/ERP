# 136v · 个人中心 --success/--warning 令牌取色文字对比度不足（裁定 A：深色文字令牌对）

本地派生票（136s 两轮评审范围外遗留；票面见票修队列 136v 行）。**2026-12-14 用户裁定 A**：门户加一对深色文字令牌整面替换（不选 B 逐处括号深值、不选 C 维持现状）。修复提交：`c5c69910a`（首批）＋ `c57abcb1a`（评审二批）。

## 一、裁定与实现

- **令牌对**（globals.css 生效 :root 层——定义 `--success/--warning` 的同一层，先例：双 :root 层改第一层无效）：
  - `--success-text: #006731`——白底 7.04 / --surface 6.74 / success-soft 12% tint 上 6.24
  - `--warning-text: #7a4d00`——白底 7.27 / warning-soft 14% 上 6.47 / 8% tint 上 6.81
  - 全部 ≥4.6（136s 口径），对照现状：--success 白底 3.15、--warning 2.55、warning-soft 上 2.27（计算值与 136s 票证实测吻合，脚本经线性化修正后先用现状值回验）
- **替换面**：profile.css 文字 `color:` 19 处（.crp-ft-h.ok/.crp-cc-hint/资质徽标 qc-st·qual-status-badge/KPI 值/各 hint/crp-tag/cr-wait/reason-card/next-days——background、dot、timeline-fill 共 5 处非文字不动）＋证书页与 CA 组件 tsx 6 处文字（ukey 未绑定横幅、ca-selftest-dialog 底部说明横幅、ca-login-card 成功行、ca-binding-wizard 已绑定标题双分支与绑定成功行）
- **图标按 136s 口径保留色调**：个人中心横幅三角（var(--warning)）、Landmark（var(--success)）、selftest 勾/警图标不动
- 136s 已落的字面深值（#015d2d/#895700/#7a4d00）不动——两套并存，令牌为后续正路（bids/ukey/dashboard 的其余令牌取色文字按此渐进迁移）

## 二、测试（先红后绿）

`weak-tone-text.test.ts` 新增 136v 段 5 条：生效层令牌定义锁值（含「必须落在定义 --success/--warning 的层」）、profile.css 文字色零残留全表扫、-text 用量 ≥19 防零星改、关键选择器逐个锁值、证书页/CA 组件 tsx 剩余计数（图标 1 处豁免）＋新写法出现断言。修前 5 红（含 ukey 横幅实得 1 处旧写法）→ 修后：本文件 21/21、门户全量 720/720、tsc 0 错、copy-lint ✓、check-hand-class-color --ci 无新增。一处 136k 时代绊线（ukey-status-copy.test.ts:178 锁旧令牌字面）随口径更新为 -text 对——该断言本意是「标题色跟判定走」，非锁弱值。

## 三、UI 实演（2026-12-14，开发环境 :3004，重庆蜀通）

只读走查（登录前核 webSessionId=null；走完 fetch 登出、复核会话释放）。

| 场景 | 计算色实证 | 截图 |
|---|---|---|
| 企业信息→资质信息：证照健康 KPI（80%、有效 3/已过期 1）、资质卡「有效／已过期」徽标 | `rgb(0,103,49)`＝#006731（KPI 与 approved 徽标）、`rgb(122,77,0)`＝#7a4d00（warning KPI）——根上两令牌按 #006731/#7a4d00 解析 | 修后-3004-蜀通-资质KPI与徽标深色令牌.png |
| 证书与U盾：未绑定提示横幅（warning-soft 底） | 横幅 className 已带 `text-[var(--warning-text)]`、计算色 `rgb(122,77,0)`＝#7a4d00、底 oklch 0.72/0.15/72 @14% | 修后-3004-蜀通-证书页未绑定横幅深琥珀.png |

## 四、独立评审（首轮 2026-12-14）

结论：**必改 2、建议 3、存疑 1**。评审者独立复算对比度（oklch→sRGB 线性化，现状基线 3.15/2.55 精确复现校准、tint 宣称差 ≤0.03）、核令牌同层（全库唯一 :root 定义 1672 块）、19 处零残留＋5 实底/8 color-mix 底保留、tsx 剩 4 处全是图标、双闸绿、720 用例 11 连绿（首跑 1 红＝已知 crypto 错钥 flake）。

- **必改 1（已修，`c57abcb1a`）**：变更申请状态胶囊 `.cr-pill { color: var(--st) }`（profile.css:408）经 custom property 间接取色仍是浅令牌（12px/700 文字 2.20:1）——字面扫描拦不住。修法：两页 `RECORD_STATUS`/`STATUS` 映射加 `text` 字段（-text 令牌）喂 `--st-text`；rail（背景条）/胶囊底色/`.cr-diff-ar` 箭头仍走 `--st`；REJECTED 的 danger 族按 136s 裁定仍范围外（红色语义待统一另票）。
- **必改 2（已修，同提交）**：证照健康结论句 `.qual-health-message { color: var(--c,…) }`（profile.css:156；qualifications.tsx `qualHealthTone`）14px/800 文字 success 3.01/warning 2.44:1。修法：`qualHealthTone` 加 `text` 字段喂 `--ct`；环弧 stroke 仍走原色（存疑 1）；expired 分支 danger 族同上范围外。
- **建议 ①（已修）**：新增绊线「-text 令牌只许出现在 color: 声明」（自定义属性定义豁免）——杀「.qual-kpi-dot--success 的 background 换 -text」类变异。②（已修）136k 绊线注释笔误 `--warning/--warning` → `--success/--warning`。③ copy-lint 基线换文件提示经 `--prune-baseline` 复核无 diff（文案搬运自别处，基线未变）。
- **存疑 1（记录待验收时呈报）**：健康环弧 stroke warning 2.55:1——WCAG 1.4.11 非文字要 3:1；按图标口径保留且有文字标签兜底，是否加深待裁定。
- **范围外渐进迁移清单**（裁定 A 后续正路，本票不动）：bids.css:294-296/440-441/974/979、dashboard.css:19/72/141/157/192、ukey.css:22（.ca-summary 无引用＝死规则）、qualifications.tsx:43-51 QUAL_TYPE_TOKENS 字面（#dd9314 2.55 等 11px 文字）、notifications/page.tsx:43-48 TONE_COLOR。

## 五、二批实演补记（`c57abcb1a`）

蜀通只读走查（资质 tab）：证照健康结论句「有证照过期，请尽快更新」在场（danger 分支＝范围外口径，lab(53.8…) 与 --danger 一致）；`.cr-pill` 无真实数据（库内 ProfileChangeRequest 0 行），以注入探针在真实样式表上量计算色——PENDING 形态 `rgb(122,77,0)`＝#7a4d00、APPROVED 形态 lab(60.1,-46.5,27.9)＝#006731，探针即用即删。截图：修后-3004-蜀通-证照健康结论句与胶囊探针.png。修后全量 724/724、tsc 0、copy-lint ✓、颜色闸无新增。

## 六、二批独立评审（2026-12-14，对增量 `c57abcb1a`）

结论：**必改 2、建议 3、存疑 1**（评审者亲测变异 M3–M6 全杀、724/724 与 tsc 0 复现、REJECTED/expired 走 danger 与 136s 范围外裁定忠实）。

- **必改 1（已修，`1d536538d`）**：第三条间接路在证书页 KPI——ukey/page.tsx 把 `var(--success)`/`var(--${bindingCard.tone})` 挂进 `--kpi-tone`，globals.css `.kpi-card__value { color: var(--kpi-tone,…) }` 接力成 24px/800 文字；warning 态 2.55:1 连大字 3:1 都不过（tone 可达：签名证书过期，ukey-status-copy.ts:30）。修法：两处换 `var(--success-text)`/`var(--${bindingCard.tone}-text)`（tone∈success|warning 均有 -text 对）；136k 绊线字面同步。**建议③ SpKpi（sp-page-hero.tsx）同款 tone 直通但零生产调用方——注释标记复用口径（须传 -text 类深色令牌）**。
- **必改 2（已修，同提交）**：二批新用例只锁映射常量、没锁挂载传参——亲测删两处 `"--st-text": …` 仍绿（经 CSS 回退静默退浅）。补两行传参锁（与 qual 路径 `"--ct"` 同款），删传参即红。
- **建议 ①（已修）**：守卫正则伪类误报（`.foo:hover` 的 prop 捕获成 foo）——负向后行补 `.#:>-` 字符＋合成样本自证用例（伪类 color 不误伤、background 仍被抓）。②（已记录）「-text 只许 color:」现只扫 profile.css——tsx `bg-[var(--…-text)]` 与其他样式表是盲区，守卫注释已写明口径；后续如扩面另票。③（随必改 1 落实，见上）。
- **存疑 1（验收时呈报）**：KPI success 分支 3.15:1 过大字 AA（3:1）但低于门户 4.6 目标——大字要不要同尺待裁定；另健康环弧 stroke 2.55 vs 非文字 3:1（首评存疑 1）同呈。
- **范围外清单补充**：notifications TONE_COLOR→notifications.css:27、my-bids stageColor→bids.css:542/635、dashboard cat.color→dashboard.css:161、company-links --card-color（只染图标井，图标口径非文字）。

三批实演补记：蜀通未绑定/无证书助手，toned KPI 无真实态——登录页注入探针量 `.kpi-card__value` 计算色：`--kpi-tone: var(--warning-text)`→rgb(122,77,0)、`var(--success-text)`→rgb(0,103,49)、旧挂法 var(--warning)→lab(67.2,22.9,68.7)（浅）。修后全量 727/727、tsc 0、双闸绿。

## 七、三批独立评审（2026-12-14，对增量 `1d536538d`）

结论：**必改 1（置信 0.8）、建议 2、存疑 1**。核过无恙项：tone 类型与两值 -text 对齐、sccaOnline 三态分支正确、SpKpi 零调用方属实、M1–M4 变异全杀、727/727 与 tsc 0 亲跑复现。

- **必改 1（已修，`50e3f5d32`）**：第四条间接路——QUAL_TYPE_TOKENS 的 `value` 字面与浅令牌**逐字节同值**（安全生产许可证 oklch(0.72 0.15 72)＝--warning 2.55、质量管理体系认证 oklch(0.64 0.15 152)＝--success 3.15，本机实算），经 `--c` 落到 `.qual-type-label`（12px/700）与 `.qc-t`（11px/700）作类型名文字——同卡右侧状态徽标已 -text、左侧类型名仍浅。修法照 pattern：词表加 `text` 字段喂 `--ct`（恰 2 处，达标类 brand 6.12/brand-deep 8.66/water 5.43 不 text 化），dot 图标/进度条底色仍走 `--c`。评审者自注「字面值非 var() 拼写、严格口径可降存疑」——因值同源、同卡双口径、修法同 pattern，按必改处置（如不认可验收时可回退本提交）。
- **建议 ②（已修）**：守卫正则抽模块级共享常量（守卫与自证同一份，防两份拷贝漂移——「守卫回退旧版」是五变异中唯一存活者）。**③（已修）**：值段排除 `{`——元素选择器伪类（`a:hover`）、嵌套选择器、`::placeholder` 均不再误报，border-color（有意拦）仍被抓。
- **存疑 1（验收时呈报）**：`qualTypeMeta` 中性兜底 oklch(0.6 0.02 258)＝3.94:1（12px 文字 <4.5）——34 类词表仅 7 类有专色、其余全走它且压过 CSS 兜底；灰域归 136s 域非本票（蜀通实测在库类型名正是「体系认证」走此兜底）。
- **合并范围外清单**：bids.css:94 `color: var(--stage-c)`（stageMap/STAGES 值未全量核）、dashboard.css:132 同款＋`--c/--g`（cat.color/n.color）、my-bids `.mb-stage-label`（stageColor）、bids/[id] `--sc` 徽标、notifications `.notif-icon`（图标）、company-links `--card-color`（仅图标井+底色，非文字路）。

四批实演补记：词表两类在蜀通种子数据未现身（在库类型名为短类目「体系认证」等→中性兜底 3.94，即存疑 1 灰域实测吻合）——探针实证 `.qual-type-label` 计算色：带 `--ct: var(--warning-text)`→rgb(122,77,0)、不带走回退 oklch(0.72 0.15 72)（链路如设计）。截图：修后-3004-蜀通-资质类型名与中性兜底现状.png。修后全量 730/730、tsc 0、双闸绿。

## 八、四批独立评审（2026-12-14，对增量 `50e3f5d32`）

结论：**必改 1、建议 0、存疑 0**。核实通过项：undefined→回退链（React 19 `setValueForStyle` 对 undefined 自定义属性 `setProperty(name,"")`＝removeProperty，SSR 侧跳过，两端一致）；四挂载块两传两不传划分正确；达标类/danger/中性兜底行为等价无回归；**第五条间接路终扫清零**（全门户 34 处 `--xxx` 挂载逐处归类，范围内四条间接路全闭环，范围外清单无新增）；复跑 730/730 与 tsc 0。

- **必改 1（已修，变异亲证）**：`--ct` 传参锁曾用「旧形态字符串 ‖ 计数」析取——旧形态析取项恰在「删 qc-hl 的 --ct」变异下变真（紧凑卡 `.qc-t` 11px/700 回归浅令牌而全量 730 无一红）。修法：删析取项、只按计数 `=== 2` 锁（删任一处挂载即红，本机变异亲证 30 绿 1 红）。
