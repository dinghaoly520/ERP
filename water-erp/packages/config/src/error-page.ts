/**
 * 出错时给「浏览器页面导航」看的一页中文说明。
 *
 * 用在两处出口（2026-11-30 报错直出用户检查清单 漏点 3）：
 *  - API 的全局异常过滤器。门户里的下载、预览有不少是直链（href 指向 /api/ 下的地址），
 *    未登录、无权限、文件不存在时，新标签页里此前是一段原始 JSON；
 *  - 门户代理回源失败（工作台、供应商端、移动驾驶舱）。此前回的也是 JSON 错误体。
 *
 * 页面导航与接口调用靠 Accept 区分，见 wantsHtmlPage：浏览器导航（点链接、新标签页、地址栏、
 * iframe）的 Accept 带 text/html；接口调用的 Accept 不含它，照常拿 JSON——门户里取文、转圈、
 * 提示都建立在 JSON 错误体上，不能变。
 *
 * 页面必须自包含：不引外链资源、不执行脚本、不依赖门户样式（它可能直接来自 API，也可能来自
 * 代理，两处都没有门户的样式表）。文案以出口闸之后的中文说明为准，这里不再判断。
 */

/** 是否浏览器页面导航请求：只有 GET、且 Accept 明确要 text/html 才算（accept 直接传请求头的取值，可为 null） */
export function wantsHtmlPage(method: string, accept: string | null | undefined): boolean {
  if (method !== 'GET' || !accept) return false;
  return accept
    .toLowerCase()
    .split(',')
    .some((part) => part.trim().startsWith('text/html'));
}

export interface ErrorPageInput {
  /** 给用户看的一句中文说明 */
  message: string;
  /** HTTP 状态码，只用来挑一句「接下来怎么办」 */
  status?: number;
}

/** 按状态码给的一句引导：直链出错最常见的是没登录、没权限、文件没了 */
const NEXT_STEP: Record<number, string> = {
  401: '请回到原页面重新登录后再试。',
  403: '如需访问，请联系管理员开通权限。',
  404: '请回到原页面刷新后重试；文件可能已被删除或替换。',
};
const NEXT_STEP_DEFAULT = '请回到原页面重试；如仍无法解决，请联系管理员。';

/** 说明可能拼进了用户自己填的内容（含中文的业务消息会原样到这里），进页面前一律转义 */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

export function renderErrorPage(input: ErrorPageInput): string {
  const message = escapeHtml(input.message);
  const nextStep = escapeHtml(NEXT_STEP[input.status ?? 0] ?? NEXT_STEP_DEFAULT);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>请求未能完成</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #f4f6f9; color: #1f2933; font-family: "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif; }
  main { max-width: 32rem; padding: 2rem 1.5rem; text-align: center; }
  p { margin: 0; }
  .message { font-size: 1.0625rem; line-height: 1.7; }
  .next { margin-top: 0.75rem; font-size: 0.875rem; line-height: 1.7; color: #52606d; }
</style>
</head>
<body>
<main>
  <p class="message">${message}</p>
  <p class="next">${nextStep}</p>
</main>
</body>
</html>
`;
}
