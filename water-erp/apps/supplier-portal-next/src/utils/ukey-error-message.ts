/**
 * U 盾操作报错转成使用者能懂的话（CA 证书登录、证书绑定、投标加密、开标解密等用到 U 盾的界面用）。
 *
 * 适配层（@water-erp/ukey）抛出的 SccaTransportError 带错误码，原文多半是写给开发看的
 * （「QUEUE_INVALIDATED：连接已超时/断开」「连接代次失效 gen=3/2」「WSS 连接超时（8s）」）。
 * 这里按错误码归类，说清下一步怎么办；归不了类的、浏览器原生的英文报错，用调用方给的那句话。
 * 接口给的说明（ApiError，可能带证书协议术语）原样显示——对接方按术语排查。
 */

import { ApiError } from '@water-erp/client';

type ErrorLike = { name?: unknown; code?: unknown; message?: unknown };

const HAS_CHINESE = /[一-鿿]/;

/** U 盾里一张证书都没有——各个用到 U 盾的界面统一说这一句 */
// 写明「四川CA」：平台只认这一家签发的 U 盾（接口的 provider 固定 scca），只说「CA 办理的」会让人拿别家的来试
export const NO_CERT_MESSAGE = 'U盾里没有找到证书——请插入四川CA办理的 U盾，并打开证书助手后重试';

/** 连不上证书助手、连接断开：原因不同，但要做的事一样 */
const CONNECTION_LOST_CODES: ReadonlySet<string> = new Set(['UKEY_CONN_LOST', 'UKEY_QUEUE_INVALIDATED']);

/** 能给使用者看的说明；给不出（浏览器原生的英文报错、空值）返回 null */
export function ukeyErrorText(error: unknown): string | null {
  const e = error as ErrorLike | null | undefined;
  const raw = typeof e?.message === 'string' ? e.message : '';
  if (e instanceof ApiError) return raw || null;
  if (e?.name === 'SccaTransportError') {
    const code = typeof e.code === 'string' ? e.code : '';
    if (code === 'UKEY_PIN_INVALID') {
      const left = /(\d+)\s*次/.exec(raw)?.[1];
      return left ? `U盾 PIN 错误，还可以尝试 ${left} 次` : 'U盾 PIN 错误';
    }
    if (CONNECTION_LOST_CODES.has(code)) {
      return '连不上证书助手，或连接已断开——请确认 U盾已插好、证书助手已打开，然后重试';
    }
    if (code === 'UKEY_MALFORMED') return '证书助手返回的内容无法识别，请重启证书助手后重试';
    return null;
  }
  return HAS_CHINESE.test(raw) ? raw : null;
}

/** error：适配层、接口或浏览器抛出的异常；fallback：说不出具体原因时显示的那句话（调用方按场景给） */
export function ukeyErrorMessage(error: unknown, fallback: string): string {
  return ukeyErrorText(error) ?? fallback;
}

/**
 * 验登录密码没成功时显示的话（换绑、取消绑定前的密码验证）。
 * 验密码按登录类请求处理，页面的全局 401 处理（含被顶下线时的全屏遮罩）不管它，话由这里说：
 * 会话已被顶下线时不说「请重试」——重试多少次都一样，要刷新页面重新登录；其余同 `ukeyErrorMessage`。
 */
export function reauthFailureText(error: unknown, fallback: string): string {
  const data = (error as { data?: { code?: unknown } } | null | undefined)?.data;
  if (error instanceof ApiError && data?.code === 'SESSION_REPLACED') {
    return '登录已过期（账号在其他设备登录）——请刷新页面重新登录后再试';
  }
  return ukeyErrorMessage(error, fallback);
}
