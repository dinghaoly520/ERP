/* =================================================================
   ca-unbind.controller — 取消 CA 证书绑定（2026-12-16）
   路径按契约第 27 条：POST /api/supplier-portal/profile/cert/:id/revoke
   （与绑定、换绑的 /api/ca/bind* 不同族：它挨着证书行这个资源，也挨着只留给旧方式的 DELETE）
   ================================================================= */
import { Controller, Post, Body, Param, Req, HttpCode, HttpStatus } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { IsString, MinLength, MaxLength } from 'class-validator';
import { Roles } from '../common/decorators/roles.decorator';
import { getClientIp } from '../common/client-ip.util';
import { CaUnbindService } from './ca-unbind.service';

export class CaRevokeDto {
  /** 密码重证（action=revoke）签发的一次性凭据证明 */
  @IsString() @MinLength(10) @MaxLength(128) credentialProofId!: string;
}

@ApiTags('CA 绑定')
@Controller('supplier-portal/profile/cert')
export class CaUnbindController {
  constructor(private readonly unbindService: CaUnbindService) {}

  @Post(':id/revoke')
  @Roles('supplier')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({ summary: '取消 CA 证书绑定' })
  async revoke(@Param('id') id: string, @Body() dto: CaRevokeDto, @Req() req: Request) {
    return this.unbindService.revoke({
      userId: (req as any).user?.sub,
      bindingId: id,
      credentialProofId: dto.credentialProofId,
      ipAddress: getClientIp(req),
      userAgent: (req.headers['user-agent'] as string) ?? null,
    });
  }
}
