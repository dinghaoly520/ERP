/** 处理中任务的重取端点（2026-11-25 spec §4.1）：结果型路由在等待上限内没跑完时回 202 与单号，
 *  前端凭单号在这里长轮询取结果（PmiPendingJobService.waitJob）。
 *
 *  路径与 operation-log.filter.ts 里重取轮询的排除项逐字对应，前端封装层也按这个地址重取——改路径须同步那两处。
 *  不挂 PmiOwnershipGuard：归属按单号的发起人判（别人的单号与不存在的单号同样是 404），与项目无关。 */
import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { Roles } from '../common/decorators/roles.decorator';
import { PmiPendingJobService } from './pmi-pending-job.service';

@Roles('leader', 'admin', 'staff')
@Controller('project-management/pending-jobs')
export class PmiPendingJobController {
  constructor(private readonly pendingJobs: PmiPendingJobService) {}

  /** 未结束：最多等一个长轮询的时长，到头回 { status: 'running' }；已结束：{ status: 'done', result }。
   *  任务失败时 waitJob 抛出保存的原始异常，这里不接，由全局异常过滤器按同步请求的格式返回。 */
  @Get(':jobId')
  @SkipThrottle() // 长轮询不占每人每分钟的全局限流
  async getPendingJob(
    @Param('jobId', new ParseUUIDPipe()) jobId: string, // 单号是 randomUUID() 生成的
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    const outcome = await this.pendingJobs.waitJob(jobId, user?.sub);
    return outcome.settled ? { status: 'done', result: outcome.result } : { status: 'running' };
  }
}
