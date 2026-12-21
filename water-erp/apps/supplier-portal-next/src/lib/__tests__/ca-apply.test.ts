/**
 * 四川CA 在线办证入口（2026-12-18）。网址、文案、出不出提示的判定是纯函数，按行为测；
 * 绑定向导怎么接，用读源码守（任务 3 追加在本文件后半）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APPLY_GUIDE, RENEW_HINT, SCCA_APPLY_URL, SCCA_HELPER_DOWNLOAD_URL, applyHintFor } from '../ca-apply';
import { readFileSync } from 'node:fs';
import { stripComments } from './helpers/strip-comments';

/** 技术细节：地址、端口——不该出现在给使用者看的句子里 */
const TECHNICAL = /wss|ws:\/\/|https?:\/\/|localhost|\d{4,5}\b|端口/i;
const NONE = { loading: false, bound: false, expired: false };

test('网址：办证与证书助手下载都是蜀水云采专属入口，专属标记原样带着', () => {
  assert.equal(SCCA_APPLY_URL, 'https://bss.scca.com.cn:8092/?p=SSYC#/');
  assert.equal(SCCA_HELPER_DOWNLOAD_URL, 'https://bss.scca.com.cn:8092/?p=SSYC#/download-center');
});

test('文案：字面钉住（设计 §5.2、§5.3）', () => {
  assert.equal(APPLY_GUIDE.title, '还没有U盾？');
  // 两句合并成一段（2026-12-21 用户裁定「合并到一排」）：为什么办、办完之后要做什么连成一句，字段只剩 lead
  assert.equal(APPLY_GUIDE.lead, '投标须使用四川CA签发的CA证书（存于U盾）。尚未办理的，请先在线办理；办理完成后，打开证书助手、插入U盾，再返回本页绑定。');
  assert.equal(APPLY_GUIDE.applyLabel, '前往四川CA在线办理');
  assert.equal(APPLY_GUIDE.helperLabel, '证书助手下载');
  assert.equal(RENEW_HINT.text, '请先到四川CA办理「证书更新」，拿到新证书后回到本页点「更换证书（换绑）」。');
  assert.equal(RENEW_HINT.linkLabel, '前往四川CA在线办理');
});

test('文案：不带技术细节；「U盾」「CA证书」按术语基线不带空格', () => {
  const sentences = [APPLY_GUIDE.title, APPLY_GUIDE.lead, APPLY_GUIDE.applyLabel, APPLY_GUIDE.helperLabel, RENEW_HINT.text, RENEW_HINT.linkLabel];
  for (const s of sentences) {
    assert.doesNotMatch(s, TECHNICAL, s);
    assert.doesNotMatch(s, /U 盾|CA 证书/, s);
  }
});

test('判定：没绑定、刚进页面或绑定失败时出办理指引', () => {
  assert.equal(applyHintFor({ ...NONE, step: 'idle' }), 'guide');
  assert.equal(applyHintFor({ ...NONE, step: 'failed' }), 'guide');
});

test('判定：办绑定的过程中、取消绑定成功那一步不出指引；绑定状态没取到之前也不出', () => {
  const steps = ['reauth', 'probing', 'select-cert', 'challenge', 'awaiting-pin', 'submitting', 'success', 'unbound', 'unbind', 'revoking'];
  for (const step of steps) assert.equal(applyHintFor({ ...NONE, step }), 'none', step);
  for (const step of ['idle', 'failed']) assert.equal(applyHintFor({ ...NONE, loading: true, step }), 'none', step);
});

test('判定：已绑定且证书过期时出换发提示；确认取消、提交取消的那两步不出来挡路', () => {
  const expired = { ...NONE, bound: true, expired: true };
  for (const step of ['idle', 'failed', 'reauth', 'probing']) assert.equal(applyHintFor({ ...expired, step }), 'renew', step);
  for (const step of ['unbind', 'revoking']) assert.equal(applyHintFor({ ...expired, step }), 'none', step);
  assert.equal(applyHintFor({ ...expired, loading: true, step: 'idle' }), 'none');
});

test('判定：证书有效时什么都不出（用户裁定：证书有效时不放换发链接）', () => {
  for (const step of ['idle', 'failed', 'reauth', 'unbind']) {
    assert.equal(applyHintFor({ ...NONE, bound: true, expired: false, step }), 'none', step);
  }
});

// ── 绑定向导怎么接 ──

const codeOf = (src: string) => stripComments(src, { keepLines: false });
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
const wizard = codeOf(read('../../components/ca-binding-wizard.tsx'));
const GUIDE_LINE = "{hint === 'guide' && <CaApplyGuide />}";
const RENEW_LINE = "{hint === 'renew' && <CaRenewHint />}";

test('绑定向导：出不出提示由判定函数定；两个提示各只出现一处；网址不写进向导', () => {
  assert.ok(wizard.includes('const hint = applyHintFor({ loading: loadingBound, bound: !!bound, expired: !!boundView?.expired, step });'), '绑定状态、过没过期、在哪一步都交给判定');
  assert.equal(count(wizard, '<CaApplyGuide'), 1);
  assert.equal(count(wizard, '<CaRenewHint'), 1);
  assert.ok(wizard.includes(GUIDE_LINE) && wizard.includes(RENEW_LINE));
  assert.doesNotMatch(wizard, /https?:\/\//);
});

const PANEL_HEAD = '<div className="mb-3 flex flex-wrap items-center gap-x-2.5 gap-y-2">';
/** 面板头里图标井与标题块包成的一组：窄屏下标题块照旧排在图标右边，不会掉到图标下面 */
const HEAD_GROUP = '<div className="flex items-center gap-2.5">';
const SUBTITLE_END = '——绑定后可用 CA 证书登录</div>';
const LOADING_LINE = '{loadingBound && <div className="py-2 text-sm text-[var(--fg-2)]">查询绑定状态…</div>}';

test('绑定向导：「还没有U盾？」挂在面板头里、排在最后；面板头是会换行的弹性容器，它才靠得到最右侧', () => {
  const head = wizard.indexOf(PANEL_HEAD);
  const subtitle = wizard.indexOf(SUBTITLE_END);
  const guide = wizard.indexOf(GUIDE_LINE);
  const loading = wizard.indexOf(LOADING_LINE);
  assert.ok(0 <= head && head < subtitle && subtitle < guide && guide < loading, '顺序：面板头 → 标题与副标题 → 「还没有U盾？」 → 查询绑定状态那一行');
  assert.ok(wizard.slice(head + PANEL_HEAD.length).trimStart().startsWith(HEAD_GROUP), '面板头的头一样东西是「图标井加标题块」那一组');
  // 窄屏收缩（2026-12-21 走查在 390/600 宽抓到）：面板头一换行，弹性收缩会把图标井挤窄到 18 像素。
  // 图标井不收缩（shrink-0）；标题块可以换行（min-w-0），缺口由它自己吸收，不把图标井挤窄
  assert.ok(wizard.includes('<span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] bg-[var(--brand-soft)] text-[var(--brand)]">'), '图标井要带 shrink-0，不随面板头收缩');
  assert.ok(wizard.includes('<div className="min-w-0">'), '标题块要带 min-w-0，字能换行、不推挤别的');
  // 开关与展开的内容直接排在面板头里、排在最后：它后面紧跟的就是面板头的收尾
  assert.equal(wizard.slice(guide + GUIDE_LINE.length, loading).trim(), '</div>');
});

test('绑定向导：「还没有U盾？」露着的时候，它和「开始绑定」之间只有「已取消绑定」那一步（只有字）；绑定失败的报错在面板头下面', () => {
  const guide = wizard.indexOf(GUIDE_LINE);
  const failedStep = wizard.indexOf("{step === 'failed' && (");
  const boundBox = wizard.indexOf('{boundView && bound && (');
  const unboundStep = wizard.indexOf("step === 'unbound' && (");
  const bindButton = wizard.indexOf("{!loadingBound && !bound && (step === 'idle' || step === 'unbound') && (");
  // 源码里的先后：面板头 → 已绑定框 → 已取消绑定那一步 → 「开始绑定」 → 绑定失败那一块（最后）
  assert.ok(guide < boundBox && boundBox < unboundStep && unboundStep < bindButton && bindButton < failedStep, '顺序：面板头里的「还没有U盾？」 → 已绑定框 → 已取消绑定那一步 → 「开始绑定」 → 绑定失败的报错');
  // 绑定失败时报错出在面板头下面（那一步别的块都不渲染）：探测不到 U盾 的人不用改报错那句话就能看到入口
  // 已绑定框带着「更换证书」「取消绑定」两个按钮，但它以「已绑定」为条件——「还没有U盾？」露着的时候（没绑定）它不渲染；
  // 「已取消绑定」那一步只有字
  const unboundBlock = wizard.slice(unboundStep, bindButton);
  assert.ok(!/<button|<input|<a /.test(unboundBlock), unboundBlock);
});

test('判定：检测到已绑定，「还没有U盾？」就不出——证书过没过期都不出，过期的出的是换发提示', () => {
  const steps = ['idle', 'failed', 'reauth', 'probing', 'select-cert', 'challenge', 'awaiting-pin', 'submitting', 'success', 'unbind', 'revoking', 'unbound'];
  for (const step of steps) {
    for (const expired of [false, true]) {
      assert.notEqual(applyHintFor({ ...NONE, bound: true, expired, step }), 'guide', `${step}·${expired ? '证书过期' : '证书有效'}`);
    }
  }
  assert.equal(applyHintFor({ ...NONE, bound: true, expired: true, step: 'idle' }), 'renew');
});

test('绑定向导：换发提示在过期的已绑定框里，标题之下、两个按钮之上', () => {
  const box = wizard.slice(wizard.indexOf('{boundView && bound && ('), wizard.indexOf("step === 'unbound' && ("));
  const at = box.indexOf(RENEW_LINE);
  assert.ok(at >= 0, '提示在已绑定框里');
  assert.ok(box.indexOf('{boundView.title}') < at && at < box.indexOf('{!unbinding && ('), '顺序：标题 → 提示 → 两个按钮');
});
