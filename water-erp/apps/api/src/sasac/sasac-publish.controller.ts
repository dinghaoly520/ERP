import { BadRequestException, Body, Controller, Get, Param, Post, Put, Query } from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { SasacService, type SasacAccessStatus } from './sasac.service';
import { SasacPublishConfirmDto, SasacPublishDto } from './dto/sasac.dto';

/** 同名查询参数出现多次时 Express 解析为数组（?companyId=a&companyId=b）——只取首个，避免下游 .trim() 撞数组 500 */
const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/** 国资监管数据发布管理端（2026-11-30 spec §4）——仅管理员（与数据提取端点同口径） */
@Controller('sasac')
@Roles('admin')
export class SasacPublishController {
  constructor(private readonly sasac: SasacService) {}

  @Post('publish/check')
  check(@Body() dto: SasacPublishDto) {
    return this.sasac.check(dto);
  }

  @Post('publish')
  publish(@Body() dto: SasacPublishConfirmDto, @CurrentUser() user: AuthenticatedUser) {
    return this.sasac.publish(dto, user);
  }

  @Get('publish/latest')
  latest(@Query('companyId') companyId?: string | string[]) {
    return this.sasac.latest(first(companyId));
  }

  @Get('config')
  config() {
    return this.sasac.config();
  }

  @Get('credential')
  credential() {
    return this.sasac.getCredential();
  }

  @Post('credential')
  createCredential(@CurrentUser() user: AuthenticatedUser) {
    return this.sasac.createCredential({ sub: user.sub });
  }

  @Get('access-logs')
  accessLogs(@Query('limit') limit?: string | string[], @Query('status') status?: string | string[]) {
    const l = first(limit);
    const s = first(status);
    return this.sasac.accessLogs(l ? Number(l) : 20, isAccessStatus(s) ? s : undefined);
  }

  /** 发布记录（全部公司范围最近若干版：手动 / 归档自动 / 定时） */
  @Get('publish/versions')
  versionHistory(@Query('limit') limit?: string | string[]) {
    const l = first(limit);
    return this.sasac.versionHistory(l ? Number(l) : 10);
  }

  /** 单元格补录保存（按行合并；空值=撤销该格补录）——提取弹窗改写即存，手动/自动发布同源 */
  @Put('overrides/:table/:rowKey')
  saveOverride(@Param('table') table: string, @Param('rowKey') rowKey: string, @Body() body: { values?: Record<string, unknown> }, @CurrentUser() user: AuthenticatedUser) {
    if (table !== 'projects' && table !== 'suppliers') {
      throw new BadRequestException({ error: '补录表无效', code: 'SASAC_INVALID_TABLE' });
    }
    return this.sasac.saveOverride(table, rowKey, body?.values ?? {}, user);
  }

  /** 对接面板统计（成功 / 被拒绝 / 未取到 计数 + 最近一次成功） */
  @Get('access-stats')
  accessStats() {
    return this.sasac.accessStats();
  }
}

const ACCESS_STATUSES: ReadonlySet<string> = new Set<SasacAccessStatus>(['success', 'rejected', 'missed']);
const isAccessStatus = (v: string | undefined): v is SasacAccessStatus => !!v && ACCESS_STATUSES.has(v);
