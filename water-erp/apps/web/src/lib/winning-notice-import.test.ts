import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/** 中标公告直接引入定标结果（spec 2026-12-18-winning-notice-import-winners）：
 *  向导自动勾中标行 + 带入按钮 + 发布软提醒 的读源码绊线。 */
const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));
const wizard = read("../components/projects/announcement-publish-wizard.tsx");
const dialog = read("../components/tender-write/announcement-dialog.tsx");

test("向导导入评标结果：过滤废标、按名次排序、定标 winner 行自动勾「中标」，且在「已填不覆盖」闸内", () => {
  assert.ok(wizard.includes("if (!fd.bidder1Name?.trim()) {"), "缓存恢复闸仍在");
  assert.ok(wizard.includes("next[`bidder${i + 1}Winner`] = r.winner ? '1' : '';"), "winner 行自动勾选中");
  assert.ok(wizard.includes(".filter((r) => !r.disqualified)"), "过滤废标行");
});

test("BidderEditor 渲染「从评标结果带入」按钮（防死代码复发）", () => {
  assert.ok(dialog.includes("onClick={onImportWinners}"), "按钮接上 handler");
  assert.ok(dialog.includes("从评标结果带入"), "按钮文案在源码中");
});

test("handlePublish：中标公告发布前 diffWinnerMarks 软提醒（不拦截，联合体可继续）", () => {
  assert.ok(wizard.includes("if (category === 'winning_bid' && project?.id) {"), "软提醒只对中标公告+有项目");
  assert.ok(wizard.includes("diffWinnerMarks(checked, definitive)"), "接上比对纯函数");
  assert.ok(wizard.includes("中标人与定标结果不一致提醒"), "确认弹窗标题");
  assert.ok(wizard.includes("若为联合体全称等如实填写情形，可继续发布"), "联合体附注");
});
