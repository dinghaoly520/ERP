import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripComments } from './helpers/strip-comments';
import {
  CONTRACT_PERFORMANCE_TYPE_LABEL,
  allContractsTerminated,
  contractCanPerform,
  countPendingPerformance,
  pickPerformanceContract,
  type ContractPerformanceContract,
} from '../api/contract-performance';

/**
 * 合同履约管理前端接线守卫（spec docs/superpowers/specs/2026-12-25-contract-performance-design.md §前端，
 * 计划 Task 5 / 5c）。组件带路由跑不了行为测试，接线照本目录其他用例的做法按源码断言（去注释后读）：
 * ① 「合同履约」按钮出现条件 = 有提案或已生成节点、且校验已通过（confirmed/manual-passed），否则不渲染；①' 合同校验确认写入后重读合同台账；
 * ② 完成按钮禁用并入 performancePending；
 * ③ 弹窗三态——合同全终止只出提示、已生成后无批量入口、未生成时核对表可编辑且提交走批量端点；④ 完成闸的豁免复用既有对话框；
 * ⑤ 接口封装的路径与请求体；⑥ 文案无英文；⑦ 台账行操作补全（删除 / 重新打开 / 编辑）与 proofExempt 免凭证分流。
 * 纯函数（待办计数 / 目标合同挑选 / 合同全终止判定）直接跑行为用例。
 */

const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), 'utf8'));

const panel = read('../../components/projects/project-detail-panel.tsx');
const timeline = read('../../components/projects/project-stage-timeline.tsx');
const modal = read('../../components/projects/contract-performance-modal.tsx');
const api = read('../api/contract-performance.ts');
const verifyLib = read('../contract-verify.ts');

/** 取 name 到下一个顶层声明之间的源码（与 contract-verify.test.ts 同款） */
const decl = (src: string, name: string) => {
  const from = src.indexOf(name);
  assert.notEqual(from, -1, `找不到 ${name}`);
  const next = src.indexOf('\nexport ', from + name.length);
  return src.slice(from, next === -1 ? undefined : next);
};

/** 取 startMarker 到 endMarker 之间的源码（两个标记都须存在） */
const between = (src: string, startMarker: string, endMarker: string) => {
  const from = src.indexOf(startMarker);
  assert.notEqual(from, -1, `找不到起始标记 ${startMarker}`);
  const to = src.indexOf(endMarker, from + startMarker.length);
  assert.notEqual(to, -1, `找不到结束标记 ${endMarker}`);
  return src.slice(from, to);
};

/** 含汉字的字符串 / 模板串字面量（用户看得到的文案；注释已去；模板串里的 ${…} 占位先剥掉再查英文） */
function chineseLiterals(src: string): string[] {
  const out: string[] = [];
  const re = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const body = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\$\{[^}]*\}/g, '');
    if (/[一-鿿]/.test(body)) out.push(body);
  }
  return out;
}

/** JSX 文本节点（标签之间的裸文字）里含汉字的——不在引号里，上面的正则抓不到。
 *  排除含 = ; 引号 括号 的片段：那是代码（箭头函数 / 条件表达式），不是文本节点 */
function jsxTextLiterals(src: string): string[] {
  const out: string[] = [];
  const re = />[^<>{}`'"=;()一-鿿]*([一-鿿][^<>{}`'"=;()]*)</g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    out.push(m[1].trim());
  }
  return out;
}

/** 用户看得到的文案全集（字符串 / 模板串 / JSX 文本），已剥占位 */
function visibleCopy(src: string): string[] {
  return [...chineseLiterals(src), ...jsxTextLiterals(src)];
}

// ── 纯函数 ───────────────────────────────────────────────────────────────

function contract(overrides: Partial<ContractPerformanceContract> & { id: string }): ContractPerformanceContract {
  return {
    contractCode: `HT-${overrides.id}`,
    projectCode: 'PM-1',
    supplierName: '中标人',
    status: 'signed',
    signedAssetId: 'asset-1',
    fulfillments: [],
    createdAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

test('countPendingPerformance：项目下全部未终止合同的待履约节点数（与接口闸同口径）；没读到当 0 不拦', () => {
  assert.equal(countPendingPerformance(null), 0);
  assert.equal(countPendingPerformance(undefined), 0);
  assert.equal(countPendingPerformance([]), 0);
  const node = (id: string, status: 'pending' | 'done' | 'exception') => ({ id, contractId: 'c', type: 'delivery' as const, title: 't', status, createdAt: '2026-12-25T00:00:00.000Z' });
  assert.equal(countPendingPerformance([contract({ id: 'a', fulfillments: [node('1', 'pending'), node('2', 'done'), node('3', 'exception')] })]), 1);
  assert.equal(countPendingPerformance([
    contract({ id: 'a', fulfillments: [node('1', 'pending')] }),
    contract({ id: 'b', fulfillments: [node('2', 'pending'), node('3', 'pending')] }),
    contract({ id: 'c', status: 'terminated', fulfillments: [node('4', 'pending')] }),
  ]), 3, '已终止的合同不计');
});

test('contractCanPerform / pickPerformanceContract：目标合同须已签署或履行中且有签署版文件；多份合同优先能登记节点的', () => {
  assert.equal(contractCanPerform(null), false);
  assert.equal(contractCanPerform(undefined), false);
  assert.equal(contractCanPerform(contract({ id: 'a', status: 'signed' })), true);
  assert.equal(contractCanPerform(contract({ id: 'a', status: 'performing' })), true);
  assert.equal(contractCanPerform(contract({ id: 'a', status: 'signed', signedAssetId: null })), false, '缺签署版文件');
  for (const status of ['drafting', 'internal_review', 'approved_for_signing', 'accepted', 'terminated']) {
    assert.equal(contractCanPerform(contract({ id: 'a', status })), false, status);
  }
  assert.equal(pickPerformanceContract(null), null);
  assert.equal(pickPerformanceContract([]), null);
  assert.equal(pickPerformanceContract([contract({ id: 'x', status: 'terminated' })]), null, '只剩已终止的合同当没有');
  assert.equal(pickPerformanceContract([contract({ id: 'a', status: 'drafting' }), contract({ id: 'b', status: 'signed' })])?.id, 'b');
  assert.equal(pickPerformanceContract([contract({ id: 'a', status: 'drafting' }), contract({ id: 'b', status: 'terminated' })])?.id, 'a', '没有能登记的也回其余未终止的（只读查看）');
});

test('allContractsTerminated：有合同且每一份都已终止才为真——此时目标合同挑不出来（同「尚无合同记录」），弹窗靠它区分两种提示；没读到 / 没有合同回 false', () => {
  assert.equal(allContractsTerminated(null), false);
  assert.equal(allContractsTerminated(undefined), false);
  assert.equal(allContractsTerminated([]), false, '没有合同不是「均已终止」');
  assert.equal(allContractsTerminated([contract({ id: 'a', status: 'terminated' })]), true);
  assert.equal(allContractsTerminated([contract({ id: 'a', status: 'terminated' }), contract({ id: 'b', status: 'terminated' })]), true);
  assert.equal(allContractsTerminated([contract({ id: 'a', status: 'terminated' }), contract({ id: 'b', status: 'signed' })]), false, '还有未终止的');
  assert.equal(allContractsTerminated([contract({ id: 'a', status: 'accepted' })]), false, '验收办结不等于终止');
  // 与目标合同挑选的关系：全终止 → 挑不出目标合同（contract=null），正是弹窗需要换提示的那种「null」
  const all = [contract({ id: 'a', status: 'terminated' }), contract({ id: 'b', status: 'terminated' })];
  assert.equal(pickPerformanceContract(all), null);
  assert.equal(allContractsTerminated(all), true);
});

test('类型标签表四值齐全，milestone 叫「履约节点」', () => {
  assert.deepEqual(CONTRACT_PERFORMANCE_TYPE_LABEL, { delivery: '交付', payment: '付款', acceptance: '验收', milestone: '履约节点' });
});

// ── ① 入口：有提案或已生成节点、且校验已通过才渲染（终审 I-2/M-g）───────────

test('面板：「合同履约」入口出现条件 = （当前轮校验结论的 performanceNodes 条数 > 0 或 合同已生成节点）且 校验已通过（confirmed/manual-passed）；否则传 undefined（流程卡不渲染，不是禁用）', () => {
  assert.match(panel, /const performanceProposalCount = contractVerify\?\.performanceNodes\?\.length \?\? 0;/);
  // 已生成节点：未终止合同里任一份带履约节点（台账没读到当没有）
  assert.match(panel, /const hasGeneratedNodes = \(performanceContracts \?\? \[\]\)\.some\(\(c\) => c\.status !== 'terminated' && \(c\.fulfillments \?\? \[\]\)\.length > 0\);/);
  // 条件：「有提案 或 已生成节点」且「校验已通过」——括号保证 && 不被 ?: 抢先；
  // verified-pass 未确认写入时合同行还没建（确认写入同事务才建），点进去是「尚无合同记录」死胡同，故不算通过（contractVerifyPassed 只认 confirmed/manual-passed）
  assert.match(panel, /onContractPerformance=\{\(performanceProposalCount > 0 \|\| hasGeneratedNodes\) && contractVerifyPassed\(contractVerify\) \? \(\) => setContractPerformanceOpen\(true\) : undefined\}/);
  // 旧条件（只看提案、不看校验是否通过、不看已生成节点）不得回潮
  assert.doesNotMatch(panel, /onContractPerformance=\{performanceProposalCount > 0 \?/);
  assert.match(verifyLib, /export const CONTRACT_VERIFY_PASSED_STATUS: readonly ContractVerifyStatus\[\] = \['confirmed', 'manual-passed'\];/);
  // 不是「渲染但禁用」：没有按提案条数禁用的写法
  assert.doesNotMatch(panel, /disabled=\{[^}]*performanceProposalCount/);
  assert.doesNotMatch(panel, /performanceNodes\?\.length === 0/);
  // 流程卡：回调存在才渲染，文案「合同履约」（与到期提醒文案指路一致），只挂在合同卡
  assert.match(timeline, /onContractPerformance\?: \(\) => void;/);
  assert.match(timeline, /stageKey === 'CONTRACT' && onContractPerformance && \(entry\.isInProgress \|\| entry\.isCompleted\) && \(currentRound == null \|\| entry\.round === currentRound\)/);
  const btn = timeline.slice(timeline.indexOf("stageKey === 'CONTRACT' && onContractPerformance"), timeline.indexOf("stageKey === 'CONTRACT' && onContractPerformance") + 800);
  assert.match(btn, /className="pm-stage-action-btn shrink-0"\s*>\s*合同履约\s*<\/span>/);
  assert.doesNotMatch(btn, /disabled/, '流程卡入口不做禁用态');
});

test('面板：校验结论类型镜像补了履约两键（可选——2026-12-25 之前的结论没有）', () => {
  assert.match(verifyLib, /export interface ContractPerformanceProposal \{\s*type: ContractPerformanceProposalType;\s*title: string;\s*dueDate: string \| null;\s*anchorKnown: boolean;\s*evidence: string;\s*\}/);
  assert.match(verifyLib, /export type ContractPerformanceSplit = 'ok' \| 'none' \| 'failed';/);
  const record = decl(verifyLib, 'export interface ContractVerifyRecord');
  assert.match(record, /performanceNodes\?: ContractPerformanceProposal\[\];/);
  assert.match(record, /performanceSplit\?: ContractPerformanceSplit;/);
});

// ── ② 完成闸镜像 ─────────────────────────────────────────────────────────

test('面板：完成按钮禁用并入 performancePending（与 contractVerifyRequired 并列），title 报剩余条数', () => {
  // 镜像来源：进入面板按项目管理项读合同台账；弹窗内操作后重读
  assert.match(panel, /listContractsByProject\(\{ projectManagementItemId: projectId \}\)/);
  assert.match(panel, /useEffect\(\(\) => \{ void reloadPerformance\(\); \}, \[reloadPerformance\]\);/);
  assert.match(panel, /const performancePendingCount = countPendingPerformance\(performanceContracts\);/);
  assert.match(panel, /const performancePending = performancePendingCount > 0;/);
  // 只对合同步骤生效（接口闸也只挂 CONTRACT 完成路径）
  assert.match(panel, /const contractPerformanceRequired = selectedStage\.stageKey === 'CONTRACT' && performancePending;/);
  // 禁用条件：与 contractVerifyRequired 并列进 canCompleteStage（顺序在 stageProcessing 之前——既有绊线要求 !stageProcessing 紧跟 !contractVerifyRequired）
  assert.match(panel, /const canCompleteStage =\s*[^;]*!contractPerformanceRequired && !stageProcessing\s*&& !contractVerifyRequired;/);
  // 指路文案：校验闸在前，履约待办其次；条数口径与接口 409「还有 N 个节点未确认」一致
  assert.match(panel, /const completeBlockTitle = contractVerifyRequired\s*\?\s*'请先完成合同校验'\s*:\s*contractPerformanceRequired\s*\?\s*`还有 \$\{performancePendingCount\} 个节点未确认，请到「合同履约」逐条确认`\s*:\s*undefined;/);
  assert.match(panel, /disabled=\{!canCompleteStage \|\| submitting\} title=\{completeBlockTitle\}/);
  // 页面上也看得见（title 触屏看不到）
  assert.match(panel, /contractPerformanceRequired && \(\s*<span className="text-xs font-medium text-\[var\(--warning\)\]">还有 \{performancePendingCount\} 个履约节点未确认<\/span>/);
});

test('面板：履约完成闸的 409 复用既有豁免对话框（waiveArchiveGate + note 同一组字段），按 kind 换文案', () => {
  assert.match(panel, /if \(errCode === 'ARCHIVE_GATE_MISSING' \|\| errCode === 'CONTRACT_PERFORMANCE_PENDING'\) \{/);
  assert.match(panel, /kind: errCode === 'ARCHIVE_GATE_MISSING' \? 'archive' : 'performance',/);
  assert.match(panel, /waiveArchiveGate: true,\s*note: waiveNote\.trim\(\),/);
  assert.match(panel, /'合同履约尚未完成' : '归档必选材料缺失'/);
  assert.match(panel, /'取消，先去处理' : '取消，先去上传'/);
  assert.match(panel, /waiveKind === 'performance' \? '已豁免履约检查并完成该阶段' : '已豁免归档检查并完成该阶段'/);
  // 弹窗挂载：合同数据由面板传入，每次操作后重读台账并刷新项目；合同全终止标记由面板按全部合同判（弹窗只拿到挑出的那一份）
  assert.match(panel, /import \{ ContractPerformanceModal \} from '\.\/contract-performance-modal';/);
  assert.match(panel, /import \{ allContractsTerminated, countPendingPerformance, listContractsByProject, pickPerformanceContract, type ContractPerformanceContract \} from '@\/lib\/api\/contract-performance';/);
  assert.match(panel, /\{contractPerformanceOpen && \(\s*<ContractPerformanceModal\s+open\s+onClose=\{\(\) => setContractPerformanceOpen\(false\)\}\s+project=\{localItem\}\s+contract=\{performanceContract\}\s+allTerminated=\{allContractsTerminated\(performanceContracts\)\}\s+verifyRecord=\{contractVerify \?\? null\}\s+readOnly=\{actionsDisabled\}\s+onChanged=\{async \(\) => \{ await reloadPerformance\(\); await handleUpdated\(\); \}\}/);
});

test('面板：合同校验确认写入后重读合同台账（终审 I-1）——确认写入同事务才建合同行，不重读则面板开着时看不到、「合同履约」弹窗恒显「尚无合同记录」', () => {
  // 钉在 ContractVerifyDialog 的挂载块上（onConfirmed 与 onVerdictChange 同一块；结论先回写快照、再 onConfirmed）
  const dialog = between(panel, '<ContractVerifyDialog', '/>');
  assert.match(dialog, /onVerdictChange=\{\(verdict\) => setContractVerifySnapshot\(\{ projectId: item\.id, round: contractVerifyRound, verdict \}\)\}/);
  assert.match(dialog, /onConfirmed=\{\(\) => \{ void reloadPerformance\(\); void handleUpdated\(\); \}\}/);
  // 旧写法（只刷新项目、不重读台账）不得回潮
  assert.doesNotMatch(dialog, /onConfirmed=\{\(\) => \{ void handleUpdated\(\); \}\}/);
});

// ── ③ 弹窗三态 ───────────────────────────────────────────────────────────

test('弹窗：壳走 workbench Modal（size lg、图标 CalendarClock、标题「合同履约」）；合同全终止只出提示，否则按合同有没有台账节点切两态', () => {
  assert.match(modal, /<Modal\s+open=\{open\}[\s\S]*?size="lg"\s+icon=\{<CalendarClock size=\{14\} strokeWidth=\{1\.5\} \/>\}\s+title="合同履约"/);
  assert.match(modal, /const generated = nodes\.length > 0;/);
  // 面板挑不出目标合同（contract=null）有两种成因：尚无合同 / 合同全终止——后者靠 allTerminated 区分
  assert.match(modal, /allTerminated = false,\n  verifyRecord,/);
  assert.match(modal, /const nothingToManage = allTerminated && !contract;/);
  assert.match(modal, /\{nothingToManage \? null : generated \? ledgerBody : reviewBody\}/);
  assert.match(modal, /description=\{nothingToManage\s*\? `\$\{project\.title\} · 无需履约管理`/);
  assert.match(modal, /const footer = nothingToManage \? \([\s\S]*?\n  \) : generated \? \(/);
  // 全终止：底栏只剩「关闭」，没有「返回」「确认生成」「新增节点」
  const closedFooter = between(modal, 'const footer = nothingToManage ? (', ') : generated ? (');
  assert.match(closedFooter, /onClick=\{onClose\}[^>]*>关闭<\/button>/);
  assert.doesNotMatch(closedFooter, /返回|确认生成|新增节点/);
});

test('弹窗：blockNotice——合同全终止说「无需履约管理」（不再误报「尚无合同记录」）；验收办结 / 未签署 / 只读各有提示；已终止分支已删（挑出的目标合同从不是 terminated）', () => {
  const notice = between(modal, 'const blockNotice = nothingToManage', 'const reviewBody = (');
  assert.match(notice, /const blockNotice = nothingToManage\s*\? <Notice>本项目的合同均已终止，无需履约管理<\/Notice>/);
  assert.match(notice, /: !contract\s*\? <Notice>本项目尚无合同记录，暂不能生成履约节点；/);
  assert.match(notice, /: contract\.status === 'accepted'\s*\? <Notice>合同已验收办结，履约节点仅供查看。<\/Notice>/);
  assert.match(notice, /: !canPerform\s*\? <Notice>合同尚未登记签署，暂不能生成或修改履约节点。<\/Notice>/);
  assert.match(notice, /: readOnly\s*\? <Notice>当前为查看模式，内容仅供查阅。<\/Notice>\s*: null;/);
  assert.doesNotMatch(modal, /合同已验收办结或已终止/, '旧文案把「已终止」算在挑出的合同上——那种情况根本挑不出合同');
  assert.doesNotMatch(modal, /contract\.status === 'terminated'/);
});

test('弹窗：已生成（fulfillments>0）时没有「确认生成」/批量入口，只剩台账列表与单条操作', () => {
  const ledger = between(modal, 'const ledgerBody = (', 'const footer = nothingToManage ? (');
  assert.ok(ledger.length > 0, '找不到台账态代码块');
  assert.doesNotMatch(ledger, /batchFulfillments|确认生成/, '台账态不得再有批量生成入口（防重拆清掉已完成进度）');
  const ledgerFooter = between(modal, ') : generated ? (', ') : (\n    <div className="neu-btn-group">\n      <button type="button" onClick={onClose} disabled={busy != null} className="neu-btn-soft">返回</button>');
  assert.match(ledgerFooter, /onClick=\{onClose\}[^>]*>关闭<\/button>/);
  assert.match(ledgerFooter, /新增节点/);
  assert.doesNotMatch(ledgerFooter, /batchFulfillments|确认生成/);
  // 台账态的单条操作都走既有更新 / 新增端点（已完成 / 标记异常 / 恢复待履约 / 新增）
  assert.match(modal, /await updateFulfillment\(contract\.id, node\.id, \{\s*status: 'done',/);
  assert.match(modal, /await updateFulfillment\(contract\.id, node\.id, \{ status: 'exception', note \}\);/);
  assert.match(modal, /await updateFulfillment\(contract\.id, node\.id, \{ status: 'pending' \}\);/);
  assert.match(modal, /await addFulfillment\(contract\.id, \{/);
});

test('弹窗：未生成时核对表可编辑（类型四值下拉 / 内容 / 到期日 date 控件 / 删行 / 加行），锚不明的行黄条提示补日期，提交走批量端点', () => {
  const review = modal.slice(modal.indexOf('const reviewBody = ('), modal.indexOf('const ledgerBody = ('));
  assert.ok(review.length > 0, '找不到核对态代码块');
  assert.match(review, /<NeuSelect\s+value=\{row\.type\}\s+onChange=\{\(e\) => updateRow\(row\.key, \{ type: e\.target\.value as ContractPerformanceType \}\)\}/);
  assert.match(review, /\{CONTRACT_PERFORMANCE_TYPES\.map\(\(t\) => \(\s*<option key=\{t\} value=\{t\}>\{CONTRACT_PERFORMANCE_TYPE_LABEL\[t\]\}<\/option>\s*\)\)\}/);
  assert.match(review, /value=\{row\.title\}\s+onChange=\{\(e\) => updateRow\(row\.key, \{ title: e\.target\.value \}\)\}/);
  assert.match(review, /<input\s+type="date"\s+className="workbench-input w-\[160px\]"\s+value=\{row\.dueDate\}/);
  assert.match(review, /onClick=\{\(\) => removeRow\(row\.key\)\}/);
  // 加行的行键用自增 ref（同一毫秒连点两次 Date.now 会撞键），不再用时间戳；自增在更新函数之外（更新函数须纯）
  assert.match(modal, /const rowSeq = useRef\(0\);/);
  assert.match(modal, /const addRow = \(\) => \{\s*const key = `n\$\{\+\+rowSeq\.current\}`;\s*setRows\(\(rs\) => \[\.\.\.rs, \{ key, type: 'milestone', title: '', dueDate: '', anchorKnown: true, evidence: '' \}\]\);\s*\};/);
  assert.doesNotMatch(modal, /Date\.now\(\)/);
  // 锚不明且日期留空的行才提示；锚已知而无日期 = 真无期限，不强求
  assert.match(review, /\{row\.anchorKnown === false && !row\.dueDate && \(/);
  assert.match(review, /该节点的期限依赖前一节点完成，请人工推算填写/);
  // 提交：底栏「返回」「确认生成（N 条）」→ batchFulfillments；到期日原样送 date 控件原文
  const batch = modal.slice(modal.indexOf('const runBatch = async () => {'), modal.indexOf('const runDone = async () => {'));
  assert.match(batch, /dueDate: r\.dueDate \|\| null,/);
  assert.match(batch, /await batchFulfillments\(\s*contract\.id,\s*items,\s*masterAttachmentId \? \{ masterAttachmentId \} : undefined,\s*\);/);
  assert.doesNotMatch(batch, /new Date\(/, '到期日不在前端换算，固定传 YYYY-MM-DD');
  assert.match(modal, /`确认生成（\$\{rows\.length\} 条）`/);
  assert.match(modal, /const canBatch = editable && canPerform && rowsReady && busy == null;/);
});

test('弹窗：只读视野与合同不可登记节点时收起写操作', () => {
  assert.match(modal, /const writable = !readOnly && canPerform;/);
  assert.match(modal, /const editable = !readOnly;/);
  assert.match(modal, /\{editable && \(\s*<button type="button" onClick=\{\(\) => void runBatch\(\)\}/);
  assert.match(modal, /\{writable && node\.status === 'pending' && \(/);
  assert.match(modal, /\{writable && node\.status === 'exception' && \(/);
  assert.match(modal, /\{writable && node\.status === 'done' && \(/);
  // 失败说明一律经 userFacingMessage 取中文，不把异常的 message 直接放进提示
  assert.ok((modal.match(/userFacingMessage\(error, /g) ?? []).length >= 8, '九类操作各有取中文的失败说明');
  assert.doesNotMatch(modal, /error\.message|e\.message/);
});

// ── ⑦ 台账行操作补全 + proofExempt 免凭证（Task 5c）────────────────────────

/** 台账三种状态行的操作块（pending / exception / done 各一段，止于下一段或表单行） */
function statusBlock(status: 'pending' | 'exception' | 'done'): string {
  const start = `{writable && node.status === '${status}' && (`;
  const next = status === 'pending'
    ? "{writable && node.status === 'exception' && ("
    : status === 'exception'
      ? "{writable && node.status === 'done' && ("
      : '{doneForm?.id === node.id && (';
  return between(modal, start, next);
}

/** 删除按钮的开标签（破坏性操作按 cgzxui 配色须 is-danger；进行中转圈态另断言） */
const DELETE_BTN = /<button type="button" onClick=\{\(\) => void runDelete\(node\)\} disabled=\{busy != null\} className="neu-btn-xs is-danger">/;

test('行操作按状态分流：待履约 = 已完成 / 标记异常 / 编辑 / 删除；异常 = 恢复待履约 / 删除（无编辑 / 重新打开）；已完成锁定只读，只留重新打开（无编辑 / 删除）', () => {
  const pending = statusBlock('pending');
  const exception = statusBlock('exception');
  const done = statusBlock('done');
  // 待履约
  assert.match(pending, /className="neu-btn-xs is-success">\s*<Check size=\{12\} \/>已完成/);
  assert.match(pending, /className="neu-btn-xs is-warning">\s*<AlertTriangle size=\{12\} \/>标记异常/);
  assert.match(pending, /<Pencil size=\{12\} \/>编辑/);
  assert.match(pending, DELETE_BTN, '待履约行删除按钮须 is-danger');
  assert.match(pending, /: <Trash2 size=\{12\} \/>\}删除/, '删除按钮带进行中转圈态');
  // 异常：恢复 + 删除，没有编辑（要改先恢复为待履约）、没有重新打开（那是已完成节点回待履约的入口，异常行走「恢复待履约」）
  assert.match(exception, /: <RotateCcw size=\{12\} \/>\}恢复待履约/);
  assert.match(exception, DELETE_BTN, '异常行删除按钮须 is-danger');
  assert.match(exception, /: <Trash2 size=\{12\} \/>\}删除/);
  assert.doesNotMatch(exception, /编辑|已完成|重新打开/);
  assert.doesNotMatch(exception, /runReopen/, '异常行不得接重新打开');
  // 已完成：只有重新打开（非 danger——回待履约不是破坏性删除），没有编辑 / 删除 / 标记异常 / 恢复待履约
  assert.match(done, /: <Undo2 size=\{12\} \/>\}重新打开/);
  assert.doesNotMatch(done, /编辑|删除|标记异常|恢复待履约/);
  assert.doesNotMatch(done, /runDelete/, '已完成节点锁定，不得接删除');
  // 三段都受 writable 约束（只读 / 合同不可登记时整段不出）
  for (const block of [pending, exception, done]) assert.match(block, /^\{writable && node\.status === '[a-z]+' && \(/);
});

test('删除接线：确认框（danger）→ DELETE 端点 → 刷新；接口封装走 api.delete、路径复数 contracts', () => {
  assert.match(modal, /import \{ useConfirm \} from '@\/components\/workbench\/use-confirm';/);
  assert.match(modal, /const \{ confirm, dialog \} = useConfirm\(\);/);
  // 确认框与弹窗同级渲染（z-[700] 盖在 Modal 之上，这是 useConfirm 的既定叠层做法）
  assert.match(modal, /return \(\s*<>\s*\{dialog\}\s*<Modal\s+open=\{open\}/);
  const runDelete = between(modal, 'const runDelete = async (node: ContractPerformanceNode) => {', 'const runAdd = async () => {');
  assert.match(runDelete, /const ok = await confirm\(\{\s*title: '删除履约节点',\s*message: `确认删除「\$\{node\.title\}」？删除后不可恢复，如仍需跟踪请重新新增节点。`,\s*danger: true,\s*\}\);\s*if \(!ok\) return;/);
  assert.match(runDelete, /setBusy\(`delete:\$\{node\.id\}`\);/);
  assert.match(runDelete, /await deleteFulfillment\(contract\.id, node\.id\);\s*toast\.success\('已删除'\);\s*closeForm\(\);\s*await onChanged\(\);/);
  // 两处删除按钮都走 runDelete
  assert.equal((modal.match(/onClick=\{\(\) => void runDelete\(node\)\}/g) ?? []).length, 2, '待履约行与异常行各一处');
  // 接口封装
  assert.match(api, /export function deleteFulfillment\(contractId: string, fulfillmentId: string\) \{\s*return api\.delete<\{ id: string; deleted: boolean \}>\(\s*`\/contracts\/\$\{encodeURIComponent\(contractId\)\}\/fulfillments\/\$\{encodeURIComponent\(fulfillmentId\)\}`,\s*\);\s*\}/);
});

test('重新打开接线：确认框 → 既有更新端点传 {status:pending}（接口回待履约、清完成时间、凭证不摘；合同步骤已完成后 409）→ 刷新', () => {
  const runReopen = between(modal, 'const runReopen = async (node: ContractPerformanceNode) => {', 'const runEdit = async () => {');
  assert.match(runReopen, /const ok = await confirm\(\{\s*title: '重新打开履约节点',\s*message: `确认重新打开「\$\{node\.title\}」？节点将回到待履约，须重新确认完成后才能标记合同步骤完成。`,\s*danger: true,\s*\}\);\s*if \(!ok\) return;/);
  assert.match(runReopen, /await updateFulfillment\(contract\.id, node\.id, \{ status: 'pending' \}\);\s*toast\.success\('已重新打开'\);\s*await onChanged\(\);/);
  assert.match(statusBlock('done'), /onClick=\{\(\) => void runReopen\(node\)\}/);
});

test('编辑接线：仅待履约行有「编辑」，行内小表单（类型 / 内容 / 到期日 / 备注）→ 既有更新端点传 title / dueDate / type / note → 刷新', () => {
  assert.match(modal, /const \[editForm, setEditForm\] = useState<EditForm \| null>\(null\);/);
  assert.match(modal, /interface EditForm \{\s*id: string;\s*type: ContractPerformanceType;\s*title: string;\s*dueDate: string;\s*note: string;\s*\}/);
  // 起底：类型 / 内容 / 备注取节点现值，到期日取日历日（date 控件原文）
  assert.match(modal, /setEditForm\(\{ id: node\.id, type: node\.type, title: node\.title, dueDate: isoToYmd\(node\.dueDate\), note: node\.note \?\? '' \}\)/);
  const runEdit = between(modal, 'const runEdit = async () => {', 'const runDelete = async (node: ContractPerformanceNode) => {');
  assert.match(runEdit, /if \(!title\) \{ setActionError\('请填写节点内容'\); return; \}/);
  assert.match(runEdit, /await updateFulfillment\(contract\.id, node\.id, \{\s*type: editForm\.type,\s*title,\s*dueDate: editForm\.dueDate \|\| null,\s*note: editForm\.note\.trim\(\),\s*\}\);\s*toast\.success\('已保存'\);\s*setEditForm\(null\);\s*await onChanged\(\);/);
  assert.doesNotMatch(runEdit, /new Date\(/, '到期日不在前端换算，固定传 YYYY-MM-DD');
  // 行内表单：类型下拉 / 内容 / 到期日 date / 备注 + 保存 / 取消
  const form = between(modal, '{editForm?.id === node.id && (', '</Fragment>');
  assert.match(form, /<NeuSelect\s+value=\{editForm\.type\}/);
  assert.match(form, /value=\{editForm\.title\}[\s\S]*?aria-label="编辑节点内容"/);
  assert.match(form, /<input\s+type="date"\s+className="workbench-input w-full"\s+value=\{editForm\.dueDate\}/);
  assert.match(form, /value=\{editForm\.note\}[\s\S]*?aria-label="编辑节点备注"/);
  assert.match(form, /onClick=\{\(\) => void runEdit\(\)\} disabled=\{busy != null \|\| !editForm\.title\.trim\(\)\} className="neu-btn-xs is-success">/);
  assert.match(form, /onClick=\{closeForm\}/);
  // 接口封装：更新端点的类型放开 title / dueDate / type
  const update = decl(api, 'export function updateFulfillment');
  assert.match(update, /title\?: string;\s*dueDate\?: string \| null;\s*type\?: ContractPerformanceType;/);
  assert.match(update, /`\/contracts\/\$\{encodeURIComponent\(contractId\)\}\/fulfillments\/\$\{encodeURIComponent\(fulfillmentId\)\}`,\s*data,/);
});

test('proofExempt 分流：true → 「已完成」出「履约证明（选填）」、留空仅备注即可确认（选了就随请求附上）；false → 维持证明上传硬要求（2026-12-28 用户裁定「应支持上传证明材料」——免凭证放开为选传）', () => {
  // 口径从合同对象读（by-project 已带），只认严格的 true
  assert.match(api, /proofExempt\?: boolean;/);
  assert.match(modal, /const proofExempt = contract\?\.proofExempt === true;/);
  const doneRow = between(modal, '{doneForm?.id === node.id && (', '{exceptionForm?.id === node.id && (');
  // 文件选择在「节点还没有凭证」时一律出现；免凭证合同文案为「（选填）」
  assert.match(doneRow, /\{!node\.proofAssetId && \(\s*<label className=\{`neu-btn-xs cursor-pointer gap-1 \$\{doneForm\.file \? 'is-success' : ''\}`\}/);
  assert.match(doneRow, /proofExempt \? '履约证明（选填）' : '选择履约证明'/);
  // 确认按钮：免凭证时不再要求文件
  assert.match(doneRow, /onClick=\{\(\) => void runDone\(\)\} disabled=\{busy != null \|\| \(!proofExempt && !doneForm\.file && !node\.proofAssetId\)\}/);
  assert.match(doneRow, /placeholder="备注（可不填）"\s+value=\{doneForm\.note\}/);
  // 提交：要凭证的校验仍拦；免凭证直接提交（status:'done' + 可选 note，不带 proofAssetId）
  const runDone = between(modal, 'const runDone = async () => {', 'const runException = async () => {');
  assert.match(runDone, /const needProof = !proofExempt && !node\.proofAssetId;/);
  assert.match(runDone, /if \(needProof && !doneForm\.file && !doneForm\.uploadedAssetId\) \{ setActionError\('请选择履约证明文件'\); return; \}/);
  assert.match(runDone, /await updateFulfillment\(contract\.id, node\.id, \{\s*status: 'done',\s*\.\.\.\(note \? \{ note \} : \{\}\),\s*\.\.\.\(proofAssetId \? \{ proofAssetId \} : \{\}\),\s*\}\);/);
  assert.match(runDone, /uploadContractPerformanceProof\(file, \{/);
  // 台账行证明展示（2026-12-28）：有 proofAsset 时出「证明：<原名>」链接到 /api/upload/files/<id>
  assert.match(modal, /node\.proofAsset && \(/);
  assert.match(modal, /href=\{`\/api\/upload\/files\/\$\{encodeURIComponent\(node\.proofAsset\.id\)\}`\}/);
  assert.match(modal, /证明：\{node\.proofAsset\.originalName \|\| '已上传材料'\}/);
  // 提示文案按口径分流
  assert.match(doneRow, /\{proofExempt\s*\? '本合同的履约节点由合同条款拆分而来，确认完成不要求履约证明（可在完成时选传证明材料留档）；确认后如需调整可重新打开。'/);
  assert.match(doneRow, /: node\.proofAssetId\s*\? '已关联履约证明，确认后节点锁定；如需调整可重新打开。'/);
  assert.match(doneRow, /: '须附履约证明（PDF \/ Word \/ 图片，可不填备注）；确认后节点锁定，如需调整可重新打开。'\}/);
});

test('证明上传成功但确认失败：toast 提示重试确认，重试复用已上传的文件（doneForm.uploadedAssetId），换文件即作废；失败说明按步给', () => {
  const runDone = between(modal, 'const runDone = async () => {', 'const runException = async () => {');
  assert.match(runDone, /const file = doneForm\.file;/);
  assert.match(modal, /interface DoneForm \{\s*id: string;\s*note: string;\s*file: File \| null;\s*uploadedAssetId\?: string;\s*\}/);
  // 只在「选了文件且本次填写期间还没上传过」时上传
  assert.match(runDone, /if \(file && !doneForm\.uploadedAssetId\) \{\s*stage = 'upload';/);
  assert.match(runDone, /uploadedThisTime = true;\s*setDoneForm\(\(s\) => \(s && s\.id === node\.id \? \{ \.\.\.s, uploadedAssetId: uploaded\.id \} : s\)\);\s*stage = 'confirm';/);
  // 确认失败且证明已在（本次上传成功或复用）→ toast 重试确认
  assert.match(runDone, /\} else if \(stage === 'confirm'\) \{\s*if \(uploadedThisTime \|\| doneForm\.uploadedAssetId\) toast\.error\('证明已上传但确认失败，请重试确认'\);/);
  assert.match(runDone, /if \(stage === 'upload'\) \{\s*setActionError\(userFacingMessage\(error, '履约证明上传失败，请重试'\)\);/);
  // 换文件时清掉已上传的那份（不同文件不能复用）
  assert.match(modal, /if \(f\) setDoneForm\(\(s\) => \(s \? \{ \.\.\.s, file: f, uploadedAssetId: undefined \} : s\)\);/);
});

test('弹窗：逾期 = 到期日早于今天且仍待履约（日历日串比较）；到期日显示取日历日', () => {
  assert.match(modal, /const ymd = isoToYmd\(dueDate\);\s*return ymd !== '' && ymd < today;/);
  assert.match(modal, /const \[today\] = useState\(\(\) => todayYmd\(\)\);/);
  assert.match(modal, /pendingNodes\.filter\(\(n\) => isOverdue\(n\.dueDate, today\)\)\.length/);
  assert.match(modal, /\{isoToYmd\(node\.dueDate\) \|\| <span className="text-\[var\(--muted-foreground\)\]">无期限<\/span>\}/);
  for (const label of ['已完成', '异常', '逾期', '待履约']) assert.ok(modal.includes(`>${label}`) || modal.includes(`/>${label}`), `缺少徽章「${label}」`);
});

// ── ⑤ 接口封装 ───────────────────────────────────────────────────────────

test('接口封装：前缀复数 /contracts，批量生成走 POST，按项目管理项取合同用 projectManagementItemId 查询参数', () => {
  assert.match(api, /api\.get<ContractPerformanceContract\[\]>\(`\/contracts\/by-project\?\$\{q\.toString\(\)\}`\)/);
  assert.match(api, /q\.set\('projectManagementItemId', params\.projectManagementItemId\)/);
  assert.match(api, /api\.post<\{ created: number \}>\(`\/contracts\/\$\{encodeURIComponent\(contractId\)\}\/fulfillments\/batch`, \{\s*items,\s*\.\.\.\(source \? \{ source \} : \{\}\),\s*\}\)/);
  assert.match(api, /api\.post<ContractPerformanceNode>\(`\/contracts\/\$\{encodeURIComponent\(contractId\)\}\/fulfillments`, item\)/);
  assert.match(api, /\/fulfillments\/\$\{encodeURIComponent\(fulfillmentId\)\}`,\s*data,/);
  assert.match(api, /api\.upload<\{ id: string; originalName: string \} & Record<string, unknown>>\('\/upload\?category=contract_document', body, opts\)/);
  // 写请求不用 raw（漏 Content-Type 会 200 假成功、4xx 被 resolve 吞掉）
  assert.doesNotMatch(api, /\.raw\b|fetch\(/);
  assert.doesNotMatch(api, /['"`]\/contract\/(by-project|\$\{)/, '前缀是复数 contracts');
});

// ── ⑥ 文案 ───────────────────────────────────────────────────────────────

test('文案：弹窗与接口封装里的用户可见文案（字符串 / 模板串 / JSX 文本）无英文（格式名 PDF / Word 放行）、无端口号、无 emoji、无研发黑话', () => {
  const literals = [...visibleCopy(modal), ...visibleCopy(api)];
  assert.ok(literals.length >= 20, `应扫到足量文案，实际 ${literals.length}`);
  const allow = ['PDF', 'Word'];
  for (const s of literals) {
    const words = s.match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? [];
    assert.deepEqual(words.filter((w) => !allow.includes(w)), [], `文案含英文：${s}`);
    assert.doesNotMatch(s, /:\d{4}\b/, `文案含端口号：${s}`);
    assert.doesNotMatch(s, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, `文案含 emoji：${s}`);
    assert.doesNotMatch(s, /兜底|端点|载荷|幂等|回滚|透传|队列|进程|心跳/, `文案含研发黑话：${s}`);
  }
  // 流程卡入口那一句同样过一遍
  const entryAt = timeline.indexOf("stageKey === 'CONTRACT' && onContractPerformance");
  assert.deepEqual(visibleCopy(timeline.slice(entryAt, entryAt + 800)), ['合同履约']);
  const panelCopy = [
    '还有 ${performancePendingCount} 个节点未确认，请到「合同履约」逐条确认',
    '还有 {performancePendingCount} 个履约节点未确认',
    '已豁免履约检查并完成该阶段',
    '合同履约尚未完成',
    '合同步骤完成前须逐条确认履约节点',
    '取消，先去处理',
    '如：质保期节点需长期跟踪，先行完成合同步骤',
  ];
  for (const s of panelCopy) {
    assert.ok(panel.includes(s), `面板缺少文案「${s}」`);
    assert.deepEqual(s.replace(/\$\{[^}]*\}|\{[^}]*\}/g, '').match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? [], [], `面板文案含英文：${s}`);
  }
});
