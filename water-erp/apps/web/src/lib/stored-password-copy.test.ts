import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@water-erp/client";

import {
  NO_STORED_PASSWORD_HINT,
  SESSION_CHANGED_403,
  STORED_PASSWORD_READ_FAILED,
  storedPasswordFailureText,
} from "./stored-password-copy";

// 2026-12-23 用户裁定：查看存档密码失败时按原因分开说，不再一律提示「重置一次后即可查看」。
// 改密窗口的「原密码」框与供应商列表的「查看密码」共用这一个判法。

test("这类账号本来就不存档密码：照接口的话说，不往会话或网络上扯", () => {
  assert.equal(
    storedPasswordFailureText(new ApiError(403, "PASSWORD_VAULT_NOT_STORED", "这类账号不存档密码，无法查看")),
    "这类账号不存档密码，无法查看",
  );
  assert.equal(
    storedPasswordFailureText(new ApiError(403, "PASSWORD_VAULT_NOT_STORED", "  ")),
    "这类账号不存档密码，无法查看",
    "接口没给话时也有这一句",
  );
});

test("其余 403：与账号管理面板同口径，说会话身份变了", () => {
  assert.equal(storedPasswordFailureText(new ApiError(403, "FORBIDDEN", "无权访问")), SESSION_CHANGED_403);
});

test("接口给了中文说明的失败：原样说", () => {
  assert.equal(storedPasswordFailureText(new ApiError(400, "NOT_FOUND", "账号不存在")), "账号不存在");
  assert.equal(
    storedPasswordFailureText(new ApiError(500, "INTERNAL_SERVER_ERROR", "数据操作失败，请稍后重试。")),
    "数据操作失败，请稍后重试。",
  );
});

test("断网：请求层已经翻成中文的那一句，原样说", () => {
  assert.equal(
    storedPasswordFailureText(new ApiError(0, "NETWORK_ERROR", "网络异常或请求超时，请检查网络")),
    "网络异常或请求超时，请检查网络",
  );
});

test("英文技术串、什么都没给：用兜底那一句", () => {
  assert.equal(
    storedPasswordFailureText(new TypeError("Cannot read properties of undefined")),
    STORED_PASSWORD_READ_FAILED,
  );
  assert.equal(storedPasswordFailureText(undefined), STORED_PASSWORD_READ_FAILED);
});

test("两句话的字面", () => {
  assert.equal(NO_STORED_PASSWORD_HINT, "重置一次后即可查看");
  assert.equal(STORED_PASSWORD_READ_FAILED, "存档的密码读取失败，请稍后重试。");
});
