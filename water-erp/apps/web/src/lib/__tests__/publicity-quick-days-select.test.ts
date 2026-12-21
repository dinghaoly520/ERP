import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from './helpers/strip-comments';

/**
 * 公示期「+N天」快捷下拉的选中态（2026-12-21 用户裁定「选择后按钮要显示所选天数」）：
 * 旧实现 select 恒 value=""（自称「赋值器」）——选了 +3天 按钮仍显示占位「+N天」。
 * 现按当前起止派生选中值：止点日期−起点日期恰为档位之一 → 显示「+N天」；否则回占位。
 * 赋值器语义不变（不另存 state，起止即唯一事实源）；编写域下拉保持原生（2026-11-24 裁定）。
 * 读源码守卫：恒 value="" 回退、派生逻辑被删、选项文案与占位口径漂移即红。
 */

const src = stripComments(
  readFileSync(join(process.cwd(), 'src/components/tender-write/announcement-dialog.tsx'), 'utf8'),
);
const i = src.indexOf('公示期天数快捷选择');
assert.ok(i > 0, '快捷天数下拉存在');

test('select 受派生值控制：不再恒 value=""', () => {
  const block = src.slice(Math.max(0, i - 1400), i + 1600);
  assert.ok(!/value=""\s*\n?\s*disabled/.test(block), '不得回退为恒 value="" 的赋值器形态');
  assert.ok(block.includes('value={selectedDays}'), '选中值绑定 selectedDays');
  assert.ok(
    /selectedDays[\s\S]{0,600}PUBLICITY_QUICK_DAYS\.includes\(diffDays\)/.test(block),
    '派生逻辑在：止−起日差落在快捷档位才显示选中',
  );
  assert.ok(
    /endVal[\s\S]{0,200}field\.rangeEndKey[\s\S]{0,120}draftRecord\[/.test(block),
    '止点读自 draft（起止为唯一事实源，选中态不另存 state）',
  );
});

test('选项文案与占位同口径（+N天）', () => {
  const block = src.slice(i, i + 1200);
  assert.ok(block.includes('<option value="">+N天</option>'), '占位仍为 +N天');
  assert.ok(block.includes('{`+${n}天`}'), '选项文案带 + 前缀（+3天），与占位同口径');
});
