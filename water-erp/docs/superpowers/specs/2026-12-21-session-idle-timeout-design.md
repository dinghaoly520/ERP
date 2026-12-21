# :3004 / :3005 长时间未操作自动下线（3 小时）设计

日期：2026-12-21｜状态：用户已裁定并批准实施

## 需求与裁定

- **范围**：仅供应商门户（:3004，supplier 命名空间）与采购管理工作台（:3005，web 命名空间）。:3006/:3007/:3011 不在范围。
- **阈值**：3 小时无任何操作 → 自动下线。写死常量，不做 env 配置面（用户裁定）。
- **操作口径（宽口径，用户裁定）**：点击、键盘输入、滚动、鼠标移动（节流记录）、触摸都算操作——阅读长页面不输字也不误伤。
- **到期预警（用户裁定）**：闲置到 3 小时前 10 分钟弹预警，主按钮「继续使用」一键续用（重置计时），次按钮「直接退出」走正式登出；不点则到点退出。
- **窗口提示**：退出时全屏遮罩（复用 session-kick 瓷面卡片视觉），「重新登录」按钮 + 20 秒兜底回登录页。

## 背景与方案选型

现状：两门户已有单设备登录互踢（`User.webSessionId` + JWT `sid` + 15s 心跳 `GET /auth/heartbeat` + session-kick 遮罩），但 **JWT 默认 7 天有效**——用户离开一周回来仍在登录态，无任何闲置闸门。

| 方案 | 结论 |
|------|------|
| **A（采纳）** 前端记录最后操作时刻（localStorage 持久化）+ 心跳携带闲置时长上报 + 服务端真吊销 | 覆盖三类场景：页面开着没人动（到点心跳 401）、合盖睡眠（恢复后 visibility 立即补发心跳）、关标签页次日回来（localStorage 记得住，重开即补发） |
| B 纯服务端按请求计时 | 30s 轮询端点（开标面板等）会让会话永生，需维护排除清单，脆弱——否决 |
| C 纯前端本地判定跳登录 | 合盖/关页后 JS 不运行，cookie 仍 7 天有效——不满足「自动下线」，否决 |

## 数据流

```
[idle-tracker]  点击/键盘/滚动/鼠标移动(节流30s) ──写──▶ localStorage「最后操作时刻」
[SessionWatchdog]  每15s 心跳 GET /auth/heartbeat?idleMs=<闲置毫秒>
                     ├─ 闲置 ≥ 2h50m 且未预警 ──▶ 预警遮罩（任何输入即消失+重置计时）
                     ├─ 闲置 ≥ 3h ──▶ 服务端吊销 → 401 SESSION_IDLE_TIMEOUT → 退出遮罩
                     └─ visibilitychange/focus/挂载 ──▶ 立即补发一次心跳
[服务端]  heartbeat 按门户闸（仅 web/supplier）判定；AuthGuard 失配路径回读 Redis 标记给专用文案
```

计时权威在浏览器 localStorage（跨关页/重启/合盖存活）；吊销权威在服务端（真清 `webSessionId`，与登出同款）。

## 服务端（apps/api，无迁移）

- **常量** `SESSION_IDLE_TIMEOUT_MS = 3h`（`auth/session-idle-timeout.ts` 单一出处）+ `parseIdleMs`（有限数、≥0、封顶 30 天；非法回 null）。
- **heartbeat 扩展**（`auth.controller.ts`）：`@Query('idleMs')` 可选；`portalFromRequest` 判门户，仅 `web`/`supplier` 且 `idleMs ≥ 3h` → `revokeSessionForIdle()` 后抛 401 `{ code: 'SESSION_IDLE_TIMEOUT', error: '您已长时间未操作，系统已自动退出登录' }`。**不带 idleMs 的旧客户端/e2e/curl 完全不变**；expert/bid 门户心跳跳过判定。
- **`revokeSessionForIdle`**（`auth.service.ts`）：
  1. `User.webSessionId = null`（关键吊销动作；`checkExpertSeatLock` 读空值=可重登，不误锁工位）；
  2. Redis 标记 `auth:idle-revoked:{userId}` EX 24h（best-effort）；
  3. `notificationGateway.evictUser`（断 WS 订阅，对齐 rotate）；
  4. `AuditLog` action `SESSION_IDLE_TIMEOUT`（留痕口径对齐登出）。
- **AuthGuard 失配路径**：sid 失配且 `webSessionId` 已空时查 Redis 标记，命中回 `SESSION_IDLE_TIMEOUT`（其余请求面在 24h 内都得到正确文案；标记过期/Redis 故障回落通用「登录已失效」）。仅失败路径多一次读，正常请求零开销；`@Optional() @Inject('REDIS_CLIENT')` 沿 pairingRegistry 先例（RedisModule @Global）。

## 前端（两门户各一套，门户自包含）

- **`lib/idle-tracker.ts`（新）**：`startIdleTracking()`（pointerdown/keydown/wheel/scroll/touchstart + mousemove 节流 30s，passive）写 localStorage（web 键 `web:idle:lastActiveAt` / supplier 键 `sp:idle:lastActiveAt`），存储不可用回退内存变量；`getIdleMs()`（负值钳 0；无记录视为刚操作）；`touchActivity()` 显式重置。**首次运行不覆盖既有值**（既有值正是跨天判定的依据）。
- **`components/idle-tracker.tsx`（新）+ 根布局挂载**：登录页也要计操作——否则「次日重新登录 → 首拍心跳带陈旧闲置 → 刚登录就被踢」。
- **`session-watchdog.tsx`（改）**：心跳带 `idleMs`（封顶 30 天）；visibilitychange→visible / window focus / 挂载即补发；预警状态机（≥2h50m 弹、闲置回落即收）。
- **`session-kick.ts`（改）**：
  - `showIdleWarningOverlay`（可消失）：title「即将自动退出登录」/ desc「您已长时间未操作，系统将在 10 分钟后自动退出登录。」/ 主「继续使用」（touchActivity 重置）/ 次「直接退出」（裸 fetch POST /auth/logout 后回登录页，避免与 api 层循环依赖）；遮罩上任何输入（含鼠标移动，宽口径）即消失；不广播 `supplier:session-invalid`、不占用终态遮罩的 `shown` 名额。
  - `showIdleTimeoutOverlay`（不可关）：title「已自动退出登录」/ desc「您已超过 3 小时未操作，系统已自动退出登录。请重新登录后继续使用。」/「重新登录」；展示前先撤预警遮罩；web 用 20s 兜底跳转、supplier 用 `data-sp-busy` 宽限版 `scheduleGoToLogin`。
- **api 401 分流**：`SESSION_IDLE_TIMEOUT → showIdleTimeoutOverlay`——web 两处（`lib/api.ts` on401 + `lib/api/auth.ts` fetchCurrentUser 兜底）、supplier 一处（`lib/api.ts` guard，登录页不兜底口径同现有）。

## 边界与安全口径

1. 恶意客户端恒报 `idleMs=0` 可保活——**非回归**：现状本无闲置闸，任何业务请求本就续命；本特性针对无人值守浏览器，非抗会话盗用。
2. 隐私模式 localStorage 不可用 → 内存回退，刷新后计时重置（会话偏长寿），降级可接受。
3. 多标签页任一有操作 = 整浏览器活跃（localStorage 共享，同门户同源）；每个标签页各自弹预警/遮罩（与被顶下线现状一致）。
4. Redis 标记 TTL 24h 后回落通用「登录已失效」文案——已看过遮罩的用户无感知差异；Redis 故障不影响吊销本身，仅文案区分降级。
5. 心跳已被操作日志排除，不产生日志噪音；预警纯客户端，服务端无感知（点击即操作，自然经心跳重置）。
6. 预警期间合盖超时：恢复后 visibility 补发心跳 → 吊销 → 退出遮罩替换预警遮罩。

## 测试与部署

- **API 单测**：`parseIdleMs` 边界；`revokeSessionForIdle` 写列+标记+审计（mock）；heartbeat 门户闸与阈值边界。
- **e2e**（`auth.e2e-spec.ts` 新 describe「长时间未操作自动下线」）：登录 → 大 idleMs 心跳 → 401 SESSION_IDLE_TIMEOUT → 业务请求 401 → 重新登录自愈；专家门户大 idleMs 仍 200。本地不跑（破坏性 seed），留 CI。
- **门户测试**（node:test 读源码）：心跳带 idleMs 与 visibility 补发、根布局挂 tracker、遮罩文案（「3 小时」「10 分钟」字样、纯中文）、api 分流分支存在、退出遮罩先撤预警。
- **部署顺序：API 先行**（旧门户不发 idleMs 即无行为变化），两门户随后。无迁移、不动 `@water-erp/shared`。
