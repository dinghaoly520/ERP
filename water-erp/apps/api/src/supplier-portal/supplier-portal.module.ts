import { CaModule } from '../ca/ca.module';
import { Module } from '@nestjs/common';
import { SupplierPortalController } from './supplier-portal.controller';
import { SupplierPortalService } from './supplier-portal.service';
import { SupplierQualificationClauseService } from './qualification-clause.service';
import { ObjectionController } from './objection.controller';
import { ObjectionService } from './objection.service';
import { SignatureService } from '../common/crypto/signature.service';
import { DualEnvelopeService } from '../common/crypto/dual-envelope.service';
import { TenderClarificationModule } from '../tender-clarification/tender-clarification.module';
import { AuthModule } from '../auth/auth.module';
import { PrismaModule } from '../prisma/prisma.module';
import { AnnouncementModule } from '../announcement/announcement.module';
import { BidBackupModule } from '../bid-backup/bid-backup.module';
import { BidModule } from '../bid/bid.module';
import { NotificationModule } from '../notification/notification.module';
import { PrequalModule } from '../prequal/prequal.module';
import { FrameworkModule } from '../framework/framework.module';
import { PerformanceModule } from '../performance/performance.module';
import { SupplierModule } from '../supplier/supplier.module';

@Module({
  imports: [TenderClarificationModule, AuthModule, PrismaModule, AnnouncementModule, BidBackupModule, BidModule, NotificationModule, PrequalModule, FrameworkModule, PerformanceModule, CaModule, SupplierModule],
  controllers: [SupplierPortalController, ObjectionController],
  providers: [SupplierPortalService, SupplierQualificationClauseService, ObjectionService, SignatureService, DualEnvelopeService],
  exports: [SupplierPortalService, ObjectionService, DualEnvelopeService],
})
export class SupplierPortalModule {}
