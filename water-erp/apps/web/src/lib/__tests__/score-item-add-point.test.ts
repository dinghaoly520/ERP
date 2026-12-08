import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from './helpers/strip-comments';

/**
 * 评分标准节头按钮语义（2026-12-08 用户裁定「将新增评分项按钮改为新增评分点，用于在该
 * 评分项下增加评分点」）：
 * ①类目已有评分项 → 节头按钮=「新增得分点」：展开该类目首个评分项的得分点面板并把焦点
 *   落进「得分点名称」输入框（多评分项时其余项点行展开）；
 * ②类目尚无评分项 → 按钮维持「新增评分项」（类别预填）——没有可挂得分点的项；
 *   加评分项的正门=工具行「新增评分项」；
 * ③ScorePointsEditor 收 addFocusSeq 信号聚焦新增表单。
 * 读源码守卫：接线断了（按钮语义改回、信号改名）即红——行为级验证在手测。
 */

const editorSrc = stripComments(readFileSync(join(process.cwd(), 'src/components/projects/score-standard/score-standard-editor.tsx'), 'utf8'));
const pointsSrc = stripComments(readFileSync(join(process.cwd(), 'src/components/projects/score-standard/score-points-editor.tsx'), 'utf8'));

test('节头按钮：类目有评分项 → 新增得分点（展开首项 + 聚焦信号）', () => {
  // 定位节头动作块（rows.length 分支在前）
  const i = editorSrc.indexOf('新增得分点');
  assert.ok(i > 0, '节头含「新增得分点」按钮');
  const block = editorSrc.slice(Math.max(0, i - 1200), i + 200);
  assert.ok(block.includes('rows.length > 0'), '按类目是否有评分项分流');
  assert.ok(block.includes('rows[0]'), '目标=该类目首个评分项');
  assert.ok(block.includes('setExpanded'), '点击展开该评分项面板');
  assert.ok(block.includes('setPointAddFocus'), '点击触发聚焦信号');
});

test('节头按钮：类目无评分项 → 维持新增评分项（类别预填）', () => {
  const i = editorSrc.indexOf('类别已预填');
  assert.ok(i > 0, '空类目仍走新增评分项（类别预填）');
  const block = editorSrc.slice(Math.max(0, i - 700), i + 200);
  assert.ok(block.includes('新增评分项'), '空类目按钮文案=新增评分项');
});

test('工具行保留「新增评分项」正门（加评分项入口不丢）', () => {
  assert.ok(editorSrc.includes('新增评分项'), '工具行/空类目仍有新增评分项入口');
});

test('ScorePointsEditor 挂载处传 addFocusSeq（仅目标行信号）', () => {
  const i = editorSrc.indexOf('<ScorePointsEditor');
  assert.ok(i > 0, 'ScorePointsEditor 挂载点存在');
  const block = editorSrc.slice(i, i + 900);
  assert.ok(block.includes('addFocusSeq'), '挂载传 addFocusSeq');
  assert.ok(block.includes("pointAddFocus?.itemId === it.id"), '信号按行过滤（目标行才聚焦）');
});

test('ScorePointsEditor：addFocusSeq 信号聚焦新增表单名称输入框', () => {
  assert.ok(pointsSrc.includes('addFocusSeq?: number'), 'Props 声明 addFocusSeq');
  assert.ok(pointsSrc.includes('addNameRef'), '新增表单名称输入挂 ref');
  assert.ok(/addNameRef\.current\?\.focus\(\)/.test(pointsSrc), '信号到来即 focus');
  const i = pointsSrc.indexOf('placeholder="得分点名称（如：施工组织设计）"');
  assert.ok(i > 0, '新增表单名称输入框存在');
  const block = pointsSrc.slice(Math.max(0, i - 400), i + 100);
  assert.ok(block.includes('ref={addNameRef}'), '名称输入框挂 addNameRef');
});

test('新增表单不常驻（2026-12-08 用户裁定：点开评分项只看已有得分点）', () => {
  assert.ok(pointsSrc.includes('{!locked && showAddForm && ('), '表单受 showAddForm 门控');
  assert.ok(pointsSrc.includes('setShowAddForm(true)'), '聚焦信号到→展开表单');
  assert.ok(pointsSrc.includes('setShowAddForm(false)'), '有收起入口（收起即清草稿）');
  assert.ok(pointsSrc.includes('暂无得分点——点击类别栏「新增得分点」添加'), '空态指引指向按钮');
});
