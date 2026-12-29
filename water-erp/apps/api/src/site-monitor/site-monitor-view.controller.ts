import { ConflictException, Controller, Get, Param, Query, Req, Res, StreamableFile, UnauthorizedException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { OptionalAuth } from '../common/decorators/optional-auth.decorator';
import { getClientIp } from '../common/client-ip.util';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';

const INTERNAL_ROLES = ['admin', 'bid_host', 'leader', 'staff'];
type Channel =
  | { kind: 'token'; projectId: string; row: { id: string; note: string; expiresAt: Date } }
  | { kind: 'internal'; projectId: string }
  | { kind: 'invalid' };

@ApiTags('现场监控')
@Controller('site-monitor')
export class SiteMonitorViewController {
  constructor(
    private readonly monitor: SiteMonitorService,
    private readonly tokens: MonitorTokenService,
  ) {}

  /** 双通道（spec §6.2）：t 令牌免登录；否则须内部登录 + projectId。两者同权同尺（阶段闸），互不放宽。 */
  private async resolveChannel(t: string | undefined, projectId: string | undefined, req: Request): Promise<Channel> {
    if (t) {
      const row = await this.tokens.validate(t);
      return row ? { kind: 'token', projectId: row.projectId, row } : { kind: 'invalid' };
    }
    const user = (req as any).user;
    if (user && INTERNAL_ROLES.includes(user.role) && projectId) return { kind: 'internal', projectId };
    return { kind: 'invalid' };
  }

  @OptionalAuth()
  @Throttle({ default: { limit: 60, ttl: 60000 } })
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

  @OptionalAuth()
  @Throttle({ default: { limit: 240, ttl: 60000 } })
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
