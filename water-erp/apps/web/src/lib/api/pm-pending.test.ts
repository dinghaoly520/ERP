import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@water-erp/client";
import { parseJsonWithPending, pollPendingJob, postJsonWithPending, resolvePending } from "./pm-pending";

/** 保险丝：封装层的重取间隔是真实定时器（不传就是 1 秒），循环的出口一旦被改坏，用例会一直重取下去。
 *  这里给单个用例的请求次数封顶，超了就回一个 500——它不是瞬时故障，循环立刻抛出，code 一眼能认出来。
 *  不回 502/503/504，也不让 fetch 直接抛错：apiFetch 会把抛出的错误翻译成 status 为 0 的 ApiError，
 *  而循环把这两样都算作瞬时故障，要连续三次才放弃。
 *  用例里合法的请求最多 2 次（「202 处理中」重取两次；「postJsonWithPending…202 后自动重取」一次原请求加一次重取），
 *  每多放行一次，走默认间隔的用例回归时就多等 1 秒。 */
const MAX_FETCH_CALLS = 5;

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

test("普通响应原样解析，不发起重取", async () => {
  await withFetch(() => { throw new Error("不应发起重取"); }, async () => {
    assert.deepEqual(await parseJsonWithPending(json(200, { ok: 1 })), { ok: 1 });
  });
});

test("202 处理中：按单号重取，直到拿到结果", async () => {
  const urls: string[] = [];
  await withFetch((url) => {
    urls.push(url);
    return urls.length === 1 ? json(200, { status: "running" }) : json(200, { status: "done", result: { ok: 2 } });
  }, async () => {
    assert.deepEqual(await parseJsonWithPending(json(202, { pending: true, jobId: "j1" }), { gapMs: 1 }), { ok: 2 });
  });
  assert.deepEqual(urls, ["/api/project-management/pending-jobs/j1", "/api/project-management/pending-jobs/j1"]);
});

test("重取时任务失败：抛出后端的状态码与 code", async () => {
  await withFetch(() => json(400, { statusCode: 400, code: "ARCHIVE_GATE_MISSING", error: "缺归档材料" }), async () => {
    await assert.rejects(
      () => parseJsonWithPending(json(202, { pending: true, jobId: "j1" }), { gapMs: 1 }),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "ARCHIVE_GATE_MISSING" && err.message === "缺归档材料",
    );
  });
});

test("取消信号随重取请求发出", async () => {
  const controller = new AbortController();
  let seen: AbortSignal | null | undefined;
  await withFetch((_url, init) => { seen = init?.signal; return json(200, { status: "done", result: { ok: 3 } }); }, async () => {
    assert.deepEqual(await parseJsonWithPending(json(202, { pending: true, jobId: "j1" }), { signal: controller.signal }), { ok: 3 });
  });
  assert.equal(seen, controller.signal);
});

test("resolvePending：不是处理中的响应体原样返回", async () => {
  const body = { fields: { a: "1" } };
  assert.equal(await resolvePending(body), body);
});

// ── 补充用例（简报之外）：钉住封装层其余入口与错误分支 ──

test("非 2xx：抛 ApiError，保留后端的状态码与 code", async () => {
  await withFetch(() => { throw new Error("不应发起重取"); }, async () => {
    await assert.rejects(
      () => parseJsonWithPending(json(409, { statusCode: 409, code: "PMI_NOT_ACTIVE", error: "项目已归档" })),
      (err: unknown) => err instanceof ApiError && err.status === 409 && err.code === "PMI_NOT_ACTIVE" && err.message === "项目已归档",
    );
  });
});

test("非 2xx 且错误体不是 JSON：用兜底文案", async () => {
  await assert.rejects(
    () => parseJsonWithPending(new Response("Bad Gateway", { status: 502 })),
    (err: unknown) => err instanceof ApiError && err.status === 502 && err.message === "请求失败，请稍后重试。",
  );
});

test("202 但不是处理中的响应体：照普通响应交回，不发起重取", async () => {
  await withFetch(() => { throw new Error("不应发起重取"); }, async () => {
    assert.deepEqual(await parseJsonWithPending(json(202, { accepted: true })), { accepted: true });
  });
});

test("重取请求经 apiFetch 发出：带门户头与当前标签页的会话头", async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { sessionStorage: { getItem: () => "tab-token" } },
  });
  try {
    const inits: RequestInit[] = [];
    await withFetch((_url, init) => { inits.push(init ?? {}); return json(200, { status: "done", result: { ok: 7 } }); }, async () => {
      await parseJsonWithPending(json(202, { pending: true, jobId: "j1" }));
    });
    const headers = new Headers(inits[0].headers);
    assert.equal(headers.get("X-Portal"), "web");
    assert.equal(headers.get("X-Web-Token"), "tab-token");
    assert.equal(inits[0].credentials, "include");
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else delete (globalThis as { window?: unknown }).window;
  }
});

test("resolvePending：处理中的响应体凭单号重取", async () => {
  const urls: string[] = [];
  await withFetch((url) => { urls.push(url); return json(200, { status: "done", result: { fields: { a: "1" } } }); }, async () => {
    assert.deepEqual(await resolvePending({ pending: true, jobId: "j8" }), { fields: { a: "1" } });
  });
  assert.deepEqual(urls, ["/api/project-management/pending-jobs/j8"]);
});

test("pollPendingJob：凭单号重取", async () => {
  const urls: string[] = [];
  await withFetch((url) => { urls.push(url); return json(200, { status: "done", result: { ok: 8 } }); }, async () => {
    assert.deepEqual(await pollPendingJob("j2"), { ok: 8 });
  });
  assert.deepEqual(urls, ["/api/project-management/pending-jobs/j2"]);
});

test("postJsonWithPending：请求原样发出，202 后自动重取", async () => {
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  await withFetch((url, init) => {
    seen.push({ url, init });
    return seen.length === 1 ? json(202, { pending: true, jobId: "j3" }) : json(200, { status: "done", result: { polished: "改后" } });
  }, async () => {
    const init: RequestInit = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "原文" }) };
    assert.deepEqual(await postJsonWithPending<{ polished: string }>("/api/project-management/p1/attachment-ai-polish", init, { gapMs: 1 }), { polished: "改后" });
  });
  assert.equal(seen[0].url, "/api/project-management/p1/attachment-ai-polish");
  assert.equal(seen[0].init?.method, "POST");
  assert.equal(seen[0].init?.body, JSON.stringify({ text: "原文" }));
  assert.deepEqual(seen[1].url, "/api/project-management/pending-jobs/j3");
});

test("postJsonWithPending：失败请求照常抛 ApiError", async () => {
  await withFetch(() => json(500, { statusCode: 500, code: "INTERNAL_ERROR", error: "内部错误" }), async () => {
    await assert.rejects(
      () => postJsonWithPending("/api/x", { method: "POST" }),
      (err: unknown) => err instanceof ApiError && err.status === 500 && err.code === "INTERNAL_ERROR",
    );
  });
});
