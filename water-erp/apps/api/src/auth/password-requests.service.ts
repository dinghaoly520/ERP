import { Injectable, BadRequestException, ForbiddenException, NotFoundException, UnauthorizedException, Inject, forwardRef, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { compareSync, hashSync } from 'bcryptjs';
import { encryptPasswordVault } from './password-vault.util';
import { PrismaService } from '../prisma/prisma.service';
import { sealPii, openPii, openPiiForMask, blindIndexPii } from '../common/crypto/sm-field-crypto';
import { PASSWORD_PATTERN, PASSWORD_POLICY_MESSAGE } from '../common/validators/password-strength';
import { VerificationService } from '../verification/verification.service';
import { NotificationService } from '../notification/notification.service';
import { CompanyScopeService } from '../company/company-scope';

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
      data: { userId, requestedPasswordHash: hashSync(newPassword, 10), requestedPasswordVault: encryptPasswordVault(newPassword) ?? null },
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

  /** 忘记密码重置申请（登录页，匿名；2026-11-23 资格闸修订）：仅已入库供应商
   *  （Supplier.status=APPROVED）与内部账号可申请。审核中/退回/驳回/停用/黑名单/
   *  账号不存在统一 400 拒绝——不区分具体状态（审核进度不外泄，与登录侧防枚举同精神），
   *  不落库不通知；验证码核验保持在资格判定之前（探测须消耗实名短信+限流）。
   *  原先「未匹配也受理」的假成功路径废止（垃圾申请+全量 admin 通知根因）；存量
   *  unmatched 行仍可在 :3005 审批面查看/驳回（listPendingResets internal 口径保留）。 */
  async submitReset(username: string, applicantName: string, applicantContact: string, verificationCode: string, newPassword: string) {
    await this.verificationService.verifyRegistrationCode(applicantContact, verificationCode); // 验证按原文（Redis 键，不落库）
    const matched = await this.prisma.user.findFirst({
      where: { username, isActive: true },
      select: { id: true, passwordHash: true, role: true, supplier: { select: { status: true } } },
    });
    if (!matched || (matched.role === 'supplier' && matched.supplier?.status !== 'APPROVED')) {
      throw new BadRequestException({
        error: '未找到可申请密码重置的账号，请核对登录账号。供应商账号须已入库方可申请，如有疑问请联系采购中心。',
        code: 'RESET_NOT_ELIGIBLE',
      });
    }
    const sealedContact = sealPii(applicantContact) as string; // PII 国密密封落库（等保+密评）
    const normalized = hashSync(newPassword, 10);
    const created = await this.prisma.passwordResetRequest.create({
      data: {
        requestedUsername: username,
        applicantName,
        applicantContact: sealedContact,
        matchedUserId: matched.id,
        requestedPasswordHash: normalized,
        requestedPasswordVault: encryptPasswordVault(newPassword) ?? null,
      },
      // 匿名响应不返回 matchedUserId，避免用接口枚举真实账号。
      select: { id: true, status: true, requestedAt: true },
    });

    // 提交通知（2026-10-15 修复「提交后采购端未发现待审记录」）：此前提交侧零通知，
    // 审批入口又分裂（供应商账号→审批中心·密码重置；内部/未匹配→账号管理·安全审批），
    // 采购端无任何被动渠道知晓。通知失败不阻断提交（申请已落库）。
    try { await this.notifyResetReviewers(created.id, matched, username, applicantName); } catch { /* 不阻断 */ }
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

  /** 列表口径：supplier = 仅匹配到供应商账号的重置申请（:3005 供应商管理中心审批）；
   *  internal = 其余（含未匹配到账号的，留 :3005 账号管理·安全审批处理）。 */
  listPendingResets(scope: 'supplier' | 'internal' = 'internal') {
    const where =
      scope === 'supplier'
        ? { status: 'PENDING' as const, matchedUser: { is: { role: 'supplier' as const } } }
        : {
            status: 'PENDING' as const,
            OR: [{ matchedUser: { is: { role: { not: 'supplier' as const } } } }, { matchedUserId: null }],
          };
    return this.prisma.passwordResetRequest.findMany({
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
    }).then(rows => rows.map(r => ({
      ...r,
      // applicantContact 密文落库，审批操作必需明文（联系申请人发临时密码）——此处拆封；低频管理端
      applicantContact: openPii(r.applicantContact) ?? r.applicantContact,
      // matchedUser 同口径明文（2026-10-12 用户裁定）：审批人核对账号联系方式
      matchedUser: r.matchedUser ? { ...r.matchedUser, email: openPiiForMask(r.matchedUser.email), phone: openPiiForMask(r.matchedUser.phone) } : r.matchedUser,
    })));
  }

  /** 批准改密：新密码生效并吊销该账号全部 web 会话 */
  async approveChange(id: string, reviewerId: string) {
    const req = await this.prisma.passwordChangeRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException({ error: '申请不存在', code: 'NOT_FOUND' });
    if (req.status !== 'PENDING') throw new BadRequestException({ error: '该申请已处理', code: 'ALREADY_REVIEWED' });
    await this.prisma.user.update({
      where: { id: req.userId },
      data: {
        passwordHash: req.requestedPasswordHash,
        // 旧申请（无副本字段）不清空已有 vault；审批通过后保持「最新版可查看」
        ...(req.requestedPasswordVault ? { passwordVault: req.requestedPasswordVault } : {}),
        passwordChangedAt: new Date(), // R6 终审 P1-1：改密审批通过也须落戳（漏此路径 token_bid 旧会话残留 7 天）
        webSessionId: null,
        sessionMeta: Prisma.DbNull,
      },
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
    return this.prisma.passwordChangeRequest.update({
      where: { id },
      data: { status: 'APPROVED', reviewedAt: new Date(), approvedById: reviewerId },
      select: { id: true, status: true, reviewedAt: true },
    });
  }

  async rejectChange(id: string, reviewerId: string, note?: string) {
    const req = await this.prisma.passwordChangeRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException({ error: '申请不存在', code: 'NOT_FOUND' });
    if (req.status !== 'PENDING') throw new BadRequestException({ error: '该申请已处理', code: 'ALREADY_REVIEWED' });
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
    return this.prisma.passwordChangeRequest.update({
      where: { id },
      data: { status: 'REJECTED', decisionNote: note ?? null, reviewedAt: new Date(), approvedById: reviewerId },
      select: { id: true, status: true, reviewedAt: true, decisionNote: true },
    });
  }

  /** 供应商口径守卫：经供应商管理端审批的申请必须匹配到供应商账号，
   *  防止 staff 经 supplier 端点越权处理内部账号的重置申请。 */
  private async assertSupplierScope(id: string, scope?: 'supplier') {
    if (!scope) return null;
    const req = await this.prisma.passwordResetRequest.findUnique({
      where: { id },
      select: { matchedUser: { select: { role: true } } },
    });
    if (!req || req.matchedUser?.role !== 'supplier') {
      throw new ForbiddenException({ error: '该申请不属于供应商密码重置范围', code: 'NOT_SUPPLIER_REQUEST' });
    }
    return req;
  }

  /** 批准重置：按申请人填写的新密码更新账号，并吊销 web 会话 */
  async approveReset(id: string, reviewerId: string, scope?: 'supplier') {
    await this.assertSupplierScope(id, scope);
    const req = await this.prisma.passwordResetRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException({ error: '申请不存在', code: 'NOT_FOUND' });
    if (req.status !== 'PENDING') throw new BadRequestException({ error: '该申请已处理', code: 'ALREADY_REVIEWED' });
    if (!req.matchedUserId) {
      throw new BadRequestException({ error: '未匹配到有效账号，无法完成重置', code: 'NO_MATCHED_USER' });
    }
    if (!req.requestedPasswordHash) {
      throw new BadRequestException({ error: '未检测到有效的新密码，请提交完整申请', code: 'NO_REQUESTED_PASSWORD' });
    }
    await this.prisma.user.update({
      where: { id: req.matchedUserId },
      data: {
        passwordHash: req.requestedPasswordHash,
        ...(req.requestedPasswordVault ? { passwordVault: req.requestedPasswordVault } : {}),
        passwordChangedAt: new Date(), // R6-5①：全命名空间旧 token 立即失效
        webSessionId: null,
        sessionMeta: Prisma.DbNull,
      },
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
    const result = await this.prisma.passwordResetRequest.update({
      where: { id },
      data: { status: 'APPROVED', reviewedAt: new Date(), reviewedById: reviewerId },
      select: { id: true, status: true, reviewedById: true, reviewedAt: true },
    });
    // 办结联动（2026-11-23）：审批动作完成即消解本申请的提交待办——待办内容已实际完成，
    // 不再是待办。精确 link 按 requestId 消解（跨收件人一次办结）；存量通用 link 待办仅在
    // 已无其他 PENDING 申请时统一清理（防批量误消，2026-09-29 教训）。
    await this.resolveResetTodos(id);
    return result;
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

  async rejectReset(id: string, reviewerId: string, note?: string, scope?: 'supplier') {
    await this.assertSupplierScope(id, scope);
    const req = await this.prisma.passwordResetRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException({ error: '申请不存在', code: 'NOT_FOUND' });
    if (req.status !== 'PENDING') throw new BadRequestException({ error: '该申请已处理', code: 'ALREADY_REVIEWED' });
    const result = await this.prisma.passwordResetRequest.update({
      where: { id },
      data: { status: 'REJECTED', decisionNote: note ?? null, reviewedAt: new Date(), reviewedById: reviewerId },
      select: { id: true, status: true, reviewedAt: true, decisionNote: true },
    });
    // 办结联动（同 approve 口径）+ 拒绝留痕补齐（批准侧本亦无 audit，先补拒绝侧）
    await this.resolveResetTodos(id);
    await this.prisma.auditLog.create({
      data: {
        userId: reviewerId,
        action: 'PASSWORD_RESET_REJECTED',
        resourceType: '密码重置审批',
        resourceId: req.requestedUsername,
        details: { requestId: id, note: note ?? null },
      },
    }).catch(() => {});
    return result;
  }

  // ── 资料变更申请（2026-08-24）：个人中心所有资料修改一律走审批 ──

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

    const payload = (req.payload ?? {}) as Record<string, string | null>;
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
    const updated = await this.prisma.user.update({
      where: { id: req.userId },
      data,
      select: { username: true },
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

    return this.prisma.profileChangeRequest.update({
      where: { id },
      data: { status: 'APPROVED', reviewedAt: new Date(), reviewedById: reviewerId },
      select: { id: true, status: true, reviewedAt: true },
    }).then((result) => ({ ...result, username: updated.username }));
  }

  async rejectProfileChange(id: string, reviewerId: string, note?: string) {
    const req = await this.prisma.profileChangeRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException({ error: '申请不存在', code: 'NOT_FOUND' });
    if (req.status !== 'PENDING') throw new BadRequestException({ error: '该申请已处理', code: 'ALREADY_REVIEWED' });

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
        details: { requestId: id, reason: note ?? null },
      } }),
    ]);

    return this.prisma.profileChangeRequest.update({
      where: { id },
      data: { status: 'REJECTED', decisionNote: note ?? null, reviewedAt: new Date(), reviewedById: reviewerId },
      select: { id: true, status: true, reviewedAt: true, decisionNote: true },
    });
  }
}
