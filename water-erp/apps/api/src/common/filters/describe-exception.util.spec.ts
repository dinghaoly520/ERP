import { BadRequestException, ConflictException, HttpException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { describeException, formatErrorForLog, statusDefaultCode, userFacingReason } from './describe-exception.util';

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

// ── 2026-11-30 报错直出用户检查清单 漏点 9、10：HTTP 错误响应之外的用户可见出口 ──
describe('userFacingReason——放进 200 响应或落库字段的失败原因', () => {
  const ASCII_WORD = /[A-Za-z]{2,}/;

  it('HttpException：取业务消息，与错误响应里的 error 一致', () => {
    expect(userFacingReason(new ConflictException({ code: 'OFFICIAL_TENDER_MISMATCH', error: '正式盖章版与引用的采购文件不一致' }), '兜底'))
      .toBe('正式盖章版与引用的采购文件不一致');
  });

  it('HttpException 带英文消息：出口同款中文兜底，英文不外露', () => {
    const text = userFacingReason(new NotFoundException('BidSupplier abc not found'), '兜底');
    expect(text).not.toMatch(ASCII_WORD);
    expect(text).not.toBe('兜底'); // 取的是出口闸的中文，不是调用方的兜底
  });

  it('普通异常的消息本身是中文：原样保留（自己抛的 Error 常带中文业务提示）', () => {
    expect(userFacingReason(new Error('截标须为开标前 10 分钟'), '兜底')).toBe('截标须为开标前 10 分钟');
  });

  it('普通异常是英文技术串（Prisma 调用错误、fetch failed、连接被拒）：换成调用方的中文兜底，原文不出现', () => {
    const raw = [
      'Invalid `prisma.bidProject.create()` invocation in\n/src/x.ts:12:3\n  Argument createdAt: missing',
      'fetch failed',
      'connect ECONNREFUSED 10.0.0.5:5432',
      'request entity too large',
    ];
    for (const message of raw) {
      const text = userFacingReason(Object.assign(new Error(message), { status: 400 }), '联动未完成，请联系管理员');
      expect(text).toBe('联动未完成，请联系管理员');
      expect(text).not.toMatch(ASCII_WORD);
    }
  });

  it('抛出的不是 Error：中文字符串保留，英文字符串、空值、对象都用调用方的中文兜底', () => {
    expect(userFacingReason('配置缺失', '兜底')).toBe('配置缺失');
    for (const weird of ['boom', '', undefined, null, { code: 'X' }, 42]) {
      expect(userFacingReason(weird, '兜底')).toBe('兜底');
    }
  });

  it('调用方兜底也含英文时同样不外露：一律回「操作未完成，请稍后重试」', () => {
    expect(userFacingReason(new Error('fetch failed'), 'export failed')).toBe('操作未完成，请稍后重试');
  });

  it('调用方传空串=没有可带的原因时就不附带：返回空串，由调用方省掉「（原因）」这段', () => {
    expect(userFacingReason(new Error('fetch failed'), '')).toBe('');
    expect(userFacingReason(new NotFoundException('not found'), '')).not.toBe(''); // HttpException 仍有出口中文
  });
});

// ── 2026-12-16 遗留小项 Task 7：Prisma 没归类的错误 ──
describe('PrismaClientUnknownRequestError：原始报错不按「有没有汉字」放行', () => {
  /** 真死锁抛到事务里的那种（照私有库上抓到的形态，路径换成参数） */
  const raw = (path: string) => new Prisma.PrismaClientUnknownRequestError(
    `Invalid \`tx.user.delete()\` invocation in\n${path}:1:1\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "40P01", message: "deadlock detected" }), transient: false })`,
    { clientVersion: '6.19.3' },
  );

  it('消息里带汉字（本机路径里有「桌面」）：对外只给通用句，原文留在 rawMessage，响应码照旧', () => {
    const d = describeException(raw('/home/asus/桌面/ERP/water-erp/apps/api/src/auth/account-admin.controller.ts'));
    expect(d).toMatchObject({ status: 500, code: 'INTERNAL_ERROR', logCode: 'INTERNAL_ERROR', message: '数据操作失败，请稍后重试。' });
    expect(d.message).not.toContain('桌面');
    expect(d.message).not.toContain('.ts');
    expect(d.rawMessage).toContain('40P01'); // 排查线索还在
  });

  it('路径纯英文（CI、生产容器的 /app/…）：同一句', () => {
    expect(describeException(raw('/app/dist/auth/account-admin.controller.js')).message).toBe('数据操作失败，请稍后重试。');
  });

  it('对照：不是 Prisma 抛的、消息本身是中文的普通异常，照旧原样透传', () => {
    expect(describeException(new Error('截标须为开标前 10 分钟')).message).toBe('截标须为开标前 10 分钟');
    expect(userFacingReason(new Error('截标须为开标前 10 分钟'), '兜底')).toBe('截标须为开标前 10 分钟');
  });

  it('放进 200 响应或落库字段的失败原因同理：不取原始报错，用调用方的中文兜底', () => {
    expect(userFacingReason(raw('/home/asus/桌面/ERP/x.ts'), '联动未完成，请联系管理员')).toBe('联动未完成，请联系管理员');
  });
});
