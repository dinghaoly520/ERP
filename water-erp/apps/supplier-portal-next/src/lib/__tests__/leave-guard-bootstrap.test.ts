import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * 离开守卫的加载时机（本地票 136e）。
 *
 * 后退、前进要拦得住，守卫的 popstate 监听必须排在路由自己的监听前面：路由收到 popstate 会当场把新页面
 * 渲染出来、守卫所在的页面当场卸载，排在它后面的监听根本等不到执行（旧守卫就是这么失效的）。
 * 所以监听在模块加载时就登记——早于任何页面代码的副作用。这里先摆一个假的 window 再加载模块。
 */

type PopEvent = { stopImmediatePropagation(): void };
type Listener = (event: PopEvent) => void;
type Timers = Array<() => void>;

function makeWindow() {
  const listeners: Listener[] = [];
  const moved: string[] = [];
  const timers: Timers = [];
  const location = { href: "https://portal.example/bids/p1/submit" };
  const fakeWindow = {
    location,
    history: {
      back: () => {
        moved.push("back");
      },
      forward: () => {
        moved.push("forward");
      },
      go: (delta: number) => {
        moved.push(`go(${delta})`);
      },
    },
    setTimeout: (fn: () => void) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout: () => {},
    addEventListener(type: string, fn: Listener) {
      if (type === "popstate") listeners.push(fn);
    },
  };
  return { fakeWindow, listeners, moved, timers, location };
}

test("模块一加载就登记 popstate 监听，且只登记一次；监听交给守卫单例去处理", async () => {
  const host = makeWindow();
  const scope = globalThis as { window?: unknown };
  scope.window = host.fakeWindow;
  try {
    const mod = await import("../../hooks/leave-guard-core");

    assert.equal(host.listeners.length, 1, "加载即登记");
    assert.ok(mod.leaveGuard, "浏览器里建了单例");

    mod.installPopstateGuard();
    assert.equal(host.listeners.length, 1, "再调一次登记函数（热更新后模块重新加载就是这种情况）不会多登记");

    // 不脏：放行，路由照常处理
    let stopped = false;
    host.listeners[0]({ stopImmediatePropagation: () => { stopped = true; } });
    assert.equal(stopped, false);
    assert.deepEqual(host.moved, []);

    // 脏：吞掉，弹回原位（假的 window 没有 navigation，按「后退」猜）
    const unregister = mod.leaveGuard.register({
      isDirty: () => true,
      confirmLeave: () => new Promise<boolean>(() => {}),
    });
    host.location.href = "https://portal.example/bids/p1";
    stopped = false;
    host.listeners[0]({ stopImmediatePropagation: () => { stopped = true; } });
    assert.equal(stopped, true, "路由收不到这一次后退");
    assert.deepEqual(host.moved, ["forward"]);
    unregister();
  } finally {
    delete scope.window;
  }
});

test("服务端渲染（没有 window）：调登记函数不报错，也不去碰 window", async () => {
  const scope = globalThis as { window?: unknown };
  delete scope.window;
  const mod = await import("../../hooks/leave-guard-core");
  assert.doesNotThrow(() => mod.installPopstateGuard());
});
