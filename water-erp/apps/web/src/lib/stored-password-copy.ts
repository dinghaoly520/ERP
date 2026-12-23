import { ApiError, userFacingMessage } from "@water-erp/client";

/** 没有存档密码时说的那一句：改密窗口的「原密码」框、供应商列表的「查看密码」共用（2026-12-23 用户裁定） */
export const NO_STORED_PASSWORD_HINT = "重置一次后即可查看";

/** 存档密码读取失败、接口又没给中文说明时的兜底 */
export const STORED_PASSWORD_READ_FAILED = "存档的密码读取失败，请稍后重试。";

/** 账号管理面板的 403 多半是别的标签页登了普通账号、把 cookie 顶掉了——面板里的说法 */
export const SESSION_CHANGED_403 = "当前会话身份已变化（可能被其他标签页的登录覆盖），请刷新页面后重试。";

const NOT_STORED_FALLBACK = "这类账号不存档密码，无法查看";

/**
 * 查看存档密码失败时该显示哪句话——按原因分开说（2026-12-23 用户裁定）：
 *  - 这类账号本来就不存档密码（接口 403、业务码 PASSWORD_VAULT_NOT_STORED）：照接口的话说，
 *    别让人以为是会话或网络出了问题；
 *  - 其余 403：与面板里其他 403 同口径（会话身份变了，刷新页面）；
 *  - 别的失败：接口给了中文说明就用它，否则用兜底那一句。
 * 「没有存档密码」不归这里管——那是接口正常回话、密码为空，直接显示 NO_STORED_PASSWORD_HINT。
 */
export function storedPasswordFailureText(error: unknown): string {
  if (error instanceof ApiError && error.code === "PASSWORD_VAULT_NOT_STORED") {
    return error.message.trim() || NOT_STORED_FALLBACK;
  }
  if (error instanceof ApiError && error.status === 403) return SESSION_CHANGED_403;
  return userFacingMessage(error, STORED_PASSWORD_READ_FAILED);
}
