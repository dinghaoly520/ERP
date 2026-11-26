import { SENSITIVE_ROUTE_RULES, sensitiveKeysFor } from './sensitive-routes';

describe('按路由登记的敏感键（设计稿 6.8）', () => {
  it('首批十条规则', () => {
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
    ]);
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
