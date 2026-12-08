import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 操作日志页上「项目」的接线（设计稿 2026-12-08-log-project-label 5.6）：日志行里存了项目的编号与名称，
 * 行上显示在动作与方法之间；点编号按它筛、不带动行的展开；展开详情里有「项目」；导出带项目。
 * 行组件与页面本身带接口，跑不了行为测试，用「读源码」守着这些接线点。
 */

const rowSrc = stripComments(readFileSync(new URL("../components/admin/health/operation-log-row.tsx", import.meta.url), "utf8"));
const tabSrc = stripComments(readFileSync(new URL("../components/admin/health/operation-log-tab.tsx", import.meta.url), "utf8"));

/** needle 在 src 里恰好出现一次，返回它的下标 */
function only(src: string, needle: string, what: string): number {
  const at = src.indexOf(needle);
  assert.ok(at >= 0, `${what}：源码里找不到`);
  assert.equal(src.indexOf(needle, at + 1), -1, `${what}：应当在源码里恰好出现一次`);
  return at;
}

test("操作日志行：项目渲染在动作与方法之间；点项目调用筛选且不触发展开；展开详情有「项目」", () => {
  const action = only(rowSrc, "{primary && (", "动作块");
  const project = only(rowSrc, "{project && (", "项目块");
  const method = only(rowSrc, '<div className="flex items-center gap-1.5">', "方法与路径块");
  assert.ok(action < project && project < method, "项目块应当在动作块之后、方法与路径块之前");
  assert.match(rowSrc, /\{\s*e\.stopPropagation\(\);\s*onFilterProject\(projectFilterKey\(project\)\);\s*\}/);
  only(rowSrc, "onFilterProject: (keyword: string) => void;", "行组件的筛选属性");
  only(rowSrc, '<DetailItem label="项目" value={projectText(project) ?? \'—\'} />', "展开详情的项目项");
  only(rowSrc, 'title="只看这个项目的记录"', "项目按钮的悬浮提示");
});

test("操作日志页：点项目即按关键词筛；关键词框的提示提到项目；导出带项目", () => {
  only(tabSrc, "onFilterProject={(keyword) => applyFilter('keyword', keyword)}", "筛选接线");
  only(tabSrc, 'placeholder="关键词（路径 / 查询串 / 项目）"', "关键词框提示");
  assert.equal(tabSrc.includes("关键词（路径 / 查询串）"), false);
  only(tabSrc, "project: projectOf(r),", "导出映射");
});
