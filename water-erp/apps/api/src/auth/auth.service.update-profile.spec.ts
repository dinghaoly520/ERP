import { ConflictException, NotFoundException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { blindIndexPii, isSealedFieldSm, openPii } from '../common/crypto/sm-field-crypto';
import type { UpdateProfileDto } from './dto/update-profile.dto';

/**
 * 审计第 6 处 P5-3：`PATCH /auth/me` 的邮箱、手机走国密密封与盲索引，
 * 与账号管理编辑同口径（此前明文落库、不同步 phoneIdx）。
 */

const mk = (update: jest.Mock, phoneTaken: unknown = null) => {
  const prisma = {
    user: { update, findFirst: jest.fn().mockResolvedValue(phoneTaken) }, // findFirst=预留手机查重（默认没人占用）
    department: { findUnique: jest.fn() },
  };
  const service = new AuthService(prisma as any, {} as any, {} as any);
  return { service, prisma };
};
/** 模拟「库原样回显写入值」的更新桩 */
const echoUpdate = () =>
  jest.fn().mockImplementation(async (args: { data: Record<string, unknown> }) => ({ id: 'u1', ...args.data }));

const writtenData = (update: jest.Mock) => update.mock.calls[0][0].data;

describe('AuthService.updateProfile 手机与邮箱密封', () => {
  it('手机、邮箱以国密密文落库，手机同步盲索引，返回值拆封回明文', async () => {
    const update = echoUpdate();
    const { service } = mk(update);

    const result = await service.updateProfile('u1', { phone: '13800138000', email: 'zhangsan@example.com' } as UpdateProfileDto);

    const data = writtenData(update);
    expect(isSealedFieldSm(data.phone)).toBe(true);
    expect(isSealedFieldSm(data.email)).toBe(true);
    expect(openPii(data.phone)).toBe('13800138000');
    expect(openPii(data.email)).toBe('zhangsan@example.com');
    expect(data.phoneIdx).toBe(blindIndexPii('13800138000'));
    // 密文里不出现明文
    expect(String(data.phone)).not.toContain('13800138000');
    expect(String(data.email)).not.toContain('zhangsan');
    expect(result).toMatchObject({ phone: '13800138000', email: 'zhangsan@example.com' });
  });

  it.each([
    ['空串', ''],
    ['null', null],
  ])('手机传%s → 清空手机与盲索引', async (_label, phone) => {
    const update = echoUpdate();
    const { service } = mk(update);

    await service.updateProfile('u1', { phone } as UpdateProfileDto);

    expect(writtenData(update)).toMatchObject({ phone: null, phoneIdx: null });
  });

  it('邮箱传 null → 清空邮箱', async () => {
    const update = echoUpdate();
    const { service } = mk(update);

    await service.updateProfile('u1', { email: null } as UpdateProfileDto);

    expect(writtenData(update)).toMatchObject({ email: null });
    expect(writtenData(update)).not.toHaveProperty('phone');
    expect(writtenData(update)).not.toHaveProperty('phoneIdx');
  });

  it('含 * 的掩码回声视为未修改：不密封入库、不动盲索引（与账号管理编辑同口径）', async () => {
    const update = echoUpdate();
    const { service } = mk(update);

    await service.updateProfile('u1', { displayName: '陈主任', phone: '138****8000', email: 'z***@example.com' } as UpdateProfileDto);

    const data = writtenData(update);
    expect(data).toEqual({ displayName: '陈主任' });
  });

  it('只改显示名、库里是存量明文手机 → 原样返回不报错', async () => {
    const update = jest.fn().mockResolvedValue({ id: 'u1', displayName: '陈主任', phone: '13800138000', email: null });
    const { service } = mk(update);

    const result = await service.updateProfile('u1', { displayName: '陈主任' } as UpdateProfileDto);

    expect(writtenData(update)).toEqual({ displayName: '陈主任' });
    expect(result).toMatchObject({ phone: '13800138000', email: null });
  });
});

describe('AuthService.updateProfile 手机盲索引撞库', () => {
  it('手机已被其他账号占用（phoneIdx 唯一键 P2002）→ 409 PHONE_ALREADY_USED', async () => {
    const update = jest.fn().mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
    const { service } = mk(update);

    const err: unknown = await service.updateProfile('u1', { phone: '13900139000' } as UpdateProfileDto).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getStatus()).toBe(409);
    expect((err as ConflictException).getResponse()).toEqual({ error: '该手机号已被其他账号使用', code: 'PHONE_ALREADY_USED' });
  });

  it('没动手机时的唯一键冲突不冒充手机占用，原样抛出', async () => {
    const raw = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    const update = jest.fn().mockRejectedValue(raw);
    const { service } = mk(update);

    await expect(service.updateProfile('u1', { displayName: '陈主任' } as UpdateProfileDto)).rejects.toBe(raw);
    expect(raw).not.toBeInstanceOf(ConflictException);
  });
});

/**
 * 预留手机查重（审计第 6 处评审修复）：库里 User.phoneIdx 现在是普通索引（唯一化迁移推迟），
 * 上面的 P2002 那一道现在走不到——别的账号在用的手机号要靠落库前先查拦住（应用层软约束）。
 */
describe('AuthService.updateProfile 预留手机查重', () => {
  const TAKEN = { error: '该手机号已被其他账号使用', code: 'PHONE_ALREADY_USED' };

  it('手机已被别的账号占用 → 409 PHONE_ALREADY_USED，不写库', async () => {
    const update = echoUpdate();
    const { service } = mk(update, { id: 'u-other' });

    const err: unknown = await service.updateProfile('u1', { phone: '13900139000' } as UpdateProfileDto).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getStatus()).toBe(409);
    expect((err as ConflictException).getResponse()).toEqual(TAKEN);
    expect(update).not.toHaveBeenCalled();
  });

  // 2026-12-16 评审遗留小项：查重排在按名字建档之前
  it('同时填新公司名和别人的手机号 → 先查重 409，不按名字建出公司记录', async () => {
    const update = echoUpdate();
    const { service } = mk(update, { id: 'u-other' });
    const resolve = jest.fn().mockResolvedValue({ id: 'c9', name: '一家新公司' });
    (service as unknown as { companyScope: unknown }).companyScope = { resolveCompanyRecord: resolve };

    const err: unknown = await service.updateProfile('u1', { phone: '13900139000', company: '一家新公司' } as UpdateProfileDto).catch((e: unknown) => e);

    expect((err as ConflictException).getResponse()).toEqual(TAKEN);
    expect(resolve).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('护栏：部门不存在仍先回 404（只读校验的先后不变）', async () => {
    const update = echoUpdate();
    const { service, prisma } = mk(update);
    prisma.department.findUnique.mockResolvedValue(null);

    const err: unknown = await service.updateProfile('u1', { departmentId: 'no-dept', phone: '13900139000' } as UpdateProfileDto).catch((e: unknown) => e);

    expect((err as NotFoundException).getStatus()).toBe(404);
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  it('查重排除本人：只有自己用着这个号 → 放行', async () => {
    const update = echoUpdate();
    const { service, prisma } = mk(update);

    await service.updateProfile('u1', { phone: '13800138000' } as UpdateProfileDto);

    expect(prisma.user.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.user.findFirst.mock.calls[0][0].where).toMatchObject({
      phoneIdx: blindIndexPii('13800138000'), id: { not: 'u1' },
    });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['空串', ''],
    ['null', null],
  ])('手机传%s → 不查（本来就不写号）', async (_label, phone) => {
    const update = echoUpdate();
    const { service, prisma } = mk(update, { id: 'u-other' });

    await service.updateProfile('u1', { phone } as UpdateProfileDto);

    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('含 * 的掩码回声 → 不查', async () => {
    const update = echoUpdate();
    const { service, prisma } = mk(update, { id: 'u-other' });

    await service.updateProfile('u1', { phone: '138****8000' } as UpdateProfileDto);

    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
  });
});
