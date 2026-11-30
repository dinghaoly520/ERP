import { BadRequestException, ConflictException, HttpException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { describeException, formatErrorForLog, statusDefaultCode } from './describe-exception.util';

describe('describeException（2026-11-26 日志完善）', () => {
  it('状态码通用码', () => {
    expect([400, 401, 403, 404, 405, 408, 409, 410, 413, 415, 422, 429, 500, 503, 504].map(statusDefaultCode)).toEqual([
      'BAD_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'METHOD_NOT_ALLOWED', 'REQUEST_TIMEOUT', 'CONFLICT', 'GONE',
      'PAYLOAD_TOO_LARGE', 'UNSUPPORTED_MEDIA_TYPE', 'UNPROCESSABLE_ENTITY', 'TOO_MANY_REQUESTS', 'INTERNAL_ERROR',
      'SERVICE_UNAVAILABLE', 'GATEWAY_TIMEOUT',
    ]);
  });

  it('字符串 401：响应码按状态码取通用码（此前落在初值 INTERNAL_ERROR，与状态码对不上），日志码同值，不保留原文', () => {
    expect(describeException(new HttpException('Unauthorized', 401))).toMatchObject({
      status: 401, code: 'UNAUTHORIZED', message: '未登录或登录已过期，请重新登录', logCode: 'UNAUTHORIZED', rawMessage: null,
    });
  });

  // ── 2026-11-30 报错直出用户检查清单 漏点 8：响应 code 字段此前是英文 ──
  it('响应码与日志码恒相等：没自带业务码的异常一律按状态码取通用码，英文不进响应', () => {
    // Nest 内置异常带出的类名式 error 值（'Not Found' / 'Bad Request' / 'Conflict' / 'Payload Too Large'）
    expect(describeException(new NotFoundException('记录不存在')).code).toBe('NOT_FOUND');
    expect(describeException(new BadRequestException('raw')).code).toBe('BAD_REQUEST');
    expect(describeException(new ConflictException('raw')).code).toBe('CONFLICT');
    // 守卫里不带参数的 UnauthorizedException()：response 里没有 error 键，此前落在初值 INTERNAL_ERROR
    expect(describeException(new UnauthorizedException()).code).toBe('UNAUTHORIZED');
    const tooLarge: any = new Error('request entity too large');
    tooLarge.statusCode = 413;
    for (const exc of [new NotFoundException('记录不存在'), new UnauthorizedException(), new Error('kaboom'), tooLarge]) {
      const d = describeException(exc);
      expect(d.code).toBe(d.logCode);
      expect(d.code).toMatch(/^[A-Z][A-Z_]+$/);
    }
  });

  it('自带业务错误码：响应与日志都用它', () => {
    const d = describeException(new UnauthorizedException({ code: 'SESSION_REPLACED', error: '该账号已在其他设备登录，请重新登录' }));
    expect(d).toMatchObject({ status: 401, code: 'SESSION_REPLACED', message: '该账号已在其他设备登录，请重新登录', logCode: 'SESSION_REPLACED' });
  });

  it('限流 429', () => {
    expect(describeException(new HttpException('x', 429))).toMatchObject({ status: 429, code: 'TOO_MANY_REQUESTS', logCode: 'TOO_MANY_REQUESTS', message: '操作过于频繁，请稍候片刻再试' });
  });

  it('校验数组：VALIDATION_ERROR，文案逐条中文化', () => {
    expect(describeException(new BadRequestException(['property phone must be a string'])))
      .toMatchObject({ status: 400, code: 'VALIDATION_ERROR', logCode: 'VALIDATION_ERROR', message: '手机号应为文本' });
  });

  it('Prisma 已知错误：已收录的按映射，未收录的 500 且码取异常码', () => {
    const mk = (code: string) => new Prisma.PrismaClientKnownRequestError('raw text', { code, clientVersion: 'test' });
    expect(describeException(mk('P2025'))).toMatchObject({ status: 404, code: 'RECORD_NOT_FOUND', logCode: 'RECORD_NOT_FOUND', rawMessage: 'raw text' });
    expect(describeException(mk('P2001'))).toMatchObject({ status: 500, code: 'P2001', logCode: 'P2001', message: '数据操作失败，请稍后重试。' });
  });

  it('普通 Error：500，对外中文，原文与堆栈保留', () => {
    const d = describeException(new Error('kaboom'));
    expect(d).toMatchObject({ status: 500, code: 'INTERNAL_ERROR', logCode: 'INTERNAL_ERROR', message: '服务器内部错误，请稍后重试或联系管理员', rawMessage: 'kaboom' });
    expect(d.stack).toContain('kaboom');
  });

  it('body-parser 413', () => {
    const err: any = new Error('request entity too large');
    err.statusCode = 413;
    expect(describeException(err)).toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE', message: '上传内容超出大小限制', logCode: 'PAYLOAD_TOO_LARGE' });
  });

  it('K4 附加键随 extra 带出', () => {
    expect(describeException(new ConflictException({ code: 'ALREADY_PUSHED', error: 'x', itemIds: ['a'] } as any)).extra).toEqual({ itemIds: ['a'] });
  });

  it('格式化：[日志码] 文案；5xx 且有原文时追加原文', () => {
    expect(formatErrorForLog(describeException(new UnauthorizedException({ code: 'SESSION_REPLACED', error: '该账号已在其他设备登录，请重新登录' }))))
      .toBe('[SESSION_REPLACED] 该账号已在其他设备登录，请重新登录');
    expect(formatErrorForLog(describeException(new Error('kaboom')))).toBe('[INTERNAL_ERROR] 服务器内部错误，请稍后重试或联系管理员 | 原始: kaboom');
  });
});
