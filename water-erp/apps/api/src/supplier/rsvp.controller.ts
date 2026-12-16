import { Controller, Get, Post, Query, Body, Req, BadRequestException } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Roles } from '../common/decorators/roles.decorator';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { RsvpService } from './rsvp.service';

/** 采购邀请回执（RSVP）—— 无登录签名链接的校验/回执 + 采购端看板。 */
@ApiTags('邀请回执 RSVP')
@Controller('supplier/rsvp')
export class RsvpController {
  constructor(private rsvp: RsvpService) {}

  private clientIp(req: any): string | undefined {
    const xff = req?.headers?.['x-forwarded-for'];
    const ip = (typeof xff === 'string' ? xff.split(',')[0] : req?.ip || req?.connection?.remoteAddress || req?.socket?.remoteAddress) || undefined;
    return ip ? String(ip).trim() : undefined;
  }

  @Public()
  @Get('verify')
  @Throttle({ default: { limit: 20, ttl: 60_000 } }) // 公开端点限流，防 token 探测
  @ApiOperation({ summary: '校验回执链接（公开，返回展示信息+当前状态）' })
  async verify(@Query('t') t?: string) {
    if (!t) throw new BadRequestException({ error: '缺少回执凭证', code: 'MISSING_TOKEN' });
    try {
      return await this.rsvp.verify(t);
    } catch (e: any) {
      const code = e?.response?.code || e?.message;
      if (code === 'RSVP_NOT_FOUND') throw new BadRequestException({ error: '回执链接无效或已失效', code: 'RSVP_NOT_FOUND' });
      if (code === 'RSVP_TOKEN_EXPIRED') throw new BadRequestException({ error: '回执链接已过期', code: 'RSVP_EXPIRED' });
      throw new BadRequestException({ error: '回执链接无效或已被篡改', code: 'RSVP_TOKEN_INVALID' });
    }
  }

  @Public()
  @Post('respond')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: '提交回执（公开接口，重复提交结果相同；接受且带项目→纳入项目，拒绝仅记录）' })
  async respond(@Query('t') t: string, @Body() body: { status?: 'ACCEPTED' | 'DECLINED'; note?: string }, @Req() req: any) {
    if (!t) throw new BadRequestException({ error: '缺少回执凭证', code: 'MISSING_TOKEN' });
    if (!body?.status) throw new BadRequestException({ error: '请选择是否参加', code: 'MISSING_STATUS' });
    try {
      return await this.rsvp.respond(t, { status: body.status, note: body.note, ip: this.clientIp(req), ua: req?.headers?.['user-agent'] });
    } catch (e: any) {
      const code = e?.response?.code || e?.message;
      if (code === 'RSVP_NOT_FOUND') throw new BadRequestException({ error: '回执链接无效或已失效', code: 'RSVP_NOT_FOUND' });
      if (code === 'RSVP_EXPIRED') throw new BadRequestException({ error: '回执链接已过期，请联系采购方重新发送邀请', code: 'RSVP_EXPIRED' });
      // DB 外键/约束失败与「token 被篡改」是两回事，不再统一误报（真实原因曾在日志里被吞）
      if (e?.code === 'P2003' || e?.code === 'P2002') {
        throw new BadRequestException({ error: '回执项目关联失败，请联系采购方核实邀请', code: 'RSVP_PROJECT_LINK_FAIL' });
      }
      if (e?.response) throw e;
      throw new BadRequestException({ error: '回执链接无效或已被篡改', code: 'RSVP_TOKEN_INVALID' });
    }
  }

  @Get('list')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '回执看板（采购管理工作台，按项目/批次聚合 接受/拒绝/未回复）' })
  async list(@Query('projectId') projectId?: string, @Query('invitationId') invitationId?: string) {
    return this.rsvp.list({ projectId, invitationId });
  }

  @Post('manual-mark')
  @Roles('admin', 'leader', 'staff')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: '代回应/代变更（理由必填；确认参加→拒绝参加联动通知供应商并计入其邀请经历）' })
  async manualMark(
    @Body() body: { projectId?: string; supplierId?: string; status?: 'ACCEPTED' | 'DECLINED'; reason?: string },
    @CurrentUser('sub') userId?: string,
  ) {
    if (!body?.projectId || !body?.supplierId) {
      throw new BadRequestException({ error: 'projectId 与 supplierId 必填', code: 'BAD_INPUT' });
    }
    if (!userId) {
      throw new BadRequestException({ error: '缺少操作人身份', code: 'BAD_INPUT' });
    }
    return this.rsvp.manualMark({
      projectId: body.projectId,
      supplierId: body.supplierId,
      status: body.status as 'ACCEPTED' | 'DECLINED',
      actorId: userId,
      reason: body.reason ?? '',
    });
  }

  @Get('history')
  @Roles('admin', 'leader', 'staff')
  @ApiOperation({ summary: '供应商邀请回执经历（供应商详情「邀请回执」页签：全量回执、轨迹与信用统计）' })
  async history(@Query('supplierId') supplierId?: string) {
    if (!supplierId) throw new BadRequestException({ error: 'supplierId 必填', code: 'BAD_INPUT' });
    return this.rsvp.supplierHistory(supplierId);
  }

  @Post('mark-notified')
  @Roles('admin', 'leader', 'staff')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: '邀请通知发送打戳（一键通知点击时刻；仅补空不覆盖，时间轴「供应商邀请」数据源；同步落「已通知」轨迹）' })
  async markNotified(
    @Body() body: { projectId?: string; supplierIds?: string[] },
    @CurrentUser('sub') userId?: string,
  ) {
    if (!body?.projectId || !Array.isArray(body?.supplierIds) || body.supplierIds.length === 0) {
      throw new BadRequestException({ error: 'projectId 与 supplierIds 必填', code: 'BAD_INPUT' });
    }
    return this.rsvp.markNotified(body.projectId, body.supplierIds, userId);
  }
}
