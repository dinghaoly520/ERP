import test from "node:test";
import assert from "node:assert/strict";
import { PORTAL_DOMAINS, securityHeaderRules } from "@water-erp/config";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./__tests__/helpers/strip-comments";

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

test("范围：规则覆盖页面路径、不覆盖接口路径（规则的匹配不分大小写，页面路由区分大小写）", () => {
  const source = securityHeaderRules()[0].source;
  const pagePath = new RegExp(`^${source}$`, "i");
  // 比的是规则的范围（正则），不是「这类响应一定带头」。/socket.io/ 在正则内，
  // 但专家门户与开评标管理端把它改写到接口地址、生产上由 scripts/portal-server.mjs
  // 在 Next 之外应答，响应里没有门户加的头（2026-12-21 实测，Next 自身如此）。
  for (const path of ["/", "/login", "/bid/project/x", "/_next/static/chunks/a.css", "/rsvp", "/socket.io/", "/apidocs", "/api-docs"]) {
    assert.ok(pagePath.test(path), `${path} 在规则的范围内`);
  }
  for (const path of ["/api", "/api/", "/api/time", "/API/time"]) {
    assert.ok(!pagePath.test(path), `${path} 不在规则的范围内`);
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

/** water-erp/ */
const WORKSPACE = fileURLToPath(new URL("../../../../", import.meta.url));

/** 一层层找出目录下的全部文件，跳过 node_modules 与点开头的目录；dotFiles 时点开头的普通文件也收 */
function walk(dir: string, opts: { dotFiles?: boolean } = {}, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    if (entry.name.startsWith(".")) {
      if (entry.isFile() && opts.dotFiles) out.push(join(dir, entry.name));
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, opts, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** Next 支持五种配置文件名（2026-12-21 终审小项：原来只认 next.config.ts，改名后门户会整体漏出名单） */
const NEXT_CONFIG_NAMES = ["next.config.ts", "next.config.mts", "next.config.mjs", "next.config.js", "next.config.cjs"];

function portalConfigPath(name: string): string | null {
  for (const configName of NEXT_CONFIG_NAMES) {
    const path = join(WORKSPACE, "apps", name, configName);
    if (existsSync(path)) return path;
  }
  return null;
}

/** 门户不写死名单：apps/ 下凡是带 Next 配置文件的目录都算，日后新加门户自动纳入 */
function portalNames(): string[] {
  return readdirSync(join(WORKSPACE, "apps"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && portalConfigPath(entry.name) !== null)
    .map((entry) => entry.name)
    .sort();
}

test("门户的 Next 配置：都关了组件标识头、都引了头清单", () => {
  const portals = portalNames();
  assert.ok(portals.length >= 8, `应至少有 8 个门户，实际 ${portals.length}`);
  for (const name of portals) {
    const configPath = portalConfigPath(name);
    assert.ok(configPath, `apps/${name} 应有 Next 配置文件`);
    const config = stripComments(readFileSync(configPath, "utf8"));
    assert.match(config, /\bpoweredByHeader:\s*false/, `apps/${name} 的 Next 配置应关 X-Powered-By`);
    assert.match(config, /import\s*\{[^}]*\bsecurityHeaderRules\b[^}]*\}\s*from\s*["']@water-erp\/config["']/, `apps/${name} 的 Next 配置应从 @water-erp/config 引 securityHeaderRules`);
    assert.match(config, /\bheaders:\s*async\s*\(\s*\)\s*=>\s*securityHeaderRules\(\s*\)/, `apps/${name} 的 Next 配置应把 securityHeaderRules() 交给 headers`);
  }
});

test("发布脚本与流水线不靠组件标识头认门户（这个头已经关了）", () => {
  const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
  const textFile = /\.(sh|mjs|cjs|js|ts|py|yml|yaml|json|ps1)$/;
  // Dockerfile 按名字认，不按扩展名（Dockerfile / Dockerfile.api 没有扩展名，2026-12-21 终审小项）
  const dockerfile = /(^|\/)Dockerfile(\.[A-Za-z0-9_-]+)?$/;
  const isScript = (file: string) => textFile.test(file) || dockerfile.test(file);
  const hits: string[] = [];
  for (const rel of ["water-erp/scripts", "water-erp/backend", ".github"]) {
    const root = join(REPO, rel);
    // 目录不在就报错，不悄悄跳过：跳过的话这条用例永远空过
    assert.ok(existsSync(root), `目录不在：${rel}（目录挪了要跟着改这条用例）`);
    for (const file of walk(root, { dotFiles: true })) {
      if (isScript(file) && /x-powered-by/i.test(readFileSync(file, "utf8"))) hits.push(file.slice(REPO.length));
    }
  }
  // 工作区根层的编排文件与 Dockerfile（不递归；2026-12-21 终审小项）
  const wsRoot = join(REPO, "water-erp");
  assert.ok(existsSync(wsRoot), "目录不在：water-erp");
  for (const entry of readdirSync(wsRoot, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(wsRoot, entry.name);
    if (isScript(file) && /x-powered-by/i.test(readFileSync(file, "utf8"))) hits.push(file.slice(REPO.length));
  }
  assert.deepEqual(hits, []);
});

/** 三个曾从外部字体服务导入字体的应用 */
const FONT_APPS = ["bid-portal", "expert-portal", "assistant"];
const SYSTEM_FONT_STACK = '-apple-system, BlinkMacSystemFont, system-ui, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif';

test("门户的样式表与页面代码：不再从外部导入字体", () => {
  const offenders: string[] = [];
  for (const name of portalNames()) {
    // CSS 扫整个应用目录（2026-12-21 终审小项：原来只扫 src，public/ 等位置漏掉）
    for (const file of walk(join(WORKSPACE, "apps", name))) {
      if (!file.endsWith(".css")) continue;
      const css = readFileSync(file, "utf8");
      if (/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(css) || /@import\s+url\(\s*["']?https?:/i.test(css)) offenders.push(file.slice(WORKSPACE.length));
    }
    // 页面代码里的 <link> 外链字体（去注释再比——信息门户 layout.tsx 的注释里就写着这个主机名）
    for (const file of walk(join(WORKSPACE, "apps", name, "src"))) {
      if (!/\.(tsx|ts|jsx|js|mjs)$/.test(file)) continue;
      const code = stripComments(readFileSync(file, "utf8"));
      if (/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(code)) offenders.push(file.slice(WORKSPACE.length));
    }
  }
  assert.deepEqual(offenders, []);
});

test("三个应用不再引用外部字体名，五处字体声明都是同一套系统字体", () => {
  for (const name of FONT_APPS) {
    for (const file of walk(join(WORKSPACE, "apps", name, "src"))) {
      if (!file.endsWith(".css")) continue;
      assert.doesNotMatch(readFileSync(file, "utf8"), /Manrope|Open Sans|Poppins|Plus Jakarta Sans/, `${file.slice(WORKSPACE.length)} 不应再出现外部字体名`);
    }
  }
  const declarations: Array<[app: string, file: string, variable: string]> = [
    ["bid-portal", "src/app/globals.css", "--font-display"],
    ["expert-portal", "src/app/globals.css", "--font-display"],
    ["expert-portal", "src/app/login/login.css", "--font-body"],
    ["assistant", "src/app/globals.css", "--font-sans"],
    ["assistant", "src/app/globals.css", "--font-heading"],
  ];
  for (const [app, file, variable] of declarations) {
    const css = readFileSync(join(WORKSPACE, "apps", app, file), "utf8");
    assert.ok(css.includes(`${variable}: ${SYSTEM_FONT_STACK};`), `apps/${app}/${file} 的 ${variable} 应是系统字体栈`);
  }
  // 登录样式表的消费点只走 --font-body（2026-12-21 终审小项：两个变量指向同一套栈，var(--font-display), var(--font-body), … 的链是冗余）
  const loginCss = readFileSync(join(WORKSPACE, "apps", "expert-portal", "src/app/login/login.css"), "utf8");
  assert.doesNotMatch(loginCss, /var\(--font-display\)/, "apps/expert-portal/src/app/login/login.css 不应再有 --font-display 消费链");
});
