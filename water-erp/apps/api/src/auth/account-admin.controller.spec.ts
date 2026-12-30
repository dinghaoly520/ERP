import { Test, TestingModule } from '@nestjs/testing';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareSync } from 'bcryptjs';
import { AccountAdminController } from './account-admin.controller';
import { PrismaService } from '../prisma/prisma.service';
import { CompanyScopeService } from '../company/company-scope';
import { openPii, isSealedFieldSm, blindIndexPii } from '../common/crypto/sm-field-crypto';
import { decryptPasswordVault, encryptPasswordVault } from './password-vault.util';
import { BUSINESS_DATA_REFS, DELETE_BEFORE_ACCOUNT_REFS, PERSONAL_CASCADE_REFS, UNLINK_BEFORE_DELETE_REFS, findUserBusinessDataHolders } from './account-delete-guard.util';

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
      // 改资料前先取一行现状（审计记改前改后）；账号在、什么都没填
      user: { update: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn().mockResolvedValue({ id: 'u1', username: 'zr', role: 'staff' }) },
      company: { findMany: jest.fn().mockResolvedValue([]) },
      auditLog: { create: jest.fn().mockRejectedValue(new Error('留痕失败也不该影响改资料')) },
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

    const res = await controller.listSuppliers();
    const rows = res.rows;

    // 契约 1：查询 select 声明了 supplier.status（防后人精简字段时静默丢失）
    const select = prisma.user.findMany.mock.calls[0][0].select;
    expect(select.supplier.select.status).toBe(true);
    // 契约 2：响应行透传（停用供应商在账号列表可分辨，不再落「待审核」兜底）
    expect(rows[0].supplier?.status).toBe('DISABLED');
    expect(rows[0].isActive).toBe(false);
  });
});

/**
 * 口令副本归供应商与内部账号，专家账号不存（2026-12-21 用户裁定恢复）：建号、管理员重置都存，
 * 查看口放行并写审计；改角色不动副本。12-15 审计整改（报告 P5-1）曾收窄成只给供应商——「改密」按钮
 * 只在工作人员列表里有，窗口里的「原密码」从此对任何账号都到不了。副本的密钥由这组用例自己给：
 * 不配时加密函数恒返回空，测不出「写了」。
 */
describe('AccountAdminController — 口令副本：供应商与内部账号存、专家不存', () => {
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
      // findUnique 缺省：账号在（改资料前先取现状）；重置、查看口按用例各自覆盖角色
      user: { create: jest.fn(), update: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn().mockResolvedValue({ id: 'u1', role: 'staff' }), findMany: jest.fn() },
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

  it('建号（采购中心角色）存口令副本', async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    prisma.user.create.mockResolvedValue(row({}));

    await controller.create({ username: 'cgzx09', displayName: '张三', password: 'Passw0rd123', role: 'staff' }, ADMIN);

    expect(decryptPasswordVault(prisma.user.create.mock.calls[0][0].data.passwordVault)).toBe('Passw0rd123');
  });

  it.each(['admin', 'leader', 'staff', 'bid_host'])('管理员重置 %s 账号的密码 → 口令副本随新密码更新', async (role) => {
    prisma.user.findUnique.mockResolvedValue({ role });
    prisma.user.update.mockResolvedValue(row({ role }));

    await controller.resetPassword('u1', { password: 'NewPassw0rd123' }, ADMIN);

    const data = prisma.user.update.mock.calls[0][0].data;
    expect(decryptPasswordVault(data.passwordVault)).toBe('NewPassw0rd123');
    expect(compareSync('NewPassw0rd123', data.passwordHash)).toBe(true); // 哈希照常写
  });

  it('管理员重置专家账号的密码 → 不存口令副本', async () => {
    prisma.user.findUnique.mockResolvedValue({ role: 'bid_expert' });
    prisma.user.update.mockResolvedValue(row({ role: 'bid_expert' }));

    await controller.resetPassword('e1', { password: 'NewPassw0rd123' }, ADMIN);

    expect(prisma.user.update.mock.calls[0][0].data.passwordVault).toBeNull();
  });

  it('管理员重置供应商账号的密码 → 存口令副本（供应商账号仍可查看）', async () => {
    prisma.user.findUnique.mockResolvedValue({ role: 'supplier' });
    prisma.user.update.mockResolvedValue(row({ role: 'supplier' }));

    await controller.resetPassword('sup1', { password: 'NewPassw0rd123' }, ADMIN);

    expect(decryptPasswordVault(prisma.user.update.mock.calls[0][0].data.passwordVault)).toBe('NewPassw0rd123');
  });

  it('重置的账号不存在 → 账号不存在，不落库', async () => {
    prisma.user.findUnique.mockResolvedValue(null);

    await expect(controller.resetPassword('nope', { password: 'NewPassw0rd123' }, ADMIN))
      .rejects.toMatchObject({ response: { code: 'ACCOUNT_NOT_FOUND' } });
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it.each(['admin', 'leader', 'staff', 'bid_host', 'internal_user'])(
    '查看 %s 账号的密码 → 解密返回并写审计',
    async (role) => {
      prisma.user.findUnique.mockResolvedValue({ id: 'u1', username: 'cgzx01', role, passwordVault: encryptPasswordVault('Passw0rd123') });

      await expect(controller.revealPassword('u1', ADMIN)).resolves.toEqual({ password: 'Passw0rd123', hasVault: true });
      expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ action: '查看账号密码', resourceId: 'u1', details: { target: 'cgzx01', role, hit: true } }),
      }));
    },
  );

  it('查看没有副本的内部账号 → password 为空、hasVault 为 false，审计记没查到', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', username: 'cgzx01', role: 'staff', passwordVault: null });

    await expect(controller.revealPassword('u1', ADMIN)).resolves.toEqual({ password: null, hasVault: false });
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ details: { target: 'cgzx01', role: 'staff', hit: false } }),
    }));
  });

  it('查看专家账号的密码 → 403 PASSWORD_VAULT_NOT_STORED，不留「已查看」审计', async () => {
    // 库里哪怕还留着副本，也不给看——专家账号不存副本，也没有查看入口
    prisma.user.findUnique.mockResolvedValue({ id: 'e1', username: '某专家', role: 'bid_expert', passwordVault: encryptPasswordVault('Passw0rd123') });

    await expect(controller.revealPassword('e1', ADMIN))
      .rejects.toMatchObject({ response: { code: 'PASSWORD_VAULT_NOT_STORED' } });
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('查看供应商账号的密码 → 解密返回并写审计', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'sup1', username: '某供应商', role: 'supplier', passwordVault: encryptPasswordVault('Supplier@2026') });

    await expect(controller.revealPassword('sup1', ADMIN)).resolves.toEqual({ password: 'Supplier@2026', hasVault: true });
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: 'admin1', action: '查看账号密码', resourceId: 'sup1', details: { target: '某供应商', role: 'supplier', hit: true } }),
    }));
  });

  it('改角色不动口令副本——口令没变，旧副本仍是当前密码', async () => {
    prisma.user.update.mockResolvedValue(row({ role: 'leader' }));

    await controller.update('u1', { role: 'leader' }, ADMIN);

    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ role: 'leader' });
    expect(prisma.user.update.mock.calls[0][0].data).not.toHaveProperty('passwordVault');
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

    const res = await controller.listSuppliers();
    const rows = res.rows;

    expect(rows[0]).not.toHaveProperty('passwordVault');
    expect(rows[0].hasVault).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(vault.split('.')[2]); // 密文那一段不在响应里
  });
});

/** 登记在册的每一列一个 count 桩：按 where 里那一列回 hits 里的数 */
const mkGuardTx = (hits: Record<string, number> = {}) => {
  const tx: Record<string, any> = {};
  for (const ref of [...BUSINESS_DATA_REFS, ...PERSONAL_CASCADE_REFS]) {
    tx[ref.model] ??= {};
    tx[ref.model].count = jest.fn(({ where }: { where: Record<string, unknown> }) =>
      Promise.resolve(hits[`${ref.model}.${Object.keys(where)[0]}`] ?? 0));
  }
  return tx;
};
const businessRef = (model: string, field: string) => {
  const hit = BUSINESS_DATA_REFS.find(r => r.model === model && r.field === field);
  expect([model, field, hit !== undefined]).toEqual([model, field, true]);
  return hit!;
};

describe('findUserBusinessDataHolders（删号前查业务数据）', () => {
  it('业务数据每一列各查一次 count，条件就是「这一列 = 账号 id」；都没有 → 空', async () => {
    const tx = mkGuardTx();

    expect(await findUserBusinessDataHolders(tx as any, 'u1')).toEqual([]);

    // 对照：登记的列足够多（schema 里指向账号的关系有四十来条，扣掉个人数据）
    expect(BUSINESS_DATA_REFS.length).toBeGreaterThan(25);
    for (const r of BUSINESS_DATA_REFS) {
      expect(tx[r.model].count).toHaveBeenCalledWith({ where: { [r.field]: 'u1' } });
    }
    // 查的次数 = 登记的列数：一列一次，没有多的
    const calls = [...new Set(BUSINESS_DATA_REFS.map(r => r.model))]
      .map((m) => tx[m].count.mock.calls.length).reduce((a, b) => a + b, 0);
    expect(calls).toBe(BUSINESS_DATA_REFS.length);
  });

  it('个人辅助数据（随账号级联删除的）不查——不算业务数据', async () => {
    const tx = mkGuardTx();

    await findUserBusinessDataHolders(tx as any, 'u1');

    for (const r of PERSONAL_CASCADE_REFS) {
      expect(tx[r.model].count).not.toHaveBeenCalledWith({ where: { [r.field]: 'u1' } });
    }
    // 对照：纯个人数据的表一次都不查
    expect(tx.userDraft.count).not.toHaveBeenCalled();
    expect(tx.notification.count).not.toHaveBeenCalled();
  });

  it('哪一列有数据就报哪一项的中文说法，按登记顺序', async () => {
    const tx = mkGuardTx({ 'expertEvaluation.evaluatorId': 4, 'announcement.authorId': 2, 'supplier.userId': 1 });

    expect(await findUserBusinessDataHolders(tx as any, 'u1')).toEqual([
      businessRef('supplier', 'userId').label,
      businessRef('expertEvaluation', 'evaluatorId').label,
      businessRef('announcement', 'authorId').label,
    ]);
  });

  it('同一张表两列各算各的：忘记密码申请，本人是申请人的不算，本人是审批人的才拦', async () => {
    expect(await findUserBusinessDataHolders(mkGuardTx({ 'passwordResetRequest.matchedUserId': 1 }) as any, 'u1')).toEqual([]);
    expect(await findUserBusinessDataHolders(mkGuardTx({ 'passwordResetRequest.reviewedById': 1 }) as any, 'u1'))
      .toEqual([businessRef('passwordResetRequest', 'reviewedById').label]);
  });
});

describe('账号关系登记（读 schema.prisma）', () => {
  const schema = readFileSync(join(__dirname, '../../prisma/schema.prisma'), 'utf8');
  const camel = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);
  /** 每个模型块里指向 User 的列，记成 `${模型}.${列}`（模型名取 Prisma 客户端上的写法） */
  const relationsInSchema = () => {
    const found = new Set<string>();
    let model = '';
    for (const raw of schema.split('\n')) {
      const line = raw.replace(/\/\/.*$/, '').trim();
      const head = /^model (\w+) \{/.exec(line);
      if (head) { model = head[1]; continue; }
      if (line.startsWith('}')) { model = ''; continue; }
      if (model === 'User') continue; // User 指向别的表的关系（公司、部门）不算
      const rel = /^\w+\s+User\??\s+@relation\(.*fields:\s*\[(\w+)\],\s*references:\s*\[id\]/.exec(line);
      if (rel) found.add(`${camel(model)}.${rel[1]}`);
    }
    return found;
  };

  it('schema 里每一条指向账号的关系都登记在册：拦删号的、随账号级联的、删号前断链的，三张清单合起来不多不少', () => {
    const inSchema = relationsInSchema();
    const onFile = new Set([
      ...BUSINESS_DATA_REFS.filter(r => r.relation !== false),
      ...PERSONAL_CASCADE_REFS,
      ...UNLINK_BEFORE_DELETE_REFS,
    ].map(r => `${r.model}.${r.field}`));

    // 对照：解析器真的读到了关系（四十来条），不是两边都空
    expect(inSchema.size).toBeGreaterThan(30);
    expect(onFile.size).toBe(inSchema.size);

    // 新加的业务表没登记 → 这里红
    expect([...inSchema].filter(k => !onFile.has(k))).toEqual([]);
    // 登记了、schema 里却删了 → 也红（留着会让绊线对不上号）
    expect([...onFile].filter(k => !inSchema.has(k))).toEqual([]);
  });

  it('一列只登记一次：同一列既拦又放行等于没拦', () => {
    const keys = [...BUSINESS_DATA_REFS, ...PERSONAL_CASCADE_REFS, ...UNLINK_BEFORE_DELETE_REFS].map(r => `${r.model}.${r.field}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('审计记录、匹配到本人的忘记密码申请归「删号前断链」，不许归到随账号级联的那张表', () => {
    expect(UNLINK_BEFORE_DELETE_REFS).toEqual([
      { model: 'auditLog', field: 'userId' },
      { model: 'passwordResetRequest', field: 'matchedUserId' },
    ]);
    expect(PERSONAL_CASCADE_REFS.some(r => r.model === 'auditLog' || `${r.model}.${r.field}` === 'passwordResetRequest.matchedUserId')).toBe(false);
  });

  it('没建外键、只是一列账号 id 的（公告作者）：schema 里这一列还在', () => {
    const noRelation = BUSINESS_DATA_REFS.filter(r => r.relation === false);
    expect(noRelation.map(r => `${r.model}.${r.field}`)).toEqual(['announcement.authorId']);
    for (const r of noRelation) {
      const block = new RegExp(`^model ${r.model.charAt(0).toUpperCase() + r.model.slice(1)} \\{[\\s\\S]*?^\\}`, 'm').exec(schema)?.[0] ?? '';
      expect([`${r.model}.${r.field}`, new RegExp(`^\\s+${r.field}\\s+String\\??\\s`, 'm').test(block)]).toEqual([`${r.model}.${r.field}`, true]);
    }
  });

  // 2026-12-16 评审遗留小项：显式删与级联删等价——清单里的每一项都得是 schema 里随账号级联删除的关系
  it('删号时先显式删掉的申请行：每一项都是 schema 里随账号级联删除的关系（显式删与级联删等价），且登记在个人数据那张表里', () => {
    expect(DELETE_BEFORE_ACCOUNT_REFS).toEqual([
      { model: 'passwordChangeRequest', field: 'userId' },
      { model: 'profileChangeRequest', field: 'userId' },
    ]);
    for (const r of DELETE_BEFORE_ACCOUNT_REFS) {
      expect(PERSONAL_CASCADE_REFS).toContainEqual(r);
      const block = new RegExp(`^model ${r.model.charAt(0).toUpperCase() + r.model.slice(1)} \\{[\\s\\S]*?^\\}`, 'm').exec(schema)?.[0] ?? '';
      expect(new RegExp(`^\\s+\\w+\\s+User\\s+@relation\\([^\\n]*fields: \\[${r.field}\\], references: \\[id\\], onDelete: Cascade\\)`, 'm').test(block)).toBe(true);
    }
  });
});

/**
 * 删账号（审计第 6 处 P6-3）：此前只靠外键报错兜底——级联的表跟着账号一起没了（专家档案、评分、
 * 工作安排……），没有外键的表留下悬空引用，AuditLog.userId 还是级联删除、连审计留痕一起毁掉。
 * 现在事务内先查业务数据，有就 409；没有才断审计链、删号、写删号审计。
 */
describe('AccountAdminController — 删号：先查业务数据，再断审计链', () => {
  const ADMIN = { sub: 'admin1', username: 'admin', role: 'admin' } as any;
  const row = (over: Record<string, unknown> = {}) => ({ id: 'u1', username: 'cgzx05', displayName: '彭强', role: 'staff', company: '某公司', ...over });
  let controller: AccountAdminController;
  let prisma: any;
  let tx: any;
  let order: unknown[];

  beforeEach(async () => {
    order = [];
    tx = mkGuardTx();
    tx.user = {
      findUnique: jest.fn().mockResolvedValue(row()),
      delete: jest.fn().mockImplementation(async () => { order.push('user.delete'); return {}; }),
    };
    tx.auditLog = {
      updateMany: jest.fn().mockImplementation(async (args: unknown) => { order.push(['auditLog.updateMany', args]); return { count: 3 }; }),
      create: jest.fn().mockImplementation(async (args: unknown) => { order.push(['auditLog.create', args]); return {}; }),
    };
    tx.passwordResetRequest.updateMany = jest.fn().mockImplementation(async (args: unknown) => { order.push(['passwordResetRequest.updateMany', args]); return { count: 0 }; });
    tx.passwordChangeRequest.deleteMany = jest.fn().mockImplementation(async (args: unknown) => { order.push(['passwordChangeRequest.deleteMany', args]); return { count: 0 }; });
    tx.profileChangeRequest.deleteMany = jest.fn().mockImplementation(async (args: unknown) => { order.push(['profileChangeRequest.deleteMany', args]); return { count: 0 }; });
    prisma = {
      $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
      user: { create: jest.fn(), update: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
      auditLog: tx.auditLog,
      company: { findMany: jest.fn().mockResolvedValue([]) },
      notification: { updateMany: jest.fn().mockResolvedValue({}) },
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AccountAdminController],
      providers: [CompanyScopeService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    controller = module.get(AccountAdminController);
  });

  it.each([
    ['bidExpert', 'userId'], ['announcement', 'authorId'], ['workArrangement', 'userId'], ['supplier', 'userId'],
    ['expertProfile', 'userId'], ['expertCert', 'userId'], ['expertEvaluation', 'evaluatorId'], ['expertEvaluation', 'expertUserId'],
    ['chatMessage', 'senderId'], ['chatMessage', 'receiverId'], ['supplierEvaluation', 'evaluatorId'],
    ['bidProject', 'assignedHostUserId'], ['procurementRound', 'updatedById'], ['procurementProject', 'creatorId'],
    ['fileAsset', 'uploaderId'], ['attachment', 'uploadedById'], ['qualificationAlertAck', 'userId'],
    ['supplierInvitation', 'createdById'], ['supplierApprovalRecord', 'reviewerUserId'], ['reviewTask', 'userId'],
    ['passwordResetRequest', 'reviewedById'], ['passwordChangeRequest', 'approvedById'], ['profileChangeRequest', 'reviewedById'],
  ])('%s.%s 有记录（哪怕是级联表、没建外键的列）→ 409 ACCOUNT_HAS_DATA，不删号、不动审计链', async (model, field) => {
    tx[model].count.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => (field in where ? 2 : 0));

    await expect(controller.remove('u1', ADMIN)).rejects.toMatchObject({ status: 409, response: { code: 'ACCOUNT_HAS_DATA' } });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.user.delete).not.toHaveBeenCalled();
    expect(tx.auditLog.updateMany).not.toHaveBeenCalled();
    expect(tx.passwordResetRequest.updateMany).not.toHaveBeenCalled();
    expect(tx.passwordChangeRequest.deleteMany).not.toHaveBeenCalled(); // 拦下时一条申请都不删
    expect(tx.profileChangeRequest.deleteMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it('只有个人数据与审计记录的账号 → 事务内先断审计链，再删号，再写删号审计', async () => {
    await expect(controller.remove('u1', ADMIN)).resolves.toEqual({ ok: true });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(order).toEqual([
      ['passwordChangeRequest.deleteMany', { where: { userId: 'u1' } }],
      ['profileChangeRequest.deleteMany', { where: { userId: 'u1' } }],
      ['auditLog.updateMany', { where: { userId: 'u1' }, data: { userId: null } }],
      ['passwordResetRequest.updateMany', { where: { matchedUserId: 'u1' }, data: { matchedUserId: null } }],
      'user.delete',
      ['auditLog.create', { data: {
        userId: 'admin1', action: '删除账号', resourceType: 'User', resourceId: 'u1',
        details: { target: 'cgzx05', displayName: '彭强', role: 'staff' }, // 账号行没了，名字留在审计里
      } }],
    ]);
    expect(tx.user.delete).toHaveBeenCalledWith({ where: { id: 'u1' } });
  });

  // 2026-12-16 评审遗留小项：批准改密、批准资料变更的事务是「先占申请行、再改账号」；删号原先先锁账号行、
  // 再级联到申请行，两边互相等死。现在删号事务先显式删本人提的这两类申请行
  it('先删本人提的改密与资料变更申请（与批准事务同一个加锁顺序：申请行 → 账号行），再断审计链、删号', async () => {
    await controller.remove('u1', ADMIN);

    const at = (mark: string) => order.findIndex((o) => o === mark || (Array.isArray(o) && o[0] === mark));
    expect(tx.passwordChangeRequest.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    expect(tx.profileChangeRequest.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    // 两类申请行都排在断审计链之前；断完留痕链才删账号行
    expect(Math.max(at('passwordChangeRequest.deleteMany'), at('profileChangeRequest.deleteMany'))).toBeLessThan(at('auditLog.updateMany'));
    expect(at('auditLog.updateMany')).toBeLessThan(at('user.delete'));
  });

  it('拦下时说清是哪几类业务数据（中文说法，至多列三项），并指引改用冻结', async () => {
    tx.bidExpert.count.mockImplementation(async () => 2);
    tx.expertProfile.count.mockImplementation(async () => 1);
    tx.expertCert.count.mockImplementation(async () => 1);
    tx.supplierEvaluation.count.mockImplementation(async () => 1);

    const err: any = await controller.remove('u1', ADMIN).catch((e: unknown) => e);

    expect(err.response).toEqual({
      error: '该账号存在关联业务数据（专家档案、专家证书、评标工作位 等），无法删除；可改为「冻结」保留追溯',
      code: 'ACCOUNT_HAS_DATA',
    });
  });

  it('账号不存在 → 404 账号不存在，什么都不改', async () => {
    tx.user.findUnique.mockResolvedValue(null);

    await expect(controller.remove('nope', ADMIN)).rejects.toMatchObject({ status: 404, response: { code: 'ACCOUNT_NOT_FOUND' } });

    expect(tx.user.delete).not.toHaveBeenCalled();
    expect(tx.auditLog.updateMany).not.toHaveBeenCalled();
  });

  it('查漏的关联被数据库外键拦下（P2003）→ 照旧 409 ACCOUNT_HAS_DATA', async () => {
    tx.user.delete.mockRejectedValue(Object.assign(new Error('foreign key'), { code: 'P2003' }));

    await expect(controller.remove('u1', ADMIN)).rejects.toMatchObject({ status: 409, response: { code: 'ACCOUNT_HAS_DATA' } });
  });

  it('删号审计写不进去 → 整个事务回滚（删了号却没留痕，不如不删）', async () => {
    tx.auditLog.create.mockRejectedValue(new Error('audit down'));

    await expect(controller.remove('u1', ADMIN)).rejects.toThrow('audit down');
  });

  it('不能删自己 → SELF_LOCK，事务都不开', async () => {
    await expect(controller.remove('admin1', ADMIN)).rejects.toMatchObject({ response: { code: 'SELF_LOCK' } });

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  describe('六个写操作都落审计', () => {
    const cases: Array<[string, string, (c: AccountAdminController, p: any) => Promise<unknown>]> = [
      ['新增账号', 'u9', (c, p) => {
        p.user.findFirst.mockResolvedValue(null);
        p.user.create.mockResolvedValue(row({ id: 'u9', username: 'cgzx09', role: 'staff' }));
        return c.create({ username: 'cgzx09', displayName: '张三', password: 'Passw0rd123', role: 'staff', phone: '13800138000' }, ADMIN);
      }],
      ['修改账号', 'u1', (c, p) => {
        p.user.findUnique.mockResolvedValue(row());
        p.user.update.mockResolvedValue(row({ role: 'leader' }));
        return c.update('u1', { role: 'leader', phone: '13900000000' }, ADMIN);
      }],
      ['重置账号密码', 'u1', (c, p) => {
        p.user.findUnique.mockResolvedValue({ role: 'staff' });
        p.user.update.mockResolvedValue(row());
        return c.resetPassword('u1', { password: 'NewPassw0rd123' }, ADMIN);
      }],
      ['冻结账号', 'u1', (c, p) => {
        p.user.update.mockResolvedValue(row({ isFrozen: true }));
        return c.freeze('u1', ADMIN);
      }],
      ['解冻账号', 'u1', (c, p) => {
        p.user.update.mockResolvedValue(row({ isFrozen: false }));
        return c.unfreeze('u1', ADMIN);
      }],
      ['删除账号', 'u1', (c) => c.remove('u1', ADMIN)],
    ];
    const lastAudit = () => tx.auditLog.create.mock.calls.at(-1)[0].data;

    it.each(cases)('%s → 一条审计：操作人、动作、目标账号；不带口令', async (action, targetId, run) => {
      await run(controller, prisma);

      const data = lastAudit();
      expect(data).toMatchObject({ userId: 'admin1', action, resourceType: 'User', resourceId: targetId });
      expect(data.details.target).toEqual(expect.any(String));
      expect(JSON.stringify(data.details)).not.toMatch(/password|hash|vault|口令/i);
      expect(JSON.stringify(data)).not.toContain('Passw0rd123');
      expect(JSON.stringify(data)).not.toContain('NewPassw0rd123');
    });

    it('建号审计：手机、邮箱只记「填了」，不记值', async () => {
      await cases[0][2](controller, prisma);

      expect(lastAudit().details).toMatchObject({ target: 'cgzx09', role: 'staff', contact: ['phone'] });
      expect(JSON.stringify(lastAudit())).not.toContain('13800138000');
    });

    it('修改账号审计：角色这类记改前改后；手机、邮箱只记「改了」或「清空」，不记值', async () => {
      prisma.user.findUnique.mockResolvedValue(row());
      prisma.user.update.mockResolvedValue(row({ role: 'leader', phone: 'sealed' }));

      await controller.update('u1', { role: 'leader', phone: '13900000000', email: '' }, ADMIN);

      expect(lastAudit().details).toEqual({
        target: 'cgzx05', displayName: '彭强', role: 'leader',
        changes: { role: { from: 'staff', to: 'leader' } },
        contact: { phone: 'updated', email: 'cleared' },
      });
      expect(JSON.stringify(lastAudit())).not.toContain('13900000000');
    });

    it('掩码回声（173****0762）不算改了联系方式，审计里没有它', async () => {
      prisma.user.findUnique.mockResolvedValue(row());
      prisma.user.update.mockResolvedValue(row({}));

      await controller.update('u1', { phone: '173****0762', email: 'a***@x.com' }, ADMIN);

      expect(lastAudit().details).toMatchObject({ changes: {}, contact: {} });
      expect(JSON.stringify(lastAudit())).not.toContain('173****0762');
    });

    it('留痕失败不阻断管理动作（除删号外）', async () => {
      tx.auditLog.create.mockRejectedValue(new Error('audit down'));
      prisma.user.update.mockResolvedValue(row({ isFrozen: true }));

      await expect(controller.freeze('u1', ADMIN)).resolves.toMatchObject({ id: 'u1' });
    });

    it('改的账号不存在 → 404 账号不存在，不落库不留痕', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(controller.update('nope', { displayName: 'x' }, ADMIN)).rejects.toMatchObject({ status: 404, response: { code: 'ACCOUNT_NOT_FOUND' } });

      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(tx.auditLog.create).not.toHaveBeenCalled();
    });
  });
});

/**
 * 预留手机查重（审计第 6 处评审修复）：库里 User.phoneIdx 现在是普通索引（唯一化迁移推迟），
 * 账号管理新增、编辑填了别的账号在用的手机号，此前直接落库成两条同号账号——
 * 忘记密码的验证码、重置通知会发到同一个人。现在落库前先查（应用层软约束）。
 */
describe('AccountAdminController — 预留手机查重', () => {
  const ADMIN = { sub: 'admin1', username: 'admin', role: 'admin' } as any;
  const TAKEN = { error: '该手机号已被其他账号使用', code: 'PHONE_ALREADY_USED' };
  let controller: AccountAdminController;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      user: {
        create: jest.fn().mockResolvedValue({ id: 'u9', username: 'cgzx09', role: 'staff' }),
        update: jest.fn().mockResolvedValue({ id: 'u1', username: 'cgzx05', role: 'staff' }),
        findFirst: jest.fn(), // 默认：没有别的账号占用
        findUnique: jest.fn().mockResolvedValue({ id: 'u1', username: 'cgzx05', role: 'staff' }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AccountAdminController],
      providers: [CompanyScopeService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    controller = module.get(AccountAdminController);
  });

  /** 新增账号里 findFirst 先查用户名、再查手机——取出按盲索引查的那一次 */
  const phoneLookups = () => prisma.user.findFirst.mock.calls.map((c: any[]) => c[0].where).filter((w: any) => 'phoneIdx' in w);

  it('新增账号填了别的账号在用的手机号 → 409 PHONE_ALREADY_USED，不建号不留痕', async () => {
    // 用户名那一次查不到人；按盲索引那一次查到别的账号
    prisma.user.findFirst.mockImplementation(async ({ where }: { where: { phoneIdx?: string } }) => (where.phoneIdx ? { id: 'u-other' } : null));

    const err: any = await controller.create(
      { username: 'cgzx09', displayName: '张三', password: 'Passw0rd123', role: 'staff', phone: '13800138000' }, ADMIN,
    ).catch((e: unknown) => e);

    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toEqual(TAKEN);
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    // 新增没有「本人」可排除
    expect(phoneLookups()).toEqual([expect.objectContaining({ phoneIdx: blindIndexPii('13800138000') })]);
    expect(phoneLookups()[0]).not.toHaveProperty('id');
  });

  it('新增账号的手机号没人用 → 照常建号', async () => {
    await expect(controller.create(
      { username: 'cgzx09', displayName: '张三', password: 'Passw0rd123', role: 'staff', phone: '13800138000' }, ADMIN,
    )).resolves.toMatchObject({ id: 'u9' });

    expect(prisma.user.create).toHaveBeenCalledTimes(1);
    expect(phoneLookups()).toHaveLength(1);
  });

  it('编辑账号填了别的账号在用的手机号 → 409，不写库不留痕', async () => {
    prisma.user.findFirst.mockResolvedValue({ id: 'u-other' });

    const err: any = await controller.update('u1', { displayName: '彭强', phone: '13800138000' }, ADMIN).catch((e: unknown) => e);

    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toEqual(TAKEN);
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  // 2026-12-16 评审遗留小项：查重排在按名字建档之前——同时填新公司名和别人的手机号时，此前会先建出一条公司记录再被拦下
  it('编辑时同时填新公司名和别人的手机号 → 先查重 409，不按名字建出公司记录', async () => {
    prisma.user.findFirst.mockResolvedValue({ id: 'u-other' });
    const resolve = jest.fn().mockResolvedValue({ id: 'c-new', name: '一家新公司' });
    (controller as unknown as { companyScope: { resolveCompanyRecord: unknown } }).companyScope.resolveCompanyRecord = resolve;

    const err: any = await controller.update('u1', { company: '一家新公司', phone: '13800138000' }, ADMIN).catch((e: unknown) => e);

    expect(err.getResponse()).toEqual(TAKEN);
    expect(resolve).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('编辑时原样保存自己的手机号 → 放行；查重时排除本人', async () => {
    await expect(controller.update('u1', { phone: '13812345678' }, ADMIN)).resolves.toMatchObject({ id: 'u1' });

    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    expect(prisma.user.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.user.findFirst.mock.calls[0][0].where).toMatchObject({ phoneIdx: blindIndexPii('13812345678'), id: { not: 'u1' } });
  });

  it('编辑时手机号留空 → 不查，照旧清空', async () => {
    await controller.update('u1', { phone: '' }, ADMIN);

    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ phone: null, phoneIdx: null });
  });

  it('编辑时提交的是掩码回声（视为未修改）→ 不查', async () => {
    await controller.update('u1', { phone: '173****0762' }, ADMIN);

    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(prisma.user.update.mock.calls[0][0].data).not.toHaveProperty('phone');
  });

  it('用户名已被占用仍先报用户名（既有提示的先后不变）', async () => {
    prisma.user.findFirst.mockResolvedValue({ id: 'u-other' });

    const err: any = await controller.create(
      { username: 'cgzx09', displayName: '张三', password: 'Passw0rd123', role: 'staff', phone: '13800138000' }, ADMIN,
    ).catch((e: unknown) => e);

    expect(err.getResponse()).toEqual({ error: '用户名「cgzx09」已被使用', code: 'USERNAME_EXISTS' });
    expect(phoneLookups()).toEqual([]);
  });
});
