import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

import {
  normalizePasswordResetRequest,
  validatePasswordResetRequest,
} from "./password-reset";

const base = {
  username: "caigou",
  verificationCode: "123456",
  newPassword: "Water2026",
  confirmPassword: "Water2026",
};

test("forgot-password reset requires an account, the code and a matching strong password", () => {
  assert.equal(validatePasswordResetRequest(base), null);
  assert.equal(validatePasswordResetRequest({ ...base, username: "  " }), "请输入需要重置的账号。");
  assert.equal(validatePasswordResetRequest({ ...base, verificationCode: "" }), "请输入短信验证码。");
  assert.equal(validatePasswordResetRequest({ ...base, verificationCode: "abc123" }), "验证码应为6位数字。");
  assert.equal(validatePasswordResetRequest({ ...base, newPassword: "" }), "请输入新密码。");
  assert.match(validatePasswordResetRequest({ ...base, newPassword: "12345678" }) ?? "", /至少 3 种/);
  // 2026-12-04 口令策略升级：旧口径可过的字母+数字两类口令不再放行
  assert.match(validatePasswordResetRequest({ ...base, newPassword: "passw0rd123" }) ?? "", /至少 3 种/);
  assert.match(validatePasswordResetRequest({ ...base, confirmPassword: "Water2027" }) ?? "", /不一致/);
});

// 2026-12 审计第 6 处：验证码由服务端发到账号预留的手机，申请人不再自填联系方式，
// 姓名也不填（服务端按账号取）——表单里留着这两项，等于让人以为码会发到自己填的号码上
test("forgot-password reset no longer asks for the applicant name or contact", () => {
  const withoutApplicant = { ...base, applicantName: "", applicantContact: "" };
  assert.equal(validatePasswordResetRequest(withoutApplicant), null);
  assert.deepEqual(normalizePasswordResetRequest(withoutApplicant), {
    username: "caigou",
    verificationCode: "123456",
    newPassword: "Water2026",
  });
});

test("forgot-password reset trims the account and the code without changing password text", () => {
  assert.deepEqual(normalizePasswordResetRequest({
    username: "  caigou ",
    verificationCode: " 123456 ",
    newPassword: " Water2026 ",
    confirmPassword: " Water2026 ",
  }), {
    username: "caigou",
    verificationCode: "123456",
    newPassword: " Water2026 ",
  });
});

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flat = (source: string) => stripComments(source).replace(/\s+/g, " ");

/** 从 `from` 这一行起到下一个顶层导出为止的一段源码（去注释、压空白） */
function exportSegment(source: string, from: string): string {
  const clean = stripComments(source);
  const start = clean.indexOf(from);
  assert.ok(start >= 0, `源码里找不到：${from}`);
  const next = clean.indexOf("\nexport ", start + from.length);
  return flat(clean.slice(start, next < 0 ? undefined : next));
}

test("工作台接口层：发码只传登录账号，重置申请不再上送申请人姓名与联系方式", () => {
  const authApi = read("../lib/api/auth.ts");

  const sendCode = exportSegment(authApi, "export async function sendPasswordResetCode(");
  assert.ok(sendCode.includes("/auth/password-reset-code"), "发码走重置专用接口");
  assert.ok(sendCode.includes("JSON.stringify({ username })"), "请求体只有登录账号——调用方填不了手机号");

  const submit = exportSegment(authApi, "export async function requestPasswordReset(");
  assert.ok(submit.includes("/auth/password-reset-requests"));
  assert.ok(!submit.includes("applicantContact") && !submit.includes("applicantName"), "入参里不再有申请人两项");

  // 注册验证码接口不再收重置场景（接口侧只认两个注册场景），类型跟着收窄
  assert.ok(
    !flat(authApi).includes('"management_password_reset"'),
    "注册发码的场景里不再有重置——否则任何人都能借注册接口让平台向任意手机号发重置短信",
  );
});

test("忘记密码弹窗：验证码按账号发给预留手机，不再收申请人姓名与联系方式", () => {
  const dialog = flat(read("../components/login/forgot-password-dialog.tsx"));

  assert.ok(dialog.includes("sendPasswordResetCode(account)"), "「获取验证码」按已填的账号调重置发码接口");
  assert.equal(dialog.split("sendPasswordResetCode(").length - 1, 1, "弹窗里只有这一处发码调用");
  assert.ok(!dialog.includes("sendRegistrationCode"), "不再借注册发码接口");
  assert.ok(!dialog.includes("checkRegistrationCode"), "不再做注册验证码预检");
  assert.ok(!dialog.includes("applicantContact") && !dialog.includes("applicantName"), "两个申请人输入框已删");
  assert.ok(dialog.includes('if (!account) { setErrorMessage("请先填写需要重置的账号"); return; }'), "账号没填就点发码要先提示");

  // 发码成功是中性提示，不再走红色报错行
  assert.ok(!dialog.includes("验证码已发送，请查收"), "「已发送」不再经报错行显示");
  assert.ok(dialog.includes("setCodeNotice("), "发码后的提示有独立的状态");
  assert.ok(dialog.includes("CODE_SENT_NOTICE"), "提示语说明验证码发往账号预留手机、与账号是否存在无关");
});

// 2026-12-21 用户裁定恢复：存档密码归供应商与内部账号，专家账号不存（接口侧判）。
// 「改密」按钮只在工作人员列表里有——窗口里按角色判「是不是供应商」，等于这个区块对谁都不显示
test("账号管理改密弹窗：进窗口即查存档密码并显示「原密码」", () => {
  const panel = stripComments(read("../components/admin/account-management-panel.tsx"));
  const start = panel.indexOf("function ResetPasswordModal(");
  const end = panel.indexOf("function ConfirmActionModal(");
  assert.ok(start > 0 && end > start, "在源码里定位到改密弹窗");
  const modal = flat(panel.slice(start, end));

  assert.ok(!modal.includes("canReveal"), "不按角色决定查不查——「改密」只在工作人员列表里有，按角色判等于永远不显示");
  assert.match(
    modal,
    /useEffect\(\(\) => \{ let alive = true; revealAccountPassword\(account\.id\)/,
    "进窗口就查存档密码",
  );
  assert.equal(modal.split("revealAccountPassword(").length - 1, 1, "弹窗里只有这一处调用");
  const body = modal.indexOf('<div className="space-y-4">');
  const labelAt = modal.indexOf("原密码（系统存档的当前密码）");
  assert.ok(body >= 0 && labelAt > body, "定位到弹窗正文容器与「原密码」标签");
  // 从正文容器的开标签到标签之间，只应是区块自己的两个开标签——多出任何条件都说明区块被包起来了
  assert.equal(
    modal.slice(body, labelAt),
    '<div className="space-y-4"> <div> <span className="mb-1.5 block text-xs font-medium text-[color:var(--muted-foreground)]"> ',
    "「原密码」区块不在任何条件里",
  );
  assert.ok(modal.includes("查不到；重置一次后就可以查看。"), "没有副本时提示重置一次后就可以查看");

  // 供应商账号列表只带「有没有副本」：接口不下发密文
  const supplierAccount = exportSegment(read("../lib/api/accounts.ts"), "export type SupplierAccount = {");
  assert.ok(supplierAccount.includes("hasVault: boolean"), "列表项用 hasVault 表示有没有存档密码");
  assert.ok(!supplierAccount.includes("passwordVault:"), "列表项里没有密文字段");
});
