/** 项目管理慢接口的进程内任务登记表（2026-11-25 spec §4.1：限时等待 → 转后台 → 凭单号重取）。
 *
 *  run 把一段慢计算包成任务：等待上限内结束，就原样返回结果或抛出原错误，与不转后台时一致；
 *  超过等待上限就返回单号，计算继续在后台跑，之后凭单号用 waitJob 长轮询取结果。
 *  登记表只在内存里（生产只有一个 API 容器）：进程重启即丢在途任务，由前端的「处理被中断」提示兜住。 */
import {
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { pendingWaitBudgetMs, readPmiPendingConfig, type PmiPendingConfig } from './pmi-pending.util';

export type PmiPendingOutcome<T> = { pending: false; result: T } | { pending: true; jobId: string };

export interface PmiPendingSettlement {
  ok: boolean;
  /** 成功记 200；失败取异常自己的 HTTP 状态码（业务拒绝 400、409…），不是 HTTP 异常记 500 */
  status: number;
  /** 失败时是 compute 抛出的原始异常对象，原样保存、不转成响应体；成功时为 undefined */
  error: unknown;
  /** 从任务开始到结束经过的毫秒数 */
  durationMs: number;
}

export interface PmiPendingRunOptions {
  /** 请求头到达 API 的时刻；没有它无从扣减已耗时间，取整段等待上限 */
  arrivedAt?: number;
  /** 任务结束时调用一次，成败都调；转后台的请求靠它在任务结束时补记操作日志 */
  onSettled?: (s: PmiPendingSettlement) => void;
  /** 豁免在途上限：不占名额，也不受「系统繁忙」拒绝（上传的提取任务按项目串行、只持有文件元信息） */
  exemptFromLimit?: boolean;
}

interface PmiPendingJob {
  id: string;
  ownerId: string | undefined;
  label: string;
  /** 豁免在途上限的任务：不计入 runningCount，也不受「系统繁忙」拒绝 */
  exempt: boolean;
  /** run 已返回单号（转后台）：请求早已拿到响应，任务的结局只剩重取者来取 */
  inBackground: boolean;
  startedAt: number;
  /** running → done / failed，单向；结束后的记录保留到保留时长到期 */
  state: 'running' | 'done' | 'failed';
  result: unknown;
  error: unknown;
  /** 任务结束时 resolve（只 resolve、不 reject）：限时等待与长轮询都挂在它上面 */
  settled: Promise<void>;
  resolveSettled: () => void;
}

/** 失败的状态码：HTTP 异常取它自己的状态码（业务拒绝 400、409…），其余一律 500 */
function failureStatus(error: unknown): number {
  return typeof (error as { getStatus?: unknown } | null | undefined)?.getStatus === 'function'
    ? (error as { getStatus: () => number }).getStatus()
    : 500;
}

/** 日志用的错误文本。
 *  HTTP 异常不能只读 message：带 code 的业务异常（PMI_NOT_ACTIVE、ARCHIVE_GATE_MISSING 等）是 { error, code }
 *  形态，它的 message 只是类名拆出的短语——「Conflict Exception」，事后分不清是哪道闸，所以改读响应体里的
 *  用户文案与 code。字符串入参的形态（如 new NotFoundException('未找到对应项目。')）同样常见，它的文案就在
 *  message 上，响应体里的 error 只是「Not Found」这类英文短语：所以只在 code 与 error 都是字符串时才读
 *  响应体，其余照旧取 message。 */
function errorText(error: unknown): string {
  if (error instanceof HttpException) {
    const body: unknown = error.getResponse();
    if (typeof body === 'string') return body;
    const { code, error: text } = (body ?? {}) as Record<string, unknown>;
    if (typeof code === 'string' && typeof text === 'string') return `${text}（${code}）`;
    return error.message;
  }
  return String((error as { message?: unknown } | null | undefined)?.message ?? error);
}

@Injectable()
export class PmiPendingJobService implements OnModuleDestroy {
  private readonly logger = new Logger(PmiPendingJobService.name);
  // 配置只在构造时读一次。readPmiPendingConfig 每调用一次、每个非法变量告警一次；
  // 改成每次 run 都读的话，配错的环境变量会随每个请求刷一条告警。
  private readonly cfg: PmiPendingConfig;
  private readonly jobs = new Map<string, PmiPendingJob>();

  constructor() {
    this.cfg = readPmiPendingConfig(process.env, (msg) => this.logger.warn(msg));
  }

  /** 在途（已开始、未结束）且不豁免上限的任务数 */
  get runningCount(): number {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.state === 'running' && !job.exempt) count += 1;
    }
    return count;
  }

  /** 把 compute 包成任务：等待上限内结束就返回结果或抛出原错误，否则返回单号、compute 在后台继续。 */
  async run<T>(
    ownerId: string | undefined,
    label: string,
    compute: () => Promise<T>,
    opts?: PmiPendingRunOptions,
  ): Promise<PmiPendingOutcome<T>> {
    const exempt = opts?.exemptFromLimit === true;
    // 满员要在启动计算之前拒绝：被拒的请求不能留下一段没人取结果的计算
    if (!exempt && this.runningCount >= this.cfg.maxRunning) {
      throw new ServiceUnavailableException({ error: '系统繁忙，请稍后重试', code: 'PM_SYSTEM_BUSY' });
    }
    const job = this.register(ownerId, label, exempt);
    // compute 经微任务启动：同步抛错与返回被拒的 Promise 走同一条路，由第二个 then 的失败分支一并接住。
    // 成败只落进记录，等待者与重取者都从记录里取；这条链以 catch 收尾，不以未处理的 rejection 收场。
    Promise.resolve()
      .then(compute)
      .then(
        (result) => this.settle(job, { ok: true, result }, opts?.onSettled),
        (error: unknown) => this.settle(job, { ok: false, error }, opts?.onSettled),
      )
      .catch((e: unknown) => this.logger.error(`任务收尾异常（${label}）：${errorText(e)}`));

    const budgetMs = pendingWaitBudgetMs(opts?.arrivedAt, Date.now(), this.cfg);
    if (!(await this.waitForSettled(job, budgetMs))) {
      job.inBackground = true;
      return { pending: true, jobId: job.id };
    }
    if (job.state === 'failed') throw job.error;
    return { pending: false, result: job.result as T };
  }

  /** 凭单号取结果（仅发起人）。未结束最多等 maxWaitMs（默认一个长轮询的时长），到头还没结束返回 settled: false。 */
  async waitJob<T>(
    jobId: string,
    ownerId: string | undefined,
    maxWaitMs?: number,
  ): Promise<{ settled: true; result: T } | { settled: false }> {
    // 「不存在」与「不是本人的」给同一个 404：不泄露别人的单号是否存在
    const job = this.jobs.get(jobId);
    if (!job || job.ownerId !== ownerId) {
      throw new NotFoundException({ error: '处理任务不存在或已结束，请重新发起', code: 'PM_JOB_NOT_FOUND' });
    }
    if (!(await this.waitForSettled(job, maxWaitMs ?? this.cfg.pollWaitMs))) return { settled: false };
    if (job.state === 'failed') throw job.error;
    return { settled: true, result: job.result as T };
  }

  /** 在途任务随进程丢失：逐个留一条应用日志，便于事后核对 */
  onModuleDestroy(): void {
    const now = Date.now();
    for (const job of this.jobs.values()) {
      if (job.state === 'running') {
        this.logger.warn(`进程关闭，在途任务丢失：${job.label}（已运行 ${now - job.startedAt} 毫秒，单号 ${job.id}）`);
      }
    }
  }

  private register(ownerId: string | undefined, label: string, exempt: boolean): PmiPendingJob {
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const job: PmiPendingJob = {
      id: randomUUID(),
      ownerId,
      label,
      exempt,
      inBackground: false,
      startedAt: Date.now(),
      state: 'running',
      result: undefined,
      error: undefined,
      settled,
      resolveSettled,
    };
    this.jobs.set(job.id, job);
    return job;
  }

  /** 最多等 maxWaitMs：任务结束返回 true，等到头还没结束返回 false */
  private waitForSettled(job: PmiPendingJob, maxWaitMs: number): Promise<boolean> {
    if (job.state !== 'running') return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      // unref：等待用的定时器不该拖住进程退出
      const timer = setTimeout(() => resolve(false), maxWaitMs);
      timer.unref();
      job.settled.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** 任务结束：结局落进记录、唤醒等待者、挂清理定时器、留痕，最后才通知调用方。 */
  private settle(
    job: PmiPendingJob,
    outcome: { ok: true; result: unknown } | { ok: false; error: unknown },
    onSettled?: (s: PmiPendingSettlement) => void,
  ): void {
    job.state = outcome.ok ? 'done' : 'failed';
    if (outcome.ok) job.result = outcome.result;
    else job.error = outcome.error;
    const durationMs = Date.now() - job.startedAt;

    job.resolveSettled();
    // unref：清理用的定时器不该拖住进程退出。在途任务不挂这个定时器，不会被清理
    setTimeout(() => this.jobs.delete(job.id), this.cfg.ttlMs).unref();

    // 转后台后的失败没有人当场接住（请求早已返回单号），由这里留痕；等待期内的失败会抛给调用方，
    // 异常过滤器照常记，不再重复
    if (!outcome.ok && job.inBackground) {
      this.logger.error(
        `后台任务失败：${job.label}（发起人 ${job.ownerId ?? '未知'}，已运行 ${durationMs} 毫秒，单号 ${job.id}）：` +
          errorText(outcome.error),
        outcome.error instanceof Error ? outcome.error.stack : undefined,
      );
    }

    if (!onSettled) return;
    // 回调是调用方的代码，放进一条以 catch 收尾的小链：它同步抛错、或返回被拒的 Promise，
    // 都不会变成未处理的 rejection
    Promise.resolve()
      .then(() =>
        onSettled({
          ok: outcome.ok,
          status: outcome.ok ? 200 : failureStatus(outcome.error),
          error: outcome.ok ? undefined : outcome.error,
          durationMs,
        }),
      )
      .catch((e: unknown) => this.logger.warn(`任务结束回调异常（${job.label}）：${errorText(e)}`));
  }
}
