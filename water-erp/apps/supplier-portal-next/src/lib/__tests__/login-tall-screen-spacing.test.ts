/**
 * 登录卡在大屏上加大留白（2026-12-21 用户从两种做法里选定「方案二」）：
 * 窗口可用高度 820px 起、并且是双列布局（宽 861px 起）时，卡片里的间距整体放大、输入框和登录按钮加高；
 * 矮屏幕不变，窄屏（宽 860px 及以下的单列布局——手机、竖屏平板）也不变。
 * 设计：docs/superpowers/specs/2026-12-21-supplier-login-input-corners-and-tall-screen-spacing-design.md
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { declaration, effective, stylesheetRules, rulesFor } from './helpers/login-stylesheet';

/** 双列布局从 861px 起；820 = 卡片 675 + 面板上下内边距 136 + 9（设计稿「820 的来历」）。 */
const TALL = '@media (min-width: 861px) and (min-height: 820px)';
const SPACING: Record<string, Record<string, string>> = {
  '.lp-card': { padding: '48px 32px 40px' },
  '.lp-head': { 'margin-bottom': '34px' },
  '.lp-divider': { margin: '22px auto 6px' },
  '.lp-field': { 'margin-bottom': '24px' },
  '.lp-input-wrap': { height: '60px' },
  '.lp-form .lp-primary': { 'margin-top': '8px', height: '60px' },
  '.lp-foot': { 'margin-top': '20px' },
  '.lp-onboarding': { 'margin-top': '20px' },
};
const isLogin = (selector: string) => /(^|[\s>+~(])\.lp-/.test(selector);
const byHeight = () => stylesheetRules.filter((rule) => rule.selectors.some(isLogin) && rule.media.some((m) => /height/.test(m)));

test('登录卡：窗口够高、又是双列布局时，间距放大、输入框和登录按钮加高', () => {
  for (const [selector, props] of Object.entries(SPACING)) {
    const tall = rulesFor(selector, [TALL]);
    assert.ok(tall.length > 0, `样式表里找不到 ${TALL} 下的规则：${selector}`);
    for (const [name, value] of Object.entries(props)) {
      assert.equal(effective(tall, name), value, `${TALL} 下 ${selector} 的 ${name}`);
    }
  }
});

test('登录卡：按视口高度生效的登录页规则都限定在双列布局里——窄屏（手机、竖屏平板）不变', () => {
  const conditioned = byHeight();
  assert.ok(conditioned.length > 0, '样式表里没有按视口高度生效的登录页规则');
  for (const rule of conditioned) {
    assert.ok(
      rule.media.some((m) => /min-width:\s*861px/.test(m)),
      `${rule.selector}（${rule.media.join(' / ')}）按视口高度生效，却没有限定双列布局——窄屏的可用高度也会过线，间距放大后卡片会顶到品牌标下面`,
    );
  }
});

test('登录卡：大屏那一块排在它盖掉的原有规则之后（后写的才生效）', () => {
  const tallAt = Math.min(...stylesheetRules.filter((rule) => rule.media.includes(TALL)).map((rule) => rule.at));
  assert.ok(Number.isFinite(tallAt), `样式表里找不到 ${TALL} 这一块`);
  for (const [selector, props] of Object.entries(SPACING)) {
    for (const name of Object.keys(props)) {
      // 只比不带条件的规则：大屏那一块生效时别的条件查询本来也可能同时生效，各管各的
      const base = stylesheetRules.filter((rule) => rule.media.length === 0 && rule.selectors.includes(selector) && declaration(rule, name) !== undefined);
      for (const rule of base) {
        assert.ok(rule.at < tallAt, `${selector} 的 ${name} 在大屏那一块之后还有一条规则，大屏的值会被它盖回去`);
      }
    }
  }
});
