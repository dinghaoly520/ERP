import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 定标文件落款公司接线（2026-12-08）：项目管理里编制中标公告/中标通知书时，
 * 落款（采购人）此前取「当前登录人公司」——采购中心经办账号全部归属设计院，
 * 为各需求公司编制文书时落款恒为设计院。项目绑定场景必须按「项目归属公司」
 * （PMI companyName 写时快照）落款，导出端同口径（后端按 pmiProjectId 解析）。
 * 组件带路由与接口跑不了行为测试，用「读源码」守着接线。
 */

function src(rel: string): string {
  return stripComments(readFileSync(new URL(rel, import.meta.url), "utf8"));
}

/** 某段代码在源码里的出现次数（逐行去首尾空白后整段相等、行号连续） */
function countBlock(source: string, block: string): number {
  const lines = source.split("\n");
  const want = block.split("\n").map((l) => l.trim());
  let hits = 0;
  for (let i = 0; i + want.length <= lines.length; i += 1) {
    if (want.every((w, k) => lines[i + k].trim() === w)) hits += 1;
  }
  return hits;
}

/** 单行（去首尾空白）在源码里的出现次数 */
function countLine(source: string, line: string): number {
  return source.split("\n").filter((l) => l.trim() === line).length;
}

test("公告编写弹窗：预览公司名项目归属优先于登录人公司", () => {
  const dialog = src("../components/tender-write/announcement-dialog.tsx");
  const hit = countBlock(
    dialog,
    `<AnnouncementPreviewDocument
                      tenderType={tenderType}
                      category={category!}
                      draft={draft}
                      companyName={project?.companyName?.trim() || companyName || undefined}`,
  );
  assert.equal(hit, 1, "预览传参应为 project?.companyName 优先、登录人公司兜底");
});

test("公告编写弹窗：导出载荷带 pmiProjectId（后端按项目归属解析落款）", () => {
  const dialog = src("../components/tender-write/announcement-dialog.tsx");
  const hits = countLine(dialog, "pmiProjectId: project?.id || undefined,");
  assert.equal(hits, 1, `导出载荷应携带 pmiProjectId（实为 ${hits} 处）`);
});

test("公告发布向导：两处 buildAnnouncement（预览+发布）都带 pmiProjectId", () => {
  const wizard = src("../components/projects/announcement-publish-wizard.tsx");
  const hits = countLine(wizard, "pmiProjectId: project?.id || undefined,");
  assert.equal(hits, 2, `向导两处 buildAnnouncement 都应携带 pmiProjectId（实为 ${hits} 处）`);
});

test("中标通知书弹窗：预览公司名项目归属优先，两处导出都带 pmiProjectId", () => {
  const dialog = src("../components/tender-write/notification-letter-dialog.tsx");
  const previewHit = countBlock(
    dialog,
    `<NotificationPreview draft={draft} companyName={(project as ProjectManagementItem | null)?.companyName?.trim() || companyName || undefined} />`,
  );
  assert.equal(previewHit, 1, "通知书预览传参应为项目归属公司优先");

  const exportHits = dialog
    .split("\n")
    .filter((l) => l.includes("await exportNotificationLetter(draft, { pmiProjectId: project?.id || undefined })")).length;
  assert.equal(exportHits, 2, `独立导出与发布链两处都应携带 pmiProjectId（实为 ${exportHits} 处）`);
});

test("接口包装层：三个导出/生成函数接受 pmiProjectId 并随请求体上送", () => {
  const api = src("./api/announcement.ts");
  assert.ok(
    /export async function exportAnnouncementDocument\(payload: \{[\s\S]*?pmiProjectId\?: string;[\s\S]*?\}\)/.test(api),
    "exportAnnouncementDocument 载荷应含可选 pmiProjectId",
  );
  assert.ok(
    /export async function buildAnnouncement\(payload: \{[\s\S]*?pmiProjectId\?: string;[\s\S]*?\}\)/.test(api),
    "buildAnnouncement 载荷应含可选 pmiProjectId",
  );
  assert.ok(
    /export async function exportNotificationLetter\([\s\S]*?pmiProjectId\?: string[\s\S]*?\)/.test(api),
    "exportNotificationLetter 应接受可选 pmiProjectId",
  );
  assert.ok(
    /JSON\.stringify\(\{ \.\.\.draft, pmiProjectId: opts\?\.pmiProjectId \}\)/.test(api),
    "exportNotificationLetter 请求体应并入 pmiProjectId",
  );
});
