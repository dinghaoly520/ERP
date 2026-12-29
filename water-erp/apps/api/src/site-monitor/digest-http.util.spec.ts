import { buildDigestAuthorization, digestHttpGet, parseDigestChallenge, splitAuthChallenges } from './digest-http.util';

/** RFC 2617 §3.5 已知答案向量（Mufasa / Circle Of Life） */
const RFC_CHALLENGE = 'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"';

/** 2026-12-29 海康真机（IP Camera(LH221)）一次 401 的两条挑战，按 fetch headers.get() 合并后的样子：
 *  第一条 MD5（无 algorithm 项）、第二条 SHA-256，各带自己的 nonce；realm 的括号与逗号拼接是原样 */
const HIKVISION_MD5 = 'Digest qop="auth", realm="IP Camera(LH221)", nonce="646638663a63316630383438353a29653c4071c9b68b397fa8f39608ce13", stale="FALSE"';
const HIKVISION_SHA256 = 'Digest qop="auth", realm="IP Camera(LH221)", nonce="656165643a63316630383438353a29653c4071c9b68b397fa8f39608ce13", algorithm="SHA-256", stale="FALSE"';
const HIKVISION_JOINED = `${HIKVISION_MD5}, ${HIKVISION_SHA256}`;

describe('digest-http.util', () => {
  it('解析挑战参数', () => {
    const p = parseDigestChallenge(RFC_CHALLENGE);
    expect(p.realm).toBe('testrealm@host.com');
    expect(p.nonce).toBe('dcd98b7102dd2f0e8b11d0f600bfb0c093');
    expect(p.qop).toBe('auth,auth-int');
    expect(p.opaque).toBe('5ccc069c403ebaf9f0171e9517f40e41');
  });

  it('RFC 2617 已知答案：response=6629fae49393a05397450978507c4ef1', () => {
    const p = parseDigestChallenge(RFC_CHALLENGE);
    const auth = buildDigestAuthorization(p, 'Mufasa', 'Circle Of Life', 'GET', '/dir/index.html');
    expect(auth).toContain('response="6629fae49393a05397450978507c4ef1"');
    expect(auth).toContain('qop=auth');
  });

  it('首请求非 401 直接透传', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      status: 200,
      headers: { get: () => 'image/jpeg' },
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    const res = await digestHttpGet('http://cam/picture', 'a', 'b', { fetchImpl: fetchImpl as any });
    expect(res.status).toBe(200);
    expect(res.body.equals(Buffer.from([1, 2, 3]))).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('401 挑战后带 Authorization 重发', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce({ status: 401, headers: { get: (n: string) => (n === 'www-authenticate' ? RFC_CHALLENGE : null) }, arrayBuffer: async () => new ArrayBuffer(0) })
      .mockResolvedValueOnce({ status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([9]).buffer });
    const res = await digestHttpGet('http://cam/ISAPI/Streaming/channels/102/picture', 'admin', 'pwd', { fetchImpl: fetchImpl as any });
    expect(res.status).toBe(200);
    const secondInit = fetchImpl.mock.calls[1][1];
    expect((secondInit.headers.Authorization as string).startsWith('Digest ')).toBe(true);
    expect((secondInit.headers.Authorization as string)).toContain('uri="/ISAPI/Streaming/channels/102/picture"');
  });

  it('二次仍 401 抛中文错误；非 Digest 挑战抛中文错误', async () => {
    const twice = jest.fn()
      .mockResolvedValue({ status: 401, headers: { get: (n: string) => (n === 'www-authenticate' ? RFC_CHALLENGE : null) }, arrayBuffer: async () => new ArrayBuffer(0) });
    await expect(digestHttpGet('http://cam/', 'a', 'b', { fetchImpl: twice as any })).rejects.toThrow('摄像机认证失败');
    const basic = jest.fn().mockResolvedValue({ status: 401, headers: { get: () => 'Basic realm="x"' }, arrayBuffer: async () => new ArrayBuffer(0) });
    await expect(digestHttpGet('http://cam/', 'a', 'b', { fetchImpl: basic as any })).rejects.toThrow('不支持的认证方式');
  });

  it('合并成一行的多条挑战按「, 方案名␠」拆开；单条与引号内逗号不动（海康真机双挑战）', () => {
    expect(splitAuthChallenges(HIKVISION_JOINED)).toEqual([HIKVISION_MD5, HIKVISION_SHA256]);
    expect(splitAuthChallenges(HIKVISION_MD5)).toEqual([HIKVISION_MD5]);
    expect(splitAuthChallenges(RFC_CHALLENGE)).toEqual([RFC_CHALLENGE]); // qop="auth,auth-int" 的逗号在引号内
    expect(splitAuthChallenges(`Basic realm="x", ${RFC_CHALLENGE}`)).toEqual(['Basic realm="x"', RFC_CHALLENGE]);
    expect(splitAuthChallenges('')).toEqual([]);
  });

  it('海康双挑战（MD5 + SHA-256）：取第一条算得动的——Authorization 用 MD5 那条的 nonce', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce({ status: 401, headers: { get: (n: string) => (n === 'www-authenticate' ? HIKVISION_JOINED : null) }, arrayBuffer: async () => new ArrayBuffer(0) })
      .mockResolvedValueOnce({ status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([9, 9]).buffer });
    const res = await digestHttpGet('http://10.20.194.43/ISAPI/Streaming/channels/102/picture', 'admin', 'digest-test-password', { fetchImpl: fetchImpl as any });
    expect(res.status).toBe(200);
    const auth = fetchImpl.mock.calls[1][1].headers.Authorization as string;
    expect(auth).toContain('algorithm=MD5');
    expect(auth).toContain(`nonce="${parseDigestChallenge(HIKVISION_MD5).nonce}"`);
    expect(auth).not.toContain(parseDigestChallenge(HIKVISION_SHA256).nonce);
    expect(auth).not.toContain('SHA-256');
  });

  it('只有 SHA-256 挑战（单条或合并多条）才报算法不支持；Basic 在前 Digest 在后仍走 Digest', async () => {
    const shaOnly = (c: string) => jest.fn().mockResolvedValue({ status: 401, headers: { get: () => c }, arrayBuffer: async () => new ArrayBuffer(0) });
    await expect(digestHttpGet('http://cam/', 'a', 'b', { fetchImpl: shaOnly(HIKVISION_SHA256) as any })).rejects.toThrow('不支持的摘要算法');
    await expect(digestHttpGet('http://cam/', 'a', 'b', { fetchImpl: shaOnly(`${HIKVISION_SHA256}, ${HIKVISION_SHA256}`) as any })).rejects.toThrow('不支持的摘要算法');
    const basicThenDigest = jest.fn()
      .mockResolvedValueOnce({ status: 401, headers: { get: () => `Basic realm="x", ${RFC_CHALLENGE}` }, arrayBuffer: async () => new ArrayBuffer(0) })
      .mockResolvedValueOnce({ status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([1]).buffer });
    const res = await digestHttpGet('http://cam/dir/index.html', 'Mufasa', 'Circle Of Life', { fetchImpl: basicThenDigest as any });
    expect(res.status).toBe(200);
    expect((basicThenDigest.mock.calls[1][1].headers.Authorization as string)).toContain('response="6629fae49393a05397450978507c4ef1"');
  });
});
