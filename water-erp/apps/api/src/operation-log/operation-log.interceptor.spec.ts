import { BadRequestException, Logger } from '@nestjs/common';
import { lastValueFrom, of, Subject, throwError } from 'rxjs';
import { markOplogDeferred, settleDeferredOplog } from './deferred-oplog';
import { Test } from '@nestjs/testing';
import * as sanitizeUtil from './sanitize.util';
import { currentLogContext, runWithLogContext } from '../logging/request-context.storage';
import * as requestLine from '../logging/request-line';
import { LogResourceService } from './log-resource.service';
import { OperationLogInterceptor } from './operation-log.interceptor';
import { OperationLogService } from './operation-log.service';

function make(responseStatus = 200) {
  const req = {
    method: 'POST', path: '/api/t', originalUrl: '/api/t', body: {}, headers: {},
    query: {}, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' },
  } as never;
  const res = { statusCode: responseStatus };
  const service = { create: jest.fn().mockResolvedValue(undefined) };
  const resources = { resolve: jest.fn().mockReturnValue(null) };
  const interceptor = new OperationLogInterceptor(service as never, resources as never);
  const ctx = { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as never;
  return { req, service, resources, interceptor, ctx };
}

describe('OperationLogInterceptor', () => {
  it('普通请求：响应时按状态码记一条', async () => {
    const { service, interceptor, ctx } = make();
    await lastValueFrom(interceptor.intercept(ctx, { handle: () => of({ ok: true }) }));
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(service.create.mock.calls[0][0]).toMatchObject({ statusCode: 200, path: '/api/t' });
  });
  it('普通请求出错：按异常的状态码当场记一条，异常照旧抛给异常过滤器', async () => {
    const { service, interceptor, ctx } = make();
    const err = new BadRequestException('缺件');
    await expect(lastValueFrom(interceptor.intercept(ctx, { handle: () => throwError(() => err) }))).rejects.toBe(err);
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(service.create.mock.calls[0][0]).toMatchObject({ statusCode: 400, error: '[BAD_REQUEST] 缺件' }); // 日志完善后 error 列带错误码（设计稿 6.4）
  });
  it('转后台的请求：响应时不记，任务结束后按最终状态码记', async () => {
    const { req, service, interceptor, ctx } = make();
    markOplogDeferred(req);
    await lastValueFrom(interceptor.intercept(ctx, { handle: () => of({ pending: true }) }));
    expect(service.create).not.toHaveBeenCalled();
    settleDeferredOplog(req, { status: 400, error: new BadRequestException('缺件') });
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(service.create.mock.calls[0][0]).toMatchObject({ statusCode: 400 });
    expect((req as { __oplogRecorded?: boolean }).__oplogRecorded).toBe(true);
  });
  it('等待上限内结束的请求（没标记转后台）：任务结束回调不记，响应时照常记响应的状态码', async () => {
    const { req, service, interceptor, ctx } = make(201);
    const response = new Subject();
    const done = lastValueFrom(interceptor.intercept(ctx, { handle: () => response }));
    // 等待上限内就结束的任务同样会调结束回调，这时请求没有、也不会被标记转后台
    expect(settleDeferredOplog(req, { status: 200, error: null })).toBe(false);
    expect(service.create).not.toHaveBeenCalled();
    response.next({ ok: true });
    response.complete();
    await done;
    expect(service.create).toHaveBeenCalledTimes(1);
    // 记的是响应的状态码（POST 的 201），不是结算里的 200
    expect(service.create.mock.calls[0][0]).toMatchObject({ statusCode: 201 });
  });
  it('转后台的请求在响应环节出错：照旧当场记错误，任务结束后不再记第二条', async () => {
    const { req, service, interceptor, ctx } = make();
    markOplogDeferred(req);
    const err = new Error('写响应失败');
    await expect(lastValueFrom(interceptor.intercept(ctx, { handle: () => throwError(() => err) }))).rejects.toBe(err);
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(service.create.mock.calls[0][0]).toMatchObject({ statusCode: 500, error: '[INTERNAL_ERROR] 写响应失败 | 原始: 写响应失败' }); // 同上
    expect(settleDeferredOplog(req, { status: 200, error: null })).toBe(false);
    expect(service.create).toHaveBeenCalledTimes(1);
  });
});

describe('OperationLogInterceptor 请求完成行（设计稿 6.3）', () => {
  let svc: { create: jest.Mock };
  let resources: { resolve: jest.Mock };
  let spies: Record<'log' | 'warn' | 'error', jest.SpyInstance>;
  let saved: Record<string, string | undefined>;
  const identity = { userId: 'u1', username: 'Swhi-CGZX-05', role: 'staff', displayName: '彭强' };
  // 样本取一条真实业务读（专家个人资料）。原样本 /api/auth/me 是会话自检，2026-12-02 起入排除表——
  // 拦截器对排除表路径直接放行，拿它当「普通请求」样本会让下面整组完成行用例测不到东西
  const baseReq = () => ({
    method: 'GET', path: '/api/expert/profile', originalUrl: '/api/expert/profile', url: '/api/expert/profile', headers: {}, socket: {},
    route: { path: '/api/expert/profile' },
    handlerMeta: { handler: 'ExpertController.getProfile', route: '/api/expert/profile', action: '专家个人资料' },
  }) as any;
  const ctxFor = (req: any) => ({ switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ statusCode: 200 }) }) }) as any;
  const inRequest = <T>(req: any, body: () => T) =>
    runWithLogContext({ requestId: '4be10a77', kind: 'http', startedAt: Date.now() - 50, identity, portal: 'web' }, body);
  const build = async () => {
    const mod = await Test.createTestingModule({
      providers: [OperationLogInterceptor, { provide: OperationLogService, useValue: svc }, { provide: LogResourceService, useValue: resources }],
    }).compile();
    // Nest 的 TestingModule.compile 会经 Logger.prototype.log 打一行「RootTestModule dependencies initialized」，
    // 被 beforeEach 装的 spy 记进计数——compile 后清掉，只数请求完成行的输出
    spies.log.mockClear();
    return mod.get(OperationLogInterceptor);
  };
  const fail = (err: () => unknown) => ({ handle: () => throwError(err) });

  beforeEach(async () => {
    saved = { OPERATION_LOG_ENABLED: process.env.OPERATION_LOG_ENABLED, HTTP_ACCESS_LOG: process.env.HTTP_ACCESS_LOG };
    delete process.env.OPERATION_LOG_ENABLED;
    delete process.env.HTTP_ACCESS_LOG;
    svc = { create: jest.fn().mockResolvedValue(undefined) };
    resources = { resolve: jest.fn().mockReturnValue(null) };
    spies = {
      log: jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
      warn: jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
      error: jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined),
    };
  });
  afterEach(() => {
    Object.values(spies).forEach((s) => s.mockRestore());
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('成功：一行 INFO、落库带请求号与处理器、耗时从进入时刻起算', async () => {
    const interceptor = await build();
    const req = baseReq();
    let seen: ReturnType<typeof currentLogContext>;
    spies.log.mockImplementation(() => { seen = currentLogContext(); });
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), { handle: () => of({ ok: true }) })));
    expect(spies.log).toHaveBeenCalledTimes(1);
    expect(spies.log.mock.calls[0][0]).toMatch(/^→ 专家个人资料 GET \/api\/expert\/profile 200 \d+ms$/);
    expect(seen).toMatchObject({ requestId: '4be10a77', identity });
    expect(svc.create).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1', statusCode: 200, durationMs: expect.any(Number),
      meta: { requestId: '4be10a77', handler: 'ExpertController.getProfile', route: '/api/expert/profile', action: '专家个人资料' },
    }));
    expect(svc.create.mock.calls[0][0].durationMs).toBeGreaterThanOrEqual(50);
    expect(req.__oplogRecorded).toBe(true);
  });

  it('4xx：一行 WARN，带错误码、原因、参数摘要；error 列存 [错误码] 中文原因', async () => {
    const interceptor = await build();
    const req = { ...baseReq(), method: 'POST', body: { name: '甲' } };
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), fail(() => new BadRequestException({ code: 'BAD_DRAFT_KEY', error: '不支持的草稿键' })))).catch(() => undefined));
    expect(spies.warn).toHaveBeenCalledTimes(1);
    expect(spies.warn.mock.calls[0][0]).toMatch(/^→ 专家个人资料 POST \/api\/expert\/profile 400 \d+ms \[BAD_DRAFT_KEY\] 不支持的草稿键 参数=\{"name":"甲"\}$/);
    expect(svc.create.mock.calls[0][0]).toMatchObject({ statusCode: 400, error: '[BAD_DRAFT_KEY] 不支持的草稿键' });
  });

  it('5xx：ERROR 行后跟原始错误与堆栈', async () => {
    const interceptor = await build();
    const req = baseReq();
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), fail(() => new Error('kaboom')))).catch(() => undefined));
    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(spies.error.mock.calls[0][0]).toContain('原始错误: kaboom');
    expect(String(spies.error.mock.calls[0][1])).toContain('kaboom');
  });

  it('排除表路由：成功静默、不落库', async () => {
    const interceptor = await build();
    const req = { ...baseReq(), path: '/api/auth/heartbeat', originalUrl: '/api/auth/heartbeat' };
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), { handle: () => of(1) })));
    expect(spies.log).not.toHaveBeenCalled();
    expect(svc.create).not.toHaveBeenCalled();
  });

  it('日志降噪（2026-12-02）：会话自检 GET /api/auth/me 成功静默、不落库；同路径的 PATCH 照常记', async () => {
    const interceptor = await build();
    const me = {
      ...baseReq(), path: '/api/auth/me', originalUrl: '/api/auth/me', url: '/api/auth/me',
      route: { path: '/api/auth/me' },
      handlerMeta: { handler: 'AuthController.me', route: '/api/auth/me', action: '获取当前用户信息' },
    };
    await inRequest(me, () => lastValueFrom(interceptor.intercept(ctxFor(me), { handle: () => of({ id: 'u1' }) })));
    expect(spies.log).not.toHaveBeenCalled();
    expect(svc.create).not.toHaveBeenCalled();
    expect((me as any).__oplogRecorded).toBeUndefined(); // 没经手就不置标志：真出错时由异常过滤器补一行

    const patch = { ...me, method: 'PATCH', body: { displayName: '彭强' } };
    await inRequest(patch, () => lastValueFrom(interceptor.intercept(ctxFor(patch), { handle: () => of({ ok: true }) })));
    expect(spies.log).toHaveBeenCalledTimes(1);
    expect(svc.create).toHaveBeenCalledTimes(1);
    expect(svc.create.mock.calls[0][0]).toMatchObject({ method: 'PATCH', path: '/api/auth/me', statusCode: 200 });
  });

  it('storeOnly（2026-12-11 Q1/P7-3）：①匿名公开读——控制台不打行、OperationLog 照落、标志照置', async () => {
    const interceptor = await build();
    const pub = {
      ...baseReq(), path: '/api/announcements/public', originalUrl: '/api/announcements/public', url: '/api/announcements/public',
      route: { path: '/api/announcements/public' },
      handlerMeta: { handler: 'AnnouncementController.publicList', route: '/api/announcements/public', action: '公告公开列表' },
    };
    await inRequest(pub, () => lastValueFrom(interceptor.intercept(ctxFor(pub), { handle: () => of({ items: [] }) })));
    expect(spies.log).not.toHaveBeenCalled();
    expect(svc.create).toHaveBeenCalledTimes(1);
    expect(svc.create.mock.calls[0][0]).toMatchObject({ method: 'GET', path: '/api/announcements/public', statusCode: 200 });
    expect((pub as any).__oplogRecorded).toBe(true); // 已记：真出错时过滤器不重打
  });

  it('storeOnly 失败分两档（2026-12-11 评审采纳）：4xx 不打行只落库；5xx 照打 ERROR 行且落库', async () => {
    const interceptor = await build();
    const mk = () => ({
      ...baseReq(), path: '/api/announcements/public/abc', originalUrl: '/api/announcements/public/abc', url: '/api/announcements/public/abc',
      route: { path: '/api/announcements/public/:id' },
      handlerMeta: { handler: 'AnnouncementController.getPublic', route: '/api/announcements/public/:id', action: '公告公开详情' },
    });
    // 4xx（爬虫刷错 id 之类）：静默 + 落库
    const notFound = mk();
    await inRequest(notFound, () => lastValueFrom(interceptor.intercept(ctxFor(notFound), fail(() => new BadRequestException({ code: 'NOT_FOUND', error: '公告不存在' })))).catch(() => undefined));
    expect(spies.warn).not.toHaveBeenCalled();
    expect(svc.create).toHaveBeenCalledTimes(1);
    expect(svc.create.mock.calls[0][0]).toMatchObject({ statusCode: 400 });
    // 5xx（服务端缺陷）：照打一行——库里的行只有截断消息没有堆栈，控制台不能看不见
    const crashed = mk();
    await inRequest(crashed, () => lastValueFrom(interceptor.intercept(ctxFor(crashed), fail(() => new Error('kaboom')))).catch(() => undefined));
    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(spies.error.mock.calls[0][0]).toContain('GET /api/announcements/public/abc 500');
    expect(svc.create).toHaveBeenCalledTimes(2);
    expect(svc.create.mock.calls[1][0]).toMatchObject({ statusCode: 500 });
  });

  it('storeOnly 且操作日志关掉：与普通排除一样整链放行（无事可做）', async () => {
    process.env.OPERATION_LOG_ENABLED = 'false';
    const interceptor = await build();
    const pub = { ...baseReq(), path: '/api/system-config/objection-contact', originalUrl: '/api/system-config/objection-contact' };
    await inRequest(pub, () => lastValueFrom(interceptor.intercept(ctxFor(pub), { handle: () => of(1) })));
    expect(spies.log).not.toHaveBeenCalled();
    expect(svc.create).not.toHaveBeenCalled();
  });

  it('操作日志关掉：请求完成行照打，但不落库', async () => {
    process.env.OPERATION_LOG_ENABLED = 'false';
    const interceptor = await build();
    const req = baseReq();
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), { handle: () => of(1) })));
    expect(spies.log).toHaveBeenCalledTimes(1);
    expect(svc.create).not.toHaveBeenCalled();
  });

  it('HTTP_ACCESS_LOG=off：不打请求完成行，照常落库', async () => {
    process.env.HTTP_ACCESS_LOG = 'off';
    const interceptor = await build();
    const req = baseReq();
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), { handle: () => of(1) })));
    expect(spies.log).not.toHaveBeenCalled();
    expect(svc.create).toHaveBeenCalledTimes(1);
  });

  it('截断体：参数摘要取预览文本前 300 字，脱敏只走一遍', async () => {
    const interceptor = await build();
    const walk = jest.spyOn(sanitizeUtil, 'sanitizeBody');
    const req = { ...baseReq(), method: 'POST', body: { data: 'y'.repeat(5000) } };
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), fail(() => new BadRequestException('x')))).catch(() => undefined));
    expect(walk).toHaveBeenCalledTimes(1);
    expect(spies.warn.mock.calls[0][0]).toContain('参数={"data":"' + 'y'.repeat(291) + '…[截断]');
  });

  // ── 项目名（设计稿 docs/superpowers/specs/2026-12-08-log-project-label-design.md 5.5）──
  const ID = 'cmvukm6km01b0uudiosouybmt';
  const project = { kind: 'pmi' as const, id: ID, code: 'DMGY-TP-2026103006', name: '1030谈判采购003' };
  const META_BASE = { requestId: '4be10a77', handler: 'ExpertController.getProfile', route: '/api/expert/profile', action: '专家个人资料' };
  /** 带项目主键的请求；动作仍是 baseReq 里的「专家个人资料」 */
  const withProject = () => ({
    ...baseReq(), method: 'POST', params: { id: ID },
    path: `/api/project-management/${ID}/analyze`, originalUrl: `/api/project-management/${ID}/analyze`, url: `/api/project-management/${ID}/analyze`,
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const lines = (spy: jest.SpyInstance) => spy.mock.calls.map((c) => c[0]);

  it('项目名：没有可查的参数——同步打行、同步落库，与改动前一致', async () => {
    const interceptor = await build();
    const req = baseReq();
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), { handle: () => of({ ok: true }) })));
    // 不等任何异步段：行与落库都已经在
    expect(lines(spies.log)).toMatchObject([expect.stringMatching(/^→ 专家个人资料 GET \/api\/expert\/profile 200 \d+ms$/)]);
    expect(svc.create.mock.calls.map((c) => c[0].meta)).toEqual([META_BASE]);
  });

  it('项目名：有可查的参数——标志位当场置上，解析完才打行与落库，两处都带项目，各只有一次', async () => {
    const interceptor = await build();
    let settle!: (value: typeof project | null) => void;
    resources.resolve.mockReturnValueOnce(new Promise((r) => { settle = r; }));
    const req = withProject();
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), { handle: () => of({ ok: true }) })));
    expect(req.__oplogRecorded).toBe(true);
    expect(spies.log).not.toHaveBeenCalled();
    expect(svc.create).not.toHaveBeenCalled();
    settle(project);
    await flush();
    expect(lines(spies.log)).toMatchObject([expect.stringMatching(/^→ 专家个人资料〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 POST \/api\/project-management\/cmvukm6km01b0uudiosouybmt\/analyze 200 \d+ms$/)]);
    expect(svc.create).toHaveBeenCalledTimes(1);
    expect(svc.create.mock.calls[0][0].meta).toEqual({ ...META_BASE, project });
  });

  it('项目名：查不到——行照打、库照落，meta 没有项目', async () => {
    const interceptor = await build();
    resources.resolve.mockResolvedValue(null);
    const req = withProject();
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), { handle: () => of({ ok: true }) })));
    await flush();
    expect(lines(spies.log)).toMatchObject([expect.stringMatching(/^→ 专家个人资料 POST \/api\/project-management\/cmvukm6km01b0uudiosouybmt\/analyze 200 \d+ms$/)]);
    expect(svc.create).toHaveBeenCalledTimes(1);
    expect(svc.create.mock.calls[0][0].meta).toEqual(META_BASE);
  });

  it('项目名：出错的请求同样带项目', async () => {
    const interceptor = await build();
    resources.resolve.mockResolvedValue(project);
    const req = withProject();
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), fail(() => new BadRequestException('缺件')))).catch(() => undefined));
    await flush();
    expect(lines(spies.warn)).toMatchObject([expect.stringMatching(/^→ 专家个人资料〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 POST \/api\/project-management\/cmvukm6km01b0uudiosouybmt\/analyze 400 \d+ms \[BAD_REQUEST\] 缺件$/)]);
    expect(svc.create.mock.calls[0][0]).toMatchObject({ statusCode: 400, meta: expect.objectContaining({ project }) });
  });

  it('项目名：耗时不包含查项目名的时间', async () => {
    const interceptor = await build();
    let settle!: (value: typeof project | null) => void;
    resources.resolve.mockReturnValueOnce(new Promise((r) => { settle = r; }));
    const req = withProject();
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), { handle: () => of({ ok: true }) })));
    await new Promise((r) => setTimeout(r, 30));
    settle(project);
    await flush();
    const { durationMs } = svc.create.mock.calls[0][0];
    expect(durationMs).toBeGreaterThanOrEqual(50); // 从请求进入时刻起算（进入是 50 毫秒前）
    expect(durationMs).toBeLessThan(80); // 没把等解析的那 30 毫秒算进去
  });

  it('项目名：转后台的请求，任务结束时补记的那条也带项目', async () => {
    const interceptor = await build();
    resources.resolve.mockResolvedValue(project);
    const req = withProject();
    markOplogDeferred(req);
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), { handle: () => of({ pending: true }) })));
    expect(svc.create).not.toHaveBeenCalled();
    settleDeferredOplog(req, { status: 200, error: null });
    await flush();
    expect(svc.create).toHaveBeenCalledTimes(1);
    expect(svc.create.mock.calls[0][0].meta.project).toEqual(project);
  });

  it('项目名：不打完成行时，库里照样带项目', async () => {
    process.env.HTTP_ACCESS_LOG = 'off';
    const interceptor = await build();
    resources.resolve.mockResolvedValue(project);
    const req = withProject();
    await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), { handle: () => of({ ok: true }) })));
    await flush();
    expect(spies.log).not.toHaveBeenCalled();
    expect(svc.create.mock.calls[0][0].meta.project).toEqual(project);
  });

  it('项目名：解析器拒绝了、或收尾自身出错——不留没人接的拒绝', async () => {
    const interceptor = await build();
    const onUnhandled = jest.fn();
    process.on('unhandledRejection', onUnhandled);
    try {
      // 解析器不该拒绝；真拒绝了也不能少了这一行、这一条
      resources.resolve.mockRejectedValueOnce(new Error('解析器出错'));
      const refused = withProject();
      await inRequest(refused, () => lastValueFrom(interceptor.intercept(ctxFor(refused), { handle: () => of({ ok: true }) })));
      await flush();
      expect(lines(spies.log)).toMatchObject([expect.stringMatching(/^→ 专家个人资料 POST \/api\/project-management\/cmvukm6km01b0uudiosouybmt\/analyze 200 \d+ms$/)]);
      expect(svc.create.mock.calls[0][0].meta).toEqual(META_BASE);

      // 收尾函数在微任务里跑，外面没有 try 可靠：它自己出错只能告警
      const print = jest.spyOn(requestLine, 'printRequestLine').mockImplementation(() => { throw new Error('打行出错'); });
      try {
        resources.resolve.mockResolvedValueOnce(project);
        const req = withProject();
        await inRequest(req, () => lastValueFrom(interceptor.intercept(ctxFor(req), { handle: () => of({ ok: true }) })));
        await flush();
        expect(spies.warn).toHaveBeenCalledWith(expect.stringContaining('打行出错'));
      } finally {
        print.mockRestore();
      }
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(onUnhandled).not.toHaveBeenCalled();
  });
});
