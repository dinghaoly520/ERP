import { SENSITIVE_ROUTE_RULES, sensitiveKeysFor } from './sensitive-routes';

describe('按路由登记的敏感键（设计稿 6.8）', () => {
  it('规则表：首批十条，另加取消 CA 证书绑定', () => {
    expect(SENSITIVE_ROUTE_RULES.map((r) => [r.method, r.path, r.bodyKeys ?? [], r.queryKeys ?? []])).toEqual([
      ['POST', '/api/verification/verify-registration-code', ['code'], []],
      ['POST', '/api/verification/check-registration-code', ['code'], []],
      ['POST', '/api/auth/mobile/login', ['code'], []],
      ['POST', '/api/upload/registration', ['code'], []],
      ['POST', '/api/expert/projects/:projectId/room-code/verify', ['code'], []],
      ['GET', '/api/supplier/rsvp/verify', [], ['t']],
      ['POST', '/api/supplier/rsvp/respond', [], ['t']],
      ['GET', '/api/expert/rsvp/verify', [], ['t']],
      ['POST', '/api/expert/rsvp/respond', [], ['t']],
      ['GET', '/api/supplier/invitations/verify', [], ['code']],
      // 取消 CA 证书绑定（2026-12-16）：请求体里是一次性凭据证明——被在途业务拦下时不作废，5 分钟内仍有效
      ['POST', '/api/supplier-portal/profile/cert/:id/revoke', ['credentialProofId'], []],
    ]);
  });

  it('取消 CA 证书绑定：请求体里的一次性凭据证明按凭证处理，不进操作日志的请求体', () => {
    expect(sensitiveKeysFor('POST', '/api/supplier-portal/profile/cert/clxabc123/revoke').body).toEqual(new Set(['credentialProofId']));
    // 同一路径的读取、别的方法不登记
    expect(sensitiveKeysFor('GET', '/api/supplier-portal/profile/cert/clxabc123/revoke')).toEqual({ body: new Set(), query: new Set() });
  });

  it('按方法加路由取键；换参数名也算命中；方法不同或其他路由返回空集', () => {
    expect(sensitiveKeysFor('POST', '/api/verification/check-registration-code')).toEqual({ body: new Set(['code']), query: new Set() });
    expect(sensitiveKeysFor('POST', '/api/expert/projects/:pid/room-code/verify').body).toEqual(new Set(['code']));
    expect(sensitiveKeysFor('POST', 'verification/check-registration-code/').body).toEqual(new Set(['code']));
    expect(sensitiveKeysFor('GET', '/api/verification/check-registration-code')).toEqual({ body: new Set(), query: new Set() });
    expect(sensitiveKeysFor('POST', '/api/companies/join')).toEqual({ body: new Set(), query: new Set() });
    expect(sensitiveKeysFor('POST', undefined)).toEqual({ body: new Set(), query: new Set() });
  });

  it('读端拿具体路径也能对上带参数的规则', () => {
    expect(sensitiveKeysFor('POST', '/api/expert/projects/clxabc123/room-code/verify').body).toEqual(new Set(['code']));
  });
});
