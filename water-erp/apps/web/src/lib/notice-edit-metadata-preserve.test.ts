import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 公告编辑面与编写向导的匹配（2026-12-08）：/notice/[id] 编辑保存此前按 TYPE_META 白名单
 * 重建 metadata，后端 update 整体覆盖——中标公告编辑一次即丢 bidder2/3（第二三名）、
 * bidderPriceMode（折扣比例）、bidderNWinner（中标标记）、winCandidates（候选名单+winners）、
 * sunshinePublish（阳光同步快照，SCM0005 基础信息核对的来源）、sunshinePushResult（推送留痕）
 * 等系统键。现基底改为原 metadata 整体沿用：表单键以表单为准（清空=删键），表单外键原样保留。
 */

const page = stripComments(
  readFileSync(new URL("../app/(main)/notice/[id]/page.tsx", import.meta.url), "utf8"),
);

test("编辑保存：metadata 基底=原值整体沿用，表单键覆盖（可清空），表单外键保留", () => {
  assert.ok(
    page.includes("const meta: Record<string, any> = { ...(((ann.metadata || {}) as Record<string, any>)) };"),
    "基底为原 metadata",
  );
  assert.ok(
    page.includes("if (metadata[f.key]?.trim()) meta[f.key] = metadata[f.key].trim();\n      else delete meta[f.key];"),
    "表单键：有值覆盖、空值删键（清空语义保留）",
  );
});

test("中标公告编辑面：结构化边界提示——候选行/中标标记/公示列的调整引导回定标发布向导", () => {
  assert.ok(page.includes("type === 'WIN_BID_NOTICE' && ("), "提示条仅中标公告渲染");
  assert.ok(page.includes("请从项目管理重新发布"), "引导文案");
});
