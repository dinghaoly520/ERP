import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { stripComments } from './__tests__/helpers/strip-comments';
import {
  CONTRACT_VERIFY_PASSED_STATUS,
  contractAmountInputError,
  contractVerifyAllChecksPassed,
  contractVerifyPassed,
  fieldsFromProject,
  fieldsFromResult,
  isoToYmd,
  type ContractVerifyRecord,
} from './contract-verify';
import { CHANGE_FIELD_GROUPS } from './change-fields';

/**
 * 合同步骤改造「合同编制」→「合同校验」（2026-12-22，
 * spec docs/superpowers/specs/2026-12-22-contract-verify-design.md §3 前端）。
 *
 * 组件带路由与接口跑不了行为测试，接线照本目录其他用例的做法按源码断言（去注释后读）：
 * 入口标签、结构化合同弹窗下线、完成闸镜像、四个接口的封装与调用、慢接口的「处理中」重取。
 * 纯函数（闸判定、字段回填、金额校验、签订时间取日历日）直接跑行为用例。
 * 合同签订时间（2026-12-22）三处消费点＋时间轴节点的绊线在文件末尾。
 */

const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), 'utf8'));

const timeline = read('../components/projects/project-stage-timeline.tsx');
const panel = read('../components/projects/project-detail-panel.tsx');
const dialog = read('../components/contracts/contract-verify-dialog.tsx');
const pmApi = read('./api/project-management.ts');
const changeModal = read('../components/projects/change-modal.tsx');
const timelineDialog = read('../components/projects/project-timeline-dialog.tsx');

/** 取 name 到下一个顶层声明之间的源码（与 api/pm-pending-wiring.test.ts 同款） */
const decl = (src: string, name: string) => {
  const from = src.indexOf(name);
  assert.notEqual(from, -1, `找不到 ${name}`);
  const next = src.indexOf('\nexport ', from + name.length);
  return src.slice(from, next === -1 ? undefined : next);
};

/** src 下全部非测试源码（去注释），用于「全库零引用」类绊线 */
function sourceFiles(dir: URL, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next') continue;
    const full = new URL(`${dir.href}${name}`);
    if (statSync(full).isDirectory()) {
      sourceFiles(new URL(`${full.href}/`), out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out[full.pathname] = stripComments(readFileSync(full, 'utf8'));
    }
  }
  return out;
}

// ── 纯函数：闸判定 ─────────────────────────────────────────────────────────

function record(overrides: Partial<ContractVerifyRecord>): ContractVerifyRecord {
  return {
    status: 'verified-pass',
    round: 1,
    result: { signedSealed: true, signedSealedEvidence: '落款处双方盖章', partyA: '甲公司', partyB: '乙公司', contractNumber: null, contractAmount: null, paymentPerformance: null, contractSignDate: null },
    checks: { signedSealedOk: true, partyAOk: true, partyBOk: true },
    expected: { partyA: '甲公司', partyB: '乙公司' },
    masterAttachmentId: 'att-1',
    masterAttachmentName: '合同.pdf',
    verifiedAt: '2026-12-22T01:00:00.000Z',
    verifiedBy: 'u1',
    verifiedByName: '张三',
    ...overrides,
  };
}

test('完成闸只认已确认写入与人工确认通过；判定通过/未通过/没有结论都不过', () => {
  assert.deepEqual([...CONTRACT_VERIFY_PASSED_STATUS], ['confirmed', 'manual-passed']);
  assert.equal(contractVerifyPassed(undefined), false);
  assert.equal(contractVerifyPassed(null), false);
  assert.equal(contractVerifyPassed(record({ status: 'verified-pass' })), false);
  assert.equal(contractVerifyPassed(record({ status: 'verified-fail' })), false);
  assert.equal(contractVerifyPassed(record({ status: 'confirmed' })), true);
  assert.equal(contractVerifyPassed(record({ status: 'manual-passed' })), true);
});

test('三项全过看结论自带的 checks；没有 checks 的按状态判', () => {
  assert.equal(contractVerifyAllChecksPassed(null), false);
  assert.equal(contractVerifyAllChecksPassed(record({})), true);
  assert.equal(contractVerifyAllChecksPassed(record({ checks: { signedSealedOk: true, partyAOk: false, partyBOk: true } })), false);
  // 有 checks 时以它为准——接口的 status 正是由它派生（全过=verified-pass）
  assert.equal(contractVerifyAllChecksPassed(record({ status: 'verified-fail' })), true);
  assert.equal(contractVerifyAllChecksPassed(record({ checks: null, status: 'confirmed', result: null })), true);
  assert.equal(contractVerifyAllChecksPassed(record({ checks: null, status: 'manual-passed', result: null })), false, '直接人工通过没有判定，不算三项全过');
});

test('字段回填：模型结果 null 落空串、金额转字符串；已确认写入显示项目现值（签订时间：模型值原样、项目值 ISO 取日历日）', () => {
  const empty = { contractNumber: '', contractAmount: '', paymentPerformance: '', contractSignDate: '' };
  assert.deepEqual(fieldsFromResult(null), empty);
  assert.deepEqual(
    fieldsFromResult({ ...record({}).result!, contractNumber: 'HT-2026-001', contractAmount: 1234500, paymentPerformance: '预付款 30%', contractSignDate: '2026-04-02' }),
    { contractNumber: 'HT-2026-001', contractAmount: '1234500', paymentPerformance: '预付款 30%', contractSignDate: '2026-04-02' },
  );
  assert.deepEqual(
    fieldsFromProject({ contractNumber: 'HT-9', contractAmount: 88.5, paymentPerformance: '见合同', contractSignDate: '2026-04-01T16:00:00.000Z' }),
    { contractNumber: 'HT-9', contractAmount: '88.5', paymentPerformance: '见合同', contractSignDate: '2026-04-02' },
  );
  assert.deepEqual(fieldsFromProject({ contractNumber: null, contractAmount: null, paymentPerformance: null, contractSignDate: null }), empty);
});

test('isoToYmd：ISO 时刻取北京墙上的日历日（UTC 切片会早一天、浏览器时区会漂）；空值/坏值回空串', () => {
  // 2026-04-02 00:00 +08 = 2026-04-01T16:00Z——toISOString().slice(0,10) 会给 04-01
  assert.equal(isoToYmd('2026-04-01T16:00:00.000Z'), '2026-04-02');
  // 当天北京 10:30 仍是 04-02
  assert.equal(isoToYmd('2026-04-02T02:30:00.000Z'), '2026-04-02');
  // 带偏移的 ISO 也认
  assert.equal(isoToYmd('2026-12-31T00:00:00+08:00'), '2026-12-31');
  assert.equal(isoToYmd(''), '');
  assert.equal(isoToYmd(null), '');
  assert.equal(isoToYmd(undefined), '');
  assert.equal(isoToYmd('不是时间'), '');
});

test('金额栏：留空不写；填了须为非负数字', () => {
  assert.equal(contractAmountInputError(''), null);
  assert.equal(contractAmountInputError('   '), null);
  assert.equal(contractAmountInputError('123.45'), null);
  assert.equal(contractAmountInputError('0'), null);
  assert.equal(contractAmountInputError('abc'), '合同金额须为不小于 0 的数字');
  assert.equal(contractAmountInputError('-1'), '合同金额须为不小于 0 的数字');
});

// ── 读源码绊线：入口与下线 ─────────────────────────────────────────────────

test('流程卡快捷入口：合同步骤叫「合同校验」，不再有「合同编制」', () => {
  const labels = decl(timeline, 'const STAGE_ACTION_LABELS');
  assert.match(labels, /CONTRACT:\s*'合同校验'/);
  assert.doesNotMatch(labels, /合同编制/);
});

test('结构化合同弹窗彻底下线：文件已删，全库非测试源码零引用', () => {
  assert.equal(existsSync(new URL('../components/contracts/contract-stage-modal.tsx', import.meta.url)), false, 'contract-stage-modal.tsx 应已删除');
  const files = sourceFiles(new URL('../', import.meta.url));
  const hits = Object.entries(files)
    .filter(([, src]) => /ContractStageModal|contract-stage-modal/.test(src))
    .map(([p]) => p);
  assert.deepEqual(hits, [], `仍有源码引用结构化合同弹窗：${hits.join('、')}`);
  // 它的接口封装（一致性校验/签署/履行/验收）随之无消费方——spec §4「随文件下线一并移除」
  assert.equal(existsSync(new URL('./api/contract.ts', import.meta.url)), false, 'lib/api/contract.ts 应已删除');
  const apiHits = Object.entries(files).filter(([, src]) => /["']@\/lib\/api\/contract["']/.test(src)).map(([p]) => p);
  assert.deepEqual(apiHits, [], `仍有源码引用结构化合同接口封装：${apiHits.join('、')}`);
});

test('面板：CONTRACT 分支打开合同校验弹窗，不再挂 ContractStageModal', () => {
  assert.doesNotMatch(panel, /ContractStageModal|contractStageOpen|setContractStageOpen/);
  assert.match(panel, /import \{ ContractVerifyDialog \} from '\.\.\/contracts\/contract-verify-dialog'/);
  assert.match(panel, /stageKey === 'CONTRACT'\) \{\s*setContractVerifyOpen\(true\);/);
  assert.match(panel, /\{contractVerifyOpen && \(\s*<ContractVerifyDialog/);
  assert.match(panel, /attachments=\{contractVerifyAttachments\}/);
  // 正本候选按当前轮筛 CONTRACT 步骤附件（结论按轮隔离，校验只认本轮）
  assert.match(panel, /s\.stageKey === 'CONTRACT' && \(s\.round \?\? 1\) === contractVerifyRound\)\?\.attachments \?\? \[\]/);
});

test('面板：CONTRACT 步骤描述改为指路「合同校验」', () => {
  assert.match(panel, /请上传合同文件后点击流程卡「合同校验」：AI 判定签字盖章终版并核对双方单位，确认后写入合同信息。/);
  assert.doesNotMatch(panel, /合同订立|结构化合同/);
});

// ── 读源码绊线：完成闸镜像 ─────────────────────────────────────────────────

test('完成闸镜像：结论未过时禁用「标记本阶段完成」并指路', () => {
  // 禁用条件：合同步骤 + 读到结论 + 未过（contractVerifyPassed 与接口同口径）
  assert.match(panel, /const contractVerifyRequired =\s*selectedStage\.stageKey === 'CONTRACT' && contractVerify !== undefined && !contractVerifyPassed\(contractVerify\);/);
  assert.match(panel, /const canCompleteStage =\s*[^;]*!stageProcessing\s*&& !contractVerifyRequired;/);
  // 指路文案挂在按钮 title 上（2026-12-25 起与合同履约完成闸共用一个 title 表达式：校验闸在前，履约待办其次；
  // 履约闸的接线由 contract-performance-wiring.test.ts 守）
  assert.match(panel, /disabled=\{!canCompleteStage \|\| submitting\} title=\{completeBlockTitle\}/);
  assert.match(panel, /const completeBlockTitle = contractVerifyRequired\s*\?\s*'请先完成合同校验'/);
  // 镜像来源：进入面板/换轮读一次 + 弹窗回写；快照按项目＋轮次存，对不上当没读到（不拦）
  assert.match(panel, /getContractVerify\(item\.id\)/);
  assert.match(panel, /onVerdictChange=\{\(verdict\) => setContractVerifySnapshot\(/);
  assert.match(panel, /contractVerifySnapshot\.projectId === item\.id && contractVerifySnapshot\.round === contractVerifyRound/);
});

// ── 读源码绊线：接口封装与调用 ─────────────────────────────────────────────

test('接口封装：四个端点路径与请求体', () => {
  assert.match(decl(pmApi, 'export async function getContractVerify'), /contract-verify`, \{\s*method: 'GET'/);
  assert.match(decl(pmApi, 'export async function verifyContract'), /contract-verify`, \{\s*method: 'POST',[\s\S]*?body: JSON\.stringify\(\{ masterAttachmentId \}\)/);
  assert.match(decl(pmApi, 'export async function confirmContractVerify'), /contract-verify\/confirm`, \{\s*method: 'POST',[\s\S]*?body: JSON\.stringify\(body\)/);
  assert.match(decl(pmApi, 'export async function manualPassContractVerify'), /contract-verify\/manual-pass`, \{\s*method: 'POST',[\s\S]*?body: JSON\.stringify\(\{ reason \}\)/);
});

test('发起校验是慢接口：走「处理中」重取封装，拿到结论才返回', () => {
  const verify = decl(pmApi, 'export async function verifyContract');
  // 等待上限内没跑完回 202 { pending, jobId }——与资格条款提取同款：parseJsonResponse 认 202、resolvePending 兜已解析体、总上限 20 分钟
  assert.match(verify, /parseJsonResponse<ContractVerifyRecord>\(response, pollOpts\)/);
  assert.match(verify, /return resolvePending\(result, pollOpts\)/);
  assert.match(verify, /maxWaitMs: opts\?\.maxWaitMs \?\? PM_PENDING_MAX_WAIT_MS/);
  assert.match(verify, /signal: opts\?\.signal/, '取消信号对首发和重取都生效');
  assert.match(pmApi, /import \{ PM_PENDING_MAX_WAIT_MS, parseJsonWithPending, resolvePending, type PendingPollOptions \} from '\.\/pm-pending'/);
  // 同步端点不套重取（接口没标 PmiPending）
  assert.doesNotMatch(decl(pmApi, 'export async function confirmContractVerify'), /resolvePending|pollOpts/);
  assert.doesNotMatch(decl(pmApi, 'export async function manualPassContractVerify'), /resolvePending|pollOpts/);
});

test('弹窗：四个调用都接上，成功提示与回传口径', () => {
  assert.match(dialog, /getContractVerify\(project\.id\)/, '进入读当前轮结论');
  assert.match(dialog, /await verifyContract\(project\.id, selectedId, \{ signal: controller\.signal \}\)/);
  assert.match(dialog, /await confirmContractVerify\(project\.id, \{/);
  assert.match(dialog, /await manualPassContractVerify\(project\.id, reason\)/);
  // 确认写入只送非空字段，金额转数字
  const confirmCall = dialog.slice(dialog.indexOf('await confirmContractVerify(project.id, {'), dialog.indexOf('await confirmContractVerify(project.id, {') + 400);
  assert.match(confirmCall, /\.\.\.\(contractNumber \? \{ contractNumber \} : \{\}\)/);
  assert.match(confirmCall, /\.\.\.\(amount \? \{ contractAmount: Number\(amount\) \} : \{\}\)/);
  assert.match(confirmCall, /\.\.\.\(paymentPerformance \? \{ paymentPerformance \} : \{\}\)/);
  assert.match(dialog, /toast\.success\('已写入项目基本信息'\)/);
  assert.match(dialog, /onConfirmed\?\.\(\);\s*onClose\(\);/, '确认写入后刷新项目并关闭');
  assert.match(dialog, /toast\.success\('已人工确认通过，理由已留痕'\)/);
  // 人工确认通过理由必填（按钮禁用 + 提交前再判）
  assert.match(dialog, /disabled=\{manualPassing \|\| !manualReason\.trim\(\)\}/);
  assert.match(dialog, /if \(!reason\) \{ setActionError\('请填写人工确认通过的理由'\); return; \}/);
  assert.match(dialog, /maxLength=\{CONTRACT_VERIFY_REASON_MAX\}/);
  // 失败说明一律经 userFacingMessage 取中文（校验 / 确认写入 / 人工通过三处）
  assert.equal((dialog.match(/userFacingMessage\(error, /g) ?? []).length, 3);
  assert.doesNotMatch(dialog, /error\.message|e\.message/, '不得把异常的 message 直接放进提示');
});

test('弹窗壳：与通知书弹窗同款近全屏向导壳', () => {
  assert.match(dialog, /className="fixed inset-0 z-\[500\] flex flex-col"/);
  assert.match(dialog, /className="relative z-10 mx-5 my-5 flex flex-1 flex-col overflow-hidden rounded-\[28px]"/);
  assert.match(dialog, /linear-gradient\(170deg, oklch\(1 0 0 \/ 0\.94\), oklch\(0\.988 0\.005 258 \/ 0\.62\)\)/);
  assert.match(dialog, /inset 2px 3px 8px oklch\(0\.5 0\.04 258 \/ 0\.1\), inset -1px -1px 3px oklch\(1 0 0 \/ 0\.55\)/, '内凹浅底滚动体');
  assert.match(dialog, /<ScrollText size=\{17\} className="text-\[var\(--accent\)\]" \/>/, '头部图标井');
  assert.match(dialog, /<div className="truncate text-\[0\.92rem\] font-semibold tracking-\[-0\.02em\] text-\[var\(--foreground\)\]">合同校验<\/div>/);
  assert.ok((dialog.match(/neu-btn-(primary|soft) !h-\[34px\]/g) ?? []).length >= 6, '底栏 34px 按钮组');
});

test('弹窗：三项判定逐条显示，期望值与实取都亮出来', () => {
  for (const title of ['签字盖章终版', '甲方＝自身单位', '乙方＝中标人']) {
    assert.ok(dialog.includes(`title: '${title}'`), `缺少判定行「${title}」`);
  }
  assert.match(dialog, /期望：\$\{verdict\.expected\?\.partyA \|\| '（项目未登记归属公司）'\}/);
  assert.match(dialog, /实取：\$\{verdict\.result\.partyA \|\| '未识别'\}/);
  assert.match(dialog, /依据：\$\{verdict\.result\.signedSealedEvidence\}/);
  // 无附件时指路步骤上传区；正本单选
  assert.match(dialog, /请先在步骤上传区上传合同文件/);
  assert.match(dialog, /type="radio"\s*name="contract-master"/);
});

test('弹窗：底栏按结论状态出按钮', () => {
  assert.match(dialog, /确认并写入基本信息/);
  assert.match(dialog, /重新校验/);
  assert.match(dialog, /人工确认通过/);
  assert.match(dialog, /开始校验/);
  // 判定通过才出确认写入；判定未通过（或没有附件）才出人工确认通过；已确认/已人工通过只剩重新校验
  assert.match(dialog, /const canConfirm = verdict\?\.status === 'verified-pass';/);
  assert.match(dialog, /const canManualPass = verdict\?\.status === 'verified-fail' \|\| \(!verdict && attachments\.length === 0\);/);
});

// ── 合同签订时间（2026-12-22）：三处消费点＋时间轴节点 ───────────────────────────

test('签订时间 ①合同校验弹窗：③合同信息有 date 控件，随确认写入送 contractSignDate（留空不送）', () => {
  // ③ 合同信息区里的 date 控件绑定 contractSignDate（type="date" 原文 YYYY-MM-DD）；区段止于人工确认通过区的标题
  const section = dialog.slice(dialog.indexOf('③ 合同信息'), dialog.indexOf('>人工确认通过</span>'));
  assert.match(section, /<span className="text-xs font-semibold text-\[var\(--foreground\)\]">签订时间<\/span>/);
  assert.match(section, /<input\s+type="date"\s+className="neu-input mt-1 text-sm"\s+value=\{fields\.contractSignDate\}/);
  assert.match(section, /onChange=\{\(e\) => setFields\(\(f\) => \(\{ \.\.\.f, contractSignDate: e\.target\.value \}\)\)\}/);
  // 随确认写入一起送：非空才带键
  const confirmCall = dialog.slice(dialog.indexOf('await confirmContractVerify(project.id, {'), dialog.indexOf('await confirmContractVerify(project.id, {') + 500);
  assert.match(confirmCall, /\.\.\.\(signDate \? \{ contractSignDate: signDate \} : \{\}\)/);
  assert.match(dialog, /const signDate = fields\.contractSignDate\.trim\(\);/);
  // 初值与回填走同一份四字段形状（EMPTY 常量含签订时间，漏了会让 undefined 进 date 控件）
  assert.match(dialog, /useState<ContractVerifyFieldInput>\(\{ \.\.\.EMPTY_CONTRACT_VERIFY_FIELDS \}\)/);
  // 接口封装的请求体类型带 contractSignDate
  const body = decl(pmApi, 'export interface ContractVerifyConfirmBody');
  assert.match(body, /contractSignDate\?: string;/);
  // 已确认写入的回显文案里字段中文名有「签订时间」
  assert.match(dialog, /CONTRACT_VERIFY_FIELD_LABEL\[k as keyof typeof CONTRACT_VERIFY_FIELD_LABEL\]/);
});

test('签订时间 ②详情面板合同区：「签订时间」行读 item.contractSignDate、YYYY-MM-DD 显示、点击指向「变更 / 补遗」', () => {
  // 合同区：从「合同」标题起到「阶段提示」容器止（两处 JSX 注释已去，按可见标记定位）
  const contractBlock = panel.slice(
    panel.indexOf('tracking-[-0.02em] text-[color:var(--foreground)]">合同</span>'),
    panel.indexOf('className="flex items-start gap-3 rounded-xl bg-[color-mix(in_oklch,var(--accent-soft)_30%,transparent)] px-4 py-3"'),
  );
  assert.ok(contractBlock.length > 0, '找不到合同区');
  assert.match(contractBlock, /<span className="text-\[10px\] font-semibold uppercase tracking-\[0\.08em\] text-\[color:var\(--muted-foreground\)\]">签订时间<\/span>/);
  // 显示：isoToYmd(item.contractSignDate)（北京零点时刻取日历日，不走 toLocaleDateString）；空值「待补充」
  assert.match(contractBlock, /\{isoToYmd\(item\.contractSignDate\) \|\| '待补充'\}/);
  assert.match(panel, /import \{ contractVerifyPassed, isoToYmd, type ContractVerifyRecord \} from '@\/lib\/contract-verify';/);
  // 可编辑通道=变更弹窗（基本信息唯一人工编辑通道）：点击走 handleStartEdit('contractSignDate')，不在这里直改
  assert.match(contractBlock, /onClick=\{\(\) => handleStartEdit\('contractSignDate', item\.contractSignDate \?\? ''\)\}/);
  assert.doesNotMatch(contractBlock, /editingField === 'contractSignDate'/, '签订时间不走行内编辑（只读化后基本信息只经变更弹窗）');
  // 行位置：紧跟合同编号之后、支付及履约内容之前
  assert.ok(contractBlock.indexOf('签订时间') > contractBlock.indexOf('合同编号') && contractBlock.indexOf('签订时间') < contractBlock.indexOf('支付及履约内容'));
});

test('签订时间 ②变更弹窗：白名单登记为合同组 date 类，三处 DateTime 列处理点都认它（现值转日历日 / 提交转北京零点 ISO / 成文留痕纯日期）', () => {
  const def = CHANGE_FIELD_GROUPS.find(g => g.key === 'contract')?.fields.find(f => f.field === 'contractSignDate');
  assert.deepEqual(def, { field: 'contractSignDate', label: '签订时间', kind: 'date', target: 'PMI' });
  // 三处处理点共用一个集合，集合里有它——漏一处就会把裸 YYYY-MM-DD 当文本写（Prisma 按 UTC 午夜落、差 8 小时）
  assert.match(changeModal, /const DATE_ONLY_PMI_FIELDS = new Set\(\['initiationDate', 'contractSignDate'\]\);/);
  assert.match(changeModal, /if \(DATE_ONLY_PMI_FIELDS\.has\(f\)\) return isoToDatetimeLocal\(pm\[f\] as string\)\.slice\(0, 10\);/);
  assert.match(changeModal, /if \(f\.field === 'bidOpeningTime' \|\| DATE_ONLY_PMI_FIELDS\.has\(f\.field\)\) \{ fields\[f\.field\] = localInputToIso\(v\); continue; \}/);
  assert.match(changeModal, /if \(f !== 'bidOpeningTime' && !DATE_ONLY_PMI_FIELDS\.has\(f\)\) return v;/);
  assert.match(changeModal, /return f === 'bidOpeningTime' \? local\.replace\('T', ' '\) : local\.slice\(0, 10\);/);
});

test('签订时间 ③时间轴：弹窗按节点数组逐条渲染、不按 key 过滤——后端 timeline 的 contractSignDate 节点（无值不出现）原样上屏', () => {
  // 节点清单在接口 timeline.service（按轮给出，节点有值才出现）；弹窗这边不得有会漏掉新节点的 key 白名单
  assert.match(timelineDialog, /\{r\.nodes\.map\(\(n, i\) => \{/);
  assert.doesNotMatch(timelineDialog, /\['initiation'|'bidOpening',\s*'evaluationEnd'|key === 'contractSign'|n\.key ===/);
  // 节点时间按 ISO 直接格式化（签订时间是北京零点时刻：北京时间浏览器显示「2026/4/2」不带时分）
  assert.match(timelineDialog, /const fmtNode = \(n: TimelineNode\) => \(!n\.time \? '未登记' : n\.timeEnd \? fmtAcquireRangeISO\(n\.time, n\.timeEnd\) : fmt\(n\.time\)\);/);
});
