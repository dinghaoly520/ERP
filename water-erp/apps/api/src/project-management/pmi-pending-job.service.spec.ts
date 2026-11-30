import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as pendingUtil from './pmi-pending.util';
import { PmiPendingJobService } from './pmi-pending-job.service';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const KEYS = ['PM_PENDING_WAIT_MS', 'PM_PENDING_MIN_WAIT_MS', 'PM_PENDING_POLL_WAIT_MS', 'PM_PENDING_MAX_RUNNING', 'PM_PENDING_TTL_MS'];
const never = () => new Promise<never>(() => {});

describe('PmiPendingJobService', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.PM_PENDING_WAIT_MS = '40';
    process.env.PM_PENDING_MIN_WAIT_MS = '10';
    process.env.PM_PENDING_POLL_WAIT_MS = '40';
    process.env.PM_PENDING_MAX_RUNNING = '2';
    process.env.PM_PENDING_TTL_MS = '60';
    // 转后台后的失败会记一条带堆栈的 ERROR：先静音，要断言它的用例自己在实例上 spy
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, saved);
    jest.restoreAllMocks();
  });

  it('等待上限内完成 → 原样返回结果', async () => {
    const service = new PmiPendingJobService();
    await expect(service.run('u1', 'fast', async () => ({ ok: 1 }))).resolves.toEqual({ pending: false, result: { ok: 1 } });
  });

  it('等待上限内抛错 → 原样抛出', async () => {
    const service = new PmiPendingJobService();
    await expect(service.run('u1', 'fast', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });

  it('超过等待上限 → 转后台返回单号；结束后凭单号取到结果', async () => {
    const service = new PmiPendingJobService();
    let release!: (v: { ok: number }) => void;
    const outcome = await service.run('u1', 'slow', () => new Promise<{ ok: number }>((resolve) => { release = resolve; }));
    expect(outcome.pending).toBe(true);
    if (!outcome.pending) return;
    expect(await service.waitJob(outcome.jobId, 'u1')).toEqual({ settled: false });
    release({ ok: 2 });
    await expect(service.waitJob(outcome.jobId, 'u1')).resolves.toEqual({ settled: true, result: { ok: 2 } });
  });

  it('等待预算取自请求到达时刻', async () => {
    const spy = jest.spyOn(pendingUtil, 'pendingWaitBudgetMs');
    const service = new PmiPendingJobService();
    await service.run('u1', 'fast', async () => 1, { arrivedAt: 123 });
    expect(spy).toHaveBeenCalledWith(123, expect.any(Number), expect.anything());
  });

  it('别人的单号或不存在的单号 → 404 PM_JOB_NOT_FOUND', async () => {
    const service = new PmiPendingJobService();
    const outcome = await service.run('u1', 'slow', never);
    if (!outcome.pending) throw new Error('应转后台');
    await expect(service.waitJob(outcome.jobId, 'u2')).rejects.toMatchObject({ status: 404, response: { code: 'PM_JOB_NOT_FOUND' } });
    await expect(service.waitJob('no-such-job', 'u1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('后台任务失败 → 凭单号重取时抛出原错误', async () => {
    const service = new PmiPendingJobService();
    let fail!: (e: Error) => void;
    const outcome = await service.run('u1', 'slow', () => new Promise<never>((_resolve, reject) => { fail = reject; }));
    if (!outcome.pending) throw new Error('应转后台');
    fail(new Error('后台失败'));
    await expect(service.waitJob(outcome.jobId, 'u1')).rejects.toThrow('后台失败');
  });

  it('在途任务达到上限 → 503 PM_SYSTEM_BUSY', async () => {
    const service = new PmiPendingJobService();
    await service.run('u1', 'a', never);
    await service.run('u1', 'b', never);
    await expect(service.run('u1', 'c', never)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('豁免上限的任务不占名额，也不会被拒', async () => {
    const service = new PmiPendingJobService();
    for (const label of ['x1', 'x2', 'x3']) {
      await expect(service.run('u1', label, never, { exemptFromLimit: true })).resolves.toMatchObject({ pending: true });
    }
    await expect(service.run('u1', 'result-1', never)).resolves.toMatchObject({ pending: true });
    await expect(service.run('u1', 'result-2', never)).resolves.toMatchObject({ pending: true });
    await expect(service.run('u1', 'result-3', never)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  // 裁定 2026-11-25：计划原稿在 { pending: false } 分支上取 jobId（过不了类型检查，运行时是 undefined，等于空断言）。
  // 改为先转后台再结束：只有转后台的任务拿得到单号，凭它才能验证「已结束的记录」何时被清理
  it('已结束任务超过保留时长后被清理', async () => {
    const service = new PmiPendingJobService();
    let release!: (v: number) => void;
    const outcome = await service.run('u1', 'slow', () => new Promise<number>((resolve) => { release = resolve; }));
    if (!outcome.pending) throw new Error('应转后台');
    release(1);
    // 对照：保留期内仍取得到结果
    await expect(service.waitJob(outcome.jobId, 'u1')).resolves.toEqual({ settled: true, result: 1 });
    // 在途任务不挂清理定时器，过了保留时长也还在（maxWaitMs 传 0：不等，直接问）
    const stuck = await service.run('u2', 'stuck', never);
    if (!stuck.pending) throw new Error('应转后台');
    // 保留期是 60 毫秒；到这里离第一条任务结束已过约 40 毫秒，再等 200 毫秒，留足余量
    await sleep(200);
    await expect(service.waitJob(stuck.jobId, 'u2', 0)).resolves.toEqual({ settled: false });
    // 被清理的单号与从未存在过的单号同一个答复
    await expect(service.waitJob(outcome.jobId, 'u1')).rejects.toMatchObject({
      status: 404,
      response: { error: '处理任务不存在或已结束，请重新发起', code: 'PM_JOB_NOT_FOUND' },
    });
  });

  it('onSettled 在任务结束时调用一次，带成败、状态码与耗时', async () => {
    const service = new PmiPendingJobService();
    const onSettled = jest.fn();
    await service.run('u1', 'ok', async () => 1, { onSettled });
    await service.run('u1', 'bad', () => Promise.reject(new Error('x')), { onSettled }).catch(() => undefined);
    expect(onSettled).toHaveBeenCalledTimes(2);
    expect(onSettled.mock.calls[0][0]).toMatchObject({ ok: true, status: 200 });
    expect(onSettled.mock.calls[1][0]).toMatchObject({ ok: false, status: 500, error: expect.any(Error) });
  });

  it('业务异常按自己的状态码记（400、409）', async () => {
    const service = new PmiPendingJobService();
    const onSettled = jest.fn();
    await service.run('u1', 'biz', () => Promise.reject(new BadRequestException({ error: '缺件', code: 'ARCHIVE_GATE_MISSING' })), { onSettled }).catch(() => undefined);
    expect(onSettled.mock.calls[0][0]).toMatchObject({ ok: false, status: 400 });
  });

  it('进程关闭时对在途任务打 WARN', async () => {
    const service = new PmiPendingJobService();
    await service.run('u1', 'stuck', never);
    const logger = (service as unknown as { logger: { warn: (m: string) => void } }).logger;
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    service.onModuleDestroy();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stuck'));
  });

  // ── 以下 7 条为 2026-11-25 裁定补充：都是简报或行为规则明文写了、上面 12 条验不出来的 ──

  it('失败时抛出的是同一个错误对象：等待期内如此，转后台后凭单号重取也如此（409 与 code 原样）', async () => {
    const service = new PmiPendingJobService();
    const syncErr = new ConflictException({ error: '冲突', code: 'PM_CONFLICT' });
    await expect(service.run('u1', 'fast', () => Promise.reject(syncErr))).rejects.toBe(syncErr);
    let fail!: (e: Error) => void;
    const outcome = await service.run('u1', 'slow', () => new Promise<never>((_resolve, reject) => { fail = reject; }));
    if (!outcome.pending) throw new Error('应转后台');
    const bgErr = new ConflictException({ error: '冲突', code: 'PM_CONFLICT' });
    // 重取请求先挂上（长轮询进行中），任务才失败：挂着的这次重取应当直接拿到结局，而不是「未结束」
    const polling = service.waitJob(outcome.jobId, 'u1');
    fail(bgErr);
    await expect(polling).rejects.toBe(bgErr);
    // 同一个对象重取多少次抛多少次，状态码与 code 没被改写
    await expect(service.waitJob(outcome.jobId, 'u1')).rejects.toMatchObject({ status: 409, response: { error: '冲突', code: 'PM_CONFLICT' } });
  });

  it('在途满员被拒：503 PM_SYSTEM_BUSY 且 compute 根本没被调用；已结束的任务不占名额', async () => {
    const service = new PmiPendingJobService();
    await service.run('u1', 'done-1', async () => 1);
    await service.run('u1', 'done-2', async () => 2);
    await service.run('u1', 'a', never);
    await service.run('u1', 'b', never);
    expect(service.runningCount).toBe(2);
    const compute = jest.fn(never);
    await expect(service.run('u1', 'c', compute)).rejects.toMatchObject({
      status: 503,
      response: { error: '系统繁忙，请稍后重试', code: 'PM_SYSTEM_BUSY' },
    });
    expect(compute).not.toHaveBeenCalled();
  });

  it('配置只在构造时读一次；之后的请求都按那一份配置算出的预算等待', async () => {
    const read = jest.spyOn(pendingUtil, 'readPmiPendingConfig');
    const budget = jest.spyOn(pendingUtil, 'pendingWaitBudgetMs');
    const service = new PmiPendingJobService();
    // 构造之后改环境变量：不生效，非法值也不会随请求被反复读到、反复告警
    process.env.PM_PENDING_WAIT_MS = 'abc';
    process.env.PM_PENDING_MAX_RUNNING = '5';
    await service.run('u1', 'fast', async () => 1);
    await service.run('u1', 'fast', async () => 2);
    expect(read).toHaveBeenCalledTimes(1);
    expect(budget.mock.calls[1][2]).toMatchObject({ waitMs: 40, maxRunning: 2 });
    // 算出来的预算就是实际等待的时长：「等待预算取自请求到达时刻」那条只验证了调用时带上了到达时刻，
    // 没验证返回值被用上。这里给一个区别于等待上限（40）的返回值，直接看定时器
    budget.mockReturnValue(17);
    const timers = jest.spyOn(globalThis, 'setTimeout');
    await expect(service.run('u1', 'slow', never)).resolves.toMatchObject({ pending: true });
    expect(timers).toHaveBeenCalledTimes(1);
    expect(timers).toHaveBeenCalledWith(expect.any(Function), 17);
  });

  it('compute 同步抛错也被接住：等待期内原样抛出，不留一条永远「在途」、占着名额的记录', async () => {
    const service = new PmiPendingJobService();
    const err = new Error('同步抛错');
    await expect(service.run('u1', 'sync-throw', () => { throw err; })).rejects.toBe(err);
    expect(service.runningCount).toBe(0);
  });

  it('onSettled 抛错（同步抛或返回被拒的 Promise）不影响等待者取结果，也不留未处理的 rejection', async () => {
    const service = new PmiPendingJobService();
    const logger = (service as unknown as { logger: { warn: (m: string) => void } }).logger;
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      await expect(
        service.run('u1', 'ok', async () => 1, { onSettled: () => { throw new Error('回调出错'); } }),
      ).resolves.toEqual({ pending: false, result: 1 });
      let release!: (v: number) => void;
      const outcome = await service.run(
        'u1',
        'slow',
        () => new Promise<number>((resolve) => { release = resolve; }),
        { onSettled: async () => { throw new Error('回调异步出错'); } },
      );
      if (!outcome.pending) throw new Error('应转后台');
      // 重取请求先挂上（长轮询进行中），任务才结束：挂着的这次重取应当直接拿到结果
      const polling = service.waitJob(outcome.jobId, 'u1');
      release(2);
      await expect(polling).resolves.toEqual({ settled: true, result: 2 });
      // 未处理的 rejection 要等这一轮微任务跑完才会冒出来
      await sleep(20);
      expect(unhandled).not.toHaveBeenCalled();
      // 回调的异常没有丢：各记了一条 WARN
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('结束回调带耗时：durationMs 是从任务开始到结束的毫秒数', async () => {
    const service = new PmiPendingJobService();
    const onSettled = jest.fn();
    await service.run('u1', 'takes-30ms', () => new Promise<number>((resolve) => setTimeout(() => resolve(1), 30)), { onSettled });
    const settlement = onSettled.mock.calls[0][0] as { durationMs: number };
    expect(settlement.durationMs).toBeGreaterThanOrEqual(20);
  });

  it('转后台后任务失败：结束时记一条 ERROR（标签、发起人、已运行时长、错误消息，业务异常带 code）；等待期内失败、转后台后成功都不记', async () => {
    const service = new PmiPendingJobService();
    const logger = (service as unknown as { logger: { error: (m: string, stack?: string) => void } }).logger;
    const error = jest.spyOn(logger, 'error');
    await service.run('u1', 'sync-fail', () => Promise.reject(new Error('等待期内失败'))).catch(() => undefined);
    let fail!: (e: Error) => void;
    const outcome = await service.run('u1', 'bg-fail', () => new Promise<never>((_resolve, reject) => { fail = reject; }));
    if (!outcome.pending) throw new Error('应转后台');
    fail(new Error('后台失败'));
    await expect(service.waitJob(outcome.jobId, 'u1')).rejects.toThrow('后台失败');
    expect(error).toHaveBeenCalledTimes(1);
    const [text, stack] = error.mock.calls[0];
    expect(text).toEqual(expect.stringContaining('bg-fail'));
    expect(text).toEqual(expect.stringContaining('u1'));
    expect(text).toEqual(expect.stringMatching(/已运行 \d+ 毫秒/));
    expect(text).toEqual(expect.stringContaining('后台失败'));
    expect(stack).toEqual(expect.stringContaining('后台失败'));

    // 业务异常是 { error, code } 形态，它的 message 只是「Conflict Exception」，分不清是哪道闸——
    // 用户文案与 code 都要进日志
    let rejectBiz!: (e: Error) => void;
    const biz = await service.run('u1', 'bg-biz', () => new Promise<never>((_resolve, reject) => { rejectBiz = reject; }));
    if (!biz.pending) throw new Error('应转后台');
    rejectBiz(new ConflictException({ error: '项目已归档，不可变更', code: 'PMI_NOT_ACTIVE' }));
    await expect(service.waitJob(biz.jobId, 'u1')).rejects.toThrow();
    expect(error).toHaveBeenCalledTimes(2);
    const bizText = error.mock.calls[1][0];
    expect(bizText).toEqual(expect.stringContaining('PMI_NOT_ACTIVE'));
    expect(bizText).toEqual(expect.stringContaining('项目已归档，不可变更'));

    // 字符串入参的形态同样常见，文案就在 message 上；响应体里的 error 只是「Not Found」这类英文短语，不能取它
    let rejectPlain!: (e: Error) => void;
    const plain = await service.run('u1', 'bg-plain', () => new Promise<never>((_resolve, reject) => { rejectPlain = reject; }));
    if (!plain.pending) throw new Error('应转后台');
    rejectPlain(new NotFoundException('未找到对应项目。'));
    await expect(service.waitJob(plain.jobId, 'u1')).rejects.toThrow();
    expect(error).toHaveBeenCalledTimes(3);
    expect(error.mock.calls[2][0]).toEqual(expect.stringContaining('未找到对应项目。'));

    // 转后台后成功不记 ERROR
    let finish!: () => void;
    const ok = await service.run('u1', 'bg-ok', () => new Promise<number>((resolve) => { finish = () => resolve(1); }));
    if (!ok.pending) throw new Error('应转后台');
    finish();
    await expect(service.waitJob(ok.jobId, 'u1')).resolves.toEqual({ settled: true, result: 1 });
    expect(error).toHaveBeenCalledTimes(3);
  });
});
