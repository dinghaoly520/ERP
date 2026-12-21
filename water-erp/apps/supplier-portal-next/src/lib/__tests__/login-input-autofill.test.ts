/**
 * 登录页账号、密码输入框右侧的圆角（2026-12-21 用户提出「右侧不是圆角」）。
 * 浏览器自动填了保存的账号密码时，输入框自己被刷上底色——直角露在外框的圆角外面。
 * 那层底色和文字颜色是浏览器内置样式，作者样式写了 !important 也盖不掉，只能把它裁进文字笔画里藏起来。
 * 样式跑不了行为测试，用「读源码」守着。
 * 设计：docs/superpowers/specs/2026-12-21-supplier-login-input-corners-and-tall-screen-spacing-design.md
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effective, rulesFor } from './helpers/login-stylesheet';

const WRAP = '.lp-input-wrap';
const INPUT = '.lp-input-wrap input';

/** border-radius 的值拆成「左上、右上、右下、左下」四个角（一到四个值的简写按样式表的规则展开）。 */
function corners(value: string): string[] {
  const parts = value.split(/\s+/);
  assert.ok(parts.length >= 1 && parts.length <= 4, `认不出的 border-radius 写法：${value}`);
  const [top, right = top, bottom = top, left = right] = parts;
  return [top, right, bottom, left];
}

test('登录输入框：外框的圆角半径只写一处，输入框右侧两个角跟它同圆角', () => {
  const wrap = rulesFor(WRAP);
  assert.ok(wrap.length > 0, `样式表里找不到规则：${WRAP}`);
  const radius = effective(wrap, '--lp-input-radius');
  assert.ok(radius, `${WRAP} 没有定义 --lp-input-radius（半径写成变量，输入框才跟得上外框）`);
  assert.equal(effective(wrap, 'border-radius'), 'var(--lp-input-radius)', '外框自己的圆角要用这个变量');
  const input = effective(rulesFor(INPUT), 'border-radius');
  assert.ok(input, `${INPUT} 没有写 border-radius——浏览器给它刷上底色时，右侧会露出直角`);
  const [, rightTop, rightBottom] = corners(input);
  assert.equal(rightTop, 'var(--lp-input-radius)', '输入框右上角的半径');
  assert.equal(rightBottom, 'var(--lp-input-radius)', '输入框右下角的半径');
});

test('登录输入框：浏览器自动填充时不显示浏览器给的底色，文字颜色还是门户自己的', () => {
  // 鼠标停上去、点进去、按住不放的时候浏览器会各刷一次，四个状态都要管到
  for (const state of ['', ':hover', ':focus', ':active']) {
    const rules = rulesFor(`${INPUT}:-webkit-autofill${state}`);
    assert.ok(rules.length > 0, `样式表里找不到规则：${INPUT}:-webkit-autofill${state}`);
    const how = state === '' ? '平时' : state.slice(1);
    // 底色盖不掉（浏览器内置样式的优先级更高），只能裁进文字笔画里——写成 background / background-color 是没用的
    assert.equal(effective(rules, '-webkit-background-clip') ?? effective(rules, 'background-clip'), 'text', `${how}：没有把底色裁进文字笔画`);
    assert.equal(effective(rules, '-webkit-text-fill-color'), 'var(--ink)', `${how}：文字颜色没有取门户自己的`);
  }
});
