import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { ProcurementsModule } from '../procurements/procurements.module';
import { NotificationModule } from '../notification/notification.module';
import { SasacService } from './sasac.service';
import { SasacOpenAuthGuard } from './sasac-open-auth.guard';
import { SasacPublishController } from './sasac-publish.controller';
import { SasacOpenController } from './sasac-open.controller';

@Module({
  imports: [PrismaModule, ProcurementsModule, NotificationModule],
  controllers: [SasacPublishController, SasacOpenController],
  providers: [SasacService, SasacOpenAuthGuard],
  exports: [SasacService],
})
export class SasacModule {}
