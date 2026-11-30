import { SASAC_FIELDS, checkCompleteness, sanitizeRow } from './sasac-completeness.util';

const completeProject = {
  name: '钻机采购', purchaserName: '四川水发建设有限公司', purchaserCode: '915101002068004920',
  contact: '张三', category: '货物', method: '询比采购', publishForm: '公告公示',
  budgetAmount: 1000000, awardAmount: 900000, procurementDate: '2026-11-01', awardDate: '2026-11-20',
  centralized: '是', salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无',
  wonSupplierName: '某公司', wonSupplierCode: '915100000000000001', stage: '合同',
};
const completeSupplier = {
  name: '某公司', creditCode: '915100000000000001', mainBusiness: '钻机', foundingDate: '2020-01-01',
  industry: '制造业', profile: '简介', registeredCapital: 500,
};
const none = { projects: [], suppliers: [], orgTree: [] };

describe('sasac-completeness.util', () => {
  it('列数锁定：采购项目 19（含统一身份代码）、供应商 7、组织结构树 4', () => {
    expect(SASAC_FIELDS.projects).toHaveLength(19);
    expect(SASAC_FIELDS.suppliers).toHaveLength(7);
    expect(SASAC_FIELDS.orgTree).toHaveLength(4);
    expect(SASAC_FIELDS.projects.map((f) => f.key)).toContain('purchaserCode');
  });

  it('全部已填 → 零未完备', () => {
    expect(checkCompleteness({ projects: [completeProject], suppliers: [completeSupplier], orgTree: [] })).toEqual([]);
  });

  it('空值 / 空白串 / null → empty；rowName 取行首列', () => {
    const r = checkCompleteness({ ...none, projects: [{ ...completeProject, awardDate: '', contact: '  ', stage: null }] });
    expect(r.map((x) => [x.table, x.rowName, x.field, x.reason])).toEqual([
      ['projects', '钻机采购', 'contact', 'empty'],
      ['projects', '钻机采购', 'awardDate', 'empty'],
      ['projects', '钻机采购', 'stage', 'empty'],
    ]);
    expect(checkCompleteness({ ...none, projects: [{ ...completeProject, name: '' }] })[0].rowName).toBe('（未命名）');
  });

  it('类型不符：金额非数值或负数、日期格式错 → type', () => {
    const r = checkCompleteness({
      ...none,
      projects: [{ ...completeProject, budgetAmount: '一百万', awardAmount: -1, procurementDate: '2026/11/01' }],
      suppliers: [{ ...completeSupplier, registeredCapital: '500' }],
    });
    expect(r.every((x) => x.reason === 'type')).toBe(true);
    expect(r.map((x) => x.field).sort()).toEqual(['awardAmount', 'budgetAmount', 'procurementDate', 'registeredCapital']);
  });

  it('超长 → length（上限按字符数）', () => {
    const r = checkCompleteness({ ...none, projects: [{ ...completeProject, category: 'x'.repeat(65) }], suppliers: [{ ...completeSupplier, profile: 'x'.repeat(256) }] });
    expect(r.map((x) => [x.field, x.reason])).toEqual([['category', 'length'], ['profile', 'length']]);
  });

  it('sanitizeRow：只留表格列，内部字段剥除，非标量 → null', () => {
    const row = sanitizeRow('projects', { ...completeProject, id: 'p1', archived: true, steps: [{ order: 1 }], isTemporary: false, budgetAmount: undefined });
    expect(row).not.toHaveProperty('id');
    expect(row).not.toHaveProperty('steps');
    expect(row.budgetAmount).toBeNull();
    expect(Object.keys(row)).toEqual(SASAC_FIELDS.projects.map((f) => f.key));
  });
});
