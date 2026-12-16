import assert from "node:assert/strict";
import { test } from "node:test";
import { intentButtonState } from "../bid-intent-button";

/**
 * 意向按钮的形态判定（2026-12-11：开标前 24 小时前可取消，窗口只看开标时间）——项目机会列表行与详情操作条共用。
 * 「可取消」由两样一起定：服务端读的时候判定可取消（未开标、未投递、距开标超 24 小时），
 * 且取消截止时刻还没到（页面开着跨过截止时刻的，按时刻再判一次）。
 * 截止时刻为 null = 未排开标（2026-12-11 裁定可取消）——凭服务端可取消标记放行，闸门必放行；
 * 解析不出来的非 ISO 串仍按不可取消处理（不给点了会被拒的按钮）。
 */
const NOW = Date.parse("2026-12-09T06:00:00Z");
const HOUR = 3600_000;

const confirmed = (over: Record<string, unknown> = {}) => ({
  intentApplicable: true,
  confirmed: true,
  intentConfirmable: false,
  intentCancellable: true,
  intentCancelDeadline: new Date(NOW + 2 * HOUR).toISOString(),
  ...over,
});

test("已确认、在取消窗口内 → 取消参与", () => {
  assert.equal(intentButtonState(confirmed(), NOW), "cancel");
});

test("已过取消截止时刻 → 已确认参与（哪怕服务端读的时候还可取消）", () => {
  assert.equal(intentButtonState(confirmed({ intentCancelDeadline: new Date(NOW - 1).toISOString() }), NOW), "confirmed");
});

test("恰在取消截止时刻 → 已不可取消", () => {
  assert.equal(intentButtonState(confirmed({ intentCancelDeadline: new Date(NOW).toISOString() }), NOW), "confirmed");
});

test("服务端判定不可取消（已投递 / 已开标 / 读的时候已超窗口）→ 已确认参与", () => {
  assert.equal(intentButtonState(confirmed({ intentCancellable: false }), NOW), "confirmed");
});

test("未排开标（截止时刻 null）且可取消 → 取消参与；读不出/解析不了（非 ISO 串）→ 已确认参与", () => {
  assert.equal(intentButtonState(confirmed({ intentCancelDeadline: null }), NOW), "cancel");
  assert.equal(intentButtonState(confirmed({ intentCancelDeadline: undefined }), NOW), "cancel");
  assert.equal(intentButtonState(confirmed({ intentCancelDeadline: "待定" }), NOW), "confirmed");
});

test("未确认：可确认 → 拟参与；不可确认（已截标 / 已开标）→ 不显示", () => {
  const open = { intentApplicable: true, confirmed: false, intentConfirmable: true, intentCancellable: false, intentCancelDeadline: null };
  assert.equal(intentButtonState(open, NOW), "confirm");
  assert.equal(intentButtonState({ ...open, intentConfirmable: false }, NOW), "hidden");
});

test("不采用意向的项目（谈判 / 邀请制）→ 不显示", () => {
  assert.equal(intentButtonState(confirmed({ intentApplicable: false }), NOW), "hidden");
  assert.equal(intentButtonState({ intentApplicable: false, confirmed: false, intentConfirmable: true }, NOW), "hidden");
});
