/**
 * 提交页对「已撤回」的投递怎么说（禅道 #136 评审遗留 136a）。
 * 撤回标书后再进提交页：右上角仍是绿色「已提交」；点「保存草稿」被拒，提示却说「标书已递交…（如需修改请先撤回）」。
 * 2026-12-02 用户裁定：已撤回的行不允许重新存草稿（撤回后改完直接重新提交）——提交页不再出
 * 「保存草稿」，在「标书信息」卡片上方出一条提示说明下一步；状态标签照实说「已撤回」；说明要精简。
 * 「标签文字」「要不要出保存草稿」是纯函数，按行为测；页面一侧带路由和接口、跑不了行为测试，
 * 接线用「读源码、按代码行断言」守着。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  submissionStatusLabel, showSaveDraft, withdrawnBidHint,
} from '../bid-submission-status';
import { stripComments } from './helpers/strip-comments';

const submitSrc = readFileSync(new URL('../../app/(main)/bids/[id]/submit/page.tsx', import.meta.url), 'utf8');
const submitCode = stripComments(submitSrc);
/** 连续空白并成一个空格——断言不受缩进影响 */
const flat = submitCode.replace(/\s+/g, ' ');

test('按代码行断言用的源码已去掉注释：注释里的代码不算数，注释外的代码一个不少', () => {
  const sample = 'a {/* <X onClick={saveDraft} /> */} b\n// <Y />\nc /* d */ e\nf; // 行尾注释';
  assert.equal(stripComments(sample).replace(/\s+/g, ' '), 'a b c e f; // 行尾注释');
});

test('状态标签：三种状态各说各的，已撤回不再冒充「已提交」；没见过的状态照原样显示，不猜', () => {
  assert.equal(submissionStatusLabel('draft'), '草稿');
  assert.equal(submissionStatusLabel('withdrawn'), '已撤回');
  assert.equal(submissionStatusLabel('submitted'), '已提交');
  assert.equal(submissionStatusLabel('returned'), 'returned');
  assert.equal(submissionStatusLabel(undefined), '');
});

test('「保存草稿」只对已撤回的投递不出——草稿、没投过、其余状态照常', () => {
  assert.equal(showSaveDraft('withdrawn'), false);
  for (const status of ['draft', 'returned', undefined]) {
    assert.equal(showSaveDraft(status), true, `状态 ${String(status)} 应照常出「保存草稿」`);
  }
});

test('已撤回的说明（整句钉住）：状态、下一步、文件提醒一句说完，按采购方式取词且不超过 30 字', () => {
  // 整句相等：只查「含不含某个词」的话，语义反转照样能过。字数上限是用户要求（初稿 49 字，嫌长）。
  // 「重新填写」不是「修改」（2026-12-02 用户裁定）：撤回后表单是空的，上一版的内容不回填，谈不上修改
  const tenderHint = withdrawnBidHint('公开招标');
  const negoHint = withdrawnBidHint('谈判采购');
  assert.equal(tenderHint, '标书已撤回，请重新填写并直接投递（标书文件需重新选择）。');
  assert.equal(negoHint, '响应文件已撤回，请重新填写并直接投递（文件需重新选择）。');
  assert.ok(tenderHint.length <= 30, `招标方式说明不超过 30 字（现 ${tenderHint.length} 字）`);
  assert.ok(negoHint.length <= 30, `非招标方式说明不超过 30 字（现 ${negoHint.length} 字）`);
});

test('页面接线：标签文字取自状态，绿色只给已提交', () => {
  const tag = '<span className={`b-tag ${existingSubmission.status === "submitted" ? "b-tag--success" : "b-tag--info"}`}>'
    + ' {submissionStatusLabel(existingSubmission.status)} </span>';
  assert.ok(flat.includes(tag), `标签两行按代码行断言：${tag}`);
  // 旧的「草稿／已提交」二分不得回来——已撤回会再落进「已提交」
  assert.ok(!flat.includes('existingSubmission.status === "draft" ? "草稿" : "已提交"'), '旧的二分写法已移除');
});

test('页面接线：已撤回且还能投递时，标题卡与「标书/响应文件信息」卡片之间出一条信息提示，内容就是那句说明', () => {
  // 「还能投递」是条件的一部分：已截止、不可投时「直接重新投递」做不到，页面上另有不可投标的提示
  const banner = '{canSubmit && existingSubmission?.status === "withdrawn" && ('
    + ' <BAlert type="info" className="mt-5" title={withdrawnBidHint(project.procurementMethod)} /> )}';
  // 三者紧挨着：提示条是标题卡与卡片之间独立的一块，不嵌在别的容器里——
  // 套一层隐藏的容器，按行看还在，实际上不显示
  assert.ok(
    flat.includes('<SpPageHero title={project.name} /> ' + banner + ' <div className="neu-card detail-card">'),
    `标题卡、提示条、「标书/响应文件信息」卡片三者紧挨着，提示条不嵌在别的容器里：${banner}`,
  );
  // 说明全页只渲染这一处：引入一行、渲染一行（别处再渲染一份就是第三处）
  assert.equal((submitCode.match(/withdrawnBidHint/g) ?? []).length, 2, '说明只引入一次、渲染一次');
  // 这句话的字面文字不写进页面，只从函数取——否则页面上那份不受上一条整句断言约束
  assert.ok(!submitCode.includes('标书已撤回') && !submitCode.includes('响应文件已撤回'), '说明的字面文字不写进页面');
});

test('提示条组件：只传短标题也要出文字——短标题的渲染只看有没有传，不看有没有子节点', () => {
  // 已撤回的说明只传了短标题。渲染条件要是添上「有子节点」，这句话就不显示了，
  // 而页面上带子节点的提示条照常，看不出毛病
  assert.ok(
    submitCode.includes('{title !== undefined && <span className="b-alert-title">{title}</span>}'),
    '短标题的渲染条件按代码行断言',
  );
});

/** 操作栏里「保存草稿」按钮那一整段（缩进不受影响，内容与顺序按代码行断言） */
const SAVE = '{showSaveDraft(existingSubmission?.status) && ('
  + ' <SpButton loading={saving} icon={FolderPlus} onClick={saveDraft}>保存草稿</SpButton> )}';

test('页面接线：已撤回时操作栏不出「保存草稿」；其余状态照常出按钮', () => {
  const at = flat.indexOf(SAVE);
  assert.ok(at > 0, `操作栏的「保存草稿」受 showSaveDraft 约束：${SAVE}`);
  // 在操作栏内、排在「正式提交标书」之前
  const barOpen = flat.indexOf('<div className="submit-actions">');
  const submitButton = flat.indexOf('onClick={() => setSubmitDialogVisible(true)}');
  assert.ok(barOpen > 0 && at > barOpen, '在操作栏里');
  assert.ok(submitButton > at, '排在「正式提交标书」之前');
  // 这一整段是操作栏的直接子元素：前、后紧挨着同级的两段
  assert.ok(flat.includes('</span> )} ' + SAVE), '前面紧挨着同级的「已自动保存」那一段（中间不隔别的元素）');
  assert.ok(flat.includes(SAVE + ' {existingSubmission?.status === "draft" && ('), '后面紧挨着同级的「删除草稿」那一段');
  // 「保存草稿」全页只有这一个入口：函数定义一次、按钮引用一次。别处不再抄一个不受判定约束的
  //（箭头写法、键盘快捷键都算），也不在注释里留一份旧代码
  assert.equal((submitCode.match(/\bsaveDraft\b/g) ?? []).length, 2, 'saveDraft 只出现在定义和按钮引用两处');
  // 保存草稿的接口全页只有一个调用点，在 saveDraft 里——别处直接调就绕开了按钮上的判定
  assert.equal((submitCode.match(/supplierApi\.saveBidDraft\(/g) ?? []).length, 1, '保存草稿的接口只有一个调用点');
});

test('页面接线：「正式提交标书」的禁用条件只有 U 盾环境一项——提示叫已撤回的人直接重新提交，按钮不能对他们另加禁用', () => {
  assert.ok(
    flat.includes('disabled={!sccaCtx} onClick={() => setSubmitDialogVisible(true)}'),
    '提交按钮的禁用条件与点击处理按代码行断言',
  );
});

test('页面接线：已撤回的行操作栏照常出（里面有「正式提交标书」）——只排除已提交', () => {
  assert.ok(
    flat.includes('{canSubmit && existingSubmission?.status !== "submitted" && ( <div className="submit-actions">'),
    '操作栏的条件按代码行断言：只排除已提交，已撤回照常出',
  );
});
