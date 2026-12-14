# 136v · 个人中心 --success/--warning 令牌取色文字对比度不足（裁定 A：深色文字令牌对）

本地派生票（136s 两轮评审范围外遗留；票面见票修队列 136v 行）。**2026-12-14 用户裁定 A**：门户加一对深色文字令牌整面替换（不选 B 逐处括号深值、不选 C 维持现状）。修复提交：`c5c69910a`。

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

## 四、独立评审

全新上下文评审者进行中，结论待补。
