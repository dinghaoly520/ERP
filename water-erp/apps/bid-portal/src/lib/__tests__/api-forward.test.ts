import test from "node:test";
import assert from "node:assert/strict";
import { apiLoopbackOrigin } from "@water-erp/config";
// 本文件与 expert-portal 的副本只差下面这一行编译指令（专家门户的 tsconfig 允许引入时带 .ts 扩展名，本门户不允许）。
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { createIdleAbort, forwardApiRequest } from "../api-forward.ts";

// 2026-11-30 报错直出用户检查清单 5.4 第 1 条：这四个门户的 /api 原先靠 next.config rewrites 转发，
// 后端没起时请求到不了接口，浏览器拿到的是 Next 自带的英文 Internal Server Error。改由门户自己流式转发，
// 回源失败时才能回中文。

/** 浏览器导航（点开直链下载、新标签页预览）的 Accept；接口调用的 Accept 不含 text/html */
const NAV_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
/** 连不上后端时 Node fetch 抛的错：主消息固定是 fetch failed，原因挂在 cause.code */
const connectFailed = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4001"), { code: "ECONNREFUSED" }),
  });
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const encode = (s: string) => new TextEncoder().encode(s);

function input(over: Record<string, unknown> = {}) {
  return {
    method: "GET",
    pathname: "/api/bid/projects/dashboard",
    search: "",
    headers: new Headers({ accept: "*/*" }),
    portal: "bid",
    idleTimeoutMs: 300_000,
    ...over,
  } as Parameters<typeof forwardApiRequest>[0];
}

/** 惰性的上游正文：读到才产出，记下产出块数——用来区分「边到边回」和「攒齐再回」 */
function lazyBody(totalChunks: number) {
  const state = { produced: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.produced < totalChunks) {
        state.produced += 1;
        controller.enqueue(encode(`块${state.produced}`));
      } else {
        controller.close();
      }
    },
  });
  return { stream, state };
}

test("回源地址、方法、请求头按原样带到接口：逐跳头不带，没带门户标识时补上", async (t) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response("ok");
  });
  await forwardApiRequest(
    input({
      method: "POST",
      pathname: "/api/bid/projects/p1/quotes",
      search: "?page=1&keyword=%E4%B8%AD%E6%A0%87",
      headers: new Headers({
        host: "demo-host:3007",
        connection: "keep-alive",
        "content-type": "application/json",
        "content-length": "11",
        cookie: "token_bid=abc",
        "x-requested-with": "fetch",
      }),
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encode('{"quote":1}'));
          controller.close();
        },
      }),
    }),
  );
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, `${apiLoopbackOrigin()}/api/bid/projects/p1/quotes?page=1&keyword=%E4%B8%AD%E6%A0%87`);
  assert.equal(init.method, "POST");
  const headers = init.headers as Headers;
  assert.equal(headers.get("cookie"), "token_bid=abc");
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("x-requested-with"), "fetch");
  // 浏览器的门户标识、长度头原样带到；主机与逐跳头不带（由传输层重新定）
  assert.equal(headers.get("x-portal"), "bid");
  assert.equal(headers.get("content-length"), "11");
  for (const hopByHop of ["host", "connection", "keep-alive", "transfer-encoding", "expect"]) {
    assert.equal(headers.has(hopByHop), false, `${hopByHop} 不应带给接口`);
  }
  // 请求体是流式转过去的：接口那头读到的就是原字节；不跟随接口的重定向（原样交给浏览器）
  assert.equal((init as RequestInit & { duplex?: string }).duplex, "half");
  assert.equal(init.redirect, "manual");
  assert.equal(init.signal instanceof AbortSignal, true);
  assert.equal(await new TextDecoder().decode(await new Response(init.body as ReadableStream<Uint8Array>).arrayBuffer()), '{"quote":1}');
});

test("请求已带门户标识时不覆盖", async (t) => {
  let seen: string | null = null;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    seen = (init.headers as Headers).get("x-portal");
    return new Response("ok");
  });
  await forwardApiRequest(input({ headers: new Headers({ accept: "*/*", "x-portal": "web" }) }));
  assert.equal(seen, "web");
});

test("接口的应答原样回给浏览器：状态码、下载相关的头、多枚 Set-Cookie；正文边到边回，不攒齐", async (t) => {
  const { stream, state } = lazyBody(6);
  const upstreamHeaders = new Headers({
    "content-type": "application/pdf",
    "content-disposition": 'attachment; filename="sign-packet.pdf"',
    "content-length": "27",
    "x-request-id": "req-1",
    connection: "keep-alive",
    "transfer-encoding": "chunked",
  });
  upstreamHeaders.append("set-cookie", "a=1");
  upstreamHeaders.append("set-cookie", "b=2");
  t.mock.method(globalThis, "fetch", async () => new Response(stream, { status: 206, headers: upstreamHeaders }));

  const res = await forwardApiRequest(input());

  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.equal(res.headers.get("content-disposition"), 'attachment; filename="sign-packet.pdf"');
  assert.equal(res.headers.get("content-length"), "27");
  assert.equal(res.headers.get("x-request-id"), "req-1");
  // 两枚 Set-Cookie 各自成行，不被合并成一行
  assert.deepEqual(res.headers.getSetCookie(), ["a=1", "b=2"]);
  // 成帧方式由本门户到浏览器这一段重新决定，不照搬接口那一段的
  assert.equal(res.headers.has("transfer-encoding"), false);
  assert.equal(res.headers.has("connection"), false);
  // 应答头一到就返回，正文等浏览器来读：此时上游没有产出完（沿途各层队列会各预取一块，
  // 所以不是 0；整包缓冲的话这里就已经是全部 6 块）
  assert.ok(state.produced < 6, `应答还没开始读，上游不应已产出 ${state.produced}/6 块`);
  const reader = res.body!.getReader();
  for (let i = 1; i <= 6; i += 1) {
    assert.equal(new TextDecoder().decode((await reader.read()).value), `块${i}`);
  }
  assert.equal((await reader.read()).done, true);
});

test("接口的应答带压缩时：fetch 已解压正文，压缩头与原长度不再成立，不带给浏览器", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    new Response("解压后的正文", {
      status: 200,
      headers: new Headers({ "content-type": "text/plain", "content-encoding": "gzip", "content-length": "123", "cache-control": "no-store" }),
    }),
  );

  const res = await forwardApiRequest(input());

  // 否则浏览器会按 gzip 再解一次明文，直接报错
  assert.equal(res.headers.has("content-encoding"), false);
  assert.equal(res.headers.has("content-length"), false);
  assert.equal(res.headers.get("content-type"), "text/plain");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(await res.text(), "解压后的正文");
});

test("后端连不上：接口调用拿到「连不上」这一型的中文说明，不带原始报错与内部地址；原始报错进服务端日志", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw connectFailed();
  });
  const logged = t.mock.method(console, "error", () => {});

  const res = await forwardApiRequest(input());

  assert.equal(res.status, 502);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  const body = (await res.json()) as Record<string, string>;
  assert.equal(body.code, "PROXY_ERROR");
  assert.equal(body.error, "后端连接失败：后端服务未启动或不可达，请稍后重试或联系管理员");
  assert.doesNotMatch(JSON.stringify(body), /ECONNREFUSED|127\.0\.0\.1|fetch failed/);
  assert.ok(logged.mock.calls.some((call) => call.arguments.map(String).join(" ").includes("ECONNREFUSED")), "原始报错应进服务端日志");
});

test("后端连不上、点开的是直链：回一页中文说明，说法与接口调用一致", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw connectFailed();
  });
  t.mock.method(console, "error", () => {});

  const res = await forwardApiRequest(input({ headers: new Headers({ accept: NAV_ACCEPT }) }));

  assert.equal(res.status, 502);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  const page = await res.text();
  assert.match(page, /后端连接失败：后端服务未启动或不可达，请稍后重试或联系管理员/);
  assert.doesNotMatch(page, /statusCode|PROXY_ERROR|ECONNREFUSED|127\.0\.0\.1|<script\b/);
  assert.match(page, /智慧水发/);
  assert.match(page, /返回门户首页/);
});

test("连上了但传输中断等其余失败：回中性的一句，不把中断说成后端没启动", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
  });
  t.mock.method(console, "error", () => {});

  const res = await forwardApiRequest(input());

  assert.equal(res.status, 502);
  const body = (await res.json()) as Record<string, string>;
  assert.equal(body.code, "PROXY_ERROR");
  assert.equal(body.error, "后端请求失败，请稍后重试");
  assert.doesNotMatch(body.error, /未启动|不可达|terminated/);
});

test("后端迟迟不回包（空闲超过上限）：504，说明是超时这一型并带路径与上限秒数，不说成连不上", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
    });
  });
  t.mock.method(console, "error", () => {});

  const pending = forwardApiRequest(input({ idleTimeoutMs: 300_000 }));
  await flush();
  t.mock.timers.tick(299_999);
  // 上限之内不掐
  t.mock.timers.tick(1);

  const res = await pending;
  assert.equal(res.status, 504);
  const body = (await res.json()) as Record<string, string>;
  assert.equal(body.code, "UPSTREAM_TIMEOUT");
  assert.match(body.error, /后端响应超时/);
  assert.match(body.error, /\/api\/bid\/projects\/dashboard/);
  assert.match(body.error, /300 秒/);
  assert.doesNotMatch(body.error, /未启动|不可达/);
});

test("直链等不到回包：同样回中文页", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
    });
  });
  t.mock.method(console, "error", () => {});

  const pending = forwardApiRequest(input({ idleTimeoutMs: 300_000, headers: new Headers({ accept: NAV_ACCEPT }) }));
  await flush();
  t.mock.timers.tick(300_000);

  const res = await pending;
  assert.equal(res.status, 504);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  assert.match(await res.text(), /后端响应超时/);
});

test("上传时有数据在流动就不掐（累计时长超过上限也没关系），停下来超过上限才掐断", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let upload: ReadableStreamDefaultController<Uint8Array> | null = null;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      upload = controller;
    },
  });
  const upstream: { signal?: AbortSignal | null } = {};
  t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => {
    upstream.signal = init.signal;
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      // 接口那头照常收请求体：读不完就一直等着
      new Response(init.body as ReadableStream<Uint8Array>).arrayBuffer().catch(() => undefined);
    });
  });
  t.mock.method(console, "error", () => {});

  const pending = forwardApiRequest(input({ method: "POST", body, idleTimeoutMs: 10_000 }));
  await flush();
  // 每传一块，空闲计时从这块数据起重新算：第 24 秒时上传方还一直在给数据
  for (let second = 6; second <= 24; second += 6) {
    t.mock.timers.tick(6_000);
    upload!.enqueue(encode(`第 ${second} 秒的一块`));
    await flush();
    assert.equal(upstream.signal?.aborted, false, `第 ${second} 秒刚收到一块数据，不应已中止`);
  }
  // 上传方停住：从最后一块起算，满 10 秒才掐
  t.mock.timers.tick(9_999);
  assert.equal(upstream.signal?.aborted, false);
  t.mock.timers.tick(1);

  const res = await pending;
  assert.equal(res.status, 504);
  const body504 = (await res.json()) as Record<string, string>;
  assert.equal(body504.code, "UPSTREAM_TIMEOUT");
  assert.match(body504.error, /10 秒/);
});

test("请求体传完后后端一直不回包：等回包的这一段同样按空闲上限掐断，报的是超时而不是笼统的失败", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let upstreamBodyRead = false;
  const upstream: { signal?: AbortSignal | null } = {};
  t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => {
    upstream.signal = init.signal;
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      // 接口那头把请求体读完，然后一直不回包
      new Response(init.body as ReadableStream<Uint8Array>).arrayBuffer().then(() => {
        upstreamBodyRead = true;
      });
    });
  });
  t.mock.method(console, "error", () => {});

  const pending = forwardApiRequest(
    input({
      method: "POST",
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encode("一整块"));
          controller.close();
        },
      }),
      idleTimeoutMs: 10_000,
    }),
  );
  for (let i = 0; i < 5; i += 1) await flush();
  assert.equal(upstreamBodyRead, true, "前提：接口那头已经读完请求体");
  // 请求体传完不算结束：从最后一块数据起算，后端满 10 秒不回包就掐
  t.mock.timers.tick(9_999);
  assert.equal(upstream.signal?.aborted, false, "还没到上限，不应掐");
  t.mock.timers.tick(1);
  assert.equal(upstream.signal?.aborted, true, "请求体传完后后端满 10 秒不回包，应掐断");

  const res = await pending;
  assert.equal(res.status, 504);
  const body = (await res.json()) as Record<string, string>;
  assert.equal(body.code, "UPSTREAM_TIMEOUT");
  assert.match(body.error, /后端响应超时/);
});

test("下载到一半后端不再出数据：应答阶段同样按空闲上限掐断，正文以出错结束（不会一直挂着）", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // 接口出了第一块之后再也不出数据
  let pulled = 0;
  const stalled = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      if (pulled === 1) controller.enqueue(encode("第一块"));
      // 之后不再 enqueue，读的这边一直等
    },
  });
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      // 应答头立刻到，正文是上面那条会停住的流
      queueMicrotask(() => _resolve(new Response(stalled)));
    });
  });
  t.mock.method(console, "error", () => {});

  const res = await forwardApiRequest(input({ idleTimeoutMs: 10_000 }));
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "第一块");
  t.mock.timers.tick(9_999);
  // 读的这边仍在等（空闲未到上限）
  let settled = false;
  const next = reader.read().finally(() => {
    settled = true;
  });
  await flush();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await assert.rejects(next);
});

test("浏览器中途取消请求：回源随之中止，不另回错误页", async (t) => {
  const upstream: { signal?: AbortSignal | null } = {};
  t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => {
    upstream.signal = init.signal;
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
    });
  });
  const logged = t.mock.method(console, "error", () => {});
  const client = new AbortController();

  const pending = forwardApiRequest(input({ signal: client.signal }));
  await flush();
  client.abort();

  const res = await pending;
  assert.equal(upstream.signal?.aborted, true);
  assert.equal(res.status, 499);
  assert.equal(logged.mock.calls.length, 0, "用户自己取消的不算故障，不记错误日志");
});

test("空闲计时：数据在流动就顺延，空闲超过上限才中止", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const idle = createIdleAbort(1_000);
  t.mock.timers.tick(600);
  idle.touch();
  t.mock.timers.tick(600);
  idle.touch();
  t.mock.timers.tick(600);
  // 距上次顺延只过了 600，虽然累计已过 1800，仍不中止
  assert.equal(idle.signal.aborted, false);
  t.mock.timers.tick(400);
  assert.equal(idle.signal.aborted, true);
});

test("空闲计时：停止之后不再中止", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopped = createIdleAbort(1_000);
  stopped.stop();
  t.mock.timers.tick(5_000);
  assert.equal(stopped.signal.aborted, false);
});
