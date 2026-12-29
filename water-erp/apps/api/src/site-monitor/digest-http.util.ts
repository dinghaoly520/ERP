import * as crypto from 'crypto';

/* RFC 7616 HTTP Digest（MD5 / qop=auth）最小 GET 客户端——海康 ISAPI 默认认证方式。
   2026-12-28 实测：curl --digest 抓图可用；Node fetch 不内建 digest，故自实现一次挑战-应答。 */

export interface DigestFetch {
  (url: string, init: { headers: Record<string, string>; signal: AbortSignal }): Promise<{
    status: number;
    headers: { get(name: string): string | null };
    arrayBuffer(): Promise<ArrayBuffer>;
  }>;
}

export interface DigestHttpGetResult {
  status: number;
  contentType: string;
  body: Buffer;
}

function md5(s: string): string {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex');
}

/** 解析 WWW-Authenticate: Digest k="v", k2="v2"（键统一小写） */
export function parseDigestChallenge(header: string): Record<string, string> {
  const params: Record<string, string> = {};
  const body = header.replace(/^Digest\s+/i, '');
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|([a-zA-Z0-9_-]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) params[m[1].toLowerCase()] = m[2] ?? m[3] ?? '';
  return params;
}

export function buildDigestAuthorization(
  params: Record<string, string>,
  username: string,
  password: string,
  method: string,
  uri: string,
  nc = '00000001',
  cnonce = '0a4f113b',
): string {
  const realm = params.realm ?? '';
  const nonce = params.nonce ?? '';
  const qop = (params.qop ?? 'auth').split(',')[0].trim();
  const algorithm = (params.algorithm ?? 'MD5').toUpperCase();
  if (algorithm !== 'MD5') throw new Error('摄像机返回了不支持的摘要算法');
  const ha1 = md5(`${username}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const response = qop ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${nonce}:${ha2}`);
  const parts = [
    `username="${username}"`, `realm="${realm}"`, `nonce="${nonce}"`, `uri="${uri}"`,
    'algorithm=MD5', `response="${response}"`,
  ];
  if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  if (params.opaque) parts.push(`opaque="${params.opaque}"`);
  return `Digest ${parts.join(', ')}`;
}

export async function digestHttpGet(
  url: string,
  username: string,
  password: string,
  options: { timeoutMs?: number; fetchImpl?: DigestFetch } = {},
): Promise<DigestHttpGetResult> {
  const doFetch = options.fetchImpl ?? (fetch as unknown as DigestFetch);
  const signal = AbortSignal.timeout(options.timeoutMs ?? 5000);
  const u = new URL(url);
  const requestUri = `${u.pathname}${u.search}`;

  const asResult = async (r: Awaited<ReturnType<DigestFetch>>) => ({
    status: r.status,
    contentType: r.headers.get('content-type') ?? 'application/octet-stream',
    body: Buffer.from(await r.arrayBuffer()),
  });

  const first = await doFetch(url, { headers: {}, signal });
  if (first.status !== 401) return asResult(first);

  const challenge = first.headers.get('www-authenticate') ?? '';
  if (!/^Digest\s+/i.test(challenge)) throw new Error('摄像机返回了不支持的认证方式');
  const auth = buildDigestAuthorization(parseDigestChallenge(challenge), username, password, 'GET', requestUri);
  const second = await doFetch(url, { headers: { Authorization: auth }, signal });
  if (second.status === 401) throw new Error('摄像机认证失败');
  return asResult(second);
}
