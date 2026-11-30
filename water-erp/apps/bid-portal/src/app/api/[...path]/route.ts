import type { NextRequest } from 'next/server';
import { forwardApiRequest } from '@/lib/api-forward';

/**
 * 门户同源 /api 的转发入口（取代 next.config rewrites 里的 /api/:path*，2026-11-30 报错直出用户检查清单 5.4 第 1 条）。
 * 怎么转发、回源失败时回什么，见 src/lib/api-forward.ts。
 *
 * 仍留在 next.config 里的 /socket.io 两条 rewrite 不在此处：浏览器到门户这一段的连接升级请求进不了
 * 路由处理程序，只能由 Next 自己转发（升级过不了就降级成轮询，设计内）。
 */

export const dynamic = 'force-dynamic';

/** 回源空闲上限（沿用此前 rewrite 的 300 秒）：开评标现场的同步重操作（签字包生成、开标记录签字页）
 *  等槽最长 30 秒、单次 Word 转 PDF 最长 60 秒，首字节容易晚于 30 秒。 */
const IDLE_TIMEOUT_MS = 300_000;

async function handle(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  return forwardApiRequest({
    method: request.method,
    pathname,
    search,
    headers: request.headers,
    body: request.body,
    signal: request.signal,
    portal: 'bid',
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
