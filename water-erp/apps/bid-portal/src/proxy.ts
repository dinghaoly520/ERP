import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { apiLoopbackOrigin, portalOriginForHost } from '@water-erp/config';

/**
 * 开标管理端（:3007）鉴权拦截。
 *
 * 角色路由：非 bid_expert 角色（admin/bid_host/leader/staff）经"在线开评标系统"(:3006)
 * 登录分流统一写 token_bid cookie 跳到本门户。
 * 本门户读 token_bid、以 X-Portal: bid 调用后端鉴权。
 *
 * 未登录或 token 失效时，跳转"在线开评标系统"登录页（专家门户）。
 * 跨门户跳转按请求 Host 头推导（2026-09-22 平板实测：localhost 打不开；2026-10-26 双轨：
 * *.scsfjt.com 家族访问 → 子域跳转；IP/端口访问 → 同主机+端口）。
 */
const PORTAL = 'bid';
const COOKIE = `token_${PORTAL}`;
// bug#163（2026-11-17）：/socket.io 加入放行——轮询转发走 next.config rewrites（/api/* 则走
// src/app/api/[...path]/route.ts，同样要放行，否则每次接口调用都触发一次 /api/auth/me 鉴权回源），
// 鉴权由 API 网关在握手/连接层做（cookie 原样透传）；匿名握手若被 302 拦死就连不上。
// '/bid/supervision'：监督观看令牌页（2026-12-29）——公开路由仅凭限时令牌可开，
// 鉴权在 API 侧（/api/site-monitor/view 的 t 校验），门户只放行页面本身；先例：专家门户 /tablet/pair。
const publicPaths = ['/api', '/assets', '/socket.io', '/bid/supervision'];
const requestHost = (request: NextRequest) =>
  (request.headers.get('x-forwarded-host') || request.headers.get('host') || '')
    .split(',')[0]
    .trim() || request.nextUrl.hostname;
const requestProto = (request: NextRequest) =>
  (request.headers.get('x-forwarded-proto') || '').split(',')[0].trim();
const expertLoginUrl = (request: NextRequest) => {
  const origin = portalOriginForHost('expert', requestHost(request), requestProto(request));
  return new URL(`${origin}/login?forceLogin=1`);
};

/** 鉴权回源请求头（2026-11-09 限流收口）：透传 X-Forwarded-For——生产 nginx 覆盖式写入
 *  真实客户端 IP，此处原样带给 API（限流/审计 IP 归位）；无 XFF（dev 直连）不设头，
 *  API 落 socket 地址，语义与改前一致。/api/* 数据面走 src/app/api/[...path]/route.ts，
 *  请求头原样透传（没带 X-Portal 时补 bid），无需处理。 */
const authHeaders = (request: NextRequest, cookie: string) => {
  const h: Record<string, string> = { Cookie: cookie, 'X-Portal': PORTAL };
  const xff = request.headers.get('x-forwarded-for');
  if (xff) h['X-Forwarded-For'] = xff;
  return h;
};

export default async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (publicPaths.some(p => pathname.startsWith(p))) {
    return NextResponse.next();
  }

  const token = request.cookies.get(COOKIE)?.value;
  if (!token) {
    return NextResponse.redirect(expertLoginUrl(request));
  }

  try {
    // 鉴权回源：portalURL 在 middleware（无 window）恒落 localhost 占位不可用。server-internal
    // 跳直达本机回环（apiLoopbackOrigin：env 覆盖 > 127.0.0.1:4001）——勿按请求域名推导公网
    // api 子域（hairpin NAT 风险，2026-10-27 复盘）。
    const res = await fetch(
      `${apiLoopbackOrigin()}/api/auth/me`,
      {
        headers: authHeaders(request, `${COOKIE}=${token}`),
      },
    );
    if (!res.ok) {
      return NextResponse.redirect(expertLoginUrl(request));
    }
    const me = await res.json();
    const ALLOWED_ROLES = ['admin', 'bid_host', 'leader', 'staff'];
    if (!ALLOWED_ROLES.includes(me?.role)) {
      return NextResponse.redirect(expertLoginUrl(request));
    }
  } catch {
    return NextResponse.redirect(expertLoginUrl(request));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|icon|apple-icon).*)'],
};

/* middleware bust 2026-10-27 */
