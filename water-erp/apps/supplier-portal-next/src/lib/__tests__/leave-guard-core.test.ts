import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createLeaveGuard,
  leaveGuard,
  type LeaveGuardDeps,
  type LeaveGuardEntry,
  type LeaveGuardHost,
  type LeaveGuardRouter,
} from "../../hooks/leave-guard-core";

/**
 * 离开守卫的核心（本地票 136e）：页面有未保存的内容时，站内跳转先弹「离开确认」。
 *
 * 此前的守卫拦的是「写地址栏」那一步，在 Next 16 下恒太晚——路由在新页面提交之后才写地址栏，
 * 拦下来时页面已经切走。现在改在跳转发起的地方拦，共三个口子，各管一类跳转：
 *  · 点链接（侧栏、页内的 <Link>）：文档捕获阶段吞掉点击，确认后重放；
 *  · 程序化跳转（router.push / router.replace）：包一层，确认后才调原方法；
 *  · 后退与前进（浏览器按钮、router.back）：抢在路由之前收到 popstate，吞掉后弹回原位，确认后放行一次。
 *
 * 这里用假的历史、假的定时器把三个口子的行为逐条锁住。页面那头怎么接线，
 * 由 components/__tests__/leave-guard-wiring.test.tsx 读源码守着。
 */

const ORIGIN = "https://portal.example";
const HOME = { href: `${ORIGIN}/bids/p1/submit`, index: 4 };
const DETAIL = `${ORIGIN}/bids/p1`;

type Loc = { href: string; index: number | null };
type PopEvent = { stopped: boolean; stopImmediatePropagation(): void };

function popEvent(): PopEvent {
  const e: PopEvent = {
    stopped: false,
    stopImmediatePropagation() {
      e.stopped = true;
    },
  };
  return e;
}

function makeEnv(start: Loc = HOME) {
  let loc: Loc = start;
  const calls: string[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let timerSeq = 0;
  const deps: LeaveGuardDeps = {
    href: () => loc.href,
    entryIndex: () => loc.index,
    history: {
      back: () => {
        calls.push("back");
      },
      forward: () => {
        calls.push("forward");
      },
      go: (delta) => {
        calls.push(`go(${delta})`);
      },
    },
    searchTimeoutMs: 500,
    passTimeoutMs: 2000,
    setTimer: (fn, ms) => {
      const id = ++timerSeq;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    navigate: (href) => {
      calls.push(`navigate ${href}`);
    },
  };
  const guard = createLeaveGuard(deps);
  guard.noteLocation();
  const pop = () => {
    const e = popEvent();
    guard.handlePopState(e);
    return e;
  };
  return {
    guard,
    calls,
    timers,
    /** 地址变了但还没派发 popstate（路由写地址栏之后由宿主调 noteLocation） */
    moveTo(next: Loc) {
      loc = next;
    },
    /** 浏览器到了另一个条目、派发 popstate。路由那一侧被吞掉时页面不动，地址停在那一 条上 */
    arrive(next: Loc) {
      loc = next;
      return pop();
    },
    pop,
    /** 到点：把等着的定时器都触发一遍 */
    fireTimers() {
      const all = [...timers.values()];
      timers.clear();
      for (const t of all) t.fn();
    },
    timerCount: () => timers.size,
  };
}

function makeEntry(dirty = true) {
  const asks: Array<(ok: boolean) => void> = [];
  const entry: LeaveGuardEntry = {
    isDirty: () => dirty,
    confirmLeave: () =>
      new Promise<boolean>((resolve) => {
        asks.push(resolve);
      }),
  };
  return { entry, asks, answer: (ok: boolean, which = 0) => { asks[which](ok); } };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

interface FakeAnchor {
  isConnected: boolean;
  clicks: number;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  click(): void;
  closest(selector: string): FakeAnchor | null;
}

function anchor(href: string, attrs: Record<string, string> = {}, onClick?: () => void): FakeAnchor {
  const a: FakeAnchor = {
    isConnected: true,
    clicks: 0,
    getAttribute: (name) => (name === "href" ? href : attrs[name] ?? null),
    hasAttribute: (name) => name in attrs,
    click() {
      a.clicks += 1;
      onClick?.();
    },
    closest: (selector) => (selector === "a[href]" ? a : null),
  };
  return a;
}

interface FakeClick {
  target: unknown;
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  prevented: boolean;
  stopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

function clickOn(
  target: unknown,
  over: Partial<Pick<FakeClick, "defaultPrevented" | "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">> = {},
): FakeClick {
  const c: FakeClick = {
    target,
    defaultPrevented: over.defaultPrevented ?? false,
    button: over.button ?? 0,
    metaKey: over.metaKey ?? false,
    ctrlKey: over.ctrlKey ?? false,
    shiftKey: over.shiftKey ?? false,
    altKey: over.altKey ?? false,
    prevented: false,
    stopped: false,
    preventDefault() {
      c.prevented = true;
      c.defaultPrevented = true;
    },
    stopPropagation() {
      c.stopped = true;
    },
  };
  return c;
}

function makeHostEnv() {
  const env = makeEnv();
  const docListeners = new Map<string, Array<{ fn: (event: FakeClick) => void; capture: unknown }>>();
  const fakeDocument: Pick<Document, "addEventListener" | "removeEventListener"> = {
    addEventListener(type: string, fn: EventListenerOrEventListenerObject, capture?: boolean | AddEventListenerOptions) {
      const list = docListeners.get(type) ?? [];
      list.push({ fn: fn as unknown as (event: FakeClick) => void, capture });
      docListeners.set(type, list);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      const list = docListeners.get(type) ?? [];
      const at = list.findIndex((x) => x.fn === (fn as unknown));
      if (at >= 0) list.splice(at, 1);
    },
  };
  const navigated: string[] = [];
  const router: LeaveGuardRouter = {
    push: (href) => {
      navigated.push(`push ${href}`);
    },
    replace: (href) => {
      navigated.push(`replace ${href}`);
    },
  };
  const writes: string[] = [];
  const origPushState = (_data: unknown, _unused: string, url?: string | URL | null) => {
    writes.push(`pushState ${String(url)}`);
  };
  const origReplaceState = (_data: unknown, _unused: string, url?: string | URL | null) => {
    writes.push(`replaceState ${String(url)}`);
  };
  const fakeHistory = { pushState: origPushState, replaceState: origReplaceState };
  const origPush = router.push;
  const origReplace = router.replace;
  const host: LeaveGuardHost = {
    router,
    document: fakeDocument,
    history: fakeHistory,
    navigate: (href) => {
      navigated.push(`navigate ${href}`);
    },
  };
  return {
    ...env,
    docListeners,
    router,
    navigated,
    writes,
    fakeHistory,
    origPushState,
    origReplaceState,
    origPush,
    origReplace,
    host,
    attach: () => env.guard.attach(host),
  };
}

// ── 登记与注销 ──

test("多个守卫同时登记：有脏的就去问第一个脏的；都不脏时什么都不拦", () => {
  const env = makeEnv();
  const clean = makeEntry(false);
  const dirtyA = makeEntry(true);
  const dirtyB = makeEntry(true);
  env.guard.register(clean.entry);
  env.guard.register(dirtyA.entry);
  env.guard.register(dirtyB.entry);
  const c = clickOn(anchor("/dashboard"));
  env.guard.handleClick(c);
  assert.equal(c.prevented, true, "点击被吞掉");
  assert.equal(dirtyA.asks.length, 1, "问第一个脏的");
  assert.equal(dirtyB.asks.length, 0, "后面的不问");

  const quiet = makeEnv();
  quiet.guard.register(makeEntry(false).entry);
  quiet.guard.register(makeEntry(false).entry);
  const d = clickOn(anchor("/dashboard"));
  quiet.guard.handleClick(d);
  assert.equal(d.prevented, false, "都不脏：点击放行");
});

test("守卫注销后不再拦", () => {
  const env = makeEnv();
  const e = makeEntry();
  const unregister = env.guard.register(e.entry);
  unregister();

  const c = clickOn(anchor("/dashboard"));
  env.guard.handleClick(c);
  assert.equal(c.prevented, false);
  assert.equal(e.asks.length, 0);
});

// ── 点链接 ──

test("脏的时候点站内链接：吞掉点击、弹确认；取消就不重放", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  const a = anchor("/dashboard");
  const c = clickOn(a);

  env.guard.handleClick(c);

  assert.equal(c.prevented, true, "拦下浏览器自己的跳转");
  assert.equal(c.stopped, true, "页面与路由都收不到这一次点击");
  assert.equal(e.asks.length, 1, "弹离开确认");
  e.answer(false);
  await settle();
  assert.equal(a.clicks, 0, "取消：留在原页");
  assert.deepEqual(env.calls, [], "不动历史");
});

test("确认后重放同一次点击；重放那一下不再被拦", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  const replay: { click: FakeClick | null } = { click: null };
  const a = anchor("/dashboard", {}, () => {
    // 重放时路由的点击处理会再经过守卫一次
    replay.click = clickOn(a);
    env.guard.handleClick(replay.click);
  });
  const c = clickOn(a);
  env.guard.handleClick(c);
  assert.equal(a.clicks, 0, "还没确认，不重放");

  e.answer(true);
  await settle();

  assert.equal(a.clicks, 1, "重放一次");
  assert.equal(replay.click?.prevented, false, "重放的那一下放行");
  assert.equal(e.asks.length, 1, "不再问第二遍");
});

test("不脏的时候点链接：不拦、不问", () => {
  const env = makeEnv();
  const e = makeEntry(false);
  env.guard.register(e.entry);
  const c = clickOn(anchor("/dashboard"));
  env.guard.handleClick(c);
  assert.equal(c.prevented, false);
  assert.equal(c.stopped, false);
  assert.equal(e.asks.length, 0);
});

test("链接写明在本窗口打开（target=\"_self\"）：和普通站内链接一样拦", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  const a = anchor("/dashboard", { target: "_self" });
  const c = clickOn(a);
  env.guard.handleClick(c);
  assert.equal(c.prevented, true, "吞掉点击");
  assert.equal(e.asks.length, 1, "弹离开确认");
  e.answer(false);
  await settle();
  assert.equal(a.clicks, 0, "取消：不重放");
});

test("这些点击不拦：本页并不离开，或者该由浏览器原生的离开确认去管", () => {
  const cases: Array<[string, () => { target: unknown; over?: Partial<FakeClick> }]> = [
    ["按着 Command／Win 键点（新标签页打开）", () => ({ target: anchor("/dashboard"), over: { metaKey: true } })],
    ["按着 Ctrl 键点", () => ({ target: anchor("/dashboard"), over: { ctrlKey: true } })],
    ["按着 Shift 键点", () => ({ target: anchor("/dashboard"), over: { shiftKey: true } })],
    ["按着 Alt 键点", () => ({ target: anchor("/dashboard"), over: { altKey: true } })],
    ["中键", () => ({ target: anchor("/dashboard"), over: { button: 1 } })],
    ["右键", () => ({ target: anchor("/dashboard"), over: { button: 2 } })],
    ["页面自己已经拦下的点击", () => ({ target: anchor("/dashboard"), over: { defaultPrevented: true } })],
    ["下载链接", () => ({ target: anchor("/files/a.pdf", { download: "" }) })],
    ["新窗口打开", () => ({ target: anchor("/dashboard", { target: "_blank" }) })],
    ["外站地址（整页跳转，浏览器会问）", () => ({ target: anchor("https://other.example/x") })],
    ["邮件地址", () => ({ target: anchor("mailto:a@b.example") })],
    ["页内锚点", () => ({ target: anchor("#section") })],
    ["同一个页面只差地址后面的锚点", () => ({ target: anchor(`${HOME.href}#top`) })],
    ["点的不是链接", () => ({ target: { closest: () => null } })],
    ["目标上没有 closest（比如旧式事件对象）", () => ({ target: {} })],
    ["地址解析不出来", () => ({ target: anchor("http://[打不开的地址") })],
  ];
  for (const [name, make] of cases) {
    const env = makeEnv();
    const e = makeEntry();
    env.guard.register(e.entry);
    const { target, over } = make();
    const c = clickOn(target, over);
    env.guard.handleClick(c);
    assert.equal(c.prevented, false, `${name}：不拦浏览器行为`);
    assert.equal(c.stopped, false, `${name}：不截断事件`);
    assert.equal(e.asks.length, 0, `${name}：不问`);
  }
});

test("相对地址按当前地址解析：也是站内跳转", () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  const relative = clickOn(anchor("../../dashboard"));
  env.guard.handleClick(relative);
  assert.equal(relative.prevented, true, "相对地址也是站内跳转");
  assert.equal(e.asks.length, 1);
});

test("确认的时候原链接已经不在页面上了：直接跳到它指向的地址", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  const a = anchor("/dashboard");
  const c = clickOn(a);
  env.guard.handleClick(c);
  a.isConnected = false; // 等人确认的这几秒里，菜单收起了、链接被卸载了
  e.answer(true);
  await settle();
  assert.equal(a.clicks, 0, "不在页面上的链接点不动");
  assert.deepEqual(env.calls, [`navigate ${ORIGIN}/dashboard`], "改用不经确认的站内跳转");
});

test("连点两个链接：后一次替换前一次，只重放后一次点的那个", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  const first = anchor("/dashboard");
  const second = anchor("/my-bids");
  env.guard.handleClick(clickOn(first));
  env.guard.handleClick(clickOn(second));
  assert.equal(e.asks.length, 2, "两次点击各问一次（页面上同一个确认框，换了要去的地址）");

  // 确认框只能答一次：后一次答「离开」，前一次的提问按取消结算
  e.answer(false, 0);
  e.answer(true, 1);
  await settle();
  assert.equal(first.clicks, 0, "前一次点的链接不重放");
  assert.equal(second.clicks, 1, "只重放后一次点的");

  // 答的先后反过来也一样：前一次的答复已经过时
  const env2 = makeEnv();
  const e2 = makeEntry();
  env2.guard.register(e2.entry);
  const a1 = anchor("/dashboard");
  const a2 = anchor("/my-bids");
  env2.guard.handleClick(clickOn(a1));
  env2.guard.handleClick(clickOn(a2));
  e2.answer(true, 0);
  e2.answer(true, 1);
  await settle();
  assert.equal(a1.clicks, 0, "过时的「离开」不生效");
  assert.equal(a2.clicks, 1);
});

// ── 程序化跳转 ──

test("包一层的跳转：不脏时原样调用，参数与返回值都不动", () => {
  const env = makeEnv();
  const seen: unknown[] = [];
  const push = (href: string, options?: unknown) => {
    seen.push([href, options]);
    return "返回值";
  };
  const wrapped = env.guard.wrapNavigate(push);
  assert.equal(wrapped("/my-bids", { scroll: false }), "返回值");
  assert.deepEqual(seen, [["/my-bids", { scroll: false }]]);
});

test("包一层的跳转：脏时先问，确认后才跳；取消不跳", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  const seen: unknown[] = [];
  const push = (href: string, options?: unknown) => {
    seen.push([href, options]);
  };
  const wrapped = env.guard.wrapNavigate(push);

  wrapped("/bids/p1?from=list", { scroll: false });
  assert.deepEqual(seen, [], "还没确认：不跳");
  assert.equal(e.asks.length, 1);
  e.answer(false);
  await settle();
  assert.deepEqual(seen, [], "取消：不跳");

  wrapped("/bids/p1?from=list", { scroll: false });
  e.answer(true, 1);
  await settle();
  assert.deepEqual(seen, [["/bids/p1?from=list", { scroll: false }]], "确认：按原参数跳");
});

test("包一层的跳转：地址不是字符串时原样调用，不去解析它", () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  const seen: unknown[] = [];
  const go = env.guard.wrapNavigate((href: string) => { seen.push(href); });
  const shaped = { pathname: "/x", query: { a: 1 } }; // 路由也接受这种地址形式（UrlObject）
  go(shaped as unknown as string);
  assert.deepEqual(seen, [shaped], "认不出的地址形式不拦，交给路由自己处理");
  assert.equal(e.asks.length, 0);
});

test("包一层的跳转：同一个页面只差锚点、或者外站地址，不问直接走", () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  const seen: string[] = [];
  const go = env.guard.wrapNavigate((href: string) => {
    seen.push(href);
  });

  go(`${HOME.href}#top`);
  go("https://other.example/x");
  assert.deepEqual(seen, [`${HOME.href}#top`, "https://other.example/x"]);
  assert.equal(e.asks.length, 0, "外站是整页跳转，由浏览器原生确认去管；只差锚点本页不卸载");

  go("/dashboard");
  assert.equal(e.asks.length, 1);
});

// ── 后退与前进：浏览器有条目序号可用（Navigation API） ──

test("后退：吞掉、按条目序号差弹回原位；回到原位那一下也吞；只问一次", () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);

  const away = env.arrive({ href: DETAIL, index: 3 });
  assert.equal(away.stopped, true, "路由收不到这一次后退，页面原样留着");
  assert.deepEqual(env.calls, ["go(1)"], "弹回原位");
  assert.equal(e.asks.length, 1, "弹离开确认");

  const back = env.arrive(HOME);
  assert.equal(back.stopped, true, "弹回原位那一下也不让路由知道——它的状态本来就没变");
  assert.deepEqual(env.calls, ["go(1)"], "到了原位不再动历史");
  assert.equal(e.asks.length, 1, "不重复问");
  assert.equal(env.timerCount(), 0, "按序号一步到位，不用等");
});

test("一次跳两步（长按后退菜单）：也按序号差一步弹回", () => {
  const env = makeEnv();
  env.guard.register(makeEntry().entry);
  env.arrive({ href: `${ORIGIN}/bids`, index: 2 });
  assert.deepEqual(env.calls, ["go(2)"]);
});

test("一次跳两步后确认：回到用户选的那一条，不是只走一步", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  const chosen = { href: `${ORIGIN}/bids`, index: 2 };
  env.arrive(chosen);
  env.arrive(HOME);

  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["go(2)", "go(-2)"], "长按后退菜单里选的是两步之前的那一条，确认后要回到它");

  const passed = env.arrive(chosen);
  assert.equal(passed.stopped, false, "到了那一条，放行");
  assert.deepEqual(env.calls, ["go(2)", "go(-2)"], "放行之后不再动历史");
});

test("前进一次跳两步后确认：同样回到用户选的那一条", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  const chosen = { href: `${ORIGIN}/messages`, index: 6 };
  env.arrive(chosen);
  env.arrive(HOME);

  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["go(-2)", "go(2)"]);
  assert.equal(env.arrive(chosen).stopped, false);
});

test("后退后取消：停在原位，历史不再动；再按后退照样拦", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  env.arrive({ href: DETAIL, index: 3 });
  env.arrive(HOME);

  e.answer(false);
  await settle();
  assert.deepEqual(env.calls, ["go(1)"], "取消：不再动历史");

  const again = env.arrive({ href: DETAIL, index: 3 });
  assert.equal(again.stopped, true, "下一次后退照样拦");
  assert.deepEqual(env.calls, ["go(1)", "go(1)"]);
  assert.equal(e.asks.length, 2, "重新问");
});

test("后退后确认：放行一次，按原来的方向离开", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  env.arrive({ href: DETAIL, index: 3 });
  env.arrive(HOME);

  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["go(1)", "back"], "确认：往回走一步");

  const passed = env.arrive({ href: DETAIL, index: 3 });
  assert.equal(passed.stopped, false, "这一次放行，路由照常切页");
  assert.deepEqual(env.calls, ["go(1)", "back"], "放行之后不再动历史");
});

test("前进：弹回用相反的步数，确认后往前进方向离开", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);

  const away = env.arrive({ href: `${ORIGIN}/my-bids`, index: 5 });
  assert.equal(away.stopped, true);
  assert.deepEqual(env.calls, ["go(-1)"], "用户往前进方向走，弹回要往回");
  env.arrive(HOME);

  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["go(-1)", "forward"], "确认：往前进方向走");
  assert.equal(env.arrive({ href: `${ORIGIN}/my-bids`, index: 5 }).stopped, false);
});

test("确认框开着的时候又按了一次后退：再吞再弹回，不重复问，按最近这一次的步数离开", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  env.arrive({ href: DETAIL, index: 3 });
  env.arrive({ href: `${ORIGIN}/bids`, index: 2 });
  assert.deepEqual(env.calls, ["go(1)", "go(2)"], "每来一次都把它拉回原位");
  assert.equal(e.asks.length, 1, "确认框还是那一个");

  env.arrive(HOME);
  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["go(1)", "go(2)", "go(-2)"], "最近一次落在两步之前，确认后回到那一条");
});

test("还没回到原位就点了确认：先回到原位再离开，不会从别的条目上走", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  env.arrive({ href: DETAIL, index: 3 });

  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["go(1)"], "还没回到原位：先不动");

  env.arrive(HOME);
  assert.deepEqual(env.calls, ["go(1)", "back"], "到了原位才离开");
});

test("不脏的时候：后退直接放行", () => {
  const env = makeEnv();
  env.guard.register(makeEntry(false).entry);
  const e = env.arrive({ href: DETAIL, index: 3 });
  assert.equal(e.stopped, false);
  assert.deepEqual(env.calls, []);
});

test("同一个页面里的条目之间走动（页内锚点）：页面不卸载，不拦", () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  const hash = env.arrive({ href: `${HOME.href}#top`, index: 3 });
  assert.equal(hash.stopped, false, "放行");
  assert.equal(e.asks.length, 0);
  assert.deepEqual(env.calls, []);
});

test("落在与原位同址的另一条上（上一次进本页留下的那条）：页面不换，不拦；原位换成这一条", async () => {
  // 第二次进本页（第 3 条），第 1 条是上一次进本页留下的，地址相同；长按后退菜单选了它。
  // 路由恢复的是同一个页面的同一条路由，页面不卸载、填的内容还在——不算离开
  const env = makeEnv({ href: HOME.href, index: 3 });
  const e = makeEntry();
  env.guard.register(e.entry);
  const same = env.arrive({ href: HOME.href, index: 1 });
  assert.equal(same.stopped, false, "同一个页面的条目之间走动：放行");
  assert.equal(e.asks.length, 0, "不问");
  assert.deepEqual(env.calls, [], "不动历史");

  // 原位现在是第 1 条：从这里再后退，要弹回现在所在的这一条，不是弹回刚才那条
  env.arrive({ href: DETAIL, index: 0 });
  assert.deepEqual(env.calls, ["go(1)"], "弹回现在所在的那一条");
  env.arrive({ href: HOME.href, index: 1 });
  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["go(1)", "back"], "确认：往回走一步");
  assert.equal(env.arrive({ href: DETAIL, index: 0 }).stopped, false, "到了那一条，放行");
});

test("确认框开着的时候走到与原位同址的另一条上：也吞掉、不另问，原位换到这一条", async () => {
  // 第二次进本页（第 3 条），第 1 条是上一次进本页留下的，地址相同
  const env = makeEnv({ href: HOME.href, index: 3 });
  const e = makeEntry();
  env.guard.register(e.entry);
  env.arrive({ href: DETAIL, index: 2 });
  env.arrive({ href: HOME.href, index: 3 });
  assert.deepEqual(env.calls, ["go(1)"]);

  const same = env.arrive({ href: HOME.href, index: 1 });
  assert.equal(same.stopped, true, "框开着：路由不知道这一下，页面不切");
  assert.equal(e.asks.length, 1, "确认框还是那一个，不另问");
  assert.deepEqual(env.calls, ["go(1)"], "本来就是本页的地址，不动历史");

  e.answer(false);
  await settle();
  // 取消后人停在第 1 条上：原位跟着换到这里——再后退，弹回的是这一条，不是刚才那条
  env.arrive({ href: DETAIL, index: 0 });
  assert.deepEqual(env.calls, ["go(1)", "go(1)"], "弹回现在所在的这一条");
  env.arrive({ href: HOME.href, index: 1 });
  e.answer(true, 1);
  await settle();
  assert.deepEqual(env.calls, ["go(1)", "go(1)", "back"], "确认：从这一条往回走一步");
});

test("弹回原位时这一条的地址已被路由改写：条目序号没变，按序号认出原位", async () => {
  // 弹回的路上，之前挂着的一次跳转提交了、改写了这一条的地址（守卫在外面，原位不跟着改）
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  env.arrive({ href: DETAIL, index: 3 });

  const home = env.arrive({ href: `${ORIGIN}/bids/p1/review`, index: 4 });
  assert.equal(home.stopped, true, "按序号认出是原位：那一下照旧吞掉");
  assert.deepEqual(env.calls, ["go(1)"], "不再动历史");

  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["go(1)", "back"], "确认：照常离开");
  assert.equal(env.arrive({ href: `${ORIGIN}/bids/p1/review`, index: 3 }).stopped, false, "到了那一条，放行");
});

// ── 后退与前进：浏览器没有条目序号可用 ──

const NO_INDEX = { href: HOME.href, index: null };

test("没有条目序号、页内锚点：页面不卸载，不拦", () => {
  const env = makeEnv(NO_INDEX);
  const e = makeEntry();
  env.guard.register(e.entry);
  const hash = env.arrive({ href: `${HOME.href}#top`, index: null });
  assert.equal(hash.stopped, false, "只差锚点：放行");
  assert.equal(e.asks.length, 0);
  assert.deepEqual(env.calls, []);
});

test("没有条目序号、落在与原位同址的另一条上：同样是页面内的事，不拦", () => {
  const env = makeEnv(NO_INDEX);
  const e = makeEntry();
  env.guard.register(e.entry);
  assert.equal(env.arrive({ href: HOME.href, index: null }).stopped, false, "放行");
  assert.equal(e.asks.length, 0, "不问");
  assert.deepEqual(env.calls, [], "不动历史");
});

test("没有条目序号：先按后退猜，往前进方向弹回；回到原位就停；确认后往回离开", async () => {
  const env = makeEnv(NO_INDEX);
  const e = makeEntry();
  env.guard.register(e.entry);

  const away = env.arrive({ href: DETAIL, index: null });
  assert.equal(away.stopped, true);
  assert.deepEqual(env.calls, ["forward"], "猜是后退：往前进方向弹回");
  assert.equal(env.timerCount(), 1, "等它回来");

  const home = env.arrive({ href: HOME.href, index: null });
  assert.equal(home.stopped, true);
  assert.deepEqual(env.calls, ["forward"]);
  assert.equal(env.timerCount(), 0, "到了原位不再等");

  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["forward", "back"], "确认：往回走一步");
  assert.equal(env.arrive({ href: DETAIL, index: null }).stopped, false);
});

test("没有条目序号、按的其实是前进：往前进方向没有条目可去，等不到动静就掉头往回找", async () => {
  const env = makeEnv(NO_INDEX);
  const e = makeEntry();
  env.guard.register(e.entry);
  env.arrive({ href: `${ORIGIN}/my-bids`, index: null });
  assert.deepEqual(env.calls, ["forward"]);

  env.fireTimers();
  assert.deepEqual(env.calls, ["forward", "back"], "等不到弹回：掉头");
  assert.equal(env.timerCount(), 1, "掉头之后接着等");

  env.arrive({ href: HOME.href, index: null });
  assert.deepEqual(env.calls, ["forward", "back"]);
  assert.equal(env.timerCount(), 0);

  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["forward", "back", "forward"], "用户原本是往前进方向走的，确认后照原方向离开");
});

test("没有条目序号、一次跳了两步：一步一弹，直到回到原位", () => {
  const env = makeEnv(NO_INDEX);
  env.guard.register(makeEntry().entry);
  env.arrive({ href: `${ORIGIN}/dashboard`, index: null });
  env.arrive({ href: DETAIL, index: null });
  env.arrive({ href: HOME.href, index: null });
  assert.deepEqual(env.calls, ["forward", "forward"]);
  assert.equal(env.timerCount(), 0);
});

test("没有条目序号、一次跳了两步：确认后回到用户选的那一条——弹回走了两步，离开也走两步", async () => {
  const env = makeEnv(NO_INDEX);
  const e = makeEntry();
  env.guard.register(e.entry);
  env.arrive({ href: `${ORIGIN}/dashboard`, index: null });
  env.arrive({ href: DETAIL, index: null });
  env.arrive({ href: HOME.href, index: null });

  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["forward", "forward", "go(-2)"]);
  assert.equal(env.arrive({ href: `${ORIGIN}/dashboard`, index: null }).stopped, false, "到了用户选的那一条，放行");
});

test("没有条目序号、按的其实是前进而且不止一步：掉头找到原位后，确认仍回到用户选的那一条", async () => {
  // 历史里原位后面有两条（F1、F2），用户长按前进选了 F2
  const env = makeEnv(NO_INDEX);
  const e = makeEntry();
  env.guard.register(e.entry);
  env.arrive({ href: `${ORIGIN}/f2`, index: null });
  assert.deepEqual(env.calls, ["forward"], "还不知道是前进：先往前进方向试");

  env.fireTimers(); // 往前没有条目可去：掉头
  env.arrive({ href: `${ORIGIN}/f1`, index: null });
  env.arrive({ href: HOME.href, index: null });
  assert.deepEqual(env.calls, ["forward", "back", "back"], "回到原位");

  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["forward", "back", "back", "go(2)"], "原位往前两步才是用户选的那一条");
  assert.equal(env.arrive({ href: `${ORIGIN}/f2`, index: null }).stopped, false);
});

test("没有条目序号、确认框开着又按了一次后退：重新找原位，按最近这一次的步数离开", async () => {
  const env = makeEnv(NO_INDEX);
  const e = makeEntry();
  env.guard.register(e.entry);
  env.arrive({ href: DETAIL, index: null });
  env.arrive({ href: HOME.href, index: null }); // 第一次：一步，已回到原位
  env.arrive({ href: `${ORIGIN}/dashboard`, index: null }); // 确认框还开着，又按了一次，这次落在两步之前
  env.arrive({ href: DETAIL, index: null });
  env.arrive({ href: HOME.href, index: null });

  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["forward", "forward", "forward", "go(-2)"], "按最近这一次的步数离开，不是把两次的步数加起来");
  assert.equal(e.asks.length, 1, "确认框还是那一个");
});

test("没有条目序号、按的其实是前进：还没掉头就点了取消——也要回到原位，不停在别的条目上", async () => {
  const env = makeEnv(NO_INDEX);
  const e = makeEntry();
  env.guard.register(e.entry);
  env.arrive({ href: `${ORIGIN}/my-bids`, index: null });
  assert.deepEqual(env.calls, ["forward"], "先往前进方向试，等它回来");

  e.answer(false);
  await settle();
  assert.equal(env.timerCount(), 1, "取消不等于放弃：还在等往前进方向那一步的结果");

  env.fireTimers(); // 往前没有条目可去：掉头
  const home = env.arrive({ href: HOME.href, index: null });
  assert.equal(home.stopped, true, "回到原位那一下也不让路由动");
  assert.deepEqual(env.calls, ["forward", "back"], "取消：回到原位就停，不离开");
  assert.equal(env.timerCount(), 0);
  assert.equal(e.asks.length, 1, "不再问");

  const again = env.arrive({ href: `${ORIGIN}/my-bids`, index: null });
  assert.equal(again.stopped, true, "再按一次前进照样拦");
  assert.equal(e.asks.length, 2);
});

test("回原位的半路上守卫被卸载：接着把历史拉回原位，不让路由在半路的条目上渲染", () => {
  const env = makeEnv(NO_INDEX);
  const unregister = env.guard.register(makeEntry().entry);
  const far = env.arrive({ href: `${ORIGIN}/dashboard`, index: null }); // 落在三步之前
  assert.equal(far.stopped, true);
  env.arrive({ href: `${ORIGIN}/profile`, index: null }); // 半路第一条
  unregister(); // 页面在半路上卸载了
  const mid = env.arrive({ href: DETAIL, index: null }); // 半路第二条：仍要吞掉
  assert.equal(mid.stopped, true, "放行的话路由会在这一条上渲染别的页面");
  const home = env.arrive({ href: HOME.href, index: null });
  assert.equal(home.stopped, true, "到了原位那一下也不让路由动");
  assert.deepEqual(env.calls, ["forward", "forward", "forward"]);
  assert.equal(env.timerCount(), 0, "不再等");
  assert.equal(env.arrive({ href: DETAIL, index: null }).stopped, false, "之后的后退没有守卫，照常放行");
});

test("吞下之后页面变干净了：照旧回到原位，「在外面」的状态跟着清掉，之后的跳转照常记地址", () => {
  let dirty = true;
  const env = makeEnv();
  env.guard.register({ isDirty: () => dirty, confirmLeave: () => new Promise<boolean>(() => {}) });
  env.arrive({ href: DETAIL, index: 3 }); // 吞掉，在外面，正往回弹
  dirty = false; // 弹回之前页面变干净了
  assert.equal(env.arrive(HOME).stopped, true, "半路上变干净也是回原位：那一下照旧吞掉，不让路由动");

  // 路由随后切到别的页面、写了地址
  const next = { href: `${ORIGIN}/round-quote`, index: 5 };
  env.moveTo(next);
  env.guard.noteLocation();

  // 新的一页也有守卫：后退要拦得住——原位现在是它
  dirty = true;
  assert.equal(env.arrive(HOME).stopped, true, "原位没跟着换的话，这一下会被当成页内走动放过去");
  assert.deepEqual(env.calls, ["go(1)", "go(1)"]);
});

test("没有条目序号、两个方向都找不到原位：停下来，不无限找", () => {
  const env = makeEnv(NO_INDEX);
  env.guard.register(makeEntry().entry);
  env.arrive({ href: `${ORIGIN}/my-bids`, index: null });
  env.fireTimers(); // 往前进方向走到头
  env.fireTimers(); // 掉头往回也走到头
  assert.deepEqual(env.calls, ["forward", "back"], "不再发起新的走动");
  assert.equal(env.timerCount(), 0, "不再等");
  env.fireTimers();
  assert.deepEqual(env.calls, ["forward", "back"]);
});

test("弹回的路上路由改写了地址：原位不跟着动", () => {
  const env = makeEnv(NO_INDEX);
  env.guard.register(makeEntry().entry);
  env.arrive({ href: DETAIL, index: null });
  // 守卫不在原位的那一小段时间里，路由重渲染后把「当前这条」的地址重写了一遍
  env.guard.noteLocation();
  env.arrive({ href: HOME.href, index: null });
  assert.deepEqual(env.calls, ["forward"], "回到原位就停，没有被带偏");
  assert.equal(env.timerCount(), 0);
});

// ── 原位跟着路由走、放行标记会作废 ──

test("路由写了地址之后，原位跟着换到新的一页", () => {
  const env = makeEnv();
  env.guard.register(makeEntry().entry);
  const next = { href: `${ORIGIN}/my-bids`, index: 5 };
  env.moveTo(next);
  env.guard.noteLocation();

  env.arrive(HOME);
  assert.deepEqual(env.calls, ["go(1)"], "现在原位是第 5 条，从第 4 条弹回去是一步");
});

test("放行之后一直等不到 popstate：放行标记过一会儿作废，不会放过之后的后退", async () => {
  const env = makeEnv();
  const e = makeEntry();
  env.guard.register(e.entry);
  env.arrive({ href: DETAIL, index: 3 });
  env.arrive(HOME);
  e.answer(true);
  await settle();
  assert.deepEqual(env.calls, ["go(1)", "back"]);

  env.fireTimers(); // 浏览器没有动（比如那条历史已经不在了）
  const later = env.arrive({ href: DETAIL, index: 3 });
  assert.equal(later.stopped, true, "之后的后退重新由守卫管");
  assert.deepEqual(env.calls, ["go(1)", "back", "go(1)"]);
  assert.equal(e.asks.length, 2);
});

test("放行那一下走完，放行标记就用了：之后别的页面按后退照常拦，不会一直放行", async () => {
  const env = makeEnv();
  const submit = makeEntry();
  const leaveSubmit = env.guard.register(submit.entry);
  env.arrive({ href: DETAIL, index: 3 });
  env.arrive(HOME);
  submit.answer(true);
  await settle();
  assert.equal(env.arrive({ href: DETAIL, index: 3 }).stopped, false, "放行那一下：路由照常切到详情页");
  assert.deepEqual(env.calls, ["go(1)", "back"]);

  // 提交页卸载（它的守卫注销），路由写了详情页的地址；详情页上另有一个带守卫的页面
  leaveSubmit();
  env.moveTo({ href: DETAIL, index: 3 });
  env.guard.noteLocation();
  const quote = makeEntry();
  env.guard.register(quote.entry);
  const again = env.arrive({ href: `${ORIGIN}/bids`, index: 2 });
  assert.equal(again.stopped, true, "守卫单例还在：放行标记已经用掉，这一次照常拦");
  assert.deepEqual(env.calls, ["go(1)", "back", "go(1)"]);
  assert.equal(quote.asks.length, 1, "重新问");
});

test("守卫在确认框开着、还没回到原位的时候被卸载：接着回到原位，不再问；之后的后退照常放行", () => {
  const env = makeEnv(NO_INDEX);
  const e = makeEntry();
  const unregister = env.guard.register(e.entry);
  env.arrive({ href: DETAIL, index: null });
  assert.equal(env.timerCount(), 1);

  unregister();
  const home = env.arrive({ href: HOME.href, index: null });
  assert.equal(home.stopped, true, "卸载不等于半路撒手：回到原位那一下照旧吞掉，路由的状态本来就没变");
  assert.equal(env.timerCount(), 0, "到了原位不再等");
  assert.equal(e.asks.length, 1, "不再问");

  const after = env.arrive({ href: `${ORIGIN}/bids`, index: null });
  assert.equal(after.stopped, false, "没有守卫了：放行");
  assert.deepEqual(env.calls, ["forward"], "回到原位之后不再动历史");
});

// ── 挂到页面上 ──

test("挂上之后：文档的捕获阶段多了点击监听；路由跳转与写地址栏的方法各包一层", () => {
  const env = makeHostEnv();
  const detach = env.attach();
  try {
    const clicks = env.docListeners.get("click") ?? [];
    assert.equal(clicks.length, 1, "一个点击监听");
    assert.equal(clicks[0].capture, true, "挂在捕获阶段——要抢在页面的点击处理之前");
    assert.notEqual(env.router.push, env.origPush, "push 被包了一层");
    assert.notEqual(env.router.replace, env.origReplace, "replace 被包了一层");
    assert.notEqual(env.fakeHistory.pushState, env.origPushState, "写地址栏的方法也包了一层（只记位置，不拦）");

    env.router.push("/my-bids");
    assert.deepEqual(env.navigated, ["push /my-bids"], "不脏时照常跳");

    // 路由写地址栏：透传，并记下新的位置
    env.moveTo({ href: `${ORIGIN}/my-bids`, index: 5 });
    env.fakeHistory.pushState({ __NA: true }, "", "/my-bids");
    assert.deepEqual(env.writes, ["pushState /my-bids"], "透传，不吞");

    // 脏了以后点链接：监听吞掉
    const e = makeEntry();
    env.guard.register(e.entry);
    const c = clickOn(anchor("/dashboard"));
    clicks[0].fn(c);
    assert.equal(c.prevented, true, "点击被吞");
    assert.equal(e.asks.length, 1);

    // 脏了以后程序化跳转：先问
    env.router.replace("/dashboard");
    assert.deepEqual(env.navigated, ["push /my-bids"], "还没确认：不跳");
    assert.equal(e.asks.length, 2);
  } finally {
    detach();
  }
});

test("挂上之后路由写了地址：位置跟着记下——之后的后退弹回新的一页，不是挂载时那一页", () => {
  for (const method of ["pushState", "replaceState"] as const) {
    const env = makeHostEnv();
    const detach = env.attach();
    try {
      const next = { href: `${ORIGIN}/my-bids`, index: 5 };
      env.moveTo(next);
      env.fakeHistory[method]({ __NA: true }, "", "/my-bids");
      env.guard.register(makeEntry().entry);

      const away = env.arrive(HOME);
      assert.equal(away.stopped, true, `${method} 之后从新的一页后退：拦`);
      assert.deepEqual(env.calls, ["go(1)"], `${method} 之后原位是第 5 条，弹回它——没记位置的话会被当成页内走动放过去`);
    } finally {
      detach();
    }
  }
});

test("挂上之后：确认时原链接已经不在页面上，用宿主给的站内跳转", async () => {
  const env = makeHostEnv();
  const detach = env.attach();
  try {
    const e = makeEntry();
    env.guard.register(e.entry);
    const a = anchor("/dashboard");
    env.guard.handleClick(clickOn(a));
    a.isConnected = false;
    e.answer(true);
    await settle();
    assert.deepEqual(env.navigated, [`navigate ${ORIGIN}/dashboard`]);
  } finally {
    detach();
  }
});

test("卸下之后：监听移除、路由与写地址栏的方法都还原", () => {
  const env = makeHostEnv();
  const detach = env.attach();
  const click = (env.docListeners.get("click") ?? [])[0].fn;
  detach();
  assert.equal((env.docListeners.get("click") ?? []).length, 0);
  assert.equal(env.router.push, env.origPush);
  assert.equal(env.router.replace, env.origReplace);
  assert.equal(env.fakeHistory.pushState, env.origPushState);
  assert.equal(env.fakeHistory.replaceState, env.origReplaceState);

  const e = makeEntry();
  env.guard.register(e.entry);
  const c = clickOn(anchor("/dashboard"));
  click(c);
  assert.equal(c.prevented, false, "卸下之后监听不再拦");
});

test("卸下时不覆盖别人后来装上去的方法", () => {
  const env = makeHostEnv();
  const detach = env.attach();
  const someoneElses = () => {};
  env.fakeHistory.pushState = someoneElses;
  detach();
  assert.equal(env.fakeHistory.pushState, someoneElses, "别人包在外面的那层留着");
  assert.equal(env.fakeHistory.replaceState, env.origReplaceState, "没人动过的那个照常还原");
});

test("路由实例改不动（被冻结）：挂载不报错，链接照样拦", () => {
  const env = makeHostEnv();
  Object.freeze(env.router);
  const detach = env.attach();
  try {
    const clicks = env.docListeners.get("click") ?? [];
    assert.equal(clicks.length, 1);
    const e = makeEntry();
    env.guard.register(e.entry);
    const c = clickOn(anchor("/dashboard"));
    clicks[0].fn(c);
    assert.equal(c.prevented, true);
    assert.equal(e.asks.length, 1);
  } finally {
    detach();
  }
});

test("服务端（没有 window）不建单例：挂钩子的代码在服务端渲染时不会去碰浏览器对象", () => {
  assert.equal(leaveGuard, null);
});
