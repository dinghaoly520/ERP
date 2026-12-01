import { SHUILI_TABLES } from './sasac-profiles';
import {
  checkProfileTable, countProfileAffectedRows, sanitizeProfileRow, summarizeProfileIncomplete,
} from './sasac-profile-completeness.util';

describe('sasac-profile-completeness.util（水利厅三张表的归一与检查）', () => {
  const base = SHUILI_TABLES[0];
  const proc = SHUILI_TABLES[1];

  const fullBase = {
    groupName: '四川省水利发展集团有限公司', groupCode: '91510000MA68PD9A66', name: '钻机采购', projectCode: 'MA68PD9A66MA68PD9A66M020001',
    purchaserName: '四川水发建设有限公司', purchaserCode: '915101002068004920', contact: '张三', purchaserPhone: '13800000000',
    budgetAmount: 1000000, category: '货物', method: '询比采购', publishForm: '公开', isExternal: '是', centralized: '否', dataDate: '2026-12-31',
  };

  it('sanitizeProfileRow：只留表内列、trim、空白→null、数值列数字串转数值、非标量→null', () => {
    const row = sanitizeProfileRow(base, { ...fullBase, id: 'x', bogus: 1, contact: '  李四  ', budgetAmount: '1200.5', groupName: { nested: true } }, 'r1');
    expect(row.id).toBe('r1');
    expect(row).not.toHaveProperty('bogus');
    expect(row.contact).toBe('李四');
    expect(row.budgetAmount).toBe(1200.5);
    expect(row.groupName).toBeNull();
    expect(Object.keys(row).filter((k) => k !== 'id')).toEqual(base.fields.map((f) => f.key));
  });

  it('checkProfileTable：基础信息表全必填——代码映射不上 / 是否非 是否 / 空值 都算未完备；全对 → 空', () => {
    expect(checkProfileTable(base, [sanitizeProfileRow(base, fullBase, 'a')])).toEqual([]);
    const r = checkProfileTable(base, [sanitizeProfileRow(base, { ...fullBase, category: '其他', method: '竞争性谈判', isExternal: 'Y', purchaserPhone: '' }, 'a')]);
    expect(r.map((x) => [x.table, x.rowName, x.field, x.reason])).toEqual([
      ['shuiliProjects', '钻机采购', 'purchaserPhone', 'empty'],
      ['shuiliProjects', '钻机采购', 'category', 'type'],
      ['shuiliProjects', '钻机采购', 'method', 'type'],
      ['shuiliProjects', '钻机采购', 'isExternal', 'type'],
    ]);
  });

  it('checkProfileTable：过程信息表按阶段有条件必填——已开标不要求中标金额；招标完成要求；流标不要求', () => {
    const row = (phase: string, over: Record<string, unknown> = {}) => sanitizeProfileRow(proc, {
      projectCode: 'C1', phase, phaseTime: '2026-11-01', unclosed: '否', procurementDate: '2026-10-01', dataDate: '2026-11-30',
      salePeriodOk: '是', publicityPeriodOk: '是', awardAmount: null, awardDate: null, wonSupplierCodes: '', bidSupplierCodes: '', contractCode: '',
      ...over,
    }, 'p1');
    const fields = (rows: ReturnType<typeof row>[]) => checkProfileTable(proc, rows).map((x) => x.field);
    expect(fields([row('已开标')])).toEqual([]); // 已开标：发售期=是 已填 → 无缺失
    expect(fields([row('已开标', { salePeriodOk: '' })])).toEqual(['salePeriodOk']);
    expect(fields([row('招标完成')])).toEqual(['awardAmount', 'awardDate', 'wonSupplierCodes', 'bidSupplierCodes', 'contractCode']);
    expect(fields([row('流标', { salePeriodOk: '', publicityPeriodOk: '', awardAmount: null })])).toEqual([]);
    expect(fields([row('公告已发布', { procurementDate: '' })])).toEqual(['procurementDate']);
  });

  it('summarize / affectedRows：按表序 → 条数降序；受影响行数按表', () => {
    const items = [
      ...checkProfileTable(proc, [
        sanitizeProfileRow(proc, { projectCode: 'C1', phase: '招标完成', phaseTime: '2026-11-01', unclosed: '否', procurementDate: '2026-10-01', dataDate: '2026-11-30', salePeriodOk: '', publicityPeriodOk: '', awardAmount: null, awardDate: null, wonSupplierCodes: '', bidSupplierCodes: '', contractCode: '' }, 'p1'),
        sanitizeProfileRow(proc, { projectCode: 'C2', phase: '已开标', phaseTime: '2026-11-01', unclosed: '否', procurementDate: '2026-10-01', dataDate: '2026-11-30', salePeriodOk: '', publicityPeriodOk: '', awardAmount: null, awardDate: null, wonSupplierCodes: '', bidSupplierCodes: '', contractCode: '' }, 'p2'),
      ]),
      ...checkProfileTable(base, [sanitizeProfileRow(base, { ...fullBase, category: '' }, 'b1')]),
    ];
    const summary = summarizeProfileIncomplete(SHUILI_TABLES, items);
    expect(summary.map((s) => [s.table, s.field, s.count])).toEqual([
      ['shuiliProjects', 'category', 1],
      ['shuiliProcess', 'salePeriodOk', 2],
      ['shuiliProcess', 'publicityPeriodOk', 1],
      ['shuiliProcess', 'awardAmount', 1],
      ['shuiliProcess', 'awardDate', 1],
      ['shuiliProcess', 'wonSupplierCodes', 1],
      ['shuiliProcess', 'bidSupplierCodes', 1],
      ['shuiliProcess', 'contractCode', 1],
    ]);
    expect(countProfileAffectedRows(SHUILI_TABLES, items)).toEqual({ shuiliProjects: 1, shuiliProcess: 2, shuiliSuppliers: 0 });
  });
});
