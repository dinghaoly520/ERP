/**
 * ca-bid-reupload-card 渲染测试（阶段2.5 T3）
 * loading→null（锚点未就绪不渲染）+ cgzxui 反模式守卫
 * 2026-12-02（136k 第三批）：证书过期时不再整张不出——按钮置灰、原因写在页面上、给「前往重新绑定」
 * 2026-12-03（136k 第四批）：平台暂时收不了、补传要用的信息取不到时，同样置灰并写明原因；平台证书那次读取不再弹接口原话
 * 2026-12-03（136k 第五批）：取不到供应商身份时，同样置灰并写明原因（此前不出入口）
 * 2026-12-03（136k 第七批）：大厅卡片右上角的「刷新」每点一次，这个入口重新判一次；外壳提示条上的「刷新」
 * （身份读取恢复）也带动它重新判。正用着入口的时候（弹窗开着、正在补传）不判。
 * 这一次把「判一次」抽成了函数（loadReuploadEntry），按行为测；效果函数里「什么时候判、判完怎么放上去」
 * 在用例里跑不起来，仍然读源码守着。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { CaBidReuploadCard, CaBidReuploadBlockedView, loadReuploadEntry } from '../ca-bid-reupload-card';
import { SupplierStatusProvider } from '../../lib/supplier-status-context';
import { supplierApi } from '../../lib/api/supplier';
import {
  SUBMIT_BLOCK_COPY,
  REUPLOAD_CERT_EXPIRED_COPY, REUPLOAD_PLATFORM_NOT_READY_COPY, REUPLOAD_LOAD_FAILED_COPY, reuploadBlockFor,
  type SubmitBlock,
} from '../../lib/submit-readiness';
import { stripComments } from '../../lib/__tests__/helpers/strip-comments';
/** 去掉注释：共用的那一份，紧凑输出（注释占的行一并去掉）——这个文件按代码片段数、不报行号；统一前读到的就是这种输出 */
const codeOf = (src: string) => stripComments(src, { keepLines: false });

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
const code = codeOf(readFileSync(new URL('../ca-bid-reupload-card.tsx', import.meta.url), 'utf8'));

test('初始 loading 态渲染 null（服务端锚点闸内建——非 OPENING/非 v3 不出卡）', () => {
  // 补传卡读外壳的供应商状态（外壳那次身份读取恢复时要重新判），所以要包在外壳的状态容器里渲染
  const html = renderToStaticMarkup(
    createElement(SupplierStatusProvider, null, createElement(CaBidReuploadCard, { projectId: 'p1' })),
  );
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

// ── 判一次（loadReuploadEntry）——按行为测：接口层那四个读取换成用例给的 ──

/** 离失效还有多少天（负数＝已经失效）：按真实时间算，用例什么时候跑结果都不变 */
const notAfter = (days: number) => new Date(Date.now() + days * 86400_000).toISOString();
/** 已绑定 CA 证书时能力接口的返回（照 2026-12-02 实测形状） */
const BOUND = {
  provider: 'scca',
  credentialScheme: 'scca-pkcs7',
  caCredentialRevision: 1,
  activeBinding: {
    id: 'bind-1',
    kind: 'ca',
    signingCert: { serialHex: '3bf7e28c', subject: 'CN=某公司', notAfter: notAfter(365), sha256Fingerprint: 'e8543a48' },
    encryptionCert: { serialHex: '37bf4bfd', subject: 'CN=某公司', notAfter: notAfter(365) },
  },
  allowedActions: ['self-test', 'sign'],
  allowedEnvelopeVersions: ['dual-v2', 'dual-v3'],
};
/** 没绑证书时能力接口的返回 */
const UNBOUND = {
  provider: 'none',
  credentialScheme: 'legacy-raw-sm2',
  caCredentialRevision: 0,
  activeBinding: null,
  allowedActions: [],
  allowedEnvelopeVersions: ['dual-v2'],
};
/** 已绑定、但签名证书已经过了有效期（绑定还在生效，接口照样回绑定） */
const EXPIRED_BOUND = {
  ...BOUND,
  activeBinding: { ...BOUND.activeBinding, signingCert: { ...BOUND.activeBinding.signingCert, notAfter: notAfter(-1) } },
};
const STATUS = { id: 'sup-1', name: '某公司', status: 'APPROVED' };
const ADMIN_CERT = { adminCertId: 'admin-1', publicKey: 'PUBKEY', certDn: 'CN=平台' };
/** 补传锚点（reupload-context 接口的返回） */
const ANCHOR = {
  baseRevision: 3,
  roles: [{ role: 'technical', plainSha256: 'a'.repeat(64), plainBytes: 1024 }],
  sealedFields: { cipher: 'CIPHER', kself: { recipientCertFingerprint: 'ABCD', value: 'KSELF' } },
};

type Reads = Pick<typeof supplierApi, 'getReuploadContext' | 'caCapabilities' | 'getStatus' | 'getAdminCert'>;
/** 读取失败：接口层抛出来的那个错误对象 */
const failsWith = (error: unknown) => () => Promise.reject(error);
/**
 * 把接口层这四个读取换成用例给的，跑完恢复。同一个文件里的用例是一个接一个跑的，中途不会被别的用例穿插。
 * 默认四样都读得到（已绑定、证书有效、身份和平台加密证书都在），用例只换自己要的那一样。
 */
async function withReads(overrides: Partial<Reads>, run: () => Promise<void>) {
  const fine: Reads = {
    getReuploadContext: () => Promise.resolve(ANCHOR),
    caCapabilities: () => Promise.resolve(BOUND),
    getStatus: () => Promise.resolve(STATUS),
    getAdminCert: () => Promise.resolve(ADMIN_CERT),
  };
  const saved: Reads = {
    getReuploadContext: supplierApi.getReuploadContext,
    caCapabilities: supplierApi.caCapabilities,
    getStatus: supplierApi.getStatus,
    getAdminCert: supplierApi.getAdminCert,
  };
  Object.assign(supplierApi, fine, overrides);
  try {
    await run();
  } finally {
    Object.assign(supplierApi, saved);
  }
}

test('判一次：就绪时把锚点和判定给出的身份、绑定、指纹、平台加密证书拼成补传要用的信息；锚点按本项目读', async () => {
  const asked: string[] = [];
  await withReads({
    getReuploadContext: (id) => { asked.push(id); return Promise.resolve(ANCHOR); },
  }, async () => {
    assert.deepEqual(await loadReuploadEntry('p-1'), {
      kind: 'ready',
      ctx: {
        baseRevision: 3,
        roles: ANCHOR.roles,
        sealedFields: ANCHOR.sealedFields,
        supplierId: 'sup-1',
        signingBindingId: 'bind-1',
        signingCertFingerprint: 'e8543a48',
        adminCert: { adminCertId: 'admin-1', publicKey: 'PUBKEY' },
      },
    });
  });
  assert.deepEqual(asked, ['p-1'], '锚点按本项目读，只读一次');
});

test('判一次：证书过期、平台暂时收不了、补传要用的信息取不到、取不到供应商身份——各出各的那一条说明，取自文案模块；不进入可补传的状态', async () => {
  const cases: Array<{ name: string; reads: Partial<Reads>; block: SubmitBlock }> = [
    { name: '绑定的证书已过期', reads: { caCapabilities: () => Promise.resolve(EXPIRED_BOUND) }, block: REUPLOAD_CERT_EXPIRED_COPY },
    {
      name: '平台暂时收不了（接口回「管理方加密证书未初始化」）',
      reads: { getAdminCert: failsWith({ code: 'ADMIN_CERT_MISSING' }) },
      block: REUPLOAD_PLATFORM_NOT_READY_COPY,
    },
    { name: '身份接口读取失败', reads: { getStatus: failsWith(new Error('网络异常')) }, block: SUBMIT_BLOCK_COPY['identity-missing'] },
    { name: '身份接口回 200 但没有编号', reads: { getStatus: () => Promise.resolve({ name: '某公司', status: 'APPROVED' }) }, block: SUBMIT_BLOCK_COPY['identity-missing'] },
    { name: '平台加密证书读取失败（服务异常）', reads: { getAdminCert: failsWith(new Error('服务异常')) }, block: REUPLOAD_LOAD_FAILED_COPY },
  ];
  for (const c of cases) {
    await withReads(c.reads, async () => {
      const result = await loadReuploadEntry('p-1');
      assert.equal(result.kind, 'blocked', c.name);
      assert.deepEqual(result.kind === 'blocked' ? result.block : null, c.block, c.name);
    });
  }
});

test('判一次：证书过没过期排在身份、平台加密证书前面——证书过期时，后两样同时读不到，也先说「证书已过期」', async () => {
  await withReads({
    caCapabilities: () => Promise.resolve(EXPIRED_BOUND),
    getStatus: failsWith(new Error('网络异常')),
    getAdminCert: failsWith(new Error('服务异常')),
  }, async () => {
    const result = await loadReuploadEntry('p-1');
    assert.deepEqual(result.kind === 'blocked' ? result.block : null, REUPLOAD_CERT_EXPIRED_COPY);
  });
});

test('判一次：没绑证书——不出这个入口（锚点读得到也不出）', async () => {
  await withReads({ caCapabilities: () => Promise.resolve(UNBOUND) }, async () => {
    assert.deepEqual(await loadReuploadEntry('p-1'), { kind: 'hidden' });
  });
});

test('判一次：补传锚点读不到——这一次没有结果（抛出来）；哪怕证书已经过期，也不凭猜测说「可以补传、只是证书过期」', async () => {
  await withReads({
    getReuploadContext: failsWith(new Error('不在补传窗口')),
    caCapabilities: () => Promise.resolve(EXPIRED_BOUND),
  }, async () => {
    await assert.rejects(loadReuploadEntry('p-1'), /不在补传窗口/);
  });
});

test('判一次：能力接口读不到（等于不知道绑没绑）——同样没有结果', async () => {
  await withReads({ caCapabilities: failsWith(new Error('网络异常')) }, async () => {
    await assert.rejects(loadReuploadEntry('p-1'), /网络异常/);
  });
});

test('判一次：与提交页同一次判定、时间取服务器时钟；平台加密证书那一次读取只对「平台没有在用的加密证书」静默', () => {
  // 这几条锁写法：服务器时钟的同步先于判定、接口层的静默口径，在用例里看不出区别，只能读源码。
  const fnAt = code.indexOf('export async function loadReuploadEntry(');
  assert.ok(fnAt >= 0, '判一次是一个函数（写法锁定）');
  const fn = code.slice(fnAt, code.indexOf('\n}\n', fnAt) + 3);
  assert.ok(fn.includes('judgeSubmitReadiness({ caps, status, adminCert, nowMs: serverNowMs() })'), '与提交页同一次判定，同样把服务器时间传进去（写法锁定）');
  assert.equal(count(code, 'judgeSubmitReadiness('), 1, '只有这一处判定');
  assert.equal(count(fn, 'reuploadBlockFor('), 1, '原因取自文案模块，只在这一处');
  assert.equal(count(code, 'Date.now('), 0, '不读本机时间');
  assert.equal(count(code, 'notAfter'), 0, '不自己读失效时间');
  // 先取提示、再放行其余情形。顺序反了的话，不能补传的情形在取提示之前就被放走（上面按行为测的那几条会红）——
  // 这里再按位置认一次：两种改法红的是不同的句子，改的时候好找
  const takeReasonAt = fn.indexOf('const reason = reuploadBlockFor(readiness);');
  const letOthersGoAt = fn.indexOf("if (readiness.kind !== 'ready')");
  assert.ok(takeReasonAt >= 0 && letOthersGoAt >= 0, '取提示、放行其余情形，两句都在');
  assert.ok(takeReasonAt < letOthersGoAt, '先取提示，再放行其余情形');
  // 从加载到取提示，中途没有出口：判定之前另加一句「某种情形就回去」，等于把那种情形的说明条摘掉
  const loadAt = fn.indexOf('Promise.all([');
  const judgeAt = fn.indexOf('judgeSubmitReadiness(');
  assert.ok(loadAt >= 0 && loadAt < judgeAt, '判定在加载段之后');
  assert.equal(count(fn.slice(loadAt, takeReasonAt), 'return'), 0, '从加载到取提示，中途没有出口');
  // 服务器时钟的同步要在加载段里、先于判定落定——只查「调用过」不够：挪到判定之后照样调用过，判过期就退回了本机时间
  assert.match(fn.slice(loadAt, judgeAt), /syncServerClock\(\),\s*\]\);/, '同步在加载段里，判定前已经落定');
  assert.equal(count(code, 'syncServerClock('), 1, '只同步这一次');
  // 身份、平台加密证书这两样读不到，不让整段作废（按行为测的那几条已经守着）；这里守的是静默口径：
  // 平台没有在用的加密证书（接口回 409）是预期内的答复，不弹接口原话——只对这一个状态码静默，断网、服务异常照常提示
  assert.equal(count(fn, 'supplierApi.getStatus().catch('), 1, '身份读取失败不作废整段');
  assert.equal(count(fn, 'supplierApi.getAdminCert({ silentStatuses: [409] }).catch('), 1, '只对 409 静默；读取失败不作废整段');
  assert.equal(count(code, 'getAdminCert('), 1, '只读这一次');
  assert.ok(!code.includes('getAdminCert({ silent: true }'), '不全静默——提交页五种情形都配了说明条才那样做');
  for (const sentence of ['绑定的证书已过期', '平台暂时无法', '身份信息加载失败', '请刷新重试']) {
    assert.ok(!code.includes(sentence), `原因那句话（${sentence}）不写死在组件里`);
  }
});

test('补传卡：进页面判一次；大厅点「刷新」、外壳那次身份读取恢复时再判一次；正用着入口的时候不判，判完也不动它', () => {
  // 这几条锁写法：效果函数在用例里跑不起来（没有 jsdom）。判定本身已经抽成函数、按行为测了（上面几条），
  // 这里守的是「什么时候判、判完怎么放上去」——换行、改名会让它们红，行为并没有变。
  const call = 'await loadReuploadEntry(projectId).catch(() => null);';
  const callAt = code.indexOf(call);
  assert.ok(callAt >= 0, '效果函数里判；读不到时这一次没有结果');
  const effectAt = code.lastIndexOf('useEffect(() => {', callAt);
  assert.ok(effectAt >= 0, '判的那一段在一个效果函数里');
  const effect = code.slice(effectAt);
  const deps = '}, [projectId, recheck, shellIdentityFailed]);';
  const depsAt = effect.indexOf(deps);
  assert.ok(depsAt >= 0, '效果函数跟三样走：项目编号、「刷新」点了几次、外壳那次身份读取是不是失败过（写法锁定）');
  const body = effect.slice('useEffect(() => {'.length, depsAt);
  // 一进去先看是不是正用着入口：弹窗开着、正在补传就不判
  assert.match(body, /^\s*if \(busyRef\.current\) return;/, '弹窗开着、正在补传：不重新判（写法锁定）');
  // 等结果的时候也可能开始用入口；组件卸载了、这一次没有结果——都不放上去
  assert.match(body, /if \(!alive \|\| busyRef\.current \|\| !result\) return;/, '卸载了、等结果的时候开始用入口、这一次没有结果——结果不放上去（写法锁定）');
  // 结果三种，各落到各的状态；没绑证书回到什么都不渲染的状态——上一次显示的入口、说明条就是这样收走的
  assert.ok(body.includes("if (result.kind === 'hidden') { setStage('loading'); return; }"), '没绑证书：不出这个入口（写法锁定）');
  assert.ok(body.includes("if (result.kind === 'blocked') { setBlock(result.block); setStage('blocked'); return; }"), '要把原因说出来的情形：置灰＋原因（写法锁定）');
  // 其余情形：可以补传——这两句是效果函数的最后两句（后面只跟着卸载时用的那句）
  assert.match(body.replace(/\s+/g, ' '), /setCtx\(result\.ctx\); setStage\('ready'\); \}\)\(\); return \(\) => \{ alive = false; \}; $/, '其余情形：可以补传（写法锁定）');
  assert.equal(count(body, 'return;'), 4, '效果函数里只有四个出口：一开始就正用着、结果不放上去、没绑证书、要把原因说出来');
  assert.equal(count(body, "setStage('loading')"), 1, '回到「什么都不出」只有没绑证书这一处');
  assert.equal(count(body, "setStage('blocked')"), 1, '进入置灰态只有一处');
  assert.equal(count(body, "setStage('ready')"), 1, '进入可补传只有一处');
  assert.equal(count(body, 'setBlock('), 1, '原因只写一处');
  assert.equal(count(body, 'setCtx('), 1, '补传要用的信息只写一处');
  assert.ok(code.includes("if (stage === 'loading') return null;"), '「什么都不出」的那个状态确实什么都不渲染（写法锁定）');
  assert.ok(code.includes("if (stage === 'blocked') return block ? <CaBidReuploadBlocked block={block} /> : null;"),
    '置灰态渲染的是「置灰＋原因」那一块，不是什么都不出（写法锁定）');
  // 「正用着」＝弹窗开着、或者正在补传。记在 ref 里：效果函数里读得到最新值，又不用把它放进依赖数组
  assert.equal(count(code, "const busy = open || stage === 'running';"), 1, '「正用着」＝弹窗开着、或者正在补传（写法锁定）');
  assert.equal(count(code, 'useRef(busy);'), 1, '记在 ref 里');
  assert.equal(count(code, 'useEffect(() => { busyRef.current = busy; }, [busy]);'), 1, '每次「正用着」变了，就记一次（写法锁定）');
  // 同步「正用着」的效果函数要排在判定那个效果函数前面：同一个提交里两个都要跑时，先同步、后判——
  // 反过来的话，判的时候读到的还是上一拍的值（评审第七批指出；这种改法在加这一条之前存活，见 mutate-b7-review-before.log）
  assert.ok(code.indexOf('useEffect(() => { busyRef.current = busy; }, [busy]);') < effectAt, '同步「正用着」的效果函数排在判定那个效果函数前面（写法锁定）');
  // 外壳那次身份读取：失败过、后来好了，入口跟着重新判
  assert.equal(count(code, 'const { statusError: shellIdentityFailed } = useSupplierStatus();'), 1, '读外壳的身份读取状态（写法锁定）');
  assert.equal(count(code, 'useSupplierStatus('), 1, '只读这一处');
  // 只有这一个效果函数判
  assert.equal(count(code, 'loadReuploadEntry('), 2, '定义一次、调用一次——只有这个效果函数判');
  assert.equal(count(code, 'recheck = 0,'), 1, '「刷新」点了几次由大厅页传进来，不传就是 0');
});

/** 大厅页源码：去掉注释、空白压成一个空格 */
const readHallPage = () => codeOf(
  readFileSync(new URL('../../app/(main)/my-bids/[projectId]/opening-hall/page.tsx', import.meta.url), 'utf8'),
).replace(/\s+/g, ' ');

test('开标大厅：操作行允许换行，原因说明占满一行、排在按钮行之后；补传入口的挂载点没动', () => {
  const css = codeOf(readFileSync(new URL('../../styles/pages/opening.css', import.meta.url), 'utf8'));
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
  const page = readHallPage();
  const mount = "{isOpening && (record?.submitted as any)?.envelopeVersion === 'dual-v3'"
    + " && String(decryptStatus).toUpperCase() === 'DANGER' && ("
    + ' <CaBidReuploadCard projectId={projectId} recheck={reuploadRecheck} procurementMethod={project?.procurementMethod} onReuploaded={() => refresh()} />';
  assert.equal(count(page, mount), 1, '挂载点与出现条件都没动（多传了一样：「刷新」点了几次）');
  assert.equal(count(page, '<CaBidReuploadCard '), 1, '大厅页只在这一处挂它');
});

test('开标大厅：卡片右上角的「刷新」每点一次，补传入口重新判一次；带动它的只有这一个按钮', () => {
  // 2026-12-03 用户裁定「让大厅的「刷新」按钮也重新判一次」：平台恢复以后不用重新打开页面，点「刷新」入口就会亮
  const page = readHallPage();
  assert.ok(page.includes('const [reuploadRecheck, setReuploadRecheck] = useState(0);'), '大厅页记着「刷新」点了几次');
  assert.ok(page.includes('<CaBidReuploadCard projectId={projectId} recheck={reuploadRecheck} procurementMethod={project?.procurementMethod} onReuploaded='), '次数交给补传卡');
  // 加一只有一处，写在那一个按钮的点击处理里：实时消息、重新连上触发的刷新都不带动它（那是系统在动，不是人在刷新）
  const bump = 'setReuploadRecheck((n) => n + 1);';
  assert.equal(count(page, 'setReuploadRecheck('), 1, '加一只有一处');
  const bumpAt = page.indexOf(bump);
  assert.ok(bumpAt >= 0, '每点一次加一');
  const button = page.slice(page.lastIndexOf('<button', bumpAt), page.indexOf('</button>', bumpAt));
  assert.equal(count(button, '<button'), 1, '加一写在一个按钮的点击处理里');
  assert.match(button, />\s*刷新\s*$/, '那个按钮写着「刷新」');
  assert.doesNotMatch(button, /\bdisabled/, '那个按钮可以点');
  assert.ok(button.includes('refresh()'), '那个按钮同时重取开标记录');
});

test('补传弹窗里各文件的叫法与提交页、投递摘要同词：技术部分随采购方式，不写「技术标／商务标」（术语基线 §2）', () => {
  const card = readFileSync(new URL('../ca-bid-reupload-card.tsx', import.meta.url), 'utf8');
  assert.ok(card.includes("case 'technical': return isLegalTenderMethod(procurementMethod) ? '标书文件' : '响应文件';"), '技术部分按采购方式取词');
  assert.ok(card.includes("case 'business': return '商务文件';"), '商务部分与提交页同词');
  assert.ok(card.includes('{roleLabel(r.role, procurementMethod)}'), '弹窗里的标签经取词函数出字');
  assert.ok(!card.includes('技术标') && !card.includes('商务标'), '不再出现「技术标／商务标」');
});
