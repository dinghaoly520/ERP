import { buildDigestAuthorization, digestHttpGet, parseDigestChallenge } from './digest-http.util';

/** RFC 2617 §3.5 已知答案向量（Mufasa / Circle Of Life） */
const RFC_CHALLENGE = 'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"';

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
});
