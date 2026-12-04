/**
 * 开标大厅读不到供应商身份时，右侧那一块说「大厅交流」，不说「会话」（2026-12-04）。
 * 那一块是大厅里的交流面板（公聊/私聊）；面板里的「会话」指主持人组建的开标会话，
 * 卡片写「会话加载失败」会让人以为开标会话出了问题，实际是供应商身份没读到。
 * 三处字一起改：卡片标题、点「刷新」后仍读不到时的提示、读取中的提示。
 * 页面本身带路由和接口，跑不了行为测试，用「读源码」守着；读之前先去注释（共用的那一份）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { stripComments } from './helpers/strip-comments';

const src = stripComments(
  readFileSync(new URL('../../app/(main)/my-bids/[projectId]/opening-hall/page.tsx', import.meta.url), 'utf8'),
  { keepLines: false },
);

test('开标大厅：读不到供应商身份时，那一块说「大厅交流暂不可用」，不说「会话」', () => {
  assert.ok(src.includes('title="大厅交流暂不可用"'), '卡片标题');
  assert.ok(
    src.includes('toast.error("供应商身份信息加载失败，大厅交流暂不可用")'),
    '点「刷新」后仍读不到时的提示',
  );
  assert.ok(src.includes('正在加载大厅交流…'), '读取中的提示');
});

test('开标大厅：旧的说法不再出现', () => {
  for (const old of ['会话加载失败', '加载供应商信息中', '加载供应商信息失败，会话暂不可用']) {
    assert.ok(!src.includes(old), `页面上还有旧的说法：${old}`);
  }
});
