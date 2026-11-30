import { BadRequestException, Controller, Get, INestApplication, ValidationPipe } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import type { NextFunction, Request, Response } from 'express';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PmiPendingJobController } from './pmi-pending-job.controller';
import { PmiPendingJobService } from './pmi-pending-job.service';
import { ProjectManagementModule } from './project-management.module';

describe('PmiPendingJobController', () => {
  it('任务已结束 → { status: "done", result }，且按发起人取', async () => {
    const waitJob = jest.fn().mockResolvedValue({ settled: true, result: { a: 1 } });
    const controller = new PmiPendingJobController({ waitJob } as never);
    await expect(controller.getPendingJob('job-1', { sub: 'u1' } as never)).resolves.toEqual({ status: 'done', result: { a: 1 } });
    expect(waitJob).toHaveBeenCalledWith('job-1', 'u1');
  });
  it('未结束 → { status: "running" }', async () => {
    const controller = new PmiPendingJobController({ waitJob: jest.fn().mockResolvedValue({ settled: false }) } as never);
    await expect(controller.getPendingJob('job-1', { sub: 'u1' } as never)).resolves.toEqual({ status: 'running' });
  });
  it('任务失败 → 原错误原样抛出', async () => {
    const err = new BadRequestException({ error: '业务拒绝', code: 'BIZ_REJECTED' });
    const controller = new PmiPendingJobController({ waitJob: jest.fn().mockRejectedValue(err) } as never);
    await expect(controller.getPendingJob('job-1', { sub: 'u1' } as never)).rejects.toBe(err);
  });
  it('类级角色为 leader / admin / staff', () => {
    expect(Reflect.getMetadata(ROLES_KEY, PmiPendingJobController)).toEqual(['leader', 'admin', 'staff']);
  });

  // ── 以下为简报之外的补充（连同文件末尾的 HTTP 一组）：钉住的都是简报里明文写了、上面 4 条直接调方法验不出来的接线 ──

  it('登记在 ProjectManagementModule 的 controllers 里（漏登记不报错，路由直接不存在）', () => {
    const controllers = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, ProjectManagementModule) as unknown[];
    expect(controllers).toContain(PmiPendingJobController);
  });
});

/** 对照路由：与重取路由同在一个测试应用、同受一个限流器约束，只是没标 @SkipThrottle() */
@Controller('t/throttle-control')
class ThrottleControlController {
  @Get()
  control() {
    return { ok: true };
  }
}

// ── 简报之外的补充：路由、两个参数装饰器、管道与限流的接线，只有发真实请求才验得出来 ──
describe('PmiPendingJobController over HTTP', () => {
  const JOB_ID = '3b241101-e2bb-4255-8caf-4136c566a962';
  const POLL_URL = `/api/project-management/pending-jobs/${JOB_ID}`;
  let app: INestApplication;
  let waitJob: jest.Mock;

  beforeAll(async () => {
    waitJob = jest.fn();
    const ref = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1 }])],
      controllers: [PmiPendingJobController, ThrottleControlController],
      providers: [
        { provide: PmiPendingJobService, useValue: { waitJob } },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
      ],
    }).compile();
    app = ref.createNestApplication();
    // 全局前缀与全局管道同 main.ts：重取地址连同 /api 前缀整条对上操作日志的排除项
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    // 这份测试应用没有全局 AuthGuard：登录态由中间件打上去（生产由 AuthGuard 保证存在）
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as Request & { user?: { sub: string } }).user = { sub: 'u1' };
      next();
    });
    await app.init();
  });

  beforeEach(() => {
    waitJob.mockReset();
    waitJob.mockResolvedValue({ settled: false });
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /api/project-management/pending-jobs/:jobId：单号与发起人原样交给登记表', async () => {
    waitJob.mockResolvedValue({ settled: true, result: { a: 1 } });
    await request(app.getHttpServer()).get(POLL_URL).expect(200, { status: 'done', result: { a: 1 } });
    expect(waitJob).toHaveBeenCalledTimes(1);
    expect(waitJob).toHaveBeenCalledWith(JOB_ID, 'u1');
  });

  it('单号不是 UUID：400，不查登记表', async () => {
    await request(app.getHttpServer()).get('/api/project-management/pending-jobs/not-a-uuid').expect(400);
    expect(waitJob).not.toHaveBeenCalled();
  });

  it('长轮询不计入全局限流：限流器设成每分钟 1 次，连取 3 次都不被拒', async () => {
    await request(app.getHttpServer()).get(POLL_URL).expect(200, { status: 'running' });
    await request(app.getHttpServer()).get(POLL_URL).expect(200, { status: 'running' });
    await request(app.getHttpServer()).get(POLL_URL).expect(200, { status: 'running' });
    // 对照：同一个限流器下，没标 @SkipThrottle() 的路由第 2 次就被拒——限流器在这份测试应用里是生效的
    await request(app.getHttpServer()).get('/api/t/throttle-control').expect(200, { ok: true });
    await request(app.getHttpServer()).get('/api/t/throttle-control').expect(429);
  });
});
