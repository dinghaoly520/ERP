import { Module } from '@nestjs/common';
import { SiteMonitorAdminController } from './site-monitor-admin.controller';
import { SiteMonitorViewController } from './site-monitor-view.controller';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';

/**
 * 现场监控（2026-12-29 spec）。
 *  - 管理面：摄像机 CRUD / 连通性测试 / 监督链接签发·列表·吊销·访问记录（签发面按公司隔离）；
 *  - 观看面：监督令牌（t）免登录 / 内部登录 + projectId 双通道，阶段闸实时核验（SiteMonitorViewController）。
 * PrismaService 与 CompanyScopeService 均为 @Global() 导出（PrismaModule / CompanyScopeModule），无需在此导入。
 * 本模块在 AppModule 的登记由后续任务完成。
 */
@Module({
  controllers: [SiteMonitorAdminController, SiteMonitorViewController],
  providers: [SiteMonitorService, MonitorTokenService],
})
export class SiteMonitorModule {}
