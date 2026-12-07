/**
 * 评分标准 AI 入口分域闸（2026-12-07 用户裁定）。
 *
 * 编写域（采购文件编写页）不需要从文件提取——AI 一律以编写中填写的内容生成（「AI 生成
 * 标准」，上下文=草稿字段）；提取入口（「AI 全部提取」/逐项「AI 补充建议」）只属于有文件
 * 可读的阵地（项目详情·评分标准面板读 03 附件、完成向导读正式盖章版）。
 * （沿革：同日早间曾按「补传候选修死按钮」方向接线，用户随后裁定推翻——编写页不留提取。）
 *
 * 本闸读源码钉两件事：
 * - 编写域 live 挂载不传 tenderCandidates/extractSource——extractCapability=false，
 *   两个提取入口整体收起，编写页只剩「AI 生成标准」；
 * - 逐项「AI 补充建议」按钮受 extractCapability 门控——无源的挂载不会出现
 *   「点了必 toast 采购文件未就绪」的死按钮。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { stripComments } from './__tests__/helpers/strip-comments';

const SRC = fileURLToPath(new URL('../../', import.meta.url));

test('编写域 live 挂载不传提取源（提取入口不进采购文件编写页，AI 只以编写内容生成）', () => {
  const src = stripComments(readFileSync(
    join(SRC, 'src/components/tender-write/tender-section-editor.tsx'), 'utf8'));
  const mountIdx = src.indexOf('<ScoreStandardEditor');
  assert.ok(mountIdx >= 0, 'tender-section-editor 须挂载 ScoreStandardEditor');
  const mountEnd = src.indexOf('/>', mountIdx);
  const mount = src.slice(mountIdx, mountEnd);
  assert.ok(!/tenderCandidates=/.test(mount), '编写域挂载不得传 tenderCandidates（2026-12-07 用户裁定：编写页不需要提取——传了提取入口就会出现）');
  assert.ok(!/extractSource=/.test(mount), '编写域挂载不得传 extractSource（同上）');
  assert.match(mount, /aiContext=\{/, '编写域须传 aiContext（「AI 生成标准」以编写中填写的内容生成）');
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
