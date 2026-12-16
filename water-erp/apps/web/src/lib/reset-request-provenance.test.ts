import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

import {
  LEGACY_RESET_APPROVE_NOTE,
  LEGACY_RESET_BADGE,
  isLegacyResetRequest,
  resetApproveDescription,
} from "./reset-request-provenance";

// 2026-12 审计第 6 处：验证码改成按账号发到预留手机之后，升级前提交、仍待审的重置申请照常可审（规范 §3.6-1），
// 但那时验证码发在申请人自己填的号码上、与账号无关。接口用 reservedPhoneVerified 标出来，两个审批面据此提示
test("a reset request counts as legacy only when the API says its contact is not the account's reserved phone", () => {
  assert.equal(isLegacyResetRequest({ reservedPhoneVerified: false }), true);
  assert.equal(isLegacyResetRequest({ reservedPhoneVerified: true }), false);
  // 旧接口不回这一项：不当作升级前的
  assert.equal(isLegacyResetRequest({}), false);
  assert.equal(isLegacyResetRequest({ reservedPhoneVerified: undefined }), false);
  assert.equal(isLegacyResetRequest(null), false);
  assert.match(LEGACY_RESET_BADGE, /未经预留手机验证/);
  assert.match(LEGACY_RESET_APPROVE_NOTE, /核实申请人身份/);
});

test("the approve confirmation puts the identity-check reminder in front of the base text for legacy requests only", () => {
  const base = "系统将按申请人提交的新密码重置该账号。";
  assert.equal(resetApproveDescription(base, { reservedPhoneVerified: false }), `${LEGACY_RESET_APPROVE_NOTE}${base}`);
  assert.equal(resetApproveDescription(base, { reservedPhoneVerified: true }), base);
  assert.equal(resetApproveDescription(base, undefined), base);
});

const flat = (source: string) => stripComments(source).replace(/\s+/g, " ");
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

/** 从 `from` 这一行起到下一个顶层导出为止的一段源码（去注释、压空白） */
function exportSegment(source: string, from: string): string {
  const clean = stripComments(source);
  const start = clean.indexOf(from);
  assert.ok(start >= 0, `源码里找不到：${from}`);
  const next = clean.indexOf("\nexport ", start + from.length);
  return flat(clean.slice(start, next < 0 ? undefined : next));
}

test("接口类型：两个入口的待审重置申请都带 reservedPhoneVerified（可选——旧接口不回）", () => {
  for (const [file, typeName] of [
    ["../lib/api/auth.ts", "export type PendingPasswordResetRequest = {"],
    ["../lib/api/supplier.ts", "export interface SupplierPasswordResetRequest {"],
  ] as const) {
    assert.ok(exportSegment(read(file), typeName).includes("reservedPhoneVerified?: boolean;"), `${file} 的 ${typeName}`);
  }
});

test("安全审批的重置列表：升级前提交的带标记，批准确认框先提醒核实身份", () => {
  const panel = flat(read("../components/admin/password-requests-panel.tsx"));

  assert.ok(panel.includes("isLegacyResetRequest(request) && ("), "标记包在「升级前提交」的条件里");
  assert.ok(panel.includes("{LEGACY_RESET_BADGE}"), "标记文字只有一处来源");
  assert.ok(panel.includes("{LEGACY_RESET_BADGE_TITLE}"), "标记带悬浮说明");
  assert.ok(
    panel.includes(
      "? resetApproveDescription(config.description, resetRequests.find((r) => r.id === confirmState.id))",
    ),
    "批准确认框的说明按这一条申请是不是升级前提交的来定",
  );
});

test("供应商密码重置审批：升级前提交的带标记，点了先确认再批", () => {
  const panel = stripComments(read("../components/supplier/password-reset-panel.tsx"));
  const body = flat(panel.slice(panel.indexOf("export function SupplierPasswordResetPanel(")));

  assert.ok(body.includes("isLegacyResetRequest(row) && ("), "标记包在「升级前提交」的条件里");
  assert.ok(body.includes("{LEGACY_RESET_BADGE}"), "标记文字只有一处来源");
  // 这一列是点了就批：升级前提交的先过确认框
  assert.ok(
    body.includes("if (isLegacyResetRequest(row) && !(await confirm({"),
    "升级前提交的点「通过」先弹确认",
  );
  assert.ok(body.includes("LEGACY_RESET_APPROVE_NOTE"), "确认框里是核实身份那句");
  assert.ok(body.includes("{dialog}"), "确认框挂在页面上");
});
