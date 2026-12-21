import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, ForbiddenException, ServiceUnavailableException, Optional, Inject } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type Redis from 'ioredis';
import { Request } from 'express';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { IS_OPTIONAL_AUTH_KEY } from '../common/decorators/optional-auth.decorator';
import { tokenFromRequest, portalFromRequest } from './portal-cookie';
import { checkPortRole } from './port-roles';
import { PrismaService } from '../prisma/prisma.service';
import { ExpertPairingRegistry } from './expert-pairing.registry';
import { idleRevokedKey } from './session-idle-timeout';
import { noteLogIdentity, identityFromToken } from '../logging/request-context.storage';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private jwt: JwtService,
    private reflector: Reflector,
    private prisma: PrismaService,
    // TAB-SYNC-01：@Optional 同 expert-pairing.registry 的 REDIS_CLIENT 模式，仅防测试直构；
    // 生产经 APP_GUARD（AppModule scope）解析——依赖 AuthModule re-export ExpertPairingModule
    // （同 JwtModule 先例：全局守卫的构造依赖须在其注册模块 scope 可见）。
    @Optional() private readonly pairingRegistry?: ExpertPairingRegistry,
    // 长时间未操作自动下线（2026-12-21）：失败路径回读吊销标记区分 401 文案。RedisModule 为
    // @Global，AppModule scope 可解析；@Optional 仅防测试直构。
    @Optional() @Inject('REDIS_CLIENT') private readonly redis?: Redis,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (isPublic) return true;

    // @OptionalAuth()：匿名请求放行（user=null，端点按访客语义自理）；
    // 带 token 仍走完整校验——无效 token 不静默降级为匿名
    const isOptionalAuth = this.reflector.getAllAndOverride<boolean>(IS_OPTIONAL_AUTH_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);

    const req = ctx.switchToHttp().getRequest<Request>();
    const token = tokenFromRequest(req);
    if (!token) {
      if (isOptionalAuth) {
        (req as any).user = null;
        return true;
      }
      throw new UnauthorizedException();
    }
    // 该 token 是否来自 token_web / token_supplier / token_expert cookie（单设备登录只约束这三类会话）
    const portalCookies = req.cookies as Record<string, string | undefined> | undefined;
    const fromWebCookie = portalCookies?.token_web === token;
    const fromSupplierCookie = portalCookies?.token_supplier === token;
    const fromExpertCookie = portalCookies?.token_expert === token;
    try {
      const payload = await this.jwt.verifyAsync(token);
      // 复查用户启用状态：setAvailability(false) / updateProfileStatus(RETIRED) 已置 isActive=false，
      // 此处即时止损，避免退役/停用用户的 JWT 在自然过期前继续有效。
      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: { isActive: true, isFrozen: true, isTempExpert: true, webSessionId: true, passwordChangedAt: true, displayName: true, role: true },
      });
      // 审计第 6 处 P5-1：角色以库内为准——改权限、改角色后不用等令牌过期，下一请求即生效
      // （令牌签发后账号被降权，此前仍按令牌里的旧角色放行到自然过期）。
      // 库里查到账号就用库内角色；查不到（下一步就 401）才沿用令牌角色，只为把日志身份记全。
      const effectiveRole: string = user?.role ?? payload.role;
      // 验签成功、查到用户就立刻记日志身份（姓名来自同一次查询）——后面启用/冻结/会话/
      // 改密/角色端口各项校验的 401/403 也因此看得出是谁。这只是日志身份，不影响下面的
      // 拒绝条件与顺序（noteLogIdentity 形参不可空，identityFromToken 可能返回 undefined，
      // 先取值、判空、再记）。
      const identity = identityFromToken({ ...payload, displayName: user?.displayName, role: effectiveRole });
      if (identity) noteLogIdentity(identity);
      if (!user || !user.isActive) throw new UnauthorizedException();
      // 冻结账号即时止损：已签发的 token 立刻失效，登录端另行提示 ACCOUNT_FROZEN。
      if (user.isFrozen) {
        throw new UnauthorizedException({ error: '该账号已被冻结，请联系管理员', code: 'ACCOUNT_FROZEN' });
      }
      // 临时需求方代表（2026-11-05）：项目终态/重抽换人即失效——已登录会话即时止损（口径同冻结）。
      // 仅临时账号付这一次 count 查询（普通用户零开销）。
      if (user.isTempExpert) {
        const binding = await this.prisma.bidExpert.count({
          where: { userId: payload.sub, project: { stage: { notIn: ['ARCHIVED', 'ABORTED'] } } },
        });
        if (binding === 0) {
          throw new UnauthorizedException({ error: '临时账号已随项目结束失效，请联系采购中心', code: 'TEMP_ACCOUNT_EXPIRED' });
        }
      }
      // 单设备登录（web 2026-08-21；supplier 2026-09-18；expert 2026-09-20）：登录签发 token 自带
      // sid，与库中 User.webSessionId 不一致=他处重登、本会话被顶；依据 JWT 内 sid 本身（不可省头绕过），
      // 无 sid 存量会话统一失效重登。web 侧 sid 为 tab 级（token 存 sessionStorage 经 X-Web-Token 头携带，
      // 多账号并存互不覆盖）；supplier/expert 纯 cookie（同浏览器不并存）。
      // R6-5①（2026-09-30 审计 A-1）：iat 早于最近一次密码变更 → 立即失效（此前只清 webSessionId，
      // token_bid 无 sid 不校验——改密后 :3007 会话照活到 JWT 过期，违「立即失效」承诺）；iat 为
      // JWT 标准声明，全命名空间统一拦截；截到整秒比较，同秒「改密→登录」新 token 不误杀。
      if (user.passwordChangedAt && typeof payload.iat === 'number' && payload.iat < Math.floor(user.passwordChangedAt.getTime() / 1000)) {
        throw new UnauthorizedException({ error: '密码已变更，请使用新密码重新登录', code: 'PASSWORD_CHANGED' });
      }
      if (payload.sid) {
        if (payload.sid !== user.webSessionId) {
          // 长时间未操作自动下线（2026-12-21）：吊销后 24h 内 Redis 标记还在 → 专用文案与业务码
          //（不只心跳——预警期外的任何请求面都得到同一口径）；标记过期/Redis 故障 → 回落下方通用
          // 文案。仅失败路径多一次读，正常请求零开销；吊销本身（清列）不依赖 Redis。
          if (!user.webSessionId) {
            const idleRevoked = this.redis
              ? await this.redis.get(idleRevokedKey(payload.sub)).catch(() => null)
              : null;
            if (idleRevoked) {
              throw new UnauthorizedException({ error: '您已长时间未操作，系统已自动退出登录', code: 'SESSION_IDLE_TIMEOUT' });
            }
          }
          // 会话 ID 已轮换（他处重新登录）→「其他设备登录」；已清空（登出/改密吊销）→「已失效」
          const error = user.webSessionId
            ? '该账号已在其他设备登录，请重新登录'
            : '登录已失效，请重新登录';
          throw new UnauthorizedException({ error, code: 'SESSION_REPLACED' });
        }
      } else if (fromWebCookie || fromSupplierCookie || fromExpertCookie) {
        throw new UnauthorizedException({ error: '登录已失效，请重新登录', code: 'SESSION_REPLACED' });
      }
      // 挂到请求上的角色取库内值：RolesGuard、公司隔离、操作日志身份看到的都是当前角色
      (req as any).user = { ...payload, role: effectiveRole };

      // L4 运行时角色-端口校验：即使 cookie 被手动伪造，角色与端口不匹配也会 403。
      // 公共端点（login/logout/health）已由 @Public 豁免，不会走到这里。
      const roleCheck = checkPortRole(effectiveRole, portalFromRequest(req));
      if (roleCheck) {
        throw new ForbiddenException({ error: roleCheck, code: 'PORT_ROLE_MISMATCH' });
      }

      // TAB-SYNC-01 平板配对受限令牌（scope=tablet-pairing）：逐请求核对配对存活（Redis
      // 登记被吊销/过期——桌面重新生成配对码、解绑、登出卫生——即 401）；存活则挂
      // req.pairingScope 供 PairingScopeGuard 白名单裁决。registry 缺失（防御性直构）
      // 一律按不存活处理（fail closed）；抛出的 401 带 code，经下方 catch 原样透传。
      if (payload.scope === 'tablet-pairing') {
        const alive = this.pairingRegistry
          ? await this.pairingRegistry.isAlive(payload.jti, payload.sub)
          : false;
        if (!alive) {
          throw new UnauthorizedException({
            error: '配对已解除或过期，请在桌面端重新生成配对码',
            code: 'PAIRING_REVOKED',
          });
        }
        (req as any).pairingScope = {
          projectId: payload.pid,
          expertId: payload.eid,
          pairingId: payload.jti,
        };
      }
    } catch (err) {
      // 带 code 的异常（PORT_ROLE_MISMATCH / SESSION_REPLACED）原样抛出，
      // 其余（JWT 过期/签名错误等）统一归为 401。
      // ServiceUnavailableException 原样透传（fix #7）：isAlive 在 Redis 故障时抛 503——
      // 归一成裸 401 会让平板端把「服务暂不可用」误判为「配对失效」走重登回路（登录成功
      // 后闸4 仍 409，死循环）；503 才能让前端按服务故障处理而非清配对态。
      if (
        err instanceof ForbiddenException ||
        err instanceof UnauthorizedException ||
        err instanceof ServiceUnavailableException
      )
        throw err;
      throw new UnauthorizedException();
    }
    return true;
  }
}
