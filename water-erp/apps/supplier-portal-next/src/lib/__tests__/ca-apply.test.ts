/**
 * 四川CA 在线办证入口（2026-12-18）。网址、文案、出不出提示的判定是纯函数，按行为测；
 * 绑定向导怎么接，用读源码守（任务 3 追加在本文件后半）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APPLY_GUIDE, RENEW_HINT, SCCA_APPLY_URL, SCCA_HELPER_DOWNLOAD_URL, applyHintFor } from '../ca-apply';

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
