import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from './helpers/strip-comments';

/**
 * 水叮当跟问 chips（2026-12-29 五层约束 L4；终审修复波补钉）读源码守卫——全库唯一副本
 * src/components/assistant/chat-panel.tsx：
 * ① chips「图表」分支的条件 = 本轮存在 type === 'chart' 的卡片；
 * ② 答文含数字+单位不再触发（hasNumbers 不复活）；
 * ③ 流式态不出 chips——isStreaming 参与 followUps 计算（顺带堵住流式点击 abort 在飞回答的旧洞）。
 */

const panel = (): string =>
  stripComments(readFileSync(join(process.cwd(), 'src', 'components', 'assistant', 'chat-panel.tsx'), 'utf8'), { keepLines: false });

const followUpGate = (src: string): string => {
  const start = src.indexOf('function getFallbackFollowUps');
  const end = src.indexOf('function MessageList(');
  assert.ok(start !== -1 && end > start, 'getFallbackFollowUps 与 MessageList 都在 chat-panel.tsx');
  return src.slice(start, end);
};

test('① chips 图表分支只认图表卡（type === chart），无图表卡按答文长度分档', () => {
  const body = followUpGate(panel());
  assert.match(
    body,
    /const hasChart = \(msg\.cards \?\? \[\]\)\.some\(\(c\) => c\.type === 'chart'\);/,
    '图表分支条件 = 卡里存在 type === chart',
  );
  assert.match(body, /if \(hasChart\) return \["帮我生成图表", "这些数据有变化趋势吗？"\];/, '有图表卡才出图表跟问');
  assert.match(
    body,
    /return msg\.content\.length > 200\s*\? \["能再详细一点吗？", "还有哪些相关的信息？"\]\s*: \["能展开说说吗？"\];/,
    '无图表卡只按答文长度分档',
  );
});

test('② 答文含数字+单位不再触发 chips（hasNumbers 不复活）', () => {
  const body = followUpGate(panel());
  assert.ok(!/\bhasNumbers\b/.test(body), 'hasNumbers 判别不复活');
  assert.ok(!body.includes(String.raw`\d`), 'chips 判别里不再按数字匹配');
  assert.ok(!/\[0-9\]/.test(body), 'chips 判别里不再按数字匹配（[0-9] 写法）');
});

test('③ 流式态不出 chips——isStreaming 参与 followUps 计算，两处挂载都把它传进去', () => {
  const src = panel();
  assert.match(
    src,
    /const fallbacks = isLastBot && !isStreaming && msg\.content\s*\? getFallbackFollowUps\(msg\)\s*: undefined;/,
    'followUps 计算带 !isStreaming：流式阶段不出 chips',
  );
  assert.match(src, /isStreaming: boolean;/, 'MessageList 声明 isStreaming prop');
  const passed = src.match(/isStreaming=\{isStreaming\}/g) ?? [];
  assert.ok(passed.length >= 2, '页面版与小窗版两处 MessageList 都把 isStreaming 传进去');
});
