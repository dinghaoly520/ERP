/**
 * 按路由登记的敏感键（设计稿 6.8）。
 * 裸键名（如 code/t）不含在全局凭证清单里，只有登记过的路由参数才当作凭证处理——
 * 写库侧拿路由模式查、读端拿具体路径查（:参数 按单段通配匹配）。
 */

export interface SensitiveRouteRule {
  method: string;
  path: string;
  bodyKeys?: string[];
  queryKeys?: string[];
}

export const SENSITIVE_ROUTE_RULES: SensitiveRouteRule[] = [
  { method: 'POST', path: '/api/verification/verify-registration-code', bodyKeys: ['code'] },
  { method: 'POST', path: '/api/verification/check-registration-code', bodyKeys: ['code'] },
  { method: 'POST', path: '/api/auth/mobile/login', bodyKeys: ['code'] },
  { method: 'POST', path: '/api/upload/registration', bodyKeys: ['code'] },
  { method: 'POST', path: '/api/expert/projects/:projectId/room-code/verify', bodyKeys: ['code'] },
  { method: 'GET', path: '/api/supplier/rsvp/verify', queryKeys: ['t'] },
  { method: 'POST', path: '/api/supplier/rsvp/respond', queryKeys: ['t'] },
  { method: 'GET', path: '/api/expert/rsvp/verify', queryKeys: ['t'] },
  { method: 'POST', path: '/api/expert/rsvp/respond', queryKeys: ['t'] },
  { method: 'GET', path: '/api/supplier/invitations/verify', queryKeys: ['code'] },
  // 取消 CA 证书绑定（2026-12-16）：请求体里是一次性凭据证明——被在途业务拦下时它不作废，5 分钟内仍有效
  { method: 'POST', path: '/api/supplier-portal/profile/cert/:id/revoke', bodyKeys: ['credentialProofId'] },
  // 现场监控监督令牌（2026-12-29）：观看会话与快照的 ?t= 是访问凭据，落库恒 ***
  { method: 'GET', path: '/api/site-monitor/view', queryKeys: ['t'] },
  { method: 'GET', path: '/api/site-monitor/view/cameras/:id/snapshot', queryKeys: ['t'] },
];

/** 归一：补前导斜杠、去结尾斜杠、缺 /api 前缀则补上（规则表与入参同口径） */
function normalizeRoutePath(route: string): string {
  let p = route;
  if (!p.startsWith('/')) p = `/${p}`;
  p = p.replace(/\/+$/, '');
  if (!p.startsWith('/api')) p = `/api${p}`;
  return p;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 带 :参数 的路由模式转正则：参数段按单段 [^/]+ 通配，其余段逐字匹配 */
function compilePathPattern(path: string): RegExp {
  const pattern = path
    .split('/')
    .filter(Boolean)
    .map((seg) => (seg.startsWith(':') ? '[^/]+' : escapeRegExp(seg)))
    .join('/');
  return new RegExp(`^/${pattern}$`);
}

interface CompiledRule {
  method: string;
  pathRe: RegExp;
  bodyKeys: Set<string>;
  queryKeys: Set<string>;
}

const COMPILED_RULES: CompiledRule[] = SENSITIVE_ROUTE_RULES.map((rule) => ({
  method: rule.method,
  pathRe: compilePathPattern(normalizeRoutePath(rule.path)),
  bodyKeys: new Set(rule.bodyKeys ?? []),
  queryKeys: new Set(rule.queryKeys ?? []),
}));

export function sensitiveKeysFor(method: string, route: string | null | undefined): { body: Set<string>; query: Set<string> } {
  const body = new Set<string>();
  const query = new Set<string>();
  if (!route) return { body, query };
  const normalized = normalizeRoutePath(route);
  for (const rule of COMPILED_RULES) {
    if (rule.method !== method || !rule.pathRe.test(normalized)) continue;
    for (const k of rule.bodyKeys) body.add(k);
    for (const k of rule.queryKeys) query.add(k);
  }
  return { body, query };
}
