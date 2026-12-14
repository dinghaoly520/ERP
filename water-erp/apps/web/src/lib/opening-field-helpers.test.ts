import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOND_STATUS_OPTIONS } from '@water-erp/shared';
import type { OpeningFieldDef } from './api/bid';
import {
  OPENING_FIELD_PRESETS,
  STATUTORY_DEFAULT_LABELS,
  addBlankCustomField,
  addPresetField,
  appendOptionTokens,
  changeCustomFieldType,
  generateCustomFieldKey,
  hasCustomizedStatutoryLabels,
  isDefaultOpeningConfig,
  isStatutoryKey,
  materializeOpeningFields,
  normalizeOpeningFields,
  openingFieldsSignature,
  splitOptionTokens,
  summarizeTemplateFields,
  toEditableOpeningFields,
  validateOpeningFields,
  type EditableOpeningField,
} from './opening-field-helpers';

const DEFAULT_FOUR: OpeningFieldDef[] = [
  { key: 'amount', label: '报价', type: 'text', required: true, prefillFrom: 'amount' },
  { key: 'period', label: '工期', type: 'text', required: true, prefillFrom: 'period' },
  { key: 'qualityTarget', label: '质量承诺', type: 'text', required: true, prefillFrom: 'qualityTarget' },
  { key: 'bondStatus', label: '保证金', type: 'select', options: [...BOND_STATUS_OPTIONS], required: true, prefillFrom: 'bondStatus' },
];

test('isStatutoryKey 与 STATUTORY_DEFAULT_LABELS 口径准确', () => {
  assert.equal(isStatutoryKey('amount'), true);
  assert.equal(isStatutoryKey('period'), true);
  assert.equal(isStatutoryKey('qualityTarget'), true);
  assert.equal(isStatutoryKey('bondStatus'), true);
  assert.equal(isStatutoryKey('projectManager'), false);
  assert.deepEqual(STATUTORY_DEFAULT_LABELS, {
    amount: '报价',
    period: '工期',
    qualityTarget: '质量承诺',
    bondStatus: '保证金',
  });
});

test('generateCustomFieldKey：默认生成 custom_<8位>、碰撞自动避撞、预设键被占时退化避撞', () => {
  const k1 = generateCustomFieldKey([]);
  assert.match(k1, /^custom_[a-z0-9]{8}$/);
  const k2 = generateCustomFieldKey([k1]);
  assert.match(k2, /^custom_[a-z0-9]{8}$/);
  assert.notEqual(k2, k1);

  assert.equal(generateCustomFieldKey(['amount'], 'projectManager'), 'projectManager');
  const fallback = generateCustomFieldKey(['amount', 'projectManager'], 'projectManager');
  assert.match(fallback, /^custom_[a-z0-9]{8}$/);
  assert.notEqual(fallback, 'projectManager');
});

test('normalizeOpeningFields 与 openingFieldsSignature：null/空/显式默认等价；存量混排顺序不误脏（Review Focus #1）', () => {
  const sigNull = openingFieldsSignature(null);
  const sigUndef = openingFieldsSignature(undefined);
  const sigEmpty = openingFieldsSignature([]);
  const sigDefault = openingFieldsSignature(DEFAULT_FOUR);
  assert.equal(sigNull, sigUndef);
  assert.equal(sigNull, sigEmpty);
  assert.equal(sigNull, sigDefault);

  // 存量项目曾把自定义项插排到法定四项中间
  const interleaved: OpeningFieldDef[] = [
    DEFAULT_FOUR[0],
    { key: 'legacyCustom', label: '项目经理', type: 'text', required: false },
    DEFAULT_FOUR[1],
    DEFAULT_FOUR[2],
    DEFAULT_FOUR[3],
  ];
  const normalized = normalizeOpeningFields(interleaved);
  assert.deepEqual(
    normalized.map((f) => f.key),
    ['amount', 'period', 'qualityTarget', 'bondStatus', 'legacyCustom'],
  );

  // 用同一配置初始化编辑器草稿，未操作时脏检查必须为 false
  const draft = toEditableOpeningFields(interleaved);
  assert.equal(JSON.stringify(materializeOpeningFields(draft)), openingFieldsSignature(interleaved));
});

test('splitOptionTokens / appendOptionTokens：中英文逗号拆分、trim、滤空、去重并回报重复项', () => {
  assert.deepEqual(splitOptionTokens(' 含税，不含税, , 含税 '), ['含税', '不含税', '含税']);
  const r = appendOptionTokens(['含税'], ' 不含税，含税 , 免税 ');
  assert.deepEqual(r.options, ['含税', '不含税', '免税']);
  assert.equal(r.added, 2);
  assert.deepEqual(r.duplicates, ['含税']);
});

test('materializeOpeningFields：未按回车 pendingOption 自动合入、trim 标签、非 select 剥 options、改名保键（Review Focus #2 & #3）', () => {
  const draft: EditableOpeningField[] = [
    ...toEditableOpeningFields(null),
    {
      key: 'keep_key_1',
      label: ' 是否含税 ',
      type: 'select',
      options: ['含税'],
      pendingOption: '不含税，含税, 零税率 ',
      required: true,
    },
    {
      key: 'keep_key_2',
      label: ' 质保年限 ',
      type: 'text',
      options: ['不应残留'],
      pendingOption: '不应残留',
      required: false,
    },
  ];
  const out = materializeOpeningFields(draft);
  const tax = out.find((f) => f.key === 'keep_key_1');
  assert.ok(tax);
  assert.equal(tax.label, '是否含税');
  assert.deepEqual(tax.options, ['含税', '不含税', '零税率']);
  assert.equal('pendingOption' in tax, false);

  const warranty = out.find((f) => f.key === 'keep_key_2');
  assert.ok(warranty);
  assert.equal(warranty.key, 'keep_key_2');
  assert.equal(warranty.label, '质保年限');
  assert.equal(warranty.options, undefined);
  assert.equal('pendingOption' in warranty, false);
});

test('changeCustomFieldType：下拉→文本→下拉来回切换时保留草稿原选项与待输入内容，且非下拉提交仍剥除 options', () => {
  const selectField: EditableOpeningField = {
    key: 'paymentTerms',
    label: '付款方式',
    type: 'select',
    options: ['一次性付清', '按进度付款', '验收后付款'],
    pendingOption: '分期',
    required: false,
  };
  const asText = changeCustomFieldType(selectField, 'text');
  assert.equal(asText.type, 'text');
  assert.deepEqual(asText.options, ['一次性付清', '按进度付款', '验收后付款']);
  assert.equal(asText.pendingOption, '分期');

  // 停留在文本态提交时，materializeOpeningFields 仍剥离 options
  const matText = materializeOpeningFields([...toEditableOpeningFields(null), asText]);
  assert.equal(matText.find((f) => f.key === 'paymentTerms')?.options, undefined);

  // 切回下拉选择，原选项与 pendingOption 无损恢复
  const backToSelect = changeCustomFieldType(asText, 'select');
  assert.equal(backToSelect.type, 'select');
  assert.deepEqual(backToSelect.options, ['一次性付清', '按进度付款', '验收后付款']);
  assert.equal(backToSelect.pendingOption, '分期');
});

test('OPENING_FIELD_PRESETS / addPresetField / addBlankCustomField：5 项预设准确、键碰撞退化、删后可再加（Review Focus #4）', () => {
  assert.deepEqual(
    OPENING_FIELD_PRESETS.map((p) => p.label),
    ['项目经理', '质保期', '付款方式', '是否含税', '偏离说明'],
  );
  const payPreset = OPENING_FIELD_PRESETS.find((p) => p.label === '付款方式')!;
  assert.equal(payPreset.type, 'select');
  assert.deepEqual(payPreset.options, ['一次性付清', '按进度付款', '验收后付款']);

  // 已有字段占了 projectManager 键但叫「负责人」，快添「项目经理」应退化为 custom_* 不碰撞
  const base: EditableOpeningField[] = [
    ...toEditableOpeningFields(null),
    { key: 'projectManager', label: '负责人', type: 'text', required: false },
  ];
  const pmPreset = OPENING_FIELD_PRESETS.find((p) => p.label === '项目经理')!;
  const afterAdd = addPresetField(base, pmPreset);
  assert.equal(afterAdd.length, 6);
  const added = afterAdd[5];
  assert.equal(added.label, '项目经理');
  assert.match(added.key, /^custom_[a-z0-9]{8}$/);
  assert.notEqual(added.key, 'projectManager');

  // 删除刚添加的预设项后，再次添加应正常生效
  const afterRemove = afterAdd.filter((f) => f.key !== added.key);
  const reAdded = addPresetField(afterRemove, pmPreset);
  assert.equal(reAdded.length, 6);
  assert.equal(reAdded[5].label, '项目经理');

  const withBlank = addBlankCustomField(toEditableOpeningFields(null));
  assert.equal(withBlank.length, 5);
  assert.match(withBlank[4].key, /^custom_[a-z0-9]{8}$/);
  assert.equal(withBlank[4].label, '');
  assert.equal(withBlank[4].type, 'text');
  assert.equal(withBlank[4].required, false);
});

test('validateOpeningFields：纯中文校验、带空格重名拦住、全部报错零英文技术词（Review Focus #3）', () => {
  const techWord = /\b(key|label|options|type|prefillFrom|customFields|amount|period|qualityTarget|bondStatus)\b/i;

  assert.equal(validateOpeningFields(DEFAULT_FOUR), null);

  const errEmptyStatutory = validateOpeningFields([
    { ...DEFAULT_FOUR[0], label: '  ' },
    ...DEFAULT_FOUR.slice(1),
  ]);
  assert.ok(errEmptyStatutory && errEmptyStatutory.includes('默认必唱项「报价」'));
  assert.doesNotMatch(errEmptyStatutory, techWord);

  const errEmptyCustom = validateOpeningFields([
    ...DEFAULT_FOUR,
    { key: 'custom_12345678', label: '  ', type: 'text', required: false },
  ]);
  assert.ok(errEmptyCustom && errEmptyCustom.includes('第 1 个附加唱标项的名称不能为空'));
  assert.doesNotMatch(errEmptyCustom, techWord);

  const errTooLong = validateOpeningFields([
    ...DEFAULT_FOUR,
    { key: 'custom_12345678', label: '一'.repeat(21), type: 'text', required: false },
  ]);
  assert.ok(errTooLong && errTooLong.includes('不能超过 20 个字'));
  assert.doesNotMatch(errTooLong, techWord);

  // 带首尾空格与法定项「报价」重名
  const errDupStatutory = validateOpeningFields([
    ...DEFAULT_FOUR,
    { key: 'custom_12345678', label: ' 报价 ', type: 'text', required: false },
  ]);
  assert.ok(errDupStatutory && errDupStatutory.includes('重复'));
  assert.doesNotMatch(errDupStatutory, techWord);

  // 两个附加项重名
  const errDupCustom = validateOpeningFields([
    ...DEFAULT_FOUR,
    { key: 'custom_11111111', label: '质保期', type: 'text', required: false },
    { key: 'custom_22222222', label: ' 质保期 ', type: 'number', required: false },
  ]);
  assert.ok(errDupCustom && errDupCustom.includes('重复'));
  assert.doesNotMatch(errDupCustom, techWord);

  // 下拉无有效可选项
  const errNoOptions = validateOpeningFields([
    ...DEFAULT_FOUR,
    { key: 'custom_12345678', label: '付款方式', type: 'select', options: ['  '], required: false },
  ]);
  assert.ok(errNoOptions && errNoOptions.includes('请至少添加 1 个可选项'));
  assert.doesNotMatch(errNoOptions, techWord);
});

test('summarizeTemplateFields / isDefaultOpeningConfig / hasCustomizedStatutoryLabels', () => {
  assert.deepEqual(summarizeTemplateFields(null), {
    hasFields: false,
    customLabels: [],
    statutoryCustomized: false,
    totalCount: 0,
  });
  assert.deepEqual(summarizeTemplateFields([]), {
    hasFields: false,
    customLabels: [],
    statutoryCustomized: false,
    totalCount: 0,
  });

  assert.equal(isDefaultOpeningConfig(DEFAULT_FOUR), true);
  assert.equal(hasCustomizedStatutoryLabels(DEFAULT_FOUR), false);
  assert.deepEqual(summarizeTemplateFields(DEFAULT_FOUR), {
    hasFields: true,
    customLabels: [],
    statutoryCustomized: false,
    totalCount: 4,
  });

  const renamedStatutory: OpeningFieldDef[] = [
    { ...DEFAULT_FOUR[0], label: '投标总价' },
    ...DEFAULT_FOUR.slice(1),
  ];
  assert.equal(hasCustomizedStatutoryLabels(renamedStatutory), true);
  assert.equal(isDefaultOpeningConfig(renamedStatutory), false);
  assert.equal(summarizeTemplateFields(renamedStatutory).statutoryCustomized, true);

  const withCustom: OpeningFieldDef[] = [
    ...DEFAULT_FOUR,
    { key: 'projectManager', label: '项目经理', type: 'text', required: false },
    { key: 'paymentTerms', label: '付款方式', type: 'select', options: ['月结'], required: true },
  ];
  assert.equal(isDefaultOpeningConfig(withCustom), false);
  assert.deepEqual(summarizeTemplateFields(withCustom), {
    hasFields: true,
    customLabels: ['项目经理', '付款方式'],
    statutoryCustomized: false,
    totalCount: 6,
  });
});
