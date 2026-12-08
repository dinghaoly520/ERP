import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * NeuSelect 弹层层级契约：下拉弹层 portal 到 document.body，与本门户全屏弹窗遮罩
 * （add/ct/crp/dlg/pwd/gdlg，z-index 2000）同处根层叠上下文——弹层必须盖过全部
 * 遮罩，否则弹窗内的下拉点开后被遮罩压住（不可见且随即被外点关闭），
 * 用户感知即「下拉框点不开」（2026-12-08 资料变更·资质类型实录）。
 */
const globalStyles = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8");
const profileStyles = readFileSync(new URL("../../styles/pages/profile.css", import.meta.url), "utf8");

function cssRule(source: string, selector: string) {
  const marker = `${selector} {`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `Missing CSS rule: ${selector}`);

  const openingBrace = source.indexOf("{", start);
  let depth = 0;
  for (let index = openingBrace; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") depth -= 1;
    if (depth === 0) return source.slice(start, index + 1);
  }

  assert.fail(`Unclosed CSS rule: ${selector}`);
}

function zIndex(source: string, selector: string) {
  const m = cssRule(source, selector).match(/z-index:\s*(\d+)/);
  assert.ok(m, `Rule ${selector} has no numeric z-index`);
  return Number(m[1]);
}

test("neu-select popover layers above every fullscreen dialog overlay", () => {
  const popover = zIndex(globalStyles, ".neu-select-popover");
  const overlays: Array<[string, string, string]> = [
    ["add-overlay（添加资质/联系人等弹窗）", profileStyles, ".add-overlay"],
    ["ct-overlay（联系人编辑弹窗）", profileStyles, ".ct-overlay"],
    ["crp-overlay（资料变更弹窗）", profileStyles, ".crp-overlay"],
    ["dlg-overlay（通用弹窗）", profileStyles, ".dlg-overlay"],
    ["pwd-ov（密码弹窗）", globalStyles, ".pwd-ov"],
    ["gdlg-ov（通用确认弹窗）", globalStyles, ".gdlg-ov"],
  ];
  for (const [label, source, selector] of overlays) {
    const z = zIndex(source, selector);
    assert.ok(
      popover > z,
      `.neu-select-popover z-index(${popover}) 必须大于 ${label} 的 z-index(${z})——弹层被遮罩压住时，弹窗内下拉点开即不可见`,
    );
  }
});
