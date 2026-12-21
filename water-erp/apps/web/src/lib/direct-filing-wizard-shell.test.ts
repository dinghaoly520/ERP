import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/** 备案表编写套用通知书向导壳（spec 2026-12-21-direct-filing-wizard-shell-design，
 *  设计同 2026-12-21-notification-letter-wizard-shell-design）。 */
const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));
const dialog = read("../components/projects/direct-filing-dialog.tsx");

test("向导壳：近全屏大壳＋头部图标井（无步骤 chips——单步流程）", () => {
  assert.ok(dialog.includes("fixed inset-0 z-[500]"), "近全屏壳");
  assert.ok(dialog.includes("rounded-[28px]"), "28px 圆角瓷面面板");
  assert.ok(!dialog.includes("<Modal"), "workbench Modal 已弃用");
});

test("编辑区对齐：填写进度条＋还差 N 项＋hairline 平铺行＋方形徽标", () => {
  assert.ok(dialog.includes("progressPercent"), "进度条百分比");
  assert.ok(dialog.includes("还差"), "还差 N 项文案");
  assert.ok(dialog.includes("border-b border-[oklch(0.6_0.04_258_/_0.12)] py-3.5"), "字段行 hairline 分割");
  assert.ok(dialog.includes("rounded-[5px] px-2 py-0.5"), "徽标方形对齐");
  assert.ok(!dialog.includes("rounded-full px-2 py-0.5"), "旧圆胶囊徽标已删");
});

test("底栏：34px 按钮组（取消 soft／生成上传 primary）", () => {
  assert.ok(dialog.includes("neu-btn-primary !h-[34px]"), "主按钮 34px");
  assert.ok(dialog.includes("neu-btn-soft !h-[34px]"), "次按钮 34px");
});
