import { ConflictException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { blindIndexPii } from '../common/crypto/sm-field-crypto';
import { stripComments } from '../../test/helpers/strip-comments';
import { assertPhoneNotUsed } from './phone-uniqueness.util';

/**
 * 预留手机查重（审计第 6 处评审修复·任务 5）：
 * 库里 User.phoneIdx 现在只是普通索引（唯一化迁移因存量重复推迟），重复手机号靠应用层查重拦。
 * 五个写入口共用这一处：账号新增、账号编辑、PATCH /auth/me、资料变更提交、资料变更批准。
 */
const mk = (taken: unknown = null) => ({ user: { findFirst: jest.fn().mockResolvedValue(taken) } });

const take = async (p: Promise<unknown>) => p.catch((e: unknown) => e);

describe('assertPhoneNotUsed：按落库用的同一个盲索引查别的账号', () => {
  it('手机号已被别的账号占用 → 409 PHONE_ALREADY_USED', async () => {
    const prisma = mk({ id: 'u-other' });

    const err: unknown = await take(assertPhoneNotUsed(prisma as any, '13800138000'));

    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getStatus()).toBe(409);
    expect((err as ConflictException).getResponse()).toEqual({
      error: '该手机号已被其他账号使用', code: 'PHONE_ALREADY_USED',
    });
  });

  it('调用处可以换一句提示（资料变更批准时指引「请驳回」）', async () => {
    const prisma = mk({ id: 'u-other' });

    const err: unknown = await take(assertPhoneNotUsed(prisma as any, '13800138000', undefined, '该手机号已被其他账号占用，无法通过这条申请，请驳回'));

    expect((err as ConflictException).getResponse()).toEqual({
      error: '该手机号已被其他账号占用，无法通过这条申请，请驳回', code: 'PHONE_ALREADY_USED',
    });
  });

  it('没有别的账号用这个号 → 放行', async () => {
    const prisma = mk(null);

    await expect(assertPhoneNotUsed(prisma as any, '13800138000')).resolves.toBeUndefined();
  });

  it('排除自己：只有自己用着这个号 → 放行；条件里写明「不是本人」', async () => {
    const prisma = mk(null);

    await assertPhoneNotUsed(prisma as any, '13800138000', 'u-1');

    expect(prisma.user.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.user.findFirst.mock.calls[0][0]).toEqual({
      where: {
        phoneIdx: blindIndexPii('13800138000'),
        id: { not: 'u-1' },
        OR: [{ supplier: null }, { supplier: { status: { notIn: ['REJECTED', 'WITHDRAWN'] } } }],
      },
      select: { id: true },
    });
  });

  it('不排除时只按盲索引与供应商状态查；写的是显式 OR，没有 isNot', async () => {
    const prisma = mk(null);

    await assertPhoneNotUsed(prisma as any, '13800138000');

    const args = prisma.user.findFirst.mock.calls[0][0];
    expect(args.where).toEqual({
      phoneIdx: blindIndexPii('13800138000'),
      // 没有供应商档案的账号也算占用（对上评审关注点 2）；已撤回、已驳回的供应商壳不占号
      OR: [{ supplier: null }, { supplier: { status: { notIn: ['REJECTED', 'WITHDRAWN'] } } }],
    });
    expect(JSON.stringify(args)).not.toContain('isNot');
  });

  it.each([
    ['空串', ''],
    ['null', null],
    ['undefined', undefined],
    ['只有空格', '   '],
  ])('空手机号（%s）不查', async (_label, phone) => {
    const prisma = mk({ id: 'u-other' });

    await expect(assertPhoneNotUsed(prisma as any, phone)).resolves.toBeUndefined();

    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  it('带空格的号码按原字符串算盲索引（不去空格、不做格式归一，与落库用的索引是同一个）', async () => {
    const prisma = mk(null);

    await assertPhoneNotUsed(prisma as any, ' 13800138000 ');

    const where = prisma.user.findFirst.mock.calls[0][0].where;
    expect(where.phoneIdx).toBe(blindIndexPii(' 13800138000 '));
    expect(where.phoneIdx).not.toBe(blindIndexPii('13800138000'));
  });

  it('查库出错原样抛出，不吞成「放行」', async () => {
    const raw = new Error('db down');
    const prisma = { user: { findFirst: jest.fn().mockRejectedValue(raw) } };

    await expect(assertPhoneNotUsed(prisma as any, '13800138000')).rejects.toBe(raw);
  });
});

describe('五个写入口都接了预留手机查重（读源码）', () => {
  const callSites = (file: string) => stripComments(readFileSync(join(__dirname, file), 'utf8')).split('assertPhoneNotUsed(').length - 1;

  it('账号管理：新增、编辑各一次', () => {
    expect(callSites('account-admin.controller.ts')).toBeGreaterThanOrEqual(2);
  });

  it('PATCH /auth/me 一次', () => {
    expect(callSites('auth.service.ts')).toBeGreaterThanOrEqual(1);
  });

  it('资料变更：提交、批准各一次', () => {
    expect(callSites('password-requests.service.ts')).toBeGreaterThanOrEqual(2);
  });
});
