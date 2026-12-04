import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * 首页公告区读取失败、手上又没有数据时，显示的是出错块（「公告加载失败」＋「刷新」），不是空态（2026-12-04）。
 * 这是 136n 走查时碰到的存量问题：空态那一支排在出错那一支前面，而出错那一支永远走不到——
 * 公告读取失败时页面按「暂无公告」显示，「公告加载失败」和那个「刷新」按钮成了死代码。
 * 页面本身带路由和接口，跑不了行为测试，用「读源码、按分支钉」守着。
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

const lines = stripComments(readFileSync(new URL("../app/home-client.tsx", import.meta.url), "utf8")).split("\n");

/** 源码里去掉首尾空白后等于给定文字的行号（0 起）；从第 from 行起找，找不到返回 -1 */
function lineOf(text: string, from = 0): number {
  return lines.findIndex((l, i) => i >= from && l.trim() === text);
}

/** 公告区那一段条件链的五个分支开头，按先后顺序（每一行都是源码里去掉缩进以后的整行） */
const BRANCHES = [
  // 空态：读完了、没出错、这个分类下没有公告。必须要求「没有出错」——读取失败时手上也没有数据，只看「没有数据」会走到这里
  "{currentAnnounce && !featuredItem && !announcementsLoading && !announcementsError ? (",
  ") : currentAnnounce && featuredItem ? (",
  ") : announcementsLoading ? (",
  ") : announcementsError ? (",
  ") : (",
];

/**
 * 五个分支开头各自在源码里的行号。第一个开头只许出现一次；其后每个都取上一个之后最先出现的那一行
 * （末尾那个「) : (」在别处也有，只认紧跟在出错那一支后面的）
 */
function branchLines(): number[] {
  const at: number[] = [];
  BRANCHES.forEach((opening, i) => {
    const found = lineOf(opening, i === 0 ? 0 : at[i - 1] + 1);
    assert.ok(found >= 0, `公告区的条件链里找不到第 ${i + 1} 个分支的开头（写法或条件变了）：${opening}`);
    if (i === 0) assert.equal(lineOf(opening, found + 1), -1, `这一行在源码里不止一处：${opening}`);
    at.push(found);
  });
  return at;
}

test("公告区的条件链：空态那一支要求「没有出错」，出错那一支排在它后面，中间没有多插别的分支", () => {
  // 五个开头按先后都找得到才过：空态那一支少了「没有出错」这个条件、或出错那一支挪到了它前面，这里就红
  const at = branchLines();
  // 中间几段里不许再插新的三元分支把出错态提前截走（featured 分支内部只有一行已下线/正常的 `) : (`，不带条件 `? (`）
  for (const [name, from, to, re] of [
    ["空态与列表之间", at[0] + 1, at[1], /^\)\s*:/],
    ["列表与加载中之间", at[1] + 1, at[2], /^\)\s*:\s*.*\?\s*\($/],
    ["加载中与出错之间", at[2] + 1, at[3], /^\)\s*:/],
    ["出错与兜底之间", at[3] + 1, at[4], /^\)\s*:/],
  ] as const) {
    const extra = lines.slice(from, to).filter(l => re.test(l.trim()));
    assert.deepEqual(extra, [], `${name}多了未预期的条件分支：${extra.join(" | ")}`);
  }
});

test("空态那一支写的是「暂无公告」；出错那一支写的是「公告加载失败」和「刷新」", () => {
  const at = branchLines();
  const emptyBlock = lines.slice(at[0], at[1]).join("\n");
  assert.ok(emptyBlock.includes("暂无公告"), "空态那一支里是「暂无公告」");
  assert.ok(!emptyBlock.includes("公告加载失败"), "空态那一支里不该有出错的话");
  const errorBlock = lines.slice(at[3], at[4]).join("\n");
  assert.ok(errorBlock.includes("<span>公告加载失败</span>"), "出错那一支里是「公告加载失败」");
  assert.ok(
    errorBlock.includes('<button onClick={loadAnnouncements} className="neu-btn-soft">刷新</button>'),
    "出错那一支里的按钮叫「刷新」，点了重新取公告",
  );
});
