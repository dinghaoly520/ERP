import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RegisterSupplierDto } from './dto/register-supplier.dto';
import { CorrectionSubmitDto } from './dto/correction-request.dto';

/**
 * 注册第 5 步「企业信用」必填项（2026-12-10 用户裁定）：
 * 社保参保人数=正整数（口径=社保参保人数）——注册必填；补正重提由前端必填、
 * DTO 可选（防旧壳数据无值被 400，与 establishedDate 必填先例 2026-12-04 同族，
 * Excel 批量导入用 as 断言直调 service 不走校验管道，不受影响）。
 */
const registerPayload = {
  name: '测试供应商有限公司',
  creditCode: '91510100MA6C8XY37A',
  enterpriseType: '有限责任公司',
  legalPerson: '张三',
  legalPersonIdCard: '510104199001011234',
  registeredAddress: '成都市高新区',
  businessScope: '水利工程施工',
  establishedDate: '2010-01-01',
  companyProfile: '主营水利工程施工，持有水利水电工程施工总承包资质，业务覆盖河道整治、灌区配套与市政供排水工程，具备大型项目施工管理经验。',
  displayName: '测试联系人',
  password: 'Passw0rd123',
  contacts: [],
  registrationPhone: '13800000001',
  registrationCode: '123456',
  qualifications: [],
  tags: ['水利水电', '工程施工'],
};

const correctionPayload = {
  token: 'corr-token-0001',
  name: '测试供应商有限公司',
  creditCode: '91510100MA6C8XY37A',
  enterpriseType: '有限责任公司',
  legalPerson: '张三',
  legalPersonIdCard: '510104199001011234',
  registeredAddress: '成都市高新区',
  businessScope: '水利工程施工',
  contacts: [],
  qualifications: [],
  tags: ['水利水电', '工程施工'],
};

describe('企业信用步 — 社保参保人数（正整数）', () => {
  it.each([
    [25, true], // 正整数 → 过
    [1, true], // 下限值 1 → 过
    [0, false], // 0 非正整数 → 拒
    [-1, false], // 负数 → 拒
    [1.5, false], // 小数非整数 → 拒
    ['12', false], // 字符串（前端未转数字）→ 拒
  ])('RegisterSupplierDto socialInsuranceHeadcount=%p → %p', async (value, shouldPass) => {
    const errors = await validate(plainToInstance(RegisterSupplierDto, { ...registerPayload, socialInsuranceHeadcount: value }));
    expect(errors.some((e) => e.property === 'socialInsuranceHeadcount')).toBe(!shouldPass);
  });

  it('RegisterSupplierDto 缺失 socialInsuranceHeadcount → 拒', async () => {
    const errors = await validate(plainToInstance(RegisterSupplierDto, registerPayload));
    expect(errors.some((e) => e.property === 'socialInsuranceHeadcount')).toBe(true);
  });

  it('CorrectionSubmitDto 可选：不传 → 过；传 3 → 过；传 0 → 拒', async () => {
    const absent = await validate(plainToInstance(CorrectionSubmitDto, correctionPayload));
    expect(absent.some((e) => e.property === 'socialInsuranceHeadcount')).toBe(false);

    const valid = await validate(plainToInstance(CorrectionSubmitDto, { ...correctionPayload, socialInsuranceHeadcount: 3 }));
    expect(valid.some((e) => e.property === 'socialInsuranceHeadcount')).toBe(false);

    const zero = await validate(plainToInstance(CorrectionSubmitDto, { ...correctionPayload, socialInsuranceHeadcount: 0 }));
    expect(zero.some((e) => e.property === 'socialInsuranceHeadcount')).toBe(true);
  });
});
