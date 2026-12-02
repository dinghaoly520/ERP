import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveAssistGate } from "../assist-gate.ts";

test("旧结果（没有 pending、pass 为空）：各标志与改造前逐个相同", () => {   // Review Focus 5
  const flags = (qualificationStatus: string, starredResponse: { allMet: boolean } | undefined) => {
    const g = deriveAssistGate({ qualificationStatus, starredResponse });
    return [g.qualOk, g.qualFail, g.responsiveOk, g.responsiveFail, g.allOk, g.anyFail, g.pendingVerdictCount];
  };
  assert.deepEqual(flags("通过", { allMet: true }), [true, false, true, false, true, false, 0]);
  assert.deepEqual(flags("通过", { allMet: false }), [true, false, false, true, false, true, 0]);
  assert.deepEqual(flags("不通过", { allMet: true }), [false, true, true, false, false, true, 0]);
  assert.deepEqual(flags("待审查", undefined), [false, false, false, false, false, false, 0]);
  assert.deepEqual(flags("通过", undefined), [true, false, false, false, false, false, 0]);
});

test("★条款需人工核对：响应性不算过也不算败，清单原样带出", () => {
  const g = deriveAssistGate({ qualificationStatus: "通过", starredResponse: { allMet: true, unmet: [], pending: ["★条款一", "★条款二"] } });
  assert.deepEqual([g.responsiveOk, g.responsiveFail, g.allOk, g.anyFail, g.pendingStarred], [false, false, false, false, ["★条款一", "★条款二"]]);
});

test("审查项待核对：所在的那一道门不算过；计数只算资格、响应两类", () => {
  const g = deriveAssistGate({
    qualificationStatus: "通过",
    starredResponse: { allMet: true, unmet: [] },
    scoreItems: [
      { scoreItemId: "a", category: "QUALIFICATION", name: "资格性审查", score: 0, maxScore: 0, pass: null },
      { scoreItemId: "b", category: "TECHNICAL", name: "技术", score: 10, maxScore: 20, pass: null },
      { scoreItemId: "c", category: "RESPONSIVE", name: "符合性审查", score: 0, maxScore: 0 },
    ],
  });
  assert.deepEqual([g.qualOk, g.responsiveOk, g.pendingVerdictCount, g.allOk], [false, true, 1, false]);
});
