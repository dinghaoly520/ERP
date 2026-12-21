import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { compareSync, hashSync } from 'bcryptjs';
import { PrismaClient } from '@prisma/client';
import type { SupplierStatus } from '@prisma/client';
import type Redis from 'ioredis';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { VerificationService } from '../src/verification/verification.service';
import { PasswordRequestsService } from '../src/auth/password-requests.service';
import { blindIndexPii, isSealedFieldSm, openPii, sealPii } from '../src/common/crypto/sm-field-crypto';
import { encryptPasswordVaultFor } from '../src/auth/password-vault.util';

// 口令副本的密钥：CI 的 env 不给这一项时副本功能是关着的（加密回 null），「查看存档密码」只拿得到空。
// 这里显式给一把，才能端到端钉住「供应商与内部账号拿得到明文、专家账号哪怕库里留着副本也 403」；必须在启动应用之前设
process.env.PASSWORD_VIEW_SECRET ??= 'e2e-dummy-password-view-secret-0123456789abcdef';

/**
 * 账号与密码审批（审计第 6 处，spec §3.6）端到端：真 AuthGuard + RolesGuard + ValidationPipe + Redis + Prisma。
 * 八段各对应一项：管理端九个端点只认 admin / 不许自审 / 供应商重置入口的公司校验与两个入口的对称 /
 * 忘记密码的身份证明 / 会话角色以库内为准 / 删账号 / 口令副本与资料密封 / 账号管理写动作留痕；
 * 末尾一段用真 Redis 钉住验证码在同刻并发下的三处口径、审批口同刻并发只有一个终态（评审修复），
 * 最后一段钉住预留手机查重的五个写入口（库里是普通索引，靠应用层查重）。
 *
 * 夹具自给自足，不依赖种子：公司、账号、供应商、项目都带 `e2e-a06-` 前缀，beforeAll 开头与 afterAll
 * 用同一个清理函数按前缀清。姓名、手机号（139000010xx）、邮箱都是编的；短信通道必须是 console——
 * 本用例真实走发码与核销，靠开发万能码 123456（先给账号发码才有在途验证码）。
 */

const PREFIX = 'e2e-a06-';
const PROJECT_PREFIX = 'E2E-A06-';
const COMPANY_A = 'E2E-A06-甲公司';
const COMPANY_B = 'E2E-A06-乙公司';
const OLD_PASSWORD = 'Old#a06Pass1';
const NEW_PASSWORD = 'New#a06Pass2';
/** 「库里没有副本的账号、管理员重置一次密码后可查」那条用的新密码 */
const RESET_PASSWORD = 'Reset#a06Pass1';
/** 开发万能码（SMS_DEBUG_BYPASS）；与 verification.service 的常量同值 */
const DEBUG_CODE = '123456';
/** 给夹具账号造的审计行带的标记：账号删掉后这一行无主留存，清理函数按它认领 */
const TRACE_MARK = `${PREFIX}audit-trace`;
const PHONE = {
  staffC: '13900001061',
  staffD: '13900001062',
  supplierA: '13900001063',
  adminSelf: '13900001065',
  expertArchive: '13900001066',
  managed: '13900001067',
  managedNext: '13900001068',
  /** 管理员丙的预留手机（本人撤回自己的忘记密码申请那条用） */
  adminSelfReset: '13900001075',
};

/**
 * 环境护栏，必须在启动 AppModule 之前判：应用一启动，定时任务等就已经对着 .env 指向的库跑起来了。
 * 本用例会建号、删号、改口令，只允许落在隔离 e2e 库上（CI 在一次性容器库上跑，库名与开发库同名，
 * 靠 CI 标记放行）；短信通道必须是 console——别的通道会往编出来的手机号上真发短信。
 */
async function assertIsolatedEnvironment(): Promise<void> {
  const provider = process.env.SMS_PROVIDER ?? '';
  if (provider && provider !== 'console') {
    throw new Error(`短信通道不是 console（${provider}）：本用例会真实发码，只允许在短信走控制台的隔离环境跑，已在启动应用之前中止`);
  }
  const probe = new PrismaClient();
  try {
    const rows = await probe.$queryRawUnsafe<{ db: string }[]>('SELECT current_database() AS db');
    const db = rows[0]?.db ?? '';
    const isolated = db === 'water_erp_e2e' || /^water_erp_e2e_[a-z0-9]+$/.test(db);
    if (process.env.CI !== 'true' && !isolated) {
      throw new Error(
        `本用例会建号、删号、改口令，只允许在隔离 e2e 库上跑；当前进程会连到「${db || '无法确定'}」，已在启动应用之前中止`,
      );
    }
  } finally {
    await probe.$disconnect();
  }
}

async function loginAs(app: INestApplication, username: string, password: string, portal: string): Promise<request.Response> {
  return request(app.getHttpServer()).post('/api/auth/login').set('X-Portal', portal).send({ username, password });
}

function cookiesOf(res: request.Response): string[] {
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

/** 轮询等到条件成立——审计留痕多数是「写失败不阻断」的尽力写入，响应回来时可能还没落库 */
async function eventually<T>(probe: () => Promise<T>, ok: (value: T) => boolean, what: string, tries = 30): Promise<T> {
  let last: T | undefined;
  for (let i = 0; i < tries; i += 1) {
    last = await probe();
    if (ok(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等不到：${what}（最后一次取到 ${JSON.stringify(last)}）`);
}

/** 等过下一个整秒：旧令牌的签发时间（整秒）早于改密时间，AuthGuard 才按「密码已变更」拒 */
async function crossSecondBoundary(): Promise<void> {
  const msIntoSecond = Date.now() % 1000;
  await new Promise((resolve) => setTimeout(resolve, 1000 - msIntoSecond + 60));
}

describe('账号与密码审批（审计第 6 处）(e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let adminId: string;
  let admin2Id: string;
  let staffAId: string;
  let staffCId: string;
  let staffDId: string;
  let noPhoneId: string;
  let expertId: string;
  let supplierAId: string;
  let demotedId: string;
  let adminSelfId: string;
  let companyAId: string;
  let companyBId: string;
  let adminCookie: string[] = [];
  let admin2Cookie: string[] = [];
  /** 管理员丙（带预留手机）的会话——本人撤回自己的忘记密码申请那条用 */
  let adminSelfCookie: string[] = [];
  let leaderCookie: string[] = [];
  let staffACookie: string[] = [];
  let staffBCookie: string[] = [];
  /** 供应商甲（甲公司）的待审重置申请——审批通过前几条用例共用 */
  let supplierRequestId = '';
  /** 内部账号丙的重置申请 */
  let internalRequestId = '';

  /** 匿名写接口：每次换一个来源 IP——发码与提交两个口各限 5 次/分/IP，用例要连着打十来次 */
  let ipSeq = 0;
  const publicPost = (path: string, body: object) =>
    request(app.getHttpServer())
      .post(path)
      .set('X-Portal', 'web')
      .set('X-Forwarded-For', `10.6.${Math.floor(ipSeq / 250) + 1}.${(ipSeq += 1) % 250 + 1}`)
      .send(body);

  const requestResetCode = async (username: string) => {
    const res = await publicPost('/api/auth/password-reset-code', { username });
    if (res.status !== 200) throw new Error(`给「${username}」发码失败：${res.status} ${JSON.stringify(res.body)}`);
    return res.body as { ok: boolean; message: string };
  };
  const submitReset = (username: string, newPassword = NEW_PASSWORD) =>
    publicPost('/api/auth/password-reset-requests', { username, verificationCode: DEBUG_CODE, newPassword });

  /** 发码走的那个服务实例——就取审批服务手里那一个（按类型从应用里取未必是同一个实例） */
  const sendSpy = () =>
    jest.spyOn(
      (app.get(PasswordRequestsService) as unknown as { verificationService: VerificationService }).verificationService,
      'sendPasswordResetCode',
    );

  async function mkUser(
    username: string,
    role: string,
    extra: { companyId?: string; company?: string; phone?: string } = {},
  ): Promise<string> {
    return (
      await prisma.user.create({
        data: {
          username,
          displayName: username,
          passwordHash: hashSync(OLD_PASSWORD, 10),
          role,
          isActive: true,
          companyId: extra.companyId ?? null,
          company: extra.company ?? null,
          ...(extra.phone ? { phone: sealPii(extra.phone) ?? extra.phone, phoneIdx: blindIndexPii(extra.phone) } : {}),
        },
        select: { id: true },
      })
    ).id;
  }

  /** 已入库供应商：主归属公司、APPROVED、主联系人手机走真实的密封链路；另有一条已通过的公司关联（零归属登录闸看它） */
  async function mkSupplier(username: string, userId: string, seq: number, name: string, companyId: string): Promise<void> {
    await prisma.supplier.create({
      data: {
        userId,
        supplierNo: `SUP-E2EA06-${seq}`,
        name,
        normalizedName: name,
        enterpriseType: '有限责任公司',
        legalPerson: '张三',
        registeredAddress: '测试地址',
        businessScope: '测试经营范围',
        companyId,
        companyName: companyId === companyAId ? COMPANY_A : COMPANY_B,
        status: 'APPROVED',
        contacts: {
          create: { name: '主联系人', phone: sealPii(PHONE.supplierA) ?? PHONE.supplierA, phoneIdx: blindIndexPii(PHONE.supplierA), isPrimary: true },
        },
        companyLinks: { create: { companyId, status: 'APPROVED' } },
      },
      select: { id: true },
    });
  }

  /** 按前缀清夹具。顺序：夹具账号经手的申请（外键拦删账号）→ 通知 → 审计 → 工作位 → 账号（档案、供应商随之级联）→ 项目 → 公司 */
  async function purgeFixtures(db: PrismaService): Promise<void> {
    const userIds = (await db.user.findMany({ where: { username: { startsWith: PREFIX } }, select: { id: true } })).map((u) => u.id);
    const projectIds = (await db.bidProject.findMany({ where: { projectCode: { startsWith: PROJECT_PREFIX } }, select: { id: true } })).map((p) => p.id);
    const actor = { in: userIds };
    await db.passwordResetRequest.deleteMany({ where: { OR: [{ reviewedById: actor }, { requestedUsername: { startsWith: PREFIX } }, { matchedUserId: actor }] } });
    await db.passwordChangeRequest.deleteMany({ where: { OR: [{ approvedById: actor }, { userId: actor }] } });
    await db.profileChangeRequest.deleteMany({ where: { OR: [{ reviewedById: actor }, { userId: actor }] } });
    await db.notification.deleteMany({ where: { userId: actor } });
    await db.auditLog.deleteMany({ where: { OR: [{ userId: actor }, { resourceId: { in: userIds } }, { userAgent: TRACE_MARK }] } });
    await db.bidExpert.deleteMany({ where: { OR: [{ userId: actor }, { projectId: { in: projectIds } }] } });
    await db.user.deleteMany({ where: { id: actor } });
    await db.bidProject.deleteMany({ where: { id: { in: projectIds } } });
    await db.company.deleteMany({ where: { name: { in: [COMPANY_A, COMPANY_B] } } });
    const left = await db.user.count({ where: { username: { startsWith: PREFIX } } });
    if (left > 0) throw new Error(`夹具账号没清干净：还有 ${left} 个`);
  }

  beforeAll(async () => {
    await assertIsolatedEnvironment();
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    // 限流按来源 IP 计数：认 X-Forwarded-For，匿名写接口才能每次换一个 IP（上面 publicPost）
    (app.getHttpAdapter().getInstance() as unknown as { set: (key: string, value: unknown) => void }).set('trust proxy', true);
    prisma = app.get(PrismaService);

    await purgeFixtures(prisma);

    companyAId = (await prisma.company.create({ data: { name: COMPANY_A } })).id;
    companyBId = (await prisma.company.create({ data: { name: COMPANY_B } })).id;
    const inA = { companyId: companyAId, company: COMPANY_A };
    const inB = { companyId: companyBId, company: COMPANY_B };
    adminId = await mkUser(`${PREFIX}admin`, 'admin');
    admin2Id = await mkUser(`${PREFIX}admin2`, 'admin');
    await mkUser(`${PREFIX}leader`, 'leader', inA);
    staffAId = await mkUser(`${PREFIX}staff-a`, 'staff', inA);
    await mkUser(`${PREFIX}staff-b`, 'staff', inB);
    staffCId = await mkUser(`${PREFIX}staff-c`, 'staff', { ...inA, phone: PHONE.staffC });
    staffDId = await mkUser(`${PREFIX}staff-d`, 'staff', { ...inA, phone: PHONE.staffD });
    noPhoneId = await mkUser(`${PREFIX}nophone`, 'staff', inB);
    // 专家：账号自己没有手机，码发到专家档案的手机
    expertId = await mkUser(`${PREFIX}expert`, 'bid_expert');
    await prisma.expertProfile.create({ data: { userId: expertId, specialty: '水利工程', phone: sealPii(PHONE.expertArchive) ?? PHONE.expertArchive } });
    supplierAId = await mkUser(`${PREFIX}supplier-a`, 'supplier');
    await mkSupplier(`${PREFIX}supplier-a`, supplierAId, 1, 'E2E-A06供应商甲有限公司', companyAId);
    demotedId = await mkUser(`${PREFIX}demoted`, 'admin');
    adminSelfId = await mkUser(`${PREFIX}admin-self`, 'admin', { phone: PHONE.adminSelfReset });

    const sessions = [
      [`${PREFIX}admin`, 'adminCookie'],
      [`${PREFIX}admin2`, 'admin2Cookie'],
      [`${PREFIX}admin-self`, 'adminSelfCookie'],
      [`${PREFIX}leader`, 'leaderCookie'],
      [`${PREFIX}staff-a`, 'staffACookie'],
      [`${PREFIX}staff-b`, 'staffBCookie'],
    ] as const;
    const landed: Record<string, string[]> = {};
    for (const [username, slot] of sessions) {
      const res = await loginAs(app, username, OLD_PASSWORD, 'web');
      if (res.status !== 200) throw new Error(`夹具账号「${username}」登录失败：${res.status} ${JSON.stringify(res.body)}`);
      landed[slot] = cookiesOf(res);
    }
    adminCookie = landed.adminCookie;
    admin2Cookie = landed.admin2Cookie;
    adminSelfCookie = landed.adminSelfCookie;
    leaderCookie = landed.leaderCookie;
    staffACookie = landed.staffACookie;
    staffBCookie = landed.staffBCookie;
  }, 120000);

  afterAll(async () => {
    try {
      await purgeFixtures(prisma);
    } finally {
      await app.close();
      // PrismaService 的销毁钩子随 app.close() 断开应用自己的连接池；这里再断一次不碍事——
      // 同一个 jest 进程里后面的套件还要连库，CI 的数据库只有 100 个连接
      await prisma.$disconnect();
    }
  }, 60000);

  describe('管理端九个审批端点只认 admin', () => {
    const anyId = 'does-not-matter';
    const endpoints: Array<[method: 'get' | 'post', path: string, body?: object]> = [
      ['get', '/api/auth/admin/password-change-requests'],
      ['post', `/api/auth/admin/password-change-requests/${anyId}/approve`, {}],
      ['post', `/api/auth/admin/password-change-requests/${anyId}/reject`, { decisionNote: 'e2e' }],
      ['get', '/api/auth/admin/password-reset-requests'],
      ['post', `/api/auth/admin/password-reset-requests/${anyId}/approve`, {}],
      ['post', `/api/auth/admin/password-reset-requests/${anyId}/reject`, { decisionNote: 'e2e' }],
      ['get', '/api/auth/admin/profile-change-requests'],
      ['post', `/api/auth/admin/profile-change-requests/${anyId}/approve`, {}],
      ['post', `/api/auth/admin/profile-change-requests/${anyId}/reject`, { note: 'e2e' }],
    ];

    for (const [role, cookie] of [['leader', 'leaderCookie'], ['staff', 'staffACookie']] as const) {
      it(`${role} 访问列表、批准、拒绝一律 403`, async () => {
        const jar = { leaderCookie, staffACookie }[cookie];
        for (const [method, path, body] of endpoints) {
          const req = request(app.getHttpServer())[method](path).set('Cookie', jar).set('X-Portal', 'web');
          const res = body ? await req.send(body) : await req;
          expect({ path, status: res.status }).toEqual({ path, status: 403 });
        }
      });
    }

    it('对照组：admin 能打开三个列表', async () => {
      for (const path of [
        '/api/auth/admin/password-change-requests',
        '/api/auth/admin/password-reset-requests',
        '/api/auth/admin/profile-change-requests',
      ]) {
        const res = await request(app.getHttpServer()).get(path).set('Cookie', admin2Cookie).set('X-Portal', 'web');
        expect({ path, status: res.status, isArray: Array.isArray(res.body) }).toEqual({ path, status: 200, isArray: true });
      }
    });
  });

  // 规范 §3.6 的口径是「不能批准自己账号的申请」——撤回不是审批：管理员自己提的申请自己能撤回
  // （评审修复，2026-12-15：此前自己拒也是 403，只能等别的管理员来拒）
  describe('不能批准自己账号的申请，但可以撤回', () => {
    /** 管理员在自己的会话里对一个申请端点发 POST；body 给 {} 就是不带理由 */
    const selfDecide = (path: string, cookie: string[]) =>
      request(app.getHttpServer()).post(path).set('Cookie', cookie).set('X-Portal', 'web').send({});

    it('改密申请：自己批 403、口令不变；自己撤回成功——申请关闭、没有给自己发通知、有一条留痕', async () => {
      const submitted = await request(app.getHttpServer())
        .post('/api/auth/password-change-requests')
        .set('Cookie', adminCookie).set('X-Portal', 'web')
        .send({ currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD });
      expect(submitted.status).toBe(201);
      const id: string = submitted.body.id;

      const approved = await selfDecide(`/api/auth/admin/password-change-requests/${id}/approve`, adminCookie);
      expect({ status: approved.status, code: approved.body.code }).toEqual({ status: 403, code: 'SELF_APPROVAL_FORBIDDEN' });
      expect((await prisma.passwordChangeRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');

      const withdrawn = await selfDecide(`/api/auth/admin/password-change-requests/${id}/reject`, adminCookie);
      expect(withdrawn.status).toBe(201);
      expect(withdrawn.body).toMatchObject({ id, status: 'REJECTED', decisionNote: '本人撤回' });
      const admin = await prisma.user.findUniqueOrThrow({ where: { id: adminId } });
      expect(compareSync(OLD_PASSWORD, admin.passwordHash ?? '')).toBe(true);

      const where = { userId: adminId, action: 'PASSWORD_CHANGE_REJECTED', resourceId: `${PREFIX}admin` };
      await eventually(() => prisma.auditLog.count({ where }), (n) => n >= 1, '撤回留痕');
      const [audit] = await prisma.auditLog.findMany({ where });
      expect(audit?.details).toMatchObject({ requestId: id, selfWithdrawn: true });
      // 撤回不是审批：不给自己发「未通过」
      expect(await prisma.notification.count({ where: { userId: adminId, type: 'PASSWORD_CHANGE_REVIEWED' } })).toBe(0);
    });

    it('资料变更申请：自己批 403、资料不变；自己撤回成功——申请关闭、没有给自己发通知、有一条留痕', async () => {
      const submitted = await request(app.getHttpServer())
        .post('/api/auth/profile-change-requests')
        .set('Cookie', adminCookie).set('X-Portal', 'web')
        .send({ displayName: `${PREFIX}管理员-申请改名` });
      expect(submitted.status).toBe(201);
      const id: string = submitted.body.id;

      const approved = await selfDecide(`/api/auth/admin/profile-change-requests/${id}/approve`, adminCookie);
      expect({ status: approved.status, code: approved.body.code }).toEqual({ status: 403, code: 'SELF_APPROVAL_FORBIDDEN' });
      expect((await prisma.profileChangeRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');

      const withdrawn = await selfDecide(`/api/auth/admin/profile-change-requests/${id}/reject`, adminCookie);
      expect(withdrawn.status).toBe(201);
      expect(withdrawn.body).toMatchObject({ id, status: 'REJECTED', decisionNote: '本人撤回' });
      expect((await prisma.user.findUniqueOrThrow({ where: { id: adminId } }))?.displayName).toBe(`${PREFIX}admin`);

      const where = { userId: adminId, action: 'PROFILE_CHANGE_REJECTED', resourceId: `${PREFIX}admin` };
      await eventually(() => prisma.auditLog.count({ where }), (n) => n >= 1, '撤回留痕');
      const [audit] = await prisma.auditLog.findMany({ where });
      expect(audit?.details).toMatchObject({ requestId: id, selfWithdrawn: true });
      expect(await prisma.notification.count({ where: { userId: adminId, type: 'PROFILE_CHANGE_REVIEWED' } })).toBe(0);
    });

    it('自己账号的忘记密码申请：自己批 403、口令不变；自己撤回成功', async () => {
      await requestResetCode(`${PREFIX}admin-self`);
      const submitted = await submitReset(`${PREFIX}admin-self`);
      expect(submitted.status).toBe(200);
      const id: string = submitted.body.id;

      const approved = await selfDecide(`/api/auth/admin/password-reset-requests/${id}/approve`, adminSelfCookie);
      expect({ status: approved.status, code: approved.body.code }).toEqual({ status: 403, code: 'SELF_APPROVAL_FORBIDDEN' });
      expect((await prisma.passwordResetRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');

      const withdrawn = await selfDecide(`/api/auth/admin/password-reset-requests/${id}/reject`, adminSelfCookie);
      expect(withdrawn.status).toBe(201);
      expect(withdrawn.body).toMatchObject({ id, status: 'REJECTED', decisionNote: '本人撤回' });
      const admin = await prisma.user.findUniqueOrThrow({ where: { id: adminSelfId } });
      expect(compareSync(OLD_PASSWORD, admin.passwordHash ?? '')).toBe(true);

      const where = { userId: adminSelfId, action: 'PASSWORD_RESET_REJECTED', resourceId: `${PREFIX}admin-self` };
      await eventually(() => prisma.auditLog.count({ where }), (n) => n >= 1, '撤回留痕');
      const [audit] = await prisma.auditLog.findMany({ where });
      expect(audit?.details).toMatchObject({ requestId: id, selfWithdrawn: true });
      expect(await prisma.notification.count({ where: { userId: adminSelfId, type: 'PASSWORD_RESET_APPROVED' } })).toBe(0);
    });

    it('自批被拒后没有留下审批留痕', async () => {
      const audits = await prisma.auditLog.findMany({
        where: {
          userId: { in: [adminId, adminSelfId] },
          action: { in: ['PASSWORD_CHANGE_APPROVED', 'PASSWORD_RESET_APPROVED', 'PROFILE_CHANGE_APPROVED'] },
        },
      });
      expect(audits).toHaveLength(0);
    });
  });

  describe('供应商重置入口：公司校验，与内部入口对称', () => {
    it('他司供应商的重置申请：员工批 → 403 COMPANY_SCOPE_FORBIDDEN，申请仍是待审', async () => {
      await requestResetCode(`${PREFIX}supplier-a`);
      const submitted = await submitReset(`${PREFIX}supplier-a`);
      expect(submitted.status).toBe(200);
      supplierRequestId = submitted.body.id;

      const denied = await request(app.getHttpServer())
        .post(`/api/supplier/password-reset-requests/${supplierRequestId}/approve`)
        .set('Cookie', staffBCookie).set('X-Portal', 'web').send({});
      expect({ status: denied.status, code: denied.body.code }).toEqual({ status: 403, code: 'COMPANY_SCOPE_FORBIDDEN' });
      expect((await prisma.passwordResetRequest.findUnique({ where: { id: supplierRequestId } }))?.status).toBe('PENDING');
    });

    it('管理端入口批供应商账号的申请 → 403 NOT_INTERNAL_REQUEST', async () => {
      const res = await request(app.getHttpServer())
        .post(`/api/auth/admin/password-reset-requests/${supplierRequestId}/approve`)
        .set('Cookie', adminCookie).set('X-Portal', 'web').send({});
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 403, code: 'NOT_INTERNAL_REQUEST' });
      expect((await prisma.passwordResetRequest.findUnique({ where: { id: supplierRequestId } }))?.status).toBe('PENDING');
    });

    it('供应商入口批内部账号的申请 → 403 NOT_SUPPLIER_REQUEST', async () => {
      await requestResetCode(`${PREFIX}staff-c`);
      const submitted = await submitReset(`${PREFIX}staff-c`);
      expect(submitted.status).toBe(200);
      internalRequestId = submitted.body.id;

      // 员工甲与账号丙同属甲公司——公司对得上也不行，口径不符
      const denied = await request(app.getHttpServer())
        .post(`/api/supplier/password-reset-requests/${internalRequestId}/approve`)
        .set('Cookie', staffACookie).set('X-Portal', 'web').send({});
      expect({ status: denied.status, code: denied.body.code }).toEqual({ status: 403, code: 'NOT_SUPPLIER_REQUEST' });
      expect((await prisma.passwordResetRequest.findUnique({ where: { id: internalRequestId } }))?.status).toBe('PENDING');
    });

    it('本公司员工批本司供应商的申请 → 通过：新密码可登录，旧口令与旧令牌立即失效', async () => {
      const oldSession = await loginAs(app, `${PREFIX}supplier-a`, OLD_PASSWORD, 'supplier');
      expect(oldSession.status).toBe(200);
      const oldCookie = cookiesOf(oldSession);
      await crossSecondBoundary();

      const approved = await request(app.getHttpServer())
        .post(`/api/supplier/password-reset-requests/${supplierRequestId}/approve`)
        .set('Cookie', staffACookie).set('X-Portal', 'web').send({});
      expect(approved.status).toBe(201);

      const stale = await request(app.getHttpServer()).get('/api/auth/me').set('Cookie', oldCookie).set('X-Portal', 'supplier');
      expect({ status: stale.status, code: stale.body.code }).toEqual({ status: 401, code: 'PASSWORD_CHANGED' });
      expect((await loginAs(app, `${PREFIX}supplier-a`, OLD_PASSWORD, 'supplier')).status).toBe(401);
      const fresh = await loginAs(app, `${PREFIX}supplier-a`, NEW_PASSWORD, 'supplier');
      expect(fresh.status).toBe(200);

      await eventually(
        () => prisma.auditLog.count({ where: { userId: staffAId, action: 'PASSWORD_RESET_APPROVED', resourceId: `${PREFIX}supplier-a` } }),
        (n) => n >= 1,
        '供应商重置审批留痕',
      );
    });
  });

  describe('忘记密码的身份证明', () => {
    it('发码口：存在、不存在、没有预留手机的账号响应完全相同，后两种不发短信', async () => {
      const send = sendSpy();
      try {
        const existing = await publicPost('/api/auth/password-reset-code', { username: `${PREFIX}staff-d` });
        const missing = await publicPost('/api/auth/password-reset-code', { username: `${PREFIX}no-such-user` });
        const phoneless = await publicPost('/api/auth/password-reset-code', { username: `${PREFIX}nophone` });
        expect([existing.status, missing.status, phoneless.status]).toEqual([200, 200, 200]);
        expect(missing.body).toEqual(existing.body);
        expect(phoneless.body).toEqual(existing.body);

        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]).toEqual([staffDId, PHONE.staffD]);
      } finally {
        send.mockRestore();
      }
    });

    it('专家账号：码发到专家档案的手机', async () => {
      const send = sendSpy();
      try {
        await requestResetCode(`${PREFIX}expert`);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(send.mock.calls).toEqual([[expertId, PHONE.expertArchive]]);
      } finally {
        send.mockRestore();
      }
    });

    it('拿别的账号收到的码去重置管理员 → 400，管理员口令不变', async () => {
      // 账号丁刚发过码（万能码在途）；管理员自己没有在途验证码
      const mine = { requestedUsername: { startsWith: PREFIX } };
      const before = await prisma.passwordResetRequest.count({ where: mine });
      const res = await submitReset(`${PREFIX}admin2`);
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 400, code: 'CODE_INVALID_OR_EXPIRED' });
      const admin2 = await prisma.user.findUnique({ where: { id: admin2Id } });
      expect(compareSync(OLD_PASSWORD, admin2?.passwordHash ?? '')).toBe(true);
      expect(await prisma.passwordResetRequest.count({ where: mine })).toBe(before);
    });

    it('没有预留手机的账号：发码与提交都是同一句，查无账号与验证码不对分不出来', async () => {
      await requestResetCode(`${PREFIX}nophone`);
      const res = await submitReset(`${PREFIX}nophone`);
      const missing = await submitReset(`${PREFIX}no-such-user`);
      expect(res.status).toBe(400);
      // 只比状态码、业务码与那句说明——响应里的时间戳各不相同
      expect(res.body).toMatchObject({ statusCode: missing.body.statusCode, code: missing.body.code, error: missing.body.error });
      expect(res.body.code).toBe('CODE_INVALID_OR_EXPIRED');
      const row = await prisma.user.findUnique({ where: { id: noPhoneId } });
      expect(compareSync(OLD_PASSWORD, row?.passwordHash ?? '')).toBe(true);
    });

    it('内部账号：发码 → 提交 → 管理员审批 → 新密码可登录，旧口令与旧令牌立即失效', async () => {
      const oldSession = await loginAs(app, `${PREFIX}staff-c`, OLD_PASSWORD, 'web');
      expect(oldSession.status).toBe(200);
      // 申请在「供应商入口批内部账号」那条里已提交
      await crossSecondBoundary();

      const approved = await request(app.getHttpServer())
        .post(`/api/auth/admin/password-reset-requests/${internalRequestId}/approve`)
        .set('Cookie', admin2Cookie).set('X-Portal', 'web').send({});
      expect(approved.status).toBe(201);

      const stale = await request(app.getHttpServer()).get('/api/auth/me').set('Cookie', cookiesOf(oldSession)).set('X-Portal', 'web');
      expect({ status: stale.status, code: stale.body.code }).toEqual({ status: 401, code: 'PASSWORD_CHANGED' });
      expect((await loginAs(app, `${PREFIX}staff-c`, OLD_PASSWORD, 'web')).status).toBe(401);
      const fresh = await loginAs(app, `${PREFIX}staff-c`, NEW_PASSWORD, 'web');
      expect(fresh.status).toBe(200);

      // 内部账号也存口令副本（2026-12-21 用户裁定恢复）：申请提交时按账号角色存了新密码的副本，批准后存档密码跟着换——
      // 管理员查到的是新密码，不是旧密码
      const revealed = await request(app.getHttpServer())
        .get(`/api/auth/admin/accounts/${staffCId}/password`)
        .set('Cookie', adminCookie).set('X-Portal', 'web');
      expect({ status: revealed.status, password: revealed.body.password, hasVault: revealed.body.hasVault })
        .toEqual({ status: 200, password: NEW_PASSWORD, hasVault: true });
    });
  });

  describe('会话角色以库内为准', () => {
    it('签发时是 admin、库里改成 staff：同一个令牌下一请求即 403', async () => {
      const session = await loginAs(app, `${PREFIX}demoted`, OLD_PASSWORD, 'web');
      expect(session.status).toBe(200);
      const cookie = cookiesOf(session);
      const path = '/api/auth/admin/password-change-requests';
      const before = await request(app.getHttpServer()).get(path).set('Cookie', cookie).set('X-Portal', 'web');
      expect(before.status).toBe(200);

      await prisma.user.update({ where: { id: demotedId }, data: { role: 'staff' } });

      const after = await request(app.getHttpServer()).get(path).set('Cookie', cookie).set('X-Portal', 'web');
      expect(after.status).toBe(403);
    });
  });

  describe('删账号', () => {
    const managed = `${PREFIX}deletable`;

    it('只有审计记录、没有业务数据的账号：删得掉，审计行留存（账号置空）', async () => {
      const created = await request(app.getHttpServer())
        .post('/api/auth/admin/accounts')
        .set('Cookie', adminCookie).set('X-Portal', 'web')
        .send({ username: managed, displayName: 'e2e-a06-可删账号', password: NEW_PASSWORD, role: 'staff' });
      expect(created.status).toBe(201);
      // 删号后这一行要留着（账号置空）；带上标记，清理函数才认得出这条无主留痕是本用例留的
      const trace = await prisma.auditLog.create({
        data: { userId: created.body.id, action: 'LOGIN', resourceType: 'user', ipAddress: '127.0.0.1', userAgent: TRACE_MARK },
      });

      const removed = await request(app.getHttpServer()).delete(`/api/auth/admin/accounts/${created.body.id}`).set('Cookie', adminCookie).set('X-Portal', 'web');
      expect(removed.status).toBe(200);

      expect(await prisma.user.findUnique({ where: { id: created.body.id } })).toBeNull();
      const kept = await prisma.auditLog.findUnique({ where: { id: trace.id } });
      expect({ id: kept?.id, userId: kept?.userId, action: kept?.action }).toEqual({ id: trace.id, userId: null, action: 'LOGIN' });
      await eventually(
        () => prisma.auditLog.count({ where: { userId: adminId, action: '删除账号', resourceId: created.body.id } }),
        (n) => n >= 1,
        '删号审计',
      );
    });

    it('有业务数据（评标工作位）的账号 → 409 ACCOUNT_HAS_DATA，账号还在', async () => {
      const created = await request(app.getHttpServer())
        .post('/api/auth/admin/accounts')
        .set('Cookie', adminCookie).set('X-Portal', 'web')
        .send({ username: `${PREFIX}busy`, displayName: 'e2e-a06-有业务数据', password: NEW_PASSWORD, role: 'staff' });
      expect(created.status).toBe(201);
      const future = (days: number) => new Date(Date.now() + days * 864e5);
      const project = await prisma.bidProject.create({
        data: {
          projectCode: `${PROJECT_PREFIX}BUSY-${Date.now()}`, name: 'E2E-A06删账号挡闸项目', procurementMethod: '公开招标',
          openTime: future(7), deadline: future(14), companyId: companyAId, companyName: COMPANY_A,
        },
        select: { id: true },
      });
      await prisma.bidExpert.create({ data: { projectId: project.id, userId: created.body.id, expertName: 'e2e-a06-有业务数据', major: '水利工程' } });

      const removed = await request(app.getHttpServer()).delete(`/api/auth/admin/accounts/${created.body.id}`).set('Cookie', adminCookie).set('X-Portal', 'web');
      expect({ status: removed.status, code: removed.body.code }).toEqual({ status: 409, code: 'ACCOUNT_HAS_DATA' });
      expect(removed.body.error).toContain('评标工作位');
      expect(await prisma.user.findUnique({ where: { id: created.body.id }, select: { id: true } })).toEqual({ id: created.body.id });
    });

    /**
     * 批准改密、批准资料变更都是「先占申请行、再改账号」的事务；删号事务原先先锁账号行、再级联到申请行——
     * 两边各持一半互相等死（数据库判成死锁、回滚一边，用户看到 500）。现在删号先删本人提的这两类申请行。
     */
    const LOCK_ORDER = [
      {
        kind: '改密',
        tag: 'change',
        table: 'PasswordChangeRequest',
        approvePath: (id: string) => `/api/auth/admin/password-change-requests/${id}/approve`,
        mkRequest: (userId: string) =>
          prisma.passwordChangeRequest.create({ data: { userId, requestedPasswordHash: hashSync(NEW_PASSWORD, 10) }, select: { id: true } }),
        row: (id: string) => prisma.passwordChangeRequest.findUnique({ where: { id } }),
      },
      {
        kind: '资料变更',
        tag: 'profile',
        table: 'ProfileChangeRequest',
        approvePath: (id: string) => `/api/auth/admin/profile-change-requests/${id}/approve`,
        mkRequest: (userId: string) =>
          prisma.profileChangeRequest.create({ data: { userId, payload: { displayName: 'e2e-a06-加锁顺序' } }, select: { id: true } }),
        row: (id: string) => prisma.profileChangeRequest.findUnique({ where: { id } }),
      },
    ];

    it.each(LOCK_ORDER)('批准$kind停在「占了申请行、还没改账号」时删这个账号：不互相等死，删号照常成功', async (r) => {
      const userId = await mkUser(`${PREFIX}lock-order-${r.tag}`, 'staff');
      const req = await r.mkRequest(userId);
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let locked = () => {};
      const lockedP = new Promise<void>((resolve) => { locked = resolve; });
      // 模拟一个停在两步之间的批准事务（与两个批准事务同一个加锁顺序：先占申请行，再改账号）
      const approving = prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "${r.table}" SET "status" = 'APPROVED' WHERE "id" = $1`, req.id);
        locked(); // 申请行占住了，告诉外面可以发删号
        await gate; // 等外面发话，再走第二步
        await tx.user.update({ where: { id: userId }, data: { displayName: 'e2e-a06-批准中' } });
      }, { timeout: 15000 });
      approving.catch(() => undefined); // 后面等不到锁而抛错时，别让它成了没人接的拒绝
      await lockedP;

      const deleting = request(app.getHttpServer()).delete(`/api/auth/admin/accounts/${userId}`)
        .set('Cookie', adminCookie).set('X-Portal', 'web').then((res) => res); // 接上 then 请求才发得出去
      try {
        // 等删号真的在等锁（批准事务还占着申请行）。探针交回数字——eventually 等不到时要把最后取到的值拼进报错，
        // 交回带 bigint 的行会让那句报错自己先抛「Do not know how to serialize a BigInt」
        const waitingOnLock = () =>
          prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
            .then((rows) => Number(rows[0]?.n ?? 0));
        await eventually(waitingOnLock, (n) => n >= 1, '删号在等锁');
      } finally {
        release();
      }
      // 批准事务的第二步（改账号）不该被删号挡住；它提交之后，删号接着做完
      await approving;
      const res = await deleting;
      expect([res.status, res.body]).toEqual([200, { ok: true }]);
      expect(await prisma.user.findUnique({ where: { id: userId } })).toBeNull();
      expect(await r.row(req.id)).toBeNull();
    }, 20000);

    it.each(LOCK_ORDER)('护栏：同一账号「批准$kind」与「删号」同刻到达，连来 5 轮——两边都不回 500，终态自洽', async (r) => {
      for (let round = 0; round < 5; round += 1) {
        const userId = await mkUser(`${PREFIX}lock-race-${r.tag}-${round}`, 'staff');
        const req = await r.mkRequest(userId);
        const [approved, removed] = await Promise.all([
          request(app.getHttpServer()).post(r.approvePath(req.id)).set('Cookie', adminCookie).set('X-Portal', 'web').send({}),
          request(app.getHttpServer()).delete(`/api/auth/admin/accounts/${userId}`).set('Cookie', adminCookie).set('X-Portal', 'web'),
        ]);
        // 谁先谁后都行：批准可能是 201（先到）、400 已处理或 404（申请随账号没了）；删号最后总是成功——这个账号没有业务数据
        expect([201, 400, 404]).toContain(approved.status);
        expect(removed.status).toBe(200);
        expect(await prisma.user.findUnique({ where: { id: userId } })).toBeNull();
        expect(await r.row(req.id)).toBeNull();
      }
    }, 30000);
  });

  describe('口令副本：供应商与内部账号存、专家不存；个人资料密封', () => {
    const revealPassword = (id: string) =>
      request(app.getHttpServer()).get(`/api/auth/admin/accounts/${id}/password`).set('Cookie', adminCookie).set('X-Portal', 'web');

    /** 给夹具账号写上存档密码再做事，用完清掉——夹具账号默认不带副本，别的用例别受影响 */
    async function withStoredPassword(ids: string[], run: () => Promise<void>): Promise<void> {
      const vault = encryptPasswordVaultFor('supplier', OLD_PASSWORD);
      expect(vault).toBeTruthy();
      await prisma.user.updateMany({ where: { id: { in: ids } }, data: { passwordVault: vault } });
      try {
        await run();
      } finally {
        await prisma.user.updateMany({ where: { id: { in: ids } }, data: { passwordVault: null } });
      }
    }

    it('查看存档密码：工作人员与供应商都拿到明文，各留一条审计', async () => {
      await withStoredPassword([staffAId, supplierAId], async () => {
        for (const [id, role] of [[staffAId, 'staff'], [supplierAId, 'supplier']] as const) {
          const res = await revealPassword(id);
          expect({ status: res.status, password: res.body.password, hasVault: res.body.hasVault })
            .toEqual({ status: 200, password: OLD_PASSWORD, hasVault: true });

          // 谁查了谁的存档密码要留痕；口令本身不进审计
          const rows = await eventually(
            () => prisma.auditLog.findMany({ where: { userId: adminId, action: '查看账号密码', resourceId: id } }),
            (list) => list.length >= 1,
            '查看存档密码的审计',
          );
          expect(rows[0].details).toMatchObject({ role, hit: true });
          expect(JSON.stringify(rows[0].details)).not.toContain(OLD_PASSWORD);
        }

        // 供应商列表只下发「有没有副本」，不带密文
        const list = await request(app.getHttpServer()).get('/api/auth/admin/accounts/suppliers').set('Cookie', adminCookie).set('X-Portal', 'web');
        const me = list.body.find((u: { id: string }) => u.id === supplierAId);
        expect({ hasVault: me.hasVault, leaked: 'passwordVault' in me }).toEqual({ hasVault: true, leaked: false });
      });
    });

    it('查看存档密码：专家账号哪怕库里还留着副本也 403，不留查看审计', async () => {
      // 专家那份模拟升级前留下的存量——查看口按角色拒，不看有没有副本
      await withStoredPassword([expertId], async () => {
        const denied = await revealPassword(expertId);
        expect({ status: denied.status, code: denied.body.code }).toEqual({ status: 403, code: 'PASSWORD_VAULT_NOT_STORED' });
        expect(await prisma.auditLog.count({ where: { userId: adminId, action: '查看账号密码', resourceId: expertId } })).toBe(0);
      });
    });

    it('库里没有副本的账号：管理员重置一次密码后就能查看', async () => {
      // 2026-12-15 收窄时内部账号的副本清过，升级后这些账号查不到——重置一次密码，存档密码随之可查
      const id = await mkUser(`${PREFIX}reset-staff`, 'staff', { companyId: companyAId, company: COMPANY_A });
      try {
        const before = await revealPassword(id);
        expect({ status: before.status, password: before.body.password, hasVault: before.body.hasVault })
          .toEqual({ status: 200, password: null, hasVault: false });

        const reset = await request(app.getHttpServer())
          .post(`/api/auth/admin/accounts/${id}/reset-password`)
          .set('Cookie', adminCookie).set('X-Portal', 'web')
          .send({ password: RESET_PASSWORD });
        expect(reset.status).toBe(201);

        const after = await revealPassword(id);
        expect({ status: after.status, password: after.body.password, hasVault: after.body.hasVault })
          .toEqual({ status: 200, password: RESET_PASSWORD, hasVault: true });
      } finally {
        await prisma.user.deleteMany({ where: { id } });
      }
    });

    it('管理员改自己的手机与邮箱：库里是国密密文，盲索引同步', async () => {
      const email = 'e2e-a06-admin@example.com';
      const res = await request(app.getHttpServer())
        .patch('/api/auth/me')
        .set('Cookie', adminCookie).set('X-Portal', 'web')
        .send({ phone: PHONE.adminSelf, email });
      expect(res.status).toBe(200);

      const row = await prisma.user.findUnique({ where: { id: adminId } });
      expect({ sealed: isSealedFieldSm(row?.phone), emailSealed: isSealedFieldSm(row?.email) }).toEqual({ sealed: true, emailSealed: true });
      expect({ phone: openPii(row?.phone), email: openPii(row?.email) }).toEqual({ phone: PHONE.adminSelf, email });
      expect(row?.phoneIdx).toBe(blindIndexPii(PHONE.adminSelf));
    });

    it('普通账号直改资料 → 403', async () => {
      const res = await request(app.getHttpServer())
        .patch('/api/auth/me')
        .set('Cookie', staffACookie).set('X-Portal', 'web')
        .send({ phone: PHONE.staffC });
      expect(res.status).toBe(403);
    });
  });

  describe('账号管理写动作留痕', () => {
    let accountId = '';
    const audits = (action: string) => prisma.auditLog.findMany({ where: { userId: adminId, action, resourceId: accountId } });

    it('建号、改资料、重置口令、冻结、解冻、删除各写一条审计，口令不进审计', async () => {
      const created = await request(app.getHttpServer())
        .post('/api/auth/admin/accounts')
        .set('Cookie', adminCookie).set('X-Portal', 'web')
        .send({ username: `${PREFIX}managed`, displayName: 'e2e-a06-被管理账号', password: OLD_PASSWORD, role: 'staff', company: COMPANY_A, phone: PHONE.managed });
      expect(created.status).toBe(201);
      accountId = created.body.id;
      const reveal = () => request(app.getHttpServer()).get(`/api/auth/admin/accounts/${accountId}/password`).set('Cookie', adminCookie).set('X-Portal', 'web');
      // 建号即存口令副本（内部账号同样存，2026-12-21 用户裁定恢复）：建完马上能查看
      const atCreate = await reveal();
      expect({ status: atCreate.status, password: atCreate.body.password, hasVault: atCreate.body.hasVault })
        .toEqual({ status: 200, password: OLD_PASSWORD, hasVault: true });

      const patched = await request(app.getHttpServer())
        .patch(`/api/auth/admin/accounts/${accountId}`)
        .set('Cookie', adminCookie).set('X-Portal', 'web')
        .send({ displayName: 'e2e-a06-被管理账号-改', phone: PHONE.managedNext });
      expect(patched.status).toBe(200);

      const reset = await request(app.getHttpServer())
        .post(`/api/auth/admin/accounts/${accountId}/reset-password`)
        .set('Cookie', adminCookie).set('X-Portal', 'web')
        .send({ password: NEW_PASSWORD });
      expect(reset.status).toBe(201);
      expect(compareSync(NEW_PASSWORD, (await prisma.user.findUnique({ where: { id: accountId } }))?.passwordHash ?? '')).toBe(true);
      // 存档密码跟着重置换——查到的是新密码
      const afterReset = await reveal();
      expect({ status: afterReset.status, password: afterReset.body.password }).toEqual({ status: 200, password: NEW_PASSWORD });

      const frozen = await request(app.getHttpServer()).post(`/api/auth/admin/accounts/${accountId}/freeze`).set('Cookie', adminCookie).set('X-Portal', 'web').send({});
      expect(frozen.status).toBe(200);
      expect(frozen.body.isFrozen).toBe(true);
      const unfrozen = await request(app.getHttpServer()).post(`/api/auth/admin/accounts/${accountId}/unfreeze`).set('Cookie', adminCookie).set('X-Portal', 'web').send({});
      expect(unfrozen.body.isFrozen).toBe(false);

      const createdAudit = await eventually(() => audits('新增账号'), (rows) => rows.length >= 1, '建号审计');
      expect(createdAudit[0].details).toMatchObject({ target: `${PREFIX}managed`, role: 'staff', company: COMPANY_A, contact: ['phone'] });

      const updatedAudit = await eventually(() => audits('修改账号'), (rows) => rows.length >= 1, '改资料审计');
      expect(updatedAudit[0].details).toMatchObject({
        changes: { displayName: { from: 'e2e-a06-被管理账号', to: 'e2e-a06-被管理账号-改' } },
        // 手机只记「改了」，不记值
        contact: { phone: 'updated' },
      });
      expect(JSON.stringify(updatedAudit[0].details)).not.toContain(PHONE.managedNext);

      await eventually(() => audits('重置账号密码'), (rows) => rows.length >= 1, '重置口令审计');
      await eventually(() => audits('冻结账号'), (rows) => rows.length >= 1, '冻结审计');
      await eventually(() => audits('解冻账号'), (rows) => rows.length >= 1, '解冻审计');
      const written = await prisma.auditLog.findMany({ where: { userId: adminId, resourceId: accountId } });
      expect(JSON.stringify(written)).not.toContain(NEW_PASSWORD);
      expect(JSON.stringify(written)).not.toContain(OLD_PASSWORD);

      const removed = await request(app.getHttpServer()).delete(`/api/auth/admin/accounts/${accountId}`).set('Cookie', adminCookie).set('X-Portal', 'web');
      expect(removed.status).toBe(200);
      const removedAudit = await eventually(() => audits('删除账号'), (rows) => rows.length >= 1, '删号审计');
      expect(removedAudit[0].details).toMatchObject({ target: `${PREFIX}managed`, displayName: 'e2e-a06-被管理账号-改' });
    });
  });

  // 升级前提交、仍待审的申请照常可审（规范 §3.6-1），但那时验证码发在申请人自己填的号码上、与账号无关。
  // 两种申请的联系方式都是密文，分不出来——按「申请留下的手机是不是账号预留手机」区分，列表用 reservedPhoneVerified 标出来
  describe('升级前提交的待审重置申请：列表带标记，照常可审', () => {
    const LEGACY_PHONE = '13900001099';
    type Listed = { id: string; requestedUsername: string; applicantContact: string; reservedPhoneVerified: boolean };
    const byId = (rows: Listed[], id: string) => rows.find((r) => r.id === id);

    it('申请留下的手机不是账号预留手机 → 两个入口的列表都标 false；新流程提交的标 true', async () => {
      const legacy = { applicantContact: sealPii(LEGACY_PHONE) ?? LEGACY_PHONE, requestedPasswordHash: hashSync(NEW_PASSWORD, 10) };
      const legacyInternal = await prisma.passwordResetRequest.create({
        data: { ...legacy, requestedUsername: `${PREFIX}staff-d`, applicantName: 'e2e-a06-升级前申请人', matchedUserId: staffDId },
      });
      const legacySupplier = await prisma.passwordResetRequest.create({
        data: { ...legacy, requestedUsername: `${PREFIX}supplier-a`, applicantName: 'E2E-A06供应商甲有限公司', matchedUserId: supplierAId },
      });
      // 新流程：验证码按账号发到预留手机、按账号核销（账号丁前面发过的码还在途中）
      await requestResetCode(`${PREFIX}staff-d`);
      const fresh = await submitReset(`${PREFIX}staff-d`);
      expect(fresh.status).toBe(200);

      const internal = await request(app.getHttpServer()).get('/api/auth/admin/password-reset-requests').set('Cookie', adminCookie).set('X-Portal', 'web');
      expect(internal.status).toBe(200);
      expect(byId(internal.body, legacyInternal.id)).toMatchObject({ reservedPhoneVerified: false, applicantContact: LEGACY_PHONE });
      expect(byId(internal.body, fresh.body.id)).toMatchObject({ reservedPhoneVerified: true });

      const supplierSide = await request(app.getHttpServer()).get('/api/supplier/password-reset-requests').set('Cookie', staffACookie).set('X-Portal', 'web');
      expect(supplierSide.status).toBe(200);
      expect(byId(supplierSide.body, legacySupplier.id)).toMatchObject({ reservedPhoneVerified: false });
    });

    it('升级前提交的照常可审：批准后按那一行的新密码生效', async () => {
      const row = await prisma.passwordResetRequest.findFirstOrThrow({
        where: { requestedUsername: `${PREFIX}staff-d`, applicantName: 'e2e-a06-升级前申请人' },
      });
      const approved = await request(app.getHttpServer())
        .post(`/api/auth/admin/password-reset-requests/${row.id}/approve`)
        .set('Cookie', adminCookie).set('X-Portal', 'web').send({});
      expect(approved.status).toBe(201);
      expect(compareSync(NEW_PASSWORD, (await prisma.user.findUnique({ where: { id: staffDId } }))?.passwordHash ?? '')).toBe(true);

      const after = await request(app.getHttpServer()).get('/api/auth/admin/password-reset-requests').set('Cookie', adminCookie).set('X-Portal', 'web');
      expect(after.body.some((r: { id: string }) => r.id === row.id)).toBe(false);
    });
  });

  // 评审修复（2026-12-15）：冷却、连错计数、核销三处原先都是「先查后写」，同刻并发会漏——单测里的假 Redis 只是模拟，
  // 这里用真 Redis 钉住。短信在通道层数；夹具账号专用、互不共用，免得 60 秒冷却和当日上限互相干扰。
  describe('忘记密码验证码：同刻并发（真 Redis）', () => {
    const RACE = {
      send: { username: `${PREFIX}race-send`, phone: '13900001071' },
      wrong: { username: `${PREFIX}race-wrong`, phone: '13900001072' },
      consume: { username: `${PREFIX}race-consume`, phone: '13900001073' },
      debug: { username: `${PREFIX}race-debug`, phone: '13900001074' },
      /** 在途键故意不带有效期那条用 */
      ttl: { username: `${PREFIX}race-ttl`, phone: '13900001082' },
    };
    const ids: Record<keyof typeof RACE, string> = { send: '', wrong: '', consume: '', debug: '', ttl: '' };
    const codeKey = (id: string) => `verification:password-reset:${id}`;
    const cooldownKey = (id: string) => `verification:cooldown:password-reset:${id}`;
    type CodeRecord = { code: string; attempts: number };
    const redis = () => app.get<Redis>('REDIS_CLIENT');
    const readCode = async (id: string): Promise<CodeRecord | null> => {
      const raw = await redis().get(codeKey(id));
      return raw ? (JSON.parse(raw) as CodeRecord) : null;
    };
    /** 同一个来源 IP 发的匿名写请求——两个口各限 5 次/分/IP，一条用例连着打 5 次正好是上限；各用例的 IP 互不相干 */
    const postFrom = (ip: string, path: string, body: object) =>
      request(app.getHttpServer()).post(path).set('X-Portal', 'web').set('X-Forwarded-For', ip).send(body);
    const submitWith = (ip: string, username: string, verificationCode: string) =>
      postFrom(ip, '/api/auth/password-reset-requests', { username, verificationCode, newPassword: NEW_PASSWORD });
    /** 通道层的发码计数：服务真的派发了几条短信（不依赖通道是哪一家） */
    const smsSpy = () =>
      jest
        .spyOn(
          (app.get(PasswordRequestsService) as unknown as {
            verificationService: { sms: { send: (phone: string, code: string, scene: string) => Promise<unknown> } };
          }).verificationService.sms,
          'send',
        )
        .mockResolvedValue(undefined);
    /** 发码不等短信回包就响应：等到验证码记录落库，把它读出来 */
    const sendAndWait = async (ip: string, who: keyof typeof RACE): Promise<CodeRecord> => {
      const res = await postFrom(ip, '/api/auth/password-reset-code', { username: RACE[who].username });
      expect(res.status).toBe(200);
      const record = await eventually(() => readCode(ids[who]), (r) => r !== null, `${who} 的验证码落库`);
      return record as CodeRecord;
    };

    beforeAll(async () => {
      for (const who of Object.keys(RACE) as Array<keyof typeof RACE>) {
        ids[who] = await mkUser(RACE[who].username, 'staff', { phone: RACE[who].phone });
      }
    });

    it('同一账号同刻发码 5 次：只发一条短信，当日额度只占 1 次', async () => {
      const send = smsSpy();
      try {
        const responses = await Promise.all(
          Array.from({ length: 5 }, () => postFrom('10.7.1.1', '/api/auth/password-reset-code', { username: RACE.send.username })),
        );
        expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);

        // 发码不等短信回包就响应：等第一条发出去，再留一小段让其余请求走完，然后数总数（发的都是预留手机、场景是忘记密码）
        await eventually(() => Promise.resolve(send.mock.calls.length), (n) => n >= 1, '第一条短信发出');
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(send.mock.calls).toEqual([[RACE.send.phone, expect.any(String), 'password_reset']]);

        // 当日计数与冷却键：北京时间自然日；没占到冷却的请求不占额度
        const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
        expect(await redis().get(`verification:daily:password-reset:${ids.send}:${day}`)).toBe('1');
        expect(await redis().exists(cooldownKey(ids.send))).toBe(1);
      } finally {
        send.mockRestore();
      }
    });

    it('同刻并发输错 5 次：验证码作废，之后正确的码也失效', async () => {
      const sent = await sendAndWait('10.7.2.2', 'wrong');
      const wrong = ['000000', '111111', '222222', '333333', '444444', '555555', '666666']
        .filter((c) => c !== sent.code && c !== DEBUG_CODE)
        .slice(0, 5);

      const denied = await Promise.all(wrong.map((c) => submitWith('10.7.2.1', RACE.wrong.username, c)));
      expect(denied.map((r) => [r.status, r.body.code])).toEqual(wrong.map(() => [400, 'CODE_INVALID_OR_EXPIRED']));

      // 作废＝记录删掉（次数用完即删，不是打个标记）；换一个 IP 拿正确的码再来也不行
      expect(await readCode(ids.wrong)).toBeNull();
      const late = await submitWith('10.7.2.3', RACE.wrong.username, sent.code);
      expect([late.status, late.body.code]).toEqual([400, 'CODE_INVALID_OR_EXPIRED']);
      expect(await prisma.passwordResetRequest.count({ where: { matchedUserId: ids.wrong } })).toBe(0);
    });

    it('正确的码同刻提交两次：只成一次', async () => {
      const sent = await sendAndWait('10.7.3.1', 'consume');

      const pair = await Promise.all([
        submitWith('10.7.3.2', RACE.consume.username, sent.code),
        submitWith('10.7.3.3', RACE.consume.username, sent.code),
      ]);
      expect(pair.map((r) => r.status).sort()).toEqual([200, 400]);
      expect(pair.find((r) => r.status === 400)?.body.code).toBe('CODE_INVALID_OR_EXPIRED');

      expect(await readCode(ids.consume)).toBeNull();
      expect(await prisma.passwordResetRequest.count({ where: { matchedUserId: ids.consume } })).toBe(1);
    });

    it('万能码同刻提交 5 次：只成一次', async () => {
      await sendAndWait('10.7.4.1', 'debug');

      // 提交口限 5 次/分/IP：分三个 IP 凑满 5 个同刻并发
      const batch = await Promise.all([
        submitWith('10.7.4.2', RACE.debug.username, DEBUG_CODE),
        submitWith('10.7.4.2', RACE.debug.username, DEBUG_CODE),
        submitWith('10.7.4.3', RACE.debug.username, DEBUG_CODE),
        submitWith('10.7.4.3', RACE.debug.username, DEBUG_CODE),
        submitWith('10.7.4.4', RACE.debug.username, DEBUG_CODE),
      ]);
      expect(batch.filter((r) => r.status === 200)).toHaveLength(1);
      expect(batch.filter((r) => r.status === 400)).toHaveLength(4);

      expect(await readCode(ids.debug)).toBeNull();
      expect(await prisma.passwordResetRequest.count({ where: { matchedUserId: ids.debug } })).toBe(1);
    });

    // 2026-12-16 评审遗留小项：没有有效期的在途键按过期处理（输对的码也不认），不归到「连错用完」
    it('Redis 里躺着一条没有有效期的验证码记录：输对的码也按过期处理，记录清掉', async () => {
      const verifier = (app.get(PasswordRequestsService) as unknown as { verificationService: VerificationService }).verificationService;
      const record = JSON.stringify({ code: '135790', phone: RACE.ttl.phone, attempts: 0 });

      await redis().set(codeKey(ids.ttl), record); // 故意不带过期时间——写键的入口恒带，这条模拟记录不对劲
      await expect(verifier.verifyPasswordResetCode(ids.ttl, '000000')).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
      expect(await redis().exists(codeKey(ids.ttl))).toBe(0);

      await redis().set(codeKey(ids.ttl), record);
      await expect(verifier.verifyPasswordResetCode(ids.ttl, '135790')).rejects.toMatchObject({ response: { code: 'CODE_EXPIRED' } });
      expect(await redis().exists(codeKey(ids.ttl))).toBe(0);
    });
  });

  // 评审修复（2026-12-15）：审批动作原先「先查状态、后写终态」，两个审批人同刻各点一次两次都过——
  // 批准改密的账号被改两遍、申请人收两条通知、审计两条；一批准一拒绝的，终态与口令对不上。真库钉住两条。
  describe('审批口防重复处理（同刻并发）', () => {
    const APPLICANT = { double: 'race-change-a', mixed: 'race-change-b' };
    /** 留痕与通知是响应之后才落定的尽力写入：先等到有，再留一小段让并发的另一路走完，然后数总数 */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

    async function submitChangeOf(suffix: string) {
      const session = await loginAs(app, `${PREFIX}${suffix}`, OLD_PASSWORD, 'web');
      expect(session.status).toBe(200);
      const submitted = await request(app.getHttpServer())
        .post('/api/auth/password-change-requests')
        .set('Cookie', cookiesOf(session)).set('X-Portal', 'web')
        .send({ currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD });
      expect(submitted.status).toBe(201);
      const row = await prisma.passwordChangeRequest.findUniqueOrThrow({ where: { id: submitted.body.id } });
      return { id: row.id, userId: row.userId, username: `${PREFIX}${suffix}` };
    }
    const decide = (cookie: string[], id: string, action: 'approve' | 'reject') =>
      request(app.getHttpServer())
        .post(`/api/auth/admin/password-change-requests/${id}/${action}`)
        .set('Cookie', cookie).set('X-Portal', 'web')
        .send(action === 'reject' ? { decisionNote: 'e2e 并发' } : {});
    const passwordIs = async (userId: string, password: string) =>
      compareSync(password, (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).passwordHash ?? '');
    const auditCount = (username: string, actions: string[]) =>
      prisma.auditLog.count({ where: { action: { in: actions }, resourceId: username } });
    const reviewedNotices = (userId: string) =>
      prisma.notification.count({ where: { userId, type: 'PASSWORD_CHANGE_REVIEWED' } });

    beforeAll(async () => {
      for (const suffix of Object.values(APPLICANT)) {
        await mkUser(`${PREFIX}${suffix}`, 'staff', { companyId: companyAId, company: COMPANY_A });
      }
    });

    it('同一申请并发批准两次：一次 201、一次 400 已处理；审计一条、申请人只收一条通知', async () => {
      const { id, userId, username } = await submitChangeOf(APPLICANT.double);

      const pair = await Promise.all([decide(adminCookie, id, 'approve'), decide(admin2Cookie, id, 'approve')]);
      expect(pair.map((r) => r.status).sort()).toEqual([201, 400]);
      expect(pair.find((r) => r.status === 400)?.body.code).toBe('ALREADY_REVIEWED');

      expect((await prisma.passwordChangeRequest.findUniqueOrThrow({ where: { id } })).status).toBe('APPROVED');
      expect(await passwordIs(userId, NEW_PASSWORD)).toBe(true);

      await eventually(() => auditCount(username, ['PASSWORD_CHANGE_APPROVED']), (n) => n >= 1, '批准留痕');
      await settle();
      expect(await auditCount(username, ['PASSWORD_CHANGE_APPROVED'])).toBe(1);
      await eventually(() => reviewedNotices(userId), (n) => n >= 1, '申请人通知');
      await settle();
      expect(await reviewedNotices(userId)).toBe(1);
    });

    it('并发一批准一拒绝：终态只有一个，账号口令与终态一致，留痕与通知各一条', async () => {
      const { id, userId, username } = await submitChangeOf(APPLICANT.mixed);

      const pair = await Promise.all([decide(adminCookie, id, 'approve'), decide(admin2Cookie, id, 'reject')]);
      expect(pair.map((r) => r.status).sort()).toEqual([201, 400]);
      expect(pair.find((r) => r.status === 400)?.body.code).toBe('ALREADY_REVIEWED');

      // 谁先抢到闸不确定，但终态只能有一个，口令跟着终态走
      const status = (await prisma.passwordChangeRequest.findUniqueOrThrow({ where: { id } })).status;
      expect(['APPROVED', 'REJECTED']).toContain(status);
      expect(await passwordIs(userId, status === 'APPROVED' ? NEW_PASSWORD : OLD_PASSWORD)).toBe(true);

      const actions = ['PASSWORD_CHANGE_APPROVED', 'PASSWORD_CHANGE_REJECTED'];
      await eventually(() => auditCount(username, actions), (n) => n >= 1, '审批留痕');
      await settle();
      expect(await auditCount(username, actions)).toBe(1);
      await eventually(() => reviewedNotices(userId), (n) => n >= 1, '申请人通知');
      await settle();
      expect(await reviewedNotices(userId)).toBe(1);
    });
  });

  // 预留手机查重（评审修复·任务 5）：库里 User.phoneIdx 是普通索引（唯一化迁移推迟），
  // 五个写入口靠应用层查重拦住重复手机号——同一个号落在两个账号上，忘记密码的验证码就会发给别人。
  describe('预留手机查重：五个写入口', () => {
    /** 被一个没有供应商档案的内部账号占着（评审关注点 2：这种账号也算占用） */
    const HOLDER_PHONE = '13900001076';
    /** 提交资料变更时没人用、批准之前被别的账号占住 */
    const FREE_PHONE = '13900001078';
    const TARGET_PHONE = '13900001079';
    const APPLICANT_PHONE = '13900001080';
    /** 只被供应商壳占着的号：壳是已驳回 / 已撤回 */
    const SHELLS: Array<[SupplierStatus, string]> = [['REJECTED', '13900001077'], ['WITHDRAWN', '13900001081']];
    /** 本组的请求都用同一个来源地址：资料变更提交口每分钟 5 次，不与前面几组共用计数 */
    const CLIENT_IP = '10.6.61.6';
    let targetId = '';
    let applicantId = '';
    let applicantCookie: string[] = [];
    const api = () => request(app.getHttpServer());
    const as = (cookie: string[]) => ({ Cookie: cookie, 'X-Portal': 'web', 'X-Forwarded-For': CLIENT_IP });
    const phoneOf = async (id: string) => openPii((await prisma.user.findUnique({ where: { id } }))?.phone);
    const usersWith = (phone: string) => prisma.user.findMany({ where: { phoneIdx: blindIndexPii(phone) ?? undefined }, select: { id: true } });

    beforeAll(async () => {
      await mkUser(`${PREFIX}phone-holder`, 'leader', { phone: HOLDER_PHONE });
      targetId = await mkUser(`${PREFIX}phone-target`, 'staff', { phone: TARGET_PHONE });
      applicantId = await mkUser(`${PREFIX}phone-applicant`, 'staff', { phone: APPLICANT_PHONE });
      const res = await loginAs(app, `${PREFIX}phone-applicant`, OLD_PASSWORD, 'web');
      if (res.status !== 200) throw new Error(`夹具账号「${PREFIX}phone-applicant」登录失败：${res.status}`);
      applicantCookie = cookiesOf(res);
    });

    it('手机号被一个没有供应商档案的内部账号占着 → 账号新增、编辑都 409，库里不落第二个', async () => {
      const created = await api().post('/api/auth/admin/accounts').set(as(adminCookie))
        .send({ username: `${PREFIX}phone-dup`, displayName: 'e2e-a06-重复手机号', password: OLD_PASSWORD, role: 'staff', phone: HOLDER_PHONE });
      expect({ status: created.status, code: created.body.code, error: created.body.error })
        .toEqual({ status: 409, code: 'PHONE_ALREADY_USED', error: '该手机号已被其他账号使用' });
      expect(await prisma.user.count({ where: { username: `${PREFIX}phone-dup` } })).toBe(0);

      const patched = await api().patch(`/api/auth/admin/accounts/${targetId}`).set(as(adminCookie)).send({ phone: HOLDER_PHONE });
      expect({ status: patched.status, code: patched.body.code }).toEqual({ status: 409, code: 'PHONE_ALREADY_USED' });

      expect(await phoneOf(targetId)).toBe(TARGET_PHONE);
      expect((await usersWith(HOLDER_PHONE)).length).toBe(1);
    });

    it('编辑时原样保存账号自己的手机号 → 放行（查重不把自己算成占用）', async () => {
      const patched = await api().patch(`/api/auth/admin/accounts/${targetId}`).set(as(adminCookie)).send({ displayName: 'e2e-a06-被编辑账号', phone: TARGET_PHONE });
      expect(patched.status).toBe(200);
      expect(await phoneOf(targetId)).toBe(TARGET_PHONE);
    });

    it('PATCH /auth/me：填了别人在用的手机号 → 409、自己的手机不变；原样保存自己的 → 放行', async () => {
      const blocked = await api().patch('/api/auth/me').set(as(adminCookie)).send({ phone: HOLDER_PHONE });
      expect({ status: blocked.status, code: blocked.body.code }).toEqual({ status: 409, code: 'PHONE_ALREADY_USED' });
      expect((await usersWith(HOLDER_PHONE)).length).toBe(1);

      const kept = await api().patch('/api/auth/me').set(as(adminCookie)).send({ phone: PHONE.adminSelf });
      expect(kept.status).toBe(200);
      expect(await phoneOf(adminId)).toBe(PHONE.adminSelf);
    });

    it('资料变更提交时手机号已被占用 → 409，不建申请，旧的待审申请没被关', async () => {
      // 先有一条待审申请（改显示名）——重复提交本该把它自动关掉，查重拦下时不能动它
      const first = await api().post('/api/auth/profile-change-requests').set(as(applicantCookie)).send({ displayName: 'e2e-a06-申请人-改' });
      expect(first.status).toBe(201);

      const blocked = await api().post('/api/auth/profile-change-requests').set(as(applicantCookie)).send({ phone: HOLDER_PHONE });
      expect({ status: blocked.status, code: blocked.body.code }).toEqual({ status: 409, code: 'PHONE_ALREADY_USED' });

      const rows = await prisma.profileChangeRequest.findMany({ where: { userId: applicantId }, orderBy: { requestedAt: 'asc' } });
      expect(rows.map((r) => ({ id: r.id, status: r.status }))).toEqual([{ id: first.body.id, status: 'PENDING' }]);
    });

    it('批准资料变更时手机号已被别人占用 → 409 并指引驳回，申请仍是待审、资料不变；占用解除后可以批准', async () => {
      const submitted = await api().post('/api/auth/profile-change-requests').set(as(applicantCookie)).send({ phone: FREE_PHONE });
      expect(submitted.status).toBe(201);
      const id: string = submitted.body.id;

      // 提交之后、批准之前，另一个账号占住了这个号
      const lateHolderId = await mkUser(`${PREFIX}phone-late`, 'staff', { phone: FREE_PHONE });
      try {
        const blocked = await api().post(`/api/auth/admin/profile-change-requests/${id}/approve`).set(as(adminCookie)).send({});
        expect({ status: blocked.status, code: blocked.body.code, error: blocked.body.error }).toEqual({
          status: 409, code: 'PHONE_ALREADY_USED', error: '该手机号已被其他账号占用，无法通过这条申请，请驳回',
        });
        expect((await prisma.profileChangeRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
        expect(await phoneOf(applicantId)).toBe(APPLICANT_PHONE);
      } finally {
        await prisma.user.delete({ where: { id: lateHolderId } });
      }

      // 占用的账号删掉后再批：查重看的是批准这一刻谁在用这个号
      const approved = await api().post(`/api/auth/admin/profile-change-requests/${id}/approve`).set(as(admin2Cookie)).send({});
      expect(approved.status).toBe(201);
      expect(await phoneOf(applicantId)).toBe(FREE_PHONE);
      expect((await prisma.profileChangeRequest.findUniqueOrThrow({ where: { id } })).status).toBe('APPROVED');
    });

    it.each(SHELLS)('手机号只被一个已%s的供应商壳占着 → 不算占用，账号新增放行', async (status, phone) => {
      const shellUserId = await mkUser(`${PREFIX}phone-shell-${status.toLowerCase()}`, 'supplier', { phone });
      await prisma.supplier.create({
        data: {
          userId: shellUserId,
          supplierNo: `SUP-E2EA06-PH-${status}`,
          name: `E2E-A06手机壳-${status}`,
          normalizedName: `E2E-A06手机壳-${status}`,
          enterpriseType: '有限责任公司',
          legalPerson: '张三',
          registeredAddress: '测试地址',
          businessScope: '测试经营范围',
          status,
        },
        select: { id: true },
      });

      const created = await api().post('/api/auth/admin/accounts').set(as(adminCookie))
        .send({ username: `${PREFIX}phone-on-shell-${status.toLowerCase()}`, displayName: 'e2e-a06-壳号上的新账号', password: OLD_PASSWORD, role: 'staff', phone });
      expect({ status: created.status, code: created.body.code }).toEqual({ status: 201, code: undefined });
      expect(await phoneOf(created.body.id)).toBe(phone);
    });

    /** 下面两条建出来的公司名字带这个前缀，用完按前缀清（清理函数只认甲、乙两家公司） */
    const COMPANY_MARK = 'E2E-A06-查重之后才建档';
    const companiesNamed = () => prisma.company.count({ where: { name: { startsWith: COMPANY_MARK } } });
    const dropCompanies = () => prisma.company.deleteMany({ where: { name: { startsWith: COMPANY_MARK } } });

    // 2026-12-16 评审遗留小项：查重排在按名字建档之前——此前会先建出一条公司记录再被拦下
    it('编辑账号时同时填新公司名和别人的手机号 → 409，不按名字建出公司记录；换成没人用的号才建档', async () => {
      const ownId = await mkUser(`${PREFIX}phone-with-company`, 'staff');
      const before = await companiesNamed();
      try {
        const blocked = await api().patch(`/api/auth/admin/accounts/${ownId}`).set(as(adminCookie))
          .send({ company: `${COMPANY_MARK}甲`, phone: HOLDER_PHONE });
        expect({ status: blocked.status, code: blocked.body.code }).toEqual({ status: 409, code: 'PHONE_ALREADY_USED' });
        expect(await companiesNamed()).toBe(before);

        const ok = await api().patch(`/api/auth/admin/accounts/${ownId}`).set(as(adminCookie))
          .send({ company: `${COMPANY_MARK}甲`, phone: '13900001083' });
        expect(ok.status).toBe(200);
        expect(await companiesNamed()).toBe(before + 1);
      } finally {
        await prisma.user.delete({ where: { id: ownId } }); // 先删账号：公司记录还被它引用着
        await dropCompanies();
      }
    });

    it('PATCH /auth/me 同时填新公司名和别人的手机号 → 409，不按名字建出公司记录', async () => {
      const me = await prisma.user.findUniqueOrThrow({ where: { id: adminId }, select: { companyId: true } });
      const before = await companiesNamed();
      try {
        const blocked = await api().patch('/api/auth/me').set(as(adminCookie)).send({ company: `${COMPANY_MARK}乙`, phone: HOLDER_PHONE });

        expect({ status: blocked.status, code: blocked.body.code }).toEqual({ status: 409, code: 'PHONE_ALREADY_USED' });
        expect(await companiesNamed()).toBe(before);
      } finally {
        expect((await prisma.user.findUniqueOrThrow({ where: { id: adminId }, select: { companyId: true } })).companyId).toBe(me.companyId);
        await dropCompanies(); // 回归时（先建档后被拦）管理员并没挂到这条公司上，直接按前缀清
      }
    });
  });

});
