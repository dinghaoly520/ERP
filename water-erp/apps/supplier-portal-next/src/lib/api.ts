/**
 * 供应商门户 API 客户端 —— 基于 @water-erp/client 统一封装。
 *
 * 在统一客户端之上复刻 Vue 版 axios 拦截器的全局行为：
 *  - 401（非登录请求、非 ACCOUNT_PENDING/TEMPORARY_EXPIRED）→ toast「登录已过期」+ 跳 /login
 *  - 403/400/5xx/其余状态码 → toast 后端业务错误消息
 *  - 断网/超时（fetch 直接 reject）→ toast「网络异常」（开标现场关键动作密集，不能静默）
 *  - 默认 15s 超时（上传等长请求可传 timeout 覆盖）
 * 调用方需要自行处理错误展示时传 { silent: true }（如登录页、查重软提示）；
 * 只有个别状态码属于正常答复、其余失败仍要提示时传 { silentStatuses: [...] }（如开标大厅页读唱标记录列表）。
 */
import { createApiClient, ApiError, userFacingMessage } from "@water-erp/client";
import { toast } from "sonner";
import { showSessionReplacedOverlay, showFrozenOverlay, showIdleTimeoutOverlay } from "./session-kick";
import { getSupplierToken } from "./session-store";

const client = createApiClient({
  portal: "supplier",
  baseUrl: process.env.NEXT_PUBLIC_API_BASE || "/api",
  // tab 级会话 token（2026-09-28，:3005 同款）：sessionStorage 各标签页独立，
  // 登录轮换 sid 后旧标签页的旧 sid 失效 → 401 SESSION_REPLACED 有感知被顶；
  // 无 token（新 tab 直访受保护页等）回退 cookie
  extraHeaders: (): Record<string, string> => {
    const token = getSupplierToken();
    return token ? { "X-Supplier-Token": token } : {};
  },
});

export { ApiError };

/** 请求选项：RequestInit 之上扩展 silent（跳过全局 toast）、silentStatuses 与 timeout（毫秒） */
export interface ReqOpts extends RequestInit {
  silent?: boolean;
  /** 这几类状态码在调用方那里是预期内的答复（如读唱标记录列表时的 403「不是本项目投标人」、400「开标还没开始」）：
   *  接口层不再为它们弹全局提示，错误照常抛给调用方、由它按自己的情形处置。
   *  只管 403/400/5xx 这一类提示——401 另有处理（登录过期、被顶下线的遮罩），断网与响应不成接口错误
   *  也不在此列，都照常提示。不传时行为与原来一样 */
  silentStatuses?: number[];
  timeout?: number;
}

/** 序列化查询参数（跳过 undefined/null/空串） */
export function qs(params?: Record<string, unknown>): string {
  if (!params) return "";
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

async function guard<T>(p: Promise<T>, path: string, opts: ReqOpts = {}): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof ApiError) {
      const code = (e.data as Record<string, unknown> | undefined)?.code as string | undefined;
      const isLoginReq = /(^|\/)auth\/(login|ca\/challenge|ca\/login|ca\/result|ca\/config|ca\/reauth)$/.test(path);
      if (e.status === 401) {
        // 登录请求（含「密码正确但待审核/停用」的 ACCOUNT_PENDING）由调用方处理，
        // 这里不弹「登录已过期」、不跳转，避免在登录页给出误导性提示。
        const skip = code === "ACCOUNT_PENDING" || code === "TEMPORARY_EXPIRED" || isLoginReq;
        if (!skip) {
          // 单设备登录（2026-09-18）：被顶下线/账号冻结走全屏遮罩（不受 silent 影响），
          // 由遮罩引导反馈管理员或回登录页；其余 401 维持 toast+跳转兜底。
          const onLoginPage = typeof window !== "undefined" && window.location.pathname === "/login";
          if (code === "SESSION_REPLACED" && !onLoginPage) {
            // 仅已登录页面弹全屏遮罩；登录页残留旧 cookie（已被踢）时静默清态不弹窗。
            // 本 tab 旧 token 此处不清——遮罩「反馈给管理员」还要带它确认反馈人身份
            //（同浏览器 cookie 已被新登录覆盖，带 cookie 会冒名）；回登录页时统一清。
            showSessionReplacedOverlay(e.message);
          } else if (code === "ACCOUNT_FROZEN" && !onLoginPage) {
            showFrozenOverlay(e.message);
          } else if (code === "SESSION_IDLE_TIMEOUT" && !onLoginPage) {
            // 长时间未操作自动下线（2026-12-21）：同被顶/冻结的全屏遮罩口径
            showIdleTimeoutOverlay(e.message);
          } else {
            if (!opts.silent) toast.warning("登录已过期，请重新登录");
            if (typeof window !== "undefined" && window.location.pathname !== "/login") {
              window.location.href = "/login";
            }
          }
        }
      } else if (!opts.silent && !opts.silentStatuses?.includes(e.status)) {
        // silentStatuses 里声明过的状态码不走这里：那是调用方预期内的答复，错误照常抛给它自己处置
        if (e.status === 403) toast.error(userFacingMessage(e, "无权访问"));
        else if (e.status === 400) toast.error(userFacingMessage(e, "请求参数错误"));
        else if (e.status >= 500) toast.error("服务器错误，请稍后重试");
        else toast.error(userFacingMessage(e, "请求失败"));
      }
      throw e;
    }
    // 走到这里的是没被包成接口错误的失败：响应不是合法 JSON、读响应体途中断连、调用方主动取消。
    // 断网和超时已由共享客户端包成状态码 0 的接口错误，走上面那一支
    if (!opts.silent) toast.error("网络异常或请求超时，请检查网络");
    throw e;
  }
}

function withTimeout(opts: ReqOpts): RequestInit {
  const { timeout, ...init } = opts;
  // 本层的两个选项不交给 fetch
  delete init.silent;
  delete init.silentStatuses;
  if (timeout === 0) return init;
  if (init.signal) return init;
  return { ...init, signal: AbortSignal.timeout(timeout ?? 15000) };
}

export const api = {
  get: <T>(path: string, opts: ReqOpts = {}) =>
    guard<T>(client.get<T>(path, withTimeout(opts)), path, opts),
  post: <T>(path: string, body?: unknown, opts: ReqOpts = {}) =>
    guard<T>(client.post<T>(path, body, withTimeout(opts)), path, opts),
  postForm: <T>(path: string, body: FormData, opts: ReqOpts = {}) =>
    guard<T>(client.postForm<T>(path, body), path, opts),
  // 写请求（2026-10-28 联系人「假成功」修复）：走 client.put/patch/delete（fetchApi 通道，
  // !ok → toApiError、JSON 解析、401 on401 全通）+ init 传 withTimeout——此前 X-P3-06 走
  // client.raw 手动 stringify：漏 Content-Type → 后端收空 DTO 200 假成功；且 raw 对 4xx/5xx
  // 是 resolve（fetch 语义），guard 只 catch reject → 非 2xx 全被静默吞掉。勿再退回 raw。
  put: <T>(path: string, body?: unknown, opts: ReqOpts = {}) =>
    guard<T>(client.put<T>(path, body, withTimeout(opts)), path, opts),
  patch: <T>(path: string, body?: unknown, opts: ReqOpts = {}) =>
    guard<T>(client.patch<T>(path, body, withTimeout(opts)), path, opts),
  delete: <T>(path: string, opts: ReqOpts = {}) =>
    guard<T>(client.delete<T>(path, withTimeout(opts)), path, opts),
  /** 原始 fetch（blob 下载等），返回 Response，调用方自行处理 */
  raw: (path: string, opts: ReqOpts = {}) => client.raw(path, withTimeout(opts)),
};
