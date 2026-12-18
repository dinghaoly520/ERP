/**
 * 企业资料变更与注册同口径（2026-12-10 用户裁定「关联地方需要相应的设计或者匹配」）：
 * - 添加资质弹窗：资质类型下拉换成可搜索选择器（34 类词表），候选按本企业所属国民经济
 *   行业把相关类型顶前分组「与本行业相关」（单源 qualTypeSelectOptions，industry 由资料页传入）；
 * - RegSearchSelect 弹层 z-index 提到 2600（与 NeuSelect 弹层同契约）——添加资质是 z-2000 级
 *   add-panel 弹窗，原 700 会被遮罩压住（2026-12-08 NeuSelect 同病实录）；
 * - 业绩材料组「银行汇款凭证」标签随注册口径改为「银行汇款凭证 / 发票」（该组现在也收发票）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");

const profile = flatOf(read("../../app/(main)/profile/page.tsx"));
const qualPanel = flatOf(read("../../components/profile/qualifications.tsx"));
const searchSelect = flatOf(read("../../components/registration/unit-search-select.tsx"));

test("添加资质弹窗：可搜索 + 行业推荐顶前（industry 由资料页传入）", () => {
  assert.ok(qualPanel.includes("qualTypeSelectOptions(industry)"), "候选走单源构造（全量含营业执照）");
  // 2026-12-18 拆分：占位符随 credit 模式分叉（企业信用=材料类型），资质分支仍是注册同款文案
  assert.ok(qualPanel.includes('searchPlaceholder={credit ? "搜索材料类型…" : "搜索资质类型…"}'), "带搜索（占位符与注册同款）");
  assert.ok(qualPanel.includes("industry?: string | null"), "面板接收 industry 属性");
  assert.ok(profile.includes('industry={profile?.industry ?? ""}'), "资料页把本企业所属行业传给添加资质弹窗");
});

test("RegSearchSelect 弹层 z-index 对齐 NeuSelect 契约（2600，盖过 add-panel 遮罩）", () => {
  assert.ok(searchSelect.includes("zIndex: 2600"), "弹层 z-index 2600");
  assert.ok(!searchSelect.includes("zIndex: 700"), "旧 700 不再");
});

test("业绩材料组标签随注册口径改为「银行汇款凭证 / 发票」", () => {
  assert.ok(profile.includes('className="perf-files-l">银行汇款凭证 / 发票</span>'), "资料页业绩展示组标签");
  // 2026-12-10 业绩变更编辑器改为注册同款页位后：存量业绩选填、新增业绩至少 1 份（profile-performance-change-rules 另测）
  assert.ok(profile.includes('<label>银行汇款凭证 / 发票{p.isNew && <> <i>*</i></>}'), "变更编辑器分区标签（存量选填、新增必传）");
  assert.ok(!profile.includes('className="perf-files-l">银行汇款凭证</span>'), "旧组标签不再");
});
