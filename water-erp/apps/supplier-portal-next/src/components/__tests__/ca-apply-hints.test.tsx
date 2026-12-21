/**
 * 四川CA 办证入口的两个提示（2026-12-18）：渲染出来的链接去哪、怎么开、读出来叫什么。
 * 向导里怎么接，在 lib/__tests__/ca-apply.test.ts 里读源码守。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { CaApplyGuide, CaRenewHint } from '../ca-apply-hints';
import { APPLY_GUIDE, RENEW_HINT, SCCA_APPLY_URL, SCCA_HELPER_DOWNLOAD_URL } from '../../lib/ca-apply';
import { stripComments } from '../../lib/__tests__/helpers/strip-comments';

const GUIDE = renderToStaticMarkup(createElement(CaApplyGuide));
const RENEW = renderToStaticMarkup(createElement(CaRenewHint));
const anchors = (html: string) => html.match(/<a [^>]*>[\s\S]*?<\/a>/g) ?? [];
/** 链接读出来的名字：去掉所有标签（文字外面可能包着一层；外链图标对读屏隐藏、里面没有字） */
const linkName = (anchor: string) => anchor.replace(/<[^>]+>/g, '');
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
const NEW_WINDOW = ['target="_blank"', 'rel="noopener noreferrer"'];

test('办理指引：两个链接——办证去专属网厅首页，证书助手去网厅下载中心', () => {
  const links = anchors(GUIDE);
  assert.equal(links.length, 2);
  assert.ok(links[0].includes(`href="${SCCA_APPLY_URL}"`));
  assert.equal(linkName(links[0]), APPLY_GUIDE.applyLabel);
  assert.ok(links[1].includes(`href="${SCCA_HELPER_DOWNLOAD_URL}"`));
  assert.equal(linkName(links[1]), APPLY_GUIDE.helperLabel);
});

test('两个提示：链接都在浏览器新窗口打开，不带着门户页面的引用', () => {
  for (const html of [GUIDE, RENEW]) {
    const links = anchors(html);
    assert.ok(links.length > 0);
    for (const link of links) for (const attr of NEW_WINDOW) assert.ok(link.includes(attr), `${attr}：${link.slice(0, 80)}`);
  }
});

test('外链图标对读屏隐藏：链接的名字就是那行字', () => {
  assert.equal(count(GUIDE, 'aria-hidden="true"'), 2);
  const links = anchors(RENEW);
  assert.equal(links.length, 1);
  assert.ok(links[0].includes('aria-hidden="true"'));
  assert.equal(linkName(links[0]), RENEW_HINT.linkLabel);
});

/** 换发提示里那一个链接，连同两处类名：链接自己的、文字那一层的 */
function renewLink() {
  const links = anchors(RENEW);
  assert.equal(links.length, 1);
  const link = links[0];
  const classOf = (tag: string) => (tag.match(/class="([^"]*)"/)?.[1] ?? '').split(/\s+/).filter(Boolean);
  return {
    link,
    anchorClass: classOf(link.match(/^<a [^>]*>/)?.[0] ?? ''),
    textClass: classOf(link.match(/<span class="([^"]*)">/)?.[0] ?? ''),
  };
}

// 下面三条守的是 2026-12-21 走查抓到的一处缺陷：换发链接看着不像链接——图标掉到文字的下一行、颜色与下划线都没出来。
// 这个门户的样式环境：基础层把图标设成块级，链接若是普通行内盒，图标就掉到下一行；
// 不分层的 a { color: inherit; text-decoration: none } 压得分层里的颜色、下划线工具类不生效。改坏任何一样，缺陷就回来。

test('换发提示的链接：文字与外链图标排在同一行，中间留一点间距', () => {
  const { link, anchorClass } = renewLink();
  assert.ok(anchorClass.includes('inline-flex') && anchorClass.includes('items-center'), `链接要是行内弹性盒：${anchorClass.join(' ')}`);
  assert.ok(anchorClass.includes('gap-1'), `文字与图标之间要留间距：${anchorClass.join(' ')}`);
  assert.ok(link.indexOf(RENEW_HINT.linkLabel) < link.indexOf('<svg'), '图标排在文字后面');
});

test('换发提示的链接：颜色要压过门户对链接的默认样式，悬停变色同理', () => {
  const { anchorClass } = renewLink();
  assert.ok(anchorClass.includes('!text-[var(--brand)]'), `颜色要带 !：${anchorClass.join(' ')}`);
  assert.ok(anchorClass.includes('hover:!text-[var(--brand-deep)]'), `悬停颜色要带 !：${anchorClass.join(' ')}`);
});

test('换发提示的链接：文字带下划线，压过门户对链接的默认样式', () => {
  const { textClass } = renewLink();
  assert.ok(textClass.length > 0, '文字单独包一层，下划线只画在文字上');
  assert.ok(textClass.includes('!underline') && textClass.includes('underline-offset-2'), `下划线要带 !：${textClass.join(' ')}`);
});

test('办理指引：先说为什么，再说怎么办（两个链接），最后一句说拿到U盾以后做什么；窄屏时链接换行', () => {
  const at = (text: string) => { const i = GUIDE.indexOf(text); assert.ok(i >= 0, text); return i; };
  const firstLink = GUIDE.indexOf('<a ');
  assert.ok(at(APPLY_GUIDE.title) < at(APPLY_GUIDE.lead));
  assert.ok(at(APPLY_GUIDE.lead) < firstLink && firstLink < at(APPLY_GUIDE.next));
  assert.ok(GUIDE.includes('flex-wrap'), '链接那一行要能换行');
});

test('换发提示：一句话加一个链接，链到办证首页', () => {
  assert.ok(RENEW.includes(RENEW_HINT.text));
  const links = anchors(RENEW);
  assert.equal(links.length, 1);
  assert.ok(links[0].includes(`href="${SCCA_APPLY_URL}"`));
});

test('组件源码守卫：网址只从模块取、不用脚本开窗口、没有内联样式', () => {
  const code = stripComments(readFileSync(new URL('../ca-apply-hints.tsx', import.meta.url), 'utf8'), { keepLines: false });
  assert.equal(count(code, 'https://'), 0);
  // 查的是常量的名字：组件只引用模块导出的两个网址，自己不写网址
  for (const name of ['SCCA_APPLY_URL', 'SCCA_HELPER_DOWNLOAD_URL']) assert.ok(code.includes(name), name);
  assert.doesNotMatch(code, /window\.open\(|style=\{\{|bg-white|border-gray/);
});
