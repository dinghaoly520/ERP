import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { proxy } from "../../proxy.ts";

interface ProxyErrorBody {
  statusCode: number;
  code: string;
  error: string;
}

/** 回给页面的文案里出现英文或数字，只可能是原始报错（fetch failed）或内部地址（127.0.0.1:4001）漏了出来 */
const RAW_TEXT = /[A-Za-z0-9]/;

/** 让回源 fetch 抛出给定异常，返回代理回给浏览器的状态码与错误体 */
async function proxyErrorBody(
  t: TestContext,
  thrown: unknown,
): Promise<{ status: number; body: ProxyErrorBody }> {
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async () => {
    throw thrown;
  });
  const res = await proxy(
    new NextRequest("http://localhost:3004/api/supplier-portal/profile", {
      headers: { cookie: "token_supplier=x" },
    }),
  );
  return { status: res.status, body: (await res.json()) as ProxyErrorBody };
}

/** Node fetch 在连接层失败的固定形态：TypeError('fetch failed')，底层原因挂在 cause */
function fetchFailed(causeMessage: string, code: string): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(causeMessage), { code }) });
}

// 背景（2026-11-30 报错直出用户检查清单 漏点 1）：本代理回源失败时曾把原始报错拼进 error，
// 页面级 toast 原样显示「服务暂时不可用（fetch failed / cause: connect ECONNREFUSED 127.0.0.1:4001）」——
// 外部供应商看到了英文报错和内部地址。
test("回源连接被拒：文案是中文、不带原始报错与内部地址，响应体形状不变", async (t) => {
  const { status, body } = await proxyErrorBody(
    t,
    fetchFailed("connect ECONNREFUSED 127.0.0.1:4001", "ECONNREFUSED"),
  );
  assert.equal(status, 502);
  assert.equal(body.statusCode, 502);
  assert.equal(body.code, "PROXY_ERROR");
  assert.match(body.error, /[一-鿿]/, "应是中文说明");
  assert.doesNotMatch(body.error, RAW_TEXT, "原始报错与内部地址不得回给页面");
});

test("域名解析失败、连接超时与被拒是同一类原因：文案一致", async (t) => {
  const refused = (await proxyErrorBody(t, fetchFailed("connect ECONNREFUSED 10.0.0.1:4001", "ECONNREFUSED")))
    .body.error;
  for (const [causeMessage, code] of [
    ["getaddrinfo ENOTFOUND api.internal", "ENOTFOUND"],
    ["Connect Timeout Error", "UND_ERR_CONNECT_TIMEOUT"],
  ] as const) {
    const { body } = await proxyErrorBody(t, fetchFailed(causeMessage, code));
    assert.equal(body.error, refused, code);
  }
});

test("其余回源失败形态：文案只有中文，且与「连不上」区分开", async (t) => {
  const refused = (await proxyErrorBody(t, fetchFailed("connect ECONNREFUSED 10.0.0.1:4001", "ECONNREFUSED")))
    .body.error;
  const cases: ReadonlyArray<unknown> = [
    new Error("terminated"),
    "boom",
    undefined,
    fetchFailed("other side closed", "UND_ERR_SOCKET"),
  ];
  for (const thrown of cases) {
    const { body } = await proxyErrorBody(t, thrown);
    assert.match(body.error, /[一-鿿]/, String(thrown));
    assert.doesNotMatch(body.error, RAW_TEXT, String(thrown));
    assert.notEqual(body.error, refused, String(thrown));
  }
});

test("原始报错与底层原因进服务端日志，排查线索不丢", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async () => {
    throw fetchFailed("connect ECONNREFUSED 127.0.0.1:4001", "ECONNREFUSED");
  });
  const res = await proxy(
    new NextRequest("http://localhost:3004/api/supplier-portal/profile", {
      headers: { cookie: "token_supplier=x" },
    }),
  );
  await res.json();
  const lines = logged.mock.calls.map((c) => c.arguments.map(String).join(" "));
  assert.ok(
    lines.some((l) => l.includes("fetch failed") && l.includes("ECONNREFUSED")),
    `服务端日志应含原始报错与底层原因，实际：${JSON.stringify(lines)}`,
  );
});

// 2026-11-30 漏点 3：标书、附件有几处是 <a href="/api/…"> 直链下载/预览。后端没起时点开，
// 新标签页里是一段 JSON（statusCode / code / path）。导航请求应回一页能读的中文说明。
test("点开直链时后端连不上：回一页中文说明，不是 JSON；说明与接口调用拿到的是同一句", async (t) => {
  const viaApi = (await proxyErrorBody(t, fetchFailed("connect ECONNREFUSED 127.0.0.1:4001", "ECONNREFUSED"))).body.error;
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async () => {
    throw fetchFailed("connect ECONNREFUSED 127.0.0.1:4001", "ECONNREFUSED");
  });
  const res = await proxy(
    new NextRequest("http://localhost:3004/api/supplier-portal/projects/p1/files/f1/download", {
      headers: {
        cookie: "token_supplier=x",
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      },
    }),
  );
  const page = await res.text();
  assert.equal(res.status, 502);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  assert.ok(page.includes(viaApi), `页面上的说明应与接口调用拿到的一致（${viaApi}）`);
  assert.doesNotMatch(page, /statusCode|PROXY_ERROR|ECONNREFUSED|127\.0\.0\.1/, "不带 JSON 字段、错误码、原始报错与内部地址");
  assert.doesNotMatch(page, /<script\b/, "页面不执行脚本");
  assert.match(page, /智慧水发/);
});
