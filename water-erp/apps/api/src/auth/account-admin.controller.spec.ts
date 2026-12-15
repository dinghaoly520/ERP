import { Test, TestingModule } from '@nestjs/testing';
import { compareSync } from 'bcryptjs';
import { AccountAdminController } from './account-admin.controller';
import { PrismaService } from '../prisma/prisma.service';
import { CompanyScopeService } from '../company/company-scope';
import { openPii, isSealedFieldSm, blindIndexPii } from '../common/crypto/sm-field-crypto';
import { decryptPasswordVault, encryptPasswordVault } from './password-vault.util';

/**
 * 掩码回声防御（2026-10-15）：
 * 账号管理列表/详情出口是掩码（maskPhone/maskEmail），编辑表单回填掩码值；
 * 管理员原样保存 → sealPii('173****0762') 把掩码串当明文密封入库 →
 * 本人 /auth/me 拆封回显掩码串 → 个人中心资料修改校验拒绝 → 无法提交任何变更。
 * 修复口径（与 supervision authToken '******'=保持现有 同惯例）：
 * 含 * 的 phone/email 一律视为「未修改」剔除；空串=清空语义不变；正常值密封写入。
 */
describe('AccountAdminController — 掩码回声防御（2026-10-15）', () => {
  let controller: AccountAdminController;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      user: { update: jest.fn(), findFirst: jest.fn() },
      company: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AccountAdminController],
      providers: [CompanyScopeService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    controller = module.get(AccountAdminController);
  });

  const callUpdate = (dto: any) =>
    controller.update('u1', dto, { sub: 'admin1', username: 'admin', role: 'admin' } as any);

  it('提交掩码手机号（173****0762）→ 不写 phone/phoneIdx（视为未修改）', async () => {
    prisma.user.update.mockResolvedValue({ id: 'u1', username: 'zr', displayName: '曾蕊' });

    await callUpdate({ phone: '173****0762' });

    const data = prisma.user.update.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('phone');
    expect(data).not.toHaveProperty('phoneIdx');
  });

  it('提交掩码邮箱（a***@x.com）→ 不写 email', async () => {
    prisma.user.update.mockResolvedValue({ id: 'u1', username: 'zr', displayName: '曾蕊' });

    await callUpdate({ email: 'a***@x.com' });

    const data = prisma.user.update.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('email');
  });

  it('正常手机号 → 密封落库 + 盲索引同步', async () => {
    prisma.user.update.mockResolvedValue({ id: 'u1', username: 'zr', displayName: '曾蕊' });

    await callUpdate({ phone: '13812345678' });

    const data = prisma.user.update.mock.calls[0][0].data;
    expect(isSealedFieldSm(data.phone)).toBe(true);
    expect(openPii(data.phone)).toBe('13812345678');
    expect(data.phoneIdx).toBe(blindIndexPii('13812345678'));
  });

  it('空串手机号 → 清空（phone null + phoneIdx null），语义不变', async () => {
    prisma.user.update.mockResolvedValue({ id: 'u1', username: 'zr', displayName: '曾蕊' });

    await callUpdate({ phone: '' });

    const data = prisma.user.update.mock.calls[0][0].data;
    expect(data.phone).toBeNull();
    expect(data.phoneIdx).toBeNull();
  });

  it('正常邮箱 → 密封落库（掩码防御不影响正常写入）', async () => {
    prisma.user.update.mockResolvedValue({ id: 'u1', username: 'zr', displayName: '曾蕊' });

    await callUpdate({ email: 'zr@example.com' });

    const data = prisma.user.update.mock.calls[0][0].data;
    expect(isSealedFieldSm(data.email)).toBe(true);
    expect(openPii(data.email)).toBe('zr@example.com');
  });
});

/**
 * 供应商账号列表契约（2026-11-23「停用后误显待审核」修复）：
 * 停用/黑名单联动 User.isActive=false，与注册待审同值——账号列表若不下发 supplier.status，
 * 前端状态列无法分辨「待审核」与「已停用/黑名单/审核不通过/退回补正」。
 */
describe('AccountAdminController — listSuppliers 下发 supplier.status', () => {
  let controller: AccountAdminController;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      user: { findMany: jest.fn(), update: jest.fn(), findFirst: jest.fn() },
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      company: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AccountAdminController],
      providers: [CompanyScopeService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    controller = module.get(AccountAdminController);
  });

  it('supplier select 含 status，且响应行透传该字段（停用供应商可分辨）', async () => {
    prisma.user.findMany.mockResolvedValue([
      {
        id: 'u1', username: '91510100MA6XXXXXX0X', displayName: '联系人', phone: null, email: null,
        isActive: false, isFrozen: false, createdAt: new Date(), passwordVault: null,
        supplier: {
          name: '某建设工程有限公司', creditCode: '91510100MA6XXXXXX0X', isTemporary: false,
          companyId: null, companyName: null, status: 'DISABLED',
          companyLinks: [{ status: 'APPROVED', company: { id: 'c1', name: '四川水发建设有限公司' } }],
        },
      },
    ]);

    const rows = await controller.listSuppliers();

    // 契约 1：查询 select 声明了 supplier.status（防后人精简字段时静默丢失）
    const select = prisma.user.findMany.mock.calls[0][0].select;
    expect(select.supplier.select.status).toBe(true);
    // 契约 2：响应行透传（停用供应商在账号列表可分辨，不再落「待审核」兜底）
    expect(rows[0].supplier?.status).toBe('DISABLED');
    expect(rows[0].isActive).toBe(false);
  });
});

/**
 * 口令副本只给供应商账号（审计第 6 处 P5-2）：passwordVault 的注释一直写「仅供应商」，实际
 * 建号、管理员重置、注册、改密与重置的审批对内部账号也写——admin 能原样查看工作人员的口令。
 * 现在非供应商账号一律不写、查看口 403。副本的密钥由这组用例自己给：不配时加密函数恒返回空，测不出「写了」。
 */
describe('AccountAdminController — 口令副本仅限供应商账号', () => {
  const ADMIN = { sub: 'admin1', username: 'admin', role: 'admin' } as any;
  const ORIGINAL_SECRET = process.env.PASSWORD_VIEW_SECRET;
  beforeAll(() => { process.env.PASSWORD_VIEW_SECRET = 'unit-test-view-secret'; });
  afterAll(() => {
    if (ORIGINAL_SECRET === undefined) delete process.env.PASSWORD_VIEW_SECRET;
    else process.env.PASSWORD_VIEW_SECRET = ORIGINAL_SECRET;
  });

  let controller: AccountAdminController;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      user: { create: jest.fn(), update: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
      company: { findMany: jest.fn().mockResolvedValue([]) },
      notification: { updateMany: jest.fn().mockResolvedValue({}) },
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AccountAdminController],
      providers: [CompanyScopeService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    controller = module.get(AccountAdminController);
  });

  const row = (over: Record<string, unknown>) => ({ id: 'u1', username: 'cgzx09', displayName: '张三', role: 'staff', ...over });

  it('建号（只有采购中心角色）不存口令副本', async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    prisma.user.create.mockResolvedValue(row({}));

    await controller.create({ username: 'cgzx09', displayName: '张三', password: 'Passw0rd123', role: 'staff' });

    expect(prisma.user.create.mock.calls[0][0].data.passwordVault ?? null).toBeNull();
  });

  it.each(['admin', 'leader', 'staff', 'bid_host'])('管理员重置 %s 账号的密码 → 口令副本置空', async (role) => {
    prisma.user.findUnique.mockResolvedValue({ role });
    prisma.user.update.mockResolvedValue(row({ role }));

    await controller.resetPassword('u1', { password: 'NewPassw0rd123' });

    const data = prisma.user.update.mock.calls[0][0].data;
    expect(data.passwordVault).toBeNull();
    expect(compareSync('NewPassw0rd123', data.passwordHash)).toBe(true); // 哈希照常写
  });

  it('管理员重置供应商账号的密码 → 存口令副本（供应商账号仍可查看）', async () => {
    prisma.user.findUnique.mockResolvedValue({ role: 'supplier' });
    prisma.user.update.mockResolvedValue(row({ role: 'supplier' }));

    await controller.resetPassword('sup1', { password: 'NewPassw0rd123' });

    expect(decryptPasswordVault(prisma.user.update.mock.calls[0][0].data.passwordVault)).toBe('NewPassw0rd123');
  });

  it('重置的账号不存在 → 账号不存在，不落库', async () => {
    prisma.user.findUnique.mockResolvedValue(null);

    await expect(controller.resetPassword('nope', { password: 'NewPassw0rd123' }))
      .rejects.toMatchObject({ response: { code: 'ACCOUNT_NOT_FOUND' } });
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it.each(['admin', 'leader', 'staff', 'bid_host', 'bid_expert', 'internal_user'])(
    '查看 %s 账号的密码 → 403 PASSWORD_VAULT_SUPPLIER_ONLY，不留「已查看」审计',
    async (role) => {
      // 库里哪怕还留着发版前的副本，也不给看
      prisma.user.findUnique.mockResolvedValue({ id: 'u1', username: 'cgzx01', role, passwordVault: encryptPasswordVault('Passw0rd123') });

      await expect(controller.revealPassword('u1', ADMIN))
        .rejects.toMatchObject({ response: { code: 'PASSWORD_VAULT_SUPPLIER_ONLY' } });
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    },
  );

  it('查看供应商账号的密码 → 解密返回并写审计', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'sup1', username: '某供应商', role: 'supplier', passwordVault: encryptPasswordVault('Supplier@2026') });

    await expect(controller.revealPassword('sup1', ADMIN)).resolves.toEqual({ password: 'Supplier@2026', hasVault: true });
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: 'admin1', action: '查看账号密码', resourceId: 'sup1', details: { target: '某供应商', role: 'supplier', hit: true } }),
    }));
  });

  it('供应商账号改成内部角色 → 口令副本一并清空', async () => {
    prisma.user.update.mockResolvedValue(row({ role: 'staff' }));

    await controller.update('sup1', { role: 'staff' }, ADMIN);

    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ role: 'staff', passwordVault: null });
  });

  it('不改角色的资料修改不带 passwordVault（不动副本）', async () => {
    prisma.user.update.mockResolvedValue(row({ displayName: '新名字' }));

    await controller.update('sup1', { displayName: '新名字' }, ADMIN);

    expect(prisma.user.update.mock.calls[0][0].data).not.toHaveProperty('passwordVault');
  });

  it('供应商账号列表只下发「有没有副本」，密文不出接口', async () => {
    const vault = encryptPasswordVault('Supplier@2026') ?? '';
    prisma.user.findMany.mockResolvedValue([{
      id: 'sup1', username: '某供应商', displayName: '联系人', phone: null, email: null,
      isActive: true, isFrozen: false, createdAt: new Date(), passwordVault: vault,
      supplier: {
        name: '某建设工程有限公司', creditCode: '91510100MA6XXXXXX0X', isTemporary: false,
        companyId: null, companyName: null, status: 'APPROVED',
        companyLinks: [{ status: 'APPROVED', company: { id: 'c1', name: '四川水发建设有限公司' } }],
      },
    }]);

    const rows = await controller.listSuppliers();

    expect(rows[0]).not.toHaveProperty('passwordVault');
    expect(rows[0].hasVault).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(vault.split('.')[2]); // 密文那一段不在响应里
  });
});
