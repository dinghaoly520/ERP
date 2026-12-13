import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 定标产物回传步骤（2026-12-10 用户裁定）：项目管理定标步骤发布中标公告与中标通知书，
 * 生成的文件直接上传到 AWARD_DECISION 阶段附件（按当前轮）。通知书制作弹窗本就回传
 * （NotificationLetterDialog 3.5）；本批补齐：①公告向导 winning_bid 挂 AWARD_DECISION
 * （其余类别维持 PUBLIC_ANNOUNCEMENT）；②开标确认面板通知书发出（单家/多家）同口径回传。
 */
const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));

const wizard = read("../components/projects/announcement-publish-wizard.tsx");
const panel = read("../components/projects/bid-confirm-panel.tsx");
const letter = read("../components/tender-write/notification-letter-dialog.tsx");

test("公告向导：中标公告挂 AWARD_DECISION（按当前轮）；其余类别维持 PUBLIC_ANNOUNCEMENT", () => {
  assert.ok(wizard.includes("const targetStage = category === 'winning_bid' ? 'AWARD_DECISION' : 'PUBLIC_ANNOUNCEMENT';"));
  assert.ok(wizard.includes("const targetRound = category === 'winning_bid' ? (project!.currentRound ?? 1) : undefined;"));
});

test("开标确认面板：通知书发出（单家 handleDeliver / 多家 deliverOne）后回传 AWARD_DECISION", () => {
  assert.ok(panel.includes("const attachToAwardStage = async (file: File, supplierName: string)"));
  assert.ok(panel.includes("await attachToAwardStage(letterFile!, winner.supplierName);"), "单家发出后回传");
  assert.ok(panel.includes("await attachToAwardStage(file, w.supplierName);"), "多家逐家发出后回传");
  assert.ok(panel.includes("uploadProjectStageAttachment(pmProject.id, 'AWARD_DECISION', file, pmProject.currentRound)"));
  assert.ok(panel.includes("pmProject={project ? { id: project.id, currentRound: project.currentRound ?? 1 } : null}"), "banner 接 PMI 项目上下文");
});

test("通知书制作弹窗（既有）：发布即回传 AWARD_DECISION——三路齐备", () => {
  assert.ok(letter.includes("uploadProjectStageAttachment(project.id, 'AWARD_DECISION', file, p.currentRound ?? 1)"));
});
