import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * 驾驶舱首页页顶错误横幅上的「刷新」要把主数据重新读一遍（2026-12-04）。
 * 这是 136n 走查时碰到的存量问题：这个页面的主数据只在挂载、口径变化时读——「重取信号」retryTick 故意不进它的依赖
 * （进了，下拉刷新时同一次会取两遍）；横幅原来只让重取信号加一，今日要报、龙虎榜几块重取了，横幅自己却要等主数据重载才走。
 * 台账明细、项目进展两页的主数据跟着重取信号走，没有这个问题。
 * 页面本身带路由和接口，跑不了行为测试，用「读源码」守着。
 */
/**
 * 读源码前先去注释：整行的 //、JSX 注释、块注释都去掉（保留换行、行数不变——下面按行号比先后），
 * 注释里提到某段代码或路径不会误伤。块注释的开头前面紧挨着字母、数字或星号的不算（「image/*」是写在字符串里的通配）。
 * 这一份与另外两个门户新写的读源码用例里的那一份逐字相同（信息门户、移动驾驶舱、采购管理工作台各一份）。
 * 供应商门户读源码的用例多，抽成了共用的 lib/__tests__/helpers/strip-comments.ts；这三个门户还没有可引用的那一份
 * （refresh-button-wording.test.ts 里各自带一份，测试文件之间不互相引用）。
 */
function stripComments(raw: string): string {
  return raw
    .replace(/^[ \t]*\/\/[^\n]*/gm, "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, m => m.replace(/[^\n]/g, ""))
    .replace(/(^|[^A-Za-z0-9_*])\/\*[\s\S]*?\*\//g, (m, pre: string) => pre + m.slice(pre.length).replace(/[^\n]/g, ""));
}

const lines = stripComments(readFileSync(new URL("../../app/(main)/dashboard/page.tsx", import.meta.url), "utf8")).split("\n");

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

/** 下拉刷新与横幅上的「刷新」共用的处理函数：重取信号加一，并把主数据重新读一遍 */
const RETRY_ALL = [
  "const retryAll = useCallback(() => {",
  "setRetryTick((t) => t + 1);",
  "return loadData();",
  "}, [loadData]);",
].join("\n");
const PULL_USES_IT = "const { pull, refreshing } = usePullToRefresh(retryAll);";
const BANNER_USES_IT = '{error ? <ErrorBanner message={error} onRetry={() => { void retryAll(); }} /> : null}';

test("横幅上的「刷新」与下拉刷新走同一个处理函数：重取信号加一，并把主数据重新读一遍", () => {
  const def = lineOf(RETRY_ALL, "处理函数");
  const pull = lineOf(PULL_USES_IT, "下拉刷新");
  const banner = lineOf(BANNER_USES_IT, "页顶错误横幅上的「刷新」");
  assert.ok(pull > def && banner > def, "处理函数定义在两处使用之前");
  // 横幅不再只让重取信号加一（那就是改之前的样子：主数据不重读，横幅不走）
  assert.ok(!lines.some(l => l.includes("onRetry={() => setRetryTick((t) => t + 1)}")), "横幅上的「刷新」不能只让重取信号加一");
});

test("主数据的读取仍不跟着重取信号重跑——否则下拉刷新、点「刷新」时同一次会取两遍", () => {
  const start = lineOf("const loadData = useCallback(() => {", "读主数据的那一段的开头");
  // 这一段自己的依赖数组：它之后第一行以「}, [」开头的，到收尾的「]);」（兼容单行与多行写法）
  const close = lines.findIndex((l, i) => i > start && l.trim().startsWith("}, ["));
  assert.ok(close > start, "读主数据的那一段没有找到结尾的依赖数组");
  const closeEnd = lines.findIndex((l, i) => i >= close && l.includes("]);"));
  assert.ok(closeEnd >= close, "读主数据的依赖数组没有找到收尾 ]);");
  const depsBlock = lines.slice(close, closeEnd + 1).map(l => l.trim()).join(" ");
  assert.match(depsBlock, /^\},\s*\[[^\]]+\]\);$/, `读主数据那一段的依赖数组写法异常：${depsBlock}`);
  assert.ok(!/\bretryTick\b/.test(depsBlock), `读主数据那一段的依赖数组里不能包含 retryTick：${depsBlock}`);
});
