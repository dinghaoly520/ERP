import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { toast } from "sonner";
import { ApiError } from "../api";
import { supplierApi } from "../api/supplier";

/**
 * 读唱标记录列表（本地票 136b 追加修复）：开标大厅页读项目的同时并行读这一条。接口对三种情况回 403/400，
 * 都是正常答复而不是故障——不是本项目投标人（403）、开标还没开始（400）、项目编号不存在（403：先查名册，
 * 查不到人就拒）。页面对这几种情况的处置就是「不列表」，不该再叠一条全局提示（不存在的编号下，空态右上角
 * 恒闪「仅本项目投标人可查看开标记录」）。服务异常、断网照常提示——开标现场总表空着却不吭声更糟。
 * 所以这一条请求用 silentStatuses 声明「403、400 在这里是预期内的」；其余状态、不声明的调用，行为都不变。
 *
 * 行为锁：桩掉 fetch 回各种状态，数全局提示的条数；错误照常抛给调用方（状态码、业务码、中文说明原样）。
 * 页面那一句怎么传选项，由 components/__tests__/project-not-found.test.tsx 读源码守着。
 */

const realFetch = globalThis.fetch;
const realWindow = (globalThis as { window?: unknown }).window;
const realToastError = toast.error;
const realToastWarning = toast.warning;
const toasts: string[] = [];

/** 页面环境的地址栏：401 那一路要读当前路径、写跳转地址 */
let location: { pathname: string; href: string };

beforeEach(() => {
  location = { pathname: "/my-bids/p1/opening-hall", href: "" };
  (globalThis as unknown as { window: unknown }).window = { sessionStorage: { getItem: () => null }, location };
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

/** 接口层抛出的错误形态，取自后端 listOpeningRecords 的三个分支 */
const NOT_MEMBER = { statusCode: 403, code: "NOT_PROJECT_MEMBER", error: "仅本项目投标人可查看开标记录" };
const NOT_STARTED = { statusCode: 400, code: "OPENING_NOT_STARTED", error: "开标尚未开始，唱标记录暂不可见" };
const SERVER_ERROR = { statusCode: 500, code: "INTERNAL_SERVER_ERROR", error: "Internal Server Error" };

/** 大厅页给这一条请求声明的选项——与页面里的写法一致，改一处要同步另一处 */
const EXPECTED = { silentStatuses: [400, 403] };

/** 状态码、业务码与中文说明都要原样交给调用方 */
const rejectedWith = (status: number, code: string, message: string) => (e: unknown) =>
  e instanceof ApiError && e.status === status && e.code === code && e.message === message;

test("读唱标记录列表：不是本项目投标人（403，项目编号不存在时也是这一条）——声明了预期状态码就不弹全局提示，错误照常抛给调用方", async () => {
  stubFetch(403, NOT_MEMBER);
  await assert.rejects(
    supplierApi.getOpeningRecords("p1", EXPECTED),
    rejectedWith(403, "NOT_PROJECT_MEMBER", "仅本项目投标人可查看开标记录"),
  );
  assert.deepEqual(toasts, [], "403 是这里的正常答复，不弹");
});

test("读唱标记录列表：开标还没开始（400）——声明了预期状态码就不弹全局提示，错误照常抛给调用方", async () => {
  stubFetch(400, NOT_STARTED);
  await assert.rejects(
    supplierApi.getOpeningRecords("p1", EXPECTED),
    rejectedWith(400, "OPENING_NOT_STARTED", "开标尚未开始，唱标记录暂不可见"),
  );
  assert.deepEqual(toasts, [], "400 是这里的正常答复，不弹");
});

test("读唱标记录列表：服务异常（500）——声明了预期状态码也照常提示「服务器错误」", async () => {
  // 开标现场总表空着却不吭声，会让人以为没有人被唱标——真故障照常提示
  stubFetch(500, SERVER_ERROR);
  await assert.rejects(supplierApi.getOpeningRecords("p1", EXPECTED), rejectedWith(500, "INTERNAL_SERVER_ERROR", "Internal Server Error"));
  assert.deepEqual(toasts, ["error:服务器错误，请稍后重试"], "500 不在声明的范围里，照旧提示");
});

test("读唱标记录列表：断网——声明了预期状态码也照常提示「网络异常」", async () => {
  globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  await assert.rejects(
    supplierApi.getOpeningRecords("p1", EXPECTED),
    (e: unknown) => e instanceof ApiError && e.status === 0 && e.message === "网络异常或请求超时，请检查网络",
  );
  assert.deepEqual(toasts, ["error:网络异常或请求超时，请检查网络"], "断网照旧提示");
});

test("读唱标记录列表：响应不是合法 JSON（不成接口错误）——声明了预期状态码也照常提示", async () => {
  globalThis.fetch = (async () =>
    new Response("{not json", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
  await assert.rejects(supplierApi.getOpeningRecords("p1", EXPECTED), (e: unknown) => e instanceof SyntaxError);
  assert.deepEqual(toasts, ["error:网络异常或请求超时，请检查网络"], "这一类失败不归声明的状态码管，照旧提示");
});

test("读唱标记录列表：不声明预期状态码的调用照旧由接口层弹提示（403、400 各一条）", async () => {
  stubFetch(403, NOT_MEMBER);
  await assert.rejects(supplierApi.getOpeningRecords("p1"), rejectedWith(403, "NOT_PROJECT_MEMBER", "仅本项目投标人可查看开标记录"));
  assert.deepEqual(toasts, ["error:仅本项目投标人可查看开标记录"], "不声明就照旧提示接口给的说明");

  toasts.length = 0;
  stubFetch(400, NOT_STARTED);
  await assert.rejects(supplierApi.getOpeningRecords("p1"), rejectedWith(400, "OPENING_NOT_STARTED", "开标尚未开始，唱标记录暂不可见"));
  assert.deepEqual(toasts, ["error:开标尚未开始，唱标记录暂不可见"], "不声明就照旧提示接口给的说明");
});

test("读唱标记录列表：只对声明的状态码生效——只声明 403 时，400 照旧提示", async () => {
  stubFetch(400, NOT_STARTED);
  await assert.rejects(
    supplierApi.getOpeningRecords("p1", { silentStatuses: [403] }),
    rejectedWith(400, "OPENING_NOT_STARTED", "开标尚未开始，唱标记录暂不可见"),
  );
  assert.deepEqual(toasts, ["error:开标尚未开始，唱标记录暂不可见"], "没声明的状态码照旧提示");
});

test("读唱标记录列表：401 不归这个选项管——声明了 401 也照旧走「登录已过期」那一路", async () => {
  stubFetch(401, { statusCode: 401, code: "UNAUTHORIZED", error: "登录已过期" });
  await assert.rejects(supplierApi.getOpeningRecords("p1", { silentStatuses: [401] }));
  assert.deepEqual(toasts, ["warning:登录已过期，请重新登录"], "401 另有处理，不受这个选项影响");
  assert.equal(location.href, "/login", "401 照旧跳登录页");
});

test("读唱标记录列表：声明了预期状态码的请求，成功时照常拿到数据", async () => {
  stubFetch(200, { fieldConfig: { fields: [{ key: "amount", label: "投标报价" }] }, records: [{ id: "r1", supplierName: "甲公司" }] });
  const res = await supplierApi.getOpeningRecords("p1", EXPECTED);
  assert.equal(res.records.length, 1, "列表原样返回");
  assert.equal(res.fieldConfig?.fields[0].key, "amount", "字段配置原样返回");
  assert.deepEqual(toasts, [], "成功不弹任何提示");
});
