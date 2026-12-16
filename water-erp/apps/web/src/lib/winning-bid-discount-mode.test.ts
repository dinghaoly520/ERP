import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 中标公告第五点公示列三选一（2026-12-08 用户裁定；2026-12-14 文书口径表头改「投标报价（元）」）：投标报价（元）/折扣比例/综合评分。
 * 折扣与综合评分完全同构：值形如 13%、92.5——第六点句式「中标折扣为/分别为×××。」
 * 「中标综合得分为/分别为×××。」直出，不做大写包裹；表头/输入占位/预览/导出四处同口径
 * （导出侧见 api announcement-amount-text.spec 综合评分模式 describe）。
 */

const read = (p: string) =>
  stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));

const dialog = read("../components/tender-write/announcement-dialog.tsx");
const preview = read("../components/tender-write/announcement-preview-document.tsx");
const types = read("../lib/types/announcement.ts");
const templates = read("../lib/tender-write/announcement-templates.ts");

test("表单 BidderEditor：两行头部（标题一行；公示列选择器+操作按钮一行），下拉三选一、缺省报价", () => {
  assert.ok(dialog.includes('投标人（{bidders.length}家）'), "标题");
  // 三值直通（2026-12-08 修复：此前二选一残句把 score 吞成空串——选不到综合评分）；
  // price 归一空串=存量缺省
  assert.ok(dialog.includes('onChange("bidderPriceMode", e.target.value === "price" ? "" : e.target.value)'), "选择三值直通落 bidderPriceMode（price 归一空串）");
  assert.ok(dialog.includes('value={scoreMode ? "score" : discountMode ? "discount" : "price"}'), "受控值三态回显");
  assert.ok(dialog.includes('<option value="price">投标报价（元）</option>'), "选项一：投标报价（元）（2026-12-14 与模板表头同口径）");
  assert.ok(!dialog.includes("投标人报价（元）"), "旧表头「投标人报价（元）」不再出现在编写弹窗");
  assert.ok(dialog.includes('<option value="discount">折扣比例</option>'), "选项二：折扣比例");
  assert.ok(dialog.includes('<option value="score">综合评分</option>'), "选项三：综合评分");
  // 下拉与「备注」处枚举下拉同款：NeuSelect（2026-12-08 用户裁定「与备注处保持一致」）；
  // 选项弹层收窄（同日裁定）：panelMinWidth 160，不恒 280px 盖过周边
  const selStart = dialog.indexOf('aria-label="公示列"');
  assert.ok(selStart > 0 && dialog.lastIndexOf("<NeuSelect", selStart) > 0, "公示列用 NeuSelect");
  assert.ok(dialog.includes("panelMinWidth={160}"), "选项弹层最小宽度 160（随触发器收窄）");
  // 两行结构：flex-col 包标题与第二行（第二行内含选择器与按钮）
  const headerStart = dialog.indexOf("投标人（{bidders.length}家）");
  const buttonsAt = dialog.indexOf("从审批表导入");
  const colStart = dialog.lastIndexOf("flex flex-col gap-2", headerStart);
  const rowStart = dialog.lastIndexOf("flex flex-wrap items-center justify-between gap-2", buttonsAt);
  assert.ok(colStart > 0 && colStart < headerStart, "外层纵向两行容器");
  assert.ok(rowStart > headerStart && rowStart < buttonsAt, "第二行：选择器与按钮同排");
});

test("表单：行输入占位符跟随模式（投标报价（元）↔折扣比例（如 13%）↔综合评分（如 92.5））；带入按模式取分/报价", () => {
  assert.ok(
    dialog.includes('placeholder={scoreMode ? "综合评分（如 92.5）" : discountMode ? "折扣比例（如 13%）" : "投标报价（元）"}'),
    "占位符随三模式切换",
  );
  assert.ok(dialog.includes("wantScore"), "从评标结果带入按模式取 totalScore/bidPrice");
});

test("预览：第五点表头三选一；第六点综合评分与折扣同构（为/分别为直出、不大写）", () => {
  assert.ok(
    preview.includes('(draft as Record<string, string>).bidderPriceMode === "discount" ? "折扣比例" : (draft as Record<string, string>).bidderPriceMode === "score" ? "综合评分" : isNonTender ? "响应报价（元）" : "投标报价（元）"'),
    "表头三选一（含综合评分；默认列招标「投标报价（元）」、非招标「响应报价（元）」——与导出模板同口径）",
  );
  assert.ok(!preview.includes("投标人报价（元）"), "旧表头「投标人报价（元）」不再出现在预览");
  assert.ok(
    preview.includes('<>中标综合得分为{PV(draft.bidder1Price'),
    "第六点单家：中标综合得分为×××。（与折扣句式同构）",
  );
  assert.ok(
    preview.includes("<>中标综合得分分别为{winnerEntries.map((w) => w.price.trim()).join(\"、\")}。</>"),
    "第六点多家：中标综合得分分别为×××、×××。",
  );
  // 分支序：score 在 isTextAmount 之前（评分值 92.5 不走金额文字判定）
  const p6 = preview.indexOf("六、中标结果");
  const scoreAt = preview.indexOf("中标综合得分为", p6);
  const textAmountAt = preview.indexOf("isTextAmount(draft.bidder1Price)", p6);
  assert.ok(scoreAt > 0 && textAmountAt > scoreAt, "综合评分分支先于金额文字模式");
});

test("类型与默认草稿：bidderPriceMode 入键联合、缺省空串（=报价模式，存量零变化）", () => {
  assert.ok(types.includes('| "bidderPriceMode"'));
  assert.ok(templates.includes("bidderPriceMode: \"\","));
});
