import {
  SHUILI_CATEGORY_CODE, SHUILI_TABLES, isRequiredFor, isSasacProfile, monthEndDate, toExportValue, toShuiliCategory,
  type ProfileField,
} from './sasac-profiles';

describe('sasac-profiles（水利厅口径定义）', () => {
  it('水利厅三张表列数与维度代码表一致：基础信息 15 / 过程信息 15 / 采购供应商 10', () => {
    expect(SHUILI_TABLES.map((t) => t.fields.length)).toEqual([15, 15, 10]);
    expect(SHUILI_TABLES.map((t) => t.sheetName)).toEqual(['采购项目基础信息', '采购项目过程信息', '采购供应商']);
    expect(SHUILI_CATEGORY_CODE).toEqual({ 工程: 'M01', 货物: 'M02', 服务: 'M03' });
  });

  it('系统类别 → 三分类：已是三分类原样；关键字归类；认不出的原样带出（后续被判格式不符）', () => {
    expect(toShuiliCategory('货物')).toBe('货物');
    expect(toShuiliCategory('工程施工')).toBe('工程');
    expect(toShuiliCategory('勘察设计服务')).toBe('服务');
    expect(toShuiliCategory('设备物资采购')).toBe('货物');
    expect(toShuiliCategory('其他')).toBe('其他');
    expect(toShuiliCategory('')).toBe('');
  });

  it('toExportValue：code 查代码、yesno 按设置切 Y/N 或保留中文、其余原样、空 → null', () => {
    const f = (over: Partial<ProfileField>): ProfileField => ({ key: 'k', label: 'k', kind: 'string', required: 'always', ...over });
    expect(toExportValue(f({ kind: 'code', codeMap: SHUILI_CATEGORY_CODE }), '工程', 'YN')).toBe('M01');
    expect(toExportValue(f({ kind: 'yesno' }), '是', 'YN')).toBe('Y');
    expect(toExportValue(f({ kind: 'yesno' }), '否', 'YN')).toBe('N');
    expect(toExportValue(f({ kind: 'yesno' }), '是', 'CN')).toBe('是');
    expect(toExportValue(f({ kind: 'number' }), 12.5, 'YN')).toBe(12.5);
    expect(toExportValue(f({ kind: 'string' }), '', 'YN')).toBeNull();
    expect(toExportValue(f({ kind: 'string' }), null, 'YN')).toBeNull();
  });

  it('isRequiredFor：过程信息按阶段编号有条件必填；详情类在不满足（否）时必填', () => {
    const proc = SHUILI_TABLES[1];
    const byKey = new Map(proc.fields.map((f) => [f.key, f]));
    const at = (phase: string, extra: Record<string, unknown> = {}) => ({ phase, ...extra });
    expect(isRequiredFor(byKey.get('awardAmount')!, at('已开标'))).toBe(false);
    expect(isRequiredFor(byKey.get('awardAmount')!, at('已定标'))).toBe(true);
    expect(isRequiredFor(byKey.get('awardDate')!, at('公示已发布'))).toBe(false);
    expect(isRequiredFor(byKey.get('awardDate')!, at('招标完成'))).toBe(true);
    expect(isRequiredFor(byKey.get('procurementDate')!, at('已创建申请'))).toBe(false);
    expect(isRequiredFor(byKey.get('procurementDate')!, at('公告已发布'))).toBe(true);
    expect(isRequiredFor(byKey.get('procurementDate')!, at('流标'))).toBe(true);
    expect(isRequiredFor(byKey.get('salePeriodNote')!, at('已开标', { salePeriodOk: '是' }))).toBe(false);
    expect(isRequiredFor(byKey.get('salePeriodNote')!, at('已开标', { salePeriodOk: '否' }))).toBe(true);
    expect(isRequiredFor(byKey.get('salePeriodNote')!, at('公告已发布', { salePeriodOk: '否' }))).toBe(false);
    // 基础信息 / 供应商表恒按规则本身
    const base = SHUILI_TABLES[0];
    expect(isRequiredFor(base.fields[0], {})).toBe(true);
  });

  it('monthEndDate：取北京墙钟所在月份的最后一天', () => {
    expect(monthEndDate(new Date('2026-12-01T01:00:00Z'))).toBe('2026-12-31'); // 北京 12-01 09:00
    expect(monthEndDate(new Date('2026-11-30T17:00:00Z'))).toBe('2026-12-31'); // 北京已是 12-01
    expect(monthEndDate(new Date('2026-02-10T03:00:00Z'))).toBe('2026-02-28');
  });

  it('isSasacProfile', () => {
    expect(isSasacProfile('SASAC')).toBe(true);
    expect(isSasacProfile('SHUILI')).toBe(true);
    expect(isSasacProfile('sasac')).toBe(false);
    expect(isSasacProfile(undefined)).toBe(false);
  });
});
