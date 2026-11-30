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
import { TenderSampleService } from './tender-sample.service';
import {
  CreateTenderFieldSampleDto,
  UpdateTenderFieldSampleDto,
  QueryTenderFieldSampleDto,
} from './dto/tender-field-sample.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { ApiOperation } from '@nestjs/swagger';

@Controller('tender-sample')
@Roles('leader', 'admin', 'staff')
export class TenderSampleController {
  constructor(private readonly tenderSampleService: TenderSampleService) {}

  @Post()
  @ApiOperation({ summary: '新建字段范文' })
  create(@Body() dto: CreateTenderFieldSampleDto) {
    return this.tenderSampleService.create(dto);
  }

  @Get()
  @ApiOperation({ summary: '按字段查询范文' })
  findByFieldKey(@Query() dto: QueryTenderFieldSampleDto) {
    return this.tenderSampleService.findByFieldKey(dto);
  }

  @Patch(':id')
  @ApiOperation({ summary: '更新字段范文' })
  update(@Param('id') id: string, @Body() dto: UpdateTenderFieldSampleDto) {
    return this.tenderSampleService.update(id, dto);
  }

  @Patch(':id/toggle-favorite')
  @ApiOperation({ summary: '收藏/取消收藏范文' })
  toggleFavorite(@Param('id') id: string) {
    return this.tenderSampleService.toggleFavorite(id);
  }

  @Delete(':id')
  @ApiOperation({ summary: '删除字段范文' })
  remove(@Param('id') id: string) {
    return this.tenderSampleService.remove(id);
  }
}
