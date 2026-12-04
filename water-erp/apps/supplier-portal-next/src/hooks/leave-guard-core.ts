/**
 * 离开守卫的核心（本地票 136e）——页面有未保存的内容时，站内跳转先弹「离开确认」。
 *
 * 不碰 React、不碰 Next，只用「当前地址、历史、定时器」这几样，行为可以单测
 * （lib/__tests__/leave-guard-core.test.ts）。挂钩子的地方在 use-leave-guard.ts，
 * 挂到页面上的地方在 components/leave-guard-provider.tsx。
 *
 * 为什么不在「写地址栏」那一步拦（2026-11-06 到 12-02 的做法）：Next 16 的路由在新页面
 * 渲染、提交之后才写地址栏（HistoryUpdater，在 useInsertionEffect 里），拦下那一步时
 * 页面已经切走、守卫所在的页面已经卸载，确认框挂不上去——点链接、点按钮都是这样；
 * 后退更早：路由收到 popstate 当场提交，守卫自己的监听排在它后面，根本等不到执行。
 * 所以改在跳转发起的地方拦，三个口子各管一类跳转：
 *  · 点链接：文档捕获阶段吞掉点击（页面与路由都收不到），确认后重放同一次点击；
 *  · 程序化跳转：把路由实例的 push / replace 包一层，确认后才调原方法；
 *  · 后退与前进：抢在路由之前收到 popstate，不让路由知道这一下，把历史弹回原位，
 *    确认后再放行一次。浏览器按下后退/前进时地址已经变了，取消不了，只能这样拉回来。
 * 刷新、关闭、整页跳到外站，仍然由浏览器原生的离开确认去管（beforeunload）。
 */

export interface LeaveGuardEntry {
  /** 此刻有没有未保存的内容 */
  isDirty: () => boolean;
  /** 弹「离开确认」，返回是否同意离开 */
  confirmLeave: () => Promise<boolean>;
}

export interface LeaveGuardDeps {
  /** 此刻的地址 */
  href: () => string;
  /** 此刻在历史里的条目序号（浏览器的 Navigation API 给的）；没有这个接口就回 null */
  entryIndex: () => number | null;
  history: { back(): void; forward(): void; go(delta: number): void };
  /** 没有条目序号时，往一个方向走之后等这么久还没有动静，就认为这个方向走到头了 */
  searchTimeoutMs: number;
  /** 放行一次之后等这么久还没有动静，放行作废（不让它放过之后的后退） */
  passTimeoutMs: number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** 不经确认的站内跳转：确认时原链接已经不在页面上才用 */
  navigate(href: string): void;
}

export interface LeaveGuardRouter {
  push(href: string, options?: unknown): unknown;
  replace(href: string, options?: unknown): unknown;
}

export interface LeaveGuardHost {
  /** useRouter() 给的那个路由实例——页面里的程序化跳转都经它 */
  router: LeaveGuardRouter;
  document: Pick<Document, "addEventListener" | "removeEventListener">;
  /** 路由写地址栏用的两个方法。这一层只记位置、原样放行 */
  history: { pushState: History["pushState"]; replaceState: History["replaceState"] };
  navigate(href: string): void;
}

export interface LeaveGuard {
  register(entry: LeaveGuardEntry): () => void;
  /** 路由写了地址之后调：守卫记住「原位」在哪 */
  noteLocation(): void;
  /** 文档捕获阶段的点击监听 */
  handleClick(click: unknown): void;
  /** window 上的 popstate 监听——必须排在路由自己的监听前面 */
  handlePopState(event: { stopImmediatePropagation(): void }): void;
  /** 把一个站内跳转包一层：守卫在拦的时候先问，确认后才走 */
  wrapNavigate<F extends (...args: never[]) => unknown>(navigateTo: F): F;
  /** 挂到页面上，返回卸下的函数 */
  attach(host: LeaveGuardHost): () => void;
}

/** 点击事件用到的几个字段（真实事件都有；测试里给同样形状的假对象） */
interface ClickLike {
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  target: unknown;
  preventDefault(): void;
  stopPropagation(): void;
}

interface AnchorLike {
  isConnected: boolean;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  click(): void;
}

interface Position {
  href: string;
  index: number | null;
}

interface PendingAsk {
  entry: LeaveGuardEntry;
  /** 用户原本走到了哪一条：相对原位的步数（后退为负）。确认后照它回去——长按后退菜单选的是
   *  两步之前的那一条，就回到那一条，不是只走一步。不知道步数时是 null，找到原位时补上 */
  steps: number | null;
  approved: boolean;
}

function pageKey(url: URL): string {
  return url.origin + url.pathname + url.search;
}

function parse(href: string): URL | null {
  try {
    return new URL(href);
  } catch {
    return null;
  }
}

/** 同一个页面：主机、路径、查询串都一样。只差锚点不算换页——路由不会卸载本页 */
function samePage(a: string, b: string): boolean {
  const left = parse(a);
  const right = parse(b);
  return left !== null && right !== null && pageKey(left) === pageKey(right);
}

export function createLeaveGuard(deps: LeaveGuardDeps): LeaveGuard {
  const entries = new Set<LeaveGuardEntry>();

  /** 路由确认过的位置：最近一次写地址栏之后在哪一条。守卫只认它为「原位」 */
  let current: Position = { href: deps.href(), index: deps.entryIndex() };
  /** 已经吞下至少一次后退/前进、还没回到原位：这段时间里路由重写地址也不算原位变了 */
  let away = false;
  /** 没有人等着问了（确认框点了取消、守卫在半路上被卸载、页面变干净了）而人还在别的条目上：
   *  接着回原位，回去之前照旧吞掉 */
  let returning = false;
  /** 接下来要放行的 popstate 次数（确认离开后放行一次） */
  let pass = 0;
  let passTimer: unknown = null;
  let pending: PendingAsk | null = null;
  /** 没有条目序号时找原位的过程。net 是这一趟我们自己走的净步数（往前进方向为正）——
   *  原位减去它就是用户落在的那一条，确认后照它回去 */
  let search: { net: number; dir: 1 | -1; turned: boolean; timer: unknown } | null = null;
  /** 每问一次确认框编一个号：点链接、程序化跳转这两路的答复，过时的不生效 */
  let askSeq = 0;
  /** 重放点击的那一下不再拦 */
  let replaying = false;
  let navigate = deps.navigate;

  const where = (): Position => ({ href: deps.href(), index: deps.entryIndex() });

  function dirtyEntry(): LeaveGuardEntry | null {
    for (const entry of entries) {
      if (entry.isDirty()) return entry;
    }
    return null;
  }

  /** 这个地址会不会离开当前这一页。只差锚点的不算（本页不卸载）；外站地址是整页跳转，
   *  由浏览器原生的离开确认去管，也不算——再问一遍就成了两道确认 */
  function leavesPage(href: unknown): boolean {
    if (typeof href !== "string") return false; // 认不出的地址形式不去解析，交给路由自己处理
    const target = new URL(href, current.href);
    const from = parse(current.href);
    if (!from || target.origin !== from.origin) return false;
    if (target.protocol !== "http:" && target.protocol !== "https:") return false;
    return pageKey(target) !== pageKey(from);
  }

  /** 这一次点击点的是不是一个「会离开本页」的站内链接 */
  function guardedLink(click: ClickLike): { anchor: AnchorLike; url: URL } | null {
    if (click.defaultPrevented || click.button !== 0) return null;
    if (click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return null;
    const target = click.target as { closest?: (selector: string) => unknown } | null;
    const found = target && typeof target.closest === "function" ? target.closest("a[href]") : null;
    const anchor = found as AnchorLike | null;
    if (!anchor || !anchor.getAttribute("href")) return null;
    if (anchor.hasAttribute("download")) return null;
    const opensElsewhere = anchor.getAttribute("target");
    if (opensElsewhere && opensElsewhere !== "_self") return null;
    const href = anchor.getAttribute("href") ?? "";
    let url: URL;
    try {
      url = new URL(href, current.href);
    } catch {
      return null;
    }
    const from = parse(current.href);
    if (!from || url.origin !== from.origin) return null;
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (pageKey(url) === pageKey(from)) return null;
    return { anchor, url };
  }

  function handleClick(click: ClickLike): void {
    if (replaying) return;
    const entry = dirtyEntry();
    if (!entry) return;
    const link = guardedLink(click);
    if (!link) return;
    // 吞掉这一次点击：浏览器不跳，页面与路由也收不到
    click.preventDefault();
    click.stopPropagation();
    const id = ++askSeq;
    void entry.confirmLeave().then(
      (ok) => {
        if (id !== askSeq || !ok) return;
        if (link.anchor.isConnected) {
          replaying = true;
          try {
            link.anchor.click();
          } finally {
            replaying = false;
          }
        } else {
          // 等人确认的这几秒里，菜单收起了、链接被卸载了：按它原来指向的地址跳过去
          navigate(link.url.href);
        }
      },
      () => {},
    );
  }

  function wrapNavigate<F extends (...args: never[]) => unknown>(navigateTo: F): F {
    const guarded = (...args: Parameters<F>) => {
      const entry = dirtyEntry();
      if (!entry || !leavesPage(args[0])) return navigateTo(...args);
      const id = ++askSeq;
      void entry.confirmLeave().then(
        (ok) => {
          if (id === askSeq && ok) navigateTo(...args);
        },
        () => {},
      );
      return undefined;
    };
    return guarded as F;
  }

  /** 是不是原位那一条：同一个页面（主机、路径、查询串都一样，只差锚点不算）就是；或者条目序号相同 */
  function atHome(here: Position): boolean {
    if (samePage(here.href, current.href)) return true;
    return here.index !== null && current.index !== null && here.index === current.index;
  }

  function stopSearch(): void {
    if (search && search.timer !== null) deps.clearTimer(search.timer);
    search = null;
  }

  /** 这一下 popstate 放行（没有守卫在拦）：「在外面」的账全部清掉，之后的跳转照常记地址 */
  function reset(): void {
    stopSearch();
    pending = null;
    returning = false;
    away = false;
  }

  /** 确认离开：人在原位才走。还没弹回原位就先等，到了再走（见 arrivedHome）——
   *  不从别的条目上走，否则「离开」的去向就不是用户走的那一条 */
  function leaveIfHome(): void {
    const ask = pending;
    if (!ask || !ask.approved) return;
    if (!atHome(where()) || ask.steps === null || ask.steps === 0) return;
    stopSearch();
    pending = null;
    pass = 1;
    if (passTimer !== null) deps.clearTimer(passTimer);
    passTimer = deps.setTimer(() => {
      passTimer = null;
      pass = 0;
    }, deps.passTimeoutMs);
    // 一步的走法与多步的走法在浏览器里等价（back 就是 go(-1)），按原步数走回去
    if (ask.steps === 1) deps.history.forward();
    else if (ask.steps === -1) deps.history.back();
    else deps.history.go(ask.steps);
  }

  function arrivedHome(here: Position): void {
    if (pending) {
      // 没有条目序号时，步数到这里才数得出来：这一趟净走了几步，用户就落在几步之外
      // （确认框开着的时候又按了一次，就按最近这一趟算）。连数都没得数的时候——找原位的过程
      // 停下之后用户自己回到了原位——按一步算
      pending.steps = search ? -search.net : (pending.steps ?? -1);
    }
    // 原位换成此刻所在的这一条。按地址认出原位时这一条的序号可能不一样（确认框开着的时候，
    // 人走到了与原位同址的另一条上）——之后弹回的要是这一条，不是人早就离开的那一条
    current = here;
    away = false;
    stopSearch();
    returning = false;
    leaveIfHome();
  }

  function askLeave(ask: PendingAsk): void {
    void ask.entry.confirmLeave().then(
      (ok) => {
        if (pending !== ask) return;
        if (!ok) {
          cancelAsk(ask);
          return;
        }
        ask.approved = true;
        leaveIfHome();
      },
      () => cancelAsk(ask),
    );
  }

  /** 确认框点了取消（或者没问成）：不离开。人还在别的条目上时找原位的过程不停——
   *  接着回原位，回去之前不再问（见 handlePopState 里的 returning） */
  function cancelAsk(ask: PendingAsk): void {
    if (pending !== ask) return;
    pending = null;
    if (!away) stopSearch();
  }

  function armSearchTimer(): void {
    const state = search;
    if (!state) return;
    if (state.timer !== null) deps.clearTimer(state.timer);
    state.timer = deps.setTimer(() => {
      if (!search) return;
      search.timer = null;
      if (search.turned) {
        // 两个方向都走到头了，没找到原位：停下，不无限找
        stopSearch();
        return;
      }
      // 往前走没有可去的条目（或者走过了）——用户按的其实是前进：掉头往回找
      search.turned = true;
      search.dir = -1;
      deps.history.back();
      armSearchTimer();
    }, deps.searchTimeoutMs);
  }

  /** 把历史拉回原位。有条目序号时一步到位；没有时先按「后退」猜（从本页出发能发生的大多是
   *  后退），往前进方向一步一步找，走到头没动静再掉头。
   *  走的步数有界：每走一步都要等到浏览器回一个 popstate 才走下一步，走到头就不回了——
   *  本页与用户落的那一条之间只隔着本页所在那一段历史 */
  function stepTowardHome(here: Position): void {
    const delta = here.index !== null && current.index !== null ? here.index - current.index : null;
    if (delta !== null) {
      if (pending) pending.steps = delta;
      if (delta !== 0) deps.history.go(-delta);
      return;
    }
    if (!search) search = { net: 0, dir: 1, turned: false, timer: null };
    if (search.dir > 0) deps.history.forward();
    else deps.history.back();
    armSearchTimer();
  }

  function handlePopState(event: { stopImmediatePropagation(): void }): void {
    if (pass > 0) {
      // 确认离开之后的那一下：放行，路由照常切页
      pass -= 1;
      if (passTimer !== null) deps.clearTimer(passTimer);
      passTimer = null;
      reset();
      return;
    }
    const entry = dirtyEntry();
    const here = where();
    if (!returning) {
      // 开着的那个提问已经没人认了（守卫被卸载、页面变干净了）：作废
      if (pending && !(entries.has(pending.entry) && pending.entry.isDirty())) pending = null;
      // 刚出发（不在回原位的路上）就到了同一个页面的另一条（只差锚点，或者上一次进本页留下的
      // 同址条目）：路由恢复的是同一条路由，本页不卸载、填的内容还在——不算离开，放行；原位换成这一条
      if (!away && !pending && samePage(here.href, current.href)) {
        current = here;
        reset();
        return;
      }
      // 回原位的半路上没有人等着问了（确认框点了取消、守卫被卸载、页面变干净了）：接着回原位。
      // 半路上放行的话，路由会在半路的条目上渲染别的页面——等于没经确认就把人带走
      if (away && !pending) returning = true;
      // 放行：没有守卫在拦
      else if (!entry) {
        reset();
        return;
      }
    }
    // 不让路由知道这一次后退/前进——它一知道就当场切页、卸载本页
    event.stopImmediatePropagation();
    // 这一下是我们上一次发的走动走出来的：记一步（用户自己跳过来的那一下不算，那时还没有这个过程）
    if (search) search.net += search.dir;
    if (entry && !pending && !returning) {
      pending = { entry, steps: null, approved: false };
      askLeave(pending);
    }
    if (atHome(here)) {
      arrivedHome(here);
      return;
    }
    away = true;
    stepTowardHome(here);
  }

  function noteLocation(): void {
    if (away) return;
    current = where();
  }

  function register(entry: LeaveGuardEntry): () => void {
    entries.add(entry);
    return () => {
      entries.delete(entry);
      if (pending && pending.entry === entry) pending = null;
      // 回原位的半路上被卸载：接着回原位（见 handlePopState 里的 returning）；在原位上则没什么要收的
      if (!away) stopSearch();
    };
  }

  function attach(host: LeaveGuardHost): () => void {
    navigate = host.navigate;
    noteLocation();

    let attached = true;
    const onClick = (event: MouseEvent) => {
      if (attached) handleClick(event);
    };
    // 捕获阶段：要抢在页面的点击处理（路由对 <Link> 的处理也在其中）之前
    host.document.addEventListener("click", onClick, true);

    const originalPush = host.router.push;
    const originalReplace = host.router.replace;
    const guardedPush = wrapNavigate(originalPush);
    const guardedReplace = wrapNavigate(originalReplace);
    try {
      host.router.push = guardedPush;
      host.router.replace = guardedReplace;
    } catch {
      // 路由实例改不动（被冻结；或者框架不再给同一个实例）：程序化跳转这一路拦不住，
      // 点链接那一路不受影响
    }

    /** 路由每写一次地址（站内跳转之后、或者放行一次 popstate 之后）都会经过这里：只记位置，原样放行 */
    const passThrough = <F extends (...args: never[]) => unknown>(before: F): F =>
      function (this: unknown, ...args: Parameters<F>) {
        const result = before.apply(this, args);
        noteLocation();
        return result;
      } as F;
    const originalPushState = host.history.pushState;
    const originalReplaceState = host.history.replaceState;
    const afterPushState = passThrough(originalPushState);
    const afterReplaceState = passThrough(originalReplaceState);
    try {
      host.history.pushState = afterPushState;
      host.history.replaceState = afterReplaceState;
    } catch {
      // 改不动：原位只在挂载时记一次
    }

    return () => {
      attached = false;
      host.document.removeEventListener("click", onClick, true);
      // 别人后来包在外面的那层留着，只还原自己这一层
      if (host.router.push === guardedPush) host.router.push = originalPush;
      if (host.router.replace === guardedReplace) host.router.replace = originalReplace;
      if (host.history.pushState === afterPushState) host.history.pushState = originalPushState;
      if (host.history.replaceState === afterReplaceState) host.history.replaceState = originalReplaceState;
      navigate = deps.navigate;
    };
  }

  return { register, noteLocation, handleClick, handlePopState, wrapNavigate, attach };
}

function browserDeps(): LeaveGuardDeps {
  return {
    href: () => window.location.href,
    entryIndex: () => {
      const navigation = (window as unknown as { navigation?: { currentEntry?: { index?: number } | null } })
        .navigation;
      return typeof navigation?.currentEntry?.index === "number" ? navigation.currentEntry.index : null;
    },
    history: {
      back: () => window.history.back(),
      forward: () => window.history.forward(),
      go: (delta) => window.history.go(delta),
    },
    searchTimeoutMs: 500,
    passTimeoutMs: 2000,
    setTimer: (fn, ms) => window.setTimeout(fn, ms),
    clearTimer: (handle) => window.clearTimeout(handle as number),
    navigate: () => {},
  };
}

/** 守卫的单例：浏览器里每个页面一份，服务端渲染时不建 */
export const leaveGuard: LeaveGuard | null = typeof window === "undefined" ? null : createLeaveGuard(browserDeps());

/**
 * 把 popstate 监听登记到 window 上。只在模块加载时调一次（文件末尾）——必须早于任何页面的副作用：
 * 路由自己的 popstate 监听是在它的副作用里登记的，而事件按登记的先后派发，排在它后面就等不到执行
 * （路由一收到 popstate 就当场切页，守卫所在的页面被卸载、监听被摘掉）。
 * 监听本身不认哪一份守卫，每次都转给当时的单例去处理；热更新后模块重新加载，只换单例、不重复登记。
 */
export function installPopstateGuard(): void {
  if (typeof window === "undefined") return;
  const host = window as unknown as {
    addEventListener(type: "popstate", listener: (event: PopStateEvent) => void): void;
    __waterLeaveGuardPopstate?: ((event: PopStateEvent) => void) | null;
  };
  if (!host.__waterLeaveGuardPopstate) {
    host.addEventListener("popstate", (event) => host.__waterLeaveGuardPopstate?.(event));
  }
  host.__waterLeaveGuardPopstate = (event) => leaveGuard?.handlePopState(event);
}

installPopstateGuard();
