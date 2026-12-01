import test from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { buildIntegrationText, formatIncompleteReason, formatLastSuccess, formatReasonCounts, formatPublishedAt, formatPublishedChip, formatTrigger, SASAC_TABLE_LABEL } from "./sasac-publish.ts";

test("未完备原因文案", () => {
  assert.equal(formatIncompleteReason("empty"), "未填写");
  assert.equal(formatIncompleteReason("type"), "格式不符");
  assert.equal(formatIncompleteReason("length"), "超长");
});

test("原因分计文案：单原因 / 多原因用 · 连接 / 空数组", () => {
  assert.equal(formatReasonCounts([{ reason: "empty", count: 173 }]), "未填写 173 条");
  assert.equal(formatReasonCounts([{ reason: "empty", count: 170 }, { reason: "type", count: 3 }]), "未填写 170 条 · 格式不符 3 条");
  assert.equal(formatReasonCounts([]), "");
});

test("最近一次成功提取文案", () => {
  assert.equal(formatLastSuccess({ at: "2026-12-01T14:20:00+08:00", version: 1, rowCount: 687 }), "12-01 14:20 · v1 · 687 行");
  assert.equal(formatLastSuccess({ at: "2026-12-01T14:20:00+08:00", version: null, rowCount: null }), "12-01 14:20");
});

test("复制对接信息：含 / 不含 AppSecret 两种形态，首行标题", () => {
  const withSecret = buildIntegrationText({ baseUrl: "https://ssyc.scsfjt.com/api/sasac/open/v1", appKey: "k1", appSecret: "s1" });
  assert.ok(withSecret.startsWith("【国资监管数据提取接口对接信息】\n接口地址：https://ssyc.scsfjt.com/api/sasac/open/v1\nAppKey：k1\nAppSecret：s1\n"));
  const noSecret = buildIntegrationText({ baseUrl: "/api/sasac/open/v1", appKey: "k1", appSecret: null });
  assert.ok(noSecret.includes("AppSecret：未在本次会话生成"));
  assert.ok(!noSecret.includes("AppSecret：s1"));
});

test("分区名", () => {
  assert.deepEqual(SASAC_TABLE_LABEL, { projects: "采购项目", suppliers: "供应商", orgTree: "采购组织结构树" });
});

test("发布时间：ISO(+08:00) → 11-30 14:02 / 2026-11-30 14:02；非 ISO 原样", () => {
  assert.equal(formatPublishedChip("2026-11-30T14:02:11+08:00"), "11-30 14:02");
  assert.equal(formatPublishedAt("2026-11-30T14:02:11+08:00"), "2026-11-30 14:02");
  assert.equal(formatPublishedChip("x"), "x");
  assert.equal(formatPublishedAt(""), "");
});

test("发布方式文案：手动不带来源；自动带来源；定时无来源只显示方式", () => {
  assert.equal(formatTrigger("MANUAL", "项目归档：某项目"), "手动发布");
  assert.equal(formatTrigger("ARCHIVE", "项目归档：某项目"), "归档自动发布 · 项目归档：某项目");
  assert.equal(formatTrigger("SCHEDULED", null), "每日定时发布");
});
