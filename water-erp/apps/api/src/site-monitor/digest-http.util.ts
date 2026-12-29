import * as crypto from 'crypto';

/* RFC 7616 HTTP Digest（MD5 / qop=auth）最小 GET 客户端——海康 ISAPI 默认认证方式。
   2026-12-28 实测：curl --digest 抓图可用；Node fetch 不内建 digest，故自实现一次挑战-应答。
   2026-12-29 真机冒烟：一次 401 带「MD5 + SHA-256」两条挑战、各带 nonce，fetch 把它们并成一行——
   须先 splitAuthChallenges 拆开再逐条解析（整串解析时后一条的 algorithm/nonce 覆盖前一条，恒判算法不支持）。 */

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

/**
 * 把合并成一行的多条 WWW-Authenticate 拆回逐条挑战。
 * fetch 对同名多个响应头只给逗号拼接的一串（get/forEach 皆然，2026-12-29 海康真机实测）；海康一次 401
 * 发两条 Digest 挑战——MD5（无 algorithm 项）与 SHA-256——各带自己的 nonce。整串一起解析会让后一条的
 * nonce/algorithm 覆盖前一条，于是永远「算法不支持」。边界＝引号外的逗号后紧跟「方案名 + 空格」
 * （`, Digest qop=`、`, Basic realm=`），同一挑战里的 `, key=` 不算；引号内的逗号与转义字符不算。
 */
export function splitAuthChallenges(combined: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < combined.length; i++) {
    const ch = combined[i];
    if (quoted) {
      if (ch === '\\') i++;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',' && /^\s*[A-Za-z][A-Za-z0-9_-]*\s/.test(combined.slice(i + 1))) {
      parts.push(combined.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(combined.slice(start));
  return parts.map(s => s.trim()).filter(Boolean);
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

  const raw = first.headers.get('www-authenticate') ?? '';
  const challenges = splitAuthChallenges(raw).filter(c => /^Digest\s/i.test(c));
  if (challenges.length === 0) throw new Error('摄像机返回了不支持的认证方式');
  // 多条挑战各带自己的 nonce：按顺序取第一条算得动的（缺省即 MD5）；都算不动才报算法不支持
  const params = challenges.map(parseDigestChallenge).find(p => (p.algorithm ?? 'MD5').toUpperCase() === 'MD5');
  if (!params) throw new Error('摄像机返回了不支持的摘要算法');
  const auth = buildDigestAuthorization(params, username, password, 'GET', requestUri);
  const second = await doFetch(url, { headers: { Authorization: auth }, signal });
  if (second.status === 401) throw new Error('摄像机认证失败');
  return asResult(second);
}
