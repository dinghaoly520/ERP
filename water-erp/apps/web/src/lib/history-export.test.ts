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
  assert.match(out, /彭强 · 员工 · 采购管理端/);
  assert.match(out, /获取当前用户信息/);
  assert.match(out, /GET \/api\/auth\/me → 200（3ms） · 10\.60\.3\.17/);
  assert.match(out, /请求号：4be10a77/);
});

test("旧行没有动作名与请求号时不输出这两段", () => {
  const out = buildOperationLogTxt("全部记录（无筛选）", [{ ...row, action: null, requestId: null }]);
  assert.doesNotMatch(out, /获取当前用户信息|请求号/);
});
