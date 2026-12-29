import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Prisma } from '@prisma/client';
import { Request } from 'express';
import { Roles } from '../common/decorators/roles.decorator';
import { sealPii } from '../common/crypto/sm-field-crypto';
import { getClientIp } from '../common/client-ip.util';
import { PrismaService } from '../prisma/prisma.service';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';

export class CreateCameraDto {
  @IsString() @MinLength(1) @MaxLength(60) name!: string;
  @IsString() @Matches(/^[A-Za-z0-9._:-]+$/, { message: '摄像机地址只能是 IP 或主机名' }) host!: string;
  @IsString() @MinLength(1) @MaxLength(60) username!: string;
  @IsString() @MinLength(1) @MaxLength(64) password!: string;
  @IsOptional() @IsInt() channelMain?: number;
  @IsOptional() @IsInt() channelSub?: number;
  @IsOptional() @IsInt() sortOrder?: number;
}

export class UpdateCameraDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(60) name?: string;
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9._:-]+$/, { message: '摄像机地址只能是 IP 或主机名' }) host?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(60) username?: string;
  /** 全 * 的掩码回声=未修改 */
  @IsOptional() @IsString() @MaxLength(64) password?: string;
  @IsOptional() @IsInt() channelMain?: number;
  @IsOptional() @IsInt() channelSub?: number;
  @IsOptional() @IsInt() sortOrder?: number;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

export class IssueTokenDto {
  @IsString() @MinLength(1) projectId!: string;
  @IsString() @MinLength(2) @MaxLength(60) note!: string;
  @IsOptional() @IsInt() ttlHours?: number;
}

const CAMERA_SELECT = { id: true, name: true, host: true, username: true, channelMain: true, channelSub: true, enabled: true, sortOrder: true, createdAt: true } as const;
type CameraRow = Prisma.MonitorCameraGetPayload<{ select: typeof CAMERA_SELECT }>;
/** 出口白名单：响应只带 CAMERA_SELECT 这几列——摄像机密码密文不随响应外泄（数据层 select 之外在控制器再投影一次） */
const toCameraRow = (row: CameraRow): CameraRow => ({
  id: row.id,
  name: row.name,
  host: row.host,
  username: row.username,
  channelMain: row.channelMain,
  channelSub: row.channelSub,
  enabled: row.enabled,
  sortOrder: row.sortOrder,
  createdAt: row.createdAt,
});
const reqMeta = (req: Request) => ({
  ip: getClientIp(req) ?? null,
  ua: (req.headers['user-agent'] as string) ?? null,
  actorId: (req as any).user?.sub ?? '',
});

@ApiTags('现场监控')
@Controller('site-monitor')
@Roles('staff', 'leader', 'admin')
export class SiteMonitorAdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly monitor: SiteMonitorService,
    private readonly tokens: MonitorTokenService,
  ) {}

  @Get('cameras')
  @ApiOperation({ summary: '摄像机列表（管理面）' })
  async list() {
    return this.prisma.monitorCamera.findMany({ select: CAMERA_SELECT, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
  }

  @Post('cameras')
  @ApiOperation({ summary: '新增摄像机（凭据加密落库）' })
  async create(@Body() dto: CreateCameraDto) {
    const { password, ...rest } = dto;
    const row = await this.prisma.monitorCamera.create({ data: { ...rest, passwordEnc: sealPii(password) ?? '' }, select: CAMERA_SELECT });
    return toCameraRow(row);
  }

  @Patch('cameras/:id')
  @ApiOperation({ summary: '修改摄像机（密码掩码回声视为未修改）' })
  async update(@Param('id') id: string, @Body() dto: UpdateCameraDto) {
    const data: Record<string, unknown> = { ...dto };
    delete data.password;
    if (dto.password && !/^\*+$/.test(dto.password)) data.passwordEnc = sealPii(dto.password);
    const row = await this.prisma.monitorCamera.update({ where: { id }, data, select: CAMERA_SELECT });
    return toCameraRow(row);
  }

  @Delete('cameras/:id')
  @ApiOperation({ summary: '删除摄像机' })
  async remove(@Param('id') id: string) {
    await this.prisma.monitorCamera.delete({ where: { id } });
    return { ok: true };
  }

  @Post('cameras/:id/test')
  @ApiOperation({ summary: '摄像机连通性测试（拉一帧，不走阶段闸）' })
  async testCamera(@Param('id') id: string) {
    const snap = await this.monitor.getSnapshot(id, 'sub');
    return { ok: true, contentType: snap.contentType, sizeBytes: snap.buffer.length };
  }

  @Get('projects')
  @ApiOperation({ summary: '可关联的投标项目（签发链接选择器）' })
  async projects(@Query('keyword') keyword?: string) {
    return this.prisma.bidProject.findMany({
      where: keyword ? { OR: [{ projectCode: { contains: keyword } }, { name: { contains: keyword } }] } : undefined,
      select: { id: true, projectCode: true, name: true, stage: true },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });
  }

  @Post('tokens')
  @ApiOperation({ summary: '签发监督观看链接（令牌只返回一次）' })
  async issueToken(@Body() dto: IssueTokenDto, @Req() req: Request) {
    const meta = reqMeta(req);
    // 经办人显示名按 sub 查库解析：req.user 是 JWT 载荷（只有 sub/username/role，没有 displayName），
    // 而留痕操作人一律显示名（2026-11-09 裁定；与国资监管发布人同款做法）。只取姓名与账号两列。
    const user = meta.actorId
      ? await this.prisma.user.findUnique({ where: { id: meta.actorId }, select: { displayName: true, username: true } })
      : null;
    const actorName = user?.displayName || user?.username || '';
    const r = await this.tokens.issue({ ...dto, ...meta, actorName });
    return { id: r.id, path: r.path, expiresAt: r.expiresAt };
  }

  @Get('tokens')
  @ApiOperation({ summary: '监督链接列表（不含令牌本体）' })
  async listTokens() {
    const rows = await this.prisma.monitorAccessToken.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
    const projects = await this.prisma.bidProject.findMany({
      where: { id: { in: [...new Set(rows.map(r => r.projectId))] } },
      select: { id: true, projectCode: true, name: true },
    });
    const pmap = new Map(projects.map(p => [p.id, p]));
    return rows.map(r => ({
      id: r.id,
      projectId: r.projectId,
      projectCode: pmap.get(r.projectId)?.projectCode ?? null,
      projectName: pmap.get(r.projectId)?.name ?? null,
      note: r.note,
      createdByName: r.createdByName,
      expiresAt: r.expiresAt.toISOString(),
      revokedAt: r.revokedAt?.toISOString() ?? null,
      lastViewAt: r.lastViewAt?.toISOString() ?? null,
      viewCount: r.viewCount,
    }));
  }

  @Post('tokens/:id/revoke')
  @ApiOperation({ summary: '吊销监督观看链接' })
  async revoke(@Param('id') id: string, @Req() req: Request) {
    const meta = reqMeta(req);
    await this.tokens.revoke(id, meta.actorId, meta.ip, meta.ua);
    return { ok: true };
  }

  @Get('tokens/:id/access-log')
  @ApiOperation({ summary: '监督链接访问记录' })
  async accessLog(@Param('id') id: string) {
    const rows = await this.prisma.monitorAccessLog.findMany({ where: { tokenId: id }, orderBy: { createdAt: 'desc' }, take: 200 });
    return rows.map(r => ({ id: r.id, cameraId: r.cameraId, action: r.action, ip: r.ip, createdAt: r.createdAt.toISOString() }));
  }
}
