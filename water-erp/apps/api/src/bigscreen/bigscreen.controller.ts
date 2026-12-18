import { Controller, Get } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/decorators/public.decorator';
import { BigscreenService } from './bigscreen.service';

@ApiTags('大屏')
@ApiCookieAuth('token')
@Controller('bigscreen')
export class BigscreenController {
  constructor(private readonly bigscreenService: BigscreenService) {}

  @Public()
  @Get('overview')
  @ApiOperation({ summary: '大屏总览聚合（公开；仅聚合与公示级字段，无个人敏感信息）' })
  getOverview() {
    return this.bigscreenService.getOverview();
  }
}