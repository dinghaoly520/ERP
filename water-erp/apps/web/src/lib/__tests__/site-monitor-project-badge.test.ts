/**
 * 签发监督链接的项目选择器「视频监控」红标（spec §11.3，2026-12-29 开标地点监控联动）。
 *
 * - 接口契约：`GET /site-monitor/projects` 的行带 `monitorable`（服务端按开标地点判定，前端不自己比地址）；
 * - 页面把 `monitorable` 映射成 SearchSelect 选项的 `badge`，未命中不带；
 * - SearchSelect：`badge` 在触发框与两种面板行都渲染成红色小标（wb-status-pill、danger 色——与开标地点
 *   输入框旁的「视频监控」徽标同一视觉），且不参与过滤（过滤只认 label/value）。
 * 触发框走静态渲染断言（面板只在打开后才渲染，按源码钉两种选项行）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SearchSelect, type SearchSelectOption } from '../../components/workbench/search-select';
import { stripComments } from './helpers/strip-comments';

const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), 'utf8'));
const page = read('../../app/(main)/site-monitor/page.tsx');
const api = read('../api/site-monitor.ts');
const select = read('../../components/workbench/search-select.tsx');

/** 面板里每种选项按钮那一段源码：从 role="option" 到这个按钮的结束标签 */
const optionButtons = (code: string) => code.split('role="option"').slice(1).map((rest) => rest.slice(0, rest.indexOf('</button>')));

const render = (options: SearchSelectOption[], value: string) =>
  renderToStaticMarkup(createElement(SearchSelect, { options, value, onPick() {} }));
const pills = (html: string) => (html.match(/class="wb-status-pill shrink-0"/g) || []).length;

const OPTIONS: SearchSelectOption[] = [
  { value: 'p1', label: 'SWHI-TP-2026122901 · 某某谈判采购001', sub: '开评标', badge: '视频监控' },
  { value: 'p2', label: 'SWHI-TP-2026122902 · 某某谈判采购002', sub: '采购文件' },
];

test('接口封装：项目行类型带 monitorable 布尔', () => {
  assert.match(api, /export interface MonitorProjectOption \{[^}]*\bmonitorable: boolean\b[^}]*\}/);
});

test('页面：monitorable 为真才给选项挂「视频监控」小标，否则不带', () => {
  assert.match(page, /const MONITORED_BADGE_TEXT = '视频监控';/);
  assert.match(page, /badge: p\.monitorable \? MONITORED_BADGE_TEXT : undefined/);
});

test('SearchSelect：选项类型带可选 badge；触发框按当前项的 badge 渲染红色小标', () => {
  const optionType = /export interface SearchSelectOption \{([^}]*)\}/.exec(select)?.[1];
  assert.match(optionType ?? '', /badge\?: string;/);
  const html = render(OPTIONS, 'p1');
  assert.equal(pills(html), 1, '选中可监控项目：触发框出一枚小标');
  // danger 色调走 --tone 自定义属性（与 MonitoredAddressBadge 同一写法），圆点随行
  assert.match(html, /class="wb-status-pill shrink-0" style="--tone:var\(--danger\)"><span class="wb-status-pill-dot" aria-hidden="true"><\/span>视频监控<\/span>/);
  // 小标排在主标之后、chevron 之前
  assert.match(html, /某谈判采购001<\/span><span class="wb-status-pill shrink-0"/);
  assert.equal(pills(render(OPTIONS, 'p2')), 0, '选中不可监控项目：不出小标');
  assert.equal(pills(render(OPTIONS, '')), 0, '未选（占位）：不出小标');
});

test('SearchSelect：两种面板选项行都按 o.badge 渲染小标；小标不参与过滤', () => {
  const buttons = optionButtons(select);
  assert.equal(buttons.length, 2, '当前项与其它项各一种按钮');
  for (const [i, button] of buttons.entries()) {
    assert.match(button, /o\.badge/, `第 ${i + 1} 种按钮要按 o.badge 渲染小标`);
  }
  assert.match(select, /o\.label\.toLowerCase\(\)\.includes\(text\) \|\| o\.value\.toLowerCase\(\)\.includes\(text\)/);
});
