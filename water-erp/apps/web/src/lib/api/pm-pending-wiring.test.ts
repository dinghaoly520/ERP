import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const pm = readFileSync(resolve("src/lib/api/project-management.ts"), "utf8");
const announcement = readFileSync(resolve("src/lib/api/announcement.ts"), "utf8");
const editor = readFileSync(resolve("src/components/projects/tender-file-editor-modal.tsx"), "utf8");

/** 取 name 到下一个顶层声明之间的源码 */
const decl = (src: string, name: string) => {
  const from = src.indexOf(name);
  assert.notEqual(from, -1, `找不到 ${name}`);
  const next = src.indexOf("\nexport ", from + name.length);
  return src.slice(from, next === -1 ? undefined : next);
};

test("parseJsonResponse 统一经 parseJsonWithPending", () => {
  assert.match(decl(pm, "async function parseJsonResponse"), /parseJsonWithPending/);
});
test("两个带文件上传的提取封装都经 resolvePending", () => {
  assert.match(decl(pm, "export async function extractInitiationFields"), /resolvePending\(/);
  assert.match(decl(pm, "export async function extractDemandFields"), /resolvePending\(/);
});
test("上传结果类型带处理中与失败字段", () => {
  assert.match(pm, /extractedPending\?: boolean;\s*extractedFailed\?: boolean;\s*pendingJobId\?: string;/);
});
test("公告字段解析经 resolvePending", () => {
  assert.match(decl(announcement, "export function parseAnnouncementFields"), /resolvePending\(/);
});
test("附件 AI 润色的两处直接调用都经 postJsonWithPending", () => {
  assert.equal((editor.match(/postJsonWithPending</g) ?? []).length, 2);
  assert.equal((editor.match(/attachment-ai-polish`/g) ?? []).length, 2);
});

const list = readFileSync(resolve("src/components/upload/upload-progress-list.tsx"), "utf8");
const panel = readFileSync(resolve("src/components/projects/project-detail-panel.tsx"), "utf8");

test("上传行：识别中的条目显示文字识别中而不是已完成", () => {
  assert.match(list, /recognizingIds\?: ReadonlySet<string>/);
  assert.match(list, /文字识别中/);
});
test("上传封装：转后台的提取统一登记跟踪（不经过上传队列的调用方也覆盖）", () => {
  assert.match(decl(pm, "export async function uploadProjectStageAttachment"), /trackStageExtraction\(/);
});
test("详情面板：订阅提取任务事件，结束后合入提取信息；上传行标记识别中", () => {
  assert.match(panel, /subscribeStageExtraction\(/);
  assert.match(panel, /applyExtractedInfo\(/);
  assert.match(panel, /recognizingIds=\{recognizingIds\}/);
  assert.match(panel, /文字识别失败，可重新上传或使用 AI 提取/);
});
test("完成确认弹窗：识别未完成时给出提示", () => {
  assert.match(panel, /不会覆盖本弹窗确认的内容/);
});

// ── Step 5：慢请求转后台后结果晚几分钟才回来，不再等它的地方不写（2026-11-25）。
// 本门户没有组件测试基建，调用点的接线照本文件的做法按源码断言；「只写没动过的字段」的判定
// 是纯函数，行为用例在 lib/tender-write/prefill-from-project.test.ts。──

const wizard = readFileSync(resolve("src/components/projects/announcement-publish-wizard.tsx"), "utf8");
const createDialog = readFileSync(resolve("src/components/projects/create-project-dialog.tsx"), "utf8");
const restartDialog = readFileSync(resolve("src/components/projects/abort-restart-dialog.tsx"), "utf8");
const changeModal = readFileSync(resolve("src/components/projects/change-modal.tsx"), "utf8");
const announcementDialog = readFileSync(resolve("src/components/tender-write/announcement-dialog.tsx"), "utf8");
const supplierModal = readFileSync(resolve("src/components/tender-write/supplier-select-modal.tsx"), "utf8");
const selectionPage = readFileSync(resolve("src/app/(main)/supplier/selection/page.tsx"), "utf8");

/** source 里匹配 pattern 的次数 */
const count = (source: string, pattern: RegExp) => (source.match(pattern) ?? []).length;

test("公告向导：两处解析都带取消信号，结果回来先看这次打开是否已作废", () => {
  const calls = wizard.match(/parseAnnouncementFields\(project\.id, \{[^}]*\}\)/g) ?? [];
  assert.equal(calls.length, 2);
  for (const call of calls) assert.match(call, /signal: parse\.signal/);
  assert.equal(count(wizard, /parse\.isStale\(\)/g), 3); // 缓存路径写草稿前；无缓存路径写草稿前、放开 loading 前
  // 关向导、换项目、重新打开：序号前进并停止重取
  assert.match(wizard, /return \(\) => \{\s*parseSeqRef\.current \+= 1;\s*parseAbortRef\.current\?\.abort\(\);/);
  // 封装把取消信号与总时长上限交给重取
  assert.match(decl(announcement, "export function parseAnnouncementFields"), /resolvePending\(parsed, opts\)/);
});

test("公告向导：缓存恢复路径只写没动过的字段，无缓存路径的整屏等待有上限", () => {
  const cachePath = wizard.slice(wizard.indexOf("if (cachedWiz?.draft) {"), wizard.indexOf("// ── 无缓存：全新预填 ──"));
  assert.match(cachePath, /mergeIfUntouched\(/);
  const noCache = wizard.slice(wizard.lastIndexOf("parseAnnouncementFields(project.id, {"));
  assert.match(noCache, /maxWaitMs: PARSE_MAX_WAIT_MS/);
  assert.equal((wizard.match(/const PARSE_MAX_WAIT_MS = 120_000;/g) ?? []).length, 1);
});

test("采购文件编辑器：两处 AI 请求带取消信号，关面板、关弹窗作废在途请求", () => {
  assert.equal(count(editor, /\}, \{ signal: request\.signal \}\)/g), 2);
  // 关面板即取消：面板关掉后晚到的成功不能再把 aiPhase 置成 diff
  assert.match(editor, /const dismissAi = useCallback\(\(\) => \{ cancelAiRequests\(\);/);
  // 关弹窗或卸载
  assert.match(editor, /useEffect\(\(\) => \{ if \(!isOpen\) return; return cancelAiRequests; \}, \[isOpen, cancelAiRequests\]\);/);
  assert.equal(count(editor, /if \(request\.isStale\(\)\) return;/g), 4);
  // 建议只往没动过的输入框里写
  assert.match(editor, /p\.instruction === instructionAtRequest \? suggestion : p\.instruction/);
});

test("新建项目弹窗、流标重启弹窗：关弹窗作废在途的解析与识别，结果不写、不报错", () => {
  // 上传与重取都挂取消信号：解析各一处（重启弹窗只走一处分支）
  assert.equal(count(createDialog, /signal: controller\.signal/g), 2);
  assert.equal(count(restartDialog, /signal: controller\.signal/g), 1);
  // 每处解析：写状态前、报错前、收尾前；每处识别：写状态前、报错前
  assert.equal(count(createDialog, /if \(session !== sessionSeqRef\.current\) return;/g), 6);
  assert.equal(count(restartDialog, /if \(session !== sessionSeqRef\.current\) return;/g), 4);
  for (const source of [createDialog, restartDialog]) {
    assert.match(source, /sessionSeqRef\.current \+= 1;\s*sessionAbortRef\.current\?\.abort\(\);/);
    // 收尾只收自己那颗转圈
    assert.match(source, /setAiLoading(?:Field)?\(\(prev\) => \(prev === (\w+) \? null : prev\)\);/);
  }
});

test("变更弹窗：提取值只填没动过的字段；弹窗关掉或换项目后晚到的结果不写、不提示", () => {
  assert.match(changeModal, /\(prev\[field\] \?\? ''\) === valueAtRequest \? \{ \.\.\.prev, \[field\]: v \} : prev/);
  assert.equal(count(changeModal, /if \(seq !== aiSeqRef\.current\) return;/g), 3);
  assert.match(changeModal, /return \(\) => \{ aiSeqRef\.current \+= 1; \};/);
});

test("公告弹窗：拟定供应商核对回来时按当前值比对，弹窗关掉后不再弹确认框、不再写字段", () => {
  const fn = announcementDialog.slice(
    announcementDialog.indexOf("const handleSupplierCheck = useCallback("),
    announcementDialog.indexOf("// 联系人手输联动"),
  );
  assert.match(fn, /if \(!mountedRef\.current\) return;/);
  assert.match(fn, /draftRef\.current/); // 比对用当前的值，不是点核对那一刻的
  assert.match(announcementDialog, /return \(\) => \{ mountedRef\.current = false; \};/);
});

test("供应商抽选弹窗：按请求序号丢弃过期的推荐与报错", () => {
  // 打开时的自动推荐、重新推荐各一处：写名单前、报错前
  assert.equal(count(supplierModal, /if \(seq !== reqSeqRef\.current\) return;/g), 4);
  assert.equal(count(supplierModal, /if \(seq === reqSeqRef\.current\) setLoading\(false\)/g), 2);
});

test("供应商选择页：等待期间名单被用户动过或换了项目，晚到的拟定供应商不覆盖名单", () => {
  const effect = selectionPage.slice(
    selectionPage.indexOf("直接采购：拟定供应商自动预填候选名单"),
    selectionPage.indexOf("// 输入状态变化时持久化到 localStorage"),
  );
  assert.match(effect, /if \(!alive\) return;/);
  assert.match(effect, /setShortlist\(\(prev\) => \(prev\.size > 0 \? prev : m\)\)/);
  assert.match(effect, /return \(\) => \{ alive = false; \};/);
});

test("供应商选择页：重置或换项目后晚到的文件分析上下文不写", () => {
  // 上下文是后面 AI 匹配、润色的素材：晚到的是别的项目的摘要，写进去就把 AI 带偏；晚到的失败也不清掉新的
  const contextEffect = selectionPage.slice(
    selectionPage.indexOf("// 加载项目文件分析上下文"),
    selectionPage.indexOf("const selectedProject = useMemo("),
  );
  assert.match(contextEffect, /analyzeProjectManagementItem\(project\.id\)\s*\.then\(\(analysis\) => \{\s*if \(!alive\) return;/);
  assert.match(contextEffect, /\.catch\(\(\) => \{ if \(alive\) setFileAnalysisContext\(''\); \}\);/);
  assert.match(contextEffect, /return \(\) => \{ alive = false; \};/);
});

test("详情面板：晚到的分析、简报、完成结果不写进已切换的项目或步骤", () => {
  assert.match(panel, /const itemIdRef = useRef\(item\.id\);\s*useEffect\(\(\) => \{ itemIdRef\.current = item\.id; \}, \[item\.id\]\);/);
  // 附件变化的文件分析、刷新简报、完成链（跳步骤与豁免框）、豁免完成、直采完成确认弹窗，共七处
  assert.equal(count(panel, /itemIdRef\.current [!=]== (?:item\.id|projectId)/g), 7);
  // 切到未完成的步骤同样作废在途的步骤分析：上一步骤晚到的分析不写进这一步
  const loadStep = panel.slice(
    panel.indexOf("const loadStepAnalysis = useCallback("),
    panel.indexOf("setStepAnalysisTab('file');"),
  );
  assert.ok(loadStep.indexOf("++stepAnalysisSeqRef.current") < loadStep.indexOf("selectedStage.status !== 'COMPLETED'"));
});

test("详情面板：弹窗开着时识别结束的回流推迟到弹窗全关后，换项目作废（2026-11-25 裁定 A）", () => {
  // 弹窗开着：回流推迟（提取信息仍立即合入）
  assert.match(panel, /if \(modalAnyOpenRef\.current\) deferredRefreshRef\.current = true;/);
  // 派生布尔值一条表达式列全面板弹窗；订阅回调读它的实时镜像
  assert.match(panel, /announcementPublishOpen \|\| abortRestartOpen \|\| scorePanelRound != null/);
  assert.match(panel, /useEffect\(\(\) => \{ modalAnyOpenRef\.current = modalAnyOpen; \}\);/);
  // 弹窗从开变关且有一轮被推迟：补一次回流并清掉
  assert.match(panel, /if \(wasOpen && !modalAnyOpen && deferredRefreshRef\.current\) \{\s*deferredRefreshRef\.current = false;\s*handleUpdated\(\)\.catch\(\(\) => \{\}\);/);
  // 换项目：上一项目被推迟的回流作废
  assert.match(panel, /useEffect\(\(\) => \{ deferredRefreshRef\.current = false; \}, \[item\.id\]\);/);
});

test("详情面板：关不掉的弹窗里等慢请求有上限，封装把上限交给重取", () => {
  assert.match(panel, /const DIRECT_ANALYSIS_MAX_WAIT_MS = 180_000;\s*const STAGE_COMPLETE_MAX_WAIT_MS = 120_000;/);
  assert.match(panel, /maxWaitMs: DIRECT_ANALYSIS_MAX_WAIT_MS/);
  // 豁免完成直接传、直采完成确认经 completeStageCore 第三参
  assert.match(panel, /maxWaitMs: STAGE_COMPLETE_MAX_WAIT_MS/);
  assert.match(panel, /\}, STAGE_COMPLETE_MAX_WAIT_MS\);/);
  assert.match(decl(pm, "export async function analyzeDirectProcurement"), /parseJsonResponse\(response, opts\)/);
  assert.match(decl(pm, "export async function updateProjectStage"), /parseJsonResponse\(response, opts\)/);
});

test("详情面板：等待期内提取失败（extractedFailed）也提示用户，不静默成功", () => {
  // 上传成功但提取没成（后端 201 带 extractedFailed）：行上不能只显示「已完成」，
  // 与后台任务 failed 事件的提示同款文案
  assert.match(panel, /if \(result\.extractedFailed\) toast\.warning\('文字识别失败，可重新上传或使用 AI 提取'\)/);
});
