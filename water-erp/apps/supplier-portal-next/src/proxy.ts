import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { apiLoopbackOrigin, renderErrorPage, wantsHtmlPage } from '@water-erp/config';
import { upstreamFailureDetail, upstreamFailureMessage } from './lib/upstream-failure';

// 供应商门户（supplier-portal-next）API 代理 + 登录门禁
// 方案移植自 apps/web/src/proxy.ts；差异点：cookie 名 token_supplier、门户头 supplier，
// 以及游客路由（login / register / register-temporary / 公开回执页 rsvp）。
const AUTH_COOKIE_NAME = 'token_supplier';
// 登录/注册页随机背景池 + cookie 名：随机结果持久化到 cookie（SSR 可读），首帧即最终图，无切换闪烁
const BG_POOL = ['login-bg-1.jpg', 'login-bg-2.jpg', 'login-bg-3.jpg'];
const BG_COOKIE = 'supplier_bg';
const BG_PENDING = 'supplier_bg_pending';
const GUEST_PAGES = ['/login', '/register', '/register-temporary', '/rsvp'];

/** 是否为门户内登录/注册页之间的跳转（登录↔注册↔临时注册↔回执）——此类沿用同一背景，不重投。 */
function isInFlowNavigation(request: NextRequest): boolean {
  const referer = request.headers.get('referer');
  if (!referer) return false;
  try {
    const u = new URL(referer);
    // 同页刷新/同页再次加载视为新进入 → 重投；仅跨页跳转沿用
    if (u.pathname === request.nextUrl.pathname) return false;
    return GUEST_PAGES.some((p) => u.pathname === p || u.pathname.startsWith(p + '/'));
  } catch {
    return false;
  }
}

/** 回源失败的响应：接口调用拿 JSON 错误体；浏览器页面导航（点开直链下载、预览）拿一页中文说明。
 *  2026-11-30 报错直出用户检查清单 漏点 3：此前导航请求看到的也是一段 JSON。页面与判定在
 *  @water-erp/config 的 error-page，API 出错时回的是同一页。 */
function upstreamFailureResponse(request: NextRequest, status: number, code: string, message: string): NextResponse {
  if (wantsHtmlPage(request.method, request.headers.get('accept'))) {
    return new NextResponse(renderErrorPage({ status, message }), {
      status,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
  return new NextResponse(
    JSON.stringify({ statusCode: status, code, error: message }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

export async function proxy(request: NextRequest) {
  // ★ API proxy: forward /api/* to NestJS with full cookie passthrough
  // bug#163（2026-11-17）：/socket.io 同道转发（同源反代——生产门户 vhost nginx 无此 location）；
  // 鉴权在 API 网关握手层做（cookie 重建透传 + x-portal 注入正好补上握手门户判定）；
  // 本门户直连 fetch 无超时计时器，engine.io 长轮询（~25s 挂起）不会被腰斩。
  if (
    request.nextUrl.pathname.startsWith('/api/')
    || request.nextUrl.pathname === '/socket.io'
    || request.nextUrl.pathname.startsWith('/socket.io/')
  ) {
    const targetUrl = `${apiLoopbackOrigin()}${request.nextUrl.pathname}${request.nextUrl.search}`;

    const headers = new Headers();
    request.headers.forEach((value, key) => {
      // expect（100-continue）大文件上传时浏览器/curl 会带，undici 不支持导致上游 fetch 直接失败
      // （"expect header not supported"）→ 502——剥离后再转发（2026-09-10 实测 20MB+ 标书上传全挂）。
      if (!['host', 'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'expect', 'content-length'].includes(key.toLowerCase())) {
        headers.set(key, value);
      }
    });

    // ★ 从 request.cookies 重建 cookie 串 —— Next.js 会把原始 cookie header 解析到
    //    request.cookies API，导致 request.headers.get('cookie') 返回 null。
    const allCookies = request.cookies.getAll();
    if (allCookies.length > 0) {
      headers.set('cookie', allCookies.map((c) => `${c.name}=${c.value}`).join('; '));
    }
    if (!headers.has('x-portal')) headers.set('x-portal', 'supplier');

    const init: RequestInit = { method: request.method, headers };
    if (!['GET', 'HEAD'].includes(request.method)) {
      // 2026-09-18 修复：流式透传（duplex:'half'）被 undici 拒绝（POST 全 502），改 arrayBuffer 缓冲转发（与其他门户同构）；
      // Next 16 proxy 默认请求体上限 ~1.5MB，已在 next.config.ts experimental.proxyClientMaxBodySize 提至 500MB（与 web 一致）。
      init.body = await request.arrayBuffer();
    }

    try {
      const upstream = await fetch(targetUrl, init);
      const resHeaders = new Headers();
      upstream.headers.forEach((value, key) => {
        if (!['content-encoding', 'transfer-encoding', 'set-cookie'].includes(key.toLowerCase())) {
          resHeaders.set(key, value);
        }
      });
      // Set-Cookie 多头逐条透传（undici Headers.forEach+set 会合并多枚为单枚——CA 登录需同时写 token_supplier + 清匿名 cookie）
      const setCookies = (upstream.headers as any).getSetCookie?.() ?? [];
      for (const sc of setCookies) {
        resHeaders.append('set-cookie', sc);
      }
      return new NextResponse(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: resHeaders,
      });
    } catch (e) {
      // 回给页面的只写中文分型文案：页面会把 error 直接 toast 给供应商（lib/authed-file.ts 等），
      // 原始报错会带出英文与内部回环地址（2026-11-30 漏点 1）。原文只进服务端日志。
      console.error(`[proxy] upstream 失败 ${request.method} ${targetUrl}:`, upstreamFailureDetail(e));
      return upstreamFailureResponse(request, 502, 'PROXY_ERROR', upstreamFailureMessage(e));
    }
  }

  const pathname = request.nextUrl.pathname;
  const isGuestPage = GUEST_PAGES.some((p) => pathname === p || pathname.startsWith(p + '/'));

  // 游客页（登录/注册）：SSR 首帧即渲染出随机背景（无「兜底图→随机图」闪烁）。
  // 重投规则：每次「新进入门户」（新标签/地址栏/外部链接/同页刷新，或首次）重投随机；
  // 门户内登录↔注册↔临时注册之间的跨页跳转沿用同一张，避免换页时背景突变。
  if (isGuestPage) {
    // 上次 307 携带的瞬态标记：清除后直接放行，避免重定向死循环
    if (request.cookies.get(BG_PENDING)) {
      const res = NextResponse.next();
      res.cookies.delete(BG_PENDING);
      return res;
    }
    const hasBg = !!request.cookies.get(BG_COOKIE);
    if (hasBg && isInFlowNavigation(request)) {
      return NextResponse.next();
    }
    const pick = BG_POOL[Math.floor(Math.random() * BG_POOL.length)];
    const res = NextResponse.redirect(request.url);
    res.cookies.set(BG_COOKIE, pick, { path: '/', httpOnly: true });
    res.cookies.set(BG_PENDING, '1', { path: '/', httpOnly: true, maxAge: 60 });
    return res;
  }

  // ★ CA 匿名端点（challenge/login/result）：不经 token_supplier 检查——CA 登录在会话建立之前
  const isCaAuthPath = pathname.startsWith('/api/auth/ca/');
  if (isCaAuthPath) {
    // 直接走 proxy forward（API 侧 @Public 自行处理认证）
    // 注：此检查必须在 auth gate 之前——GUEST_PAGES 是页面级（/login 等），不能覆盖 API 路径
  }

  // ★ Auth gate: 非公开页面检查 token_supplier
  const token = isCaAuthPath ? 'ca-anonymous-bypass' : request.cookies.get(AUTH_COOKIE_NAME)?.value;
  if (!token) {
    const loginUrl = new URL('/login', request.url);
    loginUrl.searchParams.set('redirect', request.nextUrl.pathname);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  // 游客/公开路由：login、register、register-temporary（正式+临时注册）、rsvp（回执公开页）
  matcher: [
    '/((?!_next|$|.*\\.(?:png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot)$).+)',
  ],
};
