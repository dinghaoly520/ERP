import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * 合规规则页的「刷新」在阶段列表自己没取到时也要有反应（2026-12-04）。
 * 这是 136n 走查时碰到的存量问题：阶段列表只在进页面时取一次；它取不到时没有选中的阶段，
 * 「刷新」调的重读规则一开头就返回——点了没反应，页面上也没有再取阶段列表的入口。
 * 页面本身带路由和接口，跑不了行为测试，用「读源码」守着。
 */
const src = readFileSync(new URL("../app/(main)/admin/compliance-rules/page.tsx", import.meta.url), "utf8");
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

/** 取阶段列表：进页面时取，「刷新」也用它。取到以后选中第一个阶段（已经选中的不动） */
const FETCH_STAGES = [
  "const fetchStages = useCallback(async () => {",
  "const keys = await api<string[]>('/stages');",
  "setStages(keys);",
  "setStage(k => k || keys[0] || '');",
  "return keys;",
  "}, []);",
].join("\n");
const MOUNT_USES_IT = "useEffect(() => { fetchStages().catch(e => setError((e as Error).message)); }, [fetchStages]);";
/** 「刷新」：有选中的阶段就重读规则；没有就先把阶段列表取回来，取不到照旧把原因显示出来 */
const RETRY = [
  "const retry = useCallback(async () => {",
  "if (stage) { await reload(); return; }",
  "setLoading(true);",
  "setError(null);",
  "try {",
  "if ((await fetchStages()).length === 0) setLoading(false);",
  "} catch (e) {",
  "setError((e as Error).message);",
  "setLoading(false);",
  "}",
  "}, [stage, reload, fetchStages]);",
].join("\n");
const BUTTON = '<button onClick={() => void retry()} className="neu-btn-soft"><RefreshCw size={15} />刷新</button>';

test("阶段列表的读取单独成一个函数：进页面时取它，「刷新」也用它", () => {
  const fetchAt = lineOf(FETCH_STAGES, "取阶段列表的那一段");
  const mountAt = lineOf(MOUNT_USES_IT, "进页面那一次");
  assert.ok(mountAt > fetchAt, "先定义，后使用");
  assert.equal(src.split("'/stages'").length - 1, 1, "阶段列表只在这一段里取（别处不要再写一份）");
});

test("「刷新」：有选中的阶段就重读规则；没有就先把阶段列表取回来，取不到照旧把原因显示出来", () => {
  // 整段钉住：少了「先把阶段列表取回来」那一段、取不到时不把原因显示出来、不停下读取标记，这里都红
  const retryAt = lineOf(RETRY, "「刷新」的处理函数");
  assert.ok(retryAt > lineOf(FETCH_STAGES, "取阶段列表的那一段"), "「刷新」的处理函数定义在取阶段列表之后");
});

test("出错块里的按钮叫「刷新」，调的是这个函数", () => {
  const buttonAt = lineOf(BUTTON, "出错块里的按钮");
  assert.ok(buttonAt > lineOf(RETRY, "「刷新」的处理函数"), "先定义，后使用");
  // 改之前的样子：按钮只重读规则——阶段列表没取到时那样点了没反应
  assert.ok(!lines.some(l => l.includes("onClick={() => void reload()}")), "出错块里的按钮不能只重读规则");
});
