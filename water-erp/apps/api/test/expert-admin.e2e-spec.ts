import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { hashSync } from 'bcryptjs';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { maskLicenseNo } from '../src/common/pii-mask';
import { openPii, isSealedFieldSm } from '../src/common/crypto/sm-field-crypto';
import { ExpertExtractionAiService } from '../src/expert/expert-extraction-ai.service';

/**
 * 专家管理（expert-admin）端到端测试。
 * 覆盖：列表/统计/排名（单调+降序回归）/ 越权拦截 / 三字段持久化（含回读落库）/ 履职评价定级 /
 *       抽取预览（AI 不可用时确定性降级规则引擎）。
 * 关键修正（消除"假置信"）：
 *  - override ExpertExtractionAiService 强制 explainSelection 返回 degraded → 抽取必走 engine='rules'，不依赖真实 LLM/库状态；
 *  - 空库时自建最小项目，保证抽取链路一定被执行（不再 `return` 静默跳过）；
 *  - 删除"500 也算过"的 else 逃生门——抽取预览必须成功；
 *  - beforeAll 幂等清理上次 --forceExit 可能遗留的 e2e 账号，避免撞 DUPLICATE 造成级联静默跳过。
 * 用 leader 角色账号登录（web 门户，cookie=token_web，需带 X-Portal: web）。
 */

const E2E_ADMIN = 'e2e-expert-admin';
const E2E_EXPERT = 'e2e-expert-target';
// 录入收窄（2026-10-15 用户裁定）：专家录入仅 admin——创建用例走独立 admin 账号（与 leader 同公司）
const E2E_CREATOR = 'e2e-expert-creator';

async function loginAs(app: INestApplication, username: string, password: string, portal: string): Promise<string[]> {
  const res = await request(app.getHttpServer())
    .post('/api/auth/login')
    .set('X-Portal', portal)
    .send({ username, password });
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

describe('专家管理 ExpertAdmin (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookies: string[] = [];
  let adminId = '';
  let testExpertId = '';
  // leader/admin 测试账号共同的公司归属（beforeAll 解析；录入用例断言 companyId 口径用）
  let scopeCompanyId = '';
  let scopeCompanyName = '';
  const createdProjectIds: string[] = [];

  // 注意：supertest 需先 .get/.post/.patch 再 .set 头
  const authGet = (path: string) => request(app.getHttpServer()).get(path).set('Cookie', cookies).set('X-Portal', 'web');
  const authPost = (path: string) => request(app.getHttpServer()).post(path).set('Cookie', cookies).set('X-Portal', 'web');
  const authPatch = (path: string) => request(app.getHttpServer()).patch(path).set('Cookie', cookies).set('X-Portal', 'web');

  beforeAll(async () => {
    // override AI 抽取引擎：强制 explainSelection 返回 degraded，使抽取预览确定性地走规则降级路径
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ExpertExtractionAiService)
      .useValue({
        explainSelection: jest.fn().mockResolvedValue({ reasons: [], degraded: true, degradeReason: 'e2e 强制降级到规则引擎' }),
        generateNotification: jest.fn().mockResolvedValue(null),
        getMetrics: jest.fn().mockReturnValue({ llmCalls: 0, llmErrors: 0, fallbackCount: 0, lastLatencyMs: null, lastModel: null }),
        recordFallback: jest.fn(),
      })
      .compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);

    // 幂等清理上次 --forceExit 可能遗留的 e2e 账号（按外键顺序），避免撞 DUPLICATE_USERNAME
    await prisma.expertEvaluation.deleteMany({ where: { expertUser: { username: { in: [E2E_ADMIN, E2E_EXPERT, E2E_CREATOR] } } } });
    await prisma.expertProfile.deleteMany({ where: { user: { username: { in: [E2E_ADMIN, E2E_EXPERT, E2E_CREATOR] } } } });
    await prisma.user.deleteMany({ where: { username: { in: [E2E_ADMIN, E2E_EXPERT, E2E_CREATOR] } } });

    // 幂等清理他套件崩溃（--forceExit）遗留的悬空评审分配：project 已删的 BidExpert 会让
    // listExperts 的 project relation select 抛 Inconsistent query result → 全量回归 500
    const dangling = await prisma.bidExpert.findMany({ select: { id: true, projectId: true } });
    const liveProjectIds = new Set((await prisma.bidProject.findMany({ select: { id: true } })).map((p) => p.id));
    const danglingIds = dangling.filter((e) => !liveProjectIds.has(e.projectId)).map((e) => e.id);
    if (danglingIds.length > 0) {
      await prisma.bidExpert.deleteMany({ where: { id: { in: danglingIds } } });
    }

    // leader 角色管理账号（web 门户可登录）。
    // 公司隔离（2026-09-24）落地后必须带公司归属：无公司 = 空视野——列表恒空、
    // 单资源 assertInScope 403、抽取候选池 400 NO_ELIGIBLE_EXPERTS（CI 2026-09-30 全链复现）。
    // 动态取种子专家的公司（种子 187 名专家同属一家，稳定），库内无带公司专家时自建公司兜底。
    const expertCompany = await prisma.user.findFirst({
      where: { role: 'bid_expert', companyId: { not: null } },
      select: { companyId: true, company: true },
    });
    const leaderCompanyId =
      expertCompany?.companyId ??
      (await prisma.company.create({ data: { name: 'E2E测试公司' } })).id;
    const leaderCompanyName = expertCompany?.company ?? 'E2E测试公司';
    scopeCompanyId = leaderCompanyId;
    scopeCompanyName = leaderCompanyName;
    await prisma.user.upsert({
      where: { username_role: { username: E2E_ADMIN, role: 'leader' } },
      update: { isActive: true, passwordHash: hashSync('abc123', 10), companyId: leaderCompanyId, company: leaderCompanyName },
      create: { username: E2E_ADMIN, displayName: 'E2E专家管理员', passwordHash: hashSync('abc123', 10), role: 'leader', isActive: true, companyId: leaderCompanyId, company: leaderCompanyName },
    });
    // 录入专用 admin 账号（2026-10-15 收窄后 POST /expert-admin 仅 admin）：与 leader 同公司，
    // 操作人公司快照使新专家落入 leader 视野——leader 后续详情/评价用例不受收窄影响
    await prisma.user.upsert({
      where: { username_role: { username: E2E_CREATOR, role: 'admin' } },
      update: { isActive: true, passwordHash: hashSync('abc123', 10), companyId: leaderCompanyId, company: leaderCompanyName },
      create: { username: E2E_CREATOR, displayName: 'E2E专家录入员', passwordHash: hashSync('abc123', 10), role: 'admin', isActive: true, companyId: leaderCompanyId, company: leaderCompanyName },
    });
    cookies = await loginAs(app, E2E_ADMIN, 'abc123', 'web');
    const me = await authGet('/api/auth/me');
    adminId = me.body?.id ?? '';
  }, 30000);

  afterAll(async () => {
    if (testExpertId) {
      await prisma.expertEvaluation.deleteMany({ where: { expertUserId: testExpertId } });
      await prisma.bidExpert.deleteMany({ where: { userId: testExpertId } }); // 评价用例创建的评审分配
      await prisma.expertProfile.deleteMany({ where: { userId: testExpertId } });
    }
    await prisma.user.deleteMany({ where: { username: { in: [E2E_ADMIN, E2E_EXPERT, E2E_CREATOR] } } });
    for (const pid of createdProjectIds) {
      await prisma.bidProject.delete({ where: { id: pid } }).catch(() => {});
    }
    await app.close();
  }, 30000);

  it('登录成功并拿到 token_web cookie', () => {
    expect(cookies.length).toBeGreaterThan(0);
    expect(adminId).toBeTruthy();
  });

  it('GET /expert-admin 返回分页专家列表', async () => {
    const res = await authGet('/api/expert-admin');
    expect(res.status).toBe(200);
    // listExperts 分页返回 { total, page, pageSize, items }
    expect(typeof res.body.total).toBe('number');
    expect(res.body.page).toBe(1);
    expect(Array.isArray(res.body.items)).toBe(true);
  });

  it('GET /expert-admin/specialties 返回专业数组', async () => {
    const res = await authGet('/api/expert-admin/specialties');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  it('GET /expert-admin/statistics 返回态势统计', async () => {
    const res = await authGet('/api/expert-admin/statistics');
    expect(res.status).toBe(200);
    expect(typeof res.body.totalExperts).toBe('number');
  });

  it('GET /expert-admin/ranking 排名单调且 A 级数降序（错位/乱序回归）', async () => {
    const res = await authGet('/api/expert-admin/ranking?period=all');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    if (res.body.length > 0) {
      expect(res.body[0].rank).toBe(1);
      for (let i = 0; i < res.body.length; i++) {
        const row = res.body[i];
        expect(row.expertUserId).toBeTruthy();
        expect(Number.isFinite(row.aCount)).toBe(true);
        expect(Number.isFinite(row.evalCount)).toBe(true);
        expect(row.gradeCounts).toBeTruthy(); // 等级分布 {A,B,C,D,E}
        if (i > 0) {
          // 排序口径：加权得分降序（同分按评价次数降序），非 A 级数降序
          expect(row.weightedScore).toBeLessThanOrEqual(res.body[i - 1].weightedScore);
          expect(row.rank).toBeGreaterThanOrEqual(res.body[i - 1].rank); // 名次单调
        }
      }
    }
  });

  it('越权拦截：对非专家（leader 自身）停用应 404', async () => {
    // 请求本身须合法：2026-11-16 起理由必填，缺理由会先被参数校验以 400 挡下，到不了「非专家」这道闸
    const res = await authPatch(`/api/expert-admin/${adminId}/availability`).send({ available: false, reason: 'e2e 越权拦截探针（不应生效）' });
    expect(res.status).toBe(404);
    // 该闸的目的：防止经此接口停用任意非专家账户——目标账号必须原样可用
    const target = await prisma.user.findUnique({ where: { id: adminId }, select: { role: true, isActive: true } });
    expect(target?.role).not.toBe('bid_expert');
    expect(target?.isActive).toBe(true);
  });

  it('录入三字段（民族/学历/证书）应真实持久化并回读一致（静默丢弃回归）', async () => {
    // 录入收窄行为契约（2026-10-15 用户裁定）：leader POST /expert-admin → 403，零写入
    const forbidden = await authPost('/api/expert-admin').send({
      username: E2E_EXPERT, displayName: 'E2E测试专家', password: 'test@2026', specialty: '水利工程',
    });
    expect(forbidden.status).toBe(403);
    expect(await prisma.user.findFirst({ where: { username: E2E_EXPERT, role: 'bid_expert' } })).toBeNull();

    // admin 走创建（独立 admin 账号，与 leader 同公司）；顺带断言新口径：工作单位随所选公司落库
    const creatorCookies = await loginAs(app, E2E_CREATOR, 'abc123', 'web');
    const create = await request(app.getHttpServer())
      .post('/api/expert-admin')
      .set('Cookie', creatorCookies)
      .set('X-Portal', 'web')
      .send({
        username: E2E_EXPERT, displayName: 'E2E测试专家', password: 'test@2026',
        specialty: '水利工程', title: '高级工程师', companyId: scopeCompanyId,
        ethnicity: '汉族', education: '硕士', licenseNo: 'ZS-E2E-001',
        idNumber: '990000199001010011', // 必填（2026-12-08 审计第 4 处）；99 开头，省份码不存在
      });
    expect([200, 201]).toContain(create.status);
    // 新口径（2026-10-15 工作单位=公司选择器）：User 归属与 ExpertProfile.employer 同用所选公司
    expect(create.body?.companyId).toBe(scopeCompanyId);
    expect(create.body?.expertProfile?.employer).toBe(scopeCompanyName);
    testExpertId = create.body?.id ?? '';
    expect(testExpertId).toBeTruthy();
    expect(create.body?.expertProfile?.ethnicity).toBe('汉族');
    expect(create.body?.expertProfile?.education).toBe('硕士');
    // PII 出口默认掩码（等保+密评）；真实落库由下方 DB 直查验证
    expect(create.body?.expertProfile?.licenseNo).toBe(maskLicenseNo('ZS-E2E-001'));
    expect(create.body?.passwordHash).toBeUndefined();

    // 回读确认真实落库（返回值对 ≠ 落库对）
    const detail = await authGet(`/api/expert-admin/${testExpertId}`);
    expect(detail.status).toBe(200);
    expect(detail.body?.expertProfile?.ethnicity).toBe('汉族');
    expect(detail.body?.expertProfile?.education).toBe('硕士');
    expect(detail.body?.expertProfile?.licenseNo).toBe(maskLicenseNo('ZS-E2E-001'));
    expect(detail.body?.passwordHash).toBeUndefined();
    // 真实落库验证：DB 直查应为 sm1: 密文且可拆封回原文（与 API 同进程同密钥）
    const rawProfile = await prisma.expertProfile.findUnique({ where: { userId: testExpertId }, select: { licenseNo: true } });
    expect(isSealedFieldSm(rawProfile?.licenseNo)).toBe(true);
    expect(openPii(rawProfile?.licenseNo)).toBe('ZS-E2E-001');
  });

  it('履职评价：对录入的专家发起评价应成功并正确定级', async () => {
    if (!testExpertId) throw new Error('前置失败：测试专家未创建');
    // DTO 要求评价必须关联真实项目（projectId 必填），且该专家须在项目中任评审：
    // 自建最小项目并把测试专家分配为 BidExpert，再发起评价
    const project = await prisma.bidProject.create({
      data: {
        projectCode: `E2E-EVAL-${Date.now()}`,
        name: 'E2E评价测试项目',
        procurementMethod: '公开招标',
        openTime: new Date(Date.now() + 7 * 864e5),
        deadline: new Date(Date.now() + 14 * 864e5),
        scope: '水利枢纽施工',
      },
    });
    createdProjectIds.push(project.id);
    await prisma.bidExpert.create({
      data: { projectId: project.id, userId: testExpertId, expertName: 'E2E测试专家', major: '水利工程' },
    });
    const res = await authPost('/api/expert-admin/evaluations').send({
      expertUserId: testExpertId, projectId: project.id,
      attendanceGrade: 'A', qualityGrade: 'A', disciplineGrade: 'A', comment: 'e2e 评价',
    });
    expect([200, 201]).toContain(res.status);
    // 三维全 A → 综合等级 A（quality×0.5 + discipline×0.3 + attendance×0.2 = 5 → A）
    expect(res.body.overallGrade).toBe('A');
    expect(res.body.attendanceGrade).toBe('A');
    expect(res.body.qualityGrade).toBe('A');
    expect(res.body.disciplineGrade).toBe('A');
  });

  it('抽取预览：AI 不可用时确定性降级规则引擎（engine=rules，无 500 逃生门）', async () => {
    let projectId = '';
    const projects = await authGet('/api/bid/projects');
    if (projects.status === 200 && Array.isArray(projects.body) && projects.body.length > 0) {
      projectId = projects.body[0].id;
    } else {
      // 空库自建最小项目，保证抽取链路一定被执行（不再静默跳过）。
      // 公司隔离（2026-12-07）：抽取预览按项目归属公司校验经办人，自建项目必须落在登录领导的公司——
      // 不带公司（null）的项目对非 admin 一律 403 COMPANY_SCOPE_FORBIDDEN
      const created = await prisma.bidProject.create({
        data: {
          projectCode: `E2E-EXTRACT-${Date.now()}`,
          name: 'E2E抽取测试项目',
          procurementMethod: '公开招标',
          openTime: new Date(Date.now() + 7 * 864e5),
          deadline: new Date(Date.now() + 14 * 864e5),
          scope: '水利枢纽施工',
          companyId: scopeCompanyId,
          companyName: scopeCompanyName,
        },
      });
      projectId = created.id;
      createdProjectIds.push(created.id);
    }
    const res = await authPost('/api/expert-admin/extract').send({
      projectId, totalNeeded: 3, alternatives: 1, extractMode: 'specialty_match',
    });
    // 抽取预览必须成功（删除了"500 也算过"的逃生门）
    expect([200, 201]).toContain(res.status);
    expect(res.body.engine).toBe('rules'); // AI provider 已 override 强制 reject
    expect(Array.isArray(res.body.selected)).toBe(true);
    expect(res.body.model).toContain('Rules Engine');
  });
});
