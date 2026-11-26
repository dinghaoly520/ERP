import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const pm = readFileSync(resolve("src/lib/api/project-management.ts"), "utf8");
const announcement = readFileSync(resolve("src/lib/api/announcement.ts"), "utf8");
const editor = readFileSync(resolve("src/components/projects/tender-file-editor-modal.tsx"), "utf8");

/** 取 name 到下一个顶层声明之间的源码 */
const decl = (src: string, name: string) => {
  const from = src.indexOf(name);
  assert.notEqual(from, -1, `找不到 ${name}`);
  const next = src.indexOf("\nexport ", from + name.length);
  return src.slice(from, next === -1 ? undefined : next);
};

test("parseJsonResponse 统一经 parseJsonWithPending", () => {
  assert.match(decl(pm, "async function parseJsonResponse"), /parseJsonWithPending/);
});
test("两个带文件上传的提取封装都经 resolvePending", () => {
  assert.match(decl(pm, "export async function extractInitiationFields"), /resolvePending\(/);
  assert.match(decl(pm, "export async function extractDemandFields"), /resolvePending\(/);
});
test("上传结果类型带处理中与失败字段", () => {
  assert.match(pm, /extractedPending\?: boolean;\s*extractedFailed\?: boolean;\s*pendingJobId\?: string;/);
});
test("公告字段解析经 resolvePending", () => {
  assert.match(decl(announcement, "export function parseAnnouncementFields"), /resolvePending\(/);
});
test("附件 AI 润色的两处直接调用都经 postJsonWithPending", () => {
  assert.equal((editor.match(/postJsonWithPending</g) ?? []).length, 2);
  assert.equal((editor.match(/attachment-ai-polish`/g) ?? []).length, 2);
});
