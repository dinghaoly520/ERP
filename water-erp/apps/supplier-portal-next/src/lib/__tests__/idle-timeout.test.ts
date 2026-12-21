import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from './helpers/strip-comments';

/**
 * 长时间未操作自动下线（2026-12-21，spec docs/superpowers/specs/2026-12-21-session-idle-timeout-design.md）
 * 读源码守卫（:3004 侧）：阈值 3 小时（服务端单一权威）、预警提前 10 分钟、宽口径操作监听挂根布局、
 * 心跳带 idleMs + 恢复前台即补发、两个遮罩文案与接线（预警不广播 session-invalid、退出走 busy 宽限跳转）、
 * api guard 分流。与 :3005 web 门户的用例同构（门户自包含约定）。
 */

const read = (rel: string): string =>
  readFileSync(join(process.cwd(), 'src', rel), 'utf8');

const lib = (p: string) => stripComments(read(p), { keepLines: false });

test('idle-tracker：宽口径操作监听 + localStorage 持久化 + 节流 + 负值钳 0 + 首次不覆盖既有值', () => {
  const src = lib('lib/idle-tracker.ts');
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll', 'mousemove']) {
    assert.ok(src.includes(`"${ev}"`), `操作监听须含 ${ev}（宽口径裁定）`);
  }
  assert.ok(src.includes('sp:idle:lastActiveAt'), '存储键 sp:idle:lastActiveAt（同门户全标签页共享，与 web 门户键区分）');
  assert.ok(src.includes('WRITE_THROTTLE_MS'), '高频事件写节流常量');
  assert.ok(/Math\.max\(0,\s*Date\.now\(\)\s*-\s*last\)/.test(src), '时钟回拨负值钳 0');
  assert.ok(/readLastActive\(\)\s*===\s*null/.test(src), '首次运行须先查既有记录——覆盖会把跨天陈旧闲置洗掉');
  assert.ok(/memFallback/.test(src), 'localStorage 不可用的内存回退');
});

test('根布局挂 IdleTracker——登录页也计操作（防「重新登录即被陈旧闲置踢出」）', () => {
  const layout = lib('app/layout.tsx');
  assert.ok(layout.includes('IdleTracker'), '根布局引入 IdleTracker');
  const comp = lib('components/idle-tracker.tsx');
  assert.ok(comp.includes('startIdleTracking'), '组件启动全局操作监听');
});

test('session-watchdog：心跳携带 idleMs（封顶 30 天）、visibility/focus 即补发、预警状态机阈值 = 3 小时前 10 分钟、登录态门禁', () => {
  const src = lib('components/session-watchdog.tsx');
  assert.ok(src.includes('/auth/heartbeat?idleMs='), '心跳 URL 带 idleMs 查询参数');
  assert.ok(/Math\.min\(idle,\s*MAX_REPORT_IDLE_MS\)/.test(src), '上报封顶 30 天');
  assert.ok(src.includes('MAX_REPORT_IDLE_MS = 30 * 24 * 60 * 60 * 1000'), '封顶常量 = 30 天');
  assert.ok(src.includes('visibilitychange'), '恢复前台补发（合盖次日回来先于用户点击完成判定）');
  assert.ok(src.includes('"focus"') || src.includes("'focus'"), '窗口聚焦补发');
  assert.ok(
    /IDLE_WARN_AT_MS\s*=\s*3 \* 60 \* 60 \* 1000 - 10 \* 60 \* 1000/.test(src),
    '预警阈值 = 3 小时 − 10 分钟（用户裁定：到期前预警+一键续用）',
  );
  assert.ok(src.includes('showIdleWarningOverlay'), '闲置达预警线弹预警');
  assert.ok(src.includes('dismissIdleWarning'), '闲置回落收回预警');
  assert.ok(src.includes('loggedInRef.current'), '未登录（httpOnly cookie 读不到）不发心跳');
  assert.ok(src.includes('silent: true'), '心跳静默（401 由 guard 统一弹窗）');
});

test('session-kick：预警遮罩（可消失、不广播会话失效）与退出遮罩（不可关、busy 宽限跳转）的文案与接线', () => {
  const src = lib('lib/session-kick.ts');
  // 预警
  assert.ok(src.includes('export function showIdleWarningOverlay'), '导出预警遮罩');
  assert.ok(src.includes('即将自动退出登录'), '预警标题');
  assert.ok(src.includes('系统将在 10 分钟后自动退出登录'), '预警正文写明提前量');
  assert.ok(src.includes('继续使用'), '主按钮「继续使用」一键续用');
  assert.ok(src.includes('touchActivity()'), '续用显式重置计时（双保险）');
  assert.ok(src.includes('直接退出'), '次按钮「直接退出」');
  assert.ok(src.includes('/api/auth/logout'), '直接退出走正式登出');
  assert.ok(src.includes('X-Supplier-Token'), '登出身份带本 tab 令牌（口径同安全反馈）');
  // 预警不广播、不占终态名额
  const warnBody = src.slice(src.indexOf('export function showIdleWarningOverlay'), src.indexOf('export function showIdleTimeoutOverlay'));
  assert.ok(warnBody.includes('broadcast: false'), '预警不广播 supplier:session-invalid（会话仍有效）');
  assert.ok(warnBody.includes('markShown: false'), '预警不占用终态遮罩一次性名额（可反复弹收）');
  assert.ok(!warnBody.includes('scheduleGoToLogin'), '预警不排兜底跳转（可消失）');
  // 退出
  assert.ok(src.includes('export function showIdleTimeoutOverlay'), '导出退出遮罩');
  assert.ok(src.includes('已自动退出登录'), '退出标题');
  assert.ok(src.includes('您已超过 3 小时未操作'), '退出正文写明 3 小时口径');
  assert.ok(src.includes('重新登录'), '退出主按钮');
  const timeoutBody = src.slice(src.indexOf('export function showIdleTimeoutOverlay'));
  assert.ok(timeoutBody.indexOf('dismissIdleWarning') < timeoutBody.indexOf('renderOverlay'), '退出遮罩先顶替预警遮罩');
  assert.ok(timeoutBody.includes('scheduleGoToLogin'), '退出遮罩跳转走 data-sp-busy 宽限版（大文件操作完成后回登录页）');
});

test('api guard 分流：SESSION_IDLE_TIMEOUT → 闲置退出遮罩（登录页不兜底口径同现有）', () => {
  const api = lib('lib/api.ts');
  assert.ok(api.includes('SESSION_IDLE_TIMEOUT'), 'guard 认闲置退出业务码');
  assert.ok(api.includes('showIdleTimeoutOverlay'), 'guard 弹闲置退出遮罩');
  const branch = api.slice(api.indexOf('SESSION_IDLE_TIMEOUT') - 120, api.indexOf('SESSION_IDLE_TIMEOUT') + 200);
  assert.ok(branch.includes('onLoginPage'), '登录页残留旧 cookie 时不弹窗（口径同被顶/冻结）');
});
