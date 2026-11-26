import { ForbiddenException, Logger, UnauthorizedException } from '@nestjs/common';
import type { OperationLogEntry } from '../operation-log/operation-log.types';
import { printRequestLine } from './request-line';

const mk = (over: Partial<OperationLogEntry>): OperationLogEntry => ({
  userId: null, username: null, role: 'anonymous', portal: null, method: 'GET', path: '/api/x', query: null, body: { a: 1 },
  statusCode: 200, durationMs: 5, ipAddress: null, userAgent: null, referer: null, error: null, meta: { action: '读取' }, ...over,
});

describe('printRequestLine（设计稿 6.3）', () => {
  let spies: Record<'log' | 'warn' | 'error', jest.SpyInstance>;
  let access: string | undefined;
  beforeEach(() => {
    access = process.env.HTTP_ACCESS_LOG;
    delete process.env.HTTP_ACCESS_LOG;
    spies = {
      log: jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
      warn: jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
      error: jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined),
    };
  });
  afterEach(() => {
    Object.values(spies).forEach((s) => s.mockRestore());
    if (access === undefined) delete process.env.HTTP_ACCESS_LOG; else process.env.HTTP_ACCESS_LOG = access;
  });

  it('2xx 一行 INFO；4xx 一行 WARN 带错误码与参数；5xx 一行 ERROR 并带原始错误与堆栈', () => {
    printRequestLine(mk({}));
    expect(spies.log.mock.calls).toEqual([['→ 读取 GET /api/x 200 5ms']]);
    printRequestLine(mk({ statusCode: 401 }), new UnauthorizedException({ code: 'SESSION_REPLACED', error: '该账号已在其他设备登录，请重新登录' }));
    expect(spies.warn.mock.calls).toEqual([['→ 读取 GET /api/x 401 5ms [SESSION_REPLACED] 该账号已在其他设备登录，请重新登录 参数={"a":1}']]);
    printRequestLine(mk({ statusCode: 500 }), new Error('kaboom'));
    expect(spies.error.mock.calls[0][0]).toBe('→ 读取 GET /api/x 500 5ms [INTERNAL_ERROR] 服务器内部错误，请稍后重试或联系管理员\n原始错误: kaboom');
    expect(String(spies.error.mock.calls[0][1])).toContain('kaboom');
  });

  it('params 为 false 时不带参数摘要', () => {
    printRequestLine(mk({ statusCode: 403 }), new ForbiddenException(), { params: false });
    expect(spies.warn.mock.calls[0][0]).toBe('→ 读取 GET /api/x 403 5ms [FORBIDDEN] 无权访问该功能，请联系管理员开通权限');
  });

  it('HTTP_ACCESS_LOG=off 不打', () => {
    process.env.HTTP_ACCESS_LOG = 'off';
    printRequestLine(mk({}));
    printRequestLine(mk({ statusCode: 500 }), new Error('x'));
    expect(spies.log).not.toHaveBeenCalled();
    expect(spies.error).not.toHaveBeenCalled();
  });
});
