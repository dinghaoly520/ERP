import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@water-erp/client";

// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行）
import { isPendingBody, PM_PENDING_GAP_MS, PM_JOB_LOST_CODE, PM_PENDING_MAX_WAIT_MS, PM_PENDING_TIMEOUT_CODE, resolvePendingBody } from "./pm-pending-core.ts";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** 保险丝：循环的出口（识别 done、截止判断、取消判断、瞬时故障的放弃次数）一旦被改坏，
 *  用例会空转而不是变红——夹具的 sleep 只记数，时钟默认不走。这里给每个用例的重取次数封顶，
 *  超了就抛一个普通 Error：既不是 AbortError，也不是 status 为 0 的 ApiError，循环不会把它
 *  当成瞬时故障接着重试。用例里合法的重取最多 7 次（「瞬时故障不连续就不累计」）。 */
const MAX_POLLS = 200;
function pollLimit() {
  let calls = 0;
  return () => {
    calls += 1;
    if (calls > MAX_POLLS) throw new Error(`循环未按预期结束：重取超过 ${MAX_POLLS} 次`);
  };
}

/** 依次回 responses；用完后一直回最后一个。记录重取次数与每次等待的毫秒数
 *  （响应体只能读一次：重复回最后一个时每次给一份副本，与真实网络里每次重取都是新响应一致） */
function deps(responses: Response[], now: () => number = () => 0) {
  const queue = [...responses];
  const state = { calls: 0, sleeps: [] as number[] };
  const guard = pollLimit();
  const d = {
    fetchJob: async () => { guard(); state.calls += 1; return queue.length > 1 ? queue.shift()! : queue[0]!.clone(); },
    sleep: async (ms: number) => { state.sleeps.push(ms); },
    now,
  };
  return { d, state };
}

test("不是处理中的响应体原样返回，不发起重取", async () => {
  const { d, state } = deps([json(200, {})]);
  const body = { ok: 1 };
  assert.equal(await resolvePendingBody(body, {}, d), body);
  assert.equal(isPendingBody(body), false);
  assert.equal(state.calls, 0);
});

test("处理中：运行中两次后拿到结果；两次之间按间隔等待", async () => {
  const { d, state } = deps([json(200, { status: "running" }), json(200, { status: "running" }), json(200, { status: "done", result: { ok: 2 } })]);
  assert.deepEqual(await resolvePendingBody({ pending: true, jobId: "j1" }, { gapMs: 5 }, d), { ok: 2 });
  assert.deepEqual(state.sleeps, [5, 5]);
  assert.equal(PM_PENDING_GAP_MS, 1000);
});

test("任务失败：抛出的错误与普通失败请求同格式", async () => {
  const { d } = deps([json(400, { statusCode: 400, code: "ARCHIVE_GATE_MISSING", error: "缺归档材料" })]);
  await assert.rejects(
    () => resolvePendingBody({ pending: true, jobId: "j1" }, {}, d),
    (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "ARCHIVE_GATE_MISSING" && err.message === "缺归档材料",
  );
});

test("任务丢失：提示处理被中断", async () => {
  const { d } = deps([json(404, { statusCode: 404, code: "PM_JOB_NOT_FOUND", error: "处理任务不存在或已结束，请重新发起" })]);
  await assert.rejects(
    () => resolvePendingBody({ pending: true, jobId: "j1" }, {}, d),
    (err: unknown) => err instanceof ApiError && err.code === "PM_JOB_LOST" && err.message === "处理被中断，请重试",
  );
});

test("一直运行中：超过总时长上限即报处理超时", async () => {
  let now = 0;
  const { d } = deps([json(200, { status: "running" })], () => now);
  d.sleep = async () => { now += 600; };
  await assert.rejects(
    () => resolvePendingBody({ pending: true, jobId: "j1" }, { maxWaitMs: 1000, gapMs: 1 }, d),
    (err: unknown) => err instanceof ApiError && err.code === "PM_PENDING_TIMEOUT" && err.message === "处理时间过长，后台仍在执行，请稍后刷新查看结果",
  );
});

test("调用方取消：停止重取，保持 AbortError", async () => {
  const controller = new AbortController();
  controller.abort();
  const { d, state } = deps([json(200, { status: "running" })]);
  await assert.rejects(
    () => resolvePendingBody({ pending: true, jobId: "j1" }, { signal: controller.signal }, d),
    (err: unknown) => (err as Error).name === "AbortError",
  );
  assert.equal(state.calls, 0);
});

test("重取遇到瞬时故障（504）：等一个间隔再试，不算任务失败", async () => {
  const { d, state } = deps([json(504, { statusCode: 504, code: "UPSTREAM_TIMEOUT", error: "后端响应超时" }), json(200, { status: "done", result: { ok: 4 } })]);
  assert.deepEqual(await resolvePendingBody({ pending: true, jobId: "j1" }, { gapMs: 5 }, d), { ok: 4 });
  assert.deepEqual(state.sleeps, [5]);
});

test("网络错误同样算瞬时故障", async () => {
  let calls = 0;
  const guard = pollLimit();
  const d = {
    fetchJob: async () => { guard(); calls += 1; if (calls === 1) throw new ApiError(0, "NETWORK_ERROR", "网络异常或请求超时，请检查网络"); return json(200, { status: "done", result: { ok: 5 } }); },
    sleep: async () => undefined,
    now: () => 0,
  };
  assert.deepEqual(await resolvePendingBody({ pending: true, jobId: "j1" }, {}, d), { ok: 5 });
});

test("瞬时故障连续三次：抛出最后那个错误", async () => {
  const { d } = deps([json(502, { statusCode: 502, code: "UPSTREAM_UNAVAILABLE", error: "后端服务未启动" })]);
  await assert.rejects(
    () => resolvePendingBody({ pending: true, jobId: "j1" }, { gapMs: 1 }, d),
    (err: unknown) => err instanceof ApiError && err.status === 502 && err.message === "后端服务未启动",
  );
});

// ── 补充用例（简报之外）：钉住循环里上面 9 条没走到的分支 ──

test("对外约定的常量", () => {
  assert.equal(PM_PENDING_TIMEOUT_CODE, "PM_PENDING_TIMEOUT");
  assert.equal(PM_JOB_LOST_CODE, "PM_JOB_LOST");
  assert.equal(PM_PENDING_MAX_WAIT_MS, 20 * 60_000);
});

test("isPendingBody：只认 pending === true 且 jobId 是字符串", () => {
  assert.equal(isPendingBody({ pending: true, jobId: "j1" }), true);
  for (const bad of [{ pending: false, jobId: "j1" }, { pending: true }, { pending: "true", jobId: "j1" }, { pending: true, jobId: 1 },
    // 上传落盘即返回的响应体是另一套字段，不是「处理中」
    { extractedPending: true, pendingJobId: "j1" }, null, undefined, "pending", []]) {
    assert.equal(isPendingBody(bad), false);
  }
});

test("任务已结束但结果为空值：原样返回，不当作仍在运行", async () => {
  for (const result of [null, 0, false]) {
    // 时钟每被读一次前进 1 秒：万一空值结果被当成仍在运行，下一次判断就超时退出，用例失败而不是挂死
    let ticks = 0;
    const { d, state } = deps([json(200, { status: "done", result })], () => ticks++ * 1000);
    assert.equal(await resolvePendingBody({ pending: true, jobId: "j1" }, { maxWaitMs: 1000 }, d), result);
    assert.equal(state.calls, 1);
  }
});

test("不传 gapMs：两次重取之间按默认的 1 秒等", async () => {
  const { d, state } = deps([json(200, { status: "running" }), json(200, { status: "done", result: 1 })]);
  assert.equal(await resolvePendingBody({ pending: true, jobId: "j1" }, {}, d), 1);
  assert.deepEqual(state.sleeps, [PM_PENDING_GAP_MS]);
});

test("不传 maxWaitMs：按默认的 20 分钟计", async () => {
  // 时钟每被读一次前进 10 分钟：开始时 10 分，第一次重取后 20 分，第二次后 30 分——过了上限
  const controller = new AbortController();
  let now = 0;
  const { d } = deps([json(200, { status: "running" })], () => {
    now += PM_PENDING_MAX_WAIT_MS / 2;
    // 保险丝：默认值没接上时让循环停下，用例失败而不是挂死
    if (now > PM_PENDING_MAX_WAIT_MS * 2) controller.abort();
    return now;
  });
  await assert.rejects(
    () => resolvePendingBody({ pending: true, jobId: "j1" }, { signal: controller.signal }, d),
    (err: unknown) => err instanceof ApiError && err.code === "PM_PENDING_TIMEOUT",
  );
});

test("已过截止时刻但这一轮正好结束：照常拿到结果，不报超时", async () => {
  // 开始时第 0 毫秒；这一轮重取回来已是第 10 秒
  const clock = [0, 10_000];
  const guard = pollLimit();
  const d = {
    fetchJob: async () => { guard(); return json(200, { status: "done", result: { ok: 9 } }); },
    sleep: async () => undefined,
    now: () => clock.shift() ?? 10_000,
  };
  assert.deepEqual(await resolvePendingBody({ pending: true, jobId: "j1" }, { maxWaitMs: 1000 }, d), { ok: 9 });
});

test("瞬时故障连续两次后恢复：仍能拿到结果，到第三次才放弃", async () => {
  const { d, state } = deps([json(504, { error: "超时" }), json(502, { error: "未启动" }), json(200, { status: "done", result: "ok" })]);
  assert.equal(await resolvePendingBody({ pending: true, jobId: "j1" }, { gapMs: 2 }, d), "ok");
  assert.equal(state.calls, 3);
  assert.deepEqual(state.sleeps, [2, 2]);
});

test("瞬时故障不连续就不累计：中间夹着正常响应就一直重取", async () => {
  const { d, state } = deps([
    json(504, { error: "超时" }),
    json(200, { status: "running" }),
    json(503, { error: "不可用" }),
    json(200, { status: "running" }),
    json(502, { error: "未启动" }),
    json(200, { status: "running" }),
    json(200, { status: "done", result: { ok: 6 } }),
  ]);
  assert.deepEqual(await resolvePendingBody({ pending: true, jobId: "j1" }, { gapMs: 1 }, d), { ok: 6 });
  assert.equal(state.calls, 7);
  assert.deepEqual(state.sleeps, [1, 1, 1, 1, 1, 1]);
});

test("断网与 5xx 计入同一个连续计数：混着连续三次就放弃", async () => {
  const script = [
    () => { throw new ApiError(0, "NETWORK_ERROR", "网络异常或请求超时，请检查网络"); },
    () => json(502, { statusCode: 502, code: "PROXY_ERROR", error: "后端请求失败" }),
    () => json(503, { statusCode: 503, code: "UNAVAILABLE", error: "服务暂不可用" }),
    () => json(200, { status: "done", result: "不该走到这里" }),
  ];
  let calls = 0;
  const guard = pollLimit();
  const d = {
    fetchJob: async () => { guard(); return script[calls++](); },
    sleep: async () => undefined,
    now: () => 0,
  };
  await assert.rejects(
    () => resolvePendingBody({ pending: true, jobId: "j1" }, { gapMs: 1 }, d),
    (err: unknown) => err instanceof ApiError && err.status === 503 && err.message === "服务暂不可用",
  );
  assert.equal(calls, 3);
});

test("瞬时故障时已过截止时刻：不再等、不再试，直接抛最后那个错误", async () => {
  // 时钟每被读一次前进 1 秒：开始时第 0 秒，这一次重取回来已是第 1 秒——正好到截止时刻
  let ticks = 0;
  const { d, state } = deps([json(504, { statusCode: 504, code: "UPSTREAM_TIMEOUT", error: "后端响应超时" })], () => ticks++ * 1000);
  await assert.rejects(
    () => resolvePendingBody({ pending: true, jobId: "j1" }, { maxWaitMs: 1000, gapMs: 1 }, d),
    (err: unknown) => err instanceof ApiError && err.status === 504 && err.message === "后端响应超时",
  );
  assert.equal(state.calls, 1);
  assert.deepEqual(state.sleeps, []);
});

test("任务自己的失败不重试：401 / 403 / 409 / 500 立即抛出", async () => {
  const cases: Array<[number, string]> = [[401, "SESSION_REPLACED"], [403, "PMI_READ_ONLY"], [409, "PMI_NOT_ACTIVE"], [500, "INTERNAL_ERROR"]];
  for (const [status, code] of cases) {
    const { d, state } = deps([json(status, { statusCode: status, code, error: `失败 ${status}` })]);
    await assert.rejects(
      () => resolvePendingBody({ pending: true, jobId: "j1" }, { gapMs: 1 }, d),
      (err: unknown) => err instanceof ApiError && err.status === status && err.code === code && err.message === `失败 ${status}`,
    );
    assert.equal(state.calls, 1, `status ${status}`);
    assert.deepEqual(state.sleeps, [], `status ${status}`);
  }
});

test("404 但不是 PM_JOB_NOT_FOUND：按原错误抛出，不算任务丢失", async () => {
  const cases: Array<[Response, number, string, string]> = [
    // 任务自己抛的 404：原样抛出
    [json(404, { statusCode: 404, code: "ATTACHMENT_FILE_MISSING", error: "附件文件不存在" }), 404, "ATTACHMENT_FILE_MISSING", "附件文件不存在"],
    // 路由不存在（Nest 默认体，没有 code）
    [json(404, { statusCode: 404, message: "Cannot GET /x", error: "Not Found" }), 404, "UNKNOWN", "Not Found"],
    // 单号格式不对
    [json(400, { statusCode: 400, message: "Validation failed (uuid is expected)", error: "Bad Request" }), 400, "UNKNOWN", "Bad Request"],
  ];
  for (const [response, status, code, message] of cases) {
    const { d, state } = deps([response]);
    await assert.rejects(
      () => resolvePendingBody({ pending: true, jobId: "x" }, { gapMs: 1 }, d),
      (err: unknown) => err instanceof ApiError && err.status === status && err.code === code && err.message === message,
    );
    assert.equal(state.calls, 1);
    assert.deepEqual(state.sleeps, []);
  }
});

test("取消发生在重取途中：下一次重取前停下，保持 AbortError", async () => {
  const controller = new AbortController();
  let calls = 0;
  let ticks = 0;
  const guard = pollLimit();
  const d = {
    fetchJob: async () => { guard(); calls += 1; controller.abort(); return json(200, { status: "running" }); },
    sleep: async () => undefined,
    // 时钟每被读一次前进 0.5 秒：截止判断还不到点；万一取消没生效，再取一轮就超时退出，用例失败而不是挂死
    now: () => ticks++ * 500,
  };
  await assert.rejects(
    () => resolvePendingBody({ pending: true, jobId: "j1" }, { signal: controller.signal, gapMs: 1, maxWaitMs: 1000 }, d),
    (err: unknown) => err instanceof DOMException && err.name === "AbortError",
  );
  assert.equal(calls, 1);
});

test("取数时被取消：抛出的 AbortError 原样交出，不当成瞬时故障", async () => {
  const abortError = new DOMException("Aborted", "AbortError");
  let calls = 0;
  let slept = 0;
  const guard = pollLimit();
  const d = {
    fetchJob: async () => { guard(); calls += 1; throw abortError; },
    sleep: async () => { slept += 1; },
    now: () => 0,
  };
  await assert.rejects(
    () => resolvePendingBody({ pending: true, jobId: "j1" }, { gapMs: 1 }, d),
    (err: unknown) => err === abortError,
  );
  assert.equal(calls, 1);
  assert.equal(slept, 0);
});

test("是处理中却没给 deps：明确报错，不会闷头去取", async () => {
  await assert.rejects(
    () => resolvePendingBody({ pending: true, jobId: "j1" }),
    (err: unknown) => err instanceof Error && !(err instanceof ApiError) && err.message.includes("deps"),
  );
});
