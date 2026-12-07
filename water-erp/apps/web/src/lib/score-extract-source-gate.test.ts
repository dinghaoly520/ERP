/**
 * 评分标准 AI 入口融合闸（2026-12-07 用户裁定终版）。
 *
 * 「AI 生成标准」与「AI 全部提取」/逐项「AI 补充建议」的提取语义融合为一个入口：
 * - 工具行只有一个「AI生成评分标准」——编写内容为主，有采购文件则读文件综合生成
 *   （推翻同日早间「编写域不读文件」的过渡裁定）；
 * - 逐项「AI 补充建议」同一融合口径：无文件也可用（仅按编写内容与评分项信息生成），
 *   不得再按「无文件」收起入口或 toast「采购文件未就绪」；
 * - 编写域 live 挂载须同时传 aiContext（草稿上下文）与 tenderCandidates（该轮 03 附件）。
 *
 * 本闸读源码钉住以上三条——回退成双入口、或把无文件重新当错误态，都会红。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { stripComments } from './__tests__/helpers/strip-comments';

const SRC = fileURLToPath(new URL('../../', import.meta.url));

const read = (rel: string) => stripComments(readFileSync(join(SRC, rel), 'utf8'));

test('工具行只有一个「AI生成评分标准」入口（双入口已融合，无「AI 全部提取」）', () => {
  const view = read('src/components/projects/score-standard/score-standard-editor.tsx');
  assert.ok(!view.includes('AI 全部提取'), '「AI 全部提取」入口已按 2026-12-07 融合裁定撤销——不得回退成双入口');
  assert.ok(view.includes('AI生成评分标准'), '工具行须有「AI生成评分标准」单一入口（用户裁定按钮名）');
  // 融合生成须把项目与源交给后端读文件（有文件则综合生成）
  assert.match(view, /projectId: bpId \?\? undefined/, '融合生成须带 projectId（后端读该轮采购文件）');
  assert.match(view, /sourceAttachmentId: sourceId/, '融合生成须传取定的 sourceAttachmentId');
});

test('逐项「AI 补充建议」无文件也可用（不按无文件收起，无「采购文件未就绪」死 toast）', () => {
  const src = read('src/components/projects/score-standard/score-points-editor.tsx');
  // 渲染条件只判 locked 与 projectId——不判提取源可用性（无文件=仅按编写内容生成）
  assert.match(
    src,
    /\{!locked && !!projectId && \(/,
    '「AI 补充建议」渲染条件不得含提取源可用性判断（2026-12-07 融合裁定：无文件也可生成）');
  assert.ok(!src.includes('extractCapability'), 'ScorePointsEditor 不得再消费 extractCapability 门控');
  assert.ok(!read('src/components/projects/score-standard/use-score-standard.ts').includes('采购文件未就绪'),
    '取源无候选是合法态（仅按编写内容生成），不得 toast「采购文件未就绪」');
  // 逐项请求须带编写上下文（context）
  assert.match(src, /context: aiContext \? \{ projectName/, '逐项生成请求须带编写内容上下文');
});

test('AI 入口不弹文件选择窗（多文件自动取最新，2026-12-07 用户裁定）', () => {
  const view = read('src/components/projects/score-standard/score-standard-editor.tsx');
  const item = read('src/components/projects/score-standard/score-points-editor.tsx');
  const hook = read('src/components/projects/score-standard/use-score-standard.ts');
  for (const [name, src] of [['score-standard-editor', view], ['score-points-editor', item], ['use-score-standard', hook]] as const) {
    assert.ok(!src.includes('ExtractSourcePickerDialog'), `${name} 不得再挂文件选择弹窗（AI 入口自动取最新 03 附件，多版本取最新）`);
    assert.ok(!src.includes('showSourcePicker'), `${name} 不得残留选择器开关状态`);
  }
  // 取源语义：只认显式 extractSource（完成向导盖章版指针），否则不传 id 走后端自动取最新
  assert.match(item, /sourceAttachmentId: extractSource\?\.attachmentId/, '逐项请求的源只取显式 extractSource，其余交给后端自动取最新');
});

test('编写域 live 挂载同时传 aiContext 与 tenderCandidates（内容为主、有文件读文件）', () => {
  const src = read('src/components/tender-write/tender-section-editor.tsx');
  const mountIdx = src.indexOf('<ScoreStandardEditor');
  assert.ok(mountIdx >= 0, 'tender-section-editor 须挂载 ScoreStandardEditor');
  const mount = src.slice(mountIdx, src.indexOf('/>', mountIdx));
  assert.match(mount, /aiContext=\{/, '编写域须传 aiContext（编写内容为主）');
  assert.match(mount, /tenderCandidates=\{/, '编写域须传 tenderCandidates（有文件则读文件综合生成）');
  assert.match(mount, /stageKey === 'TENDER_DOCUMENT'/, '候选须取 TENDER_DOCUMENT 阶段附件（与项目详情·评分标准面板同口径）');
});
