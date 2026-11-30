import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { SasacService } from './sasac.service';
import { SasacOpenAuthGuard } from './sasac-open-auth.guard';
import { SasacPublishController } from './sasac-publish.controller';
import { SasacOpenController } from './sasac-open.controller';

@Module({
  imports: [PrismaModule],
  controllers: [SasacPublishController, SasacOpenController],
  providers: [SasacService, SasacOpenAuthGuard],
})
export class SasacModule {}
