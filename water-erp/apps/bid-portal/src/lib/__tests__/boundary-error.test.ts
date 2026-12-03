import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { boundaryErrorCopy } from "../boundary-error.ts";

type BoundaryError = Error & { digest?: string };

/** 边界页上会出现的全部文字（标题、说明、编号） */
function visibleText(error: BoundaryError): string {
  return Object.values(boundaryErrorCopy(error)).join(" ");
}

test("渲染期异常的原文不上页面：英文技术串不出现，文案全中文并告诉用户可以点「刷新」", () => {
  const copy = boundaryErrorCopy(new TypeError("Cannot read properties of undefined (reading 'map')"));
  const text = visibleText(new TypeError("Cannot read properties of undefined (reading 'map')"));
  assert.doesNotMatch(text, /Cannot read properties/);
  assert.doesNotMatch(text, /[A-Za-z]{3,}/);
  // 说明里指路的名字与按钮一致（按钮叫「刷新」，136n）；「重试」「重新加载」这两个叫法不再出现
  assert.match(copy.description, /「刷新」/);
  assert.doesNotMatch(copy.description, /重试|重新加载/);
});

test("异常消息本身是中文时同样不直接上页面：边界页只说固定的话", () => {
  assert.doesNotMatch(visibleText(new Error("项目 stage=OPENING 不允许该操作")), /不允许该操作/);
});

test("异常带错误编号时页面给出编号（供管理员按编号查服务端日志），没有编号就不显示这一项", () => {
  const withDigest = Object.assign(new Error("boom"), { digest: "3a7f1c9d" });
  assert.match(boundaryErrorCopy(withDigest).reference ?? "", /3a7f1c9d/);
  assert.equal(boundaryErrorCopy(new Error("boom")).reference, null);
});
