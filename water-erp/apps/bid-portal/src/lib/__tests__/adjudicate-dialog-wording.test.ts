// apps/bid-portal/src/lib/__tests__/adjudicate-dialog-wording.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { stripComments } from './helpers/strip-comments.ts';

/**
 * 解密失败归因裁决弹窗里的两条说明句（投标人责任／平台责任），是对主持人说的「裁决后会发生什么」；
 * 真正发生的是接口写进监督日志的归因判定（开标大厅监督视图与开标文件包原样带出）和发给供应商的通知。三处的文件称谓必须同一套：
 * 经共享包 decryptFaultDocumentLabels 按采购方式取词（招标=标书／招标文件，其余=响应文件／采购文件；
 * 方式缺失回落投标文件／招标文件）。术语基线第 2 节；2026-12-16 通知先行按方式取词（6cd0c03fb），
 * 落库文案与弹窗同批跟进。读源码守卫：任一处改回写死「投标文件」或绕开共享函数即红。
 */

const dialogSrc = stripComments(readFileSync(new URL('../../components/adjudicate-dialog.tsx', import.meta.url), 'utf8'));
const hallSrc = stripComments(readFileSync(new URL('../../components/opening-hall.tsx', import.meta.url), 'utf8'));
const notifyUtilSrc = stripComments(readFileSync(new URL('../../../../api/src/bid/decrypt-notify.util.ts', import.meta.url), 'utf8'));
const decryptServiceSrc = stripComments(readFileSync(new URL('../../../../api/src/bid/bid-decrypt.service.ts', import.meta.url), 'utf8'));
const sharedSrc = stripComments(readFileSync(new URL('../../../../../packages/shared/src/procurement-method-label.ts', import.meta.url), 'utf8'));

test('裁决弹窗：两条归因说明的文件称谓经共享包取词，不写死「投标文件／招标文件」', () => {
  assert.ok(
    dialogSrc.includes("import { decryptFaultDocumentLabels } from '@water-erp/shared';"),
    '弹窗须从共享包引入 decryptFaultDocumentLabels',
  );
  assert.ok(dialogSrc.includes('decryptFaultDocumentLabels(procurementMethod)'), '称谓须由采购方式经共享函数得出');
  assert.ok(dialogSrc.includes('视为撤销${bidLabel}，保证金依${tenderLabel}规定处理'), '投标人责任一句须用取到的称谓');
  assert.ok(dialogSrc.includes('视为撤回${bidLabel}，投标人有权要求责任方赔偿直接损失'), '平台责任一句须用取到的称谓');
  for (const hardcoded of ['视为撤销投标文件', '视为撤回投标文件', '保证金依招标文件规定处理']) {
    assert.ok(!dialogSrc.includes(hardcoded), `弹窗不得写死「${hardcoded}」`);
  }
});

test('开标大厅：把项目的采购方式传给裁决弹窗', () => {
  const start = hallSrc.indexOf('<AdjudicateDialog');
  assert.ok(start >= 0, 'opening-hall.tsx 里找不到 <AdjudicateDialog');
  const end = hallSrc.indexOf('/>', start);
  const props = hallSrc.slice(start, end);
  assert.ok(props.includes('procurementMethod={project.procurementMethod}'), '弹窗须接到 procurementMethod={project.procurementMethod}');
});

test('监督日志里的归因判定与发给供应商的通知同用这一个共享函数（三处一个来源）', () => {
  assert.ok(notifyUtilSrc.includes('decryptFaultDocumentLabels(procurementMethod)'), '通知须用共享函数取词');
  assert.ok(decryptServiceSrc.includes('decryptFaultDocumentLabels(project.procurementMethod)'), '监督日志里的归因判定须用共享函数取词');
  assert.ok(sharedSrc.includes('export function decryptFaultDocumentLabels('), '共享包里须有 decryptFaultDocumentLabels');
});
