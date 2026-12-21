/**
 * 企业信用步在企业资料页的联动（2026-12-10 用户裁定，承接注册六步向导的第 5 步）：
 * - 基本信息展示「社保参保人数」；
 * - 「申请资料变更 · 基本资料」可改社保参保人数（走变更审批）：数字输入、提交前校验正整数、
 *   初始值由接口数字转串（变更记录 newValue 是字符串）；
 * - 信用中国截图 / 纳税证明 / 社保缴纳证明是入驻必传材料：资质页与后端删除保护同款——
 *   不渲染删除按钮（词表取 constants 单源 CREDIT_REQUIRED_QUAL_TYPES，不自建）。
 * 页面带路由和接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";
import { CREDIT_REQUIRED_QUAL_TYPES } from "../../constants/supplier";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");

const profile = flatOf(read("../../app/(main)/profile/page.tsx"));
const qualPanel = flatOf(read("../../components/profile/qualifications.tsx"));

test("基本信息：展示社保参保人数（空值不显示数字 0 之类的假值）", () => {
  assert.ok(
    profile.includes('{ label: "社保参保人数", value: p.socialInsuranceHeadcount != null ? String(p.socialInsuranceHeadcount) : null }'),
    "基本信息行带社保参保人数",
  );
});

test("基本资料变更：社保参保人数进可变更字段表并带中文名", () => {
  assert.ok(profile.includes('"establishedDate", "companyProfile", "socialInsuranceHeadcount"'), "字段表收录");
  assert.ok(profile.includes('socialInsuranceHeadcount: "社保参保人数"'), "字段中文名");
  assert.ok(
    profile.includes('k === "socialInsuranceHeadcount" ? (raw != null ? String(raw) : "")'),
    "初始值：接口数字转串（变更记录 newValue 是字符串）",
  );
});

test("基本资料变更：数字输入 + 提交前正整数校验", () => {
  assert.ok(
    profile.includes(') : k === "socialInsuranceHeadcount" ? ( <input className="neu-input" inputMode="numeric"'),
    "有专用输入分支（不走通用文本框）",
  );
  assert.ok(
    profile.includes('placeholder="请输入社保参保人数（正整数）"'),
    "占位符写明正整数",
  );
  assert.ok(
    profile.includes(
      'if (crFieldChanged.includes("socialInsuranceHeadcount") && crForm.socialInsuranceHeadcount.trim() && !/^[1-9]\\d*$/.test(crForm.socialInsuranceHeadcount.trim())) {',
    ),
    "改了且非正整数 → 拦",
  );
  assert.ok(profile.includes('toast.warning("社保参保人数须为正整数")'), "提示文案");
  assert.ok(
    profile.includes('if (crFieldChanged.includes("socialInsuranceHeadcount") && !crForm.socialInsuranceHeadcount.trim()) {'),
    "清空 → 拦（入驻必填项不允许经变更置空）",
  );
  assert.ok(profile.includes('toast.warning("社保参保人数不能为空")'), "清空提示文案");
});

test("入驻必传材料：信用三样进删除保护清单，词表取 constants 单源", () => {
  assert.ok(
    qualPanel.includes('export const REQUIRED_QUAL_TYPES = new Set(["营业执照", "法定代表人身份证", ...CREDIT_REQUIRED_QUAL_TYPES]);'),
    "必传清单 = 营业执照 + 法定代表人身份证 + 信用三样（单源）",
  );
  for (const t of CREDIT_REQUIRED_QUAL_TYPES) {
    assert.ok(qualPanel.includes("...CREDIT_REQUIRED_QUAL_TYPES"), "引用单源");
  }
  // 2026-12-18 拆分：import 增列 CREDIT_OPTIONAL_QUAL_TYPES/CREDIT_QUAL_TYPES（企业信用分段判定与添加候选）
  assert.ok(qualPanel.includes('import { QUAL_TYPE_OPTIONS, qualTypeSelectOptions, CREDIT_REQUIRED_QUAL_TYPES, CREDIT_OPTIONAL_QUAL_TYPES, CREDIT_QUAL_TYPES } from "@/constants/supplier";'), "从 constants 引入");
});
