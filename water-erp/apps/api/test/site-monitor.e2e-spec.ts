import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { SiteMonitorService } from '../src/site-monitor/site-monitor.service';
import { hashToken } from '../src/site-monitor/monitor-token.service';
import { MONITORED_OPENING_ADDRESSES } from '@water-erp/shared';

/** 规范监控地址（§11.1 内置字面量，shared 单源）：夹具默认条目与「公告改回监控地址」都用它 */
const MONITORED_ADDRESS = MONITORED_OPENING_ADDRESSES[0].address;
/** 别处的开标地点：与规范地址无包含/相似关系——闸判 LOCATION，提示侧也不会建议采用 */
const ELSEWHERE_ADDRESS = '成都市高新区天府大道北段1号';

/**
 * 给公司补一条「默认地点条目 = 规范监控地址」（§11.3 判定链的回退腿），返回清理所需的信息。
 * CompanyPlace 没有 (companyId, isDefault) 唯一键、不能 upsert；也不另建第二条默认行——
 * 服务端 findFirst 在多条默认条目间任取一条会让闸判定随机。已有默认条目就临时改地址（afterAll 还原），没有就新建（afterAll 删除）。
 */
async function ensureDefaultMonitoredPlace(
  prisma: PrismaService,
  companyId: string,
): Promise<{ id: string; previousAddress: string | null }> {
  const existing = await prisma.companyPlace.findFirst({ where: { companyId, isDefault: true }, select: { id: true, address: true } });
  if (existing) {
    await prisma.companyPlace.update({ where: { id: existing.id }, data: { address: MONITORED_ADDRESS } });
    return { id: existing.id, previousAddress: existing.address };
  }
  const row = await prisma.companyPlace.create({ data: { companyId, address: MONITORED_ADDRESS, isDefault: true }, select: { id: true } });
  return { id: row.id, previousAddress: null };
}

/** ensureDefaultMonitoredPlace 的逆操作：改过地址的还原、新建的删除。空 id 一律跳过（同 afterAll 其它清理） */
async function restoreDefaultPlace(prisma: PrismaService, place: { id: string; previousAddress: string | null } | null): Promise<void> {
  if (!place?.id) return;
  if (place.previousAddress === null) {
    await prisma.companyPlace.deleteMany({ where: { id: place.id } }).catch(() => {});
  } else {
    await prisma.companyPlace.updateMany({ where: { id: place.id }, data: { address: place.previousAddress } }).catch(() => {});
  }
}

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
 *  4. 内部通道：登录 + projectId 可看；匿名不带令牌 INVALID / 401；
 *  5. 地点闸（§11，嵌套 describe）：公告值优先 / 公司默认条目回退 / 实时切换 / 签发 403 / 选择器 monitorable 标记。
 *
 * 摄像机外呼（digestHttpGet → 摄像机 ISAPI）在进程内 stub 掉——CI / 开发机的 e2e 进程不依赖摄像机可达；
 * 夹具主机名用文档保留网段（RFC 5737 TEST-NET-1），即便 stub 失效也只会超时、不会打到真实摄像机。
 *
 * 夹具 BidProject 必须带 companyId = 登录 staff 的公司：签发面按登录人公司隔离（非 admin 只限本公司，
 * 见 SiteMonitorAdminController），不带则链接列表为空、吊销用例失败。
 *
 * 地点闸（§11.3）前提：阶段可看之后还要开标地点在监控场所——种子公司没有默认地点条目（CompanyPlace 空表），
 * 开标中项目会被判 LOCATION。beforeAll 给登录人公司补一条「默认条目 = 规范监控地址」恢复「在监控场所开标」的语义，afterAll 还原/删除。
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
  let staffCompanyId: string;
  /** 给登录人公司补的默认监控地点条目（地点闸前提），afterAll 还原/删除 */
  let defaultPlace: { id: string; previousAddress: string | null } | null = null;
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
    staffCompanyId = staffUser!.companyId!;
    // 地点闸前提（§11.3）：补默认监控地点条目；种子库本无条目（2026-12-29 核过 CompanyPlace 为空）→ 新建、afterAll 删除；
    // 若日后种子带了默认条目则临时改地址、afterAll 还原（不另建第二条默认行，见 ensureDefaultMonitoredPlace）
    defaultPlace = await ensureDefaultMonitoredPlace(prisma, staffCompanyId);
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
      // 默认监控地点条目：新建的删除、改过地址的还原（嵌套 describe 的用例中途失败也不留痕）
      await restoreDefaultPlace(prisma, defaultPlace);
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

  /**
   * 真视频桥（§12.2）快照回退态契约：两个 mediamtx 环境变量任一未设 = 桥禁用，
   * view 的 OK 响应里每台摄像机 whepUrl 恒为 null（前端据此回退 0.2 秒快照轮询）。
   * e2e/CI 恒为此态——不走进程外 stub：isEnabled 请求时读 process.env，这里显式钉住「两变量都未设」
   * 并在用例内还原，断言便不随 .env 配置漂移（本地把 mediamtx 两变量写进 .env 后本用例仍锁定回退态契约）。
   */
  it('真视频桥（§12）：桥禁用（env 未设）→ view 摄像机 whepUrl 恒 null（快照回退态契约）', async () => {
    const savedApiUrl = process.env.MEDIAMTX_API_URL;
    const savedWhepOrigin = process.env.MEDIAMTX_WHEP_ORIGIN;
    delete process.env.MEDIAMTX_API_URL;
    delete process.env.MEDIAMTX_WHEP_ORIGIN;
    try {
      await asStaff('get', `/api/site-monitor/view?projectId=${projectId}`)
        .expect(200)
        .expect((r) => {
          expect(r.body.status).toBe('OK');
          expect(r.body.cameras.length).toBeGreaterThan(0);
          for (const c of r.body.cameras) expect(c.whepUrl).toBeNull();
        });
    } finally {
      if (savedApiUrl !== undefined) process.env.MEDIAMTX_API_URL = savedApiUrl;
      if (savedWhepOrigin !== undefined) process.env.MEDIAMTX_WHEP_ORIGIN = savedWhepOrigin;
    }
  });

  it('限流两层在真实接线下生效：观看端点带按 IP 的具名限流器响应头（3600），管理端点不带（skipIf 收口作用域）', async () => {
    const view = await http().get(`/api/site-monitor/view?t=bogus`).expect(200);
    expect(view.headers['x-ratelimit-limit-ip']).toBe('3600');
    expect(view.headers['x-ratelimit-limit']).toBe('60'); // default 那一路按观看者计（bogus 也是一个新的观看者桶）
    const snap = await http().get(`/api/site-monitor/view/cameras/${cameraId}/snapshot?t=bogus`).expect(401);
    expect(snap.headers['x-ratelimit-limit-ip']).toBe('3600');
    expect(snap.headers['x-ratelimit-limit']).toBe('1200'); // 快照提频 0.2 秒一拍后观看者档 1200/分（32c244a67 漏改此行，2026-12-30 补）
    const admin = await asStaff('get', '/api/site-monitor/cameras').expect(200);
    expect(admin.headers['x-ratelimit-limit-ip']).toBeUndefined(); // 别的控制器不落 ip 桶
    expect(admin.headers['x-ratelimit-limit']).toBeDefined(); // 全局 default 照旧
  });

  /**
   * 地点闸（§11，spec 2026-12-29-site-monitor-design）：阶段可看之后接地点闸——判定链「当前轮采购公告 metadata.openingLocation →
   * （无公告/空）公司默认地点条目」，每次请求实时判、不缓存；观看回 LOCATION / 快照 409、签发 403、项目选择器 monitorable 标记同一条链。
   * 夹具项目挂登录人公司（不另建公司）：签发面先过公司隔离（非 admin 只限本公司），挂别的公司会在地点闸之前就 403 COMPANY_SCOPE_FORBIDDEN，
   * 项目也进不了选择器列表；地点闸排在其后。默认条目沿用主 describe 补的那条（规范监控地址），摄像机沿用主 describe 那台。
   * 公告夹具直接走 Prisma、不经发布服务——发布链会回写投标项目的阶段与时间（syncBidProject），且会入队招标要点提取任务。
   */
  describe('地点闸（§11）', () => {
    let locProjectId: string;
    let locProjectCode: string;
    let announcementId = '';
    /** 变更公告并入用例（终审裁定 A）建过的变更公告与变更登记记录，afterAll 清理 */
    let changeAnnouncementId = '';
    let changeRecordId = '';
    const issueForLocProject = () => asStaff('post', '/api/site-monitor/tokens').send({ projectId: locProjectId, note: '地点闸', ttlHours: 1 });
    const viewStatus = async (t: string): Promise<string> =>
      (await http().get(`/api/site-monitor/view?t=${t}`).expect(200)).body.status as string;
    /** 项目选择器里本项目的 monitorable 标记（keyword 收窄到本项目，不依赖列表排序与 take 50） */
    const monitorableOf = async (): Promise<boolean> => {
      const res = await asStaff('get', '/api/site-monitor/projects').query({ keyword: locProjectCode }).expect(200);
      const row = (res.body as Array<{ id: string; monitorable: boolean }>).find((p) => p.id === locProjectId);
      expect(row).toBeDefined();
      return row!.monitorable;
    };

    beforeAll(async () => {
      const now = Date.now();
      locProjectCode = `E2E-LOC-${now}`;
      const project = await prisma.bidProject.create({
        data: {
          projectCode: locProjectCode,
          name: '地点闸e2e临时项目',
          procurementMethod: '公开招标',
          stage: 'OPENING',
          companyId: staffCompanyId,
          openTime: new Date(now + 3600_000),
          deadline: new Date(now + 3600_000 - 600_000),
        },
      });
      locProjectId = project.id;
    });

    afterAll(async () => {
      if (!prisma || !locProjectId) return;
      const tokens = await prisma.monitorAccessToken.findMany({ where: { projectId: locProjectId }, select: { id: true } });
      const tokenIds = tokens.map((t) => t.id);
      if (tokenIds.length > 0) {
        await prisma.monitorAccessLog.deleteMany({ where: { tokenId: { in: tokenIds } } }).catch(() => {});
        await prisma.auditLog
          .deleteMany({ where: { resourceType: 'monitor_access_token', resourceId: { in: tokenIds } } })
          .catch(() => {});
      }
      await prisma.monitorAccessToken.deleteMany({ where: { projectId: locProjectId } }).catch(() => {});
      if (announcementId) await prisma.announcement.deleteMany({ where: { id: announcementId } }).catch(() => {});
      if (changeRecordId) await prisma.projectChangeRecord.deleteMany({ where: { id: changeRecordId } }).catch(() => {});
      if (changeAnnouncementId) await prisma.announcement.deleteMany({ where: { id: changeAnnouncementId } }).catch(() => {});
      await prisma.bidProject.deleteMany({ where: { id: locProjectId } }).catch(() => {});
    });

    it('默认条目=监控地址放行；公告值优先（改别处→LOCATION/快照409/monitorable=false，改回→恢复）；条目与公告皆非监控地址→签发 403；每次实时生效', async () => {
      // ① 无公告 → 回退公司默认条目（规范监控地址）：签发放行、观看 OK、选择器可签
      const issued = await issueForLocProject().expect(201);
      const t = new URLSearchParams(issued.body.path.split('?')[1]).get('t')!;
      expect(await viewStatus(t)).toBe('OK');
      expect(await monitorableOf()).toBe(true);

      // ② 公告值优先：发布一条开标地点在别处的采购公告 → 观看实时转 LOCATION、快照 409（地点文案，不是阶段文案）、选择器不可签
      announcementId = (
        await prisma.announcement.create({
          data: {
            title: '地点闸e2e公告',
            type: 'BID_NOTICE',
            status: 'PUBLISHED',
            relatedProjectCode: locProjectCode,
            content: '地点闸 e2e 夹具公告',
            metadata: { projectCode: locProjectCode, openingLocation: ELSEWHERE_ADDRESS },
          },
        })
      ).id;
      expect(await viewStatus(t)).toBe('LOCATION');
      const snap = await http().get(`/api/site-monitor/view/cameras/${cameraId}/snapshot?t=${t}`).expect(409);
      expect(snap.body.error).toBe('该项目开标地点不在视频监控场所');
      expect(await monitorableOf()).toBe(false);

      // ③ 公告改回监控地址 → 立即恢复（同一令牌、无缓存）
      await prisma.announcement.update({
        where: { id: announcementId },
        data: { metadata: { projectCode: locProjectCode, openingLocation: MONITORED_ADDRESS } },
      });
      expect(await viewStatus(t)).toBe('OK');
      expect(await monitorableOf()).toBe(true);

      // ④ 公告删掉、条目改到别处 → 条目与公告皆非监控地址：签发 403（地点闸文案——公司隔离已过、不是 COMPANY_SCOPE_FORBIDDEN）、观看 LOCATION
      await prisma.announcement.delete({ where: { id: announcementId } });
      announcementId = '';
      await prisma.companyPlace.update({ where: { id: defaultPlace!.id }, data: { address: ELSEWHERE_ADDRESS } });
      const denied = await issueForLocProject().expect(403);
      expect(denied.body.error).toBe('该项目开标地点不在视频监控场所，不能签发监督链接');
      expect(denied.body.code).not.toBe('COMPANY_SCOPE_FORBIDDEN');
      expect(await viewStatus(t)).toBe('LOCATION');
      expect(await monitorableOf()).toBe(false);

      // ⑤ 条目改回监控地址 → 实时恢复，签发再次放行（这条条目的最终还原/删除归主 describe 的 afterAll）
      await prisma.companyPlace.update({ where: { id: defaultPlace!.id }, data: { address: MONITORED_ADDRESS } });
      expect(await viewStatus(t)).toBe('OK');
      await issueForLocProject().expect(201);
    });

    /**
     * 变更公告并入（2026-12-29 终审裁定 A）：开标地点经「变更」系统改动后，闸须读当前生效值——比采购公告新的已发布变更公告，
     * 以其变更登记记录（ProjectChangeRecord.changeset 的开标地点项，经 announcementId 关联到该公告）的新值为准。
     * 形状按发布链核实：变更公告 metadata 只有轮次/理由/变更内容正文，不载 openingLocation；变更公告与登记记录都直接走 Prisma 建
     * （真实链路是登记 → 发布向导 → 发布后回填 announcementId，两条发布路径都回填），不经发布服务（同上：避免回写投标项目与入队）。
     * 承接上一用例的终态：采购公告已删、公司默认条目=监控地址。
     */
    it('变更公告并入：比采购公告新的已发布变更公告把开标地点移走 → LOCATION/签发 403/monitorable=false；新值改回 → 恢复；变更公告下架（未发布）→ 变更不算、回到采购公告值', async () => {
      // ① 采购公告写着监控地址（createdAt = 一分钟前，给变更公告留出「更晚」的时间基准）→ 放行
      announcementId = (
        await prisma.announcement.create({
          data: {
            title: '地点闸e2e采购公告（变更用）',
            type: 'BID_NOTICE',
            status: 'PUBLISHED',
            relatedProjectCode: locProjectCode,
            content: '地点闸 e2e 夹具采购公告',
            createdAt: new Date(Date.now() - 60_000),
            metadata: { projectCode: locProjectCode, openingLocation: MONITORED_ADDRESS },
          },
        })
      ).id;
      const issued = await issueForLocProject().expect(201);
      const t = new URLSearchParams(issued.body.path.split('?')[1]).get('t')!;
      expect(await viewStatus(t)).toBe('OK');

      // ② 变更系统把开标地点移到别处：已发布变更公告（晚于采购公告）+ 登记记录（新值=别处），记录经 announcementId 关联
      //    → 采购公告仍写监控地址，但当前生效值是变更新值 → 观看 LOCATION、签发 403、选择器不可签（单查链与批量链同尺）
      const locChange = (to: string) => [{ field: 'openingLocation', label: '开标地点', from: MONITORED_ADDRESS, to, stageKey: 'PUBLIC_ANNOUNCEMENT' }];
      changeAnnouncementId = (
        await prisma.announcement.create({
          data: {
            title: '地点闸e2e变更公告',
            type: 'CHANGE_NOTICE',
            status: 'PUBLISHED',
            relatedProjectCode: locProjectCode,
            content: '地点闸 e2e 夹具变更公告',
            createdAt: new Date(),
            metadata: { projectCode: locProjectCode, changeRound: '1', changeReason: 'e2e', changeContent: '将“开标地点”由监控地址变更为别处。' },
          },
        })
      ).id;
      changeRecordId = (
        await prisma.projectChangeRecord.create({
          data: {
            projectManagementItemId: `e2e-loc-${Date.now()}`,
            round: 1,
            type: 'CHANGE',
            reason: 'e2e 变更公告并入',
            changeset: locChange(ELSEWHERE_ADDRESS),
            needsAnnouncement: true,
            announcementId: changeAnnouncementId,
            operatorId: 'e2e',
            operatorName: 'e2e',
          },
        })
      ).id;
      expect(await viewStatus(t)).toBe('LOCATION');
      expect(await monitorableOf()).toBe(false);
      const denied = await issueForLocProject().expect(403);
      expect(denied.body.error).toBe('该项目开标地点不在视频监控场所，不能签发监督链接');

      // ③ 登记记录的新值改回监控地址 → 以新值为准，立即恢复（同一令牌、无缓存）
      await prisma.projectChangeRecord.update({ where: { id: changeRecordId }, data: { changeset: locChange(MONITORED_ADDRESS) } });
      expect(await viewStatus(t)).toBe('OK');
      expect(await monitorableOf()).toBe(true);

      // ④ 新值再移走、但变更公告已下架（非 PUBLISHED）→ 变更不算生效，回到采购公告值（监控地址）→ 仍放行
      await prisma.projectChangeRecord.update({ where: { id: changeRecordId }, data: { changeset: locChange(ELSEWHERE_ADDRESS) } });
      await prisma.announcement.update({ where: { id: changeAnnouncementId }, data: { status: 'OFFLINE' } });
      expect(await viewStatus(t)).toBe('OK');
      expect(await monitorableOf()).toBe(true);
    });
  });
});
