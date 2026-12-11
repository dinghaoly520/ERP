import { buildQualificationMatchPrompts, parseQualificationMatchItems, type QualificationMatchSupplierFace } from './qualification-match-core';

const face: QualificationMatchSupplierFace = {
  name: '某公司', businessScope: '水务工程施工', registeredCapital: '5000万元',
  enterpriseType: '有限责任公司', industry: '土木工程建筑业', region: '四川',
  qualifications: [{ name: '安全生产许可证', type: '许可证', validFrom: null, validTo: new Date('2030-01-01'), status: '有效' }],
  performances: [{ projectName: '某水库除险加固', recordType: 'performance', contractAmount: '1000', signDate: new Date('2025-01-01'), clientName: '某水利局' }],
};

describe('qualification-match-core', () => {
  it('提示词含逐条清单与资质/业绩编号，且不含 evaluate/评价 字样', () => {
    const { system, user } = buildQualificationMatchPrompts('某项目（邀请招标）', ['具有水利水电工程施工总承包二级及以上资质', '近三年具备同类业绩'], face);
    expect(system).toContain('采购资格审查');
    expect(user).toContain('1. 具有水利水电工程施工总承包二级及以上资质');
    expect(user).toContain('Q1 安全生产许可证');
    expect(user).toContain('P1 某水库除险加固');
    expect(user).not.toContain('评价');
  });

  it('数量齐、序号在界 → 按序回填', () => {
    const items = parseQualificationMatchItems(
      { items: [{ index: 1, status: '符合', evidenceType: 'qualification', refs: ['安全生产许可证'], note: '持有对应资质' }, { index: 2, status: '待核实', evidenceType: 'none', refs: [], note: '' }] },
      ['条件一', '条件二'],
    );
    expect(items.map((i) => i.status)).toEqual(['符合', '待核实']);
    expect(items[0].refs).toEqual(['安全生产许可证']);
  });

  it('非法枚举回退安全值；数量不齐 throw', () => {
    const items = parseQualificationMatchItems({ items: [{ index: 1, status: '也许吧', evidenceType: 'x', refs: 'nope', note: null }] }, ['条件一']);
    expect(items[0].status).toBe('待核实');
    expect(items[0].type).toBe('none');
    expect(items[0].refs).toEqual([]);
    expect(() => parseQualificationMatchItems({ items: [{ index: 1, status: '符合' }] }, ['条件一', '条件二'])).toThrow();
  });
});
