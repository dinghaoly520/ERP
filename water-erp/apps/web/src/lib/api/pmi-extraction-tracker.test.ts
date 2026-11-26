import test from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行）
import { pendingStageExtractions, subscribeStageExtraction, trackStageExtraction } from "./pmi-extraction-tracker.ts";

type Event = { type: string; projectId: string; jobId: string; extractedInfo?: unknown };

/** 保险丝（同 pm-pending.test.ts）：跟踪器发出重取后不等，重取循环的出口一旦被改坏，用例会一直重取下去。
 *  这里给单个用例的请求次数封顶，超了就回一个 500——它不是瞬时故障，循环立刻抛出，code 一眼能认出来。
 *  不回 502/503/504，也不让 fetch 直接抛错：这两样都被算作瞬时故障，要连续三次才放弃。 */
const MAX_FETCH_CALLS = 5;

/** 等这一轮落定的上限：到点用例变红，而不是挂住 */
const WAIT_MS = 5_000;

/** 替换全局 fetch：handler 收到 URL 与 init，给出下一次响应；run 结束后还原 */
function withFetch(handler: (url: string, init?: RequestInit) => Response, run: () => Promise<void>) {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    if (calls > MAX_FETCH_CALLS) {
      return json(500, { statusCode: 500, code: "TEST_FETCH_RUNAWAY", error: `循环未按预期结束：测试里的请求超过 ${MAX_FETCH_CALLS} 次` });
    }
    return handler(String(input), init);
  }) as typeof fetch;
  return run().finally(() => { globalThis.fetch = original; });
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * 订阅并收集事件，顺带等这一轮落定。用例结束前必须等到终结事件（settled / failed），否则
 * globalThis.fetch 还原之后循环还在跑，会打到真实的 fetch。
 * end 在这个单号的终结事件到来时落定，超过 WAIT_MS 拒绝；
 * close 退订并撤掉计时——用例提前失败时不留下还在计时的定时器。
 */
function listen(projectId: string, jobId: string) {
  const events: Event[] = [];
  let wake: () => void = () => {};
  let miss: (err: Error) => void = () => {};
  const end = new Promise<void>((resolve, reject) => { wake = resolve; miss = reject; });
  const timer = setTimeout(() => miss(new Error(`${WAIT_MS} 毫秒内没有等到单号 ${jobId} 的终结事件`)), WAIT_MS);
  const unsubscribe = subscribeStageExtraction((e) => {
    events.push(e);
    if (e.projectId === projectId && e.jobId === jobId && e.type !== "started") wake();
  });
  return { events, end, close: () => { clearTimeout(timer); unsubscribe(); } };
}

test("登记后先发 started；任务结束后发 settled 并带上提取信息", async () => {
  const { events, end, close } = listen("pm-1", "job-a");
  try {
    await withFetch(() => json(200, { status: "done", result: { extractedInfo: { expertInfo: "张三" } } }), async () => {
      trackStageExtraction("pm-1", "job-a", { gapMs: 1 });
      assert.equal(pendingStageExtractions("pm-1"), 1);
      await end;
    });
  } finally {
    close();
  }
  assert.deepEqual(events.map((e) => e.type), ["started", "settled"]);
  assert.deepEqual(events[1].extractedInfo, { expertInfo: "张三" });
  assert.equal(pendingStageExtractions("pm-1"), 0);
});

test("同一单号只登记一次", async () => {
  const { events, end, close } = listen("pm-2", "job-b");
  try {
    await withFetch(() => json(200, { status: "done", result: { extractedInfo: null } }), async () => {
      trackStageExtraction("pm-2", "job-b", { gapMs: 1 });
      trackStageExtraction("pm-2", "job-b", { gapMs: 1 });
      await end;
    });
  } finally {
    close();
  }
  assert.deepEqual(events.map((e) => e.type), ["started", "settled"]);
});

test("任务失败发 failed，待处理数归零", async () => {
  const { events, end, close } = listen("pm-3", "job-c");
  try {
    await withFetch(() => json(404, { statusCode: 404, code: "PM_JOB_NOT_FOUND", error: "处理任务不存在或已结束，请重新发起" }), async () => {
      trackStageExtraction("pm-3", "job-c", { gapMs: 1 });
      await end;
    });
  } finally {
    close();
  }
  assert.deepEqual(events.map((e) => e.type), ["started", "failed"]);
  assert.equal(pendingStageExtractions("pm-3"), 0);
});

test("退订后不再收到事件", async () => {
  const events: Event[] = [];
  subscribeStageExtraction((e) => events.push(e))();
  // 另挂一位监听者，只为知道这一轮何时落定
  const probe = listen("pm-4", "job-d");
  try {
    await withFetch(() => json(200, { status: "done", result: { extractedInfo: null } }), async () => {
      trackStageExtraction("pm-4", "job-d", { gapMs: 1 });
      await probe.end;
    });
  } finally {
    probe.close();
  }
  assert.deepEqual(events, []);
  // 事件确实发出过——没收到是因为退订，不是因为没发
  assert.deepEqual(probe.events.map((e) => e.type), ["started", "settled"]);
});

// ── 补充用例（简报之外）：钉住简报四条没走到的两条路径 ──

test("任务未结束时继续重取，期间一直算在途；提取信息为空照原样带出", async () => {
  const { events, end, close } = listen("pm-5", "job-e");
  let calls = 0;
  try {
    await withFetch(() => (calls += 1) === 1 ? json(200, { status: "running" }) : json(200, { status: "done", result: { extractedInfo: null } }), async () => {
      trackStageExtraction("pm-5", "job-e", { gapMs: 1 });
      await end;
    });
  } finally {
    close();
  }
  assert.equal(calls, 2);
  assert.deepEqual(events.map((e) => e.type), ["started", "settled"]);
  assert.equal(events[1].extractedInfo, null);
});

test("在途数按项目计：别的项目的任务不计入", async () => {
  const own = listen("pm-6", "job-f");
  const other = listen("pm-7", "job-g");
  let ownCalls = 0;
  try {
    // 本项目第一次重取还没结束，另一项目的当场结束
    await withFetch(
      (url) => url.endsWith("/job-f") && (ownCalls += 1) === 1
        ? json(200, { status: "running" })
        : json(200, { status: "done", result: { extractedInfo: null } }),
      async () => {
        trackStageExtraction("pm-6", "job-f", { gapMs: 1 });
        trackStageExtraction("pm-7", "job-g", { gapMs: 1 });
        await other.end;
        assert.equal(pendingStageExtractions("pm-7"), 0);
        assert.equal(pendingStageExtractions("pm-6"), 1);
        await own.end;
      },
    );
  } finally {
    other.close();
    own.close();
  }
  // 监听者收到全部事件：这里只看本项目那个单号的
  assert.deepEqual(own.events.filter((e) => e.jobId === "job-f").map((e) => e.type), ["started", "settled"]);
  assert.equal(pendingStageExtractions("pm-6"), 0);
});
