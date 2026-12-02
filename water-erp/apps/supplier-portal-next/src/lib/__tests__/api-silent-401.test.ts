import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { toast } from "sonner";
import { ApiError } from "../api";
import { bidApi } from "../api/bid";

/**
 * 接口层对 401 的处理在静默请求下的行为锁（本地票 136d 评审时补）：详情页进页面读采购文件元信息
 * 改走静默之后，「静默不吞被顶下线的遮罩」全靠接口层的现有写法，此前没有用例守着。
 *  - 其它 401：静默时不弹「登录已过期」，仍跳登录页；
 *  - 被顶下线：全屏遮罩照常，不受静默影响。
 *
 * 遮罩一个页面只出一次（模块里记着「已出过」），所以两个场景有先后：先普通 401，再被顶下线。
 * 页面环境用最小桩：元素只记子节点和文字，遮罩 20 秒后的强制跳转不真的排计时。
 * 桩里服务端给的原因要选一句不会撞车的话：遮罩不带原因时显示自己的缺省文案，撞车了就分不出「带没带原因」。
 */

type FakeEl = {
  tag: string; children: FakeEl[]; textContent: string; style: Record<string, string>;
  setAttribute(k: string, v: string): void; appendChild(c: FakeEl): FakeEl; append(...cs: FakeEl[]): void;
  addEventListener(): void;
};

function makeEl(tag: string): FakeEl {
  const el = { tag, children: [] as FakeEl[], textContent: "", style: {} as Record<string, string> };
  return Object.assign(el, {
    setAttribute() {},
    appendChild(child: FakeEl) { el.children.push(child); return child; },
    append(...cs: FakeEl[]) { el.children.push(...cs); },
    addEventListener() {},
  });
}
/** 树里每个元素自己的文字（不含子节点）——遮罩的标题行、说明行各是一个元素，按整行精确比 */
function ownTexts(el: FakeEl, out: string[] = []): string[] {
  out.push(el.textContent);
  for (const child of el.children) ownTexts(child, out);
  return out;
}

const real = {
  fetch: globalThis.fetch,
  window: (globalThis as { window?: unknown }).window,
  document: (globalThis as { document?: unknown }).document,
  toastError: toast.error,
  toastWarning: toast.warning,
};
const g = globalThis as { window?: unknown; document?: unknown; fetch?: typeof fetch };
let body: FakeEl;
let location: { pathname: string; href: string };
const toasts: string[] = [];

beforeEach(() => {
  body = makeEl("body");
  location = { pathname: "/bids/p1", href: "/bids/p1" };
  g.window = Object.assign({ location }, {
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    dispatchEvent: () => true,
    setTimeout: () => 0,
  });
  g.document = { createElement: makeEl, body, querySelector: () => null };
  toasts.length = 0;
  toast.error = ((...args: unknown[]) => { toasts.push(`error:${String(args[0])}`); }) as typeof toast.error;
  toast.warning = ((...args: unknown[]) => { toasts.push(`warning:${String(args[0])}`); }) as typeof toast.warning;
});

afterEach(() => {
  g.fetch = real.fetch;
  g.window = real.window;
  g.document = real.document;
  toast.error = real.toastError;
  toast.warning = real.toastWarning;
});

function stub401(code: string, error: string) {
  g.fetch = (async () =>
    new Response(JSON.stringify({ statusCode: 401, code, error }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
}
const is401 = (e: unknown) => e instanceof ApiError && e.status === 401;

test("普通 401：静默的请求不弹「登录已过期」，仍跳登录页，不出遮罩", async () => {
  stub401("TOKEN_EXPIRED", "登录已过期");
  await assert.rejects(bidApi.getProjectBidDocument("p1", { silent: true }), is401);
  assert.deepEqual(toasts, [], "静默时不弹提示");
  assert.equal(location.href, "/login", "仍然跳登录页");
  assert.equal(body.children.length, 0, "没有遮罩");
});

test("普通 401：不传静默选项的调用照旧弹「登录已过期」并跳登录页", async () => {
  stub401("TOKEN_EXPIRED", "登录已过期");
  await assert.rejects(bidApi.getProjectBidDocument("p1"), is401);
  assert.deepEqual(toasts, ["warning:登录已过期，请重新登录"]);
  assert.equal(location.href, "/login");
  assert.equal(body.children.length, 0);
});

/** 服务端给的原因：与遮罩的缺省文案「该账号已在其他设备登录」不同 */
const REPLACED_REASON = "该会话已被新登录替换";

test("被顶下线：静默的请求也照样弹全屏遮罩，带接口给的原因，不弹提示、不立刻跳转", async () => {
  stub401("SESSION_REPLACED", REPLACED_REASON);
  await assert.rejects(bidApi.getProjectBidDocument("p1", { silent: true }), is401);
  assert.deepEqual(toasts, [], "不弹提示");
  assert.equal(body.children.length, 1, "遮罩挂到页面上了");
  const texts = ownTexts(body.children[0]);
  assert.ok(texts.includes("登录已失效"), `遮罩的标题行应是「登录已失效」：${texts.join("／")}`);
  assert.ok(texts.includes(`${REPLACED_REASON}。是否向管理员反馈？`), `遮罩的说明行应带接口给的原因：${texts.join("／")}`);
  assert.equal(location.href, "/bids/p1", "回不回登录页由遮罩上的按钮决定，这里没有跳");
});
