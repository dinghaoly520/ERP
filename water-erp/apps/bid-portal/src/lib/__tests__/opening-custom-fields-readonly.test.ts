/**
 * Task 7 契约测试（2026-12-14）：
 * 开评标管理端（:3007）开标大厅对加密承诺附加唱标项的只读公布与存量旧信封回退。
 *
 * 1. `OpeningDraftResult` 包含 `customFieldsReadOnly?: boolean`；
 * 2. `opening-hall.tsx` 的 `recordDraft` 同步读取 `draft.customFieldsReadOnly`；
 * 3. `recordEntry.readOnly && recordDraft.customFieldsReadOnly` 时：
 *    - 顶部「来自加密承诺 · 自动公布」摘要区渲染动态附加唱标项；
 *    - 底部「主持人补充」区跳过动态附加项输入；
 *    - `handleEnterRecord` 跳过只读动态项校验并不提交可篡改的 `customFields`；
 * 4. `customFieldsReadOnly === false`（存量旧信封）保留底部动态项可编辑分支与回退副文案。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { stripComments } from './helpers/strip-comments.ts';

const BID_API_PATH = fileURLToPath(new URL('../api/bid.ts', import.meta.url));
const OPENING_HALL_PATH = fileURLToPath(new URL('../../components/opening-hall.tsx', import.meta.url));

function readCode(path: string): string {
  return stripComments(readFileSync(path, 'utf8'));
}

test('OpeningDraftResult 声明 customFieldsReadOnly?: boolean', () => {
  const code = readCode(BID_API_PATH);
  const match = code.match(/export type OpeningDraftResult\s*=\s*\{[\s\S]*?\n\};/);
  assert.ok(match, '未找到 OpeningDraftResult 类型定义');
  assert.match(match[0], /\bcustomFieldsReadOnly\?\s*:\s*boolean\b/);
});

test('opening-hall.tsx recordDraft 声明并从 draft.customFieldsReadOnly 同步状态', () => {
  const code = readCode(OPENING_HALL_PATH);
  assert.match(code, /customFieldsReadOnly:\s*boolean/);
  assert.match(code, /customFieldsReadOnly:\s*Boolean\(draft\.customFieldsReadOnly\)/);
});

test('opening-hall.tsx 在 sealedCustomReadOnly 时顶部只读摘要展示动态项、底部跳过动态输入并分流副文案', () => {
  const code = readCode(OPENING_HALL_PATH);
  assert.match(
    code,
    /const\s+sealedCustomReadOnly\s*=\s*Boolean\(recordEntry\?\.readOnly\s*&&\s*recordDraft\.customFieldsReadOnly\)/,
    '缺少 sealedCustomReadOnly 派生判断',
  );
  // 顶部副文案区分「仅补充保证金判定」与存量回退「保证金判定与自定义字段」
  assert.ok(
    code.includes('唱标值由加密承诺验证生成，不可修改；主持人仅补充保证金判定。'),
    '缺少只读态新副文案',
  );
  assert.ok(
    code.includes('唱标值由加密承诺验证生成，不可修改；主持人仅补充保证金判定与自定义字段。'),
    '缺少存量旧信封回退副文案',
  );
  // 顶部 bid-tile 在 sealedCustomReadOnly 时遍历动态项只读展示
  const tileIdx = code.indexOf('来自加密承诺 · 自动公布');
  const hostSectionIdx = code.indexOf('主持人补充');
  assert.ok(tileIdx > 0 && hostSectionIdx > tileIdx, '未找到加密承诺摘要区与主持人补充区');
  const topSummaryBlock = code.slice(tileIdx, hostSectionIdx);
  assert.match(
    topSummaryBlock,
    /sealedCustomReadOnly\s*&&[\s\S]*?recordDraft\.customFields\[f\.key\]/,
    '顶部只读摘要区未在 sealedCustomReadOnly 下渲染动态附加项',
  );
  // 底部「主持人补充」跳过只读动态项，同时保留存量旧信封的动态编辑控件
  const submitBtnIdx = code.indexOf('保存补充信息', hostSectionIdx);
  assert.ok(submitBtnIdx > hostSectionIdx, '未找到弹窗底部提交按钮');
  const bottomBlock = code.slice(hostSectionIdx, submitBtnIdx);
  assert.match(
    bottomBlock,
    /if\s*\(\s*sealedCustomReadOnly\s*&&\s*!isStatutoryKey\(f\.key\)\s*\)\s*return\s+null;/,
    '底部主持人补充区未跳过只读动态项',
  );
  assert.match(
    bottomBlock,
    /onCustomChange\(e\.target\.value\)/,
    '存量旧信封动态项编辑分支被误删',
  );
});

test('handleEnterRecord 在 sealedCustomReadOnly 时跳过动态校验且不提交 customFields', () => {
  const code = readCode(OPENING_HALL_PATH);
  const fnStart = code.indexOf('const handleEnterRecord =');
  const fnEnd = code.indexOf('const bondLedgerVisible =', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, '未定位到 handleEnterRecord 函数体');
  const fnBody = code.slice(fnStart, fnEnd);

  assert.match(fnBody, /if\s*\(\s*!sealedCustomReadOnly\s*\)\s*\{[\s\S]*?missingLabels/);
  assert.match(fnBody, /customFields:\s*!sealedCustomReadOnly\s*&&\s*dynamicFields\.length\s*>\s*0\s*\?\s*customFields\s*:\s*undefined/);
});

test('opening-hall.tsx 查看弹窗加载期防闪烁、拉取失败禁保存并提供刷新恢复，且主体带垂直滚动溢出保护', () => {
  const code = readCode(OPENING_HALL_PATH);
  // 1. 打开弹窗即按 dualReadOnly 初始化 customFieldsReadOnly，避免加载期间闪烁动态输入框
  const openStart = code.indexOf('const openRecordEntry =');
  const openEnd = code.indexOf('const handleEnterRecord =', openStart);
  assert.ok(openStart > 0 && openEnd > openStart, '未定位到 openRecordEntry');
  const openBody = code.slice(openStart, openEnd);
  assert.match(
    openBody,
    /customFieldsReadOnly:\s*dualReadOnly/,
    'openRecordEntry 应按 dualReadOnly 初始化 customFieldsReadOnly 防止加载闪烁',
  );
  assert.ok(openBody.includes('setRecordDraftLoadFailed(true)'), '草稿拉取失败应置 recordDraftLoadFailed 阻止误回退保存');

  // 2. 查看态草稿拉取失败时禁用提交并展示「刷新」恢复入口
  const dialogStart = code.indexOf('{recordEntry && (');
  const dialogEnd = code.indexOf('{reasonDialog && (', dialogStart);
  assert.ok(dialogStart > 0 && dialogEnd > dialogStart, '未定位到唱标弹窗 JSX');
  const dialogBlock = code.slice(dialogStart, dialogEnd);
  assert.ok(dialogBlock.includes('recordDraftLoadFailed'), '弹窗应渲染草稿加载失败态与刷新按钮');
  assert.ok(dialogBlock.includes('max-h-[85vh]') && dialogBlock.includes('overflow-y-auto'), '弹窗应配置 max-h-[85vh] 与内层 overflow-y-auto 防止多字段裁切底栏');
});
