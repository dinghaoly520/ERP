import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { ANNOUNCEMENT_TYPE_META, extractDeadline, withAddendumTimeFallback } from "./announcements.ts";
// @ts-expect-error 同上
import { stripComments } from "./__tests__/helpers/strip-comments.ts";

/**
 * 补遗公告的「开标时间／递交截止」两行在公开详情页显示得出来（2026-12-08）。
 * 补遗的关键信息表读 openTime/deadline；存量补遗（调整开标时间的那一轨）只带
 * newOpenTime/newDeadline，不归一这两行就整行不见了（空值的行不显示）。供应商门户详情页、
 * 采购管理工作台公告详情都有这一步归一，公开详情页漏了。
 */

const LEGACY = {
  projectCode: "SJY-TP-2026102001",
  changes: "开标时间调整",
  newOpenTime: "2026-11-20T09:30:00+08:00",
  newDeadline: "2026-11-20T09:20:00+08:00",
};

test("存量补遗只带旧键：openTime/deadline 由对应的旧键补上，旧键原样保留", () => {
  const out = withAddendumTimeFallback("ADDENDUM", { ...LEGACY });
  assert.equal(out.openTime, LEGACY.newOpenTime);
  assert.equal(out.deadline, LEGACY.newDeadline);
  assert.equal(out.newOpenTime, LEGACY.newOpenTime);
  assert.equal(out.newDeadline, LEGACY.newDeadline);
  assert.equal(out.changes, "开标时间调整");
});

test("新版补遗带 openTime/deadline：以这两项为准，不被旧键顶掉", () => {
  const out = withAddendumTimeFallback("ADDENDUM", {
    ...LEGACY,
    openTime: "2026-11-27T09:30:00+08:00",
    deadline: "2026-11-27T09:20:00+08:00",
  });
  assert.equal(out.openTime, "2026-11-27T09:30:00+08:00");
  assert.equal(out.deadline, "2026-11-27T09:20:00+08:00");
});

test("只缺一项就只补那一项", () => {
  const out = withAddendumTimeFallback("ADDENDUM", {
    openTime: "2026-11-27T09:30:00+08:00",
    newDeadline: "2026-11-27T09:20:00+08:00",
  });
  assert.equal(out.deadline, "2026-11-27T09:20:00+08:00");
  assert.equal(out.openTime, "2026-11-27T09:30:00+08:00");
});

test("openTime/deadline 是空串或 null：同样由对应的旧键补上", () => {
  const emptyStr = withAddendumTimeFallback("ADDENDUM", {
    ...LEGACY,
    openTime: "",
    deadline: "",
  });
  assert.equal(emptyStr.openTime, LEGACY.newOpenTime);
  assert.equal(emptyStr.deadline, LEGACY.newDeadline);

  const nulled = withAddendumTimeFallback("ADDENDUM", {
    ...LEGACY,
    openTime: null,
    deadline: null,
  });
  assert.equal(nulled.openTime, LEGACY.newOpenTime);
  assert.equal(nulled.deadline, LEGACY.newDeadline);
});

test("首页轮播卡的截止日期提取：存量补遗回退 newDeadline，非补遗不读旧键", () => {
  assert.equal(
    extractDeadline({ type: "ADDENDUM", metadata: { newDeadline: "2026-10-31T09:47:00+08:00" } }),
    "2026-10-31",
  );
  assert.equal(
    extractDeadline({
      type: "ADDENDUM",
      metadata: { deadline: "2026-11-27T09:20:00+08:00", newDeadline: "2026-10-31T09:47:00+08:00" },
    }),
    "2026-11-27",
  );
  assert.equal(
    extractDeadline({ type: "CHANGE_NOTICE", metadata: { newDeadline: "2026-10-31T09:47:00+08:00" } }),
    "",
  );
});

test("两项都没有：不凭空造值（页面不显示空行，也不显示「待定」）", () => {
  const out = withAddendumTimeFallback("ADDENDUM", { changes: "澄清一处表述" });
  assert.equal("openTime" in out, false);
  assert.equal("deadline" in out, false);
});

test("不是补遗公告：原样返回同一个对象，不读旧键", () => {
  const meta = { ...LEGACY };
  assert.equal(withAddendumTimeFallback("CHANGE_NOTICE", meta), meta);
  assert.equal(withAddendumTimeFallback("CHANGE_NOTICE", meta).openTime, undefined);
});

test("不改传入的对象", () => {
  const meta = { ...LEGACY };
  withAddendumTimeFallback("ADDENDUM", meta);
  assert.equal("openTime" in meta, false);
  assert.equal("deadline" in meta, false);
});

test("存量补遗经归一后，公开详情页的补遗字段表滤得出开标时间/投标截止时间两行", () => {
  const meta = withAddendumTimeFallback("ADDENDUM", { ...LEGACY });
  const shown = ANNOUNCEMENT_TYPE_META.ADDENDUM.filter((f) => f.key !== "projectCode" && meta[f.key]).map((f) => f.key);
  assert.deepEqual(shown, ["changes", "openTime", "deadline"]);
});

const pageSrc = stripComments(
  readFileSync(new URL("../app/announcements/[id]/page.tsx", import.meta.url), "utf8"),
);

test("公开详情页：关键信息从归一后的元数据取——页面上只有这一个 meta，且由归一函数得出", () => {
  // 页面里名叫 meta 的绑定只能有一处（另起一处读原始元数据就绕过了归一）
  const bindings = pageSrc.match(/\b(?:const|let|var)\s+meta\b/g) ?? [];
  assert.equal(bindings.length, 1, "详情页里 meta 只绑定一次");
  // 这一处绑定是归一函数的调用结果
  assert.ok(
    /const meta = withAddendumTimeFallback\(\s*item\.type,\s*item\.metadata \|\| \{\}\s*,?\s*\);/.test(pageSrc),
    "meta 由 withAddendumTimeFallback(item.type, item.metadata || {}) 得出",
  );
});

test("公开详情页：字段表与取值渲染都读归一后的 meta，不再在关键信息区块内裸读 item.metadata", () => {
  // 读字段表的那条语句必须同时读 meta——字段表挪去读别的对象，归一就不起作用了
  const stmts = pageSrc.split(";").filter((s) => s.includes("ANNOUNCEMENT_TYPE_META["));
  assert.equal(stmts.length, 1, "详情页里只在这一处读字段表");
  assert.ok(stmts[0].includes("meta["), "读字段表的那条语句读的是 meta");
  // 渲染芯片值与多行字段时同样从 meta 取，不在关键信息区块内绕过归一去读 item.metadata
  const blockMatch = pageSrc.match(
    /const meta = withAddendumTimeFallback\([\s\S]*?\);([\s\S]*?)\}\)\(\)\}/,
  );
  assert.ok(blockMatch, "详情页应包含关键信息渲染区块");
  const blockBody = blockMatch[1];
  assert.match(blockBody, /formatMetaValue\(\s*f,\s*meta\[f\.key\]\s*\)/);
  assert.doesNotMatch(blockBody, /\bitem\.metadata\b/, "关键信息区块内不得再直接读 item.metadata");
});
