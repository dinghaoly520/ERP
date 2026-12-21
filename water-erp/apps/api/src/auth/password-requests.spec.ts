import 'reflect-metadata';
import { BadRequestException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { compareSync, hashSync } from 'bcryptjs';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { blindIndexPii, openPii, sealPii } from '../common/crypto/sm-field-crypto';
import { NO_COMPANY } from '../company/company-scope';
import { PasswordRequestsController, RejectDto, SubmitResetDto } from './password-requests.controller';
import { PasswordRequestsService } from './password-requests.service';
import { SupplierPasswordResetController } from './supplier-password-reset.controller';
import { buildSupplierResetCompanyWhere } from './supplier-reset-scope.util';
import { decryptPasswordVault, encryptPasswordVault } from './password-vault.util';

/** 查无账号 / 不符合申请条件 / 验证码不对——提交重置时是同一个响应（防账号枚举） */
const RESET_CODE_FAILURE = {
  code: 'CODE_INVALID_OR_EXPIRED',
  error: '验证码无效或已过期，请核对登录账号后重新获取',
};

describe('password reset privacy and review contract', () => {

  it('submitChange 提交后通知 admin 审批（2026-10-22 提交通知补全）', async () => {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({ passwordHash: hashSync('Old1234', 4), username: 'Swhi-CGZX-05', role: 'staff', companyId: 'co1' }),
        findMany: jest.fn().mockResolvedValue([{ id: 'adm1' }]),
      },
      passwordChangeRequest: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockResolvedValue({ id: 'pc-1', status: 'PENDING', requestedAt: new Date() }),
      },
      notification: { create: jest.fn().mockResolvedValue({}) },
    };
    const service = new PasswordRequestsService(prisma as any, { verifyRegistrationCode: jest.fn() } as any);

    await service.submitChange('u1', 'Old1234', 'New12345');

    // 通知 admin 全体、类型/深链直达账号管理·安全审批
    expect(prisma.notification.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: 'adm1', type: 'PASSWORD_CHANGE_PENDING', link: '/admin/accounts' }),
    }));
  });

  it('submitChange 通知失败不阻断提交（申请已落库）', async () => {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({ passwordHash: hashSync('Old1234', 4), username: 'Swhi-CGZX-05', role: 'staff', companyId: 'co1' }),
        findMany: jest.fn().mockRejectedValue(new Error('db down')),
      },
      passwordChangeRequest: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockResolvedValue({ id: 'pc-2', status: 'PENDING', requestedAt: new Date() }),
      },
      notification: { create: jest.fn() },
    };
    const service = new PasswordRequestsService(prisma as any, { verifyRegistrationCode: jest.fn() } as any);

    const r = await service.submitChange('u1', 'Old1234', 'New12345');
    expect(r).toHaveProperty('id', 'pc-2');
  });
  // 忘记密码（验证码按账号绑定，2026-12 审计第 6 处）的用例集中在下方
  // 「忘记密码：验证码按账号绑定」两个 describe。

  it('accepts an optional decisionNote field used by the admin portal', async () => {
    const emptyErrors = await validate(plainToInstance(RejectDto, {}));
    const noteErrors = await validate(plainToInstance(RejectDto, { decisionNote: '信息无法核验' }));
    expect(emptyErrors).toEqual([]);
    expect(noteErrors).toEqual([]);
    expect(plainToInstance(RejectDto, { decisionNote: '原因' }).decisionNote).toBe('原因');
  });

  // ── 改公司全链路联动（2026-11-06 用户裁定）：批准资料变更时 company 文本与 companyId 成对写入 ──

  const mkApprove = (opts: { payload: Record<string, string | null>; role: string }) => {
    const resolveCompanyRecord = jest.fn().mockResolvedValue({ id: 'co-swdg-jt', name: '四川省水利发展集团有限公司' });
    const prisma = {
      // 交互式事务：回调拿到的就是同一个假库
      $transaction: jest.fn().mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma)),
      user: {
        findUnique: jest.fn().mockResolvedValue({ role: opts.role }),
        findFirst: jest.fn().mockResolvedValue(null), // 预留手机查重：没人占用
        update: jest.fn().mockResolvedValue({ username: 'Swhi-CGZX-01' }),
      },
      profileChangeRequest: {
        findUnique: jest.fn().mockResolvedValue({ id: 'pr-1', userId: 'u1', status: 'PENDING', payload: opts.payload }),
        count: jest.fn().mockResolvedValue(1),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ id: 'pr-1', status: 'APPROVED', reviewedAt: new Date() }),
      },
      notification: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const svc = new PasswordRequestsService(prisma as any, {} as any, undefined, { resolveCompanyRecord } as any);
    return { svc, prisma, resolveCompanyRecord, approve: () => svc.approveProfileChange('pr-1', 'adm-1') };
  };

  it('内部账号批准改公司 → company 文本与 companyId 外键成对写入（归一化到主数据）', async () => {
    const { prisma, resolveCompanyRecord, approve } = mkApprove({
      payload: { company: '四川省水利发展集团' },
      role: 'leader',
    });

    await approve();

    expect(resolveCompanyRecord).toHaveBeenCalledWith('四川省水利发展集团');
    const data = prisma.user.update.mock.calls[0][0].data;
    expect(data.company).toBe('四川省水利发展集团有限公司');
    expect(data.companyId).toBe('co-swdg-jt');
  });

  it('内部账号批准清除公司 → company 与 companyId 成对置空', async () => {
    const { prisma, approve } = mkApprove({ payload: { company: null }, role: 'staff' });

    await approve();

    const data = prisma.user.update.mock.calls[0][0].data;
    expect(data.company).toBeNull();
    expect(data.companyId).toBeNull();
  });

  it('供应商账号批准改公司 → 仅写展示名，不联动 companyId（公司身份归 SupplierCompanyLink 管辖）', async () => {
    const { prisma, approve } = mkApprove({
      payload: { company: '四川省水利发展集团有限公司' },
      role: 'supplier',
    });

    await approve();

    const data = prisma.user.update.mock.calls[0][0].data;
    expect(data.company).toBe('四川省水利发展集团有限公司');
    expect(data).not.toHaveProperty('companyId');
  });

  it('不含 company 字段的资料变更 → 不触碰公司归属', async () => {
    const { prisma, approve } = mkApprove({ payload: { officeLocation: 'A栋' }, role: 'staff' });

    await approve();

    const data = prisma.user.update.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('company');
    expect(data).not.toHaveProperty('companyId');
  });
});

// ── 忘记密码：验证码按账号绑定（审计第 6 处 P6-1）──
// 发码与提交两步都经同一套账号解析命中同一个账号；响应形状不随账号是否存在而变。
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const resetTarget = (over: Record<string, unknown> = {}) => ({
  id: 'u-reset', username: 'cgzx05', role: 'staff', isActive: true, displayName: '彭强',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  phone: '13800138000', expertProfile: null, supplier: null, ...over,
});
const supplierTarget = (over: Record<string, unknown> = {}) =>
  resetTarget({
    id: 'u-sup', username: '91510100MA6CPPPP00', role: 'supplier', displayName: null,
    supplier: { status: 'APPROVED', name: '某供应商', contacts: [{ phone: '13800138000' }] },
    ...over,
  });

type ResetOpts = { users?: unknown[]; aliasUsers?: unknown[]; send?: jest.Mock; verify?: jest.Mock };
function mkReset(opts: ResetOpts = {}) {
  const prisma = {
    user: {
      // 第一次按用户名查（where.username），别名分支再按 id 查（where.id）
      findMany: jest.fn().mockImplementation(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(where?.id ? (opts.aliasUsers ?? []) : (opts.users ?? []))),
    },
    supplier: {
      findFirst: jest.fn().mockResolvedValue(opts.aliasUsers ? { userId: 'u-alias' } : null),
      findUnique: jest.fn().mockResolvedValue({ companyId: 'co1' }),
    },
    passwordResetRequest: { create: jest.fn().mockResolvedValue({ id: 'pr-1', status: 'PENDING', requestedAt: new Date() }) },
    notification: { create: jest.fn().mockResolvedValue({}) },
  };
  const verification = {
    sendPasswordResetCode: opts.send ?? jest.fn().mockResolvedValue({ sent: true }),
    verifyPasswordResetCode: opts.verify ?? jest.fn().mockResolvedValue({ ok: true }),
  };
  const service = new PasswordRequestsService(prisma as any, verification as any);
  return { prisma, verification, service };
}
const sentTo = async (opts: ResetOpts, username = 'cgzx05') => {
  const { verification, service } = mkReset(opts);
  await service.requestResetCode(username);
  await flush();
  return (verification.sendPasswordResetCode as jest.Mock).mock.calls.map((c) => c.slice(0, 2));
};
/** 提交重置后，验证码是对哪个账号 id 核销的 */
const verifiedAccount = async (users: unknown[], username = 'cgzx05', aliasUsers?: unknown[]) => {
  const { verification, service } = mkReset({ users, aliasUsers });
  await service.submitReset({ username, verificationCode: '123456', newPassword: 'New12345' });
  return (verification.verifyPasswordResetCode as jest.Mock).mock.calls[0]?.[0];
};

describe('忘记密码发码：验证码发到账号预留手机', () => {
  it('内部账号取账号手机（密文拆封后发送）', async () => {
    expect(await sentTo({ users: [resetTarget({ phone: sealPii('13800138000') })] })).toEqual([['u-reset', '13800138000']]);
  });

  it('专家账号取专家档案手机，档案没有则回退账号手机', async () => {
    expect(await sentTo({
      users: [resetTarget({ role: 'bid_expert', phone: sealPii('13800138000'), expertProfile: { phone: sealPii('13900139000') } })],
    })).toEqual([['u-reset', '13900139000']]);
    expect(await sentTo({
      users: [resetTarget({ role: 'bid_expert', expertProfile: { phone: null } })],
    })).toEqual([['u-reset', '13800138000']]);
  });

  it('供应商账号取主联系人手机，没有主联系人则回退账号手机；只认主联系人', async () => {
    expect(await sentTo({
      users: [supplierTarget({ phone: '13800138000', supplier: { status: 'APPROVED', contacts: [{ phone: sealPii('13900139000') }] } })],
    })).toEqual([['u-sup', '13900139000']]);
    expect(await sentTo({ users: [supplierTarget({ supplier: { status: 'APPROVED', contacts: [] } })] })).toEqual([['u-sup', '13800138000']]);

    const { prisma, service } = mkReset({ users: [supplierTarget()] });
    await service.requestResetCode('91510100MA6CPPPP00');
    expect(prisma.user.findMany.mock.calls[0][0].select.supplier.select.contacts).toEqual({
      where: { isPrimary: true },
      select: { phone: true },
      take: 1,
    });
  });

  it('存量明文手机照常可用', async () => {
    expect(await sentTo({ users: [resetTarget({ phone: '13800138000' })] })).toEqual([['u-reset', '13800138000']]);
  });

  it('响应不随账号情况变化：查无账号/未激活/未入库/无手机/冷却/超限/短信故障 都是同一个 200 形状', async () => {
    const cases: Array<[string, ResetOpts, boolean]> = [
      ['账号不存在', { users: [] }, false],
      ['账号名为空', { users: [] }, false],
      ['未激活', { users: [resetTarget({ isActive: false })] }, false],
      ['审核中供应商', { users: [supplierTarget({ supplier: { status: 'PENDING', contacts: [] } })] }, false],
      ['没有预留手机', { users: [resetTarget({ phone: null })] }, false],
      ['手机密文读不出', { users: [resetTarget({ phone: 'sm1:00000000:AAAA' })] }, false],
      ['手机不是手机号格式', { users: [resetTarget({ phone: '028-12345678' })] }, false],
      ['冷却中', { users: [resetTarget()], send: jest.fn().mockResolvedValue({ sent: false, reason: 'cooldown' }) }, true],
      ['超过当日上限', { users: [resetTarget()], send: jest.fn().mockResolvedValue({ sent: false, reason: 'daily_limit' }) }, true],
      ['短信服务故障', { users: [resetTarget()], send: jest.fn().mockRejectedValue(new Error('网关超时')) }, true],
      ['正常发码', { users: [resetTarget()] }, true],
    ];
    const shapes = new Set<string>();
    for (const [label, opts, callsSend] of cases) {
      const { prisma, verification, service } = mkReset(opts);
      const res = await service.requestResetCode(label === '账号名为空' ? '   ' : 'cgzx05');
      await flush();
      shapes.add(JSON.stringify(res));
      expect([label, (verification.sendPasswordResetCode as jest.Mock).mock.calls.length > 0]).toEqual([label, callsSend]);
      expect(prisma.notification.create).not.toHaveBeenCalled();
    }
    expect(shapes.size).toBe(1);
    // 响应只有 ok 与一句通用提示：不带手机号（连掩码也不带）、不带账号信息
    const only = JSON.parse([...shapes][0]);
    expect(Object.keys(only).sort()).toEqual(['message', 'ok']);
    expect(only.ok).toBe(true);
    expect(only.message).not.toMatch(/1\d{2}\*{4}/);
  });

  it('不等短信网关回包就响应（命中与否耗时一致，不被计时差异枚举账号）', async () => {
    const { service } = mkReset({ users: [resetTarget()], send: jest.fn().mockReturnValue(new Promise(() => undefined)) });
    await expect(service.requestResetCode('cgzx05')).resolves.toEqual({ ok: true, message: expect.any(String) });
  });
});

describe('忘记密码目标账号解析（发码与提交命中同一账号）', () => {
  it('同名多角色：供应商与内部账号并存 → 取内部账号', async () => {
    expect(await verifiedAccount([supplierTarget(), resetTarget()])).toBe('u-reset');
  });

  it('同名账号里供应商未入库时跳过它，取可申请的那个', async () => {
    expect(await verifiedAccount([
      resetTarget({ id: 'u-leader', role: 'leader', createdAt: new Date('2026-03-01T00:00:00Z') }),
      supplierTarget({ supplier: { status: 'RETURNED', contacts: [] }, createdAt: new Date('2026-01-01T00:00:00Z') }),
    ])).toBe('u-leader');
  });

  it('用户名去首尾空格', async () => {
    const { prisma, service } = mkReset({ users: [resetTarget()] });
    await service.requestResetCode('  cgzx05  ');
    expect(prisma.user.findMany.mock.calls[0][0].where).toEqual({ username: 'cgzx05' });
  });

  it('供应商可用信用代码或企业全称（与登录同口径）反查到已入库供应商', async () => {
    expect(await verifiedAccount([], '某供应商', [supplierTarget()])).toBe('u-sup');
    const { prisma, service } = mkReset({ aliasUsers: [supplierTarget()] });
    await service.requestResetCode('某供应商');
    expect(prisma.supplier.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { OR: [{ creditCode: '某供应商' }, { name: '某供应商' }] },
    }));
  });

  it('别名反查到的供应商未入库 → 不命中', async () => {
    await expect(verifiedAccount([], '某供应商', [supplierTarget({ isActive: false })]))
      .rejects.toMatchObject({ response: { code: 'CODE_INVALID_OR_EXPIRED' } });
  });

  it('按用户名已命中供应商时不再走别名反查', async () => {
    const { prisma, service } = mkReset({ users: [supplierTarget()] });
    await service.requestResetCode('91510100MA6CPPPP00');
    expect(prisma.supplier.findFirst).not.toHaveBeenCalled();
  });

  it('发码与提交对同名多角色账号命中同一个账号', async () => {
    const { verification, service } = mkReset({ users: [supplierTarget(), resetTarget()] });
    await service.requestResetCode('cgzx05');
    await flush();
    await service.submitReset({ username: 'cgzx05', verificationCode: '123456', newPassword: 'New12345' });
    const sentToId = (verification.sendPasswordResetCode as jest.Mock).mock.calls[0][0];
    const verifiedId = (verification.verifyPasswordResetCode as jest.Mock).mock.calls[0][0];
    expect(sentToId).toBe('u-reset');
    expect(verifiedId).toBe(sentToId);
  });
});

describe('忘记密码提交：按账号核销验证码', () => {
  const SUBMIT = { username: 'cgzx05', verificationCode: '123456', newPassword: 'New12345' };
  const failureOf = (p: Promise<unknown>) => p.catch((e: unknown) => (e as BadRequestException).getResponse());

  it('核销的是解析到的账号；申请落库带密封的预留手机与账号姓名；响应不带账号 id', async () => {
    const { prisma, verification, service } = mkReset({ users: [resetTarget({ phone: sealPii('13800138000') })] });

    const result = await service.submitReset(SUBMIT);

    expect(verification.verifyPasswordResetCode).toHaveBeenCalledWith('u-reset', '123456');
    const args = prisma.passwordResetRequest.create.mock.calls[0][0];
    expect(args.select).toEqual({ id: true, status: true, requestedAt: true });
    expect(compareSync('New12345', args.data.requestedPasswordHash)).toBe(true);
    expect(openPii(args.data.applicantContact)).toBe('13800138000');
    expect(args.data).toMatchObject({ requestedUsername: 'cgzx05', applicantName: '彭强', matchedUserId: 'u-reset' });
    expect(result).toEqual({ id: 'pr-1', status: 'PENDING', requestedAt: expect.any(Date) });
  });

  it('填了申请人姓名就用填的', async () => {
    const { prisma, service } = mkReset({ users: [resetTarget()] });
    await service.submitReset({ ...SUBMIT, applicantName: '彭主任' });
    expect(prisma.passwordResetRequest.create.mock.calls[0][0].data.applicantName).toBe('彭主任');
  });

  it('内部申请人 → 通知 admin（链接指账号管理·安全审批）', async () => {
    const { prisma, service } = mkReset({ users: [resetTarget()] });
    // 第一次查账号（解析目标），之后查审批人
    prisma.user.findMany.mockResolvedValueOnce([resetTarget()]).mockResolvedValue([{ id: 'adm1' }, { id: 'adm2' }]);
    await service.submitReset(SUBMIT);
    expect(prisma.notification.create.mock.calls.map((c) => c[0].data.userId)).toEqual(['adm1', 'adm2']);
    expect(prisma.notification.create.mock.calls[0][0].data.link).toBe('/admin/accounts?tab=password&requestId=pr-1');
  });

  it('供应商申请人 → 通知归属公司审批人（链接指供应商审批中心）', async () => {
    const { prisma, service } = mkReset({ users: [supplierTarget()] });
    prisma.user.findMany.mockResolvedValueOnce([supplierTarget()]).mockResolvedValue([{ id: 'staff1' }]);
    await service.submitReset({ ...SUBMIT, username: '91510100MA6CPPPP00' });
    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { role: { in: ['staff', 'leader'] }, isActive: true, companyId: 'co1' },
    }));
    expect(prisma.notification.create.mock.calls[0][0].data).toMatchObject({
      userId: 'staff1', type: 'PASSWORD_RESET_PENDING', link: '/supplier/approval?requestId=pr-1',
    });
    // 申请人姓名缺省落供应商企业全称
    expect(prisma.passwordResetRequest.create.mock.calls[0][0].data.applicantName).toBe('某供应商');
  });

  it.each([
    ['账号不存在', { users: [] }],
    ['未激活', { users: [resetTarget({ isActive: false })] }],
    ['审核中供应商', { users: [supplierTarget({ supplier: { status: 'PENDING', contacts: [] } })] }],
    ['没有预留手机', { users: [resetTarget({ phone: null })] }],
  ] as Array<[string, ResetOpts]>)('%s → 统一 400，不核销、不落库、不通知', async (_label, opts) => {
    const { prisma, verification, service } = mkReset(opts);

    expect(await failureOf(service.submitReset(SUBMIT))).toEqual(RESET_CODE_FAILURE);
    expect(verification.verifyPasswordResetCode).not.toHaveBeenCalled();
    expect(prisma.passwordResetRequest.create).not.toHaveBeenCalled();
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });

  it.each(['CODE_INVALID', 'CODE_EXPIRED', 'ATTEMPTS_EXCEEDED'])(
    '验证码不对（%s）→ 与查无账号是同一个 400',
    async (code) => {
      const verify = jest.fn().mockRejectedValue(new BadRequestException({ code, error: '内部原因' }));
      const { prisma, service } = mkReset({ users: [resetTarget()], verify });

      expect(await failureOf(service.submitReset(SUBMIT))).toEqual(RESET_CODE_FAILURE);
      expect(prisma.passwordResetRequest.create).not.toHaveBeenCalled();
    },
  );

  it('核销环节的非业务异常（如缓存连接中断）原样抛出，不伪装成验证码错误', async () => {
    const outage = new Error('ECONNREFUSED');
    const { prisma, service } = mkReset({ users: [resetTarget()], verify: jest.fn().mockRejectedValue(outage) });

    await expect(service.submitReset(SUBMIT)).rejects.toBe(outage);
    expect(prisma.passwordResetRequest.create).not.toHaveBeenCalled();
  });

  it('新密码不符合口令策略 → PASSWORD_WEAK，且不去查账号', async () => {
    const { prisma, service } = mkReset({ users: [resetTarget()] });

    expect(await failureOf(service.submitReset({ ...SUBMIT, newPassword: 'weak' }))).toMatchObject({ code: 'PASSWORD_WEAK' });
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });
});

describe('忘记密码路由与入参', () => {
  it('POST /auth/password-reset-code：公开接口、每分钟 5 次', () => {
    const handler = PasswordRequestsController.prototype.requestResetCode;
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('password-reset-code');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(5);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
  });

  it('提交体不再收申请人手机：applicantContact 被剔除、申请人姓名可选', async () => {
    const dto = plainToInstance(SubmitResetDto, {
      username: 'cgzx05', verificationCode: '123456', newPassword: 'New12345', applicantContact: '13800138000',
    });

    expect(await validate(dto, { whitelist: true })).toEqual([]);
    expect(dto).not.toHaveProperty('applicantContact');
  });
});


describe('密码重置审批办结联动（2026-11-23：待办内容已完成即不再是待办）', () => {
  const REQ_ID = 'pr-1';
  const mkSvc = (prismaOver: Record<string, unknown> = {}) => {
    const prisma = {
      $transaction: jest.fn().mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma)),
      passwordResetRequest: {
        findUnique: jest.fn(),
        count: jest.fn().mockResolvedValue(1), // 缺省：还有其他 PENDING（通用 link 不消）
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ id: REQ_ID, status: 'APPROVED' }),
        create: jest.fn().mockResolvedValue({ id: REQ_ID, status: 'PENDING', requestedAt: new Date() }),
      },
      user: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]), update: jest.fn().mockResolvedValue({}) },
      supplier: { findUnique: jest.fn().mockResolvedValue({ companyId: 'co1' }) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      notification: { create: jest.fn().mockResolvedValue({}) },
      ...prismaOver,
    };
    const notifications = {
      create: jest.fn().mockResolvedValue({}),
      resolveActionable: jest.fn().mockResolvedValue({ count: 1 }),
    };
    const verification = { verifyRegistrationCode: jest.fn().mockResolvedValue({ ok: true }) };
    const service = new PasswordRequestsService(prisma as any, verification as any, notifications as any);
    return { prisma, notifications, service };
  };

  it('reject 供应商重置申请 → 消两条精确 link 待办；尚有其他 PENDING 时通用 link 不消；落审计', async () => {
    const { prisma, notifications, service } = mkSvc();
    prisma.passwordResetRequest.findUnique.mockResolvedValue({ id: REQ_ID, status: 'PENDING', matchedUserId: 'mu-1', requestedUsername: '成都华西物资供应有限公司', requestedPasswordHash: null });

    await service.rejectReset(REQ_ID, { sub: 'rev-1', role: 'admin' }, '资料不符');

    // 终态写入带条件（仍是待审才改）——这就是防重复处理的闸
    expect(prisma.passwordResetRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: REQ_ID, status: 'PENDING' }, data: expect.objectContaining({ status: 'REJECTED' }),
    }));
    const links = notifications.resolveActionable.mock.calls.map((c: unknown[]) => c[1] as string);
    expect(links).toContain(`/supplier/approval?requestId=${REQ_ID}`);
    expect(links).toContain(`/admin/accounts?tab=password&requestId=${REQ_ID}`);
    expect(links).not.toContain('/supplier/approval'); // 还有其他 PENDING → 通用兜底不消
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'PASSWORD_RESET_REJECTED', resourceId: '成都华西物资供应有限公司' }),
    }));
  });

  it('approve 最后一条 PENDING → 精确 + 通用兜底全消，并通知申请人', async () => {
    const { notifications, service } = mkSvc({
      passwordResetRequest: {
        findUnique: jest.fn().mockResolvedValue({ id: REQ_ID, status: 'PENDING', matchedUserId: 'mu-1', requestedUsername: '成都华西物资供应有限公司', requestedPasswordHash: 'x'.repeat(60), requestedPasswordVault: null }),
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ id: REQ_ID, status: 'APPROVED', reviewedById: 'rev-1' }),
      },
      user: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]), update: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      notification: { create: jest.fn().mockResolvedValue({}) },
      supplier: { findUnique: jest.fn().mockResolvedValue({ companyId: 'co1' }) },
    });

    await service.approveReset(REQ_ID, { sub: 'rev-1', role: 'admin' });

    const links = notifications.resolveActionable.mock.calls.map((c: unknown[]) => c[1] as string);
    expect(links).toContain(`/supplier/approval?requestId=${REQ_ID}`);
    expect(links).toContain('/supplier/approval'); // 无其他 PENDING → 通用兜底消解
    expect(notifications.create).toHaveBeenCalledWith(expect.objectContaining({ type: 'PASSWORD_RESET_APPROVED' }));
  });
});

// ── 审计第 6 处 P6-2、J3-1：安全审批权限收口 ──
type Reviewer = { sub: string; role: string };
const ADMIN: Reviewer = { sub: 'adm-1', role: 'admin' };
const STAFF_A: Reviewer = { sub: 'staff-a', role: 'staff' };
const reviewCode = (p: Promise<unknown>) => p.catch((e: unknown) => (e as BadRequestException).getResponse());
/** 通知服务的假实现：create 回成功，待办消解回「消了一条」 */
const notificationsOf = () => ({ create: jest.fn().mockResolvedValue({}), resolveActionable: jest.fn().mockResolvedValue({ count: 1 }) });

/** 一条待审的重置申请；supplier=匹配到的供应商档案（companyId / companyLinks） */
const supplierResetRow = (supplier: unknown, over: Record<string, unknown> = {}) => ({
  id: 'pr-1', status: 'PENDING', matchedUserId: 'u-sup', requestedUsername: '某供应商',
  requestedPasswordHash: 'x'.repeat(60), requestedPasswordVault: null,
  matchedUser: { role: 'supplier', supplier }, ...over,
});

/** scope：'all' = 不限公司；数组 = 公司集；'missing' = 公司视野服务未接入。
 *  notifications：给了就走通知服务，不给走库（两条发通知的通道用例各测一遍）。 */
function mkReview(row: unknown, scope: 'all' | string[] | 'missing' = 'all', notifications?: object) {
  const prisma: any = {
    // 交互式事务：回调拿到的就是同一个假库（要分开记事务内调用时，用例自己换实现）
    $transaction: jest.fn().mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma)),
    passwordResetRequest: {
      findUnique: jest.fn().mockResolvedValue(row),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => ({ id: 'pr-1', status: data.status, ...data })),
      count: jest.fn().mockResolvedValue(1),
    },
    passwordChangeRequest: {
      findUnique: jest.fn().mockResolvedValue(row),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'pc-1', status: data.status })),
    },
    profileChangeRequest: {
      findUnique: jest.fn().mockResolvedValue(row),
      count: jest.fn().mockResolvedValue(1),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'pf-1', status: data.status })),
    },
    // 账号不存在（留痕取不到账号名 → 落兜底资源）；返回 promise 以适配带 .catch 的调用
    user: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), update: jest.fn().mockResolvedValue({ username: 'cgzx05' }) },
    supplier: { findUnique: jest.fn().mockResolvedValue({ companyId: 'co-a' }) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    notification: { create: jest.fn().mockResolvedValue({}) },
  };
  const companyScope =
    scope === 'missing'
      ? undefined
      : { resolveScope: jest.fn().mockResolvedValue(scope === 'all' ? { all: true } : { all: false, companyIds: scope }) };
  const service = new PasswordRequestsService(prisma as any, {} as any, notifications as any, companyScope as any);
  return { prisma, service, companyScope };
}

describe('安全审批路由角色', () => {
  it('管理端九个审批端点只对 admin 开放（leader 不再能审密码与资料变更）', () => {
    const methods = [
      'listChanges', 'approveChange', 'rejectChange',
      'listResets', 'approveReset', 'rejectReset',
      'listProfileChanges', 'approveProfileChange', 'rejectProfileChange',
    ];
    for (const m of methods) {
      expect([m, Reflect.getMetadata(ROLES_KEY, PasswordRequestsController.prototype[m])]).toEqual([m, ['admin']]);
    }
  });

  it('供应商管理中心的重置入口维持 admin/leader/staff', () => {
    for (const m of ['list', 'approve', 'reject']) {
      expect([m, Reflect.getMetadata(ROLES_KEY, SupplierPasswordResetController.prototype[m])]).toEqual([m, ['admin', 'leader', 'staff']]);
    }
  });

  it('供应商入口把审批人整体交给服务层（公司视野按审批人算）', () => {
    const service = { listPendingResets: jest.fn(), approveReset: jest.fn(), rejectReset: jest.fn() };
    const controller = new SupplierPasswordResetController(service as any);

    controller.list(STAFF_A as any);
    controller.approve('pr-1', STAFF_A as any);
    controller.reject('pr-1', STAFF_A as any, { decisionNote: '资料不符' });

    expect(service.listPendingResets).toHaveBeenCalledWith('supplier', STAFF_A);
    expect(service.approveReset).toHaveBeenCalledWith('pr-1', STAFF_A, 'supplier');
    expect(service.rejectReset).toHaveBeenCalledWith('pr-1', STAFF_A, '资料不符', 'supplier');
  });
});

describe('重置审批两个入口的口径', () => {
  it('管理端批准/拒绝供应商账号的重置申请 → 403 NOT_INTERNAL_REQUEST，不落库', async () => {
    for (const act of ['approveReset', 'rejectReset'] as const) {
      const { prisma, service } = mkReview(supplierResetRow({ companyId: 'co-a', companyLinks: [] }));

      expect([act, await reviewCode(service[act]('pr-1', ADMIN))]).toEqual([act, { code: 'NOT_INTERNAL_REQUEST', error: expect.any(String) }]);
      expect(prisma.passwordResetRequest.updateMany).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    }
  });

  it('供应商端批准/拒绝内部账号的重置申请 → 403 NOT_SUPPLIER_REQUEST', async () => {
    for (const act of ['approveReset', 'rejectReset'] as const) {
      const { prisma, service } = mkReview(supplierResetRow(null, { matchedUserId: 'u-staff', matchedUser: { role: 'staff' } }));

      const run = act === 'approveReset'
        ? service.approveReset('pr-1', STAFF_A, 'supplier')
        : service.rejectReset('pr-1', STAFF_A, '不批', 'supplier');
      expect([act, await reviewCode(run)]).toEqual([act, { code: 'NOT_SUPPLIER_REQUEST', error: expect.any(String) }]);
      expect(prisma.passwordResetRequest.updateMany).not.toHaveBeenCalled();
    }
  });

  it('管理端处理存量未匹配到账号的申请：仍可驳回（批准照旧提示未匹配）', async () => {
    const { service } = mkReview({ id: 'pr-1', status: 'PENDING', matchedUserId: null, requestedUsername: '旧账号', matchedUser: null });

    await expect(service.rejectReset('pr-1', ADMIN, '无法核验')).resolves.toMatchObject({ status: 'REJECTED' });
    expect(await reviewCode(service.approveReset('pr-1', ADMIN))).toMatchObject({ code: 'NO_MATCHED_USER' });
  });
});

describe('供应商入口的公司隔离', () => {
  const IN_COMPANY = { companyId: 'co-a', companyLinks: [] };
  const OTHER_COMPANY = { companyId: 'co-b', companyLinks: [] };

  it('列表：非 admin 只列本公司供应商的申请，条件与审批角标同源', async () => {
    const { prisma, service, companyScope } = mkReview(null, ['co-a']);

    await service.listPendingResets('supplier', STAFF_A);

    expect(companyScope?.resolveScope).toHaveBeenCalledWith(STAFF_A);
    expect(prisma.passwordResetRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: 'PENDING', ...buildSupplierResetCompanyWhere(['co-a']) },
    }));
  });

  it('列表：admin 不限公司', async () => {
    const { prisma, service } = mkReview(null);

    await service.listPendingResets('supplier', ADMIN);

    expect(prisma.passwordResetRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: 'PENDING', matchedUser: { is: { role: 'supplier' } } },
    }));
  });

  it('批他司供应商的重置 → 403 COMPANY_SCOPE_FORBIDDEN，不落库不通知', async () => {
    for (const act of ['approveReset', 'rejectReset'] as const) {
      const { prisma, service } = mkReview(supplierResetRow(OTHER_COMPANY), ['co-a']);

      const run = act === 'approveReset'
        ? service.approveReset('pr-1', STAFF_A, 'supplier')
        : service.rejectReset('pr-1', STAFF_A, '不批', 'supplier');
      expect([act, await reviewCode(run)]).toEqual([act, { code: 'COMPANY_SCOPE_FORBIDDEN', error: expect.any(String) }]);
      expect(prisma.passwordResetRequest.updateMany).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.notification.create).not.toHaveBeenCalled();
    }
  });

  it('批本公司供应商的重置 → 成功', async () => {
    const { prisma, service } = mkReview(supplierResetRow(IN_COMPANY), ['co-a']);

    await expect(service.approveReset('pr-1', STAFF_A, 'supplier')).resolves.toMatchObject({ status: 'APPROVED' });
    expect(prisma.user.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'u-sup' } }));
  });

  it('主归属在别家、但本公司有已通过或已停用的公司关联 → 放行；关联状态只认这两种', async () => {
    const { prisma, service } = mkReview(supplierResetRow({ companyId: 'co-b', companyLinks: [{ id: 'link-1' }] }), ['co-a']);

    await expect(service.approveReset('pr-1', STAFF_A, 'supplier')).resolves.toMatchObject({ status: 'APPROVED' });

    const select = prisma.passwordResetRequest.findUnique.mock.calls[0][0].include;
    expect(select.matchedUser.select.supplier.select.companyLinks).toEqual({
      where: { companyId: { in: ['co-a'] }, status: { in: ['APPROVED', 'DISABLED'] } },
      select: { id: true },
      take: 1,
    });
  });

  it('admin 跨公司放行', async () => {
    const { service } = mkReview(supplierResetRow(OTHER_COMPANY));

    await expect(service.approveReset('pr-1', ADMIN, 'supplier')).resolves.toMatchObject({ status: 'APPROVED' });
  });

  it('拿不到公司视野（服务未接入 / 审批人未归属公司）→ 一律不放行', async () => {
    const unattached = mkReview(supplierResetRow(IN_COMPANY), [NO_COMPANY]);
    expect(await reviewCode(unattached.service.approveReset('pr-1', STAFF_A, 'supplier'))).toMatchObject({ code: 'COMPANY_SCOPE_FORBIDDEN' });

    const missing = mkReview(supplierResetRow(IN_COMPANY), 'missing');
    expect(await reviewCode(missing.service.rejectReset('pr-1', STAFF_A, 'x', 'supplier'))).toMatchObject({ code: 'COMPANY_SCOPE_UNAVAILABLE' });
    expect(missing.prisma.passwordResetRequest.updateMany).not.toHaveBeenCalled();
  });

  it('公司条件：主归属或已通过/已停用的公司关联在公司集内；不限公司时只认供应商账号', () => {
    expect(buildSupplierResetCompanyWhere(['co-a', 'co-b'])).toEqual({
      matchedUser: {
        is: {
          role: 'supplier',
          OR: [
            { supplier: { companyId: { in: ['co-a', 'co-b'] } } },
            { supplier: { companyLinks: { some: { companyId: { in: ['co-a', 'co-b'] }, status: { in: ['APPROVED', 'DISABLED'] } } } } },
          ],
        },
      },
    });
    expect(buildSupplierResetCompanyWhere(null)).toEqual({ matchedUser: { is: { role: 'supplier' } } });
  });
});

// 2026-12 审计第 6 处：验证码改成按账号发到预留手机之后，升级前提交、仍待审的申请照常可审（规范 §3.6-1），
// 但那时验证码发在申请人自己填的号码上、与账号无关。两种申请的联系方式都是密文，分不出来——
// 按「申请留下的手机是不是账号的预留手机」判：对不上就在列表里标出来，审批的人先核实申请人身份
describe('升级前提交的待审重置申请', () => {
  const RESERVED = '13900000001';
  const base = {
    status: 'PENDING', requestedUsername: 'cgzx05', applicantName: '彭强',
    requestedAt: new Date('2026-12-01T00:00:00.000Z'), decisionNote: null,
    matchedUserId: 'u-staff',
    matchedUser: { id: 'u-staff', username: 'cgzx05', displayName: '彭强', email: null, phone: sealPii(RESERVED), role: 'staff', company: '某公司' },
  };
  type Listed = { id: string; reservedPhoneVerified?: boolean; applicantContact?: string };
  const list = async (rows: unknown[], accounts: unknown[] = [{ id: 'u-staff', role: 'staff', phone: sealPii(RESERVED) }]) => {
    const { prisma, service } = mkReview(null);
    prisma.passwordResetRequest.findMany.mockResolvedValue(rows);
    prisma.user.findMany.mockResolvedValue(accounts);
    return (await service.listPendingResets('internal')) as Listed[];
  };

  it('新流程的申请：联系方式就是账号预留手机 → reservedPhoneVerified 为真', async () => {
    const rows = await list([{ ...base, id: 'pr-new', applicantContact: sealPii(RESERVED) }]);
    expect(rows.map((r) => [r.id, r.reservedPhoneVerified])).toEqual([['pr-new', true]]);
  });

  it('升级前的申请：申请人填的号码与账号预留手机对不上为假，对得上为真', async () => {
    const rows = await list([
      { ...base, id: 'pr-other', applicantContact: sealPii('13900000009') },
      { ...base, id: 'pr-same', applicantContact: sealPii(RESERVED) },
    ]);
    expect(rows.map((r) => [r.id, r.reservedPhoneVerified])).toEqual([['pr-other', false], ['pr-same', true]]);
  });

  it('没匹配到账号、或账号已经没有预留手机 → 为假', async () => {
    const rows = await list([
      { ...base, id: 'pr-unmatched', applicantContact: sealPii(RESERVED), matchedUserId: null, matchedUser: null },
      { ...base, id: 'pr-gone', applicantContact: sealPii(RESERVED), matchedUserId: 'u-gone', matchedUser: { ...base.matchedUser, id: 'u-gone' } },
    ]);
    expect(rows.map((r) => [r.id, r.reservedPhoneVerified])).toEqual([['pr-unmatched', false], ['pr-gone', false]]);
  });

  it('密封上线前的明文联系方式：不再让整张列表报错，照样按预留手机比对', async () => {
    // 此前这一处用严格拆封，遇到一行明文整张待审列表 500
    const rows = await list([{ ...base, id: 'pr-ancient', applicantContact: RESERVED }]);
    expect(rows.map((r) => [r.id, r.reservedPhoneVerified, r.applicantContact])).toEqual([['pr-ancient', true, RESERVED]]);
  });

  it('供应商入口与管理端入口的列表都带这一项', async () => {
    const { prisma, service } = mkReview(null);
    prisma.passwordResetRequest.findMany.mockResolvedValue([{ ...base, id: 'pr-new', applicantContact: sealPii(RESERVED) }]);
    prisma.user.findMany.mockResolvedValue([{ id: 'u-staff', role: 'staff', phone: sealPii(RESERVED) }]);
    const [internal, supplier]: [Listed[], Listed[]] = await Promise.all([
      service.listPendingResets('internal'),
      service.listPendingResets('supplier', ADMIN),
    ]);
    expect([internal[0].reservedPhoneVerified, supplier[0].reservedPhoneVerified]).toEqual([true, true]);
  });

  it('升级前提交的照常可审（存量未审申请照常可审）', async () => {
    const { prisma, service } = mkReview({ ...base, id: 'pr-other', applicantContact: sealPii('13900000009'), requestedPasswordHash: 'x'.repeat(60), matchedUser: null });

    await expect(service.approveReset('pr-other', ADMIN)).resolves.toMatchObject({ status: 'APPROVED' });
    expect(prisma.user.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'u-staff' } }));
  });
});

// 批准仍禁止自审（审计第 6 处：此前 admin 可给自己提重置、再自己批掉）；撤回见下一个 describe
describe('审批人不能批准自己账号的申请', () => {
  const CASES: Array<[string, string, unknown, (s: PasswordRequestsService) => Promise<unknown>]> = [
    ['approveChange', 'passwordChangeRequest', { id: 'pc-1', userId: 'adm-1', status: 'PENDING', requestedPasswordHash: 'x'.repeat(60), requestedPasswordVault: null }, (s) => s.approveChange('pc-1', 'adm-1')],
    ['approveReset', 'passwordResetRequest', { id: 'pr-1', matchedUserId: 'adm-1', status: 'PENDING', requestedPasswordHash: 'x'.repeat(60) }, (s) => s.approveReset('pr-1', ADMIN)],
    ['approveProfileChange', 'profileChangeRequest', { id: 'pf-1', userId: 'adm-1', status: 'PENDING', payload: { displayName: '新名字' } }, (s) => s.approveProfileChange('pf-1', 'adm-1')],
  ];

  it.each(CASES)('%s 审自己账号的申请 → 403 SELF_APPROVAL_FORBIDDEN', async (_label, table, row, act) => {
    const { prisma, service } = mkReview(row);

    expect(await reviewCode(act(service))).toMatchObject({ code: 'SELF_APPROVAL_FORBIDDEN' });
    expect(prisma[table].updateMany).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

// 评审修复（2026-12-15）：本人提交的申请本人可以撤回——此前拒绝口也拦自审，管理员自己提的改密／资料变更申请
// 只能等别的管理员来拒，忘带手机的时候连自己的忘记密码申请都关不掉。规范的口径是「不能批准」，撤回不是审批。
describe('本人可以撤回自己提交的申请', () => {
  type Act = (s: PasswordRequestsService, note?: string) => Promise<unknown>;
  /** 三个拒绝口，申请人都是审批人自己（adm-1）。末位：这个动作批完／拒完消不消提交待办（拒绝改密本来就不消） */
  type Withdraw = [string, string, { id: string } & Record<string, unknown>, Act, boolean];
  const WITHDRAWS: Withdraw[] = [
    ['rejectChange', 'passwordChangeRequest', { id: 'pc-1', userId: 'adm-1', status: 'PENDING' }, (s, note) => s.rejectChange('pc-1', 'adm-1', note), false],
    ['rejectReset', 'passwordResetRequest', { id: 'pr-1', matchedUserId: 'adm-1', status: 'PENDING' }, (s, note) => s.rejectReset('pr-1', ADMIN, note), true],
    ['rejectProfileChange', 'profileChangeRequest', { id: 'pf-1', userId: 'adm-1', status: 'PENDING' }, (s, note) => s.rejectProfileChange('pf-1', 'adm-1', note), true],
  ];
  const lastAuditDetails = (prisma: any) => prisma.auditLog.create.mock.calls.slice(-1)[0][0].data.details;

  it.each(WITHDRAWS)('%s：本人不填理由 → 申请关闭、备注「本人撤回」、不给自己发通知、留痕带 selfWithdrawn', async (_label, table, row, act, resolvesTodo) => {
    const notifications = notificationsOf();
    const { prisma, service } = mkReview(row, 'all', notifications);

    expect(await act(service)).toMatchObject({ id: row.id, status: 'REJECTED', decisionNote: '本人撤回' });
    expect(prisma[table].updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: row.id, status: 'PENDING' },
      data: expect.objectContaining({ status: 'REJECTED', decisionNote: '本人撤回' }),
    }));
    // 撤回不是审批：不给自己发「未通过」；本来会消的提交待办照常消解
    expect(notifications.create).not.toHaveBeenCalled();
    expect(prisma.notification.create).not.toHaveBeenCalled();
    if (resolvesTodo) expect(notifications.resolveActionable).toHaveBeenCalled();
    expect(lastAuditDetails(prisma)).toMatchObject({ requestId: row.id, selfWithdrawn: true });
  });

  it.each(WITHDRAWS)('%s：本人填了理由 → 理由原样保留，同样不给自己发通知', async (_label, table, row, act, _resolvesTodo) => {
    const notifications = notificationsOf();
    const { prisma, service } = mkReview(row, 'all', notifications);

    expect(await act(service, '提错了，重新提交')).toMatchObject({ id: row.id, status: 'REJECTED', decisionNote: '提错了，重新提交' });
    expect(prisma[table].updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ decisionNote: '提错了，重新提交' }),
    }));
    expect(notifications.create).not.toHaveBeenCalled();
    expect(lastAuditDetails(prisma)).toMatchObject({ requestId: row.id, selfWithdrawn: true });
  });

  it.each(WITHDRAWS)('%s：别的管理员拒绝 → 照旧通知申请人，留痕不带 selfWithdrawn', async (_label, _table, row, act, _resolvesTodo) => {
    const notifications = notificationsOf();
    const { prisma, service } = mkReview({ ...row, userId: 'u-1', matchedUserId: 'u-1' }, 'all', notifications);

    expect(await act(service)).toMatchObject({ id: row.id, status: 'REJECTED', decisionNote: null });

    // 拒绝重置本来就不通知申请人（另票），另两个照旧通知申请人
    const recipients = notifications.create.mock.calls.map((c: unknown[]) => (c[0] as { userId: string }).userId);
    expect(recipients).toEqual(_label === 'rejectReset' ? [] : ['u-1']);
    expect(lastAuditDetails(prisma)).not.toHaveProperty('selfWithdrawn');
  });
});

describe('六个审批动作都留审计', () => {
  const IN_COMPANY_SUPPLIER = { companyId: 'co-a', companyLinks: [] };
  const CASES: Array<[string, string, unknown, (s: PasswordRequestsService) => Promise<unknown>, string]> = [
    ['approveChange', 'PASSWORD_CHANGE_APPROVED', { id: 'pc-1', userId: 'u-1', status: 'PENDING', requestedPasswordHash: 'x'.repeat(60), requestedPasswordVault: null }, (s) => s.approveChange('pc-1', 'adm-1'), 'pc-1'],
    ['rejectChange', 'PASSWORD_CHANGE_REJECTED', { id: 'pc-1', userId: 'u-1', status: 'PENDING' }, (s) => s.rejectChange('pc-1', 'adm-1', '不用改'), 'pc-1'],
    // 供应商账号的重置走供应商入口（admin 在该入口不限公司）
    ['approveReset', 'PASSWORD_RESET_APPROVED', supplierResetRow(IN_COMPANY_SUPPLIER), (s) => s.approveReset('pr-1', ADMIN, 'supplier'), 'pr-1'],
    ['rejectReset', 'PASSWORD_RESET_REJECTED', supplierResetRow(IN_COMPANY_SUPPLIER), (s) => s.rejectReset('pr-1', ADMIN, '不批', 'supplier'), 'pr-1'],
    ['approveProfileChange', 'PROFILE_CHANGE_APPROVED', { id: 'pf-1', userId: 'u-1', status: 'PENDING', payload: { displayName: '新名字' } }, (s) => s.approveProfileChange('pf-1', 'adm-1'), 'pf-1'],
    ['rejectProfileChange', 'PROFILE_CHANGE_REJECTED', { id: 'pf-1', userId: 'u-1', status: 'PENDING' }, (s) => s.rejectProfileChange('pf-1', 'adm-1', '不批'), 'pf-1'],
  ];

  it.each(CASES)('%s → 写 %s（带申请号与审批人，不含口令）', async (_label, action, row, act, requestId) => {
    const { prisma, service } = mkReview(row);

    await act(service);

    const [args] = prisma.auditLog.create.mock.calls.slice(-1)[0];
    expect(args.data).toMatchObject({ userId: 'adm-1', action, details: { requestId } });
    expect(JSON.stringify(args.data.details)).not.toMatch(/password|hash|vault|口令|密码/i);
  });
});

/**
 * 口令副本归供应商与内部账号，专家账号不存（2026-12-21 用户裁定恢复）：提交与批准改密、忘记密码申请时
 * 副本随申请走；申请里不带副本（旧申请）时批准后把账号上的副本清空——留着的话改密窗口会把改之前的
 * 旧密码当成当前密码显示。12-15 审计整改（报告 P5-1）曾收窄成只给供应商。
 * 副本的密钥由这组用例自己给：不配时加密函数恒返回空，测不出「写了」。
 */
describe('口令副本：供应商与内部账号存、专家不存', () => {
  const INTERNAL = ['admin', 'leader', 'staff', 'bid_host'];
  const ORIGINAL_SECRET = process.env.PASSWORD_VIEW_SECRET;
  beforeAll(() => { process.env.PASSWORD_VIEW_SECRET = 'unit-test-view-secret'; });
  afterAll(() => {
    if (ORIGINAL_SECRET === undefined) delete process.env.PASSWORD_VIEW_SECRET;
    else process.env.PASSWORD_VIEW_SECRET = ORIGINAL_SECRET;
  });

  const mkChange = (role: string) => {
    const prisma = {
      $transaction: jest.fn().mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma)),
      user: {
        findUnique: jest.fn().mockResolvedValue({ passwordHash: hashSync('Old1234', 4), username: 'cgzx05', role, companyId: 'co1' }),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({}),
      },
      passwordChangeRequest: {
        // 提交时关掉旧申请：缺省一条都没关；批准时它是「仍是待审才改」的闸，用例自己改成 1
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockResolvedValue({ id: 'pc-1', status: 'PENDING', requestedAt: new Date() }),
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({ id: 'pc-1', status: 'APPROVED' }),
      },
      notification: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const service = new PasswordRequestsService(prisma as any, {} as any);
    return { prisma, service };
  };

  it.each(INTERNAL)('%s 账号提交改密申请 → 存口令副本', async (role) => {
    const { prisma, service } = mkChange(role);

    await service.submitChange('u1', 'Old1234', 'New12345');

    expect(decryptPasswordVault(prisma.passwordChangeRequest.create.mock.calls[0][0].data.requestedPasswordVault)).toBe('New12345');
  });

  it('专家账号提交改密申请 → 不存口令副本', async () => {
    const { prisma, service } = mkChange('bid_expert');

    await service.submitChange('u1', 'Old1234', 'New12345');

    expect(prisma.passwordChangeRequest.create.mock.calls[0][0].data).toMatchObject({ requestedPasswordVault: null });
  });

  it('供应商账号提交改密申请 → 存口令副本', async () => {
    const { prisma, service } = mkChange('supplier');

    await service.submitChange('u1', 'Old1234', 'New12345');

    expect(decryptPasswordVault(prisma.passwordChangeRequest.create.mock.calls[0][0].data.requestedPasswordVault)).toBe('New12345');
  });

  it.each(INTERNAL)('批准 %s 账号的改密申请 → 副本随申请更新', async (role) => {
    const { prisma, service } = mkChange(role);
    prisma.passwordChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    prisma.passwordChangeRequest.findUnique.mockResolvedValue({
      id: 'pc-1', userId: 'u1', status: 'PENDING',
      requestedPasswordHash: 'x'.repeat(60), requestedPasswordVault: encryptPasswordVault('New12345'), user: { role },
    });

    await service.approveChange('pc-1', 'adm-1');

    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ passwordHash: 'x'.repeat(60) });
    expect(decryptPasswordVault(prisma.user.update.mock.calls[0][0].data.passwordVault)).toBe('New12345');
  });

  it('批准专家账号的改密申请 → 口令副本置空', async () => {
    const { prisma, service } = mkChange('bid_expert');
    prisma.passwordChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    prisma.passwordChangeRequest.findUnique.mockResolvedValue({
      id: 'pc-1', userId: 'e1', status: 'PENDING',
      requestedPasswordHash: 'x'.repeat(60), requestedPasswordVault: encryptPasswordVault('New12345'), user: { role: 'bid_expert' },
    });

    await service.approveChange('pc-1', 'adm-1');

    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ passwordHash: 'x'.repeat(60), passwordVault: null });
  });

  it('批准供应商账号的改密申请 → 副本随新密码更新', async () => {
    const { prisma, service } = mkChange('supplier');
    prisma.passwordChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    prisma.passwordChangeRequest.findUnique.mockResolvedValue({
      id: 'pc-1', userId: 'sup1', status: 'PENDING',
      requestedPasswordHash: 'x'.repeat(60), requestedPasswordVault: encryptPasswordVault('New12345'), user: { role: 'supplier' },
    });

    await service.approveChange('pc-1', 'adm-1');

    expect(decryptPasswordVault(prisma.user.update.mock.calls[0][0].data.passwordVault)).toBe('New12345');
  });

  it.each([...INTERNAL, 'supplier'])('%s 账号的改密申请不带副本 → 批准时清空账号上的旧副本', async (role) => {
    // 12-17 之后提交的内部账号申请就是这种；不清的话改密窗口会把改之前的旧密码当成当前密码显示
    const { prisma, service } = mkChange(role);
    prisma.passwordChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    prisma.passwordChangeRequest.findUnique.mockResolvedValue({
      id: 'pc-1', userId: 'u1', status: 'PENDING',
      requestedPasswordHash: 'x'.repeat(60), requestedPasswordVault: null, user: { role },
    });

    await service.approveChange('pc-1', 'adm-1');

    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ passwordVault: null });
  });

  const submitResetFor = async (target: unknown) => {
    const { prisma, service } = mkReset({ users: [target] });
    await service.submitReset({ username: 'cgzx05', verificationCode: '123456', newPassword: 'New12345' });
    return prisma.passwordResetRequest.create.mock.calls[0][0].data;
  };

  it.each(INTERNAL)('%s 账号提交忘记密码申请 → 存口令副本', async (role) => {
    expect(decryptPasswordVault((await submitResetFor(resetTarget({ role }))).requestedPasswordVault)).toBe('New12345');
  });

  it('供应商账号提交忘记密码申请 → 存口令副本', async () => {
    const data = await submitResetFor(supplierTarget());

    expect(decryptPasswordVault(data.requestedPasswordVault)).toBe('New12345');
  });

  it.each(INTERNAL)('批准 %s 账号的忘记密码申请 → 副本随申请写入', async (role) => {
    const { prisma, service } = mkReview(supplierResetRow(null, {
      matchedUserId: 'u1', matchedUser: { role }, requestedPasswordVault: encryptPasswordVault('New12345'),
    }));

    await service.approveReset('pr-1', ADMIN);

    expect(decryptPasswordVault(prisma.user.update.mock.calls[0][0].data.passwordVault)).toBe('New12345');
  });

  it('批准专家账号的忘记密码申请 → 口令副本置空', async () => {
    const { prisma, service } = mkReview(supplierResetRow(null, {
      matchedUserId: 'e1', matchedUser: { role: 'bid_expert' }, requestedPasswordVault: encryptPasswordVault('New12345'),
    }));

    await service.approveReset('pr-1', ADMIN);

    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ passwordVault: null });
  });

  it('批准供应商账号的忘记密码申请 → 副本随新密码写入', async () => {
    const { prisma, service } = mkReview(supplierResetRow({ companyId: 'co-a', companyLinks: [] }, {
      requestedPasswordVault: encryptPasswordVault('New12345'),
    }));

    await service.approveReset('pr-1', ADMIN, 'supplier');

    expect(decryptPasswordVault(prisma.user.update.mock.calls[0][0].data.passwordVault)).toBe('New12345');
  });

  it.each([...INTERNAL, 'supplier'])('%s 账号的忘记密码申请不带副本 → 批准时清空账号上的旧副本', async (role) => {
    const isSupplier = role === 'supplier';
    const { prisma, service } = mkReview(supplierResetRow(
      isSupplier ? { companyId: 'co-a', companyLinks: [] } : null,
      isSupplier ? { requestedPasswordVault: null } : { matchedUserId: 'u1', matchedUser: { role }, requestedPasswordVault: null },
    ));

    await service.approveReset('pr-1', ADMIN, isSupplier ? 'supplier' : undefined);

    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ passwordVault: null });
  });
});

// ── 评审修复（2026-12-15）：审批口防重复处理 ──
// 六个审批动作此前都是「先查状态、后写终态」两步：两个审批人同刻各点一次，两次都过——批准改密／重置的，
// 账号被改两遍、申请人收两条通知、审计两条；一批准一拒绝的，终态落在后写的那个上，口令却已经换了。
// 现在终态写入带条件（仍是待审才改）当闸；批准类把生效动作放进同一个事务，没抢到闸账号不动。
describe('审批口防重复处理：终态写入带条件做闸', () => {
  const IN_COMPANY_SUPPLIER = { companyId: 'co-a', companyLinks: [] };
  type Act = (s: PasswordRequestsService) => Promise<unknown>;
  // 末位：这个动作批完／拒完通不通知申请人（拒绝重置目前不通知，另票）
  type Kind = 'approve' | 'reject';
  type Case = [string, string, string, { id: string } & Record<string, unknown>, Act, Kind, boolean];
  const CASES: Case[] = [
    ['approveChange', 'passwordChangeRequest', 'PASSWORD_CHANGE_APPROVED', { id: 'pc-1', userId: 'u-1', status: 'PENDING', requestedPasswordHash: 'x'.repeat(60), requestedPasswordVault: null }, (s) => s.approveChange('pc-1', 'adm-1'), 'approve', true],
    ['rejectChange', 'passwordChangeRequest', 'PASSWORD_CHANGE_REJECTED', { id: 'pc-1', userId: 'u-1', status: 'PENDING' }, (s) => s.rejectChange('pc-1', 'adm-1', '不用改'), 'reject', true],
    // 供应商账号的重置走供应商入口（admin 在该入口不限公司）
    ['approveReset', 'passwordResetRequest', 'PASSWORD_RESET_APPROVED', supplierResetRow(IN_COMPANY_SUPPLIER), (s) => s.approveReset('pr-1', ADMIN, 'supplier'), 'approve', true],
    ['rejectReset', 'passwordResetRequest', 'PASSWORD_RESET_REJECTED', supplierResetRow(IN_COMPANY_SUPPLIER), (s) => s.rejectReset('pr-1', ADMIN, '不批', 'supplier'), 'reject', false],
    ['approveProfileChange', 'profileChangeRequest', 'PROFILE_CHANGE_APPROVED', { id: 'pf-1', userId: 'u-1', status: 'PENDING', payload: { displayName: '新名字' } }, (s) => s.approveProfileChange('pf-1', 'adm-1'), 'approve', true],
    ['rejectProfileChange', 'profileChangeRequest', 'PROFILE_CHANGE_REJECTED', { id: 'pf-1', userId: 'u-1', status: 'PENDING' }, (s) => s.rejectProfileChange('pf-1', 'adm-1', '不批'), 'reject', true],
  ];
  const APPROVES = CASES.filter(([, , , , , kind]) => kind === 'approve');
  const REJECTS = CASES.filter(([, , , , , kind]) => kind === 'reject');

  it.each(CASES)('%s：闸没抢到（已被别人处理）→ ALREADY_REVIEWED，不改账号、不发通知、不落审计', async (_label, table, _action, row, act, _kind) => {
    const notifications = notificationsOf();
    const { prisma, service } = mkReview(row, 'all', notifications);
    prisma[table].updateMany.mockResolvedValue({ count: 0 });

    expect(await reviewCode(act(service))).toMatchObject({ code: 'ALREADY_REVIEWED' });

    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
    expect(notifications.resolveActionable).not.toHaveBeenCalled();
    expect(prisma.notification.create).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it.each(APPROVES)('%s：先抢到闸才改账号，两步落在同一个事务客户端上', async (_label, table, _action, row, act, _kind) => {
    const { prisma, service } = mkReview(row);
    // 事务客户端单独记调用：闸与生效动作都必须落在它上面，不从事务外面另写一遍
    const tx: any = {
      passwordChangeRequest: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      passwordResetRequest: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      profileChangeRequest: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      user: { update: jest.fn().mockResolvedValue({ username: 'cgzx05' }) },
    };
    prisma.$transaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));

    const result = await act(service);

    expect(result).toMatchObject({ id: row.id, status: 'APPROVED' });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx[table].updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: row.id, status: 'PENDING' } }));
    expect(tx.user.update).toHaveBeenCalledTimes(1);
    expect(tx[table].updateMany.mock.invocationCallOrder[0]).toBeLessThan(tx.user.update.mock.invocationCallOrder[0]);
    expect(prisma[table].updateMany).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    // 资料变更的回包另带账号名（留痕与提示用），取自事务里那一次更新
    if (table === 'profileChangeRequest') expect(result).toMatchObject({ username: 'cgzx05' });
  });

  it.each(APPROVES)('%s：生效动作出错 → 整个事务回滚（申请仍是待审），不通知、不留痕', async (_label, table, _action, row, act, _kind) => {
    const notifications = notificationsOf();
    const { prisma, service } = mkReview(row, 'all', notifications);
    const tx: any = { user: { update: jest.fn().mockRejectedValue(new Error('数据库连接中断')) } };
    tx[table] = { updateMany: jest.fn().mockResolvedValue({ count: 1 }) };
    prisma.$transaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));
    prisma.user.update.mockRejectedValue(new Error('数据库连接中断'));

    await expect(act(service)).rejects.toThrow('数据库连接中断');

    expect(notifications.create).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it.each(REJECTS)('%s：拒绝先过闸，之后的通知、消待办、留痕都排在它后面', async (_label, table, _action, row, act, _kind, notifies) => {
    const notifications = notificationsOf();
    const { prisma, service } = mkReview(row, 'all', notifications);

    expect(await act(service)).toMatchObject({ id: row.id, status: 'REJECTED' });

    // 此前拒绝是先通知申请人、后写终态：写终态时才发现已被别人批准，申请人却已经收到一条「被拒绝」
    const gateAt = prisma[table].updateMany.mock.invocationCallOrder[0];
    const firstCallsAfter = [notifications.create, notifications.resolveActionable, prisma.auditLog.create]
      .map((mock) => mock.mock.invocationCallOrder[0])
      .filter((at): at is number => typeof at === 'number');
    expect(firstCallsAfter.length).toBeGreaterThan(1);
    for (const at of firstCallsAfter) expect(gateAt).toBeLessThan(at);
    // 通知了申请人的那几个动作：确实通知了
    expect(notifications.create).toHaveBeenCalledTimes(notifies ? 1 : 0);
    // 拒绝只有一句条件更新，本身就是原子的，不开事务
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('批准重置的回包带账号名——工作台的成功提示靠它', async () => {
    const { service } = mkReview(supplierResetRow(IN_COMPANY_SUPPLIER));

    await expect(service.approveReset('pr-1', ADMIN, 'supplier')).resolves.toMatchObject({
      id: 'pr-1', status: 'APPROVED', reviewedById: 'adm-1', requestedUsername: '某供应商',
    });
  });

  it.each(CASES)('%s：抢到闸之后通知抛错 → 审批结果不变、审计照写、通知只发一次', async (_label, _table, action, row, act, _kind, notifies) => {
    const notifications = { create: jest.fn().mockRejectedValue(new Error('通知服务不可用')), resolveActionable: jest.fn().mockResolvedValue({ count: 1 }) };
    const { prisma, service } = mkReview(row, 'all', notifications);

    expect(await act(service)).toMatchObject({ id: row.id });

    if (notifies) {
      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(prisma.notification.create).not.toHaveBeenCalled(); // 不换通道重发
    }
    const [args] = prisma.auditLog.create.mock.calls.slice(-1)[0];
    expect(args.data).toMatchObject({ userId: 'adm-1', action, details: { requestId: row.id } });
  });
});

// ── 预留手机查重：资料变更的提交与批准（审计第 6 处评审修复）──
// 库里 User.phoneIdx 现在是普通索引（唯一化迁移推迟）——改手机号的申请靠应用层查重拦住重复。
describe('资料变更申请的手机查重', () => {
  const TAKEN_ON_SUBMIT = { error: '该手机号已被其他账号使用', code: 'PHONE_ALREADY_USED' };
  const TAKEN_ON_APPROVE = { error: '该手机号已被其他账号占用，无法通过这条申请，请驳回', code: 'PHONE_ALREADY_USED' };

  /** 提交：申请人现用手机 currentPhone（密封），查重命中的行是 taken */
  const mkSubmit = (taken: unknown = null, currentPhone: string | null = sealPii('13800138000')) => {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          displayName: '曾蕊', email: null, phone: currentPhone, officeLocation: null,
          company: null, departmentId: null, avatar: null, role: 'staff',
        }),
        findFirst: jest.fn().mockResolvedValue(taken),
        findMany: jest.fn().mockResolvedValue([{ id: 'adm1' }]),
      },
      profileChangeRequest: {
        findMany: jest.fn().mockResolvedValue([{ id: 'pf-old' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 'pf-1', status: 'PENDING', requestedAt: new Date() }),
      },
      notification: { create: jest.fn().mockResolvedValue({}) },
    };
    const service = new PasswordRequestsService(prisma as any, {} as any);
    return { prisma, submit: (payload: Record<string, string | null>) => service.submitProfileChange('u-1', payload) };
  };

  it('提交时手机号已被别的账号占用 → 409 PHONE_ALREADY_USED，不建申请，旧的待审申请没被关', async () => {
    const { prisma, submit } = mkSubmit({ id: 'u-other' });

    const err: any = await submit({ phone: '13900139000' }).catch((e: unknown) => e);

    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toEqual(TAKEN_ON_SUBMIT);
    expect(prisma.profileChangeRequest.updateMany).not.toHaveBeenCalled();
    expect(prisma.profileChangeRequest.create).not.toHaveBeenCalled();
    expect(prisma.notification.create).not.toHaveBeenCalled();
    // 按落库用的同一个盲索引查，排除申请人本人
    expect(prisma.user.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.user.findFirst.mock.calls[0][0].where).toMatchObject({ phoneIdx: blindIndexPii('13900139000'), id: { not: 'u-1' } });
  });

  it('手机号没人用 → 照常提交：先查重，再关旧申请、建新申请', async () => {
    const { prisma, submit } = mkSubmit(null);

    await expect(submit({ phone: '13900139000' })).resolves.toMatchObject({ id: 'pf-1', status: 'PENDING' });

    const firstCallOf = (m: { mock: { invocationCallOrder: number[] } }) => m.mock.invocationCallOrder[0];
    expect(firstCallOf(prisma.user.findFirst)).toBeLessThan(firstCallOf(prisma.profileChangeRequest.updateMany));
    expect(firstCallOf(prisma.profileChangeRequest.updateMany)).toBeLessThan(firstCallOf(prisma.profileChangeRequest.create));
  });

  it('申请里没有改手机 → 不查', async () => {
    const { prisma, submit } = mkSubmit({ id: 'u-other' });

    await expect(submit({ displayName: '曾蕊新' })).resolves.toMatchObject({ id: 'pf-1' });

    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  it('申请把手机清空 → 不查', async () => {
    const { prisma, submit } = mkSubmit({ id: 'u-other' });

    await expect(submit({ phone: null })).resolves.toMatchObject({ id: 'pf-1' });

    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  /** 批准：申请里带的 payload（手机号密封落库），查重命中的行是 taken */
  const mkApprovePhone = (taken: unknown = null, payload: Record<string, string | null> = { phone: sealPii('13900139000') }) => {
    const prisma = {
      // 交互式事务：回调拿到的就是同一个假库
      $transaction: jest.fn().mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma)),
      user: {
        findUnique: jest.fn().mockResolvedValue({ role: 'staff' }),
        findFirst: jest.fn().mockResolvedValue(taken),
        update: jest.fn().mockResolvedValue({ username: 'Swhi-CGZX-05' }),
      },
      profileChangeRequest: {
        findUnique: jest.fn().mockResolvedValue({ id: 'pf-1', userId: 'u1', status: 'PENDING', payload }),
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      notification: { create: jest.fn().mockResolvedValue({}), resolveActionable: jest.fn().mockResolvedValue({ count: 1 }) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const service = new PasswordRequestsService(prisma as any, {} as any, undefined, {} as any);
    return { prisma, approve: () => service.approveProfileChange('pf-1', 'adm-1') };
  };

  it('批准时手机号已被别的账号占用 → 409、闸没走、账号不动、不通知不留痕', async () => {
    const { prisma, approve } = mkApprovePhone({ id: 'u-other' });

    const err: any = await approve().catch((e: unknown) => e);

    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toEqual(TAKEN_ON_APPROVE);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.profileChangeRequest.updateMany).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.notification.create).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    // 按申请里密封的手机号拆封后算盲索引，排除申请人本人
    expect(prisma.user.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.user.findFirst.mock.calls[0][0].where).toMatchObject({ phoneIdx: blindIndexPii('13900139000'), id: { not: 'u1' } });
  });

  it('批准时手机号没人用 → 照常生效：查重排在闸之前', async () => {
    const { prisma, approve } = mkApprovePhone(null);

    await expect(approve()).resolves.toMatchObject({ username: 'Swhi-CGZX-05' });

    const firstCallOf = (m: { mock: { invocationCallOrder: number[] } }) => m.mock.invocationCallOrder[0];
    expect(firstCallOf(prisma.user.findFirst)).toBeLessThan(firstCallOf(prisma.profileChangeRequest.updateMany));
    expect(prisma.user.update.mock.calls[0][0].data.phoneIdx).toBe(blindIndexPii('13900139000'));
  });

  it('申请里没有手机 → 批准时不查', async () => {
    const { prisma, approve } = mkApprovePhone({ id: 'u-other' }, { displayName: '曾蕊新' });

    await expect(approve()).resolves.toMatchObject({ username: 'Swhi-CGZX-05' });

    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });
});
