import test from "node:test";
import assert from "node:assert/strict";
import { PORTAL_DOMAINS, securityHeaderRules } from "@water-erp/config";

/**
 * 门户安全响应头（2026-12-21，第三方测试「安全响应头基线核查」整改）。
 * 清单只有一份实现在 @water-erp/config，这里钉它的形状与范围；
 * 八个门户的接线、样式表与发布脚本在后面的用例里按文件系统动态发现来守。
 * 设计：docs/superpowers/specs/2026-12-21-portal-security-response-headers-design.md
 */

test("安全响应头：两条规则，范围都是除接口路径以外的全部路径", () => {
  const rules = securityHeaderRules();
  assert.equal(rules.length, 2);
  const expected = "/((?!api(?:/|$)).*)";
  assert.deepEqual(rules.map((rule) => rule.source), [expected, expected]);
});

test("安全响应头：第一条给所有页面请求加三个头，不挑主机名", () => {
  const [first] = securityHeaderRules();
  assert.equal(first.has, undefined);
  assert.deepEqual(first.headers, [
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "SAMEORIGIN" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  ]);
});

test("安全响应头：第二条只在平台域名下加一年期 HSTS", () => {
  const [, second] = securityHeaderRules();
  assert.deepEqual(second.has, [{ type: "host", value: ".*\\.scsfjt\\.com" }]);
  assert.deepEqual(second.headers, [{ key: "Strict-Transport-Security", value: "max-age=31536000" }]);
});

test("安全响应头：不下发内容安全策略与浏览器权限策略（内容安全策略不做；专家签到要用摄像头）", () => {
  const keys = securityHeaderRules().flatMap((rule) => rule.headers.map((h) => h.key.toLowerCase()));
  assert.ok(!keys.includes("content-security-policy"), "内容安全策略不在本次范围");
  assert.ok(!keys.includes("permissions-policy"), "一刀切的权限策略会关掉专家签到拍照的摄像头");
});

test("安全响应头：每次调用回新数组", () => {
  assert.notEqual(securityHeaderRules(), securityHeaderRules());
});

test("范围：页面路径都带，接口路径都不带（Next 的路由不分大小写）", () => {
  const source = securityHeaderRules()[0].source;
  const pagePath = new RegExp(`^${source}$`, "i");
  for (const path of ["/", "/login", "/bid/project/x", "/_next/static/chunks/a.css", "/rsvp", "/socket.io/", "/apidocs", "/api-docs"]) {
    assert.ok(pagePath.test(path), `${path} 应带头`);
  }
  for (const path of ["/api", "/api/", "/api/time", "/API/time"]) {
    assert.ok(!pagePath.test(path), `${path} 不带头`);
  }
});

test("范围：主机名在平台域名下才加 HSTS（按 Next 的做法：去掉端口、转小写、当正则用）", () => {
  const pattern = securityHeaderRules()[1].has?.[0].value ?? "";
  const hostMatches = (hostHeader: string) => new RegExp(`^${pattern}$`).test(hostHeader.split(":", 1)[0].toLowerCase());
  const family = Object.values(PORTAL_DOMAINS).filter((domain): domain is string => Boolean(domain));
  for (const host of [...family, "SSYC.SCSFJT.COM", "supplier-ssyc.scsfjt.com:3004", "a.b.scsfjt.com"]) {
    assert.ok(hostMatches(host), `${host} 应加`);
  }
  for (const host of ["localhost", "localhost:3002", "127.0.0.1", "10.10.7.20", "192.168.1.9:3005", "scsfjt.com", "evil-scsfjt.com", "scsfjt.com.evil.example", ""]) {
    assert.ok(!hostMatches(host), `${host} 不加`);
  }
});
