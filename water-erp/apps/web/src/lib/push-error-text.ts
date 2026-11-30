import { ApiError } from '@water-erp/client';

/**
 * 推送面板提示里显示的失败原因。
 * 只显示后端给的中文说明：错误码留在返回数据里，不拼进提示——此前写的是「[错误码] 说明」，
 * 后端没给业务码时会拼出 [Bad Request] 这类英文（2026-11-30 报错直出用户检查清单 漏点 8）。
 * 不是接口错误对象的（浏览器原生报错等）一律回调用方的中文兜底，原文不显示。
 */
export function pushFailureText(e: unknown, fallback = '操作失败'): string {
  return e instanceof ApiError ? e.message : fallback;
}
