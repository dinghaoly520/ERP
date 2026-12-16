/**
 * 提交页「能不能投、不能投该怎么做」（2026-12-02，本地票 136k）。
 * 平台已全面开放加密投递，投递的硬前置只剩「已绑定 CA 证书」。提交页此前先看能力接口的
 * 「可投递方式」有没有新版——那个字段要「已绑证书」且「开关开」才列新版，于是没绑证书的
 * 供应商全被说成「新版加密投递通道尚未开放，请联系管理员」，真正该出现的「请先绑定」
 * 和「前往绑定」走不到。判定与文案是纯函数，按行为测；页面一侧带路由和接口，接线用
 * 「读源码、按代码行断言」守着。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getActiveCaBinding, getSigningCertFingerprint, isSigningCertExpired } from '../ca-binding';
import {
  judgeSubmitReadiness, submitBlockFor, SUBMIT_BLOCK_COPY, cannotSubmitTitle,
  REUPLOAD_CERT_EXPIRED_COPY, REUPLOAD_PLATFORM_NOT_READY_COPY, REUPLOAD_LOAD_FAILED_COPY, reuploadBlockFor,
  type SubmitBlock, type SubmitBlockKind,
} from '../submit-readiness';
import { stripComments } from './helpers/strip-comments';
/** 去掉注释：共用的那一份，紧凑输出（注释占的行一并去掉）——这个文件按代码片段数、不报行号；统一前读到的就是这种输出 */
const codeOf = (src: string) => stripComments(src, { keepLines: false });

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

/** 已绑定 CA 证书时能力接口的返回（照 2026-12-02 实测形状） */
const BOUND = {
  provider: 'scca',
  credentialScheme: 'scca-pkcs7',
  caCredentialRevision: 1,
  activeBinding: {
    id: 'bind-1',
    kind: 'ca',
    signingCert: { serialHex: '3bf7e28c', subject: 'CN=某公司', notAfter: '2027-10-16T07:41:32.000Z', sha256Fingerprint: 'e8543a48' },
    encryptionCert: { serialHex: '37bf4bfd', subject: 'CN=某公司', notAfter: '2027-10-16T07:41:32.000Z' },
  },
  allowedActions: ['self-test', 'sign'],
  allowedEnvelopeVersions: ['dual-v2', 'dual-v3'],
};
/** 没绑证书时能力接口的返回（修之前接口对谁都把旧方式列为可用） */
const UNBOUND = {
  provider: 'none',
  credentialScheme: 'legacy-raw-sm2',
  caCredentialRevision: 0,
  activeBinding: null,
  allowedActions: [],
  allowedEnvelopeVersions: ['dual-v2'],
};
/** 签名证书的失效时间（BOUND 里那张证书的） */
const VALID_UNTIL = new Date('2027-10-16T07:41:32.000Z').getTime();
/** 已绑定、但签名证书已经过了有效期（绑定还在生效，接口照样回绑定） */
const EXPIRED_BOUND = {
  ...BOUND,
  activeBinding: { ...BOUND.activeBinding, signingCert: { ...BOUND.activeBinding.signingCert, notAfter: '2026-09-28T07:50:00.000Z' } },
};
const STATUS = { id: 'sup-1', name: '某公司', status: 'APPROVED', createdAt: '2026-01-01T00:00:00.000Z' };
const ADMIN_CERT = { adminCertId: 'admin-1', publicKey: 'PUBKEY', certDn: 'CN=平台' };

// 时间默认给固定值，不让用例依赖真实时钟；「不传时间按当前时间判」那一条自己拨时钟、直接调判定函数
const judge = (caps: unknown, status: unknown = STATUS, adminCert: unknown = ADMIN_CERT, nowMs: number = VALID_AT) =>
  judgeSubmitReadiness({ caps, status, adminCert, nowMs });
/** 判定用的时间：取在 VALID_UNTIL 之后 */
const NOW = VALID_UNTIL + 24 * 3600_000;
/** 不专门测时间时用的时间：固定取在证书有效期内——用例结果不随真实日期变（证书失效之后跑也一样） */
const VALID_AT = VALID_UNTIL - 30 * 24 * 3600_000;

// ── 判定 ──

test('没绑证书：说「请先绑定」，不说平台没开放（接口把旧方式列为可用也不算数）', () => {
  assert.equal(judge(UNBOUND).kind, 'need-bind');
  assert.equal(judge(null).kind, 'need-bind');
  assert.equal(judge(undefined).kind, 'need-bind');
});

test('旧的绑定方式（不是 CA 证书绑定）等同于没绑', () => {
  const legacy = { ...BOUND, provider: 'none', activeBinding: { ...BOUND.activeBinding, kind: 'legacy', signingCert: null } };
  assert.equal(judge(legacy).kind, 'need-bind');
});

test('已绑定但签名证书没有指纹：不能投，仍按「请先绑定」说', () => {
  const noFp = { ...BOUND, activeBinding: { ...BOUND.activeBinding, signingCert: { ...BOUND.activeBinding.signingCert, sha256Fingerprint: undefined } } };
  assert.equal(judge(noFp).kind, 'need-bind');
});

test('已绑定：就绪，身份、绑定、指纹、平台加密证书原样交给投递', () => {
  const r = judge(BOUND);
  assert.equal(r.kind, 'ready');
  assert.deepEqual(r.kind === 'ready' ? r.ctx : null, {
    supplierId: 'sup-1',
    signingBindingId: 'bind-1',
    signingCertFingerprint: 'e8543a48',
    adminCert: { adminCertId: 'admin-1', publicKey: 'PUBKEY' },
  });
});

test('已绑定就绪与否只看绑定：不再读「可投递方式」那个字段', () => {
  const withoutField = Object.fromEntries(Object.entries(BOUND).filter(([key]) => key !== 'allowedEnvelopeVersions'));
  assert.equal(judge(withoutField).kind, 'ready');
  assert.equal(judge({ ...BOUND, allowedEnvelopeVersions: ['dual-v2'] }).kind, 'ready');
  assert.equal(judge({ ...BOUND, allowedEnvelopeVersions: 'dual-v3' }).kind, 'ready');
});

test('已绑定、但签名证书已经过了有效期：单独一种情形，不算就绪（接口要等传完文件才拒，页面得先说出来）', () => {
  assert.equal(judge(EXPIRED_BOUND, STATUS, ADMIN_CERT, NOW).kind, 'cert-expired');
});

test('过没过期按传入的时间判，与接口的闸同一口径：失效那一刻起就算过期，前一毫秒还不算', () => {
  assert.equal(judge(BOUND, STATUS, ADMIN_CERT, VALID_UNTIL).kind, 'cert-expired');
  const ready = judge(BOUND, STATUS, ADMIN_CERT, VALID_UNTIL - 1);
  assert.equal(ready.kind, 'ready');
});

test('接口没给失效时间、或读不出来：不当作过期（交给接口把关，页面不误拦）', () => {
  for (const notAfter of [undefined, '', '不是时间', 20271016]) {
    const caps = { ...BOUND, activeBinding: { ...BOUND.activeBinding, signingCert: { ...BOUND.activeBinding.signingCert, notAfter } } };
    assert.equal(judge(caps, STATUS, ADMIN_CERT, NOW).kind, 'ready', `notAfter=${String(notAfter)}`);
  }
});

test('不传时间就按当前时间判——把用例里的时钟拨到失效那一刻：过期；拨回前一毫秒：就绪', () => {
  // 直接换掉 Date.now（判定函数读的就是它），用完还原
  const judgeAt = (now: number, caps: unknown) => {
    const realNow = Date.now;
    Date.now = () => now;
    try { return judgeSubmitReadiness({ caps, status: STATUS, adminCert: ADMIN_CERT }).kind; } finally { Date.now = realNow; }
  };
  assert.equal(judgeAt(VALID_UNTIL, BOUND), 'cert-expired');
  assert.equal(judgeAt(VALID_UNTIL - 1, BOUND), 'ready');
  assert.equal(judgeAt(VALID_UNTIL, EXPIRED_BOUND), 'cert-expired');
});

test('已绑定但取不到供应商身份：单独一种情形（不是「请先绑定」）', () => {
  assert.equal(judge(BOUND, {}).kind, 'identity-missing');
  assert.equal(judge(BOUND, null).kind, 'identity-missing');
  assert.equal(judge(BOUND, { id: '' }).kind, 'identity-missing');
});

test('已绑定、平台加密证书没就位（接口回 ADMIN_CERT_MISSING）：平台侧的情形，不让人刷新', () => {
  assert.equal(judge(BOUND, STATUS, { code: 'ADMIN_CERT_MISSING', message: '管理方加密证书未初始化' }).kind, 'platform-not-ready');
});

test('已绑定、平台加密证书取不到的其它原因（断网、服务异常、返回缺字段）：按「获取失败，请刷新」说', () => {
  assert.equal(judge(BOUND, STATUS, { code: 'NETWORK_ERROR', message: '网络异常' }).kind, 'load-failed');
  assert.equal(judge(BOUND, STATUS, null).kind, 'load-failed');
  assert.equal(judge(BOUND, STATUS, { adminCertId: 'admin-1' }).kind, 'load-failed');
  assert.equal(judge(BOUND, STATUS, {}).kind, 'load-failed');
});

test('判定顺序：没绑证书优先于其它情形——没绑的人先看到自己能做的事', () => {
  assert.equal(judge(UNBOUND, null, { code: 'ADMIN_CERT_MISSING' }).kind, 'need-bind');
  assert.equal(judge(BOUND, null, { code: 'ADMIN_CERT_MISSING' }).kind, 'identity-missing');
  // 证书过期同样是供应商自己能解决的事，排在身份与平台加密证书之前
  assert.equal(judge(EXPIRED_BOUND, null, { code: 'ADMIN_CERT_MISSING' }, NOW).kind, 'cert-expired');
  assert.equal(judge(EXPIRED_BOUND, {}, { code: 'NETWORK_ERROR' }, NOW).kind, 'cert-expired');
  // 没绑仍然排在最前
  assert.equal(judge({ ...EXPIRED_BOUND, activeBinding: null }, null, null, NOW).kind, 'need-bind');
});

// ── 文案 ──

test('五种不能投的情形各有一句标题；就绪时没有提示', () => {
  const kinds = ['need-bind', 'cert-expired', 'identity-missing', 'platform-not-ready', 'load-failed'] as const;
  assert.deepEqual(Object.keys(SUBMIT_BLOCK_COPY).sort(), [...kinds].sort());
  for (const kind of kinds) {
    assert.ok(SUBMIT_BLOCK_COPY[kind].title.trim().length > 0, `${kind} 有标题`);
    const block = submitBlockFor({ kind });
    assert.ok(block, `${kind} 不能投时有一条提示`);
    assert.equal(block.title, SUBMIT_BLOCK_COPY[kind].title, `${kind} 取到自己的标题`);
  }
  assert.equal(submitBlockFor(judge(BOUND)), null);
  assert.equal(new Set(kinds.map((k) => SUBMIT_BLOCK_COPY[k].title)).size, kinds.length, '五种标题互不相同');
});

test('「请先绑定」：正文说清为什么要绑、去哪绑、绑定前能做什么，并给出「前往绑定」', () => {
  const block = SUBMIT_BLOCK_COPY['need-bind'];
  assert.equal(block.goToUkey, '前往绑定');
  assert.ok(block.body);
  assert.match(block.body!, /U盾/, '说明标书要用 U盾 里的证书');
  assert.match(block.body!, /「证书与U盾」页/, '点名菜单上的那一页');
  assert.match(block.body!, /保存草稿/, '绑定前可以先填写并保存草稿');
  assert.doesNotMatch(block.body!, /管理员/, '这件事供应商自己能做，不用找管理员');
});

test('「证书已过期」：说这张证书不能用了、去哪重新绑定、绑定前能存草稿；按钮叫「前往重新绑定」（人已经绑过，不叫「前往绑定」）', () => {
  const block = SUBMIT_BLOCK_COPY['cert-expired'];
  assert.match(block.title, /已过期/);
  assert.ok(block.body);
  assert.match(block.body!, /「证书与U盾」页/, '点名去哪一页');
  assert.match(block.body!, /重新绑定/, '说清到那一页做什么');
  assert.match(block.body!, /保存草稿/, '重新绑定前可以先填写并保存草稿');
  assert.doesNotMatch(block.body!, /联系.*管理员|平台没有/, '这件事供应商自己能做，不用找管理员');
  assert.equal(block.goToUkey, '前往重新绑定');
});

test('开标大厅的「开标期补传」遇到证书过期：和提交页说同一句——只把「投递」换成「补传」；大厅页没有表单，不带「可以先存草稿」那半句', () => {
  const submit = SUBMIT_BLOCK_COPY['cert-expired'];
  const reupload = REUPLOAD_CERT_EXPIRED_COPY;
  assert.ok(reupload.body, '有正文');
  assert.equal(reupload.title, submit.title.replace('投递', '补传'));
  assert.equal(reupload.body, (submit.body ?? '').replace(/；在此之前可以先填写内容并保存草稿。$/, '。'));
  assert.equal(reupload.goToUkey, submit.goToUkey, '按钮与提交页同名');
});

test('开标大厅的补传入口遇到「平台暂时收不了」：标题和提交页同一句（只把「投递文件」换成「补传的投递文件」）；正文是一句更短的话——去掉第一句，只说找平台管理员、恢复后刷新页面才能补传；没有去证书页的按钮', () => {
  // 2026-12-03 用户裁定「大厅：……去掉第一句并优化精简」：大厅这句不带「不是贵司证书的问题」（标题已经在说平台的事），
  // 「及时」和第二个「平台」一并去掉。同日用户说「提交页那句也改」，提交页照同样的写法改了——两处又是同一句话（见下面那条用例）。
  const platform = SUBMIT_BLOCK_COPY['platform-not-ready'];
  assert.equal(REUPLOAD_PLATFORM_NOT_READY_COPY.title, platform.title.replace('接收投递文件', '接收补传的投递文件'));
  // 两处是同一句话：大厅只多「刷新页面」这一步（用户先让大厅那句去掉第一句，接着说「提交页那句也改」）。
  // 这一条不认措辞——以后两处一起换词，只改下面那句字面
  assert.equal(REUPLOAD_PLATFORM_NOT_READY_COPY.body, (platform.body ?? '').replace('即可投递', '刷新页面即可补传'), '大厅那句＝提交页那句＋「刷新页面」');
  // 字面锁住：这是改写稿，改动一个词都得是有意的
  assert.equal(REUPLOAD_PLATFORM_NOT_READY_COPY.body, '请联系平台管理员，恢复后刷新页面即可补传。');
  // 下面三条守的是用户要的三件事，不认具体措辞——以后有意换词（比如把「及时」加回来、加个逗号），只改上面那一句字面，这三条不用动：
  // ① 去掉第一句：不再替供应商排除「是不是自己证书的问题」（提到平台自己的加密证书不算）
  assert.doesNotMatch(REUPLOAD_PLATFORM_NOT_READY_COPY.body ?? '', /不是[^。]*证书|证书[^。]*(无关|没问题|没有问题)/, '大厅这句不带第一句');
  // ② 说找谁
  assert.match(REUPLOAD_PLATFORM_NOT_READY_COPY.body ?? '', /联系[^。]*平台管理员/, '说找谁');
  // ③ 「刷新页面」只在大厅说（用户裁定「只加在大厅那一句上」）：大厅页进页面时判一次，平台恢复以后要刷新页面才重新判；
  //    卡片右上角的「刷新」也会重新判（第七批裁定）——按钮也叫「刷新」，这句话两种做法都说得通。
  //    先恢复、再刷新、然后才能补传——「不是让人现在刷新」另有下面那条用例
  assert.match(REUPLOAD_PLATFORM_NOT_READY_COPY.body ?? '', /恢复后[^。]*刷新页面[^。]*补传/, '恢复后刷新页面才能补传');
  assert.ok(!REUPLOAD_PLATFORM_NOT_READY_COPY.goToUkey, '这件事用不着去证书页');
});

test('开标大厅的补传入口遇到「信息取不到」：和提交页同一句，只把「投递」换成「补传」；没有去证书页的按钮', () => {
  const loadFailed = SUBMIT_BLOCK_COPY['load-failed'];
  assert.equal(REUPLOAD_LOAD_FAILED_COPY.title, loadFailed.title.replace('投递', '补传'));
  // 字面也锁住（理由同上一条）
  assert.equal(REUPLOAD_LOAD_FAILED_COPY.title, '无法获取补传所需的信息，请刷新重试');
  assert.equal(REUPLOAD_LOAD_FAILED_COPY.body, loadFailed.body, '提交页这一句只有标题，这里也一样');
  assert.ok(!REUPLOAD_LOAD_FAILED_COPY.goToUkey, '这件事用不着去证书页');
});

test('补传入口在四种情形下把原因说出来：证书已过期、平台暂时收不了、补传要用的信息取不到、取不到供应商身份；就绪、没绑不出提示', () => {
  // 2026-12-03 用户提出：证书有效而平台没有在用的加密证书时，也出置灰的入口并写明原因（此前不出入口、只弹一条接口原话）
  assert.equal(reuploadBlockFor({ kind: 'cert-expired' }), REUPLOAD_CERT_EXPIRED_COPY);
  assert.equal(reuploadBlockFor({ kind: 'platform-not-ready' }), REUPLOAD_PLATFORM_NOT_READY_COPY);
  assert.equal(reuploadBlockFor({ kind: 'load-failed' }), REUPLOAD_LOAD_FAILED_COPY);
  // 2026-12-03 用户裁定：取不到供应商身份时，大厅也出说明条（此前不出入口）
  const identity = reuploadBlockFor({ kind: 'identity-missing' });
  assert.ok(identity, '取得到提示');
  assert.equal(identity.title, SUBMIT_BLOCK_COPY['identity-missing'].title, '与提交页「取不到身份」那一条同一句');
  assert.equal(reuploadBlockFor(judge(BOUND)), null);
  assert.equal(reuploadBlockFor({ kind: 'need-bind' }), null, '没绑不出提示');
  // 逐种情形过一遍：除了没绑，其余都取得到提示、标题不是空的
  for (const kind of ['need-bind', 'cert-expired', 'identity-missing', 'platform-not-ready', 'load-failed'] as const) {
    const block = reuploadBlockFor({ kind });
    if (kind === 'need-bind') assert.equal(block, null, '没绑不出提示');
    else assert.ok(block && block.title.trim(), `${kind} 取得到提示、标题不是空的`);
  }
});

test('开标大厅的补传入口遇到「取不到供应商身份」：用提交页「取不到身份」那一条的标题（只有标题，让人刷新重试）；没有正文、没有去证书页的按钮', () => {
  const submit = SUBMIT_BLOCK_COPY['identity-missing'];
  const reupload = reuploadBlockFor({ kind: 'identity-missing' });
  assert.ok(reupload, '取得到提示');
  assert.equal(reupload.title, submit.title, '与提交页那一条同一句');
  // 字面也锁住：两处各改各的、悄悄走样时它照样成立
  assert.equal(reupload.title, '供应商身份信息加载失败，请刷新重试');
  assert.ok(!reupload.body, '只有标题：这件事不谈证书，除了刷新也没有别的做法');
  assert.ok(!reupload.goToUkey, '没有去证书页的按钮');
  // 提交页那一条也只有标题——大厅这句取的是它的标题，它多出正文时两处说的话就对不上了。
  // （这一条以前没有用例管：给它加一段正文，全量用例照样绿——评审第五批的建议，先写成变异体证实过）
  assert.deepEqual(submit, { title: '供应商身份信息加载失败，请刷新重试' }, '提交页「取不到身份」那一句照稿锁住，只有标题');
});

test('其余三种情形不带去证书页的按钮，也不挂「投递前需绑定 CA 证书」那句正文', () => {
  for (const kind of ['identity-missing', 'load-failed', 'platform-not-ready'] as const) {
    const block = SUBMIT_BLOCK_COPY[kind];
    assert.ok(!block.goToUkey, `${kind} 不出「前往证书页」的按钮`);
    assert.doesNotMatch(block.body ?? '', /绑定/, `${kind} 的正文不谈绑定`);
  }
});

test('提交页上平台侧的情形不让人刷新（刷新解决不了）；大厅那半句「刷新页面」只说在「恢复后」——不是让人现在刷新。取不到信息的情形才让人刷新', () => {
  const submit = SUBMIT_BLOCK_COPY['platform-not-ready'];
  assert.match(submit.body ?? '', /联系平台管理员/);
  assert.doesNotMatch(submit.title + (submit.body ?? ''), /刷新/, '提交页这句话不让人刷新');
  // 只认先后，不认措辞：「恢复后」前面有没有「平台」、后面有没有逗号都不管，只要「刷新页面」排在「恢复后」之后、「补传」之前
  const hall = REUPLOAD_PLATFORM_NOT_READY_COPY.body ?? '';
  const cut = hall.indexOf('恢复后');
  assert.ok(cut >= 0, '大厅这句说了「恢复后」');
  assert.doesNotMatch(hall.slice(0, cut), /刷新/, '现在刷新没有用：那半句不在前面');
  assert.match(hall.slice(cut), /^恢复后[^。]*刷新页面[^。]*补传。$/, '先恢复、再刷新页面、然后才能补传');
  for (const kind of ['identity-missing', 'load-failed'] as const) {
    assert.match(SUBMIT_BLOCK_COPY[kind].title, /刷新/);
  }
});

test('「平台暂时收不了」这句话在提交页（2026-12-03 用户裁定「提交页那句也改」）：和大厅同一句写法——去掉第一句，只说找谁、平台恢复以后就能投；不让人刷新', () => {
  // 大厅那句先按「去掉第一句并优化精简」改了，用户接着说「提交页那句也改」——照同样的写法：不带「不是贵司证书的问题」
  // （标题已经在说平台的事），不说「及时」、不重复「平台」。提交页是表单，不带「刷新页面」（第五批用户裁定只加在大厅那句）
  const block = SUBMIT_BLOCK_COPY['platform-not-ready'];
  assert.equal(block.title, '平台暂时无法接收投递文件');
  // 字面锁住：这是改写稿，改动一个词都得是有意的
  assert.equal(block.body, '请联系平台管理员，恢复后即可投递。');
  // 下面三条守的是用户要的三件事，不认具体措辞（与大厅那条用例同样的三条）
  assert.doesNotMatch(block.body ?? '', /不是[^。]*证书|证书[^。]*(无关|没问题|没有问题)/, '不带第一句');
  assert.match(block.body ?? '', /联系[^。]*平台管理员/, '说找谁');
  assert.match(block.body ?? '', /恢复后[^。]*投递/, '恢复以后就能投');
  assert.ok(!block.goToUkey, '不带去证书页的按钮');
});

test('文案里没有内部说法（版本、通道、开关、字段、产品名）', () => {
  // 情形从文案表本身取：以后新增一种情形自动纳管（这次就漏过「证书已过期」那一种）
  const kinds = Object.keys(SUBMIT_BLOCK_COPY);
  assert.equal(kinds.length, 5, '五种不能投的情形都有文案');
  // 逐项取：少一种就取不到，不会因为表是空的而空过
  const all = kinds.map((kind) => {
    const block = (SUBMIT_BLOCK_COPY as Record<string, { title: string; body?: string }>)[kind];
    assert.ok(block, `${kind} 有文案`);
    return block.title + (block.body ?? '');
  }).join('\n')
    // 开标大厅补传入口那几句不在这张表里，单独带上（这张表漏过「证书已过期」那一次的教训）。
    // 逐种情形从取提示的函数里取：大厅多配一种情形，这里自动跟着查
    + '\n' + kinds
      .map((kind) => reuploadBlockFor({ kind: kind as SubmitBlockKind }))
      .filter((block): block is SubmitBlock => block !== null)
      .map((block) => block.title + (block.body ?? '')).join('\n');
  assert.doesNotMatch(all, /新版|旧版|通道|尚未开放|能力查询|SCCA|四川CA|dual|v2|v3|P7|开关|信封|字段|接口/);
});

// ── 绑定判据：四个入口共用 ──

test('绑定判据：平台认它是 CA 证书绑定才算，其余一律不算', () => {
  assert.equal(getActiveCaBinding(BOUND), BOUND.activeBinding);
  assert.equal(getActiveCaBinding(UNBOUND), null);
  assert.equal(getActiveCaBinding({ ...BOUND, provider: 'none' }), null);
  assert.equal(getActiveCaBinding({ ...BOUND, activeBinding: { ...BOUND.activeBinding, kind: 'legacy' } }), null);
  assert.equal(getActiveCaBinding({ ...BOUND, activeBinding: null }), null);
  assert.equal(getActiveCaBinding(null), null);
  assert.equal(getActiveCaBinding(undefined), null);
});

test('签名证书指纹：有才给，缺了或不是字符串给 null', () => {
  assert.equal(getSigningCertFingerprint(BOUND.activeBinding), 'e8543a48');
  assert.equal(getSigningCertFingerprint({ ...BOUND.activeBinding, signingCert: null }), null);
  assert.equal(getSigningCertFingerprint({ ...BOUND.activeBinding, signingCert: { ...BOUND.activeBinding.signingCert, sha256Fingerprint: 42 } }), null);
  assert.equal(getSigningCertFingerprint(null), null);
});

test('签名证书过没过期：失效时间不晚于现在就算（接口的闸也是这么比的）；没有失效时间、不是字符串、读不出来都不算', () => {
  assert.equal(isSigningCertExpired(BOUND.activeBinding, VALID_UNTIL), true);
  assert.equal(isSigningCertExpired(BOUND.activeBinding, VALID_UNTIL - 1), false);
  assert.equal(isSigningCertExpired(BOUND.activeBinding, VALID_UNTIL + 365 * 86400_000), true);
  assert.equal(isSigningCertExpired(null, NOW), false);
  assert.equal(isSigningCertExpired(UNBOUND.activeBinding, NOW), false);
  assert.equal(isSigningCertExpired({ ...BOUND.activeBinding, signingCert: null }, NOW), false);
  assert.equal(isSigningCertExpired({ ...BOUND.activeBinding, signingCert: { notAfter: '不是时间' } }, NOW), false);
  assert.equal(isSigningCertExpired({ ...BOUND.activeBinding, signingCert: { notAfter: 20271016 } }, NOW), false);
  assert.equal(isSigningCertExpired({ ...BOUND.activeBinding, signingCert: { notAfter: '' } }, NOW), false);
});

test('提交页的判定用共用的「过没过期」判据，不自己读失效时间', () => {
  const readiness = codeOf(read('../submit-readiness.ts'));
  assert.equal(count(readiness, 'isSigningCertExpired('), 1, '判定函数里只有这一处调用');
  assert.doesNotMatch(readiness, /notAfter/, '失效时间怎么读、怎么比，只在 ca-binding 里写一遍');
});

/** 「自己判 provider / kind」的旧写法——肯定、否定两种写法都算 */
const OWN_PROVIDER_CHECK = /provider\s*[!=]==\s*["']scca["']/;
const OWN_KIND_CHECK = /\.kind\s*[!=]==\s*["']ca["']/;

test('「不再自己判」的两条正则：肯定、否定两种写法都拦，正常取值不误伤', () => {
  // 评审发现：原正则只拦了否定写法，绑定向导旧代码里的「kind === 'ca'」能通过
  const oldWizardLine = "if (caps?.provider === 'scca' && caps?.activeBinding?.kind === 'ca') {";
  assert.match(oldWizardLine, OWN_PROVIDER_CHECK);
  assert.match(oldWizardLine, OWN_KIND_CHECK);
  assert.match("if (binding.kind !== 'ca') return;", OWN_KIND_CHECK);
  assert.match("if (caps?.provider !== 'scca') return;", OWN_PROVIDER_CHECK);
  for (const fine of ['const binding = getActiveCaBinding(caps);', 'const single = rows.length === 1;']) {
    assert.doesNotMatch(fine, OWN_PROVIDER_CHECK);
    assert.doesNotMatch(fine, OWN_KIND_CHECK);
  }
});

test('绑定向导、U盾页从这个模块取判据，不再各自读字段；提交页、补传卡经判定函数用同一个判据', () => {
  const uses: Array<[string, number]> = [
    ['../../components/ca-binding-wizard.tsx', 1],
    ['../../app/(main)/profile/ukey/page.tsx', 1],
  ];
  for (const [file, n] of uses) {
    const code = codeOf(read(file));
    assert.equal(count(code, 'getActiveCaBinding('), n, `${file} 用共用判据 ${n} 处`);
    // 旧写法：各页面自己拼「provider 是 scca 且 kind 是 ca」/「kind 是 ca 且指纹是字符串」
    assert.doesNotMatch(code, OWN_PROVIDER_CHECK, `${file} 不再自己判 provider`);
    assert.doesNotMatch(code, OWN_KIND_CHECK, `${file} 不再自己判 kind`);
  }
  const page = codeOf(read('../../app/(main)/bids/[id]/submit/page.tsx'));
  assert.equal(count(page, 'judgeSubmitReadiness('), 1, '提交页只有一处判定');
  const card = codeOf(read('../../components/ca-bid-reupload-card.tsx'));
  assert.equal(count(card, 'judgeSubmitReadiness('), 1, '补传卡只有一处判定');
  assert.equal(count(card, 'getActiveCaBinding('), 0, '补传卡不再自己取绑定');
  assert.equal(count(card, 'getSigningCertFingerprint('), 0, '补传卡不再自己取指纹');
  assert.doesNotMatch(card, OWN_PROVIDER_CHECK, '补传卡不再自己判 provider');
  assert.doesNotMatch(card, OWN_KIND_CHECK, '补传卡不再自己判 kind');
  assert.equal(count(read('../submit-readiness.ts'), 'getActiveCaBinding('), 1, '判定函数自己用共用判据（声明之外只有这一处调用）');
});

// ── 「不能投标」的原因 ──

test('过了截止时间：标题说出截止时间和后果（按采购方式取词）', () => {
  const project = { stage: 'SUBMIT', deadline: '2025-09-28T07:50:00.000Z' };
  const title = cannotSubmitTitle(project, new Date('2026-12-02T02:00:00.000Z').getTime());
  assert.match(title, /^投标截止时间已过（\d{4}年\d{2}月\d{2}日 \d{2}:\d{2}），不能再投递响应文件$/);
  // 与同一页上方「投标截止：…」提示同一个时间格式（页面本地时区）
  assert.equal(title, `投标截止时间已过（${formatLocal('2025-09-28T07:50:00.000Z')}），不能再投递响应文件`);
  const tenderTitle = cannotSubmitTitle({ ...project, procurementMethod: '公开招标' }, new Date('2026-12-02T02:00:00.000Z').getTime());
  assert.equal(tenderTitle, `投标截止时间已过（${formatLocal('2025-09-28T07:50:00.000Z')}），不能再投递标书`);
});

test('截止那一刻起就算过；截止之前不算', () => {
  const at = new Date('2025-09-28T07:50:00.000Z').getTime();
  const project = { stage: 'SUBMIT', deadline: '2025-09-28T07:50:00.000Z' };
  assert.match(cannotSubmitTitle(project, at), /^投标截止时间已过/);
  assert.equal(cannotSubmitTitle(project, at - 1), '该项目当前不在投标阶段，不能投递响应文件');
  assert.equal(cannotSubmitTitle({ ...project, procurementMethod: '邀请招标' }, at - 1), '该项目当前不在投标阶段，不能投递标书');
});

test('没到截止时间、没有截止时间或截止时间读不出来：说「不在投标阶段」，不编时间', () => {
  assert.equal(cannotSubmitTitle({ stage: 'OPENING', deadline: '2099-01-01T00:00:00.000Z' }, 0), '该项目当前不在投标阶段，不能投递响应文件');
  assert.equal(cannotSubmitTitle({ stage: 'SUBMIT' }, 0), '该项目当前不在投标阶段，不能投递响应文件');
  assert.equal(cannotSubmitTitle({ stage: 'SUBMIT', deadline: '不是时间' }, 0), '该项目当前不在投标阶段，不能投递响应文件');
  assert.equal(cannotSubmitTitle(null, 0), '该项目当前不在投标阶段，不能投递响应文件');
});

/** 页面上方截止提醒的格式：YYYY年MM月DD日 HH:mm，按运行环境的本地时区 */
function formatLocal(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}年${p(d.getMonth() + 1)}月${p(d.getDate())}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ── 页面接线 ──

const submitPage = codeOf(read('../../app/(main)/bids/[id]/submit/page.tsx'));

test('提交页不再按「可投递方式」判，旧句子已删', () => {
  assert.equal(count(submitPage, 'allowedEnvelopeVersions'), 0, '不再读「可投递方式」');
  assert.doesNotMatch(submitPage, /尚未开放|CA 能力查询|投递前需绑定 CA 证书/, '旧句子删干净');
});

test('提交页：平台加密证书那一次读取静默——原因由页面自己的提示说，不另外弹接口原话', () => {
  assert.equal(count(submitPage, 'supplierApi.getAdminCert({ silent: true })'), 1);
  assert.equal(count(submitPage, 'getAdminCert('), 1, '页面只读这一次');
});

test('提交页：提示条的标题、正文、按钮都取自判定结果，不再对所有原因挂同一句正文', () => {
  assert.ok(submitPage.includes('title={sccaReason.title}'), '标题取自判定结果');
  assert.ok(submitPage.includes('{sccaReason.body && ('), '有正文才出正文');
  assert.ok(submitPage.includes('<span>{sccaReason.body}</span>'), '正文取自判定结果');
  assert.ok(
    submitPage.includes('{sccaReason.goToUkey && <SpButton variant="xs" onClick={() => router.push("/profile/ukey")}>{sccaReason.goToUkey}</SpButton>}'),
    '按钮出不出、叫什么，都取自判定结果',
  );
  assert.equal(count(submitPage, 'sccaNeedBind'), 0, '单独的「要绑定」标记已并入判定结果');
});

test('提交页：判证书过没过期用的是服务器时间（本机时钟不对时截止时间都不信，证书有效期同理）', () => {
  assert.ok(submitPage.includes('judgeSubmitReadiness({ caps, status, adminCert, nowMs: serverNowMs() })'), '把服务器时间传进判定');
  assert.equal(count(submitPage, 'serverNowMs()'), 4, '服务器时间用在四个地方：截止判断的初值、时钟同步后的刷新、定时刷新、证书有效期判定');
});

test('提交页：U盾环境查询仍是共用加载段的最后一步（接口返回后不再自动丢掉判定结果）', () => {
  assert.equal(count(submitPage, 'await loadSccaContext();'), 1);
  assert.equal(count(submitPage, 'submitBlockFor('), 1, '判定结果转成提示，只在这一处');
});

test('提交页：身份那一次读取单独接住——读取失败时也说「供应商身份信息加载失败，请刷新重试」，不落进「无法获取投递所需的信息」那句兜底', () => {
  // 2026-12-03 用户裁定「提交页在身份读取失败时说的统一」。此前那一次读取没有接住：断网时抛出来、落进下面的 catch，
  // 说的是兜底那句；大厅同一种故障说的是另一句（那时是「供应商身份信息获取失败」，第八批改成现在这句）。现在与大厅同一个做法——接住，交给判定按「取不到身份」说
  const caught = 'supplierApi.getStatus().catch((e: unknown) => e),';
  assert.equal(count(submitPage, caught), 1, '身份读取失败不抛出去，交给判定');
  assert.equal(count(submitPage, 'supplierApi.getStatus()'), 1, '页面只读这一次身份');
  // 只接住身份这一次，不把整段都吞掉：能力接口读不到（等于不知道绑没绑）照旧落进兜底分支，说「无法获取投递所需的信息」
  assert.equal(count(submitPage, 'supplierApi.caCapabilities(),'), 1);
  assert.equal(count(submitPage, 'supplierApi.caCapabilities().catch('), 0, '能力接口那一次读取不接住');
  // 判定：读取失败时交进去的是抛出来的错误对象——与「回 200 但没有编号」是同一种情形、同一句话
  const failed = judge(BOUND, new Error('网络异常'));
  assert.equal(failed.kind, 'identity-missing');
  assert.equal(submitBlockFor(failed), SUBMIT_BLOCK_COPY['identity-missing']);
  assert.equal(SUBMIT_BLOCK_COPY['identity-missing'].title, '供应商身份信息加载失败，请刷新重试');
  assert.notEqual(SUBMIT_BLOCK_COPY['identity-missing'].title, SUBMIT_BLOCK_COPY['load-failed'].title, '不是兜底那句');
});

test('「取不到供应商身份」这一句与外壳提示条用同一个词：同一个故障，两处都说「加载失败」', () => {
  // 2026-12-03 用户同意第八批建议。读不到身份时，外壳提示条（顶在内容区上方）说的是「供应商身份信息加载失败，部分入口暂时隐藏。」，
  // 提交页、开标大厅补传入口的说明条却说「供应商身份信息获取失败」——同一屏、同一个故障，两个词。
  // 门户里读数据失败一律说「加载失败」（各页面的「数据加载失败」），这一句跟它一致：说明条以外壳那半句开头。
  // 两边各自改了字，这条都会红——只锁提交页的字面，外壳那边改成别的词这里不会知道
  const shell = codeOf(read('../../components/shell/app-shell.tsx'));
  // 按「一个 span、文字以『供应商身份信息』开头」找。样式类带不带、样式里有没有比较符、文字是不是另起一行，都不管——
  // 这些是无害的写法变化，不该让这条用例红（2026-12-03 两轮评审都指出过）。
  // 外壳里每一处都看、不止第一处：以后在别处（比如窄屏的抽屉里）再写一条提示条，也得是这半句
  const heads = [...shell.matchAll(/<span(?:[^>{]|\{[^}]*\})*>\s*(供应商身份信息[^<]*)<\/span>/g)]
    .map((match) => match[1].trim().split(/[，。！；]/)[0]);
  assert.ok(heads.length > 0, '外壳提示条那一句没找到（按「<span …>供应商身份信息…</span>」找的；提示条改了写法就同步改这条用例）');
  for (const head of heads) {
    assert.equal(head, '供应商身份信息加载失败', '外壳每一处提示条的那半句都照稿');
  }
  const title = SUBMIT_BLOCK_COPY['identity-missing'].title;
  assert.ok(heads.every((head) => title.startsWith(`${head}，`)), `说明条以外壳那半句开头：${title}／外壳：${heads.join('；')}`);
  assert.doesNotMatch(title, /获取失败/, '不再说「获取失败」');
  assert.equal(reuploadBlockFor({ kind: 'identity-missing' })?.title, title, '开标大厅补传入口与提交页同一句');
});

test('提交页：重新检查证书环境时，上一次的结论（就绪的四样东西、提示条）先一并清掉，不会新旧并存', () => {
  const start = submitPage.indexOf('async function loadSccaContext() {');
  assert.ok(start >= 0, '页面有这个函数');
  // 只看函数开头：两次清空必须出现在任何接口调用之前
  const head = submitPage.slice(start, submitPage.indexOf('await Promise.all', start));
  assert.ok(head.includes('setSccaCtx(null);'), '先清掉上一次的就绪结果');
  assert.ok(head.includes('setSccaReason(null);'), '先清掉上一次的提示');
});

test('提交页：证书页入口只有「证书与U盾」一处路径', () => {
  assert.equal(count(submitPage, 'router.push("/profile/ukey")'), 1, '去证书页的跳转只有一处');
});

test('提交页：「不能投标」的标题说出原因（截止已过／不在投标阶段）', () => {
  assert.ok(submitPage.includes('cannotSubmitTitle('), '标题经 cannotSubmitTitle');
  assert.doesNotMatch(submitPage, /"该项目当前不可投标"/, '不再说没头没尾的「不可投标」');
});

// ── 页面叫法 ──

test('这一页在门户里只有一个名字：没有哪里把它叫「U盾管理」（菜单、工作台、页面标题、提示一律「证书与U盾」）', () => {
  // 只认「当作名字用」的写法（带引号或书名号）——「数字证书与 U盾 管理」这类描述不算名字
  const asName = /「U盾管理」|["'`]U盾管理["'`]/;
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      const full = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(full);
      else if (/\.(tsx?|css)$/.test(entry.name) && asName.test(codeOf(readFileSync(full, 'utf8')))) {
        hits.push(full.slice(full.indexOf('/src/') + 1));
      }
    }
  };
  walk(fileURLToPath(new URL('../../', import.meta.url)));
  assert.deepEqual(hits.sort(), []);
});
