import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { ensureBucket, minioClient, MINIO_BUCKET } from '../src/upload/minio.client';

/**
 * 公告附件与公开投影（2026-11-24 审计第 5 处：封 I4-1、I3-1、I3-2、I5-1）。
 *
 * 只能在隔离 e2e 环境跑：本用例真实发布两条平台通知（关掉了发布通知），并往 e2e 桶里放几个小对象。
 */
const MARK = 'E2E公告附件公开面-';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n');
const HTML = Buffer.from('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>');
const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml'), Buffer.alloc(64)]);
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
/** 不该出现在任何公开响应里的值 */
const SECRET = `E2E内部值-不得外泄-${Date.now()}`;

const LIVE_KEYS = ['id', 'title', 'type', 'status', 'summary', 'content', 'aiSummary', 'publishDate', 'publicityEnd', 'viewCount', 'relatedProjectCode', 'companyName', 'isTop', 'createdAt', 'attachments', 'metadata'];
const SHELL_KEYS = LIVE_KEYS.filter((k) => k !== 'attachments').concat(['offlinedReason', 'titleOnly']);
const LIVE_METADATA = ['budget', 'deadline', 'docNo', 'objectionContact', 'projectCode'];
const sortedKeys = (row: Record<string, unknown>) => Object.keys(row).sort();
const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

/**
 * 发布前护栏：本用例会真实发布公告，只能落在隔离 e2e 库上。必须在启动 AppModule 之前判——
 * 应用一启动，定时任务等就已经对着 .env 指向的库跑起来了（样板：announcement-tender-source-key.e2e-spec.ts）。
 * CI（CI=true）在一次性容器库上跑，库名与开发实时库同名，靠 CI 标记放行；本机只认共享的 water_erp_e2e，
 * 或别的会话占着共享栈时自建的私有库 water_erp_e2e_<后缀>。
 */
async function assertWillConnectToE2eDatabase(): Promise<void> {
  const probe = new PrismaClient();
  try {
    const rows = await probe.$queryRawUnsafe<{ db: string }[]>('SELECT current_database() AS db');
    const db = rows[0]?.db ?? '';
    const isolated = db === 'water_erp_e2e' || /^water_erp_e2e_[a-z0-9]+$/.test(db);
    if (process.env.CI !== 'true' && !isolated) {
      throw new Error(
        `本用例会真实发布公告，只允许在隔离 e2e 库上跑；当前进程会连到「${db || '无法确定'}」，已在启动应用之前中止`,
      );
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

/** 从 cookie 里的令牌取登录账号的 id */
function subjectOf(cookie: string[], name: string): string {
  const token = (cookie.find((c) => c.startsWith(`${name}=`)) ?? '').split(';')[0].slice(name.length + 1);
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8')).sub as string;
}

describe('公告附件与公开投影 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let staffCookie: string[];
  let leaderCookie: string[];
  let supplierCookie: string[];
  let staffId: string;
  let supplierId: string;
  let annA: string;
  let annB: string;
  /** 收尾要清的东西 */
  const announcementIds: string[] = [];
  const assetIds: string[] = [];
  const objectKeys: string[] = [];

  /** 让 supertest 把响应体收成一个 Buffer */
  const asBuffer = (req: request.Test) =>
    req.buffer(true).parse((res: any, cb: (err: Error | null, body: Buffer) => void) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });

  /** 以内部账号上传一个 PDF（登记下来，供收尾清理） */
  const uploadPdf = async (cookie: string[], category: string, name: string) => {
    const res = await request(app.getHttpServer())
      .post(`/api/upload?category=${category}`)
      .set({ Cookie: cookie, 'X-Portal': 'web' })
      .attach('file', PDF, { filename: name, contentType: 'application/pdf' })
      .expect(201);
    assetIds.push(res.body.id);
    objectKeys.push(res.body.key);
    return res.body as { id: string; key: string };
  };

  /** 模拟修复前留下的挂载行：不经挂载接口，直接往对象存储和两张表里写 */
  const legacyMount = async (announcementId: string, content: Buffer, declared: string, name: string, category = 'announcement') => {
    const key = `uploads/e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bin`;
    await minioClient.putObject(MINIO_BUCKET, key, content, content.length, { 'Content-Type': declared });
    objectKeys.push(key);
    const asset = await prisma.fileAsset.create({
      data: { key, originalName: name, mimeType: declared, size: content.length, sha256: sha256(content), category, uploaderId: staffId },
    });
    assetIds.push(asset.id);
    const att = await prisma.announcementAttachment.create({ data: { announcementId, fileAssetId: asset.id, title: name } });
    return { attachmentId: att.id, assetId: asset.id };
  };

  beforeAll(async () => {
    // 护栏在一切之前
    await assertWillConnectToE2eDatabase();

    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    await ensureBucket();

    staffCookie = await loginAs(app, 'Swhi-CGZX-05', 'Swhi-CGZX-05@2026', 'web');
    leaderCookie = await loginAs(app, 'Swhi-CGZX-01', 'Swhi-CGZX-01@2026', 'web');
    supplierCookie = await loginAs(app, '重庆蜀通岩土工程有限公司', 'supplier@2026', 'supplier');
    staffId = subjectOf(staffCookie, 'token_web');
    supplierId = (await prisma.supplier.findUnique({ where: { userId: subjectOf(supplierCookie, 'token_supplier') }, select: { id: true } }))!.id;

    for (const name of ['甲', '乙']) {
      const res = await request(app.getHttpServer())
        .post('/api/announcements')
        .set({ Cookie: staffCookie, 'X-Portal': 'web' })
        .send({
          title: `${MARK}${name}-${Date.now()}`,
          content: '<p>e2e</p>',
          type: 'PLATFORM',
          status: 'PUBLISHED',
          aiSummary: 'e2e',                // 给定摘要，不调模型
          metadata: { notifyOnPublish: false }, // 关掉发布通知，不给供应商发站内信
        })
        .expect(201);
      // 公告要落在经办人公司名下，后面的管理端操作才过得了公司隔离校验
      expect(res.body.companyId).toBeTruthy();
      announcementIds.push(res.body.id);
      if (name === '甲') annA = res.body.id;
      else annB = res.body.id;
    }
  });

  afterAll(async () => {
    // 启动失败时 prisma 可能还没赋值：收尾不能再抛一个错把真正的失败原因盖住
    try {
      if (!prisma) return;
      await prisma.notification.deleteMany({ where: { title: { contains: MARK } } }).catch(() => {});
      await prisma.announcementHistory.deleteMany({ where: { announcementId: { in: announcementIds } } }).catch(() => {});
      await prisma.announcement.deleteMany({ where: { title: { startsWith: MARK } } }).catch(() => {});
      await prisma.fileAsset.deleteMany({ where: { id: { in: assetIds } } }).catch(() => {});
      for (const key of objectKeys) await minioClient.removeObject(MINIO_BUCKET, key).catch(() => {});
    } finally {
      if (app) await app.close();
    }
  });

  it('① 合法流程：本人上传的公告附件挂得上、匿名可下，PDF 内联打开', async () => {
    const asset = await uploadPdf(staffCookie, 'announcement', 'attachment.pdf');
    const mounted = await request(app.getHttpServer())
      .post(`/api/announcements/${annA}/attachments`)
      .set({ Cookie: staffCookie, 'X-Portal': 'web' })
      .send({ fileAssetId: asset.id, title: '附件' })
      .expect(201);
    expect(mounted.body.fileAsset).toMatchObject({ id: asset.id, size: PDF.length });

    const dl = await asBuffer(request(app.getHttpServer()).get(`/api/announcements/attachments/${mounted.body.id}/download`))
      .expect(200)
      .expect('Content-Type', 'application/pdf')
      .expect('Content-Length', String(PDF.length))
      .expect('X-Content-Type-Options', 'nosniff')
      .expect('Content-Disposition', 'inline; filename="attachment.pdf"');
    expect((dl.body as Buffer).equals(PDF)).toBe(true);
  });

  it('② 挂载闸：别的类目、他人上传、已被引用的文件记录一律 400，不建挂载', async () => {
    const add = (announcementId: string, fileAssetId: string) =>
      request(app.getHttpServer())
        .post(`/api/announcements/${announcementId}/attachments`)
        .set({ Cookie: staffCookie, 'X-Portal': 'web' })
        .send({ fileAssetId });
    const notAdoptable = (res: request.Response) => expect(res.body.code).toBe('ATTACHMENT_ASSET_NOT_ADOPTABLE');
    const mountedCount = () => prisma.announcementAttachment.count({ where: { announcementId: { in: [annA, annB] } } });
    const before = await mountedCount();

    const otherCategory = await uploadPdf(staffCookie, 'procurement_document', 'other.pdf');
    await add(annA, otherCategory.id).expect(400).expect(notAdoptable);

    const someoneElses = await uploadPdf(leaderCookie, 'announcement', 'foreign.pdf');
    await add(annA, someoneElses.id).expect(400).expect(notAdoptable);

    const mine = await uploadPdf(staffCookie, 'announcement', 'mine.pdf');
    await add(annA, mine.id).expect(201);
    await add(annB, mine.id).expect(400).expect(notAdoptable);

    await add(annA, 'no-such-file-record').expect(404).expect((res) => expect(res.body.code).toBe('FILE_NOT_FOUND'));

    expect(await mountedCount()).toBe(before + 1);
  });

  it('②b 数据库层唯一约束：同一文件记录直插第二条挂载被数据库拒绝（绕开应用层预检）', async () => {
    const asset = await prisma.fileAsset.create({
      data: {
        key: `uploads/e2e-unique-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pdf`,
        originalName: 'unique.pdf',
        mimeType: 'application/pdf',
        size: PDF.length,
        sha256: sha256(PDF),
        category: 'announcement',
        uploaderId: staffId,
      },
    });
    assetIds.push(asset.id);
    objectKeys.push(asset.key);
    await minioClient.putObject(MINIO_BUCKET, asset.key, PDF, PDF.length, { 'Content-Type': 'application/pdf' });
    await request(app.getHttpServer())
      .post(`/api/announcements/${annA}/attachments`)
      .set({ Cookie: staffCookie, 'X-Portal': 'web' })
      .send({ fileAssetId: asset.id, title: '第一条' })
      .expect(201);
    // 直插绕开服务层闸：唯一约束必须在这里兜住
    await expect(
      prisma.announcementAttachment.create({ data: { announcementId: annB, fileAssetId: asset.id, title: '共享挂载' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('③ 存量的他类目挂载：删除只解挂——文件记录与对象都还在，原下载口照常可下', async () => {
    const { attachmentId, assetId } = await legacyMount(annA, PDF, 'application/pdf', '存量附件.pdf', 'procurement_document');
    await request(app.getHttpServer())
      .delete(`/api/announcements/attachments/${attachmentId}`)
      .set({ Cookie: staffCookie, 'X-Portal': 'web' })
      .expect(200)
      .expect({ deleted: true });
    expect(await prisma.fileAsset.findUnique({ where: { id: assetId } })).not.toBeNull();
    const dl = await asBuffer(request(app.getHttpServer()).get(`/api/upload/files/${assetId}`).set({ Cookie: staffCookie, 'X-Portal': 'web' })).expect(200);
    expect((dl.body as Buffer).equals(PDF)).toBe(true);
  });

  it('④ 本人独占的附件：删除后挂载与文件记录都没了，直链 404，对象也删了', async () => {
    const asset = await uploadPdf(staffCookie, 'announcement', 'own.pdf');
    const mounted = await request(app.getHttpServer())
      .post(`/api/announcements/${annA}/attachments`)
      .set({ Cookie: staffCookie, 'X-Portal': 'web' })
      .send({ fileAssetId: asset.id })
      .expect(201);
    await request(app.getHttpServer())
      .delete(`/api/announcements/attachments/${mounted.body.id}`)
      .set({ Cookie: staffCookie, 'X-Portal': 'web' })
      .expect(200);
    expect(await prisma.fileAsset.findUnique({ where: { id: asset.id } })).toBeNull();
    await request(app.getHttpServer()).get(`/api/announcements/attachments/${mounted.body.id}/download`).expect(404);
    await expect(minioClient.statObject(MINIO_BUCKET, asset.key)).rejects.toBeTruthy();
  });

  it.each([
    ['自报 text/html 的网页', HTML, 'text/html', 'evil.pdf'],
    ['自报 image/svg+xml 的 SVG', SVG, 'image/svg+xml', 'evil.svg'],
    ['自报 application/pdf 的网页', HTML, 'application/pdf', 'evil.pdf'],
    ['自报 octet-stream 的 PDF', PDF, 'application/octet-stream', 'real.pdf'],
  ])('⑤ 下载按内容识别：%s', async (_name, content, declared, name) => {
    const { attachmentId } = await legacyMount(annA, content, declared, name);
    const isPdf = content === PDF;
    const dl = await asBuffer(request(app.getHttpServer()).get(`/api/announcements/attachments/${attachmentId}/download`))
      .expect(200)
      .expect('Content-Type', isPdf ? 'application/pdf' : 'application/octet-stream')
      .expect('X-Content-Type-Options', 'nosniff')
      .expect('Content-Disposition', `${isPdf ? 'inline' : 'attachment'}; filename="${encodeURIComponent(name)}"`);
    expect((dl.body as Buffer).equals(content)).toBe(true);
  });

  it('⑥ 引用采购文件：类型、大小、键扩展名取自内容，匿名可下', async () => {
    const ts = Date.now();
    const cases = [
      { objectKey: `project-management/e2e-${ts}-采购文件.docx`, content: DOCX, fileName: '采购文件.docx', mime: DOCX_MIME, ext: '.docx' },
      { objectKey: `project-management/e2e-${ts}-evil.pdf`, content: HTML, fileName: 'evil.pdf', mime: 'application/octet-stream', ext: '.bin' },
    ];
    for (const c of cases) {
      await minioClient.putObject(MINIO_BUCKET, c.objectKey, c.content, c.content.length, { 'Content-Type': 'application/octet-stream' });
      objectKeys.push(c.objectKey);
      // 多带 mimeType、size：旧客户端还会发，必须被忽略
      const mounted = await request(app.getHttpServer())
        .post(`/api/announcements/${annA}/attachments/from-object`)
        .set({ Cookie: staffCookie, 'X-Portal': 'web' })
        .send({ objectKey: c.objectKey, fileName: c.fileName, title: c.fileName, mimeType: 'text/html', size: 1 })
        .expect(201);
      const asset = await prisma.fileAsset.findUnique({ where: { id: mounted.body.fileAsset.id } });
      assetIds.push(asset!.id);
      objectKeys.push(asset!.key);
      expect(asset).toMatchObject({ mimeType: c.mime, size: c.content.length, originalName: c.fileName, category: 'announcement' });
      expect(asset!.key.endsWith(c.ext)).toBe(true);
      const dl = await asBuffer(request(app.getHttpServer()).get(`/api/announcements/attachments/${mounted.body.id}/download`))
        .expect(200)
        .expect('Content-Disposition', `attachment; filename="${encodeURIComponent(c.fileName)}"`);
      expect(dl.headers['content-type']).toBe('application/octet-stream');
      expect((dl.body as Buffer).equals(c.content)).toBe(true);
    }
  });

  it('⑦ 公开投影：匿名列表与详情只出白名单字段；管理端详情照旧是整行', async () => {
    const managed = await request(app.getHttpServer()).get(`/api/announcements/${annB}`).set({ Cookie: staffCookie, 'X-Portal': 'web' }).expect(200);
    expect(managed.body).toHaveProperty('authorId');

    await prisma.announcement.update({
      where: { id: annA },
      data: {
        companyId: null,
        metadata: {
          notifyOnPublish: false, projectCode: 'E2E-P1', budget: '100', deadline: '2026-12-01T00:00:00.000Z', docNo: 'E2E-1', objectionContact: '张工 028-00000000',
          downloadPassword: SECRET, sunshinePublish: { enabled: true, token: SECRET }, recycle: { by: SECRET }, restrictedSupplierIds: [SECRET], scheduledPublishError: { message: SECRET },
        },
      },
    });
    const list = await request(app.getHttpServer()).get(`/api/announcements/public?search=${encodeURIComponent(MARK)}&pageSize=50`).expect(200);
    const detail = await request(app.getHttpServer()).get(`/api/announcements/public/${annA}`).expect(200);
    const inList = list.body.items.find((i: any) => i.id === annA);
    expect(inList).toBeTruthy();
    for (const row of [inList, detail.body]) {
      expect(sortedKeys(row)).toEqual([...LIVE_KEYS].sort());
      expect(Object.keys(row.metadata).sort()).toEqual(LIVE_METADATA);
      expect(row.content).toBe('<p>e2e</p>');
      const text = JSON.stringify(row);
      for (const leak of [SECRET, 'authorId', 'companyId', 'bidDocument', 'downloadPassword', 'recycle', 'sunshinePublish', 'scheduledPublishError']) {
        expect(text).not.toContain(leak);
      }
    }
  });

  it('⑧ 供应商公告中心：同一投影并带 visibility；定向公告只给被点名的供应商出标记、名单不出；公示期满出标题壳', async () => {
    const metadata = { notifyOnPublish: false, projectCode: 'E2E-P2', downloadPassword: SECRET, restrictedSupplierIds: [SECRET] };
    // 平台级（无归属公司）公告，任何供应商都看得到
    await prisma.announcement.update({ where: { id: annB }, data: { companyId: null, metadata } });
    const listMine = async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/supplier-portal/announcements?search=${encodeURIComponent(MARK)}&pageSize=50`)
        .set({ Cookie: supplierCookie, 'X-Portal': 'supplier' })
        .expect(200);
      const row = res.body.items.find((i: any) => i.id === annB);
      expect(row).toBeTruthy();
      return row;
    };

    let row = await listMine();
    expect(sortedKeys(row)).toEqual([...LIVE_KEYS, 'visibility'].sort());
    expect(row).toMatchObject({ visibility: 'PUBLIC', metadata: { projectCode: 'E2E-P2' } });
    expect(JSON.stringify(row)).not.toContain(SECRET);

    await prisma.announcement.update({ where: { id: annB }, data: { metadata: { ...metadata, visibility: 'RESTRICTED', restrictedSupplierIds: [supplierId] } } });
    row = await listMine();
    expect(row.visibility).toBe('RESTRICTED');
    expect(row.metadata).toEqual({ projectCode: 'E2E-P2' });
    expect(JSON.stringify(row)).not.toContain(SECRET);
    await request(app.getHttpServer()).get(`/api/announcements/public/${annB}`).expect(400).expect((res) => expect(res.body.code).toBe('NOT_PUBLIC'));

    await prisma.announcement.update({ where: { id: annB }, data: { publicityEnd: new Date(Date.now() - 60_000) } });
    row = await listMine();
    expect(sortedKeys(row)).toEqual([...SHELL_KEYS, 'visibility'].sort());
    expect(row).toMatchObject({ titleOnly: true, offlinedReason: 'PUBLICITY_ENDED', content: '', visibility: 'RESTRICTED' });
    expect(row.metadata).toEqual({ projectCode: 'E2E-P2' });
  });
});
