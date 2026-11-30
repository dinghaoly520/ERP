import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@water-erp/client";
import { pushFailureText } from "./push-error-text";

test("接口错误对象：提示只取后端给的中文说明，错误码不拼进提示", () => {
  const text = pushFailureText(new ApiError(400, "PAYLOAD_DRIFT", "数据在预览后发生了变化，请重新预览"));
  assert.equal(text, "数据在预览后发生了变化，请重新预览");
});

test("接口错误对象（后端没给业务码的通用错误）：提示里同样没有英文码", () => {
  const text = pushFailureText(new ApiError(400, "BAD_REQUEST", "请求参数有误，请检查后重试"));
  assert.equal(text, "请求参数有误，请检查后重试");
});

test("不是接口错误对象（浏览器原生报错等）：一律回调用方给的中文兜底，原文不显示", () => {
  assert.equal(pushFailureText(new TypeError("Failed to fetch")), "操作失败");
  assert.equal(pushFailureText(new TypeError("Load failed"), "推送失败"), "推送失败");
  assert.equal(pushFailureText("boom", "推送失败"), "推送失败");
});
