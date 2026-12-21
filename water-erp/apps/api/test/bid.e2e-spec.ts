import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { Prisma } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

/** 登录并返回 cookie；需带 X-Portal 以匹配按门户命名的 cookie */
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
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

describe('Bid Lifecycle (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let adminCookie: string[];
  let bidHostCookie: string[];
  let chenHostId: string;
  let supplierCookie: string[];
  let leaderCookie: string[];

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

    // 双会话（2026-08-14 auth port-roles 后）：
    //  - adminCookie：Swhi-CGZX-admin @ web（admin ∈ PORT_ALLOWED_ROLES.web，豁免公司隔离，可打 WEB_EXCLUSIVE 公告）
    //  - bidHostCookie：陈源远 @ bid（bid_host 被 L3 拒于 web 门户，改开评标端登录，请求须带 X-Portal:bid）
    adminCookie = await loginAs(app, 'Swhi-CGZX-admin', 'Swhi-CGZX-admin@2026', 'web');
    bidHostCookie = await loginAs(app, '陈源远', '陈源远@2026', 'bid');
    expect(adminCookie.join()).toContain('token_web=');
    expect(bidHostCookie.join()).toContain('token_bid=');
    supplierCookie = await loginAs(app, '重庆蜀通岩土工程有限公司', 'supplier@2026', 'supplier');
    leaderCookie = await loginAs(app, 'Swhi-CGZX-01', 'Swhi-CGZX-01@2026', 'web');
    chenHostId = (await prisma.user.findFirst({ where: { username: '陈源远', role: 'bid_host', isActive: true } }))!.id;
  });

  /** 开标前置包：指派主持人 + N 家终局态供应商 + M 名普通专家（未确认、非正选）。
   *  满足 /open 阶段推进闸门（HOST_NOT_ASSIGNED / 开标准备 checklist / DEADLINE_NOT_PASSED 由用例自管）。
   *  专家默认不设 invitationStatus/expertRole——用例若要过 startEvaluation 委员会闸门需自行建 confirmed 正选。 */
  async function makeOpeningReady(projectId: string, opts?: { suppliers?: number; experts?: number }) {
    // 种子有第二个 bid_host「开标主持人」——必须按用户名锁定陈源远，与 bidHostCookie 会话同一人
    const host = await prisma.user.findFirst({ where: { username: '陈源远', role: 'bid_host', isActive: true } });
    if (host) await prisma.bidProject.update({ where: { id: projectId }, data: { assignedHostUserId: host.id } });
    const supplierN = opts?.suppliers ?? 3;
    for (let i = 0; i < supplierN; i++) {
      await prisma.bidSupplier.create({
        data: { projectId, supplierName: `开标前置供应商-${Date.now()}-${i}`, decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: '已提交' },
      });
    }
    const expertUsers = await prisma.user.findMany({ where: { role: 'bid_expert' }, take: opts?.experts ?? 1 });
    for (const u of expertUsers) {
      await prisma.bidExpert.create({ data: { projectId, userId: u.id, expertName: u.username, major: '综合' } });
    }
  }

  /** 公司隔离（2026-08-20）：web 端 leader 仅可操作本公司项目（BidCompanyScopeGuard：
   *  proj.companyId 须 === leader.companyId，companyId=null 的残留项目也 403）。
   *  选项目必须按登录 leader 的公司收窄，否则无序 findFirst 可能命中残留/跨公司行。 */
  async function findLeaderScopedProject(extra?: Prisma.BidProjectWhereInput) {
    const leader = await prisma.user.findFirst({ where: { username: 'Swhi-CGZX-01', role: 'leader', isActive: true } });
    return prisma.bidProject.findFirst({
      where: { stage: { in: ['DOWNLOAD', 'SUBMIT'] }, companyId: leader?.companyId ?? undefined, ...extra },
    });
  }

  afterAll(async () => {
    if (createdProjectId) {
      await prisma.bidScorePoint.deleteMany({ where: { scoreItem: { projectId: createdProjectId } } }).catch(() => {});
      await prisma.bidSupervisionLog.deleteMany({ where: { projectId: createdProjectId } });
      await prisma.bidScoreItem.deleteMany({ where: { projectId: createdProjectId } });
      await prisma.bidExpert.deleteMany({ where: { projectId: createdProjectId } });
      await prisma.aiBidAnalysisTask.deleteMany({ where: { projectId: createdProjectId } }).catch(() => {});
      await prisma.bidSupplier.deleteMany({ where: { projectId: createdProjectId } });
      await prisma.bidProject.delete({ where: { id: createdProjectId } }).catch(() => {});
    }
    // P1-5（UI审计）：清理 e2e 造的公告及其站内信——此前只删项目不删公告。
    // 本套件两处造公告（首例 + 幂等开标例）均以「E2E招标公示-」前缀命名，且以 PUBLISHED 创建
    // 即向全部供应商 fan-out 站内信（新采购公告：E2E招标公示-<ts>）；公告直建/同步联动还会把
    // 项目名改写为公告标题，阶段流转通知（已确定开标/开标完成/已启动评标）同样带此标记。
    // 种子公告/通知均无此前缀（e2e 专属标记），按前缀定向清理，顺带扫净历史运行残留。
    await prisma.announcement.deleteMany({ where: { title: { startsWith: 'E2E招标公示-' } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { title: { contains: 'E2E招标公示-' } } }).catch(() => {});
    await app.close();
  });

  let createdProjectId: string;
  let createdProjectCode: string;
  let createdSupplierId: string;

  it('管理员可创建招标项目', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/bid/projects')
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .send({
        name: `E2E测试项目-${Date.now()}`,
        procurementMethod: '公开招标',
        openTime: '2099-12-31T09:00:00Z',
        // 截标↔开标间隔校验（P0-2，align 模式；2026-10-16 起 10 分钟）：deadline = openTime − 10min（±60s）
        deadline: '2099-12-31T08:50:00Z',
      })
      .expect(201);
    expect(res.body).toHaveProperty('id');
    expect(res.body).toHaveProperty('projectCode');
    expect(res.body.stage).toBe('DOWNLOAD');
    createdProjectId = res.body.id;
    createdProjectCode = res.body.projectCode;

    // G3：开放投递（DOWNLOAD→SUBMIT）前必须先发布关联的招标公示，否则 openSubmission 抛 409
    await request(app.getHttpServer())
      .post('/api/announcements')
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .send({
        title: `E2E招标公示-${Date.now()}`,
        content: '<p>E2E 测试招标公示</p>',
        type: 'BID_NOTICE',
        status: 'PUBLISHED',
        relatedProjectCode: createdProjectCode,
        aiSummary: 'E2E 测试摘要', // 给定 aiSummary 跳过 LLM 摘要调用
        metadata: { notifyOnPublish: false }, // P1-5：关闭发布 fan-out——否则每条公告向全部供应商刷站内信
      })
      .expect(201);
  });

  it('管理员可推进阶段 DOWNLOAD → SUBMIT', () => {
    return request(app.getHttpServer())
      .post(`/api/bid/projects/${createdProjectId}/open-submission`)
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .expect(201);
  });

  it('重复推进同阶段幂等成功', () => {
    return request(app.getHttpServer())
      .post(`/api/bid/projects/${createdProjectId}/open-submission`)
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .expect(201);
  });

  it('棘轮：回退阶段返回 409（OPENING 项目经 open-submission 回退 SUBMIT）', async () => {
    const proj = await prisma.bidProject.create({
      data: { projectCode: `BID-RATCHET-${Date.now()}`, name: '棘轮回退测试', stage: 'OPENING', procurementMethod: '公开招标', openTime: new Date('2099-12-31T09:00:00Z'), deadline: new Date('2099-12-30T17:00:00Z') },
    });
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${proj.id}/open-submission`)
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .expect(409);
    await prisma.bidSupervisionLog.deleteMany({ where: { projectId: proj.id } }).catch(() => {});
    await prisma.bidProject.delete({ where: { id: proj.id } }).catch(() => {});
  });

  it('棘轮：向前跳步放行（DOWNLOAD → OPENING 裸推，:3005 确定开标路径）', async () => {
    const past = new Date(Date.now() - 3600_000).toISOString();
    const pastDeadline = new Date(Date.now() - 3600_000 - 10 * 60_000).toISOString(); // 10min 间隔（P0-2 align，2026-10-16 起）
    const res = await request(app.getHttpServer())
      .post('/api/bid/projects')
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .send({ name: `棘轮跳步测试-${Date.now()}`, procurementMethod: '公开招标', openTime: past, deadline: pastDeadline })
      .expect(201);
    const tmpId = res.body.id;
    expect(res.body.stage).toBe('DOWNLOAD');

    // 阶段推进闸门前置：已指派主持人 + 开标准备 checklist（专家/供应商≥法定家数）
    await makeOpeningReady(tmpId);

    // 不带会话字段裸调 /open → 仅推阶段不建会话（开标会话由 :3007 组建）
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${tmpId}/open`)
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .send({})
      .expect(201)
      .expect(r => expect(r.body.stage).toBe('OPENING'));

    await prisma.bidOpeningSession.deleteMany({ where: { projectId: tmpId } }).catch(() => {});
    await prisma.bidSupervisionLog.deleteMany({ where: { projectId: tmpId } }).catch(() => {});
    await prisma.bidProject.delete({ where: { id: tmpId } }).catch(() => {});
  });

  it('legacy 投递通道已关闭：旧轨提交 → 400 LEGACY_TRACK_CLOSED（2026-10-14 用户裁定）', async () => {
    // 履约闸（2026-11-12）先于既有闸门；本项目已有发布公告，12-18 起公告腿计入意向适用——
    // 没有「拟参与」确认会被 INTENT_REQUIRED 拦在旧轨闸之前。先直建意向行（与下方投递
    // 直建行同口径；确认参与的链路本身由 supplier.e2e「资格条款链路」覆盖）
    const sup = await prisma.supplier.findFirst({
      where: { user: { username: '重庆蜀通岩土工程有限公司', role: 'supplier' } },
      select: { id: true },
    });
    await prisma.supplierBidIntent.upsert({
      where: { projectId_supplierId: { projectId: createdProjectId, supplierId: sup!.id } },
      create: { projectId: createdProjectId, supplierId: sup!.id },
      update: {},
    });

    await request(app.getHttpServer())
      .post(`/api/supplier-portal/bid-submissions/${createdProjectId}/submit`)
      .set('Cookie', supplierCookie)
      .set('X-Portal', 'supplier')
      .send({ bidPrice: '100', hostDecryptAuthorized: true })
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('LEGACY_TRACK_CLOSED'));
  });

  it('供应商通过供应商门户提交投标（SUBMIT 阶段，真实路径）', async () => {
    // legacy 代解密剪除后（2026-10-14）：真实投递仅 dual 轨——本文件为生命周期用例，
    // 直接建行模拟已投递（开标/唱标链路不依赖投递加密链，bid-v3.e2e-spec 已覆盖真投递）
    const sup = await prisma.supplier.findFirst({ where: { userId: (await prisma.user.findUnique({ where: { username_role: { username: '重庆蜀通岩土工程有限公司', role: 'supplier' } } }))!.id } });
    // 名册行随投递事务创建（v3 同款）——建行版同自建名册
    const supplierRow = await prisma.bidSupplier.findFirst({ where: { projectId: createdProjectId, supplierId: sup!.id } });
    createdSupplierId = supplierRow?.id
      ?? (await prisma.bidSupplier.create({ data: { projectId: createdProjectId, supplierId: sup!.id, supplierName: '重庆蜀通岩土工程有限公司', downloadStatus: '已下载', submitStatus: '未递交' } })).id;
    const existingSub = await prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId: sup!.id, projectId: createdProjectId } },
    });
    if (existingSub) {
      await prisma.supplierBidSubmission.update({ where: { id: existingSub.id }, data: { status: 'submitted', submittedAt: new Date(), serverSubmittedAt: new Date() } });
    } else {
      await prisma.supplierBidSubmission.create({ data: { supplierId: sup!.id, projectId: createdProjectId, status: 'submitted', submittedAt: new Date(), serverSubmittedAt: new Date() } });
    }
    await prisma.bidSupplier.update({ where: { id: createdSupplierId }, data: { submitStatus: '已提交' } });
  });

  it('管理员可启动开标 SUBMIT → OPENING', async () => {
    // P1：开标要求截标时间已过（DEADLINE_NOT_PASSED）；而供应商提交要求未过——
    // 故提交后用 prisma 把 deadline 改到过去，再开标。
    // A-107/A-110：openTime 须一并改到过去（且早于解密窗口起点）——解密窗口不得早于开标时间。
    await prisma.bidProject.update({
      where: { id: createdProjectId },
      data: { openTime: new Date(Date.now() - 3600_000), deadline: new Date(Date.now() - 2 * 3600_000) }, // 截标已过且早于开标 ≥10min（frozen 校验口径）
    });
    // 解密窗口设为「当前开启」(start 已过、end 未到)，否则后续解密报 DECRYPT_WINDOW_NOT_OPEN
    const decryptWindowStart = new Date(Date.now() - 3600_000).toISOString();
    const decryptWindowEnd = new Date(Date.now() + 3600_000).toISOString();
    // 阶段推进闸门前置：主持人 + 有效投标 ≥3 家（已投 1 家，补 2 家）+ ≥1 专家
    await makeOpeningReady(createdProjectId, { suppliers: 2 });
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${createdProjectId}/open`)
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .send({ host: '主持人', supervisor: '监督员', decryptWindowStart, decryptWindowEnd })
      .expect(201);
  });

  it('主持端代解密端点已移除：/decrypt/:supplierId → 404（2026-10-14 用户裁定剪除）', async () => {
    return request(app.getHttpServer())
      .post(`/api/bid/projects/${createdProjectId}/decrypt/${createdSupplierId}`)
      .set('Cookie', bidHostCookie)
      .set('X-Portal', 'bid')
      .send({})
      .expect(404);
  });

  it('管理员可启动评标 OPENING → EVALUATING', async () => {
    // P2/G4/G9 前置：真实解密需 MinIO 加密投标文件 + AES-GCM/SHA-256 校验（属独立单测范畴），
    // 此流程测试用 prisma 直接 setup 评标前置——≥1 解密成功供应商(G4)、≥1 评审专家(P2)、≥1 评分项(G9)
    // H4 共享守卫（T4 仅为零行为变更的等价抽取）：未撤回供应商须到终局态——SUCCESS 且 confirmStatus CONFIRMED/EXCEPTION
    // fixture 补齐 confirmStatus：H4 守卫自 e646107a 起要求确认闭环，原 fixture 未更新致红，T6 修复
    await prisma.bidSupplier.update({ where: { id: createdSupplierId }, data: { decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED' } });
    // #15 评标委员会合规：已确认正选专家须 ≥3 且单数（invitationStatus=confirmed + expertRole=正选）
    const expertUsers = await prisma.user.findMany({ where: { role: 'bid_expert' }, take: 3 });
    expect(expertUsers.length).toBe(3);
    for (let i = 0; i < expertUsers.length; i++) {
      const u = expertUsers[i];
      // upsert：makeOpeningReady 已为 /open checklist 建过 1 名普通专家（@@unique(projectId,userId)），升级为 confirmed 正选
      await prisma.bidExpert.upsert({
        where: { projectId_userId: { projectId: createdProjectId, userId: u.id } },
        update: { invitationStatus: 'confirmed', expertRole: '正选', isLead: i === 0 },
        create: { projectId: createdProjectId, userId: u.id, expertName: u.username, major: '综合', invitationStatus: 'confirmed', expertRole: '正选', isLead: i === 0 },
      });
    }
    // 完整评分标准(满足 startEvaluation 新闸门)
    await prisma.bidScoreItem.createMany({
      data: [
        { projectId: createdProjectId, category: 'QUALIFICATION', name: '资格性审查', maxScore: 0 },
        { projectId: createdProjectId, category: 'RESPONSIVE', name: '符合性审查', maxScore: 0 },
        { projectId: createdProjectId, category: 'BUSINESS', name: '商务评分', maxScore: 20 },
        { projectId: createdProjectId, category: 'TECHNICAL', name: '技术评分', maxScore: 50 },
        { projectId: createdProjectId, category: 'PRICE', name: '价格评分', maxScore: 30 },
      ],
    });
    const scoringItems = await prisma.bidScoreItem.findMany({
      where: { projectId: createdProjectId, category: { in: ['BUSINESS', 'TECHNICAL', 'PRICE'] } },
    });
    await prisma.bidScorePoint.createMany({
      data: scoringItems.map((it) => ({ scoreItemId: it.id, name: `${it.name}-要点1`, fullScore: Number(it.maxScore), seq: 1 })),
    });

    // /start-evaluation 属 BID_EXCLUSIVE → 主持会话（项目已经 makeOpeningReady 指派）
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${createdProjectId}/start-evaluation`)
      .set('Cookie', bidHostCookie)
      .set('X-Portal', 'bid')
      .expect(201);
  });

  it('供应商不能访问招标管理接口（403）', async () => {
    await request(app.getHttpServer())
      .post('/api/bid/projects')
      .set('Cookie', supplierCookie)
      .set('X-Portal', 'supplier')
      .send({ name: '非法项目', procurementMethod: '公开招标', openTime: '2099-12-31T09:00:00Z', deadline: '2099-12-30T17:00:00Z' })
      .expect(403);
  });

  it('已开标项目空 body 重复开标幂等成功（201）', async () => {
    // 棘轮语义：OPENING 后空 body 重复调用 /open 为同阶段幂等（不建会话），仍 201。
    const past = new Date(Date.now() - 3600_000).toISOString();
    const pastDeadline = new Date(Date.now() - 3600_000 - 10 * 60_000).toISOString(); // 10min 间隔（P0-2 align，2026-10-16 起）
    const res = await request(app.getHttpServer())
      .post('/api/bid/projects')
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .send({ name: `幂等开标测试-${Date.now()}`, procurementMethod: '公开招标', openTime: past, deadline: pastDeadline })
      .expect(201);
    const tmpId = res.body.id;
    const tmpCode = res.body.projectCode;

    // G3：先发布招标公示，否则 open-submission 抛 409
    await request(app.getHttpServer())
      .post('/api/announcements')
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .send({
        title: `E2E招标公示-${Date.now()}`,
        content: '<p>x</p>',
        type: 'BID_NOTICE',
        status: 'PUBLISHED',
        relatedProjectCode: tmpCode,
        aiSummary: 'x',
        metadata: { notifyOnPublish: false }, // P1-5：关闭发布 fan-out（同上）
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/bid/projects/${tmpId}/open-submission`)
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .expect(201);

    // 阶段推进闸门前置：主持人 + 供应商/专家 checklist
    await makeOpeningReady(tmpId);

    // 首次开标（带会话字段）→ OPENING
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${tmpId}/open`)
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .send({
        host: '主持人',
        supervisor: '监督员',
        decryptWindowStart: new Date(Date.now() - 3600_000).toISOString(),
        decryptWindowEnd: new Date(Date.now() + 3600_000).toISOString(),
      })
      .expect(201);

    // 再以空 body 开标：非 transitioning，跳过会话校验，幂等 201
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${tmpId}/open`)
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .send({})
      .expect(201);

    // 清理临时项目
    await prisma.bidOpeningSession.deleteMany({ where: { projectId: tmpId } }).catch(() => {});
    await prisma.bidSupervisionLog.deleteMany({ where: { projectId: tmpId } }).catch(() => {});
    await prisma.bidProject.delete({ where: { id: tmpId } }).catch(() => {});
  });

  it('通过性类别 maxScore≠0 → 400 PASS_FAIL_MUST_BE_ZERO', async () => {
    const proj = await prisma.bidProject.create({
      data: { projectCode: `BID-T3-${Date.now()}`, name: 'B1校验项目', stage: 'DOWNLOAD', procurementMethod: '公开招标', openTime: new Date('2099-12-31T09:00:00Z'), deadline: new Date('2099-12-30T17:00:00Z') },
    });
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${proj.id}/score-items`)
      .set('Cookie', adminCookie)
      .set('X-Portal', 'web')
      .send({ category: 'QUALIFICATION', name: '资格', maxScore: 5 })
      .expect(400)
      .expect((res) => expect(res.body).toMatchObject({ code: 'PASS_FAIL_MUST_BE_ZERO' }));
    await prisma.bidProject.delete({ where: { id: proj.id } }).catch(() => {});
  });

  it('startEvaluation 残缺标准(无得分点)→ 409 SCORE_ITEM_HAS_NO_POINTS', async () => {
    const proj = await prisma.bidProject.create({
      // 不经 makeOpeningReady → 直建时即回填 assignedHostUserId（bid 会话的公司隔离放行依据）
      data: { projectCode: `BID-T3B-${Date.now()}`, name: 'B1残缺项目', stage: 'OPENING', procurementMethod: '公开招标', openTime: new Date('2099-12-31T09:00:00Z'), deadline: new Date('2099-12-30T17:00:00Z'), assignedHostUserId: chenHostId },
    });
    // 满足委员会合规(#15: 3 名 confirmed 正选) + G4/H4(≥3 家解密成功已确认供应商),
    // 使闸门推进到 G9(评分标准完整性)——本用例断言 G9 的 409
    const expertUsers = await prisma.user.findMany({ where: { role: 'bid_expert' }, take: 3 });
    expect(expertUsers.length).toBe(3);
    await prisma.bidExpert.createMany({
      data: expertUsers.map((u, i) => ({
        projectId: proj.id, userId: u.id, expertName: u.username, major: '综合',
        invitationStatus: 'confirmed', expertRole: '正选', isLead: i === 0,
      })),
    });
    for (let i = 0; i < 3; i++) {
      await prisma.bidSupplier.create({
        // confirmStatus: CONFIRMED 满足 H4 终局态守卫，使闸门推进到 G9（评分标准完整性）
        data: { projectId: proj.id, supplierName: `残缺测试供应商${i}`, decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: '已提交' },
      });
    }
    await prisma.bidScoreItem.createMany({
      data: [
        { projectId: proj.id, category: 'BUSINESS', name: '商务', maxScore: 20 },
        { projectId: proj.id, category: 'TECHNICAL', name: '技术', maxScore: 50 },
        { projectId: proj.id, category: 'PRICE', name: '价格', maxScore: 30 },
      ],
    });
    // /start-evaluation 属 BID_EXCLUSIVE → 主持会话（项目直建时已指派陈源远）
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${proj.id}/start-evaluation`)
      .set('Cookie', bidHostCookie)
      .set('X-Portal', 'bid')
      .expect(409)
      .expect((res) => expect(res.body).toMatchObject({ code: 'SCORE_ITEM_HAS_NO_POINTS' }));
    await prisma.bidExpert.deleteMany({ where: { projectId: proj.id } }).catch(() => {});
    await prisma.bidSupplier.deleteMany({ where: { projectId: proj.id } }).catch(() => {});
    await prisma.bidScoreItem.deleteMany({ where: { projectId: proj.id } });
    await prisma.bidProject.delete({ where: { id: proj.id } }).catch(() => {});
  });

  it('评分标准 publish 闭环:残缺→409;完整→成功;发布后改写→201 且作废发布;重发→成功;再重复→409', async () => {
    const proj = await prisma.bidProject.create({
      data: { projectCode: `BID-T5-${Date.now()}`, name: 'B2发布项目', stage: 'DOWNLOAD', procurementMethod: '公开招标', openTime: new Date('2099-12-31T09:00:00Z'), deadline: new Date('2099-12-30T17:00:00Z') },
    });
    // 残缺(只有 1 项,Σ≠100)→ 409
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${proj.id}/score-items/publish`)
      .set('Cookie', adminCookie).set('X-Portal', 'web')
      .expect(409)
      .expect((res) => expect(res.body).toMatchObject({ code: 'MAX_SCORE_SUM_NOT_100' }));

    // 补齐完整标准
    const items = await Promise.all([
      prisma.bidScoreItem.create({ data: { projectId: proj.id, category: 'BUSINESS', name: '商务', maxScore: 20 } }),
      prisma.bidScoreItem.create({ data: { projectId: proj.id, category: 'TECHNICAL', name: '技术', maxScore: 50 } }),
      prisma.bidScoreItem.create({ data: { projectId: proj.id, category: 'PRICE', name: '价格', maxScore: 30 } }),
    ]);
    await prisma.bidScorePoint.createMany({
      data: items.map((it) => ({ scoreItemId: it.id, name: `${it.name}-要点`, fullScore: Number(it.maxScore), seq: 1 })),
    });

    // 完整 → 发布成功
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${proj.id}/score-items/publish`)
      .set('Cookie', adminCookie).set('X-Portal', 'web')
      .expect(201);

    // 新语义：发布不再锁定——开标前（DOWNLOAD/SUBMIT）仍可写 → 201，
    // 任何修改作废已发布状态（scoreStandardPublishedAt 置空），需重新发布
    await request(app.getHttpServer())
      .patch(`/api/bid/projects/${proj.id}/score-items/${items[0].id}`)
      .set('Cookie', adminCookie).set('X-Portal', 'web')
      .send({ name: `${items[0].name}（修订）` })
      .expect(200);
    const afterEdit = await prisma.bidProject.findUnique({ where: { id: proj.id }, select: { scoreStandardPublishedAt: true } });
    expect(afterEdit?.scoreStandardPublishedAt).toBeNull();

    // 作废后重新发布 → 成功
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${proj.id}/score-items/publish`)
      .set('Cookie', adminCookie).set('X-Portal', 'web')
      .expect(201);

    // 未作废时重复 publish → 409
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${proj.id}/score-items/publish`)
      .set('Cookie', adminCookie).set('X-Portal', 'web')
      .expect(409)
      .expect((res) => expect(res.body).toMatchObject({ code: 'SCORE_STANDARD_ALREADY_PUBLISHED' }));

    await prisma.bidScorePoint.deleteMany({ where: { scoreItem: { projectId: proj.id } } });
    await prisma.bidScoreItem.deleteMany({ where: { projectId: proj.id } });
    await prisma.bidSupervisionLog.deleteMany({ where: { projectId: proj.id } });
    await prisma.bidProject.delete({ where: { id: proj.id } }).catch(() => {});
  });

  it('ScoreTemplate apply 闭环:保存模板→应用→审计含 operatorId;通过性 maxScore≠0→400', async () => {
    const proj = await prisma.bidProject.create({
      data: { projectCode: `BID-TPL-${Date.now()}`, name: '模板测试项目', stage: 'DOWNLOAD', procurementMethod: '公开招标', openTime: new Date('2099-12-31T09:00:00Z'), deadline: new Date('2099-12-30T17:00:00Z') },
    });
    // 先建一个完整标准(满足保存模板的前置)
    await prisma.bidScoreItem.create({ data: { projectId: proj.id, category: 'TECHNICAL', name: '技术', maxScore: 50 } });

    // 保存为模板
    const saved = await request(app.getHttpServer())
      .post('/api/bid/score-templates')
      .set('Cookie', adminCookie).set('X-Portal', 'web')
      .send({ projectId: proj.id, name: 'E2E测试模板' })
      .expect(201);
    const templateId = saved.body.id;

    // A-147：维度服务端自动快照——采购方式取 BidProject，项目类型经 PMI（本项目无关联 → null 通用）
    expect(saved.body.procurementMethod).toBe('公开招标');
    expect(saved.body.projectCategory).toBeNull();

    // A-147：列表按采购方式过滤（通用 null ∪ 精确匹配）——本项目方式命中该模板
    await request(app.getHttpServer())
      .get(`/api/bid/score-templates?procurementMethod=${encodeURIComponent('公开招标')}`)
      .set('Cookie', adminCookie).set('X-Portal', 'web')
      .expect(200)
      .expect((res) => {
        expect(res.body.some((t: { id: string }) => t.id === templateId)).toBe(true);
      });

    // A-147：按其他采购方式过滤——不含该模板（仅剩通用兜底/空列表，仍 200）
    await request(app.getHttpServer())
      .get(`/api/bid/score-templates?procurementMethod=${encodeURIComponent('谈判采购')}`)
      .set('Cookie', adminCookie).set('X-Portal', 'web')
      .expect(200)
      .expect((res) => {
        expect(res.body.some((t: { id: string }) => t.id === templateId)).toBe(false);
      });

    // A-147：无参回归——全量含该模板且行含维度列
    await request(app.getHttpServer())
      .get('/api/bid/score-templates')
      .set('Cookie', adminCookie).set('X-Portal', 'web')
      .expect(200)
      .expect((res) => {
        const row = res.body.find((t: { id: string }) => t.id === templateId);
        expect(row).toBeTruthy();
        expect(row.procurementMethod).toBe('公开招标');
      });

    // 应用到新项目
    const proj2 = await prisma.bidProject.create({
      data: { projectCode: `BID-TPL2-${Date.now()}`, name: '模板应用项目', stage: 'DOWNLOAD', procurementMethod: '公开招标', openTime: new Date('2099-12-31T09:00:00Z'), deadline: new Date('2099-12-30T17:00:00Z') },
    });
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${proj2.id}/apply-score-template/${templateId}`)
      .set('Cookie', adminCookie).set('X-Portal', 'web')
      .expect(201);

    // 审计含 operatorId
    const log = await prisma.bidSupervisionLog.findFirst({
      where: { projectId: proj2.id, action: '编制评分标准' },
    });
    expect(log).toBeTruthy();
    expect(log!.operatorId).toBeTruthy();
    expect(log!.result).toContain('E2E测试模板');

    // 通过性类别 maxScore≠0 → 400(模板含非法项时)
    const badProj = await prisma.bidProject.create({
      data: { projectCode: `BID-TPL3-${Date.now()}`, name: '模板校验项目', stage: 'DOWNLOAD', procurementMethod: '公开招标', openTime: new Date('2099-12-31T09:00:00Z'), deadline: new Date('2099-12-30T17:00:00Z') },
    });
    await prisma.bidScoreItem.create({ data: { projectId: badProj.id, category: 'TECHNICAL', name: '技术', maxScore: 50 } });
    const badTpl = await prisma.scoreTemplate.create({
      data: { name: '坏模板', payload: { items: [{ category: 'QUALIFICATION', name: '资格', maxScore: 5 }] } as any },
    });
    await request(app.getHttpServer())
      .post(`/api/bid/projects/${badProj.id}/apply-score-template/${badTpl.id}`)
      .set('Cookie', adminCookie).set('X-Portal', 'web')
      .expect(400)
      .expect((res) => expect(res.body).toMatchObject({ code: 'PASS_FAIL_MUST_BE_ZERO' }));

    await prisma.scoreTemplate.deleteMany({ where: { id: { in: [templateId, badTpl.id] } } });
    for (const p of [proj.id, proj2.id, badProj.id]) {
      await prisma.bidScorePoint.deleteMany({ where: { scoreItem: { projectId: p } } }).catch(() => {});
      await prisma.bidScoreItem.deleteMany({ where: { projectId: p } }).catch(() => {});
      await prisma.bidSupervisionLog.deleteMany({ where: { projectId: p } }).catch(() => {});
      await prisma.bidProject.delete({ where: { id: p } }).catch(() => {});
    }
  });

  it('updateScoreItem 修改 maxScore → BidSupervisionLog 含 operatorId 与 diff', async () => {
    const proj = await prisma.bidProject.create({
      data: { projectCode: `BID-T6-${Date.now()}`, name: 'B3审计项目', stage: 'DOWNLOAD', procurementMethod: '公开招标', openTime: new Date('2099-12-31T09:00:00Z'), deadline: new Date('2099-12-30T17:00:00Z') },
    });
    const item = await prisma.bidScoreItem.create({ data: { projectId: proj.id, category: 'TECHNICAL', name: '技术', maxScore: 50 } });

    await request(app.getHttpServer())
      .patch(`/api/bid/projects/${proj.id}/score-items/${item.id}`)
      .set('Cookie', adminCookie).set('X-Portal', 'web')
      .send({ maxScore: 45 })
      .expect(200);

    const log = await prisma.bidSupervisionLog.findFirst({
      where: { projectId: proj.id, action: '编制评分标准' },
      orderBy: { createdAt: 'desc' },
    });
    expect(log).toBeTruthy();
    expect(log!.operatorId).toBeTruthy();
    expect(log!.operatorRole).toBeTruthy();
    expect(log!.result).toContain('50→45');

    await prisma.bidSupervisionLog.deleteMany({ where: { projectId: proj.id } });
    await prisma.bidScoreItem.deleteMany({ where: { projectId: proj.id } });
    await prisma.bidProject.delete({ where: { id: proj.id } }).catch(() => {});
  });

  describe('完成开标·资料移交 (complete-opening, e2e)', () => {
    let projectId: string;

    beforeAll(async () => {
      // 创建一个 deadline 已过的最小项目（字段照套件首个建项目用例；projectCode 不在 DTO 内，由服务端生成）
      const createRes = await request(app.getHttpServer())
        .post('/api/bid/projects')
        .set('Cookie', adminCookie)
        .set('X-Portal', 'web')
        .send({
          name: `移交测试项目-${Date.now()}`,
          procurementMethod: '公开招标',
          budget: 1000000,
          // 10min 间隔（P0-2 align，2026-10-16 起）：deadline = openTime − 10min，两者均在过去（/open 要求截标已过）
          deadline: new Date(Date.now() - 43200_000 - 10 * 60_000).toISOString(),
          openTime: new Date(Date.now() - 43200_000).toISOString(),
        });
      projectId = createRes.body.id;
      // 阶段推进闸门前置：主持人 + 供应商/专家 checklist
      // （专家为未确认非正选——本 describe 末例断言 startEvaluation 报 NO_EXPERTS_ASSIGNED 而非"未移交"）
      await makeOpeningReady(projectId);
      // 确定开标（裸推阶段，不建会话）
      await request(app.getHttpServer())
        .post(`/api/bid/projects/${projectId}/open`)
        .set('Cookie', adminCookie)
        .set('X-Portal', 'web')
        .send({});
    });

    afterAll(async () => {
      await prisma.bidSupervisionLog.deleteMany({ where: { projectId } }).catch(() => {});
      await prisma.bidOpeningSession.deleteMany({ where: { projectId } }).catch(() => {});
      await prisma.fileAsset.deleteMany({ where: { category: 'bid_opening_handover', key: `bid-opening-handover/${projectId}.json` } }).catch(() => {});
      await prisma.bidProject.delete({ where: { id: projectId } }).catch(() => {});
    });

    it('未组建会话 → 409 SESSION_NOT_FOUND', async () => {
      // /complete-opening 属 BID_EXCLUSIVE → 主持会话（项目已经 makeOpeningReady 指派）
      const res = await request(app.getHttpServer())
        .post(`/api/bid/projects/${projectId}/complete-opening`)
        .set('Cookie', bidHostCookie)
        .set('X-Portal', 'bid')
        .send({});
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SESSION_NOT_FOUND');
    });

    it('组建会话后移交成功 → 文件包可下载、stage 保持 OPENING、幂等返回同一 asset', async () => {
      // 组建开标会话 + 移交均为 :3007 现场动作 → 主持会话
      await request(app.getHttpServer())
        .post(`/api/bid/projects/${projectId}/open`)
        .set('Cookie', bidHostCookie)
        .set('X-Portal', 'bid')
        .send({
          host: '测试主持', supervisor: '测试监督',
          decryptWindowStart: new Date(Date.now() - 3600_000).toISOString(),
          decryptWindowEnd: new Date(Date.now() + 3600_000).toISOString(),
        });

      const r1 = await request(app.getHttpServer())
        .post(`/api/bid/projects/${projectId}/complete-opening`)
        .set('Cookie', bidHostCookie)
        .set('X-Portal', 'bid')
        .send({});
      expect(r1.status).toBe(201);
      expect(r1.body.status).toBe('开标完成');
      const assetId = r1.body.handoverAssetId;
      expect(assetId).toBeTruthy();

      // stage 未被改动
      const proj = await prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
      expect(proj?.stage).toBe('OPENING');

      // 文件包可下载且内容齐全
      const dl = await request(app.getHttpServer())
        .get(`/api/upload/files/${assetId}`)
        .set('Cookie', bidHostCookie)
        .set('X-Portal', 'bid')
        .buffer(true).parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(dl.status).toBe(200);
      const pkg = JSON.parse((dl.body as Buffer).toString('utf8'));
      expect(pkg.packageType).toBe('BID_OPENING_HANDOVER');
      expect(pkg.project.projectCode).toBeTruthy();
      expect(pkg.fingerprint).toMatch(/^[0-9a-f]{64}$/);

      // 幂等
      const r2 = await request(app.getHttpServer())
        .post(`/api/bid/projects/${projectId}/complete-opening`)
        .set('Cookie', bidHostCookie)
        .set('X-Portal', 'bid')
        .send({});
      expect(r2.status).toBe(201);
      expect(r2.body.handoverAssetId).toBe(assetId);
    });

    it('不移交也能启动评标的前提守卫仍生效（无专家 → NO_EXPERTS_ASSIGNED，证明非门控）', async () => {
      // /start-evaluation 属 BID_EXCLUSIVE → 主持会话
      const res = await request(app.getHttpServer())
        .post(`/api/bid/projects/${projectId}/start-evaluation`)
        .set('Cookie', bidHostCookie)
        .set('X-Portal', 'bid')
        .send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('NO_EXPERTS_ASSIGNED'); // 报的是专家缺失而非"未移交"——交回非闸门
    });
  });

  // ── A-102 保证金到账台账 (bond-ledger) ──
  describe('A-102 保证金到账台账 (bond-ledger, e2e)', () => {
    let projectId: string;
    let bidCookie: string[];
    const supplierName = `台账供应商-${Date.now()}`;

    beforeAll(async () => {
      // :3007 真实登录流：经 :3006（portal=expert）分流，bid_host 角色写 token_bid 命名空间
      bidCookie = await loginAs(app, '陈源远', '陈源远@2026', 'expert');
      // 自建 OPENING 阶段 bondRequired=true 项目（文件既有 prisma 直建惯用法）；
      // 指派登录人为主持人——BidCompanyScopeGuard 对 portal=bid 的被指派人放行
      const host = await prisma.user.findFirst({ where: { username: '陈源远', role: 'bid_host', isActive: true } });
      const proj = await prisma.bidProject.create({
        data: {
          projectCode: `BID-BOND-${Date.now()}`, name: '保证金台账测试项目', stage: 'OPENING', procurementMethod: '公开招标',
          openTime: new Date(Date.now() - 7200_000), deadline: new Date(Date.now() - 3600_000),
          bondRequired: true, assignedHostUserId: host?.id ?? null,
        },
      });
      projectId = proj.id;
      // 名册内一家供应商（A-102 登记以投标名册为界）
      await prisma.bidSupplier.create({
        data: { projectId, supplierName, decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: '已提交' },
      });
    });

    afterAll(async () => {
      await prisma.bidBondLedger.deleteMany({ where: { projectId } }).catch(() => {});
      await prisma.bidSupplier.deleteMany({ where: { projectId } }).catch(() => {});
      await prisma.bidSupervisionLog.deleteMany({ where: { projectId } }).catch(() => {});
      await prisma.bidProject.delete({ where: { id: projectId } }).catch(() => {});
    });

    it('PUT 幂等登记（一家一条）+ GET 列表 + 名册外 400 + 错登删除留痕', async () => {
      const body = { supplierName, amount: 500000, arrivedAt: new Date().toISOString(), account: '蜀水采专户(6228)', payMethod: '转账' };
      const put = (payload: typeof body) => request(app.getHttpServer())
        .put(`/api/bid/projects/${projectId}/bond-ledger`)
        .set('Cookie', bidCookie).set('X-Portal', 'bid').send(payload);

      await put(body).expect(200); // 首登
      await put(body).expect(200); // 幂等重登（projectId+supplierName 同行 update）

      const list = await request(app.getHttpServer())
        .get(`/api/bid/projects/${projectId}/bond-ledger`)
        .set('Cookie', bidCookie).set('X-Portal', 'bid').expect(200);
      const rows = (list.body as any[]).filter((r) => r.supplierName === supplierName);
      expect(rows).toHaveLength(1); // 一家一条，重登未增行
      const ledgerId = rows[0].id;
      expect(Number(rows[0].amount)).toBe(500000);

      // 名册外供应商 → 400 SUPPLIER_NOT_IN_ROSTER
      await put({ ...body, supplierName: '名册外测试公司' })
        .expect(400)
        .expect((res) => expect(res.body).toMatchObject({ code: 'SUPPLIER_NOT_IN_ROSTER' }));

      // 错登纠正：删除成功 → 列表不再含该行；重复删同 id → 400 NOT_FOUND
      await request(app.getHttpServer())
        .delete(`/api/bid/projects/${projectId}/bond-ledger/${ledgerId}`)
        .set('Cookie', bidCookie).set('X-Portal', 'bid')
        .expect(200)
        .expect((res) => expect(res.body).toMatchObject({ success: true }));
      const after = await request(app.getHttpServer())
        .get(`/api/bid/projects/${projectId}/bond-ledger`)
        .set('Cookie', bidCookie).set('X-Portal', 'bid').expect(200);
      expect((after.body as any[]).some((r) => r.supplierName === supplierName)).toBe(false);
      await request(app.getHttpServer())
        .delete(`/api/bid/projects/${projectId}/bond-ledger/${ledgerId}`)
        .set('Cookie', bidCookie).set('X-Portal', 'bid')
        .expect(400)
        .expect((res) => expect(res.body).toMatchObject({ code: 'NOT_FOUND' }));

      // 到账登记与错登删除均记监督日志（后者高风险）
      const logs = await prisma.bidSupervisionLog.findMany({ where: { projectId, action: { in: ['保证金到账登记', '保证金到账台账删除'] } } });
      expect(logs.some((l) => l.riskFlag === '无')).toBe(true);
      expect(logs.some((l) => l.riskFlag === '高风险')).toBe(true);
    });
  });

  // ── 开标主持人指派与硬分流 (Task 3) ──
  describe('Bid host assignment (e2e)', () => {
  it('GET /bid/hosts 返回本公司主持人候选（bid_host/leader/staff，2026-10-15 口径）', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/bid/hosts')
      .set('Cookie', leaderCookie)
      .set('X-Portal', 'web')
      .expect(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThan(0);
    // 候选=登录 leader 本公司的内部员工（含 staff），admin 不入候选
    expect(res.body.some((u: any) => u.username === '陈源远')).toBe(true);
    expect(res.body.some((u: any) => u.role === 'staff')).toBe(true);
    expect(res.body.every((u: any) => ['bid_host', 'leader', 'staff'].includes(u.role))).toBe(true);
    expect(res.body.some((u: any) => u.role === 'admin')).toBe(false);
  });

  it('GET /bid/hosts?projectId= — 按项目公司过滤；跨公司 leader 403', async () => {
    const project = await findLeaderScopedProject();
    if (!project) return;
    const res = await request(app.getHttpServer())
      .get(`/api/bid/hosts?projectId=${project.id}`)
      .set('Cookie', leaderCookie)
      .set('X-Portal', 'web')
      .expect(200);
    expect(res.body.length).toBeGreaterThan(0);

    // 跨公司 leader（Swhi-JS-01 @ 四川水发建设）查勘测设计公司项目候选 → 403
    const jsLeader = await prisma.user.findFirst({ where: { username: 'Swhi-JS-01', role: 'leader' } });
    if (!jsLeader || jsLeader.companyId === project.companyId) return;
    const jsCookie = await loginAs(app, 'Swhi-JS-01', 'Swhi-JS-01@2026', 'web');
    await request(app.getHttpServer())
      .get(`/api/bid/hosts?projectId=${project.id}`)
      .set('Cookie', jsCookie)
      .set('X-Portal', 'web')
      .expect(403)
      .expect((r) => expect(r.body).toMatchObject({ code: 'COMPANY_SCOPE_FORBIDDEN' }));
  });

  it('GET /bid/hosts — bid_host 角色被 403 拒绝（非管理端角色）', async () => {
    // bidHostCookie = 陈源远 bid 会话 = bid_host 角色；门户匹配（bid_host ∈ bid 允许集），
    // 403 出自方法级 @Roles('leader','staff','admin') 排除 bid_host（语义比门户拒绝更精确）
    await request(app.getHttpServer())
      .get('/api/bid/hosts')
      .set('Cookie', bidHostCookie)
      .set('X-Portal', 'bid')
      .expect(403);
  });

  it('PATCH /bid/projects/:id/assigned-host — leader 可指派并返回 assignedHostUser', async () => {
    const project = await findLeaderScopedProject();
    if (!project) return; // 种子无合适项目则跳过
    const originalAssign = project.assignedHostUserId;

    const host = await prisma.user.findFirst({
      where: { role: 'bid_host', isActive: true },
    });
    if (!host) return;

    const res = await request(app.getHttpServer())
      .patch(`/api/bid/projects/${project.id}/assigned-host`)
      .set('Cookie', leaderCookie)
      .set('X-Portal', 'web')
      .send({ userId: host.id })
      .expect(200);
    expect(res.body.assignedHostUser).toBeTruthy();
    expect(res.body.assignedHostUser.id).toBe(host.id);

    // 清理：恢复原值（避免影响其它测试 / 种子状态）
    await prisma.bidProject.update({
      where: { id: project.id },
      data: { assignedHostUserId: originalAssign ?? null, assignedAt: null, assignedByUserId: null },
    });
  });

  it('PATCH /bid/projects/:id/assigned-host — leader 可指派本公司 staff（执行权跟随指派）', async () => {
    const project = await findLeaderScopedProject();
    if (!project) return;
    const originalAssign = project.assignedHostUserId;

    // 候选扩到项目公司内 staff：指派 Swhi-CGZX-05（彭强，同公司员工）
    const staff = await prisma.user.findFirst({
      where: { role: 'staff', isActive: true, companyId: project.companyId },
    });
    if (!staff) return;

    const res = await request(app.getHttpServer())
      .patch(`/api/bid/projects/${project.id}/assigned-host`)
      .set('Cookie', leaderCookie)
      .set('X-Portal', 'web')
      .send({ userId: staff.id })
      .expect(200);
    expect(res.body.assignedHostUser).toBeTruthy();
    expect(res.body.assignedHostUser.id).toBe(staff.id);

    // 被指派 staff 从 :3007 调主持端点 → AssignedHostGuard 放行（getRoomCode 无会话亦 200）。
    // 登录走 :3006 分流口径（X-Portal: expert → 非 bid_expert 写 token_bid）；staff 直登 bid 门户
    // 会按 portalForRole 落地 token_web（陈源远 bid_host 因 ROLE_PORTAL=bid 才直写 token_bid）
    const staffBidCookie = await loginAs(app, staff.username, `${staff.username}@2026`, 'expert');
    if (staffBidCookie.join().includes('token_bid=')) {
      await request(app.getHttpServer())
        .get(`/api/bid/projects/${project.id}/room-code`)
        .set('Cookie', staffBidCookie)
        .set('X-Portal', 'bid')
        .expect(200);
    }

    // 未指派的同公司 bid_host（陈源远）与 leader → 403 NOT_ASSIGNED_HOST（收紧：执行权=指派）
    await request(app.getHttpServer())
      .get(`/api/bid/projects/${project.id}/room-code`)
      .set('Cookie', bidHostCookie)
      .set('X-Portal', 'bid')
      .expect(403)
      .expect((r) => expect(r.body).toMatchObject({ code: 'NOT_ASSIGNED_HOST' }));
    await request(app.getHttpServer())
      .get(`/api/bid/projects/${project.id}/room-code`)
      .set('Cookie', leaderCookie)
      .set('X-Portal', 'web')
      .expect(403)
      .expect((r) => expect(r.body).toMatchObject({ code: 'NOT_ASSIGNED_HOST' }));

    // 清理：恢复原值（避免影响其它测试 / 种子状态）
    await prisma.bidProject.update({
      where: { id: project.id },
      data: { assignedHostUserId: originalAssign ?? null, assignedAt: null, assignedByUserId: null },
    });
  });

  it('PATCH 非法 userId（supplier）→ 400 INVALID_HOST', async () => {
    // 避开已组建开标会话的项目（如 EVALUATING 种子项目）——改派被 OPENING_SESSION_LOCKED 锁（409）；
    // 按登录 leader 的公司收窄选取——残留的 companyId=null 项目会被公司隔离守卫 403
    const project = await findLeaderScopedProject();
    if (!project) return;
    const supplier = await prisma.user.findFirst({ where: { role: 'supplier' } });
    if (!supplier) return;
    const res = await request(app.getHttpServer())
      .patch(`/api/bid/projects/${project.id}/assigned-host`)
      .set('Cookie', leaderCookie)
      .set('X-Portal', 'web')
      .send({ userId: supplier.id })
      .expect(400);
    expect(res.body.code).toBe('INVALID_HOST');
  });

  it('PATCH userId=null → 清除指派（200）', async () => {
    const project = await findLeaderScopedProject({ assignedHostUserId: { not: null } });
    if (!project) return;
    const originalAssign = project.assignedHostUserId;

    const res = await request(app.getHttpServer())
      .patch(`/api/bid/projects/${project.id}/assigned-host`)
      .set('Cookie', leaderCookie)
      .set('X-Portal', 'web')
      .send({ userId: null })
      .expect(200);
    expect(res.body.assignedHostUser).toBeNull();

    // 清理：恢复
    await prisma.bidProject.update({
      where: { id: project.id },
      data: { assignedHostUserId: originalAssign ?? null },
    });
  });
  });
});
