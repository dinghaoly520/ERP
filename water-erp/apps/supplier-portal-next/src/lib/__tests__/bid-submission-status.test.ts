/**
 * 提交页对「已撤回」的投递怎么说（禅道 #136 评审遗留 136a）。
 * 撤回标书后再进提交页：右上角仍是绿色「已提交」；点「保存草稿」被拒，提示却说「标书已递交…（如需修改请先撤回）」。
 * 2026-12-02 用户裁定：已撤回的行不允许重新存草稿（撤回后改完直接重新投递）——提交页不再出
 * 「保存草稿」，原位置放一句说明；状态标签照实说「已撤回」。
 * 「标签文字」「要不要出保存草稿」是纯函数，按行为测；页面一侧带路由和接口、跑不了行为测试，
 * 接线用「读源码、按代码行断言」守着。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  submissionStatusLabel, showSaveDraft, WITHDRAWN_BID_HINT,
} from '../bid-submission-status';

/** 去掉注释：块注释（含 JSX 注释）与整行的 // 注释——注释里留着一段旧代码不算数 */
const stripComments = (src: string) => src
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '');

const submitSrc = readFileSync(new URL('../../app/(main)/bids/[id]/submit/page.tsx', import.meta.url), 'utf8');
/** 连续空白并成一个空格——断言不受缩进影响 */
const flat = stripComments(submitSrc).replace(/\s+/g, ' ');
const bidsCss = readFileSync(new URL('../../styles/pages/bids.css', import.meta.url), 'utf8');
/** 去掉注释的样式表：注释里留着一条旧规则不算数 */
const cssCode = bidsCss.replace(/\/\*[\s\S]*?\*\//g, '');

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

test('已撤回的说明（整句钉住）：点明状态、指到「正式提交标书」、交代文字会自动保存', () => {
  // 整句相等：只查「含不含某个词」的话，语义反转（需要另存草稿／不会自动保存）照样能过
  assert.equal(
    WITHDRAWN_BID_HINT,
    '标书已撤回。修改后直接点「正式提交标书」重新投递即可，无需另存草稿；填写的文字会自动保存在本浏览器。',
  );
  // 指到的按钮在提交页操作栏里真实存在
  assert.ok(flat.includes(': "正式提交标书"}'), '提交页操作栏确实有叫这个名字的按钮');
});

test('页面接线：标签文字取自状态，绿色只给已提交', () => {
  const tag = '<span className={`b-tag ${existingSubmission.status === "submitted" ? "b-tag--success" : "b-tag--info"}`}>'
    + ' {submissionStatusLabel(existingSubmission.status)} </span>';
  assert.ok(flat.includes(tag), `标签两行按代码行断言：${tag}`);
  // 旧的「草稿／已提交」二分不得回来——已撤回会再落进「已提交」
  assert.ok(!flat.includes('existingSubmission.status === "draft" ? "草稿" : "已提交"'), '旧的二分写法已移除');
});

/** 操作栏里「保存草稿」与已撤回说明二选一的那一整段（缩进不受影响，内容与顺序按代码行断言） */
const BLOCK = '{showSaveDraft(existingSubmission?.status) ? ('
  + ' <SpButton loading={saving} icon={FolderPlus} onClick={saveDraft}>保存草稿</SpButton>'
  + ' ) : ( <span className="auto-save-hint withdrawn-hint">{WITHDRAWN_BID_HINT}</span> )}';

test('页面接线：已撤回时操作栏不出「保存草稿」，原位置是那句说明；其余状态照常出按钮', () => {
  const at = flat.indexOf(BLOCK);
  assert.ok(at > 0, `操作栏里「保存草稿」与已撤回说明二选一，判定用 showSaveDraft：${BLOCK}`);
  // 在操作栏内、排在「正式提交标书」之前——原本找「保存草稿」的人在同一排就看到说明
  const barOpen = flat.indexOf('<div className="submit-actions">');
  const submitButton = flat.indexOf('onClick={() => setSubmitDialogVisible(true)}');
  assert.ok(barOpen > 0 && at > barOpen, '在操作栏里');
  assert.ok(submitButton > at, '排在「正式提交标书」之前');
  // 这一整段是操作栏的直接子元素：前、后紧挨着同级的两段。样式里的换行规则按「直接子元素」认它——
  // 外面再包一层，规则就命不中，窄屏又会把说明挤成窄窄一列
  assert.ok(flat.includes('</span> )} ' + BLOCK), '前面紧挨着同级的「已自动保存」那一段（中间不隔别的元素）');
  assert.ok(flat.includes(BLOCK + ' {existingSubmission?.status === "draft" && ('), '后面紧挨着同级的「删除草稿」那一段');
  // 「保存草稿」全页只有这一个入口：函数定义一次、按钮引用一次。别处不再抄一个不受判定约束的
  //（箭头写法、键盘快捷键都算），也不在注释里留一份旧代码
  assert.equal((stripComments(submitSrc).match(/\bsaveDraft\b/g) ?? []).length, 2, 'saveDraft 只出现在定义和按钮引用两处');
  // 说明只渲染这一份
  assert.equal((stripComments(submitSrc).match(/withdrawn-hint/g) ?? []).length, 1, '页面上说明的类名只出现一次');
});

test('页面接线：已撤回的行操作栏照常出（里面有「正式提交标书」）——只排除已提交', () => {
  assert.ok(
    flat.includes('{canSubmit && existingSubmission?.status !== "submitted" && ( <div className="submit-actions">'),
    '操作栏的条件按代码行断言：只排除已提交，已撤回照常出',
  );
});

test('样式：说明与按钮放不进一行时按钮换到下一行——说明不被挤成窄窄一列', () => {
  // 这句说明约 600px 宽、按钮 162px。430px 下操作栏只有 305px，不换行时说明只剩 131px、折成 5 行。
  // 操作栏默认不换行；换行只开给带这句说明的那一个。排版按内容本宽算：放得下时（操作栏 ≥ 774px）
  // 仍与按钮同一行，放不下时按钮换行、说明独占一行
  const wrapRule = '.submit-actions:has(> .withdrawn-hint) { flex-wrap: wrap; }';
  assert.ok(cssCode.includes(wrapRule), `带说明的操作栏允许换行：${wrapRule}`);
  // 除基础规则外，只有这一条选择器落在操作栏上——换行不会悄悄开给别的状态，基础规则自己也不换行
  const barSelectors = (cssCode.match(/\.submit-actions[^{]*\{/g) ?? []).map((s) => s.trim());
  assert.deepEqual(barSelectors, ['.submit-actions {', '.submit-actions:has(> .withdrawn-hint) {']);
  assert.ok(!/\.submit-actions \{[^}]*flex-wrap/.test(cssCode), '基础规则不换行（其余状态与只读摘要的排布不变）');
  // 说明自己不另设宽窄：全样式表只有上面那条选择器提到它，页面上用的类名与选择器对得上
  assert.equal((cssCode.match(/\.withdrawn-hint/g) ?? []).length, 1, '没有别的规则约束说明的宽窄');
  assert.ok(stripComments(submitSrc).includes('<span className="auto-save-hint withdrawn-hint">{WITHDRAWN_BID_HINT}</span>'), '页面上的类名与选择器对得上');
});
