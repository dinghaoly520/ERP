/**
 * 拟参与意向：提示文案与「取消参与」的接线（2026-12-09 用户裁定）。
 * - 确认弹窗加一句营业范围警示，并把「开标前 24 小时前可随时取消」写进提示；
 * - 开标前 24 小时前，项目机会列表行与详情操作条的按钮换成「取消参与」，点了先弹确认再取消。
 * 弹窗与页面带路由和接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言。
 * 按钮什么时候显示成哪一种另按行为测（bid-intent-button.test.ts）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
/** 去掉注释（共用的那一份）、连续空白并成一个空格——注释里留着旧说法不算数，断言不受缩进影响 */
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");

const dialog = flatOf(read("../../components/bid-intent-dialog.tsx"));
const detail = flatOf(read("../../app/(main)/bids/[id]/page.tsx"));
const list = flatOf(read("../../app/(main)/bids/page.tsx"));
const api = flatOf(read("../api/bid.ts"));

const OLD_NO_SHOW = '<p className="sp-intent-warn">若多次确认拟参与却未参与，则可能会被移入黑名单。</p>';
const SCOPE_WARN = '<p className="sp-intent-warn">请确认本单位的营业范围是否与该项目匹配，若涉嫌非正常参与或投递{bidDoc}，将可能被移入黑名单。</p>';
const WINDOW_NOTE = '<p className="sp-intent-note">开标前 24 小时前可随时取消参与，此后不可取消；确认拟参与后方可投递{bidDoc}。</p>';

test("确认弹窗：营业范围警示加在原有警示之后、取消窗口说明之前，旧说法「确认后不可撤回」不再有", () => {
  assert.ok(dialog.includes(SCOPE_WARN), "营业范围警示原句在");
  assert.ok(dialog.includes(OLD_NO_SHOW), "原有的「确认未参与」警示保留");
  assert.ok(dialog.includes(WINDOW_NOTE), "提示里写明开标前 24 小时前可随时取消");
  const a = dialog.indexOf(OLD_NO_SHOW);
  const b = dialog.indexOf(SCOPE_WARN);
  const c = dialog.indexOf(WINDOW_NOTE);
  assert.ok(a >= 0 && a < b && b < c, "顺序：原警示 → 营业范围警示 → 取消窗口说明");
  assert.equal(dialog.split(SCOPE_WARN).length - 1, 1, "营业范围警示只出现一次（不重复）");
  assert.ok(!dialog.includes("确认后不可撤回"), "不再说「确认后不可撤回」");
  assert.ok(!dialog.includes("不可撤回"), "弹窗里不再出现「不可撤回」");
});

test("取消弹窗：标题、两个按钮、调取消接口；截止前后的两句去向说明各一句", () => {
  assert.ok(dialog.includes('title="取消参与"'), '标题「取消参与」');
  assert.ok(dialog.includes("bidApi.cancelIntent(projectId)"), "调取消接口");
  assert.ok(dialog.includes("<SpButton variant=\"soft\" onClick={onClose}>暂不取消</SpButton>"),
    "返回按钮叫「暂不取消」——不与「取消参与」撞词");
  assert.ok(dialog.includes("<SpButton variant=\"primary\" loading={busy} onClick={doCancel}>确认取消</SpButton>"), "确认按钮写明是取消");
  assert.ok(
    dialog.includes('取消后不能投递{bidDoc}；{deadlinePassed ? "投标截止时间已过，不能再重新确认拟参与。" : "如需继续参与，请在投标截止时间前重新确认拟参与。"}'),
    "取消后的去向：已截止就不能再确认、未截止请在截止前重新确认",
  );
  assert.ok(dialog.includes('toast.success("已取消参与")'), "取消成功有提示");
});

test("接口封装：确认返回里带取消窗口，另有取消接口", () => {
  assert.ok(api.includes("cancel-intent`"), "取消接口地址");
  assert.ok(
    api.includes("api.post<BidIntentState & { confirmed: true; confirmedAt: string }>(`/supplier-portal/bid-projects/${projectId}/confirm-intent`)"),
    "确认接口的返回类型带上意向状态",
  );
  assert.ok(!api.includes("不可撤回"), "注释不再写「不可撤回」");
});

test("详情操作条：可取消时按钮是「取消参与」并打开取消弹窗；取消后按接口返回回到未确认态", () => {
  assert.ok(detail.includes('import { BidIntentCancelDialog, BidIntentDialog } from "@/components/bid-intent-dialog";'), "取消弹窗从共用组件引入");
  assert.ok(detail.includes('import { intentButtonState } from "@/lib/bid-intent-button";'), "按钮形态走共用判定");
  assert.ok(
    detail.includes('intentButton === "cancel" ? ( <button type="button" className="neu-btn-soft" onClick={() => setIntentCancelOpen(true)}> 取消参与 </button> )'),
    "可取消 →「取消参与」，点了打开取消弹窗",
  );
  assert.ok(
    detail.includes("setIntentLive({ intentConfirmable: state.intentConfirmable, intentCancellable: false, intentCancelDeadline: null, confirmedAt: null })"),
    "取消成功：回到未确认态，能否重新确认看接口返回",
  );
  assert.ok(detail.includes("setIntentLive({ ...intent, confirmedAt });"), "确认成功：取消窗口取接口返回");
  assert.ok(
    detail.includes("deadlinePassed={!!project?.deadline && new Date(project.deadline).getTime() <= serverNowMs()}"),
    "取消弹窗按投标截止时间切换去向说明",
  );
  // 判定用的是服务端时钟——页面开着跨过取消截止时刻会翻回「已确认参与」
  assert.ok(detail.includes("intentCancelDeadline: intentNow.intentCancelDeadline, }, serverNowMs());"), "形态判定按服务器当前时间");
});

test("项目机会列表行：同样的三种形态，取消后这一行回到未确认", () => {
  assert.ok(list.includes('import { BidIntentCancelDialog, BidIntentDialog } from "@/components/bid-intent-dialog";'), "取消弹窗从共用组件引入");
  assert.ok(list.includes('onClick={() => setIntentCancelTarget(p)}> 取消参与 </button>'), "可取消 →「取消参与」");
  assert.ok(
    list.includes("{ ...x, myIntent: false, intentConfirmable: state.intentConfirmable, intentCancellable: false, intentCancelDeadline: null }"),
    "取消成功：这一行回到未确认，能否重新确认看接口返回",
  );
  assert.ok(
    list.includes("intentConfirmable: state.intentConfirmable, intentCancellable: state.intentCancellable, intentCancelDeadline: state.intentCancelDeadline }"),
    "确认成功：取消截止时刻取接口返回",
  );
  assert.ok(
    list.includes("deadlinePassed={!!intentCancelTarget.deadline && new Date(intentCancelTarget.deadline).getTime() <= serverNowMs()}"),
    "取消弹窗按投标截止时间切换去向说明",
  );
});
