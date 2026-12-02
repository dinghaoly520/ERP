import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { currentLogContext } from '../src/logging/request-context.storage';
import { ACTION_LABEL_OVERRIDES, normalizeRoutePattern } from '../src/logging/action-labels';
import { SENSITIVE_ROUTE_RULES } from '../src/operation-log/sensitive-routes';
import { readFileSync } from 'fs';
import { join } from 'path';

// 2026-10-21：专家库换血（2026-10-19）后口令=身份证号（ExpertLibrary.json），演示口令 111111111111111111 已失效
const EXPERT_LIB = JSON.parse(readFileSync(join(__dirname, '../prisma/seed-data/ExpertLibrary.json'), 'utf8')) as Array<{ name: string; idNumber: string }>;
const expertPw = (username: string) => EXPERT_LIB.find(e => e.name === username)?.idNumber;

async function loginAs(app: INestApplication, username: string, password: string, portal: string): Promise<string[]> {
  const res = await request(app.getHttpServer())
    .post('/api/auth/login')
    .set('X-Portal', portal)
    .send({ username, password });
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

describe('OperationLog (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let expertCookie: string[];
  let expertUsername: string;
  let expertPassword: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    // 动态取一个 bid_expert 账号（2026-10-21：限定种子名单内，口令按身份证号从 ExpertLibrary 取）
    const expert = await prisma.user.findFirst({ where: { role: 'bid_expert', isActive: true, username: { in: EXPERT_LIB.map(e => e.name) } } });
    expect(expert).not.toBeNull();
    // 闸4 工位锁定（2026-09-20）：专家「活动会话+开放评标窗口」时新登录 409
    // ACCOUNT_EVALUATING——前置套件（opening-hall 签到等）可能留下该状态。
    // 登录前清会话解锁（窗口仍在也不锁：闸4 需两者同时成立）
    await prisma.user.update({ where: { id: expert!.id }, data: { webSessionId: null } });
    expertUsername = expert!.username;
    expertPassword = expertPw(expert!.username)!;
    expertCookie = await loginAs(app, expert!.username, expertPassword, 'expert');
  });

  afterAll(async () => {
    await app.close();
  });

  it('已认证请求被记录：带请求号、处理器与中文动作', async () => {
    // 样本取一条真实业务读（专家个人资料）。原样本 GET /api/auth/me 是会话自检，
    // 2026-12-02 起入排除表（成功不落库），改由下一条用例单独验
    const res = await request(app.getHttpServer()).get('/api/expert/profile').set('Cookie', expertCookie).set('X-Portal', 'expert').expect(200);
    await new Promise((r) => setTimeout(r, 300));
    const found = await prisma.operationLog.findFirst({ where: { path: '/api/expert/profile', method: 'GET' }, orderBy: { createdAt: 'desc' } });
    expect(found).toMatchObject({ role: 'bid_expert', portal: 'expert', statusCode: 200 });
    expect(found!.meta).toEqual({ requestId: res.headers['x-request-id'], handler: 'ExpertController.getProfile', route: '/api/expert/profile', action: '专家个人资料' });
  });

  it('login 请求 password 被脱敏', async () => {
    await request(app.getHttpServer())
      .post('/api/auth/login')
      .set('X-Portal', 'expert')
      .send({ username: expertUsername, password: expertPassword })
      .expect(200);
    await new Promise((r) => setTimeout(r, 300));

    const found = await prisma.operationLog.findFirst({
      where: { path: '/api/auth/login', method: 'POST' },
      orderBy: { createdAt: 'desc' },
    });
    expect(found).not.toBeNull();
    // body 里的 password 必须是 ***
    expect(JSON.stringify(found!.body)).not.toContain('111111111111111111');
    expect(JSON.stringify(found!.body)).toContain('***');
    expect(found!.role).toBe('anonymous'); // login 时 req.user 尚不存在

    // 单设备登录（2026-09-20 expert 扩展）：上面同账号二次登录已顶掉 beforeAll 会话
    // （旧 expertCookie 后续请求将 401 SESSION_REPLACED）——重登取新 cookie 供后续用例
    // 2026-10-21：口令按身份证号从 ExpertLibrary 取（演示口令已随换血失效——旧重登返回空串致后续 401）
    expertCookie = await loginAs(app, expertUsername, expertPassword, 'expert');
  });

  it('/my 仅返回当前用户记录', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/operation-log/my?limit=5')
      .set('Cookie', expertCookie)
      .set('X-Portal', 'expert')
      .expect(200);
    expect(res.body.items).toBeInstanceOf(Array);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items.every((i: any) => i.userId !== null)).toBe(true);
  });

  it('/operation-log 全量接口对非 admin/bid_host 拒绝', async () => {
    await request(app.getHttpServer())
      .get('/api/operation-log?limit=5')
      .set('Cookie', expertCookie)
      .set('X-Portal', 'expert')
      .expect(403);

    // NOTE: RolesGuard 在 NestJS 生命周期中先于 interceptor 执行，
    // 因此 guard 拒绝(403)不会进入 interceptor 的 catchError 日志路径。
    // 改用 handler 级别抛出的错误（错误密码登录 → 401）验证 catchError 落库：
    await request(app.getHttpServer())
      .post('/api/auth/login')
      .set('X-Portal', 'expert')
      .send({ username: expertUsername, password: 'WRONG_PASSWORD' })
      .expect(401);

    await new Promise((r) => setTimeout(r, 300));
    const errRow = await prisma.operationLog.findFirst({
      where: { path: '/api/auth/login', method: 'POST', statusCode: 401 },
      orderBy: { createdAt: 'desc' },
    });
    expect(errRow).not.toBeNull();
    expect(errRow!.role).toBe('anonymous'); // login 时 req.user 尚不存在
  });

  it('受保护路由无 token → 401 并被补记（role anonymous）', async () => {
    // 注：路径用 /api/procurements——原 /api/operation-log 已于 2026-09-16 加入
    // DEFAULT_EXCLUDE_PATHS（GET 方法限定），排除清单对补记同样生效，原路径不再落库
    await request(app.getHttpServer()).get('/api/procurements').set('X-Portal', 'web').expect(401);
    // 等待 fire-and-forget 落库
    await new Promise((r) => setTimeout(r, 300));
    const row = await prisma.operationLog.findFirst({
      where: { path: '/api/procurements', method: 'GET', statusCode: 401 },
      orderBy: { createdAt: 'desc' },
    });
    expect(row).not.toBeNull();
    expect(row!.role).toBe('anonymous');
    expect(row!.userId).toBeNull();
    expect(row!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('X-Request-Id 响应头：业务请求、404、裸 /api 都有 8 位十六进制请求号；/api 之外的路径没有', async () => {
    // 中间件挂载面是 /api/。裸 /api 是真实公开路由（服务概览），曾经漏掉——这一条是它的回归锁
    for (const url of ['/api/time', '/api/nope/zzz', '/api', '/api/']) {
      const res = await request(app.getHttpServer()).get(url);
      expect(res.headers['x-request-id']).toMatch(/^[0-9a-f]{8}$/);
    }
    const outside = await request(app.getHttpServer()).get('/definitely-not-api');
    expect(outside.headers['x-request-id']).toBeUndefined();
  });

  it('请求完成行带请求号，与响应头一致', async () => {
    const lines: Array<{ message: string; requestId?: string }> = [];
    const previous = process.env.HTTP_ACCESS_LOG;
    process.env.HTTP_ACCESS_LOG = 'on';
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation((message: unknown) => {
      lines.push({ message: String(message), requestId: currentLogContext()?.requestId });
    });
    try {
      // 样本取一条真实业务读：原样本 GET /api/auth/me 是会话自检，2026-12-02 起入排除表，成功不再打完成行
      const res = await request(app.getHttpServer()).get('/api/expert/profile').set('Cookie', expertCookie).set('X-Portal', 'expert').expect(200);
      const line = lines.find((l) => l.message.startsWith('→ 专家个人资料 GET /api/expert/profile 200'));
      expect(line).toBeDefined();
      expect(line!.requestId).toBe(res.headers['x-request-id']);

      // 正对照成立后，再看排除表路径：同一会话、同样成功，既不打行、也不落库
      const before = new Date();
      await request(app.getHttpServer()).get('/api/auth/me').set('Cookie', expertCookie).set('X-Portal', 'expert').expect(200);
      await new Promise((r) => setTimeout(r, 300));
      expect(lines.some((l) => l.message.includes('/api/auth/me'))).toBe(false);
      // 按时间窗数，不按「有没有行」——库里可能有降噪之前留下的旧行
      const rows = await prisma.operationLog.count({ where: { path: '/api/auth/me', method: 'GET', createdAt: { gt: before } } });
      expect(rows).toBe(0);
    } finally {
      log.mockRestore();
      if (previous === undefined) delete process.env.HTTP_ACCESS_LOG; else process.env.HTTP_ACCESS_LOG = previous;
    }
  });

  it('手机号默认明文，LOG_PII_MASK=true 时掩码；短信验证码恒为 ***', async () => {
    const call = () => request(app.getHttpServer()).post('/api/verification/check-registration-code').set('X-Portal', 'public').send({ phone: '13800001234', code: '654321' });
    const last = async () => (await prisma.operationLog.findMany({ where: { path: '/api/verification/check-registration-code', method: 'POST' }, orderBy: { createdAt: 'desc' }, take: 1 }))[0];
    await call();
    await new Promise((r) => setTimeout(r, 300));
    expect((await last())!.body).toEqual({ phone: '13800001234', code: '***' });
    const previous = process.env.LOG_PII_MASK;
    try {
      process.env.LOG_PII_MASK = 'true';
      await call();
      await request(app.getHttpServer()).post('/api/auth/login').set('X-Portal', 'web').send({ username: 'Swhi-CGZX-05', password: 'wrong-password' });
      await new Promise((r) => setTimeout(r, 300));
    } finally { if (previous === undefined) delete process.env.LOG_PII_MASK; else process.env.LOG_PII_MASK = previous; }
    expect((await last())!.body).toEqual({ phone: '138****1234', code: '***' });
    const login = await prisma.operationLog.findFirst({ where: { path: '/api/auth/login', method: 'POST' }, orderBy: { createdAt: 'desc' } });
    expect(login!.body).toEqual({ username: 'Swhi-CGZX-05', password: '***' });
  });

  it('回执令牌在查询串里是 ***', async () => {
    await request(app.getHttpServer()).get('/api/supplier/rsvp/verify?t=secret-token-123').set('X-Portal', 'public');
    await new Promise((r) => setTimeout(r, 300));
    const row = await prisma.operationLog.findFirst({ where: { path: '/api/supplier/rsvp/verify' }, orderBy: { createdAt: 'desc' } });
    expect(row!.query).toBe('t=***');
    expect(JSON.stringify(row!.meta)).not.toContain('secret-token-123');
  });

  it('被顶下线的 401 行三列带身份，error 存 [错误码] 中文原因', async () => {
    const first = await loginAs(app, 'Swhi-CGZX-05', 'Swhi-CGZX-05@2026', 'web');
    await loginAs(app, 'Swhi-CGZX-05', 'Swhi-CGZX-05@2026', 'web');
    // 样本用 /api/procurements：原样本 GET /api/user-settings 是布局级自检，2026-12-02 起入排除表——
    // 排除表路径的失败只打一行、不落库，验不了「401 行带身份」
    await request(app.getHttpServer()).get('/api/procurements').set('Cookie', first).set('X-Portal', 'web').expect(401);
    await new Promise((r) => setTimeout(r, 300));
    const row = await prisma.operationLog.findFirst({ where: { path: '/api/procurements', method: 'GET', statusCode: 401 }, orderBy: { createdAt: 'desc' } });
    expect(row).toMatchObject({ userId: expect.any(String), username: 'Swhi-CGZX-05', role: 'staff' });
    expect(row!.error).toBe('[SESSION_REPLACED] 该账号已在其他设备登录，请重新登录');
  });

  it('admin 读到明文，bid_host 读到掩码', async () => {
    await request(app.getHttpServer()).post('/api/verification/check-registration-code').set('X-Portal', 'public').send({ phone: '13800001234', code: '654321' });
    await new Promise((r) => setTimeout(r, 300));
    const url = '/api/operation-log?path=/api/verification/check-registration-code&limit=1';
    const admin = await loginAs(app, 'Swhi-CGZX-admin', 'Swhi-CGZX-admin@2026', 'web');
    const asAdmin = await request(app.getHttpServer()).get(url).set('Cookie', admin).set('X-Portal', 'web').expect(200);
    expect(asAdmin.body.items[0].body.phone).toBe('13800001234');
    const host = await loginAs(app, '陈源远', '陈源远@2026', 'bid');
    const asHost = await request(app.getHttpServer()).get(url).set('Cookie', host).set('X-Portal', 'bid').expect(200);
    expect(asHost.body.items[0].body).toEqual({ phone: '138****1234', code: '***' });
  });

  it('纠偏表与敏感键登记表里的路由都真实存在', () => {
    const routes = new Set<string>();
    for (const layer of (app.getHttpAdapter().getInstance() as any).router.stack) {
      if (!layer.route) continue;
      for (const m of Object.keys(layer.route.methods)) {
        for (const p of Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path]) {
          const path = normalizeRoutePattern(p);
          if (path) routes.add(`${m.toUpperCase()} ${path}`);
        }
      }
    }
    for (const key of [...Object.keys(ACTION_LABEL_OVERRIDES), ...SENSITIVE_ROUTE_RULES.map((r) => `${r.method} ${r.path}`)]) {
      expect(routes.has(key)).toBe(true);
    }
  });
});
