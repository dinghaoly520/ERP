import type { NextRequest } from 'next/server';
import { forwardApiRequest } from '@/lib/api-forward';

/**
 * 门户同源 /api 的转发入口（取代 next.config rewrites 里的 /api/:path*，2026-11-30 报错直出用户检查清单 5.4 第 1 条）。
 * 怎么转发、回源失败时回什么，见 src/lib/api-forward.ts。
 */

export const dynamic = 'force-dynamic';

/** 回源空闲上限（沿用此前 rewrite 的 120 秒）：大屏只读统计数字。 */
const IDLE_TIMEOUT_MS = 120_000;

async function handle(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  // 大屏只调公开接口、没有登录态，不补门户标识（与此前 rewrite 转发一致）
  return forwardApiRequest({
    method: request.method,
    pathname,
    search,
    headers: request.headers,
    body: request.body,
    signal: request.signal,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
  });
}

// 接口用到的方法都接上（逐个显式导出：路由处理程序的方法名靠静态识别，不走再导出）
export const GET = handle;
export const HEAD = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const OPTIONS = handle;
