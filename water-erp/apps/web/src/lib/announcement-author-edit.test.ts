import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 公告仅发布人可编辑（2026-12-08 用户裁定，spec 2026-12-08-announcement-author-only-edit）。
 * :3005 信息发布中心此前同公司任何人都能编辑他人公告——现在编辑面（正文/附件/采购文件/
 * AI 摘要/批量发布）仅发布人本人（authorId 空的存量公告仅 admin）；隐藏/下架/恢复/删除
 * 是治理动作维持全员（定时重复草稿处理流要求经办人能隐藏他人待发草稿）。页面带路由与
 * 接口跑不了行为测试，用读源码守着接线；后端 8 端点硬闸见 announcement-authorship.util.spec。
 */

const read = (p: string) =>
  stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));

const detailPage = read("../app/(main)/notice/[id]/page.tsx");
const listPage = read("../app/(main)/notice/page.tsx");
const apiTypes = read("../lib/api/announcement.ts");

test("详情页：取当前用户，「编辑」按钮按发布人收口（authorId 空 → 仅 admin）", () => {
  assert.ok(detailPage.includes("fetchCurrentUser"), "取当前用户");
  assert.ok(
    detailPage.includes("(ann.authorId == null ? me?.role === 'admin' : ann.authorId === me?.id)"),
    "编辑按钮条件含发布人判定",
  );
});

test("列表页：批量发布仅对本人公告生效，他人跳过并提示；批量隐藏不过滤（治理动作）", () => {
  assert.ok(listPage.includes("if (action === 'publish') {"), "过滤只在发布分支");
  assert.ok(
    listPage.includes("row.authorId == null ? me?.role === 'admin' : row.authorId === me?.id"),
    "本人判定（authorId 空 → admin 口径）",
  );
  assert.ok(
    listPage.includes("仅发布人本人可以发布"),
    "跳过时给出看得见的说明",
  );
  // 隐藏分支不过滤：runBatch 内不得对 hide 也套 authorId 判定
  const runBatchStart = listPage.indexOf("const runBatch = async (action:");
  const runBatchBody = listPage.slice(runBatchStart);
  assert.equal(
    runBatchBody.split("authorId").length - 1,
    2,
    "authorId 判定只出现在发布过滤一处（map 一处 + 判定一处），隐藏不套",
  );
});

test("前端类型：AnnouncementListItem 声明 authorId（get/list 全行返回已带）", () => {
  assert.ok(apiTypes.includes("authorId?: string | null;"));
});
