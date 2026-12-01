import { createHmac } from 'node:crypto';
import { SasacOpenAuthGuard, profileOfPath } from './sasac-open-auth.guard';

const PATH = '/api/sasac/open/v1/extract';
const SECRET = 'unit-test-secret';

function signed(secret: string, ts = String(Date.now()), path = PATH): Record<string, string> {
  return {
    'x-app-key': 'k1',
    'x-timestamp': ts,
    'x-sign': createHmac('sha256', secret).update(`GET\n${path}\n${ts}`).digest('hex'),
  };
}

function ctx(headers: Record<string, string>) {
  const req = { method: 'GET', path: PATH, ip: '10.0.0.9', headers };
  return { switchToHttp: () => ({ getRequest: () => req }) } as never;
}
function ctxOf(req: unknown) {
  return { switchToHttp: () => ({ getRequest: () => req }) } as never;
}

describe('SasacOpenAuthGuard', () => {
  let guard: SasacOpenAuthGuard;
  const sasac = { findSecretByKey: jest.fn(), recordAccess: jest.fn() };
  beforeEach(() => {
    guard = new SasacOpenAuthGuard(sasac as never);
    sasac.findSecretByKey.mockReset().mockResolvedValue(SECRET);
    sasac.recordAccess.mockReset().mockResolvedValue(undefined);
    delete process.env.SASAC_OPEN_IP_ALLOWLIST;
  });

  it('合法签名放行，不落访问日志', async () => {
    await expect(guard.canActivate(ctx(signed(SECRET)))).resolves.toBe(true);
    expect(sasac.recordAccess).not.toHaveBeenCalled();
  });

  it('签名算法锁定：X-Sign = hex(HMAC-SHA256(secret, "GET\\n路径\\n时间戳"))', async () => {
    const ts = '1700000000000';
    const h = signed(SECRET, ts);
    expect(h['x-sign']).toBe('e0cf6ba6b5e1f1abbb9d9f9a889d0b4ef5f18c936b4d63a4ea8c23e1cf5c7735');
    // 向量时间戳已出窗 → 401（时间窗规则）
    await expect(guard.canActivate(ctx(h))).rejects.toMatchObject({ status: 401 });
  });

  it('签名错 / 缺头 / 时间窗外 / 换路径 → 401 SASAC_AUTH_FAILED，并落访问日志', async () => {
    const cases = [
      signed('wrong-secret'),
      { 'x-app-key': 'k1', 'x-timestamp': String(Date.now()) },
      { 'x-app-key': 'k1', 'x-timestamp': String(Date.now() - 6 * 60_000), 'x-sign': 'a'.repeat(64) },
      signed(SECRET, String(Date.now()), '/api/sasac/open/v1/versions'),
    ];
    for (const h of cases) {
      await expect(guard.canActivate(ctx(h))).rejects.toMatchObject({ status: 401, response: expect.objectContaining({ code: 'SASAC_AUTH_FAILED' }) });
    }
    expect(sasac.recordAccess).toHaveBeenCalledTimes(4);
    expect(sasac.recordAccess.mock.calls[0][0]).toMatchObject({ appKey: 'k1', ip: '10.0.0.9', path: PATH, statusCode: 401 });
  });

  it('未知 appKey → 401', async () => {
    sasac.findSecretByKey.mockResolvedValue(null);
    await expect(guard.canActivate(ctx(signed(SECRET)))).rejects.toMatchObject({ status: 401 });
  });

  it('IP 白名单：未配置不启用；未命中 → 403 SASAC_IP_FORBIDDEN', async () => {
    process.env.SASAC_OPEN_IP_ALLOWLIST = '10.0.0.1, 10.0.0.9';
    await expect(guard.canActivate(ctx(signed(SECRET)))).resolves.toBe(true);
    process.env.SASAC_OPEN_IP_ALLOWLIST = '10.0.0.1';
    await expect(guard.canActivate(ctx(signed(SECRET)))).rejects.toMatchObject({ status: 403, response: expect.objectContaining({ code: 'SASAC_IP_FORBIDDEN' }) });
    delete process.env.SASAC_OPEN_IP_ALLOWLIST;
  });

  it('口径由路径决定：…/sasac/open/shuili/… → 按 SHUILI 查凭证并落 profile；国资委钥匙打不开水利厅接口', async () => {
    expect(profileOfPath('/api/sasac/open/shuili/v1/extract')).toBe('SHUILI');
    expect(profileOfPath('/api/sasac/open/v1/extract')).toBe('SASAC');
    const shuiliPath = '/api/sasac/open/shuili/v1/extract';
    const req = { method: 'GET', path: shuiliPath, ip: '10.0.0.9', headers: signed(SECRET, String(Date.now()), shuiliPath) };
    sasac.findSecretByKey.mockResolvedValue(null); // 该 appKey 在 SHUILI 口径下没有凭证
    await expect(guard.canActivate(ctxOf(req))).rejects.toMatchObject({ status: 401 });
    expect(sasac.findSecretByKey).toHaveBeenCalledWith('k1', 'SHUILI');
    expect(sasac.recordAccess.mock.calls[0][0]).toMatchObject({ profile: 'SHUILI', statusCode: 401 });
    sasac.findSecretByKey.mockResolvedValue(SECRET);
    await expect(guard.canActivate(ctxOf(req))).resolves.toBe(true);
  });
});
