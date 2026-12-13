export const DEFAULT_HTTP_REQUEST_TIMEOUT_MS = 900_000;
export const DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS = 65_000;

/**
 * 解析 Express `trust proxy` 配置值。
 * Express 5 `compileTrust` 仅识别 boolean、number（信任跳数）或 IP/CIDR/预设名字符串；
 * 环境变量 `TRUST_PROXY=1` 读进来是字符串 `'1'`，直接传给 Express 会被忽略并退化为不信任代理，
 * 导致全网请求共享代理 IP 的限流桶。
 */
export function parseTrustProxy(raw?: string): boolean | number | string {
  const trimmed = raw?.trim();
  if (!trimmed) return 'loopback';
  const lower = trimmed.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (Number.isSafeInteger(hops)) return hops;
  }
  return trimmed;
}

export interface HttpServerTimeoutTarget {
  requestTimeout: number;
  keepAliveTimeout: number;
  headersTimeout: number;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) return fallback;
  return n;
}

/**
 * 调优 Node HTTP 服务器接收与长连接超时：
 * - `requestTimeout` 默认 15 分钟（覆盖弱网 500MB 分块上传，避免 Node 24 默认 5 分钟掐断为 408；设为 0 表示不限）
 * - `keepAliveTimeout` 默认 65s（大于常见反代默认 60s，避免反代复用刚关闭连接报 502）
 * - `headersTimeout` 严格大于 `keepAliveTimeout`（Node 官方约束，否则可能提前关闭长连接）
 */
export function configureHttpServerTimeouts(
  server: HttpServerTimeoutTarget,
  env: NodeJS.ProcessEnv = process.env,
): HttpServerTimeoutTarget {
  const requestTimeout = parseNonNegativeInt(
    env.HTTP_REQUEST_TIMEOUT_MS,
    DEFAULT_HTTP_REQUEST_TIMEOUT_MS,
  );
  const keepAliveTimeout = parseNonNegativeInt(
    env.HTTP_KEEP_ALIVE_TIMEOUT_MS,
    DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS,
  );
  const baseHeadersTimeout = server.headersTimeout || 60_000;
  const headersTimeout = Math.max(baseHeadersTimeout, keepAliveTimeout + 1_000);

  server.requestTimeout = requestTimeout;
  server.keepAliveTimeout = keepAliveTimeout;
  server.headersTimeout = headersTimeout;

  return { requestTimeout, keepAliveTimeout, headersTimeout };
}
