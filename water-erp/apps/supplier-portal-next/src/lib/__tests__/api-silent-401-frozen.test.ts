import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { toast } from "sonner";
import { ApiError } from "../api";
import { bidApi } from "../api/bid";

/**
 * 账号冻结的遮罩在静默请求下照常出现（本地票 136d 评审时补的行为锁，与 api-silent-401 同一套最小桩）。
 * 遮罩一个页面只出一次（模块里记着「已出过」），所以单独占一个用例文件——每个用例文件各跑一个进程。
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

/** 服务端给的原因：与遮罩标题「账号已被冻结」、缺省文案都不同，才分得出是哪一种遮罩、带没带原因 */
const FROZEN_REASON = "存在逾期未结事项，暂停使用";

const real = {
  fetch: globalThis.fetch,
  window: (globalThis as { window?: unknown }).window,
  document: (globalThis as { document?: unknown }).document,
  toastError: toast.error,
  toastWarning: toast.warning,
};
const g = globalThis as { window?: unknown; document?: unknown; fetch?: typeof fetch };

beforeEach(() => {
  const body = makeEl("body");
  const location = { pathname: "/bids/p1", href: "/bids/p1" };
  g.window = Object.assign({ location }, {
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    dispatchEvent: () => true,
    setTimeout: () => 0,
  });
  g.document = { createElement: makeEl, body, querySelector: () => null };
  toast.error = (() => { throw new Error("冻结分支不应弹提示"); }) as typeof toast.error;
  toast.warning = (() => { throw new Error("冻结分支不应弹提示"); }) as typeof toast.warning;
});

afterEach(() => {
  g.fetch = real.fetch;
  g.window = real.window;
  g.document = real.document;
  toast.error = real.toastError;
  toast.warning = real.toastWarning;
});

test("账号冻结：静默的请求也照样弹全屏遮罩，标题是「账号已被冻结」、说明是接口给的原因，不弹提示、不立刻跳转", async () => {
  g.fetch = (async () =>
    new Response(JSON.stringify({ statusCode: 401, code: "ACCOUNT_FROZEN", error: FROZEN_REASON }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
  await assert.rejects(
    bidApi.getProjectBidDocument("p1", { silent: true }),
    (e: unknown) => e instanceof ApiError && e.status === 401,
  );
  const body = g.document as { body: FakeEl };
  assert.equal(body.body.children.length, 1, "遮罩挂到页面上了");
  const texts = ownTexts(body.body.children[0]);
  assert.ok(texts.includes("账号已被冻结"), `遮罩的标题行应是「账号已被冻结」：${texts.join("／")}`);
  assert.ok(texts.includes(FROZEN_REASON), `遮罩的说明行应是接口给的原因：${texts.join("／")}`);
  const location = (g.window as { location: { href: string } }).location;
  assert.equal(location.href, "/bids/p1", "回不回登录页由遮罩上的按钮决定，这里没有跳");
});
