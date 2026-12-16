// packages/shared/src/__tests__/procurement-method-label.test.ts
// bug#73 词表锁——判定逻辑与词汇域变化必须在此显式变更（生产 distinct 核对后并入）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tenderDocumentLabel, bidDocumentLabel, decryptFaultDocumentLabels, invitationLetterLabel, isLegalTenderMethod, LEGAL_TENDER_METHODS, KNOWN_NON_TENDER_METHODS } from '../procurement-method-label';

test('isLegalTenderMethod：只有两个法定招标方式为真，其余（非招标、变体、空）为假；与两个取词函数同口径', () => {
  for (const m of LEGAL_TENDER_METHODS) {
    assert.equal(isLegalTenderMethod(m), true, m);
    assert.equal(bidDocumentLabel(m), '标书', m);
    assert.equal(tenderDocumentLabel(m), '招标文件', m);
  }
  for (const m of [...KNOWN_NON_TENDER_METHODS, '邀请招标（二次）', '', null, undefined]) {
    assert.equal(isLegalTenderMethod(m), false, String(m));
    assert.equal(bidDocumentLabel(m), '响应文件', String(m));
    assert.equal(tenderDocumentLabel(m), '采购文件', String(m));
  }
});

test('法定招标方式 → 招标文件（裁定#3：邀请招标显法定名）', () => {
  for (const m of LEGAL_TENDER_METHODS) {
    assert.equal(tenderDocumentLabel(m), '招标文件', m);
  }
});

test('非招标方式（含历史变体拼写）→ 采购文件', () => {
  const extra = ['框架协议采购', '询价', '竞争性磋商']; // 评审补录词——显式列出防误删
  for (const m of [...KNOWN_NON_TENDER_METHODS, ...extra]) {
    assert.equal(tenderDocumentLabel(m), '采购文件', m);
  }
});

test('未知/缺失值 → 采购文件（canon 安全默认，勿改——平台采购口径）', () => {
  assert.equal(tenderDocumentLabel('邀请招标（二次）'), '采购文件'); // 未知变体：部署前核对词表的正是这类
  assert.equal(tenderDocumentLabel(''), '采购文件');
  assert.equal(tenderDocumentLabel(null), '采购文件');
  assert.equal(tenderDocumentLabel(undefined), '采购文件');
});

test('词表无交集（两集合互斥，防误并入）', () => {
  const overlap = (LEGAL_TENDER_METHODS as readonly string[]).filter(m =>
    (KNOWN_NON_TENDER_METHODS as readonly string[]).includes(m));
  assert.deepEqual(overlap, []);
});

test('法定招标方式 → 标书（2026-12-11 裁定：界面按采购方式切换）', () => {
  for (const m of LEGAL_TENDER_METHODS) {
    assert.equal(bidDocumentLabel(m), '标书', m);
  }
});

test('非招标方式 → 响应文件', () => {
  const extra = ['框架协议采购', '询价', '竞争性磋商'];
  for (const m of [...KNOWN_NON_TENDER_METHODS, ...extra]) {
    assert.equal(bidDocumentLabel(m), '响应文件', m);
  }
});

test('未知/缺失值 → 响应文件（与 tenderDocumentLabel 的默认同向）', () => {
  assert.equal(bidDocumentLabel('邀请招标（二次）'), '响应文件');
  assert.equal(bidDocumentLabel(''), '响应文件');
  assert.equal(bidDocumentLabel(null), '响应文件');
  assert.equal(bidDocumentLabel(undefined), '响应文件');
});

test('解密归因文案的称谓：有采购方式时随两个取词函数（招标=标书／招标文件，非招标=响应文件／采购文件）', () => {
  for (const m of LEGAL_TENDER_METHODS) {
    assert.deepEqual(decryptFaultDocumentLabels(m), { bidLabel: '标书', tenderLabel: '招标文件' }, m);
  }
  for (const m of ['谈判采购', '询比采购', '竞价采购', '直接采购']) {
    assert.deepEqual(decryptFaultDocumentLabels(m), { bidLabel: '响应文件', tenderLabel: '采购文件' }, m);
  }
});

test('解密归因文案的称谓：采购方式缺失或为空时回落「投标文件／招标文件」（引电子招标投标办法第三十一条，不随界面默认）', () => {
  for (const m of ['', null, undefined]) {
    assert.deepEqual(decryptFaultDocumentLabels(m), { bidLabel: '投标文件', tenderLabel: '招标文件' }, String(m));
  }
});

test('定向邀请文书名：法定招标方式→投标邀请书，其余（含缺失）→采购邀请书', () => {
  for (const m of LEGAL_TENDER_METHODS) assert.equal(invitationLetterLabel(m), '投标邀请书', m);
  for (const m of [...KNOWN_NON_TENDER_METHODS, '邀请招标（二次）', '', null, undefined]) {
    assert.equal(invitationLetterLabel(m), '采购邀请书', String(m));
  }
});
