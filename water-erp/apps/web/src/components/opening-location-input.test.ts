/**
 * 开标地点识别输入的四态契约（2026-12-29 开标地点监控联动）——渲染钉子。
 *
 * 组件纯受控、无 hook：renderToStaticMarkup 出静态标记即可断言结构；
 * 「采用」/候选钮点了写入什么，直接把组件当函数调用取元素树、调按钮的 onClick
 * （组件若日后加了 hook，这里会抛 Invalid hook call——先改用例，别把 hook 藏起来）。
 * 徽标只认精确匹配、相似说法换不来徽标，是 spec §11 铁律，这里钉死。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MONITORED_OPENING_ADDRESSES } from '@water-erp/shared';
import { MonitoredAddressBadge, OpeningLocationInput } from './opening-location-input';

const CANONICAL = MONITORED_OPENING_ADDRESSES[0].address;
/** 缺「采购中心」尾——相似不等，suggest 侧会出「采用」 */
const SIMILAR = '成都水发科创中心B栋3楼';
/** 座→栋、层→楼、去省/市缀——闸侧归一化后精确相等 */
const VARIANT = '成都水发科创中心B座3层采购中心';
const UNRELATED = '北京市朝阳区某路1号';

const render = (value: string, extra: { disabled?: boolean } = {}) =>
  renderToStaticMarkup(createElement(OpeningLocationInput, { value, onChange() {}, ...extra }));
const count = (html: string, re: RegExp) => (html.match(re) || []).length;
/** 徽标元素个数（wb-status-pill 的那一枚）——提示句里的「视频监控」四个字不算 */
const badges = (html: string) => count(html, /class="wb-status-pill shrink-0"/g);

type HostProps = { children?: unknown; onClick?: () => void };
function collectButtons(node: unknown): HostProps[] {
  // 子节点可能是数组套数组（.map 出来的那一级），数组本身不是元素、要先摊开再往下走
  if (Array.isArray(node)) return node.flatMap(collectButtons);
  if (!node || typeof node !== 'object') return [];
  const el = node as ReactElement<HostProps>;
  const out: HostProps[] = [];
  if (el.type === 'button') out.push(el.props);
  const children = el.props?.children;
  for (const c of Array.isArray(children) ? children : [children]) out.push(...collectButtons(c));
  return out;
}

test('空值：出候选行（规范全称 + 红色「视频监控」），不出提示，输入框旁无徽标', () => {
  const html = render('');
  assert.ok(html.includes('可直接选用：'));
  assert.ok(html.includes(CANONICAL));
  assert.equal(badges(html), MONITORED_OPENING_ADDRESSES.length, '徽标只在候选钮里，每条候选一枚');
  assert.ok(!html.includes('检测到相似地址'));
  assert.ok(!html.includes('role="status"'));
});

test('精确命中：输入框旁常驻「视频监控」徽标，不出候选、不出提示', () => {
  const html = render(CANONICAL);
  assert.equal(badges(html), 1);
  assert.ok(html.includes('视频监控'));
  assert.ok(!html.includes('可直接选用：'));
  assert.ok(!html.includes('检测到相似地址'));
  assert.ok(!/<button/.test(html), '精确命中时没有任何按钮');
});

test('座/层/去省市的变体同样算精确命中——徽标与监控闸同一把尺', () => {
  const html = render(VARIANT);
  assert.equal(badges(html), 1);
  assert.ok(!html.includes('检测到相似地址'));
});

test('相似不等：出「检测到相似地址…」提示 + 「采用」，且不出徽标（相似说法换不来监控权限）', () => {
  const html = render(SIMILAR);
  assert.ok(html.includes('检测到相似地址，是否采用规范地址「'));
  assert.ok(html.includes(CANONICAL));
  assert.ok(html.includes('」？该地点配备视频监控'));
  assert.ok(html.includes('role="status"'));
  assert.equal(count(html, />采用<\/button>/g), 1);
  assert.equal(badges(html), 0, '相似不等不得出徽标');
  assert.ok(!html.includes('可直接选用：'), '提示与候选不同时出');
});

test('不相似：除输入框外不额外渲染', () => {
  const html = render(UNRELATED);
  assert.equal(count(html, /<input /g), 1);
  assert.equal(badges(html), 0);
  assert.ok(!html.includes('可直接选用：'));
  assert.ok(!html.includes('检测到相似地址'));
  assert.ok(!html.includes('role="status"'));
  assert.ok(!/<button/.test(html));
});

test('MonitoredAddressBadge：命中才渲染，否则为空', () => {
  assert.equal(renderToStaticMarkup(createElement(MonitoredAddressBadge, { address: UNRELATED })), '');
  assert.equal(renderToStaticMarkup(createElement(MonitoredAddressBadge, { address: '' })), '');
  assert.ok(renderToStaticMarkup(createElement(MonitoredAddressBadge, { address: VARIANT })).includes('视频监控'));
});

test('受控：value 原样进输入框；disabled 透传到输入框与按钮', () => {
  const html = render(SIMILAR, { disabled: true });
  assert.ok(html.includes(`value="${SIMILAR}"`));
  assert.equal(count(html, /<input[^>]*\sdisabled/g), 1);
  assert.equal(count(html, /<button[^>]*\sdisabled/g), 1, '「采用」随忙碌锁置灰');
  const empty = render('', { disabled: true });
  assert.equal(count(empty, /<input[^>]*\sdisabled/g), 1);
  assert.equal(count(empty, /<button[^>]*\sdisabled/g), MONITORED_OPENING_ADDRESSES.length, '候选钮随忙碌锁置灰');
});

test('点「采用」：onChange 收到规范全称，不是输入里的相似写法', () => {
  const calls: string[] = [];
  const buttons = collectButtons(OpeningLocationInput({ value: SIMILAR, onChange: (v) => calls.push(v) }));
  assert.equal(buttons.length, 1);
  buttons[0].onClick?.();
  assert.deepEqual(calls, [CANONICAL]);
});

test('点候选钮：onChange 收到该条规范全称', () => {
  const calls: string[] = [];
  const buttons = collectButtons(OpeningLocationInput({ value: '', onChange: (v) => calls.push(v) }));
  assert.equal(buttons.length, MONITORED_OPENING_ADDRESSES.length);
  for (const b of buttons) b.onClick?.();
  assert.deepEqual(calls, MONITORED_OPENING_ADDRESSES.map((m) => m.address));
});

test('不相似时没有任何按钮可点——不会误写规范地址', () => {
  assert.deepEqual(collectButtons(OpeningLocationInput({ value: UNRELATED, onChange() {} })), []);
});
