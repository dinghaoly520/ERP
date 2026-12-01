import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { failureReasonSuffix } from "../ai-failure-reason.ts";

// 评标管理的「AI 辅助评标进度」卡在失败提示后面接一句原因（P0：千页文件，2026-12-01）。

test("有原因时接成「（原因：…）」；多个原因用「；」连接、保持后端给的顺序", () => {
  assert.equal(
    failureReasonSuffix(["标书文件过大，超出 AI 模型单次处理上限，未做该家 AI 分析"]),
    "（原因：标书文件过大，超出 AI 模型单次处理上限，未做该家 AI 分析）",
  );
  assert.equal(failureReasonSuffix(["乙原因", "甲原因"]), "（原因：乙原因；甲原因）");
});

test("没有原因（空数组、null、旧版接口不返回这个字段）→ 空串，提示语后面不多出括号", () => {
  assert.equal(failureReasonSuffix([]), "");
  assert.equal(failureReasonSuffix([null]), "");
  assert.equal(failureReasonSuffix(undefined), "");
  assert.equal(failureReasonSuffix([null, undefined]), "");
});

test("原因两头的空白去掉；纯空白不算原因", () => {
  assert.equal(failureReasonSuffix(["  甲原因  ", "   "]), "（原因：甲原因）");
});
