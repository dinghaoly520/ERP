import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// 手写类（样式表里没分层的类）自带的颜色压过类名里的颜色工具类（2026-12-04）。
// 进度卡三个按钮同色是同一类写法；本门户还有四处看得出：
//   开标大厅「暂停开标」写了琥珀色、「恢复开标」写了绿色，页面上都是灰的；
//   评标室口令条的「加载失败 · 刷新」写了红色，页面上是灰的；
//   进度卡异常时想要的整卡琥珀底色不出来。
// 改法：有变体类就用变体类，没有就在工具类前加 !。
// 这里读源码守住这几处的类名和样式表前提；「不再新增这类写法」由 scripts/check-hand-class-color.mjs 守。
// 组件没有 DOM 测试环境；真实页面另走浏览器走查。

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const css = read("../../app/globals.css");
const hall = read("../../components/opening-hall.tsx");
const view = read("../../components/workspace/evaluation-view.tsx");
const card = read("../../components/workspace/ai-analysis-card.tsx");

/** 某段文字所在按钮的类名：从这段文字往前找最近的 <button，取它第一个 className */
const classOfButtonWith = (source: string, text: string): string => {
  assert.equal(source.split(text).length, 2, `「${text}」应恰好出现一次`);
  const open = source.lastIndexOf("<button", source.indexOf(text));
  assert.ok(open >= 0, `「${text}」应在一个按钮里`);
  const m = /className="([^"]*)"/.exec(source.slice(open, source.indexOf(text)));
  assert.ok(m, `「${text}」所在的按钮应带 className`);
  return m[1];
};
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
/** 不带 ! 的文字颜色工具类（text-[11px]、!text-[…] 都不算） */
const INERT_TEXT_COLOUR = /(^|\s)text-\[(?!(?:length|size)\s*:)[^\]]*(var\(|color\s*:|oklch\(|oklab\(|rgb|#|color-mix\()[^\]]*\]/;

test("开标大厅：「暂停开标」是琥珀色、「恢复开标」是绿色——走按钮类的颜色变体", () => {
  const pause = classOfButtonWith(hall, "暂停开标</button>");
  assert.match(pause, /\bis-warning\b/, `「暂停开标」应带琥珀色变体，实际类名 ${pause}`);
  assert.doesNotMatch(pause, INERT_TEXT_COLOUR, `「暂停开标」类名里的文字颜色工具类不会生效：${pause}`);
  const resume = classOfButtonWith(hall, "恢复开标</button>");
  assert.match(resume, /\bis-success\b/, `「恢复开标」应带绿色变体，实际类名 ${resume}`);
  assert.doesNotMatch(resume, INERT_TEXT_COLOUR, `「恢复开标」类名里的文字颜色工具类不会生效：${resume}`);
});

test("评标室口令条：「加载失败 · 刷新」是红色变体；带 ! 的尺寸类照旧留着", () => {
  const cls = classOfButtonWith(view, "加载失败 · 刷新");
  assert.match(cls, /\bis-danger\b/, `「加载失败 · 刷新」应带红色变体，实际类名 ${cls}`);
  assert.doesNotMatch(cls, INERT_TEXT_COLOUR, `「加载失败 · 刷新」类名里的文字颜色工具类不会生效：${cls}`);
  assert.match(cls, /!h-\[24px\] !px-2 !text-\[10px\]/, `带 ! 的尺寸类是生效的，应保留：${cls}`);
});

test("进度卡：异常时的整卡琥珀底色带 !（静态卡片类自带背景，不带 ! 不生效）", () => {
  const line = lineOf(card, "anomaly.hasAnomaly ?");
  const tint = /'([^']*bg-\[[^']*)'/.exec(line);
  assert.ok(tint, `这一行应有异常时的底色类名：${line.trim()}`);
  assert.match(tint[1], /(^|\s)!bg-\[/, `底色工具类应带 !：${tint[1]}`);
});

test("样式表前提：这几个手写类在顶层自带颜色，变体类各带自己的颜色", () => {
  assert.match(topLevelRule(".neu-btn-soft"), /(?:^|[\n;])\s*color:\s*var\(--muted-foreground\)/);
  assert.match(topLevelRule(".neu-btn-soft.is-warning"), /color:\s*var\(--warning\)/);
  assert.match(topLevelRule(".neu-btn-soft.is-success"), /color:\s*var\(--success\)/);
  assert.match(topLevelRule(".neu-btn-xs"), /(?:^|[\n;])\s*color:\s*var\(--muted-foreground\)/);
  assert.match(topLevelRule(".neu-btn-xs.is-danger"), /color:\s*var\(--danger\)/);
  assert.match(topLevelRule(".neu-card-static"), /(?:^|[\n;])\s*background:/);
});
