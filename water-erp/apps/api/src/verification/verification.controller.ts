import { Controller, Post, Body, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { IsString, IsNotEmpty, IsOptional, IsIn, Matches } from 'class-validator';
import { VerificationService } from './verification.service';
import { ApiOperation } from '@nestjs/swagger';

export class SendRegistrationCodeDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^1\d{10}$/, { message: '请输入有效的手机号' })
  phone: string;

  /** 场景决定短信模板：供应商注册（默认）/ 管理端注册。忘记密码的重置验证码另走
   *  /auth/password-reset-code（按账号发到预留手机）——这里不再收重置场景，
   *  否则任何人都能让平台向任意手机号发「重置密码」短信。 */
  @IsOptional()
  @IsIn(['supplier_registration', 'management_registration'], { message: '不支持的验证码场景' })
  scene?: 'supplier_registration' | 'management_registration';
}

class VerifyRegistrationCodeDto {
  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsString()
  @IsNotEmpty()
  code: string;
}

@Controller('verification')
export class VerificationController {
  constructor(private readonly verificationService: VerificationService) {}

  // ── 注册专用（公开，无需登录）──

  @Post('send-registration-code')
  @ApiOperation({ summary: '发送注册验证码' })
  @Public()
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  sendRegistrationCode(
    @Body() dto: SendRegistrationCodeDto,
    @Req() req: Request,
  ) {
    const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim()
      || req.socket.remoteAddress
      || '127.0.0.1';
    return this.verificationService.sendRegistrationCode(dto.phone, clientIp, dto.scene);
  }

  /**
   * 步骤 0「下一步」时消费验证码并签发注册会话 token（30 分钟滑动续期）。
   * 六步向导后续上传/最终提交凭 token，不再要求验证码存活（2026-10-09 修复上传营业执照报验证码过期）。
   */
  @Post('verify-registration-code')
  @ApiOperation({ summary: '校验注册验证码（签发注册会话）' })
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  verifyRegistrationCode(@Body() dto: VerifyRegistrationCodeDto) {
    return this.verificationService.verifyAndStartRegistrationSession(dto.phone, dto.code);
  }

  /** 验证码预检（不消费）：注册页输满 6 位即时反馈；错误同样计入 5 次尝试上限。 */
  @Post('check-registration-code')
  @ApiOperation({ summary: '注册验证码预检（不消费）' })
  @Public()
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  checkRegistrationCode(@Body() dto: VerifyRegistrationCodeDto) {
    return this.verificationService.checkRegistrationCode(dto.phone, dto.code);
  }
}
