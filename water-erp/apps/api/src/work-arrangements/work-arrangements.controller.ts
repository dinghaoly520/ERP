import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { Roles } from '../common/decorators/roles.decorator';
import { CreateWorkArrangementDto } from './dto/create-work-arrangement.dto';
import { CreateWorkArrangementNoteDto } from './dto/create-work-arrangement-note.dto';
import { CreateWorkArrangementTemplateDto } from './dto/create-work-arrangement-template.dto';
import { QueryWorkArrangementsDto } from './dto/query-work-arrangements.dto';
import { PostponeWorkArrangementReminderDto } from './dto/postpone-work-arrangement-reminder.dto';
import { UpdateWorkArrangementDto } from './dto/update-work-arrangement.dto';
import { UpdateWorkArrangementTemplateDto } from './dto/update-work-arrangement-template.dto';
import { WorkArrangementsService } from './work-arrangements.service';
import { ApiOperation } from '@nestjs/swagger';

@Controller('work-arrangements')
@Roles('admin', 'leader', 'staff')
export class WorkArrangementsController {
  constructor(
    private readonly workArrangementsService: WorkArrangementsService,
  ) {}

  @Get()
  @ApiOperation({ summary: '工作安排列表' })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: QueryWorkArrangementsDto,
  ) {
    return this.workArrangementsService.list(user.sub, query);
  }

  @Get('daily-plan')
  @ApiOperation({ summary: '每日计划' })
  dailyPlan(
    @CurrentUser() user: AuthenticatedUser,
    @Query('date') date?: string,
  ) {
    return this.workArrangementsService.buildDailyPlan(user.sub, date);
  }

  @Post('daily-plan/refresh')
  @ApiOperation({ summary: '重新生成每日计划' })
  async refreshDailyPlan(
    @CurrentUser() user: AuthenticatedUser,
    @Query('date') date?: string,
  ) {
    return this.workArrangementsService.regenerateDailyPlan(user.sub, date);
  }

  @Get('portrait')
  @ApiOperation({ summary: '工作安排画像' })
  portrait(@CurrentUser() user: AuthenticatedUser) {
    return this.workArrangementsService.getPortrait(user.sub);
  }

  @Post()
  @ApiOperation({ summary: '新建工作安排' })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateWorkArrangementDto,
  ) {
    return this.workArrangementsService.create(user.sub, user.role, dto);
  }

  @Patch(':id')
  @ApiOperation({ summary: '更新工作安排' })
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateWorkArrangementDto,
  ) {
    return this.workArrangementsService.update(user.sub, user.role, id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: '删除工作安排' })
  delete(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.workArrangementsService.delete(user.sub, id);
  }

  @Post(':id/postpone-reminder')
  @ApiOperation({ summary: '推迟提醒' })
  postponeReminder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: PostponeWorkArrangementReminderDto,
  ) {
    return this.workArrangementsService.postponeReminder(user.sub, id, dto);
  }

  @Post(':id/notes')
  @ApiOperation({ summary: '添加备注' })
  addNote(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: CreateWorkArrangementNoteDto,
  ) {
    return this.workArrangementsService.addNote(user.sub, id, dto);
  }
}
