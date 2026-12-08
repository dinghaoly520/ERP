import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from './helpers/strip-comments';

/**
 * 补遗开标时间调整（2026-12-08 用户裁定「开标时间多位一体，一动全改」）接线守卫：
 * ①变更弹窗 ADDENDUM 分支出「开标时间调整」输入并走同一 ISO 提交口径；
 * ②提交校验允许「纯开标时间调整」的补遗；③发布优先载荷把新开标时间注入公告向导补丁
 * （bidOpeningTime/newOpenTime/newDeadline/递交截止=新开标−10 分钟）；
 * ④向导在 PMI 权威序同步后回放补丁值（发布优先模式 PMI 仍旧值，防止新值被冲掉），
 * 并把 newOpenTime/newDeadline 落公告 metadata（门户补遗详情「调整后」两行消费）。
 * 读源码守卫：接线断了（字段被挪、键名改）即红——行为级验证在 e2e/手测。
 */

const modalSrc = stripComments(readFileSync(join(process.cwd(), 'src/components/projects/change-modal.tsx'), 'utf8'));
const wizardSrc = stripComments(readFileSync(join(process.cwd(), 'src/components/projects/announcement-publish-wizard.tsx'), 'utf8'));

test('变更弹窗 ADDENDUM：开标时间调整输入 + 留空不调整 + 提交允许纯时间调整', () => {
  // 补遗表单的开标时间调整块（stageReached 采购文件阶段 + 未开标确认双闸）
  const i = modalSrc.indexOf('开标时间调整');
  assert.ok(i > 0, '补遗表单含开标时间调整块');
  const block = modalSrc.slice(i, i + 2200);
  assert.ok(block.includes("stageReached(currentStage, 'TENDER_DOCUMENT')"), '采购文件阶段闸');
  assert.ok(block.includes('!bidOpened'), '开标确认后锁死');
  assert.ok(block.includes('留空为不调整'), '留空语义提示');
  // 提交校验：补遗内容与开标时间二选一即可
  assert.ok(modalSrc.includes('请填写补遗内容或调整开标时间'), '二选一校验');
  // 提交口径：datetime-local → +08 ISO（localInputToIso）
  const submitSeg = modalSrc.slice(
    modalSrc.indexOf('const openingTouched'),
    modalSrc.indexOf('const openingTouched') + 600,
  );
  assert.ok(submitSeg.includes('localInputToIso(openingLocal)'), '开标时间统一 +08 ISO 提交');
});

test('发布优先载荷：新开标时间注入公告向导（含调整后递交截止=新开标−10 分钟）', () => {
  const seg = modalSrc.slice(modalSrc.indexOf('const openingPatch'), modalSrc.indexOf('const openingPatch') + 900);
  assert.ok(seg.includes('bidOpeningTime:'), '向导草稿 bidOpeningTime=新值');
  assert.ok(seg.includes("openTimeChanged: '1'"), 'openTimeChanged 标记');
  assert.ok(seg.includes('newOpenTime:'), 'newOpenTime（门户调整后开标时间行）');
  assert.ok(seg.includes('newDeadline:'), 'newDeadline（门户调整后递交截止行）');
  assert.ok(seg.includes('datetimeLocalMinusMs'), '递交截止按开标−间隔常量推导');
  assert.ok(seg.includes('BID_DEADLINE_BEFORE_OPENING_MS'), '间隔常量来自共享包（10 分钟口径单源）');
});

test('公告向导：PMI 权威序同步后回放补丁开标时间，防发布优先模式旧值冲掉新值', () => {
  const i = wizardSrc.indexOf('syncOpeningTimeFromPmi(fd, project, tt, undefined)');
  assert.ok(i > 0, '权威序同步调用存在');
  const after = wizardSrc.slice(i, i + 1600);
  assert.ok(after.includes('patchedOpening'), '同步后回放补丁值');
  assert.ok(after.includes('fd.bidOpeningTime = patchedOpening'), '补丁值写入草稿');
});

test('公告向导：变更/补遗发布把 newOpenTime/newDeadline 落 metadata', () => {
  const i = wizardSrc.indexOf("meta.objectionContact = objectionContact");
  assert.ok(i > 0);
  const after = wizardSrc.slice(i, i + 1400);
  assert.ok(after.includes("meta.newOpenTime ="), 'metadata.newOpenTime');
  assert.ok(after.includes("meta.newDeadline ="), 'metadata.newDeadline');
  assert.ok(after.includes("fdm.openTimeChanged === '1'"), '仅调整时落键');
});

test('公告向导补遗预览：关键信息含调整后开标时间/递交截止两行（与供应商门户同款）', () => {
  const i = wizardSrc.indexOf("ADDENDUM: [");
  assert.ok(i > 0);
  const block = wizardSrc.slice(i, i + 600);
  assert.ok(block.includes("'newOpenTime'"), '调整后开标时间行');
  assert.ok(block.includes("'newDeadline'"), '调整后递交截止行');
});
