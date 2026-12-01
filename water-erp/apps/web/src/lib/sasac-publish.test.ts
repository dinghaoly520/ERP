import test from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { SHUILI_TABLE_DEFS, buildIntegrationText, buildShuiliSheetRows, formatIncompleteReason, formatLastSuccess, formatReasonCounts, formatPublishedAt, formatPublishedChip, formatTrigger, SASAC_TABLE_LABEL } from "./sasac-publish.ts";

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
  assert.ok(withSecret.startsWith("【国资监管数据提取接口对接信息 · 国资委】\n接口地址：https://ssyc.scsfjt.com/api/sasac/open/v1\nAppKey：k1\nAppSecret：s1\n"));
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

test("水利厅导出值：代码列查表、是否类按设置切 Y/N 或保留中文、空值导出为空串", () => {
  const def = SHUILI_TABLE_DEFS[0];
  const row = { category: "货物", method: "询比采购", publishForm: "公开", isExternal: "是", centralized: "否", budgetAmount: 100, contact: "" };
  const [header, ...body] = buildShuiliSheetRows(def, [row], "YN");
  assert.equal(header.length, 15);
  const byLabel = Object.fromEntries(header.map((h, i) => [h, body[0][i]]));
  assert.deepEqual(byLabel, {
    所属集团名称: "", 所属集团编码: "", 采购项目名称: "", 采购项目编号: "", 采购单位名称: "", 采购单位代码: "", 采购联系人: "",
    采购人联系电话: "", "采购预算金额（元）": 100, 采购类别: "M02", 采购方式: "M03", 发布形式: "M01", 是否对外公开: "Y", 是否集中采购: "N", 数据日期: "",
  });
  const [, cnBody] = buildShuiliSheetRows(def, [row], "CN");
  assert.equal(cnBody[12], "是");
  assert.equal(SHUILI_TABLE_DEFS.map((d) => d.fields.length).join(","), "15,15,10");
});

test("复制对接信息（水利厅）：标题带口径、接口地址为水利厅独立地址", () => {
  const t = buildIntegrationText({ baseUrl: "/api/sasac/open/shuili/v1", appKey: "k", appSecret: null, profile: "SHUILI" });
  assert.ok(t.startsWith("【国资监管数据提取接口对接信息 · 水利厅】"));
  assert.ok(t.includes("接口地址：/api/sasac/open/shuili/v1"));
  assert.ok(!t.includes("profile="));
  const c = buildIntegrationText({ baseUrl: "/api/sasac/open/v1", appKey: "k", appSecret: null });
  assert.ok(c.startsWith("【国资监管数据提取接口对接信息 · 国资委】"));
});
