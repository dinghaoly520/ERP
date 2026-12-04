import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * 合规规则页的「刷新」在阶段列表自己没取到时也要有反应（2026-12-04）。
 * 这是 136n 走查时碰到的存量问题：阶段列表只在进页面时取一次；它取不到时没有选中的阶段，
 * 「刷新」调的重读规则一开头就返回——点了没反应，页面上也没有再取阶段列表的入口。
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

const src = stripComments(readFileSync(new URL("../app/(main)/admin/compliance-rules/page.tsx", import.meta.url), "utf8"));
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
/** 阶段列表取不到时，页面上显示的那一句经 userFacingMessage 取（接口给的中文说明才给用户看，网络层的原始报错换成兜底那一句） */
const FAIL_MSG_DEF = "const STAGES_FAIL_MSG = '阶段列表加载失败';";
const STAGES_FAIL_MSG = "setError(userFacingMessage(e, STAGES_FAIL_MSG))";
/** 进页面那一次：写成异步自调函数（直接在效果里调 fetchStages()，lint 会多报一条「效果里同步写状态」的警告） */
const MOUNT_USES_IT = [
  "useEffect(() => {",
  "void (async () => {",
  `try { await fetchStages(); } catch (e) { ${STAGES_FAIL_MSG}; }`,
  "})();",
  "}, [fetchStages]);",
].join("\n");
/** 「刷新」：有选中的阶段就重读规则；没有就先把阶段列表取回来，取不到照旧把原因显示出来 */
const RETRY = [
  "const retry = useCallback(async () => {",
  "if (stage) { await reload(); return; }",
  "setLoading(true);",
  "setError(null);",
  "try {",
  "if ((await fetchStages()).length === 0) setLoading(false);",
  "} catch (e) {",
  `${STAGES_FAIL_MSG};`,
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
  // 取不到时页面上那一句经 userFacingMessage 取——这两处不能改回直接拿异常的 message
  assert.equal(src.split(STAGES_FAIL_MSG).length - 1, 2, "兜底那一句的写法只出现在进页面那一次与「刷新」里，各一处");
  assert.ok(lineOf(FAIL_MSG_DEF, "兜底那一句的定义") < fetchAt, "兜底那一句先定义，后使用");
});

test("「刷新」：有选中的阶段就重读规则；没有就先把阶段列表取回来，取不到照旧把原因显示出来", () => {
  // 整段钉住：少了「先把阶段列表取回来」那一段、取不到时不把原因显示出来、不停下读取标记，这里都红
  const retryAt = lineOf(RETRY, "「刷新」的处理函数");
  assert.ok(retryAt > lineOf(FETCH_STAGES, "取阶段列表的那一段"), "「刷新」的处理函数定义在取阶段列表之后");
});

test("阶段列表取回来选中阶段后，跟着 stage 变化自动重读规则并停下读取标记", () => {
  // retry 只在取回空列表或失败时自己停下 loading；取回非空阶段列表后靠「stage 变化 → reload 变化 → 副作用触发 reload → finally 停下 loading」闭环
  const reloadStart = lineOf("const reload = useCallback(async () => {", "重读规则的那一段的开头");
  const reloadClose = lines.findIndex((l, i) => i > reloadStart && l.trim().startsWith("}, ["));
  assert.ok(reloadClose > reloadStart, "重读规则的那一段没有找到结尾的依赖数组");
  const reloadCloseEnd = lines.findIndex((l, i) => i >= reloadClose && l.includes("]);"));
  assert.ok(reloadCloseEnd >= reloadClose, "重读规则的依赖数组没有找到收尾 ]);");
  const reloadDeps = lines.slice(reloadClose, reloadCloseEnd + 1).map(l => l.trim()).join(" ");
  assert.match(reloadDeps, /\bstage\b/, "重读规则的依赖数组里必须有 stage（选中阶段后才会触发重读）");
  const reloadBody = lines.slice(reloadStart, reloadClose + 1).join("\n");
  assert.ok(reloadBody.includes("setLoading(false)"), "重读规则结束时必须停下读取标记");
  const reloadEffectAt = lineOf("useEffect(() => { void reload(); }, [reload]);", "跟着 stage 变化重读规则的副作用");
  assert.ok(reloadEffectAt > reloadCloseEnd, "重读规则的副作用写在重读函数定义之后");
});

test("出错块里的按钮叫「刷新」，调的是这个函数", () => {
  const buttonAt = lineOf(BUTTON, "出错块里的按钮");
  assert.ok(buttonAt > lineOf(RETRY, "「刷新」的处理函数"), "先定义，后使用");
  // 改之前的样子：按钮只重读规则——阶段列表没取到时那样点了没反应
  assert.ok(!lines.some(l => l.includes("onClick={() => void reload()}")), "出错块里的按钮不能只重读规则");
});
