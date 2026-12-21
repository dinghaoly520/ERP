import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/** 通知书中标人选择化＋批量连发＋公告优先带入（spec 2026-12-21-notification-letter-winner-select-design）
 *  的读源码绊线。 */
const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));
const dialog = read("../components/tender-write/notification-letter-dialog.tsx");

test("公告优先链：loadWinnerOptions 先 getPublicityStatus（winners），回退评标结果 filter(winner)", () => {
  assert.ok(dialog.includes("const loadWinnerOptions = async"), "函数存在");
  assert.ok(/loadWinnerOptions[\s\S]{0,600}getPublicityStatus/.test(dialog), "先读公示状态（公告公示口径 winners）");
  assert.ok(/loadWinnerOptions[\s\S]{0,1200}evaluationResults[\s\S]{0,200}filter\(\(r\) => r\.winner\)/.test(dialog), "回退评标结果 winner 过滤");
});
