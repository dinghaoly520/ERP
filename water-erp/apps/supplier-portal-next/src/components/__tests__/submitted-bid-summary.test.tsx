/**
 * 已提交标书只读摘要（禅道 #136）：直接提交时报价、工期、质量承诺随标书加密，投递行上没有
 * 这三项文字——提交页此前在已提交状态仍渲染一张空的禁用表单。现改为只读摘要。
 * 夹具取真实形态（本机库一条已提交行的信封结构）：files 以角色为键、每项带 plainBytes；
 * 回执编号由读投递记录的接口并入。时间断言与组件用同一进程时区格式化，不写死钟点。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import dayjs from 'dayjs';
import {
  SubmittedBidSummary, summarizeSubmittedFiles, isSealedSubmission, intentGateBlocks,
} from '../submitted-bid-summary';
import type { SubmittedBidRecord } from '../submitted-bid-summary';

const DEADLINE = '2026-12-03T06:00:00Z';
const BEFORE_DEADLINE = new Date('2026-12-01T05:00:00Z').getTime();
const AFTER_DEADLINE = new Date('2026-12-03T07:00:00Z').getTime();

/** 票面形态：直接提交、从未存过草稿——三项文字全空；两个时间差一刻钟（页面显示到分钟，差得少了分不出写反） */
const DIRECT_SUBMIT: SubmittedBidRecord = {
  status: 'submitted', revision: 1, envelopeVersion: 'dual-v3',
  submittedAt: '2026-11-05T02:26:18.696Z', serverSubmittedAt: '2026-11-05T02:41:05.000Z',
  receiptNo: 'TB-20261105-619', bidPrice: null, deliveryPeriod: null, qualityCommitment: null,
  envelope: { files: { technical: { assetId: 'a1', plainBytes: 207243, outerBytes: 207264, innerBytes: 207248 } } },
};

const render = (submission: SubmittedBidRecord, nowMs = BEFORE_DEADLINE) =>
  renderToStaticMarkup(createElement(SubmittedBidSummary, {
    submission, deadline: DEADLINE, nowMs, onBackToDetail: () => undefined, onGoMyBids: () => undefined,
  }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('摘要列出回执编号、递交时间、平台确认时间、版本号', () => {
  const t = text(render(DIRECT_SUBMIT));
  assert.ok(t.includes('回执编号') && t.includes('TB-20261105-619'), '回执编号');
  // 两个时间取不同值并各断言各的——写反了要能发现
  const submitted = dayjs(DIRECT_SUBMIT.submittedAt).format('YYYY-MM-DD HH:mm');
  const confirmed = dayjs(DIRECT_SUBMIT.serverSubmittedAt).format('YYYY-MM-DD HH:mm');
  assert.notEqual(submitted, confirmed, '夹具里两个时间必须不同');
  assert.ok(t.includes(`递交时间 ${submitted}`), `递交时间：${t}`);
  assert.ok(t.includes(`平台确认时间 ${confirmed}`), `平台确认时间：${t}`);
  assert.ok(t.includes('版本号') && t.includes('第 1 版'), '版本号用中文表述');
});

test('已加密上传的文件按角色列出并带原文件大小，顺序固定', () => {
  const four = { bond: { plainBytes: 51200 }, technical: { plainBytes: 207243 }, business: { plainBytes: 1048576 }, coverLetter: { plainBytes: 2048 } };
  const t = text(render({ ...DIRECT_SUBMIT, envelope: { files: four } }));
  const order = ['标书文件', '商务文件', '投标函', '保证金凭证'].map((label) => t.indexOf(label));
  assert.ok(order.every((i) => i >= 0), `四个角色都在：${t}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, '不依赖对象键序');
  assert.ok(t.includes('已加密上传的文件'), '小标题');
  assert.ok(t.includes('202.4 KB') && t.includes('1.0 MB') && t.includes('2.0 KB') && t.includes('50.0 KB'), `原文件大小：${t}`);
});

test('说明报价等已随标书加密、开标解密前不显示；投递行上的文字不当「已提交内容」回显', () => {
  const t = text(render({ ...DIRECT_SUBMIT, deliveryPeriod: '1111', qualityCommitment: 'cs ' }));
  assert.ok(t.includes('投标报价') && t.includes('开标解密前'), `封存说明：${t}`);
  assert.ok(!t.includes('1111') && !t.includes('cs '), '提交前草稿（可能与实际封存内容不一致）不回显');
});

test('截止前：给出到「我的投标」撤回后重新提交的指引和入口', () => {
  const t = text(render(DIRECT_SUBMIT, BEFORE_DEADLINE));
  assert.ok(t.includes('撤回后重新提交'), `指引：${t}`);
  assert.ok(t.includes('前往我的投标'), '入口');
  assert.ok(!t.includes('不能再修改'), '截止前不说不能修改');
});

test('截止后：提示不能再修改，不给撤回指引', () => {
  const t = text(render(DIRECT_SUBMIT, AFTER_DEADLINE));
  assert.ok(t.includes('不能再修改'), `提示：${t}`);
  assert.ok(!t.includes('前往我的投标') && !t.includes('撤回后重新提交'), '截止后依法不得撤回');
});

test('早期双信封投递（无版本号、信封里没有文件清单）：不列文件、不显版本号，其余照常', () => {
  const t = text(render({
    ...DIRECT_SUBMIT, revision: 0, envelopeVersion: 'dual-v2',
    envelope: { sealedFields: { cipher: 'c', kself: 'k', fieldsSha256: 's' } },
  }));
  assert.ok(!t.includes('已加密上传的文件'), '不出空的小标题');
  assert.ok(!t.includes('版本号'), '早期双信封没有版本');
  assert.ok(t.includes('TB-20261105-619'), '回执编号照常');
});

test('界面文案不夹内部术语', () => {
  const html = render({ ...DIRECT_SUBMIT, envelope: { files: { technical: { plainBytes: 207243 } } } }, AFTER_DEADLINE);
  for (const term of ['dual-v3', 'revision', 'envelope', 'plainBytes', 'technical']) {
    assert.ok(!html.includes(term), `不应出现 ${term}`);
  }
});

test('summarizeSubmittedFiles：按角色取原文件大小，缺大小的如实留空', () => {
  assert.deepEqual(summarizeSubmittedFiles(null), []);
  assert.deepEqual(summarizeSubmittedFiles({ files: { business: { plainBytes: 5 }, technical: { plainBytes: 7 } } }), [
    { role: 'technical', label: '标书文件', plainBytes: 7 },
    { role: 'business', label: '商务文件', plainBytes: 5 },
  ]);
  assert.deepEqual(summarizeSubmittedFiles({ files: { technical: {} } }), [{ role: 'technical', label: '标书文件', plainBytes: null }]);
  assert.deepEqual(summarizeSubmittedFiles({ files: { other: { plainBytes: 4 } } }), [{ role: 'other', label: 'other', plainBytes: 4 }]);
});

test('isSealedSubmission：只读摘要只给双信封轨的已提交投递，旧轨存量行照旧走表单', () => {
  assert.equal(isSealedSubmission({ status: 'submitted', envelopeVersion: 'dual-v3' }), true);
  assert.equal(isSealedSubmission({ status: 'submitted', envelopeVersion: 'dual-v2' }), true);
  // 旧轨：报价/工期/质量承诺就存在投递行上（改动前的禁用表单看得到）——不能换成一句「已随标书加密」
  assert.equal(isSealedSubmission({ status: 'submitted', envelopeVersion: null, bidPrice: '1260' }), false);
  assert.equal(isSealedSubmission({ status: 'draft', envelopeVersion: 'dual-v3' }), false);
  assert.equal(isSealedSubmission({ status: 'withdrawn', envelopeVersion: 'dual-v3' }), false);
  assert.equal(isSealedSubmission(null), false);
});

test('intentGateBlocks：未确认意向的拦下；已提交者进提交页只是看摘要，不拦', () => {
  const open = { intentApplicable: true, myIntentConfirmedAt: null };
  // 2026-11-12 意向闸上线前递交的投递没有意向记录，截止后也补确认不了——不能把人弹回详情页
  assert.equal(intentGateBlocks(open, { status: 'submitted', envelopeVersion: 'dual-v3' }), false);
  assert.equal(intentGateBlocks(open, null), true, '未投递');
  assert.equal(intentGateBlocks(open, { status: 'draft' }), true, '只有草稿');
  assert.equal(intentGateBlocks(open, { status: 'withdrawn' }), true, '已撤回要重投');
  assert.equal(intentGateBlocks({ intentApplicable: true, myIntentConfirmedAt: '2026-11-30T03:00:00.000Z' }, null), false, '已确认');
  assert.equal(intentGateBlocks({ intentApplicable: false }, null), false, '谈判/邀请制不适用');
  assert.equal(intentGateBlocks(null, null), false);
});

test('页面接线：提交页已提交态渲染摘要、不再渲染表单；详情页按钮改「查看已提交标书」', () => {
  const submitSrc = readFileSync(new URL('../../app/(main)/bids/[id]/submit/page.tsx', import.meta.url), 'utf8');
  const detailSrc = readFileSync(new URL('../../app/(main)/bids/[id]/page.tsx', import.meta.url), 'utf8');
  assert.ok(submitSrc.includes('<SubmittedBidSummary'), '提交页挂载摘要组件');
  assert.ok(
    submitSrc.includes('const sealedSubmitted = isSealedSubmission(existingSubmission);'),
    '摘要只给双信封轨的投递（旧轨存量行沿用表单）',
  );
  assert.ok(/\{sealedSubmitted \? \([\s\S]{0,300}<SubmittedBidSummary[\s\S]{0,600}\) : \(\s*<div className=\{`b-form\$\{formDisabled/.test(submitSrc), '表单只在非摘要态渲染');
  // 意向闸：先读投递记录再判，已提交者不拦——否则详情页放行、提交页又把人弹回去
  const load = submitSrc.indexOf('useEffect(() => {\n    let cancelled = false;');
  const readSubmission = submitSrc.indexOf('supplierApi.getBidSubmission(projectId)', load);
  const gate = submitSrc.indexOf('intentGateBlocks(p, subLocal)', load);
  assert.ok(load > 0 && readSubmission > load && gate > readSubmission, '初始加载里先读投递记录、后过意向闸');
  assert.ok(
    detailSrc.includes('if (intentGateBlocks({ intentApplicable: project?.intentApplicable, myIntentConfirmedAt }, submission))'),
    '详情页与提交页共用同一判定',
  );
  assert.ok(detailSrc.includes('查看已提交标书'), '详情页按钮文案');
  assert.ok(detailSrc.includes('disabled={!canSubmit && !submitted}'), '已提交后仍可点进去看');
});
