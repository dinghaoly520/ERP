import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 中标公告第五点公示列二选一（2026-12-08 用户裁定）：投标人报价（元）/折扣比例。
 * 折扣值形如 13%、1%——第六点句式改「中标折扣为×××。」不做大写包裹；表头/输入占位/
 * 预览/导出四处同口径（导出侧见 api announcement-amount-text.spec 折扣比例模式 describe）。
 * 页面带路由与接口跑不了行为测试，用读源码守着接线。
 */

const read = (p: string) =>
  stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));

const dialog = read("../components/tender-write/announcement-dialog.tsx");
const preview = read("../components/tender-write/announcement-preview-document.tsx");
const types = read("../lib/types/announcement.ts");
const templates = read("../lib/tender-write/announcement-templates.ts");

test("表单 BidderEditor：两行头部（标题一行；公示列选择器+操作按钮一行），下拉用 NeuSelect（与「备注」处一致）二选一、缺省报价", () => {
  assert.ok(dialog.includes('投标单位（{bidders.length}家）'), "标题");
  assert.ok(dialog.includes('onChange("bidderPriceMode", e.target.value === "discount" ? "discount" : "")'), "选择落 bidderPriceMode（price 归一为空串=存量缺省）");
  assert.ok(dialog.includes('<option value="price">投标人报价（元）</option>'), "选项一：投标人报价（元）");
  assert.ok(dialog.includes('<option value="discount">折扣比例</option>'), "选项二：折扣比例");
  // 下拉与「备注」处枚举下拉同款：NeuSelect（2026-12-08 用户裁定「与备注处保持一致」）；
  // 选项弹层收窄（同日裁定）：panelMinWidth 160，不恒 280px 盖过周边
  const selStart = dialog.indexOf('aria-label="公示列"');
  assert.ok(selStart > 0 && dialog.lastIndexOf("<NeuSelect", selStart) > 0, "公示列用 NeuSelect");
  assert.ok(dialog.includes("panelMinWidth={160}"), "选项弹层最小宽度 160（随触发器收窄）");
  // 两行结构：flex-col 包标题与第二行（第二行内含选择器与按钮）
  const headerStart = dialog.indexOf("投标单位（{bidders.length}家）");
  const buttonsAt = dialog.indexOf("从审批表导入");
  const colStart = dialog.lastIndexOf("flex flex-col gap-2", headerStart);
  const rowStart = dialog.lastIndexOf("flex flex-wrap items-center justify-between gap-2", buttonsAt);
  assert.ok(colStart > 0 && colStart < headerStart, "外层纵向两行容器");
  assert.ok(rowStart > headerStart && rowStart < buttonsAt, "第二行：选择器与按钮同排");
});

test("表单：行输入占位符跟随模式（评审报价（元）↔折扣比例（如 13%））", () => {
  assert.ok(
    dialog.includes('placeholder={discountMode ? "折扣比例（如 13%）" : "评审报价（元）"}'),
    "占位符随 discountMode 切换",
  );
});

test("预览：第五点表头与第六点句式按模式切换（折扣模式不做大写包裹）", () => {
  assert.ok(
    preview.includes('(draft as Record<string, string>).bidderPriceMode === "discount" ? "折扣比例" : "投标人报价（元）"'),
    "表头二选一",
  );
  assert.ok(
    preview.includes("中标折扣为{PV(draft.bidder1Price"),
    "第六点折扣句式（中标折扣为×××。直出）",
  );
  // 折扣分支在 isTextAmount 之前（折扣模式优先，不被金额文字模式截胡）
  // 锚点不锁缩进（原 14 空格字面锚与 16 空格实现不匹配——6bd1a4a01 提交即红）
  const p6 = preview.indexOf("六、中标结果公示信息");
  const rel = preview.slice(p6).search(/bidderPriceMode === "discount"\s*\? <>中标折扣为/);
  const discountAt = rel >= 0 ? p6 + rel : -1;
  const textAmountAt = preview.indexOf("isTextAmount(draft.bidder1Price)", p6);
  assert.ok(discountAt > 0 && textAmountAt > discountAt, "折扣分支优先于金额文字模式");
});

test("类型与默认草稿：bidderPriceMode 入键联合、缺省空串（=报价模式，存量零变化）", () => {
  assert.ok(types.includes('| "bidderPriceMode"'));
  assert.ok(templates.includes("bidderPriceMode: \"\","));
});
