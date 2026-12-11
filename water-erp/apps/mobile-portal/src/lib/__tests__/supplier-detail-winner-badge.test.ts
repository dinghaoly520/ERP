import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { stripComments } from "./helpers/strip-comments.ts";

/**
 * 供应商详情弹层·参评项目徽标（票 81a，2026-12-10）：
 * 中标人判据＝评标结果的 winner 列（2026-12-08 多家中标裁定，可多行），
 * recommended 是「中标候选人」标记（默认办法前三名都有）——不得再把候选人
 * 写成「第一候选人」（候选人不只第一名），也不得把候选人当中标人。
 * 页面带路由与接口，跑不了行为测试，用读源码守着。
 */

const sheet = stripComments(readFileSync(new URL("../../components/m/supplier-detail-sheet.tsx", import.meta.url), "utf8"));
const libType = stripComments(readFileSync(new URL("../api/supplier.ts", import.meta.url), "utf8"));

test("徽标按 winner 列分「中标」与「中标候选人」，废弃「第一候选人」文案", () => {
  // 废标行照旧只显「已废标」；未废标行按 winner → 「中标」（金色）、否则 recommended → 「中标候选人」（绿色）
  assert.match(
    sheet,
    /\{r\.disqualified \? <Badge tone="red">已废标<\/Badge> : r\.winner \? <Badge tone="gold">中标<\/Badge> : r\.recommended \? <Badge tone="green">中标候选人<\/Badge> : null\}/,
    "参评项目行的徽标链应为：已废标 → 中标（winner）→ 中标候选人（recommended）",
  );
  assert.ok(!sheet.includes("第一候选人"), "「第一候选人」文案已废——默认办法前三名都是候选人，不只第一名");
});

test("接口类型：evaluation-projects 的 result 须带 winner 列（后端已透出，弹层据此判中标）", () => {
  // winner 列 schema 非空（Boolean @default(false)），与 web 镜像统一为 boolean（2026-12-10 用户裁定）
  assert.match(
    libType,
    /winner: boolean[^|]/,
    "result 类型须包含 winner 字段且非可空镜像",
  );
});
