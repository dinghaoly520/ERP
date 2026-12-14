import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripComments } from './__tests__/helpers/strip-comments';

const readComponent = (rel: string): string => {
  const full = fileURLToPath(new URL(`../components/projects/${rel}`, import.meta.url));
  assert.ok(existsSync(full), `组件文件缺失：${rel}`);
  return stripComments(readFileSync(full, 'utf8'));
};

/** 提取去注释源码中的 JSX 可见文本、placeholder/title 属性值与中文提示字符串（避开 TS 泛型与箭头函数） */
function extractVisibleCopy(src: string): string {
  const chunks: string[] = [];
  // JSX 标签间文本（避开 => 箭头与 TS 代码片段）
  for (const m of src.matchAll(/(?<![=-])>([^<>{}]+)</g)) {
    const t = m[1].trim();
    if (t && /[一-鿿]/.test(t)) chunks.push(t);
  }
  // placeholder / title / aria-label 属性字面量
  for (const m of src.matchAll(/\b(?:placeholder|title|aria-label)\s*=\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)) {
    chunks.push(m[2]);
  }
  // 含中文的字符串字面量（toast / 校验 / 提示等）
  for (const m of src.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)) {
    const val = m[2];
    if (/[一-鿿]/.test(val)) chunks.push(val);
  }
  return chunks.join('\n');
}

test('三组件彻底消除开发者术语、裸 JSON 编辑器、反模式类名与 emoji 图标', () => {
  const editor = readComponent('opening-field-editor.tsx');
  const card = readComponent('opening-field-config-card.tsx');
  const dialog = readComponent('opening-template-library-dialog.tsx');

  const forbiddenInSource = [
    '字段键',
    '建议英文键',
    'customFields',
    'prefillFrom',
    'kind+name',
    '存为当前项目配置为模板',
    'bg-white',
    'border-gray-',
    'boxShadow',
  ];
  const forbiddenInVisibleCopy = [
    /\bcontent\.fields\b/i,
    /\bcustomFields\b/i,
    /\bprefillFrom\b/i,
    /\bfromTemplateId\b/i,
    /\bJSON\b/i,
    /\b(amount|period|qualityTarget|bondStatus)\b/,
  ];
  const emojiPattern = /🔒|🔓|⚠|✅|⬜|✏|⭐/;

  for (const [name, src] of [
    ['opening-field-editor.tsx', editor],
    ['opening-field-config-card.tsx', card],
    ['opening-template-library-dialog.tsx', dialog],
  ] as const) {
    for (const term of forbiddenInSource) {
      assert.equal(src.includes(term), false, `${name} 不应包含「${term}」`);
    }
    const visible = extractVisibleCopy(src);
    for (const re of forbiddenInVisibleCopy) {
      assert.doesNotMatch(visible, re, `${name} 可见文案不应出现技术词：${re}`);
    }
    assert.doesNotMatch(src, emojiPattern, `${name} 不应使用 emoji 替代图标`);
  }

  for (const jsonLeak of ['JSON.parse', 'fieldsDraft', '<textarea']) {
    assert.equal(dialog.includes(jsonLeak), false, `模板库弹窗不应包含裸 JSON 编辑器痕迹：${jsonLeak}`);
  }
});

test('OpeningFieldEditor：NeuSelect 显式收窄弹层宽度，主行名称框不用 !h-8 造成高度错位', () => {
  const editor = readComponent('opening-field-editor.tsx');
  assert.ok(editor.includes('<NeuSelect') && editor.includes('panelMinWidth='), 'NeuSelect 须显式传 panelMinWidth 避免 280px 弹层遮挡');
  assert.equal(editor.includes('!h-8'), false, '名称输入框与 38px NeuSelect 等高对齐，不用 !h-8');
});

test('OpeningFieldConfigCard：按配置内容指纹同步草稿（不跟 bidProject 引用抖动），保存与模板均经 materializeOpeningFields', () => {
  const card = readComponent('opening-field-config-card.tsx');
  assert.ok(card.includes('openingFieldsSignature('), '须使用归一化指纹作为同步与脏检查基准');
  assert.equal(card.includes('}, [bidProject]);'), false, '同步 useEffect 不得依赖裸 [bidProject] 对象引用');
  assert.ok(card.includes('materializeOpeningFields('), '保存配置与传入模板库均须经 materializeOpeningFields 收口未回车选项');
});

test('OpeningTemplateLibraryDialog：保存编辑模板时保留既有 content.columns，且未保存修改关闭/返回前弹出确认', () => {
  const dialog = readComponent('opening-template-library-dialog.tsx');
  assert.ok(dialog.includes('<OpeningFieldEditor'), '模板编辑须复用 OpeningFieldEditor');
  assert.ok(dialog.includes('...(original?.content ?? {})'), '保存模板须展开保留原有 content.columns');
  assert.ok(dialog.includes('editDirty') && dialog.includes('放弃修改'), '编辑视图有未保存修改时须有关闭/返回确认守卫');
});

test('OpeningFieldEditor 切类型走 changeCustomFieldType 保留选项；api/bid.ts 清理无消费方的 resolveOpeningFields', () => {
  const editor = readComponent('opening-field-editor.tsx');
  assert.ok(editor.includes('changeCustomFieldType('), '切换填写方式须走 changeCustomFieldType 保留草稿选项');
  assert.equal(editor.includes('options: undefined'), false, '切换填写方式不得把草稿 options 抹为 undefined');

  const apiBidPath = fileURLToPath(new URL('./api/bid.ts', import.meta.url));
  const apiBid = stripComments(readFileSync(apiBidPath, 'utf8'));
  assert.equal(apiBid.includes('export function resolveOpeningFields'), false, '死导出 resolveOpeningFields 应已清理');
});
