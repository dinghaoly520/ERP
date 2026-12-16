import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../api";
import type { QualificationClauseCheckResult } from "../api/bid";
import {
  allClausesChecked,
  buildClauseAcks,
  clauseCheckById,
  clauseFlagClass,
  loadIntentClauses,
} from "../bid-intent-clauses";

/**
 * 拟参与两阶段确认里不依赖页面的判定（2026-12-11 资格条款流）。
 * 弹窗怎么流转另按源码核对（bid-intent-clause-flow.test.ts）。
 */

test("allClausesChecked：每一条都勾了才 true——多勾的、不在清单里的编号不算数", () => {
  const clauses = [{ id: "q1" }, { id: "q2" }];
  assert.equal(allClausesChecked(clauses, new Set(["q1"])), false, "漏一条");
  assert.equal(allClausesChecked(clauses, new Set(["q1", "q2"])), true);
  assert.equal(
    allClausesChecked(clauses, new Set(["q1", "q9"])),
    false,
    "勾够两条，但有一条不是清单里的——与后端「逐条全覆盖」同一把尺",
  );
  assert.equal(allClausesChecked([], new Set()), false, "无条款不该走到这（外层直发），防御 false");
});

test("clauseFlagClass：只有「不符合」标红；待核实、符合、没有结论都不标（裁定 7）", () => {
  assert.equal(clauseFlagClass("不符合"), "is-failed");
  assert.equal(clauseFlagClass("待核实"), "");
  assert.equal(clauseFlagClass("符合"), "");
  assert.equal(clauseFlagClass(undefined), "");
});

test("buildClauseAcks：全部勾选的快照，有检验结论的带上结论", () => {
  const clauses = [{ id: "q1" }, { id: "q2" }];
  const check: QualificationClauseCheckResult = {
    degraded: false,
    results: [{ clauseId: "q1", status: "不符合", note: "未提供安全生产许可证" }],
  };
  assert.deepEqual(buildClauseAcks(clauses, check), [
    { clauseId: "q1", checked: true, aiStatus: "不符合" },
    { clauseId: "q2", checked: true },
  ]);
});

test("buildClauseAcks：没检验、检验降级——勾选照常逐条全带，只是不带检验结论（裁定 4）", () => {
  const clauses = [{ id: "q1" }, { id: "q2" }];
  const expected = [
    { clauseId: "q1", checked: true },
    { clauseId: "q2", checked: true },
  ];
  assert.deepEqual(buildClauseAcks(clauses, null), expected, "检验还没回来就确认");
  assert.deepEqual(
    buildClauseAcks(clauses, { degraded: true, reason: "AI 检验暂不可用，请自行逐条核对" }),
    expected,
    "检验降级",
  );
});

test("clauseCheckById：结论按条款编号取；没检验、检验降级回 null（不标任何色）", () => {
  const check: QualificationClauseCheckResult = {
    degraded: false,
    results: [{ clauseId: "q1", status: "待核实", note: "资料里看不到业绩" }],
  };
  const byId = clauseCheckById(check);
  assert.equal(byId?.get("q1")?.status, "待核实");
  assert.equal(byId?.get("q1")?.note, "资料里看不到业绩");
  assert.equal(byId?.get("q2"), undefined, "没有结论的条款不替它编一条");
  assert.equal(clauseCheckById(null), null, "没检验");
  assert.equal(clauseCheckById({ degraded: true, reason: "x" }), null, "检验降级");
});

test("loadIntentClauses：读到条款回清单；公告没带、响应里没有条款都回空", async () => {
  const clauses = [{ id: "q1", content: "具备独立法人资格", orderIndex: 0 }];
  assert.deepEqual(await loadIntentClauses(async () => ({ announcementId: "ann-1", clauses })), clauses);
  assert.deepEqual(await loadIntentClauses(async () => ({ announcementId: null, clauses: [] })), []);
  assert.deepEqual(await loadIntentClauses(async () => ({})), [], "响应不成约定形状，按没带条款");
  assert.deepEqual(await loadIntentClauses(async () => null), []);
});

test("loadIntentClauses：接口没有这一项（404 / 405——门户先于接口上线、接口回退）按公告没带条款走，回空", async () => {
  // 只看状态码，不看业务码：接口没有这一项时，回的是路由层的 404（生产经边缘还可能是一页说明）。
  // 项目不存在也是 404，同样放行——放行后去调确认接口，由它把「项目不存在」说出来，结果一样
  assert.deepEqual(await loadIntentClauses(async () => { throw new ApiError(404, "NOT_FOUND", "请求的资源不存在或已被删除"); }), []);
  assert.deepEqual(await loadIntentClauses(async () => { throw new ApiError(404, "NOT_FOUND", "项目不存在"); }), []);
  assert.deepEqual(await loadIntentClauses(async () => { throw new ApiError(405, "METHOD_NOT_ALLOWED", "请求失败 (405)"); }), []);
});

test("loadIntentClauses：其余读不到原样抛出——调用方留在这一步，不悄悄按没带条款放行", async () => {
  // 项目不可见、断网、服务端出错、响应不成接口错误，都照常当作读不到
  const denied = new ApiError(403, "COMPANY_SCOPE_FORBIDDEN", "无权访问");
  await assert.rejects(loadIntentClauses(async () => { throw denied; }), (e: unknown) => e === denied);
  const offline = new ApiError(0, "NETWORK_ERROR", "网络异常或请求超时，请检查网络");
  await assert.rejects(loadIntentClauses(async () => { throw offline; }), (e: unknown) => e === offline);
  const broken = new ApiError(500, "INTERNAL", "服务器错误");
  await assert.rejects(loadIntentClauses(async () => { throw broken; }), (e: unknown) => e === broken);
  await assert.rejects(loadIntentClauses(async () => { throw new SyntaxError("Unexpected token <"); }), SyntaxError);
});
