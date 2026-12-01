import { SASAC_FIELDS, applyRowOverrides, checkCompleteness, countAffectedRows, sanitizeRow, summarizeIncomplete } from './sasac-completeness.util';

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

  it('sanitizeRow：纯空白 → null（接口说明「未填写的单元格为 null」）；非空字符串 trim 后入库；数值原样', () => {
    const row = sanitizeRow('projects', { ...completeProject, contact: '  ', purchaserName: '  甲公司  ', category: '\t\n', budgetAmount: 1000000 });
    expect(row.contact).toBeNull();
    expect(row.purchaserName).toBe('甲公司');
    expect(row.category).toBeNull();
    expect(row.budgetAmount).toBe(1000000);
    // 完备性判定口径不变：空白归 null 后仍判 empty（原空白串同样判 empty）
    expect(checkCompleteness({ ...none, projects: [row] }).map((x) => [x.field, x.reason])).toEqual([['contact', 'empty'], ['category', 'empty']]);
  });

  it('sanitizeRow：长度判定针对去除首尾空白后的值（与实际发布值一致）——原始长度超限但 trim 后恰达上限 → 不报 length', () => {
    const row = sanitizeRow('projects', { ...completeProject, category: ' ' + 'x'.repeat(64) + ' ' }); // 原始 66 字符 > C64
    expect(row.category).toBe('x'.repeat(64));
    expect(checkCompleteness({ ...none, projects: [row] })).toEqual([]);
    // trim 后仍超限照报
    expect(checkCompleteness({ ...none, projects: [sanitizeRow('projects', { ...completeProject, category: ' ' + 'x'.repeat(65) + ' ' })] }).map((x) => [x.field, x.reason]))
      .toEqual([['category', 'length']]);
  });

  it('IncompleteItem 带 rowIndex（受影响行数统计用）', () => {
    const r = checkCompleteness({
      ...none,
      projects: [completeProject, { ...completeProject, awardDate: '' }, { ...completeProject, contact: '', awardDate: '' }],
    });
    expect(r.map((x) => [x.rowIndex, x.field])).toEqual([[1, 'awardDate'], [2, 'contact'], [2, 'awardDate']]);
  });

  it('summarizeIncomplete：同表同指标合并、原因分计；顺序=表序 → 条数降序（同条数保持首次出现）', () => {
    const items = checkCompleteness({
      ...none,
      projects: [
        { ...completeProject, contact: '', awardDate: '', category: 'x'.repeat(65) },
        { ...completeProject, awardDate: '2026/11/20', contact: '' },
      ],
      suppliers: [{ ...completeSupplier, foundingDate: '', profile: 'x'.repeat(256) }],
    });
    expect(summarizeIncomplete(items)).toEqual([
      { table: 'projects', field: 'contact', label: '采购联系人', count: 2, reasons: [{ reason: 'empty', count: 2 }] },
      { table: 'projects', field: 'awardDate', label: '中标日期', count: 2, reasons: [{ reason: 'empty', count: 1 }, { reason: 'type', count: 1 }] },
      { table: 'projects', field: 'category', label: '采购类别', count: 1, reasons: [{ reason: 'length', count: 1 }] },
      { table: 'suppliers', field: 'foundingDate', label: '成立日期', count: 1, reasons: [{ reason: 'empty', count: 1 }] },
      { table: 'suppliers', field: 'profile', label: '企业简介', count: 1, reasons: [{ reason: 'length', count: 1 }] },
    ]);
  });

  it('applyRowOverrides：按行 id 覆盖表内列；非表内列 / 非标量值 / 未命中行不动', () => {
    const rows = [{ id: 'a', contact: '张三', budgetAmount: 1 }, { id: 'b', contact: '李四' }];
    applyRowOverrides('projects', rows, [
      { rowKey: 'a', values: { contact: '王五', bogus: 'x', budgetAmount: { nested: true } } },
      { rowKey: 'zzz', values: { contact: '赵六' } },
    ]);
    expect(rows).toEqual([{ id: 'a', contact: '王五', budgetAmount: 1 }, { id: 'b', contact: '李四' }]);
  });

  it('countAffectedRows：每表至少一格未完备的行数（同一行多格只计一次）', () => {
    const items = checkCompleteness({
      ...none,
      projects: [{ ...completeProject, contact: '', awardDate: '' }, completeProject, { ...completeProject, awardDate: '' }],
      suppliers: [{ ...completeSupplier, foundingDate: '' }],
    });
    expect(countAffectedRows(items)).toEqual({ projects: 2, suppliers: 1, orgTree: 0 });
  });
});
