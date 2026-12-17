/**
 * 下拉弹层落位——纯函数，按行为测。
 *
 * 2026-12-17 之前弹层只做竖向翻转、横向无钳制：宽度恒 max(触发器, 280)、左缘钉在
 * 触发器左缘——工具行右对齐的场景（项目管理 排序/筛选）触发器贴屏幕右缘，280px 的
 * 弹层整段伸出屏幕外（用户实录「下拉框超出屏幕」）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { panelRectFor } from './search-select-rect';

const VW = { width: 1366, height: 900 };

test('宽裕时行为不变：宽度取 max(触发器, 最小宽)、左缘对齐触发器、向下弹', () => {
  const r = panelRectFor({ top: 200, bottom: 240, left: 400, width: 110 }, 150, VW);
  assert.deepEqual(r, { top: 248, left: 400, width: 150 });
});

test('弹层比触发器窄时不缩水：宽度下限是触发器自身', () => {
  const r = panelRectFor({ top: 200, bottom: 240, left: 400, width: 300 }, 150, VW);
  assert.equal(r.width, 300);
});

test('触发器贴屏幕右缘：左缘左移收进视口，右缘恰好不越界', () => {
  // 1366 - 8(右缘留白) - 280(面板宽) = 1078 < 触发器左缘 1300
  const r = panelRectFor({ top: 200, bottom: 240, left: 1300, width: 110 }, 280, VW);
  assert.equal(r.left, 1366 - 8 - 280);
  assert.ok(r.left + r.width <= 1366, '左缘 + 宽度不得超出屏幕右缘');
});

test('触发器本身已越出屏幕：左缘钳到视口左留白，不出现负坐标', () => {
  const r = panelRectFor({ top: 200, bottom: 240, left: -40, width: 110 }, 150, VW);
  assert.equal(r.left, 8);
});

test('极窄视口：宽度按视口封顶（两侧各留 8px），不再恒 280', () => {
  const r = panelRectFor({ top: 200, bottom: 240, left: 0, width: 110 }, 280, { width: 240, height: 900 });
  assert.equal(r.width, 240 - 16);
  assert.ok(r.left + r.width <= 240);
});

test('竖向翻转原语义保持：下方放不下且上方够 → 向上弹', () => {
  // bottom 850 + 260 + 8 > 900（下方放不下）；top 810 > 260 + 16（上方够）
  const down = panelRectFor({ top: 100, bottom: 140, left: 100, width: 110 }, 150, { width: 1366, height: 400 });
  assert.equal(down.top, 148);
  const up = panelRectFor({ top: 360, bottom: 400, left: 100, width: 110 }, 150, { width: 1366, height: 400 });
  assert.equal(up.top, 360 - 260 - 8);
});
