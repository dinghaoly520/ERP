import { Injectable, BadRequestException, ForbiddenException, NotFoundException, UnauthorizedException, Inject, forwardRef, Optional, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { compareSync, hashSync } from 'bcryptjs';
import { encryptPasswordVaultFor } from './password-vault.util';
import { assertPhoneNotUsed } from './phone-uniqueness.util';
import { PrismaService } from '../prisma/prisma.service';
import { sealPii, openPii, openPiiForMask, blindIndexPii, isSealedFieldSm } from '../common/crypto/sm-field-crypto';
import { PASSWORD_PATTERN, PASSWORD_POLICY_MESSAGE } from '../common/validators/password-strength';
import { VerificationService } from '../verification/verification.service';
import { NotificationService } from '../notification/notification.service';
import { CompanyScopeService, NO_COMPANY, scopeCompanyIds } from '../company/company-scope';
import type { AuthenticatedUser } from './auth.types';
import { buildSupplierResetCompanyWhere, resetSupplierCompanySelect } from './supplier-reset-scope.util';

/** 发码口的对外响应——命中与否都是它（防账号枚举） */
const RESET_CODE_RESPONSE = {
  ok: true,
  message: '若账号可申请密码重置，验证码将发送至该账号的预留手机，请留意查收。',
} as const;

/** 提交口的统一失败——查无账号、不符合申请条件、没有预留手机、验证码不对都是它（防账号枚举） */
const RESET_CODE_FAILURE = {
  code: 'CODE_INVALID_OR_EXPIRED',
  error: '验证码无效或已过期，请核对登录账号后重新获取',
} as const;

/** 同名多角色账号的取用顺序：内部登录名是人自己选的，供应商账号名是企业全称或信用代码 */
const RESET_ROLE_PRIORITY = ['admin', 'leader', 'staff', 'bid_host', 'bid_expert', 'supplier'];

/** 能收到短信的手机号形态；存量座机等一律按没有预留手机处理 */
const MOBILE_PHONE_PATTERN = /^1\d{10}$/;

/** 忘记密码账号解析取用的列（发码与提交共用，保证两步命中同一账号） */
const RESET_TARGET_SELECT = {
  id: true,
  username: true,
  role: true,
  isActive: true,
  displayName: true,
  createdAt: true,
  phone: true,
  expertProfile: { select: { phone: true } },
  supplier: {
    select: {
      status: true,
      name: true,
      // 只认主联系人：额外联系人的手机不能用来重置账号
      contacts: { where: { isPrimary: true }, select: { phone: true }, take: 1 },
    },
  },
} satisfies Prisma.UserSelect;

type ResetTargetRow = Prisma.UserGetPayload<{ select: typeof RESET_TARGET_SELECT }>;

/** 可申请密码重置的账号及其预留手机 */
interface ResetTarget {
  id: string;
  username: string;
  role: string;
  displayName: string | null;
  supplierName: string | null;
  phone: string;
}

/** 提交重置申请的入参 */
export interface SubmitResetInput {
  username: string;
  verificationCode: string;
  newPassword: string;
  /** 可选；缺省取账号姓名（供应商取企业全称） */
  applicantName?: string;
}

/** 重置审批的审批人：公司视野按它算（AuthGuard 挂的是库内角色） */
export type ResetReviewer = Pick<AuthenticatedUser, 'sub' | 'role'>;

/** 审批单条重置申请时带出的申请行（含账号类型；供应商入口另带供应商归属） */
type ResetReviewRow = Prisma.PasswordResetRequestGetPayload<{
  include: { matchedUser: { select: { role: true } } };
}>;

const NO_COMPANY_ACCESS = {
  error: '暂时无法确认您的公司范围，请稍后重试或联系管理员',
  code: 'COMPANY_SCOPE_UNAVAILABLE',
} as const;

/**
 * 密码变更/重置申请（2026-08-21 补齐后端实现）：
 * 前端「密码审批」页面与个人中心改密、登录页忘记密码此前调用的端点一直没有后端
 * （404 Cannot GET）。模型早已存在（PasswordChangeRequest / PasswordResetRequest），
 * 本服务补齐「提交申请 → 管理员审批」闭环；批准改密/重置都会吊销 web 会话强制重登。
 */
@Injectable()
export class PasswordRequestsService {
  /** 资料字段中文名（通知摘要用，与前端 PROFILE_FIELD_LABELS 对齐） */
  static readonly PROFILE_FIELD_LABELS: Record<string, string> = {
    displayName: '姓名',
    email: '邮箱',
    phone: '手机',
    officeLocation: '办公位置',
    company: '公司',
    departmentId: '部门',
    avatar: '头像',
  };

  private readonly logger = new Logger(PasswordRequestsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly verificationService: VerificationService,
    // 资料变更通知（2026-09-22，走 NotificationService=含 WS 实时推送）；Optional 防测试环境
    @Optional() @Inject(forwardRef(() => NotificationService))
    private readonly notifications?: NotificationService,
    // 改公司全链路联动（2026-11-06 裁定）用：批准资料变更时把 company 解析成 companyId
    // 真归属；Optional 仅防测试直构，生产由 @Global CompanyScopeModule 提供
    @Optional() private readonly companyScope?: CompanyScopeService,
  ) {}

  // ── 用户端：提交申请 ──

  /** 登录用户提交改密申请（个人中心）：校验当前密码，新密码待管理员审批后生效 */
  async submitChange(userId: string, currentPassword: string, newPassword: string) {
    if (!PASSWORD_PATTERN.test(newPassword)) {
      // 2026-12-04 口令策略升级：≥8 位且大写/小写/数字/特殊字符 ≥3 类（shared 单源）
      throw new BadRequestException({ error: `新${PASSWORD_POLICY_MESSAGE}`, code: 'PASSWORD_WEAK' });
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { passwordHash: true, username: true, role: true, companyId: true },
    });
    if (!user?.passwordHash || !compareSync(currentPassword, user.passwordHash)) {
      throw new UnauthorizedException({ error: '当前密码不正确', code: 'CURRENT_PASSWORD_WRONG' });
    }
    if (compareSync(newPassword, user.passwordHash)) {
      throw new BadRequestException({ error: '新密码不能与当前密码相同', code: 'PASSWORD_UNCHANGED' });
    }
    // 同一用户已有待审批申请 → 覆盖式拒绝旧的，只保留最新一条
    await this.prisma.passwordChangeRequest.updateMany({
      where: { userId, status: 'PENDING' },
      data: { status: 'REJECTED', decisionNote: '已提交新的改密申请，本条自动关闭', reviewedAt: new Date() },
    });
    const created = await this.prisma.passwordChangeRequest.create({
      // 口令副本只给供应商账号（审计第 6 处 P5-2）：其余角色只存哈希
      data: { userId, requestedPasswordHash: hashSync(newPassword, 10), requestedPasswordVault: encryptPasswordVaultFor(user.role, newPassword) },
      select: { id: true, status: true, requestedAt: true },
    });
    // 提交通知（2026-10-22）：改密申请落账号管理·安全审批（admin），此前零通知——
    // 与忘记密码重置（2026-10-15 修复）不对称，审批人无被动触达。失败不阻断。
    try { await this.notifyChangeReviewers(user); } catch { /* 不阻断 */ }
    return created;
  }

  /** 改密申请提交通知：admin 全体（安全审批为 admin 职责页） */
  private async notifyChangeReviewers(user: { username: string; role: string; companyId: string | null }): Promise<void> {
    const admins = await this.prisma.user.findMany({ where: { role: 'admin', isActive: true }, select: { id: true } });
    const payload = {
      type: 'PASSWORD_CHANGE_PENDING',
      title: '密码修改申请待审批',
      content: `账号「${user.username}」提交了密码修改申请，请前往账号管理·安全审批处理。`,
      link: '/admin/accounts',
    };
    await Promise.allSettled(
      admins.map(({ id: userId }) =>
        this.notifications
          ? this.notifications.create({ userId, ...payload })
          : this.prisma.notification.create({ data: { userId, ...payload } }),
      ),
    );
  }

  // ── 忘记密码（登录页，匿名；审计第 6 处 P6-1）：验证码按账号绑定，发到账号预留手机 ──

  /**
   * 解析忘记密码的目标账号。发码与提交共用这一套，两步必然命中同一个账号。
   * 资格沿用 2026-11-23 口径（仅已入库供应商与内部账号可申请）；供应商另支持信用代码、
   * 企业全称（与登录同口径）。没有预留手机的账号不发码。
   */
  async resolveResetTarget(usernameInput: string): Promise<ResetTarget | null> {
    const username = (usernameInput ?? '').trim();
    if (!username) return null;
    const orderBy = [{ createdAt: 'asc' }, { id: 'asc' }] satisfies Prisma.UserOrderByWithRelationInput[];
    const candidates = await this.prisma.user.findMany({
      where: { username },
      select: RESET_TARGET_SELECT,
      orderBy,
    });
    let pool = candidates;
    // 供应商别名：按用户名没命中供应商角色时，按信用代码或企业全称反查（与登录同口径，2026-09-24）
    if (!candidates.some((u) => u.role === 'supplier')) {
      const alias = await this.prisma.supplier.findFirst({
        where: { OR: [{ creditCode: username }, { name: username }] },
        select: { userId: true },
      });
      if (alias) {
        const byAlias = await this.prisma.user.findMany({
          where: { id: alias.userId, role: 'supplier' },
          select: RESET_TARGET_SELECT,
          orderBy,
        });
        pool = [...candidates, ...byAlias];
      }
    }
    const target = pool
      .filter((u) => u.isActive && (u.role !== 'supplier' || u.supplier?.status === 'APPROVED'))
      // 表外角色排在最后；排序稳定，同优先级按建立先后
      .map((u) => {
        const rank = RESET_ROLE_PRIORITY.indexOf(u.role);
        return { u, rank: rank === -1 ? RESET_ROLE_PRIORITY.length : rank };
      })
      .sort((a, b) => a.rank - b.rank)[0]?.u;
    if (!target) return null;

    const phone = this.resolveReservedPhone(target);
    if (!phone) return null;
    return {
      id: target.id,
      username: target.username,
      role: target.role,
      displayName: target.displayName,
      supplierName: target.supplier?.name ?? null,
      phone,
    };
  }

  /** 预留手机取号：密封则拆封、存量明文直通；读不出来（坏密文、无对应密钥）按没有处理 */
  private openReservedPhone(stored: string | null | undefined): string | null {
    if (stored == null || stored === '') return null;
    try {
      return isSealedFieldSm(stored) ? openPii(stored) : stored;
    } catch {
      return null;
    }
  }

  /**
   * 重置申请留下的联系方式是不是账号的预留手机。升级前的申请由申请人自填号码收码、与账号无关——
   * 对得上才算经账号预留手机验证过；没匹配到账号、账号没有预留手机、拆不开的都算没有。
   */
  private verifiedOnReservedPhone(contact: string, reservedPhone: string | null | undefined): boolean {
    const left = this.openReservedPhone(contact)?.trim();
    return !!reservedPhone && !!left && left === reservedPhone;
  }

  /** 账号预留手机（与揭示端点同一顺序）：内部账号取账号手机；专家取专家档案手机，取不到回退账号手机；
   *  供应商取主联系人手机，取不到回退账号手机。不是手机号形态的一律不收。 */
  private resolveReservedPhone(user: ResetTargetRow): string | null {
    const ordered =
      user.role === 'bid_expert'
        ? [user.expertProfile?.phone, user.phone]
        : user.role === 'supplier'
          ? [user.supplier?.contacts[0]?.phone, user.phone]
          : [user.phone];
    for (const stored of ordered) {
      const phone = this.openReservedPhone(stored)?.trim();
      if (phone && MOBILE_PHONE_PATTERN.test(phone)) return phone;
    }
    return null;
  }

  /** 忘记密码第一步：向账号预留手机发验证码。命中与否对外是同一个响应，不命中不发短信。 */
  async requestResetCode(username: string): Promise<{ ok: boolean; message: string }> {
    const target = await this.resolveResetTarget(username);
    if (target) {
      // 不等短信网关回包：命中与否响应耗时一致，不被计时差异枚举账号。
      // 冷却中、超过当日上限不发短信，网关失败在后台回滚——对外都还是同一个响应。
      void this.verificationService
        .sendPasswordResetCode(target.id, target.phone)
        .catch((err: unknown) => {
          this.logger.error(`重置验证码发送失败（账号 ${target.id}）：${(err as Error)?.message ?? err}`);
        });
    }
    return { ...RESET_CODE_RESPONSE };
  }

  /**
   * 忘记密码第二步：提交重置申请。验证码按解析到的账号核销——只有拿到账号预留手机上的码才能提交，
   * 审批人不经手口令。查无账号、不符合申请条件、没有预留手机与验证码不对是同一个 400（防账号枚举）。
   * 存量未匹配到账号的申请仍可在 :3005 审批面查看/驳回（listPendingResets internal 口径保留）。
   */
  async submitReset(input: SubmitResetInput) {
    if (!PASSWORD_PATTERN.test(input.newPassword)) {
      throw new BadRequestException({ error: `新${PASSWORD_POLICY_MESSAGE}`, code: 'PASSWORD_WEAK' });
    }
    const target = await this.resolveResetTarget(input.username);
    if (!target) throw new BadRequestException(RESET_CODE_FAILURE);
    try {
      await this.verificationService.verifyPasswordResetCode(target.id, input.verificationCode);
    } catch (err) {
      // 验证码错、过期、次数用尽都归到同一句；缓存连接中断之类的故障照常抛出，不伪装成验证码错误
      if (err instanceof BadRequestException) throw new BadRequestException(RESET_CODE_FAILURE);
      throw err;
    }

    const applicantName = input.applicantName?.trim() || target.displayName?.trim() || target.supplierName || target.username;
    const sealedContact = sealPii(target.phone) as string; // 预留手机密文落库（等保+密评）
    const created = await this.prisma.passwordResetRequest.create({
      data: {
        requestedUsername: target.username,
        applicantName,
        applicantContact: sealedContact,
        matchedUserId: target.id,
        requestedPasswordHash: hashSync(input.newPassword, 10),
        requestedPasswordVault: encryptPasswordVaultFor(target.role, input.newPassword),
      },
      // 匿名响应不返回 matchedUserId，避免用接口枚举真实账号。
      select: { id: true, status: true, requestedAt: true },
    });

    // 提交通知（2026-10-15 修复「提交后采购端未发现待审记录」）：此前提交侧零通知，
    // 审批入口又分裂（供应商账号→审批中心·密码重置；内部/未匹配→账号管理·安全审批），
    // 采购端无任何被动渠道知晓。通知失败不阻断提交（申请已落库）。
    try { await this.notifyResetReviewers(created.id, target, target.username, applicantName); } catch { /* 不阻断 */ }
    return created;
  }

  /** 重置申请提交通知：供应商账号 → 归属公司审批人（无则 admin 兜底）；内部/未匹配 → admin 全体。
   *  link 携 requestId（2026-11-23 办结联动）：审批动作后按精确 link 消解本申请的待办。 */
  private async notifyResetReviewers(
    requestId: string,
    matched: { id: string; role: string } | null,
    username: string,
    applicantName: string,
  ): Promise<void> {
    let recipientIds: string[] = [];
    let title = '密码重置申请待审批';
    let content = `「${username}」的忘记密码重置申请已提交（申请人：${applicantName}），请前往账号管理·安全审批处理。`;
    let link = `/admin/accounts?tab=password&requestId=${requestId}`;

    if (matched?.role === 'supplier') {
      const sup = await this.prisma.supplier.findUnique({
        where: { userId: matched.id },
        select: { companyId: true },
      });
      if (sup?.companyId) {
        const approvers = await this.prisma.user.findMany({
          where: { role: { in: ['staff', 'leader'] }, isActive: true, companyId: sup.companyId },
          select: { id: true },
        });
        recipientIds = approvers.map((u) => u.id);
      }
      title = '供应商密码重置申请待审批';
      content = `「${username}」的忘记密码重置申请已提交（申请人：${applicantName}），请前往供应商审批中心·信息更新审批·密码重置处理。`;
      link = `/supplier/approval?requestId=${requestId}`;
    }

    if (recipientIds.length === 0) {
      const admins = await this.prisma.user.findMany({
        where: { role: 'admin', isActive: true },
        select: { id: true },
      });
      recipientIds = admins.map((u) => u.id);
    }

    await Promise.allSettled(
      recipientIds.map((userId) =>
        (this.notifications ? this.notifications.create({
          userId,
          type: 'PASSWORD_RESET_PENDING',
          title,
          content,
          link,
        }) : this.prisma.notification.create({
          data: { userId, type: 'PASSWORD_RESET_PENDING', title, content, link },
        })),
      ),
    );
  }

  // ── 管理端：审批 ──

  listPendingChanges() {
    return this.prisma.passwordChangeRequest.findMany({
      where: { status: 'PENDING' },
      orderBy: { requestedAt: 'asc' },
      select: {
        id: true,
        status: true,
        requestedAt: true,
        decisionNote: true,
        user: {
          select: { id: true, username: true, displayName: true, email: true, phone: true, role: true, company: true },
        },
      },
    }).then(rows => rows.map(r => ({
      ...r,
      // 审批场景明文出口（2026-10-12 用户裁定）：审批人须核对/联系申请人，掩码不便；
      // 存储仍密封，浏览类展示才走掩码+点击揭示留痕
      user: r.user ? { ...r.user, email: openPiiForMask(r.user.email), phone: openPiiForMask(r.user.phone) } : r.user,
    })));
  }

  /** 列表口径：supplier = 仅匹配到供应商账号的重置申请（:3005 供应商管理中心审批）——
   *  非 admin 只列本公司供应商的（主归属，或已通过/已停用的公司关联），条件与审批角标同源；
   *  internal = 其余（含未匹配到账号的，留 :3005 账号管理·安全审批处理）。 */
  async listPendingResets(scope: 'supplier' | 'internal' = 'internal', reviewer?: ResetReviewer) {
    const companyIds = scope === 'supplier' && reviewer?.role !== 'admin'
      ? await this.resolveReviewerCompanyIds(reviewer)
      : null;
    const where: Prisma.PasswordResetRequestWhereInput =
      scope === 'supplier'
        ? { status: 'PENDING' as const, ...buildSupplierResetCompanyWhere(companyIds) }
        : {
            status: 'PENDING' as const,
            OR: [{ matchedUser: { is: { role: { not: 'supplier' as const } } } }, { matchedUserId: null }],
          };
    const rows = await this.prisma.passwordResetRequest.findMany({
      where,
      orderBy: { requestedAt: 'asc' },
      select: {
        id: true,
        requestedUsername: true,
        applicantName: true,
        applicantContact: true,
        status: true,
        requestedAt: true,
        decisionNote: true,
        matchedUser: {
          select: { id: true, username: true, displayName: true, email: true, phone: true, role: true, company: true },
        },
      },
    });
    // 申请留下的手机与账号当前的预留手机一致，才算经账号预留手机验证过：2026-12-15 起提交的申请恒如此
    // （验证码按账号发到预留手机、按账号核销）。升级前的申请验证码发在申请人自己填的号码上，对不上就在
    // 列表里标出来——审批的人先核实申请人身份（存量未审申请照常可审，规范 §3.6-1）
    const matchedIds = [...new Set(rows.flatMap((r) => (r.matchedUser ? [r.matchedUser.id] : [])))];
    const accounts = matchedIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: matchedIds } }, select: RESET_TARGET_SELECT })
      : [];
    const reservedPhoneOf = new Map(accounts.map((u) => [u.id, this.resolveReservedPhone(u)] as const));
    return rows.map((r) => ({
      ...r,
      reservedPhoneVerified: this.verifiedOnReservedPhone(r.applicantContact, r.matchedUser ? reservedPhoneOf.get(r.matchedUser.id) : null),
      // applicantContact 密文落库，审批人核对账号联系方式要明文——此处拆封。密封上线前的老申请是明文，
      // 宽容拆封（与下面账号联系方式的口径一致：一行老数据不该让整张列表报错）；低频管理端
      applicantContact: openPiiForMask(r.applicantContact) ?? r.applicantContact,
      // matchedUser 同口径明文（2026-10-12 用户裁定）：审批人核对账号联系方式
      matchedUser: r.matchedUser ? { ...r.matchedUser, email: openPiiForMask(r.matchedUser.email), phone: openPiiForMask(r.matchedUser.phone) } : r.matchedUser,
    }));
  }

  /** 审批人不能批准自己账号的申请（审计第 6 处：此前 admin 可给自己提重置、再自己批掉）。
   *  只拦批准——本人撤回自己提交的申请走拒绝口，不在此列（2026-12-15 评审修复）。 */
  private assertNotSelfApproval(targetUserId: string | null | undefined, reviewerId: string) {
    if (targetUserId && targetUserId === reviewerId) {
      throw new ForbiddenException({ error: '不能审批自己账号的申请，请由其他管理员处理', code: 'SELF_APPROVAL_FORBIDDEN' });
    }
  }

  /** 非 admin 审批人的公司视野；公司视野服务未接入时一律按无权处理（不放行全部） */
  private async resolveReviewerCompanyIds(reviewer: ResetReviewer | undefined): Promise<string[]> {
    if (!this.companyScope) throw new ForbiddenException(NO_COMPANY_ACCESS);
    const visible = await this.companyScope.resolveScope(reviewer);
    return scopeCompanyIds(visible) ?? [NO_COMPANY];
  }

  /**
   * 重置审批的口径守卫（两个入口对称），顺带取回申请行，后面不再重复查：
   *  - 供应商入口（scope='supplier'）：必须匹配到供应商账号，且该供应商在审批人公司视野内——
   *    主归属，或已通过/已停用的公司关联（口径同 SupplierScopeGuard）；admin 不限公司；
   *    非 admin 拿不到公司视野一律不放行。
   *  - 管理端入口：供应商账号的重置申请归供应商审批中心，这里不收。
   */
  private async assertResetReviewable(id: string, scope: 'supplier' | undefined, reviewer: ResetReviewer): Promise<ResetReviewRow | null> {
    if (!scope) {
      const req = await this.prisma.passwordResetRequest.findUnique({
        where: { id },
        include: { matchedUser: { select: { role: true } } },
      });
      if (req?.matchedUser?.role === 'supplier') {
        throw new ForbiddenException({ error: '供应商账号的密码重置申请请到供应商审批中心处理', code: 'NOT_INTERNAL_REQUEST' });
      }
      return req;
    }

    const companyIds = reviewer.role === 'admin' ? null : await this.resolveReviewerCompanyIds(reviewer);
    const req = (await this.prisma.passwordResetRequest.findUnique({
      where: { id },
      include: {
        matchedUser: {
          select: {
            role: true,
            supplier: companyIds ? { select: resetSupplierCompanySelect(companyIds) } : false,
          },
        },
      },
    })) as (Omit<ResetReviewRow, 'matchedUser'> & {
      matchedUser: {
        role: string;
        supplier?: { companyId: string | null; companyLinks: unknown[] } | null;
      } | null;
    }) | null;
    if (!req || req.matchedUser?.role !== 'supplier') {
      throw new ForbiddenException({ error: '该申请不属于供应商密码重置范围', code: 'NOT_SUPPLIER_REQUEST' });
    }
    if (companyIds) {
      const supplier = req.matchedUser.supplier;
      const inScope = !!supplier && (
        (supplier.companyId !== null && companyIds.includes(supplier.companyId)) ||
        supplier.companyLinks.length > 0 // 查询已按公司集与关联状态筛过，查到即在本公司视野内
      );
      if (!inScope) {
        throw new ForbiddenException({ error: '该供应商不属于本公司，无权处理其密码重置申请', code: 'COMPANY_SCOPE_FORBIDDEN' });
      }
    }
    return req;
  }

  /** 审批留痕：资源落账号名（查不到时落账号 id）；写失败不阻断审批 */
  private async writeReviewAudit(input: {
    reviewerId: string;
    action: string;
    resourceType: string;
    targetUserId: string | null | undefined;
    fallbackResource: string;
    details: Prisma.InputJsonValue;
  }) {
    try {
      const target = input.targetUserId
        ? await this.prisma.user.findUnique({ where: { id: input.targetUserId }, select: { username: true } })
        : null;
      await this.prisma.auditLog.create({
        data: {
          userId: input.reviewerId,
          action: input.action,
          resourceType: input.resourceType,
          resourceId: target?.username ?? input.fallbackResource,
          details: input.details,
        },
      });
    } catch { /* 留痕失败不阻断审批 */ }
  }

  /**
   * 审批闸（2026-12-15 评审修复）：终态写入带条件——仍是待审才改。没改到行＝已被别的审批人处理，回 400 已处理。
   * 此前六个审批动作都是「先查状态、后写终态」两步，两个审批人同刻各点一次两次都过：批准改密／重置的，
   * 账号被改两遍、申请人收两条通知、审计两条；一批准一拒绝的，终态落在后写的那个上，口令却已经换了。
   */
  private async claimReview(claim: () => Promise<{ count: number }>) {
    const { count } = await claim();
    if (count === 0) throw new BadRequestException({ error: '该申请已处理', code: 'ALREADY_REVIEWED' });
  }

  /** 批准改密：新密码生效并吊销该账号全部 web 会话 */
  async approveChange(id: string, reviewerId: string) {
    // 带出申请人角色：口令副本只给供应商账号
    const req = await this.prisma.passwordChangeRequest.findUnique({
      where: { id },
      include: { user: { select: { role: true } } },
    });
    if (!req) throw new NotFoundException({ error: '申请不存在', code: 'NOT_FOUND' });
    if (req.status !== 'PENDING') throw new BadRequestException({ error: '该申请已处理', code: 'ALREADY_REVIEWED' });
    this.assertNotSelfApproval(req.userId, reviewerId);

    // 生效动作与终态写入在同一个事务里：没抢到闸账号不动；生效出错，终态跟着回滚（申请仍是待审，可以重试）
    const reviewedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await this.claimReview(() => tx.passwordChangeRequest.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'APPROVED', reviewedAt, approvedById: reviewerId },
      }));
      await tx.user.update({
        where: { id: req.userId },
        data: {
          passwordHash: req.requestedPasswordHash,
          // 口令副本只给供应商账号：供应商随申请里的副本更新（旧申请没有副本时不动已有的）；
          // 其余角色显式置空——发版前的申请带着副本，批准时不能原样落回去
          ...(req.user?.role === 'supplier'
            ? (req.requestedPasswordVault ? { passwordVault: req.requestedPasswordVault } : {})
            : { passwordVault: null }),
          passwordChangedAt: new Date(), // R6 终审 P1-1：改密审批通过也须落戳（漏此路径 token_bid 旧会话残留 7 天）
          webSessionId: null,
          sessionMeta: Prisma.DbNull,
        },
      });
    });
    // 通知申请人审批结果（与资料变更审批对齐；通知失败不阻塞审批）
    try {
      await (this.notifications ? this.notifications.create({
          userId: req.userId,
          type: 'PASSWORD_CHANGE_REVIEWED',
          title: '密码修改已通过',
          content: '您的密码修改申请已由管理员审核通过，新密码已生效；当前登录已失效，请使用新密码重新登录。',
          link: '/profile?edit=1', // 落地即打开基本资料编辑弹窗
        }) : this.prisma.notification.create({ data: {
          userId: req.userId,
          type: 'PASSWORD_CHANGE_REVIEWED',
          title: '密码修改已通过',
          content: '您的密码修改申请已由管理员审核通过，新密码已生效；当前登录已失效，请使用新密码重新登录。',
          link: '/profile?edit=1', // 落地即打开基本资料编辑弹窗
        } })).catch(() => {});
    } catch { /* 通知失败不阻塞审批 */ }
    await this.writeReviewAudit({
      reviewerId, action: 'PASSWORD_CHANGE_APPROVED', resourceType: '密码修改审批',
      targetUserId: req.userId, fallbackResource: req.userId, details: { requestId: id },
    });
    return { id, status: 'APPROVED' as const, reviewedAt };
  }

  async rejectChange(id: string, reviewerId: string, note?: string) {
    const req = await this.prisma.passwordChangeRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException({ error: '申请不存在', code: 'NOT_FOUND' });
    if (req.status !== 'PENDING') throw new BadRequestException({ error: '该申请已处理', code: 'ALREADY_REVIEWED' });
    // 本人撤回（2026-12-15 评审修复）：规范只禁止自批，撤回不是审批——自己提的申请自己能关掉。
    // 不填理由时备注落「本人撤回」；不给自己发「未通过」；留痕多一项 selfWithdrawn
    const self = req.userId === reviewerId;
    const decisionNote = note ?? (self ? PasswordRequestsService.SELF_WITHDRAW_NOTE : null);
    // 先过闸再通知：此前先通知、后写终态——写的时候才发现已被别人批准，申请人却已经收到一条「被拒绝」
    const reviewedAt = new Date();
    await this.claimReview(() => this.prisma.passwordChangeRequest.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'REJECTED', decisionNote, reviewedAt, approvedById: reviewerId },
    }));
    if (!self) {
      // 拒绝必须让申请人知晓，否则个人中心永远停在「等待审批」
      try {
        await (this.notifications ? this.notifications.create({
            userId: req.userId,
            type: 'PASSWORD_CHANGE_REVIEWED',
            title: '密码修改未通过',
            content: `您的密码修改申请被拒绝${note ? `：${note}` : ''}，原密码继续有效。`,
            link: '/profile?edit=1', // 落地即打开基本资料编辑弹窗
          }) : this.prisma.notification.create({ data: {
            userId: req.userId,
            type: 'PASSWORD_CHANGE_REVIEWED',
            title: '密码修改未通过',
            content: `您的密码修改申请被拒绝${note ? `：${note}` : ''}，原密码继续有效。`,
            link: '/profile?edit=1', // 落地即打开基本资料编辑弹窗
          } })).catch(() => {});
      } catch { /* 通知失败不阻塞审批 */ }
    }
    await this.writeReviewAudit({
      reviewerId, action: 'PASSWORD_CHANGE_REJECTED', resourceType: '密码修改审批',
      targetUserId: req.userId, fallbackResource: req.userId,
      details: { requestId: id, reason: decisionNote, ...(self ? { selfWithdrawn: true } : {}) },
    });
    return { id, status: 'REJECTED' as const, reviewedAt, decisionNote };
  }

  /** 批准重置：按申请人填写的新密码更新账号，并吊销 web 会话 */
  async approveReset(id: string, reviewer: ResetReviewer, scope?: 'supplier') {
    const req = await this.assertResetReviewable(id, scope, reviewer);
    if (!req) throw new NotFoundException({ error: '申请不存在', code: 'NOT_FOUND' });
    if (req.status !== 'PENDING') throw new BadRequestException({ error: '该申请已处理', code: 'ALREADY_REVIEWED' });
    this.assertNotSelfApproval(req.matchedUserId, reviewer.sub);
    if (!req.matchedUserId) {
      throw new BadRequestException({ error: '未匹配到有效账号，无法完成重置', code: 'NO_MATCHED_USER' });
    }
    // 下面两项在事务回调里用：先取成常量，回调里才留得住「非空」的收窄
    const targetUserId = req.matchedUserId;
    const requestedPasswordHash = req.requestedPasswordHash;
    if (!requestedPasswordHash) {
      throw new BadRequestException({ error: '未检测到有效的新密码，请提交完整申请', code: 'NO_REQUESTED_PASSWORD' });
    }
    // 生效动作与终态写入在同一个事务里（口径同批准改密）
    const reviewedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await this.claimReview(() => tx.passwordResetRequest.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'APPROVED', reviewedAt, reviewedById: reviewer.sub },
      }));
      await tx.user.update({
        where: { id: targetUserId },
        data: {
          passwordHash: requestedPasswordHash,
          // 口令副本只给供应商账号（审批守卫已带出账号角色），口径同批准改密
          ...(req.matchedUser?.role === 'supplier'
            ? (req.requestedPasswordVault ? { passwordVault: req.requestedPasswordVault } : {})
            : { passwordVault: null }),
          passwordChangedAt: new Date(), // R6-5①：全命名空间旧 token 立即失效
          webSessionId: null,
          sessionMeta: Prisma.DbNull,
        },
      });
    });
    try {
      await (this.notifications ? this.notifications.create({
          userId: req.matchedUserId,
          type: 'PASSWORD_RESET_APPROVED',
          title: '忘记密码申请已通过',
          content: '您的忘记密码申请已通过审核，管理员已将密码按你提交内容重置；请尽快登录并再次修改。',
          link: '/profile?edit=1', // 落地即打开基本资料编辑弹窗
        }) : this.prisma.notification.create({ data: {
          userId: req.matchedUserId,
          type: 'PASSWORD_RESET_APPROVED',
          title: '忘记密码申请已通过',
          content: '您的忘记密码申请已通过审核，管理员已将密码按你提交内容重置；请尽快登录并再次修改。',
          link: '/profile?edit=1', // 落地即打开基本资料编辑弹窗
        } })).catch(() => {});
    } catch {
      // 通知失败不阻塞审批
    }
    await this.writeReviewAudit({
      reviewerId: reviewer.sub, action: 'PASSWORD_RESET_APPROVED', resourceType: '密码重置审批',
      targetUserId: req.matchedUserId, fallbackResource: req.requestedUsername, details: { requestId: id },
    });
    // 办结联动（2026-11-23）：审批动作完成即消解本申请的提交待办——待办内容已实际完成，
    // 不再是待办。精确 link 按 requestId 消解（跨收件人一次办结）；存量通用 link 待办仅在
    // 已无其他 PENDING 申请时统一清理（防批量误消，2026-09-29 教训）。
    await this.resolveResetTodos(id);
    // 回包带账号名：工作台的成功提示靠它（此前接口不回这一项，提示里显示成 undefined）
    return { id, status: 'APPROVED' as const, reviewedById: reviewer.sub, reviewedAt, requestedUsername: req.requestedUsername };
  }

  /** 消解密码重置申请的提交待办：两条精确 link（供应商件/内部件两种创建形态）+ 存量通用
   *  link 兜底（仅当已无其他 PENDING 申请）。消解失败不阻断审批结果。 */
  private async resolveResetTodos(id: string) {
    const legacyResetCleanup =
      (await this.prisma.passwordResetRequest.count({ where: { status: 'PENDING', id: { not: id } } })) === 0;
    await Promise.allSettled([
      this.notifications?.resolveActionable('PASSWORD_RESET_PENDING', `/supplier/approval?requestId=${id}`),
      this.notifications?.resolveActionable('PASSWORD_RESET_PENDING', `/admin/accounts?tab=password&requestId=${id}`),
      ...(legacyResetCleanup ? [
        this.notifications?.resolveActionable('PASSWORD_RESET_PENDING', '/supplier/approval'),
        this.notifications?.resolveActionable('PASSWORD_RESET_PENDING', '/admin/accounts'),
      ] : []),
    ]);
  }

  async rejectReset(id: string, reviewer: ResetReviewer, note?: string, scope?: 'supplier') {
    const req = await this.assertResetReviewable(id, scope, reviewer);
    if (!req) throw new NotFoundException({ error: '申请不存在', code: 'NOT_FOUND' });
    if (req.status !== 'PENDING') throw new BadRequestException({ error: '该申请已处理', code: 'ALREADY_REVIEWED' });
    // 本人撤回（口径同拒绝改密）：没匹配到账号的申请不算本人
    const self = req.matchedUserId === reviewer.sub;
    const decisionNote = note ?? (self ? PasswordRequestsService.SELF_WITHDRAW_NOTE : null);
    const reviewedAt = new Date();
    await this.claimReview(() => this.prisma.passwordResetRequest.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'REJECTED', decisionNote, reviewedAt, reviewedById: reviewer.sub },
    }));
    // 办结联动（同 approve 口径）+ 拒绝留痕（批准侧此前无审计，两个动作现在同口径）
    await this.resolveResetTodos(id);
    await this.writeReviewAudit({
      reviewerId: reviewer.sub, action: 'PASSWORD_RESET_REJECTED', resourceType: '密码重置审批',
      targetUserId: req.matchedUserId, fallbackResource: req.requestedUsername,
      details: { requestId: id, note: decisionNote, ...(self ? { selfWithdrawn: true } : {}) },
    });
    return { id, status: 'REJECTED' as const, reviewedAt, decisionNote };
  }

  // ── 资料变更申请（2026-08-24）：个人中心所有资料修改一律走审批 ──

  /** 本人撤回自己提交的申请、又没填理由时落进备注的那一句（工作台撤回按钮也带这一句） */
  private static readonly SELF_WITHDRAW_NOTE = '本人撤回';

  /** 批准资料变更时手机号已被占用的一句话：申请还是待审，审批人该做的是驳回 */
  private static readonly PHONE_TAKEN_ON_APPROVE = '该手机号已被其他账号占用，无法通过这条申请，请驳回';

  /** payload 允许修改的字段白名单（与个人中心表单一致） */
  private static readonly PROFILE_FIELDS = [
    'displayName', 'email', 'phone', 'officeLocation', 'company', 'departmentId', 'avatar',
  ] as const;

  /** 登录用户提交资料变更申请：校验字段白名单、与当前值确有差异，重复提交自动关闭旧申请 */
  async submitProfileChange(userId: string, payload: Record<string, string | null>) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        displayName: true, email: true, phone: true, officeLocation: true,
        company: true, departmentId: true, avatar: true,
        role: true, // 2026-09-26 审批分流：供应商申请人 → 归属公司管理账号；管理端申请人 → admin
      },
    });
    if (!user) throw new NotFoundException({ error: '账号不存在', code: 'NOT_FOUND' });

    // 只保留白名单内、且与当前值不同的字段。
    // PII（email/phone）列已国密密封——比对须拆封，否则恒判「有变化」；
    // 且 payload 中的 PII 值密封落库（Json 列，等保+密评），审批应用端对称拆封。
    const changes: Record<string, string | null> = {};
    for (const field of PasswordRequestsService.PROFILE_FIELDS) {
      if (!(field in payload)) continue;
      const next = payload[field];
      const rawCurrent = user[field as 'email'] ?? '';
      const current = field === 'email' || field === 'phone' ? (openPiiForMask(rawCurrent as string | null) ?? '') : (rawCurrent as string);
      const differs = (next ?? '') !== current;
      if (differs) {
        changes[field] = field === 'email' || field === 'phone' ? (next == null ? null : sealPii(next) as string) : next;
      }
    }
    if (Object.keys(changes).length === 0) {
      throw new BadRequestException({ error: '资料没有发生变化', code: 'NO_CHANGES' });
    }
    if (changes.displayName !== undefined && !changes.displayName?.trim()) {
      throw new BadRequestException({ error: '姓名不能为空', code: 'NAME_REQUIRED' });
    }

    // 手机号查重（审计第 6 处评审修复）：库里 phoneIdx 是普通索引，改手机号的申请在这里拦重复。
    // 排除申请人本人；排在自动关闭旧申请之前——被拦下时旧的待审申请原样留着
    if (changes.phone) await assertPhoneNotUsed(this.prisma, payload.phone as string, userId);

    // 自动关闭旧申请前先取 id——关闭后按其精确 link 消音待办（三审 P1-B）：
    // 精确消音体系下这些旧待办不再被任何 approve/reject 命中（审批人只见新申请），
    // 不消音将叠加"单条已读拒写"语义成为所有审批人永久红色待办
    const stalePending = await this.prisma.profileChangeRequest.findMany({
      where: { userId, status: 'PENDING' },
      select: { id: true },
    });
    await this.prisma.profileChangeRequest.updateMany({
      where: { userId, status: 'PENDING' },
      data: { status: 'REJECTED', decisionNote: '已提交新的资料变更申请，本条自动关闭', reviewedAt: new Date() },
    });
    await Promise.allSettled(
      stalePending.map((old) =>
        this.notifications?.resolveActionable(
          'PROFILE_CHANGE_PENDING',
          `/admin/accounts?tab=password&section=profile&requestId=${old.id}`,
        ),
      ),
    );
    const created = await this.prisma.profileChangeRequest.create({
      data: { userId, payload: changes },
      select: { id: true, status: true, requestedAt: true },
    });

    // 2026-09-22：资料变更必须通知审批人（此前静默无感知不合理）
    // 2026-09-26 分流（用户裁定）：供应商申请人 → 其归属公司管理账号（leader+staff，无人回退 admin）；
    // 管理端申请人 → 平台 admin（admin 只管管理端账号的注册与修改）
    // 2026-11-24 用户裁定（审计第 6 处）：三类申请一律只有 admin 能审（端点 @Roles('admin')）——
    // 上面这条分流只决定通知发给谁，不再是审批权依据；收件人维持不变。
    const applicantIsSupplier = user.role === 'supplier';
    let approverIds: string[] = [];
    if (applicantIsSupplier) {
      const supplierRow = await this.prisma.supplier.findUnique({ where: { userId }, select: { companyId: true } }).catch(() => null);
      if (supplierRow?.companyId) {
        const companyApprovers = await this.prisma.user.findMany({
          where: { role: { in: ['leader', 'staff'] }, isActive: true, companyId: supplierRow.companyId },
          select: { id: true },
        });
        approverIds = companyApprovers.map(u => u.id);
      }
      if (approverIds.length === 0) {
        approverIds = (await this.prisma.user.findMany({ where: { role: 'admin', isActive: true }, select: { id: true } })).map(u => u.id);
      }
    } else {
      approverIds = (await this.prisma.user.findMany({ where: { role: 'admin', isActive: true }, select: { id: true } })).map(u => u.id);
    }
    const summary = Object.keys(changes)
      // 词表兜底「资料信息」——存量/未知字段永不以裸英文字段名（departmentId 等）进通知
      .map((f) => PasswordRequestsService.PROFILE_FIELD_LABELS[f] ?? '资料信息')
      .join('、');
    for (const a of approverIds.map(id => ({ id }))) {
      const body = {
        userId: a.id,
        type: 'PROFILE_CHANGE_PENDING',
        title: '资料变更待审批',
        content: `「${user.displayName}」提交了资料变更（${summary}），请前往账号管理审批。`,
        // 带 requestId：审批时按精确 link 消音本申请的待办（2026-09-29——此前通用 link
        // 使审批 1 条会批量消音全部待审待办，其余申请漏审）；处理窗也据此直达本申请
        link: `/admin/accounts?tab=password&section=profile&requestId=${created.id}`,
      };
      // NotificationService.create = 落库 + WS 实时推送（右下角弹窗）；降级 prisma 直建
      await (this.notifications
        ? this.notifications.create(body)
        : this.prisma.notification.create({ data: body })
      ).catch(() => { /* 通知失败不阻塞申请 */ });
    }

    return created;
  }

  listPendingProfileChanges() {
    return this.prisma.profileChangeRequest.findMany({
      where: { status: 'PENDING' },
      orderBy: { requestedAt: 'asc' },
      select: {
        id: true,
        payload: true, // email/phone 值密封落库——出口拆封明文（审批核对需要）
        status: true,
        requestedAt: true,
        decisionNote: true,
        user: {
          // 当前值 = 旧值对照（批准前用户资料未变）；department 关系用于把裸 cuid 翻译成部门名
          select: {
            id: true, username: true, displayName: true, email: true, phone: true,
            officeLocation: true, company: true, departmentId: true, avatar: true, role: true,
            department: { select: { id: true, name: true } },
          },
        },
      },
    }).then(rows => rows.map(r => {
      // 审批场景明文出口（2026-10-12 用户裁定）：审批人须逐字段核对旧值/新值，
      // 掩码使「138****5678 → 139****1234」无从判断真实变更；存储仍密封
      const payload = { ...((r.payload ?? {}) as Record<string, string | null>) };
      if (typeof payload.email === 'string' && payload.email) payload.email = openPiiForMask(payload.email);
      if (typeof payload.phone === 'string' && payload.phone) payload.phone = openPiiForMask(payload.phone);
      return {
        ...r,
        payload,
        user: r.user ? { ...r.user, email: openPiiForMask(r.user.email), phone: openPiiForMask(r.user.phone) } : r.user,
      };
    }));
  }

  /** 批准资料变更：白名单字段应用到 User（null = 清除），并通知申请人 */
  async approveProfileChange(id: string, reviewerId: string) {
    const req = await this.prisma.profileChangeRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException({ error: '申请不存在', code: 'NOT_FOUND' });
    if (req.status !== 'PENDING') throw new BadRequestException({ error: '该申请已处理', code: 'ALREADY_REVIEWED' });
    this.assertNotSelfApproval(req.userId, reviewerId);

    const payload = (req.payload ?? {}) as Record<string, string | null>;
    // 手机号查重（审计第 6 处评审修复）：提交时查过一次，落库前再查——提交之后可能被别的账号占住。
    // 排除申请人本人；排在闸之前，被拦下时申请仍是待审，审批人只能驳回
    if (payload.phone) {
      await assertPhoneNotUsed(this.prisma, openPii(payload.phone), req.userId, PasswordRequestsService.PHONE_TAKEN_ON_APPROVE);
    }

    const data: Record<string, string | null> = {};
    for (const field of PasswordRequestsService.PROFILE_FIELDS) {
      if (field in payload) data[field] = payload[field]; // PII（email/phone）payload 已密封，原样应用
    }
    if ('phone' in payload) {
      data.phoneIdx = payload.phone ? blindIndexPii(openPii(payload.phone)) : null; // 盲索引同步（null=清除）
    }
    // 改公司全链路联动（2026-11-06 用户裁定）：company 不止是显示名——User.companyId 是
    // 数据隔离/项目编号段/归属快照的真归属。内部账号批准改公司须解析成对写入
    // （company 文本 + companyId 外键），只写字符串会名实分离（编号段仍按旧公司发）。
    // 供应商例外：其公司身份由 SupplierCompanyLink 多归属与资质变更流程管辖，
    // profile 的 company 仅作展示名，不联动外键。
    if ('company' in payload && this.companyScope) {
      const role = (await this.prisma.user.findUnique({
        where: { id: req.userId },
        select: { role: true },
      }))?.role;
      if (role && role !== 'supplier') {
        if (payload.company) {
          const rec = await this.companyScope.resolveCompanyRecord(payload.company);
          data.company = rec.name;
          data.companyId = rec.id;
        } else {
          data.company = null;
          data.companyId = null;
        }
      }
    }
    // 终态写入与资料生效在同一个事务里（审批闸见 claimReview）：没抢到闸资料不动；生效出错终态跟着回滚
    const reviewedAt = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      await this.claimReview(() => tx.profileChangeRequest.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'APPROVED', reviewedAt, reviewedById: reviewerId },
      }));
      return tx.user.update({
        where: { id: req.userId },
        data,
        select: { username: true },
      });
    });

    // 通知申请人审批结果
    try {
      await (this.notifications ? this.notifications.create({
          userId: req.userId,
          type: 'PROFILE_CHANGE_REVIEWED',
          title: '资料变更已通过',
          content: '您的资料修改申请已由管理员审核通过，新资料已生效。',
          link: '/profile?edit=1', // 落地即打开基本资料编辑弹窗
        }) : this.prisma.notification.create({ data: {
          userId: req.userId,
          type: 'PROFILE_CHANGE_REVIEWED',
          title: '资料变更已通过',
          content: '您的资料修改申请已由管理员审核通过，新资料已生效。',
          link: '/profile?edit=1', // 落地即打开基本资料编辑弹窗
        } })).catch(() => {});
    } catch { /* 通知失败不阻塞审批 */ }

    // 2026-09-26 五段状态：审批人待办消音 + 操作留痕（操作历史/已办结果依据）。2026-09-29
    // 精确消音：按 requestId 精确 link 只消本申请待办——此前按通用 link 批量 resolve 会把
    // 所有审批人的全部待审一并消音（漏审风险）；存量无 requestId 旧待办仅在已无待审申请时统一
    // 清理。三审 P1-A：计数须排除本申请（仍 PENDING 恒 ≥1 会让兜底清理成死码、旧待办永久卡红）。
      const legacyCleanup =
      (await this.prisma.profileChangeRequest.count({ where: { status: 'PENDING', id: { not: id } } })) === 0;
    await Promise.allSettled([
      this.notifications?.resolveActionable('PROFILE_CHANGE_PENDING', `/admin/accounts?tab=password&section=profile&requestId=${id}`),
      ...(legacyCleanup ? [
        this.notifications?.resolveActionable('PROFILE_CHANGE_PENDING', '/admin/accounts?tab=password&section=profile'),
        this.notifications?.resolveActionable('PROFILE_CHANGE_PENDING', '/admin/accounts'),
      ] : []),
      this.prisma.auditLog.create({ data: {
        userId: reviewerId, action: 'PROFILE_CHANGE_APPROVED',
        resourceType: '资料变更审批', resourceId: updated.username,
        details: { requestId: id, fields: Object.keys(payload) },
      } }),
    ]);

    return { id, status: 'APPROVED' as const, reviewedAt, username: updated.username };
  }

  async rejectProfileChange(id: string, reviewerId: string, note?: string) {
    const req = await this.prisma.profileChangeRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException({ error: '申请不存在', code: 'NOT_FOUND' });
    if (req.status !== 'PENDING') throw new BadRequestException({ error: '该申请已处理', code: 'ALREADY_REVIEWED' });
    // 本人撤回（口径同拒绝改密）：不填理由时备注落「本人撤回」，不给自己发「未通过」，留痕带 selfWithdrawn
    const self = req.userId === reviewerId;
    const decisionNote = note ?? (self ? PasswordRequestsService.SELF_WITHDRAW_NOTE : null);

    // 先过闸再通知（口径同拒绝改密）：已被别人批准的申请，不能再给申请人发一条「被拒绝」
    const reviewedAt = new Date();
    await this.claimReview(() => this.prisma.profileChangeRequest.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'REJECTED', decisionNote, reviewedAt, reviewedById: reviewerId },
    }));

    if (!self) {
      try {
        await (this.notifications ? this.notifications.create({
            userId: req.userId,
            type: 'PROFILE_CHANGE_REVIEWED',
            title: '资料变更未通过',
            content: `您的资料修改申请被拒绝${note ? `：${note}` : ''}，当前资料保持不变。`,
            link: '/profile?edit=1', // 落地即打开基本资料编辑弹窗
          }) : this.prisma.notification.create({ data: {
            userId: req.userId,
            type: 'PROFILE_CHANGE_REVIEWED',
            title: '资料变更未通过',
            content: `您的资料修改申请被拒绝${note ? `：${note}` : ''}，当前资料保持不变。`,
            link: '/profile?edit=1', // 落地即打开基本资料编辑弹窗
          } })).catch(() => {});
      } catch { /* 通知失败不阻塞审批 */ }
    }

    // 2026-09-26 五段状态：审批人待办消音 + 操作留痕；2026-09-29 按 requestId 精确消音（同 approve 口径）
    const reqUser = await this.prisma.user.findUnique({ where: { id: req.userId }, select: { username: true } }).catch(() => null);
    const legacyCleanupR =
      (await this.prisma.profileChangeRequest.count({ where: { status: 'PENDING', id: { not: id } } })) === 0; // 同 approve：排除自身
    await Promise.allSettled([
      this.notifications?.resolveActionable('PROFILE_CHANGE_PENDING', `/admin/accounts?tab=password&section=profile&requestId=${id}`),
      ...(legacyCleanupR ? [
        this.notifications?.resolveActionable('PROFILE_CHANGE_PENDING', '/admin/accounts?tab=password&section=profile'),
        this.notifications?.resolveActionable('PROFILE_CHANGE_PENDING', '/admin/accounts'),
      ] : []),
      this.prisma.auditLog.create({ data: {
        userId: reviewerId, action: 'PROFILE_CHANGE_REJECTED',
        resourceType: '资料变更审批', resourceId: reqUser?.username ?? req.userId,
        details: { requestId: id, reason: decisionNote, ...(self ? { selfWithdrawn: true } : {}) },
      } }),
    ]);

    return { id, status: 'REJECTED' as const, reviewedAt, decisionNote };
  }
}
