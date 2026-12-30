/**
 * 附件编辑弹窗「AI 修改」diff 相位的事实漂移警示条（PMI AI 质量强化 Task 11）。
 * 后端契约（Task 10，commit 2cadc957e）：POST /api/project-management/:id/attachment-ai-polish，
 * 请求体 { text, instruction, suggestion? }，响应 { polished, drift: { lost, added }, lengthRatio }。
 *
 * 用例读 tender-file-editor-modal.tsx 的源码（先去注释），守四件事：
 * 1. diff 相位有「数字或日期有变动」警示条：lost/added 有内容才渲染（为空不渲染——同一个 && 守卫），
 *    token 按归一形态直接列出（「原文 X」「改后 Y」，font-mono），不反查原文；
 *    样式用本门户既有的 wb-alert--warning（brief 里写的 reason-card 在 apps/web 并不存在，
 *    用了就是无样式裸 div——wb-alert 当年正是为替这类幽灵类而建）。
 * 2. 「AI 优化」打开面板那次是建议式调用：请求体带 suggestion: true，且不消费那次响应的 drift
 *    （建议是压缩文本，drift 必然非空，渲染出来必是假警示）。
 * 3. 两处请求的泛型都扩了 drift/lengthRatio（建议那次同型但只读 polished）。
 * 4. drift 只认最新一次润色：状态字段可空；润色成功落 result.drift ?? null；
 *    新选区、点了「重新修改」都清回 null——上一次的漂移清单不许挂到下一次的对比视图上。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripComments } from './__tests__/helpers/strip-comments';

const here = dirname(fileURLToPath(import.meta.url));
const src = stripComments(
  readFileSync(join(here, '../components/projects/tender-file-editor-modal.tsx'), 'utf8'),
);

test('diff 相位：drift 的 lost/added 有内容才渲染警示条（为空不渲染），token 直列不反查原文', () => {
  const diffBranch = src.indexOf("aiPhase === 'diff' && aiData.polishedText");
  assert.ok(diffBranch >= 0, '应存在 diff 相位分支（aiPhase 为 diff 且已有润色结果）');

  const guard = /\(\(aiData\.drift\?\.lost\?\.length \?\? 0\) \+ \(aiData\.drift\?\.added\?\.length \?\? 0\)\) > 0 &&/.exec(src);
  assert.ok(guard, '警示条应由 (lost.length + added.length) > 0 的 && 守卫——两个都空不渲染');
  assert.ok(guard.index > diffBranch, '警示条守卫应落在 diff 相位分支内');

  assert.ok(
    src.includes('数字或日期有变动，请核对是否为有意修改'),
    '警示条应有「数字或日期有变动，请核对是否为有意修改」文案',
  );

  // 守卫之后、按钮行之前：既有警示样式 + lost/added 逐项「原文/改后」直列
  const till = src.indexOf('重新修改', guard.index);
  const block = src.slice(guard.index, till > 0 ? till : undefined);
  assert.match(
    block,
    /className="wb-alert wb-alert--warning"/,
    '应用本门户既有的 wb-alert--warning 警示条样式',
  );
  assert.match(
    block,
    /aiData\.drift!\.lost\.map\(\(t, i\) => <span[^>]*>原文 \{t\}<\/span>\)/,
    'lost 应逐项列「原文 {token}」（归一形态直列）',
  );
  assert.match(
    block,
    /aiData\.drift!\.added\.map\(\(t, i\) => <span[^>]*>改后 \{t\}<\/span>\)/,
    'added 应逐项列「改后 {token}」（归一形态直列）',
  );
});

test('「AI 优化」打开面板那次是建议式调用：请求体带 suggestion: true，且不消费那次的 drift', () => {
  const open = src.indexOf('const openAiPanel');
  const polish = src.indexOf('const handleAiPolish');
  assert.ok(open >= 0 && polish > open, 'openAiPanel 与 handleAiPolish 应先后定义');

  const suggestionAt = src.indexOf('suggestion: true');
  assert.ok(
    suggestionAt > open && suggestionAt < polish,
    'suggestion: true 应落在 openAiPanel 的请求体里（handleAiPolish 的润色请求不带）',
  );

  const between = src.slice(open, polish);
  assert.doesNotMatch(
    between,
    /\.drift/,
    '建议式调用不应读响应的 drift（建议的 drift 必然非空，读了会把假漂移存进状态）',
  );
});

test('两处请求的泛型都扩了 drift 与 lengthRatio（建议那次同型但只读 polished）', () => {
  const generics = [...src.matchAll(/postJsonWithPending<([^>]*)>/g)].map((m) => m[1]);
  assert.equal(generics.length, 2, '弹窗里应恰有两处 attachment-ai-polish 请求（建议 + 润色）');
  for (const g of generics) {
    assert.match(g, /polished: string/, '响应类型应有 polished');
    assert.match(g, /drift\?: \{ lost: string\[\]; added: string\[\] \}/, '响应类型应有可选 drift');
    assert.match(g, /lengthRatio\?: number/, '响应类型应有可选 lengthRatio');
  }
});

test('drift 只认最新一次润色：新选区与「重新修改」都清回 null，润色成功才落值', () => {
  assert.match(src, /drift: \{ lost: string\[\]; added: string\[\] \} \| null/, 'aiData 状态应有可空的 drift 字段');
  assert.ok(src.includes('drift: result.drift ?? null'), '润色成功应把响应的 drift 落进状态（响应没给时置 null）');
  assert.match(src, /setAiData\(\{ selectedText: txt,[^)]*drift: null/, '新选区新建的 aiData 应带 drift: null');
  assert.ok(src.includes('polishedText: null, drift: null'), '「重新修改」重置润色结果时应一并清 drift');
});
