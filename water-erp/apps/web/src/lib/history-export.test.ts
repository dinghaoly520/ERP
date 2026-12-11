import test from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行
import { buildOperationLogTxt } from "./history-export.ts";

const row = {
  at: "2026-11-26T02:29:43.000Z", operator: "彭强", role: "员工", portal: "web",
  method: "GET", path: "/api/auth/me", statusCode: 200, durationMs: 3, ip: "10.60.3.17",
  action: "获取当前用户信息", requestId: "4be10a77",
};

test("系统操作日志导出：每条带动作名与请求号", () => {
  const out = buildOperationLogTxt("全部记录（无筛选）", [row]);
  assert.match(out, /彭强 · 员工 · 采购管理工作台/);
  assert.match(out, /获取当前用户信息/);
  assert.match(out, /GET \/api\/auth\/me → 200（3ms） · 10\.60\.3\.17/);
  assert.match(out, /请求号：4be10a77/);
});

test("旧行没有动作名与请求号时不输出这两段", () => {
  const out = buildOperationLogTxt("全部记录（无筛选）", [{ ...row, action: null, requestId: null }]);
  assert.doesNotMatch(out, /获取当前用户信息|请求号/);
});

test("操作日志导出：带项目的记录在动作行下面多一行「项目：编号 名称」；名称里的换行压成空格；没有项目的不加", () => {
  const out = buildOperationLogTxt("全部记录（无筛选）", [
    { ...row, project: { code: "DMGY-TP-2026103006", name: "1030谈判采购003" } },
    { ...row, at: "2026-11-26T02:29:42.000Z" },
    { ...row, at: "2026-11-26T02:29:44.000Z", project: { name: "第一行\n第二行" } },
    { ...row, at: "2026-11-26T02:29:45.000Z", project: null },
    { ...row, at: "2026-11-26T02:29:46.000Z", project: { code: "  ", name: " " } }, // 编号与名称都是空白：等于没有项目
  ]);
  assert.match(out, /    获取当前用户信息\n    项目：DMGY-TP-2026103006 1030谈判采购003\n    GET \/api\/auth\/me → 200/);
  assert.ok(out.includes("    项目：第一行 第二行"));
  assert.equal(out.split("\n").filter((l) => l.startsWith("    项目：")).length, 2); // 空白的那条不算：五条里只有两条带项目行
});
