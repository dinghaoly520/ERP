import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripComments } from "../../lib/__tests__/helpers/strip-comments";

const source = (path: string) => readFileSync(resolve(path), "utf8");

/**
 * 工作台的瓷片下拉（NeuSelect 包着 SearchSelect）认 <option disabled>（2026-12-15）。
 *
 * 行为在 src/lib/neu-select-options.test.ts 里按行为测：选项怎么收集、点了一项怎么响应，都是
 * lib/neu-select-options.ts 里的纯函数。两个组件带着点击才开的弹层，跑不了行为测试，这里守接线：
 * NeuSelect 把收集到的禁用标记原样交给 SearchSelect；SearchSelect 的选项按钮按它置灰、不进 Tab 序、点了不回调。
 * 工作台里目前没有带禁用项的 NeuSelect 用法（两处「请选择」占位用的是原生 select），
 * 三个门户那边有（专家门户发起表决、提交异议的「选择项目」）。
 */

const neuSelect = stripComments(source("src/components/workbench/neu-select.tsx"));
const searchSelect = stripComments(source("src/components/workbench/search-select.tsx"));

/** 面板里每种选项按钮那一段源码：从 role="option" 到这个按钮的结束标签 */
function optionButtons(componentCode: string): string[] {
  return componentCode.split('role="option"').slice(1).map((rest) => rest.slice(0, rest.indexOf("</button>")));
}

test("NeuSelect 从共用模块收集选项，收集到的结果原样交给 SearchSelect", () => {
  assert.match(neuSelect, /import \{ collectOptions \} from "@\/lib\/neu-select-options";/);
  assert.doesNotMatch(neuSelect, /function (collectOptions|textOf)\(/, "组件里不留第二份收集逻辑");
  assert.match(neuSelect, /useMemo\(\(\) => collectOptions\(children\), \[children\]\)/);
  assert.match(neuSelect, /<SearchSelect\s+options=\{options\}/);
});

test("SearchSelect 的选项类型带 disabled；每种选项按钮都带禁用标记，禁用项不进 Tab 序", () => {
  const optionType = /export interface SearchSelectOption \{([^}]*)\}/.exec(searchSelect)?.[1];
  assert.match(optionType ?? "", /disabled\?: boolean;/, "SearchSelectOption 要有 disabled");
  const buttons = optionButtons(searchSelect);
  assert.equal(buttons.length, 2, "当前项与其它项各一种按钮");
  for (const [i, button] of buttons.entries()) {
    assert.match(button, /aria-disabled=\{o\.disabled \|\| undefined\}/, `第 ${i + 1} 种按钮要带 aria-disabled`);
    assert.match(button, /tabIndex=\{o\.disabled \? -1 : 0\}/, `第 ${i + 1} 种按钮的 tabIndex 要随禁用走`);
    assert.match(button, /onClick=\{click\}/, `第 ${i + 1} 种按钮走同一个点击处理`);
  }
});

test("选项按钮点了：先问 optionClick，再按它的结果收起面板、回传这一项", () => {
  assert.match(searchSelect, /import \{ optionClick \} from "@\/lib\/neu-select-options";/);
  assert.match(
    searchSelect,
    /const act = optionClick\(o, isCurrent\);\s*if \(!act\.close\) return;\s*setOpen\(false\); setQ\(""\);\s*if \(act\.value !== undefined\) onPick\(o\);/,
  );
});

test("禁用项文字置灰、光标是不可用；其它项里禁用的不带悬停底色；没禁用的项不置灰", () => {
  const ternaries = [...searchSelect.matchAll(/o\.disabled\s*\?\s*"([^"]*)"\s*:\s*"([^"]*)"/g)];
  assert.equal(ternaries.length, 2, "当前项与其它项各一处按禁用切换的类名");
  for (const [i, [, disabled, enabled]] of ternaries.entries()) {
    assert.match(disabled, /(^|\s)cursor-not-allowed(\s|$)/, `第 ${i + 1} 处：禁用的项光标是不可用`);
    assert.match(disabled, /(^|\s)text-\[color:var\(--muted-foreground\)\](\s|$)/, `第 ${i + 1} 处：禁用的项文字置灰`);
    assert.doesNotMatch(disabled, /text-\[var\(--accent\)\]/, `第 ${i + 1} 处：置灰的项不能再带品牌蓝`);
    assert.doesNotMatch(enabled, /muted-foreground/, `第 ${i + 1} 处：没禁用的项不置灰`);
  }
  // 其它项那一支：没禁用时才有悬停底色，禁用的就不带
  const other = ternaries.find(([, , enabled]) => enabled.includes("hover:bg-"));
  assert.ok(other, "其它项那一支没禁用时有悬停底色");
  assert.doesNotMatch(other[1], /hover:/, "禁用的其它项不带悬停底色");
});

test("触发框上的字：当前这一项是禁用的占位项时按占位显示、字置灰；选了没禁用的项才是正文色", () => {
  assert.match(searchSelect, /const isPlaceholder = !currentLabel \|\| !!currentOption\?\.disabled;/);
  assert.match(
    searchSelect,
    /\$\{isPlaceholder \? "text-\[color:var\(--muted-foreground\)\]" : "text-\[color:var\(--foreground\)\]"\}/,
    "触发框上那行字的颜色要跟着 isPlaceholder 走",
  );
});
