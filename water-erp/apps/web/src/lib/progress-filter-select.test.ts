import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 采购进度页筛选行的四个自绘下拉（2026-12-11）：
 * ①选项较多时无法下滑——弹层自己 overflow-y-auto，但「滚动即关闭」的监听挂在
 *   window 捕获阶段，弹层内部的滚动事件也会被接到（scroll 事件不冒泡、捕获阶段
 *   照样路过 window），滚轮一碰弹层就被关掉。同页 CompanySelect 早已有正确写法
 *   （滚动目标在弹层内就不关），FilterSelect 漏了这层。
 * ②「全部项目」选项取自 projectName（接口侧 = demandProject || ''，需求项目名
 *   可空——开发库 7 个活动项目 5 个为空），下拉里出一行空白选项、选中等于重置；
 *   而项目列表行显示的是 title，按 projectName 筛选与所见不一致。改为选项与
 *   筛选比较都用 title（非空必填、与列表行同源）。
 * 页面组件带路由与接口，跑不了行为测试，用「读源码」守着。
 */

const src = stripComments(readFileSync(new URL("../components/progress/progress-content.tsx", import.meta.url), "utf8"));
const lines = src.split("\n");

/** 一段代码在源码里的起始行号（0 起）：逐行去掉首尾空白后相等、行号连续；要求恰好出现一次 */
function lineOf(block: string, what: string): number {
  const want = block.split("\n").map(l => l.trim());
  const hits: number[] = [];
  for (let i = 0; i + want.length <= lines.length; i += 1) {
    if (want.every((w, k) => lines[i + k].trim() === w)) hits.push(i);
  }
  assert.equal(hits.length, 1, `${what}：这一段应当在源码里恰好出现一次（找到 ${hits.length} 处）\n${block}`);
  return hits[0];
}

/** 「滚动即关闭」必须放过弹层内部的滚动（弹层 overflow-y-auto，选项多时靠它下滑） */
const SCROLL_AWAY = 'const away = (e: Event) => { if (popRef.current?.contains(e.target as Node)) return; setOpen(false); };';

test("弹层内部滚动不关闭下拉：滚动关闭的监听要先判滚动目标是否在弹层里", () => {
  const awayAt = lineOf(SCROLL_AWAY, "滚动即关闭的处理函数");
  assert.ok(lines.some(l => l.trim() === 'window.addEventListener("scroll", away, true);'), "滚动即关闭仍挂在 window 捕获阶段（页面滚动时锚定失效要关）");
  assert.ok(awayAt >= 0);
});

test("「全部项目」的选项与筛选比较都用 title（列表行同源、非空必填）", () => {
  lineOf("const projectNames = useMemo(() => [...new Set(derivedProjects.map((p) => p.title))].sort(), [derivedProjects]);", "全部项目的选项来源");
  lineOf("if (selectedProject && p.title !== selectedProject) return false;", "按项目筛选的比较");
  // 改之前的样子：选项取 projectName（接口侧 = demandProject || ''，可空——空白选项的来源）
  assert.ok(!lines.some(l => l.includes("derivedProjects.map((p) => p.projectName))")), "选项来源不能再取 projectName（可空，会出空白选项）");
  assert.ok(!lines.some(l => l.includes("p.projectName !== selectedProject")), "筛选比较不能再拿 projectName（与列表行显示的 title 不一致）");
});
