import test from "node:test";
import assert from "node:assert/strict";

import { INQUIRY_PURCHASE_SECTIONS, createEmptyInquiryPurchaseDraft } from "./templates";
import { buildTenderSectionProgress, tenderSectionPrereq } from "./progress";
import type { ScoringStandardSnapshot } from "@water-erp/shared";
import type { ReadyTenderDraft, TenderSectionConfig } from "@/lib/types/tender-write";

/** 终审 3-1（评分标准一体化）：项目弹窗 live 挂载下评分标准直连权威 BidScoreItem、草稿
 *  scoringItems 永不被写——评分字段改由 overrides.scoringFilled 判定（与字段卡芯片「live 恒绿」
 *  同口径）；不传 overrides 时按草稿快照判定，默认行为不变。 */

type Progress = ReturnType<typeof buildTenderSectionProgress>;

const evalOf = (progress: Progress) => progress.find((p) => p.key === "evaluation")!;
const allComplete = (progress: Progress) =>
  progress.every((p) => p.state === "completed" || p.state === "active-complete");

const SCORING_SNAPSHOT: ScoringStandardSnapshot = {
  items: [{ category: "TECHNICAL", name: "技术方案", maxScore: 40, points: [] }],
};

/** 把除评分字段外的所有字段按 progress.ts 的判定口径填成「已填」（select 取首项、复合/开关取
 *  「无/不接受」类类型值、报价走文字模式），使评分章节成为唯一可空字段。 */
function fillAllNonScoring(sections: TenderSectionConfig[], draft: Record<string, unknown>): ReadyTenderDraft {
  const d: Record<string, unknown> = { ...draft };
  for (const sec of sections) {
    for (const f of sec.fields) {
      if (f.scoring) continue;
      if (f.select) { d[f.key] = f.select.options[0]?.value ?? ""; continue; }
      if (f.composite) {
        const typeValue =
          f.composite.typeOptions.find((o) => ["none", "reject"].includes(o.value))?.value ?? f.composite.typeOptions[0]?.value ?? "";
        d[f.composite.typeKey] = typeValue;
        d[f.key] = "x";
        continue;
      }
      if (f.toggle) {
        if (f.typeKey) d[f.typeKey] = "yes";
        else d[f.key] = f.toggle.yesValue;
        continue;
      }
      if (f.quotationType) { d.quotationLetterType = "text"; d[f.key] = "报价文本"; continue; }
      d[f.key] = "3";
    }
  }
  return d as ReadyTenderDraft;
}

test("不传 overrides：评分字段按草稿快照判定（空→未填，有名称非空项→已填）", () => {
  const empty = createEmptyInquiryPurchaseDraft();
  assert.equal(evalOf(buildTenderSectionProgress(INQUIRY_PURCHASE_SECTIONS, empty, "evaluation")).state, "active-missing");

  const filled = { ...empty, scoringItems: SCORING_SNAPSHOT };
  const p = evalOf(buildTenderSectionProgress(INQUIRY_PURCHASE_SECTIONS, filled, "evaluation"));
  assert.equal(p.state, "active-complete");
  assert.equal(p.filledFields, 1);
  assert.equal(p.missingFields, 0);
});

test("live 口径：其余章节全填而草稿无评分项——不传 overrides 不完整，scoringFilled:true 视为已填", () => {
  const draft = fillAllNonScoring(INQUIRY_PURCHASE_SECTIONS, createEmptyInquiryPurchaseDraft());

  const without = buildTenderSectionProgress(INQUIRY_PURCHASE_SECTIONS, draft, "cover");
  assert.equal(evalOf(without).state, "idle");
  assert.equal(allComplete(without), false, "弹窗「采购文件审查」入口的 isDraftComplete 口径");

  const withOverride = buildTenderSectionProgress(INQUIRY_PURCHASE_SECTIONS, draft, "cover", { scoringFilled: true });
  assert.equal(evalOf(withOverride).state, "completed");
  assert.equal(evalOf(withOverride).filledFields, 1);
  assert.equal(allComplete(withOverride), true);
});

test("overrides.scoringFilled 显式 false 不回落快照判定（?? 语义）", () => {
  const filled = { ...createEmptyInquiryPurchaseDraft(), scoringItems: SCORING_SNAPSHOT };
  const p = evalOf(buildTenderSectionProgress(INQUIRY_PURCHASE_SECTIONS, filled, "evaluation", { scoringFilled: false }));
  assert.equal(p.state, "active-missing");
  assert.equal(p.filledFields, 0);
});

test("overrides 只作用于评分字段：其余章节进度逐项不变", () => {
  const empty = createEmptyInquiryPurchaseDraft();
  const base = buildTenderSectionProgress(INQUIRY_PURCHASE_SECTIONS, empty, "cover");
  const over = buildTenderSectionProgress(INQUIRY_PURCHASE_SECTIONS, empty, "cover", { scoringFilled: true });
  assert.deepEqual(
    over.filter((p) => p.key !== "evaluation"),
    base.filter((p) => p.key !== "evaluation"),
  );
});

test("tenderSectionPrereq：evaluation 自身进度不参与解锁（签名无 overrides，前章未填即锁）", () => {
  const empty = createEmptyInquiryPurchaseDraft();
  const gate = tenderSectionPrereq(INQUIRY_PURCHASE_SECTIONS, empty, "evaluation");
  assert.equal(gate.locked, true);
  assert.deepEqual(
    gate.missing.map((m) => m.key),
    ["cover", "invitation", "supplier", "requirements"],
  );

  const filled = fillAllNonScoring(INQUIRY_PURCHASE_SECTIONS, createEmptyInquiryPurchaseDraft());
  assert.deepEqual(tenderSectionPrereq(INQUIRY_PURCHASE_SECTIONS, filled, "evaluation"), { locked: false, missing: [] });
});
