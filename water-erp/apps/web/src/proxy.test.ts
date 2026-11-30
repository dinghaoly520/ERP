import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { proxy } from "./proxy.ts";

interface ProxyErrorBody {
  statusCode: number;
  code: string;
  error: string;
}

const ORIGIN = "http://localhost:3005";

/** Node fetch 在连接层失败的固定形态：TypeError('fetch failed')，底层原因挂在 cause */
function fetchFailed(causeMessage: string, code: string): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(causeMessage), { code }) });
}

/** 让事件循环把已排队的微任务跑完（不动计时器） */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** 后端一直连不上：代理会按 400/1000/3000/8000 毫秒重试四次，这里用假计时器把等待跳过 */
async function connectRefused(t: TestContext): Promise<{ status: number; body: ProxyErrorBody; logged: string[] }> {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "warn", () => {});
  const errors = t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async () => {
    throw fetchFailed("connect ECONNREFUSED 127.0.0.1:4001", "ECONNREFUSED");
  });
  const pending = proxy(new NextRequest(`${ORIGIN}/api/project-management/x/analyze`));
  for (const delay of [400, 1000, 3000, 8000]) {
    await flush();
    t.mock.timers.tick(delay);
  }
  const res = await pending;
  return {
    status: res.status,
    body: (await res.json()) as ProxyErrorBody,
    logged: errors.mock.calls.map((c) => c.arguments.map(String).join(" ")),
  };
}

// 背景（2026-11-30 报错直出用户检查清单 漏点 2）：回源失败时曾把传输层原始报错拼进 error，
// 页面 toast 显示「后端请求失败：fetch failed」。2026-10-30 裁定要求按真实原因分型，
// 且不得把超时误报成「后端服务未启动」——分型靠中文说明，原始报错只进服务端日志。
test("回源一直连不上（重试耗尽）：文案是中文、说明连不上、不带原始报错与内部地址", async (t) => {
  const { status, body } = await connectRefused(t);
  assert.equal(status, 502);
  assert.equal(body.statusCode, 502);
  assert.equal(body.code, "PROXY_ERROR");
  assert.match(body.error, /[一-鿿]/, "应是中文说明");
  assert.doesNotMatch(body.error, /[A-Za-z0-9]/, "原始报错与内部地址不得回给页面");
  assert.match(body.error, /未启动或不可达/, "请求没有抵达后端，应如实说明连不上");
  assert.doesNotMatch(body.error, /超时|中断/, "连不上不是超时，也不是传输中断——不得串成别的原因");
});

test("响应读到一半中断：中性文案，不误报成后端没起或超时，不带英文", async (t) => {
  const connectError = (await connectRefused(t)).body.error;
  t.mock.method(console, "error", () => {});
  // 请求已抵达后端、响应体读到一半断开（真实 Response 对象，流在读取时报错）
  t.mock.method(globalThis, "fetch", async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new TypeError("terminated"));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  const res = await proxy(
    new NextRequest(`${ORIGIN}/api/project-management/x/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  const body = (await res.json()) as ProxyErrorBody;
  assert.equal(res.status, 502);
  assert.equal(body.code, "PROXY_ERROR");
  assert.match(body.error, /[一-鿿]/, "应是中文说明");
  assert.doesNotMatch(body.error, /[A-Za-z0-9]/, "原始报错不得回给页面");
  // 后端在跑——不得报成没起；也不是计时器到点——不得报成超时（2026-10-30 裁定：原因不串）
  assert.doesNotMatch(body.error, /未启动|不可达|超时/);
  assert.notEqual(body.error, connectError, "应与「连不上」区分开");
});

test("底层失败原因进服务端日志，排查线索不丢", async (t) => {
  // 此前日志只记 err.message（恒为 fetch failed），底层原因（被拒/解析不出/超时）只存在于回给页面的文案里；
  // 文案不再带原文之后，原因必须出现在服务端日志里
  const { logged } = await connectRefused(t);
  assert.ok(
    logged.some((line) => line.includes("fetch failed") && line.includes("ECONNREFUSED")),
    `服务端日志应含原始报错与底层原因，实际：${JSON.stringify(logged)}`,
  );
});
