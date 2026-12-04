import 'reflect-metadata';
import { validateSync } from 'class-validator';
import { RegisterSupplierDto } from './register-supplier.dto';

/**
 * 注册端点必填契约（2026-12-04 用户裁定）：企业注册成立日期、企业简介为必填项。
 * 前端向导步骤 1 早已必填（validate 拦截），这里把 API 契约对齐——
 * 管理端 Excel 批量导入直调 service.register 不走校验管道，不受影响。
 */
describe('RegisterSupplierDto — 注册必填项（成立日期/企业简介）', () => {
  const errorsOf = (body: Record<string, unknown>) =>
    validateSync(Object.assign(new RegisterSupplierDto(), body));

  const base = {
    name: '测试公司', creditCode: '91510000MA62K5XX0X', username: '91510000MA62K5XX0X',
    displayName: '张三', password: 'Test1234',
    registrationPhone: '13800138000', registrationCode: '123456',
    enterpriseType: '有限责任公司', legalPerson: '张三', legalPersonIdCard: '510104199001011234',
    registeredAddress: '成都市', businessScope: '水利工程',
    establishedDate: '2016-05-01', companyProfile: '主营水利工程施工。',
    contacts: [], qualifications: [], tags: ['物资供应', '工程服务'],
  };

  it('两项齐备 → 通过', () => {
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
  ])('被拒：%s', (body) => {
    expect(errorsOf(body).length).toBeGreaterThan(0);
  });
});
