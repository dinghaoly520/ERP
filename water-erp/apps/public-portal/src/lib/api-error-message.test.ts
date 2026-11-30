import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { api } from "./api.ts";

/** 让 fetch 按给定方式回应，提交一次访客登记，返回抛给调用方的错误 */
async function submitFailure(t: TestContext, respondWith: () => Promise<Response>): Promise<unknown> {
  t.mock.method(globalThis, "fetch", respondWith);
  return api.post("/visitor/registrations", { name: "访客", phone: "13800000000" }).then(
    () => {
      throw new Error("请求应当失败");
    },
    (error: unknown) => error,
  );
}

// 背景（2026-11-30 报错直出用户检查清单 漏点 7）：本客户端在响应体不是后端规范错误体时，
// 兜底写的是 `API ${status}`——访客登记页把它显示成「提交失败：API 500」。
test("上游回的不是接口响应（纯文本 500）：提示是中文，不是英文状态码", async (t) => {
  const error = await submitFailure(t, async () => new Response("Internal Server Error", { status: 500 }));
  assert.ok(error instanceof Error, "应抛 Error");
  assert.match((error as Error).message, /[一-鿿]/, "应是中文提示");
  assert.doesNotMatch((error as Error).message, /[A-Za-z]/, "不得出现英文与裸状态码");
});

test("后端的中文业务提示照常带回", async (t) => {
  const error = await submitFailure(
    t,
    async () =>
      new Response(JSON.stringify({ statusCode: 400, code: "VISITOR_CLOSED", error: "访客登记暂未开放" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
  );
  assert.equal((error as Error).message, "访客登记暂未开放");
});
