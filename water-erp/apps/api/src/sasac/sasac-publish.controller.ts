import { Body, Controller, ForbiddenException, Get, Param, Post, Put, Query } from '@nestjs/common';
import { canViewGlobalBusinessData } from '../auth/auth-scope';
import { SasacService, type SasacAccessStatus } from './sasac.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { SasacPublishConfirmDto, SasacPublishProfileDto } from './dto/sasac.dto';
import { isSasacProfile, type SasacProfile } from './sasac-profiles';

/** 同名查询参数出现多次时 Express 解析为数组（?companyId=a&companyId=b）——只取首个，避免下游 .trim() 撞数组 500 */
const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/** 国资监管数据发布管理端（2026-11-30 spec §4）——仅管理员（与数据提取端点同口径） */
@Controller('sasac')
@Roles('admin')
export class SasacPublishController {
  constructor(private readonly sasac: SasacService) {}

  /** 提取（国资监管数据对接弹窗）：profile=SASAC（默认）国资委三张表 | SHUILI 水利厅三张表（已合并补录值） */
  @Get('extract')
  extract(@Query('profile') profile: string | string[] | undefined, @Query('companyId') companyId: string | string[], @CurrentUser() user: AuthenticatedUser) {
    if (!canViewGlobalBusinessData(user.role)) throw new ForbiddenException('普通账号无法查看采购台账。');
    return this.sasac.extract(profileOf(profile), { ...(first(companyId) ? { companyId: first(companyId) } : {}) });
  }

  @Post('publish/check')
  check(@Body() dto: SasacPublishProfileDto) {
    return this.sasac.check(dto, profileOf(dto.profile));
  }

  @Post('publish')
  publish(@Body() dto: SasacPublishConfirmDto, @CurrentUser() user: AuthenticatedUser) {
    return this.sasac.publish(dto, user, profileOf(dto.profile));
  }

  @Get('publish/latest')
  latest(@Query('companyId') companyId: string | string[], @Query('profile') profile: string | string[] | undefined) {
    return this.sasac.latest(first(companyId), profileOf(profile));
  }

  /** 水利厅口径设置（集团名称 / 集团编码 / 是否类字段导出形态） */
  @Get('profile/settings')
  profileSettings() {
    return this.sasac.shuiliSettings();
  }

  @Put('profile/settings')
  saveProfileSettings(@Body() body: { groupName?: string; groupCode?: string; yesNoMode?: 'YN' | 'CN' }) {
    return this.sasac.saveShuiliSettings(body ?? {});
  }

  @Get('config')
  config() {
    return this.sasac.config();
  }

  /** 对外接口文档（.md 原文）：「对接信息」步骤阅读 / 下载按钮共用 */
  @Get('interface-doc')
  interfaceDoc() {
    return this.sasac.interfaceDoc();
  }

  /** 凭证按口径各一套（国资委 / 水利厅是两个对接方，不共用钥匙） */
  @Get('credential')
  credential(@Query('profile') profile?: string | string[]) {
    return this.sasac.getCredential(profileOf(profile));
  }

  @Post('credential')
  createCredential(@CurrentUser() user: AuthenticatedUser, @Query('profile') profile?: string | string[]) {
    return this.sasac.createCredential(profileOf(profile), { sub: user.sub });
  }

  @Get('access-logs')
  accessLogs(@Query('limit') limit?: string | string[], @Query('status') status?: string | string[], @Query('profile') profile?: string | string[]) {
    const l = first(limit);
    const s = first(status);
    return this.sasac.accessLogs(profileOf(profile), l ? Number(l) : 20, isAccessStatus(s) ? s : undefined);
  }

  /** 发布记录（全部公司范围最近若干版：手动 / 归档自动 / 定时） */
  @Get('publish/versions')
  versionHistory(@Query('limit') limit: string | string[] | undefined, @Query('profile') profile: string | string[] | undefined) {
    const l = first(limit);
    return this.sasac.versionHistory(l ? Number(l) : 10, profileOf(profile));
  }

  /** 单元格补录保存（按行合并；空值=撤销该格补录）——提取弹窗改写即存，手动/自动发布同源；表名含水利厅三张表 */
  @Put('overrides/:table/:rowKey')
  saveOverride(@Param('table') table: string, @Param('rowKey') rowKey: string, @Body() body: { values?: Record<string, unknown> }, @CurrentUser() user: AuthenticatedUser) {
    return this.sasac.saveOverride(table, rowKey, body?.values ?? {}, user);
  }

  /** 对接面板统计（成功 / 被拒绝 / 未取到 计数 + 最近一次成功） */
  @Get('access-stats')
  accessStats(@Query('profile') profile?: string | string[]) {
    return this.sasac.accessStats(profileOf(profile));
  }
}

/** profile 参数归一：缺省 SASAC；非法值按 SASAC（国资委）处理 */
function profileOf(v: string | string[] | undefined): SasacProfile {
  const s = Array.isArray(v) ? v[0] : v;
  return isSasacProfile(s) ? s : 'SASAC';
}

const ACCESS_STATUSES: ReadonlySet<string> = new Set<SasacAccessStatus>(['success', 'rejected', 'missed']);
const isAccessStatus = (v: string | undefined): v is SasacAccessStatus => !!v && ACCESS_STATUSES.has(v);
