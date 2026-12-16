import { INestApplication, Logger } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { json } from 'express';
import type { Express, NextFunction, Request, Response } from 'express';
import { markRequestArrival } from '../common/request-arrival.middleware';
import { CompanyScopeService } from '../company/company-scope';
import { OperationLogInterceptor } from '../operation-log/operation-log.interceptor';
import { LogResourceService } from '../operation-log/log-resource.service';
import { OperationLogService } from '../operation-log/operation-log.service';
import { ProjectChangeService } from './change.service';
import { PmiOwnershipGuard } from './pmi-ownership.guard';
import { PmiPendingJobService } from './pmi-pending-job.service';
import { PmiStageUploadService } from './pmi-stage-upload.service';
import { QualificationClauseExtractService } from './qualification-clause-extract.service';
import { ProjectManagementController } from './project-management.controller';
import { ProjectManagementModule } from './project-management.module';
import { ProjectManagementService } from './project-management.service';
import { TenderDraftService } from './tender-draft.service';
import { TimelineService } from './timeline.service';

describe('ProjectManagementController', () => {
  it('passes the uploaded initiation pdf directly to the service without requiring json extraction fields', async () => {
    const extractInitiationFromUploadedFile = jest.fn().mockResolvedValue({
      fields: { requesterName: '张三' },
      attachment: { fileName: '采购立项申请表.pdf' },
      extractedText: 'mock text',
    });

    const controller = new ProjectManagementController({
      list: jest.fn(),
      createFromInitiation: jest.fn(),
      extractInitiationFieldsFromText: jest.fn(),
      extractInitiationFromUploadedFile,
      updateStage: jest.fn(),
      addStageAttachment: jest.fn(),
      moveToRecycleBin: jest.fn(),
      restoreFromRecycleBin: jest.fn(),
      deletePermanently: jest.fn(),
      completeProject: jest.fn(),
      analyzeProject: jest.fn(),
    } as never, { stampFor: jest.fn().mockResolvedValue({}), resolveScope: jest.fn().mockResolvedValue({ all: true }), filter: jest.fn().mockReturnValue({}) } as never, { register: jest.fn(), list: jest.fn(), bindAnnouncement: jest.fn() } as never,
      { getTimeline: jest.fn() } as never,
      {} as never, // TenderDraftService——本 spec 未覆盖草稿端点，占位即可
      {} as never, // PmiStageUploadService——这几条存量用例用不到，占位即可
      {} as never); // QualificationClauseExtractService——资格条款提取端点，占位即可

    const file = {
      originalname: '采购立项申请表.pdf',
      mimetype: 'application/pdf',
      size: 1024,
      buffer: Buffer.from('mock'),
    } as Express.Multer.File;

    await expect(
      controller.extractInitiation(file, {
        sub: 'user-01',
        username: 'Swhi-CGZX-admin',
        role: 'admin',
      }),
    ).resolves.toMatchObject({
      fields: { requesterName: '张三' },
    });

    expect(extractInitiationFromUploadedFile).toHaveBeenCalledWith(
      file,
      'user-01',
    );
  });

  it('forwards project removal to the service（2026-11-12 §9：移除=直删留痕唯一路径）', async () => {
    const deletePermanently = jest.fn().mockResolvedValue({ success: true });

    const controller = new ProjectManagementController({
      list: jest.fn(),
      createFromInitiation: jest.fn(),
      extractInitiationFieldsFromText: jest.fn(),
      extractInitiationFromUploadedFile: jest.fn(),
      updateStage: jest.fn(),
      addStageAttachment: jest.fn(),
      deletePermanently,
      completeProject: jest.fn(),
      analyzeProject: jest.fn(),
    } as never, { stampFor: jest.fn().mockResolvedValue({}), resolveScope: jest.fn().mockResolvedValue({ all: true }), filter: jest.fn().mockReturnValue({}) } as never, { register: jest.fn(), list: jest.fn(), bindAnnouncement: jest.fn() } as never,
      { getTimeline: jest.fn() } as never,
      {} as never, // TenderDraftService——本 spec 未覆盖草稿端点，占位即可
      {} as never, // PmiStageUploadService——这几条存量用例用不到，占位即可
      {} as never); // QualificationClauseExtractService——资格条款提取端点，占位即可

    await expect(controller.deletePermanently('pm-01', undefined)).resolves.toEqual({
      success: true,
    });

    expect(deletePermanently).toHaveBeenCalledWith('pm-01', undefined);
  });

  it('forwards project analysis requests with an optional stage key to the service', async () => {
    const analyzeProject = jest.fn().mockResolvedValue({
      summary: {
        stageMatch: '项目当前推进至专家抽取阶段。',
        contentSummary: '项目围绕科研平台采购展开，当前处于中段推进。',
      },
      fileAnalyses: [],
    });

    const controller = new ProjectManagementController({
      list: jest.fn(),
      createFromInitiation: jest.fn(),
      extractInitiationFieldsFromText: jest.fn(),
      extractInitiationFromUploadedFile: jest.fn(),
      updateStage: jest.fn(),
      addStageAttachment: jest.fn(),
      moveToRecycleBin: jest.fn(),
      restoreFromRecycleBin: jest.fn(),
      deletePermanently: jest.fn(),
      completeProject: jest.fn(),
      analyzeProject,
    } as never, { stampFor: jest.fn().mockResolvedValue({}), resolveScope: jest.fn().mockResolvedValue({ all: true }), filter: jest.fn().mockReturnValue({}) } as never, { register: jest.fn(), list: jest.fn(), bindAnnouncement: jest.fn() } as never,
      { getTimeline: jest.fn() } as never,
      {} as never, // TenderDraftService——本 spec 未覆盖草稿端点，占位即可
      {} as never, // PmiStageUploadService——这几条存量用例用不到，占位即可
      {} as never); // QualificationClauseExtractService——资格条款提取端点，占位即可

    await expect(
      controller.analyzeProject('pm-01', 'EXPERT_SELECTION'),
    ).resolves.toEqual({
      summary: {
        stageMatch: '项目当前推进至专家抽取阶段。',
        contentSummary: '项目围绕科研平台采购展开，当前处于中段推进。',
      },
      fileAnalyses: [],
    });

    expect(analyzeProject).toHaveBeenCalledWith('pm-01', 'EXPERT_SELECTION', false);
  });

  it('阶段附件上传交给上传协调服务：项目、步骤、文件、上传人、轮次，以及登录人与请求到达时刻', async () => {
    const upload = jest.fn().mockResolvedValue({ id: 'att-1', fileName: 'tender.pdf', extractedInfo: null, extractedPending: true, pendingJobId: 'job-1' });
    // 其余六个依赖这条用例用不到，占位即可
    const controller = new ProjectManagementController({} as never, {} as never, {} as never, {} as never, {} as never, { upload } as never, {} as never);
    const file = { originalname: 'tender.pdf', mimetype: 'application/pdf', size: 1024, buffer: Buffer.from('mock') } as Express.Multer.File;
    const user = { sub: 'u1', username: 'Swhi-CGZX-05', role: 'staff' };
    const req = { arrivedAt: 123 } as unknown as Request;

    // 协调服务的返回原样交还，不再拼装
    await expect(controller.uploadStageAttachment('pm-01', 'TENDER_DOCUMENT', file, user, { round: 2 }, req))
      .resolves.toEqual({ id: 'att-1', fileName: 'tender.pdf', extractedInfo: null, extractedPending: true, pendingJobId: 'job-1' });

    expect(upload).toHaveBeenCalledWith('pm-01', 'TENDER_DOCUMENT', file, 'u1', 2, { ownerId: 'u1', arrivedAt: 123 });
  });

  it('附件下载：PDF 与图片内联，其余按附件下发且类型统一为 octet-stream；恒带 nosniff', async () => {
    const getAttachmentFile = jest.fn();
    const controller = new ProjectManagementController({ getAttachmentFile } as never, { stampFor: jest.fn() } as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const PDF = Buffer.from('%PDF-1.7\n');
    const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const cases: Array<[string, string, string, string]> = [
      // [服务给的类型, 响应 Content-Type, Content-Disposition 的方式, 文件名]
      ['application/pdf', 'application/pdf', 'inline', '采购文件.pdf'],
      ['image/png', 'image/png', 'inline', '截图.png'],
      ['image/gif', 'image/gif', 'inline', '流程图.gif'],
      ['application/zip', 'application/octet-stream', 'attachment', '附件.zip'],
      [DOCX_MIME, 'application/octet-stream', 'attachment', '采购文件.docx'],
      ['application/octet-stream', 'application/octet-stream', 'attachment', '说明.txt'],
    ];

    for (const [serviceMime, contentType, disposition, fileName] of cases) {
      const res = { setHeader: jest.fn(), send: jest.fn() };
      getAttachmentFile.mockResolvedValue({ buffer: PDF, mimeType: serviceMime, fileName });

      await controller.serveAttachmentFile('pm-1', `att-${serviceMime}`, res as never);

      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', contentType);
      expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', `${disposition}; filename="${encodeURIComponent(fileName)}"`);
      expect(res.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
      expect(res.send).toHaveBeenCalledWith(PDF);
    }
  });

  // ── 简报之外的补充：模块登记——漏了要到启动装配时才报错，这里当场拦住 ──

  it('新建项目：请求体原样、登录人作为第三个参数交给服务（附件认领要核对上传人）', async () => {
    const createFromInitiation = jest.fn().mockResolvedValue({ id: 'pm-1' });
    // 构造函数共七个参数（服务、公司范围、时间轴、草稿、变更、上传协调、资格条款提取），本用例只用前两个，其余占位——少传一个是类型错，ts-jest 会让整套用例跑不起来
    const controller = new ProjectManagementController({ createFromInitiation } as never, { stampFor: jest.fn().mockResolvedValue({ companyId: 'co-1' }) } as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const dto = { procurementTitle: 'x', initiationAttachments: [{ attachmentId: 'stg-1' }] };

    await controller.create(dto as never, { sub: 'user-01', username: 'Swhi-CGZX-05', role: 'staff' });

    expect(createFromInitiation).toHaveBeenCalledWith(dto, { companyId: 'co-1' }, 'user-01');
  });

  it('PmiStageUploadService 登记在 ProjectManagementModule 的 providers 里', () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, ProjectManagementModule) as unknown[];
    expect(providers).toContain(PmiStageUploadService);
  });
});

// ── 简报之外的补充：真实路由的接线——参数装饰器、三种结局的状态码、请求到达打点与等待预算，以及协调服务的依赖注入，只有发真实请求才验得出来 ──
describe('ProjectManagementController 附件上传路由 over HTTP', () => {
  const URL = '/api/project-management/pm-01/stages/TENDER_DOCUMENT/attachments';
  const BOUNDARY = 'pmi-stage-upload-boundary';
  const CONTENTS = Buffer.alloc(32 * 1024, 0x25);
  const RECORD = { id: 'att-1', fileName: 'tender.pdf' };
  const EXTRACTED = { projectOverview: '项目概况' };
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  /** 提取替身的耗时。等待上限 150 毫秒、总预算 400 毫秒、下限 10 毫秒（见 beforeAll）：
   *  请求体一下子传完时它等得到，请求体传了 SLOW_BODY_MS 毫秒之后只剩 10 毫秒下限，它等不到 */
  const EXTRACT_MS = 60;
  const SLOW_BODY_MS = 400;
  let app: INestApplication;
  let server: http.Server;
  let port: number;
  let pmi: { addStageAttachment: jest.Mock; extractStageAttachmentFields: jest.Mock };
  let oplog: { create: jest.Mock };
  /** 提取替身还没结束的 Promise：用例收尾时等它们结束，免得应用关闭时登记表为在途任务打 WARN */
  let inflight: Array<Promise<unknown>>;
  const saved = { ...process.env };

  /** 提取替身按 impl 出结果，返回的 Promise 记进 inflight */
  function stubExtraction(impl: () => Promise<unknown>) {
    pmi.extractStageAttachmentFields.mockImplementation(() => {
      const promise = impl();
      inflight.push(promise);
      return promise;
    });
  }

  const settleExtractions = async () => {
    await Promise.allSettled(inflight);
    inflight = [];
  };

  /** 发一次上传请求，把请求体分两段发：请求头连同前半段先发，隔 delayMs 毫秒再发后半段——模拟大文件的请求体要传一会儿。
   *  round=2 的文本字段排在文件之后：要等后半段到了，multer 才读得完请求体。 */
  function postBodyInTwoParts(delayMs: number): Promise<{ sentAt: number; status: number; body: unknown }> {
    const head = Buffer.concat([
      Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="tender.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
      CONTENTS,
    ]);
    const tail = Buffer.from(`\r\n--${BOUNDARY}\r\nContent-Disposition: form-data; name="round"\r\n\r\n2\r\n--${BOUNDARY}--\r\n`);
    const cut = Math.floor(head.length / 2);
    const agent = new http.Agent({ keepAlive: false });
    // 发出前的时刻：到达打点不应早于它
    const sentAt = Date.now();
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1', port, method: 'POST', path: URL, agent,
          headers: { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}`, 'Content-Length': String(head.length + tail.length) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => resolve({ sentAt, status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        },
      );
      req.on('error', reject);
      req.write(head.subarray(0, cut));
      setTimeout(() => req.end(Buffer.concat([head.subarray(cut), tail])), delayMs);
    });
  }

  beforeAll(async () => {
    process.env.PM_PENDING_WAIT_MS = '150';
    process.env.PM_PENDING_MIN_WAIT_MS = '10';
    process.env.PM_PENDING_TOTAL_BUDGET_MS = '400';
    pmi = { addStageAttachment: jest.fn(), extractStageAttachmentFields: jest.fn() };
    oplog = { create: jest.fn().mockResolvedValue(undefined) };
    const ref = await Test.createTestingModule({
      controllers: [ProjectManagementController],
      providers: [
        PmiPendingJobService,
        PmiStageUploadService,
        { provide: ProjectManagementService, useValue: pmi },
        { provide: CompanyScopeService, useValue: {} },
        { provide: TimelineService, useValue: {} },
        { provide: TenderDraftService, useValue: {} },
        { provide: ProjectChangeService, useValue: {} },
        { provide: QualificationClauseExtractService, useValue: {} },
        { provide: OperationLogService, useValue: oplog },
        // 拦截器收尾时查项目名：这份测试应用没有数据库，按「没有可查的参数」处理
        { provide: LogResourceService, useValue: { resolve: () => null } },
        { provide: APP_INTERCEPTOR, useClass: OperationLogInterceptor },
      ],
    })
      // 归属守卫要查库：这份测试应用里没有 Prisma，直接放行
      .overrideGuard(PmiOwnershipGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = ref.createNestApplication({ bodyParser: false });
    app.setGlobalPrefix('api');
    // 中间件的挂载顺序同 main.ts：到达打点在解析请求体的中间件之前
    app.use(markRequestArrival);
    app.use(json({ limit: '10mb' }));
    // 这份测试应用没有全局 AuthGuard：登录态由中间件打上去（生产由 AuthGuard 保证存在）
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as Request & { user?: { sub: string; username: string; role: string } }).user = { sub: 'u1', username: 'Swhi-CGZX-05', role: 'staff' };
      next();
    });
    await app.init();
    server = app.getHttpServer() as http.Server;
    await new Promise<void>((resolve) => server.listen(0, resolve));
    port = (server.address() as AddressInfo).port;
  });

  beforeEach(() => {
    pmi.addStageAttachment.mockReset();
    pmi.addStageAttachment.mockResolvedValue({ record: RECORD, absolutePath: '/tmp/tender.pdf' });
    pmi.extractStageAttachmentFields.mockReset();
    pmi.extractStageAttachmentFields.mockResolvedValue({ extractedInfo: EXTRACTED });
    oplog.create.mockClear();
    inflight = [];
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
    for (const k of ['PM_PENDING_WAIT_MS', 'PM_PENDING_MIN_WAIT_MS', 'PM_PENDING_TOTAL_BUDGET_MS']) delete process.env[k];
    Object.assign(process.env, saved);
  });

  it('提取在等待上限内完成：201，响应体是附件记录加 extractedInfo；multipart 里的轮次文本 "2" 按数字 2 交给协调服务', async () => {
    await request(server).post(URL).attach('file', CONTENTS, 'tender.pdf').field('round', '2')
      .expect(201, { ...RECORD, extractedInfo: EXTRACTED });

    expect(pmi.addStageAttachment).toHaveBeenCalledWith(
      'pm-01', 'TENDER_DOCUMENT',
      expect.objectContaining({ originalname: 'tender.pdf', mimetype: 'application/pdf', size: CONTENTS.length, buffer: expect.any(Buffer) }),
      'u1', 2,
    );
  });

  it('提取没等到：仍是 201，带 extractedPending 与单号；操作日志在响应时就记 201，只记一条，不等提取结束', async () => {
    let release!: () => void;
    stubExtraction(() => new Promise((resolve) => { release = () => resolve({ extractedInfo: null }); }));
    try {
      const res = await request(server).post(URL).attach('file', CONTENTS, 'tender.pdf').expect(201);
      expect(res.body).toEqual({ ...RECORD, extractedInfo: null, extractedPending: true, pendingJobId: expect.stringMatching(UUID) });
      // 响应已经发了，提取还没结束：这条操作日志记的是响应的 201，不是等任务结束才补记
      expect(oplog.create).toHaveBeenCalledTimes(1);
      expect(oplog.create.mock.calls[0][0]).toMatchObject({ statusCode: 201, method: 'POST', path: URL, userId: 'u1' });
    } finally {
      release();
      await settleExtractions();
    }
    // 提取结束之后也没有再记第二条
    expect(oplog.create).toHaveBeenCalledTimes(1);
  });

  it('等待期内提取意外失败：仍是 201，带 extractedFailed（附件记录已建好，上传算成功）', async () => {
    // 协调服务为意外失败记的 WARN 带堆栈：静音（它有没有打、打了什么，由 pmi-stage-upload.service.spec.ts 断言）
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    pmi.extractStageAttachmentFields.mockRejectedValue(new Error('提取炸了'));

    await request(server).post(URL).attach('file', CONTENTS, 'tender.pdf').expect(201, { ...RECORD, extractedInfo: null, extractedFailed: true });
  });

  it('请求头一到达就打点：到达时刻早于请求体读完的时刻，并经控制器交给任务登记表', async () => {
    let syncStartedAt = 0;
    pmi.addStageAttachment.mockImplementation(async () => {
      syncStartedAt = Date.now();
      return { record: RECORD, absolutePath: '/tmp/tender.pdf' };
    });
    const run = jest.spyOn(app.get(PmiPendingJobService), 'run');

    const { sentAt } = await postBodyInTwoParts(SLOW_BODY_MS);

    const arrivedAt = run.mock.calls[0][3]?.arrivedAt;
    if (typeof arrivedAt !== 'number') throw new Error('登记表没收到请求到达时刻');
    // 打的是这一次请求的到达时刻，不是别的时刻
    expect(arrivedAt).toBeGreaterThanOrEqual(sentAt);
    // 请求体的后半段是前半段发出 400 毫秒之后才发的：请求体还没读完，到达时刻早就打好了
    expect(syncStartedAt - arrivedAt).toBeGreaterThanOrEqual(SLOW_BODY_MS - 10);
  });

  it('请求体传输占用的时间从等待预算里扣：同样的提取耗时，请求体传得慢就转后台', async () => {
    stubExtraction(() => new Promise((resolve) => setTimeout(() => resolve({ extractedInfo: EXTRACTED }), EXTRACT_MS)));

    // 对照：请求体一下子传完，离到达没多少毫秒，等待仍是整段等待上限，60 毫秒的提取等得到
    await expect(postBodyInTwoParts(0)).resolves.toEqual({ sentAt: expect.any(Number), status: 201, body: { ...RECORD, extractedInfo: EXTRACTED } });
    await settleExtractions();

    // 请求体传了 400 毫秒：总预算用完，只剩 10 毫秒的下限，60 毫秒的提取等不到
    await expect(postBodyInTwoParts(SLOW_BODY_MS)).resolves.toMatchObject({ status: 201, body: { ...RECORD, extractedInfo: null, extractedPending: true } });
    await settleExtractions();
  });
});
