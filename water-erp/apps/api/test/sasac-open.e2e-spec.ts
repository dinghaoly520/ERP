// 国资监管数据提取接口 e2e（2026-11-30 spec §8）：发布 → 无签名 401 → 生成凭证 → 带签名提取一致
// → 版本列表 → 未发布范围 404 → 提取记录。自建 admin 账号（不踢在线用户）；凭证先备份后还原
// （createCredential 会清空旧钥——不能动开发者本机已生成的凭证）。
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { createHmac } from 'node:crypto';
import { hashSync } from 'bcryptjs';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

async function loginAs(app: INestApplication, username: string, password: string): Promise<string[]> {
  const res = await request(app.getHttpServer()).post('/api/auth/login').set('X-Portal', 'web').send({ username, password });
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

describe('国资监管数据提取接口 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  const ts = Date.now();
  const startedAt = new Date(ts); // 访问日志清理窗口起点：只清本轮写入的行
  const ADMIN = `e2e-sasac-admin-${ts}`;
  const PASSWORD = `E2e!sasac-${ts}`;
  const SCOPE = `e2e-sasac-scope-${ts}`;
  const NONE_SCOPE = `e2e-sasac-none-${ts}`;
  let credentialBackup: Array<{ id: string; appKey: string; appSecretEnc: string; createdAt: Date; createdBy: string | null; lastUsedAt: Date | null }> = [];
  let backupCaptured = false; // 备份查询真正成功才置 true——afterAll 只在此时才允许动凭证表
  let appKey = '';
  let appSecret = '';

  const project = {
    name: `E2E-SASAC-钻机采购`, purchaserName: '四川水发建设有限公司', purchaserCode: '915101002068004920',
    contact: '张三', category: '货物', method: '询比采购', publishForm: '公告公示',
    budgetAmount: 1000000, awardAmount: 900000, procurementDate: '2026-11-01', awardDate: '2026-11-20',
    centralized: '是', salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无',
    wonSupplierName: '某公司', wonSupplierCode: '915100000000000001', stage: '合同',
    id: 'internal-id-must-be-stripped', archived: true, steps: [],
  };
  const body = (extra: Record<string, unknown> = {}) => ({ companyId: SCOPE, projects: [project], suppliers: [], orgTree: [], ...extra });
  const signed = (path: string) => {
    const t = String(Date.now());
    return { 'X-App-Key': appKey, 'X-Timestamp': t, 'X-Sign': createHmac('sha256', appSecret).update(`GET\n${path}\n${t}`).digest('hex') };
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    // 凭证备份是 beforeAll 的首条 DB 语句：之后的任何失败（建用户/登录抛错）都已持有备份，
    // afterAll 的还原才有的可还；备份未取到则绝不动凭证表
    credentialBackup = await prisma.sasacOpenCredential.findMany();
    backupCaptured = true;
    await prisma.user.create({ data: { username: ADMIN, role: 'admin', isActive: true, passwordHash: hashSync(PASSWORD, 10), displayName: 'e2e-国资监管' } });
    cookie = await loginAs(app, ADMIN, PASSWORD);
  }, 60_000);

  afterAll(async () => {
    try {
      await prisma.sasacPublishedSnapshot.deleteMany({ where: { scopeKey: { in: [SCOPE, NONE_SCOPE] } } });
      // 无签名请求的日志行 appKey 为空串，且开发者本机手工调试留下的行同样 appKey=''——
      // 不能按 appKey='' 全删，只清本轮时间窗内、appKey 命中本次凭证或空串的行
      await prisma.sasacOpenAccessLog.deleteMany({ where: { appKey: { in: [appKey, ''] }, createdAt: { gte: startedAt } } });
      await prisma.user.deleteMany({ where: { username: ADMIN } }).catch(() => undefined);
    } finally {
      try {
        // 凭证还原不依赖上面清理是否成功；只在备份确实取到时执行——否则只删不还等于清空开发者凭证
        if (backupCaptured) {
          await prisma.sasacOpenCredential.deleteMany({});
          if (credentialBackup.length > 0) await prisma.sasacOpenCredential.createMany({ data: credentialBackup });
        }
      } finally {
        await app?.close();
      }
    }
  });

  it('无签名 → 401 SASAC_AUTH_FAILED', async () => {
    const r = await request(app.getHttpServer()).get('/api/sasac/open/v1/extract').query({ companyId: SCOPE });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('SASAC_AUTH_FAILED');
  });

  it('完备性检查 → 未确认 400 SASAC_INCOMPLETE → 确认后发布 v1，再发布 v2', async () => {
    const check = await request(app.getHttpServer()).post('/api/sasac/publish/check').set('Cookie', cookie).set('X-Portal', 'web').send(body());
    expect(check.status).toBe(201);
    expect(check.body).toMatchObject({ incompleteCount: 0, counts: { projects: 1, suppliers: 0, orgTree: 0 } });

    const denied = await request(app.getHttpServer()).post('/api/sasac/publish').set('Cookie', cookie).set('X-Portal', 'web').send(body({ projects: [{ ...project, awardDate: '' }] }));
    expect(denied.status).toBe(400);
    expect(denied.body.code).toBe('SASAC_INCOMPLETE');

    const v1 = await request(app.getHttpServer()).post('/api/sasac/publish').set('Cookie', cookie).set('X-Portal', 'web').send(body());
    expect(v1.status).toBe(201);
    expect(v1.body).toMatchObject({ version: 1, incompleteCount: 0 });
    const v2 = await request(app.getHttpServer()).post('/api/sasac/publish').set('Cookie', cookie).set('X-Portal', 'web').send(body({ confirmIncomplete: true }));
    expect(v2.body.version).toBe(2);
  });

  it('未登录不得调用发布端点', async () => {
    const r = await request(app.getHttpServer()).post('/api/sasac/publish/check').send(body());
    expect(r.status).toBe(401);
  });

  it('发布人快照取显示名（非登录用户名）；latest 的行数统计来自快照计数列', async () => {
    const r = await request(app.getHttpServer()).get('/api/sasac/publish/latest').query({ companyId: SCOPE }).set('Cookie', cookie).set('X-Portal', 'web');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ version: 2, publishedByName: 'e2e-国资监管', incompleteCount: 0, counts: { projects: 1, suppliers: 0, orgTree: 0 } });
    expect(r.body.publishedByName).not.toBe(ADMIN);
    // 库中计数列与 JSON 行数一致（版本列表 / latest 读列，extract 读 JSON——两条路径同值）
    const row = await prisma.sasacPublishedSnapshot.findFirst({ where: { scopeKey: SCOPE, version: 2 } });
    expect(row).toMatchObject({ publishedByName: 'e2e-国资监管', projectCount: 1, supplierCount: 0, orgTreeCount: 0 });
    expect(row!.projects).toHaveLength(1);
  });

  it('生成凭证 → 带签名提取：版本 2、行数一致、恰好 19 列、内部字段已剥除', async () => {
    const c = await request(app.getHttpServer()).post('/api/sasac/credential').set('Cookie', cookie).set('X-Portal', 'web').send();
    expect(c.status).toBe(201);
    appKey = c.body.appKey;
    appSecret = c.body.appSecret;

    const r = await request(app.getHttpServer()).get('/api/sasac/open/v1/extract').query({ companyId: SCOPE }).set(signed('/api/sasac/open/v1/extract'));
    expect(r.status).toBe(200);
    expect(r.body.version).toBe(2);
    expect(r.body.projects).toHaveLength(1);
    expect(r.body.projects[0].name).toBe(project.name);
    // 恰好 spec §5.2 的 19 列（排序后键数组全等）：无 id / archived / steps 内部字段，亦无漏列
    expect(Object.keys(r.body.projects[0]).sort()).toEqual([
      'awardAmount', 'awardDate', 'budgetAmount', 'category', 'centralized', 'contact', 'method', 'name',
      'procurementDate', 'publicityPeriodNote', 'publicityPeriodOk', 'publishForm', 'purchaserCode', 'purchaserName',
      'salePeriodNote', 'salePeriodOk', 'stage', 'wonSupplierCode', 'wonSupplierName',
    ]);
    expect(Object.keys(r.body.projects[0])).toHaveLength(19);
    expect(r.body.projects[0].awardAmount).toBe(900000);
    expect(r.body).not.toHaveProperty('incompleteCount');
  });

  it('签名错误 → 401；版本列表 → 两版；未发布范围 → 404 SASAC_NOT_PUBLISHED', async () => {
    const bad = await request(app.getHttpServer()).get('/api/sasac/open/v1/extract').query({ companyId: SCOPE })
      .set({ 'X-App-Key': appKey, 'X-Timestamp': String(Date.now()), 'X-Sign': '0'.repeat(64) });
    expect(bad.status).toBe(401);

    const list = await request(app.getHttpServer()).get('/api/sasac/open/v1/versions').query({ companyId: SCOPE }).set(signed('/api/sasac/open/v1/versions'));
    expect(list.status).toBe(200);
    expect(list.body.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);

    const none = await request(app.getHttpServer()).get('/api/sasac/open/v1/extract').query({ companyId: NONE_SCOPE }).set(signed('/api/sasac/open/v1/extract'));
    expect(none.status).toBe(404);
    expect(none.body.code).toBe('SASAC_NOT_PUBLISHED');
  });

  it('水利厅是独立接口（sasac/open/shuili/v1）：独立凭证——国资委钥匙打不开；发布三张表后带签名可取；版本序列互不影响', async () => {
    const shuiliProject = { id: 'sp1', groupName: '集团', groupCode: '91510000MA68PD9A66', name: '水利厅项目', projectCode: 'MA68PD9A662068004920M020001', purchaserName: '单位', purchaserCode: '915101002068004920', contact: '张三', purchaserPhone: '13800000000', budgetAmount: 1, category: '货物', method: '询比采购', publishForm: '公开', isExternal: '是', centralized: '否', dataDate: '2026-12-31' };
    const shuiliProcess = { id: 'sq1', projectCode: 'MA68PD9A662068004920M020001', phase: '已开标', phaseTime: '2026-12-01', unclosed: '否', procurementDate: '2026-11-01', salePeriodOk: '是', publicityPeriodOk: '', awardAmount: null, awardDate: null, wonSupplierCodes: '', bidSupplierCodes: '', contractCode: '', dataDate: '2026-12-31' };
    const shuiliBody = { profile: 'SHUILI', companyId: SCOPE, projects: [], suppliers: [], orgTree: [], shuiliProjects: [shuiliProject], shuiliProcess: [shuiliProcess], shuiliSuppliers: [] };
    const check = await request(app.getHttpServer()).post('/api/sasac/publish/check').set('Cookie', cookie).set('X-Portal', 'web').send(shuiliBody);
    expect(check.status).toBe(201);
    expect(check.body).toMatchObject({ incompleteCount: 0, counts: { shuiliProjects: 1, shuiliProcess: 1, shuiliSuppliers: 0 } });
    const pub = await request(app.getHttpServer()).post('/api/sasac/publish').set('Cookie', cookie).set('X-Portal', 'web').send(shuiliBody);
    expect(pub.status).toBe(201);
    expect(pub.body).toMatchObject({ version: 1 }); // 水利厅版本序列独立：国资委已是 v2，这里仍从 v1 起

    const shuiliPath = '/api/sasac/open/shuili/v1/extract';
    // 国资委凭证（appKey/appSecret）打不开水利厅接口
    const wrongKey = await request(app.getHttpServer()).get(shuiliPath).query({ companyId: SCOPE }).set(signed(shuiliPath));
    expect(wrongKey.status).toBe(401);
    expect(wrongKey.body.code).toBe('SASAC_AUTH_FAILED');
    // 水利厅自己的凭证
    const cred = await request(app.getHttpServer()).post('/api/sasac/credential?profile=SHUILI').set('Cookie', cookie).set('X-Portal', 'web').send();
    expect(cred.status).toBe(201);
    const signWith = (secret: string, path: string) => {
      const t = String(Date.now());
      return { 'X-App-Key': cred.body.appKey, 'X-Timestamp': t, 'X-Sign': createHmac('sha256', secret).update(`GET\n${path}\n${t}`).digest('hex') };
    };
    const r = await request(app.getHttpServer()).get(shuiliPath).query({ companyId: SCOPE }).set(signWith(cred.body.appSecret, shuiliPath));
    expect(r.status).toBe(200);
    expect(r.body.version).toBe(1);
    expect(r.body.shuiliProjects[0]).toMatchObject({ category: 'M02', method: 'M03', publishForm: 'M01', isExternal: 'Y', centralized: 'N' });
    expect(r.body.shuiliProcess[0]).toMatchObject({ phase: '6', unclosed: 'N' });
    expect(r.body).not.toHaveProperty('projects');
    // 国资委凭证仍打国资委接口（v2），两边互不串
    const sasac = await request(app.getHttpServer()).get('/api/sasac/open/v1/extract').query({ companyId: SCOPE }).set(signed('/api/sasac/open/v1/extract'));
    expect(sasac.body.version).toBe(2);
    expect(sasac.body).toHaveProperty('projects');
    const list = await request(app.getHttpServer()).get('/api/sasac/open/shuili/v1/versions').query({ companyId: SCOPE }).set(signWith(cred.body.appSecret, '/api/sasac/open/shuili/v1/versions'));
    expect(list.body.versions.map((v: { version: number }) => v.version)).toEqual([1]);
    // 提取记录按口径分
    const logs = await request(app.getHttpServer()).get('/api/sasac/access-logs?profile=SHUILI').set('Cookie', cookie).set('X-Portal', 'web');
    expect(logs.body.some((l: { statusCode: number }) => l.statusCode === 200)).toBe(true);
    const logsSasac = await request(app.getHttpServer()).get('/api/sasac/access-logs').set('Cookie', cookie).set('X-Portal', 'web');
    expect(logsSasac.body.every((l: { path: string }) => !l.path.includes('/shuili/'))).toBe(true);
  });

  it('接口文档（对接信息步骤阅读/下载）：admin 可取原文且含水利厅独立接口；未登录 401', async () => {
    const r = await request(app.getHttpServer()).get('/api/sasac/interface-doc').set('Cookie', cookie).set('X-Portal', 'web');
    expect(r.status).toBe(200);
    expect(r.body.filename).toBe('国资监管数据提取接口说明-V1.0.md');
    expect(r.body.markdown).toContain('/api/sasac/open/shuili/v1');
    const anon = await request(app.getHttpServer()).get('/api/sasac/interface-doc');
    expect(anon.status).toBe(401);
  });

  it('提取记录含本次成功与失败请求', async () => {
    const r = await request(app.getHttpServer()).get('/api/sasac/access-logs').set('Cookie', cookie).set('X-Portal', 'web');
    expect(r.status).toBe(200);
    const statuses = r.body.map((l: { statusCode: number }) => l.statusCode);
    expect(statuses).toEqual(expect.arrayContaining([200, 401, 404]));
    // 版本列表请求也记 version=最新版（rowCount=版本数），且晚于提取——须按 path 定位到提取行
    expect(r.body.find((l: { version?: number; path?: string }) => l.version === 2 && l.path === '/api/sasac/open/v1/extract')).toMatchObject({ rowCount: 1, path: '/api/sasac/open/v1/extract' });
  });
});
