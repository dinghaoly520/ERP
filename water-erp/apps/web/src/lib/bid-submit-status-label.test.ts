import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 投递状态出字（术语基线 3.4「递交→投递」；术语巡查 P7b 必做，2026-12-16）：
 * 名册行 BidSupplier.submitStatus 是 text 列，库里的中文字符串同时被当枚举在比（接口 where、各门户 ===），
 * 所以库值不动，界面经共享包 BID_SUBMIT_STATUS_LABEL 出字（待提交→未投递、已提交→已投递）。
 * 两个出字面读源码守着：出字必须走标签表并回落原值；判断仍比原值，不得拿标签去比。
 */
const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));

const evaluationDialog = read("../components/supplier/supplier-evaluation-dialog.tsx");
const mobileSheet = read("../../../mobile-portal/src/components/m/supplier-detail-sheet.tsx");

test("工作台评价弹窗「关联项目」下拉：投递状态经共享包标签表出字，没登记的值回落原值", () => {
  assert.ok(
    evaluationDialog.includes("{BID_SUBMIT_STATUS_LABEL[p.submitStatus] ?? p.submitStatus}"),
    "出字须走 BID_SUBMIT_STATUS_LABEL，并以原值兜底",
  );
});

test("移动端供应商详情弹层：投递状态经共享包标签表出字；判色仍比库里的原值", () => {
  assert.ok(
    mobileSheet.includes('{BID_SUBMIT_STATUS_LABEL[b.submitStatus] || b.submitStatus || "—"}'),
    "出字须走 BID_SUBMIT_STATUS_LABEL，并以原值兜底",
  );
  assert.ok(!mobileSheet.includes('{b.submitStatus || "—"}'), "不得再把库里的原值直接显示出来");
  assert.ok(mobileSheet.includes('b.submitStatus === "已提交"'), "绿色仍按原值「已提交」判");
  assert.ok(!/===\s*["']已投递["']/.test(mobileSheet), "不得拿标签「已投递」去比");
});
