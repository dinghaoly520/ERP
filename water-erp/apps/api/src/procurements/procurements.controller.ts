import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Query,
  Param,
  Body,
  Req,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { ResultStatus } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ProcurementsService } from './procurements.service';
import { CreateProcurementRoundDto } from './dto/create-procurement-round.dto';
import { UpdateProcurementRoundDto } from './dto/update-procurement-round.dto';
import { QueryProcurementsDto } from './dto/query-procurements.dto';
import { CompanyScopeService } from '../company/company-scope';
import { canViewGlobalBusinessData } from '../auth/auth-scope';
import { portalSourceOf } from '../common/portal-source.util';
import { ApiOperation } from '@nestjs/swagger';

@Controller('procurements')
export class ProcurementsController {
  constructor(
    private readonly procurementsService: ProcurementsService,
    private readonly companyScope: CompanyScopeService,
  ) {}

  @Get()
  @ApiOperation({ summary: '采购台账列表' })
  @Roles('leader', 'admin')
  async findAll(
    @Query() query: QueryProcurementsDto,
    @Query('companyId') companyId: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req?: Request,
  ) {
    if (!canViewGlobalBusinessData(user.role)) {
      throw new ForbiddenException('普通账号无法查看采购台账。');
    }
    const scope = await this.companyScope.resolveScope(user, companyId, portalSourceOf(req));
    return this.procurementsService.findAll(query, user, this.companyScope.filter(scope));
  }

  /** 按采购单位（创建人所属公司）全量分组计数——「按采购单位规整」chip 的全量口径（与列表同 where） */
  @Get('company-counts')
  @ApiOperation({ summary: '采购台账按采购单位分组计数' })
  @Roles('leader', 'admin')
  async getCompanyCounts(
    @Query() query: QueryProcurementsDto,
    @Query('companyId') companyId: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    if (!canViewGlobalBusinessData(user.role)) {
      throw new ForbiddenException('普通账号无法查看采购台账。');
    }
    const scope = await this.companyScope.resolveScope(user, companyId);
    return this.procurementsService.companyCounts(query, this.companyScope.filter(scope));
  }

  @Get('stats')
  @ApiOperation({ summary: '采购台账统计' })
  @Roles('leader', 'admin')
  async getStats(
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('companyId') companyId?: string, // 仅 admin 生效：切换查看单公司
    @Query('searchKeyword') searchKeyword?: string,
    @Query('procurementMethod') procurementMethod?: string,
    @Query('resultStatus') resultStatus?: string,
    @Query('abnormalOnly') abnormalOnly?: string,
    @Query('departmentId') departmentId?: string,
    @Query('createdById') createdById?: string,
    @CurrentUser() user?: AuthenticatedUser,
    @Req() req?: Request,
  ) {
    if (!canViewGlobalBusinessData(user?.role ?? '')) {
      throw new ForbiddenException('普通账号无法查看采购台账。');
    }
    // resultStatus 裸 string 直入 Prisma where 会抛校验错 500——对齐 list 端点
    // DTO 的 @IsEnum 语义，非法值 400（评审 F7，2026-11-03）
    if (resultStatus != null && resultStatus !== '' && !Object.values(ResultStatus).includes(resultStatus as ResultStatus)) {
      throw new BadRequestException('无效的结果状态筛选值');
    }
    const scope = await this.companyScope.resolveScope(user, companyId, portalSourceOf(req));
    // 汇总与列表同参（P1-2 口径漂移修复，2026-11-03；方式筛选 2026-11-03 评审 F3 补齐）
    return this.procurementsService.getStats(startDate, endDate, user, this.companyScope.filter(scope), {
      searchKeyword,
      procurementMethod,
      resultStatus: (resultStatus as ResultStatus) || undefined,
      abnormalOnly: abnormalOnly === 'true',
      departmentId,
      createdById,
    });
  }

  @Get('methods')
  @ApiOperation({ summary: '采购方式枚举' })
  @Roles('leader', 'admin', 'bid_host', 'staff')
  getMethods() {
    return this.procurementsService.getProcurementMethods();
  }

  /** 台账筛选项枚举（:3011，2026-11-19）：部门 + 经办人（公司口径收口） */
  @Get('filter-dimensions')
  @ApiOperation({ summary: '台账筛选项枚举（部门+经办人）' })
  @Roles('leader', 'admin', 'bid_host', 'staff')
  getFilterDimensions(@CurrentUser() user: AuthenticatedUser, @Req() req: Request) {
    return this.companyScope
      .resolveScope(user, undefined, portalSourceOf(req))
      .then((scope) => this.procurementsService.getFilterDimensions(this.companyScope.filter(scope)));
  }

  /** 国资监管采购领域数据提取：项目 18 项、供应商 7 项；组织结构树写入逻辑待确认。
   *  仅管理员可调用；canViewGlobalBusinessData 对 leader 的放行不适用于此端点。 */
  @Get('sasac-extract')
  @ApiOperation({ summary: '国资监管采购数据提取（admin）' })
  @Roles('admin')
  async sasacExtract(@Query('companyId') companyId: string | undefined, @CurrentUser() user: AuthenticatedUser) {
    if (!canViewGlobalBusinessData(user.role)) {
      throw new ForbiddenException('普通账号无法查看采购台账。');
    }
    const scope = await this.companyScope.resolveScope(user, companyId);
    return this.procurementsService.sasacExtract(this.companyScope.filter(scope));
  }

  @Get(':id')
  @ApiOperation({ summary: '采购轮次详情' })
  @Roles('leader', 'admin', 'bid_host', 'staff')
  async findOne(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    const scope = await this.companyScope.resolveScope(user);
    return this.procurementsService.findOne(id, user, this.companyScope.filter(scope));
  }

  @Post()
  @ApiOperation({ summary: '新建采购轮次' })
  @Roles('leader', 'admin', 'bid_host', 'staff')
  async create(
    @Body() createDto: CreateProcurementRoundDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const stamp = await this.companyScope.stampFor(user);
    return this.procurementsService.create(createDto, user.sub, stamp);
  }

  @Put(':id')
  @ApiOperation({ summary: '更新采购轮次' })
  @Roles('leader', 'admin', 'bid_host', 'staff')
  async update(
    @Param('id') id: string,
    @Body() updateDto: UpdateProcurementRoundDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const scope = await this.companyScope.resolveScope(user);
    return this.procurementsService.update(id, updateDto, user, this.companyScope.filter(scope));
  }

  @Post(':id/recycle')
  @ApiOperation({ summary: '采购轮次移入回收站' })
  @Roles('leader', 'admin', 'bid_host', 'staff')
  async moveToRecycleBin(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    const scope = await this.companyScope.resolveScope(user);
    return this.procurementsService.moveToRecycleBin(id, user, this.companyScope.filter(scope));
  }

  @Post(':id/restore')
  @ApiOperation({ summary: '采购轮次从回收站恢复' })
  @Roles('leader', 'admin', 'bid_host', 'staff')
  async restoreFromRecycleBin(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    const scope = await this.companyScope.resolveScope(user);
    return this.procurementsService.restoreFromRecycleBin(id, user, this.companyScope.filter(scope));
  }

  @Delete(':id')
  @ApiOperation({ summary: '删除采购轮次' })
  @Roles('leader', 'admin', 'bid_host', 'staff')
  async remove(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    const scope = await this.companyScope.resolveScope(user);
    return this.procurementsService.remove(id, user, this.companyScope.filter(scope));
  }
}
