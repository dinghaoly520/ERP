import { ConflictException } from '@nestjs/common';
import type { SupplierStatus } from '@prisma/client';
import { blindIndexPii } from '../common/crypto/sm-field-crypto';
import type { PrismaService } from '../prisma/prisma.service';

/** 不占手机号的供应商：已驳回、已撤回的壳（账号还在，但不算在用这个号） */
const RELEASED_SUPPLIER_STATUSES: SupplierStatus[] = ['REJECTED', 'WITHDRAWN'];

/**
 * 预留手机查重（审计第 6 处评审修复）。`User.phoneIdx` 在库里是普通索引——`schema.prisma` 标了唯一，
 * 迁移 20261015120000 因存量一组重复值把唯一化推迟了——重复手机号靠应用层在落库前查（软约束：
 * 拦得住页面操作，拦不住同一瞬间并发写同一个号；根治是订正存量后加唯一索引）。
 *
 * 同一个手机号落在两个账号上，忘记密码的验证码就会发到别人手机上。五个写入口共用这一处：
 * 账号新增、账号编辑、`PATCH /auth/me`、资料变更提交、资料变更批准。
 *
 * - `phone` 传明文；按落库用的同一个字符串算盲索引（不去空格、不做格式归一），查的才是将要落库的那一个。
 * - `excludeUserId`：改自己资料时排除本人；不传或为空表示新增，谁占用都算。
 * - 没有供应商档案的账号也算占用；已撤回、已驳回的供应商壳不占号。
 * - 空手机号不查（清空手机不要求别人没在用）。
 */
export async function assertPhoneNotUsed(
  prisma: Pick<PrismaService, 'user'>,
  phone: string | null | undefined,
  excludeUserId?: string | null,
  message = '该手机号已被其他账号使用',
): Promise<void> {
  if (!phone?.trim()) return;
  const taken = await prisma.user.findFirst({
    where: {
      phoneIdx: blindIndexPii(phone),
      ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
      // 写成显式 OR：「没有供应商档案的账号算不算占用」不交给 isNot 的空值语义去猜
      OR: [{ supplier: null }, { supplier: { status: { notIn: RELEASED_SUPPLIER_STATUSES } } }],
    },
    select: { id: true },
  });
  if (taken) {
    throw new ConflictException({ error: message, code: 'PHONE_ALREADY_USED' });
  }
}
