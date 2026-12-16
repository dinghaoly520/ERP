import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { compareSync, hashSync } from 'bcryptjs';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { openPii } from '../src/common/crypto/sm-field-crypto';

/**
 * 专家库的破坏性动作与留痕（审计第 4 处，2026-12-08）端到端。
 * 五段各对应一项：种子导入下线 / 清空名单挡闸 / 批量画像按项目与公司给明文 /
 * 录入必须带身份证号 / CSV 导入缺证号行不入库。
 *
 * 夹具自给自足，不依赖种子里的专家与项目：公司、账号、项目都带 `e2e-rg-` 前缀，
 * beforeAll 开头与 afterAll 用同一个清理函数按前缀清。专家一律经接口录入——电话与证号走
 * 真实的密封链路。姓名、手机号（139000000xx）、证号（990000 开头，省份码不存在）都是编的。
 */

const PREFIX = 'e2e-rg-';
const PROJECT_PREFIX = 'E2E-RG-';
const COMPANY_A = 'E2E-RG-甲公司';
const COMPANY_B = 'E2E-RG-乙公司';
const PASSWORD = 'abc123';

async function loginAs(app: INestApplication, username: string, password: string, portal: string): Promise<string[]> {
  const res = await request(app.getHttpServer())
    .post('/api/auth/login')
    .set('X-Portal', portal)
    .send({ username, password });
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

/** 轮询等到条件成立 */
async function eventually<T>(probe: () => Promise<T>, ok: (value: T) => boolean, what: string, tries = 30): Promise<T> {
  let last: T | undefined;
  for (let i = 0; i < tries; i += 1) {
    last = await probe();
    if (ok(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等不到：${what}（最后一次取到 ${JSON.stringify(last)}）`);
}

describe('专家库的破坏性动作与留痕（审计第 4 处）', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let adminCookie: string[] = [];
  let staffACookie: string[] = [];
  let staffBCookie: string[] = [];
  let companyAId = '';
  let companyBId = '';
  let projectAId = '';
  let archivedProjectId = '';
  let staffAId = '';
  let seq = 0;

  /** 编号顺延，手机号与证号成对：139000000NN / 990000199001010NNX */
  const nextIdentity = () => {
    seq += 1;
    return {
      phone: `139${String(seq).padStart(8, '0')}`,
      idNumber: `99000019900101${String(seq).padStart(3, '0')}X`,
    };
  };
  /** 等锁的连接数。交回数字——eventually 等不到时要把最后取到的值拼进报错 */
  const lockWaits = () =>
    prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      .then((rows) => Number(rows[0]?.n ?? 0));

  /** 带 Cookie 与 X-Portal: web 的 POST（web 门户 cookie=token_web） */
  function post(cookie: string[], path: string, body: object = {}) {
    return request(app.getHttpServer()).post(path).set('Cookie', cookie).set('X-Portal', 'web').send(body);
  }

  /** 经接口录入一名专家（返回 { id }）——电话与证号按真实链路密封 */
  async function mkExpert(displayName: string, companyId: string, phone: string, idNumber: string): Promise<{ id: string }> {
    const res = await post(adminCookie, '/api/expert-admin', { displayName, specialty: '水利工程', companyId, phone, idNumber });
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(`建专家「${displayName}」失败：${res.status} ${JSON.stringify(res.body)}`);
    }
    return { id: res.body?.id as string };
  }

  /** 建工作位（不依赖接口——挡闸只看工作位行） */
  async function bindExpert(projectId: string, userId: string, expertName: string, invitationStatus: string): Promise<void> {
    await prisma.bidExpert.create({ data: { projectId, userId, expertName, major: '水利工程', invitationStatus } });
  }

  function clearRoster(userIds: string[]) {
    return post(adminCookie, '/api/expert-admin/clear-expert-roster', { confirm: '清空', userIds });
  }

  /** 按前缀清夹具。顺序：工作位行 → 敏感字段揭示留痕（无外键）→ 审计留痕 → 账号 → 项目 → 公司 */
  async function purgeFixtures(prisma: PrismaService) {
    const userIds = (await prisma.user.findMany({ where: { username: { startsWith: PREFIX } }, select: { id: true } })).map((u) => u.id);
    const projectIds = (await prisma.bidProject.findMany({ where: { projectCode: { startsWith: PROJECT_PREFIX } }, select: { id: true } })).map((p) => p.id);
    await prisma.bidExpert.deleteMany({ where: { OR: [{ userId: { in: userIds } }, { projectId: { in: projectIds } }] } });
    await prisma.sensitiveAccessLog.deleteMany({ where: { actorUserId: { in: userIds } } });
    await prisma.passwordResetRequest.deleteMany({ where: { requestedUsername: { startsWith: PREFIX } } }); // 直接建的忘记密码申请（清名单不清它）
    await prisma.auditLog.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.bidProject.deleteMany({ where: { id: { in: projectIds } } });
    await prisma.company.deleteMany({ where: { name: { in: [COMPANY_A, COMPANY_B] } } });
    const left = await prisma.user.count({ where: { username: { startsWith: PREFIX } } });
    if (left > 0) throw new Error(`夹具账号没清干净：还有 ${left} 个`);
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);

    await purgeFixtures(prisma);

    companyAId = (await prisma.company.create({ data: { name: COMPANY_A } })).id;
    companyBId = (await prisma.company.create({ data: { name: COMPANY_B } })).id;
    // 管理员无公司（全部公司视野）；员工甲、员工乙分属甲、乙两公司
    await prisma.user.create({
      data: { username: `${PREFIX}admin`, displayName: 'e2e-rg-管理员', passwordHash: hashSync(PASSWORD, 10), role: 'admin', isActive: true },
    });
    staffAId = (await prisma.user.create({
      data: { username: `${PREFIX}staff-a`, displayName: 'e2e-rg-员工甲', passwordHash: hashSync(PASSWORD, 10), role: 'staff', isActive: true, companyId: companyAId, company: COMPANY_A },
    })).id;
    await prisma.user.create({
      data: { username: `${PREFIX}staff-b`, displayName: 'e2e-rg-员工乙', passwordHash: hashSync(PASSWORD, 10), role: 'staff', isActive: true, companyId: companyBId, company: COMPANY_B },
    });
    const future = (days: number) => new Date(Date.now() + days * 864e5);
    projectAId = (await prisma.bidProject.create({
      data: {
        projectCode: `${PROJECT_PREFIX}A-${Date.now()}`, name: 'E2E清空名单测试项目', procurementMethod: '公开招标',
        openTime: future(7), deadline: future(14), companyId: companyAId, companyName: COMPANY_A,
      },
    })).id;
    archivedProjectId = (await prisma.bidProject.create({
      data: {
        projectCode: `${PROJECT_PREFIX}AR-${Date.now()}`, name: 'E2E清空名单测试项目（已归档）', procurementMethod: '公开招标',
        openTime: future(7), deadline: future(14), stage: 'ARCHIVED', companyId: companyAId, companyName: COMPANY_A,
      },
    })).id;

    adminCookie = await loginAs(app, `${PREFIX}admin`, PASSWORD, 'web');
    staffACookie = await loginAs(app, `${PREFIX}staff-a`, PASSWORD, 'web');
    staffBCookie = await loginAs(app, `${PREFIX}staff-b`, PASSWORD, 'web');
    if (!adminCookie.length || !staffACookie.length || !staffBCookie.length) throw new Error('夹具账号登录失败');
  }, 60000);

  afterAll(async () => {
    try {
      await purgeFixtures(prisma);
    } finally {
      await app.close();
      // PrismaService 没有销毁钩子，app.close() 不会断开连接池。同一个 jest 进程里后面的套件还要连库，
      // 而 CI 的数据库只有 100 个连接、起整套应用的套件逐个累积——这里显式断开（2026-12-09）。
      await prisma.$disconnect();
    }
  }, 60000);

  describe('种子导入已下线', () => {
    it('管理员调 import-from-seed → 404，专家账号数不变', async () => {
      const before = await prisma.user.count({ where: { role: 'bid_expert' } });
      const res = await post(adminCookie, '/api/expert-admin/import-from-seed');
      expect(res.status).toBe(404);
      expect(await prisma.user.count({ where: { role: 'bid_expert' } })).toBe(before);
    });
  });

  describe('清空名单', () => {
    it('已归档项目上的 confirmed 工作位 → 409，专家与工作位都还在', async () => {
      const { phone, idNumber } = nextIdentity();
      const expert = await mkExpert('e2e-rg-专家甲', companyAId, phone, idNumber);
      await bindExpert(archivedProjectId, expert.id, 'e2e-rg-专家甲', 'confirmed');

      const res = await clearRoster([expert.id]);
      expect(res.status).toBe(409);
      expect(res.body?.code).toBe('EXPERT_HAS_REVIEW_HISTORY');
      expect(res.body?.error).toContain('e2e-rg-专家甲');
      expect(res.body?.error).toContain('退库');
      expect(res.body?.error).toContain('正在参加开评标的专家请等项目结束');
      expect(await prisma.user.findUnique({ where: { id: expert.id }, select: { id: true } })).not.toBeNull();
      expect(await prisma.bidExpert.count({ where: { userId: expert.id } })).toBe(1);
    });

    it('两人混选（一人上过已归档项目）→ 409，两人都还在', async () => {
      const a = nextIdentity();
      const b = nextIdentity();
      const fresh = await mkExpert('e2e-rg-专家乙', companyAId, a.phone, a.idNumber);
      const bound = await mkExpert('e2e-rg-专家丙', companyAId, b.phone, b.idNumber);
      await bindExpert(archivedProjectId, bound.id, 'e2e-rg-专家丙', 'confirmed');

      const res = await clearRoster([fresh.id, bound.id]);
      expect(res.status).toBe(409);
      expect(res.body?.code).toBe('EXPERT_HAS_REVIEW_HISTORY');
      // 点名的只有上过项目的那一个；整单拒绝，没上过项目的那一个也不删
      expect(res.body?.error).toContain('e2e-rg-专家丙');
      expect(res.body?.error).not.toContain('e2e-rg-专家乙');
      for (const id of [fresh.id, bound.id]) {
        expect(await prisma.user.findUnique({ where: { id }, select: { id: true } })).not.toBeNull();
      }
      expect(await prisma.bidExpert.count({ where: { userId: bound.id } })).toBe(1);
    });

    it('只有 declined 工作位 → 清空成功，工作位行随账号一起没了', async () => {
      const { phone, idNumber } = nextIdentity();
      const expert = await mkExpert('e2e-rg-专家丁', companyAId, phone, idNumber);
      await bindExpert(projectAId, expert.id, 'e2e-rg-专家丁', 'declined');

      const res = await clearRoster([expert.id]);
      expect([200, 201]).toContain(res.status);
      expect(res.body?.clearedExperts).toBe(1);
      expect(await prisma.user.findUnique({ where: { id: expert.id }, select: { id: true } })).toBeNull();
      expect(await prisma.bidExpert.count({ where: { userId: expert.id } })).toBe(0);
    });

    /**
     * 三个批准事务都是「先占申请行、再改账号」；清空名单原先先删账号行、再级联到申请行——两边各持一半互相等死
     * （数据库判成死锁、回滚清名单这一边，管理员看到 500）。现在清名单先删本人提的改密、资料变更申请，
     * 先断「匹配到本人」的忘记密码申请，再删账号行（清单与顺序同删账号；2026-12-16 评审遗留小项）。
     */
    let resetSeq = 0;
    /** 三种申请各一行取法；改密、资料变更没有「匹配到本人」这一列，取回来是整行（类型上允许缺这一列） */
    const APPROVAL_LOCKS: Array<{
      kind: string; tag: string; table: string;
      approvePath: (id: string) => string;
      mkRequest: (userId: string) => Promise<{ id: string }>;
      row: (id: string) => Promise<{ status: string; matchedUserId?: string | null } | null>;
    }> = [
      {
        kind: '改密', tag: 'change', table: 'PasswordChangeRequest',
        approvePath: (id: string) => `/api/auth/admin/password-change-requests/${id}/approve`,
        mkRequest: (userId: string) => prisma.passwordChangeRequest.create({ data: { userId, requestedPasswordHash: hashSync(PASSWORD, 10) }, select: { id: true } }),
        row: (id: string) => prisma.passwordChangeRequest.findUnique({ where: { id } }),
      },
      {
        kind: '资料变更', tag: 'profile', table: 'ProfileChangeRequest',
        approvePath: (id: string) => `/api/auth/admin/profile-change-requests/${id}/approve`,
        mkRequest: (userId: string) => prisma.profileChangeRequest.create({ data: { userId, payload: { displayName: 'e2e-rg-批准中' } }, select: { id: true } }),
        row: (id: string) => prisma.profileChangeRequest.findUnique({ where: { id } }),
      },
      {
        kind: '忘记密码', tag: 'reset', table: 'PasswordResetRequest',
        approvePath: (id: string) => `/api/auth/admin/password-reset-requests/${id}/approve`,
        // 管理端批准口只看「匹配到内部账号、带着新口令、待审」——直接建行，不走发码（发码口每分钟每 IP 限 5 次）
        mkRequest: (userId: string) => prisma.passwordResetRequest.create({
          data: {
            requestedUsername: `${PREFIX}重置-${(resetSeq += 1)}`, applicantName: 'e2e-rg-申请人', applicantContact: 'e2e-rg',
            matchedUserId: userId, requestedPasswordHash: hashSync(PASSWORD, 10),
          },
          select: { id: true },
        }),
        row: (id: string) => prisma.passwordResetRequest.findUnique({ where: { id } }),
      },
    ];

    it.each(APPROVAL_LOCKS)('批准$kind停在「占了申请行、还没改账号」时清空这个专家：不互相等死，清空照常成功', async (r) => {
      const { phone, idNumber } = nextIdentity();
      const expert = await mkExpert(`e2e-rg-清名单-${r.tag}`, companyAId, phone, idNumber);
      const req = await r.mkRequest(expert.id);
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let locked = () => {};
      const lockedP = new Promise<void>((resolve) => { locked = resolve; });
      // 模拟一个停在两步之间的批准事务（与三个批准事务同一个加锁顺序：先占申请行，再改账号）
      const approving = prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "${r.table}" SET "status" = 'APPROVED' WHERE "id" = $1`, req.id);
        locked(); // 申请行占住了，告诉外面可以清名单
        await gate; // 等外面发话，再走第二步
        await tx.user.update({ where: { id: expert.id }, data: { displayName: 'e2e-rg-批准中' } });
      }, { timeout: 15000 });
      approving.catch(() => undefined); // 后面等不到锁而抛错时，别让它成了没人接的拒绝

      await lockedP;
      const clearing = clearRoster([expert.id]).then((res) => res); // 接上 then 请求才发得出去
      try {
        await eventually(lockWaits, (n) => n >= 1, '清空名单在等锁');
      } finally {
        release();
      }
      await approving;
      const res = await clearing;

      expect([200, 201]).toContain(res.status);
      expect(res.body?.clearedExperts).toBe(1);
      expect(await prisma.user.findUnique({ where: { id: expert.id } })).toBeNull();
      // 改密、资料变更申请随账号一起没了；忘记密码申请留着（留痕），「匹配到本人」的链断开
      if (r.tag === 'reset') expect(await r.row(req.id)).toMatchObject({ status: 'APPROVED', matchedUserId: null });
      else expect(await r.row(req.id)).toBeNull();
    }, 20000);

    it.each(APPROVAL_LOCKS)('护栏：同一专家「批准$kind」与「清空名单」同刻到达，连来 3 轮——两边都不回 500，终态自洽', async (r) => {
      for (let round = 0; round < 3; round += 1) {
        const { phone, idNumber } = nextIdentity();
        const expert = await mkExpert(`e2e-rg-清名单竞速-${r.tag}-${round}`, companyAId, phone, idNumber);
        const req = await r.mkRequest(expert.id);
        const [approved, cleared] = await Promise.all([post(adminCookie, r.approvePath(req.id), {}), clearRoster([expert.id])]);
        // 谁先谁后都行：批准可能是 201（先到）、400 已处理或没匹配到账号、404（申请或账号没了）；清名单最后总是成功
        expect([201, 400, 404]).toContain(approved.status);
        expect([200, 201]).toContain(cleared.status);
        expect(await prisma.user.findUnique({ where: { id: expert.id } })).toBeNull();
        if (r.tag === 'reset') expect((await r.row(req.id))?.matchedUserId ?? null).toBeNull();
        else expect(await r.row(req.id)).toBeNull();
      }
    }, 30000);
  });

  describe('批量画像', () => {
    it('他公司员工 → 403', async () => {
      const { phone, idNumber } = nextIdentity();
      const inRoster = await mkExpert('e2e-rg-他公司项目的名单内', companyAId, phone, idNumber);
      await bindExpert(projectAId, inRoster.id, 'e2e-rg-他公司项目的名单内', 'confirmed');

      const res = await post(staffBCookie, '/api/expert-admin/extract/profiles', { projectId: projectAId, userIds: [inRoster.id] });
      expect(res.status).toBe(403);
      expect(res.body?.code).toBe('COMPANY_SCOPE_FORBIDDEN');
    });

    it('本公司员工一次要三种人 → 逐人判', async () => {
      const a = nextIdentity();
      const b = nextIdentity();
      const c = nextIdentity();
      // 名单内那一位绑在项目甲上、人却属乙公司——给明文只因为「在本项目名单内」
      const inRoster = await mkExpert('e2e-rg-名单内', companyBId, a.phone, a.idNumber);
      await bindExpert(projectAId, inRoster.id, 'e2e-rg-名单内', 'confirmed');
      const sameCompany = await mkExpert('e2e-rg-本公司名单外', companyAId, b.phone, b.idNumber);
      const otherCompany = await mkExpert('e2e-rg-他公司名单外', companyBId, c.phone, c.idNumber);

      const res = await post(staffACookie, '/api/expert-admin/extract/profiles', {
        projectId: projectAId, userIds: [inRoster.id, sameCompany.id, otherCompany.id],
      });
      expect([200, 201]).toContain(res.status);
      const items: Array<Record<string, unknown>> = res.body?.items ?? [];
      expect(items.map((it) => it.userId).sort()).toEqual([inRoster.id, sameCompany.id, otherCompany.id].sort());
      const byId = new Map(items.map((it) => [it.userId, it]));
      expect(byId.get(inRoster.id)?.phone).toBe(a.phone);
      expect(byId.get(sameCompany.id)?.phone).toBe(b.phone);
      // 他公司、名单外：前 3 后 4 的掩码，末 4 位对得上明文
      const masked = byId.get(otherCompany.id)?.phone;
      expect(masked).toMatch(/^139\*{4}\d{4}$/);
      expect(String(masked).slice(-4)).toBe(c.phone.slice(-4));
      // 给掩码的那一位，其余指标照常有值
      for (const id of [inRoster.id, sameCompany.id, otherCompany.id]) {
        expect(byId.get(id)).toEqual(expect.objectContaining({
          specialty: expect.any(String), pastProjects: expect.any(Number), matchScore: expect.any(Number),
        }));
      }
      // 明文的两位各留一条痕；掩码的那位不留
      const logs = await prisma.sensitiveAccessLog.findMany({
        where: { entity: 'ExpertProfile', field: 'phone', actorUserId: staffAId },
      });
      expect(logs).toHaveLength(2);
      expect(logs.map((l) => l.targetId).sort()).toEqual([inRoster.id, sameCompany.id].sort());
      expect(logs.every((l) => !!l.ip)).toBe(true);
    });

    it('不带 projectId → 400 PROJECT_ID_REQUIRED', async () => {
      const res = await post(staffACookie, '/api/expert-admin/extract/profiles', { userIds: [] });
      expect(res.status).toBe(400);
      expect(res.body?.code).toBe('PROJECT_ID_REQUIRED');
    });

    it('projectId 不存在 → 404', async () => {
      const { phone, idNumber } = nextIdentity();
      const expert = await mkExpert('e2e-rg-查项目用', companyAId, phone, idNumber);
      const res = await post(staffACookie, '/api/expert-admin/extract/profiles', { projectId: 'no-such-project', userIds: [expert.id] });
      expect(res.status).toBe(404);
    });

    it('projectId 用数组形式（公司闸判断不了的类型）→ 400，没有画像、不留痕', async () => {
      const { phone, idNumber } = nextIdentity();
      const inRoster = await mkExpert('e2e-rg-数组形式用', companyAId, phone, idNumber);
      await bindExpert(projectAId, inRoster.id, 'e2e-rg-数组形式用', 'confirmed');
      const where = { entity: 'ExpertProfile', field: 'phone', targetId: inRoster.id } as const;
      const logsBefore = await prisma.sensitiveAccessLog.count({ where });

      // 乙公司的员工，把甲公司项目包在数组里——文本形式会被公司闸挡成 403（见上一条）
      const res = await post(staffBCookie, '/api/expert-admin/extract/profiles', { projectId: [projectAId], userIds: [inRoster.id] });
      expect(res.status).toBe(400);
      expect(res.body?.code).toBe('VALIDATION_ERROR');
      expect(res.body?.error).toBe('项目编号应为文本');
      expect(res.body?.items).toBeUndefined();
      expect(await prisma.sensitiveAccessLog.count({ where })).toBe(logsBefore);
    });
  });

  describe('录入必须带身份证号', () => {
    it('不带键、带 null、纯空格 → 都是 400，账号没建', async () => {
      const base = { displayName: 'e2e-rg-无证号', specialty: '水利工程', companyId: companyAId };
      const res1 = await post(adminCookie, '/api/expert-admin', base);
      const res2 = await post(adminCookie, '/api/expert-admin', { ...base, idNumber: null });
      const res3 = await post(adminCookie, '/api/expert-admin', { ...base, idNumber: '   ' });
      expect([res1.status, res2.status, res3.status]).toEqual([400, 400, 400]);
      // 给人看的那一句：只有一句，不说字段名
      for (const res of [res1, res2, res3]) expect(res.body?.error).toBe('请填写身份证号');
      expect(await prisma.user.count({ where: { username: 'e2e-rg-无证号' } })).toBe(0);
    });

    it('格式不对 → 400', async () => {
      const base = { displayName: 'e2e-rg-格式错', specialty: '水利工程', companyId: companyAId };
      for (const bad of ['12345', 'abcdefghabcdefghab']) {
        const res = await post(adminCookie, '/api/expert-admin', { ...base, idNumber: bad });
        expect(res.status).toBe(400);
        expect(res.body?.error).toBe('身份证号格式不正确，应为 15 位数字或 18 位（末位可为 X）');
      }
      expect(await prisma.user.count({ where: { username: 'e2e-rg-格式错' } })).toBe(0);
    });

    it('证号首尾带空格 → 201，口令等于身份证号', async () => {
      const res = await post(adminCookie, '/api/expert-admin', {
        displayName: 'e2e-rg-带空格', specialty: '水利工程', companyId: companyAId, idNumber: ' 99000019900101001X ',
      });
      expect(res.status).toBe(201);
      const user = await prisma.user.findFirst({
        where: { username: 'e2e-rg-带空格', role: 'bid_expert' },
        select: { id: true, passwordHash: true, expertProfile: { select: { idNumber: true } } },
      });
      expect(user).not.toBeNull();
      expect(user?.passwordHash).toBeTruthy();
      expect(compareSync('99000019900101001X', user!.passwordHash!)).toBe(true);
      // 档案里的证号：落库是密文，拆封后是去掉首尾空格的值
      expect(user?.expertProfile?.idNumber).toBeTruthy();
      expect(openPii(user!.expertProfile?.idNumber)).toBe('99000019900101001X');
    });
  });

  describe('CSV 导入缺证号行不入库', () => {
    it('三行：缺证号、格式不对、合法 → 只入一行，前两行跳过并写明原因', async () => {
      const res = await post(adminCookie, '/api/expert-admin/import-csv', {
        rows: [
          { 姓名: 'e2e-rg-CSV缺证号', 专业领域: '水利工程' },
          { 姓名: 'e2e-rg-CSV格式错', 专业领域: '水利工程', 身份证号: '12345' },
          { 姓名: 'e2e-rg-CSV合法', 专业领域: '水利工程', 身份证号: '990000199001010036' },
        ],
      });
      expect(res.status).toBe(201);
      expect(res.body?.imported).toBe(1);
      expect(res.body?.skipped).toBe(2);
      expect(res.body?.results?.[0]).toEqual(expect.objectContaining({ 姓名: 'e2e-rg-CSV缺证号', 状态: '跳过', 原因: '缺少身份证号' }));
      expect(res.body?.results?.[1]?.状态).toBe('跳过');
      expect(res.body?.results?.[1]?.原因).toContain('身份证号格式不正确');
      expect(await prisma.user.count({ where: { username: { in: ['e2e-rg-CSV缺证号', 'e2e-rg-CSV格式错'] } } })).toBe(0);
      // 合法那行建了号，口令等于证号
      const ok = await prisma.user.findFirst({ where: { username: 'e2e-rg-CSV合法', role: 'bid_expert' }, select: { passwordHash: true } });
      expect(ok?.passwordHash).toBeTruthy();
      expect(compareSync('990000199001010036', ok!.passwordHash!)).toBe(true);
    });

    it('整表没有身份证号列 → 全部跳过，不建公司也不建账号', async () => {
      const units = ['E2E-RG-外部单位一', 'E2E-RG-外部单位二'];
      const res = await post(adminCookie, '/api/expert-admin/import-csv', {
        rows: [
          { 姓名: 'e2e-rg-整表缺证号一', 专业领域: '水利工程', 工作单位: units[0] },
          { 姓名: 'e2e-rg-整表缺证号二', 专业领域: '水利工程', 工作单位: units[1] },
        ],
      });
      expect(res.body?.imported).toBe(0);
      expect(res.body?.skipped).toBe(2);
      // 单位名不在主数据也不在集团名单——必跳过的行不该把单位名带进「指定归属」面板
      expect(res.body?.needMapping).toBeUndefined();
      expect(await prisma.user.count({ where: { username: { startsWith: 'e2e-rg-整表缺证号' } } })).toBe(0);
      expect(await prisma.company.count({ where: { name: { in: units } } })).toBe(0);
    });
  });
});
