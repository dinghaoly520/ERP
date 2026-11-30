import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@water-erp/client";
import { NO_CERT_MESSAGE, ukeyErrorMessage, ukeyErrorText } from "../ukey-error-message";

/** 适配层（@water-erp/ukey）抛出的错误：name 固定，原因看 code */
function transportError(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: "SccaTransportError", code });
}

const FALLBACK = "检测 U盾失败，请重试";

// 背景（2026-11-30 文案裁定）：CA 证书登录卡把适配层的原始报错直接显示给供应商，
// 出现过「QUEUE_INVALIDATED：连接已超时/断开——请显式重新发起」「连接代次失效 gen=3/2」「WSS 连接超时（8s）」。

test("PIN 错误：说还能试几次，不带内部说法", () => {
  assert.equal(
    ukeyErrorMessage(transportError("UKEY_PIN_INVALID", "PIN 错误（剩余 2 次）"), FALLBACK),
    "U盾 PIN 错误，还可以尝试 2 次",
  );
  assert.equal(ukeyErrorMessage(transportError("UKEY_PIN_INVALID", "PIN 错误"), FALLBACK), "U盾 PIN 错误");
});

test("连不上证书助手、连接断开：同一句话，说清下一步怎么办", () => {
  const want = "连不上证书助手，或连接已断开——请确认 U盾已插好、证书助手已打开，然后重试";
  for (const [code, message] of [
    ["UKEY_CONN_LOST", "WSS 连接超时（8s）：证书助手未响应"],
    ["UKEY_CONN_LOST", "WSS 连接失败：证书助手未安装/未启动/被浏览器拦截"],
    ["UKEY_CONN_LOST", "连接代次失效 gen=3/2"],
    ["UKEY_CONN_LOST", "连接已断开（WSS close）"],
    ["UKEY_QUEUE_INVALIDATED", "QUEUE_INVALIDATED：连接已超时/断开——请显式重新发起"],
  ] as const) {
    assert.equal(ukeyErrorMessage(transportError(code, message), FALLBACK), want, message);
  }
});

test("证书助手返回的内容读不懂：提示重启证书助手", () => {
  assert.equal(
    ukeyErrorMessage(transportError("UKEY_MALFORMED", "响应帧 JSON 解析失败"), FALLBACK),
    "证书助手返回的内容无法识别，请重启证书助手后重试",
  );
});

test("其余适配层报错（原文是内部说法）：用调用方给的那句话", () => {
  for (const [code, message] of [
    ["UKEY_PIN_REQUIRED", "PIN required"],
    ["UKEY_DECRYPT_FAILED", "SOF_DecryptData 失败 retCode=5"],
    // UKEY_TIMEOUT 是「证书助手没给出结果」的兜底分类，U 盾被锁、没回包都会落到这里——说不出准确原因，用调用方的话
    ["UKEY_TIMEOUT", "签名失败（返回空）"],
    ["UKEY_TIMEOUT", "SOF_Login 失败 retCode=undefined"],
  ] as const) {
    assert.equal(ukeyErrorMessage(transportError(code, message), FALLBACK), FALLBACK, message);
  }
});

test("服务端给的中文说明（含证书协议术语）原样显示——对接方按术语排查", () => {
  assert.equal(
    ukeyErrorMessage(new Error("证书已过期，请联系 CA 办理续期（notAfter=2026-01-01）"), FALLBACK),
    "证书已过期，请联系 CA 办理续期（notAfter=2026-01-01）",
  );
});

test("浏览器原生的英文报错（断网、请求被取消）与空值：用调用方给的那句话", () => {
  for (const e of [new TypeError("Failed to fetch"), new Error("Load failed"), undefined, null, "boom", 42] as const) {
    assert.equal(ukeyErrorMessage(e, FALLBACK), FALLBACK, String(e));
  }
});

test("接口错误（ApiError）：后端给的说明原样显示；后端没给说明时用调用方的话", () => {
  assert.equal(
    ukeyErrorMessage(new ApiError(400, "BIND_FAILED", "证书与本单位不匹配，请换一个证书"), FALLBACK),
    "证书与本单位不匹配，请换一个证书",
  );
  assert.equal(ukeyErrorMessage(new ApiError(503, "X", ""), FALLBACK), FALLBACK);
});

test("ukeyErrorText：给不出说明时返回 null，由调用方决定要不要提示", () => {
  assert.equal(ukeyErrorText(new TypeError("Failed to fetch")), null);
  assert.equal(ukeyErrorText(undefined), null);
  assert.equal(ukeyErrorText(""), null);
  assert.equal(
    ukeyErrorText(transportError("UKEY_CONN_LOST", "连接代次失效 gen=3/2")),
    "连不上证书助手，或连接已断开——请确认 U盾已插好、证书助手已打开，然后重试",
  );
  assert.equal(ukeyErrorText(new Error("本地给的一句话")), "本地给的一句话");
});

test("「U 盾里没有证书」在各个用到 U 盾的界面是同一句话", () => {
  // 写明「四川CA」：平台只认这一家签发的 U 盾，只说「CA 办理的」会让人拿别家的来试
  assert.equal(NO_CERT_MESSAGE, "U盾里没有找到证书——请插入四川CA办理的 U 盾，并打开证书助手后重试");
});
