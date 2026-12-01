import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { toast } from "sonner";
import { ApiError } from "../api";
import { bidApi } from "../api/bid";

/**
 * 读采购文件元信息（本地票 136d）：项目详情页进页面时读一次，下载截止、没有文件都会得到 400。
 * 页面把原因显示在采购文件卡片里，不该再叠一条全局提示——这个请求方法要能透传静默选项；
 * 不传的调用方照旧由接口层弹提示。
 *
 * 行为锁：桩掉 fetch 回 400，数全局提示的条数。
 */

const realFetch = globalThis.fetch;
const realToastError = toast.error;
const realToastWarning = toast.warning;
const toasts: string[] = [];

beforeEach(() => {
  (globalThis as unknown as { window: unknown }).window = { sessionStorage: { getItem: () => null } };
  toasts.length = 0;
  toast.error = ((...args: unknown[]) => { toasts.push(`error:${String(args[0])}`); }) as typeof toast.error;
  toast.warning = ((...args: unknown[]) => { toasts.push(`warning:${String(args[0])}`); }) as typeof toast.warning;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  toast.error = realToastError;
  toast.warning = realToastWarning;
});

function stubFetch(status: number, body: unknown) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
}

const DEADLINE_PASSED = { statusCode: 400, code: "BAD_REQUEST", error: "采购文件下载时间已截止" };

/** 接口层抛出的错误：状态码与中文说明都要原样交给调用方（页面靠它显示原因） */
const isDeadlinePassed = (e: unknown) =>
  e instanceof ApiError && e.status === 400 && e.message === "采购文件下载时间已截止";

test("读采购文件元信息：传 silent 时 400 不弹全局提示，错误照常抛给调用方", async () => {
  stubFetch(400, DEADLINE_PASSED);
  await assert.rejects(bidApi.getProjectBidDocument("p1", { silent: true }), isDeadlinePassed);
  assert.deepEqual(toasts, [], "传了静默选项就不弹");
});

test("读采购文件元信息：不传 silent 的调用照旧由接口层弹提示", async () => {
  stubFetch(400, DEADLINE_PASSED);
  await assert.rejects(bidApi.getProjectBidDocument("p1"), isDeadlinePassed);
  assert.deepEqual(toasts, ["error:采购文件下载时间已截止"], "不传静默选项照旧提示");
});
