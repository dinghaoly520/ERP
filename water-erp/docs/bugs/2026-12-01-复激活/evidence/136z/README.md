# 136z · 门户其余令牌取色文字渐进迁移＋删死规则

本地派生票（2026-12-14 用户裁定「按这个立票开修」，立票建议 G 行）。源起：136v 收口令牌对
`--success-text: #006731` / `--warning-text: #7a4d00` 后，门户内还有一批**文字**直接取浅色调
`var(--success)` / `var(--warning)`（白底 2.55–3.15:1，浅色小字看不清）。本票把 136v 范围外清单里
属「纯文字」的 12 处渐进迁到 `-text` 令牌，并顺手删一条死规则。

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

## 二、用例（`src/lib/__tests__/weak-tone-text.test.ts`，3 条先红后绿）

1. bids.css 五选择器锁 `-text` 值＋preflight 两图标井锁**保留** `var(--success)`/`var(--warning)`（防误改图标）；
2. dashboard.css 四选择器＋胶囊组合片段（12px/700+color）锁值；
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

## 四、评审

（待评审子代理报告回填）
