import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { ApiError, api } from "../api.ts";

/** 让 fetch 按给定方式失败或回应，发一次聊天请求，返回抛给调用方的错误 */
async function chatFailure(t: TestContext, respondWith: () => Promise<Response>): Promise<unknown> {
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", respondWith);
  return api
    .post("/assistant/chat", { message: "你好" }, { retries: 0 })
    .then(
      () => {
        throw new Error("请求应当失败");
      },
      (error: unknown) => error,
    );
}

/** 提示里出现英文，只可能是浏览器或解析器的原始报错被拼了进来 */
const RAW_TEXT = /[A-Za-z]/;

// 背景（2026-11-30 报错直出用户检查清单 漏点 6）：本客户端曾把原始报错拼进提示
// （「网络请求失败: Failed to fetch」），聊天页原样 toast 给免登录访客。
test("断网：提示是中文，不拼浏览器的原始报错", async (t) => {
  const error = await chatFailure(t, async () => {
    throw new TypeError("Failed to fetch");
  });
  assert.ok(error instanceof ApiError, "应抛 ApiError");
  assert.equal((error as ApiError).code, "NETWORK_ERROR");
  assert.match((error as ApiError).message, /[一-鿿]/, "应是中文提示");
  assert.doesNotMatch((error as ApiError).message, RAW_TEXT, "浏览器原始报错不得带给访客");
});

test("网关回了 HTML 而不是接口响应：同样不把解析器的英文报错带给访客", async (t) => {
  const error = await chatFailure(t, async () =>
    new Response("<html>gateway error</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    }),
  );
  assert.ok(error instanceof ApiError, "应抛 ApiError");
  assert.match((error as ApiError).message, /[一-鿿]/, "应是中文提示");
  assert.doesNotMatch((error as ApiError).message, RAW_TEXT, "解析器原始报错不得带给访客");
});
