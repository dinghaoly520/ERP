import { Module } from '@nestjs/common';
import { SupplierModule } from '../supplier/supplier.module';
import { ExpertModule } from '../expert/expert.module';
import { BigscreenController } from './bigscreen.controller';
import { BigscreenService } from './bigscreen.service';

/** 大屏公开聚合（:3010）——供应商/专家计数经两家模块复用现有服务（口径单源，不重写） */
@Module({
  imports: [SupplierModule, ExpertModule],
  controllers: [BigscreenController],
  providers: [BigscreenService],
})
export class BigscreenModule {}