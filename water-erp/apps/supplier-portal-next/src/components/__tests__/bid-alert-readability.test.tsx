/**
 * 投标页面提示条正文对比度（本地票 136d）：提交页与项目详情页的提示条，整句话多数放在加粗的
 * 短标题里（「投标截止：…」「无法下载：…」「采购文件获取已截止」），文字沿用四个色调的浅色，
 * 浅底上量出来只有 2.0–2.8:1。两个页面的提示条组件根节点带上可读修饰类，样式里让修饰类之下的
 * 短标题也用常规文字色；图标保留色调色。
 *
 * 页面本身带路由和接口，跑不了行为测试——用「读源码、按代码行断言」守着：样式规则按整条断言
 * 并钉住先后顺序，页面断言组件根节点那一行。顺带守着详情页进页面读采购文件元信息时不弹全局提示
 * （下载截止是常见情形，原因显示在卡片里）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../../styles/pages/bids.css', import.meta.url), 'utf8');
const submitSrc = readFileSync(new URL('../../app/(main)/bids/[id]/submit/page.tsx', import.meta.url), 'utf8');
const detailSrc = readFileSync(new URL('../../app/(main)/bids/[id]/page.tsx', import.meta.url), 'utf8');

/** 两个页面提示条组件的根节点（整行：根节点后面还跟着图标和正文子节点，所以只钉开标签这一行） */
const SUBMIT_ROOT = '    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>\n';
const DETAIL_ROOT = '    <div className={`b-alert b-alert--${type} b-alert--readable`} style={style}>\n';
const TITLE_RULE = '\n.b-alert--readable .b-alert-title { color: var(--foreground); }';

test('样式：可读修饰类之下的短标题也用常规文字色', () => {
  assert.ok(css.includes(TITLE_RULE), '短标题规则要单独一条，不改 #136 摘要提示条已有的那条');
});

test('样式：短标题规则排在四个色调的短标题规则之后（权重相同，写在后面才生效）', () => {
  const tones: Array<[string, string]> = [
    ['info', '#909399'], ['warning', '#e6a23c'], ['success', '#67c23a'], ['error', '#f56c6c'],
  ];
  for (const [type, hex] of tones) {
    const toneRule = `.b-alert--${type} .b-alert-title, .b-alert--${type} .b-alert-ico { color: ${hex}; }`;
    assert.ok(css.includes(toneRule), `${type} 的色调规则还在`);
    assert.ok(css.indexOf(TITLE_RULE) > css.indexOf(toneRule), `短标题规则要排在 ${type} 的色调规则之后`);
  }
});

test('样式：四个色调的图标仍是色调色（只改文字，不改图标）', () => {
  const icons: Array<[string, string]> = [
    ['info', '#909399'], ['warning', '#e6a23c'], ['success', '#67c23a'], ['error', '#f56c6c'],
  ];
  for (const [type, hex] of icons) {
    assert.ok(
      css.includes(`.b-alert--${type} .b-alert-title, .b-alert--${type} .b-alert-ico { color: ${hex}; }`),
      `${type} 图标的色调色不变`,
    );
  }
  // 修饰类不碰图标：没有「修饰类之下图标换色」这样的规则
  assert.equal((css.match(/\.b-alert--readable \.b-alert-ico/g) ?? []).length, 0);
});

test('提交页：提示条组件的根节点带可读修饰类，页面里的提示条都经它渲染', () => {
  assert.ok(submitSrc.includes(SUBMIT_ROOT), '提示条组件的根节点带可读修饰类');
  // 修饰类只出现在组件根节点这一行：页面里没有绕开组件、手写类名的提示条
  assert.equal((submitSrc.match(/b-alert--readable/g) ?? []).length, 1, '修饰类只在组件根节点出现一次');
  assert.equal((submitSrc.match(/b-alert b-alert--/g) ?? []).length, 1, '只有组件根节点拼提示条的类名');
  assert.equal((submitSrc.match(/<BAlert[\s>]/g) ?? []).length, 6, '提交页六处提示条都经组件渲染');
});

test('详情页：提示条组件的根节点带可读修饰类，页面里的提示条都经它渲染', () => {
  assert.ok(detailSrc.includes(DETAIL_ROOT), '提示条组件的根节点带可读修饰类');
  assert.equal((detailSrc.match(/b-alert--readable/g) ?? []).length, 1, '修饰类只在组件根节点出现一次');
  assert.equal((detailSrc.match(/b-alert b-alert--/g) ?? []).length, 1, '只有组件根节点拼提示条的类名');
  assert.equal((detailSrc.match(/<BAlert[\s>]/g) ?? []).length, 6, '详情页六处提示条都经组件渲染');
});

test('详情页：进页面读采购文件元信息不弹全局提示，原因显示在卡片里', () => {
  const readLine = '      setBidDoc(await bidApi.getProjectBidDocument(projectId, { silent: true }));';
  assert.equal(detailSrc.split(readLine).length - 1, 1, '读元信息这一处传静默选项（按代码行，只此一处）');
  assert.ok(
    detailSrc.includes('      setBidDocError(userFacingMessage(e, "采购文件暂时无法获取，请稍后重试"));'),
    '读取失败的原因仍交给页面状态',
  );
  assert.ok(detailSrc.includes('{bidDocError ? `采购文件不可获取：${bidDocError}` : "暂无采购文件"}'), '原因显示在采购文件卡片里');
});
