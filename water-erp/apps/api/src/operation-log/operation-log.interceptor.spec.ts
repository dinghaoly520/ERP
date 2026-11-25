import { BadRequestException } from '@nestjs/common';
import { of, Subject, throwError } from 'rxjs';
import { lastValueFrom } from 'rxjs';
import { markOplogDeferred, settleDeferredOplog } from './deferred-oplog';
import { OperationLogInterceptor } from './operation-log.interceptor';

function make(responseStatus = 200) {
  const req = {
    method: 'POST', path: '/api/t', originalUrl: '/api/t', body: {}, headers: {},
    query: {}, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' },
  } as never;
  const res = { statusCode: responseStatus };
  const service = { create: jest.fn().mockResolvedValue(undefined) };
  const interceptor = new OperationLogInterceptor(service as never);
  const ctx = { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as never;
  return { req, service, interceptor, ctx };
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
    expect(service.create.mock.calls[0][0]).toMatchObject({ statusCode: 400, error: '缺件' });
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
    expect(service.create.mock.calls[0][0]).toMatchObject({ statusCode: 500, error: '写响应失败' });
    expect(settleDeferredOplog(req, { status: 200, error: null })).toBe(false);
    expect(service.create).toHaveBeenCalledTimes(1);
  });
});
