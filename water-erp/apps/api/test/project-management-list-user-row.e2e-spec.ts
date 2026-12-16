/**
 * 项目列表不整行带出创建人与终止人的账号（2026-11-23 审计 N4-1，设计稿 3.7 的验收条）。
 *
 * 只能在隔离 e2e 环境跑：本用例真实建两个项目、直接给其中一个落终止人，收尾按标题删掉。
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

const MARK = `E2E列表账号列${Date.now()}-`;
const HDR = (cookie: string[]) => ({ Cookie: cookie, 'X-Portal': 'web' });
/** 账号行里不该离开服务端的列。写成「键位」的样子：出现在的响应键里就是外泄（全局带 g，取全部命中） */
const PRIVATE_KEY = /"(passwordHash|passwordVault|passwordChangedAt|webSessionId|sessionMeta|phoneIdx)"\s*:/g;
const base = (title: string) => ({
  requesterName: '张三', requesterDepartment: '采购中心', procurementTitle: title,
  procurementMethod: '询比采购', procurementCategory: '货物', procurementOrganizationForm: '自行采购',
  budgetAmount: 1, isAnnualBudget: false, projectReason: '审计 N4-1 验收', supplierRequirements: '无',
  hasProcurementDemand: false,
});

/** 建项目类护栏（样板：project-management-attachment-registration.e2e-spec.ts）：必须在启动应用之前判 */
async function assertWillConnectToE2eDatabase(): Promise<void> {
  const probe = new PrismaClient();
  try {
    const rows = await probe.$queryRawUnsafe<{ db: string }[]>('SELECT current_database() AS db');
    const db = rows[0]?.db ?? '';
    const isolated = db === 'water_erp_e2e' || /^water_erp_e2e_[a-z0-9]+$/.test(db);
    if (process.env.CI !== 'true' && !isolated) {
      throw new Error(`本用例会真实建项目，只允许在隔离 e2e 库上跑；当前进程会连到「${db || '无法确定'}」，已在启动应用之前中止`);
    }
  } finally {
    await probe.$disconnect();
  }
}

async function loginAs(app: INestApplication, username: string, password: string): Promise<string[]> {
  const res = await request(app.getHttpServer()).post('/api/auth/login').set('X-Portal', 'web').send({ username, password });
  expect(res.status).toBe(200);
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

/** 登录 cookie 里令牌的主体（账号 id） */
function subjectOf(cookie: string[]): string {
  const token = (cookie.find((c) => c.startsWith('token_web=')) ?? '').split(';')[0].slice('token_web='.length);
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8')).sub as string;
}

type Role = 'staff' | 'leader' | 'admin';
type Cols = { id: string; displayName: string | null; username: string };

describe('项目列表不外带账号整行 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookies: Record<Role, string[]>;
  let staffCols: Cols;
  let adminCols: Cols;
  let staffName: string;
  let adminName: string;
  let activeId: string;
  let terminatedId: string;

  beforeAll(async () => {
    await assertWillConnectToE2eDatabase();
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    cookies = {
      staff: await loginAs(app, 'Swhi-CGZX-05', 'Swhi-CGZX-05@2026'),
      leader: await loginAs(app, 'Swhi-CGZX-01', 'Swhi-CGZX-01@2026'),
      admin: await loginAs(app, 'Swhi-CGZX-admin', 'Swhi-CGZX-admin@2026'),
    };
    staffCols = await prisma.user.findUniqueOrThrow({ where: { id: subjectOf(cookies.staff) }, select: { id: true, displayName: true, username: true } });
    adminCols = await prisma.user.findUniqueOrThrow({ where: { id: subjectOf(cookies.admin) }, select: { id: true, displayName: true, username: true } });
    staffName = staffCols.displayName || staffCols.username;
    adminName = adminCols.displayName || adminCols.username;

    const create = (title: string) =>
      request(app.getHttpServer()).post('/api/project-management').set(HDR(cookies.staff)).send(base(`${MARK}${title}`)).expect(201);
    activeId = (await create('在办')).body.id;
    terminatedId = (await create('已终止')).body.id;
    // 终止人只认这一列；怎么置上的与列表读端无关——直接落列，不触发终止联动
    await prisma.projectManagementItem.update({ where: { id: terminatedId }, data: { terminatedById: adminCols.id } });
  });

  afterAll(async () => {
    try {
      if (prisma) await prisma.projectManagementItem.deleteMany({ where: { title: { contains: MARK } } }).catch(() => {});
    } finally {
      if (app) await app.close();
    }
  });

  /** 以该角色读一次列表：整份响应里不许出现账号的敏感列，再取出夹具两行 */
  const listFixtureRows = async (role: Role) => {
    const res = await request(app.getHttpServer()).get('/api/project-management').set(HDR(cookies[role])).expect(200);
    // 列出命中的键，不直接断言整份响应——失败时整份响应会被截断，看不出是哪一列出来了
    const leaked = [...new Set(res.text.match(PRIVATE_KEY) ?? [])];
    expect(leaked).toEqual([]);
    const byId = new Map<string, Record<string, any>>(res.body.map((row: Record<string, any>) => [row.id, row]));
    const active = byId.get(activeId);
    const terminated = byId.get(terminatedId);
    if (!active || !terminated) throw new Error(`${role} 的列表里没有找到夹具两行（三个种子账号应同属一家公司）`);
    return { active, terminated };
  };

  it('对照：夹具用到的两个账号在库里带着密码哈希与活动会话——修复前这些列出得来', async () => {
    for (const id of [staffCols.id, adminCols.id]) {
      const row = await prisma.user.findUniqueOrThrow({ where: { id }, select: { passwordHash: true, webSessionId: true } });
      expect(row.passwordHash).toEqual(expect.any(String));
      expect(row.webSessionId).toEqual(expect.any(String));
    }
  });

  it.each<[Role]>([['staff'], ['leader'], ['admin']])('%s 读项目列表：创建人、终止人只有编号、显示名、账号名三列', async (role) => {
    const { active, terminated } = await listFixtureRows(role);

    expect(active).toMatchObject({
      createdById: staffCols.id, createdBy: staffCols, terminatedBy: null, createdByName: staffName, terminatedByName: null,
    });
    expect(Object.keys(active.createdBy).sort()).toEqual(['displayName', 'id', 'username']);
    expect(terminated).toMatchObject({
      createdById: staffCols.id, createdBy: staffCols, terminatedById: adminCols.id,
      terminatedBy: adminCols, createdByName: staffName, terminatedByName: adminName,
    });
    expect(Object.keys(terminated.terminatedBy).sort()).toEqual(['displayName', 'id', 'username']);
  });
});
