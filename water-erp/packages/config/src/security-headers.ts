import { DOMAIN_FAMILY } from './domains';

/** 一条门户响应头规则。形状与 Next 的 `Header` 结构兼容，本包不依赖 next。 */
export interface SecurityHeaderRule {
  source: string;
  has?: Array<{ type: 'host'; value: string }>;
  headers: Array<{ key: string; value: string }>;
}

/** 除 /api 以外的全部路径——确切说是除 `/api` 与 `/api/*`（Next 的路由不分大小写）；
 *  接口的响应头由接口出，门户不叠一份。 */
const PAGE_PATH_SOURCE = '/((?!api(?:/|$)).*)';

/** has: host 的 value 是正则（Next 的 matchHas），匹配去掉端口的小写主机名——
 *  所以写的是正则，不是通配符。不拿 x-forwarded-proto 当开关：生产反代交给门户的这个头很可能是 http。 */
const HSTS_HOST_PATTERN = `.*\\.${DOMAIN_FAMILY.replace(/\./g, '\\.')}`;

export function securityHeaderRules(): SecurityHeaderRule[] {
  return [
    {
      source: PAGE_PATH_SOURCE,
      headers: [
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
        // 不能用 no-referrer：接口没带门户标识头时靠 Referer 判门户（apps/api/src/auth/portal-cookie.ts）。
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      ],
    },
    {
      source: PAGE_PATH_SOURCE,
      has: [{ type: 'host', value: HSTS_HOST_PATTERN }],
      headers: [{ key: 'Strict-Transport-Security', value: 'max-age=31536000' }],
    },
  ];
}
