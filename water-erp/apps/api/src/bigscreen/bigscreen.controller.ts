import { Controller, Get } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../common/decorators/public.decorator';
import { BigscreenService } from './bigscreen.service';

@ApiTags('大屏')
@ApiCookieAuth('token')
@Controller('bigscreen')
export class BigscreenController {
  constructor(private readonly bigscreenService: BigscreenService) {}

  @Public()
  @Get('overview')
  @Throttle({ default: { limit: 60, ttl: 60000 } }) // 大屏 60 秒自刷一次；多块屏同 NAT 60/分也足够，压过全局 120/分
  @ApiOperation({ summary: '大屏总览聚合（公开；仅聚合与公示级字段，无个人敏感信息）' })
  getOverview() {
    return this.bigscreenService.getOverview();
  }
}