import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Logger,
  NotFoundException, UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { HttpExceptionFilter } from './http-exception.filter';
import { LogResourceService } from '../../operation-log/log-resource.service';
import { OperationLogService } from '../../operation-log/operation-log.service';
import { runWithLogContext } from '../../logging/request-context.storage';
import * as requestLine from '../../logging/request-line';

describe('HttpExceptionFilter — operation-log 补记', () => {
  let filter: HttpExceptionFilter;
  let oplog: any;

  const makeHost = (reqOver: any = {}) => {
    const base: any = { method: 'GET', url: '/api/x', headers: {}, socket: {} };
    const merged = { ...base, ...reqOver };
    // Express 派生 request.path 自 url（剥 query string）；mock 需手动同步
    if (merged.path === undefined) merged.path = merged.url.split('?')[0];
    const req: any = merged;
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    return { switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }), _req: req, _res: res } as any;
  };

  beforeEach(async () => {
    oplog = { create: jest.fn().mockResolvedValue(undefined) };
    const mod: TestingModule = await Test.createTestingModule({
      providers: [HttpExceptionFilter, { provide: OperationLogService, useValue: oplog }, { provide: LogResourceService, useValue: { resolve: () => null } }],
    }).compile();
    filter = mod.get(HttpExceptionFilter);
  });

  it('标志未设 → 记录一条 + 发标准化响应', () => {
    const host = makeHost(); // 无 __oplogRecorded
    filter.catch(new HttpException('Forbidden', HttpStatus.FORBIDDEN), host);
    expect(oplog.create).toHaveBeenCalledTimes(1);
    expect(oplog.create.mock.calls[0][0].statusCode).toBe(403);
    const res = host._res;
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403, timestamp: expect.any(String), path: '/api/x' }));
  });

  it('标志已设（interceptor 已记）→ 不重复记录，但响应照发', () => {
    const host = makeHost({ __oplogRecorded: true });
    filter.catch(new HttpException('boom', HttpStatus.BAD_REQUEST), host);
    expect(oplog.create).not.toHaveBeenCalled();
    expect(host._res.status).toHaveBeenCalledWith(400);
  });

  it('401 且无 user → role anonymous / userId null', () => {
    const host = makeHost(); // 无 req.user
    filter.catch(new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED), host);
    const entry = oplog.create.mock.calls[0][0];
    expect(entry.statusCode).toBe(401);
    expect(entry.role).toBe('anonymous');
    expect(entry.userId).toBeNull();
    expect(entry.durationMs).toBe(0);
  });

  it('非 HttpException → status 500 仍补记', () => {
    const host = makeHost();
    filter.catch(new Error('kaboom'), host);
    expect(oplog.create.mock.calls[0][0].statusCode).toBe(500);
    expect(host._res.status).toHaveBeenCalledWith(500);
  });

  it('排除路径上的异常 → 不补记（兑现 exclude 契约）', () => {
    // /api/docs 在 DEFAULT_EXCLUDE_PATHS 中
    const host = makeHost({ url: '/api/docs', path: '/api/docs' });
    filter.catch(new HttpException('boom', HttpStatus.INTERNAL_SERVER_ERROR), host);
    expect(oplog.create).not.toHaveBeenCalled();
    // 响应仍照常发出
    expect(host._res.status).toHaveBeenCalledWith(500);
  });

  // ── storeOnly（2026-12-11 Q1/P7-3）：①匿名公开读——控制台拦截、后端完整记录 ──
  it('storeOnly 路径上的 4xx 异常（guard/校验拒绝）→ 落库但不打控制台行；5xx 照打一行且落库', () => {
    const print = jest.spyOn(requestLine, 'printRequestLine').mockImplementation(() => undefined);
    try {
      const host = makeHost({ url: '/api/announcements/public', path: '/api/announcements/public' });
      filter.catch(new BadRequestException('参数不对'), host);
      expect(oplog.create).toHaveBeenCalledTimes(1); // 后端完整记录
      expect(oplog.create.mock.calls[0][0]).toMatchObject({ statusCode: 400, path: '/api/announcements/public' });
      expect(print).not.toHaveBeenCalled(); // 4xx 控制台拦截
      expect(host._res.status).toHaveBeenCalledWith(400);

      const host5 = makeHost({ url: '/api/time', path: '/api/time' });
      filter.catch(new HttpException('boom', HttpStatus.INTERNAL_SERVER_ERROR), host5);
      expect(oplog.create).toHaveBeenCalledTimes(2); // 5xx 也落库
      expect(print).toHaveBeenCalledTimes(1); // 5xx 照打一行（与拦截器同口径）
    } finally {
      print.mockRestore();
    }
  });

  it('普通排除路径（非 storeOnly）上的异常 → 照旧只打一行、不落库', () => {
    const print = jest.spyOn(requestLine, 'printRequestLine').mockImplementation(() => undefined);
    try {
      const host = makeHost({ url: '/api/auth/me', path: '/api/auth/me' });
      filter.catch(new UnauthorizedException('未登录'), host);
      expect(oplog.create).not.toHaveBeenCalled();
      expect(print).toHaveBeenCalledTimes(1); // 失败仍打一行（12-02 原口径不变）
    } finally {
      print.mockRestore();
    }
  });

  // ── 2026-11-30 报错直出用户检查清单 漏点 8：path 此前回显完整请求地址（含查询串）──
  it('path 只回显路由路径，不回显查询串（查询串里可能带令牌、口令、验证码）', () => {
    const host = makeHost({ url: '/api/supplier/rsvp/verify?t=secret-token&code=123456', path: '/api/supplier/rsvp/verify' });
    filter.catch(new HttpException('boom', HttpStatus.BAD_REQUEST), host);
    expect(host._res.json.mock.calls[0][0].path).toBe('/api/supplier/rsvp/verify');
  });

  // ── P2002 唯一冲突文案：约束列名 → 中文名（2026-10-16 映射表）──

  const p2002 = (target: unknown) =>
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { target } as any,
    });

  it('P2002：业务列全命中 → 中文列名拼接（复合键顿号连接，无书名号堆叠）', () => {
    const host = makeHost();
    filter.catch(p2002(['username', 'role']), host);
    expect(host._res.json.mock.calls[0][0]).toEqual(
      expect.objectContaining({ statusCode: 409, code: 'DUPLICATE_RECORD', error: '数据重复，用户名、角色已存在，请勿重复提交。' }),
    );
  });

  it('P2002：单业务列 → 单列中文名', () => {
    const host = makeHost();
    filter.catch(p2002(['supplierNo']), host);
    expect(host._res.json.mock.calls[0][0].error).toBe('数据重复，供应商编号已存在，请勿重复提交。');
  });

  it('P2002：技术列（未收录映射）→ 整体退回「该记录」，英文列名不外露', () => {
    const host = makeHost();
    filter.catch(p2002(['userId', 'documentType', 'contentHash']), host);
    expect(host._res.json.mock.calls[0][0].error).toBe('数据重复，该记录已存在，请勿重复提交。');
  });

  it('P2002：无 target 元数据 → 通用文案', () => {
    const host = makeHost();
    filter.catch(p2002(undefined), host);
    expect(host._res.json.mock.calls[0][0].error).toBe('数据重复，该记录已存在，请勿重复提交。');
  });

  // ── 对接专项 Phase 2 K4：结构化附加键透传（加法契约）──

  it('K4：业务异常携 itemIds 数组 → 响应体透传 itemIds（ALREADY_PUSHED 类）', () => {
    const host = makeHost();
    filter.catch(new ConflictException({ code: 'ALREADY_PUSHED', error: 'x', itemIds: ['announcement:a1', 'contract:c2'] } as any), host);
    const body = host._res.json.mock.calls[0][0];
    expect(body.itemIds).toEqual(['announcement:a1', 'contract:c2']);
    expect(body.code).toBe('ALREADY_PUSHED');
  });

  it('K4：携 items 数组 → 透传；不含附加键 → 响应体形状与旧契约逐键相等（零破坏）', () => {
    const host = makeHost();
    filter.catch(new BadRequestException({ code: 'OPENING_CHECKLIST_FAILED', error: 'y', items: ['a', 'b'] } as any), host);
    expect(host._res.json.mock.calls[0][0].items).toEqual(['a', 'b']);

    const host2 = makeHost();
    filter.catch(new BadRequestException({ code: 'X', error: 'z' }), host2);
    expect(Object.keys(host2._res.json.mock.calls[0][0]).sort()).toEqual(['code', 'error', 'path', 'statusCode', 'timestamp']);
  });

  it('标志未设 → 打一行请求完成行并补记；error 列存 [错误码] 中文原因', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      filter.catch(new HttpException('Forbidden', HttpStatus.FORBIDDEN), makeHost());
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('GET /api/x 403');
      expect(oplog.create.mock.calls[0][0].error).toBe('[FORBIDDEN] 无权访问该功能');
    } finally { warn.mockRestore(); }
  });

  it('标志已设（拦截器已打）→ 不再打请求完成行', () => {
    const quiet = ['log', 'warn', 'error'].map((m) => jest.spyOn(Logger.prototype, m as 'log').mockImplementation(() => undefined));
    try {
      filter.catch(new HttpException('boom', HttpStatus.BAD_REQUEST), makeHost({ __oplogRecorded: true }));
      for (const s of quiet) expect(s).not.toHaveBeenCalled();
    } finally { quiet.forEach((s) => s.mockRestore()); }
  });

  it('排除路径：打一行但不带参数摘要、不补记', () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const host = makeHost({ method: 'POST', url: '/api/docs', path: '/api/docs', body: { note: 'n' } });
      filter.catch(new HttpException('boom', HttpStatus.INTERNAL_SERVER_ERROR), host);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toContain('POST /api/docs 500');
      expect(error.mock.calls[0][0]).not.toContain('参数=');
      expect(oplog.create).not.toHaveBeenCalled();
    } finally { error.mockRestore(); }
  });

  it('Prisma P2025：按映射后的 404 记录与打印', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      filter.catch(new Prisma.PrismaClientKnownRequestError('record not found', { code: 'P2025', clientVersion: 'test' }), makeHost());
      expect(oplog.create.mock.calls[0][0]).toMatchObject({ statusCode: 404, error: '[RECORD_NOT_FOUND] 操作的记录不存在或已被删除，请刷新后重试。' });
      expect(warn.mock.calls[0][0]).toContain('GET /api/x 404');
    } finally { warn.mockRestore(); }
  });

  it('有请求上下文：耗时从请求进入时刻起算，meta 带请求号', () => {
    const quiet = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      runWithLogContext({ requestId: '4be10a77', kind: 'http', startedAt: Date.now() - 50 }, () => filter.catch(new HttpException('boom', 400), makeHost()));
      expect(oplog.create.mock.calls[0][0]).toMatchObject({ meta: { requestId: '4be10a77' } });
      expect(oplog.create.mock.calls[0][0].durationMs).toBeGreaterThanOrEqual(50);
    } finally { quiet.mockRestore(); }
  });
});

describe('HttpExceptionFilter — 报错信息中文化（2026-10-10 禁英文）', () => {
  let filter: HttpExceptionFilter;
  let oplog: any;

  const makeHost = (reqOver: any = {}) => {
    const base: any = { method: 'GET', url: '/api/x', headers: {}, socket: {} };
    const merged = { ...base, ...reqOver };
    if (merged.path === undefined) merged.path = merged.url.split('?')[0];
    const req: any = merged;
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    return { switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }), _req: req, _res: res } as any;
  };

  beforeEach(async () => {
    oplog = { create: jest.fn().mockResolvedValue(undefined) };
    const mod: TestingModule = await Test.createTestingModule({
      providers: [HttpExceptionFilter, { provide: OperationLogService, useValue: oplog }, { provide: LogResourceService, useValue: { resolve: () => null } }],
    }).compile();
    filter = mod.get(HttpExceptionFilter);
  });

  const bodyOf = (host: any) => host._res.json.mock.calls[0][0];

  it('框架默认英文（Forbidden resource / Unauthorized / Not Found）→ 中文映射', () => {
    const cases: Array<[any, string]> = [
      [new HttpException('Forbidden resource', HttpStatus.FORBIDDEN), '无权访问该功能，请联系管理员开通权限'],
      [new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED), '未登录或登录已过期，请重新登录'],
      [new HttpException('Not Found', HttpStatus.NOT_FOUND), '请求的接口不存在'],
    ];
    for (const [exc, zh] of cases) {
      const host = makeHost();
      filter.catch(exc, host);
      expect(bodyOf(host).error).toBe(zh);
    }
  });

  it('class-validator 英文校验数组 → 中文（字段名走字典中文化，未收录键兜底「该字段」）', () => {
    const host = makeHost();
    filter.catch(
      new BadRequestException([
        'property contactName must be a string',
        'password must be longer than or equal to 6 characters',
        'someUnknownFieldX should not be empty',
      ]),
      host,
    );
    // 2026-10-16 文案优化：弃「参数「X」…」模板，改自然主谓句（未知键兜底「该项」）
    expect(bodyOf(host).error).toBe('联系人应为文本；密码长度不足（最少 6 字）；该项不能为空');
    expect(bodyOf(host).code).toBe('VALIDATION_ERROR');
  });

  it('未映射英文消息（如 Template not found: /x）→ 按状态码中文兜底，英文不外露', () => {
    const host = makeHost();
    filter.catch(new HttpException('Template not found: /x.docx', HttpStatus.NOT_FOUND), host);
    expect(bodyOf(host).error).toBe('请求的资源不存在或已被删除');
  });

  it('英文裸 Error（500 路径）→ 通用中文，原文只进日志', () => {
    const host = makeHost();
    filter.catch(new Error('KMS_SECRET is not configured'), host);
    expect(bodyOf(host).statusCode).toBe(500);
    expect(bodyOf(host).error).toBe('服务器内部错误，请稍后重试或联系管理员');
  });

  // ── http-errors 形态状态码透传（2026-11-02 OCR ocr-intake 500 事故）──
  // body-parser 的 PayloadTooLargeError 不是 HttpException，但按 http-errors 约定带
  // statusCode=413/status=413 属性——原实现一律裸 500，把「请求体超限」伪装成服务器故障。
  it('非 HttpException 但带 statusCode（body-parser 413）→ 按原状态码响应 + 中文兜底，不裸 500', () => {
    const host = makeHost({ method: 'POST', url: '/api/expert-admin/ocr-intake' });
    const err: any = new Error('request entity too large');
    err.statusCode = 413;
    err.status = 413;
    filter.catch(err, host);
    expect(bodyOf(host).statusCode).toBe(413);
    expect(bodyOf(host).error).toBe('上传内容超出大小限制');
    // 操作日志补记同口径（原固定 500，超限请求在日志里伪装成服务器错误）
    expect(oplog.create.mock.calls[0][0].statusCode).toBe(413);
  });

  it('带 statusCode 但取值非法（0/字符串/越界）→ 忽略，维持 500', () => {
    const host = makeHost();
    const err: any = new Error('weird');
    err.statusCode = 'teapot';
    filter.catch(err, host);
    expect(bodyOf(host).statusCode).toBe(500);
  });

  it('中文业务消息原样透传（不误伤）', () => {
    const host = makeHost();
    filter.catch(new BadRequestException({ code: 'X', error: '名称不能为空' }), host);
    expect(bodyOf(host).error).toBe('名称不能为空');
  });

  it('中英混排（含中文即透传，技术词保留）', () => {
    const host = makeHost();
    filter.catch(new BadRequestException('DEEPSEEK_API_KEY 未配置，请在 .env 中设置'), host);
    expect(bodyOf(host).error).toBe('DEEPSEEK_API_KEY 未配置，请在 .env 中设置');
  });
});

// ── 2026-11-30 报错直出用户检查清单 漏点 3：直链下载、预览出错时，新标签页里是一段原始 JSON ──
describe('HttpExceptionFilter — 浏览器导航请求出错时回中文页面', () => {
  let filter: HttpExceptionFilter;
  // 浏览器导航（点链接、新标签页、地址栏、iframe）的 Accept；接口调用（fetch / XHR）的 Accept 不含 text/html
  const NAV_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';

  const makeHost = (reqOver: any = {}) => {
    const base: any = { method: 'GET', url: '/api/upload/files/f1', headers: {}, socket: {} };
    const merged = { ...base, ...reqOver };
    if (merged.path === undefined) merged.path = merged.url.split('?')[0];
    const req: any = merged;
    const res: any = {
      status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(),
      type: jest.fn().mockReturnThis(), send: jest.fn().mockReturnThis(),
    };
    return { switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }), _req: req, _res: res } as any;
  };

  beforeEach(async () => {
    const mod: TestingModule = await Test.createTestingModule({
      providers: [HttpExceptionFilter, { provide: OperationLogService, useValue: { create: jest.fn().mockResolvedValue(undefined) } }, { provide: LogResourceService, useValue: { resolve: () => null } }],
    }).compile();
    filter = mod.get(HttpExceptionFilter);
  });

  const pageOf = (host: any): string => host._res.send.mock.calls[0]?.[0] ?? '';
  /** <body> 里给人看的文字（去掉样式与标签） */
  const bodyText = (html: string) =>
    html.slice(html.indexOf('<body>')).replace(/<style>[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ');

  it('未登录点开直链（GET + 导航的 Accept）→ 状态码照旧，正文是一页中文说明并说明接下来怎么办', () => {
    const host = makeHost({ headers: { accept: NAV_ACCEPT } });
    filter.catch(new UnauthorizedException(), host);
    expect(host._res.status).toHaveBeenCalledWith(401);
    expect(host._res.type).toHaveBeenCalledWith('html');
    const page = pageOf(host);
    expect(page).toContain('未登录或登录已过期，请重新登录');
    expect(page).toContain('重新登录');
    expect(host._res.json).not.toHaveBeenCalled();
  });

  it('接口调用照常回 JSON：fetch 的 Accept、没带 Accept、POST 请求都不算页面导航', () => {
    for (const over of [
      {},
      { headers: { accept: '*/*' } },
      { headers: { accept: 'application/json, text/plain, */*' } },
      { method: 'POST', headers: { accept: NAV_ACCEPT } },
    ]) {
      const host = makeHost(over);
      filter.catch(new UnauthorizedException(), host);
      expect(host._res.json).toHaveBeenCalledTimes(1);
      expect(host._res.send).not.toHaveBeenCalled();
    }
  });

  it('图片、脚本、样式这些子资源请求的 Accept 不带 text/html → 照常回 JSON', () => {
    for (const accept of ['image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8', '*/*', 'text/css,*/*;q=0.1']) {
      const host = makeHost({ headers: { accept } });
      filter.catch(new NotFoundException(), host);
      expect(host._res.json).toHaveBeenCalledTimes(1);
      expect(host._res.send).not.toHaveBeenCalled();
    }
  });

  it('页面自包含、不执行脚本：只显示中文说明与引导，不带状态字段、路由、英文', () => {
    const host = makeHost({ url: '/api/archive/items/p1/package?token=abc', headers: { accept: NAV_ACCEPT } });
    filter.catch(new ForbiddenException(), host);
    const page = pageOf(host);
    expect(page).toMatch(/^<!doctype html>/i);
    expect(page).not.toMatch(/<(script|img|link|iframe|form)\b/i);
    const text = bodyText(page);
    expect(text).toMatch(/无权访问/);
    expect(text).not.toMatch(/[A-Za-z\d]/);
    expect(page).not.toContain('/api/archive');
  });

  it('页面带门户品牌样式：品牌落款、回首页链接，仍不带脚本与外链资源', () => {
    const host = makeHost({ headers: { accept: NAV_ACCEPT } });
    filter.catch(new NotFoundException(), host);
    const page = pageOf(host);
    expect(page).toContain('智慧水发');
    expect(page).toContain('返回门户首页');
    expect(page).toContain('class="error-card"');
    expect(page).toContain('href="/"');
    expect(page).not.toMatch(/<(script|img|link|iframe|form)\b/i);
  });

  it('经门户反代（带 Host 头）时：回首页链接指向门户自身', () => {
    const host = makeHost({ headers: { accept: NAV_ACCEPT, host: 'supplier-ssyc.scsfjt.com' } });
    filter.catch(new NotFoundException(), host);
    expect(pageOf(host)).toContain('href="//supplier-ssyc.scsfjt.com/"');
  });

  it('说明里带 HTML 特殊字符时先转义再进页面', () => {
    const host = makeHost({ headers: { accept: NAV_ACCEPT } });
    filter.catch(new BadRequestException({ code: 'X', error: '名称 <img src=x onerror=alert(1)> «已有» & 不能为空' }), host);
    const page = pageOf(host);
    expect(page).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(page).not.toMatch(/<img\b/);
    expect(page).toContain('&amp; 不能为空');
  });
});

// ── 项目名（设计稿 docs/superpowers/specs/2026-12-08-log-project-label-design.md 5.5）──
describe('HttpExceptionFilter — 项目名', () => {
  const ID = 'cmvukm6km01b0uudiosouybmt';
  const project = { kind: 'bid' as const, id: ID, code: 'BID-LOGP-1', name: '日志项目名测试' };
  const PROJECT_LINE = '〔项目 BID-LOGP-1 · 日志项目名测试〕 POST /api/bid/projects/cmvukm6km01b0uudiosouybmt/open-submission';
  const NO_PROJECT_LINE = 'POST /api/bid/projects/cmvukm6km01b0uudiosouybmt/open-submission';
  const REFUSED = '403 0ms [FORBIDDEN] 无权访问该功能';
  const flush = () => new Promise((r) => setTimeout(r, 0));
  let oplog: { create: jest.Mock };
  let resources: { resolve: jest.Mock };
  let saved: Record<string, string | undefined>;

  const makeHost = (reqOver: Record<string, unknown> = {}) => {
    const base: any = { method: 'GET', url: '/api/x', headers: {}, socket: {} };
    const merged = { ...base, ...reqOver };
    if (merged.path === undefined) merged.path = merged.url.split('?')[0];
    const req: any = merged;
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    return { switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }), _req: req, _res: res } as any;
  };
  /** 被守卫拒绝的请求：网址里带项目主键（两个开关在构造时读环境，所以每次现建一份过滤器） */
  const refused = (over: Record<string, unknown> = {}) => makeHost({ method: 'POST', url: `/api/bid/projects/${ID}/open-submission`, params: { id: ID }, ...over });
  const newFilter = () => new HttpExceptionFilter(oplog as never, resources as never);
  const lines = (spy: jest.SpyInstance) => spy.mock.calls.map((c) => c[0]);

  beforeEach(() => {
    saved = { HTTP_ACCESS_LOG: process.env.HTTP_ACCESS_LOG, OPERATION_LOG_ENABLED: process.env.OPERATION_LOG_ENABLED };
    delete process.env.HTTP_ACCESS_LOG;
    delete process.env.OPERATION_LOG_ENABLED;
    oplog = { create: jest.fn().mockResolvedValue(undefined) };
    resources = { resolve: jest.fn().mockReturnValue(null) };
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('项目名：没有可查的参数——同步打行、同步落库，与改动前一致', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      newFilter().catch(new ForbiddenException(), makeHost());
      // 不等任何异步段：行与落库都已经在
      expect(lines(warn)).toEqual(['→ GET /api/x 403 0ms [FORBIDDEN] 无权访问该功能']);
      expect(oplog.create).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it('项目名：有可查的参数——响应照发，标志位当场置上，解析完才打行与落库，两处都带项目', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      let settle!: (value: typeof project | null) => void;
      resources.resolve.mockReturnValueOnce(new Promise((r) => { settle = r; }));
      const host = refused();
      newFilter().catch(new ForbiddenException(), host);
      // 响应不等解析：已经发出去了
      expect(host._res.status).toHaveBeenCalledWith(403);
      expect(host._res.json).toHaveBeenCalledTimes(1);
      expect(host._req.__oplogRecorded).toBe(true);
      expect(warn).not.toHaveBeenCalled();
      expect(oplog.create).not.toHaveBeenCalled();
      settle(project);
      await flush();
      expect(lines(warn)).toEqual([`→ ${PROJECT_LINE} ${REFUSED}`]);
      expect(oplog.create).toHaveBeenCalledTimes(1);
      expect(oplog.create.mock.calls[0][0].meta).toEqual({ project });
    } finally { warn.mockRestore(); }
  });

  it('项目名：排除表路径上的失败——打行带项目、不落库', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      resources.resolve.mockResolvedValue(project);
      newFilter().catch(new HttpException('boom', HttpStatus.INTERNAL_SERVER_ERROR), refused({ url: '/api/docs', path: '/api/docs' }));
      await flush();
      expect(error).toHaveBeenCalledTimes(1);
      const line = String(error.mock.calls[0][0]);
      expect(line.split('\n')[0]).toBe('→ 〔项目 BID-LOGP-1 · 日志项目名测试〕 POST /api/docs 500 0ms [INTERNAL_ERROR] 服务器内部错误，请稍后重试或联系管理员');
      expect(line).not.toContain('参数=');
      expect(oplog.create).not.toHaveBeenCalled();
    } finally { error.mockRestore(); }
  });

  it('项目名：操作日志关着——只打行，行里带项目', async () => {
    process.env.OPERATION_LOG_ENABLED = 'false';
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      resources.resolve.mockResolvedValue(project);
      const host = refused();
      newFilter().catch(new ForbiddenException(), host);
      await flush();
      expect(lines(warn)).toEqual([`→ ${PROJECT_LINE} ${REFUSED}`]);
      expect(oplog.create).not.toHaveBeenCalled();
      expect(host._req.__oplogRecorded).toBeUndefined(); // 不落库就不置标志，与改动前一致
    } finally { warn.mockRestore(); }
  });

  it('项目名：既不打也不存——不查项目', () => {
    process.env.OPERATION_LOG_ENABLED = 'false';
    process.env.HTTP_ACCESS_LOG = 'off';
    const quiet = (['log', 'warn', 'error'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(() => undefined));
    try {
      newFilter().catch(new HttpException('boom', HttpStatus.INTERNAL_SERVER_ERROR), refused({ url: '/api/docs', path: '/api/docs' }));
      expect(resources.resolve).not.toHaveBeenCalled();
      for (const s of quiet) expect(s).not.toHaveBeenCalled();
      expect(oplog.create).not.toHaveBeenCalled();
    } finally { quiet.forEach((s) => s.mockRestore()); }
  });

  it('项目名：解析器拒绝了、或收尾自身出错——不留没人接的拒绝', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const onUnhandled = jest.fn();
    process.on('unhandledRejection', onUnhandled);
    try {
      // 解析器不该拒绝；真拒绝了也不能少了这一行、这一条
      resources.resolve.mockRejectedValueOnce(new Error('解析器出错'));
      newFilter().catch(new ForbiddenException(), refused());
      await flush();
      expect(lines(warn)).toEqual([`→ ${NO_PROJECT_LINE} ${REFUSED}`]);
      expect(oplog.create).toHaveBeenCalledTimes(1);
      expect(oplog.create.mock.calls[0][0].meta).toBeUndefined();

      // 收尾函数在微任务里跑，外面没有 try 可靠：它自己出错只能告警
      const print = jest.spyOn(requestLine, 'printRequestLine').mockImplementation(() => { throw new Error('打行出错'); });
      try {
        resources.resolve.mockResolvedValueOnce(project);
        newFilter().catch(new ForbiddenException(), refused());
        await flush();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('打行出错'));
      } finally { print.mockRestore(); }
    } finally {
      process.off('unhandledRejection', onUnhandled);
      warn.mockRestore();
    }
    expect(onUnhandled).not.toHaveBeenCalled();
  });

  it('项目名：标志已设——不查、不打、不存', () => {
    const quiet = (['log', 'warn', 'error'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(() => undefined));
    try {
      newFilter().catch(new HttpException('boom', HttpStatus.BAD_REQUEST), refused({ __oplogRecorded: true }));
      expect(resources.resolve).not.toHaveBeenCalled();
      for (const s of quiet) expect(s).not.toHaveBeenCalled();
      expect(oplog.create).not.toHaveBeenCalled();
    } finally { quiet.forEach((s) => s.mockRestore()); }
  });
});
