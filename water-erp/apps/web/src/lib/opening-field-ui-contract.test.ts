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

test('OpeningFieldEditor 紧凑化布局：「系统固定，不可删除」收进 ？ 气泡，附加项去除冗余说明并将「添加自定义项」并入预设胶囊同行', () => {
  const editor = readComponent('opening-field-editor.tsx');

  // 「系统固定，不可删除」放入 .pm-help-tip 悬浮气泡（配套 .pm-help-dot ?），不再明文常驻标题旁
  assert.match(
    editor,
    /pm-help-dot[\s\S]{0,200}pm-help-tip[\s\S]{0,120}role="tooltip"[\s\S]{0,60}系统固定，不可删除/,
    '「系统固定，不可删除」应放在 ？ 帮助气泡（pm-help-dot + pm-help-tip）中悬浮显示',
  );

  // 删除的三段冗余说明文字不再出现
  for (const removed of ['开标时由主持人人工录入', '当前仅使用默认 4 项唱标', '常用快捷添加']) {
    assert.equal(editor.includes(removed), false, `不应再展示冗余说明文案「${removed}」`);
  }

  // 预设胶囊与「添加自定义项」在同一个 flex 容器内同行展示（不再另起块级 div）
  const presetIdx = editor.indexOf('OPENING_FIELD_PRESETS.map');
  const addBtnIdx = editor.indexOf('添加自定义项', presetIdx);
  assert.ok(presetIdx > 0 && addBtnIdx > presetIdx, '应先渲染预设胶囊再渲染「添加自定义项」');
  const between = editor.slice(presetIdx, addBtnIdx);
  assert.equal(between.includes('<div'), false, '「添加自定义项」应直接紧跟在预设胶囊后面，不得另起 <div> 换行');
});

test('OpeningFieldEditor：附加唱标项旁提供 ？ 悬浮提示说明供应商加密填报与开标自动唱标', () => {
  const editor = readComponent('opening-field-editor.tsx');
  assert.match(
    editor,
    /附加唱标项[\s\S]{0,260}pm-help-dot[\s\S]{0,200}pm-help-tip[\s\S]{0,160}供应商投递时填写并加密提交，开标解密后自动唱标/,
    '「附加唱标项」旁应使用 .pm-help-dot + .pm-help-tip 提示「供应商投递时填写并加密提交，开标解密后自动唱标」',
  );
});

test('OpeningFieldConfigCard：锁定态与提示条出字收口到 resolveOpeningFieldLock（首投锁定、开标锁定、旧轮只读同源）', () => {
  const card = readComponent('opening-field-config-card.tsx');

  assert.ok(
    /resolveOpeningFieldLock\(\{[\s\S]{0,240}?stage: bidProject\.stage[\s\S]{0,160}?submittedBidCount: bidProject\.submittedBidCount[\s\S]{0,120}?readOnly,[\s\S]{0,120}?readOnlyMessage,?[\s\S]{0,40}?\}\)/.test(
      card,
    ),
    '须把阶段、已提交家数、readOnly、readOnlyMessage 一并交给 resolveOpeningFieldLock',
  );
  assert.ok(card.includes('editLocked'), '应以 editLocked 驱动编辑器与写按钮禁用态');
  assert.ok(card.includes('{banner && ('), '提示条按 resolveOpeningFieldLock 给出的 banner 出字，卡片里不另拼');
  for (const copy of ['唱标字段配置已锁定', '只读——']) {
    assert.equal(card.includes(copy), false, `锁定/只读提示条文案只在 opening-field-lock.ts 一处，卡片不应出现「${copy}」`);
  }
});

test('03 采购文件前移唱标字段入口：时间轴与项目详情面板支持可编/只读分流及 ensureBidProject 浮层', () => {
  const timeline = readComponent('project-stage-timeline.tsx');
  const panel = readComponent('project-detail-panel.tsx');

  assert.ok(timeline.includes('onOpenOpeningFields'), '时间轴应声明 onOpenOpeningFields 回调');
  assert.ok(timeline.includes('isOpeningFieldsEditable'), '时间轴应声明 isOpeningFieldsEditable 判定回调');
  assert.ok(timeline.includes('唱标字段') && timeline.includes('查看唱标字段'), '03 卡应区分「唱标字段」与「查看唱标字段」文案');

  assert.ok(panel.includes('openingFieldsPanelRound'), '项目详情面板应维护 openingFieldsPanelRound 浮层状态');
  assert.ok(panel.includes('<OpeningFieldConfigCard'), '项目详情面板应挂载 OpeningFieldConfigCard');
  assert.ok(panel.includes('ensureBidProject('), '03 浮层未关联开评标项目时应支持 ensureBidProject 自动建链');
});

test('OpeningFieldStageWrapper：detail 未就绪或拉取失败时不以默认 4 项可编辑态挂载卡片，而是自拉并展示加载/刷新态', () => {
  const panel = readComponent('project-detail-panel.tsx');
  const start = panel.indexOf('function OpeningFieldStageWrapper(');
  const end = panel.indexOf('type ArchiveStepState =', start);
  assert.ok(start > 0 && end > start, '未定位到 OpeningFieldStageWrapper');
  const wrapper = panel.slice(start, end);

  assert.equal(
    wrapper.includes('openingFieldConfig: detail?.openingFieldConfig ?? null'),
    false,
    '不得在 detail 为空时用 null 配置直接挂载可编辑卡片（存在静默覆盖已有字段风险）',
  );
  assert.ok(wrapper.includes('getBidProjectDetail('), 'detail 缺失时应主动拉取开评标项目详情');
  assert.ok(wrapper.includes('effectiveDetail'), '须在 effectiveDetail 就绪后再挂载 OpeningFieldConfigCard');
  assert.ok(wrapper.includes('正在加载唱标字段配置'), '加载中应展示明确等待状态');
  assert.ok(wrapper.includes('刷新'), '详情拉取失败应提供「刷新」恢复按钮');
});

test('OpeningFieldConfigCard 与项目详情面板：非创建人查看当前轮传查看者提示、历史轮次不传；未传时的默认文案在 resolveOpeningFieldLock', () => {
  const card = readComponent('opening-field-config-card.tsx');
  const panel = readComponent('project-detail-panel.tsx');

  assert.match(card, /readOnlyMessage\?\s*:\s*string/, 'OpeningFieldConfigCard 应声明可选 readOnlyMessage');
  assert.ok(card.includes('readOnlyMessage,'), '卡片须把 readOnlyMessage 原样交给 resolveOpeningFieldLock——未传即旧轮回看的判定在那边');
  assert.ok(
    panel.includes('当前为只读视图——唱标字段配置仅供查看。'),
    '项目详情面板对当前轮只读视图应传入准确文案而非「历史轮次只读」',
  );
  assert.ok(
    panel.includes('readOnlyMessage={isPastRound ? undefined :'),
    '历史轮次回看不得传查看者提示（否则会盖掉历史轮次只读文案）',
  );
});

// 排布 v4（2026-12-16 用户二次裁定「按钮放在右侧、上下排列」，提交 0fb7175e7）：按钮列恒在标题右侧纵列、不落行。
// 本条取代 2026-12-15 的换行契约（放不下时按钮整列落到标题下方）——那一版把卡片拖长，已被裁定撤回。
test('阶段卡标题与操作按钮左右分列：标题列占余宽自然换行，按钮列恒在右侧纵列、不落行、不被挤窄', () => {
  const timeline = readComponent('project-stage-timeline.tsx');
  const titleIdx = timeline.indexOf('pm-stage-card__title');
  assert.ok(titleIdx > 0, '未找到阶段卡标题');
  const titleColOpen = timeline.lastIndexOf('<div className="', titleIdx);
  const rowOpen = timeline.lastIndexOf('<div className="', titleColOpen - 1);
  assert.ok(rowOpen > 0 && titleColOpen > rowOpen, '未定位到标题列与所在行');
  const firstBtn = timeline.indexOf('pm-stage-action-btn', titleIdx);
  assert.ok(firstBtn > titleIdx, '阶段卡里没有操作按钮');
  const btnColOpen = timeline.lastIndexOf('<div className="', firstBtn);
  assert.ok(
    btnColOpen > titleColOpen && btnColOpen < firstBtn,
    '未定位到操作按钮列——它应开在标题列之后、第一个按钮之前（与标题列同在一行、靠右）',
  );
  const classOf = (open: number, end: number): string => timeline.slice(open, end).match(/className="([^"]*)"/)?.[1] ?? '';
  const has = (cls: string, name: string): boolean => new RegExp(`(^|\\s)${name}($|\\s)`).test(cls);
  const row = classOf(rowOpen, titleColOpen);
  const titleCol = classOf(titleColOpen, titleIdx);
  const btnCol = classOf(btnColOpen, firstBtn);

  assert.ok(has(row, 'flex'), `标题列与操作按钮列所在行须是弹性行（flex）：实际「${row}」`);
  assert.equal(
    has(row, 'flex-wrap'),
    false,
    `按钮列恒在右侧、不落行（2026-12-16 用户二次裁定）——这一行不得再写 flex-wrap；要让按钮落回标题下方，连同这条契约一起改：实际「${row}」`,
  );
  assert.ok(
    has(titleCol, 'min-w-0') && has(titleCol, 'flex-1'),
    `标题列须占余宽、放不下自然换行（min-w-0 + flex-1）：实际「${titleCol}」`,
  );
  assert.ok(
    has(btnCol, 'shrink-0') && has(btnCol, 'flex-col'),
    `按钮列须保持自身宽度、上下排列（shrink-0 + flex-col）——卡片变窄时让出宽度的只能是标题列：实际「${btnCol}」`,
  );
});
