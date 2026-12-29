import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { SiteMonitorService } from '../src/site-monitor/site-monitor.service';
import { hashToken } from '../src/site-monitor/monitor-token.service';

/** 登录并返回 cookie；带 X-Portal 以匹配按门户命名的 cookie（web → token_web） */
async function loginAs(
  app: INestApplication,
  username: string,
  password: string,
  portal: string,
): Promise<string[]> {
  const res = await request(app.getHttpServer())
    .post('/api/auth/login')
    .set('X-Portal', portal)
    .send({ username, password });
  expect(res.status).toBe(200);
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

/**
 * 现场监控 e2e（spec docs/superpowers/specs/2026-12-29-site-monitor-design.md）：
 *  1. 管理面摄像机 CRUD，凭据密文不出服务端（全 * 掩码回声=不改密码）；
 *  2. 监督令牌全链路：签发 → 令牌页取会话与快照（OPENING 放行）→ 观看留痕；
 *  3. 阶段流转断流：未开标 NOT_STARTED / 已归档 ENDED、快照 409；回 OPENING 恢复；吊销后 INVALID / 401；
 *  4. 内部通道：登录 + projectId 可看；匿名不带令牌 INVALID / 401。
 *
 * 摄像机外呼（digestHttpGet → 摄像机 ISAPI）在进程内 stub 掉——CI / 开发机的 e2e 进程不依赖摄像机可达；
 * 夹具主机名用文档保留网段（RFC 5737 TEST-NET-1），即便 stub 失效也只会超时、不会打到真实摄像机。
 *
 * 夹具 BidProject 必须带 companyId = 登录 staff 的公司：签发面按登录人公司隔离（非 admin 只限本公司，
 * 见 SiteMonitorAdminController），不带则链接列表为空、吊销用例失败。
 */
describe('SiteMonitor (e2e)', () => {
  /** 文档保留网段：永不路由到真实摄像机 */
  const CAMERA_HOST = '192.0.2.43';
  /** 假口令：快照在进程内 stub，这个值只走「密文不出服务端」断言，不对应任何真机（真机凭据不入仓库） */
  const CAMERA_PASSWORD = 'e2e-camera-password';
  const STAFF_USERNAME = 'Swhi-CGZX-05';

  let app: INestApplication;
  let prisma: PrismaService;
  let staffCookie: string[];
  let projectId: string;
  let projectCode: string;
  /** 本套件建过的摄像机（主用一台 + 删除用例的临时一台），afterAll 逐个清理 */
  const cameraIds: string[] = [];
  let cameraId: string;
  let tokenId: string;
  let tokenPath: string;

  /** supertest 的 request(server) 只回方法工厂（get/post/…），请求头要挂在具体方法之后 */
  const http = () => request(app.getHttpServer());
  const asStaff = (method: 'get' | 'post' | 'patch' | 'delete', url: string) =>
    http()[method](url).set('Cookie', staffCookie).set('X-Portal', 'web');

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    prisma = app.get(PrismaService);
    // 摄像机外呼 stub：连通性测试与观看快照都拿到 3 字节 JPEG 头
    jest
      .spyOn(app.get(SiteMonitorService), 'getSnapshot')
      .mockResolvedValue({ buffer: Buffer.from([0xff, 0xd8, 0xff]), contentType: 'image/jpeg' });

    staffCookie = await loginAs(app, STAFF_USERNAME, `${STAFF_USERNAME}@2026`, 'web');
    expect(staffCookie.length).toBeGreaterThan(0);

    // 夹具项目落在登录人公司视野内（签发面公司隔离的前提）；编号带时间戳，重跑不撞唯一键
    const staffUser = await prisma.user.findUnique({
      where: { username_role: { username: STAFF_USERNAME, role: 'staff' } },
      select: { companyId: true },
    });
    expect(staffUser?.companyId).toBeTruthy();
    projectCode = `E2E-SM-${Date.now()}`;
    const now = Date.now();
    const project = await prisma.bidProject.create({
      data: {
        projectCode,
        name: '现场监控e2e临时项目',
        procurementMethod: '公开招标',
        stage: 'OPENING',
        companyId: staffUser!.companyId,
        openTime: new Date(now + 3600_000),
        deadline: new Date(now + 3600_000 - 600_000),
      },
    });
    projectId = project.id;
  });

  afterAll(async () => {
    if (prisma) {
      if (projectId) {
        const tokens = await prisma.monitorAccessToken.findMany({ where: { projectId }, select: { id: true } });
        const tokenIds = tokens.map((t) => t.id);
        if (tokenIds.length > 0) {
          await prisma.monitorAccessLog.deleteMany({ where: { tokenId: { in: tokenIds } } }).catch(() => {});
          await prisma.auditLog
            .deleteMany({ where: { resourceType: 'monitor_access_token', resourceId: { in: tokenIds } } })
            .catch(() => {});
        }
        await prisma.monitorAccessToken.deleteMany({ where: { projectId } }).catch(() => {});
        await prisma.bidProject.deleteMany({ where: { id: projectId } }).catch(() => {});
      }
      // 空 id 一律跳过：deleteMany({ where: { id: undefined } }) 等价 where: {} = 全表清空（开发库有真实摄像机行）
      for (const id of cameraIds) {
        if (!id) continue;
        await prisma.monitorAccessLog.deleteMany({ where: { cameraId: id } }).catch(() => {});
        await prisma.monitorCamera.deleteMany({ where: { id } }).catch(() => {});
      }
    }
    if (app) await app.close().catch(() => undefined);
  });

  it('摄像机 CRUD + 凭据密文不出服务端（掩码回声不改密码）', async () => {
    const created = await asStaff('post', '/api/site-monitor/cameras')
      .send({ name: 'e2e摄像机', host: CAMERA_HOST, username: 'admin', password: CAMERA_PASSWORD })
      .expect(201);
    expect(created.body.passwordEnc).toBeUndefined();
    expect(created.body.password).toBeUndefined();
    expect(created.body).toMatchObject({ name: 'e2e摄像机', host: CAMERA_HOST, username: 'admin', enabled: true });
    cameraId = created.body.id;
    if (cameraId) cameraIds.push(cameraId);

    const sealedBefore = await prisma.monitorCamera.findUnique({ where: { id: cameraId }, select: { passwordEnc: true } });
    expect(sealedBefore?.passwordEnc).toBeTruthy();
    expect(sealedBefore?.passwordEnc).not.toBe(CAMERA_PASSWORD);

    // 修改：名称生效；全 * 掩码回声=不改密码（密文原样）
    const updated = await asStaff('patch', `/api/site-monitor/cameras/${cameraId}`)
      .send({ name: 'e2e摄像机2', password: '********' })
      .expect(200);
    expect(updated.body).toMatchObject({ id: cameraId, name: 'e2e摄像机2' });
    expect(updated.body.passwordEnc).toBeUndefined();
    const sealedAfter = await prisma.monitorCamera.findUnique({ where: { id: cameraId }, select: { passwordEnc: true } });
    expect(sealedAfter?.passwordEnc).toBe(sealedBefore?.passwordEnc);

    // 连通性测试走 stub（不外呼）：3 字节 image/jpeg
    await asStaff('post', `/api/site-monitor/cameras/${cameraId}/test`)
      .expect(201)
      .expect((r) => expect(r.body).toEqual({ ok: true, contentType: 'image/jpeg', sizeBytes: 3 }));

    // 删除：另建一台临时摄像机，删后列表不再含它（本用例主摄像机留给后续用例）
    const throwaway = await asStaff('post', '/api/site-monitor/cameras')
      .send({ name: 'e2e一次性摄像机', host: CAMERA_HOST, username: 'admin', password: CAMERA_PASSWORD })
      .expect(201);
    if (throwaway.body.id) cameraIds.push(throwaway.body.id);
    await asStaff('delete', `/api/site-monitor/cameras/${throwaway.body.id}`).expect(200).expect((r) => expect(r.body.ok).toBe(true));
    const list = await asStaff('get', '/api/site-monitor/cameras').expect(200);
    const listedIds: string[] = list.body.map((c: { id: string }) => c.id);
    expect(listedIds).toContain(cameraId);
    expect(listedIds).not.toContain(throwaway.body.id);
  });

  it('签发令牌 → 令牌页取会话与快照（OPENING 放行）→ 观看留痕', async () => {
    const issued = await asStaff('post', '/api/site-monitor/tokens')
      .send({ projectId, note: 'e2e督导', ttlHours: 2 })
      .expect(201);
    tokenId = issued.body.id;
    tokenPath = issued.body.path; // /bid/supervision?t=xxx
    expect(tokenPath).toMatch(/^\/bid\/supervision\?t=[A-Za-z0-9_-]+$/);
    const t = new URLSearchParams(tokenPath.split('?')[1]).get('t')!;

    // 库中只有哈希，无明文令牌
    const stored = await prisma.monitorAccessToken.findUnique({ where: { id: tokenId } });
    expect(stored).toMatchObject({ projectId, note: 'e2e督导', revokedAt: null, viewCount: 0 });
    expect(stored?.tokenHash).toBe(hashToken(t));
    expect(stored?.tokenHash).not.toBe(t);

    await http()
      .get(`/api/site-monitor/view?t=${t}`)
      .expect(200)
      .expect((r) => {
        expect(r.body.status).toBe('OK');
        expect(r.body.project).toEqual({ projectCode, name: '现场监控e2e临时项目' });
        expect(r.body.cameras.map((c: { id: string }) => c.id)).toContain(cameraId);
        expect(r.body.note).toBe('e2e督导');
        expect(r.body.expiresAt).toBe(issued.body.expiresAt);
      });
    const snap = await http().get(`/api/site-monitor/view/cameras/${cameraId}/snapshot?t=${t}`).expect(200);
    expect(snap.headers['content-type']).toContain('image/jpeg');
    expect(snap.headers['cache-control']).toBe('no-store');
    const bytes: Buffer = Buffer.isBuffer(snap.body) ? snap.body : Buffer.from(snap.body, 'binary');
    expect(bytes.toString('hex')).toBe('ffd8ff');

    // 留痕：签发 1 条、观看 1 条（同令牌同摄像机每分钟至多 1 条）；lastViewAt / viewCount 同节奏维护
    const issueLogs = await prisma.monitorAccessLog.findMany({ where: { tokenId, action: 'issue' } });
    expect(issueLogs).toHaveLength(1);
    const viewLogs = await prisma.monitorAccessLog.findMany({ where: { tokenId, action: 'view', cameraId } });
    expect(viewLogs).toHaveLength(1);
    const after = await prisma.monitorAccessToken.findUnique({ where: { id: tokenId } });
    expect(after?.viewCount).toBe(1);
    expect(after?.lastViewAt).toBeTruthy();
  });

  it('阶段流转断流：未开标/已归档 → 会话关闭、快照 409；回 OPENING 恢复；吊销后 INVALID/401', async () => {
    const t = new URLSearchParams(tokenPath.split('?')[1]).get('t')!;

    // 未开标：画面未开放
    await prisma.bidProject.update({ where: { id: projectId }, data: { stage: 'SUBMIT' } });
    await http().get(`/api/site-monitor/view?t=${t}`).expect(200).expect((r) => expect(r.body.status).toBe('NOT_STARTED'));
    await http().get(`/api/site-monitor/view/cameras/${cameraId}/snapshot?t=${t}`).expect(409);

    // 已归档：断流
    await prisma.bidProject.update({ where: { id: projectId }, data: { stage: 'ARCHIVED' } });
    await http().get(`/api/site-monitor/view?t=${t}`).expect(200).expect((r) => expect(r.body.status).toBe('ENDED'));
    await http().get(`/api/site-monitor/view/cameras/${cameraId}/snapshot?t=${t}`).expect(409);

    // 回到开标中：恢复
    await prisma.bidProject.update({ where: { id: projectId }, data: { stage: 'OPENING' } });
    await http().get(`/api/site-monitor/view?t=${t}`).expect(200).expect((r) => expect(r.body.status).toBe('OK'));

    // 链接列表（按登录人公司隔离，须列出本项目这条；不含令牌本体）
    const tokens = await asStaff('get', '/api/site-monitor/tokens').expect(200);
    const mine = tokens.body.find((x: { id: string }) => x.id === tokenId);
    expect(mine).toMatchObject({ projectId, projectCode, note: 'e2e督导', revokedAt: null, viewCount: 1 });
    expect(mine.tokenHash).toBeUndefined();
    expect(mine.token).toBeUndefined();

    // 吊销 → INVALID / 401
    await asStaff('post', `/api/site-monitor/tokens/${tokenId}/revoke`).expect(201).expect((r) => expect(r.body.ok).toBe(true));
    await http().get(`/api/site-monitor/view?t=${t}`).expect(200).expect((r) => expect(r.body.status).toBe('INVALID'));
    await http().get(`/api/site-monitor/view/cameras/${cameraId}/snapshot?t=${t}`).expect(401);

    // 访问记录端点（项目在登录人公司内可读）：签发 / 观看 / 吊销三条留痕齐全
    const accessLog = await asStaff('get', `/api/site-monitor/tokens/${tokenId}/access-log`).expect(200);
    expect(accessLog.body.map((l: { action: string }) => l.action).sort()).toEqual(['issue', 'revoke', 'view']);
  });

  it('内部通道：登录+projectId 可看可取快照（不写令牌观看留痕）；匿名不带令牌 INVALID/401', async () => {
    await asStaff('get', `/api/site-monitor/view?projectId=${projectId}`)
      .expect(200)
      .expect((r) => {
        expect(r.body.status).toBe('OK');
        expect(r.body.cameras.map((c: { id: string }) => c.id)).toContain(cameraId);
        expect(r.body.expiresAt).toBeNull();
        expect(r.body.note).toBeNull();
      });
    const snap = await asStaff('get', `/api/site-monitor/view/cameras/${cameraId}/snapshot?projectId=${projectId}`).expect(200);
    expect(snap.headers['content-type']).toContain('image/jpeg');
    expect(snap.headers['cache-control']).toBe('no-store');
    // 内部通道不写令牌观看留痕（留痕只对令牌通道），仍是签发用例那 1 条
    expect(await prisma.monitorAccessLog.count({ where: { tokenId, action: 'view' } })).toBe(1);

    // 匿名：无令牌 → INVALID；快照 401
    await http().get(`/api/site-monitor/view?projectId=${projectId}`).expect(200).expect((r) => expect(r.body.status).toBe('INVALID'));
    await http().get(`/api/site-monitor/view/cameras/${cameraId}/snapshot?projectId=${projectId}`).expect(401);
  });

  it('限流两层在真实接线下生效：观看端点带按 IP 的具名限流器响应头（600），管理端点不带（skipIf 收口作用域）', async () => {
    const view = await http().get(`/api/site-monitor/view?t=bogus`).expect(200);
    expect(view.headers['x-ratelimit-limit-ip']).toBe('600');
    expect(view.headers['x-ratelimit-limit']).toBe('60'); // default 那一路按观看者计（bogus 也是一个新的观看者桶）
    const snap = await http().get(`/api/site-monitor/view/cameras/${cameraId}/snapshot?t=bogus`).expect(401);
    expect(snap.headers['x-ratelimit-limit-ip']).toBe('600');
    expect(snap.headers['x-ratelimit-limit']).toBe('240');
    const admin = await asStaff('get', '/api/site-monitor/cameras').expect(200);
    expect(admin.headers['x-ratelimit-limit-ip']).toBeUndefined(); // 别的控制器不落 ip 桶
    expect(admin.headers['x-ratelimit-limit']).toBeDefined(); // 全局 default 照旧
  });
});
