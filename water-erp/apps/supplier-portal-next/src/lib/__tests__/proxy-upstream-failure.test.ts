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
test("回源连接被拒：对外文案是中文分型说明，不带原始报错与内部地址", async (t) => {
  const { status, body } = await proxyErrorBody(
    t,
    fetchFailed("connect ECONNREFUSED 127.0.0.1:4001", "ECONNREFUSED"),
  );
  assert.equal(status, 502);
  assert.deepEqual(body, {
    statusCode: 502,
    code: "PROXY_ERROR",
    error: "服务暂时不可用（无法连接服务），请稍后重试",
  });
});

test("域名解析失败、连接超时同样算连不上服务", async (t) => {
  for (const [causeMessage, code] of [
    ["getaddrinfo ENOTFOUND api.internal", "ENOTFOUND"],
    ["Connect Timeout Error", "UND_ERR_CONNECT_TIMEOUT"],
  ] as const) {
    const { body } = await proxyErrorBody(t, fetchFailed(causeMessage, code));
    assert.equal(body.error, "服务暂时不可用（无法连接服务），请稍后重试", code);
  }
});

test("其余回源失败形态：统一文案，同样不把英文带回页面", async (t) => {
  const cases: ReadonlyArray<unknown> = [
    new Error("terminated"),
    "boom",
    undefined,
    fetchFailed("other side closed", "UND_ERR_SOCKET"),
  ];
  for (const thrown of cases) {
    const { body } = await proxyErrorBody(t, thrown);
    assert.equal(body.error, "服务暂时不可用，请稍后重试", String(thrown));
  }
});

test("原始报错与底层原因只进服务端日志，排查线索不丢", async (t) => {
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
    lines.some((l) => l.includes("127.0.0.1:4001")),
    `服务端日志应含底层原因，实际：${JSON.stringify(lines)}`,
  );
});
