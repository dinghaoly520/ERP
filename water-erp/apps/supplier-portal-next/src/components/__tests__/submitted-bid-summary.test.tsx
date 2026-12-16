/**
 * 已提交标书只读摘要（禅道 #136）：直接提交时报价、工期、质量承诺随标书加密，投递行上没有
 * 这三项文字——提交页此前在已提交状态仍渲染一张空的禁用表单。现改为只读摘要。
 * 夹具取真实形态（本机库一条已提交行的信封结构）：files 以角色为键、每项带 plainBytes；
 * 回执编号由读投递记录的接口并入。时间断言与组件用同一进程时区格式化，不写死钟点。
 * 页面本身带路由和接口，跑不了行为测试——页面一侧的约定用「读源码、按代码行断言」守着
 * （断言写成代码行的样子，注释里出现同一句话不算数）。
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

type SummaryProps = Parameters<typeof SubmittedBidSummary>[0];
const noop = () => undefined;
const render = (submission: SubmittedBidRecord, nowMs = BEFORE_DEADLINE) =>
  renderToStaticMarkup(createElement(SubmittedBidSummary, {
    submission, deadline: DEADLINE, nowMs, onBackToDetail: noop, onGoMyBids: noop,
  }));
/** 只换个别入参的渲染（拿不到截止时间等情况） */
const renderWith = (overrides: Partial<SummaryProps>): string => {
  const props: SummaryProps = {
    submission: DIRECT_SUBMIT, deadline: DEADLINE, nowMs: BEFORE_DEADLINE,
    onBackToDetail: noop, onGoMyBids: noop, ...overrides,
  };
  return renderToStaticMarkup(createElement(SubmittedBidSummary, props));
};
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('摘要列出回执编号、投递时间、平台确认时间、版本号', () => {
  const t = text(render(DIRECT_SUBMIT));
  assert.ok(t.includes('回执编号') && t.includes('TB-20261105-619'), '回执编号');
  // 两个时间取不同值并各断言各的——写反了要能发现
  const submitted = dayjs(DIRECT_SUBMIT.submittedAt).format('YYYY-MM-DD HH:mm');
  const confirmed = dayjs(DIRECT_SUBMIT.serverSubmittedAt).format('YYYY-MM-DD HH:mm');
  assert.notEqual(submitted, confirmed, '夹具里两个时间必须不同');
  assert.ok(t.includes(`投递时间 ${submitted}`), `投递时间：${t}`);
  assert.ok(t.includes(`平台确认时间 ${confirmed}`), `平台确认时间：${t}`);
  assert.ok(t.includes('版本号') && t.includes('第 1 版'), '版本号用中文表述');
});

test('版本号：撤回重投后照实显示第 2 版；投递记录上没有版本号就不出这一格', () => {
  assert.ok(text(render({ ...DIRECT_SUBMIT, revision: 2 })).includes('版本号 第 2 版'), '撤回重投后的版本号');
  assert.ok(!text(renderWith({ submission: { ...DIRECT_SUBMIT, revision: undefined } })).includes('版本号'), '没有版本号');
});

test('回执还没生成、信封里没记原文件大小：如实写「待生成」「已加密上传」', () => {
  const t = text(render({ ...DIRECT_SUBMIT, receiptNo: null, envelope: { files: { technical: {} } } }));
  assert.ok(t.includes('回执编号 待生成'), `回执编号：${t}`);
  assert.ok(t.includes('响应文件 已加密上传'), `文件行：${t}`);
  assert.ok(!t.includes('原文件大小'), `没有大小就不编一个：${t}`);
});

test('拿不到截止时间：不下「是否已截止」的结论，两个按钮都给', () => {
  for (const deadline of [undefined, null, '', '不是时间']) {
    const t = text(renderWith({ deadline }));
    assert.ok(!t.includes('撤回后重新投递') && !t.includes('不能再修改'), `不下结论：${t}`);
    assert.ok(t.includes('前往我的投标') && t.includes('返回项目详情'), `两个按钮都在：${t}`);
  }
});

test('已加密上传的文件按角色列出并带原文件大小，顺序固定', () => {
  const four = { bond: { plainBytes: 51200 }, technical: { plainBytes: 207243 }, business: { plainBytes: 1048576 }, coverLetter: { plainBytes: 2048 } };
  const t = text(render({ ...DIRECT_SUBMIT, envelope: { files: four } }));
  // 拆分上传时「其他材料」在没传投标函的情况下也归到这一个角色（信封不记原文件名），叫法要两种都说得通
  const order = ['响应文件', '商务文件', '投标函/其他材料', '保证金凭证'].map((label) => t.indexOf(label));
  assert.ok(order.every((i) => i >= 0), `四个角色都在：${t}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, '不依赖对象键序');
  assert.ok(t.includes('已加密上传的文件'), '小标题');
  assert.ok(t.includes('202.4 KB') && t.includes('1.0 MB') && t.includes('2.0 KB') && t.includes('50.0 KB'), `原文件大小：${t}`);
});

test('说明报价等已随标书/响应文件加密、开标解密前不显示；投递行上的文字不当「已提交内容」回显', () => {
  const t = text(render({ ...DIRECT_SUBMIT, deliveryPeriod: '1111', qualityCommitment: 'cs ' }));
  assert.ok(t.includes('投标报价') && t.includes('开标解密前'), `封存说明：${t}`);
  assert.ok(!t.includes('1111') && !t.includes('cs '), '提交前草稿（可能与实际封存内容不一致）不回显');
  const tenderAfter = text(renderWith({ procurementMethod: '公开招标', nowMs: AFTER_DEADLINE }));
  assert.ok(tenderAfter.includes('标书文件') && tenderAfter.includes('随标书一起') && tenderAfter.includes('标书不能再修改或撤回'), `招标方式按「标书」：${tenderAfter}`);
  const negoAfter = text(renderWith({ procurementMethod: '谈判采购', nowMs: AFTER_DEADLINE }));
  assert.ok(negoAfter.includes('响应文件') && negoAfter.includes('随响应文件一起') && negoAfter.includes('响应文件不能再修改或撤回'), `非招标方式按「响应文件」：${negoAfter}`);
});

test('截止前：给出到「我的投标」撤回后重新投递的指引和入口', () => {
  const t = text(render(DIRECT_SUBMIT, BEFORE_DEADLINE));
  assert.ok(t.includes('撤回后重新投递'), `指引：${t}`);
  assert.ok(t.includes('前往我的投标'), '入口');
  assert.ok(!t.includes('不能再修改'), '截止前不说不能修改');
});

test('截止后：提示不能再修改，不给撤回指引', () => {
  const t = text(render(DIRECT_SUBMIT, AFTER_DEADLINE));
  assert.ok(t.includes('不能再修改'), `提示：${t}`);
  assert.ok(!t.includes('前往我的投标') && !t.includes('撤回后重新投递'), '截止后依法不得撤回');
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

test('提示条正文用常规文字色：浅底上的灰色/橙色小字对比度不到 WCAG AA（4.5:1）', () => {
  // 截止前有两条提示（封存说明、撤回指引），都要带「正文可读」修饰类
  const alerts = render(DIRECT_SUBMIT, BEFORE_DEADLINE).match(/<div class="b-alert b-alert--(?:info|warning)[^"]*"/g) ?? [];
  assert.equal(alerts.length, 2, `截止前两条提示：${alerts}`);
  assert.ok(alerts.every((a) => a.includes(' b-alert--readable ')), `提示条都带修饰类：${alerts}`);
  const afterDeadline = render(DIRECT_SUBMIT, AFTER_DEADLINE).match(/<div class="b-alert b-alert--(?:info|warning)[^"]*"/g) ?? [];
  assert.ok(afterDeadline.length > 0 && afterDeadline.every((a) => a.includes(' b-alert--readable ')), `截止后同样：${afterDeadline}`);
});

test('样式表：「正文可读」修饰类把提示条正文颜色设为常规文字色', () => {
  const css = readFileSync(new URL('../../styles/pages/bids.css', import.meta.url), 'utf8');
  assert.match(css, /\n\.b-alert--readable\s*\{\s*color:\s*var\(--foreground\);\s*\}/);
});

test('界面文案不夹内部术语', () => {
  const html = render(
    { ...DIRECT_SUBMIT, envelope: { files: { technical: { plainBytes: 207243 }, coverLetter: { plainBytes: 1 }, business: {}, bond: {} } } },
    AFTER_DEADLINE,
  );
  for (const term of ['dual-v3', 'revision', 'envelope', 'plainBytes', 'technical', 'business', 'coverLetter', 'bond']) {
    assert.ok(!html.includes(term), `不应出现 ${term}`);
  }
});

test('summarizeSubmittedFiles：按角色取原文件大小，缺大小的如实留空', () => {
  assert.deepEqual(summarizeSubmittedFiles(null), []);
  assert.deepEqual(summarizeSubmittedFiles({ files: { business: { plainBytes: 5 }, technical: { plainBytes: 7 } } }), [
    { role: 'technical', label: '响应文件', plainBytes: 7 },
    { role: 'business', label: '商务文件', plainBytes: 5 },
  ]);
  assert.deepEqual(summarizeSubmittedFiles({ files: { technical: { plainBytes: 7 } } }, '公开招标'), [
    { role: 'technical', label: '标书文件', plainBytes: 7 },
  ]);
  assert.deepEqual(summarizeSubmittedFiles({ files: { technical: {} } }), [{ role: 'technical', label: '响应文件', plainBytes: null }]);
  assert.deepEqual(summarizeSubmittedFiles({ files: { coverLetter: { plainBytes: 4 } } }), [{ role: 'coverLetter', label: '投标函/其他材料', plainBytes: 4 }]);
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

const submitSrc = readFileSync(new URL('../../app/(main)/bids/[id]/submit/page.tsx', import.meta.url), 'utf8');
const detailSrc = readFileSync(new URL('../../app/(main)/bids/[id]/page.tsx', import.meta.url), 'utf8');

const INITIAL_LOAD_HEAD = 'useEffect(() => {\n    let cancelled = false;';
const SHARED_LOAD_HEAD = 'const loadSubmissionWithGates = async (';
const RETRY_HEAD = 'async function retryLoad()';
const RETRY_END = 'const isApproved = profile?.status === "APPROVED";';
const sharedLoadStart = submitSrc.indexOf(SHARED_LOAD_HEAD);
const initialLoadStart = submitSrc.indexOf(INITIAL_LOAD_HEAD);
const retryStart = submitSrc.indexOf(RETRY_HEAD);
/** 读项目之后的那一段加载（初始加载与「刷新」共用）：整个函数——函数体缩进至少 4 格，
 *  所以从函数头起第一处顶格两格的 `};` 就是函数结尾 */
const SHARED_LOAD_TAIL = '\n  };\n';
const sharedLoadEnd = sharedLoadStart > 0 ? submitSrc.indexOf(SHARED_LOAD_TAIL, sharedLoadStart) + SHARED_LOAD_TAIL.length : -1;
const sharedLoad = sharedLoadStart > 0 && sharedLoadEnd > sharedLoadStart ? submitSrc.slice(sharedLoadStart, sharedLoadEnd) : '';
/** 两条路径各自的代码：从各自的函数头到「刷新」结束 */
const initialLoad = initialLoadStart > 0 && retryStart > initialLoadStart ? submitSrc.slice(initialLoadStart, retryStart) : '';
const retryLoad = retryStart > 0 ? submitSrc.slice(retryStart, submitSrc.indexOf(RETRY_END, retryStart)) : '';
const INITIAL_CALL = 'await loadSubmissionWithGates(p, () => cancelled);';
const RETRY_CALL = 'await loadSubmissionWithGates(p, stale);';

test('页面接线：提交页已提交态渲染摘要、不再渲染表单；详情页按钮改「查看已提交标书」', () => {
  assert.ok(submitSrc.includes('<SubmittedBidSummary'), '提交页挂载摘要组件');
  assert.ok(
    submitSrc.includes('const sealedSubmitted = isSealedSubmission(existingSubmission);'),
    '摘要只给双信封轨的投递（旧轨存量行沿用表单）',
  );
  assert.ok(/\{sealedSubmitted \? \([\s\S]{0,300}<SubmittedBidSummary[\s\S]{0,600}\) : \(\s*<div className=\{`b-form\$\{formDisabled/.test(submitSrc), '表单只在非摘要态渲染');
  // 读投递记录与两道闸只有一份，两条加载路径共用：阶段闸 → 读投递记录 → 意向闸。
  // 已提交者不拦——否则详情页放行、提交页又把人弹回去
  assert.ok(sharedLoad, '提交页有两条加载路径共用的那一段');
  const stageGate = sharedLoad.indexOf('toast.warning("该项目当前不在投标阶段")');
  const readSubmission = sharedLoad.indexOf('supplierApi.getBidSubmission(projectId)');
  const gate = sharedLoad.indexOf('intentGateBlocks(p, subLocal)');
  assert.ok(stageGate > 0 && readSubmission > stageGate && gate > readSubmission, '共用段里先过阶段闸、再读投递记录、后过意向闸');
  // 阶段闸以「项目读到了」为前提：读不到项目时不在这里报「不在投标阶段」（那是另一回事）
  assert.ok(
    sharedLoad.indexOf('if (p && !["DOWNLOAD", "SUBMIT"].includes(p.stage)) {') === stageGate - 'if (p && !["DOWNLOAD", "SUBMIT"].includes(p.stage)) {\n      '.length,
    '阶段闸的条件按代码行写：项目读到了、且不在下载／递交阶段才拦',
  );
  // 意向闸直接用共用判定：是共用段顶层的一条整行语句——里面不追加条件、外面不再包一层（任一种都会让某类投递绕过去）
  assert.ok(gate > 0 && /^ {4}if \(intentGateBlocks\(p, subLocal\)\) \{$/m.test(sharedLoad), '意向闸直接用共用判定');
  // 「读不到投递记录」的提示只发一处，排在意向闸之后，并且读取失败时确实会发：没确认意向的人被弹回时
  // 只看到「请先确认参与意向」，不叠出三条；没被弹回的人照常得到这条提示
  const toastCall = 'toast.warning("无法读取已保存的草稿/已提交记录';
  assert.equal(submitSrc.split(toastCall).length - 1, 1, '「无法读取」提示只发一处（闸前不另发）');
  const readFailedToast = sharedLoad.indexOf(`if (submissionReadFailed) {\n      ${toastCall}；若您已提交过，请勿重复提交");`);
  assert.ok(readFailedToast > gate, '「无法读取」提示在意向闸之后，且读取失败时确实会发');
  assert.ok(
    detailSrc.includes('if (intentGateBlocks({ intentApplicable: project?.intentApplicable, myIntentConfirmedAt }, submission))'),
    '详情页与提交页共用同一判定',
  );
  // 按代码行断言：注释里也写着旧称谓，只搜字符串会被注释满足
  assert.ok(
    /\{submitted \? `查看已投递\$\{bidDocName\}` : canSubmit \? `投递\$\{bidDocName\}` : "不可投标"\}/.test(detailSrc),
    '详情页按钮文案按采购方式取词',
  );
  assert.ok(detailSrc.includes('disabled={!canSubmit && !submitted}'), '已提交后仍可点进去看');
  assert.ok(
    detailSrc.includes('const submitted = submission?.status === "submitted"\n    && ["DOWNLOAD", "SUBMIT"].includes(project?.stage ?? "");'),
    '按钮只在下载/递交阶段改「查看已提交标书」——开标后提交页不开放',
  );
});

test('页面接线：已提交后不再显示与投递相关的三条提示，也不做草稿恢复和 U 盾环境检查', () => {
  // 三条提示（不可投标／截止提醒／U 盾未就绪）都以「未提交」为条件——已提交的人进来看摘要，这些都不相干
  for (const guard of ['{!canSubmit && !isSubmitted && (', '{canSubmit && !isSubmitted && (', '{sccaReason && canSubmit && !isSubmitted && (']) {
    assert.ok(submitSrc.includes(guard), `提示的渲染条件：${guard}`);
  }
  // 本地草稿恢复提示与 U 盾环境查询都在共用段里、都以「未提交」为条件——两条加载路径一致
  // （此前只有初始加载有恢复提示，「刷新」没有：浏览器里更新的本地草稿既不恢复也不提示，一输入就被覆盖）
  const notSubmitted = sharedLoad.indexOf('if (subLocal?.status !== "submitted") {');
  const recovery = sharedLoad.indexOf('setShowRecovery(true);');
  const scca = sharedLoad.indexOf('await loadSccaContext();');
  assert.ok(
    notSubmitted > 0 && recovery > notSubmitted && scca > recovery,
    '共用段里：未提交的才弹本地草稿恢复提示、才查 U 盾环境，恢复提示在前',
  );
  assert.ok(/^ {4}if \(subLocal\?\.status !== "submitted"\) \{$/m.test(sharedLoad), '「未提交」是共用段顶层的整行条件');
  assert.ok(sharedLoad.trimEnd().endsWith('await loadSccaContext();\n    }\n  };'), 'U 盾环境查询是共用段的最后一步，在「未提交」条件块里');
  // 两样全页各只有这一处：哪条加载路径都不另抄一份
  for (const once of ['setShowRecovery(true);', 'await loadSccaContext();']) {
    assert.equal(submitSrc.split(once).length - 1, 1, `只有一处：${once}`);
  }
});

test('页面接线：「刷新」与初始加载走同一段加载，该拦的拦下', () => {
  assert.ok(initialLoad && retryLoad && sharedLoad, '共用的加载段与两条路径的代码都在');
  assert.ok(initialLoad.includes(INITIAL_CALL), '初始加载走共用段');
  // 此前「刷新」另写了一份加载，漏了阶段闸和意向闸：第一次读取失败后点它，已开标或没确认意向的项目照样进得来
  assert.ok(retryLoad.includes(RETRY_CALL), '「刷新」也走共用段');
  // 阶段闸提示与读投递记录全页只有一处，免得哪条路径又另抄一份走样
  for (const once of ['toast.warning("该项目当前不在投标阶段")', 'supplierApi.getBidSubmission(projectId)']) {
    assert.equal(submitSrc.split(once).length - 1, 1, `只有一处：${once}`);
  }
  // 意向闸提示全页两处：加载段里的意向闸，和提交时后端拒绝（INTENT_REQUIRED）的提示——加载代码里只能有前一处
  const intentToastLoad = 'toast.warning(`请先确认拟参与，再投递${bidDocumentLabel(p?.procurementMethod)}`);';
  const intentToastSubmit = 'toast.warning(`请先确认拟参与，再投递${bidDocumentLabel(project?.procurementMethod)}`);';
  const loadCode = submitSrc.slice(sharedLoadStart, submitSrc.indexOf(RETRY_END, retryStart));
  assert.equal(loadCode.split(intentToastLoad).length - 1, 1, '加载代码里意向闸提示只有一处');
  assert.equal(submitSrc.split('toast.warning(`请先确认拟参与，再投递${bidDocumentLabel(').length - 1, 2, '全页只有意向闸与提交时的后端拒绝提示两处');
  assert.equal(submitSrc.split(intentToastSubmit).length - 1, 1, '提交时后端拒绝提示只有一处');
  // 共用段是两条路径 try 块里的最后一步：被闸拦下（已提示并弹回详情页）之后，调用方没有别的步骤可走
  for (const [name, code, call] of [['初始加载', initialLoad, INITIAL_CALL], ['「刷新」', retryLoad, RETRY_CALL]] as const) {
    const at = code.indexOf(call);
    const after = code.slice(at + call.length, code.indexOf('} catch {', at));
    assert.ok(at > 0 && after.trim() === '', `${name}：共用段之后没有别的步骤`);
  }
  // 「刷新」里没有「标记已保存」：它拦不住自动保存落盘（钩子在回填提交之后才判改动，先标记也会被重新判成未保存），
  // 靠的是加载期间停用自动保存（下一条用例）
  assert.equal(retryLoad.split('draft.markClean();').length - 1, 0, '「刷新」里没有「标记已保存」');
});

test('页面接线：「刷新」加载期间停用自动保存、结束后恢复——回填的草稿文字记作基线，不存成本地草稿', () => {
  // 自动保存以「启用时的内容」为基线（判定见 use-auto-save 的用例）。「刷新」进来时它早已启用，
  // 回填的草稿文字会被当成新改动存成本地草稿、下次进来还问要不要恢复；加载期间停用、结束后恢复，
  // 回填的内容就是恢复后的基线。初始加载本来就是这样（读完才启用）
  const pause = retryLoad.indexOf('setAutoSaveReady(false);');
  const readProject = retryLoad.indexOf('const [p, prof] = await Promise.all(');
  assert.ok(pause > 0 && readProject > pause, '点「刷新」先停用自动保存，再去读项目');
  assert.ok(retryLoad.indexOf('setAutoSaveReady(true);') > retryLoad.indexOf(RETRY_CALL), '加载结束才恢复');
  assert.ok(
    retryLoad.includes('} finally {\n      if (!stale()) {\n        setLoading(false);\n        setAutoSaveReady(true);\n      }\n    }'),
    '恢复写在收尾里（加载途中已离开本页就不必了）',
  );
  // 按代码行数：注释里提到同一句话不算数
  const codeLines = (re: RegExp) => (submitSrc.match(re) ?? []).length;
  assert.equal(codeLines(/^ *setAutoSaveReady\(false\);$/gm), 1, '停用自动保存只有「刷新」这一处');
  assert.equal(codeLines(/^ *setAutoSaveReady\(true\);$/gm), 2, '恢复只有两处：初始加载的收尾、「刷新」的收尾');
});

test('页面接线：自动保存的启用状态接进钩子；本地草稿恢复提示只在本地草稿比投递记录新时弹', () => {
  // 「刷新」停用、恢复自动保存，全靠这一行把启用状态交给钩子。写成恒启用的话，各处的启用切换都是空的，
  // 回填的文字重新被存成本地草稿（本票要修的原缺陷）。
  // 这一行的选项可以再加（比如恢复提示的「暂停」），启用这一项不能丢；「暂停」怎么接由 use-auto-save 的用例守
  assert.ok(
    /^ {2}const draft = useAutoSave\(draftKey, form, \{ (?:[^{}]*, )?enabled: autoSaveReady(?:, [^{}]*)? \}\);$/m.test(submitSrc),
    '自动保存的启用状态接进钩子',
  );
  // 恢复提示的条件按代码行写：有本地草稿、有存盘时间，并且没有投递记录、或本地草稿比投递记录新。
  // 方向写反、有投递记录就不比时间、读投递记录失败过就不提示——都会让人手里更新的本地草稿没有机会恢复
  assert.ok(
    /^ {6}if \(draftApiRef\.current\.restoreDraft\(\) && ts && \(!subLocal \|\| ts > new Date\(subLocal\.updatedAt\)\.getTime\(\)\)\) \{$/m.test(sharedLoad),
    '恢复提示的条件按代码行写：有本地草稿，且比投递记录新',
  );
  // 存盘时间经 ref 取最新的草稿键：两条加载路径拿到的都是某一回渲染的闭包，那时的草稿键还没有用户编号，直接读永远读不到草稿
  assert.ok(/^ {6}const ts = readDraftTs\(draftKeyRef\.current\);$/m.test(sharedLoad), '读存盘时间用最新的草稿键');
});

test('页面接线：已提交的双信封行不回填表单文字——摘要用不到，回填会被自动保存当成新改动', () => {
  // 自动保存只在「启用」期间判改动，回填之后内容变了就算新改动。只读摘要用不到表单文字，干脆不回填——
  // 两条路径都不回填，不依赖自动保存停用与否
  assert.match(
    sharedLoad,
    /if \(!isSealedSubmission\(sub\)\) \{\s+setForm\(\{\s+bidPrice: sub\.bidPrice \|\| ""/,
    '回填只对非双信封已提交的行做（草稿、已撤回、早期轨的存量行照常回填）',
  );
  assert.equal(submitSrc.split('bidPrice: sub.bidPrice || ""').length - 1, 1, '回填表单文字只有共用段这一处');
  const loadCode = submitSrc.slice(sharedLoadStart, submitSrc.indexOf(RETRY_END, retryStart));
  assert.equal(loadCode.split('setForm(').length - 1, 1, '加载代码里回填表单只有共用段这一处（两条路径都不另回填）');
});

test('页面接线：「刷新」加载途中离开本页后，迟到的结果不再提示、不再跳转', () => {
  // 「刷新」也过阶段闸和意向闸（提示并跳回详情页）。加载途中用户已从导航离开的话，
  // 迟到的跳转会把人拽回来——和初始加载的取消标记同一待遇
  const seqRef = /const stale = \(\) => (\w+)\.current !== seq;/.exec(retryLoad)?.[1];
  assert.ok(seqRef, '「刷新」有失效判定（序号对不上即失效）');
  assert.ok(retryLoad.includes('const seq = ++' + seqRef + '.current;'), '每次「刷新」取一个新序号');
  assert.ok(submitSrc.includes(`useEffect(() => () => { ${seqRef}.current += 1; }, []);`), '离开本页时让进行中的「刷新」失效');
  const readProject = retryLoad.indexOf('const [p, prof] = await Promise.all(');
  const stopAfterRead = retryLoad.indexOf('if (stale()) return;', readProject);
  assert.ok(readProject > 0 && stopAfterRead > readProject, '读完项目先判失效');
  assert.ok(retryLoad.indexOf('setProject(p);') > stopAfterRead, '失效后不再写页面状态');
  // 共用段在读完投递记录之后、提示与跳转之前用同一判定
  const staleInShared = sharedLoad.indexOf('if (isStale()) return;');
  assert.ok(staleInShared > sharedLoad.indexOf('supplierApi.getBidSubmission(projectId)'), '共用段：读完投递记录先判失效');
  assert.ok(staleInShared < sharedLoad.indexOf('intentGateBlocks(p, subLocal)'), '共用段：失效判定在意向闸之前');
  assert.ok(
    retryLoad.includes('} catch {\n      if (!stale()) setError(true);\n    } finally {\n      if (!stale()) {'),
    '失效后不报错、不动页面',
  );
});
