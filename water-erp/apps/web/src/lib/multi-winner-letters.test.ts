import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 多家中标前端接线（2026-12-08，spec docs/superpowers/specs/2026-12-08-multi-winner-design）：
 * 定标事实=winner 集合（可多行）——通知书每家一份、公示发出面逐家、阳光核对显示全集；
 * winner 语义的读端不得再裸查 rank===1&&recommended（兼容回退除外，须带 fallback 注释）。
 */

const read = (p: string) =>
  stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));

const letterDialog = read("../components/tender-write/notification-letter-dialog.tsx");
const bidConfirm = read("../components/projects/bid-confirm-panel.tsx");
const sunshineDialog = read("../components/projects/sunshine-award-result.tsx");
const bidApi = read("../lib/api/bid.ts");

test("通知书制作：中标人下拉（有集合即出、单家亦显）——选中回填中标人名称/金额（大小写）；发布闸按 winner 集合匹配", () => {
  assert.ok(letterDialog.includes("winnerOptions.length > 0"), "选择器渲染条件（有集合即出、单家亦显）");
  assert.ok(letterDialog.includes("const pickWinner = ("), "选家回填函数");
  assert.ok(
    letterDialog.includes("winnerSet.find(w => w.supplierName === draft.winnerName.trim())"),
    "发布按名称在集合内匹配",
  );
  assert.ok(
    letterDialog.includes("filter(r => r.winner).sort((a, b) => a.rank - b.rank)"),
    "winner 集合按名次序",
  );
});

test("公示发出面（开标确认 PublicityBanner）：多家逐家一份（各家独立文件与发出按钮）；单家路径 winner 优先、rank1 仅作兼容回退", () => {
  assert.ok(bidConfirm.includes("winnerRows.length >= 2 && !readOnly"), "多家逐家发出块");
  assert.ok(bidConfirm.includes("const deliverOne = async ("), "逐家发出函数");
  assert.ok(
    bidConfirm.includes("find(r => r.winner)\n      ?? (detail?.evaluationResults ?? []).find(r => r.rank === 1 && r.recommended)"),
    "单家路径 winner 优先 + rank1 回退",
  );
});

test("阳光核对：中标人 Fact 显示全集（顿号连接）；状态类型带 winners", () => {
  assert.ok(
    sunshineDialog.includes("(status.winners ?? (winner ? [winner] : [])).map((w) => w.supplierName).join('、')"),
    "中标人全集显示",
  );
  assert.ok(bidApi.includes("winners?: Array<{ supplierId: string; supplierName: string; bidPrice?: number }>"), "公示状态 winners 类型");
  assert.ok(bidApi.includes("winners?: Array<{ supplierName: string; creditCode: string | null; winningAmount: number | null }> | null"), "阳光状态 winners 类型");
});

test("winner 语义读端清零：rank===1&&recommended 裸查只许出现在兼容回退处（带 fallback 注释）", () => {
  // bid-confirm-panel：恰 2 处（winnerRows 兼容回退 + 单家路径回退），均跟随 r.winner 主判
  const bcHits = bidConfirm.split("rank === 1 && r.recommended").length - 1;
  assert.equal(bcHits, 2, "bid-confirm-panel 只剩两处兼容回退");
  assert.ok(bidConfirm.includes("const legacy ="), "winnerRows 的兼容回退具名");
  // 通知书弹窗：零裸查（winner 集合直读）
  assert.ok(!letterDialog.includes("rank === 1 && r.recommended"), "通知书弹窗零裸查");
});
