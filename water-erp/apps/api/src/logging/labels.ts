import { ROLE_LABEL } from '@water-erp/shared';
import { MOBILE_PORTAL_SOURCE } from '../common/portal-source.util';

export const ROLE_LABEL_ZH: Record<string, string> = { ...ROLE_LABEL, anonymous: '匿名' };

export const PORTAL_LABEL_ZH: Record<string, string> = {
  web: '采购管理工作台',
  supplier: '供应商门户',
  expert: '专家门户',
  bid: '开评标管理端',
  public: '信息门户',
  assistant: '水叮当助手',
};

/** 移动驾驶舱复用 web 的 cookie 命名空间（自报 `X-Portal: web`），只能靠来源头区分 */
export const MOBILE_LABEL_ZH = '移动驾驶舱';

/**
 * 查表，未收录的原样返回。按自有属性查：门户值直接取自 `X-Portal` 请求头，
 * 拿 `constructor`、`__proto__` 这类键名做下标会命中原型链上的东西，返回的就不是字符串了。
 */
function lookupLabel(table: Record<string, string>, key: string): string {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : key;
}

/**
 * 角色的中文标签；未收录的角色原样返回——日志里看得到原始值，不至于只剩一段空白。
 * 没有角色返回空串，调用方据此省略角色段。
 */
export function roleLabelZh(role: string | null | undefined): string {
  if (!role) return '';
  return lookupLabel(ROLE_LABEL_ZH, role);
}

/**
 * 门户的中文标签。来源是移动驾驶舱时恒显示移动驾驶舱：它的门户值记作 web，
 * 但看日志的人要分得清这一行是手机端发的。没有门户返回 null（调用方据此省略 `@门户` 段）；
 * 未收录的门户原样返回。
 */
export function portalLabelZh(portal?: string | null, source?: string | null): string | null {
  if (source === MOBILE_PORTAL_SOURCE) return MOBILE_LABEL_ZH;
  if (!portal) return null;
  return lookupLabel(PORTAL_LABEL_ZH, portal);
}
