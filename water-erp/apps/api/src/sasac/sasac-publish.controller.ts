import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { SasacService } from './sasac.service';
import { SasacPublishConfirmDto, SasacPublishDto } from './dto/sasac.dto';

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
  latest(@Query('companyId') companyId?: string) {
    return this.sasac.latest(companyId);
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
  accessLogs(@Query('limit') limit?: string) {
    return this.sasac.accessLogs(limit ? Number(limit) : 20);
  }
}
