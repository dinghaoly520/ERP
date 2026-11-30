import test from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行
import { EMPTY_OPERATION_LOG_FILTERS, PORTAL_OPTIONS, buildOperationLogParams, handlerLabelOf, operationLabelOf, portalNameOf, roleLabelOf } from "./operation-log-view.ts";

test("查询参数：IP、只看失败、只看写操作进查询串，时间转 ISO", () => {
  const p = buildOperationLogParams({ ...EMPTY_OPERATION_LOG_FILTERS, ip: " 10.60.3.17 ", failed: true, writesOnly: true, startTime: "2026-11-26T00:00" }, 20, 40);
  assert.equal(p.get("ip"), "10.60.3.17");
  assert.equal(p.get("failed"), "true");
  assert.equal(p.get("writesOnly"), "true");
  assert.equal(p.get("limit"), "20");
  assert.equal(p.get("offset"), "40");
  assert.equal(new Date(p.get("startTime")!).toISOString(), new Date("2026-11-26T00:00").toISOString());
  assert.equal(p.has("portal"), false);
});

test("查询参数：开关关着、输入为空时不带对应参数", () => {
  const p = buildOperationLogParams(EMPTY_OPERATION_LOG_FILTERS, 50, 0);
  for (const k of ["ip", "failed", "writesOnly", "startTime", "username", "keyword"]) assert.equal(p.has(k), false, k);
});

test("门户：中文；移动驾驶舱靠来源识别；未收录原样；没有为 null；下拉不含采购商城", () => {
  assert.equal(portalNameOf({ portal: "web", meta: null }), "采购管理端");
  assert.equal(portalNameOf({ portal: "web", meta: { source: "mobile-3011" } }), "移动驾驶舱");
  assert.equal(portalNameOf({ portal: "mall", meta: null }), "mall");
  assert.equal(portalNameOf({ portal: null, meta: null }), null);
  assert.equal(PORTAL_OPTIONS.some(([v]) => v === "mall"), false);
});

test("操作与处理位置：有中文动作取动作，否则为 null；处理位置取控制器.方法", () => {
  assert.equal(operationLabelOf({ meta: { action: "用户登录", handler: "AuthController.login" } }), "用户登录");
  assert.equal(operationLabelOf({ meta: { handler: "AuthController.me" } }), null);
  assert.equal(operationLabelOf({ meta: null }), null);
  assert.equal(handlerLabelOf({ meta: { handler: "AuthController.me" } }), "AuthController.me");
  assert.equal(handlerLabelOf({ meta: undefined }), null);
});

test("角色：沿用 ROLE_LABELS，匿名兜底，未收录原样", () => {
  assert.equal(roleLabelOf("bid_host"), "开标主持");
  assert.equal(roleLabelOf("anonymous"), "匿名");
  assert.equal(roleLabelOf(null), "匿名");
  assert.equal(roleLabelOf("mall"), "mall");
});
