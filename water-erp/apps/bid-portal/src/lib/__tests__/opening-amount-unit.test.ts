/**
 * 唱标弹窗金额单位不闪（2026-12-15）：
 * 双信封（dual-v2 / dual-v3）投递的报价以万元入库。查看/录入弹窗打开时，草稿里的单位原先是空的，
 * 标签先按「元」出，等草稿接口回来才换成「万元」——同一个数字先元后万元闪一下。
 * 现在打开那一刻就按该供应商的投递方式带出单位；草稿回来后仍以服务端下发的为准。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { amountUnitOnOpen } from '../opening-amount-unit.ts';
// @ts-expect-error 同上：Node 原生 --test 的 ESM 解析需要显式 .ts 扩展
import { stripComments } from './helpers/strip-comments.ts';

const OPENING_HALL_PATH = fileURLToPath(new URL('../../components/opening-hall.tsx', import.meta.url));

function readCode(path: string): string {
  return stripComments(readFileSync(path, 'utf8'));
}

for (const version of ['dual-v2', 'dual-v3']) {
  test(`双信封投递（${version}）：弹窗打开那一刻报价单位就是万元`, () => {
    assert.equal(amountUnitOnOpen(version), '万元');
  });
}

test('旧轨、没有投递方式、不认识的方式：单位为空（页面照旧按「元」出）', () => {
  for (const version of [null, undefined, '', 'legacy', 'dual-v1', 'DUAL-V3']) {
    assert.equal(amountUnitOnOpen(version), null, `方式「${String(version)}」`);
  }
});

/** openRecordEntry（打开唱标弹窗）的函数体，已去注释 */
function openRecordEntryBody(code: string): string {
  const start = code.indexOf('const openRecordEntry =');
  const end = code.indexOf('const handleEnterRecord =', start);
  assert.ok(start > 0 && end > start, '未定位到 openRecordEntry');
  return code.slice(start, end);
}

test('唱标弹窗打开那一刻就按投递方式带出金额单位，不把单位置空等草稿', () => {
  const body = openRecordEntryBody(readCode(OPENING_HALL_PATH));
  // 投递方式：行上带的优先，没有再回名册里找
  assert.match(
    body,
    /const\s+envelopeVersion\s*=\s*s\.envelopeVersion\s*\?\?\s*project\.suppliers\.find\(x => x\.id === s\.id\)\?\.envelopeVersion;/,
    '应先解析出这一行的投递方式',
  );
  const firstDraftAt = body.indexOf('setRecordDraft({');
  assert.ok(firstDraftAt > 0, '未找到打开弹窗时的初始草稿');
  const firstDraft = body.slice(firstDraftAt, body.indexOf('});', firstDraftAt) + 3);
  assert.match(
    firstDraft,
    /amountUnit:\s*amountUnitOnOpen\(envelopeVersion\)/,
    '初始草稿的单位应按投递方式带出',
  );
  assert.doesNotMatch(firstDraft, /amountUnit:\s*null\b/, '初始草稿不应把单位置空（标签会先按「元」出）');
});

test('草稿回来后仍以服务端下发的单位为准，两处金额标签都读草稿里的单位', () => {
  const code = readCode(OPENING_HALL_PATH);
  assert.match(openRecordEntryBody(code), /amountUnit:\s*draft\.amountUnit\s*\?\?\s*null/);
  const labelSites = code.match(/\$\{f\.label\}（\$\{recordDraft\.amountUnit \?\? '元'\}）/g);
  assert.equal(labelSites?.length, 2, '只读摘要区与录入表单各有一处金额标签');
});
