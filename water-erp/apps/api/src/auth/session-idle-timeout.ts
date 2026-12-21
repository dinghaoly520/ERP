/**
 * 长时间未操作自动下线（2026-12-21，spec docs/superpowers/specs/2026-12-21-session-idle-timeout-design.md）。
 *
 * 阈值 3 小时为用户裁定的固定常量——不做 env 配置面（与「设定时间为 3 小时」的口径单一，
 * 前端提示文案里的「3 小时」同源维护）。参与范围仅 web（:3005）/ supplier（:3004）两命名空间；
 * 心跳不带 idleMs（旧客户端 / e2e / curl）不判定，行为与历史完全一致。
 */

/** 闲置多久算「长期未操作」：3 小时 */
export const SESSION_IDLE_TIMEOUT_MS = 3 * 60 * 60 * 1000;

/**
 * 吊销标记（Redis）：AuthGuard 在「sid 失配且会话列已清空」的失败路径回读此标记，
 * 把 401 文案从通用「登录已失效」区分为「长时间未操作」。TTL 后回落通用文案——
 * 已看过退出遮罩的用户无感知差异；标记丢失/Redis 故障同样只影响文案，不影响吊销本身。
 */
export const IDLE_REVOKED_TTL_SECONDS = 24 * 60 * 60;

export const idleRevokedKey = (userId: string): string => `auth:idle-revoked:${userId}`;

/** idleMs 上报封顶：再大的值也没有业务含义（浏览器最长闲置按 30 天封顶），防溢出与脏值 */
const MAX_IDLE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 解析心跳携带的闲置毫秒数：非数字/负数/非有限值/超封顶一律回 null（不判定）。
 * 「无记录」（客户端刚装、localStorage 不可用降级）由客户端上报 0，服务端不猜。
 */
export function parseIdleMs(raw: string | undefined | null): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(Math.floor(n), MAX_IDLE_MS);
}
