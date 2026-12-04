/**
 * 投标页面提示条正文对比度（本地票 136d）：提交页与项目详情页的提示条，整句话多数放在加粗的
 * 短标题里（「投标截止：…」「无法下载：…」「采购文件获取已截止」），文字沿用四个色调的浅色，
 * 浅底上量出来只有 2.0–2.8:1。两个页面的提示条组件根节点带上可读修饰类，样式里让修饰类之下的
 * 短标题也用常规文字色；图标保留色调色。
 *
 * 页面本身带路由和接口，跑不了行为测试——用「读源码、按代码行断言」守着：样式规则按整条断言
 * 并钉住先后顺序，页面断言组件根节点那一行。顺带守着详情页进页面读采购文件元信息时不弹全局提示
 * （下载截止是常见情形，原因显示在卡片里；付款、下载之后的刷新照旧提示；已归档、已流标的项目不读）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { stripComments } from '../../lib/__tests__/helpers/strip-comments';
/** 去掉注释：共用的那一份，紧凑输出（注释占的行一并去掉）——这个文件按代码片段数、不报行号；统一前读到的就是这种输出 */
const codeOf = (src: string) => stripComments(src, { keepLines: false });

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
  // 七处：顶部四条（不可投标、投标截止、恢复本地草稿、绑定证书）+ 标题卡下方一条（已撤回的说明，
  // 本地票 136a 加）+ 预检两条。数字跟着页面走：新增提示条时在这里加一
  assert.equal((submitSrc.match(/<BAlert[\s>]/g) ?? []).length, 7, '提交页七处提示条都经组件渲染');
});

test('详情页：提示条组件的根节点带可读修饰类，页面里的提示条都经它渲染', () => {
  assert.ok(detailSrc.includes(DETAIL_ROOT), '提示条组件的根节点带可读修饰类');
  assert.equal((detailSrc.match(/b-alert--readable/g) ?? []).length, 1, '修饰类只在组件根节点出现一次');
  assert.equal((detailSrc.match(/b-alert b-alert--/g) ?? []).length, 1, '只有组件根节点拼提示条的类名');
  assert.equal((detailSrc.match(/<BAlert[\s>]/g) ?? []).length, 6, '详情页六处提示条都经组件渲染');
});

/** 详情页的代码（注释去掉了）：按代码行数、按代码片段数都在它上面数 */
const detailCode = codeOf(detailSrc);

/** 按代码行计数：注释里出现同一句话不算数（所以数的是去掉注释以后的代码——此前数的是原文，注释里提到同样的调用会误红） */
const codeLines = (re: RegExp) => (detailCode.match(re) ?? []).length;

test('样式：给短标题设颜色的规则只有四条色调规则加这一条（后面再补一条同权重的会悄悄盖回去）', () => {
  const rules = [...codeOf(css)
    // 去掉 @media、@supports 这类条件块的开头，块里的规则按顶层规则算——条件块里补一条同权重的规则同样盖得回去
    .replace(/@[a-z-]+[^{};]*\{/gi, '')
    .matchAll(/([^{}]+)\{([^}]*)\}/g)]
    // 属性名不分大小写；-webkit-text-fill-color 也会改文字的颜色
    .filter((m) => /\.b-alert-title/.test(m[1]) && /(^|[;\s])(-webkit-)?(text-fill-)?color\s*:/i.test(m[2]))
    .map((m) => m[1].trim());
  assert.deepEqual(rules, [
    '.b-alert--info .b-alert-title, .b-alert--info .b-alert-ico',
    '.b-alert--warning .b-alert-title, .b-alert--warning .b-alert-ico',
    '.b-alert--success .b-alert-title, .b-alert--success .b-alert-ico',
    '.b-alert--error .b-alert-title, .b-alert--error .b-alert-ico',
    '.b-alert--readable .b-alert-title',
  ]);
});

test('详情页：进页面读采购文件元信息不弹全局提示，原因显示在卡片里；付款、下载后的刷新照旧提示', () => {
  // 读函数把调用方给的选项透传给请求
  assert.ok(
    detailSrc.includes('      setBidDoc(await bidApi.getProjectBidDocument(projectId, opts));'),
    '读函数透传选项',
  );
  assert.ok(
    detailSrc.includes('  const loadBidDoc = useCallback(async (opts?: { silent?: boolean }) => {'),
    '读函数收一个可选的静默选项',
  );
  // 进页面那一次传静默：读不到采购文件（下载截止等）是常见情形，原因显示在卡片里
  assert.equal(codeLines(/^ *loadBidDoc\(\{ silent: true \}\);$/gm), 1, '进页面那一次传静默选项，只此一处');
  // 付款、下载之后的两次刷新不传：读不到时照旧由接口层弹提示，用户正看着卡片等结果
  assert.equal(codeLines(/^ *await loadBidDoc\(\);$/gm), 2, '付款后、下载后的两次刷新不带静默选项');
  assert.equal((detailCode.match(/loadBidDoc\(/g) ?? []).length, 3, '读函数一共三个调用点，没有漏掉的');
  assert.ok(
    detailSrc.includes('      setBidDocError(userFacingMessage(e, "采购文件暂时无法获取，请稍后重试"));'),
    '读取失败的原因仍交给页面状态',
  );
  assert.ok(detailSrc.includes('{bidDocError ? `采购文件不可获取：${bidDocError}` : "暂无采购文件"}'), '原因显示在采购文件卡片里');
});

test('详情页：进页面那一次的读取只在项目没完结时发——已归档、已流标的项目不读采购文件', () => {
  // 整段钉住：条件、终态说明、否则分支里的读取。读取挪到判断之外，已完结项目又会去读（必回 400，卡片被改成「不可获取」）
  assert.ok(
    detailSrc.includes(
      '      if (p.stage === "ARCHIVED" || p.stage === "ABORTED") {\n' +
        '        setBidDoc(null);\n' +
        '        setBidDocError("项目已完结归档，采购文件获取窗口已结束");\n' +
        '      } else {\n' +
        '        loadBidDoc({ silent: true });\n' +
        '      }\n',
    ),
    '已归档、已流标时写终态说明，否则才读采购文件',
  );
});
