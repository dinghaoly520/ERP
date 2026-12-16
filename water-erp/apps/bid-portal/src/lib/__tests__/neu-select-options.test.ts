/**
 * 瓷片下拉的「选项收集」与「点了怎么响应」——纯函数，按行为测。
 *
 * 2026-12-15 之前下拉不认 <option disabled>：专家门户发起表决、提交异议的「选择项目」占位项
 * 被当成普通选项，选了项目之后还能再选回去（等于把选的项目清空）。
 * 组件那一层带着点击才开的弹层，跑不了行为测试，接线由 neu-select.test.ts 读源码守着。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement, Fragment } from 'react';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { collectOptions, optionClick } from '../neu-select-options.ts';

test('写了 disabled 的选项算禁用；没写、写 false 的不禁用', () => {
  const flag = true;
  const options = collectOptions(createElement(Fragment, null,
    createElement('option', { value: '', disabled: true }, '选择项目'),
    createElement('option', { value: 'a' }, '甲'),
    createElement('option', { value: 'b', disabled: false }, '乙'),
    createElement('option', { value: 'c', disabled: flag }, '丙'),
    createElement('option', { value: 'd', disabled: undefined }, '丁'),
  ));
  assert.deepEqual(options.map((o) => [o.value, o.disabled]), [
    ['', true], ['a', false], ['b', false], ['c', true], ['d', false],
  ]);
});

test('没写 value 的选项取文本作值（同原生）；文本由子节点拼出来', () => {
  const options = collectOptions([
    createElement('option', null, '丁'),
    createElement('option', null, '甲', '乙'),
    createElement('option', null, createElement('b', null, '丙')),
    createElement('option', { value: 0 }, '戊'),
    createElement('option', { value: 'x' }, null, true, false, undefined),
  ]);
  assert.deepEqual(options, [
    { value: '丁', label: '丁', disabled: false },
    { value: '甲乙', label: '甲乙', disabled: false },
    { value: '丙', label: '丙', disabled: false },
    { value: '0', label: '戊', disabled: false },
    { value: 'x', label: '', disabled: false },
  ]);
});

test('选项包在别的元素里、或数组套数组，也都收得到；空值与裸文本不算选项', () => {
  const options = collectOptions([
    [createElement('option', { key: 'a', value: 'a' }, '甲')],
    createElement('div', null, createElement('option', { value: 'b' }, '乙')),
    null, false, undefined,
    '裸文本不算选项',
  ]);
  assert.deepEqual(options.map((o) => o.value), ['a', 'b']);
});

test('点了禁用的项：不是当前这一项 → 不收起、不回调；正是当前这一项 → 只收起面板，不回调', () => {
  const placeholder = { value: '', label: '选择项目', disabled: true };
  assert.deepEqual(optionClick(placeholder, false), { close: false });
  assert.deepEqual(optionClick(placeholder, true), { close: true });
});

test('点了没禁用的项：收起面板并回调这一项的值（是不是当前项都一样）', () => {
  const one = { value: 'a', label: '甲', disabled: false };
  assert.deepEqual(optionClick(one, false), { close: true, value: 'a' });
  assert.deepEqual(optionClick(one, true), { close: true, value: 'a' });
  // 工作台那份的选项类型里 disabled 可省：没说禁用就是不禁用
  assert.deepEqual(optionClick({ value: 'a' }, true), { close: true, value: 'a' });
});
