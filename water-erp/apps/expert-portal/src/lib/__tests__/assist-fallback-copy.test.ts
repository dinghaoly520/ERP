import test from "node:test";
import assert from "node:assert/strict";
import { assistFallbackCopy } from "../assist-fallback-copy.ts";

// 专家端「辅助评标」的规则降级说明卡（AI 深度分析没有结果时显示）。P0（2026-12-01）：有失败原因时换一套说法并把原因告诉专家。

test("没有失败原因：两行文案保持原样（分析还在跑、或旧数据没留下原因）", () => {
  const legacy = {
    summary: "AI 深度分析尚未完成，当前显示按规则计算的结果",
    hint: "请等待 AI 分析完成或联系管理员触发分析任务",
  };
  assert.deepEqual(assistFallbackCopy(null), legacy);
  assert.deepEqual(assistFallbackCopy(undefined), legacy);
  assert.deepEqual(assistFallbackCopy(""), legacy);
  assert.deepEqual(assistFallbackCopy("   "), legacy);
});

test("有失败原因：说明行换成「请独立评审」的口径，下一行给出原因", () => {
  assert.deepEqual(assistFallbackCopy("响应文件过大，超出 AI 模型单次处理上限，未做该家 AI 分析"), {
    summary: "这家投标人本次没有 AI 深度分析结果，请独立评审；需要恢复请告知主持人",
    hint: "原因：响应文件过大，超出 AI 模型单次处理上限，未做该家 AI 分析",
  });
});

test("原因两头的空白去掉；带阶段的原因原样显示（阶段名由接口按项目的采购方式取词，这里不改写）", () => {
  assert.equal(assistFallbackCopy("  提取采购条款未完成：AI 分析服务繁忙，请稍后重试 \n").hint, "原因：提取采购条款未完成：AI 分析服务繁忙，请稍后重试");
  assert.equal(assistFallbackCopy("读取招标文件未完成：AI 分析服务繁忙，请稍后重试").hint, "原因：读取招标文件未完成：AI 分析服务繁忙，请稍后重试");
});
