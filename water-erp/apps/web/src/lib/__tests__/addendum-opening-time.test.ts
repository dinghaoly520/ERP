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
 * 把 newOpenTime/newDeadline 落公告 metadata；⑤补遗公告关键信息恒含开标时间/递交截止
 * （2026-12-08 用户裁定：无论是否调整——openTime/deadline 行 + 存量 newOpenTime 归一）。
 * 读源码守卫：接线断了（字段被挪、键名改）即红——行为级验证在 e2e/手测。
 */

const modalSrc = stripComments(readFileSync(join(process.cwd(), 'src/components/projects/change-modal.tsx'), 'utf8'));
const wizardSrc = stripComments(readFileSync(join(process.cwd(), 'src/components/projects/announcement-publish-wizard.tsx'), 'utf8'));
// 门户发布效果预览共享件（2026-12-09 抽取）：PORTAL_META_FIELDS（补遗关键信息字段表）自向导迁此
const previewSrc = stripComments(readFileSync(join(process.cwd(), 'src/components/notice/portal-announce-preview.tsx'), 'utf8'));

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

test('公告向导补遗预览：关键信息恒含开标时间/递交截止两行（2026-12-08 用户裁定：无论是否调整）', () => {
  // 2026-12-09 预览字段表随共享组件迁至 portal-announce-preview.tsx（向导改引用，行为零变化）
  const i = previewSrc.indexOf("ADDENDUM: [");
  assert.ok(i > 0);
  const block = previewSrc.slice(i, i + 600);
  assert.ok(block.includes("'openTime'"), '开标时间行');
  assert.ok(block.includes("'deadline'"), '递交截止行');
});

test('工作台公告详情：补遗 openTime/deadline 行 + 存量 newOpenTime 归一（恒展示兜底）', () => {
  const src = stripComments(readFileSync(join(process.cwd(), 'src/app/notice-view/[id]/page.tsx'), 'utf8'));
  const i = src.indexOf('ADDENDUM: [');
  assert.ok(i > 0);
  const block = src.slice(i, i + 600);
  assert.ok(block.includes("'openTime'"), '开标时间行');
  assert.ok(block.includes("'deadline'"), '递交截止行');
  // 存量补遗（信息发布中心轨）只带 newOpenTime/newDeadline——归一后新版行恒可渲染
  assert.ok(src.includes('!meta.openTime && meta.newOpenTime'), 'openTime 归一兜底');
  assert.ok(src.includes('!meta.deadline && meta.newDeadline'), 'deadline 归一兜底');
});

test('公告编写表单：变更/补遗字段表含「开标时间」（datetime-local，自动带入可改）', () => {
  const src = stripComments(readFileSync(join(process.cwd(), 'src/lib/tender-write/announcement-templates.ts'), 'utf8'));
  for (const anchor of ['CHANGE_NOTICE_ANNOUNCEMENT_FIELDS', 'ADDENDUM_ANNOUNCEMENT_FIELDS']) {
    const i = src.indexOf(anchor);
    assert.ok(i > 0, `${anchor} 存在`);
    const block = src.slice(i, i + 700);
    assert.ok(block.includes('key: "bidOpeningTime"'), `${anchor} 含开标时间字段`);
    assert.ok(block.includes('type: "datetime-local"'), 'datetime 控件');
  }
  // 空草稿带键（Record 类型完备）
  const d = src.indexOf('createEmptyChangeAddendumAnnouncementDraft');
  const dBlock = src.slice(d, d + 500);
  assert.ok(dBlock.includes('bidOpeningTime: ""'), '空草稿 bidOpeningTime 键');
});

test('编辑区实时预览：变更/补遗预览含「四、开标时间」节且后续节序顺延（与 docx 模板一致）', () => {
  const src = stripComments(readFileSync(join(process.cwd(), 'src/components/tender-write/announcement-preview-document.tsx'), 'utf8'));
  const i = src.indexOf('function ChangeAddendumAnnouncementPreview');
  assert.ok(i > 0, '变更/补遗预览组件存在');
  const block = src.slice(i, i + 3600);
  // 2026-12-16 终审：第四节节名按方式取词（招标与未带方式「开标时间」、非招标「开启时间」、直接采购「商谈时间」），
  // 与导出端 buildChangeNotice/AddendumAnnouncementPlan 同口径；招标口径下仍是「四、开标时间：」
  assert.ok(block.includes('const openTimeLabel = isSingleSource ? "商谈时间" : isNonTender ? "开启时间" : "开标时间";'), '第四节按方式取词');
  assert.ok(block.includes('四、{openTimeLabel}：'), '第四节经 openTimeLabel 出词（招标口径=「四、开标时间：」）');
  assert.ok(block.includes('openTimeLabel === "开标时间" ? "{{开标时间}}" : `{{${openTimeLabel}}}`, "bidOpeningTime"'), '取 draft.bidOpeningTime（双击可编辑）');
  assert.ok(!block.includes('<p>四、开标时间：'), '写死的「四、开标时间：」不得残留');
  assert.ok(block.includes('五、{labels.reasonLabel}'), '事由顺延为五');
  assert.ok(block.includes('六、{labels.contentLabel}'), '内容顺延为六');
  assert.ok(block.includes('七、公示期：'), '公示期顺延为七（2026-12-14 文书口径：公示期限→公示期）');
  assert.ok(!block.includes('七、公示期限'), '旧节名「七、公示期限」不得残留');
  assert.ok(block.includes('八、监督举报'), '监督举报顺延为八');
  assert.ok(!block.includes('四、{labels.reasonLabel}'), '旧四（事由）不得残留');
});

test('发布回传：向导 onPublished 带最终稿开标时间，面板补登记以它对齐（多位一体不脱节）', () => {
  // 向导：发布成功回传 finalBidOpeningTime（空串=清空未填）
  const w = wizardSrc.indexOf('finalBidOpeningTime');
  assert.ok(w > 0, '向导回传 finalBidOpeningTime');
  // 面板：补登记载荷按最终稿覆写（改了→登记新值；清空→摘除字段纯说明）
  const panel = stripComments(readFileSync(join(process.cwd(), 'src/components/projects/project-detail-panel.tsx'), 'utf8'));
  const p = panel.indexOf("result?.finalBidOpeningTime");
  assert.ok(p > 0, '面板读取 finalBidOpeningTime');
  const seg = panel.slice(p, p + 700);
  assert.ok(seg.includes('payload.fields.bidOpeningTime = localInputToIso(finalOpen)'), '改过→登记新值');
  assert.ok(seg.includes('delete payload.fields.bidOpeningTime'), '清空→纯说明不动时间');
});
