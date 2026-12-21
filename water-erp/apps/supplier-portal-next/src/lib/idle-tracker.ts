/**
 * 长时间未操作计时（2026-12-21，spec docs/superpowers/specs/2026-12-21-session-idle-timeout-design.md）。
 *
 * 「操作」宽口径（用户裁定）：点击、键盘输入、滚动、鼠标移动（节流记录）、触摸都算——
 * 阅读长页面/看报表不输字也不误伤。最后操作时刻落在 localStorage（同门户同源全标签页共享、
 * 跨关页/重启/合盖存活），SessionWatchdog 心跳携带 getIdleMs() 上报，服务端判定闲置 ≥3h 吊销。
 *
 * 阈值常量在服务端（apps/api auth/session-idle-timeout.ts，3 小时）——本文件只报数不判定；
 * 预警提前量见 session-watchdog（3 小时前 10 分钟）。与 :3005 web 门户各一份（门户自包含约定）。
 */

const STORAGE_KEY = "sp:idle:lastActiveAt";
/** 高频事件（鼠标移动/滚动）的写节流：30 秒粒度足够 3 小时窗口判定 */
const WRITE_THROTTLE_MS = 30_000;

/** localStorage 不可用（隐私模式等）时的内存回退：刷新即重置，计时偏保守，降级可接受 */
let memFallback: number | null = null;
let lastWrite = 0;
let started = false;

function writeNow(force = false) {
  const now = Date.now();
  if (!force && now - lastWrite < WRITE_THROTTLE_MS) return;
  lastWrite = now;
  try {
    window.localStorage.setItem(STORAGE_KEY, String(now));
  } catch {
    memFallback = now;
  }
}

function readLastActive(): number | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const n = raw === null ? NaN : Number(raw);
    if (Number.isFinite(n)) return n;
  } catch {
    /* 存储不可用走内存回退 */
  }
  return memFallback;
}

/** 全局启动操作监听（幂等）。返回清理函数（组件卸载用）。 */
export function startIdleTracking(): () => void {
  if (typeof window === "undefined" || started) return () => {};
  started = true;
  const onActivity = () => writeNow();
  const events: string[] = ["pointerdown", "keydown", "wheel", "touchstart", "scroll", "mousemove"];
  for (const ev of events) {
    window.addEventListener(ev, onActivity, { passive: true });
  }
  // 首次运行且无既有记录才初始化——绝不覆盖既有值：那正是「上次离开的时刻」，
  // 跨天回来要靠它让首拍心跳把陈旧闲置报上去（覆盖会把该退出的会话洗成活跃）。
  if (readLastActive() === null && memFallback === null) writeNow(true);
  return () => {
    for (const ev of events) {
      window.removeEventListener(ev, onActivity);
    }
    started = false;
  };
}

/** 距最后一次操作的毫秒数：无记录视为刚操作（不误杀），时钟回拨产生的负值钳 0 */
export function getIdleMs(): number {
  const last = readLastActive();
  if (last === null) return 0;
  return Math.max(0, Date.now() - last);
}

/** 显式重置计时（预警「继续使用」按钮用；点击本身也是操作，双保险） */
export function touchActivity() {
  writeNow(true);
}
