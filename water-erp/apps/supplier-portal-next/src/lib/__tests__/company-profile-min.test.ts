/**
 * 企业简介 ≥50 字（2026-12-14 全链同尺）：向导第 2 步校验 + placeholder 提示 +
 * 资料变更提交前置校验 + 常量。弹窗与页面带路由跑不了行为测试，照本目录读源码范式断言。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");
const constants = flatOf(read("../../constants/supplier.ts"));
const wizard = flatOf(read("../../components/registration/registration-wizard.tsx"));
const profile = flatOf(read("../../app/(main)/profile/page.tsx"));

test("常量：COMPANY_PROFILE_MIN = 50，紧邻上限常量", () => {
  assert.ok(constants.includes("export const COMPANY_PROFILE_MIN = 50"));
});

test("向导：非空校验后加 ≥50 下限（在 ≤1000 上限之前）、trim 计长", () => {
  assert.ok(wizard.includes(
    'if (!basic.companyProfile.trim()) e.companyProfile = "请输入企业简介"; else if (basic.companyProfile.trim().length < COMPANY_PROFILE_MIN) e.companyProfile = `企业简介不能少于 ${COMPANY_PROFILE_MIN} 字`; else if (basic.companyProfile.length > COMPANY_PROFILE_MAX) e.companyProfile = `企业简介不能超过 ${COMPANY_PROFILE_MAX} 字`;',
  ), "校验顺序：非空 → ≥50 → ≤1000");
  assert.ok(wizard.includes("COMPANY_PROFILE_MIN"), "向导引入常量");
});

test("向导：placeholder 写明「不少于 50 字」", () => {
  assert.ok(wizard.includes("简介企业基本情况、主营业务、生产能力、资质荣誉等（不少于 50 字，1000 字以内）"));
});

test("资料变更：提交前对企业简介新值前置校验", () => {
  assert.ok(profile.includes(
    'if (crFieldChanged.includes("companyProfile") && crForm.companyProfile.trim().length < COMPANY_PROFILE_MIN) { toast.warning(`企业简介不能少于 ${COMPANY_PROFILE_MIN} 字`); return; }',
  ), "crSubmit 在改了企业简介时先卡下限");
  assert.ok(profile.includes("COMPANY_PROFILE_MIN"), "profile 页引入常量");
});
