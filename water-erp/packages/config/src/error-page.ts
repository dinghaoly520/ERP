/**
 * 出错时给「浏览器页面导航」看的一页中文说明。
 *
 * 用在两处出口（2026-11-30 报错直出用户检查清单 漏点 3）：
 *  - API 的全局异常过滤器。门户里的下载、预览有不少是直链（href 指向 /api/ 下的地址），
 *    未登录、无权限、文件不存在时，新标签页里此前是一段原始 JSON；
 *  - 门户代理/转发回源失败（工作台、供应商端、移动驾驶舱、四个流式转发门户）。此前回的也是 JSON 错误体。
 *
 * 页面导航与接口调用靠 Accept 区分，见 wantsHtmlPage：浏览器导航（点链接、新标签页、地址栏、
 * iframe）的 Accept 带 text/html；接口调用的 Accept 不含它，照常拿 JSON——门户里取文、转圈、
 * 提示都建立在 JSON 错误体上，不能变。
 *
 * 页面必须自包含：不引外链资源、不执行脚本（它可能直接来自 API，也可能来自代理，两处都没有
 * 门户的样式表）。样式按 cgzxui 规范内联一份（瓷面卡片 + 方向性双影 + 内高光线），正文只放
 * 中文（正文不出现字母数字——过滤器 spec 有对应断言）。文案以出口闸之后的中文说明为准，这里不再判断。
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
  /**
   * 「返回门户首页」链接的地址。只接受 `/`（页面就在门户里，回门户首页）或 `//主机/`
   * （接口过滤器按 Host 头拼出，经门户反代时同样指回门户；其余形态一律回退 `/`）。
   * 不传时默认 `/`。
   */
  homeHref?: string;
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

/** 回首页链接的白名单形态：`/` 或 `//主机[:端口]/` */
const HREF_SHAPE = /^\/$|^\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/$/;

export function renderErrorPage(input: ErrorPageInput): string {
  const message = escapeHtml(input.message);
  const nextStep = escapeHtml(NEXT_STEP[input.status ?? 0] ?? NEXT_STEP_DEFAULT);
  const homeHref = input.homeHref && HREF_SHAPE.test(input.homeHref) ? input.homeHref : '/';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>请求未能完成</title>
<style>
  :root { --bg: oklch(0.975 0.012 258); --ink: oklch(0.24 0.038 258); --fg: oklch(0.28 0.03 258);
    --fg-2: oklch(0.47 0.025 258); --fg-3: oklch(0.6 0.03 258); --brand: oklch(0.5 0.16 258); }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 2rem 1.25rem;
    background:
      radial-gradient(52rem 30rem at 12% -6%, oklch(0.62 0.12 258 / 0.10), transparent 70%),
      radial-gradient(46rem 28rem at 108% 108%, oklch(0.5 0.12 175 / 0.08), transparent 70%),
      var(--bg);
    color: var(--ink);
    font-family: "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif;
  }
  main { width: 100%; max-width: 30rem; }
  .error-card {
    background: oklch(1 0 0);
    border-radius: 20px; padding: 2.5rem 2rem 1.75rem; text-align: center;
    box-shadow:
      inset 0 1px 0 oklch(1 0 0 / 0.88),
      3px 4px 16px oklch(0.46 0.07 258 / 0.18),
      -3px -3px 10px oklch(1 0 0 / 0.94);
  }
  .badge {
    display: inline-flex; align-items: center; gap: 0.45rem; margin-bottom: 1.1rem; padding: 0.35rem 0.8rem;
    border-radius: 999px; background: color-mix(in oklch, var(--brand) 8%, oklch(0.99 0.004 258));
    color: var(--brand); font-size: 0.75rem; letter-spacing: 0.12em;
  }
  .badge svg { width: 13px; height: 13px; }
  p { margin: 0; }
  .message { font-size: 1.0625rem; line-height: 1.7; color: var(--fg); }
  .next { margin-top: 0.75rem; font-size: 0.875rem; line-height: 1.7; color: var(--fg-2); }
  .rule { height: 1px; margin: 1.5rem 0 1.1rem; background: oklch(0.6 0.04 258 / 0.16); }
  .foot { display: flex; align-items: center; justify-content: center; gap: 1rem; font-size: 0.75rem; color: var(--fg-3); }
  .brand { letter-spacing: 0.04em; }
  .home {
    display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.5rem 1rem; border-radius: 12px;
    background: #f4f7fc; color: var(--brand); text-decoration: none; font-weight: 600; font-size: 0.8rem;
    box-shadow:
      inset 0 1px 0 oklch(1 0 0 / 0.7),
      2px 2px 4px oklch(0.55 0.03 258 / 0.10),
      -1px -1px 3px oklch(1 0 0 / 0.85);
    transition: all 0.3s ease;
  }
  .home:hover {
    transform: translateY(-1px); background: #eef2f8;
    box-shadow:
      inset 0 1px 0 oklch(1 0 0 / 0.8),
      3px 3px 6px oklch(0.55 0.03 258 / 0.14),
      -2px -2px 5px oklch(1 0 0 / 0.9);
  }
  .home:active {
    transform: translateY(0);
    box-shadow:
      inset 2px 2px 5px oklch(0.55 0.03 258 / 0.15),
      inset -2px -2px 5px oklch(1 0 0 / 0.5);
  }
  .home svg { width: 13px; height: 13px; }
  @media (prefers-reduced-motion: reduce) { .home { transition: none; } }
</style>
</head>
<body>
<main>
  <div class="error-card">
    <span class="badge"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v4.5"/><path d="M12 16.2h.01"/></svg>请求未能完成</span>
    <p class="message">${message}</p>
    <p class="next">${nextStep}</p>
    <div class="rule" role="separator"></div>
    <div class="foot">
      <span class="brand">智慧水发 · 蜀水云采</span>
      <a class="home" href="${homeHref}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>返回门户首页</a>
    </div>
  </div>
</main>
</body>
</html>
`;
}
