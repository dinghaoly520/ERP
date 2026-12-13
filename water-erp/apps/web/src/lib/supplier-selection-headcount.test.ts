import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 供应商选择页的详情面板（2026-12-10 全链路核验）：企业字段与供应商详情对齐——
 * 注册必填的「社保参保人数」此前只有详情页有，选择页详情面板没有。
 */
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");
const selection = flatOf(readFileSync(new URL("../app/(main)/supplier/selection/page.tsx", import.meta.url), "utf8"));

test("选择页详情：注册资本之后带出社保参保人数", () => {
  const capitalAt = selection.indexOf("['注册资金', detailData.registeredCapital],"); // 字段名已统一为注册页叫法
  const at = selection.indexOf("['社保参保人数', detailData.socialInsuranceHeadcount != null ? String(detailData.socialInsuranceHeadcount) : null],");
  assert.ok(capitalAt > 0 && at > capitalAt, "社保参保人数一行在注册资本之后");
  assert.equal(selection.split("['社保参保人数',").length - 1, 1, "只出现一次");
});
