/**
 * 同一字段的待审变更不许重复提交（2026-12-10 用户裁定「拦下重复提交」）。
 * 全链路核验实录：同一字段可以反复提交，审批列表出现两套一模一样的记录，审批人要审两遍
 * （后提交的那条通过时用的还是最早的「原值」）。资料变更的四类提交（基本资料逐字段、业务标签、
 * 银行账户、主体业绩）在确认前先查本人待审记录，命中即拦并点名。
 * 页面带路由和接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");
const profile = flatOf(readFileSync(new URL("../../app/(main)/profile/page.tsx", import.meta.url), "utf8"));

test("查重函数：读本人变更记录，返回其中处于待审状态的字段", () => {
  assert.ok(profile.includes("async function findPendingChangeFields(fields: string[]): Promise<string[]> {"), "查重函数");
  assert.ok(profile.includes("const rows = await supplierApi.listChangeRecords();"), "读本人变更记录");
  assert.ok(profile.includes('const pending = new Set((Array.isArray(rows) ? rows : []).filter((r: any) => r?.status === "PENDING").map((r: any) => r.fieldName));'), "只看待审（PENDING）记录的字段");
  assert.ok(profile.includes("return fields.filter((f) => pending.has(f));"), "返回命中的字段");
});

test("四类提交都在确认之前拦下，并按字段中文名点名", () => {
  assert.ok(
    profile.includes('const dup = await findPendingChangeFields([...crFieldChanged, ...(crHasTagsChanges ? ["tags"] : [])]); if (dup.length) { toast.error(`「${dup.map((k) => CR_FIELD_LABELS[k]).join("、")}」已有待审批的变更，请等待审批后再提交`); return; }'),
    "基本资料与业务标签",
  );
  assert.ok(
    profile.includes('const dup = await findPendingChangeFields([crMode === "bank" ? "bankAccounts" : "performances"]); if (dup.length) { toast.error(`「${crMode === "bank" ? "银行账户" : "主体业绩"}」已有待审批的变更，请等待审批后再提交`); return; }'),
    "银行账户（整体替换）",
  );
  assert.ok(
    profile.includes('const dup = await findPendingChangeFields(["performances"]); if (dup.length) { toast.error("「主体业绩」已有待审批的变更，请等待审批后再提交"); return; }'),
    "主体业绩（整体替换）",
  );
  // 位置：校验之后、确认框之前——不让用户确认完才失败
  const bankDupAt = profile.indexOf('findPendingChangeFields([crMode === "bank" ? "bankAccounts" : "performances"])');
  const perfDupAt = profile.indexOf('findPendingChangeFields(["performances"])');
  const perfConfirmAt = profile.indexOf("将提交「主体业绩」整体变更");
  assert.ok(perfDupAt > 0 && perfConfirmAt > perfDupAt, "主体业绩：查重在确认框之前");
  const bankConfirmAt = profile.indexOf("将提交「银行账户」整体变更");
  const basicDupAt = profile.indexOf("findPendingChangeFields([...crFieldChanged");
  const basicConfirmAt = profile.indexOf("将提交 ${changeCount} 项变更");
  assert.ok(bankDupAt > 0 && bankConfirmAt > bankDupAt, "银行账户：查重在确认框之前");
  assert.ok(basicConfirmAt > basicDupAt, "基本资料：查重在确认框之前");
});
