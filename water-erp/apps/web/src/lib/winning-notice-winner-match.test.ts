import test from "node:test";
import assert from "node:assert/strict";
import { diffWinnerMarks } from "./winning-notice-winner-match";

/** 中标公告发布软提醒的比对纯函数（spec 2026-12-18-winning-notice-import-winners）。 */
test("双侧一致 → ok（顺序无关）", () => {
  const r = diffWinnerMarks(["甲公司", "乙公司"], ["乙公司", "甲公司"]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.onlyInNotice, []);
  assert.deepEqual(r.onlyInDefinitive, []);
});

test("trim 与空串过滤后才比对", () => {
  const r = diffWinnerMarks(["  甲公司 ", "", "  "], ["甲公司"]);
  assert.equal(r.ok, true);
});

test("仅公告多勾 → onlyInNotice", () => {
  const r = diffWinnerMarks(["甲公司", "丙公司"], ["甲公司"]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.onlyInNotice, ["丙公司"]);
  assert.deepEqual(r.onlyInDefinitive, []);
});

test("仅定标有（公告未勾选，回退第一名语义）→ onlyInDefinitive", () => {
  const r = diffWinnerMarks([], ["甲公司", "乙公司"]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.onlyInNotice, []);
  assert.deepEqual(r.onlyInDefinitive, ["甲公司", "乙公司"]);
});

test("重复名去重", () => {
  const r = diffWinnerMarks(["甲公司", "甲公司"], ["甲公司"]);
  assert.equal(r.ok, true);
});
