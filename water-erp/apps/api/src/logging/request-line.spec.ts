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
  // 着色开关读 LOG_COLOR / NO_COLOR：用例自己定（默认关），不受开发机 shell 里设置的影响
  let colorEnv: Record<'LOG_COLOR' | 'NO_COLOR', string | undefined>;
  beforeEach(() => {
    access = process.env.HTTP_ACCESS_LOG;
    delete process.env.HTTP_ACCESS_LOG;
    colorEnv = { LOG_COLOR: process.env.LOG_COLOR, NO_COLOR: process.env.NO_COLOR };
    process.env.LOG_COLOR = 'off';
    delete process.env.NO_COLOR;
    spies = {
      log: jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
      warn: jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
      error: jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined),
    };
  });
  afterEach(() => {
    Object.values(spies).forEach((s) => s.mockRestore());
    if (access === undefined) delete process.env.HTTP_ACCESS_LOG; else process.env.HTTP_ACCESS_LOG = access;
    (['LOG_COLOR', 'NO_COLOR'] as const).forEach((k) => { if (colorEnv[k] === undefined) delete process.env[k]; else process.env[k] = colorEnv[k]!; });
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
    expect(spies.warn.mock.calls[0][0]).toBe('→ 读取 GET /api/x 403 5ms [FORBIDDEN] 无权访问该功能');
  });

  it('着色跟着 LOG_COLOR（2026-12-02）：关着是纯文本；打开后箭头、状态码、错误码按状态上色，5xx 第二行的「原始错误」红且加粗；NO_COLOR 一票否决', () => {
    printRequestLine(mk({}));
    expect(spies.log.mock.calls).toEqual([['→ 读取 GET /api/x 200 5ms']]);

    process.env.LOG_COLOR = 'on';
    printRequestLine(mk({}));
    expect(spies.log.mock.calls).toEqual([
      ['→ 读取 GET /api/x 200 5ms'],
      ['\u001b[32m→\u001b[0m 读取 \u001b[36mGET\u001b[0m /api/x \u001b[32;1m200\u001b[0m \u001b[38;5;245m5ms\u001b[0m'],
    ]);
    printRequestLine(mk({ statusCode: 401 }), new UnauthorizedException({ code: 'SESSION_REPLACED', error: '该账号已在其他设备登录，请重新登录' }));
    expect(spies.warn.mock.calls).toEqual([[
      '\u001b[33m→\u001b[0m 读取 \u001b[36mGET\u001b[0m /api/x \u001b[33;1m401\u001b[0m \u001b[38;5;245m5ms\u001b[0m \u001b[33;1m[SESSION_REPLACED]\u001b[0m 该账号已在其他设备登录，请重新登录 \u001b[38;5;245m参数={"a":1}\u001b[0m',
    ]]);
    printRequestLine(mk({ statusCode: 500, durationMs: 1200 }), new Error('kaboom'));
    expect(spies.error.mock.calls[0][0]).toBe(
      '\u001b[31m→\u001b[0m 读取 \u001b[36mGET\u001b[0m /api/x \u001b[31;1m500\u001b[0m \u001b[33m1200ms\u001b[0m \u001b[31;1m[INTERNAL_ERROR]\u001b[0m 服务器内部错误，请稍后重试或联系管理员\n\u001b[1;31m原始错误:\u001b[0m kaboom',
    );

    process.env.NO_COLOR = '1';
    printRequestLine(mk({}));
    expect(spies.log.mock.calls[2]).toEqual(['→ 读取 GET /api/x 200 5ms']);
  });

  it('HTTP_ACCESS_LOG=off 不打', () => {
    process.env.HTTP_ACCESS_LOG = 'off';
    printRequestLine(mk({}));
    printRequestLine(mk({ statusCode: 500 }), new Error('x'));
    expect(spies.log).not.toHaveBeenCalled();
    expect(spies.error).not.toHaveBeenCalled();
  });

  it('项目段取自 meta.project（2026-12-08）：4xx 行同样带；形状不对就不带', () => {
    const project = { kind: 'pmi' as const, id: 'cmvt4oyta02lguur8a8ep21b5', code: 'DMGY-TP-2026103006', name: '1030谈判采购003' };
    printRequestLine(mk({ meta: { action: 'AI 分析项目', project } }));
    expect(spies.log.mock.calls).toEqual([['→ AI 分析项目〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 GET /api/x 200 5ms']]);
    printRequestLine(mk({ statusCode: 403, meta: { action: '读取', project } }), new ForbiddenException());
    expect(spies.warn.mock.calls[0][0]).toBe('→ 读取〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 GET /api/x 403 5ms [FORBIDDEN] 无权访问该功能 参数={"a":1}');
    spies.log.mockClear();
    printRequestLine(mk({ meta: { action: '读取', project: { kind: 'bid', id: 'x' } as any } }));
    expect(spies.log.mock.calls).toEqual([['→ 读取 GET /api/x 200 5ms']]);
  });
});
