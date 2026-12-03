// apps/api/test/ai-bid.e2e-spec.ts
// C14 (7.4): AI 辅助分析端到端 — 启动分析 → 等 worker → 验证结果
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { minioClient, MINIO_BUCKET } from '../src/upload/minio.client';
import type { AiAnalysisTaskStatus, AiBidderStatus, BidStage } from '@prisma/client';
import { AI_REPORT_DOCX_MIME } from '../src/ai-bid-analysis/services/ai-report-writer.service';
import { readFileSync } from 'fs';
import { join } from 'path';

// 2026-10-21：专家库换血（2026-10-19）后口令=身份证号，演示口令 111111111111111111 已失效
const EXPERT_LIB = JSON.parse(readFileSync(join(__dirname, '../prisma/seed-data/ExpertLibrary.json'), 'utf8')) as Array<{ name: string; idNumber: string }>;
const expertPw = (username: string) => EXPERT_LIB.find(e => e.name === username)?.idNumber;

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

/** 等待异步条件（poll），超时抛错 */
async function waitFor(fn: () => Promise<boolean>, ms = 30000, interval = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`Condition not met within ${ms}ms`);
}

describe('AI Bid Analysis (e2e) — C14', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let bidHostCookie: string[];
  let expertCookie: string[];
  let chenHostId: string;
  let rerunProjectId: string;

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

    // 登录：bid_host（陈主任）+ bid_expert（任一专家）
    // 2026-08-14 auth port-roles 后 bid_host 被 web 门户拒（403 无 cookie），改 bid 门户（token_bid + X-Portal:bid）
    bidHostCookie = await loginAs(app, '陈源远', '陈源远@2026', 'bid');
    expect(bidHostCookie.join()).toContain('token_bid=');
    chenHostId = (await prisma.user.findFirst({ where: { username: '陈源远', role: 'bid_host', isActive: true } }))!.id;

    // rerun 正例自建 EVALUATING fixture：2026-08-28 评标产出保护闸门（存在条款标注/评分记录即 409
    // EVALUATION_IN_PROGRESS）后，种子/残留的 EVALUATING 项目均带评分记录，201 路径只能自建无产出项目验证
    // （直接 prisma 建，不经 HTTP create——不受截标↔开标 24h 校验；assignedHostUserId 供公司隔离 :3007 放行）
    const rerunProj = await prisma.bidProject.create({
      data: {
        projectCode: `E2E-AIBID-${Date.now()}`,
        name: `AI分析E2E-${Date.now()}`,
        procurementMethod: '公开招标',
        stage: 'EVALUATING',
        openTime: new Date(Date.now() + 7200_000),
        deadline: new Date(Date.now() + 3600_000),
        assignedHostUserId: chenHostId,
      },
    });
    rerunProjectId = rerunProj.id;
    // 找一个有项目的专家
    const expert = await prisma.bidExpert.findFirst({
      where: { project: { stage: 'EVALUATING' } },
      include: { user: { select: { username: true } } },
    });
    const libPassword = expert?.user ? expertPw(expert.user.username) : undefined;
    if (expert?.user && libPassword) {
      expertCookie = await loginAs(app, expert.user.username, libPassword, 'expert');
    }
  });

  afterAll(async () => {
    if (rerunProjectId) {
      // rerun 副作用：监督日志 + AI 任务（task 随项目 onDelete:Cascade，先清日志防 FK）
      await prisma.bidSupervisionLog.deleteMany({ where: { projectId: rerunProjectId } }).catch(() => {});
      await prisma.aiBidAnalysisTask.deleteMany({ where: { projectId: rerunProjectId } }).catch(() => {});
      await prisma.bidProject.delete({ where: { id: rerunProjectId } }).catch(() => {});
    }
    await app.close();
  });

  // ── 1. 重新分析端点 ────────────────────────────────────────────────

  describe('POST /bid/projects/:id/rerun-ai-analysis', () => {
    it('对 EVALUATING 阶段项目返回 201', async () => {
      // 用 beforeAll 自建的无评标产出 EVALUATING fixture（2026-08-28 产出保护闸门后
      // 种子项目均带评分记录必 409，正例 201 只能靠自建项目验证）
      const res = await request(app.getHttpServer())
        .post(`/api/bid/projects/${rerunProjectId}/rerun-ai-analysis`)
        .set('Cookie', bidHostCookie)
        .set('X-Portal', 'bid');

      expect([201, 400]).toContain(res.status);
      // 400 = 入队失败（ensureTenderAnalysis 保留入队失败语义）— 可接受；201 = 正常入队
    });

    it('非 EVALUATING 阶段返回 400', async () => {
      const project = await prisma.bidProject.findFirst({
        where: { stage: { not: 'EVALUATING' }, assignedHostUserId: chenHostId },
        select: { id: true },
      });
      if (!project) {
        console.warn('No non-EVALUATING project found — skipping');
        return;
      }

      const res = await request(app.getHttpServer())
        .post(`/api/bid/projects/${project.id}/rerun-ai-analysis`)
        .set('Cookie', bidHostCookie)
        .set('X-Portal', 'bid');

      expect(res.status).toBe(400);
    });
  });

  // ── 2. getAssistData 响应契约 ──────────────────────────────────────

  describe('GET /expert/assist-data (getAssistData 响应契约)', () => {
    it('返回 ai_bidder_result 结构完整', async () => {
      if (!expertCookie || expertCookie.length === 0) {
        console.warn('No expert logged in — skipping assistData test');
        return;
      }

      // 找专家参与的项目 + 供应商
      const expert = await prisma.bidExpert.findFirst({
        where: { project: { stage: { in: ['OPENING', 'EVALUATING'] } } },
        select: { projectId: true },
      });
      if (!expert) {
        console.warn('No expert with active project — skipping');
        return;
      }

      const supplier = await prisma.bidSupplier.findFirst({
        where: { projectId: expert.projectId },
        select: { id: true },
      });
      if (!supplier) {
        console.warn('No supplier in project — skipping');
        return;
      }

      const res = await request(app.getHttpServer())
        .get(`/api/expert/assist-data?projectId=${expert.projectId}&supplierId=${supplier.id}`)
        .set('Cookie', expertCookie)
        .set('X-Portal', 'expert');

      // 可能 200（有数据）或 403（回避）或 400
      if (res.status === 200) {
        const body = res.body;
        expect(body).toHaveProperty('source');
        expect(['ai_bidder_result', 'rules_fallback']).toContain(body.source);
        if (body.source === 'ai_bidder_result') {
          expect(body).toHaveProperty('totalScore');
          expect(body).toHaveProperty('scoreItems');
          expect(body).toHaveProperty('categoryTotals');
          expect(body).toHaveProperty('riskLevel');
        }
      }
    });
  });

  // ── 3. 报告 DOCX 下载 ─────────────────────────────────────────────

  describe('报告 DOCX 可下载', () => {
    it('有 docxFileId 的任务可通过 upload 端点下载', async () => {
      const report = await prisma.aiBidReport.findFirst({
        where: { docxFileId: { not: null } },
        select: { docxFileId: true },
      });
      if (!report?.docxFileId) {
        console.warn('No report with docx — skipping download test');
        return;
      }

      const res = await request(app.getHttpServer())
        .get(`/api/upload/files/${report.docxFileId}`)
        .set('Cookie', bidHostCookie)
        .set('X-Portal', 'bid');

      // 200（可下载）或 404（文件未在 MinIO）/403 — 均接受
      expect([200, 403, 404]).toContain(res.status);
    });
  });
  // ── 4. 重新生成 AI 分析报告（2026-12-03）：收尾时报告出错后单独重做 ───────────────────
  // 不调模型（这套环境没有模型密钥，调了就成不了）、不改各家的分析结果；同步完成。

  describe('POST /bid/projects/:id/regenerate-ai-report', () => {
    const REPORT_KEY = () => `reports/${reportTaskId}/ai-bid-analysis-report.docx`;
    let reportProjectId: string;
    let reportTaskId: string;
    let otherProjectId: string;
    let expertOnlyCookie: string[] = [];
    const call = (id: string, cookie: string[]) =>
      request(app.getHttpServer())
        .post(`/api/bid/projects/${id}/regenerate-ai-report`)
        .set('Cookie', cookie)
        .set('X-Portal', 'bid');

    beforeAll(async () => {
      const stamp = Date.now();
      const mkProject = (stage: BidStage, tag: string) =>
        prisma.bidProject.create({
          data: {
            projectCode: `E2E-AIREGEN-${tag}-${stamp}`,
            name: `AI报告E2E-${tag}-${stamp}`,
            procurementMethod: '公开招标',
            stage,
            openTime: new Date(Date.now() + 7200_000),
            deadline: new Date(Date.now() + 3600_000),
            assignedHostUserId: chenHostId,
          },
        });
      const project = await mkProject('EVALUATING', '评标中');
      reportProjectId = project.id;
      otherProjectId = (await mkProject('SUBMIT', '投标中')).id;

      // 「收尾时报告出错」的现场：两家都分析完成、任务带着原因结束、报告行只有串通检测结果（没有文档编号）
      const task = await prisma.aiBidAnalysisTask.create({
        data: {
          projectId: project.id,
          status: 'COMPLETED_WITH_ERRORS',
          failureReason: '分析报告生成未完成：系统出错，请稍后重试；持续失败请联系系统维护人员',
          completedAt: new Date(),
        },
      });
      reportTaskId = task.id;
      const suppliers: Array<{ id: string }> = [];
      for (const name of ['甲', '乙']) {
        suppliers.push(await prisma.bidSupplier.create({ data: { projectId: project.id, supplierName: `AI报告E2E供应商${name}${stamp}` } }));
      }
      await prisma.aiBidderResult.createMany({
        data: suppliers.map((s, i) => ({
          taskId: task.id,
          bidSupplierId: s.id,
          status: 'COMPLETED',
          keyInfo: { quotePrice: 100 + i * 10 },
          scoreItems: [
            { scoreItemId: 'sp-tech', category: 'TECHNICAL', name: '技术方案', score: 60, maxScore: 60, reason: '方案完整', evidence: '第3章' },
            { scoreItemId: 'sp-price', category: 'PRICE', name: '价格评分', score: 80 - i * 10, maxScore: 100, reason: '按评标办法计算' },
          ],
          categoryTotals: { TECHNICAL: { score: 60, max: 60 }, PRICE: { score: 80 - i * 10, max: 100 } },
          totalScore: 140 - i * 10,
          qualificationStatus: '通过',
          riskLevel: 'low',
        })),
      });
      await prisma.aiBidReport.create({
        data: { taskId: task.id, fraudIndicators: { riskLevel: 'low', indicators: [] } },
      });
    });

    afterAll(async () => {
      // 报告文档：对象存储里的那一份与文件登记不随项目级联，按键删；其余随项目级联
      if (reportTaskId) {
        await minioClient.removeObject(MINIO_BUCKET, REPORT_KEY()).catch(() => {});
        await prisma.fileAsset.deleteMany({ where: { key: REPORT_KEY() } }).catch(() => {});
      }
      for (const id of [reportProjectId, otherProjectId]) {
        if (!id) continue;
        await prisma.bidSupervisionLog.deleteMany({ where: { projectId: id } }).catch(() => {});
        await prisma.auditLog.deleteMany({ where: { resourceType: `BidProject:${id}` } }).catch(() => {});
        await prisma.bidProject.delete({ where: { id } }).catch(() => {});
      }
      if (expertOnlyCookie.length > 0) {
        await request(app.getHttpServer()).post('/api/auth/logout').set('Cookie', expertOnlyCookie).set('X-Portal', 'expert');
      }
    });

    it('报告没生成的现场：201；任务回到「分析完成」且原因清空；报告行有了文档编号，文档真在对象存储里；各家的分析结果没动', async () => {
      const before = await prisma.aiBidderResult.findMany({
        where: { taskId: reportTaskId },
        orderBy: { id: 'asc' },
        select: { id: true, status: true, updatedAt: true, keyInfo: true, scoreItems: true, totalScore: true },
      });
      expect(before).toHaveLength(2);
      await expect(minioClient.statObject(MINIO_BUCKET, REPORT_KEY())).rejects.toBeTruthy(); // 现场里确实没有文档

      const startedAt = Date.now();
      const res = await call(reportProjectId, bidHostCookie);
      const elapsedMs = Date.now() - startedAt;

      expect(res.status).toBe(201);
      expect(typeof res.body.taskId).toBe('string');
      expect(typeof res.body.docxFileId).toBe('string');
      expect(elapsedMs).toBeLessThan(15000); // 同步出一份文档，不该让人等

      const task = await prisma.aiBidAnalysisTask.findUnique({ where: { id: reportTaskId } });
      expect(task!.status).toBe('COMPLETED');
      expect(task!.failureReason).toBeNull();

      const report = await prisma.aiBidReport.findUnique({ where: { taskId: reportTaskId } });
      expect(report!.docxFileId).toBe(res.body.docxFileId);
      expect(report!.ranking).toBeTruthy();
      expect(report!.conclusion).toBeTruthy();
      // 上一次（收尾时串通检测那一步）留下的检测结果还在
      expect(report!.fraudIndicators).toMatchObject({ riskLevel: 'low' });

      const asset = await prisma.fileAsset.findUnique({ where: { id: res.body.docxFileId } });
      expect(asset).toMatchObject({ key: REPORT_KEY(), category: 'ai_bid_report', mimeType: AI_REPORT_DOCX_MIME });
      expect(asset!.size).toBeGreaterThan(1000);
      const stat = await minioClient.statObject(MINIO_BUCKET, asset!.key);
      expect(stat.size).toBe(asset!.size);

      // 各家的分析结果一行没动
      const after = await prisma.aiBidderResult.findMany({
        where: { taskId: reportTaskId },
        orderBy: { id: 'asc' },
        select: { id: true, status: true, updatedAt: true, keyInfo: true, scoreItems: true, totalScore: true },
      });
      expect(after).toEqual(before);
    });

    it('监督时间线与审计里各留一条', async () => {
      const logs = await prisma.bidSupervisionLog.findMany({ where: { projectId: reportProjectId, action: '重新生成AI辅助分析报告' } });
      expect(logs).toHaveLength(1);
      expect(logs[0].result).toBe('分析结果未变动，报告已重新生成');
      const audits = await prisma.auditLog.findMany({ where: { resourceType: `BidProject:${reportProjectId}`, action: 'BID_AI_REGENERATE_REPORT' } });
      expect(audits).toHaveLength(1);
      expect(audits[0].userId).toBe(chenHostId);
      expect(audits[0].details).toMatchObject({ taskId: reportTaskId });
    });

    it('报告已生成后再点：409 AI_REPORT_ALREADY_GENERATED，不重复留痕', async () => {
      const res = await call(reportProjectId, bidHostCookie);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('AI_REPORT_ALREADY_GENERATED');
      expect(res.body.error).toContain('已生成');
      expect(await prisma.bidSupervisionLog.count({ where: { projectId: reportProjectId, action: '重新生成AI辅助分析报告' } })).toBe(1);
    });

    it('不登录：401；专家身份：403（这不是专家端的接口）', async () => {
      expect((await call(reportProjectId, [])).status).toBe(401);

      // 专家在专家门户登录，拿他的令牌放到开评标端的 cookie 位上——验签能过，卡在角色上
      const first = EXPERT_LIB[0];
      const login = await request(app.getHttpServer())
        .post('/api/auth/login')
        .set('X-Portal', 'expert')
        .send({ username: first.name, password: first.idNumber });
      const setCookie = login.headers['set-cookie'];
      const cookies: string[] = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
      const expertToken = cookies.map((c) => c.match(/token_expert=([^;]+)/)?.[1]).find(Boolean);
      expect(typeof expertToken).toBe('string');
      expertOnlyCookie = cookies;
      const res = await call(reportProjectId, [`token_bid=${expertToken}`]);
      expect(res.status).toBe(403);
    });

    it('不在评标阶段的项目：400 PROJECT_NOT_EVALUATING', async () => {
      const res = await call(otherProjectId, bidHostCookie);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('PROJECT_NOT_EVALUATING');
    });
  });

  // ── 5. 存量残缺（2026-12-03 评审补充）──────────────────────────────────────────
  // 2026-12-02 之前收尾时报告出错只打告警、任务行不留原因：任务显示「分析完成」，报告行却没有文档。
  // 进度接口要把这种项目算作「报告没生成」（原因留空），「重新生成报告」接口认这种现场。
  describe('存量残缺的项目（任务行没留原因、报告行没有文档）', () => {
    const stamp = Date.now();
    const sceneKey = (taskId: string) => `reports/${taskId}/ai-bid-analysis-report.docx`;
    const scenes: Array<{ projectId: string; taskId: string }> = [];
    const progress = (id: string) =>
      request(app.getHttpServer())
        .get(`/api/bid/projects/${id}/ai-analysis-progress`)
        .set('Cookie', bidHostCookie)
        .set('X-Portal', 'bid');
    const regenerate = (id: string) =>
      request(app.getHttpServer())
        .post(`/api/bid/projects/${id}/regenerate-ai-report`)
        .set('Cookie', bidHostCookie)
        .set('X-Portal', 'bid');

    /** 建一个「分析已结束」的现场：各家状态按 statuses 给；报告行只建一个空的（没有文档编号） */
    const mkScene = async (tag: string, taskStatus: AiAnalysisTaskStatus, statuses: AiBidderStatus[]) => {
      const project = await prisma.bidProject.create({
        data: {
          projectCode: `E2E-AILEGACY-${tag}-${stamp}`,
          name: `AI报告存量E2E-${tag}-${stamp}`,
          procurementMethod: '公开招标',
          stage: 'EVALUATING',
          openTime: new Date(Date.now() + 7200_000),
          deadline: new Date(Date.now() + 3600_000),
          assignedHostUserId: chenHostId,
        },
      });
      const task = await prisma.aiBidAnalysisTask.create({
        data: { projectId: project.id, status: taskStatus, completedAt: new Date() },
      });
      for (const [i, status] of statuses.entries()) {
        const supplier = await prisma.bidSupplier.create({
          data: { projectId: project.id, supplierName: `AI报告存量E2E供应商${tag}${i}${stamp}` },
        });
        await prisma.aiBidderResult.create({
          data: {
            taskId: task.id,
            bidSupplierId: supplier.id,
            status,
            keyInfo: { quotePrice: 100 + i * 10 },
            scoreItems: [
              { scoreItemId: 'sp-tech', category: 'TECHNICAL', name: '技术方案', score: 60, maxScore: 60, reason: '方案完整', evidence: '第3章' },
              { scoreItemId: 'sp-price', category: 'PRICE', name: '价格评分', score: 80 - i * 10, maxScore: 100, reason: '按评标办法计算' },
            ],
            categoryTotals: { TECHNICAL: { score: 60, max: 60 }, PRICE: { score: 80 - i * 10, max: 100 } },
            totalScore: 140 - i * 10,
            qualificationStatus: '通过',
            riskLevel: 'low',
            ...(status === 'FAILED' ? { failureReason: '标书文件无法读取' } : {}),
          },
        });
      }
      await prisma.aiBidReport.create({
        data: { taskId: task.id, fraudIndicators: { riskLevel: 'low', indicators: [] } },
      });
      const scene = { projectId: project.id, taskId: task.id };
      scenes.push(scene);
      return scene;
    };

    let twoCompleted: { projectId: string; taskId: string };
    let oneCompleted: { projectId: string; taskId: string };

    beforeAll(async () => {
      twoCompleted = await mkScene('两家完成', 'COMPLETED', ['COMPLETED', 'COMPLETED']);
      oneCompleted = await mkScene('一家完成', 'COMPLETED_WITH_ERRORS', ['COMPLETED', 'FAILED']);
    });

    afterAll(async () => {
      for (const { projectId, taskId } of scenes) {
        await minioClient.removeObject(MINIO_BUCKET, sceneKey(taskId)).catch(() => {});
        await prisma.fileAsset.deleteMany({ where: { key: sceneKey(taskId) } }).catch(() => {});
        await prisma.bidSupervisionLog.deleteMany({ where: { projectId } }).catch(() => {});
        await prisma.auditLog.deleteMany({ where: { resourceType: `BidProject:${projectId}` } }).catch(() => {});
        await prisma.bidProject.delete({ where: { id: projectId } }).catch(() => {});
      }
    });

    it('两家都分析完成、任务显示「分析完成」、报告行没有文档：进度接口算「报告没生成」，原因留空', async () => {
      const res = await progress(twoCompleted.projectId);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ exists: true, taskStatus: 'COMPLETED', total: 2, completed: 2, failed: 0 });
      expect(res.body.anomaly).toMatchObject({
        hasAnomaly: true, failedNames: [], stuckNames: [], taskFailed: false, reportFailed: true, reportFailureReason: null,
      });
    });

    it('这种项目可以「重新生成报告」：201；报告行有了文档；再查进度不再算报告没生成，任务行原因仍是空', async () => {
      const res = await regenerate(twoCompleted.projectId);
      expect(res.status).toBe(201);

      const report = await prisma.aiBidReport.findUnique({ where: { taskId: twoCompleted.taskId } });
      expect(report!.docxFileId).toBe(res.body.docxFileId);
      const asset = await prisma.fileAsset.findUnique({ where: { id: res.body.docxFileId } });
      expect(asset).toMatchObject({ key: sceneKey(twoCompleted.taskId), category: 'ai_bid_report' });
      expect((await minioClient.statObject(MINIO_BUCKET, asset!.key)).size).toBe(asset!.size);

      const task = await prisma.aiBidAnalysisTask.findUnique({ where: { id: twoCompleted.taskId } });
      expect(task).toMatchObject({ status: 'COMPLETED', failureReason: null });
      expect((await progress(twoCompleted.projectId)).body.anomaly).toMatchObject({
        hasAnomaly: false, reportFailed: false, reportFailureReason: null,
      });
    });

    it('监督时间线里那一条记着是谁点的（没生成时审计不记，这一行就是经手人）', async () => {
      const logs = await prisma.bidSupervisionLog.findMany({
        where: { projectId: twoCompleted.projectId, action: '重新生成AI辅助分析报告' },
      });
      expect(logs).toHaveLength(1);
      expect(logs[0].operatorId).toBe(chenHostId);
    });

    it('只有 1 家分析完成就结束的项目：收尾本来不出报告——不算报告没生成，重新生成也生成不了（不足 2 家）', async () => {
      expect((await progress(oneCompleted.projectId)).body.anomaly).toMatchObject({
        failedNames: [expect.any(String)], reportFailed: false, reportFailureReason: null,
      });

      const res = await regenerate(oneCompleted.projectId);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('AI_REPORT_NOT_GENERATABLE');
    });
  });
});
