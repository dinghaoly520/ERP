/**
 * 「处理中」响应的自动重取——pm-pending-core 的判定与循环接上真实网络。
 *
 * 项目管理的慢接口在等待上限内没跑完时回 `202 { pending: true, jobId }`，处理函数转后台
 * 继续；这里凭单号到重取端点长轮询，拿到结果才返回，调用方不用改
 * （spec 2026-11-25-pmi-heavy-endpoints-pending-design §4.6）。
 *
 * - parseJsonWithPending：apiFetch 拿到响应之后的解析
 * - resolvePending：已经解析好的响应体（api.upload / api.post 的结果）
 * - postJsonWithPending：发请求 + 解析
 * - pollPendingJob：手上只有单号时（如上传结果里的 pendingJobId）
 */
import { toApiError } from '@water-erp/client';
import { apiFetch } from './api-fetch';
import {
  isPendingBody,
  pollPendingJobWith,
  resolvePendingBody,
  type PendingPollDeps,
  type PendingPollOptions,
} from './pm-pending-core';

export type { PendingPollOptions };

/** 慢接口轮询总上限（project-management.ts 显式带入 PendingPollOptions.maxWaitMs）：20 分钟 */
export const PM_PENDING_MAX_WAIT_MS = 20 * 60 * 1000;

// 与 lib/api/project-management.ts 同口径：默认走 /api 代理
const API_BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? '/api';

const deps: PendingPollDeps = {
  // 重取地址不带尾斜杠：操作日志的排除规则按路径匹配，带尾斜杠对不上，轮询就会一条条进日志
  fetchJob: (jobId, signal) =>
    apiFetch(`${API_BASE}/project-management/pending-jobs/${jobId}`, { credentials: 'include', signal }),
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

export async function parseJsonWithPending<T>(response: Response, opts?: PendingPollOptions): Promise<T> {
  if (response.status === 202) {
    const body: unknown = await response.json();
    // 不是「处理中」的 202 照普通响应交回
    return isPendingBody(body) ? pollPendingJob<T>(body.jobId, opts) : (body as T);
  }
  if (!response.ok) {
    // 后端错误两代格式（HttpExceptionFilter 规范 {error} / Nest 默认 {message}）由共享 toApiError 统一提取
    throw await toApiError(response, '请求失败，请稍后重试。');
  }

  return response.json() as Promise<T>;
}

/** 已解析好的响应体是「处理中」就凭单号重取，否则原样返回 */
export function resolvePending<T>(body: T, opts?: PendingPollOptions): Promise<T> {
  return resolvePendingBody<T>(body, opts, deps);
}

/** 凭单号重取，直到拿到结果 */
export function pollPendingJob<T>(jobId: string, opts?: PendingPollOptions): Promise<T> {
  return pollPendingJobWith<T>(jobId, opts, deps);
}

export async function postJsonWithPending<T>(url: string, init: RequestInit, opts?: PendingPollOptions): Promise<T> {
  return parseJsonWithPending<T>(await apiFetch(url, init), opts);
}
