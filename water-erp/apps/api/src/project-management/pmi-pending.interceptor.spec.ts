import {
  BadRequestException,
  Body,
  Controller,
  INestApplication,
  Logger,
  Module,
  Post,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import type { NextFunction, Request, Response } from 'express';
import { OperationLogInterceptor } from '../operation-log/operation-log.interceptor';
import { LogResourceService } from '../operation-log/log-resource.service';
import { OperationLogService } from '../operation-log/operation-log.service';
import { PmiPendingJobService } from './pmi-pending-job.service';
import { PMI_PENDING_DEFAULTS } from './pmi-pending.util';
import { PMI_PENDING_LABEL, PmiPending, PmiPendingInterceptor } from './pmi-pending.interceptor';
import { ProjectManagementController } from './project-management.controller';

// 路径必须以 /api 开头：操作日志拦截器对非 /api 前缀的请求直接放行，否则下面关于操作日志的断言永远不成立
@Controller('api/t')
class DummyController {
  @PmiPending('slow')
  @Post('slow')
  slow(@Body() body: { ms: number; fail?: boolean }) {
    return new Promise<{ ok: true }>((resolve, reject) => setTimeout(
      () => (body.fail ? reject(new Error('后台失败')) : resolve({ ok: true })), body.ms));
  }

  @Post('plain')
  plain() { return { plain: true }; }

  // ── 以下两条路由只供文末的补充用例使用 ──

  /** 处理函数当场抛出业务异常（形如「标记完成」的完成闸缺件） */
  @PmiPending('reject')
  @Post('reject')
  reject(): never {
    throw new BadRequestException({ error: '缺件', code: 'ARCHIVE_GATE_MISSING' });
  }

  /** 发起人与到达时刻的接线：这两项由 beforeAll 里的中间件打到请求上 */
  @PmiPending('arrived')
  @Post('arrived')
  arrived() { return { arrived: true }; }
}

@Module({
  controllers: [DummyController],
  providers: [
    PmiPendingJobService,
    { provide: OperationLogService, useValue: { create: jest.fn().mockResolvedValue(undefined) } },
    // 拦截器收尾时查项目名：这份测试应用没有数据库，按「没有可查的参数」处理
    { provide: LogResourceService, useValue: { resolve: () => null } },
    { provide: APP_INTERCEPTOR, useClass: OperationLogInterceptor },
  ],
})
class DummyModule {}

const LABELS: Record<string, string> = {
  extractInitiation: 'extract-initiation', extractDemand: 'extract-demand', aiIdentifyField: 'ai-identify-field',
  updateStage: 'update-stage', analyzeProject: 'analyze', analyzeStep: 'analyze-step',
  parseAnnouncementFields: 'parse-announcement-fields', extractTenderFields: 'extract-tender-fields',
  analyzeDirectProcurement: 'analyze-direct-procurement', recommendSuppliersForProject: 'recommend-suppliers',
  checkSupplierChange: 'check-supplier-change', optimizeInitiation: 'optimize-initiation',
  refreshProjectSummary: 'refresh-summary', aiPolishAttachmentSelection: 'attachment-ai-polish',
  extractQualificationClauses: 'extract-qualification-clauses',
  // 2026-12-22 合同校验：读合同正本（扫描件识别分钟级）＋单次模型判定（60 秒预算）——同步等不到即转后台
  verifyContract: 'contract-verify',
};

describe('PmiPending over HTTP', () => {
  let app: INestApplication;
  let oplog: { create: jest.Mock };
  const saved = { ...process.env };
  beforeAll(async () => {
    process.env.PM_PENDING_WAIT_MS = '60';
    process.env.PM_PENDING_MIN_WAIT_MS = '10';
    // 转后台后的失败会由任务登记表记一条带堆栈的 ERROR：先静音（同 pmi-pending-job.service.spec.ts 的做法）
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const ref = await Test.createTestingModule({ imports: [DummyModule] }).compile();
    app = ref.createNestApplication();
    oplog = app.get(OperationLogService);
    // 登录态与请求到达打点的替身（这份测试应用里没有全局 AuthGuard，打点中间件要任务 9 才挂）：只打一条专用路由
    app.use((req: Request, _res: Response, next: NextFunction) => {
      if (req.path !== '/api/t/arrived') return next();
      (req as Request & { arrivedAt?: number }).arrivedAt = 12345;
      (req as Request & { user?: { sub: string } }).user = { sub: 'u-77' };
      next();
    });
    await app.init();
  });
  afterAll(async () => {
    await app.close();
    for (const k of ['PM_PENDING_WAIT_MS', 'PM_PENDING_MIN_WAIT_MS']) delete process.env[k];
    Object.assign(process.env, saved);
    jest.restoreAllMocks();
  });

  it('没标装饰器的路由照常', async () => {
    await request(app.getHttpServer()).post('/api/t/plain').send({}).expect(201, { plain: true });
  });

  it('期限内完成：照常 201 与原响应体', async () => {
    await request(app.getHttpServer()).post('/api/t/slow').send({ ms: 5 }).expect(201, { ok: true });
  });

  it('超时转后台：202 带单号；任务结束后操作日志记最终状态', async () => {
    oplog.create.mockClear();
    const res = await request(app.getHttpServer()).post('/api/t/slow').send({ ms: 400 }).expect(202);
    expect(res.body).toEqual({ pending: true, jobId: expect.any(String) });
    expect(oplog.create).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(oplog.create).toHaveBeenCalledTimes(1);
    expect(oplog.create.mock.calls[0][0]).toMatchObject({ statusCode: 200, path: '/api/t/slow' });
  });

  it('后台失败：仍是 202；任务结束后操作日志记 500', async () => {
    oplog.create.mockClear();
    await request(app.getHttpServer()).post('/api/t/slow').send({ ms: 400, fail: true }).expect(202);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(oplog.create).toHaveBeenCalledTimes(1);
    expect(oplog.create.mock.calls[0][0]).toMatchObject({ statusCode: 500 });
  });

  it.each(Object.entries(LABELS))('控制器方法 %s 标了 @PmiPending(%s)', (name, label) => {
    // 值类型是 object 而不是 unknown：Reflect.getMetadata 的第二参要求 Object，unknown 传不进去（ts-jest 带类型诊断）
    const proto = ProjectManagementController.prototype as unknown as Record<string, object>;
    expect(Reflect.getMetadata(PMI_PENDING_LABEL, proto[name])).toBe(label);
  });

  it('附件上传不标 @PmiPending（由上传协调服务处理）', () => {
    expect(Reflect.getMetadata(PMI_PENDING_LABEL, ProjectManagementController.prototype.uploadStageAttachment)).toBeUndefined();
  });

  // ── 以下 7 条为简报之外的补充：钉住的都是简报或任务说明里明文写了、上面 19 条验不出来的行为 ──

  /** 等登记表里的在途任务都结束。前面有用例中途失败时会留下还在跑的后台任务：占名额、结束时补记操作日志，
   *  不先等掉会串进后面关于名额与操作日志条数的断言 */
  const settleDown = async () => {
    const jobs = app.get(PmiPendingJobService);
    while (jobs.runningCount > 0) await new Promise((resolve) => setTimeout(resolve, 10));
    // 任务结束的回调经微任务才到：再让出一拍，补记的操作日志落定
    await new Promise((resolve) => setTimeout(resolve, 10));
  };

  it('期限内完成：操作日志照常在响应时记响应的状态码 201，只记一条', async () => {
    await settleDown();
    oplog.create.mockClear();
    await request(app.getHttpServer()).post('/api/t/slow').send({ ms: 5 }).expect(201, { ok: true });
    // 记的是响应的 201，不是任务结算里的 200：转后台的标记只在真的转后台之后才打
    expect(oplog.create).toHaveBeenCalledTimes(1);
    expect(oplog.create.mock.calls[0][0]).toMatchObject({ statusCode: 201, path: '/api/t/slow' });
  });

  it('等待期内处理函数抛出业务异常：照常 400、错误体原样，操作日志当场记 400', async () => {
    await settleDown();
    oplog.create.mockClear();
    const res = await request(app.getHttpServer()).post('/api/t/reject').send({}).expect(400);
    // 这份测试应用没有全局异常过滤器：响应体就是异常自带的 { error, code }，生产上由过滤器补 statusCode 等字段
    expect(res.body).toEqual({ error: '缺件', code: 'ARCHIVE_GATE_MISSING' });
    expect(oplog.create).toHaveBeenCalledTimes(1);
    expect(oplog.create.mock.calls[0][0]).toMatchObject({ statusCode: 400, path: '/api/t/reject' });
  });

  it('登记表满员：503 照常抛出、不转后台，操作日志当场记 503', async () => {
    await settleDown();
    // 用别人的在途任务占满名额。直接调登记表，顺带钉住拦截器用的就是模块里的这一个实例
    const jobs = app.get(PmiPendingJobService);
    const fillers = Array.from({ length: PMI_PENDING_DEFAULTS.maxRunning }, () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      return { promise, release };
    });
    try {
      await Promise.all(fillers.map(({ promise }) => jobs.run('u9', 'filler', () => promise)));
      oplog.create.mockClear();
      const res = await request(app.getHttpServer()).post('/api/t/slow').send({ ms: 5 }).expect(503);
      expect(res.body).toEqual({ error: '系统繁忙，请稍后重试', code: 'PM_SYSTEM_BUSY' });
      expect(oplog.create).toHaveBeenCalledTimes(1);
      expect(oplog.create.mock.calls[0][0]).toMatchObject({ statusCode: 503, path: '/api/t/slow' });
    } finally {
      fillers.forEach(({ release }) => release());
    }
  });

  it('发起人、标签与请求到达时刻原样交给登记表', async () => {
    await settleDown();
    const run = jest.spyOn(app.get(PmiPendingJobService), 'run');
    try {
      await request(app.getHttpServer()).post('/api/t/arrived').send({}).expect(201, { arrived: true });
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0].slice(0, 2)).toEqual(['u-77', 'arrived']);
      expect(run.mock.calls[0][3]).toEqual({ arrivedAt: 12345, onSettled: expect.any(Function) });
    } finally {
      run.mockRestore();
    }
  });

  it.each(['extractInitiation', 'extractDemand'])('%s：文件拦截器在外层、限时等待在内层（请求体解析完才开始计时）', (name) => {
    const proto = ProjectManagementController.prototype as unknown as Record<string, object>;
    // 靠后的在内层。文件拦截器是工厂每次新造的匿名类实例，认不出名字，只能按位置断言
    const interceptors = Reflect.getMetadata('__interceptors__', proto[name]) as unknown[];
    expect(interceptors).toHaveLength(2);
    expect(interceptors[1]).toBe(PmiPendingInterceptor);
  });

  it('标了 @PmiPending 的恰好是这 16 个方法：其余路由（含附件上传）不经过限时等待', () => {
    const proto = ProjectManagementController.prototype;
    const tagged = Object.getOwnPropertyNames(proto).filter((name) => Reflect.hasMetadata(PMI_PENDING_LABEL, proto[name]));
    expect(tagged.sort()).toEqual(Object.keys(LABELS).sort());
  });
});
