import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deriveAssistGate, showSystemInvalidMark } from "../assist-gate.ts";

const readSource = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

test("系统已标记废标：系统标了、AI 自己也判了不通过 → 显示标签", () => {
  assert.equal(showSystemInvalidMark("不通过", true), true);
});

test("AI 没判不通过的不显示标签（即使系统已标记废标）：通过、待审查、pending、没有结论", () => {
  for (const qualificationStatus of ["通过", "待审查", "pending", undefined, null]) {
    assert.equal(showSystemInvalidMark(qualificationStatus, true), false);
  }
});

test("系统没有标记废标的不显示标签（即使 AI 判了不通过）：标记为 false、空、缺失", () => {
  for (const systemMarkedInvalid of [false, null, undefined]) {
    assert.equal(showSystemInvalidMark("不通过", systemMarkedInvalid), false);
  }
});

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

// 下面两条读源码、不看渲染（门户的单测跑不了组件）。上面的用例管显示条件算得对不对；
// 这两条管两件事：系统有没有标记废标这件事从哪来，以及算对了的结果有没有被页面用上。
test("「系统有没有标记废标」取自评标页实时维护的废标名单，一路传到合规门横幅与对比表（读源码守接线）", () => {
  const page = readSource("../../app/(app)/evaluate/[id]/page.tsx");
  const panel = readSource("../../components/evaluate/assist/assist-panel.tsx");
  // 面板属性里有箭头函数（=> 带大于号），所以界限用「不到结束标签」而不是「不含大于号」
  assert.match(page, /<AssistPanel\s(?:(?!\/>)[\s\S])*\binvalidSupplierIds=\{invalidSupplierIds\}/, "评标页没有把实时废标名单传给辅助评标面板");
  assert.match(panel, /<GateLayer\s[^>]*\bsystemMarkedInvalid=\{invalidSupplierIds\.has\(activeSupplier\)\}/, "面板没有把当前供应商是否已被标记废标传给合规门横幅");
  assert.match(panel, /<CrossBidderLayer\s[^>]*\binvalidSupplierIds=\{invalidSupplierIds\}/, "面板没有把实时废标名单传给对比表");
});

test("合规门横幅、跨供应商对比表都把标签接在显示条件上（读源码守接线）", () => {
  for (const file of ["gate-layer.tsx", "cross-bidder-layer.tsx"]) {
    const src = readSource(`../../components/evaluate/assist/${file}`);
    assert.match(
      src,
      /showSystemInvalidMark\([^\n]*\)\s*&&\s*\(\s*<span\b[^>]*>\s*系统已标记废标\s*<\/span>/,
      `${file} 里「系统已标记废标」没有接在 showSystemInvalidMark 的显示条件上`,
    );
  }
});
