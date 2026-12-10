import {
  SUPPLIER_CHANGE_ALLOWED_FIELDS,
  SUPPLIER_CHANGE_FIELD_LABELS,
  supplierChangeFieldLabel,
} from './supplier-change-fields';

/**
 * 变更字段中文名归一（2026-10-29 异构环境实录）：图示环境待审列表透出
 * 「变更 2 项资料：legalRepresentative、address」——存量/异构客户端把英文原始
 * 字段键当 fieldLabel 落库直达界面。词表须优先于客户端 label，裸英文标识符
 * 形态的存量 label 不得透出。
 */
describe('supplierChangeFieldLabel（变更字段中文名归一——永不透出裸英文字段键）', () => {
  it('白名单字段：服务端词表优先——即使客户端/存量 label 是英文键本身', () => {
    expect(supplierChangeFieldLabel('legalPerson', 'legalPerson')).toBe('法定代表人');
    expect(supplierChangeFieldLabel('businessScope', 'businessScope')).toBe('主要经营业务范围');
    expect(supplierChangeFieldLabel('legalPerson')).toBe('法定代表人');
  });

  it('词表外存量脏行（legalRepresentative/address/contactName 等）：裸英文 label 不透出，落通用兜底', () => {
    expect(supplierChangeFieldLabel('legalRepresentative', 'legalRepresentative')).toBe('资料信息');
    expect(supplierChangeFieldLabel('contactPhone', 'contactPhone')).toBe('资料信息');
    expect(supplierChangeFieldLabel('address')).toBe('资料信息');
  });

  it('词表外字段但 label 为中文 → 保留（服务端自造记录，如临时转正式）', () => {
    expect(supplierChangeFieldLabel('convertToRegular', '临时转正式')).toBe('临时转正式');
  });

  it('词表完备性：白名单每个字段都有中文名（防新增字段漏配回落英文）', () => {
    for (const f of SUPPLIER_CHANGE_ALLOWED_FIELDS) {
      expect(SUPPLIER_CHANGE_FIELD_LABELS[f]).toBeTruthy();
    }
  });
});

/**
 * 社保参保人数（2026-12-10 注册第 5 步「企业信用」）：入库后经 :3004 企业资料·基本资料变更，
 * 须进白名单且有中文名——否则 :3005 审批列表透出裸英文键。
 */
describe('变更字段白名单 — 社保参保人数（企业信用步）', () => {
  it('在白名单内，服务端词表中文名「社保参保人数」', () => {
    expect(SUPPLIER_CHANGE_ALLOWED_FIELDS).toContain('socialInsuranceHeadcount');
    expect(supplierChangeFieldLabel('socialInsuranceHeadcount', 'socialInsuranceHeadcount')).toBe('社保参保人数');
  });
});

/**
 * 变更字段叫法与供应商门户对齐（2026-12-10 全链路核验）：供应商在「申请资料变更」里改的是
 * 「所属行政区域 / 法人联系电话 / 公司邮箱」，审批人在 :3005 变更列表、供应商在「变更记录」页
 * 看到的却是「所在地区 / 法定代表人电话 / 企业邮箱」——同一字段两个名字。
 * 服务端词表是变更记录字段名的唯一出口（门户两页都直接用下发的 fieldLabel），以门户变更弹窗的叫法为准。
 */
describe('变更字段叫法 = 供应商门户「申请资料变更」里的字段名', () => {
  const PORTAL_LABELS: Record<string, string> = {
    creditCode: '统一社会信用代码', name: '企业名称', enterpriseType: '企业类型', legalPerson: '法定代表人',
    legalPersonIdCard: '法定代表人身份证号', registeredAddress: '注册地址', businessScope: '主要经营业务范围',
    tags: '业务标签', logoUrl: '公司标志', country: '国别', region: '所属行政区域', detailedAddress: '详细地址',
    registeredCapital: '注册资金', industry: '所属的国民经济行业', legalPersonPhone: '法人联系电话',
    companyEmail: '公司邮箱', companyWebsite: '公司官网', establishedDate: '企业注册成立日期', companyProfile: '企业简介',
    socialInsuranceHeadcount: '社保参保人数', bankAccounts: '银行账户', performances: '主体业绩',
  };

  it('白名单每个字段的中文名与门户逐字相同', () => {
    expect(Object.keys(PORTAL_LABELS).sort()).toEqual([...SUPPLIER_CHANGE_ALLOWED_FIELDS].slice().sort());
    for (const [field, label] of Object.entries(PORTAL_LABELS)) {
      expect(supplierChangeFieldLabel(field, field)).toBe(label);
    }
  });
});
