import {
  Controller,
  Get,
  Param,
  Post,
  Delete,
  Body,
  Query,
} from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { Roles } from '../common/decorators/roles.decorator';
import { TenderHistoryService } from './tender-history.service';
import {
  CreateTenderHistoryDto,
  QueryTenderHistoryDto,
} from './dto/tender-history.dto';
import { ApiOperation } from '@nestjs/swagger';

@Controller('tender-history')
@Roles('admin', 'leader', 'staff')
export class TenderHistoryController {
  constructor(private readonly tenderHistoryService: TenderHistoryService) {}

  @Post()
  @ApiOperation({ summary: '新建历史记录' })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateTenderHistoryDto,
  ) {
    return this.tenderHistoryService.create(dto, user);
  }

  @Get()
  @ApiOperation({ summary: '历史记录列表' })
  findMany(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: QueryTenderHistoryDto,
  ) {
    return this.tenderHistoryService.findMany(query, user);
  }

  @Get(':id')
  @ApiOperation({ summary: '历史记录详情' })
  findOne(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.tenderHistoryService.findOne(id, user);
  }

  @Delete(':id')
  @ApiOperation({ summary: '删除历史记录' })
  delete(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.tenderHistoryService.delete(id, user);
  }

  /** 清空当前用户该类型全部记录（「清空历史」）。无参 DELETE 与 @Delete(':id') 路径不冲突。 */
  @Delete()
  @ApiOperation({ summary: '清空当前用户该类型历史记录' })
  clearByType(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: QueryTenderHistoryDto,
  ) {
    return this.tenderHistoryService.clearMine(query.documentType, user);
  }
}
