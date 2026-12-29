import { ConflictException, Controller, Get, Param, Query, Req, Res, StreamableFile, UnauthorizedException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { OptionalAuth } from '../common/decorators/optional-auth.decorator';
import { getClientIp } from '../common/client-ip.util';
import { SiteMonitorService } from './site-monitor.service';
import { hashToken, MonitorTokenService } from './monitor-token.service';

const INTERNAL_ROLES = ['admin', 'bid_host', 'leader', 'staff'];
type Channel =
  | { kind: 'token'; projectId: string; row: { id: string; note: string; expiresAt: Date } }
  | { kind: 'internal'; projectId: string }
  | { kind: 'invalid' };

/**
 * 观看端限流按「观看者」计、不按 IP（2026-12-29 终审修复）：令牌页每台摄像机 2 秒一拍，一位观看者 =
 * 摄像机数 × 30 次/分（3 台 90/分）；办公室 NAT 出口只有一个 IP，按 IP 计第 3 位观看者就 429。
 *  - 带 t → sha256(t)：一条链接一个桶（哈希后令牌明文不进限流存储键；同链接多人分看共享额度，链接本就是发给一位监督人员的）；
 *  - 内部通道登录态 → u:<sub>；
 *  - 两者都没有（匿名探测）→ 回落 IP：暴力猜令牌仍按 IP 受限。
 * 接法：@nestjs/throttler v6 的路由级 getTracker，由 app.module 全局注册的 ThrottlerGuard 读取——不另挂守卫、
 * 不用 @SkipThrottle，避免双重计数。t 只认字符串：?t=a&t=b 是数组，按没带处理（交给通道判定落 INVALID）。
 */
export function viewThrottleTracker(req: Record<string, any>): string {
  const t = req?.query?.t;
  if (typeof t === 'string' && t) return `t:${hashToken(t)}`;
  const sub = req?.user?.sub;
  if (typeof sub === 'string' && sub) return `u:${sub}`;
  return req?.ip ?? '';
}

@ApiTags('现场监控')
@Controller('site-monitor')
export class SiteMonitorViewController {
  constructor(
    private readonly monitor: SiteMonitorService,
    private readonly tokens: MonitorTokenService,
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
    if (user && INTERNAL_ROLES.includes(user.role) && projectId) return { kind: 'internal', projectId };
    return { kind: 'invalid' };
  }

  @OptionalAuth()
  @Throttle({ default: { limit: 60, ttl: 60000, getTracker: viewThrottleTracker } })
  @Get('view')
  @ApiOperation({ summary: '观看会话信息（监督令牌或内部登录）' })
  async getView(@Query('t') t?: string, @Query('projectId') projectId?: string, @Req() req: Request = {} as Request) {
    const channel = await this.resolveChannel(t, projectId, req);
    if (channel.kind === 'invalid') return { status: 'INVALID' as const, cameras: [] };
    const state = await this.monitor.getViewState(channel.projectId);
    if (!state.ok) return { status: state.reason === 'ENDED' ? 'ENDED' as const : 'NOT_STARTED' as const, cameras: [] };
    const cameras = await this.monitor.listCamerasForView();
    return {
      status: 'OK' as const,
      project: { projectCode: state.project.projectCode, name: state.project.name },
      cameras,
      expiresAt: channel.kind === 'token' ? channel.row.expiresAt.toISOString() : null,
      note: channel.kind === 'token' ? channel.row.note : null,
    };
  }

  // 每位观看者 240 次/分 = 3 台 × 30 次/分的 2.6 倍余量（放大看主码流时 4 路 120 次/分也在内）；按观看者计，见 viewThrottleTracker
  @OptionalAuth()
  @Throttle({ default: { limit: 240, ttl: 60000, getTracker: viewThrottleTracker } })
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
      throw new ConflictException(state.reason === 'ENDED' ? '开评标已结束，画面已关闭' : '尚未开标，画面未开放');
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
