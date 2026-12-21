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
  assert.equal(APPLY_GUIDE.lead, '投标要用四川CA签发的CA证书，证书在U盾里。还没有的，请先在线办理。');
  assert.equal(APPLY_GUIDE.applyLabel, '前往四川CA在线办理');
  assert.equal(APPLY_GUIDE.helperLabel, '证书助手下载');
  assert.equal(APPLY_GUIDE.next, '拿到U盾后：打开证书助手、插入U盾，再回到本页绑定。');
  assert.equal(RENEW_HINT.text, '请先到四川CA办理「证书更新」，拿到新证书后回到本页点「更换证书（换绑）」。');
  assert.equal(RENEW_HINT.linkLabel, '前往四川CA在线办理');
});

test('文案：不带技术细节；「U盾」「CA证书」按术语基线不带空格', () => {
  const sentences = [APPLY_GUIDE.title, APPLY_GUIDE.lead, APPLY_GUIDE.applyLabel, APPLY_GUIDE.helperLabel, APPLY_GUIDE.next, RENEW_HINT.text, RENEW_HINT.linkLabel];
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

test('绑定向导：办理指引在已绑定框之后、「开始绑定」上面；它与「开始绑定」之间只有「已取消绑定」那一步', () => {
  const boundBox = wizard.indexOf('{boundView && bound && (');
  const guide = wizard.indexOf(GUIDE_LINE);
  const unboundStep = wizard.indexOf("step === 'unbound' && (");
  const bindButton = wizard.indexOf("{!loadingBound && !bound && (step === 'idle' || step === 'unbound') && (");
  assert.ok(0 <= boundBox && boundBox < guide && guide < unboundStep && unboundStep < bindButton, '顺序：已绑定框 → 办理指引 → 已取消绑定那一步 → 「开始绑定」');
  const between = wizard.slice(guide + GUIDE_LINE.length, bindButton);
  assert.ok(!/<button|<input|<a /.test(between), between);
  // 绑定失败时报错出在指引下面：探测不到 U盾 的人不用改报错那句话就能看到入口
  assert.ok(guide < wizard.indexOf("{step === 'failed' && ("), '报错在指引下面');
});

test('绑定向导：换发提示在过期的已绑定框里，标题之下、两个按钮之上', () => {
  const box = wizard.slice(wizard.indexOf('{boundView && bound && ('), wizard.indexOf("step === 'unbound' && ("));
  const at = box.indexOf(RENEW_LINE);
  assert.ok(at >= 0, '提示在已绑定框里');
  assert.ok(box.indexOf('{boundView.title}') < at && at < box.indexOf('{!unbinding && ('), '顺序：标题 → 提示 → 两个按钮');
});
