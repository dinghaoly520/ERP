import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD, APP_FILTER } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { WorkflowModule } from './workflow/workflow.module';
import { TenderClarificationModule } from './tender-clarification/tender-clarification.module';
import { RedisModule } from './redis/redis.module';
import { CaModule } from './ca/ca.module';
import { SiteMonitorModule } from './site-monitor/site-monitor.module';
import { SITE_MONITOR_IP_THROTTLER } from './site-monitor/site-monitor-view.controller';
import { VerificationModule } from './verification/verification.module';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { CompanyScopeModule } from './company/company-scope';
import { BidModule } from './bid/bid.module';
import { SupplierModule } from './supplier/supplier.module';
import { NotificationModule } from './notification/notification.module';
import { UploadModule } from './upload/upload.module';
import { VisitorModule } from './visitor/visitor.module';
import { AnnouncementModule } from './announcement/announcement.module';
import { SupplierPortalModule } from './supplier-portal/supplier-portal.module';
import { ContractModule } from './contract/contract.module';
import { PrequalModule } from './prequal/prequal.module';
import { FrameworkModule } from './framework/framework.module';
import { PerformanceModule } from './performance/performance.module';
import { ExpertModule } from './expert/expert.module';
import { AiModule } from './ai';
import { ProcurementModule } from './procurement/procurement.module';
import { ProcurementsModule } from './procurements/procurements.module';
import { BigscreenModule } from './bigscreen/bigscreen.module';
import { SasacModule } from './sasac/sasac.module';
import { AuditModule } from './audit/audit.module';
import { OperationLogModule } from './operation-log/operation-log.module';
import { MetricsModule } from './metrics/metrics.module';
import { AssistantModule } from './assistant/assistant.module';
import { SchedulerModule } from './scheduler/scheduler.module';
import { AlertsModule } from './alerts/alerts.module';
import { LocalAiModule } from './local-ai/local-ai.module';
import { StorageModule } from './storage/storage.module';
import { AiBidAnalysisModule } from './ai-bid-analysis/ai-bid-analysis.module';
import { BullModule } from '@nestjs/bullmq';
import { AuthGuard } from './auth/auth.guard';
import { PortRouteGuard } from './auth/port-route.guard';
import { PairingScopeGuard } from './auth/pairing-scope.guard';
import { RolesGuard } from './common/guards/roles.guard';
// ── 采购中心迁入模块 ──
import { UserSettingsModule } from './user-settings/user-settings.module';
import { DraftModule } from './draft/draft.module';
import { TenderSampleModule } from './tender-sample/tender-sample.module';
import { TenderHistoryModule } from './tender-history/tender-history.module';
import { ProgressModule } from './progress/progress.module';
import { WorkArrangementsModule } from './work-arrangements/work-arrangements.module';
import { ProjectManagementModule } from './project-management/project-management.module';
import { ArchiveModule } from './archive/archive.module';
import { KnowledgeModule } from './knowledge/knowledge.module';
import { TenderReviewModule } from './tender-review/tender-review.module';
import { TenderWriteModule } from './tender-write/tender-write.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { SearchModule } from './search/search.module';
import { ChatModule } from './chat/chat.module';
import { OpeningHallModule } from './opening-hall/opening-hall.module';
import { SystemConfigModule } from './system-config/system-config.module';
import { BadgeModule } from './badge/badge.module';
import { AppController } from './app.controller';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { requestContextMiddleware } from './logging/request-context.middleware';
import { RequestMetaGuard } from './logging/request-meta.guard';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    BullModule.forRoot({
      connection: {
        url: process.env.REDIS_URL || 'redis://localhost:6380',
      },
    }),
    // 全局限流（CTS 4.8）；压测/性能验证可经 THROTTLE_LIMIT 临时调高
    // 第二个具名限流器 ip（2026-12-29 终审复审）：现场监控观看端按观看者计的 default 之上再叠按 IP 的总上限，
    // 堵「轮换随机 t 值无限打查库」的旁路；它带 skipIf 只对 SiteMonitorViewController 的路由生效，
    // 其余路由不额外计数（@nestjs/throttler v6 守卫对每个路由遍历全部已注册限流器，作用域只能靠 skipIf 收口）
    ThrottlerModule.forRoot([
      { ttl: Number(process.env.THROTTLE_TTL_MS ?? 60000), limit: Number(process.env.THROTTLE_LIMIT ?? 120) },
      SITE_MONITOR_IP_THROTTLER,
    ]),
    PrismaModule,
    CompanyScopeModule,
    RedisModule,
    CaModule,
    SiteMonitorModule,
    VerificationModule,
    AuthModule,
    BidModule,
    SupplierModule,
    NotificationModule,
    UploadModule,
    VisitorModule,
    AnnouncementModule,
    SupplierPortalModule,
    ContractModule,
    PrequalModule,
    FrameworkModule,
    PerformanceModule,
    ExpertModule,
    AiModule,
    ProcurementModule,
    ProcurementsModule,
    BigscreenModule,
    SasacModule,
    AuditModule,
    OperationLogModule,
    MetricsModule,
    AssistantModule,
    SchedulerModule,
    AlertsModule,
    LocalAiModule,
    StorageModule,
    AiBidAnalysisModule,
    // ── 采购中心迁入模块 ──
    UserSettingsModule,
    DraftModule,
    TenderSampleModule,
    TenderHistoryModule,
    ProgressModule,
    WorkArrangementsModule,
    ProjectManagementModule,
    ArchiveModule,
    KnowledgeModule,
    TenderReviewModule,
    TenderWriteModule,
    DashboardModule,
    SearchModule,
    ChatModule,
    OpeningHallModule,
    SystemConfigModule,
    BadgeModule,
    WorkflowModule, TenderClarificationModule,
  ],
    controllers: [AppController],
  providers: [
    // 请求元信息守卫：恒放行、不是鉴权守卫——一进来就把「控制器.方法、路由模式、中文动作」
    // 挂到请求上，让后面的守卫抛 401/403 时日志完成行也写得出这条请求在做什么。必须排
    // providers 最前，先于一切守卫执行。
    { provide: APP_GUARD, useClass: RequestMetaGuard },
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: PortRouteGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    // TAB-SYNC-01：平板配对受限令牌白名单守卫（链尾——scoped 请求默认拒绝 + pid 绑定）
    { provide: APP_GUARD, useClass: PairingScopeGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    // 写 '/'：Nest 拼上全局前缀后落到 Express 的挂载面是 /api/，同时覆盖裸 /api、/api/ 与更深路径，
    // 每个请求只进一次。别的写法都漏裸 /api（app.controller 的 @Get() 同时服务 /api 与 /api/）：
    // '{*splat}' 落成 /api/{*splat}；'*' 会被 Nest 的 LegacyRouteConverter 自动转换并打一条警告，
    // 转换后同样要 /api/ 之后还有一段才命中。也别写两条，中间件会每请求跑两遍。
    consumer.apply(requestContextMiddleware).forRoutes('/');
  }
}
