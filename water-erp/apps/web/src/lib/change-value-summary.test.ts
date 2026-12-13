import { test } from 'node:test';
import assert from 'node:assert/strict';

import { summarizeChangeValue, diffPerformanceRows, parsePerformanceRows } from './change-value-summary';

const ROW_A = { projectName: '旧项目一', clientName: '甲公司', contractAmount: '100', signDate: '2026-01-01', description: '', proofFiles: [{ name: 'a.pdf', url: '/f/a' }] };
const ROW_B = { projectName: '旧项目二', clientName: '乙公司', contractAmount: '200', signDate: '2026-02-02', description: '', proofFiles: [] };
const ROW_NEW = { projectName: '合同验收', clientName: '四川水勘勘测设计研究有限公司', contractAmount: '450000', signDate: '2026-11-30', description: '项目 SWHI-JJ-2026113003；已经验收通过', proofFiles: [{ name: '验收单.pdf', url: '/f/x' }, { name: '合同.pdf', url: '/f/y' }] };

const j = (v: unknown) => JSON.stringify(v);

test('performances 有原值快照：追加一行 → 新增摘要带项目名与总数', () => {
  assert.equal(
    summarizeChangeValue('performances', j([ROW_A, ROW_B, ROW_NEW]), j([ROW_A, ROW_B])),
    '新增业绩 1 项：合同验收（共 3 项）',
  );
});

test('performances 行数多时新增摘要只列前两项加「等」', () => {
  const n1 = { ...ROW_NEW, projectName: '新增一' };
  const n2 = { ...ROW_NEW, projectName: '新增二', signDate: '2026-11-29' };
  const n3 = { ...ROW_NEW, projectName: '新增三', signDate: '2026-11-28' };
  assert.equal(
    summarizeChangeValue('performances', j([ROW_A, n1, n2, n3]), j([ROW_A])),
    '新增业绩 3 项：新增一、新增二 等（共 4 项）',
  );
});

test('performances 既新增又移除 → 调整口径摘要；仅移除 → 移除口径', () => {
  assert.equal(
    summarizeChangeValue('performances', j([ROW_A, ROW_NEW]), j([ROW_A, ROW_B])),
    '业绩调整：新增 1 项、移除 1 项（共 2 项）',
  );
  assert.equal(
    summarizeChangeValue('performances', j([ROW_A]), j([ROW_A, ROW_B])),
    '移除业绩 1 项（共 1 项）',
  );
});

test('performances 存量记录无原值 → 整体更新摘要含证明材料份数', () => {
  assert.equal(
    summarizeChangeValue('performances', j([ROW_A, ROW_NEW])),
    '2 项主体业绩（整体更新，含证明材料 3 份）',
  );
  // 原值解析失败（脏数据）同口径回退
  assert.equal(
    summarizeChangeValue('performances', j([ROW_NEW]), 'not-json'),
    '1 项主体业绩（整体更新，含证明材料 2 份）',
  );
});

test('performances 仅说明文字改动（指纹不变）→ 整体更新口径', () => {
  const edited = { ...ROW_A, description: '改了说明' };
  assert.equal(
    summarizeChangeValue('performances', j([edited]), j([ROW_A])),
    '1 项主体业绩（整体更新，含证明材料 1 份）',
  );
});

test('performances 清空与非法载荷', () => {
  assert.equal(summarizeChangeValue('performances', '[]', j([ROW_A])), '清空业绩');
  assert.equal(summarizeChangeValue('performances', '不是JSON'), '不是JSON');
  assert.equal(summarizeChangeValue('performances', '{"a":1}'), '{"a":1}');
});

test('diffPerformanceRows：证明材料地址变化算行差异（增+删各一）', () => {
  const changedProof = { ...ROW_A, proofFiles: [{ name: 'new.pdf', url: '/f/new' }] };
  const diff = diffPerformanceRows(j([ROW_A]), j([changedProof]));
  assert.equal(diff?.added.length, 1);
  assert.equal(diff?.removed.length, 1);
  assert.equal(diff?.total, 1);
});

test('parsePerformanceRows：滤掉非对象行，解析失败返回 null', () => {
  assert.equal(parsePerformanceRows(j([ROW_A, null, 42]))?.length, 1);
  assert.equal(parsePerformanceRows('bad'), null);
  assert.equal(parsePerformanceRows(null), null);
});

test('bankAccounts / tags / convertToRegular / 简单字段各口径', () => {
  assert.equal(summarizeChangeValue('bankAccounts', j([{}, {}])), '2 个银行账户（整体更新）');
  assert.equal(summarizeChangeValue('tags', j(['水利水电', '勘测设计'])), '水利水电、勘测设计');
  assert.equal(summarizeChangeValue('tags', '[]'), '（空）');
  // 2026-12-10 转正载荷分两种：带版本号的完整口径带业绩项数；不带版本号的是旧弹窗时期的旧版记录
  assert.equal(
    summarizeChangeValue('convertToRegular', j({ contacts: [{}, {}], qualifications: [{}, {}, {}] })),
    '转正资料（旧版，仅企业基本信息、联系人与资质）：联系人 2 人 · 资质 3 项',
  );
  assert.equal(
    summarizeChangeValue('convertToRegular', j({ schemaVersion: 2, contacts: [{}, {}], qualifications: [{}, {}, {}], performances: [{}, {}] })),
    '转正资料：联系人 2 人 · 资质 3 项 · 业绩 2 项',
  );
  assert.equal(summarizeChangeValue('businessScope', '原经营范围'), '原经营范围');
  assert.equal(summarizeChangeValue('businessScope', null), '—');
});
