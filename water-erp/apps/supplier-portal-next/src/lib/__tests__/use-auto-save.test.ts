/**
 * 表单本地自动保存的落盘判定（提交标书页的文字草稿、注册页草稿共用一个钩子）。
 * 门户没有 DOM 测试基建，钩子本身跑不了行为测试——判定抽成纯函数，这里直接测它；
 * 钩子一侧的接线（副作用里真的用这个判定、只有判「落盘」才写浏览器本地）用读源码守着。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { judgeAutoSave, type AutoSaveBaseline } from '../../hooks/use-auto-save';

const fresh = (): AutoSaveBaseline => ({ lastJson: null, wasEnabled: false, suppressNext: false });

test('未启用时什么都不判；首次启用把当时的内容记作基线，不落盘', () => {
  const b = fresh();
  assert.equal(judgeAutoSave(b, false, '{"a":1}'), 'off', '未启用');
  assert.equal(judgeAutoSave(b, false, '{"a":2}'), 'off', '未启用期间内容怎么变都不判');
  assert.equal(b.lastJson, null, '未启用时不记内容');
  // 页面读回表单文字之后才启用自动保存：回填的内容是读来的，不算改动
  assert.equal(judgeAutoSave(b, true, '{"a":2}'), 'baseline', '刚启用：记基线');
  assert.equal(b.lastJson, '{"a":2}');
});

test('启用后内容变了才落盘，没变不落盘', () => {
  const b = fresh();
  judgeAutoSave(b, true, '{"a":1}');
  assert.equal(judgeAutoSave(b, true, '{"a":1}'), 'unchanged');
  assert.equal(judgeAutoSave(b, true, '{"a":2}'), 'save', '变了');
  assert.equal(b.lastJson, '{"a":2}');
  assert.equal(judgeAutoSave(b, true, '{"a":1}'), 'save', '改回去也是一次变化');
});

test('停用再启用：以当时的内容为基线，不落盘——「重新加载」回填的文字不会被存成本地草稿', () => {
  const b = fresh();
  judgeAutoSave(b, true, '{"工期":"","承诺":""}');
  // 「重新加载」开头停用自动保存；加载期间表单被投递行上的文字回填
  assert.equal(judgeAutoSave(b, false, '{"工期":"1111","承诺":"cs "}'), 'off');
  assert.equal(judgeAutoSave(b, true, '{"工期":"1111","承诺":"cs "}'), 'baseline', '恢复启用：回填的内容记作基线');
  // 之后用户真改了，照常落盘
  assert.equal(judgeAutoSave(b, true, '{"工期":"1111","承诺":"cs 测"}'), 'save');
});

test('对照：不停用、内容直接变，照常落盘——提交页的「重新加载」过去就是这样留下草稿的', () => {
  const b = fresh();
  judgeAutoSave(b, true, '{"工期":"","承诺":""}');
  assert.equal(judgeAutoSave(b, true, '{"工期":"1111","承诺":"cs "}'), 'save');
});

test('清除草稿后的第一次变化被吞掉（表单清空的回写不制造幻影草稿），之后照常', () => {
  const b = fresh();
  judgeAutoSave(b, true, '{"a":"旧"}');
  b.suppressNext = true; // clearDraft()
  assert.equal(judgeAutoSave(b, true, '{"a":""}'), 'swallowed');
  assert.equal(b.suppressNext, false, '只吞一次');
  assert.equal(b.lastJson, '{"a":""}');
  assert.equal(judgeAutoSave(b, true, '{"a":"新"}'), 'save');
});

const hookSrc = readFileSync(new URL('../../hooks/use-auto-save.ts', import.meta.url), 'utf8');

test('钩子接线：副作用里用这个判定，只有判「落盘」才标记未保存、才计时写浏览器本地', () => {
  const judge = 'judgeAutoSave(baseline.current, options.enabled !== false, json)';
  assert.equal(hookSrc.split(judge).length - 1, 1, '判定只调一处');
  const judgeAt = hookSrc.indexOf(judge);
  const onlySave = hookSrc.indexOf('!== "save") return;', judgeAt);
  assert.ok(onlySave > judgeAt, '不判「落盘」就到此为止');
  const markDirty = hookSrc.indexOf('setDirty(true);', judgeAt);
  const write = hookSrc.indexOf('localStorage.setItem(', judgeAt);
  assert.ok(markDirty > onlySave && write > markDirty, '标记未保存与写本地都在判定之后');
  assert.ok(hookSrc.includes('baseline.current.suppressNext = true;'), '清除草稿时置「吞掉下一次」');
});

test('钩子接线：落盘的副作用跟着「是否启用」和草稿键重跑', () => {
  // 依赖里少了「是否启用」，停用再启用就不重跑：恢复启用时记不了基线，用户接下来的第一次改动被当成基线吞掉
  assert.ok(hookSrc.includes('}, [key, JSON.stringify(data), options.enabled, debounce]);'), '依赖：草稿键、表单内容、是否启用、防抖时长');
});
