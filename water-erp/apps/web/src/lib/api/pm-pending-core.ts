/**
 * 「处理中」响应的识别与凭单号重取——纯逻辑。
 *
 * 背景（2026-11-25，spec 2026-11-25-pmi-heavy-endpoints-pending-design §4.6）：项目管理里
 * 要同步跑文字识别或大模型的接口，在等待上限内没跑完时回 `202 { pending: true, jobId }`，
 * 处理函数转后台继续；前端凭单号到重取端点长轮询，拿到结果才返回，调用方不用改。
 *
 * 本模块只有判定与循环：取数、等待、时钟全部经 deps 注入，不 import apiFetch，便于单测；
 * 接真实网络的那一层在 pm-pending.ts。
 *
 * 重取端点的响应：未结束 `200 { status: 'running' }`（一次最多挂约 10 秒）；结束
 * `200 { status: 'done', result }`；任务自己失败时原样抛出它当时的错误（状态码、code、
 * 文案都不变）；单号不存在（比如服务进程重启过）`404 PM_JOB_NOT_FOUND`。
 */
import { ApiError, toApiError } from '@water-erp/client';

/** 重取超过总时长上限时抛出的错误码 */
export const PM_PENDING_TIMEOUT_CODE = 'PM_PENDING_TIMEOUT';
/** 单号已不存在（在途任务随服务进程重启丢失）时抛出的错误码 */
export const PM_JOB_LOST_CODE = 'PM_JOB_LOST';
/** 重取的总时长上限：20 分钟 */
export const PM_PENDING_MAX_WAIT_MS = 20 * 60_000;
/** 两次重取之间的间隔 */
export const PM_PENDING_GAP_MS = 1000;

/** 重取端点对「单号不存在或不是本人的」回的错误码，前端换成自己的说法 */
const PM_JOB_NOT_FOUND_CODE = 'PM_JOB_NOT_FOUND';
/** 瞬时故障连续到这个次数才放弃重取 */
const TRANSIENT_FAILURE_LIMIT = 3;

export interface PendingPollOptions {
  /** 调用方取消：停止重取，保持 AbortError */
  signal?: AbortSignal;
  /** 重取的总时长上限，默认 20 分钟 */
  maxWaitMs?: number;
  /** 两次重取之间的间隔，默认 1 秒 */
  gapMs?: number;
}

export interface PendingPollDeps {
  /** 重取一次。调用方取消时抛 AbortError；断网没拿到响应时抛 status 为 0 的 ApiError */
  fetchJob: (jobId: string, signal?: AbortSignal) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** 首次响应是不是「处理中」：`{ pending: true, jobId }` */
export function isPendingBody(body: unknown): body is { pending: true; jobId: string } {
  if (typeof body !== 'object' || body === null) return false;
  const { pending, jobId } = body as { pending?: unknown; jobId?: unknown };
  return pending === true && typeof jobId === 'string';
}

/** 一轮重取的三种结局。任务丢失、任务自己的失败、调用方取消不算在其中——它们直接抛出 */
type PollOutcome<T> =
  | { kind: 'done'; result: T }
  | { kind: 'running' }
  | { kind: 'transient'; error: ApiError };

/** 门户代理的瞬时故障：后端起不来（502 / 503）或这一次长轮询被代理的上限掐断（504） */
function isTransientStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/** 重取一轮并判定结局 */
async function pollOnce<T>(jobId: string, signal: AbortSignal | undefined, deps: PendingPollDeps): Promise<PollOutcome<T>> {
  let res: Response;
  try {
    res = await deps.fetchJob(jobId, signal);
  } catch (err) {
    // 调用方取消原样抛出；断网没拿到响应算瞬时故障；其余立即抛出
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    if (err instanceof ApiError && err.status === 0) return { kind: 'transient', error: err };
    throw err;
  }
  if (!res.ok) {
    const error = await toApiError(res);
    // 只认 404 且 code 是 PM_JOB_NOT_FOUND：单号格式不对（400）、路由不存在（Not Found）都不是任务丢失
    if (res.status === 404 && error.code === PM_JOB_NOT_FOUND_CODE) {
      throw new ApiError(404, PM_JOB_LOST_CODE, '处理被中断，请重试');
    }
    if (!isTransientStatus(res.status)) throw error;
    return { kind: 'transient', error };
  }
  const body = (await res.json()) as { status?: unknown; result?: T };
  // 任务结束但没带 result 时交回 undefined，与「结果为空值」同样处理
  return body.status === 'done' ? { kind: 'done', result: body.result as T } : { kind: 'running' };
}

/**
 * 重取循环：凭单号取到结果为止。
 *
 * - 每一轮先看调用方是否已取消，再取一次。取数进行中取消立即生效；落在两次重取的
 *   间隔里，则到下一轮开头才生效，至多晚一个间隔。
 * - 任务自己的失败立即抛出，格式与不转后台时相同。任务丢失换成「处理被中断」——
 *   不自动重发原请求，写操作可能在中断前已经生效。
 * - 瞬时故障不算任务失败：重取要跨好几分钟，门户代理偶发超时或断网不该让一次终将
 *   成功的操作报失败。等一个间隔再试；连续 3 次仍失败、或已过截止时刻，才把最后那个
 *   错误抛出去。
 * - 仍在运行而已过截止时刻（开始时刻 + maxWaitMs）报处理超时，不无限重取。
 */
export async function pollPendingJobWith<T>(jobId: string, opts: PendingPollOptions = {}, deps: PendingPollDeps): Promise<T> {
  const { signal, maxWaitMs = PM_PENDING_MAX_WAIT_MS, gapMs = PM_PENDING_GAP_MS } = opts;
  const deadline = deps.now() + maxWaitMs;
  let transientFailures = 0;

  for (;;) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const outcome = await pollOnce<T>(jobId, signal, deps);
    if (outcome.kind === 'done') return outcome.result;
    if (outcome.kind === 'transient') {
      transientFailures += 1;
      if (transientFailures >= TRANSIENT_FAILURE_LIMIT || deps.now() >= deadline) throw outcome.error;
    } else {
      transientFailures = 0;
      if (deps.now() >= deadline) {
        throw new ApiError(0, PM_PENDING_TIMEOUT_CODE, '处理时间过长，后台仍在执行，请稍后刷新查看结果');
      }
    }
    await deps.sleep(gapMs);
  }
}

/**
 * 响应体是「处理中」就凭单号重取；否则原样返回——快路径的响应结构与转后台前一致。
 * deps 省略时只能应付「不是处理中」的响应体：本模块没有真实的取数途径。
 */
export async function resolvePendingBody<T>(body: T, opts: PendingPollOptions = {}, deps?: PendingPollDeps): Promise<T> {
  if (!isPendingBody(body)) return body;
  if (!deps) {
    throw new Error('resolvePendingBody 遇到「处理中」的响应体时必须提供 deps；页面代码请用 pm-pending.ts 的 resolvePending');
  }
  return pollPendingJobWith<T>(body.jobId, opts, deps);
}
