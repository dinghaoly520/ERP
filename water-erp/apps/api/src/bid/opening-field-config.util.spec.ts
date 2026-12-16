import {
  DEFAULT_OPENING_FIELDS,
  computeOpeningFieldConfigHash,
  getDynamicOpeningFields,
  sanitizeDraftCustomFields,
  sanitizeRevealedCustomFields,
  type OpeningFieldDef,
} from './opening-field-config.util';

describe('opening-field-config.util — 指纹与附加唱标项清洗', () => {
  const FIELDS: OpeningFieldDef[] = [
    ...DEFAULT_OPENING_FIELDS,
    { key: 'projectManager', label: '项目经理', type: 'text', required: true },
    { key: 'warrantyMonths', label: '质保月数', type: 'number', required: false },
    { key: 'paymentTerms', label: '付款方式', type: 'select', options: ['一次性付清', '按进度付款'], required: true },
  ];

  describe('computeOpeningFieldConfigHash', () => {
    it('null / 空对象 / 显式默认 4 项产出相同的 64 位小写 hex 指纹', () => {
      const hNull = computeOpeningFieldConfigHash(null);
      const hEmpty = computeOpeningFieldConfigHash({ openingFieldConfig: null });
      const hExplicit = computeOpeningFieldConfigHash({ openingFieldConfig: { fields: [...DEFAULT_OPENING_FIELDS] } });
      expect(hNull).toMatch(/^[0-9a-f]{64}$/);
      expect(hEmpty).toBe(hNull);
      expect(hExplicit).toBe(hNull);
    });

    it('新增或修改附加项后指纹立即变化', () => {
      const base = computeOpeningFieldConfigHash(null);
      const withExtra = computeOpeningFieldConfigHash({ openingFieldConfig: { fields: FIELDS } });
      expect(withExtra).not.toBe(base);
    });
  });

  describe('getDynamicOpeningFields', () => {
    it('仅返回法定 4 键之外的附加项并保持配置顺序', () => {
      expect(getDynamicOpeningFields(null)).toEqual([]);
      expect(getDynamicOpeningFields({ openingFieldConfig: { fields: FIELDS } }).map((f) => f.key)).toEqual([
        'projectManager',
        'warrantyMonths',
        'paymentTerms',
      ]);
    });
  });

  describe('sanitizeDraftCustomFields', () => {
    it('保留配置内非固定键，去首尾空格、超 200 字截断、剥离空值与非字符串及法定键', () => {
      const longStr = '长'.repeat(230);
      const res = sanitizeDraftCustomFields(FIELDS, {
        amount: '999',
        projectManager: `  ${longStr}  `,
        warrantyMonths: '  24 ',
        paymentTerms: '   ',
        unknownKey: '应被剥除',
        badNum: 123,
      });
      expect(res).toEqual({
        projectManager: '长'.repeat(200),
        warrantyMonths: '24',
      });
    });

    it('非对象入参返回空对象', () => {
      expect(sanitizeDraftCustomFields(FIELDS, null)).toEqual({});
      expect(sanitizeDraftCustomFields(FIELDS, ['a'])).toEqual({});
    });
  });

  describe('sanitizeRevealedCustomFields', () => {
    it('正常合规值返回清洗对象且 anomalies 为空', () => {
      const res = sanitizeRevealedCustomFields(FIELDS, {
        projectManager: ' 张三 ',
        warrantyMonths: '24',
        paymentTerms: '按进度付款',
      });
      expect(res).toEqual({
        values: { projectManager: '张三', warrantyMonths: '24', paymentTerms: '按进度付款' },
        anomalies: [],
      });
    });

    it('检出未知键、超长截断、必填缺失、非法数字与越界选项并忠实产出清洗值', () => {
      const res = sanitizeRevealedCustomFields(FIELDS, {
        projectManager: '张'.repeat(205),
        warrantyMonths: '两年',
        paymentTerms: '不在选项内',
        rogueKey: '非法键',
      });
      expect(res.values).toEqual({
        projectManager: '张'.repeat(200),
        warrantyMonths: '两年',
        paymentTerms: '不在选项内',
      });
      expect(res.anomalies.some((a) => a.includes('rogueKey'))).toBe(true);
      expect(res.anomalies.some((a) => a.includes('项目经理') && a.includes('截断'))).toBe(true);
      expect(res.anomalies.some((a) => a.includes('质保月数'))).toBe(true);
      expect(res.anomalies.some((a) => a.includes('付款方式'))).toBe(true);

      const missingReq = sanitizeRevealedCustomFields(FIELDS, {});
      expect(missingReq.values).toEqual({});
      expect(missingReq.anomalies.some((a) => a.includes('项目经理') && a.includes('缺失'))).toBe(true);
      expect(missingReq.anomalies.some((a) => a.includes('付款方式') && a.includes('缺失'))).toBe(true);
    });
  });
});
