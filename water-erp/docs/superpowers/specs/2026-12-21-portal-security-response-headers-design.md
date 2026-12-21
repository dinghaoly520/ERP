# 门户安全响应头基线与三处谷歌字体下线 — 设计

**日期**：2026-12-21（用户裁定）
**背景**：第三方测试报告「步骤 4 安全响应头基线核查」记为「部分通过·中危改进项」：门户页面响应只有 `X-Powered-By: Next.js`，没有 HSTS、CSP、`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`。2026-12-18 从开发机走公网只读复测，六个子域（`ssyc` / `supplier` / `expert` / `procurement` / `bid` / `mobile-ssyc`，都在 `.scsfjt.com` 下）的页面响应都是这样，不止报告说的四个门户；同一域名下的 `/api/*` 五个头都有（接口的 helmet，`apps/api/src/main.ts`）。

## 裁定（2026-12-21）

- 做「小五项」：关 `X-Powered-By`，加 `X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`、HSTS。
- CSP 不做。
- 专家门户、开评标管理端、助手三处样式表里的谷歌字体删掉，走系统字体。
- 第三方测试环境是域名 https，域名也在 `*.scsfjt.com` 下。
- 没有别的系统把门户页面嵌在 iframe 里。

## 口径

八个 Next 应用（信息门户、供应商门户、采购管理工作台、专家门户、开评标管理端、水叮当助手、大屏、移动驾驶舱）一个做法，头清单只有一份实现。

| 响应头 | 值 | 什么时候下发 |
|---|---|---|
| `X-Powered-By` | 不下发 | 恒 |
| `X-Content-Type-Options` | `nosniff` | 除 `/api` 以外的全部路径（三类例外，见下） |
| `X-Frame-Options` | `SAMEORIGIN` | 同上 |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | 同上 |
| `Strict-Transport-Security` | `max-age=31536000` | 同上，且主机名在 `*.scsfjt.com` 下 |

- **范围排除 `/api`**：那部分的头由接口出（含接口自己的 `Referrer-Policy: no-referrer`），门户不叠一份。
- **「除 `/api` 以外的全部路径」说的是规则的范围，不等于每类响应都带头**（2026-12-21 终审小项 1，开发机实测）：`next.config.ts` 里 `redirects()` 发出的跳转（开评标管理端的 `/bid/open`）、`rewrites()` 改写到完整网址的响应（助手的 `/api/*`，专家门户与开评标管理端的 `/socket.io`）、连续斜杠归一化的 308——这三种响应不带门户加的头，是 Next 自身的行为，不是漏配（`next/dist/server/lib/router-utils/resolve-routes.js` 对前两种回 `resHeaders: null`，第三种在规则匹配之前就返回）。生产上 `/socket.io/*` 由 `scripts/portal-server.mjs` 在 Next 之外应答，也不带。页面、静态文件、路由处理程序、`proxy.ts` 发出的 307，以及 `proxy.ts` 转发的 `/socket.io`（开发与端口访问下的供应商门户、工作台）照常带。
- **`Referrer-Policy` 不能用 `no-referrer`**：接口在没带门户标识头时，靠 `Referer` 判断请求来自哪个门户（`apps/api/src/auth/portal-cookie.ts`）。生产域名模式下页面里的直链下载、预览就是这么判的；设成不发，这些请求会回 401。`strict-origin-when-cross-origin` 与浏览器默认相同，行为不变。
- **HSTS 按主机名判，不看 `x-forwarded-proto`**：生产开评标管理端未登录时跳的是 `http://expert-ssyc.scsfjt.com/login?forceLogin=1`，这个协议取自 `x-forwarded-proto`（`apps/bid-portal/src/proxy.ts`）。也就是说，用户走 https 进来，生产反代交给门户的很可能是 `http`（推断，见「另议」）。拿这个头当开关，生产上永远不会下发。按域名家族判没有这个问题：域名访问恒为 https，端口与 IP 访问是 http，不下发。
- **HSTS 不带 `includeSubDomains`、不申报 preload**：这些主机名下没有更深的子域；有效期与接口下发的相同（一年）。
- **本机按域名联调不受影响**：`http://<子域>:端口` 访问开发服务器也会收到这个头，浏览器对明文响应不记 HSTS。这只对没有既有记录的浏览器成立——访问过生产的浏览器早已被接口的 helmet（`includeSubDomains`）把各子域钉了一年，域名模式联调（hosts 把 `*.scsfjt.com` 指到本机）时浏览器会把明文地址自动改成 https、页面打不开；用没访问过生产的浏览器配置，或在 `chrome://net-internals/#hsts` 删掉该域名记录。
- **字体**：三处 `@import` 谷歌字体的行删掉，字体栈换成供应商门户已用的那套单一系统栈（`apps/supplier-portal-next/src/app/globals.css`）。能连上谷歌字体的网络上，数字和英文字母会从 Manrope／Poppins 变成系统字体；连不上的网络本来显示的就是系统字体。

## 现状里与改法有关的事实

- 8 个 `next.config.ts` 都没有配 `headers()`，也没有关 `poweredByHeader`。其中专家门户、开评标管理端、助手的 `next.config.ts` 已经在引 `@water-erp/config`，8 个门户的 `package.json` 都声明了它是依赖；门户镜像先构建共享包再构建门户。
- Next 16.2.3 的「按主机名条件下发」（`has: [{ type: 'host', value }]`）把 `value` 当**正则**用：`new RegExp('^' + value + '$')`，匹配的是去掉端口、转成小写后的 `Host` 头（`next/dist/shared/lib/router/utils/prepare-destination.js` 的 `matchHas`）。写 `*.scsfjt.com` 不是通配符，是非法正则。
- `headers()` 的规则在路由阶段并进响应头（`next/dist/server/lib/router-utils/resolve-routes.js`），页面、静态文件、路由处理程序、`proxy.ts` 发出的跳转都会带上。
- 门户里预览用的 iframe 都是同源地址或 blob 地址，`SAMEORIGIN` 不影响它们；它限制的只是「别的网站把门户页面嵌进 iframe」。
- 专家门户签到拍照用摄像头（`apps/expert-portal/src/components/signin-camera.tsx`）。本次不下发 `Permissions-Policy`；日后要加，不能一刀切关摄像头。
- `.impeccable.md` 没有字体规定。专家门户 `layout.tsx` 用 `next/font/google` 引的 Plus Jakarta Sans 是构建期打进产物的自托管字体，运行时不请求外网，不动。
- 开发机不走代理能连上谷歌字体（2026-12-21 实测 0.19 秒），删掉后三处应用在这台机器上能看出字体变了。

## 落点

1. **`packages/config/src/domains.ts`**：`DOMAIN_FAMILY` 由文件内常量改为导出。
2. **`packages/config/src/security-headers.ts`（新增）**，并在 `index.ts` 导出：

   ```ts
   export interface SecurityHeaderRule {
     source: string;
     has?: Array<{ type: 'host'; value: string }>;
     headers: Array<{ key: string; value: string }>;
   }

   /** 除 /api 以外的全部路径 */
   const PAGE_PATH_SOURCE = '/((?!api(?:/|$)).*)';
   /** has: host 的 value 是正则（Next 的 matchHas），匹配去掉端口的小写主机名 */
   const HSTS_HOST_PATTERN = `.*\\.${DOMAIN_FAMILY.replace(/\./g, '\\.')}`;

   export function securityHeaderRules(): SecurityHeaderRule[] {
     return [
       {
         source: PAGE_PATH_SOURCE,
         headers: [
           { key: 'X-Content-Type-Options', value: 'nosniff' },
           { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
           { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
         ],
       },
       {
         source: PAGE_PATH_SOURCE,
         has: [{ type: 'host', value: HSTS_HOST_PATTERN }],
         headers: [{ key: 'Strict-Transport-Security', value: 'max-age=31536000' }],
       },
     ];
   }
   ```

   类型按 Next 的 `Header[]` 写成结构兼容的形状，`packages/config` 不引入 `next`。
3. **8 个 `next.config.ts`**：各加两行——`poweredByHeader: false`，`headers: async () => securityHeaderRules()`。
4. **样式表四处**：`apps/bid-portal/src/app/globals.css`、`apps/expert-portal/src/app/globals.css`、`apps/assistant/src/app/globals.css` 各删第 1 行的 `@import`；`--font-display`（前两处）、`--font-body`（`apps/expert-portal/src/app/login/login.css`）、`--font-sans` 与 `--font-heading`（助手）换成系统栈 `-apple-system, BlinkMacSystemFont, system-ui, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif`。
5. **守卫用例**：`apps/web/src/lib/security-headers.test.ts`（:3005 的 node:test 一份，读全部门户）。
6. **CLAUDE.md**：记下这套口径与两条不能踩的坑。

## 备选（不取）

- **8 个 `next.config.ts` 各抄一份规则**：会漂；`@water-erp/config` 本来就是跨门户常量的家，一半门户的配置文件已经在引它。
- **HSTS 拿 `x-forwarded-proto` 当开关**：见「口径」，生产上下发不了。
- **HSTS 对所有请求下发、不挑主机名**：开发与内网的 http 访问也会收到。浏览器虽然不记，但没有必要，也不便在日志里分辨。
- **`Referrer-Policy` 与接口一致用 `no-referrer`**：域名模式下直链下载、预览回 401。
- **规则覆盖 `/api`**：同一条响应上会出现两个不同的 `Referrer-Policy`（接口 `no-referrer`、门户 `strict-origin-when-cross-origin`），浏览器取后一个，等于悄悄改了接口的口径。
- **在 nginx 上加头**：生产门户的 nginx 不归我们改；2026-10-23 域名部署设计 §D9 写的 `deploy/nginx/` 模板从没进过仓库。
- **把三处字体改成自托管**：用户选了系统字体。
- **基线级 CSP（带 `'unsafe-inline'`）或只上 Report-Only**：用户裁定不做。

## 测试

**守卫用例（`apps/web/src/lib/security-headers.test.ts`）**

- `securityHeaderRules()` 回两条规则：路径范围都是 `PAGE_PATH_SOURCE`；第一条三个头的键与值逐一相等；第二条带 `has`（`type: 'host'`）且只有一个 `Strict-Transport-Security`，值是 `max-age=31536000`。清单里没有 `Content-Security-Policy`、`Permissions-Policy`。
- 路径范围：按 `^…$` 当正则用，`/`、`/login`、`/bid/project/x`、`/_next/static/chunks/a.css` 命中，`/api`、`/api/time` 不命中。
- 主机名范围：按 Next 的做法（去掉端口、转小写、`new RegExp('^' + value + '$')`），六个子域都命中，`ssyc.scsfjt.com:3002` 也命中；`localhost`、`127.0.0.1`、`10.10.7.20`、`scsfjt.com`、`evil-scsfjt.com`、`scsfjt.com.evil.example` 都不命中。
- 8 个 `next.config.ts`（去注释后读）：都有 `poweredByHeader: false`、都从 `@water-erp/config` 引了 `securityHeaderRules` 并交给 `headers`。
- 8 个门户的样式表（`apps/*/src/**/*.css`）：没有 `fonts.googleapis.com`，没有指向 http(s) 的 `@import url(…)`；`Manrope`、`Open Sans`、`Poppins` 三个名字不再出现。

**本机实测（改完后在开发服务器上做）**

- `curl -D - http://localhost:3002/`：有 `X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`，没有 `X-Powered-By`，没有 `Strict-Transport-Security`。
- 同一个地址带 `Host: supplier-ssyc.scsfjt.com`：多出 `Strict-Transport-Security: max-age=31536000`。
- `/api/time`、`/_next/static/…`、`/login`（`proxy.ts` 发出的 307）各看一次：接口路径上没有门户加的头，其余都带。
- 八个门户各抽首页一次，核对清单一致。
- 无头浏览器打开专家门户登录页、开评标管理端、助手各一页：页面正常渲染，字体是系统字体；页面发出的 `/api` 请求仍带 `Referer`。

**上线后（生产与第三方的测试环境，从外面只读）**

对每个子域执行 `curl -sI https://<子域>/ | grep -i -E 'strict|x-frame|x-content|referrer|powered'`：四个头在、`X-Powered-By` 不在。**这一步是闸门**（2026-12-21 终审补）：`strict-transport-security` 每个子域都必须出一行；不出先查前置反代转交的 `Host`，处置见「部署与回退」。

## 部署与回退

- 只动门户与共享包，接口不动，没有迁移，没有新增依赖。助手与大屏不在门户镜像里，在它们各自运行的地方生效。
- `@water-erp/config` 改了源码，拉取后要先构建再起门户（既有要求）。
- 回退：换回上一个门户镜像。只回退其中一项的话，改 `security-headers.ts` 里对应的那一行。
- **HSTS 的前提（终审 I-1，2026-12-21 补）**：这条规则判的是门户进程收到的**原始 `Host` 头**（Next 的 `has: host` 只认它），前置反代必须原样转交。反代配置不在仓库里，从公网只读探测过生产：对 `https://bid-ssyc.scsfjt.com/bid` 带 `X-Forwarded-Host: probe.invalid`，未登录跳转变成 `http://probe.invalid:3006/login?forceLogin=1`（开评标管理端的跳转取「`x-forwarded-host || host`」）；不带、带空值时仍是 `http://expert-ssyc.scsfjt.com/login?forceLogin=1`——链路把客户端带的头原样透传、自己不写，原始 `Host` 带着子域（只剩「反代专在不带时才补这个头」这种罕见配置没排除，由下面的闸门兜住）。
- **上线闸门**：发版后对六个子域逐个做下一节的核对，`strict-transport-security` 每个都必须出一行。不出，先查前置反代转交的 `Host`（请网络侧改成原样转交），**不要改成按 `X-Forwarded-Host` 判**——生产链路会把这个头原样透传，客户端可以自己填（探测时就是这样把跳转地址改掉的）。

## 不在范围

- CSP。
- 开评标管理端未登录跳转写成 `http://`，以及它背后「生产反代交给门户的 `x-forwarded-proto` 是 `http`」这件事。HSTS 帮不上这条：第一次用开评标管理端的人还没拿到任何页面头，就已经被跳到连不上的 80 口了。
- 接口侧的 helmet 配置。
- 专家门户 `layout.tsx` 里自托管的 Plus Jakarta Sans。

## 另议

- 请网络那边确认：外层设备到门户 nginx 那一跳，交给门户的 `X-Forwarded-Proto` 是什么。确认是 `http` 的话，读这个头的两处（开评标管理端、专家门户的 `proxy.ts`）要改成按域名家族判协议。
- 日后要做 CSP 时的三个前置，留档：供应商门户的 U盾连本机中件 `wss://localhost:36171`（`packages/ukey/src/scca-transport.ts`），必须放行，否则绑定、签名、投递全断；Next 页面离不开内联脚本，只能是带 `'unsafe-inline'` 的基线级；`Permissions-Policy` 不能一刀切关摄像头。

## 协作注意

工作区已跟踪文件没有未提交改动（2026-12-21 核对）；提交只添加明确的路径。改 `next.config.ts` 会让 `pnpm dev` 链上对应门户的开发服务器重启一次。
