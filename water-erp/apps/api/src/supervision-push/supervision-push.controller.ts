// apps/api/src/supervision-push/supervision-push.controller.ts
import { Body, Controller, Get, Param, Post, Req, Request, UseGuards } from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import { SupervisionPushService } from './supervision-push.service';
import { PlatformSigningService } from './platform-signing.service';
import { SaveSupervisionConfigDto, SupervisionPushDto } from './dto/supervision-push.dto';
import { ApiOperation } from '@nestjs/swagger';
import { ProjectCompanyScopeGuard } from '../company/project-company-scope.guard';

@Controller('supervision-push')
// 项目公司闸（2026-12-07 用户裁定：不存在跨公司经办、主持人不豁免——例外仅 admin）：
// projects/:id/* 读推/回执换 id 即达他公司项目数据；config/platform-cert 无项目参数自动放行
@UseGuards(ProjectCompanyScopeGuard)
export class SupervisionPushController {
  constructor(
    private readonly svc: SupervisionPushService,
    private readonly platformSigning: PlatformSigningService,
  ) {}

  @Get('config')
  @ApiOperation({ summary: '查询监督推送配置（脱敏）' })
  @Roles('admin', 'leader', 'staff')
  getConfig() { return this.svc.getMaskedConfig(); }

  @Post('config')
  @ApiOperation({ summary: '保存监督推送配置（admin）' })
  @Roles('admin')
  saveConfig(@Body() dto: SaveSupervisionConfigDto, @Request() req: any) {
    return this.svc.saveConfig(dto, req.user?.sub);
  }

  @Get('platform-cert')
  @ApiOperation({ summary: '平台签名证书（缺失时自动生成）' })
  @Roles('admin', 'leader', 'staff')
  platformCert() { return this.platformSigning.ensureKey(); }

  @Post('projects/:id/push')
  @ApiOperation({ summary: '推送监督数据' })
  @Roles('admin', 'leader', 'staff')
  push(@Param('id') id: string, @Body() dto: SupervisionPushDto, @Req() req: any) {
    return this.svc.push(id, dto.payloadType ?? 'EVALUATION_REPORT', req.user?.sub);
  }

  @Get('projects/:id/status')
  @ApiOperation({ summary: '监督推送状态' })
  @Roles('admin', 'leader', 'staff')
  status(@Param('id') id: string) { return this.svc.getStatus(id); }

  @Get('projects/:id/logs')
  @ApiOperation({ summary: '监督推送日志' })
  @Roles('admin', 'leader', 'staff')
  logs(@Param('id') id: string) { return this.svc.listLogs(id); }

  @Post('projects/:id/voucher')
  @ApiOperation({ summary: '导出监督推送回执' })
  @Roles('admin', 'leader', 'staff')
  voucher(@Param('id') id: string, @Body() dto: SupervisionPushDto, @Req() req: any) {
    return this.svc.exportVoucher(id, dto.payloadType ?? 'EVALUATION_REPORT', req.user?.sub);
  }
}
