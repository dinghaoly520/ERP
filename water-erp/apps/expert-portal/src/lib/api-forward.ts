import { apiLoopbackOrigin, renderErrorPage, wantsHtmlPage } from '@water-erp/config';

/**
 * 门户同源 /api 转发（流式）——取代 next.config rewrites 里的 /api/:path*
 * （2026-11-30 报错直出用户检查清单 5.4 第 1 条）。
 *
 * rewrite 转发在接口正常时够用，但后端没起时请求到不了接口，Next 自带回一页英文的
 * Internal Server Error，页面上改不了。改由门户自己的路由处理程序转发，回源失败时才能回中文。
 *
 * 与 rewrite 的差别只在失败分支，成功路径的行为保持一致：
 *  - 请求体、应答正文都是流式，读到多少转多少——开评标现场要传几十到几百 MB 的投标文件、
 *    签字包，不能像工作台代理那样整包缓冲（首字节变晚、进程内存占满）；
 *  - 请求头、应答头原样透传（逐跳头除外），登录 cookie 与接口写的 Set-Cookie 都不走样；
 *  - 空闲上限与此前 rewrite 的取值相同：这么久没有任何一个方向的数据流动就掐断。
 *
 * 回源失败时按请求头分两种回法（同工作台代理）：接口调用拿 JSON 错误体，页面上的提示
 * 靠它；浏览器页面导航（点开直链下载、预览）拿一页中文说明（@water-erp/config 的 error-page）。
 *
 * 查询串的形态会经 Next 归一（空格在 %20 与 + 之间互换、个别保留字换一种写法），解码后每个参数
 * 逐一相同——此前走 rewrite 时同样如此，接口一直是按解码后的值取参的。
 *
 * 四个门户各有一份副本（门户自包含约定）：expert-portal 与 bid-portal 逐字一致；public-portal 与
 * bigscreen 是面向访客的文案变体。改逻辑须四处同步。
 */

export interface ForwardInput {
  method: string;
  /** 接口路径（以 /api 开头，保持浏览器发来时的编码） */
  pathname: string;
  /** 查询串（含问号，可为空） */
  search: string;
  headers: Headers;
  /** 请求体（流式）；GET、HEAD 没有 */
  body?: ReadableStream<Uint8Array> | null;
  /** 浏览器取消请求时中止 */
  signal?: AbortSignal | null;
  /** 请求没带 X-Portal 时补上的门户标识——后端据此选登录 cookie 的命名空间。
   *  页面里的接口调用自带这个头；点开直链的导航请求不带，此前靠接口按来源端口猜 */
  portal?: string;
  /** 回源空闲上限（毫秒）：这么久没有任何一个方向的数据流动就掐断 */
  idleTimeoutMs: number;
}

/** 不带给接口的请求头：逐跳头，以及主机与成帧方式（这两样由本门户到接口这一段重新定） */
const REQUEST_HEADERS_TO_DROP: ReadonlySet<string> = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
  'proxy-authorization',
]);
/** 不带给浏览器的应答头：逐跳头（成帧方式由本门户到浏览器这一段重新定） */
const RESPONSE_HEADERS_TO_DROP: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** 回给页面的文案（2026-10-30 裁定：按真实原因分型，不把超时、中断说成后端没启动） */
const CONNECT_MESSAGE = '后端连接失败：后端服务未启动或不可达，请稍后重试或联系管理员';
const NEUTRAL_MESSAGE = '后端请求失败，请稍后重试';

type ErrorLike = { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };

/** 连接建立失败的错误码：请求没有抵达后端（被拒、域名解析不出、路由不到、连接超时） */
const CONNECT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** 请求是否没有抵达后端。Node fetch 的连接层失败固定是 TypeError('fetch failed')，原因挂在 cause.code */
function isConnectFailure(err: unknown): boolean {
  const cause = (err as ErrorLike | null | undefined)?.cause;
  const code = (cause as ErrorLike | null | undefined)?.code;
  return typeof code === 'string' && CONNECT_ERROR_CODES.has(code);
}

/** 只进服务端日志的原始报错：主消息加底层原因 */
function failureDetail(err: unknown): string {
  const e = err as ErrorLike | null | undefined;
  if (!e || typeof e !== 'object') return String(err);
  const main = typeof e.message === 'string' ? e.message : String(e);
  const causeMessage = (e.cause as ErrorLike | null | undefined)?.message;
  return typeof causeMessage === 'string' ? `${main} / cause: ${causeMessage}` : main;
}

/** 回源失败的响应：接口调用拿 JSON 错误体；浏览器页面导航拿一页中文说明 */
function failureResponse(method: string, accept: string | null, status: number, code: string, message: string): Response {
  if (wantsHtmlPage(method, accept)) {
    return new Response(renderErrorPage({ status, message }), {
      status,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
  return new Response(JSON.stringify({ statusCode: status, code, error: message }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function responseHeaders(upstream: Headers): Headers {
  const out = new Headers();
  // fetch 已按 content-encoding 解压正文：编码头与原长度都不再成立
  const decoded = upstream.has('content-encoding');
  upstream.forEach((value, key) => {
    const name = key.toLowerCase();
    if (name === 'set-cookie' || RESPONSE_HEADERS_TO_DROP.has(name)) return;
    if (decoded && (name === 'content-encoding' || name === 'content-length')) return;
    out.set(key, value);
  });
  // 多枚 Set-Cookie 必须各成一行：合并成一行浏览器只会认第一枚
  for (const cookie of upstream.getSetCookie()) out.append('set-cookie', cookie);
  return out;
}

/**
 * 空闲计时中止器：上限内没有任何数据流动就中止，每有一块数据经过就顺延。
 * 传大件时数据一直在流动，不会误伤；后端假死或上传方停住时，到点即断。
 */
export function createIdleAbort(idleMs: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new DOMException('回源空闲超时', 'TimeoutError')), idleMs);
    // 只是守护计时，不占着事件循环
    timer.unref?.();
  };
  const stop = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const touch = () => {
    if (!controller.signal.aborted && timer !== null) arm();
  };
  arm();
  return {
    signal: controller.signal,
    touch,
    stop,
    /** 给一条流包一层：每经过一块就顺延计时。
     *  abortSignal 中止时由这里直接让流出错——不等底层 fetch 把中止传导过来，它不传导的话
     *  停住的正文会一直挂着。
     *  流到头之后是否停表由 stopTimerWhenDone 定：应答正文读完，这一次请求就结束了，停；
     *  请求体传完不算结束——后面还在等后端回包，表要接着走，否则「传完后后端不回包」这一段没有上限。 */
    track<T>(stream: ReadableStream<T>, abortSignal: AbortSignal, stopTimerWhenDone: boolean): ReadableStream<T> {
      const reader = stream.getReader();
      let unwatch = () => undefined as void;
      const settle = () => {
        if (stopTimerWhenDone) stop();
        unwatch();
      };
      return new ReadableStream<T>({
        start(controller) {
          const cut = () => {
            stop();
            unwatch();
            reader.cancel(abortSignal.reason).catch(() => undefined);
            try {
              controller.error(abortSignal.reason);
            } catch {
              // 流已读完，无需再出错
            }
          };
          unwatch = () => abortSignal.removeEventListener('abort', cut);
          if (abortSignal.aborted) cut();
          else abortSignal.addEventListener('abort', cut);
        },
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              settle();
              controller.close();
              return;
            }
            touch();
            controller.enqueue(value);
          } catch (err) {
            settle();
            controller.error(err);
          }
        },
        async cancel(reason) {
          settle();
          await reader.cancel(reason);
        },
      });
    },
  };
}

/** 浏览器已取消请求：不另回错误页（状态码 499 只是给调用方一个明确的标记，浏览器收不到） */
const CLIENT_GONE = () => new Response(null, { status: 499 });

export async function forwardApiRequest(input: ForwardInput): Promise<Response> {
  if (input.signal?.aborted) return CLIENT_GONE();

  const target = `${apiLoopbackOrigin()}${input.pathname}${input.search}`;
  const idle = createIdleAbort(input.idleTimeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, idle.signal]) : idle.signal;

  const headers = new Headers();
  input.headers.forEach((value, key) => {
    if (!REQUEST_HEADERS_TO_DROP.has(key)) headers.set(key, value);
  });
  if (input.portal && !headers.has('x-portal')) headers.set('x-portal', input.portal);

  const init: RequestInit & { duplex?: 'half' } = { method: input.method, headers, signal, redirect: 'manual', cache: 'no-store' };
  if (input.body) {
    init.body = idle.track(input.body, signal, false);
    init.duplex = 'half';
  }

  try {
    const upstream = await fetch(target, init);
    if (upstream.body) idle.touch(); // 应答头到了：正文阶段重新起算空闲
    else idle.stop(); // 没有正文（HEAD、204、重定向）：这一次请求到此结束
    return new Response(upstream.body ? idle.track(upstream.body, signal, true) : null, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders(upstream.headers),
    });
  } catch (err) {
    idle.stop();
    const accept = input.headers.get('accept');
    if (input.signal?.aborted) return CLIENT_GONE();
    if (idle.signal.aborted) {
      console.error(`[api-forward] 回源空闲超时 ${input.method} ${target}（${Math.round(input.idleTimeoutMs / 1000)} 秒内没有数据流动）`);
      return failureResponse(
        input.method,
        accept,
        504,
        'UPSTREAM_TIMEOUT',
        `后端响应超时：${input.pathname} 超过 ${Math.round(input.idleTimeoutMs / 1000)} 秒仍无响应——耗时操作（文档转换、签字包生成、AI 分析等）后端通常仍在执行，请稍后刷新查看结果，勿立即重试`,
      );
    }
    console.error(`[api-forward] 回源失败 ${input.method} ${target}:`, failureDetail(err));
    return failureResponse(input.method, accept, 502, 'PROXY_ERROR', isConnectFailure(err) ? CONNECT_MESSAGE : NEUTRAL_MESSAGE);
  }
}
