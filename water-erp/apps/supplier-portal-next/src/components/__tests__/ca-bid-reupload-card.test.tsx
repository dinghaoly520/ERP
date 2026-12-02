/**
 * ca-bid-reupload-card 渲染测试（阶段2.5 T3）
 * loading→null（锚点未就绪不渲染）+ cgzxui 反模式守卫
 * 2026-12-02（136k 第三批）：证书过期时不再整张不出——按钮置灰、原因写在页面上、给「前往重新绑定」
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { CaBidReuploadCard, CaBidReuploadBlockedView } from '../ca-bid-reupload-card';
import { REUPLOAD_CERT_EXPIRED_COPY } from '../../lib/submit-readiness';

/** 去掉注释：块注释与整行的 // 注释——注释里留着一句旧代码不算数 */
const stripComments = (src: string) => src
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '');
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
const code = stripComments(readFileSync(new URL('../ca-bid-reupload-card.tsx', import.meta.url), 'utf8'));

test('初始 loading 态渲染 null（服务端锚点闸内建——非 OPENING/非 v3 不出卡）', () => {
  const html = renderToStaticMarkup(createElement(CaBidReuploadCard, { projectId: 'p1' }));
  assert.equal(html, '');
});

test('组件源码守卫：reuseNonce/nextRevisionContext/unwrapSealedFields 三契约接线', () => {
  assert.ok(code.includes('unwrapSealedFields'), '盾复原 fields+nonce');
  assert.ok(code.includes('nextRevisionContext'), '信封 revision=base+1 契约');
  assert.ok(code.includes('nonce,'), 'reuseNonce 传参（改价闸通过的前提）');
  assert.ok(!/bg-white|border-gray|shadow-lg/.test(code), 'cgzxui 反模式守卫');
  assert.doesNotMatch(code, /style=\{\{/i, '不写内联样式');
});

/**
 * 取某个文字的按钮，返回它的属性串（没有这个按钮就红）。
 * 从第一个 <button 起找、中途不许跨过下一个 <button——否则「前往重新绑定」会配到前一个按钮的属性，
 * 置灰与否就查错了对象。
 */
const buttonAttrs = (html: string, label: string) => {
  // 按钮文字按字面找（含正则特殊字符也不怕）
  const literal = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = html.match(new RegExp(`<button([^>]*)>(?:(?!<button)[\\s\\S])*?${literal}</button>`));
  assert.ok(m, `页面上有「${label}」按钮`);
  return m[1];
};

test('证书过期：「开标期补传」置灰；原因直接写在页面上，不藏在悬浮提示里；给出「前往重新绑定」；不出弹窗', () => {
  const html = renderToStaticMarkup(createElement(CaBidReuploadBlockedView, { block: REUPLOAD_CERT_EXPIRED_COPY, onGoUkey: () => {} }));
  const reupload = buttonAttrs(html, '开标期补传');
  assert.match(reupload, /\bdisabled/, '「开标期补传」置灰');
  const go = buttonAttrs(html, '前往重新绑定');
  assert.doesNotMatch(go, /\bdisabled/, '「前往重新绑定」可以点');
  // 悬浮提示里的字触屏上看不到：把 title 属性都去掉以后，原因还得在
  const visible = html.replace(/\stitle="[^"]*"/g, '');
  assert.ok(visible.includes(REUPLOAD_CERT_EXPIRED_COPY.title), '标题是页面上的文字');
  assert.ok(visible.includes(REUPLOAD_CERT_EXPIRED_COPY.body!), '正文是页面上的文字');
  assert.ok(!html.includes('role="dialog"'), '不出弹窗');
  assert.ok(!html.includes('type="file"') && !html.includes('type="password"'), '没有选文件、输 PIN 的地方');
  // 说明条不藏着：不用原生 hidden，也不对读屏软件隐藏
  const strip = html.match(/<div class="hall-act-alert"[^>]*>/);
  assert.ok(strip, '有原因说明这一块');
  assert.doesNotMatch(strip[0], /\shidden\b|aria-hidden="true"/, '原因说明不隐藏');
  // 置灰的按钮指得到那段原因（读屏软件念到按钮时能接着念原因）——指的必须是这一块的 id，只查「有这个属性」不够
  const describedBy = reupload.match(/aria-describedby="([^"]+)"/);
  assert.ok(describedBy, '按钮指向那段原因');
  assert.ok(strip[0].includes(` id="${describedBy[1]}"`), '按钮指向的就是说明条这一块');
  assert.doesNotMatch(code, /bg-white|border-gray|shadow-lg/, 'cgzxui 反模式守卫');
});

test('补传卡：证书过没过期走提交页同一个判定，时间取服务器时钟；过期时只出「置灰＋原因」，不进入可补传的状态', () => {
  // 写法锁定的两条：组件的效果函数在用例里跑不起来（没有 jsdom），只能读源码——换行、改名会让它们红，行为并没有变。
  // 改了写法就同步改这里；要让它们不再锁写法，得先让这段判定能脱离组件执行。
  assert.ok(code.includes("judgeSubmitReadiness({ caps, status, adminCert, nowMs: serverNowMs() })"), '与提交页同一次判定，同样把服务器时间传进去（写法锁定）');
  assert.equal(count(code, 'judgeSubmitReadiness('), 1, '只有这一处判定');
  // 「证书已过期」那一支：进置灰态就返回，不往下走
  const branch = code.match(/if \(readiness\.kind === 'cert-expired'\) \{([\s\S]*?)\n\s*\}/);
  assert.ok(branch, '有单独的一支');
  assert.match(branch[1], /setStage\('blocked'\)/, '进入置灰态');
  assert.match(branch[1], /return;/, '到此为止');
  assert.doesNotMatch(branch[1], /setStage\('ready'\)/, '不进入可补传的状态');
  assert.ok(code.includes("if (readiness.kind !== 'ready') return;"), '其余情形照旧不出这个入口');
  assert.equal(count(code, 'reuploadBlockFor('), 1, '原因取自文案模块，只在这一处');
  assert.equal(count(code, 'Date.now('), 0, '不读本机时间');
  assert.equal(count(code, 'notAfter'), 0, '不自己读失效时间');
  // 服务器时钟的同步要在加载段里、先于判定落定——只查「调用过」不够：挪到判定之后照样调用过，判过期就退回了本机时间
  const judgeAt = code.indexOf('judgeSubmitReadiness(');
  const loadAt = code.lastIndexOf('Promise.all([', judgeAt);
  assert.ok(loadAt >= 0 && loadAt < judgeAt, '判定在加载段之后');
  assert.match(code.slice(loadAt, judgeAt), /syncServerClock\(\),\s*\]\);/, '同步在加载段里，判定前已经落定');
  assert.equal(count(code, 'syncServerClock('), 1, '只同步这一次');
  // 身份、平台加密证书这两样读不到，不让整段作废：证书过没过期排在它们前面（与提交页同一个顺序），
  // 过期了仍要出「置灰＋原因」——这是供应商自己能解决的事，先让他看到
  assert.equal(count(code, 'supplierApi.getStatus().catch('), 1, '身份读取失败不作废整段');
  assert.equal(count(code, 'supplierApi.getAdminCert().catch('), 1, '平台加密证书读取失败不作废整段');
  assert.ok(
    code.includes("if (stage === 'blocked') return block ? <CaBidReuploadBlocked block={block} /> : null;"),
    '置灰态渲染的是「置灰＋原因」那一块，不是什么都不出（写法锁定）',
  );
  assert.equal(count(code, '/profile/ukey'), 1, '去证书页的跳转只有一处');
  assert.ok(!code.includes('绑定的证书已过期'), '原因那句话不写死在组件里');
});

test('开标大厅：操作行允许换行，原因说明占满一行、排在按钮行之后；补传入口的挂载点没动', () => {
  const css = readFileSync(new URL('../../styles/pages/opening.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const actions = css.match(/\n\.actions \{([^}]*)\}/);
  assert.ok(actions, '有 .actions 规则');
  assert.match(actions[1], /flex-wrap:\s*wrap/, '操作行可换行');
  const alert = css.match(/\n\.hall-act-alert \{([^}]*)\}/);
  assert.ok(alert, '有原因说明的规则');
  assert.match(alert[1], /flex:\s*0 0 100%/, '占满一行');
  // 排到按钮行之后：order 要是正数——写成 0 等于没排，说明条会插到「提出异议」「确认唱标」前面
  assert.match(alert[1], /order:\s*[1-9]\d*/, '排到按钮行之后');
  // 颜色用设计令牌，不写死色值；不加外侧框线（圆角 border-radius 不算框线）
  assert.match(alert[1], /background:\s*var\(--danger-soft\)/, '底色取警示淡色');
  assert.doesNotMatch(alert[1], /#[0-9a-f]{3,8}\b|rgba?\(/, '不写死色值');
  assert.doesNotMatch(alert[1], /\bborder(-(top|right|bottom|left|width|style|color))?\s*:/, '不加框线');
  assert.doesNotMatch(alert[1], /display:\s*none|visibility:\s*hidden/, '不把说明条藏起来');
  // 挂载点连同出现条件一起核对（空白压成一个空格后再比，缩进变了不算）：开标中、新方式投递、解密异常——
  // 三者齐了才出这个入口，改坏前就是这样；整张不出时没人看得到这些条件，现在入口会显示出来，条件更不能走样
  const page = readFileSync(new URL('../../app/(main)/my-bids/[projectId]/opening-hall/page.tsx', import.meta.url), 'utf8')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\s+/g, ' ');
  const mount = "{isOpening && (record?.submitted as any)?.envelopeVersion === 'dual-v3'"
    + " && String(decryptStatus).toUpperCase() === 'DANGER' && ("
    + ' <CaBidReuploadCard projectId={projectId} onReuploaded={() => refresh()} />';
  assert.equal(count(page, mount), 1, '挂载点与出现条件都没动');
  assert.equal(count(page, '<CaBidReuploadCard '), 1, '大厅页只在这一处挂它');
});
