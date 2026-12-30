import { ConflictException, Controller, Get, Param, Query, Req, Res, StreamableFile, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Throttle, type ThrottlerOptions } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { OptionalAuth } from '../common/decorators/optional-auth.decorator';
import { getClientIp } from '../common/client-ip.util';
import { SiteMonitorService } from './site-monitor.service';
import { hashToken, MonitorTokenService } from './monitor-token.service';
import { MediamtxService } from './mediamtx.service';

const INTERNAL_ROLES = ['admin', 'bid_host', 'leader', 'staff'];
type Channel =
  | { kind: 'token'; projectId: string; row: { id: string; note: string; expiresAt: Date } }
  | { kind: 'internal'; projectId: string; viewerId: string }
  | { kind: 'invalid' };

/** 内部通道的临时流名有效期（令牌通道用令牌到期时刻）：前端 60 秒复验一拍，每次取流自然续期 */
const INTERNAL_WHEP_TTL_MS = 10 * 60_000;

/**
 * 观看端限流分两层（都由 app.module 全局注册的 ThrottlerGuard 执行，不另挂守卫、不用 @SkipThrottle）：
 *
 * 第一层 `default`——按「观看者」计、不按 IP（2026-12-29 终审修复；2026-12-30 提频后快照回退为 0.2 秒一拍）：
 * 一位观看者 = 摄像机数 × 300 次/分（3 台 900/分，额度 1200/分）；真视频形态下这层主要兜快照回退与 view 复验；
 * 办公室 NAT 出口只有一个 IP，按 IP 计多人共看就 429——这正是按观看者计的动因。
 *  - 带字符串 t → sha256(t)：一条链接一个桶（哈希后令牌明文不进限流存储键；同链接多人分看共享额度）；
 *  - 内部通道登录态 → u:<sub>；
 *  - 都没有 → 回落 IP。**注意：不带有效令牌的探测方总是带 t（随机值），所以这一层对他们是每请求一个新桶、
 *    形同没有上限**——IP 回落只在既无 t 又未登录（必然 INVALID）的请求上起作用，不能把它当成防猜令牌的那一层。
 *
 * 第二层 `ip`——按 IP 的总上限（终审复审补；提频后 3600/分）：不论 t 是否有效都计数，堵住「轮换随机 t 值
 * 无限打 tokens.validate 查库」的旁路。3600/分 ≈ 0.2 秒一拍×3 台（900/分）下同一 NAT 出口 4 位并发观看者。
 * 注册为 app.module forRoot 里的具名限流器；@nestjs/throttler v6 的守卫对每个路由遍历**全部**已注册限流器、
 * 路由级 @Throttle 只按名覆盖 limit/ttl/tracker 不决定作用域，故用它的 skipIf 收口到本控制器——其余路由零额外计数。
 *
 * t 只认字符串：?t=a&t=b 是数组，按没带处理（交给通道判定落 INVALID）。
 */
export function viewThrottleTracker(req: Record<string, any>): string {
  const t = req?.query?.t;
  if (typeof t === 'string' && t) return `t:${hashToken(t)}`;
  const sub = req?.user?.sub;
  if (typeof sub === 'string' && sub) return `u:${sub}`;
  return req?.ip ?? '';
}

/** 按 IP 上限那一路的名字（app.module 注册的同名具名限流器；路由级 @Throttle 以名字引用） */
export const IP_THROTTLER_NAME = 'ip';
/** 每 IP 每分钟总上限：不论 t 是否有效都计（见文件头「第二层」） */
export const IP_THROTTLE_LIMIT = 3600; // 0.2 秒一拍×3 台=900/分/观看者；3600/分≈同一 NAT 4 位并发观看
const IP_THROTTLE_TTL = 60_000;

/** 按 IP 那一路只在现场监控观看端生效：其余路由的上下文（控制器类不是本控制器）一律跳过 */
export const siteMonitorIpThrottleSkipIf = (ctx: ExecutionContext): boolean => ctx.getClass() !== SiteMonitorViewController;

/** 注册进 app.module ThrottlerModule.forRoot 的具名限流器（skipIf 收口作用域；tracker 恒为 IP） */
export const SITE_MONITOR_IP_THROTTLER: ThrottlerOptions = {
  name: IP_THROTTLER_NAME,
  ttl: IP_THROTTLE_TTL,
  limit: IP_THROTTLE_LIMIT,
  getTracker: (req) => req?.ip ?? '',
  skipIf: siteMonitorIpThrottleSkipIf,
};

/** 观看端两个路由共用的限流映射：default 按观看者（limit 各路由给）、ip 按 IP 总上限 */
const VIEW_THROTTLE_IP = { limit: IP_THROTTLE_LIMIT, ttl: IP_THROTTLE_TTL } as const;

@ApiTags('现场监控')
@Controller('site-monitor')
export class SiteMonitorViewController {
  constructor(
    private readonly monitor: SiteMonitorService,
    private readonly tokens: MonitorTokenService,
    private readonly mediamtx: MediamtxService,
  ) {}

  /**
   * 双通道（spec §6.2）：t 令牌免登录；否则须内部登录 + projectId。两者同权同尺（阶段闸），互不放宽。
   * 应急总闸最先判（spec §5.2）：关闸后两通道一律按无效处理——view 回 INVALID、快照 401，与令牌失效同一套文案。
   */
  private async resolveChannel(t: string | undefined, projectId: string | undefined, req: Request): Promise<Channel> {
    if (!(await this.monitor.isEnabled())) return { kind: 'invalid' };
    if (typeof t === 'string' && t) {
      const row = await this.tokens.validate(t);
      return row ? { kind: 'token', projectId: row.projectId, row } : { kind: 'invalid' };
    }
    const user = (req as any).user;
    if (user && INTERNAL_ROLES.includes(user.role) && projectId) return { kind: 'internal', projectId, viewerId: `u:${user.sub}` };
    return { kind: 'invalid' };
  }

  @OptionalAuth()
  @Throttle({ default: { limit: 60, ttl: 60000, getTracker: viewThrottleTracker }, [IP_THROTTLER_NAME]: VIEW_THROTTLE_IP })
  @Get('view')
  @ApiOperation({ summary: '观看会话信息（监督令牌或内部登录）' })
  async getView(@Query('t') t?: string, @Query('projectId') projectId?: string, @Req() req: Request = {} as Request) {
    const channel = await this.resolveChannel(t, projectId, req);
    if (channel.kind === 'invalid') return { status: 'INVALID' as const, cameras: [] };
    const state = await this.monitor.getViewState(channel.projectId);
    // NOT_FOUND 与 NOT_STARTED 同归 NOT_STARTED（防探测：不暴露项目是否存在）；ENDED 与 LOCATION（§11.3 地点闸）各显各的状态，摄像机恒空
    if (!state.ok) {
      if (state.reason === 'LOCATION') return { status: 'LOCATION' as const, cameras: [] };
      return { status: state.reason === 'ENDED' ? 'ENDED' as const : 'NOT_STARTED' as const, cameras: [] };
    }
    const cameras = await this.monitor.listCamerasForView();
    return {
      status: 'OK' as const,
      project: { projectCode: state.project.projectCode, name: state.project.name },
      cameras: await this.attachWhepUrls(cameras, channel),
      expiresAt: channel.kind === 'token' ? channel.row.expiresAt.toISOString() : null,
      note: channel.kind === 'token' ? channel.row.note : null,
    };
  }

  /**
   * 真视频桥（spec §12.2）：只在 OK 分支（三闸全过后）调用——流名即播放凭证，关闭态响应里绝不出现。
   * 桥禁用 → 整段跳过（cameras 恒 whepUrl:null，前端回退快照）；单台注册失败只影响该台，其余台不受牵连。
   * 有效期：令牌通道=令牌到期时刻（吊销按令牌 id 收口删流）；内部通道=now+10 分钟（无令牌可吊销，按观看者
   * `u:<sub>` 登记，靠 TTL + 回收兜底过期）。
   * 逐台串行（不 Promise.all）：ensure 对 (观看者,摄像机) 幂等，但并发首拍可能各铸一个流名——
   * 串行让前端 60 秒一拍的重复取流恒复用同一流名（也避免一次 view 并发放大桥侧注册压力）。
   */
  private async attachWhepUrls(
    cameras: Array<{ id: string; name: string; sortOrder: number }>,
    channel: Extract<Channel, { kind: 'token' | 'internal' }>,
  ): Promise<Array<{ id: string; name: string; sortOrder: number; whepUrl: string | null }>> {
    if (!this.mediamtx.isEnabled()) return cameras.map((c) => ({ ...c, whepUrl: null }));
    const streamOwner = channel.kind === 'token' ? channel.row.id : channel.viewerId;
    const expiresAt = channel.kind === 'token' ? channel.row.expiresAt : new Date(Date.now() + INTERNAL_WHEP_TTL_MS);
    const out: Array<{ id: string; name: string; sortOrder: number; whepUrl: string | null }> = [];
    for (const camera of cameras) {
      const key = await this.mediamtx.ensureStreamKey(streamOwner, camera.id, expiresAt);
      out.push({ ...camera, whepUrl: key ? this.mediamtx.whepUrl(key) : null });
    }
    return out;
  }

  // 每位观看者 1200 次/分（快照提频 0.2 秒一拍后从 240 提上来）；按观看者计，见 viewThrottleTracker。
  // 之上再叠按 IP 3600 次/分的总上限（不论 t 是否有效），见文件头「第二层」
  @OptionalAuth()
  @Throttle({ default: { limit: 1200, ttl: 60000, getTracker: viewThrottleTracker }, [IP_THROTTLER_NAME]: VIEW_THROTTLE_IP })
  @Get('view/cameras/:id/snapshot')
  @ApiOperation({ summary: '现场画面快照（监督令牌或内部登录）' })
  async getSnapshot(
    @Param('id') id: string,
    @Query('t') t?: string,
    @Query('projectId') projectId?: string,
    @Query('q') q?: string,
    @Req() req: Request = {} as Request,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const channel = await this.resolveChannel(t, projectId, req);
    if (channel.kind === 'invalid') throw new UnauthorizedException('链接已失效，请联系经办人');
    const state = await this.monitor.getViewState(channel.projectId);
    if (!state.ok) {
      // 阶段闸消息链在前、地点闸（§11.3）在后：NOT_FOUND 与 NOT_STARTED 同句（防探测）
      throw new ConflictException(
        state.reason === 'LOCATION' ? '该项目开标地点不在视频监控场所'
          : state.reason === 'ENDED' ? '开评标已结束，画面已关闭'
            : '尚未开标，画面未开放',
      );
    }
    const quality = q === 'main' ? 'main' : 'sub';
    const snap = await this.monitor.getSnapshot(id, quality);
    if (channel.kind === 'token') {
      await this.tokens.logView(channel.row.id, id, getClientIp(req) ?? '', (req.headers['user-agent'] as string) ?? null);
    }
    res?.setHeader('Content-Type', snap.contentType);
    res?.setHeader('Cache-Control', 'no-store');
    return new StreamableFile(snap.buffer);
  }
}
