import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 账号管理的口令要求与注册同一口径（2026-12-08 用户裁定「优化和统一」）：
 * ≥8 位且大写/小写/数字/特殊字符 ≥3 类，「中」及以上才能用——管理端代建账号、
 * 代重置密码与自助注册同一条规则（判定在 @water-erp/shared 单源 isPasswordAcceptable），
 * 强度条也是注册弹窗同一张脸（PasswordStrengthMeter 抽成共用件）。
 * 弹窗带路由和接口，跑不了行为测试，照惯例读源码、按代码行断言。
 */

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");

const panel = flatOf(read("../components/admin/account-management-panel.tsx"));
const register = flatOf(read("../components/login/register-dialog.tsx"));
const meter = flatOf(read("../components/password-strength-meter.tsx"));

test("账号管理：建号与改密两个弹窗都按注册同款策略拦（不再有 6 位下限）", () => {
  assert.ok(
    panel.includes('if (!isPasswordAcceptable(password)) return setError(PASSWORD_POLICY_MESSAGE);'),
    "两个提交闸都写成这一句",
  );
  assert.equal(
    panel.match(/if \(!isPasswordAcceptable\(password\)\) return setError\(PASSWORD_POLICY_MESSAGE\);/g)?.length ?? 0,
    2,
    "建号与改密各一处，一处都不能少",
  );
  assert.ok(!panel.includes("密码不少于 6 位"), "不再提示「密码不少于 6 位」");
  assert.ok(!panel.includes('placeholder="至少 6 位"'), "占位符不再写「至少 6 位」");
  assert.equal(
    panel.match(/placeholder="至少 8 位，含大写、小写、数字、特殊字符中的 3 种"/g)?.length ?? 0,
    1,
    "建号的初始密码框仍用与注册弹窗同款的占位符；改密框的那句 2026-12-23 挪进了问号气泡（见 password-reset.test.ts）",
  );
});

test("账号管理：两个口令输入框下面都挂同一张强度条，输入了才显示", () => {
  assert.equal(
    panel.match(/\{password \? <PasswordStrengthMeter password=\{password\} \/> : null\}/g)?.length ?? 0,
    2,
    "建号的初始密码框、改密的新密码框各一条",
  );
  assert.ok(
    panel.includes('import { PasswordStrengthMeter } from "@/components/password-strength-meter";'),
    "强度条从共用件引入",
  );
});

test("注册弹窗改用共用的强度条，判定仍走 shared 单源", () => {
  assert.ok(
    register.includes('import { PasswordStrengthMeter } from "@/components/password-strength-meter";'),
    "注册弹窗从共用件引入（本地不再留一份）",
  );
  assert.ok(!register.includes("function PasswordStrengthMeter"), "本地副本已删");
  assert.ok(register.includes("if (!isPasswordAcceptable(form.password))"), "提交闸没丢");
  assert.ok(
    meter.includes('from "@water-erp/shared"') && meter.includes("passwordLevel"),
    "共用强度条的档位判定来自 @water-erp/shared",
  );
});
