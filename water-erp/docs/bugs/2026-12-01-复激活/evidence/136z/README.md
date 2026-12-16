# 136z · 门户其余令牌取色文字渐进迁移＋删死规则

本地派生票（2026-12-14 用户裁定「按这个立票开修」，立票建议 G 行）。源起：136v 收口令牌对
`--success-text: #006731` / `--warning-text: #7a4d00` 后，门户内还有一批**文字**直接取浅色调
`var(--success)` / `var(--warning)`（白底 2.55–3.15:1，浅色小字看不清）。本票把 136v 范围外清单 12 处中的
**10 处纯文字**迁到 `-text` 令牌（另 2 处系 preflight 图标井、按图标口径豁免），并顺手删一条死规则。

## 一、改动清单（提交 `3d1a629ba`）

### bids.css（5 处文字）

| 选择器 | 原值 | 新值 |
|---|---|---|
| `.cc-meta-chip--money .cc-meta-label` | `var(--success)` | `var(--success-text)` |
| `.cc-meta-chip--money .cc-meta-value` | `var(--success)` | `var(--success-text)` |
| `.cc-meta-chip--date .cc-meta-label` | `var(--warning)` | `var(--warning-text)` |
| `.cc-meta-note`（:974 10px 延期备注） | `var(--warning)` | `var(--warning-text)` |
| `.open-delayed-tag`（:979 10px/800 标签文字） | `var(--warning)` | `var(--warning-text)` |

- `.open-delayed-tag` 的 `background`/`border`（`color-mix(in oklab, var(--warning) …)`）**不动**——底色/描边按图标与装饰口径保留色调。
- `.preflight-icon.green/.orange`（:440-441）**豁免**：图标井（底色 color-mix），按 136v 用户口径「图标保留原令牌」。

### dashboard.css（5 处文字）

| 选择器 | 原值 | 新值 |
|---|---|---|
| `.db-hero-hint.warn` | `var(--warning)` | `var(--warning-text)` |
| `.db-task-empty` | `var(--success)` | `var(--success-text)` |
| `.db-list-dl.warning` | `var(--warning)` | `var(--warning-text)` |
| `.db-comp-bar-row.is-full .db-comp-bar-stat` | `var(--success)` | `var(--success-text)` |
| 达成胶囊（12px/700 组合片段，:192） | `var(--success)` | `var(--success-text)` |

### ukey.css（删死规则）

`.ca-summary.is-ok`（原 :22）：全门户 tsx/ts 零引用、且是 `.ca-summary` 唯一规则；连同其专属段头
（「CA及签章测试弹窗」注释）与派生注释一行删除——该 CSS 段内再无他物。（引用核证系 136v 评审轮
结论，本票复核重扫一遍仍然为零。）

### 范围边界（立票时已定，未动）

notifications `TONE_COLOR`、my-bids `stageColor`、bids/[id] `--sc`（阶段 canon 色）、company-links
`--card-color`（图标）——阶段色语义另议，不在本票。

**评审登记的范围外残留（备查，如要收口另立票）**：globals.css 内仍有一批弱令牌文字——
`.neu-btn-primary.is-water.is-success`、`.neu-btn-soft.is-success/.is-warning`、`.neu-btn-xs.is-success/.is-warning`、
`.neu-drop.is-done`、`.pwd-meter[data-level=medium/strong] .pwd-meter-label`、`.pwd-hint.ok`；
dashboard.css `.db-list-dl.critical`（字面红 oklch(0.62 0.16 350)）。

## 二、用例（`src/lib/__tests__/weak-tone-text.test.ts`，3 条先红后绿）

1. bids.css 五选择器锁 `-text` 值＋preflight 两图标井锁**保留** `var(--success)`/`var(--warning)`（防误改图标）；
2. dashboard.css 五选择器锁值（达成胶囊 `.db-comp-done` 系评审建议2 由组合片段正则升级为选择器级锁）；
3. ukey.css 不再含 `.ca-summary`（死规则删除绊线）。

验证：单文件 38/38 绿 → 门户全量 `pnpm test` 737/737 绿 → `tsc --noEmit` 绿 → `copy-lint.sh` 绿 →
`check-hand-class-color.mjs --ci` 绿。

## 三、UI 实演（2026-12-14，本地 dev，只读走查）

- 截图 1：`修复后-3004-驾驶舱-任务空态与提示文字深绿.png`——登录供应商种子账号（重庆蜀通岩土工程有限公司），
  `/dashboard` 的「暂无紧急事项」（`.db-task-empty`）实页计算色 `rgb(0, 103, 49)`＝`#006731`（旧 `var(--success)`≈`#16a34a`）。
- 截图 2：`修复后-3004-我的投标-chip规则计算色实证.png`——`/my-bids` 页（bids.css 在载）注入探针：
  `.cc-meta-chip--money .cc-meta-label/.cc-meta-value` → `rgb(0, 103, 49)`；`.cc-meta-chip--date .cc-meta-label`、
  `.cc-meta-note` → `rgb(122, 77, 0)`＝`#7a4d00`。当日列表无在途项目，chip 为规则级解析实证（与 136y 同法）。
- 同页探针：`.db-hero-hint.warn`、`.db-list-dl.warning` → `rgb(122, 77, 0)`；
  `.db-comp-bar-row.is-full .db-comp-bar-stat` 与 12px/700 胶囊片段 → `rgb(0, 103, 49)`（dashboard 页在载下解析）。
- 走查前核账号无活会话（webSessionId=null）；fetch 登出 200 收尾。
- 评审建议3（留验收确认）：`.db-task-empty` 与 `.db-comp-done` 内各一枚行内 `<CheckCircle2 />`（Lucide 吃
  currentColor）随文字从浅绿变深绿 #006731——对比度只升不降、截图实演可见；与 preflight 图标井「保留色调」
  是否要区分对待（行内随字 vs 独立图标井），呈用户确认。

## 四、评审（全新上下文子代理，2026-12-14）

**必改 0 / 建议 4**；评审独立重跑单测 737/737、copy-lint、hand-class-color --ci 全过。核实通过面：10 处逐一对号
（bids.css:294/295/296/974/979、dashboard.css:19/72/141/157/192）；底色/描边 color-mix 原样；两文件全文扫无漏改误改
（剩余命中仅图标井与 background/accent）；`.ca-summary` 全仓库零引用、删除恰 3 行；令牌对定义于获胜层 globals.css
:1697-1698 且无重定义冲突；RED 主张经「对父提交旧 css 在内存跑同一 colorOf」实证；用例 3 条落位、选择器转义正确。

处理：

- **建议1（已修）**：README「12 处」处数口径改为「12 处中 10 处迁移、2 处图标井豁免」。
- **建议2（已修）**：达成胶囊用例由组合片段正则升级为 `colorOf(dashboardCss, '.db-comp-done')` 选择器级锁（更强）。
- **建议3（留 ⑥ 确认）**：`.db-task-empty`/`.db-comp-done` 内行内 `<CheckCircle2 />`（吃 currentColor）随文字变深绿
  #006731——对比度只升不降；「行内随字图标」与「preflight 图标井保留色调」是否区分对待，呈用户裁定。
- **建议4（已登记备查）**：globals.css 内仍有一批弱令牌文字（neu-btn 系变体、pwd-meter、.neu-drop.is-done）与
  dashboard.css `.db-list-dl.critical` 字面红——范围外残留已补进 §一范围边界，如要收口另立票。
