/**
 * ca-bid-reupload-card 渲染测试（阶段2.5 T3）
 * loading→null（锚点未就绪不渲染）+ cgzxui 反模式守卫
 * 2026-12-02（136k 第三批）：证书过期时不再整张不出——按钮置灰、原因写在页面上、给「前往重新绑定」
 * 2026-12-03（136k 第四批）：平台暂时收不了、补传要用的信息取不到时，同样置灰并写明原因；平台证书那次读取不再弹接口原话
 * 2026-12-03（136k 第五批）：取不到供应商身份时，同样置灰并写明原因（此前不出入口）
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { CaBidReuploadCard, CaBidReuploadBlockedView } from '../ca-bid-reupload-card';
import { REUPLOAD_CERT_EXPIRED_COPY, REUPLOAD_PLATFORM_NOT_READY_COPY, REUPLOAD_LOAD_FAILED_COPY, reuploadBlockFor } from '../../lib/submit-readiness';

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

/**
 * 说明条里有几块：从说明条起往后数 <div>。
 * 条本身、放标题的那一块——有正文时再加放正文的那一行。只数块、不认那一行的类名：
 * 只认类名的断言，这一行换个类名照样渲染就空过了。
 */
const blocksInStrip = (html: string) => {
  const from = html.indexOf('<div class="hall-act-alert"');
  assert.ok(from >= 0, '有原因说明这一块');
  return count(html.slice(from), '<div');
};

/**
 * 说明条里的页面文字：从说明条起，把标签整个去掉，连属性一起去。
 * 属性里的字不算（悬浮提示、无障碍标签——触屏上看不到）；说明条外面的字也不算（按钮指向的是这一块，
 * 读屏软件念到按钮时接着念的是条里的字）。
 * 只查「整段 HTML 里有没有这句话」不够：只有标题的说明条把它挪进 title 属性、或者挪到条外面，照样找得到
 * （评审第五批两轮的建议，两个改法都先写成变异体、看着它们存活）。
 */
const stripTextOf = (html: string) => {
  const from = html.indexOf('<div class="hall-act-alert"');
  assert.ok(from >= 0, '有原因说明这一块');
  return html.slice(from).replace(/<[^>]*>/g, '');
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
  assert.equal(blocksInStrip(html), 3, '有正文：说明条里三块——条、放标题的那一块、放正文和按钮的那一行');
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

test('平台暂时收不了：「开标期补传」置灰；原因写在页面上；没有去证书页的按钮（这件事用不着动证书）；不出弹窗', () => {
  const html = renderToStaticMarkup(createElement(CaBidReuploadBlockedView, { block: REUPLOAD_PLATFORM_NOT_READY_COPY, onGoUkey: () => {} }));
  const reupload = buttonAttrs(html, '开标期补传');
  assert.match(reupload, /\bdisabled/, '「开标期补传」置灰');
  assert.equal(count(html, '<button'), 1, '页面上只有这一个按钮——没有「前往重新绑定」');
  const visible = html.replace(/\stitle="[^"]*"/g, '');
  assert.ok(visible.includes(REUPLOAD_PLATFORM_NOT_READY_COPY.title), '标题是页面上的文字');
  assert.ok(visible.includes(REUPLOAD_PLATFORM_NOT_READY_COPY.body!), '正文是页面上的文字');
  assert.equal(blocksInStrip(html), 3, '有正文：说明条里三块——条、放标题的那一块、放正文的那一行');
  assert.ok(!html.includes('role="dialog"'), '不出弹窗');
  const strip = html.match(/<div class="hall-act-alert"[^>]*>/);
  assert.ok(strip, '有原因说明这一块');
  const describedBy = reupload.match(/aria-describedby="([^"]+)"/);
  assert.ok(describedBy && strip[0].includes(` id="${describedBy[1]}"`), '按钮指向的就是说明条这一块');
});

test('补传要用的信息取不到（请刷新重试）：「开标期补传」置灰，只有一句标题；没有正文就不留空的那一行', () => {
  const html = renderToStaticMarkup(createElement(CaBidReuploadBlockedView, { block: REUPLOAD_LOAD_FAILED_COPY, onGoUkey: () => {} }));
  assert.match(buttonAttrs(html, '开标期补传'), /\bdisabled/, '「开标期补传」置灰');
  assert.ok(stripTextOf(html).includes(REUPLOAD_LOAD_FAILED_COPY.title), '这句话写在说明条里，是页面上的文字，不在悬浮提示里');
  assert.ok(!html.includes('hall-act-alert-row'), '没有正文、没有按钮，就不出这一行（空行会在说明条下面多留一截空白）');
  // 上面那句只认那一行的类名：这一行照常渲染、类名换掉，它就空过了（评审第二轮用这个改法证实过）——所以再数一遍块
  assert.equal(blocksInStrip(html), 2, '说明条里只有两块：条、放标题的那一块——没有多出放正文的那一行');
  // 说明条不藏着（与证书过期那条同款）：只有标题的两种情形也查——文字还在页面结构里、却被藏起来时，上面几句都看不出
  const strip = html.match(/<div class="hall-act-alert"[^>]*>/);
  assert.ok(strip, '有原因说明这一块');
  assert.doesNotMatch(strip[0], /\shidden\b|aria-hidden="true"/, '原因说明不隐藏');
});

test('取不到供应商身份（请刷新重试）：「开标期补传」置灰，只有一句标题、没有空的那一行；没有别的按钮；不出弹窗', () => {
  // 2026-12-03 用户裁定：取不到供应商身份时，大厅也出说明条。提示取自文案模块（经取提示的函数），不在这里另写一份
  const block = reuploadBlockFor({ kind: 'identity-missing' });
  assert.ok(block, '这种情形取得到提示');
  const html = renderToStaticMarkup(createElement(CaBidReuploadBlockedView, { block, onGoUkey: () => {} }));
  const reupload = buttonAttrs(html, '开标期补传');
  assert.match(reupload, /\bdisabled/, '「开标期补传」置灰');
  assert.equal(count(html, '<button'), 1, '页面上只有这一个按钮');
  assert.ok(stripTextOf(html).includes(block.title), '这句话写在说明条里，是页面上的文字，不在悬浮提示里');
  assert.equal(blocksInStrip(html), 2, '说明条里只有两块：条、放标题的那一块');
  assert.ok(!html.includes('role="dialog"'), '不出弹窗');
  assert.ok(!html.includes('type="file"') && !html.includes('type="password"'), '没有选文件、输 PIN 的地方');
  const strip = html.match(/<div class="hall-act-alert"[^>]*>/);
  assert.ok(strip, '有原因说明这一块');
  assert.doesNotMatch(strip[0], /\shidden\b|aria-hidden="true"/, '原因说明不隐藏');
  const describedBy = reupload.match(/aria-describedby="([^"]+)"/);
  assert.ok(describedBy && strip[0].includes(` id="${describedBy[1]}"`), '按钮指向的就是说明条这一块');
});

test('补传卡：证书过没过期走提交页同一个判定，时间取服务器时钟；要把原因说出来的情形只出「置灰＋原因」，不进入可补传的状态', () => {
  // 写法锁定的两条：组件的效果函数在用例里跑不起来（没有 jsdom），只能读源码——换行、改名会让它们红，行为并没有变。
  // 改了写法就同步改这里；要让它们不再锁写法，得先让这段判定能脱离组件执行。
  assert.ok(code.includes("judgeSubmitReadiness({ caps, status, adminCert, nowMs: serverNowMs() })"), '与提交页同一次判定，同样把服务器时间传进去（写法锁定）');
  assert.equal(count(code, 'judgeSubmitReadiness('), 1, '只有这一处判定');
  // 判定只在进页面时做一次：效果函数只跟项目编号走（写法锁定——改了依赖数组会让它红，行为并没有变）。
  // 「平台暂时收不了」那句让人「刷新页面」，靠的就是这一点：进了页面会重新判的话，那半句就不一定还要说。
  // 以后要让页面上的「刷新」按钮带动它重新判，这里会红——那时说明条那句话要跟着改
  assert.equal(count(code, '}, [projectId]);'), 1, '效果函数只跟项目编号走，进了页面不再重新判（写法锁定）');
  // 要把原因说出来的情形（证书已过期、平台暂时收不了、补传要用的信息取不到、取不到供应商身份）由文案模块定：取到提示就进置灰态、到此为止，不往下走
  const branch = code.match(/const reason = reuploadBlockFor\(readiness\);\s*if \(reason\) \{([\s\S]*?)\n\s*\}/);
  assert.ok(branch, '判定之后先取提示，有提示才走置灰这一支');
  assert.match(branch[1], /setBlock\(reason\)/, '原因就是取到的那一条');
  assert.match(branch[1], /setStage\('blocked'\)/, '进入置灰态');
  assert.match(branch[1], /return;/, '到此为止');
  assert.doesNotMatch(branch[1], /setStage\('ready'\)/, '不进入可补传的状态');
  // 哪种情形置灰，组件不另判一遍：文案模块说有提示就置灰（另判一遍容易漏掉新加的情形）
  assert.doesNotMatch(code, /readiness\.kind === ['"]/, '组件里不再按情形逐个判');
  assert.ok(code.includes("if (readiness.kind !== 'ready') return;"), '没绑证书照旧不出这个入口');
  const judgeAt = code.indexOf('judgeSubmitReadiness(');
  const loadAt = code.lastIndexOf('Promise.all([', judgeAt);
  const takeReasonAt = code.indexOf('const reason = reuploadBlockFor(readiness);');
  const letOthersGoAt = code.indexOf("if (readiness.kind !== 'ready') return;");
  // 先取提示、再放行其余情形。顺序反了的话，不能补传的情形在取提示之前就被放走，四种说明条全部消失——
  // 而上面两条断言只查「这两句都在」，照样成立（评审用这个改法证实过）
  // （找不到的那一句位置是 -1，直接比大小会空过——先确认两句都在）
  assert.ok(takeReasonAt >= 0 && letOthersGoAt >= 0, '取提示、放行其余情形，两句都在');
  assert.ok(takeReasonAt < letOthersGoAt, '先取提示，再放行其余情形');
  // 从加载到取提示，中途只许有一个出口：组件已经卸载（alive 为假）。
  // 判定之前或之后另加一句「某种情形就回去」，都等于把那种情形的说明条摘掉；而按字面找位置的那几句只认那一句的写法——
  // 换成双引号在前面再写一句放行，位置照样是「取提示在前」（评审第二轮用这个改法证实过）。所以不看写法，数出口
  const untilReason = code.slice(loadAt, takeReasonAt);
  assert.equal(count(untilReason, 'return'), 1, '从加载到取提示，中途只有「组件已卸载」一个出口');
  assert.ok(untilReason.includes('if (!alive) return;'), '那一个出口是「组件已卸载」');
  assert.equal(count(code, 'reuploadBlockFor('), 1, '原因取自文案模块，只在这一处');
  assert.equal(count(code, 'Date.now('), 0, '不读本机时间');
  assert.equal(count(code, 'notAfter'), 0, '不自己读失效时间');
  // 服务器时钟的同步要在加载段里、先于判定落定——只查「调用过」不够：挪到判定之后照样调用过，判过期就退回了本机时间
  assert.ok(loadAt >= 0 && loadAt < judgeAt, '判定在加载段之后');
  assert.match(code.slice(loadAt, judgeAt), /syncServerClock\(\),\s*\]\);/, '同步在加载段里，判定前已经落定');
  assert.equal(count(code, 'syncServerClock('), 1, '只同步这一次');
  // 身份、平台加密证书这两样读不到，不让整段作废：证书过没过期排在它们前面（与提交页同一个顺序），
  // 过期了仍要出「置灰＋原因」——这是供应商自己能解决的事，先让他看到
  assert.equal(count(code, 'supplierApi.getStatus().catch('), 1, '身份读取失败不作废整段');
  // 平台没有在用的加密证书（接口回 409）是预期内的答复：不弹接口原话「管理方加密证书未初始化」，原因由说明条说。
  // 只对这一个状态码静默——断网、服务异常照常提示：大厅只给四种情形配了说明条，整段静默会让
  // 「没绑证书，同时这一次读取又失败」的人一点反馈都没有
  assert.equal(count(code, 'supplierApi.getAdminCert({ silentStatuses: [409] }).catch('), 1, '只对 409 静默；读取失败不作废整段');
  assert.equal(count(code, 'getAdminCert('), 1, '只读这一次');
  assert.ok(!code.includes('getAdminCert({ silent: true }'), '不全静默——提交页五种情形都配了说明条才那样做');
  assert.ok(
    code.includes("if (stage === 'blocked') return block ? <CaBidReuploadBlocked block={block} /> : null;"),
    '置灰态渲染的是「置灰＋原因」那一块，不是什么都不出（写法锁定）',
  );
  assert.equal(count(code, '/profile/ukey'), 1, '去证书页的跳转只有一处');
  for (const sentence of ['绑定的证书已过期', '平台暂时无法', '身份信息获取失败', '请刷新重试']) {
    assert.ok(!code.includes(sentence), `原因那句话（${sentence}）不写死在组件里`);
  }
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
