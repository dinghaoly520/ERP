import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { AuthModule } from '../auth/auth.module';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { ArchiveModule } from '../archive/archive.module';
import { PrismaModule } from '../prisma/prisma.module';
import { LocalAiModule } from '../local-ai/local-ai.module';
import { StorageModule } from '../storage/storage.module';
import { ProjectManagementController } from './project-management.controller';
import { StageComplianceConfigService } from './stage-compliance-config.service';
import { StageComplianceController } from './stage-compliance.controller';
import { TimelineService } from './timeline.service';
import { ProjectChangeService } from './change.service';
import { ProjectManagementService } from './project-management.service';
import { PmiPendingJobService } from './pmi-pending-job.service';
import { PmiPendingJobController } from './pmi-pending-job.controller';
import { PmiStageUploadService } from './pmi-stage-upload.service';
import { QualificationClauseExtractService } from './qualification-clause-extract.service';
import { AiFieldExtractService } from './ai-field-extract.service';
import { TenderDraftService } from './tender-draft.service';
import { GbCodeService } from '../common/gb-code.service';
import { NotificationModule } from '../notification/notification.module';
import { SasacModule } from '../sasac/sasac.module';
import { BidModule } from '../bid/bid.module'; // ScoreStandardValidator（评分标准闸，2026-09-24）——已核无反向依赖，无环

@Module({
  imports: [AiModule, AuthModule, KnowledgeModule, LocalAiModule, PrismaModule, StorageModule, ArchiveModule, NotificationModule, BidModule, SasacModule],
  controllers: [StageComplianceController, ProjectManagementController, PmiPendingJobController],
  providers: [
    TimelineService,
    GbCodeService, StageComplianceConfigService, ProjectManagementService, TenderDraftService,
    ProjectChangeService,
    QualificationClauseExtractService,
    // 统一字段提取（各阶段附件、立项与合同提取共用一次模型调用）
    AiFieldExtractService,
    // 结果型路由限时等待的任务登记表：@PmiPending 拦截器按类型从所在模块取实例，必须在同一个模块里；
    // 上传协调服务也用它（阶段附件上传的提取段转后台）
    PmiPendingJobService, PmiStageUploadService],
  exports: [ProjectManagementService],
})
export class ProjectManagementModule {}
