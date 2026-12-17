import { Logger } from '@nestjs/common';
import { SccaGatewayClient, GwErrorKind } from './scca-gateway.client';

// ─── mock fetch 工具 ───
type FetchCall = { url: string; init: RequestInit };
let calls: FetchCall[] = [];
let mockResponse: { status: number; body: string } | null = null;
let mockDelay = 0;

beforeEach(() => {
  calls = [];
  mockResponse = null;
  mockDelay = 0;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    if (mockDelay) {
      const signal = init?.signal;
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, mockDelay);
        if (signal) signal.addEventListener('abort', () => {
          clearTimeout(t);
          const e = new Error('The operation was aborted');
          e.name = 'AbortError';
          reject(e);
        }, { once: true });
      });
    }
    const status = mockResponse?.status ?? 200;
    const bodyText = mockResponse?.body ?? '';
    return new Response(bodyText, { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
});

const CLIENT = new SccaGatewayClient({
  baseUrl: 'http://gw.test:9527/signgw-service',
  appId: 'TEST-APPID',
  appSecret: 'test-secret',
  timeoutMs: 2000,
});

const INPUT = {
  opType: '登录签名',
  requestId: 'p0-test-001',
  signedDataB64: 'VGVzdFA3RGF0YQ==', // base64 of "TestP7Data"
  toSign: 'SCCA-P0-V1::plain-ascii-0123456789',
};

describe('SccaGatewayClient（T3 字节等价实现）', () => {
  test('① 请求构造：表单字段/HMAC/headers 与 T3 已证契约一致', async () => {
    mockResponse = { status: 200, body: '{"result_code":0,"result_msg":"OK","body":{"serialNumber":"abc","certBase64":"ZA=="}}' };
    await CLIENT.verifyPkcs7(INPUT);
    expect(calls).toHaveLength(1);
    const c = calls[0]!;

    // URL
    expect(c.url).toBe('http://gw.test:9527/signgw-service/api/signature/verifyPkcs7');

    // Method + headers
    expect(c.init.method).toBe('POST');
    const headers = c.init.headers as Record<string, string>;
    expect(headers['app_id']).toBe('TEST-APPID');
    expect(headers['content-type']).toBe('application/x-www-form-urlencoded; charset=UTF-8');
    expect(headers['signature']).toMatch(/^[0-9a-f]{40}$/); // HMAC-SHA1 小写 hex

    // Body: URL-encoded form, sorted keys, skip empty
    const body = c.init.body as string;
    const params = new URLSearchParams(body);
    expect(params.get('opType')).toBe('登录签名');
    expect(params.get('requestId')).toBe('p0-test-001');
    expect(params.get('signedData')).toBe('VGVzdFA3RGF0YQ==');
    expect(params.get('toSign')).toBe(INPUT.toSign);

    // HMAC verification: sorted keys, skip empty, values joined by &, no URL encoding
    const { createHmac } = require('crypto');
    const plain = ['opType', 'requestId', 'signedData', 'toSign'].sort()
      .map(k => ({ opType: INPUT.opType, requestId: INPUT.requestId, signedData: INPUT.signedDataB64, toSign: INPUT.toSign })[k])
      .filter(v => v != null && v !== '')
      .join('&');
    const expected = createHmac('sha1', Buffer.from('test-secret', 'utf8')).update(plain, 'utf8').digest('hex');
    expect(headers['signature']).toBe(expected);
  });

  test('② 成功响应解析', async () => {
    mockResponse = { status: 200, body: '{"result_code":0,"result_msg":"OK","body":{"serialNumber":"4eb0","certBase64":"MIIB"}}' };
    const r = await CLIENT.verifyPkcs7(INPUT);
    expect(r.resultCode).toBe(0);
    expect(r.certSerialHex).toBe('4eb0');
    expect(r.certBase64).toBe('MIIB');
  });

  test('③ 错误映射：1003→AUTH / 1105→PERMISSION / 9998→CERT_CHAIN / 其他→BUSINESS', async () => {
    for (const [code, kind] of [[1003, 'AUTH'], [1105, 'PERMISSION'], [9998, 'CERT_CHAIN'], [5000, 'BUSINESS']] as [number, GwErrorKind][]) {
      mockResponse = { status: code === 1003 ? 401 : 200, body: `{"result_code":${code},"result_msg":"E"}` };
      const r = await CLIENT.verifyPkcs7(INPUT);
      expect(r.errorKind).toBe(kind);
      expect(r.resultCode).toBe(code);
    }
  });

  test('④ 超时→UNAVAILABLE 且仅调用一次（禁自动重试）', async () => {
    mockDelay = 3000; // > timeoutMs 2000
    const r = await CLIENT.verifyPkcs7(INPUT);
    expect(r.errorKind).toBe('UNAVAILABLE');
    expect(calls).toHaveLength(1); // 无重试
  });

  test('⑤ 空值跳过：signedData 空串→请求体不含该字段', async () => {
    mockResponse = { status: 200, body: '{"result_code":0,"result_msg":"OK","body":null}' };
    await CLIENT.verifyPkcs7({ ...INPUT, signedDataB64: '' });
    const body = calls[0]!.init.body as string;
    expect(body).not.toContain('signedData');
  });

  test('⑥b I2 修复：HTTP 503 + HTML body → UNAVAILABLE（非 MALFORMED/REJECTED）', async () => {
    mockResponse = { status: 503, body: '<html>Bad Gateway</html>' };
    const r = await CLIENT.verifyPkcs7(INPUT);
    expect(r.errorKind).toBe('UNAVAILABLE');
  });

  test('⑥c I2 修复：HTTP 401/403 状态映射', async () => {
    mockResponse = { status: 401, body: '' };
    expect((await CLIENT.verifyPkcs7(INPUT)).errorKind).toBe('AUTH');
    mockResponse = { status: 403, body: '' };
    expect((await CLIENT.verifyPkcs7(INPUT)).errorKind).toBe('PERMISSION');
  });

  test('⑥ 网络异常→UNAVAILABLE', async () => {
    globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
    const r = await CLIENT.verifyPkcs7(INPUT);
    expect(r.errorKind).toBe('UNAVAILABLE');
  });
});

// ─── 失败原因进服务端日志 ───
// 2026-12-17 生产实录：后端机出口没放行，网关调用秒被拒；控制台只有完成行里的「不可用」，
// 是断网、超时还是网关 5xx 看不出来，只能进容器手工探。
describe('SccaGatewayClient：调用失败时把原因记一行告警', () => {
  const GW_URL = 'http://gw.test:9527/signgw-service/api/signature/verifyPkcs7';
  let warn: jest.SpyInstance;
  const lines = () => warn.mock.calls.map(args => args.map(String).join(' '));

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  test('出口被拒（请求抛出、带原始错误码）：错误码、原话、操作类型、地址、耗时、请求号都在这一行里', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 119.6.225.24:443'), { code: 'ECONNREFUSED' });
    globalThis.fetch = (async () => { throw Object.assign(new TypeError('fetch failed'), { cause }); }) as typeof fetch;

    const r = await CLIENT.verifyPkcs7(INPUT);

    expect(r.errorKind).toBe('UNAVAILABLE'); // 交给上面的结果不变，只是多留一行原因
    expect(lines()).toHaveLength(1);
    const line = lines()[0]!;
    expect(line).toContain('验签网关调用失败');
    expect(line).toContain('连接不上');
    expect(line).toContain('fetch failed');
    expect(line).toContain('ECONNREFUSED');
    expect(line).toContain('connect ECONNREFUSED 119.6.225.24:443');
    expect(line).toContain(INPUT.opType);
    expect(line).toContain(GW_URL);
    expect(line).toContain(INPUT.requestId);
    expect(line).toMatch(/耗时 \d+ 毫秒/);
  });

  test('请求失败后不留下定时器（原先抛错那一路不清，进程要多等一个超时周期）', async () => {
    jest.useFakeTimers();
    try {
      globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;

      await CLIENT.verifyPkcs7(INPUT);

      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('这一行里不带应用密钥，也不带用密钥算出来的签名', async () => {
    const { createHmac } = require('crypto');
    const plain = [INPUT.opType, INPUT.requestId, INPUT.signedDataB64, INPUT.toSign].join('&');
    const signature = createHmac('sha1', Buffer.from('test-secret', 'utf8')).update(plain, 'utf8').digest('hex');
    globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;

    await CLIENT.verifyPkcs7(INPUT);

    const line = lines()[0]!;
    expect(line).not.toContain('test-secret');
    expect(line).not.toContain(signature);
  });

  test('等到超时：写「超时」，不写成「连接不上」', async () => {
    const quick = new SccaGatewayClient({
      baseUrl: 'http://gw.test:9527/signgw-service', appId: 'TEST-APPID', appSecret: 'test-secret', timeoutMs: 50,
    });
    mockDelay = 5000;

    const r = await quick.verifyPkcs7(INPUT);

    expect(r.errorKind).toBe('UNAVAILABLE');
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain('超时');
    expect(lines()[0]).not.toContain('连接不上');
  });

  test('地址配错（请求还没发出去就被拒）：原话照录', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to parse URL from /api/signature/verifyPkcs7');
    }) as typeof fetch;

    await CLIENT.verifyPkcs7(INPUT);

    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain('Failed to parse URL from /api/signature/verifyPkcs7');
  });

  test('网关回 5xx：写状态码', async () => {
    mockResponse = { status: 503, body: '<html>Bad Gateway</html>' };

    const r = await CLIENT.verifyPkcs7(INPUT);

    expect(r.errorKind).toBe('UNAVAILABLE');
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain('HTTP 503');
  });

  test('网关回 401 并带返回码：状态码、返回码、原话都写', async () => {
    mockResponse = { status: 401, body: '{"result_code":1003,"result_msg":"参数签名值错误"}' };

    await CLIENT.verifyPkcs7(INPUT);

    expect(lines()).toHaveLength(1);
    const line = lines()[0]!;
    expect(line).toContain('HTTP 401');
    expect(line).toContain('1003');
    expect(line).toContain('参数签名值错误');
  });

  test('网关回 200 但判了业务失败（证书链）：返回码与原话照录', async () => {
    mockResponse = { status: 200, body: '{"result_code":9998,"result_msg":"证书链校验失败"}' };

    await CLIENT.verifyPkcs7(INPUT);

    expect(lines()).toHaveLength(1);
    const line = lines()[0]!;
    expect(line).toContain('9998');
    expect(line).toContain('证书链校验失败');
  });

  test('网关原话里的换行压成一行（不能借日志伪造出别的行）', async () => {
    mockResponse = { status: 200, body: '{"result_code":9998,"result_msg":"第一行\\n2026-12-17 ERROR 伪造的一行"}' };

    await CLIENT.verifyPkcs7(INPUT);

    expect(lines()).toHaveLength(1);
    const line = lines()[0]!;
    expect(line).not.toContain('\n');
    expect(line).toContain('第一行 2026-12-17 ERROR 伪造的一行');
  });

  test('网关回了 200 但内容不是它的格式（比如被换成了认证页）：也记一行', async () => {
    mockResponse = { status: 200, body: '<html>请先登录网络</html>' };

    const r = await CLIENT.verifyPkcs7(INPUT);

    expect(r.errorKind).toBe('MALFORMED_RESPONSE');
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain('HTTP 200');
    expect(lines()[0]).toContain('不是 JSON');
  });

  test('验签通过：不记', async () => {
    mockResponse = { status: 200, body: '{"result_code":0,"result_msg":"OK","body":null}' };

    await CLIENT.verifyPkcs7(INPUT);

    expect(warn).not.toHaveBeenCalled();
  });
});
