import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripComments } from './__tests__/helpers/strip-comments';

/**
 * 资格条件条款面板在公告发布向导里的接线（2026-12-11 资格条款流）。
 *
 * 面板与向导都带路由、接口和大模型，跑不了行为测试；发布闸、发布载荷、草稿保留这几条靠「读源码」守着：
 * 任何一处被改名、挪走或绕开，这里就红。闸与载荷本身是纯函数，由 qualification-clause-gate.test.ts 按行为测。
 *
 * 检查函数都拿源码串当入参：头三条用例拿样本试它们——缺哪一处要报得出哪一处，不报就是检查失灵；
 * 后三条才是对真实源码的检查。源码先去注释（本门户共用的那一份）：被注释掉的一段不算在用。
 * 引号写法不钉：单引号、双引号都认，免得改一次格式就红。
 */

const read = (rel: string) => stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'));

const count = (src: string, part: string) => src.split(part).length - 1;

/** 两种引号写成的同一个字符串字面量 */
const quoted = (text: string) => `(["'])${text}\\1`;

/**
 * 从 head（函数或效果的写法，写到左花括号为止）起，取与那个左花括号配对的右花括号之间的正文；取不到返回 null。
 * 引号里的花括号不计。只用在函数体这种短段落上：正则字面量里的花括号不认，行尾注释里的也不认。
 */
function bodyOf(src: string, head: string): string | null {
  const at = src.indexOf(head);
  if (at < 0) return null;
  const open = src.indexOf('{', at);
  if (open < 0) return null;
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i]!;
    if (quote !== null) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  return null;
}

/** 面板那一段 JSX（从开标签到自闭合）；没渲染面板时返回 null */
function panelTag(src: string): string | null {
  const at = src.indexOf('<QualificationClausePanel');
  if (at < 0) return null;
  const end = src.indexOf('/>', at);
  return end < 0 ? null : src.slice(at, end + 2);
}

/** 「确认发布」按钮的 disabled 表达式：onClick={handlePublish} 之后的那一个属性；取不到返回 null */
function publishDisabledExpr(src: string): string | null {
  const m = /onClick=\{handlePublish\}\s*disabled=\{([^\n]*?)\}/.exec(src);
  return m === null ? null : m[1]!;
}

/** 源码里用引号写死的 className 里的各个类名（模板串写的不取） */
function classTokens(src: string): string[] {
  const names: string[] = [];
  for (const m of src.matchAll(/className=(["'])(.*?)\1/g)) names.push(...m[2]!.split(/\s+/).filter(Boolean));
  return names;
}

/** 向导接线的全部检查：返回不满足的说明，空数组＝全部满足 */
function wizardProblems(src: string): string[] {
  const problems: string[] = [];
  const need = (what: string, ok: boolean) => { if (!ok) problems.push(what); };

  need('应从本目录引入条款面板', new RegExp(`import \\{ QualificationClausePanel \\} from ${quoted('./qualification-clause-panel')};`).test(src));
  need('条款面板应恰好渲染一处', count(src, '<QualificationClausePanel') === 1);
  need('条款面板只在跨设备预取完成后的采购公告类目下渲染', new RegExp(`cacheSynced && category === ${quoted('procurement_document')} && \\(\\s*<QualificationClausePanel`).test(src));
  const tag = panelTag(src);
  if (tag === null) return problems;

  for (const prop of [
    "key={officialTender?.id ?? ''}",
    'projectId={project.id}',
    'sourceAttachmentId={officialTender?.id ?? null}',
    'draft={clauseDraft}',
    'setDraft={setClauseDraft}',
    'confirmed={clauseConfirmed}',
    'setConfirmed={setClauseConfirmed}',
    'onExtractingChange={setClauseExtracting}',
  ]) {
    need(`面板应带 ${prop}`, tag.includes(prop) || tag.includes(prop.replaceAll("'", '"')));
  }

  need(
    '「确认发布」按钮应过资格条件条款的发布闸（含正式盖章版指针与提取在途态）',
    publishDisabledExpr(src) === 'busy || publishBlockedByClauses(category, clauseDraft, clauseConfirmed, officialTender?.id ?? null, clauseExtracting)',
  );
  need(
    '发布载荷应在 metadata 之后带上条款确认稿，并带当前正式盖章版指针（标记取消时不带）',
    /metadata: meta,\s*\.\.\.\(buildQualificationClausesPayload\(category, clauseDraft, officialTender\?\.id \?\? null\) \?\? \{\}\),/.test(src),
  );
  need(
    '向导重新打开时应清空条款草稿、确认与提取在途态',
    /setSunshineModalOpen\(false\);\s*setClauseDraft\(null\);\s*setClauseConfirmed\(false\);\s*setClauseExtracting\(false\);/.test(src),
  );
  const blankCheckAt = src.indexOf('findBlankClauseNumber(category, clauseDraft, officialTender?.id ?? null)');
  const dupCheckAt = src.indexOf('checkAnnouncementDuplicate(');
  need(
    '发布前在查重之前前置校验空白条款行并指名序号',
    blankCheckAt >= 0 && (dupCheckAt < 0 || blankCheckAt < dupCheckAt) && src.includes('条资格条件条款内容为空'),
  );
  return problems;
}

/** 面板自己的全部检查：返回不满足的说明，空数组＝全部满足 */
function panelProblems(src: string): string[] {
  const problems: string[] = [];
  const need = (what: string, ok: boolean) => { if (!ok) problems.push(what); };

  need(
    '带着对得上当前正式盖章版的草稿进来不重新提取；没有草稿、或标记已被取消时不发请求',
    new RegExp(`useState<Phase>\\(\\(\\) => \\(draft && sourceAttachmentId \\? ${quoted('ok')} : sourceAttachmentId \\? ${quoted('extracting')} : ${quoted('no_source')}\\)\\)`).test(src),
  );
  const mount = bodyOf(src, 'useEffect(() => {');
  need(
    '没有草稿时挂载后自动提取',
    mount !== null && new RegExp(`if \\(phase !== ${quoted('extracting')}\\) return;`).test(mount) && /extract\(\);/.test(mount),
  );
  const cleanup = bodyOf(src, 'useEffect(() => () => {');
  need(
    '卸载时作废在途提取：作废序号并中止请求',
    cleanup !== null && cleanup.includes('runToken.current += 1;') && cleanup.includes('abortRef.current?.abort();'),
  );
  need('提取请求应可中止', src.includes('extractQualificationClauses(projectId, sourceAttachmentId, { signal: controller.signal })'));
  need('提取失败的原因应经 userFacingMessage 取', src.includes('userFacingMessage(e, '));
  need('结果回来先对序号，旧结果不写', count(src, 'if (runToken.current !== token) return;') >= 2);
  const replaceRows = bodyOf(src, 'function replaceRows(');
  const reextract = bodyOf(src, 'function reextract(');
  need(
    '改、删、加任一条款后确认失效；重新提取先作废确认',
    replaceRows !== null && replaceRows.includes('setConfirmed(false);'),
  );
  need(
    '重新提取先作废确认，再发请求',
    reextract !== null && reextract.includes('setConfirmed(false);') && reextract.includes('void extract();'),
  );
  need(
    '提取所用的正式盖章版已变时：勾选作废、不可再勾',
    src.includes('isClauseDraftStale(draft, sourceAttachmentId)') && src.includes('checked={confirmed && !stale}') && src.includes('disabled={stale}'),
  );
  need(
    '提取在途态同步给父组件，卸载时还原为 false',
    new RegExp(`onExtractingChange\\?\\.\\(phase === ${quoted('extracting')}\\)`).test(src)
      && src.includes('return () => onExtractingChange?.(false);'),
  );

  // 面板不在红牌闸的执法范围里，这里替它守着（cgzxui：单一样式来源、不给容器加框线、不用纯白底与预设阴影）
  need('不写内联样式', !src.includes('style={{'));
  const tokens = classTokens(src);
  need('不用纯白底类', !tokens.some((t) => t === 'bg-white' || t.startsWith('bg-white/')));
  need('不给容器加框线', !tokens.some((t) => t === 'border' || t.startsWith('border-')));
  need('不用预设阴影类', !tokens.some((t) => /^shadow-(sm|md|lg|xl|2xl|3xl)$/.test(t)));
  return problems;
}

/** 接口封装的全部检查：返回不满足的说明，空数组＝全部满足 */
function apiProblems(projectManagementSrc: string, announcementSrc: string): string[] {
  const problems: string[] = [];
  const need = (what: string, ok: boolean) => { if (!ok) problems.push(what); };

  need('应有资格条件提取的接口封装', /export async function extractQualificationClauses\(/.test(projectManagementSrc));
  need(
    '提取走慢接口：等不到结果时凭单号重取，并显式传入 20 分钟总上限',
    /\/qualification-clauses\/extract`[\s\S]{0,600}?PM_PENDING_MAX_WAIT_MS/.test(projectManagementSrc)
      && /\/qualification-clauses\/extract`[\s\S]{0,600}?parseJson(?:Response|WithPending)</.test(projectManagementSrc)
      && /return resolvePending\(result, pollOpts\);/.test(projectManagementSrc),
  );
  need(
    '创建公告的参数应接受条款确认稿与提取留痕',
    /qualificationClauses\?: Array</.test(announcementSrc) && /qualificationClauseProvenance\?: Record<string, unknown>;/.test(announcementSrc),
  );
  return problems;
}

// ── 取样：先证明三组检查缺哪一处都报得出来 ──

const GATE_CALL = 'busy || publishBlockedByClauses(category, clauseDraft, clauseConfirmed, officialTender?.id ?? null, clauseExtracting)';

const GOOD_WIZARD = [
  "import { QualificationClausePanel } from './qualification-clause-panel';",
  '  setSunshineModalOpen(false);',
  '  setClauseDraft(null);',
  '  setClauseConfirmed(false);',
  '  setClauseExtracting(false);',
  '  const blankClauseNo = findBlankClauseNumber(category, clauseDraft, officialTender?.id ?? null);',
  '  if (blankClauseNo !== null) { toast.error(`第 ${blankClauseNo} 条资格条件条款内容为空`); return; }',
  '  await checkAnnouncementDuplicate({});',
  '        metadata: meta,',
  '        ...(buildQualificationClausesPayload(category, clauseDraft, officialTender?.id ?? null) ?? {}),',
  "                    {cacheSynced && category === 'procurement_document' && (",
  '                      <QualificationClausePanel',
  "                        key={officialTender?.id ?? ''}",
  '                        projectId={project.id}',
  '                        sourceAttachmentId={officialTender?.id ?? null}',
  '                        draft={clauseDraft}',
  '                        setDraft={setClauseDraft}',
  '                        confirmed={clauseConfirmed}',
  '                        setConfirmed={setClauseConfirmed}',
  '                        onExtractingChange={setClauseExtracting}',
  '                      />',
  '                    )}',
  '                <button',
  '                  onClick={handlePublish}',
  `                  disabled={${GATE_CALL}}`,
  '                  className="neu-btn-primary !h-[34px] disabled:opacity-50"',
  '                >',
].join('\n');

test('取样·向导：齐全时没有问题；闸被绕开/不判过期/不判在途、缺 cacheSynced 前置、载荷或重开清空被删、空白行校验缺失、面板少属性或被注释掉都报得出', () => {
  assert.deepEqual(wizardProblems(stripComments(GOOD_WIZARD)), []);

  const cases: Array<[string, string, string, string]> = [
    ['发布闸被绕开', GATE_CALL, '', '「确认发布」按钮应过资格条件条款的发布闸（含正式盖章版指针与提取在途态）'],
    ['发布闸不判在途', ', clauseExtracting', '', '「确认发布」按钮应过资格条件条款的发布闸（含正式盖章版指针与提取在途态）'],
    ['面板没等跨设备预取完成', 'cacheSynced && ', '', '条款面板只在跨设备预取完成后的采购公告类目下渲染'],
    ['面板挂错类目', "cacheSynced && category === 'procurement_document' && (", '', '条款面板只在跨设备预取完成后的采购公告类目下渲染'],
    ['载荷没带条款', '        ...(buildQualificationClausesPayload(category, clauseDraft, officialTender?.id ?? null) ?? {}),\n', '', '发布载荷应在 metadata 之后带上条款确认稿，并带当前正式盖章版指针（标记取消时不带）'],
    ['载荷不传当前指针', 'buildQualificationClausesPayload(category, clauseDraft, officialTender?.id ?? null)', 'buildQualificationClausesPayload(category, clauseDraft)', '发布载荷应在 metadata 之后带上条款确认稿，并带当前正式盖章版指针（标记取消时不带）'],
    ['重开没清草稿', '  setClauseDraft(null);\n', '', '向导重新打开时应清空条款草稿、确认与提取在途态'],
    ['重开没清在途态', '  setClauseExtracting(false);\n', '', '向导重新打开时应清空条款草稿、确认与提取在途态'],
    ['没前置校验空白条款行', '  const blankClauseNo = findBlankClauseNumber(category, clauseDraft, officialTender?.id ?? null);\n', '', '发布前在查重之前前置校验空白条款行并指名序号'],
    ['面板没按正式盖章版重建', "                        key={officialTender?.id ?? ''}\n", '', "面板应带 key={officialTender?.id ?? ''}"],
    ['面板没接确认勾选', 'setConfirmed={setClauseConfirmed}\n', '', '面板应带 setConfirmed={setClauseConfirmed}'],
    ['面板没报在途态', 'onExtractingChange={setClauseExtracting}\n', '', '面板应带 onExtractingChange={setClauseExtracting}'],
  ];
  for (const [what, part, replacement, expected] of cases) {
    assert.ok(GOOD_WIZARD.includes(part), `${what}：样本里应找得到要删的那一处`);
    const problems = wizardProblems(stripComments(GOOD_WIZARD.replace(part, replacement)));
    assert.ok(problems.includes(expected), `${what}：应报「${expected}」，实际 ${JSON.stringify(problems)}`);
  }

  // 面板整段被注释掉：不算在用
  const blockStart = GOOD_WIZARD.indexOf("                    {cacheSynced && category === 'procurement_document' && (");
  const blockEnd = GOOD_WIZARD.indexOf('                    )}', blockStart) + '                    )}'.length;
  const commented = `${GOOD_WIZARD.slice(0, blockStart)}{/* ${GOOD_WIZARD.slice(blockStart, blockEnd)} */}${GOOD_WIZARD.slice(blockEnd)}`;
  assert.ok(stripComments(commented).includes('<QualificationClausePanel') === false);
  assert.ok(wizardProblems(stripComments(commented)).includes('条款面板应恰好渲染一处'));

  // 引号换成双引号照样认
  const doubleQuoted = GOOD_WIZARD.replace("'procurement_document'", '"procurement_document"').replace("'./qualification-clause-panel'", '"./qualification-clause-panel"').replace("?? ''", '?? ""');
  assert.deepEqual(wizardProblems(stripComments(doubleQuoted)), []);
});

const GOOD_PANEL = [
  'export function QualificationClausePanel() {',
  '  const [phase, setPhase] = useState<Phase>(() => (draft && sourceAttachmentId ? "ok" : sourceAttachmentId ? "extracting" : "no_source"));',
  '  const extract = useCallback(async () => {',
  '    const r = await extractQualificationClauses(projectId, sourceAttachmentId, { signal: controller.signal });',
  '    if (runToken.current !== token) return;',
  '    setPhase("ok");',
  '  } catch (e) {',
  '    if (runToken.current !== token) return;',
  '    setFailReason(userFacingMessage(e, "资格条件提取失败，请重试"));',
  '  }, []);',
  '  useEffect(() => {',
  '    if (phase !== "extracting") return;',
  '    void (async () => {',
  '      await extract();',
  '    })();',
  '  }, []);',
  '  useEffect(() => () => {',
  '    runToken.current += 1;',
  '    abortRef.current?.abort();',
  '  }, []);',
  '  useEffect(() => {',
  '    onExtractingChange?.(phase === "extracting");',
  '    return () => onExtractingChange?.(false);',
  '  }, [phase, onExtractingChange]);',
  '  const stale = phase === "ok" && isClauseDraftStale(draft, sourceAttachmentId);',
  '  function replaceRows(rows) {',
  '    setConfirmed(false);',
  '  }',
  '  function reextract() {',
  '    setConfirmed(false);',
  '    void extract();',
  '  }',
  '  return <section className="neu-surface p-4"><input checked={confirmed && !stale} disabled={stale} /></section>;',
  '}',
].join('\n');

test('取样·面板：齐全时没有问题；来回切步会重提、卸载不作废、不上报在途态、旧结果照写、改后确认不失效、过期还能勾、写了内联样式或框线都报得出', () => {
  assert.deepEqual(panelProblems(stripComments(GOOD_PANEL)), []);

  const cases: Array<[string, string, string, string]> = [
    ['带着草稿进来也重提', 'useState<Phase>(() => (draft && sourceAttachmentId ? "ok" : sourceAttachmentId ? "extracting" : "no_source"))', 'useState<Phase>("idle")', '带着对得上当前正式盖章版的草稿进来不重新提取；没有草稿、或标记已被取消时不发请求'],
    ['标记被取消后仍把旧草稿当数', 'draft && sourceAttachmentId ? "ok"', 'draft ? "ok"', '带着对得上当前正式盖章版的草稿进来不重新提取；没有草稿、或标记已被取消时不发请求'],
    ['挂载后不自动提取', '      await extract();\n', '', '没有草稿时挂载后自动提取'],
    ['不是没草稿才提取', '    if (phase !== "extracting") return;\n', '', '没有草稿时挂载后自动提取'],
    ['卸载不中止请求', '    abortRef.current?.abort();\n', '', '卸载时作废在途提取：作废序号并中止请求'],
    ['请求不可中止', 'extractQualificationClauses(projectId, sourceAttachmentId, { signal: controller.signal })', 'extractQualificationClauses(projectId, sourceAttachmentId)', '提取请求应可中止'],
    ['旧结果照写', '    if (runToken.current !== token) return;\n    setFailReason', '    setFailReason', '结果回来先对序号，旧结果不写'],
    ['失败原因不经取文函数', 'userFacingMessage(e, "资格条件提取失败，请重试")', 'String(e)', '提取失败的原因应经 userFacingMessage 取'],
    ['改了条款确认不失效', '    setConfirmed(false);\n  }\n  function reextract()', '  }\n  function reextract()', '改、删、加任一条款后确认失效；重新提取先作废确认'],
    ['重新提取不作废确认', '  function reextract() {\n    setConfirmed(false);\n', '  function reextract() {\n', '重新提取先作废确认，再发请求'],
    ['过期还能勾', 'disabled={stale}', '', '提取所用的正式盖章版已变时：勾选作废、不可再勾'],
    ['不上报提取在途态', '    onExtractingChange?.(phase === "extracting");\n', '', '提取在途态同步给父组件，卸载时还原为 false'],
    ['卸载不还原在途态', '    return () => onExtractingChange?.(false);\n', '', '提取在途态同步给父组件，卸载时还原为 false'],
    ['写了内联样式', 'className="neu-surface p-4"', 'className="neu-surface p-4" style={{ color: "red" }}', '不写内联样式'],
    ['给容器加了框线', 'className="neu-surface p-4"', 'className="neu-surface p-4 rounded-xl border border-[var(--border)]"', '不给容器加框线'],
    ['用了纯白底', 'className="neu-surface p-4"', 'className="bg-white p-4"', '不用纯白底类'],
  ];
  for (const [what, from, to, expected] of cases) {
    assert.ok(GOOD_PANEL.includes(from), `${what}：样本里应找得到要改的那一处`);
    const problems = panelProblems(stripComments(GOOD_PANEL.replace(from, to)));
    assert.ok(problems.includes(expected), `${what}：应报「${expected}」，实际 ${JSON.stringify(problems)}`);
  }
});

const GOOD_PM = [
  'export async function extractQualificationClauses(projectId, sourceAttachmentId, opts) {',
  '  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/qualification-clauses/extract`, { method: "POST", signal: opts?.signal });',
  '  const pollOpts = { signal: opts?.signal, maxWaitMs: opts?.maxWaitMs ?? PM_PENDING_MAX_WAIT_MS };',
  '  const result = await parseJsonResponse<QualificationClauseExtractResult>(response, pollOpts);',
  '  return resolvePending(result, pollOpts);',
  '}',
].join('\n');
const GOOD_ANN = 'export function createAnnouncement(data: { qualificationClauses?: Array<{ content: string }>; qualificationClauseProvenance?: Record<string, unknown>; }) {}';

test('取样·接口：齐全时没有问题；提取不走重取或漏 20 分钟上限、创建公告不认条款都报得出', () => {
  assert.deepEqual(apiProblems(stripComments(GOOD_PM), stripComments(GOOD_ANN)), []);
  const plain = GOOD_PM.replace(/\n  const pollOpts[\s\S]*?\n  return resolvePending\(result, pollOpts\);/, '\n  return response.json();');
  assert.notEqual(plain, GOOD_PM);
  assert.deepEqual(apiProblems(stripComments(plain), stripComments(GOOD_ANN)), ['提取走慢接口：等不到结果时凭单号重取，并显式传入 20 分钟总上限']);
  const noCap = GOOD_PM.replace(', maxWaitMs: opts?.maxWaitMs ?? PM_PENDING_MAX_WAIT_MS', '');
  assert.notEqual(noCap, GOOD_PM);
  assert.deepEqual(apiProblems(stripComments(noCap), stripComments(GOOD_ANN)), ['提取走慢接口：等不到结果时凭单号重取，并显式传入 20 分钟总上限']);
  const noFields = GOOD_ANN.replace(/qualificationClauses\?: Array<\{ content: string \}>; /, '');
  assert.notEqual(noFields, GOOD_ANN);
  assert.deepEqual(apiProblems(stripComments(GOOD_PM), stripComments(noFields)), ['创建公告的参数应接受条款确认稿与提取留痕']);
});

// ── 对真实源码的检查 ──

test('向导接线：面板仅采购公告渲染、发布按钮过闸、载荷带条款、重开清空', () => {
  assert.deepEqual(wizardProblems(read('../components/projects/announcement-publish-wizard.tsx')), []);
});

test('面板：带着草稿进入不重提、卸载作废在途提取、改后确认失效、不写内联样式', () => {
  assert.deepEqual(panelProblems(read('../components/projects/qualification-clause-panel.tsx')), []);
});

test('接口封装：提取走慢接口重取、创建公告接受条款确认稿', () => {
  assert.deepEqual(apiProblems(read('./api/project-management.ts'), read('./api/announcement.ts')), []);
});
