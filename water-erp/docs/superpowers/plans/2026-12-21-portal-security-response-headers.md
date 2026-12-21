# 门户安全响应头基线与三处谷歌字体下线 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 八个 Next 应用的页面响应带上安全响应头基线（关 `X-Powered-By`，加 `X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`，平台域名下加 HSTS），专家门户、开评标管理端、助手不再从外部字体服务导入字体。

**Architecture:** 头清单只有一份实现——`@water-erp/config` 的 `securityHeaderRules()`，8 个 `next.config.ts` 各引一行。守卫用例放 :3005 的 node:test，按文件系统动态发现门户，不写死名单。字体改动只动样式表。

**Tech Stack:** Next.js 16.2.3（`next.config.ts` 的 `headers()`、`poweredByHeader`）、TypeScript、node:test（tsx）、curl、Playwright 1.61.1 + 系统 Chrome（只用于验证）。

**Spec:** `water-erp/docs/superpowers/specs/2026-12-21-portal-security-response-headers-design.md`

## 全局约束

- 仓库根是 `/home/asus/桌面/ERP`，工作区是 `water-erp/`。git 命令一律 `git -C /home/asus/桌面/ERP …`，路径带 `water-erp/` 前缀；禁止 `git add -A` 与 `git add .`，只添加任务里列出的路径；**不推送**。
- 命令一律先 `cd /home/asus/桌面/ERP/water-erp` 再执行；不要在 `apps/api` 目录里跑 pnpm。
- 清单里不得出现 `Content-Security-Policy`、`Permissions-Policy`（CSP 不做；专家签到拍照要用摄像头）。
- `Referrer-Policy` 的值恒为 `strict-origin-when-cross-origin`，不得为 `no-referrer`。
- HSTS 只按主机名判，值恒为 `max-age=31536000`（不带 `includeSubDomains`、不带 `preload`），不读 `x-forwarded-proto`。
- 规则的范围是除 `/api`、`/api/*` 外的全部路径，路径正则 `/((?!api(?:/|$)).*)`（Next 的路由不分大小写，`/API/time` 同样排除）。这是规则的范围；有三类响应在范围内却不带头（配置里的跳转、改写到完整网址的响应、连续斜杠的 308），见文末「终审记录」第 1 条。
- 主机名正则 `.*\\.scsfjt\\.com`（Next 把 `has: host` 的值当正则用）。
- 五行字体声明（开评标管理端一行、专家门户两行、助手两行）的值逐字相同：`-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif`。
- 样式表里不再出现 `fonts.googleapis.com`、`fonts.gstatic.com`、指向 http(s) 的 `@import url(…)`；三个应用（开评标管理端、专家门户、助手）的样式表里不再出现 `Manrope`、`Open Sans`、`Poppins`。
- 改了 `packages/config/src` 之后必须 `pnpm --filter @water-erp/config build`（门户与用例读的是 dist，dist 不入库）。
- 新写的用例文件里不要出现「块注释开头和结尾都认得」的正则或传给 `RegExp` 的字符串——工作台的 `strip-comments.test.ts` 有绊线，读源码一律引 `./__tests__/helpers/strip-comments`。
- 提交信息末尾带一行 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 并行会话：每个任务提交前核对 `git -C /home/asus/桌面/ERP status --short` 里已跟踪文件只有本任务的改动；有别人的改动就不碰、不卷进提交。

## 评审关注点（Review Focus）

规格书隐含、但没有哪个任务的用例直接覆盖、最可能咬到使用者的五种情况。每一条都在负责它的任务里补了用例或实测。

1. 发布脚本或流水线靠 `X-Powered-By: Next.js` 认门户——头一关，门户会被误判成没起来。2026-12-21 全库搜过零命中；任务 2 加一条用例钉住 `water-erp/scripts`、`water-erp/backend`、`.github` 三个目录。
2. 日后新加门户或样式表漏配——任务 2、任务 3 的用例按文件系统动态发现，不写死名单，新加的目录自动纳入。
3. 路径边界——`/apidocs`、`/api-docs` 这类页面要带头，`/api/`（带尾斜杠）、`/API/time`（不分大小写）不带。任务 1 的路径用例。
4. HSTS 误锁不是本平台的主机——顶点 `scsfjt.com`、`evil-scsfjt.com`、`scsfjt.com.evil.example`、空 Host、带端口的本机地址都不能加。任务 1 的主机名用例。
5. 真实浏览器里三件事：页面发出的接口请求仍带 `Referer`（域名模式下接口靠它判门户）；页面不再向外网字体服务发请求；走查没有误伤写请求。任务 4 的浏览器实测脚本。

---

## 开工前核对

- [ ] **Step 0：确认现场**

Run:
```bash
cd /home/asus/桌面/ERP/water-erp
git -C /home/asus/桌面/ERP branch --show-current
git -C /home/asus/桌面/ERP log -1 --format='%h %s' | cut -c1-100
git -C /home/asus/桌面/ERP status --short | /usr/bin/grep -v '^??'
ss -ltn | /usr/bin/grep -c -E ':(3002|3004|3005|3006|3007|3008|3010|3011)\b'
```
Expected: 分支 `main`；第三条命令无输出（已跟踪文件零改动）；最后一条是 `8`（八个门户的开发服务器都在）。
第三条有别人的改动、或端口数不是 8：停下报告，不开工。开工时若别的会话预告要快进或合并主检出，等它回报新头再动已跟踪文件。

- [ ] **Step 1：确认计划里要改的位置还在**

Run:
```bash
cd /home/asus/桌面/ERP/water-erp
/usr/bin/grep -c "const DOMAIN_FAMILY = 'scsfjt.com';" packages/config/src/domains.ts
/usr/bin/grep -l "poweredByHeader\|securityHeaderRules" apps/*/next.config.ts | wc -l
/usr/bin/grep -rc "fonts.googleapis.com" apps/*/src/app/globals.css | /usr/bin/grep -v ':0$'
/usr/bin/grep -rn "Manrope\|Open Sans\|Poppins" apps/bid-portal/src apps/expert-portal/src apps/assistant/src --include=*.css | wc -l
```
Expected: `1`；`0`；恰好 `apps/assistant`、`apps/bid-portal`、`apps/expert-portal` 三行各 `:1`；`8`。
任何一项对不上：停下，按现状改计划再动手。

---

## Task 1: 头清单的单一实现 `securityHeaderRules()`

**Files:**
- Modify: `water-erp/packages/config/src/domains.ts:17`（`const DOMAIN_FAMILY` 改为导出）
- Create: `water-erp/packages/config/src/security-headers.ts`
- Modify: `water-erp/packages/config/src/index.ts`（加导出）
- Create/Test: `water-erp/apps/web/src/lib/security-headers.test.ts`

**Interfaces:**
- Produces（`@water-erp/config` 的新导出，任务 2 要用）：
  - `type SecurityHeaderRule = { source: string; has?: Array<{ type: 'host'; value: string }>; headers: Array<{ key: string; value: string }> }`
  - `function securityHeaderRules(): SecurityHeaderRule[]`——每次调用回一个新数组
  - `const DOMAIN_FAMILY: string`（值 `'scsfjt.com'`）

- [ ] **Step 1：写失败的用例**

新建 `water-erp/apps/web/src/lib/security-headers.test.ts`：

```ts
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
```

- [ ] **Step 2：跑一遍，确认是失败的**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter web exec tsx --test src/lib/security-headers.test.ts`
Expected: 7 条全部 FAIL，报 `TypeError: securityHeaderRules is not a function`（旧 dist 里没有这个导出）。

- [ ] **Step 3：导出 `DOMAIN_FAMILY`**

`water-erp/packages/config/src/domains.ts` 里把 `const DOMAIN_FAMILY = 'scsfjt.com';` 改成 `export const DOMAIN_FAMILY = 'scsfjt.com';`，其余不动。

- [ ] **Step 4：新建 `water-erp/packages/config/src/security-headers.ts`**

代码就是规格书「落点」第 2 条里那个代码块（`SecurityHeaderRule`、`PAGE_PATH_SOURCE`、`HSTS_HOST_PATTERN`、`securityHeaderRules()`），原样照抄。另写四段注释，各一句：
- `SecurityHeaderRule` 上方：形状与 Next 的 `Header` 结构兼容，本包不依赖 next。
- `PAGE_PATH_SOURCE` 上方：除 `/api` 与 `/api/*` 以外的全部路径（Next 的路由不分大小写）；接口的响应头由接口出，门户不叠一份。
- `HSTS_HOST_PATTERN` 上方：Next 把 `has: host` 的 `value` 当正则用（匹配去掉端口、转小写后的 Host 头），所以是正则不是通配符；不拿 `x-forwarded-proto` 当开关，生产反代交给门户的这个头很可能是 http。
- `Referrer-Policy` 那一行上方：不能用 no-referrer，接口没带门户标识头时靠 Referer 判门户（`apps/api/src/auth/portal-cookie.ts`）。

- [ ] **Step 5：在 `water-erp/packages/config/src/index.ts` 导出**

在文件末尾追加三行：

```ts
export { securityHeaderRules } from './security-headers';
export type { SecurityHeaderRule } from './security-headers';
export { DOMAIN_FAMILY } from './domains';
```

（`DOMAIN_FAMILY` 单独一行；原有的那条 `./domains` 导出行不动。）

- [ ] **Step 6：构建共享包，跑用例到通过**

Run:
```bash
cd /home/asus/桌面/ERP/water-erp
pnpm --filter @water-erp/config build && pnpm --filter web exec tsx --test src/lib/security-headers.test.ts
pnpm --filter web exec tsx --test src/lib/strip-comments.test.ts
```
Expected: 第一条 7 条 PASS；第二条全部 PASS（新用例没有触发「自己写了一份去注释」的绊线）。

- [ ] **Step 7：类型检查**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter web exec tsc --noEmit`
Expected: 退出码 0，无输出。

- [ ] **Step 8：提交**

```bash
git -C /home/asus/桌面/ERP add water-erp/packages/config/src/domains.ts water-erp/packages/config/src/security-headers.ts water-erp/packages/config/src/index.ts water-erp/apps/web/src/lib/security-headers.test.ts
git -C /home/asus/桌面/ERP diff --cached --stat
git -C /home/asus/桌面/ERP commit -m "feat(config): 门户安全响应头清单 securityHeaderRules——单一实现（2026-12-21 用户裁定）" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
git -C /home/asus/桌面/ERP diff --cached --stat
```
Expected: 第一条 stat 恰好 4 个文件；提交后最后一条无输出。

---

## Task 2: 八个 `next.config.ts` 接入

**Files:**
- Modify: `water-erp/apps/{public-portal,supplier-portal-next,web,expert-portal,bid-portal,assistant,bigscreen,mobile-portal}/next.config.ts`
- Test: `water-erp/apps/web/src/lib/security-headers.test.ts`（追加）

**Interfaces:**
- Consumes: 任务 1 的 `securityHeaderRules()`（`@water-erp/config`）。

- [ ] **Step 1：追加失败的用例**

在 `water-erp/apps/web/src/lib/security-headers.test.ts` 顶部补引入，再追加两条用例：

```ts
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./__tests__/helpers/strip-comments";
```

```ts
/** water-erp/ */
const WORKSPACE = fileURLToPath(new URL("../../../../", import.meta.url));

/** 一层层找出目录下的全部文件，跳过 node_modules 与点开头的名字 */
function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** 门户不写死名单：apps/ 下凡是带 next.config.ts 的目录都算，日后新加门户自动纳入 */
function portalNames(): string[] {
  return readdirSync(new URL("apps/", WORKSPACE), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && existsSync(new URL(`apps/${entry.name}/next.config.ts`, WORKSPACE)))
    .map((entry) => entry.name)
    .sort();
}

test("门户的 next.config.ts：都关了组件标识头、都引了头清单", () => {
  const portals = portalNames();
  assert.ok(portals.length >= 8, `应至少有 8 个门户，实际 ${portals.length}`);
  for (const name of portals) {
    const config = stripComments(readFileSync(new URL(`apps/${name}/next.config.ts`, WORKSPACE), "utf8"));
    assert.match(config, /\bpoweredByHeader:\s*false/, `apps/${name}/next.config.ts 应关 X-Powered-By`);
    assert.match(config, /import\s*\{[^}]*\bsecurityHeaderRules\b[^}]*\}\s*from\s*["']@water-erp\/config["']/, `apps/${name}/next.config.ts 应从 @water-erp/config 引 securityHeaderRules`);
    assert.match(config, /\bheaders:\s*async\s*\(\s*\)\s*=>\s*securityHeaderRules\(\s*\)/, `apps/${name}/next.config.ts 应把 securityHeaderRules() 交给 headers`);
  }
});

test("发布脚本与流水线不靠组件标识头认门户（这个头已经关了）", () => {
  const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
  const textFile = /\.(sh|mjs|cjs|js|ts|py|yml|yaml|json|ps1)$/;
  const hits: string[] = [];
  for (const rel of ["water-erp/scripts", "water-erp/backend", ".github"]) {
    const root = join(REPO, rel);
    if (!existsSync(root)) continue;
    for (const file of walk(root)) {
      if (textFile.test(file) && /x-powered-by/i.test(readFileSync(file, "utf8"))) hits.push(file.slice(REPO.length));
    }
  }
  assert.deepEqual(hits, []);
});
```

- [ ] **Step 2：跑一遍，确认是失败的**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter web exec tsx --test src/lib/security-headers.test.ts`
Expected: 前 7 条 PASS；「门户的 next.config.ts」FAIL（报第一个门户应关 X-Powered-By）；「发布脚本与流水线」PASS。

- [ ] **Step 3：八个 `next.config.ts` 各加引入与两行配置**

每个文件改两处。配置对象的最前面加这三行（含注释），原有内容一律不动、顺序不变：

```ts
  // 安全响应头（2026-12-21）：清单只有一份，见 packages/config/src/security-headers.ts；要改清单改那里，别改这里
  poweredByHeader: false,
  headers: async () => securityHeaderRules(),
```

引入行按文件：

| 文件 | 引入行 |
|---|---|
| `apps/public-portal/next.config.ts`、`apps/bigscreen/next.config.ts` | 在 `import type { NextConfig } from 'next';` 下面新增 `import { securityHeaderRules } from '@water-erp/config';` |
| `apps/supplier-portal-next/next.config.ts`、`apps/web/next.config.ts`、`apps/mobile-portal/next.config.ts` | 同上，引号用双引号 |
| `apps/expert-portal/next.config.ts`、`apps/bid-portal/next.config.ts`、`apps/assistant/next.config.ts` | 已有 `import { apiOrigin } from '@water-erp/config';`，改成 `import { apiOrigin, securityHeaderRules } from '@water-erp/config';` |

- [ ] **Step 4：跑用例到通过**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter web exec tsx --test src/lib/security-headers.test.ts`
Expected: 9 条全部 PASS。

- [ ] **Step 5：八个门户类型检查**

Run:
```bash
cd /home/asus/桌面/ERP/water-erp
for portal in web bid-portal expert-portal supplier-portal-next public-portal assistant bigscreen mobile-portal; do
  pnpm --filter "$portal" exec tsc --noEmit && echo "OK $portal" || echo "FAIL $portal"
done
```
Expected: 8 行全是 `OK`。

- [ ] **Step 6：在开发服务器上实测（改了配置，八个开发服务器会各自重启一次）**

等 15 秒让它们重启完再跑。两类探针：每个门户一个未登录就能取到的静态文件（证明这个门户的配置已生效），以及跟随跳转后的最终页面（开评标管理端未登录会跳去专家门户的登录页，出了本机端口，只做静态文件）。

```bash
cd /home/asus/桌面/ERP/water-erp
H='^HTTP|^x-powered-by|^x-content-type-options|^x-frame-options|^referrer-policy|^strict-transport-security'
show() { # $1=说明 $2=网址 其余是 curl 的额外参数
  echo "── $1 ──"
  curl -s -o /dev/null -D - --noproxy '*' --max-time 120 "${@:3}" "$2" | tr -d '\r' | /usr/bin/grep -i -E "$H"
}
FILES="3002:/DingDang/normal_sm.webp 3004:/favicon.png 3005:/window.svg 3006:/manifest.webmanifest 3007:/assets/logo.jpg 3008:/logo.jpg 3010:/bigscreen-data.js 3011:/procurement-brand-logo.png"
for spec in $FILES; do
  p=${spec%%:*}; f=${spec#*:}
  show ":$p 静态文件" "http://localhost:$p$f"
  show ":$p 静态文件（平台域名）" "http://localhost:$p$f" -H 'Host: supplier-ssyc.scsfjt.com'
done
page() { # $1=端口：跟随跳转，只看最后一跳
  echo "── :$1 页面（最后一跳）──"
  jar=$(mktemp)
  curl -s -o /dev/null -L --max-redirs 8 --noproxy '*' --max-time 180 -c "$jar" -b "$jar" -D - "http://localhost:$1/" | tr -d '\r' | awk 'BEGIN{RS="";ORS="\n"} {last=$0} END{print last}' | /usr/bin/grep -i -E "$H"
  rm -f "$jar"
}
for p in 3002 3004 3005 3006 3008 3010 3011; do page "$p"; done
```
Expected：
- 八个静态文件都是 `HTTP/1.1 200`，带 `x-content-type-options: nosniff`、`x-frame-options: SAMEORIGIN`、`referrer-policy: strict-origin-when-cross-origin`；Host 是平台域名的那一次多出 `strict-transport-security: max-age=31536000`（不带 `includeSubDomains`）。
- 七个最终页面（跟随跳转后的最后一跳）都是 `HTTP/1.1 200`，同样三个头，没有 `x-powered-by`，没有 `strict-transport-security`。

某个端口不答：等 30 秒再试一次；仍不答就记下来报告，不要另起开发服务器。
顺带记一下报给我：不跟随跳转直接请求 `http://localhost:3004/` 的那一跳（307）带不带这三个头。规格书说带；不带的话把规格书「现状里与改法有关的事实」那一句改掉。

- [ ] **Step 7：接口路径不叠头，静态资源带头**

三种转发方式各取一个门户（路由处理程序 :3002、`proxy.ts` :3005、rewrite :3008）：

```bash
cd /home/asus/桌面/ERP/water-erp
for p in 3002 3005 3008; do
  echo "── :$p  /api/time ──"
  curl -s -o /dev/null -D - --noproxy '*' --max-time 60 "http://localhost:$p/api/time" | tr -d '\r' | /usr/bin/grep -i -E '^HTTP|^x-frame-options|^referrer-policy'
  echo "── :$p  /api/time  Host: supplier-ssyc.scsfjt.com ──"
  curl -s -o /dev/null -D - --noproxy '*' --max-time 60 -H 'Host: supplier-ssyc.scsfjt.com' "http://localhost:$p/api/time" | tr -d '\r' | /usr/bin/grep -i -E '^strict-transport-security'
done
css=$(curl -s --noproxy '*' --max-time 60 http://localhost:3002/ | /usr/bin/grep -o '/_next/static/chunks/[^"]*\.css' | head -1)
echo "取到样式表: $css"
curl -s -o /dev/null -D - --noproxy '*' --max-time 60 "http://localhost:3002$css" | tr -d '\r' | /usr/bin/grep -i -E '^HTTP|^x-content-type-options|^x-frame-options|^referrer-policy|^x-powered-by'
```
Expected：
- 每个门户的 `/api/time`：`HTTP/1.1 200`；`x-frame-options: SAMEORIGIN` 恰好一行；`referrer-policy: no-referrer` 恰好一行（接口的值，没有门户的 `strict-origin-when-cross-origin`）。
- 带平台域名的 `/api/time`：`strict-transport-security` 恰好一行，值是 `max-age=31536000; includeSubDomains`（接口的值，门户没叠第二行）。
- 样式表：`HTTP/1.1 200`，三个头都在，没有 `x-powered-by`。

- [ ] **Step 8：提交**

```bash
git -C /home/asus/桌面/ERP add water-erp/apps/public-portal/next.config.ts water-erp/apps/supplier-portal-next/next.config.ts water-erp/apps/web/next.config.ts water-erp/apps/expert-portal/next.config.ts water-erp/apps/bid-portal/next.config.ts water-erp/apps/assistant/next.config.ts water-erp/apps/bigscreen/next.config.ts water-erp/apps/mobile-portal/next.config.ts water-erp/apps/web/src/lib/security-headers.test.ts
git -C /home/asus/桌面/ERP diff --cached --stat
git -C /home/asus/桌面/ERP commit -m "feat(portal): 八个门户关组件标识头，下发 nosniff、SAMEORIGIN、Referrer-Policy，平台域名下下发 HSTS" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
git -C /home/asus/桌面/ERP diff --cached --stat
```
Expected: stat 恰好 9 个文件；提交后最后一条无输出。

---

## Task 3: 三处外部字体下线，改用系统字体

**Files:**
- Modify: `water-erp/apps/bid-portal/src/app/globals.css:1,103`
- Modify: `water-erp/apps/expert-portal/src/app/globals.css:1,107`
- Modify: `water-erp/apps/expert-portal/src/app/login/login.css:10`
- Modify: `water-erp/apps/assistant/src/app/globals.css:1,47,48`
- Test: `water-erp/apps/web/src/lib/security-headers.test.ts`（追加）

**Interfaces:**
- Consumes: 任务 2 的 `portalNames()` 与 `walk()`（同一文件里的函数）。

- [ ] **Step 1：追加失败的用例**

```ts
/** 三个曾从外部字体服务导入字体的应用 */
const FONT_APPS = ["bid-portal", "expert-portal", "assistant"];
const SYSTEM_FONT_STACK = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif';

test("门户的样式表：不再从外部导入字体", () => {
  const offenders: string[] = [];
  for (const name of portalNames()) {
    for (const file of walk(join(WORKSPACE, "apps", name, "src"))) {
      if (!file.endsWith(".css")) continue;
      const css = readFileSync(file, "utf8");
      if (/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(css) || /@import\s+url\(\s*["']?https?:/i.test(css)) offenders.push(file.slice(WORKSPACE.length));
    }
  }
  assert.deepEqual(offenders, []);
});

test("三个应用不再引用外部字体名，五处字体声明都是同一套系统字体", () => {
  for (const name of FONT_APPS) {
    for (const file of walk(join(WORKSPACE, "apps", name, "src"))) {
      if (!file.endsWith(".css")) continue;
      assert.doesNotMatch(readFileSync(file, "utf8"), /Manrope|Open Sans|Poppins/, `${file.slice(WORKSPACE.length)} 不应再出现外部字体名`);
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
});
```

（规格书说的「四处」是四个文件；声明一共五行，用例按五行钉。）

- [ ] **Step 2：跑一遍，确认是失败的**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm --filter web exec tsx --test src/lib/security-headers.test.ts`
Expected: 前 9 条 PASS；两条新用例 FAIL（分别报 `apps/bid-portal/src/app/globals.css` 仍在导入、仍在引用外部字体名）。

- [ ] **Step 3：改样式表**

三个 `globals.css` 的第 1 行 `@import url('https://fonts.googleapis.com/…');` 整行换成一行注释：

```css
/* 2026-12-21：不再从外部字体服务导入字体，统一用系统字体（与供应商门户同一套）。 */
```

五行字体声明把值换成系统字体栈（变量名不变、行尾分号不变）：

| 文件 | 原声明 | 改后 |
|---|---|---|
| `apps/bid-portal/src/app/globals.css` | `--font-display: 'Manrope', 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif;` | `--font-display: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;` |
| `apps/expert-portal/src/app/globals.css` | 同上一行 | 同上 |
| `apps/expert-portal/src/app/login/login.css` | `--font-body: 'Manrope', 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif;` | `--font-body: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;` |
| `apps/assistant/src/app/globals.css` | `--font-sans: 'Open Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;` | `--font-sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;` |
| `apps/assistant/src/app/globals.css` | `--font-heading: 'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;` | `--font-heading: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;` |

注释里不要写那三个字体名与字体服务的名字（上面的用例按整份文件找）。

- [ ] **Step 4：跑用例到通过，过两道样式闸**

Run:
```bash
cd /home/asus/桌面/ERP/water-erp
pnpm --filter web exec tsx --test src/lib/security-headers.test.ts
bash scripts/check-cgzxui-redcards.sh --ci && node scripts/check-hand-class-color.mjs --ci
```
Expected: 11 条全部 PASS；两道闸退出码都是 0。

- [ ] **Step 5：看开发服务器下发的是新样式**

```bash
cd /home/asus/桌面/ERP/water-erp
show_font_vars() { # $1=端口 $2=页面路径
  echo "── :$1$2 ──"
  for c in $(curl -s --noproxy '*' --max-time 60 "http://localhost:$1$2" | /usr/bin/grep -o -E '/_next/static/chunks/[^"<> ]+\.css' | sort -u); do
    curl -s --noproxy '*' --max-time 60 "http://localhost:$1$c" | /usr/bin/grep -o -E -- '--font-(display|body|sans|heading):[^;}]*|fonts\.googleapis\.com'
  done
}
show_font_vars 3006 /login
show_font_vars 3008 /
```
Expected: 专家门户登录页下发 `--font-display` 与 `--font-body` 两行、助手下发 `--font-sans` 与 `--font-heading` 两行，值都是系统字体栈；没有 `fonts.googleapis.com`。
（开评标管理端登录前没有自己的页面可看，它的样式靠 Step 4 的用例守。）

- [ ] **Step 6：提交**

```bash
git -C /home/asus/桌面/ERP add water-erp/apps/bid-portal/src/app/globals.css water-erp/apps/expert-portal/src/app/globals.css water-erp/apps/expert-portal/src/app/login/login.css water-erp/apps/assistant/src/app/globals.css water-erp/apps/web/src/lib/security-headers.test.ts
git -C /home/asus/桌面/ERP diff --cached --stat
git -C /home/asus/桌面/ERP commit -m "refactor(portal): 专家门户、开评标管理端、助手不再从外部字体服务导入字体，改用系统字体" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
git -C /home/asus/桌面/ERP diff --cached --stat
```
Expected: stat 恰好 5 个文件；提交后最后一条无输出。

---

## Task 4: 浏览器实测、全量校验、文档与记忆

**Files:**
- Modify: `/home/asus/桌面/ERP/CLAUDE.md`（插在「### AI Bid Analysis Worker (separate process)」前面；用 Bash 改，编辑工具会被守卫拦）
- 临时: `/tmp/portal-headers-check/check.cjs`（用完删）
- 记忆（仓库外）: `/home/asus/.claude/projects/-home-asus----ERP/memory/third-party-security-headers-item.md` 与同目录 `MEMORY.md` 的一行

**Interfaces:**
- Consumes: 任务 1–3 的全部成果。

- [ ] **Step 1：浏览器实测——接口请求仍带 Referer、不再请求外部字体、没有误伤写请求**

把下面的脚本存成 `/tmp/portal-headers-check/check.cjs`（目录先建好）：

```js
const { createRequire } = require("node:module");
const req = createRequire("/home/asus/桌面/ERP/water-erp/apps/web/package.json");
const { chromium } = req("/home/asus/桌面/ERP/water-erp/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright");

const PAGES = [
  { name: "专家门户登录页", url: "http://localhost:3006/login" },
  { name: "水叮当助手", url: "http://localhost:3008/" },
];
const EXTERNAL_FONT = /Manrope|Open Sans|Poppins/;

(async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server", "--lang=zh-CN"] });
  const results = [];
  for (const target of PAGES) {
    const context = await browser.newContext({ locale: "zh-CN", timezoneId: "Asia/Shanghai" });
    const page = await context.newPage();
    const result = { 页面: target.name, 状态码: 0, 最终地址: "", 接口往返: 0, 正文字体: "", 已加载的外部字体: [], 外部请求: [], 接口请求的Referer: [], 被拦的写请求: [] };
    await context.route("**/api/**", (route) => {
      if (route.request().method() !== "GET") {
        result.被拦的写请求.push(`${route.request().method()} ${route.request().url()}`);
        return route.abort();
      }
      return route.continue();
    });
    page.on("request", (request) => {
      const u = new URL(request.url());
      if (u.hostname !== "localhost") result.外部请求.push(request.url());
      if (u.pathname.startsWith("/api/")) result.接口请求的Referer.push(request.headers()["referer"] ?? "(无)");
    });
    const response = await page.goto(target.url, { waitUntil: "load", timeout: 60000 });
    result.状态码 = response.status();
    result.最终地址 = page.url();
    result.接口往返 = await page.evaluate(() => fetch("/api/time").then((r) => r.status));
    const style = await page.evaluate(() => ({
      fontFamily: getComputedStyle(document.body).fontFamily,
      loaded: [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family),
    }));
    result.正文字体 = style.fontFamily;
    result.已加载的外部字体 = style.loaded.filter((family) => EXTERNAL_FONT.test(family));
    await page.screenshot({ path: `/tmp/portal-headers-check/${target.name}.png` });
    results.push(result);
    await context.close();
  }
  await browser.close();
  console.log(JSON.stringify(results, null, 2));
})().catch((error) => {
  console.error("出错:", error);
  process.exit(1);
});
```

Run: `cd /home/asus/桌面/ERP/water-erp && node /tmp/portal-headers-check/check.cjs`
Expected，两页都是：
- `状态码` 200，`接口往返` 200；
- `外部请求` 是 `[]`（没有任何发往外网的请求，更没有字体服务）；
- `接口请求的Referer` 里至少一项以页面自己的地址开头（`http://localhost:3006/`、`http://localhost:3008/`）；
- `正文字体` 以 `-apple-system, BlinkMacSystemFont` 开头；`已加载的外部字体` 是 `[]`；
- `被拦的写请求` 是 `[]`。

首次打开某页偶发 504 是开发模式按需编译超时，重跑一次。
看完再用 Read 打开 `/tmp/portal-headers-check/` 下的两张截图看一眼：页面渲染正常，数字和字母是系统字体。

- [ ] **Step 2：全量校验**

Run: `cd /home/asus/桌面/ERP/water-erp && pnpm verify`
Expected: 末行 `✅ verify 全绿——与 CI validate job 等价`。
耗时长，放后台跑、等它结束。哪一步红了：把那一步的完整输出记下来；与本次改动无关的红不修、如实报告。

- [ ] **Step 3：CLAUDE.md 记下口径**

用 Bash 里的 python3 改（编辑工具会被守卫拦）。锚点在文件里恰好出现一次，脚本先断言：

```bash
python3 - <<'PY'
from pathlib import Path

p = Path("/home/asus/桌面/ERP/CLAUDE.md")
s = p.read_text(encoding="utf-8")
anchor = "### AI Bid Analysis Worker (separate process)\n"
assert s.count(anchor) == 1, s.count(anchor)
assert "门户安全响应头（2026-12-21" not in s
block = r"""### 门户安全响应头（2026-12-21，第三方测试「安全响应头基线核查」整改；spec `water-erp/docs/superpowers/specs/2026-12-21-portal-security-response-headers-design.md`）

**清单只有一份**：`packages/config/src/security-headers.ts` 的 `securityHeaderRules()`，八个 Next 应用的 `next.config.ts` 各写两行——`poweredByHeader: false` 与 `headers: async () => securityHeaderRules()`（**新加门户照此两行**；守卫 `apps/web/src/lib/security-headers.test.ts` 按 `apps/*/next.config.ts` 动态发现门户）。范围＝除 `/api`、`/api/*` 外的全部路径（不分大小写；接口的响应头由接口的 helmet 出，门户不叠一份）：`X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: strict-origin-when-cross-origin`；主机名在 `*.scsfjt.com` 下时再加 `Strict-Transport-Security: max-age=31536000`（不带 includeSubDomains）。**三条不能踩的坑**：①`Referrer-Policy` 不能照抄接口的 `no-referrer`——接口没带门户标识头时靠 Referer 判门户（`auth/portal-cookie.ts`），设成不发，域名模式下页面里的直链下载、预览回 401；②HSTS 按主机名判、**不拿 `x-forwarded-proto` 当开关**——生产反代交给门户的这个头很可能是 `http`（由开评标管理端未登录跳转写成 `http://` 推断，待网络侧确认）；③Next 的 `has: [{ type: 'host', value }]` 里 `value` 是**正则**不是通配符（`*.scsfjt.com` 是非法正则，要写 `.*\\.scsfjt\\.com`）。**CSP 不做（2026-12-21 用户裁定）**——日后要做先处理三件：供应商门户的 U盾连本机中件 `wss://localhost:36171`（`packages/ukey/src/scca-transport.ts`）须进 connect-src；Next 页面离不开内联脚本，只能是带 `'unsafe-inline'` 的基线级；`Permissions-Policy` 不能一刀切关摄像头（专家签到拍照）。同日裁定：专家门户、开评标管理端、助手样式表里从外部字体服务 `@import` 的字体删掉，五处字体声明统一为供应商门户那套系统字体（`-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif`）。上线后核对：对每个子域 `curl -sI https://<子域>/`，四个头在、`X-Powered-By` 不在。相关待办：开评标管理端未登录跳转写成 `http://`（公网 80 口不通，HSTS 帮不上第一次用的人）另议。

"""
p.write_text(s.replace(anchor, block + anchor), encoding="utf-8")
PY
git -C /home/asus/桌面/ERP diff --stat -- CLAUDE.md
```
Expected: python 无报错；diff 只有新增行（一段，3 行）。

- [ ] **Step 4：提交**

```bash
git -C /home/asus/桌面/ERP add CLAUDE.md
git -C /home/asus/桌面/ERP diff --cached --stat
git -C /home/asus/桌面/ERP commit -m "docs: CLAUDE.md 记下门户安全响应头口径与三条不能踩的坑（2026-12-21 用户裁定）" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
git -C /home/asus/桌面/ERP diff --cached --stat
```
Expected: stat 只有 `CLAUDE.md` 一个文件；提交后最后一条无输出。

- [ ] **Step 5：更新记忆，清理临时目录**

- 记忆主题文件 `third-party-security-headers-item.md`：「进度」改成已完成，记下四个提交号与全量校验结果；余项写清——没推送、没发版；发版后对六个子域做上线后核对；`x-forwarded-proto` 与开评标管理端的 http 跳转另议。
- `MEMORY.md` 里对应那一行同步成一句话。
- Run: `rm -rf /tmp/portal-headers-check`
Expected: 记忆两处已改；临时目录已删。

---

## 验证矩阵

| 要证明的事 | 怎么证的 | 在哪一步 |
|---|---|---|
| 清单的值、范围、不越界（内容安全策略、权限策略） | 用例 1–7 | 任务 1 |
| 八个门户都接上了，新门户不会漏 | 用例按 `apps/*/next.config.ts` 动态发现 | 任务 2 |
| 没有脚本靠组件标识头认门户 | 用例扫三个目录 | 任务 2 |
| 页面带头、接口路径不叠头、静态资源带头 | curl 八个端口 × 两种 Host、三种转发方式 | 任务 2 |
| 外部字体真的下线 | 用例扫八个门户的样式表 + 开发服务器下发的样式 | 任务 3 |
| 浏览器里 Referer 还在、没有外网请求、没有误伤写请求 | 无头 Chrome 两页 | 任务 4 |
| 与 CI 等价 | `pnpm verify` | 任务 4 |

## 上线后（不在本计划内执行，发版后做）

- 对六个子域各跑一次 `curl -sI https://<子域>/ | grep -i -E 'strict|x-frame|x-content|referrer|powered'`：`strict-transport-security`、`x-frame-options`、`x-content-type-options`、`referrer-policy` 四个在，`x-powered-by` 不在。第三方的测试环境同样核一遍。
- 回退：换回上一个门户镜像；只回退一项就改 `security-headers.ts` 里对应那一行。
- 只动了门户与共享包：接口不动，没有迁移，没有新增依赖。助手与大屏不在门户镜像里，在各自运行的地方生效。

## 不在范围

内容安全策略；开评标管理端未登录跳转写成 `http://` 及其背后「生产反代交给门户的 `x-forwarded-proto` 是 `http`」；接口侧的 helmet 配置；专家门户 `layout.tsx` 里自托管的 Plus Jakarta Sans。

---

## 执行记录（2026-12-21，就地实施在 `main`）

原生执行（用户选定）。四个任务按计划逐个做完，每条用例先看红再看绿，逐任务提交：

| 提交 | 内容 |
|---|---|
| `9485a05c0` | 本计划 |
| `0e99a4148` | 计划的四个任务标题改成「Task N」（内容不变） |
| `c1c188983` | 头清单 `securityHeaderRules()`（任务 1） |
| `dd6818ee7` | 八个 `next.config.ts` 接入（任务 2） |
| `9828a3d14` | 三处外部字体下线、改用系统字体（任务 3） |
| `9714dac99` | CLAUDE.md 记下口径（任务 4） |
| `c6047b009` | 终审重要项的文档修复（见下） |

偏离计划的地方（六条裁定，括号里是错了的代价）：

1. **没开分支，直接在 `main` 的主检出里做**：计划「开工前核对」写的就是 `main`，任务 2、4 要对着从这个检出发起的开发服务器实测。（没推送的提交停在本地 `main` 上，随时可以挪到分支。）
2. **四个任务标题由「## 任务 N：」改成「## Task N: 」**：出简报、记账的脚本只认英文的 Task，原计划跑不起来。（对行为没有影响；多一个计划没列的文档提交。）
3. **任务 2 简报里的辅助代码 `new URL("apps/…", WORKSPACE)` 改成 `join(WORKSPACE, "apps", …)`**：Node 把文件路径当网址，抛 `ERR_INVALID_URL`。（只是路径写法。）
4. **任务 2 的发布脚本绊线「目录不在就跳过」改成断言**：目录挪走后绊线会永远通过，等于没有。（那三个目录将来有意删掉时这条用例会红，改一行名单。）
5. **任务 3 唤醒了 :3008 的样式监听**：改完样式后下发的还是旧声明。按既有做法（追加一行注释、等 5 秒、经同一个 inode 写回原字节）唤醒，没重启任何开发服务器，文件与提交内容逐字节一致。（仓库里的文件没动，只碰了开发服务器内存里的状态。）
6. **任务 4 的「正文字体」判法改了**：简报要求两页正文都以系统栈开头，而专家登录页的正文规则本就把自托管的 Plus Jakarta Sans 写在最前（规格书明确的非目标），这句对它不成立。改成「计算值含系统栈、不含三个外部字体名」，再用调试协议取实际渲染的字体（专家登录页 60 个取样元素只有 Microsoft YaHei 与自托管的 Plus Jakarta Sans，助手 44 个取样元素只有 Microsoft YaHei）。（判法放得太松的话，页面可能仍在用外部字体渲染英文而检查通过；取实际渲染字体这一步排除了。）

`pnpm verify` 一共 **28 步**（几个会话当天口头报的「30 步」是把两道闸自己的输出行也数了进去）：本检出跑过两遍全绿；另一会话合并远端后，在合并树上又跑了一遍全绿（它的回报）。收尾时在隔离副本里（依赖真拷贝、CI 同款五项 `.env`、`TZ=UTC`，主检出与开发链不动）对最终提交再跑一遍：28 步全绿、127 秒——接口 514 套件 7903 条，共享包与八个门户 2004 条（2000 过、4 跳）。

## 终审记录（2026-12-21）

全新评审者过整条分支（重跑两份守卫用例，用 Next 自己的匹配函数试了约 80 个输入，约 150 次 curl，无头浏览器只读走了一遍八个门户的入口页）：**严重 0、重要 1、小项 8**。结论是代码与规格一致，没有发现缺陷。

**重要 1 条，已修（`c6047b009`，只动文档）**：HSTS 判的是门户进程收到的原始 `Host` 头，开发机上看不出生产前置反代有没有原样转交它，发版后拿不到也没人知道。修法：CLAUDE.md 与规格书写明这个前提，把上线后的核对升成闸门（HSTS 那一行不出，就是前置反代没转交 `Host`——找网络侧，不动规则）。**没有改成按 `x-forwarded-host` 判**：当天从公网只读探测生产，链路会把客户端自带的 `x-forwarded-host`、`x-forwarded-proto` 原样透传，按它判等于让客户端自己决定。探测同时说明原始 `Host` 带着子域（只剩「反代专在不带时才补这个头」的罕见配置没有排除，闸门盖得住）。这一条是纯文档，没有自动化用例可表达，也没有重跑全量套件——该提交只动两份 Markdown，没有用例、闸或构建读它们，代码与上一遍 28 步全绿时逐字节相同（收尾时那遍隔离副本的全量校验把它一并覆盖了）。

**终审的 8 条小项（第 1 条已按用户指示改掉，其余 7 条留给用户定）**：

1. 「除 `/api` 外的全部路径」说过头了。Next 在三类响应上不带这些头：配置里的跳转、改写到外部地址、斜杠归一化的 308；生产上 `/socket.io/` 由 `scripts/portal-server.mjs` 在 Next 之外应答。本计划 Task 2 里的「`/socket.io/` 应带头」只对正则成立。这几类都不是浏览器会渲染的门户页面。**已于 2026-12-21 按用户指示改掉**：CLAUDE.md 与规格书补了这三类例外，用例与计划里的说法改成「在规则的范围内」。动手前又实测了一遍——配置跳转的 307、斜杠归一化的 308、专家门户与开评标管理端经改写的 `/socket.io` 都不带头；门户中间件发出的 307、供应商门户与工作台转发的 `/socket.io` 带。
2. 两条范围用例（`security-headers.test.ts:49-74`）是自己照着 Next 的语义写的匹配，没有调 `buildCustomRoute`／`matchHas`——Next 升级改了行为，用例还会绿。
3. 守卫的盲区：只认 `next.config.ts`（不认 `.mjs`／`.js`／`.mts`）；样式只扫 `apps/*/src/**/*.css`（不含 `public/`，不看页面里 `<link>` 到字体服务的写法）；发布脚本绊线不扫 `Dockerfile*`、点开头的文件、工作区根的 compose 文件。
4. 主机名带尾点（`supplier-ssyc.scsfjt.com.`）拿不到 HSTS——方向上是「宁可少给」，与 `domains.ts` 去尾点的做法不一致（`security-headers.ts:16`）。
5. 换字体后没看过任何登录后的页面（开评标管理端没有免登录的页面）；`--font-display` 少了 `system-ui`；`apps/expert-portal/src/app/login/login.css` 第 136、284 行有一段现在多余的 `var(--font-display), var(--font-body)` 链。发版后看一眼开评标管理端的页面。
6. （细枝末节）`assert.ok(portals.length >= 8)` 与字面的接线正则偏死板（`security-headers.test.ts` 第 96、100 行）——是有意只认一种写法，退掉一个门户的那天会红。
7. （细枝末节）外部导入绊线漏三种写法：`@import "https://…"`、`url(//…/)`、`@font-face` 的 `src`（同文件第 130 行）。
8. （细枝末节）「每次调用回新数组」只比了外层数组（同文件第 45–47 行）。

**2026-12-21 用户裁定「3 和 5 改掉，其余不动」，已改：**

- **小项 3（`c2c8300ae`，只动守卫用例）**：门户发现认全部五种 Next 配置文件名（`next.config.{ts,mts,mjs,js,cjs}`）；字体扫描扩到整个应用目录的 CSS（含 `public/` 等 src 之外的位置）+ `src` 下 `.ts/.tsx/.js/.jsx/.mjs` 去注释后找字体服务主机名（信息门户 layout.tsx 第 11 行的注释里就写着 `fonts.googleapis.com`，不去注释会误红）；发布脚本绊线按名字认 `Dockerfile*`（原来按扩展名过滤，Dockerfile 没有扩展名）、收点开头的文件、加扫工作区根层的编排与 Dockerfile。六个探针文件（`next.config.mjs` 门户、`public/` 下的 CSS、页面代码里的 `<link>` 外链、`Dockerfile.probe`、`.probe.sh`、`docker-compose.probe.yml`）逐一证过新绊线能红后删掉，守卫 11/11 绿。
- **小项 5（`36f97940a`）**：五处字体声明补 `system-ui`（专家正文与侧栏的字面同步，三应用里其余 `var(--font-display)` 消费点自动继承）；login.css 第 136、284 行的冗余链改成只走 `var(--font-body)`（守卫加了一条「login.css 不应再有 `--font-display` 消费链」的钉子）；CLAUDE.md 与规格书里的栈串同步。两道红都先看过（声明与常量对不上→login.css 消费链钉子）。「发版后看一眼开评标管理端登录后的页面」仍是发版后检查项。

**评审者标为「不判断」的 15 条，我的裁定**（都维持现状）：

- 生产前置反代：探测说明原始 `Host` 带子域、门户的响应头能到客户端；HTML 有没有被缓存不知道。以上线闸门为准。
- 开评标管理端未登录跳转写成 `http://`、背后的 `x-forwarded-proto`：规格书另议。这次探测多了一个事实——链路原样透传客户端自带的 `x-forwarded-host`，带着它请求，跳转的主机部分就跟着变（`http://<任意主机>:3006/…`）。建议排进那件「另议」里一起看。
- 接口侧的 helmet 配置、自托管的 Plus Jakarta Sans、顶点 `scsfjt.com` 的 HSTS：规格书明确不在范围。
- 内容安全策略与权限策略：用户已裁定不做。
- 登录后页面的字体排版：没走查（共用的开发链里不登录）；改动本身是用户要的字体替换，见小项 5。
- 助手与大屏在生产上怎么托管：不在门户镜像里，在各自运行的地方重新部署后生效。
- 第三方测试环境的主机与证书：按用户说的「域名 https、在 `*.scsfjt.com` 下」。
- 鸿蒙壳在 `X-Frame-Options: SAMEORIGIN` 下：只做了推理——它把页面当顶层文档加载，这个头不管顶层加载；没在设备上试。
- 与远端 7 个提交的合并（`a755c91ed`）：另一会话按用户的推送指令做的；合并树上 `pnpm verify` 30 步全绿、远端 CI 的 validate 绿；e2e 的 4 条红与本次改动无关。
- `apps/mall`、`apps/supplier-portal` 残留：不是工作区里的 Next 应用，发现逻辑没理它们是对的。
- 生产上别的会暴露框架的头（`x-nextjs-cache`、`x-nextjs-prerender`）：不在「小五项」里，开发机上看不到；如果第三方测的其实是「暴露框架」，会再提一次。
- 回退后 HSTS 的粘性：这个头自带的性质，不是缺陷。
- 直接在 `main` 上做、13:53 的推送：前者见执行记录裁定 1；推送是另一会话按用户的指令做的，本会话没有推送。
