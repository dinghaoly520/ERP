import { Body, Controller, Delete, ForbiddenException, Get, Logger, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Prisma } from '@prisma/client';
import { Request } from 'express';
import { Roles } from '../common/decorators/roles.decorator';
import { sealPii } from '../common/crypto/sm-field-crypto';
import { getClientIp } from '../common/client-ip.util';
import { CompanyScopeService, NO_COMPANY } from '../company/company-scope';
import type { AuthenticatedUser } from '../auth/auth.types';
import { PrismaService } from '../prisma/prisma.service';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';
import { MediamtxService } from './mediamtx.service';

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
type Actor = Pick<AuthenticatedUser, 'sub' | 'role'>;
/** 公司隔离用的登录人（AuthGuard 已用库内角色覆盖 req.user.role） */
const actorOf = (req: Request): Actor | undefined => {
  const user = (req as any).user;
  return user?.sub ? { sub: user.sub, role: user.role } : undefined;
};

/**
 * 现场监控·管理面（用户裁定 2026-12-29 补公司隔离）：
 *  - 摄像机为平台级资源，不按公司隔离（spec 裁定）；
 *  - 签发面（项目选择器 / 签发 / 链接列表 / 访问记录）按登录人公司隔离，admin 全量——
 *    视野由 CompanyScopeService 解析（与 :3005 驾驶舱同口径：非 admin 只限本公司，未归属账号为空集）。
 *    监督链接是进入开评标现场的凭据，不随 :3011 总数据视野放开，故不传 portalSource。
 */
@ApiTags('现场监控')
@Controller('site-monitor')
@Roles('staff', 'leader', 'admin')
export class SiteMonitorAdminController {
  private readonly logger = new Logger(SiteMonitorAdminController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly monitor: SiteMonitorService,
    private readonly tokens: MonitorTokenService,
    private readonly companyScope: CompanyScopeService,
    private readonly mediamtx: MediamtxService,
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
  async projects(@Query('keyword') keyword: string | undefined, @Req() req: Request) {
    const scope = await this.companyScope.resolveScope(actorOf(req));
    // 关键词按编号/名称包含匹配、不区分大小写（2026-12-29 终审复审）：它替代的选择器客户端过滤本就不区分大小写，
    // Postgres 的 contains 默认区分——编号里的字母（SWHI-TP-…）小写输入会搜不到
    const kw = keyword?.trim();
    // companyId/projectManagementItemId 不外发（select 只为地点判定取列，出口按白名单投影）；:3005 亦不应读到这两列
    const rows = await this.prisma.bidProject.findMany({
      where: {
        ...this.companyScope.filter(scope),
        ...(kw ? { OR: [{ projectCode: { contains: kw, mode: 'insensitive' } }, { name: { contains: kw, mode: 'insensitive' } }] } : {}),
      },
      select: { id: true, projectCode: true, name: true, stage: true, companyId: true, projectManagementItemId: true },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });
    // 地点闸（§11.3）的提示标记：一次批量判定（公告与公司默认条目各取齐一次），与签发/观看两道闸同一判定链；
    // 只作提示不拦选择（签发时服务端仍实时判）——签发那一刻公告可能已改，标记以签发结果为准
    const monitorable = await this.monitor.monitorableForProjects(rows);
    // 出口白名单：判定用的 companyId/projectManagementItemId 不随行外发（与 toCameraRow 同款做法），响应 = 原四列 + monitorable
    return rows.map(r => ({ id: r.id, projectCode: r.projectCode, name: r.name, stage: r.stage, monitorable: monitorable.get(r.id) ?? false }));
  }

  @Post('tokens')
  @ApiOperation({ summary: '签发监督观看链接（令牌只返回一次）' })
  async issueToken(@Body() dto: IssueTokenDto, @Req() req: Request) {
    const meta = reqMeta(req);
    // 先确认项目在经办人公司视野内（不存在的不在此拦——交给服务层的「不存在」404）
    const project = await this.prisma.bidProject.findUnique({ where: { id: dto.projectId }, select: { companyId: true } });
    if (project) await this.assertProjectInScope(project.companyId, actorOf(req), '该项目不属于本公司，不能签发监督链接');
    // 地点闸（§11.3）排在公司隔离之后：只有监控场所的开标可签发监督链接，地点是客观事实、admin 不豁免。
    // 不存在的项目仍交给服务层的 404（与上一行同口径，不以地点文案顶替「不存在」）
    if (project && !(await this.monitor.isProjectAtMonitoredLocation(dto.projectId))) {
      throw new ForbiddenException('该项目开标地点不在视频监控场所，不能签发监督链接');
    }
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
  async listTokens(@Req() req: Request) {
    const scope = await this.companyScope.resolveScope(actorOf(req));
    // 令牌只存项目编号快照（无外键）：非 admin 先取本公司项目集再按它过滤令牌——最近 100 条的分页不被他公司链接挤占
    const where = scope.all
      ? {}
      : { projectId: { in: (await this.prisma.bidProject.findMany({ where: this.companyScope.filter(scope), select: { id: true } })).map(p => p.id) } };
    const rows = await this.prisma.monitorAccessToken.findMany({ where, orderBy: { createdAt: 'desc' }, take: 100 });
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
    // 吊销即收口桥上临时流名（spec §12.2）：不等它、失败也不影响吊销结果——
    // Redis 登记已随删流清掉，桥侧残留路径由回收（reconcileStale）兜底删除
    void this.mediamtx.deleteByToken(id).catch((err: unknown) => {
      this.logger.warn(`吊销监督链接后清理临时流名失败（${id}）：${err instanceof Error ? err.message : err}`);
    });
    return { ok: true };
  }

  @Get('tokens/:id/access-log')
  @ApiOperation({ summary: '监督链接访问记录' })
  async accessLog(@Param('id') id: string, @Req() req: Request) {
    const token = await this.prisma.monitorAccessToken.findUnique({ where: { id }, select: { projectId: true } });
    if (token) {
      // 链接不存在 → 下面回空列表（原语义）；存在则按其项目归属校验。项目行已删（快照编号对不上）→ 归属不明，非 admin 拒绝
      const project = await this.prisma.bidProject.findUnique({ where: { id: token.projectId }, select: { companyId: true } });
      await this.assertProjectInScope(project?.companyId, actorOf(req), '该监督链接不属于本公司，无权查看访问记录');
    }
    const rows = await this.prisma.monitorAccessLog.findMany({ where: { tokenId: id }, orderBy: { createdAt: 'desc' }, take: 200 });
    return rows.map(r => ({ id: r.id, cameraId: r.cameraId, action: r.action, ip: r.ip, createdAt: r.createdAt.toISOString() }));
  }

  /**
   * 项目归属校验（单条写/读端点用）：admin 全量；其余项目公司须在视野内，否则 403 COMPANY_SCOPE_FORBIDDEN。
   * 项目公司取 BidProject.companyId；存量无归属（null）回退操作人公司——与开评标主持人候选
   * （bid.service listHosts）同口径。项目行缺失（undefined）归属无从判断，非 admin 拒绝。
   */
  private async assertProjectInScope(projectCompanyId: string | null | undefined, actor: Actor | undefined, message: string): Promise<void> {
    const scope = await this.companyScope.resolveScope(actor);
    if (scope.all) return;
    // 非 admin 的视野恰为登录人公司（未归属账号为永假哨兵 NO_COMPANY，视作无公司）
    const operatorCompanyId = scope.companyIds[0] === NO_COMPANY ? null : scope.companyIds[0];
    const effective = projectCompanyId === undefined ? null : projectCompanyId ?? operatorCompanyId;
    if (effective == null || !scope.companyIds.includes(effective)) {
      throw new ForbiddenException({ error: message, code: 'COMPANY_SCOPE_FORBIDDEN' });
    }
  }
}
