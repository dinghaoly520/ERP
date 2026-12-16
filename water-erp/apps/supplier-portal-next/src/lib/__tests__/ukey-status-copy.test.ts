/**
 * 「证书与U盾」页顶部那排卡上的文字（2026-12-02，本地票 136k 第二批）。
 *
 * 卡上的副行回答看这页的人的问题——这个状态对我意味着什么、我要做什么。此前：
 * 「本机连接」在线时副行写的是连接地址，检测中就在叫人打开证书助手；
 * 「绑定状态」已绑时副行写的是修订号，证书过期了还是绿色的「已绑定」；
 * 没绑时两张证书卡写「未提供」。
 * 同一页下面绑定向导在已绑定时出的那块面板也算：证书过期了还用绿色的「已绑定 CA 证书」配一个已经过去的
 * 「有效期至」，与上面黄色的「证书已过期，请换绑新证书」对着说。
 * 文字是纯函数，按行为测；页面接线用读源码断言守。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import dayjs from 'dayjs';
import { boundPanel, bindingStatusCard, certValidityText, connectionSub } from '../ukey-status-copy';
import { stripComments } from './helpers/strip-comments';
/** 去掉注释：共用的那一份，紧凑输出（注释占的行一并去掉）——这个文件按代码片段数、不报行号；统一前读到的就是这种输出 */
const codeOf = (src: string) => stripComments(src, { keepLines: false });

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

/** 技术细节：地址、端口、修订号、接口字段名——这些不该出现在卡上 */
const TECHNICAL = /wss|ws:\/\/|https?:\/\/|localhost|\d{4,5}\b|端口|修订|revision|provider|credential/i;

/** 已绑定 CA 证书、证书有效（照 2026-12-02 实测的接口返回形状） */
const BOUND = {
  provider: 'scca',
  activeBinding: {
    id: 'bind-1', kind: 'ca',
    signingCert: { serialHex: '3bf7e28c', notAfter: '2027-10-16T07:41:32.000Z', sha256Fingerprint: 'e8543a48' },
    encryptionCert: { serialHex: '37bf4bfd', notAfter: '2027-10-16T07:41:32.000Z' },
  },
};
/** 没绑证书 */
const UNBOUND = { provider: 'none', activeBinding: null };
/** 已绑定，但签名证书已经过了有效期 */
const EXPIRED_BOUND = {
  ...BOUND,
  activeBinding: { ...BOUND.activeBinding, signingCert: { ...BOUND.activeBinding.signingCert, notAfter: '2026-11-01T00:00:00.000Z' } },
};
const NOW = new Date('2026-12-02T08:00:00.000Z').getTime();
/** 页面上的日期按浏览器本地时区显示，期望值用同一个库按本机时区算——用例在哪个时区跑都一样 */
const localDate = (iso: string) => dayjs(iso).format('YYYY-MM-DD');

// ── 本机连接 ──

test('本机连接：还在检测时不提前下结论（此前检测中就已经在叫人打开证书助手）', () => {
  assert.match(connectionSub(null), /正在检测/);
  assert.doesNotMatch(connectionSub(null), /请打开/);
});

test('本机连接：在线时说接下来能做什么；离线时说该做什么', () => {
  assert.equal(connectionSub(true), '插好 U盾 即可读取证书并签名');
  assert.equal(connectionSub(false), '请打开证书助手并插入 U盾');
});

test('本机连接：在线只说明连上了证书助手——探测不查有没有插 U盾，不能说成已经能读 U盾', () => {
  // 证书助手开着、U盾 没插的时候这一行也会显示
  assert.doesNotMatch(connectionSub(true), /可以读取 U盾|能读取 U盾|已插入|可以签名/);
});

test('本机连接：三种状态各说各的，都不带地址、端口一类技术细节', () => {
  const all = [connectionSub(null), connectionSub(true), connectionSub(false)];
  assert.equal(new Set(all).size, 3);
  for (const text of all) assert.doesNotMatch(text, TECHNICAL, text);
});

// ── 绑定状态 ──

test('绑定状态：没绑——说绑定之后能做什么，不标色；没有接口返回、还是旧的绑定方式，都算没绑', () => {
  const unbound = { sub: '绑定后可用 CA 证书登录与投标' };
  assert.deepEqual(bindingStatusCard(UNBOUND, NOW), unbound);
  assert.deepEqual(bindingStatusCard(null, NOW), unbound);
  assert.deepEqual(bindingStatusCard(undefined, NOW), unbound);
  assert.deepEqual(bindingStatusCard({ ...BOUND, provider: 'none' }, NOW), unbound);
  assert.deepEqual(bindingStatusCard({ ...BOUND, activeBinding: { ...BOUND.activeBinding, kind: 'legacy', signingCert: null } }, NOW), unbound);
});

test('绑定状态：已绑、证书有效——说能用它登录与投标，标绿', () => {
  assert.deepEqual(bindingStatusCard(BOUND, NOW), { sub: '可用 CA 证书登录与投标', tone: 'success' });
});

test('绑定状态：已绑、但证书已过期——副行说过期、请换发新证书后重新绑定，不再标绿（与提交页、接口的说法用同一组词）', () => {
  assert.deepEqual(bindingStatusCard(EXPIRED_BOUND, NOW), { sub: '证书已过期，请换发新证书后重新绑定', tone: 'warning' });
});

test('绑定状态：证书过没过期与提交页同一个判据——失效那一刻起就算过期；没有失效时间不算过期', () => {
  const until = new Date('2027-10-16T07:41:32.000Z').getTime();
  assert.equal(bindingStatusCard(BOUND, until).tone, 'warning');
  assert.equal(bindingStatusCard(BOUND, until - 1).tone, 'success');
  const noExpiry = { ...BOUND, activeBinding: { ...BOUND.activeBinding, signingCert: { sha256Fingerprint: 'e8543a48' } } };
  assert.equal(bindingStatusCard(noExpiry, NOW).tone, 'success');
});

test('绑定状态：三种副行各说各的，都不带修订号一类技术细节', () => {
  const subs = [bindingStatusCard(UNBOUND, NOW).sub, bindingStatusCard(BOUND, NOW).sub, bindingStatusCard(EXPIRED_BOUND, NOW).sub];
  assert.equal(new Set(subs).size, 3);
  for (const sub of subs) assert.doesNotMatch(sub, TECHNICAL, sub);
});

// ── 证书有效期 ──

test('证书有效期：有效时写到哪天、还剩几天', () => {
  assert.deepEqual(certValidityText('2027-10-16T07:41:32.000Z', NOW), { text: `有效期至 ${localDate('2027-10-16T07:41:32.000Z')}（剩 318 天）`, expired: false });
});

test('证书有效期：已过期时说哪天过期，并标出来', () => {
  assert.deepEqual(certValidityText('2026-11-01T00:00:00.000Z', NOW), { text: `已于 ${localDate('2026-11-01T00:00:00.000Z')} 过期`, expired: true });
});

test('证书有效期：失效那一刻起就算过期，与「过没过期」的判据同一口径；之前哪怕只剩不到一天也算还有 1 天', () => {
  const until = new Date('2027-10-16T07:41:32.000Z').getTime();
  assert.deepEqual(certValidityText('2027-10-16T07:41:32.000Z', until), { text: `已于 ${localDate('2027-10-16T07:41:32.000Z')} 过期`, expired: true });
  assert.deepEqual(certValidityText('2027-10-16T07:41:32.000Z', until - 1), { text: `有效期至 ${localDate('2027-10-16T07:41:32.000Z')}（剩 1 天）`, expired: false });
});

test('证书有效期：没绑证书时不说「未提供」——说绑定后显示', () => {
  for (const none of [null, undefined, '']) {
    assert.deepEqual(certValidityText(none, NOW), { text: '绑定后显示', expired: false }, `notAfter=${String(none)}`);
  }
});

test('证书有效期：日期读不出来时不说「剩 NaN 天」', () => {
  assert.deepEqual(certValidityText('不是时间', NOW), { text: '有效期未知', expired: false });
});

// ── 绑定向导的已绑定面板 ──

test('绑定面板：证书有效——绿色的「已绑定 CA 证书」，有效期与上方证书卡同一个写法', () => {
  assert.deepEqual(boundPanel('2027-10-16T07:41:32.000Z', NOW), { expired: false, title: '已绑定 CA 证书', validity: `有效期至 ${localDate('2027-10-16T07:41:32.000Z')}（剩 318 天）` });
});

test('绑定面板：证书已过期——不再写「已绑定 CA 证书」和一个已经过去的「有效期至」，改说过期', () => {
  assert.deepEqual(boundPanel('2026-11-01T00:00:00.000Z', NOW), { expired: true, title: '绑定的证书已过期', validity: `已于 ${localDate('2026-11-01T00:00:00.000Z')} 过期` });
});

test('绑定面板：没有失效时间——照旧不显示有效期，按没过期处理', () => {
  for (const none of [null, undefined, '']) {
    assert.deepEqual(boundPanel(none, NOW), { expired: false, title: '已绑定 CA 证书', validity: null }, `notAfter=${String(none)}`);
  }
});

test('绑定面板：过没过期与上面那张卡同一个判据——失效那一刻起就算过期', () => {
  const until = new Date('2027-10-16T07:41:32.000Z').getTime();
  assert.equal(boundPanel('2027-10-16T07:41:32.000Z', until).expired, true);
  assert.equal(boundPanel('2027-10-16T07:41:32.000Z', until - 1).expired, false);
});

// ── 页面接线 ──

const ukeyPage = codeOf(read('../../app/(main)/profile/ukey/page.tsx'));

test('证书页：那排卡的副行都取自这个模块；页面代码里不再有连接地址、修订号、「未提供」', () => {
  assert.equal(count(ukeyPage, 'connectionSub('), 1, '「本机连接」副行');
  assert.equal(count(ukeyPage, 'bindingCard.sub'), 1, '「绑定状态」副行');
  assert.equal(count(ukeyPage, '{isBound ? "已绑定" : "未绑定"}'), 1, '「绑定状态」数值');
  assert.ok(count(ukeyPage, 'certValidityText(') >= 3, '两张证书卡 + 下方两张证书详情卡');
  assert.doesNotMatch(ukeyPage, /wss:\/\/|修订 v|未提供|caCredentialRevision/, '旧的技术副行删干净');
});

test('证书页：时间取服务器时钟，渲染里不读本机时间——本机系统时间不对时，过没过期照样说得对', () => {
  assert.equal(count(ukeyPage, 'useState(() => serverNowMs())'), 1, '时间存进状态');
  assert.ok(ukeyPage.includes('void syncServerClock().then(() => setNowMs(serverNowMs()));'), '挂载时同步一次服务器时间');
  assert.equal(count(ukeyPage, 'nowMs={nowMs}'), 3, '两张证书详情卡与绑定向导用同一份时间');
  assert.equal(count(ukeyPage, 'bindingStatusCard(caps, nowMs)'), 1, '「绑定状态」也用它');
  assert.doesNotMatch(ukeyPage, /Date\.now\(/, '渲染里不读本机时间');
});

const wizard = codeOf(read('../../components/ca-binding-wizard.tsx'));

test('绑定向导：已绑定面板的标题、颜色、有效期文字由文案模块判，向导里不再写死', () => {
  assert.equal(count(wizard, 'boundPanel(bound.notAfter, nowMs ?? serverNowMs())'), 1, '过没过期、说什么都问文案模块');
  assert.equal(count(wizard, '{boundView.title}'), 1, '标题取判定结果');
  assert.equal(count(wizard, '{boundView.validity ? <> · {boundView.validity}</> : null}'), 1, '有效期文字取判定结果');
  assert.ok(wizard.includes('${boundView.expired ? "bg-[var(--warning-soft)]" : "bg-[var(--success-soft)]"}'), '底色：过期用警示色');
  // 136v：文字换深色 -text 令牌对（原 --success/--warning 作文字白底 3.15/2.55:1）；底色仍是 soft 令牌
  assert.ok(wizard.includes('${boundView.expired ? "text-[var(--warning-text)]" : "text-[var(--success-text)]"}'), '标题色：过期用警示色');
  assert.ok(wizard.includes('{boundView.expired ? <TriangleAlert'), '图标：过期用警示图标');
  assert.doesNotMatch(wizard, /已绑定 CA 证书|有效期至|toLocaleDateString/, '面板上的文字与日期拼法不留在向导里');
});

test('证书页：绑定向导用的是页面那一份服务器时间', () => {
  assert.equal(count(ukeyPage, '<CaBindingWizard onBound={() => { refreshCaps(); }} nowMs={nowMs} />'), 1);
});

test('证书页：「绑定状态」的颜色跟着判定结果走——证书过期时不再标绿', () => {
  // 136v三批：KPI 值是 24px/800 文字，-text 后缀取深色令牌（tone∈success|warning 均有 -text 对）
  assert.ok(ukeyPage.includes('style={bindingCard.tone ? { "--kpi-tone": `var(--${bindingCard.tone}-text)` } as React.CSSProperties : undefined}'));
});

test('证书页：绑没绑仍以共用判据为准——页面直接判一处（数值与「未绑定提示」共用），文案模块也从这个判据取', () => {
  assert.equal(count(ukeyPage, 'getActiveCaBinding('), 1, '页面里直接判绑定只有这一处');
  assert.ok(ukeyPage.includes('const isBound = !!getActiveCaBinding(caps);'), '数值与「未绑定提示」用的是它');
  assert.equal(count(read('../ukey-status-copy.ts'), 'getActiveCaBinding('), 1, '文案模块也从这个判据取');
});
