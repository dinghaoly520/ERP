import { Controller, Post, Get, Patch, Body, Query, Param, Res, Req, HttpCode, HttpStatus, UnauthorizedException, BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ApiTags, ApiOperation, ApiCookieAuth } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { AuthService } from './auth.service';
import { LoginDto, MobileSendCodeDto, MobileLoginDto, MobilePasswordLoginDto } from './dto/login.dto';
import { ExpertPairingClaimDto } from '../expert/dto/expert-pairing.dto';
import { RegisterDto } from './dto/register.dto';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AnyRole } from '../common/decorators/any-role.decorator';
import { CurrentUser } from './current-user.decorator';
import type { AuthenticatedUser } from './auth.types';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { PrismaService } from '../prisma/prisma.service';
import { getClientIp } from '../common/client-ip.util';
import { buildSessionMeta } from '../common/session-device.util';
import { cookieNameForPortal, portalForRole, portalFromRequest, tokenFromRequest, LEGACY_COOKIE } from './portal-cookie';
import { checkPortRole } from './port-roles';
import { ROLE_PORTAL } from '@water-erp/config';
import { normalizeCompanyName } from '../company/company-scope';
import { ExpertPairingRegistry } from './expert-pairing.registry';
import { SESSION_IDLE_TIMEOUT_MS, parseIdleMs } from './session-idle-timeout';

const IS_PRODUCTION = process.env.NODE_ENV === 'production';

// secure 仅 production 生效（dev/e2e http 可登录）；path 固定 '/'，登出 clearCookie 须同 opts。
// domain 默认不设（host-only）——RFC 6265 不分端口，localhost 各门户端口天然共享，指定
// 'localhost' 会拒 IP 访问；生产 *.scsfjt.com 必设 COOKIE_DOMAIN=.scsfjt.com（跨子域 cookie 是
// :3006 分流写 token_bid、WS 带凭据的前提）。登出引用同一常量镜像一致。
const COOKIE_DOMAIN = process.env.COOKIE_DOMAIN?.trim() || undefined;

const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: IS_PRODUCTION,
  domain: COOKIE_DOMAIN,
  path: '/',
  maxAge: 7 * 24 * 3600 * 1000,
};

@ApiTags('认证')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly pairingRegistry: ExpertPairingRegistry,
  ) {}

  @Post('register')
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({ summary: '注册新用户（需管理员审核）' })
  async register(@Body() dto: RegisterDto) {
    const result = await this.authService.register(dto);
    // 注册后返回 { pending: true }，不签发 token、不设 cookie —— 管理员审核通过后才能登录
    return result;
  }

  @Get('companies')
  @Public()
  @ApiOperation({ summary: '已知公司列表（注册下拉建议，取公司主数据）' })
  async companies() {
    // 2026-08-20 起改查 Company 主数据表（数据隔离的归属单位），新公司注册时自动建档。
    // 返回保持纯名称数组——注册 datalist 直接回填，须与 normalizeCompanyName（company-scope.ts，
    // 2026-11-06 自 auth.service 移入）的对齐键一致。
    const rows = await this.prisma.company.findMany({
      select: { name: true },
      orderBy: { name: 'asc' },
    });
    return rows.map(r => r.name);
  }

  @Get('companies/options')
  @Public()
  @ApiOperation({ summary: '公司选项（编号和名称，供应商注册选择归属公司用）' })
  async companyOptions() {
    return this.prisma.company.findMany({
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
  }

  @Get('department-options')
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @ApiOperation({ summary: '部门选项（注册下拉建议，按公司名过滤本公司部门）' })
  async departmentOptions(@Query('company') company: string | undefined) {
    // 注册弹窗（未登录）部门联想下拉：按公司名取该公司部门清单。公司名归一化与注册
    // resolveCompanyRecord 同源（normalizeCompanyName）——「四川水发建设」等手输变体
    // 也能命中规范全称。公开只读仅回名称；未命中公司/空参回空表（不泄露存在性）。
    const raw = (company ?? '').trim();
    if (!raw) return [];
    const known = (await this.prisma.company.findMany({ select: { name: true } })).map((c) => c.name);
    const rec = await this.prisma.company.findUnique({
      where: { name: normalizeCompanyName(raw, known) },
      select: { id: true },
    });
    if (!rec) return [];
    return this.prisma.department.findMany({
      where: { companyId: rec.id },
      select: { id: true, name: true, code: true },
      orderBy: { name: 'asc' },
    });
  }

  @Post('users/:id/approve')
  @Roles('admin', 'leader')
  @ApiOperation({ summary: '审核通过注册用户（可覆盖申请权限）' })
  async approveUser(
    @Param('id') id: string,
    @Body() dto: { role?: 'management' | 'office' },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.authService.approveUser(id, { id: user.sub, name: user.username }, dto?.role);
  }

  @Post('users/:id/reject')
  @Roles('admin', 'leader')
  @ApiOperation({ summary: '拒绝注册用户' })
  async rejectUser(
    @Param('id') id: string,
    @Body() body: { note?: string },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.authService.rejectUser(id, { id: user.sub, name: user.username }, body?.note);
  }

  @Get('registration-reviews')
  @Roles('admin', 'leader')
  @ApiOperation({ summary: '注册审核历史（只读）' })
  async registrationReviews() {
    return this.authService.listRegistrationReviews();
  }

  @Get('pending-registrations')
  @Roles('admin', 'leader')
  @ApiOperation({ summary: '待审核注册用户列表' })
  async pendingRegistrations() {
    return this.authService.listPendingRegistrations();
  }

  @Post('login')
  @Public()
  @HttpCode(HttpStatus.OK)
  // 限流 env 可调（默认 10/min）：单设备登录 e2e（test/setup-throttle.ts）需连续多次登录
  @Throttle({ default: { limit: Number(process.env.THROTTLE_LOGIN_LIMIT ?? 10), ttl: Number(process.env.THROTTLE_TTL_MS ?? 60000) } })
  @ApiOperation({ summary: '用户登录' })
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const requestPortal = portalFromRequest(req);
    let result = await this.authService.login(dto, requestPortal);
    if (!result) throw new UnauthorizedException('用户名或密码错误');
    // 待审核/停用账号：密码正确但不可登录，返回专用码供前端引导「查询审核进度」。
    // pending 变体为字面量 pending:true，用 'pending' in result 判别即可让 TS 正确收窄类型。
    if ('pending' in result) {
      // ACCOUNT_PENDING：待审核/停用；TEMPORARY_EXPIRED：临时供应商邀请码有效期已过；
      // ACCOUNT_FROZEN：管理员冻结
      const msg =
        result.code === 'TEMPORARY_EXPIRED' ? '临时供应商有效期已过，请联系采购中心'
        : result.code === 'TEMP_ACCOUNT_EXPIRED' ? '临时账号未生效或已随项目结束失效（项目归档/流标后不再可用），请联系采购中心'
        : result.code === 'ACCOUNT_FROZEN' ? '该账号已被冻结，请联系管理员'
        : result.code === 'ACCOUNT_RETIRED' ? '该专家已退库停用，如需恢复请联系管理单位'
        : result.code === 'EXPERT_DISABLED' ? '该专家已被停用，如需恢复请联系管理单位'
        : result.code === 'EXPERT_INACTIVE' ? '该专家账号未启用，请联系管理单位'
        : result.code === 'ACCOUNT_DISABLED' ? '该供应商已被停用，如有疑问请联系采购中心'
        : result.code === 'ACCOUNT_BLACKLISTED' ? '该供应商已被列入黑名单，如有疑问请联系采购中心'
        : result.code === 'SUPPLIER_REJECTED' ? '注册申请未通过审核，可在注册页修改资料后重新提交'
        : result.code === 'SUPPLIER_RETURNED' ? '注册资料已退回补正，请在注册页完成补正后重新提交'
        : '账号待审核，尚未激活';
      throw new UnauthorizedException({ error: msg, code: result.code });
    }

    // L3 端口-角色强绑定：角色不允许在当前端口登录 → 403
    const roleCheck = checkPortRole(result.role, requestPortal);
    if (roleCheck) {
      throw new ForbiddenException({ error: roleCheck, code: 'PORT_ROLE_MISMATCH' });
    }

    let cookiePortal = portalForRole(result.role) || portalFromRequest(req);

    // :3006 登录分流：非 bid_expert 角色都写 token_bid（跳 :3007）
    // bid_expert 写 token_expert（留在 :3006）
    if (requestPortal === 'expert' && result.role !== 'bid_expert') {
      cookiePortal = 'bid';
    }

    // X-P1-01（2026-09-29 审查修复）：admin 从公共门户（或任意非 web 门户）登录后按
    // ROLE_PORTAL 落地 :3007（bid-portal proxy 只读 token_bid）——cookie 写 web 命名空间
    // 会落地即 401 被弹回 :3006 重登（七角色唯独 admin 的「公共登录→角色门户」链路断裂）。
    // admin 明确从 :3005（requestPortal==='web'）登录保持 token_web（账号管理等管理功能在 :3005）。
    if (result.role === 'admin' && requestPortal !== 'web' && ROLE_PORTAL[result.role] === 'bid') {
      cookiePortal = 'bid';
    }

    // 闸4 工位锁定（2026-09-20 spec）：评标窗口开（签到起→报告确认止）期间，专家账号新登录
    // 一律 409 拒绝（先占不可抢占——冒名者连顶替机会都没有，真专家会话不可被踢）。
    // 解锁阀门=主持人 release-login-lock（清 webSessionId）或本人确认评审报告（窗口闭合）。
    // 检查在会话轮换之前：被拒登录不得影响当前有效会话。
    if (result.role === 'bid_expert' && cookiePortal === 'expert') {
      const seat = await this.authService.checkExpertSeatLock(result.userId);
      if (seat.locked) {
        // P1-3（2026-09-21 审查修复）：拒绝同时四路告警（监督日志高风险 + admin 站内信）
        await this.authService.alertSeatLockRejection(
          result.userId, result.username, seat.windows, getClientIp(req), (req.headers['user-agent'] as string) ?? null,
        );
        throw new ConflictException({
          error: `评标期间账号已锁定（项目【${seat.projectNames.join('、')}】评标未结束），如需更换设备请联系主持人解除锁定；评标期间如需使用平板打分，请在桌面端「配对打分平板」生成配对码`,
          code: 'ACCOUNT_EVALUATING',
        });
      }
    }

    // 单设备登录（web 2026-08-21；supplier 2026-09-18；expert 2026-09-20）：凡最终写
    // token_web/token_supplier/token_expert 的登录都轮换会话 ID 重签带 sid token——后者顶前者；
    // 写 token_bid 等不轮换不互踢（:3006 分流写 token_bid 仅非 bid_expert，不误伤 :3007）。
    if (cookiePortal === 'web' || cookiePortal === 'supplier' || cookiePortal === 'expert') {
      // 设备快照随会话轮换同写（2026-09-22）：IP/UA 分类后的「当前在线设备」供主持人侧展示
      result = await this.authService.rotatePortalSession(
        result.userId, result.username, result.role,
        buildSessionMeta((req.headers['user-agent'] as string) ?? null, getClientIp(req)),
      );
    }
    res.cookie(cookiePortal ? cookieNameForPortal(cookiePortal) : LEGACY_COOKIE, result.access_token, COOKIE_OPTS);

    // Write login audit log
    const ip = getClientIp(req);
    const userAgent = (req.headers['user-agent'] as string) ?? null;
    await this.prisma.auditLog.create({
      data: {
        userId: result.userId,
        action: 'LOGIN',
        resourceType: 'auth',
        resourceId: result.userId,
        details: { role: result.role },
        ipAddress: ip,
        userAgent,
      },
    });

    return { access_token: result.access_token, role: result.role, username: result.username };
  }

  /* ══ :3011 移动驾驶舱手机号登录（2026-11-23 用户裁定）══
   * 白名单/账号 find-or-create 在 auth.service（两部董事长手机=短信码、13368360619=固定密码 123456，
   * 名单外报「无法接收短信验证码」）；会话与 /auth/login web 分支同构：rotatePortalSession +
   * token_web cookie（:3011 proxy 闸读 cookie）+ LOGIN 审计（channel 留痕）。 */
  @Post('mobile/send-code')
  @Public()
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: Number(process.env.THROTTLE_LOGIN_LIMIT ?? 10), ttl: Number(process.env.THROTTLE_TTL_MS ?? 60000) } })
  @ApiOperation({ summary: '发送移动驾驶舱登录短信验证码（仅白名单手机号）' })
  async mobileSendCode(@Body() dto: MobileSendCodeDto, @Req() req: Request) {
    return this.authService.sendMobileLoginCode(dto.phone.trim(), getClientIp(req) ?? '');
  }

  private async finishMobileLogin(
    req: Request,
    res: Response,
    result: { access_token: string; role: string; username: string; userId: string },
    channel: string,
  ) {
    res.cookie(cookieNameForPortal('web'), result.access_token, COOKIE_OPTS);
    await this.prisma.auditLog.create({
      data: {
        userId: result.userId,
        action: 'LOGIN',
        resourceType: 'auth',
        resourceId: result.userId,
        details: { role: result.role, channel },
        ipAddress: getClientIp(req),
        userAgent: (req.headers['user-agent'] as string) ?? null,
      },
    });
    return { access_token: result.access_token, role: result.role, username: result.username };
  }

  @Post('mobile/login')
  @Public()
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: Number(process.env.THROTTLE_LOGIN_LIMIT ?? 10), ttl: Number(process.env.THROTTLE_TTL_MS ?? 60000) } })
  @ApiOperation({ summary: '移动驾驶舱手机号+短信验证码登录（白名单）' })
  async mobileLogin(@Body() dto: MobileLoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.mobileSmsLogin(dto.phone.trim(), dto.code.trim());
    return this.finishMobileLogin(req, res, result, 'mobile_sms');
  }

  @Post('mobile/password-login')
  @Public()
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: Number(process.env.THROTTLE_LOGIN_LIMIT ?? 10), ttl: Number(process.env.THROTTLE_TTL_MS ?? 60000) } })
  @ApiOperation({ summary: '移动驾驶舱白名单手机号+固定密码登录' })
  async mobilePasswordLogin(@Body() dto: MobilePasswordLoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.mobilePasswordLogin(dto.phone.trim(), dto.password.trim());
    return this.finishMobileLogin(req, res, result, 'mobile_password');
  }

  /* ══ 平板配对领取（TAB-SYNC-01；2026-09-22 迁移制演进为配对制）：票据（免闸4）+ 密码重证 → 受限令牌 ══
   * 刻意不进 login 路径的闸4 工位锁定（同人配对非新登录）；成功 Set-Cookie token_expert
   * （scoped 令牌，scope=tablet-pairing）——不轮换会话，桌面全量会话不受影响。 */
  @Post('expert-pairing/claim')
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '平板配对领取：配对码（单次 90 秒）+ 登录密码重证 → 受限令牌（不轮换桌面会话）' })
  async claimExpertPairing(
    @Body() dto: ExpertPairingClaimDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.claimExpertPairing(dto, {
      ip: getClientIp(req),
      userAgent: (req.headers['user-agent'] as string) ?? null,
    }) as { access_token: string; role: string; username: string; projectId: string; photoRequired: boolean };
    // 与登录同款 cookie 轨（命名空间 expert；localhost 各端口共享 cookie 域）——
    // scoped 令牌同轨写入 token_expert，配对/全量身份仅靠 claims scope 区分（spec §5.2）
    res.cookie(cookieNameForPortal('expert'), result.access_token, COOKIE_OPTS);
    return { access_token: result.access_token, role: result.role, username: result.username, projectId: result.projectId, photoRequired: result.photoRequired };
  }

  @Post('security-feedback')
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({ summary: '被顶下线设备反馈「账号被他人登录」，通知管理员处理' })
  async securityFeedback(@Req() req: Request) {
    // 被顶下线的旧会话 JWT 签名仍有效（仅会话标识过期）——用它确认反馈人身份
    let username = '未知账号';
    const token = tokenFromRequest(req);
    if (token) {
      try {
        const payload = this.jwt.verify(token) as { username?: string };
        if (payload?.username) username = payload.username;
      } catch { /* 签名无效则保留兜底文案 */ }
    }
    await this.authService.notifySecurityFeedback(
      username,
      getClientIp(req),
      (req.headers['user-agent'] as string) ?? null,
    );
    return { ok: true };
  }

  @Get('heartbeat')
  @AnyRole()
  @ApiOperation({ summary: '单设备登录心跳：会话被顶替/账号冻结/供应商零归属/长时间未操作（三小时）时返回 401，由前端踢回登录页' })
  async heartbeat(@CurrentUser() user: AuthenticatedUser, @Req() req: Request, @Query('idleMs') idleMs?: string) {
    // 实际校验在全局 AuthGuard；本端点仅为前端提供轻量轮询目标（操作日志已排除）。
    // 零归属闸的会话面兜底（2026-11-10）：登录闸只拦「登录时」，已登录供应商在归属全部
    // 退光后借 15s 心跳即时失效——仅供应商会话多一次索引计数（频率=心跳节奏，不入全局守卫）。
    if (user?.role === 'supplier') {
      await this.authService.assertSupplierHasCompany(user.sub);
    }
    // 长时间未操作自动下线（2026-12-21）：仅 web/supplier 门户参与（专家/开评标心跳走同一端点
    // 但跳过判定）；idleMs 缺失（旧客户端/e2e/curl）或非法不判定，行为与历史完全一致。
    // 吊销后本端点与后续一切请求经 AuthGuard 失配路径回 401 SESSION_IDLE_TIMEOUT。
    const portal = portalFromRequest(req);
    const idle = parseIdleMs(idleMs);
    if ((portal === 'web' || portal === 'supplier') && idle !== null && idle >= SESSION_IDLE_TIMEOUT_MS) {
      await this.authService.revokeSessionForIdle(user.sub, {
        ip: getClientIp(req),
        userAgent: (req.headers['user-agent'] as string) ?? null,
      });
      throw new UnauthorizedException({ error: '您已长时间未操作，系统已自动退出登录', code: 'SESSION_IDLE_TIMEOUT' });
    }
    return { ok: true };
  }

  @Post('logout')
  @AnyRole()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '退出登录' })
  async logout(@CurrentUser('sub') userId: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    // Write logout audit log
    const ip = getClientIp(req);
    const userAgent = (req.headers['user-agent'] as string) ?? null;
    await this.prisma.auditLog.create({
      data: {
        userId,
        action: 'LOGOUT',
        resourceType: 'auth',
        resourceId: userId,
        details: {},
        ipAddress: ip,
        userAgent,
      },
    });

    // 登出即吊销（2026-09-18；X-P1-02 2026-09-29 修正）：仅带 sid 的 token（web/supplier/expert
    // 单设备命名空间）才清会话 ID——token_bid 无 sid 不清，:3007 登出若清此列会误杀同账号
    // :3005 会话（跨命名空间互杀）；无 sid 会话不校验此列，清 cookie 已阻断重放。
    //
    // TAB-SYNC-01 登出分流：平板配对受限令牌（scope=tablet-pairing）的 sid 是**桌面会话**的，
    // 走下方 shouldRevokeSession 清 webSessionId 会误杀桌面登录——平板登出只吊销本配对
    // （revoke→null=已被吊销，照常收尾）并写监督日志，cookie 照清。payload 由全局 AuthGuard
    // 校验后挂 req.user（logout @AnyRole，必存在）。
    const claims = (req as { user?: { scope?: string; jti?: string; username?: string; role?: string } }).user;
    const revokeToken = tokenFromRequest(req);
    if (revokeToken && claims?.scope === 'tablet-pairing') {
      const revoked = await this.pairingRegistry.revoke(claims.jti ?? '').catch(() => null);
      if (revoked) {
        await this.prisma.bidSupervisionLog
          .create({
            data: {
              projectId: revoked.projectId,
              time: new Date(),
              role: '评标专家',
              target: claims.username ?? '平板端',
              action: '平板解除配对',
              result: '平板端登出解除配对；桌面会话不受影响',
              riskFlag: '无',
            },
          })
          .catch(() => {});
      }
    } else if (revokeToken && (await this.authService.shouldRevokeSession(revokeToken))) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { webSessionId: null },
      });
      // 登出卫生（TAB-SYNC-01）：桌面全量会话登出顺带吊销该专家名下全部平板配对
      //（不阻塞登出——失败静默，配对 TTL 12h 兜底自清）。fix #14 角色闸：只有 bid_expert
      // 可能有配对——web/supplier 等其余角色的每次登出不再付 revokeForUser 的全键域 SCAN。
      if (claims?.role === 'bid_expert') {
        await this.pairingRegistry.revokeForUser(userId).catch(() => {});
      }
    }

    // 清除当前门户的 cookie（按 X-Portal / 来源端口），同时清除旧版 token。
    // clearCookie 须传与 set 一致的 path/secure/sameSite，浏览器才会匹配删除。
    const portal = portalFromRequest(req);
    if (portal) res.clearCookie(cookieNameForPortal(portal), COOKIE_OPTS);
    res.clearCookie(LEGACY_COOKIE, COOKIE_OPTS);
    return { ok: true };
  }

  @Get('me')
  @AnyRole()
  @ApiCookieAuth('token')
  @ApiOperation({ summary: '获取当前用户信息' })
  me(@CurrentUser('sub') userId: string) {
    return this.authService.me(userId);
  }

  @Patch('me')
  @Roles('admin')
  @ApiOperation({ summary: '更新当前用户个人资料（仅管理员运维通道；普通用户一律走资料变更审批）' })
  async updateProfile(
    @CurrentUser('sub') userId: string,
    @Body() dto: UpdateProfileDto,
    @Req() req: Request,
  ) {
    const updated = await this.authService.updateProfile(userId, dto);

    // Write audit log
    const changedFields = Object.keys(dto).filter(
      (k) => dto[k as keyof UpdateProfileDto] !== undefined,
    );
    if (changedFields.length > 0) {
      const ip = getClientIp(req);
      const userAgent = (req.headers['user-agent'] as string) ?? null;
      await this.prisma.auditLog.create({
        data: {
          userId,
          action: 'PROFILE_UPDATE',
          resourceType: 'user',
          resourceId: userId,
          details: { changedFields },
          ipAddress: ip,
          userAgent,
        },
      });
    }

    return updated;
  }

  @Get('me/login-history')
  @AnyRole()
  @ApiOperation({ summary: '获取当前用户的登录历史（最近20条）' })
  async loginHistory(@CurrentUser('sub') userId: string) {
    return this.prisma.auditLog.findMany({
      where: { userId, action: 'LOGIN' },
      select: { id: true, ipAddress: true, userAgent: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
  }

  @Get('departments')
  @AnyRole()
  @ApiOperation({ summary: '获取部门列表（下拉选择用，公司隔离）' })
  async listDepartments(@Query('scope') scope: string | undefined, @Req() req: any) {
    // 2026-11-02 公司隔离：只返回本公司部门——此前全量返回专家库导入的 101 条跨公司杂糅（部门+
    // 职务混编），他司组织不该进个人资料下拉；admin 亦按本人公司过滤（全量例外曾致同名跨公司行撞
    // 下拉 key），平台级全量走显式 ?scope=platform（仅 admin）。
    const u = req?.user?.sub
      ? await this.prisma.user.findUnique({ where: { id: req.user.sub }, select: { companyId: true, role: true } })
      : null;
    if (scope === 'platform') {
      if (u?.role !== 'admin') {
        throw new ForbiddenException({ error: '仅管理员可使用平台级视野', code: 'FORBIDDEN' });
      }
      return this.prisma.department.findMany({
        select: { id: true, name: true, code: true },
        orderBy: { name: 'asc' },
      });
    }
    if (!u?.companyId) return [];
    return this.prisma.department.findMany({
      where: { companyId: u.companyId },
      select: { id: true, name: true, code: true },
      orderBy: { name: 'asc' },
    });
  }

  @Post('departments')
  @AnyRole()
  @ApiOperation({ summary: '按名称查找或新建本公司部门（个人资料手输部门时用）' })
  async findOrCreateDepartment(@Body() dto: { name: string }, @Req() req: any) {
    const name = dto?.name?.trim();
    if (!name) throw new BadRequestException({ error: '部门名称不能为空', code: 'NAME_REQUIRED' });
    const u = req?.user?.sub
      ? await this.prisma.user.findUnique({ where: { id: req.user.sub }, select: { companyId: true } })
      : null;
    if (!u?.companyId) {
      throw new BadRequestException({ error: '账号未归属公司，无法创建部门，请联系管理员', code: 'NO_COMPANY' });
    }
    const existing = await this.prisma.department.findFirst({
      where: { companyId: u.companyId, name },
      select: { id: true, name: true, code: true },
    });
    if (existing) return existing;
    return this.prisma.department.create({
      data: { name, companyId: u.companyId },
      select: { id: true, name: true, code: true },
    });
  }
}
