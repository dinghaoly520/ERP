# 136y · 资质类型名灰域兜底加深＋健康环弧 stroke 达标（136v 存疑①③）

本地派生票（136v 三批终审存疑 1＋首评存疑 1；2026-12-14 用户裁定「修」）。修复提交：`09fbe7905`。

## 一、修法

1. **中性兜底灰加深**（`qualifications.tsx` `qualTypeMeta`）：`value: "oklch(0.6 0.02 258)"`（白底 3.94:1，且压过 CSS 自己的 `var(--muted-foreground)`＝fg-2 6.82 兜底）→ `"oklch(0.47 0.025 258)"`（fg-2 本体，6.82）。灰仍是灰（同 0.025 色度家族、非彩色）；影响面＝34 类词表仅 7 类有专色的其余类型名（开发库实测 4 类型 10 行＝2.6%，大户 brand 6.12/8.66 本就达标）。
2. **健康环弧 stroke 取深色档**：`stroke={qTone.color}` → `stroke={qTone.text ?? qTone.color}`——text 三态 danger 4.03/warning-text 6.47/success-text 7.04 全过 WCAG 1.4.11 非文字 3:1（warning 态原 2.55）。`--c` 原色链不动（环弧其它消费端零波及）；`.qual-health-message` 仍传原色 `--c`＋深色 `--ct`。

## 二、测试（先红后绿）

weak-tone-text.test.ts 新增「136y」2 条：兜底 value 锁 `oklch(0.47 0.025 258)`＋保持灰色系（防换成彩色令牌）；stroke 锁 `qTone.text ?? qTone.color`＋`--c` 挂载原样。修前 2 红 → 修后本文件 35/35、门户全量 734/734、tsc 0（JSX 属性间块注释合法）、copy-lint ✓、颜色闸无新增。

## 三、UI 实演（2026-12-14，蜀通·资质 tab，只读走查＋fetch 登出）

- 「体系认证」类型名（走中性兜底）计算色 **`oklch(0.47 0.025 258)`**（修前实测 `oklch(0.6 0.02 258)`）——灰仍是灰、深到 fg-2 本体
- 健康环弧 `stroke` 属性＝**`var(--danger)`**（蜀通有过期证照→expired 分支，恰为 `qTone.text`；warning/good 分支同理取深色档）
- 截图：修后-3004-蜀通-体系认证兜底深灰与环弧.png

## 四、独立评审

全新上下文评审者进行中，结论待补。
