import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 供应商详情页「资质材料／企业信用」拆两个 tab（2026-12-18 用户裁定，按注册向导步骤划分）：
 * - 五类信用材料名单从 registration-material-sections 导出共用（与注册审批面同源，不另抄一份）；
 * - 详情页按名单把资质行拆成 regularQuals / creditQuals，两个独立 tab 各自展示；
 * - 计数一致性：tab 角标、hero「提交 N 份资质材料」、资质统计（qualStats）都只按资质材料部分算；
 * - 「社保参保人数」出在企业信用 tab（注册时它就在这一步），基本信息 tab 概览字段保留。
 * 页面带路由和数据加载，跑不了行为测试，照惯例读源码、按代码行断言。
 */

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");

const sections = flatOf(read("../components/supplier/registration-material-sections.tsx"));
const detail = flatOf(read("../app/(main)/supplier/[id]/page.tsx"));

test("五类名单从 registration-material-sections 导出，详情页引入同一份（不本地另抄）", () => {
  assert.ok(
    sections.includes("export const CREDIT_QUAL_TYPES = ['信用中国截图', '纳税证明', '社保缴纳证明', '失信及严重违法查询截图', '无重大违法承诺书'];"),
    "分节组件导出 CREDIT_QUAL_TYPES",
  );
  assert.ok(
    detail.includes("import { CREDIT_QUAL_TYPES } from '@/components/supplier/registration-material-sections';"),
    "详情页从同一来源引入",
  );
  assert.equal(detail.split("CREDIT_QUAL_TYPES").length - 1, 3, "详情页恰好两处过滤引用（creditQuals/regularQuals）+ 一处 import");
});

test("tab 键位与深链：TabKey 含 credit，MERGED_TAB 登记直链", () => {
  assert.ok(detail.includes("'info' | 'portrait' | 'qualifications' | 'credit' | 'evaluations' | 'participation'"), "TabKey 联合类型含 credit");
  assert.ok(detail.includes("credit: 'credit'"), "MERGED_TAB 登记 credit 深链");
});

test("资质行按名单拆两组，tab 角标各自计数", () => {
  assert.ok(
    detail.includes("const creditQuals = qualifications.filter(q => (CREDIT_QUAL_TYPES as string[]).includes(q.type));"),
    "creditQuals 按五类名单筛",
  );
  assert.ok(
    detail.includes("const regularQuals = qualifications.filter(q => !(CREDIT_QUAL_TYPES as string[]).includes(q.type));"),
    "regularQuals 为其余资质行",
  );
  assert.ok(detail.includes("{ key: 'qualifications', label: '资质材料', count: regularQuals.length }"), "资质材料角标只数非信用资质");
  assert.ok(detail.includes("{ key: 'credit', label: '企业信用', count: creditQuals.length }"), "企业信用独立 tab，角标数信用材料");
});

test("统计与计数只按资质材料部分算（避免「卡片 3 张、计数 8」错位）", () => {
  assert.ok(detail.includes("total: regularQuals.length"), "qualStats.total 按非信用资质");
  assert.ok(detail.includes("valid: regularQuals.filter("), "qualStats.valid 同口径");
  assert.ok(detail.includes("提交 {regularQuals.length} 份资质材料"), "hero 副行同口径");
});

test("两个 tab 的渲染：资质材料映射 regularQuals，企业信用带参保人数与信用卡片", () => {
  assert.ok(detail.includes("{regularQuals.map(q => renderQualCard(q))}"), "资质材料卡片只映射非信用资质");
  assert.ok(detail.includes("{creditQuals.map(q => renderQualCard(q, '材料原件'))}"), "信用卡片走同一渲染函数（材料原件 caption）");
  assert.ok(
    detail.includes("{supplier.socialInsuranceHeadcount != null ? supplier.socialInsuranceHeadcount : '—'}"),
    "企业信用 tab 顶部展示社保参保人数（未填显示 —）",
  );
  assert.ok(detail.includes("暂无企业信用材料"), "企业信用空态文案");
});
