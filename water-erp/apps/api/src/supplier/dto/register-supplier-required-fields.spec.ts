import 'reflect-metadata';
import { validateSync } from 'class-validator';
import { RegisterSupplierDto } from './register-supplier.dto';

/**
 * 注册端点必填契约（2026-12-04 用户裁定）：企业注册成立日期、企业简介为必填项。
 * 前端向导步骤 1 早已必填（validate 拦截），这里把 API 契约对齐——
 * 管理端 Excel 批量导入直调 service.register 不走校验管道，不受影响。
 * 2026-12-10 企业信用步：社保参保人数（正整数）同为必填。
 */
describe('RegisterSupplierDto — 注册必填项（成立日期/企业简介/社保参保人数）', () => {
  const errorsOf = (body: Record<string, unknown>) =>
    validateSync(Object.assign(new RegisterSupplierDto(), body));

  const base = {
    name: '测试公司', creditCode: '91510000MA62K5XX0X', username: '91510000MA62K5XX0X',
    displayName: '张三', password: 'Test1234',
    registrationPhone: '13800138000', registrationCode: '123456',
    enterpriseType: '有限责任公司', legalPerson: '张三', legalPersonIdCard: '510104199001011234',
    registeredAddress: '成都市', businessScope: '水利工程',
    establishedDate: '2016-05-01', companyProfile: '主营水利工程施工，持有水利水电工程施工总承包资质，业务覆盖河道整治、灌区配套与市政供排水工程，具备大型项目施工管理经验。',
    socialInsuranceHeadcount: 25,
    contacts: [], qualifications: [], tags: ['物资供应', '工程服务'],
  };

  it('三项齐备 → 通过', () => {
    expect(errorsOf(base)).toHaveLength(0);
  });

  it.each<[Record<string, unknown>, string]>([
    [{ ...base, establishedDate: undefined }, '缺企业注册成立日期'],
    [{ ...base, establishedDate: '' }, '成立日期为空串'],
    [{ ...base, establishedDate: '2016-13-99' }, '成立日期非合法日期'],
    [{ ...base, companyProfile: undefined }, '缺企业简介'],
    [{ ...base, companyProfile: '' }, '企业简介为空串'],
    [{ ...base, companyProfile: '   ' }, '企业简介为空白串'],
    [{ ...base, companyProfile: '简'.repeat(1001) }, '企业简介超 1000 字'],
    [{ ...base, socialInsuranceHeadcount: undefined }, '缺社保参保人数'],
    [{ ...base, socialInsuranceHeadcount: 0 }, '社保参保人数为 0'],
    [{ ...base, socialInsuranceHeadcount: 1.5 }, '社保参保人数非整数'],
  ])('被拒：%s', (body) => {
    expect(errorsOf(body).length).toBeGreaterThan(0);
  });
});

describe('RegisterSupplierDto — 口令强度（2026-12-04：≥8 位且大写/小写/数字/特殊字符 ≥3 类，中及以上）', () => {
  const errorsOf = (body: Record<string, unknown>) =>
    validateSync(Object.assign(new RegisterSupplierDto(), body));

  const base = {
    name: '测试公司', creditCode: '91510000MA62K5XX0X', username: '91510000MA62K5XX0X',
    displayName: '张三', password: 'Test1234',
    registrationPhone: '13800138000', registrationCode: '123456',
    enterpriseType: '有限责任公司', legalPerson: '张三', legalPersonIdCard: '510104199001011234',
    registeredAddress: '成都市', businessScope: '水利工程',
    establishedDate: '2016-05-01', companyProfile: '主营水利工程施工，持有水利水电工程施工总承包资质，业务覆盖河道整治、灌区配套与市政供排水工程，具备大型项目施工管理经验。',
    socialInsuranceHeadcount: 25,
    contacts: [], qualifications: [], tags: ['物资供应', '工程服务'],
  };

  it.each<[string, boolean]>([
    ['Test1234', true], // 大写+小写+数字恰 3 类（中）→ 过
    ['Water@2026', true], // 4 类（强）→ 过
    ['passw0rd123', false], // 旧「字母+数字」口径可过、新策略 2 类 → 拒
    ['Test1234!', true], // 4 类（强）→ 过
    ['Ab1!', false], // 4 类但长度不足 → 拒
    [' password1', false], // 空格不计特殊字符，仅 2 类 → 拒
    ['12345678', false], // 纯数字 → 拒
  ])('password %p → %p', (password, shouldPass) => {
    const errors = errorsOf({ ...base, password });
    expect(errors.some((e) => e.property === 'password')).toBe(!shouldPass);
  });
});
