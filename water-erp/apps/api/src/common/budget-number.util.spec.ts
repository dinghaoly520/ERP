import { budgetNumberOrNull } from './budget-number.util';

describe('budgetNumberOrNull（公告预算→数值，文字预算直显配套 2026-12-03）', () => {
  it('数值与纯数字串取数', () => {
    expect(budgetNumberOrNull(900000)).toBe(900000);
    expect(budgetNumberOrNull('1200000')).toBe(1200000);
    expect(budgetNumberOrNull(' 1200000.50 ')).toBe(1200000.5);
  });

  it('文字/带单位文本取数不成落 null——绝不产出 NaN（Float 列写 NaN 即抛错）', () => {
    expect(budgetNumberOrNull('详见采购文件')).toBeNull();
    expect(budgetNumberOrNull('约120万元')).toBeNull();
    expect(budgetNumberOrNull('1,200,000')).toBeNull();
  });

  it('空值落 null（Number(\'\')=0 凭空造 0 元预算的坑）', () => {
    expect(budgetNumberOrNull(null)).toBeNull();
    expect(budgetNumberOrNull(undefined)).toBeNull();
    expect(budgetNumberOrNull('')).toBeNull();
    expect(budgetNumberOrNull('   ')).toBeNull();
  });
});
