import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { toast } from "sonner";
import { ApiError } from "../api";
import { bidApi } from "../api/bid";

/**
 * 读采购文件元信息（本地票 136d）：项目详情页进页面时读一次。下载截止、临时供应商过期等情形会得到
 * 400（没有关联公告或文件时回空值，不报错）。页面把原因显示在采购文件卡片里，不该再叠一条全局提示
 * ——这个请求方法要能透传静默选项；不传的调用方照旧由接口层弹提示。
 *
 * 行为锁：桩掉 fetch 回 400、断网、回一段不是 JSON 的内容，数全局提示的条数。
 */

const realFetch = globalThis.fetch;
const realWindow = (globalThis as { window?: unknown }).window;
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
  (globalThis as { window?: unknown }).window = realWindow;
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

/** 接口层抛出的错误形态，取自后端读采购文件元信息的下载截止分支 */
const DEADLINE_PASSED = { statusCode: 400, code: "DOWNLOAD_DEADLINE_PASSED", error: "采购文件下载时间已截止" };

/** 状态码、业务码与中文说明都要原样交给调用方（页面靠它显示原因） */
const isDeadlinePassed = (e: unknown) =>
  e instanceof ApiError && e.status === 400 && e.code === "DOWNLOAD_DEADLINE_PASSED" && e.message === "采购文件下载时间已截止";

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

test("读采购文件元信息：断网时传 silent 也不弹「网络异常」，错误照常抛给调用方", async () => {
  globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  // 共享客户端把连不上包成状态码 0 的接口错误，中文说明照常给调用方
  await assert.rejects(
    bidApi.getProjectBidDocument("p1", { silent: true }),
    (e: unknown) => e instanceof ApiError && e.status === 0 && e.message === "网络异常或请求超时，请检查网络",
  );
  assert.deepEqual(toasts, [], "静默时不弹网络异常提示");
});

test("读采购文件元信息：响应内容不是合法 JSON（不成接口错误）时，静默同样不弹提示，错误照常抛给调用方", async () => {
  // 断网已被共享客户端包成接口错误，走的是上面那条分支；这里造一个没被包装的错误
  globalThis.fetch = (async () =>
    new Response("{not json", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
  await assert.rejects(
    bidApi.getProjectBidDocument("p1", { silent: true }),
    (e: unknown) => e instanceof SyntaxError,
  );
  assert.deepEqual(toasts, [], "静默时不弹");
});
