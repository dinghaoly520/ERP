import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// 手写类（样式表里没分层的类）自带的颜色压过类名里的颜色工具类（2026-12-04）。
// 本门户看得出的一批（共 10 处）：
//   供应商遴选「AI 按项目文件生成」、新建项目弹窗的两处 AI 识别：写了蓝色，实际是灰的 → 蓝色变体 is-info；
//   招标文件编辑器「查找」打开时：写了蓝色，实际是灰的 → !text-[…]；
//   发布向导「发布单位」为空时：写了红字，实际是正文色 → !text-[…]；
//   登录失败弹窗、项目管理的终止确认弹窗：图标井写了红底，实际是默认底 → !bg-[…]；
//   发布向导「草稿」、公告详情的状态、专家抽取的暂无项目提示：想要灰字，实际是正文色 → !text-[…]。
// 改法：有变体类就用变体类，没有就在工具类前加 !。
// 这里读源码守住这几处的类名和样式表前提；「不再新增这类写法」由 scripts/check-hand-class-color.mjs 守。
// 组件没有 DOM 测试环境；真实页面另走浏览器走查。

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const css = read("../app/globals.css");
const selection = read("../app/(main)/supplier/selection/page.tsx");
const createProject = read("../components/projects/create-project-dialog.tsx");
const tenderEditor = read("../components/projects/tender-file-editor-modal.tsx");
const noticeNew = read("../app/(main)/notice/new/page.tsx");
const noticeDetail = read("../app/(main)/notice/[id]/page.tsx");
const extract = read("../app/(main)/expert/extract/page.tsx");
const loginError = read("../components/login/login-error-dialog.tsx");
const projectManagement = read("../components/projects/project-management-page.tsx");

/** 含某片段的恰好一行（片段出现在多行或没有出现都算失败） */
const lineOf = (source: string, marker: string): string => {
  const lines = source.split("\n").filter((line) => line.includes(marker));
  assert.equal(lines.length, 1, `「${marker}」应恰好出现在一行，实际 ${lines.length} 行`);
  return lines[0];
};
/** 样式表顶层一条规则的正文（行首就是选择器＝不在任何 @layer / @media 里） */
const topLevelRule = (selector: string): string => {
  const at = css.indexOf(`\n${selector} {`);
  assert.ok(at >= 0, `样式表顶层应有「${selector} {」`);
  return css.slice(at, css.indexOf("}", at));
};
/** 类名里出现这一个记号（前后是空白、引号或串尾）——`!text-…` 里的 text-… 不算出现 text-… */
const TOKEN = (utility: string) => new RegExp(`(^|[\\s'"\`])${utility.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=[\\s'"\`]|$)`);
/** 这一行里某一段类名：写死的一串，或单引号里的那一段 */
const classNameValue = (line: string): string[] => [
  ...[...line.matchAll(/className="([^"]*)"/g)].map((m) => m[1]),
  ...[...line.matchAll(/'([^']*)'/g)].map((m) => m[1]),
];

test("供应商遴选：「AI 按项目文件生成」是蓝色变体，不再写压不过的文字颜色工具类", () => {
  const line = lineOf(selection, "onClick={generateRequirement} disabled={reqGenerating}");
  assert.ok(TOKEN("is-info").test(line), `应带蓝色变体：${line.trim()}`);
  assert.ok(!TOKEN("text-[var(--accent)]").test(line), `文字颜色工具类不会生效：${line.trim()}`);
});

test("新建项目弹窗：两处 AI 识别（加载中与可点击）都是蓝色变体", () => {
  // 带蓝色（变体类，或不生效的文字颜色工具类）的紧凑按钮——这个文件里只有两处 AI 识别
  const buttons = createProject.split("\n").filter((line) => /className="neu-btn-xs[^"]*(?:is-info|text-\[var\(--accent\)\])[^"]*"/.test(line));
  assert.ok(buttons.length >= 2, `应数到两处 AI 识别按钮，实际 ${buttons.length} 行：${buttons.join(" | ")}`);
  for (const line of buttons) {
    assert.ok(TOKEN("is-info").test(line), `应带蓝色变体：${line.trim()}`);
    assert.ok(!TOKEN("text-[var(--accent)]").test(line), `文字颜色工具类不会生效：${line.trim()}`);
  }
});

test("招标文件编辑器：「查找」打开时的蓝字带 !（次要按钮类自带灰色，没有蓝色变体）", () => {
  const line = lineOf(tenderEditor, "${searchOpen ?");
  const values = classNameValue(line);
  const active = values.find((v) => v.includes("text-[var(--accent)]"));
  assert.ok(active, `打开时的那一段应有蓝字类名：${line.trim()}`);
  assert.ok(TOKEN("!text-[var(--accent)]").test(` ${active} `), `蓝字工具类应带 !：${active}`);
});

test("发布向导：「发布单位」为空时的红字带 !；「草稿」的灰字带 !", () => {
  const publisher = lineOf(noticeNew, "publisher ? ");
  assert.ok(TOKEN("!text-[var(--danger)]").test(publisher), `红字工具类应带 !：${publisher.trim()}`);
  assert.ok(!TOKEN("text-[var(--danger)]").test(publisher), `不带 ! 的红字工具类不会生效：${publisher.trim()}`);
  const draft = lineOf(noticeNew, 'value="草稿" disabled');
  assert.ok(TOKEN("!text-[var(--muted-foreground)]").test(draft), `灰字工具类应带 !：${draft.trim()}`);
  assert.ok(!TOKEN("text-[var(--muted-foreground)]").test(draft), `不带 ! 的灰字工具类不会生效：${draft.trim()}`);
});

test("公告详情的状态、专家抽取的暂无项目提示：灰字带 !（输入框类自带正文色）", () => {
  const status = lineOf(noticeDetail, "ANN_STATUS_LABEL[status] ?? status");
  assert.ok(TOKEN("!text-[var(--muted-foreground)]").test(status), `灰字工具类应带 !：${status.trim()}`);
  assert.ok(!TOKEN("text-[var(--muted-foreground)]").test(status), `不带 ! 的灰字工具类不会生效：${status.trim()}`);
  const empty = lineOf(extract, "暂无采购项目，请先在采购管理工作台创建");
  assert.ok(TOKEN("!text-[var(--muted-foreground)]").test(empty), `灰字工具类应带 !：${empty.trim()}`);
  assert.ok(!TOKEN("text-[var(--muted-foreground)]").test(empty), `不带 ! 的灰字工具类不会生效：${empty.trim()}`);
});

test("登录失败弹窗、项目管理的终止确认弹窗：图标井的红底带 !（图标井类自带底色）", () => {
  for (const [name, source] of [["登录失败弹窗", loginError], ["终止确认弹窗", projectManagement]] as const) {
    const line = lineOf(source, "bg-[color-mix(in_oklch,var(--danger)_12%,oklch(0.99_0.004_258))]");
    assert.ok(line.includes("neu-icon-well"), `${name}：这一行应是图标井：${line.trim()}`);
    assert.ok(TOKEN("!bg-[color-mix(in_oklch,var(--danger)_12%,oklch(0.99_0.004_258))]").test(line), `${name}：红底工具类应带 !：${line.trim()}`);
  }
});

test("样式表前提：这几个手写类在顶层自带颜色，紧凑按钮的蓝色变体带自己的颜色", () => {
  assert.match(topLevelRule(".neu-btn-xs"), /(?:^|[\n;])\s*color:\s*var\(--muted-foreground\)/);
  assert.match(topLevelRule(".neu-btn-xs.is-info"), /color:\s*var\(--accent-strong\)/);
  assert.match(topLevelRule(".neu-btn-soft"), /(?:^|[\n;])\s*color:\s*var\(--muted-foreground\)/);
  assert.match(topLevelRule(".neu-icon-well"), /(?:^|[\n;])\s*background:/);
  // 输入框规则是与下拉一起写的：.neu-input,\n.neu-select {
  const at = css.indexOf("\n.neu-input,\n.neu-select {");
  assert.ok(at >= 0, "样式表顶层应有 .neu-input, .neu-select {");
  assert.match(css.slice(at, css.indexOf("}", at)), /(?:^|[\n;])\s*color:\s*var\(--foreground\)/);
});
