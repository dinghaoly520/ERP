import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripComments } from './helpers/strip-comments';
import {
  CONTRACT_PERFORMANCE_TYPE_LABEL,
  contractCanPerform,
  countPendingPerformance,
  pickPerformanceContract,
  type ContractPerformanceContract,
} from '../api/contract-performance';

/**
 * 合同履约管理前端接线守卫（spec docs/superpowers/specs/2026-12-25-contract-performance-design.md §前端，
 * 计划 Task 5）。组件带路由跑不了行为测试，接线照本目录其他用例的做法按源码断言（去注释后读）：
 * ① 「合同履约」按钮出现条件绑定校验结论的履约节点提案、无提案不渲染；② 完成按钮禁用并入 performancePending；
 * ③ 弹窗两态——已生成后无批量入口、未生成时核对表可编辑且提交走批量端点；④ 完成闸的豁免复用既有对话框；
 * ⑤ 接口封装的路径与请求体；⑥ 文案无英文。纯函数（待办计数 / 目标合同挑选）直接跑行为用例。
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

test('类型标签表四值齐全，milestone 叫「履约节点」', () => {
  assert.deepEqual(CONTRACT_PERFORMANCE_TYPE_LABEL, { delivery: '交付', payment: '付款', acceptance: '验收', milestone: '履约节点' });
});

// ── ① 入口：出现条件绑定履约节点提案，无提案不渲染 ───────────────────────

test('面板：「合同履约」入口出现条件 = 当前轮校验结论的 performanceNodes 条数 > 0；无提案传 undefined（流程卡不渲染，不是禁用）', () => {
  assert.match(panel, /const performanceProposalCount = contractVerify\?\.performanceNodes\?\.length \?\? 0;/);
  assert.match(panel, /onContractPerformance=\{performanceProposalCount > 0 \? \(\) => setContractPerformanceOpen\(true\) : undefined\}/);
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
  // 弹窗挂载：合同数据由面板传入，每次操作后重读台账并刷新项目
  assert.match(panel, /import \{ ContractPerformanceModal \} from '\.\/contract-performance-modal';/);
  assert.match(panel, /\{contractPerformanceOpen && \(\s*<ContractPerformanceModal\s+open\s+onClose=\{\(\) => setContractPerformanceOpen\(false\)\}\s+project=\{localItem\}\s+contract=\{performanceContract\}\s+verifyRecord=\{contractVerify \?\? null\}\s+readOnly=\{actionsDisabled\}\s+onChanged=\{async \(\) => \{ await reloadPerformance\(\); await handleUpdated\(\); \}\}/);
});

// ── ③ 弹窗两态 ───────────────────────────────────────────────────────────

test('弹窗：壳走 workbench Modal（size lg、图标 CalendarClock、标题「合同履约」），两态按合同有没有台账节点切换', () => {
  assert.match(modal, /<Modal\s+open=\{open\}[\s\S]*?size="lg"\s+icon=\{<CalendarClock size=\{14\} strokeWidth=\{1\.5\} \/>\}\s+title="合同履约"/);
  assert.match(modal, /const generated = nodes\.length > 0;/);
  assert.match(modal, /\{generated \? ledgerBody : reviewBody\}/);
  assert.match(modal, /const footer = generated \? \(/);
});

test('弹窗：已生成（fulfillments>0）时没有「确认生成」/批量入口，只剩台账列表与单条操作', () => {
  const ledger = modal.slice(modal.indexOf('const ledgerBody = ('), modal.indexOf('const footer = generated ? ('));
  assert.ok(ledger.length > 0, '找不到台账态代码块');
  assert.doesNotMatch(ledger, /batchFulfillments|确认生成/, '台账态不得再有批量生成入口（防重拆清掉已完成进度）');
  const footer = modal.slice(modal.indexOf('const footer = generated ? ('), modal.indexOf('return (\n    <Modal'));
  const ledgerFooter = footer.slice(0, footer.indexOf(') : (\n    <div className="neu-btn-group">\n      <button type="button" onClick={onClose} disabled={busy != null} className="neu-btn-soft">返回</button>'));
  assert.ok(ledgerFooter.length > 0, '找不到台账态底栏');
  assert.match(ledgerFooter, /关闭/);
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
  assert.match(modal, /const addRow = \(\) =>\s*setRows\(\(rs\) => \[\.\.\.rs, \{ key: `n\$\{Date\.now\(\)\}`, type: 'milestone', title: '', dueDate: '', anchorKnown: true, evidence: '' \}\]\);/);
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

test('弹窗：只读视野与合同不可登记节点时收起写操作；已完成须带履约证明（接口口径）', () => {
  assert.match(modal, /const writable = !readOnly && canPerform;/);
  assert.match(modal, /const editable = !readOnly;/);
  assert.match(modal, /\{editable && \(\s*<button type="button" onClick=\{\(\) => void runBatch\(\)\}/);
  assert.match(modal, /\{writable && node\.status === 'pending' && \(/);
  assert.match(modal, /if \(!doneForm\.file && !node\.proofAssetId\) \{ setActionError\('请选择履约证明文件'\); return; \}/);
  assert.match(modal, /uploadContractPerformanceProof\(doneForm\.file, \{/);
  // 失败说明一律经 userFacingMessage 取中文，不把异常的 message 直接放进提示
  assert.ok((modal.match(/userFacingMessage\(error, /g) ?? []).length >= 5);
  assert.doesNotMatch(modal, /error\.message|e\.message/);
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
