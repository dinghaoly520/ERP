import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { normalizePasswordResetRequest, validatePasswordResetRequest } from "../password-reset";
import { stripComments } from "./helpers/strip-comments";

// 2026-12-04 口令策略升级：≥8 位且大写/小写/数字/特殊字符 ≥3 类（shared 单源）
const POLICY = "新密码须至少 8 位，且包含大写字母、小写字母、数字、特殊字符中的至少 3 种";

const valid = {
  username: " supplier ",
  verificationCode: "123456",
  newPassword: "Pass1234",
  confirmPassword: "Pass1234",
};

test("password reset request requires the account, the code and a matching strong password", () => {
  assert.equal(validatePasswordResetRequest(valid), null);
  assert.equal(validatePasswordResetRequest({ ...valid, username: " " }), "请输入需要重置的账号");
  assert.equal(validatePasswordResetRequest({ ...valid, verificationCode: "" }), "请输入短信验证码");
  assert.equal(validatePasswordResetRequest({ ...valid, verificationCode: "abc" }), "验证码应为6位数字");
  assert.equal(
    validatePasswordResetRequest({ ...valid, newPassword: "short", confirmPassword: "short" }),
    POLICY,
  );
  assert.equal(
    // 旧口径可过的字母+数字两类 → 新策略拒
    validatePasswordResetRequest({ ...valid, newPassword: "passw0rd123", confirmPassword: "passw0rd123" }),
    POLICY,
  );
  assert.equal(validatePasswordResetRequest({ ...valid, confirmPassword: "pass1234" }), "两次输入的密码不一致");
});

// 2026-12 审计第 6 处：验证码由服务端发到账号预留的手机（供应商取主联系人手机），申请人不再自填联系方式，
// 姓名也不填（服务端按账号取企业全称）——表单里留着这两项，等于让人以为码会发到自己填的号码上
test("password reset request no longer asks for the applicant name or contact", () => {
  const withLegacyFields = { ...valid, applicantName: "", applicantContact: "" };
  assert.equal(validatePasswordResetRequest(withLegacyFields), null);
  assert.deepEqual(normalizePasswordResetRequest(withLegacyFields), {
    username: "supplier",
    verificationCode: "123456",
    newPassword: "Pass1234",
  });
});

test("password reset payload trims what it carries and carries nothing else", () => {
  assert.deepEqual(
    normalizePasswordResetRequest({
      username: " 供应商甲 ",
      verificationCode: " 123456 ",
      newPassword: " Pass1234 ",
      confirmPassword: "Pass1234",
    }),
    { username: "供应商甲", verificationCode: "123456", newPassword: "Pass1234" },
  );
});

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flat = (source: string) => stripComments(source).replace(/\s+/g, " ");

test("供应商门户接口层：发码只传登录账号，重置申请不再上送申请人姓名与联系方式", () => {
  const authApi = stripComments(read("../api/auth.ts"));

  const sendCodeAt = authApi.indexOf("sendPasswordResetCode(username: string)");
  assert.ok(sendCodeAt >= 0, "接口层有按账号发码的方法");
  const sendCode = flat(authApi.slice(sendCodeAt, authApi.indexOf("\n  },", sendCodeAt)));
  assert.ok(sendCode.includes('"/auth/password-reset-code"'), "发码走重置专用接口");
  assert.ok(sendCode.includes("{ username }"), "请求体只有登录账号——调用方填不了手机号");

  const submitAt = authApi.indexOf("requestPasswordReset(data: PasswordResetRequestParams)");
  assert.ok(submitAt >= 0);
  assert.ok(flat(authApi.slice(submitAt, authApi.indexOf("\n  },", submitAt))).includes('"/auth/password-reset-requests"'));

  const paramsAt = authApi.indexOf("export interface PasswordResetRequestParams {");
  assert.ok(paramsAt >= 0);
  const params = flat(authApi.slice(paramsAt, authApi.indexOf("}", paramsAt)));
  assert.ok(!params.includes("applicantContact") && !params.includes("applicantName"), "入参里不再有申请人两项");

  // 注册发码接口不再收重置场景（接口侧只认注册场景），调用面跟着收窄
  assert.ok(
    !flat(authApi).includes('"supplier_password_reset"'),
    "注册发码不再带重置场景——否则任何人都能借注册接口让平台向任意手机号发重置短信",
  );
});

test("忘记密码弹窗：验证码按账号发给预留手机，不再收申请人姓名与联系方式", () => {
  const dialog = flat(read("../../components/auth/password-reset-request-dialog.tsx"));

  assert.ok(dialog.includes("authApi.sendPasswordResetCode(account)"), "「获取验证码」按已填的登录账号调重置发码接口");
  assert.equal(dialog.split("sendPasswordResetCode(").length - 1, 1, "弹窗里只有这一处发码调用");
  assert.ok(!dialog.includes("sendRegistrationCode"), "不再借注册发码接口");
  assert.ok(!dialog.includes("checkRegistrationCode"), "不再做注册验证码预检");
  assert.ok(!dialog.includes("applicantContact") && !dialog.includes("applicantName"), "两个申请人输入框已删");
  assert.ok(dialog.includes('if (!account) { setError("请先填写登录账号"); return; }'), "账号没填就点发码要先提示");

  // 发码成功是中性提示，不再走红色报错行
  assert.ok(!dialog.includes("验证码已发送到该手机号"), "「已发送」不再经报错行显示");
  assert.ok(dialog.includes("setCodeNotice("), "发码后的提示有独立的状态");
  assert.ok(dialog.includes("CODE_SENT_NOTICE"), "提示语说明验证码发往账号预留手机、与账号是否存在无关");
});
