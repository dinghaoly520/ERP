/**
 * 评分标准 AI 提取源闸（2026-12-07 编写域实录）。
 *
 * 缺陷：采购文件编写页（tender-write 工作台）的 live 挂载不传提取源候选——「AI 全部提取」
 * 因无源收起，逐项「AI 补充建议」却照常显示，点击只能 toast「采购文件未就绪：请先在
 * 「采购文件编写」导出」——人在编写页里被指回编写页，自相矛盾。
 *
 * 本闸读源码钉两件事：
 * - 编写域 live 挂载传 tenderCandidates（该轮 03「采购文件」附件），与项目详情·评分标准
 *   面板同源——导出/手动上传过即可提取，不再是死按钮；
 * - 逐项「AI 补充建议」按钮受 extractCapability 门控（与「AI 全部提取」同口径）——
 *   无源时收起入口，不得出现「点了必 toast 未就绪」的死按钮。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { stripComments } from './__tests__/helpers/strip-comments';

const SRC = fileURLToPath(new URL('../../', import.meta.url));

test('编写域 live 挂载传提取源候选（该轮 03 附件，与评分标准面板同源）', () => {
  const src = stripComments(readFileSync(
    join(SRC, 'src/components/tender-write/tender-section-editor.tsx'), 'utf8'));
  // ScoreStandardEditor 的 live 挂载必须带 tenderCandidates，且取该轮 TENDER_DOCUMENT 阶段附件
  const mountIdx = src.indexOf('<ScoreStandardEditor');
  assert.ok(mountIdx >= 0, 'tender-section-editor 须挂载 ScoreStandardEditor');
  const mountEnd = src.indexOf('/>', mountIdx);
  const mount = src.slice(mountIdx, mountEnd);
  assert.match(mount, /tenderCandidates=\{/, 'live 挂载须传 tenderCandidates（2026-12-07 修复：漏传即逐项提取无源可解析）');
  assert.match(mount, /stageKey === 'TENDER_DOCUMENT'/, '候选须取 TENDER_DOCUMENT 阶段附件（与项目详情·评分标准面板同口径）');
});

test('逐项「AI 补充建议」受 extractCapability 门控（无源收起，不做点了必 toast 的死按钮）', () => {
  const src = stripComments(readFileSync(
    join(SRC, 'src/components/projects/score-standard/score-points-editor.tsx'), 'utf8'));
  // 按钮渲染条件必须是 {!locked && !!projectId && extractCapability（顺序/空白容错），
  // 此前只判前两条——无源照显，点击即「采购文件未就绪」
  assert.match(
    src,
    /\{!locked && !!projectId && extractCapability && \(/,
    '「AI 补充建议」渲染条件须含 extractCapability（与「AI 全部提取」同口径）');
  // 门控值由视图下传（extractCapability={c.extractCapability}），不得页面内自造
  const view = stripComments(readFileSync(
    join(SRC, 'src/components/projects/score-standard/score-standard-editor.tsx'), 'utf8'));
  const mountIdx = view.indexOf('<ScorePointsEditor');
  const mountEnd = view.indexOf('/>', mountIdx);
  const mount = view.slice(mountIdx, mountEnd);
  assert.match(mount, /extractCapability=\{c\.extractCapability\}/, '视图须把控制器的 extractCapability 下传给 ScorePointsEditor');
});
