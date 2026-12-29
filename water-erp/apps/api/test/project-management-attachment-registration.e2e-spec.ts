/**
 * 建项目附件只认记录 id（2026-12-02 审计第 2 处：封 N3-1、N3-2、N3-3、N3-4、N5-1、N5-2、N5-3、N9-1、N15-1）。
 *
 * 只能在隔离 e2e 环境跑：本用例真实建项目、归档其中两个，并往运行目录的 uploads/ 下及其上一层写文件（收尾清掉）。
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { access, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { LlmService } from '../src/local-ai/llm.service';
import { SasacService } from '../src/sasac/sasac.service';
import { StagedAttachmentCleanupService } from '../src/scheduler/staged-attachment-cleanup.service';
import { ensureBucket, minioClient, MINIO_BUCKET } from '../src/upload/minio.client';

const MARK = `E2E建项附件${Date.now()}-`;
const HDR = (cookie: string[]) => ({ Cookie: cookie, 'X-Portal': 'web' });
/** 解析入口收的文本：超过 50 字，取文就不会落到识别服务那条兜底上去 */
const TEXT = (s: string) => Buffer.from(`${MARK}${s}。${'用于验收的填充文字。'.repeat(8)}`);
const base = (title: string, extra: Record<string, unknown> = {}) => ({
  requesterName: '张三', requesterDepartment: '采购中心', procurementTitle: title,
  procurementMethod: '询比采购', procurementCategory: '货物', procurementOrganizationForm: '自行采购',
  budgetAmount: 1, isAnnualBudget: false, projectReason: '审计第 2 处验收', supplierRequirements: '无',
  hasProcurementDemand: false, ...extra,
});
const exists = (p: string) => access(p).then(() => true, () => false);
const sortedKeys = (row: Record<string, unknown>) => Object.keys(row).sort();
/** 按附件下发的响应类型是 application/octet-stream，supertest 不给它拼 text——让 supertest 把响应体收成一个 Buffer */
const asBuffer = (req: request.Test) =>
  req.buffer(true).parse((res: any, cb: (err: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const monthDirOf = (archivedAt: Date) =>
  resolve(process.cwd(), 'uploads/archive', `${archivedAt.getFullYear()}年${String(archivedAt.getMonth() + 1).padStart(2, '0')}月`);

/**
 * 发布与建项类护栏：只能在隔离 e2e 库上跑。必须在启动 AppModule 之前判——应用一启动，定时任务等就已经对着 .env 指向的库跑起来了
 *  （样板：announcement-attachment-public.e2e-spec.ts）。CI 在一次性容器库上跑，库名与开发实时库同名，靠 CI 标记放行。
 */
async function assertWillConnectToE2eDatabase(): Promise<void> {
  const probe = new PrismaClient();
  try {
    const rows = await probe.$queryRawUnsafe<{ db: string }[]>('SELECT current_database() AS db');
    const db = rows[0]?.db ?? '';
    const isolated = db === 'water_erp_e2e' || /^water_erp_e2e_[a-z0-9]+$/.test(db);
    if (process.env.CI !== 'true' && !isolated) {
      throw new Error(`本用例会真实建项目并归档，只允许在隔离 e2e 库上跑；当前进程会连到「${db || '无法确定'}」，已在启动应用之前中止`);
    }
  } finally {
    await probe.$disconnect();
  }
}

async function loginAs(app: INestApplication, username: string, password: string, portal: string): Promise<string[]> {
  const res = await request(app.getHttpServer()).post('/api/auth/login').set('X-Portal', portal).send({ username, password });
  expect(res.status).toBe(200);
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

function subjectOf(cookie: string[], name: string): string {
  const token = (cookie.find((c) => c.startsWith(`${name}=`)) ?? '').split(';')[0].slice(name.length + 1);
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8')).sub as string;
}

describe('建项目附件只认记录 id (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let staffCookie: string[];
  let leaderCookie: string[];
  let staffId: string;
  let probe: string;
  let startedAt: number;
  /** 修复前可能落进库的三种键：绝对路径、上跳到探针、别的模块的前缀 */
  let evilKeys: string[];
  let stagedInitiationId: string;
  let stagedDemandId: string;
  let ownProjectId: string;
  /** 收尾要清的东西 */
  const attachmentIds: string[] = [];
  const objectKeys: string[] = [];
  const dirsToRemove: string[] = [];

  /** 走一次解析入口，拿到登记后的附件 */
  const extract = (content: Buffer, filename: string, contentType = 'text/plain') =>
    request(app.getHttpServer()).post('/api/project-management/extract-initiation')
      .set(HDR(staffCookie)).attach('file', content, { filename, contentType }).expect(201);

  /** 记下一条暂存行的本地键，收尾清文件 */
  const track = async (attachmentId: string) => {
    attachmentIds.push(attachmentId);
    objectKeys.push((await prisma.attachment.findUniqueOrThrow({ where: { id: attachmentId } })).objectKey);
  };

  /** 归档是后台生成的：等说明文件写出来、归档钩子落库（最多 20 秒），返回归档后的项目行 */
  const waitArchived = async (projectId: string, cleanTitle: string) => {
    for (let i = 0; i < 40; i++) {
      const item = await prisma.projectManagementItem.findUniqueOrThrow({ where: { id: projectId } });
      if (item.archiveHook && (await exists(join(monthDirOf(item.archivedAt!), cleanTitle, '项目归档说明.txt')))) return item;
      await sleep(500);
    }
    throw new Error(`归档目录 20 秒内没有就绪：${projectId}`);
  };

  /** 归档后的自动发布在后台跑（进程内串行）。关应用前等它跑完，否则它在应用关闭后还在查库，报一串连接错误 */
  const drainAutoPublish = async () => {
    const chain = (app.get(SasacService) as unknown as { autoPublishChain: Promise<unknown> }).autoPublishChain;
    await Promise.race([chain, sleep(30000)]).catch(() => undefined);
  };

  /** 红绿对照时旧代码只落文件、不建行，这些文件没人认领。落盘名以时间戳开头，按它扫掉本轮写下的
   *  （e2e 是单进程串行跑的，运行目录的 uploads/ 里只有本用例往 project-management/ 下写过东西） */
  const sweepOrphans = async () => {
    const since = String(startedAt - 5000);
    const isFromThisRun = (name: string) => /^\d+-/.test(name) && name.slice(0, name.indexOf('-')) >= since;
    const dir = resolve(process.cwd(), 'uploads/project-management');
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (isFromThisRun(name)) await rm(join(dir, name), { force: true }).catch(() => {});
    }
    const objects: string[] = [];
    await new Promise<void>((done) => {
      const stream = minioClient.listObjectsV2(MINIO_BUCKET, 'project-management/', true);
      stream.on('data', (o: { name: string }) => objects.push(o.name));
      stream.on('end', () => done());
      stream.on('error', () => done());
    });
    for (const name of objects) {
      if (isFromThisRun(name.split('/').pop() ?? '')) await minioClient.removeObject(MINIO_BUCKET, name).catch(() => {});
    }
  };

  beforeAll(async () => {
    startedAt = Date.now();
    await assertWillConnectToE2eDatabase();
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    // 解析入口的立项字段提取走模型（2026-12-29 AI 权威化）：本机配了真实模型密钥、CI 没有——不打桩的话本机每次
    // 跑都会真调模型，慢了还会越过限时等待窗、回 202 而不是本用例认的 201。本用例只看附件登记，模型一律按不可用打桩
    // （提取结果各字段为空，不影响后面的建项与认领）。
    jest.spyOn(app.get(LlmService), 'chatJson').mockRejectedValue(new Error('e2e：模型不可用'));
    await ensureBucket();
    staffCookie = await loginAs(app, 'Swhi-CGZX-05', 'Swhi-CGZX-05@2026', 'web');
    leaderCookie = await loginAs(app, 'Swhi-CGZX-01', 'Swhi-CGZX-01@2026', 'web');
    staffId = subjectOf(staffCookie, 'token_web');
    // 探针放在运行目录下（uploads/ 的上一层）
    probe = resolve(process.cwd(), `e2e-probe-${Date.now()}.txt`);
    await writeFile(probe, 'PROBE');
    evilKeys = ['/proc/self/environ', `../${basename(probe)}`, 'knowledge/x'];
    // 上一轮中途断掉可能留下这些键的行（键唯一，留着会让本用例建不了行）
    await prisma.attachment.deleteMany({ where: { objectKey: { in: evilKeys } } });
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await drainAutoPublish();
      const items = await prisma.projectManagementItem.findMany({ where: { title: { contains: MARK } }, select: { id: true } }).catch(() => []);
      const ids = items.map((i) => i.id);
      // 附件行到项目的外键不级联：先删挂在项目上的附件行，再删项目（阶段随之删）与归档时建的台账项目（轮次随之删）
      if (ids.length > 0) await prisma.attachment.deleteMany({ where: { projectManagementItemId: { in: ids } } }).catch(() => {});
      await prisma.attachment.deleteMany({ where: { id: { in: attachmentIds } } }).catch(() => {});
      await prisma.attachment.deleteMany({ where: { objectKey: { in: evilKeys } } }).catch(() => {});
      if (ids.length > 0) await prisma.projectManagementItem.deleteMany({ where: { id: { in: ids } } }).catch(() => {});
      await prisma.project.deleteMany({ where: { name: { contains: MARK } } }).catch(() => {});
      for (const key of objectKeys) {
        await rm(resolve(process.cwd(), 'uploads', key), { force: true }).catch(() => {});
        await minioClient.removeObject(MINIO_BUCKET, key).catch(() => {});
      }
      for (const dir of dirsToRemove) await rm(dir, { recursive: true, force: true }).catch(() => {});
      await rm(probe, { force: true }).catch(() => {});
      await sweepOrphans();
    } finally {
      if (app) await app.close();
    }
  });

  it('① 两个解析入口：返回的附件只有记录 id 与展示字段；库里是不挂项目、不挂阶段、上传人是本人的暂存行，文件在本地', async () => {
    const a = await extract(TEXT('立项'), 'e2e-initiation.txt');
    expect(sortedKeys(a.body.attachment)).toEqual(['fileName', 'fileSize', 'id', 'mimeType']);
    const b = await request(app.getHttpServer()).post('/api/project-management/extract-demand').set(HDR(staffCookie))
      .attach('file', TEXT('需求'), { filename: 'e2e-demand.txt', contentType: 'text/plain' }).expect(201);
    expect(sortedKeys(b.body.attachment)).toEqual(['fileName', 'fileSize', 'id', 'mimeType']);

    for (const att of [a.body.attachment, b.body.attachment]) {
      const row = await prisma.attachment.findUniqueOrThrow({ where: { id: att.id } });
      expect(row).toMatchObject({
        projectManagementItemId: null, projectManagementStageId: null,
        attachmentType: 'SUPPORTING_MATERIAL', uploadedById: staffId, fileSize: att.fileSize,
      });
      expect(row.objectKey).toMatch(/^project-management\/\d+-(initiation|demand)-/);
      expect(await readFile(resolve(process.cwd(), 'uploads', row.objectKey), 'utf8')).toContain(MARK);
      await track(row.id);
    }
    stagedInitiationId = a.body.attachment.id;
    stagedDemandId = b.body.attachment.id;
  });

  it('② 旧形状（带存储键等五个字段）：三种键全部 400，不建项目', async () => {
    for (const key of ['/proc/self/environ', '../e2e-probe.txt', 'knowledge/x']) {
      const res = await request(app.getHttpServer()).post('/api/project-management').set(HDR(staffCookie)).send(base(`${MARK}旧形状`, {
        initiationAttachments: [{ fileName: 'x.txt', objectKey: key, mimeType: 'text/plain', fileSize: 5, uploadedById: staffId }],
      }));

      expect(res.status).toBe(400);
    }
    expect(await prisma.projectManagementItem.count({ where: { title: `${MARK}旧形状` } })).toBe(0);
  });

  it('③ 别人的暂存 id → 400 ATTACHMENT_NOT_CLAIMABLE，不建项目，暂存行仍未挂', async () => {
    const res = await request(app.getHttpServer()).post('/api/project-management').set(HDR(leaderCookie))
      .send(base(`${MARK}别人的`, { initiationAttachments: [{ attachmentId: stagedInitiationId }] }));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ATTACHMENT_NOT_CLAIMABLE');
    expect(await prisma.projectManagementItem.count({ where: { title: `${MARK}别人的` } })).toBe(0);
    expect((await prisma.attachment.findUniqueOrThrow({ where: { id: stagedInitiationId } })).projectManagementItemId).toBeNull();
  });

  it('④ 本人的暂存 id → 201；行挂到新项目的需求与立项两个阶段；库里类型是网页脚本的附件，下载时不内联、带 nosniff', async () => {
    const SCRIPT = '<script>alert(1)</script>'.repeat(4);
    const htmlish = await extract(Buffer.from(SCRIPT), 'e2e-note.txt', 'text/html');
    await track(htmlish.body.attachment.id);
    // 认不出内容的文本，登记时取声明类型
    expect((await prisma.attachment.findUniqueOrThrow({ where: { id: htmlish.body.attachment.id } })).mimeType).toBe('text/html');

    const created = await request(app.getHttpServer()).post('/api/project-management').set(HDR(staffCookie)).send(base(`${MARK}本人`, {
      hasProcurementDemand: true,
      demandAttachments: [{ attachmentId: stagedDemandId }],
      initiationAttachments: [{ attachmentId: stagedInitiationId }, { attachmentId: htmlish.body.attachment.id }],
    })).expect(201);
    ownProjectId = created.body.id;

    const linked = await prisma.attachment.findMany({
      where: { id: { in: [stagedDemandId, stagedInitiationId, htmlish.body.attachment.id] } },
      include: { projectManagementStage: { select: { stageKey: true } } },
    });
    expect(linked.map((a) => a.projectManagementStage?.stageKey).sort()).toEqual(['INITIATION', 'INITIATION', 'PROCUREMENT_DEMAND']);
    expect(linked.every((a) => a.projectManagementItemId === ownProjectId)).toBe(true);

    const download = await asBuffer(request(app.getHttpServer())
      .get(`/api/project-management/${ownProjectId}/attachment-file/${htmlish.body.attachment.id}`).set(HDR(staffCookie)))
      .expect(200).expect('Content-Type', 'application/octet-stream');
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    expect(download.headers['content-disposition']).toMatch(/^attachment;/);
    expect((download.body as Buffer).equals(Buffer.from(SCRIPT))).toBe(true);
  });

  it('⑤ 修复前落进来的三种键的行：读 → 400 INVALID_OBJECT_KEY；删 → 行没了；探针原样', async () => {
    // ④ 没建成项目时在这里就停下：不判的话，查询条件里值为空的「项目」会被忽略，行会挂到库里随便哪个项目的阶段上
    expect(ownProjectId).toBeDefined();
    const stage = await prisma.projectManagementStage.findFirstOrThrow({ where: { projectManagementItemId: ownProjectId, stageKey: 'INITIATION' } });
    for (const key of evilKeys) {
      const evil = await prisma.attachment.create({ data: {
        attachmentType: 'SUPPORTING_MATERIAL', fileName: 'x.txt', objectKey: key,
        mimeType: 'text/plain', fileSize: 5, uploadedById: staffId, projectManagementItemId: ownProjectId, projectManagementStageId: stage.id,
      } });

      const read = await request(app.getHttpServer()).get(`/api/project-management/${ownProjectId}/attachment-file/${evil.id}`).set(HDR(staffCookie));
      expect(read.status).toBe(400);
      expect(read.body.code).toBe('INVALID_OBJECT_KEY');

      await request(app.getHttpServer()).delete(`/api/project-management/${ownProjectId}/attachments/${evil.id}`).set(HDR(staffCookie)).expect(200);
      expect(await prisma.attachment.count({ where: { id: evil.id } })).toBe(0);
    }
    expect(await readFile(probe, 'utf8')).toBe('PROBE');
  });

  it('⑥ 归档：标题 ../../探针、附件名 a/../../b → 目录与文件都落在当月归档目录之内；取件按归档钩子拿得到件、带 nosniff', async () => {
    const plain = (await extract(Buffer.from('ARCHIVE-FILE'), 'e2e-archive.txt')).body.attachment;
    const tricky = (await extract(Buffer.from('TRICKY-FILE'), 'e2e-tricky.txt')).body.attachment;
    await track(plain.id);
    await track(tricky.id);
    // 修复前建项目时文件名是客户端报的，存量行里可能带着路径
    await prisma.attachment.update({ where: { id: tricky.id }, data: { fileName: 'a/../../b.txt' } });

    const cleanTitle = `${MARK}归档探针`;
    const created = await request(app.getHttpServer()).post('/api/project-management').set(HDR(staffCookie))
      .send(base(`../../${cleanTitle}`, { initiationAttachments: [{ attachmentId: plain.id }, { attachmentId: tricky.id }] })).expect(201);
    // allowIncomplete 只对历史导入项目放行（2026-12-11 裁定）——本用例建的普通项目打上 importedAt
    await prisma.projectManagementItem.update({ where: { id: created.body.id }, data: { importedAt: new Date() } });
    await request(app.getHttpServer()).post(`/api/project-management/${created.body.id}/complete`).set(HDR(staffCookie))
      .send({ confirmedCompleted: true, allowIncomplete: true }).expect(201);

    // 先把可能落目录的两个位置记下来等收尾，再等后台归档（红绿对照时旧代码落在第二个位置）
    const archived = await prisma.projectManagementItem.findUniqueOrThrow({ where: { id: created.body.id } });
    const monthDir = monthDirOf(archived.archivedAt!);
    const stray = resolve(process.cwd(), 'uploads', cleanTitle); // 修复前的目录：当月目录/../../探针
    dirsToRemove.push(join(monthDir, cleanTitle), stray);
    const item = await waitArchived(created.body.id, cleanTitle);
    expect(await exists(stray)).toBe(false);

    const roundId = item.archivedProcurementRoundId!;
    const detail = await request(app.getHttpServer()).get(`/api/project-management/archive/${roundId}`).set(HDR(staffCookie)).expect(200);
    expect(detail.body.archiveDir).toBe(join(monthDir, cleanTitle));
    const initiation = detail.body.stages.find((s: { stageKey: string }) => s.stageKey === 'INITIATION');
    expect(initiation.attachments.map((a: { filePath: string }) => basename(a.filePath)).sort()).toEqual(['b.txt', 'e2e-archive.txt']);
    for (const a of initiation.attachments) expect(await exists(a.filePath)).toBe(true);

    const index = initiation.attachments.findIndex((a: { fileName: string }) => a.fileName === 'e2e-archive.txt');
    const file = await request(app.getHttpServer())
      .get(`/api/project-management/archive-file/${roundId}/INITIATION/${index}?round=1`).set(HDR(staffCookie)).expect(200);
    expect(file.headers['x-content-type-options']).toBe('nosniff');
    expect(file.text).toBe('ARCHIVE-FILE');
  });

  it('⑦ 按原标题命名的存量归档目录（标题带尾空格）仍能取到件', async () => {
    const att = (await extract(Buffer.from('LEGACY-FILE'), 'e2e-legacy.txt')).body.attachment;
    await track(att.id);
    const legacyTitle = `${MARK}存量目录 `;
    const cleanTitle = legacyTitle.trimEnd();
    const created = await request(app.getHttpServer()).post('/api/project-management').set(HDR(staffCookie))
      .send(base(legacyTitle, { initiationAttachments: [{ attachmentId: att.id }] })).expect(201);
    // 同⑥：allowIncomplete 只对历史导入项目放行（2026-12-11 裁定）
    await prisma.projectManagementItem.update({ where: { id: created.body.id }, data: { importedAt: new Date() } });
    await request(app.getHttpServer()).post(`/api/project-management/${created.body.id}/complete`).set(HDR(staffCookie))
      .send({ confirmedCompleted: true, allowIncomplete: true }).expect(201);

    const archived = await prisma.projectManagementItem.findUniqueOrThrow({ where: { id: created.body.id } });
    const monthDir = monthDirOf(archived.archivedAt!);
    const legacyDir = join(monthDir, legacyTitle);
    dirsToRemove.push(join(monthDir, cleanTitle), legacyDir); // 旧代码直接落在第二个位置
    const item = await waitArchived(created.body.id, cleanTitle);
    // 改回修复前的样子：目录按原标题（带尾空格）命名
    await rename(join(monthDir, cleanTitle), legacyDir);

    const roundId = item.archivedProcurementRoundId!;
    const detail = await request(app.getHttpServer()).get(`/api/project-management/archive/${roundId}`).set(HDR(staffCookie)).expect(200);
    expect(detail.body.archiveDir).toBe(legacyDir);
    const file = await request(app.getHttpServer())
      .get(`/api/project-management/archive-file/${roundId}/INITIATION/0?round=1`).set(HDR(staffCookie)).expect(200);
    expect(file.text).toBe('LEGACY-FILE');
  });

  it('⑧ 暂存附件清理：满 7 天的连行带文件删掉，没满的不动', async () => {
    const old = (await extract(Buffer.from('OLD'), 'e2e-old.txt')).body.attachment;
    const fresh = (await extract(Buffer.from('FRESH'), 'e2e-fresh.txt')).body.attachment;
    await track(old.id);
    await track(fresh.id);
    const oldKey = objectKeys[objectKeys.length - 2];
    await prisma.attachment.update({ where: { id: old.id }, data: { createdAt: new Date(Date.now() - 8 * 24 * 3600 * 1000) } });

    await app.get(StagedAttachmentCleanupService).cleanupOnce();

    expect(await prisma.attachment.count({ where: { id: old.id } })).toBe(0);
    expect(await exists(resolve(process.cwd(), 'uploads', oldKey))).toBe(false);
    expect(await prisma.attachment.count({ where: { id: fresh.id } })).toBe(1);
  });
});
