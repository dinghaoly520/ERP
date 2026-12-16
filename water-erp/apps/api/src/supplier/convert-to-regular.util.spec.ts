import {
  CONVERT_PAYLOAD_VERSION,
  CONVERT_REQUIRED_CREDIT_QUAL_TYPES,
  validateConvertToRegularPayload,
} from './convert-to-regular.util';

/**
 * 临时供应商转正载荷（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）：
 * 完整口径 = 正式注册六步去掉「身份与账号」后的全部必填项。提交与审批共用这一把尺；
 * 审批对存量在审的旧形状记录（无 schemaVersion）按旧口径放行（「在审的申请不用管」）。
 */
const fullPayload = () => ({
  schemaVersion: CONVERT_PAYLOAD_VERSION,
  enterpriseType: '有限责任公司',
  legalPerson: '张三',
  legalPersonIdCard: '510104199001011234',
  registeredAddress: '成都市高新区测试路 1 号',
  businessScope: '水利工程施工',
  creditCode: '91510100CNVERT0001',
  country: '中国',
  region: '四川省/成都市/高新区',
  detailedAddress: '测试详细地址 1 号',
  industry: '土木工程建筑业',
  establishedDate: '2001-01-01',
  registeredCapital: '5000',
  companyProfile: '主营水利工程施工，持有水利水电工程施工总承包资质，业务覆盖河道整治、灌区配套与市政供排水工程，具备大型项目施工管理经验。',
  socialInsuranceHeadcount: 36,
  tags: ['工程施工', '勘测设计'],
  contacts: [{
    name: '李四', gender: '男', phone: '13800000001', idCard: '510104199001011234',
    email: 'lisi@example.com', position: '工程部', isPrimary: true,
  }],
  qualifications: [
    { type: '营业执照', name: '营业执照', fileUrl: '/api/upload/files/license' },
    { type: '法定代表人身份证', name: '张三·身份证扫描件（人像面）', fileUrl: '/api/upload/files/front', attachments: [{ name: '国徽面', url: '/api/upload/files/back' }] },
    ...CONVERT_REQUIRED_CREDIT_QUAL_TYPES.map((t) => ({ type: t, name: t, fileUrl: `/api/upload/files/${t}` })),
    { type: '资质证书', name: '水利水电工程施工总承包二级', fileUrl: '/api/upload/files/qual', validFrom: '2025-01-01', validTo: '2027-12-31' },
  ],
  bankAccounts: [{ accountName: '测试公司', bankName: '中国银行', bankBranch: '成都支行', accountNo: '1234567890', isDefault: true }],
  performances: [1, 2].map((n) => ({
    projectName: `测试业绩${n}`, clientName: '测试业主', contractAmount: '940 万元', signDate: '2025-06-01', description: '供货',
    proofFiles: [
      { name: '合同首页·a.pdf', url: '/api/upload/files/a', kind: 'contract_first' },
      { name: '目录页·b.pdf', url: '/api/upload/files/b', kind: 'contract_toc' },
      { name: '盖章签字页·c.pdf', url: '/api/upload/files/c', kind: 'contract_sign' },
      { name: '发票.pdf', url: '/api/upload/files/d', kind: 'payment' },
    ],
  })),
});

type Payload = ReturnType<typeof fullPayload>;

const codeOf = async (payload: unknown, opts: { allowLegacy: boolean }) => {
  try {
    validateConvertToRegularPayload(payload, opts);
    return null;
  } catch (e: any) {
    return e?.response?.code ?? null;
  }
};
const messageOf = (payload: unknown) => {
  try {
    validateConvertToRegularPayload(payload, { allowLegacy: false });
    return '';
  } catch (e: any) {
    return String(e?.response?.error ?? '');
  }
};

describe('validateConvertToRegularPayload — 完整口径（schemaVersion 2）', () => {
  it('六步全部必填项齐备 → 通过，返回归一后的数据', () => {
    const out = validateConvertToRegularPayload({ ...fullPayload(), legalPerson: '  张三  ' }, { allowLegacy: false });
    expect(out.legacy).toBe(false);
    expect(out.data?.legalPerson).toBe('张三');
    expect(out.data?.registeredCapital).toBe('5000万元'); // 与注册入库形态一致（数字 + 单位）
    expect(out.data?.socialInsuranceHeadcount).toBe(36);
    expect(out.data?.contacts).toHaveLength(1);
    expect(out.data?.performances).toHaveLength(2);
  });

  it('校验幂等：归一后的入库形态（注册资金带「万元」、证号已大写）再过一遍仍通过——审批复核读到的就是它', () => {
    const first = validateConvertToRegularPayload(fullPayload(), { allowLegacy: false }).data!;
    const again = validateConvertToRegularPayload({ ...first, schemaVersion: CONVERT_PAYLOAD_VERSION }, { allowLegacy: true });
    expect(again.legacy).toBe(false);
    expect(again.data).toEqual(first);
  });

  it.each<[string, (p: Payload) => unknown]>([
    ['企业类型', (p) => ({ ...p, enterpriseType: '' })],
    ['国别', (p) => ({ ...p, country: '  ' })],
    ['所属行政区域', (p) => ({ ...p, region: undefined })],
    ['详细地址', (p) => ({ ...p, detailedAddress: '' })],
    ['所属的国民经济行业', (p) => ({ ...p, industry: '' })],
    ['企业注册成立日期', (p) => ({ ...p, establishedDate: undefined })],
    ['注册资金', (p) => ({ ...p, registeredCapital: '' })],
    ['企业简介', (p) => ({ ...p, companyProfile: '   ' })],
  ])('主档缺%s → INCOMPLETE_DATA 且文案点名', async (_label, mutate) => {
    const payload = mutate(fullPayload());
    expect(await codeOf(payload, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
    expect(messageOf(payload)).toContain(_label);
  });

  it.each([
    ['0', 0], ['-1', -1], ['小数', 1.5], ['字符串', '36'], ['缺失', undefined],
  ])('社保参保人数%s → 拒', async (_label, value) => {
    expect(await codeOf({ ...fullPayload(), socialInsuranceHeadcount: value }, { allowLegacy: false })).toBe('INCOMPLETE_HEADCOUNT');
  });

  it.each([
    ['注册资金为 0', { registeredCapital: '0' }],
    ['注册资金三位小数', { registeredCapital: '1.234' }],
    ['成立日期不是日期', { establishedDate: '2001年' }],
    ['信用代码小写', { creditCode: '91510100cnvert0001' }],
    ['法人身份证号 17 位', { legalPersonIdCard: '51010419900101123' }],
    ['企业简介超 1000 字', { companyProfile: '简'.repeat(1001) }],
  ])('%s → 拒', async (_label, patch) => {
    expect(await codeOf({ ...fullPayload(), ...patch }, { allowLegacy: false })).toBeTruthy();
  });

  describe('联系人（六项全必填、须且只能 1 名主要联系人）', () => {
    it('无联系人 → 拒', async () => {
      expect(await codeOf({ ...fullPayload(), contacts: [] }, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
    });
    it.each([['性别', 'gender'], ['邮箱', 'email'], ['部门职务', 'position'], ['身份证号', 'idCard']] as const)('缺%s → 拒且点名', async (label, key) => {
      const payload = fullPayload();
      (payload.contacts[0] as any)[key] = '';
      expect(await codeOf(payload, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
      expect(messageOf(payload)).toContain(label);
    });
    it('没有主要联系人 → 拒', async () => {
      const payload = fullPayload();
      payload.contacts[0].isPrimary = false;
      expect(await codeOf(payload, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
    });
    it('两名主要联系人 → 拒', async () => {
      const payload = fullPayload();
      payload.contacts.push({ ...payload.contacts[0], phone: '13800000002', idCard: '510104199001012345', isPrimary: true });
      expect(await codeOf(payload, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
    });
    it.each([
      ['手机号', 'phone', '1380000'],
      ['身份证号', 'idCard', '5101041990010112'],
      ['邮箱', 'email', 'not-an-email'],
    ] as const)('%s格式不对 → 拒且点名', async (label, key, value) => {
      const payload = fullPayload();
      (payload.contacts[0] as any)[key] = value;
      expect(messageOf(payload)).toContain(label);
    });
  });

  describe('资质与信用材料', () => {
    it('没有营业执照行 → 拒', async () => {
      const payload = fullPayload();
      payload.qualifications = payload.qualifications.filter((q) => q.type !== '营业执照');
      expect(await codeOf(payload, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
    });
    it('营业执照行没有文件 → 拒', async () => {
      const payload = fullPayload();
      payload.qualifications[0].fileUrl = '';
      expect(await codeOf(payload, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
    });
    it('法定代表人身份证缺反面 → 拒', async () => {
      const payload = fullPayload();
      payload.qualifications[1].attachments = [];
      expect(await codeOf(payload, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
    });
    it.each([...CONVERT_REQUIRED_CREDIT_QUAL_TYPES])('缺必传信用材料%s → 拒且点名', async (t) => {
      const payload = fullPayload();
      payload.qualifications = payload.qualifications.filter((q) => q.type !== t);
      expect(await codeOf(payload, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
      expect(messageOf(payload)).toContain(t);
    });
    it('其他资质行没有文件 → 拒', async () => {
      const payload = fullPayload();
      payload.qualifications[payload.qualifications.length - 1].fileUrl = '';
      expect(await codeOf(payload, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
    });
  });

  describe('主体业绩（至少 2 项、全字段必填、三张必传页 + 汇款/发票）', () => {
    it('只有 1 项 → 拒', async () => {
      const payload = fullPayload();
      payload.performances = payload.performances.slice(0, 1);
      expect(await codeOf(payload, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
    });
    it.each([['业主/客户', 'clientName'], ['合同金额', 'contractAmount'], ['签订日期', 'signDate'], ['业绩描述', 'description']] as const)('缺%s → 拒且点名', async (label, key) => {
      const payload = fullPayload();
      (payload.performances[0] as any)[key] = '';
      expect(messageOf(payload)).toContain(label);
    });
    it.each(['contract_first', 'contract_toc', 'contract_sign', 'payment'])('证明材料缺 %s → 拒', async (kind) => {
      const payload = fullPayload();
      payload.performances[1].proofFiles = payload.performances[1].proofFiles.filter((f) => f.kind !== kind);
      expect(await codeOf(payload, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
    });
  });

  it('银行账户整块选填；填了则户名/开户银行/账号必填', async () => {
    expect(await codeOf({ ...fullPayload(), bankAccounts: [] }, { allowLegacy: false })).toBeNull();
    const payload = fullPayload();
    payload.bankAccounts[0].accountNo = '';
    expect(await codeOf(payload, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
  });

  it('业务标签 2～8 个', async () => {
    expect(await codeOf({ ...fullPayload(), tags: ['只有一个'] }, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
    expect(await codeOf({ ...fullPayload(), tags: Array.from({ length: 9 }, (_, i) => `标签${i}`) }, { allowLegacy: false })).toBe('INCOMPLETE_DATA');
  });
});

describe('validateConvertToRegularPayload — 旧形状记录（无 schemaVersion）', () => {
  const legacyPayload = () => ({
    enterpriseType: '有限责任公司', legalPerson: '张三', registeredAddress: '成都市', businessScope: '水利工程',
    creditCode: '91510100CNVERT0001', legalPersonIdCard: '510104199001011234', legalIdFileUrl: 'https://files/legal-id.pdf',
    contacts: [{ name: '李四', phone: '13800000001', isPrimary: true }], qualifications: [], tags: [],
  });

  it('审批时（allowLegacy）：旧形状齐备 → 按旧口径放行，legacy=true、data 为空', () => {
    const out = validateConvertToRegularPayload(legacyPayload(), { allowLegacy: true });
    expect(out.legacy).toBe(true);
    expect(out.data).toBeNull();
  });

  it('审批时旧形状本身残缺（缺扫描件）→ 仍按原有闸拒', async () => {
    expect(await codeOf({ ...legacyPayload(), legalIdFileUrl: '' }, { allowLegacy: true })).toBe('MISSING_LEGAL_ID_SCAN');
  });

  it('提交时（allowLegacy=false）：旧形状一律拒——新提交必须是完整数据', async () => {
    expect(await codeOf(legacyPayload(), { allowLegacy: false })).toBe('INCOMPLETE_DATA');
    expect(messageOf(legacyPayload())).toContain('完整资料');
  });
});
