import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RegisterSupplierDto } from './dto/register-supplier.dto';
import { CorrectionSubmitDto } from './dto/correction-request.dto';
import {
  CONVERT_PAYLOAD_VERSION,
  CONVERT_REQUIRED_CREDIT_QUAL_TYPES,
  validateConvertToRegularPayload,
} from './convert-to-regular.util';
import { assertCompanyProfileAcceptable } from './company-profile-rule.util';
import { stripComments } from '../../test/helpers/strip-comments';

/** 企业简介 ≥50 字（2026-12-14 全链同尺）：注册/补正/转正三处尺 + 资料变更咽喉。
 *  计长一律 trim 后；DTO 用 plainToInstance 走真转换管道——@Transform 的 trim 才会执行
 *  （register-supplier-required-fields.spec 的 Object.assign 直构不吃 Transform，那是既有口径）。 */
const LONG = '主营水利工程施工，持有水利水电工程施工总承包资质，业务覆盖河道整治、灌区配套与市政供排水工程，具备大型项目施工管理经验。';

describe('企业简介 ≥50 字（全链同尺，2026-12-14）', () => {
  describe('注册 RegisterSupplierDto', () => {
    const base: Record<string, unknown> = {
      name: '测试公司', creditCode: '91510000MA62K5XX0X', username: '91510000MA62K5XX0X',
      displayName: '张三', password: 'Test1234',
      registrationPhone: '13800138000', registrationCode: '123456',
      enterpriseType: '有限责任公司', legalPerson: '张三', legalPersonIdCard: '510104199001011234',
      registeredAddress: '成都市', businessScope: '水利工程',
      establishedDate: '2016-05-01', companyProfile: LONG,
      socialInsuranceHeadcount: 25,
      contacts: [], qualifications: [], tags: ['物资供应', '水利工程'],
    };
    const errorsOf = (body: Record<string, unknown>) => validateSync(plainToInstance(RegisterSupplierDto, body));

    it('trim 后 50 字 → 通过', () => {
      expect(errorsOf({ ...base, companyProfile: `  ${'简'.repeat(50)}  ` })).toHaveLength(0);
    });
    it('49 字 → 拒绝且文案为「企业简介不能少于 50 字」', () => {
      const errs = errorsOf({ ...base, companyProfile: '简'.repeat(49) });
      expect(errs.some((e) => JSON.stringify(e.constraints).includes('企业简介不能少于 50 字'))).toBe(true);
    });
    it('空白凑数（49 字 + 首尾空格）→ trim 后不足 → 拒绝', () => {
      expect(errorsOf({ ...base, companyProfile: `   ${'简'.repeat(49)}   ` }).length).toBeGreaterThan(0);
    });
  });

  describe('补正 CorrectionSubmitDto', () => {
    const base: Record<string, unknown> = {
      token: 'corr-token', name: '测试供应商有限公司', creditCode: '91510100MA6C8XY37A',
      enterpriseType: '有限责任公司', legalPerson: '张三', legalPersonIdCard: '510104199001011234',
      registeredAddress: '成都市高新区', businessScope: '水利工程施工',
      contacts: [], qualifications: [], tags: ['物资供应', '水利工程'],
    };
    const errorsOf = (body: Record<string, unknown>) => validateSync(plainToInstance(CorrectionSubmitDto, body));

    it('不带企业简介 → 通过（可选口径不变）', () => {
      expect(errorsOf(base)).toHaveLength(0);
    });
    it('提供了 49 字 → 拒绝；50 字 → 通过', () => {
      expect(errorsOf({ ...base, companyProfile: '简'.repeat(49) }).length).toBeGreaterThan(0);
      expect(errorsOf({ ...base, companyProfile: '简'.repeat(50) })).toHaveLength(0);
    });
  });

  describe('转正 validateConvertToRegularPayload', () => {
    /** 从 convert-to-regular.util.spec.ts 的 fullPayload() 原样拷贝全部字段（schemaVersion/
     *  企业与业务/联系人/资质/业绩/银行账户……）成独立的 Record<string, unknown>，
     *  仅 companyProfile 用 LONG；拷贝时逐字段核对，不 import 对方 spec */
    const fullPayload = (): Record<string, unknown> => ({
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
      companyProfile: LONG,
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
          { name: '签字盖章页·c.pdf', url: '/api/upload/files/c', kind: 'contract_sign' },
          { name: '发票.pdf', url: '/api/upload/files/d', kind: 'payment' },
        ],
      })),
    });

    /** 错误说明（Nest BadRequestException 的 message 恒为 "Bad Request Exception"，业务文案在 response.error） */
    const errorOf = (payload: unknown, opts: { allowLegacy: boolean; submittedAt?: Date | null }): string => {
      try {
        validateConvertToRegularPayload(payload, opts);
        return '';
      } catch (e: any) {
        return String(e?.response?.error ?? '');
      }
    };
    /** 豁免口径（2026-12-16 用户裁定「照旧可批」）：审批以记录的提交时点为准——裁定生效（北京时间
     *  2026-12-14 零点）前提交的在审记录不卡 ≥50，裁定日起的新记录提交与审批同尺；提交路径不传
     *  submittedAt（新记录一律卡）。时刻一律带 +08:00 字面量，与运行时区无关（CI 跑在 UTC 下）。 */
    const BEFORE = new Date('2026-12-13T23:59:59+08:00');
    const FROM = new Date('2026-12-14T00:00:00+08:00');
    const AFTER = new Date('2026-12-14T09:00:00+08:00');

    it('49 字、不传 submittedAt（提交路径）→ 抛「企业简介不能少于 50 字」', () => {
      expect(errorOf({ ...fullPayload(), companyProfile: '简'.repeat(49) }, { allowLegacy: false })).toContain('企业简介不能少于 50 字');
    });
    it('49 字、submittedAt 早于裁定生效点（裁定前提交的在审记录审批）→ 不抛（照旧可批）', () => {
      expect(errorOf({ ...fullPayload(), companyProfile: '简'.repeat(49) }, { allowLegacy: true, submittedAt: BEFORE })).toBe('');
    });
    it('49 字、submittedAt 不早于裁定生效点 → 抛；恰在生效点零点亦不豁免（严格早于才免）', () => {
      expect(errorOf({ ...fullPayload(), companyProfile: '简'.repeat(49) }, { allowLegacy: true, submittedAt: AFTER })).toContain('企业简介不能少于 50 字');
      expect(errorOf({ ...fullPayload(), companyProfile: '简'.repeat(49) }, { allowLegacy: true, submittedAt: FROM })).toContain('企业简介不能少于 50 字');
    });
    it('豁免只免下限：裁定前提交的 1001 字 → 仍抛「企业简介不能超过 1000 字」（上限恒在）', () => {
      expect(errorOf({ ...fullPayload(), companyProfile: '简'.repeat(1001) }, { allowLegacy: true, submittedAt: BEFORE })).toContain('企业简介不能超过 1000 字');
    });
    it('50 字 → 通过（企业简介不再抛 incomplete）', () => {
      expect(() => validateConvertToRegularPayload({ ...fullPayload(), companyProfile: '简'.repeat(50) } as any, { allowLegacy: false })).not.toThrow();
    });
    it('审批路径把记录提交时点传给校验（读源码）——不传则裁定前提交的在审记录会被新尺卡住', () => {
      const src = stripComments(readFileSync(join(__dirname, './supplier.service.ts'), 'utf8')).replace(/\s+/g, ' ');
      expect(src).toContain('validateConvertToRegularPayload(payload, { allowLegacy: true, submittedAt: change.createdAt })');
    });
  });

  describe('资料变更尺 assertCompanyProfileAcceptable', () => {
    const codeOf = (fn: () => void): string | undefined => {
      try { fn(); return undefined; } catch (e: any) { return e?.response?.code; }
    };
    it('49 字 → TOO_SHORT；50 字 → 通过；1001 字 → TOO_LONG；空白凑数 → TOO_SHORT', () => {
      expect(codeOf(() => assertCompanyProfileAcceptable('简'.repeat(49)))).toBe('COMPANY_PROFILE_TOO_SHORT');
      expect(codeOf(() => assertCompanyProfileAcceptable('简'.repeat(50)))).toBeUndefined();
      expect(codeOf(() => assertCompanyProfileAcceptable('简'.repeat(1001)))).toBe('COMPANY_PROFILE_TOO_LONG');
      expect(codeOf(() => assertCompanyProfileAcceptable(`   ${'简'.repeat(49)}   `))).toBe('COMPANY_PROFILE_TOO_SHORT');
    });
  });

  describe('变更咽喉接线（读源码）', () => {
    const GATE = "if (dto.fieldName === 'companyProfile') assertCompanyProfileAcceptable(dto.newValue);";
    const sourceOf = (rel: string) => stripComments(readFileSync(join(__dirname, rel), 'utf8')).replace(/\s+/g, ' ');
    it('直连路由：SupplierService.createChangeRequest 对 companyProfile 字段调用尺函数', () => {
      expect(sourceOf('./supplier.service.ts')).toContain(GATE);
    });
    it('门户路由：SupplierPortalService.createChangeRequest 对 companyProfile 字段调用尺函数（独立实现，须各自接闸）', () => {
      expect(sourceOf('../supplier-portal/supplier-portal.service.ts')).toContain(GATE);
    });
  });
});
