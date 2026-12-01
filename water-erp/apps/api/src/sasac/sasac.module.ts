import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { ProcurementsModule } from '../procurements/procurements.module';
import { NotificationModule } from '../notification/notification.module';
import { SasacService } from './sasac.service';
import { SasacShuiliExtractService } from './sasac-shuili.extract';
import { SasacOpenAuthGuard } from './sasac-open-auth.guard';
import { SasacPublishController } from './sasac-publish.controller';
import { SasacOpenController, SasacOpenShuiliController } from './sasac-open.controller';

@Module({
  imports: [PrismaModule, ProcurementsModule, NotificationModule],
  controllers: [SasacPublishController, SasacOpenController, SasacOpenShuiliController],
  providers: [SasacService, SasacShuiliExtractService, SasacOpenAuthGuard],
  exports: [SasacService],
})
export class SasacModule {}
