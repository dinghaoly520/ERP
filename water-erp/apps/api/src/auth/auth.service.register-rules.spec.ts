import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { decryptPasswordVault } from './password-vault.util';

/**
 * 管理端注册账号/口令规则（2026-11-09 注册页口径统一；口令 2026-12-04 升级）：
 * - 用户名：仅字母与数字、且须同时包含两者（USERNAME_PATTERN）
 * - 口令：≥8 位，且包含大写字母、小写字母、数字、特殊字符中的至少 3 种
 *   （PASSWORD_PATTERN，@water-erp/shared 单一实现；推翻旧「字母+数字」两类口径）
 * - 口令不得与用户名相同（service 层跨字段闸）
 */
const dtoPayload = {
  username: 'cgzx01a',
  password: 'Passw0rd123',
  displayName: '张三',
  company: '四川水发勘测设计研究有限公司',
  department: '计划部',
  phone: '13800138000',
  verificationCode: '123456',
  requestedRole: 'management' as const,
};

describe('RegisterDto 用户名规则（字母+数字组合）', () => {
  it.each([
    ['cgzx01a', true], // 字母+数字 → 过
    ['cgzx', false], // 纯字母 → 拒
    ['123456', false], // 纯数字 → 拒
    ['cgzx-01', false], // 连字符（存量 Swhi-CGZX-* 风格）→ 拒：仅限新注册
    ['cgzx_01', false], // 下划线 → 拒
    ['cgzx 01', false], // 空格 → 拒
  ])('username %p → %p', async (username, shouldPass) => {
    const dto = plainToInstance(RegisterDto, { ...dtoPayload, username });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'username')).toBe(!shouldPass);
  });
});

describe('RegisterDto 口令规则（2026-12-04：≥8 位且大写/小写/数字/特殊字符 ≥3 类）', () => {
  it.each([
    ['Passw0rd123', true], // 大写+小写+数字 3 类（中）→ 过
    ['Test1234!', true], // 4 类（强）→ 过
    ['passw0rd123', false], // 旧「字母+数字」口径可过、新策略 2 类 → 拒
    ['passw0r', false], // 7 位（长度不足）→ 拒
    ['Ab1!', false], // 种类够 4 类但长度不足 → 拒
    [' password1', false], // 空格不计特殊字符，仅小写+数字 2 类 → 拒
    ['password', false], // 纯字母 → 拒
    ['12345678', false], // 纯数字 → 拒
  ])('password %p → %p', async (password, shouldPass) => {
    const dto = plainToInstance(RegisterDto, { ...dtoPayload, password });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'password')).toBe(!shouldPass);
  });
});

describe('AuthService.register 口令与用户名相同 → 拦截', () => {
  it('password === username → 400 PASSWORD_EQUALS_USERNAME（先于查重/验证码消费）', async () => {
    const svc = new AuthService({} as any, {} as any, {} as any);
    await expect(
      svc.register({ ...dtoPayload, username: 'abc12345', password: 'abc12345' } as RegisterDto),
    ).rejects.toMatchObject({
      constructor: BadRequestException,
      response: { code: 'PASSWORD_EQUALS_USERNAME' },
    });
  });
});

/**
 * 管理端注册存口令副本，审核通过时不动（2026-12-21 用户裁定恢复：口令副本归供应商与内部账号）。
 * 12-15 审计整改（报告 P5-1）曾改成不存、转正时清空。
 * 副本的密钥由这组用例自己给：不配时加密函数恒返回空，测不出「写了」。
 */
describe('管理端注册存口令副本；审核通过不动副本', () => {
  const ORIGINAL_SECRET = process.env.PASSWORD_VIEW_SECRET;
  beforeAll(() => { process.env.PASSWORD_VIEW_SECRET = 'unit-test-view-secret'; });
  afterAll(() => {
    if (ORIGINAL_SECRET === undefined) delete process.env.PASSWORD_VIEW_SECRET;
    else process.env.PASSWORD_VIEW_SECRET = ORIGINAL_SECRET;
  });

  const mkService = () => {
    const prisma = {
      user: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'u1', username: 'cgzx01a' }),
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({ id: 'u1', username: 'cgzx01a', role: 'staff', company: '某公司' }),
      },
      notification: { create: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      registrationReview: { create: jest.fn().mockResolvedValue({}) },
    };
    const verification = { verifyRegistrationCode: jest.fn().mockResolvedValue({ ok: true }) };
    const companyScope = { resolveCompanyRecord: jest.fn().mockResolvedValue({ id: 'co-1', name: '四川水发勘测设计研究有限公司' }) };
    const service = new AuthService(prisma as any, {} as any, verification as any, undefined, undefined, undefined, companyScope as any);
    return { prisma, service };
  };

  it('register：账号落库带口令副本', async () => {
    const { prisma, service } = mkService();

    await service.register({ ...dtoPayload } as RegisterDto);

    const data = prisma.user.create.mock.calls[0][0].data;
    expect(data.role).toBe('internal_user');
    expect(decryptPasswordVault(data.passwordVault)).toBe('Passw0rd123');
    expect(data.passwordHash).toEqual(expect.any(String));
  });

  it('approveUser：激活时不动口令副本', async () => {
    const { prisma, service } = mkService();
    prisma.user.findUnique.mockResolvedValue({
      id: 'u1', username: 'cgzx01a', displayName: '张三', company: '某公司', departmentName: '计划部',
      phone: null, email: null, officeLocation: null, requestedRole: 'office', isActive: false,
    });

    await service.approveUser('u1', { id: 'adm-1' });

    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ isActive: true, role: 'staff' });
    expect(prisma.user.update.mock.calls[0][0].data).not.toHaveProperty('passwordVault');
  });
});
