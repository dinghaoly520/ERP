/**
 * 四川CA 办证入口的两个提示（2026-12-18）：渲染出来的链接去哪、怎么开、读出来叫什么。
 * 办理指引默认收起（2026-12-21 用户裁定）：只看得到「还没有U盾？」一行，点一下才出现下面的内容。
 * 同日再裁定：这一行放在面板头的最右侧、用红字。向导里怎么接、检测到已绑定就不出，在 lib/__tests__/ca-apply.test.ts 里守。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import * as hints from '../ca-apply-hints';
import { APPLY_GUIDE, RENEW_HINT, SCCA_APPLY_URL, SCCA_HELPER_DOWNLOAD_URL } from '../../lib/ca-apply';
import { stripComments } from '../../lib/__tests__/helpers/strip-comments';

/** 刚进页面时的样子：带状态的真实组件，静态渲染取到的是它的初始状态 */
const GUIDE_COLLAPSED = renderToStaticMarkup(createElement(hints.CaApplyGuide));
/** 点开以后的样子 */
const GUIDE = renderToStaticMarkup(createElement(hints.CaApplyGuideView, { open: true, onToggle: () => {} }));
const RENEW = renderToStaticMarkup(createElement(hints.CaRenewHint));
const anchors = (html: string) => html.match(/<a [^>]*>[\s\S]*?<\/a>/g) ?? [];
/** 链接读出来的名字：去掉所有标签（文字外面可能包着一层；外链图标对读屏隐藏、里面没有字） */
const linkName = (anchor: string) => anchor.replace(/<[^>]+>/g, '');
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
/** 一个开始标签上写的类名 */
const classesIn = (tag: string) => (tag.match(/class="([^"]*)"/)?.[1] ?? '').split(/\s+/).filter(Boolean);
/** 开始标签上有没有这个属性（写成 `hidden=""` 与光秃秃的 `hidden` 都算） */
const hasAttr = (tag: string, name: string) => new RegExp(`\\s${name}(?==|(?=[\\s/>]))`).test(tag);
/** 开始标签上某个属性的值；没写这个属性返回 undefined。属性名要整个对上——`data-testid` 不算 `id`（变异核对抓过：拿子串找 `id="…"`，被同一标签上的 `data-testid="…"` 顶了过去） */
const attrValue = (tag: string, name: string) => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)?.[1];
/** 组件源码：先去注释，注释占的行一并去掉 */
const componentCode = () => stripComments(readFileSync(new URL('../ca-apply-hints.tsx', import.meta.url), 'utf8'), { keepLines: false });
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
  // 办理指引里对读屏隐藏的图标三个：两个链接上的外链图标，加开关上的箭头
  assert.equal(count(GUIDE, 'aria-hidden="true"'), 3);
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
  return {
    link,
    anchorClass: classesIn(link.match(/^<a [^>]*>/)?.[0] ?? ''),
    textClass: classesIn(link.match(/<span class="([^"]*)">/)?.[0] ?? ''),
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

// ↓ 办理指引默认收起（2026-12-21 用户裁定）：「还没有U盾？」是开关，下面的内容点开才出现。
// 同日再裁定：开关放在面板头的最右侧、用红字。收起时内容留在页面里、只是不显示——开关与内容始终互相指得着
// （读屏），链接也就不进 Tab 的顺序。

/** 开关那个按钮，从开始标签到收尾 */
function guideToggle(html: string): string {
  const start = html.indexOf('<button ');
  assert.ok(start >= 0, '办理指引里没有开关');
  return html.slice(start, html.indexOf('</button>', start) + '</button>'.length);
}

/** 内容那一段的开始标签：按它的 id 整个属性找（变异核对抓过：拿子串找，会被 `data-testid` 顶过去） */
function guideBodyTag(html: string): string {
  const tag = html.match(/<div[^>]*>/g)?.find((candidate) => attrValue(candidate, 'id') === 'ca-apply-guide-body');
  assert.ok(tag, '办理指引里没有内容那一段');
  return tag;
}

/** 开关上的箭头图标，从开始标签到收尾 */
function guideChevron(html: string): string {
  const toggle = guideToggle(html);
  const at = toggle.indexOf('<svg');
  assert.ok(at >= 0, '开关上没有箭头');
  return toggle.slice(at, toggle.indexOf('>', at) + 1);
}

test('办理指引默认收起：只看得到「还没有U盾？」一行，没有框', () => {
  const toggle = guideToggle(GUIDE_COLLAPSED);
  const body = guideBodyTag(GUIDE_COLLAPSED);
  const bodyStart = GUIDE_COLLAPSED.indexOf(body);
  assert.equal(count(GUIDE_COLLAPSED, '<button '), 1, '办理指引里只有开关这一个按钮');
  assert.deepEqual(
    ['type', 'aria-expanded', 'aria-controls'].map((name) => attrValue(toggle, name)),
    ['button', 'false', 'ca-apply-guide-body'],
  );
  assert.equal(linkName(toggle), APPLY_GUIDE.title);
  assert.ok(!toggle.includes('<a '), '开关里不放链接');
  assert.equal(linkName(GUIDE_COLLAPSED.slice(0, bodyStart)), APPLY_GUIDE.title, '内容前面只有开关这一行字');
  assert.ok(!GUIDE_COLLAPSED.slice(0, bodyStart).includes('ca-carved-box'), '收起时没有内凹框');
  assert.ok(hasAttr(body, 'hidden'), `收起时内容不显示：${body}`);
});

test('位置：靠到面板头的最右侧，放不下时自己换到下一行、还是靠右；点开的内容另起一行', () => {
  // 开关与内容直接排在面板头的弹性容器里（面板头要会换行——在 lib/__tests__/ca-apply.test.ts 里守）：
  // 外面不另包一层，开关上的 ml-auto 才吃得到面板头里的空隙
  const toggle = classesIn(guideToggle(GUIDE_COLLAPSED));
  const body = guideBodyTag(GUIDE_COLLAPSED);
  assert.ok(GUIDE_COLLAPSED.startsWith('<button '), `最外层就是开关：${GUIDE_COLLAPSED.slice(0, 60)}`);
  const afterToggle = GUIDE_COLLAPSED.slice(GUIDE_COLLAPSED.indexOf('</button>') + '</button>'.length);
  assert.ok(afterToggle.startsWith(body), '开关后面直接跟着内容，外面不另包一层');
  assert.ok(toggle.includes('ml-auto'), `开关要吃掉左边的空隙，才靠得到最右侧：${toggle.join(' ')}`);
  assert.ok(toggle.includes('shrink-0'), `开关不被挤窄、字不折行：${toggle.join(' ')}`);
  assert.ok(!toggle.includes('w-full'), '开关不占满一行——放不下时它自己换到下一行');
  const bodyClass = classesIn(body);
  assert.ok(bodyClass.includes('basis-full'), `内容要占满一行，才排在面板头的下面：${bodyClass.join(' ')}`);
  assert.ok(bodyClass.includes('ca-carved-box'), `点开的内容在内凹框里：${bodyClass.join(' ')}`);
});

test('「还没有U盾？」用红字：门户的红', () => {
  const cls = classesIn(guideToggle(GUIDE_COLLAPSED));
  assert.ok(cls.includes('text-[var(--danger)]'), `开关要用 var(--danger)：${cls.join(' ')}`);
  assert.ok(!cls.some((name) => name.startsWith('hover:text-')), '悬停只加下划线，红不变');
});

test('点开以后：开关读作已展开，内容跟着显出来、排在开关下面', () => {
  assert.equal(attrValue(guideToggle(GUIDE), 'aria-expanded'), 'true');
  const body = guideBodyTag(GUIDE);
  assert.ok(!hasAttr(body, 'hidden'), `展开后内容要显示：${body}`);
  assert.ok(GUIDE.indexOf('</button>') < GUIDE.indexOf(body), '内容排在开关后面');
});

test('开关与内容互相指得着：读屏说得出这一行管的是哪一段', () => {
  for (const [state, html] of [['收起', GUIDE_COLLAPSED], ['展开', GUIDE]] as const) {
    const toggle = guideToggle(html);
    const body = guideBodyTag(html);
    assert.deepEqual(['id', 'aria-expanded', 'aria-controls'].map((name) => attrValue(toggle, name)), ['ca-apply-guide-toggle', state === '收起' ? 'false' : 'true', 'ca-apply-guide-body'], `${state}：开关`);
    assert.deepEqual(['id', 'role', 'aria-labelledby'].map((name) => attrValue(body, name)), ['ca-apply-guide-body', 'region', 'ca-apply-guide-toggle'], `${state}：内容`);
  }
});

test('箭头：收起时朝右，展开后转成朝下；系统要求减少动效时不转动画', () => {
  const closed = classesIn(guideChevron(GUIDE_COLLAPSED));
  const open = classesIn(guideChevron(GUIDE));
  assert.ok(closed.includes('lucide-chevron-right') && open.includes('lucide-chevron-right'), '两处是同一个图标');
  assert.ok(!closed.includes('rotate-90'), `收起时箭头朝右：${closed.join(' ')}`);
  assert.ok(open.includes('rotate-90'), `展开后箭头转成朝下：${open.join(' ')}`);
  for (const cls of [closed, open]) assert.ok(cls.includes('motion-reduce:transition-none'), `减少动效时没有过渡：${cls.join(' ')}`);
});

test('开关：点得到的地方够高，悬停加下划线，按下红更深，键盘焦点有环（画在字的外面）', () => {
  const cls = classesIn(guideToggle(GUIDE_COLLAPSED));
  for (const name of ['cursor-pointer', 'hover:underline', 'hover:underline-offset-4', 'py-1']) assert.ok(cls.includes(name), `开关缺 ${name}：${cls.join(' ')}`);
  assert.ok(cls.includes('active:text-[color:color-mix(in_oklch,var(--danger)_80%,black)]'), `按下时红要更深：${cls.join(' ')}`);
  const ring = cls.filter((name) => name.startsWith('focus-visible:outline'));
  assert.ok(ring.length >= 3, `键盘焦点的环要写全宽度、偏移、颜色：${ring.join(' ')}`);
  // 偏移按值判正负：focus-visible、outline-offset 自己就带负号，别拿「有没有负号」判
  assert.match(ring.find((name) => name.startsWith('focus-visible:outline-offset-')) ?? '', /^focus-visible:outline-offset-\d/, '环画在字的外面，偏移取正值');
  // 环是半透明的红（变异的核对抓过：换成不透明的红会盖住字，用例要认得出颜色那一类）
  assert.ok(cls.includes('focus-visible:outline-[color:color-mix(in_oklch,var(--danger)_55%,transparent)]'), `焦点环要是半透明的红：${cls.join(' ')}`);
  assert.equal(classesIn(guideToggle(GUIDE)).join(' '), cls.join(' '), '收起、展开两个状态开关的写法相同');
});

/** 在画出来的元素树里找第一个符合条件的元素（直接调用只管画的那一部分，拿到的就是这棵树） */
function findElement(node: ReactNode, isWant: (type: unknown) => boolean): ReactElement<{ onClick?: () => void }> | null {
  if (!isValidElement<{ children?: ReactNode }>(node)) return null;
  if (isWant(node.type)) return node as ReactElement<{ onClick?: () => void }>;
  const children = node.props.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const hit = findElement(child, isWant);
    if (hit) return hit;
  }
  return null;
}

test('点开关就是叫一声切换：收起时点一下、展开时点一下，都把当前状态带出去', () => {
  assert.equal(typeof hints.CaApplyGuideView, 'function', '组件文件里要有只管画的那一部分（CaApplyGuideView）');
  const clicked: boolean[] = [];
  const toggleIn = (open: boolean) => {
    const button = findElement(hints.CaApplyGuideView({ open, onToggle: () => clicked.push(open) }), (type) => type === 'button');
    assert.ok(button, '没有开关按钮');
    return button;
  };
  toggleIn(false).props.onClick?.();
  toggleIn(true).props.onClick?.();
  assert.deepEqual(clicked, [false, true]);
});

test('带状态的外壳：点一下取反，画的是当前状态，收起还是展开不存到浏览器（读源码——它跑不了行为测试）', () => {
  const code = componentCode();
  assert.ok(code.includes('onToggle={() => setOpen((v) => !v)}'), '点一下取反');
  assert.ok(code.includes('<CaApplyGuideView open={open}'), '画的是当前状态');
  assert.doesNotMatch(code, /localStorage|sessionStorage|document\.cookie/, '收起还是展开不存到浏览器');
});

test('夹具自检：认属性的写法——带引号的、光秃秃的都算，名字后面挂着别的字的不算', () => {
  assert.ok(hasAttr('<div hidden="" class="x">', 'hidden'));
  assert.ok(hasAttr('<div hidden>', 'hidden'));
  assert.ok(hasAttr('<div hidden/>', 'hidden'));
  assert.ok(!hasAttr('<div aria-hidden="true">', 'hidden'));
  assert.ok(!hasAttr('<div data-testid="ca-apply-guide-body">', 'hidden'));
  assert.equal(attrValue('<div id="x" data-testid="y">', 'id'), 'x');
  assert.equal(attrValue('<div data-testid="ca-apply-guide-body">', 'id'), undefined);
  assert.equal(attrValue('<div data-testid="y">', 'testid'), undefined);
});

test('组件源码守卫：网址只从模块取、不用脚本开窗口、没有内联样式', () => {
  const code = componentCode();
  assert.equal(count(code, 'https://'), 0);
  // 查的是常量的名字：组件只引用模块导出的两个网址，自己不写网址
  for (const name of ['SCCA_APPLY_URL', 'SCCA_HELPER_DOWNLOAD_URL']) assert.ok(code.includes(name), name);
  assert.doesNotMatch(code, /window\.open\(|style=\{\{|bg-white|border-gray/);
});
