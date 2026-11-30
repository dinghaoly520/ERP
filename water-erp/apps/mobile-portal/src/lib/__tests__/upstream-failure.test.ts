import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { isConnectFailure, upstreamFailureDetail, upstreamFailureMessage } from "../upstream-failure.ts";

/** 回给页面的文案里出现英文或数字，只可能是原始报错（fetch failed）或内部地址（127.0.0.1:4001）漏了出来 */
const RAW_TEXT = /[A-Za-z0-9]/;

/** Node fetch 在连接层失败的固定形态：TypeError('fetch failed')，底层原因挂在 cause */
function fetchFailed(causeMessage: string, code: string): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(causeMessage), { code }) });
}

// 背景：本门户代理回源失败时只有一句「后端服务未启动」——连不上、超时、传输中断全说成没启动，
// 与 2026-10-30「按真实原因分型」的裁定不一致。口径同工作台、供应商端两个代理的判定。

test("连不上（被拒、域名解析不出、连接超时）：如实说明后端服务未启动或不可达", () => {
  for (const [causeMessage, code] of [
    ["connect ECONNREFUSED 127.0.0.1:4001", "ECONNREFUSED"],
    ["getaddrinfo ENOTFOUND api.internal", "ENOTFOUND"],
    ["Connect Timeout Error", "UND_ERR_CONNECT_TIMEOUT"],
    ["connect ETIMEDOUT", "ETIMEDOUT"],
  ] as const) {
    const err = fetchFailed(causeMessage, code);
    assert.equal(isConnectFailure(err), true, code);
    const message = upstreamFailureMessage(err);
    assert.match(message, /后端服务未启动|不可达/, code);
    assert.doesNotMatch(message, RAW_TEXT, "原始报错与内部地址不得回给页面");
  }
});

test("其余失败形态（传输中断、原因不明）：中性一句，不说「后端服务未启动」，也与「连不上」区分开", () => {
  const refused = upstreamFailureMessage(fetchFailed("connect ECONNREFUSED 127.0.0.1:4001", "ECONNREFUSED"));
  const cases: ReadonlyArray<unknown> = [
    new Error("terminated"),
    "boom",
    undefined,
    null,
    fetchFailed("other side closed", "UND_ERR_SOCKET"),
    new TypeError("fetch failed"),
  ];
  for (const thrown of cases) {
    assert.equal(isConnectFailure(thrown), false, String(thrown));
    const message = upstreamFailureMessage(thrown);
    assert.match(message, /[一-鿿]/, String(thrown));
    assert.doesNotMatch(message, RAW_TEXT, String(thrown));
    assert.doesNotMatch(message, /未启动/, String(thrown));
    assert.notEqual(message, refused, String(thrown));
  }
});

test("只进服务端日志的原始报错：主消息加底层原因，排查线索不丢", () => {
  assert.equal(
    upstreamFailureDetail(fetchFailed("connect ECONNREFUSED 127.0.0.1:4001", "ECONNREFUSED")),
    "fetch failed / cause: connect ECONNREFUSED 127.0.0.1:4001",
  );
  assert.equal(upstreamFailureDetail(new Error("terminated")), "terminated");
  assert.equal(upstreamFailureDetail("boom"), "boom");
  assert.equal(upstreamFailureDetail(undefined), "undefined");
});
