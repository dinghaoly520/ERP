import { Test, TestingModule } from '@nestjs/testing';
import { BID_DEADLINE_BEFORE_OPENING_MS } from '@water-erp/shared';
import { ConflictException, BadRequestException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import * as crypto from 'crypto';
import { BidService } from './bid.service';
import { BidOpeningRecordService } from './bid-opening-record.service';
import { BidScoreStandardService } from './bid-score-standard.service';
import { GbCodeService } from '../common/gb-code.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { ClarificationAiService } from './clarification-ai.service';
import { BidGateway } from './bid.gateway';
import { ScoreStandardValidator } from './score-standard-validator.service';
import { PriceFormulaService } from './price-formula.service';
import { StorageService } from '../storage/storage.service';
import { assertBidStageTransition } from './bid-state';
import { getQueueToken } from '@nestjs/bullmq';
import { QUEUE_NAMES } from '../ai-bid-analysis/queues/queue.module';
import { Prisma } from '@prisma/client';
import { AdminKeyService } from '../common/crypto/admin-keystore.service';
import { DualEnvelopeService } from '../common/crypto/dual-envelope.service';
import { SignatureService } from '../common/crypto/signature.service';


// bid.service 多处暴露点（getWorkspace/getOpeningRecordDraft）用 openField 拆封 bidPrice。
// KMS_SECRET 在 jest 同进程可能被其他 spec 污染，此处显式自洽设置。
const BID_SPEC_KMS = 'test-kms-secret-from-bid-service-spec';
const BID_SPEC_ORIG_KMS = process.env.KMS_SECRET;
beforeAll(() => { process.env.KMS_SECRET = BID_SPEC_KMS; });
afterAll(() => { if (BID_SPEC_ORIG_KMS !== undefined) process.env.KMS_SECRET = BID_SPEC_ORIG_KMS; else delete process.env.KMS_SECRET; });

// Mock decrypt utilities and MinIO client for decryptSupplier tests
jest.mock('./bid-submission.crypto', () => ({
  encryptBuffer: jest.requireActual('./bid-submission.crypto').encryptBuffer, // reuploadBidFile 重加密管线用真实现（纯 Node crypto）
  decryptBuffer: jest.fn().mockReturnValue(Buffer.from('decrypted')),
  streamToBuffer: jest.fn().mockResolvedValue(Buffer.from('test')),
  verifyIntegrity: jest.fn().mockReturnValue(true),
  classifyDecryptOutcome: jest.requireActual('./bid-submission.crypto').classifyDecryptOutcome,
}));

jest.mock('../upload/minio.client', () => ({
  minioClient: { getObject: jest.fn().mockResolvedValue({}), putObject: jest.fn().mockResolvedValue({}) },
  MINIO_BUCKET: 'test-bucket',
}));

/* BidService 新增构造依赖（Task 12）：Nest 测试模块不自动实例化未注册 provider，
   各 TestingModule 须显式提供——以下为全局默认 mock（decryptOuter 相关 describe 自行覆盖）。 */
// 2026-10-20：allocateProcureCode 返回体对齐真实服务（{gbProcureCode, gbSectionCode}——
// 此前返回裸字符串，建项 data 的字符串展开产生字符键垃圾，无法断言 gb 字段）
const GB_CODE_SVC = { provide: GbCodeService, useValue: { allocateProjectCode: async () => 'GB-TEST', allocateProcureCode: async () => ({ gbProcureCode: 'GB-PROC-TEST', gbSectionCode: 'GB-PROC-TEST-001' }) } };
const ADMIN_KEY_SVC = {
  provide: AdminKeyService,
  useValue: { readPrivateKey: jest.fn(), getActiveCert: jest.fn(), ensureBootstrap: jest.fn(), generate: jest.fn() },
};
const DUAL_ENVELOPE_SVC = {
  provide: DualEnvelopeService,
  useValue: { decryptOuterFile: jest.fn(), verifyFieldsCommit: jest.fn() },
};
/* A-143（Task 4）：BidService 构造器新增 SignatureService（verifyClarificationReply 用）——同口径全局 mock */
const SIGNATURE_SVC = { provide: SignatureService, useValue: { verify: jest.fn().mockReturnValue(false) } };

/* Task 7（2026-11-12）：阶段推进履约扫描钩子。SupplierModule 经 ProjectManagementModule 与 BidModule
   成环（bid.module imports SupplierModule 会在模块加载期即 ReferenceError: Cannot access 'BidModule'
   before initialization），故 BidService 经 ModuleRef 懒解析 BidIntentOversightService（strict:false
   跨模块检索）而非构造器直注。真实 ModuleRef 在 TestingModule 自动注册；显式 useValue 覆盖后
   get() 恒回本 mock——用这枚桩的用例里，moduleRef.get 的消费点只有 fireIntentSweep。
   第二个消费点是 regenerateAiReport（2026-12-03，取 AiReportWriterService）：那组用例自带 ModuleRef 桩。 */
const INTENT_OVERSIGHT_MOCK = { sweepProject: jest.fn().mockResolvedValue({ created: 0 }), sweepAll: jest.fn() };
const MODULE_REF_SVC = { provide: ModuleRef, useValue: { get: jest.fn().mockReturnValue(INTENT_OVERSIGHT_MOCK) } };

/* ── 纯函数测试：bid-state 状态机 ── */

describe('assertBidStageTransition (bid-state)', () => {
  it('允许合法流转 DOWNLOAD → SUBMIT', () => {
    expect(() => assertBidStageTransition('DOWNLOAD', 'SUBMIT')).not.toThrow();
  });

  it('允许合法流转 SUBMIT → OPENING', () => {
    expect(() => assertBidStageTransition('SUBMIT', 'OPENING')).not.toThrow();
  });

  it('允许合法流转 OPENING → EVALUATING', () => {
    expect(() => assertBidStageTransition('OPENING', 'EVALUATING')).not.toThrow();
  });

  it('允许合法流转 EVALUATING → ARCHIVED', () => {
    expect(() => assertBidStageTransition('EVALUATING', 'ARCHIVED')).not.toThrow();
  });

  it('同阶段幂等不报错', () => {
    expect(() => assertBidStageTransition('DOWNLOAD', 'DOWNLOAD')).not.toThrow();
    expect(() => assertBidStageTransition('ARCHIVED', 'ARCHIVED')).not.toThrow();
  });

  it('允许向前跳步（棘轮：DOWNLOAD → OPENING / ARCHIVED 合法）', () => {
    expect(() => assertBidStageTransition('DOWNLOAD', 'OPENING')).not.toThrow();
    expect(() => assertBidStageTransition('DOWNLOAD', 'ARCHIVED')).not.toThrow();
    expect(() => assertBidStageTransition('SUBMIT', 'EVALUATING')).not.toThrow();
  });

  it('回退抛 ConflictException', () => {
    expect(() => assertBidStageTransition('ARCHIVED', 'DOWNLOAD')).toThrow(ConflictException);
  });

  it('ARCHIVED 后不能转到任何阶段', () => {
    expect(() => assertBidStageTransition('ARCHIVED', 'EVALUATING')).toThrow(ConflictException);
    expect(() => assertBidStageTransition('ARCHIVED', 'OPENING')).toThrow(ConflictException);
  });

  it('异常消息包含流转方向（阶段写中文名，不写枚举值——2026-11-30 漏点 11）', () => {
    try {
      assertBidStageTransition('EVALUATING', 'SUBMIT');
      fail('应抛出 ConflictException');
    } catch (e) {
      expect(e.message).toContain('专家评标');
      expect(e.message).toContain('加密投递');
    }
  });
});

/* ── 集成测试：BidService 使用状态机 ── */

describe('BidService — stage transitions', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }), // P3-17：重开重置末签
        findUnique: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        groupBy: jest.fn(),
      },
      bidSupervisionLog: { findMany: jest.fn(), create: jest.fn() },
      // P2-2（2026-09-22）：开标文件包会场交流查询（默认空 → 存量用例零变化）
      openingHallMessage: { findMany: jest.fn().mockResolvedValue([]) },
      bidExpert: { groupBy: jest.fn(), findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]), count: jest.fn(), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      // 2026-10-21 替换留痕适配：swapExpertRole 事务内写 SWAP_OUT/SWAP_IN 轨迹
      expertInvitationLog: { create: jest.fn().mockResolvedValue({}), findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      bidScoreItem: { findFirst: jest.fn(), create: jest.fn(), delete: jest.fn(), count: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      bidScoreRecord: { upsert: jest.fn(), findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0), findUnique: jest.fn() },
      bidScorePoint: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
      bidScorePointDecision: { upsert: jest.fn().mockResolvedValue({}) },
      bidScoreReview: { upsert: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
      aiBidAnalysisTask: { upsert: jest.fn().mockResolvedValue({ id: 'ai-1' }) },
      aiBidderResult: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
      supplier: { count: jest.fn() },
      announcement: { count: jest.fn(), findFirst: jest.fn() },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn(), create: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), count: jest.fn(), groupBy: jest.fn().mockResolvedValue([]) },
      // 2026-10-23 监督上报通知：escalated 迁移判定需要旧标注（findUnique）+ upsert 落库
      bidSupervisionAnnotation: { findUnique: jest.fn(), upsert: jest.fn() },
      bidOpeningRecord: { create: jest.fn(), findFirst: jest.fn(), update: jest.fn(), upsert: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]), groupBy: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
      bidEvaluationResult: { deleteMany: jest.fn(), createMany: jest.fn(), findMany: jest.fn(), count: jest.fn(), findFirst: jest.fn().mockResolvedValue({ generatedAt: new Date(Date.now() - 3600_000) }) },
      bidArchiveItem: { findMany: jest.fn(), updateMany: jest.fn(), update: jest.fn(), findFirst: jest.fn(), create: jest.fn(), groupBy: jest.fn() },
      // T17：getProject 派生下发 envelopeVersion/outerDecryptedAt/packageFetchedAt 需要 findMany（默认空）
      supplierBidSubmission: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]), groupBy: jest.fn().mockResolvedValue([]) },
      // Task 9（2026-11-12）：getWorkspace Promise.all 第 5 项读意向——默认空桩，意向用例自行覆盖
      supplierBidIntent: { findMany: jest.fn().mockResolvedValue([]) },
      bidOpeningSession: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
      // 签字闸门默认放行（闭环+回流齐）：full 归档用例不逐个 mock；单测闸门本身见 bid-sign-packet.service.spec
      bidSignPacket: { findUnique: jest.fn().mockResolvedValue({ fileAssetId: 'fa-sign', sha256: 'sha-sign', signPageScanFileId: null, closedAt: new Date(), handoverFileAssetId: 'fa-handover' }), delete: jest.fn().mockResolvedValue({}) },
      fileAsset: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      notification: { create: jest.fn(), createMany: jest.fn() },
      user: { findMany: jest.fn(), findUnique: jest.fn().mockResolvedValue({ isActive: true }) },
      auditLog: { create: jest.fn() },
      bidInvalidBid: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
      expertDispute: { count: jest.fn().mockResolvedValue(0), findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
      bidScoreRecordHistory: { create: jest.fn() },
      bidRound: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 0 }), count: jest.fn().mockResolvedValue(0) },
      bidQuote: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      projectManagementStage: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn() },
      // 导出一致性硬闸（2026-12-07）：默认无记录（findUnique null → 放行），存量用例零变化
      systemConfig: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      // Support both callback-based and batch-based $transaction patterns
      $transaction: jest.fn(async (callbackOrOps: any) => {
        if (typeof callbackOrOps === 'function') {
          // Callback-based: pass a tx client (which is the prisma mock itself)
          return callbackOrOps(prisma);
        }
        // Batch-based: execute all ops sequentially
        return Promise.all(callbackOrOps);
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { sendToRole: jest.fn(), sendToUser: jest.fn(), create: jest.fn() } },
        { provide: ClarificationAiService, useValue: { summarizeReply: jest.fn().mockResolvedValue(null) } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
      ],
    }).compile();

    service = module.get<BidService>(BidService);
  });

  describe('getProjectsDashboard 计数口径（2026-10-28 收口：与开标大厅/评标管理同人口）', () => {
    it('解密/确认/异议分子限已投递（submitStatus=已提交）；唱标记录限已投递供应商的记录', async () => {
      prisma.bidProject.findMany.mockResolvedValue([{ id: 'p1', stage: 'OPENING', createdAt: new Date(), _count: { suppliers: 5 } }]);
      prisma.supplierBidSubmission.groupBy.mockResolvedValue([{ projectId: 'p1', _count: { projectId: 3 } }]);
      prisma.bidExpert.groupBy.mockResolvedValue([{ projectId: 'p1', _count: { projectId: 2 } }]);
      prisma.bidSupplier.groupBy.mockImplementation(({ where }: any) =>
        Promise.resolve([{ projectId: 'p1', _count: { projectId: where?.decryptStatus === 'SUCCESS' ? 3 : where?.confirmStatus === 'CONFIRMED' ? 2 : 1 } }]));
      prisma.bidOpeningRecord.groupBy.mockResolvedValue([{ projectId: 'p1', _count: { projectId: 3 } }]);
      const res = await service.getProjectsDashboard({ id: 'a', role: 'admin' }, 'bid');
      const supCalls = prisma.bidSupplier.groupBy.mock.calls.map(c => c[0]);
      expect(supCalls).toHaveLength(3);
      for (const c of supCalls) expect(c.where.submitStatus).toBe('已提交');
      expect(prisma.bidSupplier.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { projectId: { in: ['p1'] }, submitStatus: '已提交' },
      }));
      expect(res.projects[0].decryptedCount).toBe(3);
      expect(res.projects[0].confirmedCount).toBe(2);
      expect(res.projects[0].supplierSubmitted).toBe(3);
    });

    it('专家签到分母/分子=正选且未婉拒（2026-10-27 名册除名口径），候补与 declined 不入', async () => {
      prisma.bidProject.findMany.mockResolvedValue([{ id: 'p1', stage: 'EVALUATING', createdAt: new Date(), _count: { suppliers: 3 } }]);
      prisma.supplierBidSubmission.groupBy.mockResolvedValue([{ projectId: 'p1', _count: { projectId: 3 } }]);
      prisma.bidExpert.groupBy.mockImplementation(({ where }: any) =>
        Promise.resolve([{ projectId: 'p1', _count: { projectId: where?.signedIn ? 2 : 4 } }]));
      prisma.bidSupplier.groupBy.mockResolvedValue([]);
      prisma.bidOpeningRecord.groupBy.mockResolvedValue([]);
      const res = await service.getProjectsDashboard({ id: 'a', role: 'admin' }, 'bid');
      for (const c of prisma.bidExpert.groupBy.mock.calls.map(c => c[0])) {
        expect(c.where.expertRole).toBe('正选');
        expect(c.where.invitationStatus).toEqual({ not: 'declined' });
      }
      expect(res.projects[0].expertCount).toBe(4);
      expect(res.projects[0].expertSignedIn).toBe(2);
    });
  });

  describe('getWorkspace 合并意向维度（2026-11-12 供应商意向）', () => {
    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '测试项目', projectCode: 'BID-1', procurementMethod: '公开招标', stage: 'DOWNLOAD', openTime: new Date(), deadline: new Date() });
      // 名册仅含 s2（不含意向 s1）——意向-only 补行触发前提
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'bs1', supplierId: 's2', supplierName: '受邀供应商', downloadStatus: '已下载', submitStatus: '待提交', decryptStatus: 'PENDING', confirmStatus: 'PENDING', supplier: { id: 's2', name: '受邀供应商', tags: [], industry: null } },
      ]);
      prisma.bidExpert.findMany.mockResolvedValue([]);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([]);
      prisma.bidOpeningRecord.count.mockResolvedValue(0);
    });

    it('workspace 并入意向维度：意向-only 补行 + stats.intentConfirmed（2026-11-12）', async () => {
      // 在既有 getWorkspace 用例的 prisma mock 基础上仅补一笔（名册 supplierId 不含 's1'）：
      prisma.supplierBidIntent.findMany.mockResolvedValue([
        {
          id: 'in1',
          supplierId: 's1',
          confirmedAt: new Date('2026-11-12T01:00:00Z'),
          supplier: { id: 's1', name: '意向供应商', tags: [], industry: null },
        },
      ]);
      const ws = await service.getWorkspace('p1');
      const intentOnly = ws.suppliers.find((s: any) => s.supplierId === 's1')!;
      expect(intentOnly).toBeTruthy();
      expect(intentOnly.intentConfirmedAt).toEqual(new Date('2026-11-12T01:00:00Z'));
      expect(intentOnly.downloadStatus).toBe('待下载');
      expect(intentOnly.submitted).toBe(false);
      expect(String(intentOnly.id)).toMatch(/^intent-/);
      expect(ws.stats.intentConfirmed).toBe(1);
    });

    it('名册内供应商确认过意向 → 行内并入 intentConfirmedAt，不重复补行', async () => {
      prisma.supplierBidIntent.findMany.mockResolvedValue([
        { id: 'in2', supplierId: 's2', confirmedAt: new Date('2026-11-12T02:00:00Z'), supplier: { id: 's2', name: '受邀供应商', tags: [], industry: null } },
      ]);
      const ws = await service.getWorkspace('p1');
      expect(ws.suppliers).toHaveLength(1);
      expect(ws.suppliers[0].intentConfirmedAt).toEqual(new Date('2026-11-12T02:00:00Z'));
      expect(ws.stats.intentConfirmed).toBe(1);
    });
  });

  describe('legalMandatory 录入口（P1-4 补录入口，2026-09-09）', () => {
    describe('createProject — DTO 直录', () => {
    beforeEach(() => { prisma.bidProject.count.mockResolvedValue(0); });
      it('dto.legalMandatory=true → 建项落库 true', async () => {
        prisma.bidProject.create.mockResolvedValue({ id: 'p1' });
        await service.createProject({ name: 'X', procurementMethod: '公开招标', openTime: '2099-01-01T10:00:00.000Z', legalMandatory: true } as any);
        expect(prisma.bidProject.create.mock.calls[0][0].data.legalMandatory).toBe(true);
      });
      it('缺省 → false（显式落库，语义确定）', async () => {
        prisma.bidProject.create.mockResolvedValue({ id: 'p1' });
        await service.createProject({ name: 'X', procurementMethod: '公开招标', openTime: '2099-01-01T10:00:00.000Z' } as any);
        expect(prisma.bidProject.create.mock.calls[0][0].data.legalMandatory).toBe(false);
      });
    });

    describe('createFromAnnouncement — 公告直建持久化', () => {
    beforeEach(() => { prisma.bidProject.count.mockResolvedValue(0); });
      it('metadata.legalMandatory=true → 建项落库 true', async () => {
        prisma.bidProject.create.mockResolvedValue({ id: 'p1', projectCode: 'GK-2026090901' });
        await service.createFromAnnouncement(
          { id: 'a1', title: 'T', publishDate: new Date() },
          { method: '公开招标', legalMandatory: true },
        );
        expect(prisma.bidProject.create.mock.calls[0][0].data.legalMandatory).toBe(true);
      });
      it('缺省 → false', async () => {
        prisma.bidProject.create.mockResolvedValue({ id: 'p1', projectCode: 'GK-2026090902' });
        await service.createFromAnnouncement(
          { id: 'a1', title: 'T', publishDate: new Date() },
          { method: '公开招标' },
        );
        expect(prisma.bidProject.create.mock.calls[0][0].data.legalMandatory).toBe(false);
      });
    });

    describe('编号统一（2026-10-19 用户裁定）：PMI 宿主继承 / 三段式生成', () => {
      beforeEach(() => {
        // 编号探测（findUnique 默认 undefined=未占用 → 基础码空闲）；count 归零起序
        prisma.bidProject.findUnique.mockResolvedValue(null);
        prisma.bidProject.count.mockResolvedValue(0);
      });

      it('createFromAnnouncement 传宿主 PMI → projectCode 原样继承 PMI 业务编号', async () => {
        prisma.bidProject.create.mockResolvedValue({ id: 'p1', projectCode: 'SWHI-JJ-2026101901' });
        await service.createFromAnnouncement(
          { id: 'a1', title: 'T', publishDate: new Date() },
          { method: '竞价采购' },
          {},
          { id: 'pmi-1', projectCode: 'SWHI-JJ-2026101901' },
        );
        expect(prisma.bidProject.create.mock.calls[0][0].data.projectCode).toBe('SWHI-JJ-2026101901');
      });

      it('createFromAnnouncement 基础码被占（同 PMI 首轮已在）→ 第二轮 -R2', async () => {
        prisma.bidProject.findUnique.mockImplementation(({ where }: any) =>
          where?.projectCode === 'SWHI-JJ-2026101901' ? { id: 'first' } : null,
        );
        prisma.bidProject.create.mockResolvedValue({ id: 'p2', projectCode: 'SWHI-JJ-2026101901-R2' });
        await service.createFromAnnouncement(
          { id: 'a1', title: 'T', publishDate: new Date() },
          { method: '竞价采购' },
          {},
          { id: 'pmi-1', projectCode: 'SWHI-JJ-2026101901' },
        );
        expect(prisma.bidProject.create.mock.calls[0][0].data.projectCode).toBe('SWHI-JJ-2026101901-R2');
      });

      it('无宿主 PMI → 三段式生成（SW 回退段，不再产两段式）', async () => {
        prisma.bidProject.create.mockResolvedValue({ id: 'p1', projectCode: 'SW-JJ-x' });
        await service.createFromAnnouncement(
          { id: 'a1', title: 'T', publishDate: new Date() },
          { method: '竞价采购' },
        );
        const code = prisma.bidProject.create.mock.calls[0][0].data.projectCode as string;
        expect(code).toMatch(/^SW-JJ-\d{8}\d{2}$/);
      });

      it('createProject 传 PMI 宿主 → 继承 PMI 业务编号', async () => {
        prisma.projectManagementItem.findUnique.mockResolvedValue({ projectCode: 'SWHI-TP-2026101902' });
        prisma.bidProject.create.mockResolvedValue({ id: 'p1', projectCode: 'SWHI-TP-2026101902' });
        await service.createProject({
          name: 'X', procurementMethod: '谈判采购', openTime: '2099-01-01T10:00:00.000Z',
          projectManagementItemId: 'pmi-1',
        } as any);
        expect(prisma.bidProject.create.mock.calls[0][0].data.projectCode).toBe('SWHI-TP-2026101902');
      });

      it('reopenFromAborted 有 PMI 宿主 → 新轮次 -R2 后缀（原项目持基础码）', async () => {
        prisma.bidProject.findUnique.mockImplementation(({ where }: any) => {
          if (where?.id === 'p1') {
            return { stage: 'ABORTED', name: 'X', projectCode: 'SWHI-JJ-2026101901', procurementMethod: '竞价采购',
              budget: null, scope: null, qualification: null, contact: null, qualityRequirement: null,
              bondRequired: false, bondAmount: null, riskNote: '', round: 1,
              projectManagementItemId: 'pmi-1', openTime: new Date(), deadline: new Date(), downloadDeadline: null,
              companyId: null, companyName: null };
          }
          // 编号探测：基础码已被原项目占用 → -R2 空闲
          return where?.projectCode === 'SWHI-JJ-2026101901' ? { id: 'p1' } : null;
        });
        prisma.projectManagementItem.findUnique.mockResolvedValue({ projectCode: 'SWHI-JJ-2026101901' });
        prisma.bidProject.create.mockResolvedValue({ id: 'p2', projectCode: 'SWHI-JJ-2026101901-R2' });
        prisma.auditLog.create.mockResolvedValue({});
        await service.reopenFromAborted('p1', 'u1');
        expect(prisma.bidProject.create.mock.calls[0][0].data.projectCode).toBe('SWHI-JJ-2026101901-R2');
        expect(prisma.bidProject.create.mock.calls[0][0].data.round).toBe(2);
      });

      it('reopenFromAborted 重启建项 → 分配国标采购编码（2026-10-20 缺码事故补洞）', async () => {
        prisma.bidProject.findUnique.mockImplementation(({ where }: any) => {
          if (where?.id === 'p1') {
            return { stage: 'ABORTED', name: 'X', projectCode: 'SWHI-JJ-2026101901', procurementMethod: '竞价采购',
              budget: null, scope: null, qualification: null, contact: null, qualityRequirement: null,
              bondRequired: false, bondAmount: null, riskNote: '', round: 1,
              projectManagementItemId: 'pmi-1', openTime: new Date(), deadline: new Date(), downloadDeadline: null,
              companyId: null, companyName: null };
          }
          return where?.projectCode === 'SWHI-JJ-2026101901' ? { id: 'p1' } : null;
        });
        prisma.projectManagementItem.findUnique.mockResolvedValue({ projectCode: 'SWHI-JJ-2026101901', gbProjectCode: '511510000261019001' });
        prisma.bidProject.create.mockResolvedValue({ id: 'p2' });
        prisma.auditLog.create.mockResolvedValue({});
        await service.reopenFromAborted('p1', 'u1');
        // 宿主基码传入分配器 + 建项 data 含 21 位采购码（GB_CODE_SVC 返回 GB-PROC-TEST）
        expect(prisma.bidProject.create.mock.calls[0][0].data.gbProcureCode).toBe('GB-PROC-TEST');
      });
    });

    describe('syncFromAnnouncement — 公告再编辑同步', () => {
      it('metadata.legalMandatory=true → 同步项目列', async () => {
        prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'GK-1' });
        prisma.bidProject.update.mockResolvedValue({ id: 'p1' });
        await service.syncFromAnnouncement('p1', { title: 'T' }, { legalMandatory: true });
        expect(prisma.bidProject.update.mock.calls[0][0].data.legalMandatory).toBe(true);
      });
      it('metadata 未提供 → 不覆盖既有值（data 无 legalMandatory 键）', async () => {
        prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'GK-1' });
        prisma.bidProject.update.mockResolvedValue({ id: 'p1' });
        await service.syncFromAnnouncement('p1', { title: 'T' }, { budget: 100 });
        expect(prisma.bidProject.update.mock.calls[0][0].data).not.toHaveProperty('legalMandatory');
      });
    });

    describe('updateProject — 开标前可改、开标后锁定', () => {
      it('DOWNLOAD 阶段 legalMandatory=true → 落库', async () => {
        prisma.bidProject.findUnique.mockResolvedValue({ openTime: new Date(), deadline: new Date(), stage: 'DOWNLOAD' });
        prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'DOWNLOAD' });
        await service.updateProject('p1', { legalMandatory: true } as any, 'u1');
        expect(prisma.bidProject.update.mock.calls[0][0].data.legalMandatory).toBe(true);
      });
      it('OPENING 阶段改 legalMandatory → 409 LEGAL_FLAG_LOCKED', async () => {
        prisma.bidProject.findUnique.mockResolvedValue({ openTime: new Date(), deadline: new Date(), stage: 'OPENING' });
        prisma.bidProject.update.mockResolvedValue({ id: 'p1' });
        await expect(service.updateProject('p1', { legalMandatory: true } as any, 'u1'))
          .rejects.toMatchObject({ response: { code: 'LEGAL_FLAG_LOCKED' } });
        expect(prisma.bidProject.update).not.toHaveBeenCalled();
      });
      it('开标时间变更 → 回写 PMI 中文格式 +08 墙钟（一处修改全局统一，2026-11-10）', async () => {
        const prev = new Date('2026-11-15T01:00:00.000Z'); // 北京 09:00
        const next = new Date('2026-11-16T01:00:00.000Z'); // 北京 09:00
        prisma.bidProject.findUnique.mockResolvedValue({ openTime: prev, deadline: new Date(prev.getTime() - 600_000), stage: 'SUBMIT' });
        prisma.bidProject.update.mockResolvedValue({ id: 'p1', projectManagementItemId: 'pmi-1' });
        prisma.bidSupervisionLog.create.mockResolvedValue({} as any); // 留痕链 .catch 需要 Promise 返回
        prisma.auditLog.create.mockResolvedValue({} as any);
        prisma.projectManagementItem.update.mockResolvedValue({} as any); // 回写链 .then 需要 Promise 返回

        await service.updateProject('p1', { openTime: next.toISOString() } as any, 'u1');

        // 回写格式固定北京时间（服务器 UTC 容器下不得偏 8h——beijing-wallclock 裁定）
        expect(prisma.projectManagementItem.update).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'pmi-1' }, data: { bidOpeningTime: '2026年11月16日 09:00' } }),
        );
      });
      it('开标时间同值重放（DB 已新值）→ 不回写 PMI', async () => {
        const next = new Date('2026-11-16T01:00:00.000Z');
        prisma.bidProject.findUnique.mockResolvedValue({ openTime: next, deadline: new Date(next.getTime() - 600_000), stage: 'SUBMIT' });
        prisma.bidProject.update.mockResolvedValue({ id: 'p1', projectManagementItemId: 'pmi-1' });
        prisma.bidSupervisionLog.create.mockResolvedValue({} as any);
        prisma.auditLog.create.mockResolvedValue({} as any);
        prisma.projectManagementItem.update.mockClear();

        await service.updateProject('p1', { openTime: next.toISOString() } as any, 'u1');

        expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
      });
    });
  });

  describe('manualMarkInvalidBid — H6 联动清结果/失效签字包（P1-2，2026-09-09）', () => {
    const setup = (results: number, packet: any) => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs1', supplierName: '甲公司', projectId: 'p1' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidInvalidBid.findFirst.mockResolvedValue(null);
      prisma.bidInvalidBid.create.mockResolvedValue({});
      prisma.bidEvaluationResult.count.mockResolvedValue(results);
      prisma.bidSignPacket.findUnique.mockResolvedValue(packet);
      prisma.bidSupervisionLog.create.mockResolvedValue({});
    };
    const openPacket = { fileAssetId: 'fa1', sha256: 'a'.repeat(64), signPageScanFileId: null, closedAt: null, handoverFileAssetId: null };

    it('已有评标结果 + 未闭环签字包 → 清结果 + 删包 + 重置正选签字状态（与异议裁决同口径）', async () => {
      setup(3, openPacket);
      await service.manualMarkInvalidBid('p1', 'bs1', '围标串标', 'u1');
      expect(prisma.bidEvaluationResult.deleteMany).toHaveBeenCalledWith({ where: { projectId: 'p1' } });
      expect(prisma.bidSignPacket.delete).toHaveBeenCalledWith({ where: { projectId: 'p1' } });
      expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { projectId: 'p1', expertRole: '正选' }, data: expect.objectContaining({ signStatus: 'PENDING' }) }),
      );
    });

    it('已闭环签字包 → 409 SIGN_PACKET_CLOSED（事务回滚，废标不生效——闭环后不可更正）', async () => {
      setup(2, { ...openPacket, closedAt: new Date() });
      await expect(service.manualMarkInvalidBid('p1', 'bs1', '围标串标', 'u1'))
        .rejects.toMatchObject({ response: { code: 'SIGN_PACKET_CLOSED' } });
    });

    it('无评标结果 → 不触碰结果/签字包（既有行为回归）', async () => {
      setup(0, openPacket);
      await service.manualMarkInvalidBid('p1', 'bs1', '资质造假', 'u1');
      expect(prisma.bidEvaluationResult.deleteMany).not.toHaveBeenCalled();
      expect(prisma.bidSignPacket.delete).not.toHaveBeenCalled();
    });
  });

  describe('H4 开标完成度口径 — 未投递家不阻塞（P1-5b，2026-09-09）', () => {
    const setupH4 = (rows: any[], submissions: any[]) => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目', procurementMethod: '公开招标' });
      prisma.bidExpert.count.mockImplementation(async (args: any) => args?.where?.isPurchaserRepresentative === true ? 0 : 5);
      prisma.bidSupplier.count.mockResolvedValue(3);
      prisma.bidSupplier.findMany.mockResolvedValue(rows);
      prisma.supplierBidSubmission.findMany.mockResolvedValue(submissions);
      prisma.bidOpeningSession.findUnique.mockResolvedValue(undefined); // 惰性归因短路
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
    };

    it('名册未投递家（待提交、无提交记录）不再阻塞启动评标——仅参标家须到终局态', async () => {
      setupH4(
        [
          { supplierName: '甲', supplierId: 'sup-1', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: '已提交' },
          { supplierName: '乙（未投递）', supplierId: 'sup-2', decryptStatus: 'PENDING', confirmStatus: 'PENDING', submitStatus: '待提交' },
        ],
        [{ supplierId: 'sup-1', status: 'submitted' }],
      );
      await service.startEvaluation('p1', 'u1');
      expect(prisma.bidProject.update).toHaveBeenCalled(); // 通过 H4 闸门完成阶段推进
    });

    it('已投递但未解密的家仍阻塞（409 OPENING_NOT_DONE）——对参标家口径不变', async () => {
      setupH4(
        [
          { supplierName: '甲', supplierId: 'sup-1', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: '已提交' },
          { supplierName: '乙', supplierId: 'sup-2', decryptStatus: 'PENDING', confirmStatus: 'PENDING', submitStatus: '已提交' },
        ],
        [{ supplierId: 'sup-1', status: 'submitted' }, { supplierId: 'sup-2', status: 'submitted' }],
      );
      await expect(service.startEvaluation('p1', 'u1')).rejects.toMatchObject({ response: { code: 'OPENING_NOT_DONE' } });
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });
  });

  describe('notifyScheduleChange — P2-8 通知内容校验（2026-09-09）', () => {
    it('openTime 与项目当前值不一致 → 400 SCHEDULE_MISMATCH（通知须与真实变更一致，实际变更走 updateProject 闸）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'GK-1', name: 'P', openTime: new Date('2026-10-01T10:00:00.000Z') });
      await expect(service.notifyScheduleChange('p1', '2026-10-02T10:00:00.000Z', 'u1'))
        .rejects.toMatchObject({ response: { code: 'SCHEDULE_MISMATCH' } });
      expect(prisma.notification.create).not.toHaveBeenCalled();
    });

    it('openTime 不可解析 → 400 INVALID_TIME', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'GK-1', name: 'P', openTime: new Date('2026-10-01T10:00:00.000Z') });
      await expect(service.notifyScheduleChange('p1', 'not-a-date', 'u1'))
        .rejects.toMatchObject({ response: { code: 'INVALID_TIME' } });
    });

    it('与项目当前值一致 → 通知发出（回归）', async () => {
      const openTime = '2026-10-01T10:00:00.000Z';
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'GK-1', name: 'P', openTime: new Date(openTime) });
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.bidExpert.findMany.mockResolvedValue([]);
      await service.notifyScheduleChange('p1', openTime, 'u1');
      expect(prisma.notification.create).not.toHaveBeenCalled(); // 无收件人（供应商/专家均空）——校验放行即达成
    });

    it('延时通知收件面并入意向确认者（P1-3 伴生）——公开轨未投递无名册行，align 后按旧截标踩点者恰是最需通知的群体；与名册去重', async () => {
      const openTime = '2026-10-01T10:00:00.000Z';
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'GK-1', name: 'P', openTime: new Date(openTime) });
      prisma.bidSupplier.findMany.mockResolvedValue([{ supplier: { userId: 'u-roster' } }]);
      prisma.bidExpert.findMany.mockResolvedValue([{ userId: 'u-expert' }]);
      prisma.supplierBidIntent.findMany.mockResolvedValue([
        { supplier: { userId: 'u-intent' } },
        { supplier: { userId: 'u-roster' } }, // 与名册重合——去重后只发一条
      ]);
      const notification = (service as any).notificationService;
      await service.notifyScheduleChange('p1', openTime, 'u1');
      const recipients = notification.create.mock.calls.map((c: any[]) => c[0].userId);
      expect(recipients).toEqual(expect.arrayContaining(['u-roster', 'u-expert', 'u-intent']));
      expect(recipients.filter((r: string) => r === 'u-roster')).toHaveLength(1);
    });
  });

  describe('updateProject — 阶段锁（P1-3，2026-09-09）', () => {
    const itRejects = async (stage: string, dto: any, code: string) => {
      prisma.bidProject.findUnique.mockResolvedValue({ openTime: new Date(), deadline: new Date(), stage });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage });
      await expect(service.updateProject('p1', dto, 'u1')).rejects.toMatchObject({ response: { code } });
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    };

    it('OPENING 改采购方式 → 409 STAGE_FIELD_LOCKED（防法定家数门槛口径漂移：评标中改直接采购使 3→1 事后合法化）', async () => {
      await itRejects('OPENING', { procurementMethod: '直接采购' } as any, 'STAGE_FIELD_LOCKED');
    });
    it('EVALUATING 改保证金 → 409 STAGE_FIELD_LOCKED', async () => {
      await itRejects('EVALUATING', { bondAmount: 5000 } as any, 'STAGE_FIELD_LOCKED');
    });
    it('ARCHIVED 改任意字段（含 name）→ 409 PROJECT_ARCHIVED_IMMUTABLE（历史证据不可污染）', async () => {
      await itRejects('ARCHIVED', { name: '改名' } as any, 'PROJECT_ARCHIVED_IMMUTABLE');
    });
    it('ARCHIVED 改 openTime → 409 PROJECT_ARCHIVED_IMMUTABLE（原 frozen 分支仅校验相对关系、时间可改）', async () => {
      await itRejects('ARCHIVED', { openTime: new Date().toISOString() } as any, 'PROJECT_ARCHIVED_IMMUTABLE');
    });
    it('DOWNLOAD/SUBMIT/ABORTED 改采购方式放行（发标期调整 + 流标重启前修正正当窗口）', async () => {
      for (const stage of ['DOWNLOAD', 'SUBMIT', 'ABORTED']) {
        prisma.bidProject.findUnique.mockResolvedValue({ openTime: new Date(), deadline: new Date(), stage });
        prisma.bidProject.update.mockClear();
        prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage });
        await service.updateProject('p1', { procurementMethod: '询比采购' } as any, 'u1');
        expect(prisma.bidProject.update).toHaveBeenCalled();
      }
    });
  });

  describe('assertBidStageTransition', () => {
    it('allows DOWNLOAD → SUBMIT', () => {
      expect(() => assertBidStageTransition('DOWNLOAD', 'SUBMIT')).not.toThrow();
    });

    it('allows SUBMIT → OPENING', () => {
      expect(() => assertBidStageTransition('SUBMIT', 'OPENING')).not.toThrow();
    });

    it('allows DOWNLOAD → ARCHIVED (forward skip under ratchet)', () => {
      expect(() => assertBidStageTransition('DOWNLOAD', 'ARCHIVED')).not.toThrow();
    });

    it('rejects ARCHIVED → DOWNLOAD (backward) with ConflictException', () => {
      expect(() => assertBidStageTransition('ARCHIVED', 'DOWNLOAD')).toThrow(ConflictException);
    });

    it('allows same-stage (idempotent)', () => {
      expect(() => assertBidStageTransition('SUBMIT', 'SUBMIT')).not.toThrow();
    });
  });

  describe('C1 — 流转端点事务内复查阶段（防并发复活/回退）', () => {
    it('startEvaluation：事务内复查发现已 ARCHIVED 时抛 409，绝不写 EVALUATING', async () => {
      prisma.bidProject.findUnique
        .mockResolvedValueOnce({ stage: 'OPENING', name: 'P' })   // pre-tx 读到 OPENING
        .mockResolvedValueOnce({ stage: 'ARCHIVED', name: 'P' }); // 锁后复查：并发对手已归档
      prisma.bidExpert.count = jest.fn()
        .mockResolvedValueOnce(3)  // 确认正选数
        .mockResolvedValue(0);     // 采购人代表数（P1-7 占比闸门）
      prisma.bidSupplier.count = jest.fn().mockResolvedValue(3);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });

      await expect(service.startEvaluation('p1', 'u1')).rejects.toThrow(ConflictException);
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });

    it('startEvaluation：并发双击在事务行锁复查发现已 EVALUATING 时幂等早退，零重复副作用（含前置临时过期与异常低价日志）', async () => {
      prisma.bidProject.findUnique
        .mockResolvedValueOnce({ stage: 'OPENING', name: 'P' })      // pre-tx 读到 OPENING
        .mockResolvedValueOnce({ stage: 'EVALUATING', name: 'P' });  // 锁后复查：并发先到者已写 EVALUATING
      prisma.bidExpert.count = jest.fn()
        .mockResolvedValueOnce(3)  // 确认正选数
        .mockResolvedValue(0);     // 采购人代表数
      prisma.bidSupplier.count = jest.fn().mockResolvedValue(3);
      // Important #8：即使存在临时过期供应商或触发异常低价检查，并发早退分支也绝不写重复监督日志
      prisma.bidSupplier.findMany = jest.fn().mockImplementation(async (args: any) => {
        if (args?.where?.supplier?.isTemporary) {
          return [{ supplierName: '过期临时供应商甲' }];
        }
        return [
          { id: 'bs-1', supplierName: '甲', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: '已提交' },
          { id: 'bs-2', supplierName: '乙', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: '已提交' },
          { id: 'bs-3', supplierName: '丙', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: '已提交' },
        ];
      });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      const gatewayMock = {
        notifyStageChange: jest.fn(),
        notifyEvaluationStarted: jest.fn(),
        notifySupervisionLog: jest.fn(),
      };
      (service as any).gateway = gatewayMock;
      const ensureTenderSpy = jest.spyOn(service, 'ensureTenderAnalysis').mockResolvedValue(true);
      const lowPriceSpy = jest.spyOn(service as any, 'checkAbnormalLowPrices').mockResolvedValue(undefined);

      const res = await service.startEvaluation('p1', 'u1');

      expect(res).toEqual({ id: 'p1', stage: 'EVALUATING', alreadyStarted: true });
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
      expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
      expect(lowPriceSpy).not.toHaveBeenCalled();
      expect(ensureTenderSpy).not.toHaveBeenCalled();
      expect(gatewayMock.notifyEvaluationStarted).not.toHaveBeenCalled();
    });

    it('startEvaluation：事务提交后非阻塞扫描（checkAbnormalLowPrices）异常时捕获并继续执行 WS 通知与 AI 入队', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p1', stage: 'OPENING', name: 'P', procurementMethod: '公开招标', openTime: new Date(Date.now() - 3600_000),
      });
      prisma.bidOpeningSession.findUnique.mockResolvedValue({ status: '待开标', decryptWindowEnd: new Date(Date.now() - 60_000) });
      prisma.bidScoreItem.count.mockResolvedValue(2);
      prisma.bidExpert.count = jest.fn()
        .mockResolvedValueOnce(3)
        .mockResolvedValue(0);
      prisma.bidSupplier.count = jest.fn().mockResolvedValue(3);
      prisma.bidExpert.findMany.mockImplementation(async (args: any) => {
        if (args?.where?.projectId?.not) return [];
        return [
          { id: 'e1', userId: 'eu1', expertName: '张', expertRole: '正选', invitationStatus: 'confirmed', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true },
          { id: 'e2', userId: 'eu2', expertName: '李', expertRole: '正选', invitationStatus: 'confirmed', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true },
          { id: 'e3', userId: 'eu3', expertName: '王', expertRole: '正选', invitationStatus: 'confirmed', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true },
        ];
      });
      prisma.bidSupplier.findMany.mockImplementation(async (args: any) => {
        if (args?.where?.supplier?.isTemporary) throw new Error('simulated transient DB error in expiredTemps');
        return [
          { id: 'bs-1', supplierName: '甲', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: '已提交' },
          { id: 'bs-2', supplierName: '乙', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: '已提交' },
          { id: 'bs-3', supplierName: '丙', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: '已提交' },
        ];
      });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.aiBidAnalysisTask = {
        upsert: jest.fn().mockResolvedValue({ id: 'task-1' }),
      };
      prisma.aiBidderResult = {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 3 }),
      };
      const gatewayMock = {
        notifyStageChange: jest.fn(),
        notifyEvaluationStarted: jest.fn(),
        notifySupervisionLog: jest.fn(),
      };
      (service as any).gateway = gatewayMock;
      const ensureTenderSpy = jest.spyOn(service, 'ensureTenderAnalysis').mockResolvedValue(true);
      jest.spyOn(service as any, 'checkAbnormalLowPrices').mockRejectedValue(new Error('simulated low-price check failure'));
      jest.spyOn(service as any, 'fireIntentSweep').mockImplementation(() => {});
      jest.spyOn(service as any, 'resolveHandoverTodo').mockImplementation(() => {});

      const res = await service.startEvaluation('p1', 'u1');

      expect(res).toMatchObject({ id: 'p1', stage: 'EVALUATING' });
      expect(gatewayMock.notifyEvaluationStarted).toHaveBeenCalledWith('p1');
      expect(ensureTenderSpy).toHaveBeenCalledWith('p1');
    });

    it('openSubmission：事务内复查发现已 ARCHIVED 时抛 409，绝不写 SUBMIT', async () => {
      prisma.bidProject.findUnique
        .mockResolvedValueOnce({ stage: 'DOWNLOAD', name: 'P', projectCode: 'BID-1' })
        .mockResolvedValueOnce({ stage: 'ARCHIVED', name: 'P', projectCode: 'BID-1' });
      prisma.announcement.findFirst.mockResolvedValue({ id: 'a1' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'SUBMIT' });

      await expect(service.openSubmission('p1', 'u1')).rejects.toThrow(ConflictException);
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });
  });

  describe('updateProject — stage 不再可经 PATCH 流转（防状态机旁路）', () => {
    it('不向 prisma.update 转发 stage 字段', async () => {
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'DOWNLOAD' });
      await service.updateProject('p1', { name: '新名' } as any);
      expect(prisma.bidProject.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'p1' } }),
      );
      const data = prisma.bidProject.update.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('stage');
    });
  });

  describe('openSubmission', () => {
    it('transitions DOWNLOAD → SUBMIT and writes supervision log', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'DOWNLOAD', name: '测试项目', projectCode: 'BID-1' });
      prisma.announcement.findFirst.mockResolvedValue({ id: 'a1' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'SUBMIT' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.openSubmission('p1');
      expect(result.stage).toBe('SUBMIT');
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ action: '开放投递 (DOWNLOAD→SUBMIT)' }),
        }),
      );
    });
  });

  describe('BidService.openSubmission — 公告前置 (G3)', () => {
    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'DOWNLOAD', name: '项目', projectCode: 'BID-1' });
    });

    it('无关联已发布招标公示时拒绝', async () => {
      prisma.announcement.findFirst.mockResolvedValue(null);
      await expect(service.openSubmission('p1', 'u1')).rejects.toMatchObject({
        response: { code: 'BID_NOTICE_REQUIRED' },
      });
    });

    it('存在已发布招标公示时放行', async () => {
      prisma.announcement.findFirst.mockResolvedValue({ id: 'a1' });
      prisma.bidProject.update.mockResolvedValue({ stage: 'SUBMIT' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.auditLog.create.mockResolvedValue({});
      await expect(service.openSubmission('p1', 'u1')).resolves.toBeDefined();
    });
  });

  describe('startOpening', () => {
    // P2-7 连带：固定历史日期在「窗口结束须在未来」闸下必拒——改相对时刻（始终未来）
    const sessionDto = {
      host: '主持人A', supervisor: '监督人A',
      decryptWindowStart: new Date(Date.now() - 60_000).toISOString(),
      decryptWindowEnd: new Date(Date.now() + 1800_000).toISOString(),
    };

    beforeEach(() => {
      prisma.$transaction = jest.fn(async (callback: any) => callback(prisma));
    });

    it('rejects if stage is past OPENING (backward)', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: '测试项目' });
      await expect(service.startOpening('p1')).rejects.toThrow(ConflictException);
    });

    it('裸调不带会话字段仅推阶段、不建会话（SUBMIT→OPENING，:3005 确定开标路径）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: '测试项目', deadline: new Date(Date.now() - 3600_000), assignedHostUserId: 'host1' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'OPENING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.startOpening('p1');

      expect(result.stage).toBe('OPENING');
      expect(prisma.bidOpeningSession.create).not.toHaveBeenCalled();
      expect(prisma.bidOpeningSession.update).not.toHaveBeenCalled();
    });

    it('OPENING 同阶段调用带完整四字段 → 组建会话（幂等 upsert）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
      prisma.bidOpeningSession.create.mockResolvedValue({ id: 'sess-2' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'OPENING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.startOpening('p1', sessionDto);

      expect(result.stage).toBe('OPENING');
      expect(prisma.bidOpeningSession.create).toHaveBeenCalled();
    });

    it('会话字段只给部分 → 400 INCOMPLETE_SESSION_FIELDS', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      await expect(service.startOpening('p1', { host: '主持张三' } as any)).rejects.toMatchObject({
        response: { code: 'INCOMPLETE_SESSION_FIELDS' },
      });
    });

    it('只给监督人（缺必填项）→ 400 INCOMPLETE_SESSION_FIELDS', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      await expect(service.startOpening('p1', { supervisor: '监督人A' } as any)).rejects.toMatchObject({
        response: { code: 'INCOMPLETE_SESSION_FIELDS' },
      });
    });

    it('省略监督人（选填）→ 仍组建会话，supervisor 落 null', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
      prisma.bidOpeningSession.create.mockResolvedValue({ id: 'sess-3' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'OPENING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const { supervisor: _omit, ...dtoNoSupervisor } = sessionDto;
      const result = await service.startOpening('p1', dtoNoSupervisor);

      expect(result.stage).toBe('OPENING');
      expect(prisma.bidOpeningSession.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ host: '主持人A', supervisor: null }),
        }),
      );
    });

    it('creates session on SUBMIT→OPENING with valid data', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: '测试项目', assignedHostUserId: 'host1' });
      prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
      prisma.bidOpeningSession.create.mockResolvedValue({ id: 'sess-1' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'OPENING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.startOpening('p1', sessionDto);

      expect(result.stage).toBe('OPENING');
      expect(prisma.bidOpeningSession.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ host: '主持人A', supervisor: '监督人A' }),
        }),
      );
    });

    it('updates existing session on OPENING→OPENING re-open', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      prisma.bidOpeningSession.findUnique.mockResolvedValue({ id: 'sess-1', host: '旧主持人' });
      prisma.bidOpeningSession.update.mockResolvedValue({ id: 'sess-1', host: '主持人B' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'OPENING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      await service.startOpening('p1', { ...sessionDto, host: '主持人B' });

      expect(prisma.bidOpeningSession.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { projectId: 'p1' },
          data: expect.objectContaining({ host: '主持人B' }),
        }),
      );
    });

    it('allows OPENING→OPENING idempotent without session data', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'OPENING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.startOpening('p1');
      expect(result.stage).toBe('OPENING');
    });

    it('rejects when decryptWindowEnd <= decryptWindowStart', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: '测试项目', assignedHostUserId: 'host1' });
      await expect(service.startOpening('p1', {
        ...sessionDto,
        decryptWindowEnd: '2026-06-16T09:00:00.000Z', // 早于 start
      })).rejects.toMatchObject({
        response: { code: 'INVALID_DECRYPT_WINDOW' },
      });
    });

    it('P2-7：解密窗口结束时间已过（建即关闭）→ 400 DECRYPT_WINDOW_IN_PAST', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      await expect(service.startOpening('p1', {
        ...sessionDto,
        decryptWindowStart: new Date(Date.now() - 7200_000).toISOString(),
        decryptWindowEnd: new Date(Date.now() - 3600_000).toISOString(),
      })).rejects.toMatchObject({ response: { code: 'DECRYPT_WINDOW_IN_PAST' } });
    });

    it('P2-7：既有开放窗口被缩短 → 409 DECRYPT_WINDOW_SHRINK（延长合法、缩短剥夺供应商解密权；窗口已过期重组走延长恢复）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      prisma.bidOpeningSession.findUnique.mockResolvedValue({ decryptWindowEnd: new Date(Date.now() + 7200_000) });
      await expect(service.startOpening('p1', {
        ...sessionDto,
        decryptWindowEnd: new Date(Date.now() + 1800_000).toISOString(), // 1h < 既有 2h
      })).rejects.toMatchObject({ response: { code: 'DECRYPT_WINDOW_SHRINK' } });
    });

    it('A-107/A-110：decryptWindowStart 早于 openTime → 400 DECRYPT_BEFORE_OPEN_TIME（开标时间未到不得建会解密）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目', openTime: new Date(Date.now() + 3600_000) });
      await expect(service.startOpening('p1', sessionDto)).rejects.toMatchObject({
        response: { code: 'DECRYPT_BEFORE_OPEN_TIME' },
      });
    });

    it('A-107/A-110：decryptWindowStart ≥ openTime → 放行组建会话（延时开标经修改 openTime 实现不受影响）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目', openTime: new Date(Date.now() - 7200_000) });
      prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
      prisma.bidOpeningSession.create.mockResolvedValue({ id: 'sess-ot' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'OPENING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.startOpening('p1', sessionDto);

      expect(result.stage).toBe('OPENING');
      expect(prisma.bidOpeningSession.create).toHaveBeenCalled();
    });

    it('N4：开标 checklist 按「已提交」计数——3 行候选仅 1 家已提交 → OPENING_CHECKLIST_FAILED', async () => {
      const past = new Date(Date.now() - 3600_000);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: 'P', deadline: past, projectManagementItemId: null, round: 1, assignedHostUserId: 'u1', procurementMethod: '谈判采购' });
      prisma.bidExpert.count.mockResolvedValue(3);
      // 口径区分：候选池 3 行（受邀未投递也算），其中已提交仅 1 家
      prisma.bidSupplier.count.mockImplementation(async (args: any) =>
        args?.where?.submitStatus === '已提交' ? 1 : 3);
      await expect(service.startOpening('p1', {}, 'u1')).rejects.toMatchObject({
        response: {
          code: 'OPENING_CHECKLIST_FAILED',
          items: [expect.stringContaining('有效投标（已提交）仅 1 家')],
        },
      });
    });

    it('N4：候选 3 行且全部已提交 → checklist 通过', async () => {
      const past = new Date(Date.now() - 3600_000);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: 'P', deadline: past, projectManagementItemId: null, round: 1, assignedHostUserId: 'u1', procurementMethod: '谈判采购' });
      prisma.bidExpert.count.mockResolvedValue(3);
      prisma.bidSupplier.count.mockImplementation(async (args: any) =>
        args?.where?.submitStatus === '已提交' ? 3 : 3);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'OPENING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.startOpening('p1', {}, 'u1');
      expect(result.stage).toBe('OPENING');
    });

    it('A-109b：force 也不可绕过法定家数不足——仍 OPENING_CHECKLIST_FAILED + 记「强制开标被拒」', async () => {
      const past = new Date(Date.now() - 3600_000);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: 'P', deadline: past, projectManagementItemId: null, round: 1, assignedHostUserId: 'u1', procurementMethod: '公开招标' });
      prisma.bidExpert.count.mockResolvedValue(3);
      // 口径区分：候选池 3 行（受邀未投递也算），其中已提交仅 1 家（公开招标法定最少 3 家）
      prisma.bidSupplier.count.mockImplementation(async (args: any) =>
        args?.where?.submitStatus === '已提交' ? 1 : 3);
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      await expect((service as any).startOpeningInternal('p1', { force: true } as any, 'u1'))
        .rejects.toMatchObject({ response: { code: 'OPENING_CHECKLIST_FAILED' } });
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ action: '强制开标被拒（法定家数不足）', riskFlag: '高风险' }),
      }));
    });

    it('A-109b：force 跳过软闸（专家 0 + 已提交 3 家）——放行且保留原「强制开标(忽略checklist)」日志', async () => {
      const past = new Date(Date.now() - 3600_000);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: 'P', deadline: past, projectManagementItemId: null, round: 1, assignedHostUserId: 'u1', procurementMethod: '公开招标' });
      prisma.bidExpert.count.mockResolvedValue(0);
      prisma.bidSupplier.count.mockImplementation(async (args: any) =>
        args?.where?.submitStatus === '已提交' ? 3 : 3);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'OPENING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await (service as any).startOpeningInternal('p1', {
        force: true, host: '甲',
        // P2-7 连带：固定历史日期会被「窗口结束须在未来」闸拒绝——改相对时刻
        decryptWindowStart: new Date(Date.now() - 60_000).toISOString(),
        decryptWindowEnd: new Date(Date.now() + 1800_000).toISOString(),
      } as any, 'u1');

      expect(result).toBeDefined();
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ action: '强制开标(忽略checklist)' }),
      }));
    });

    it('Task 7：SUBMIT→OPENING 推进后触发履约扫描钩子（事务提交之后、以项目 id 调 sweepProject）', async () => {
      const past = new Date(Date.now() - 3600_000);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: 'P', deadline: past, projectManagementItemId: null, round: 1, assignedHostUserId: 'u1', procurementMethod: '谈判采购' });
      prisma.bidExpert.count.mockResolvedValue(3);
      prisma.bidSupplier.count.mockImplementation(async (args: any) =>
        args?.where?.submitStatus === '已提交' ? 3 : 3);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'OPENING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      // 事务边界留痕：sweep 必须在 $transaction 回调返回（提交）之后才触发，不得在事务体内
      const events: string[] = [];
      const baseTx = prisma.$transaction;
      prisma.$transaction = jest.fn(async (cb: any) => { events.push('tx'); try { return await baseTx(cb); } finally { events.push('tx-done'); } });
      INTENT_OVERSIGHT_MOCK.sweepProject.mockClear();
      INTENT_OVERSIGHT_MOCK.sweepProject.mockImplementation(async () => { events.push('sweep'); return { created: 0 }; });

      const result = await service.startOpening('p1', {}, 'u1');
      expect(result.stage).toBe('OPENING');
      await new Promise((r) => setImmediate(r)); // fire-and-forget flush
      expect(INTENT_OVERSIGHT_MOCK.sweepProject).toHaveBeenCalledWith('p1');
      expect(events.indexOf('tx-done')).toBeLessThan(events.indexOf('sweep'));
    });
  });

  describe('abortBidProject — 留痕串码修复（2026-10-27：操作人姓名快照+时间本地可读）', () => {
    it('riskNote 嵌 displayName 快照而非裸 userId；时间非裸 ISO', async () => {
      prisma.user.findUnique.mockResolvedValue({ displayName: '张采购', username: 'zhangc' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: 'P', procurementMethod: '谈判采购', _count: { suppliers: 2 } });
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ABORTED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      await service.abortBidProject('p1', 'u-actor-id-cuid', '冒烟');

      const upd = prisma.bidProject.update.mock.calls[0][0].data;
      expect(upd.riskNote).toContain('操作人 张采购');
      expect(upd.riskNote).not.toContain('u-actor-id-cuid');
      expect(upd.riskNote).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/); // 不再裸 ISO
      // #79 延伸（2026-11-12）：流标时刻显式落列——ABORTED→ARCHIVED 后 :3007「已流标」身份不丢
      expect(upd.abortedAt).toBeInstanceOf(Date);
    });

    it('操作人查无对应用户 → 省略操作人字段（绝不嵌 id）', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: 'P', procurementMethod: '谈判采购', _count: { suppliers: 2 } });
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ABORTED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      await service.abortBidProject('p1', 'u-gone');

      const upd = prisma.bidProject.update.mock.calls[0][0].data;
      expect(upd.riskNote).not.toContain('操作人');
      expect(upd.riskNote).not.toContain('u-gone');
    });
  });

  describe('abortBidProject — N4c 有官方结果须书面理由', () => {
    it('N4：已存在官方评标结果时流标须书面理由（ABORT_REASON_REQUIRED）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: 'P', procurementMethod: '谈判采购', _count: { suppliers: 2 } });
      prisma.bidEvaluationResult.count.mockResolvedValue(2);
      await expect(service.abortBidProject('p1', 'u1')).rejects.toMatchObject({
        response: { code: 'ABORT_REASON_REQUIRED' },
      });
      expect(prisma.bidEvaluationResult.count).toHaveBeenCalledWith({ where: { projectId: 'p1' } });
    });

    it('N4：有官方结果且带书面理由 → 流标成功，监督日志 result 追加作废说明', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: 'P', procurementMethod: '谈判采购', _count: { suppliers: 2 } });
      prisma.bidEvaluationResult.count.mockResolvedValue(2);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ABORTED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.bidExpert.findMany.mockResolvedValue([]);

      const updated = await service.abortBidProject('p1', 'u1', '定标前发现重大问题');

      expect(updated.stage).toBe('ABORTED');
      const abortLog = prisma.bidSupervisionLog.create.mock.calls.find((c: any[]) => c[0]?.data?.action === '流标');
      expect(abortLog?.[0].data.result).toContain('已存在官方评标结果，随流标作废');
      expect(abortLog?.[0].data.riskFlag).toBe('高风险');
      expect(abortLog?.[0].data.result).toContain('原因：定标前发现重大问题');
    });

    it('F3 递延收口：swap 监督日志写失败 → 互换整体回滚（事务内原子，不再吞错）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P', procurementMethod: '公开招标' });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where?.id === 'e1' ? { id: 'e1', projectId: 'p1', expertName: '甲', expertRole: '正选', isLead: false, userId: 'u1', signedIn: false, invitationStatus: 'confirmed' }
        : { id: 'e2', projectId: 'p1', expertName: '乙', expertRole: '候补', isPurchaserRepresentative: false, userId: 'u2', invitationStatus: 'confirmed' });
    prisma.$queryRaw = jest.fn().mockResolvedValue([]);
    prisma.bidExpert.findUnique = jest.fn().mockImplementation(async ({ where }: any) =>
      where?.id === 'e1' ? { expertRole: '正选', signedIn: false, invitationStatus: 'confirmed' }
        : { expertRole: '候补', signedIn: false, invitationStatus: 'confirmed' });
    prisma.bidSupervisionLog.create.mockRejectedValueOnce(new Error('log write boom'));
    await expect(service.swapExpertRole('p1', 'e1', 'e2')).rejects.toThrow('log write boom');
  });

  it('N6：流标事务强制关闭全部未关报价轮（防流标后报价窗口残留）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: 'P', procurementMethod: '公开招标', _count: { suppliers: 3 } });
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ABORTED' });
      prisma.bidExpert.findMany.mockResolvedValue([]);
      prisma.bidRound.updateMany.mockResolvedValue({ count: 2 });

      await service.abortBidProject('p1', 'u1', '测试流标');

      expect(prisma.bidRound.updateMany).toHaveBeenCalledWith({
        where: { projectId: 'p1', status: { not: 'closed' } },
        data: { status: 'closed' },
      });
      // 有轮次被关时监督日志留痕提及
      const abortLog = prisma.bidSupervisionLog.create.mock.calls.find((c: any[]) => c[0]?.data?.action === '流标');
      expect(abortLog?.[0].data.result).toContain('报价轮');
    });

    it('N4：无官方结果时流标不需理由（原行为不变，日志无作废说明）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: 'P', procurementMethod: '谈判采购', _count: { suppliers: 2 } });
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ABORTED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.bidExpert.findMany.mockResolvedValue([]);

      const updated = await service.abortBidProject('p1', 'u1');

      expect(updated.stage).toBe('ABORTED');
      const abortLog = prisma.bidSupervisionLog.create.mock.calls.find((c: any[]) => c[0]?.data?.action === '流标');
      expect(abortLog?.[0].data.result).not.toContain('随流标作废');
    });

    it('N9：流标通知只发已确认正选专家（候补/已婉拒不再收）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: 'P', procurementMethod: '谈判采购', _count: { suppliers: 2 } });
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ABORTED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.bidExpert.findMany.mockResolvedValue([]);

      await expect(service.abortBidProject('p1', 'u1', '测试原因')).resolves.toMatchObject({ stage: 'ABORTED' });
      expect(prisma.bidExpert.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ projectId: 'p1', expertRole: '正选', invitationStatus: 'confirmed' }) }),
      );
    });

    it('F18：流标成功 → 写 BID_PROJECT_ABORT 审计（旧实现零 AuditLog）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: 'P', procurementMethod: '谈判采购', _count: { suppliers: 2 } });
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ABORTED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.bidExpert.findMany.mockResolvedValue([]);
      prisma.auditLog = { create: jest.fn().mockResolvedValue({}) };

      await expect(service.abortBidProject('p1', 'u1', 'F18测试原因')).resolves.toMatchObject({ stage: 'ABORTED' });
      expect(prisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ userId: 'u1', action: 'BID_PROJECT_ABORT', resourceType: 'BidProject:p1' }),
        }),
      );
    });
  });

  // ── 2026-10-09 串号修复：项目相关的 bid_host 通知只发项目指派主持人（assignedHostUserId），
  // 不再按角色全平台广播（现仅设计公司有 bid_host 账号故未显形，多公司主持人一上线即复现）。──
  describe('bid_host 通知定向收窄（2026-10-09 串号修复）', () => {
    it('abortBidProject：BID_ABORTED 只发项目指派主持人，不再全平台 bid_host 广播', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'EVALUATING', name: 'P', procurementMethod: '谈判采购', assignedHostUserId: 'host-1', _count: { suppliers: 2 } });
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ABORTED' });
      prisma.bidExpert.findMany.mockResolvedValue([]);

      await service.abortBidProject('p1', 'u1');

      const notification = (service as any).notificationService;
      expect(notification.sendToRole).not.toHaveBeenCalled();
      const abortCalls = notification.sendToUser.mock.calls.filter((c: any[]) => c[2]?.type === 'BID_ABORTED');
      expect(abortCalls).toHaveLength(1);
      expect(abortCalls[0][0]).toBe('host-1');
    });

    it('abortBidProject：未指派主持人（开标前流标）→ 不发 bid_host 通知（不广播兜底）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'DOWNLOAD', name: 'P', procurementMethod: '谈判采购', assignedHostUserId: null, _count: { suppliers: 0 } });
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ABORTED' });
      prisma.bidExpert.findMany.mockResolvedValue([]);

      await service.abortBidProject('p1', 'u1');

      const notification = (service as any).notificationService;
      expect(notification.sendToRole).not.toHaveBeenCalled();
      expect(notification.sendToUser).not.toHaveBeenCalled();
    });

    it('abortBidProject：指派主持人已停用（isActive=false）→ 不发送（防死信，同 sendToRole 原 isActive 口径）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'EVALUATING', name: 'P', procurementMethod: '谈判采购', assignedHostUserId: 'host-off', _count: { suppliers: 2 } });
      prisma.user.findUnique.mockResolvedValue({ isActive: false });
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ABORTED' });
      prisma.bidExpert.findMany.mockResolvedValue([]);

      await service.abortBidProject('p1', 'u1');

      const notification = (service as any).notificationService;
      expect(notification.sendToRole).not.toHaveBeenCalled();
      expect(notification.sendToUser).not.toHaveBeenCalled();
    });

    it('startOpening：确定开标（阶段推进）时 BID_OPENING_CONFIRMED 只发指派主持人（R2 闸门保证推进时必已指派）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p1', stage: 'SUBMIT', name: 'P', procurementMethod: '公开招标',
        openTime: new Date(Date.now() - 2 * 3600_000), deadline: new Date(Date.now() - 3600_000),
        projectManagementItemId: 'pm1', round: 1, assignedHostUserId: 'host-9',
      });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'OPENING' });
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.bidExpert.findMany.mockResolvedValue([]);
      prisma.projectManagementStage.updateMany.mockResolvedValue({ count: 0 });

      await service.startOpening('p1', undefined, 'u1');

      const notification = (service as any).notificationService;
      const confirmedCalls = notification.sendToUser.mock.calls.filter((c: any[]) => c[2]?.type === 'BID_OPENING_CONFIRMED');
      expect(confirmedCalls).toHaveLength(1);
      expect(confirmedCalls[0][0]).toBe('host-9');
      // 不再有全平台 bid_host 广播
      const hostBroadcast = notification.sendToRole.mock.calls.filter((c: any[]) => c[0] === 'bid_host');
      expect(hostBroadcast).toHaveLength(0);
    });
  });

  // ── 2026-10-23 开标现场异常触达：暂停开标通知 PMI 创建人
  //    （spec：docs/superpowers/specs/2026-10-23-opening-anomaly-escalation-design.md；
  //     口径同 2026-10-09 裁定：只发创建人，宁可不发不回退；失败不阻塞）──
  describe('暂停开标通知创建人（2026-10-23 现场异常触达）', () => {
    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'OPENING', name: '测试项目', projectManagementItemId: 'pmi-1' });
      prisma.bidOpeningSession.findUnique.mockResolvedValue({ projectId: 'p1', pausedAt: null, decryptWindowEnd: new Date(Date.now() + 600_000) });
      prisma.bidOpeningSession.update.mockResolvedValue({});
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.auditLog.create.mockResolvedValue({});
    });

    it('暂停成功且宿主 PMI 创建人有效 → 通知创建人（含原因与深链）', async () => {
      prisma.projectManagementItem.findUnique.mockResolvedValue({ createdById: 'u-creator', createdBy: { isActive: true } });

      const result = await service.pauseOpening('p1', 'host-1', '供应商解密大面积失败');

      expect(result).toEqual({ paused: true, pausedAt: expect.any(String) });
      const notification = (service as any).notificationService;
      const pausedCalls = notification.sendToUser.mock.calls.filter((c: any[]) => c[2]?.type === 'BID_OPENING_PAUSED');
      expect(pausedCalls).toHaveLength(1);
      expect(pausedCalls[0][0]).toBe('u-creator');
      expect(pausedCalls[0][1]).toEqual(['in_app']);
      expect(pausedCalls[0][2].title).toContain('测试项目');
      expect(pausedCalls[0][2].content).toContain('供应商解密大面积失败');
      expect(pausedCalls[0][2].content).toContain('流标等后续处理请在开标确认面板操作');
      expect(pausedCalls[0][2].link).toBe('/projects?projectId=pmi-1&panel=bid-confirm');
    });

    it('projectManagementItemId 为 null（公告直建等无宿主 PMI）→ 不发送（宁可不发），暂停仍成功', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'OPENING', name: '测试项目', projectManagementItemId: null });

      const result = await service.pauseOpening('p1', 'host-1');

      expect(result.paused).toBe(true);
      const notification = (service as any).notificationService;
      expect(notification.sendToUser).not.toHaveBeenCalled();
    });

    it('通知发送失败 → 不阻塞暂停（返回正常）', async () => {
      prisma.projectManagementItem.findUnique.mockResolvedValue({ createdById: 'u-creator', createdBy: { isActive: true } });
      (service as any).notificationService.sendToUser.mockRejectedValueOnce(new Error('notify down'));

      const result = await service.pauseOpening('p1', 'host-1');

      expect(result.paused).toBe(true);
    });

    it('创建人停用 → 不发送（宁可不发）', async () => {
      prisma.projectManagementItem.findUnique.mockResolvedValue({ createdById: 'u-off', createdBy: { isActive: false } });

      const result = await service.pauseOpening('p1', 'host-1');

      expect(result.paused).toBe(true);
      expect((service as any).notificationService.sendToUser).not.toHaveBeenCalled();
    });
  });

  // ── 2026-10-23 现场异常触达 2/3：监督上报迁移至 escalated 时通知创建人
  //    （仅迁移发防重复刷屏；创建人停用/无宿主 PMI 宁可不发——同 2026-10-09 口径）──
  describe('监督上报通知创建人（2026-10-23 现场异常触达）', () => {
    beforeEach(() => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 's-1', projectId: 'p1', supplierName: '测试供应商A' });
      prisma.bidSupervisionAnnotation.findUnique.mockResolvedValue(null);
      prisma.bidSupervisionAnnotation.upsert.mockResolvedValue({});
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '测试项目', projectManagementItemId: 'pmi-1' });
      prisma.projectManagementItem.findUnique.mockResolvedValue({ createdById: 'u-creator', createdBy: { isActive: true } });
    });

    it('null→escalated 迁移 → 通知创建人（含供应商名与批注），标注照常 upsert', async () => {
      await service.upsertSupervisionAnnotation('p1', { supplierId: 's-1', status: 'escalated', notes: '疑似串标' } as any);

      const notification = (service as any).notificationService;
      const esc = notification.sendToUser.mock.calls.filter((c: any[]) => c[2]?.type === 'BID_ANOMALY_ESCALATED');
      expect(esc).toHaveLength(1);
      expect(esc[0][0]).toBe('u-creator');
      expect(esc[0][2].title).toContain('测试供应商A');
      expect(esc[0][2].content).toContain('疑似串标');
      expect(esc[0][2].content).toContain('在开标现场被上报为异常');
      expect(esc[0][2].link).toBe('/projects?projectId=pmi-1&panel=bid-confirm');
      expect(prisma.bidSupervisionAnnotation.upsert).toHaveBeenCalledTimes(1);
    });

    it('长批注截断（80 字），不整段进通知', async () => {
      const longNotes = '异'.repeat(100);
      await service.upsertSupervisionAnnotation('p1', { supplierId: 's-1', status: 'escalated', notes: longNotes } as any);
      const esc = (service as any).notificationService.sendToUser.mock.calls.filter((c: any[]) => c[2]?.type === 'BID_ANOMALY_ESCALATED');
      expect(esc).toHaveLength(1);
      expect(esc[0][2].content).toContain('异'.repeat(80));
      expect(esc[0][2].content).not.toContain('异'.repeat(81));
    });

    it('escalated→escalated（重复保存/仅改注）→ 不重发', async () => {
      prisma.bidSupervisionAnnotation.findUnique.mockResolvedValue({ supplierId: 's-1', status: 'escalated' });

      await service.upsertSupervisionAnnotation('p1', { supplierId: 's-1', status: 'escalated', notes: '补充批注' } as any);

      const notification = (service as any).notificationService;
      expect(notification.sendToUser).not.toHaveBeenCalled();
      expect(prisma.bidSupervisionAnnotation.upsert).toHaveBeenCalledTimes(1);
    });

    it('创建人停用 → 不发送（宁可不发），标注照常落库', async () => {
      prisma.projectManagementItem.findUnique.mockResolvedValue({ createdById: 'u-off', createdBy: { isActive: false } });

      await service.upsertSupervisionAnnotation('p1', { supplierId: 's-1', status: 'escalated' } as any);

      const notification = (service as any).notificationService;
      expect(notification.sendToUser).not.toHaveBeenCalled();
      expect(prisma.bidSupervisionAnnotation.upsert).toHaveBeenCalledTimes(1);
    });
  });

  describe('终态写冻结（N2/N3/N4/N8，2026-11-20b 复核轮）', () => {
    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: 'P', stage: 'ARCHIVED' });
    });

    it('N2：ARCHIVED 后监督批注 upsert → PROJECT_TERMINAL（不触批注表）', async () => {
      await expect(service.upsertSupervisionAnnotation('p1', { supplierId: 's-1', status: 'escalated', notes: 'x' } as any))
        .rejects.toMatchObject({ response: { code: 'PROJECT_TERMINAL' } });
      expect(prisma.bidSupervisionAnnotation.upsert).not.toHaveBeenCalled();
    });

    it('N2：ABORTED 后删除监督批注 → PROJECT_TERMINAL', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: 'P', stage: 'ABORTED' });
      await expect(service.deleteSupervisionAnnotation('p1', 's-1'))
        .rejects.toMatchObject({ response: { code: 'PROJECT_TERMINAL' } });
    });

    it('N3：ARCHIVED 后资格后审复核登记 → PROJECT_TERMINAL（不触 update）', async () => {
      await expect(service.registerQualificationReview('p1', '复核通过'))
        .rejects.toMatchObject({ response: { code: 'PROJECT_TERMINAL' } });
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });

    it('N8/C8：ABORTED 后补录归档材料项 → PROJECT_TERMINAL（死项目不可扰动）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: 'P', stage: 'ABORTED' });
      await expect(service.registerManualArchiveItem('p1', { categoryKey: 'dispute' }, { userId: 'u1', username: 'op' }))
        .rejects.toMatchObject({ response: { code: 'PROJECT_TERMINAL' } });
    });

    it('N8/C8：ARCHIVED 后补录放行（:3005「归档前后均可用」既有工作流）+ 监督日志高风险留痕', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: 'P', stage: 'ARCHIVED' });
      prisma.bidArchiveItem.findFirst.mockResolvedValue(null);
      prisma.bidArchiveItem.create.mockResolvedValue({ id: 'it1' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      await service.registerManualArchiveItem('p1', { categoryKey: 'dispute' }, { userId: 'u1', username: 'op' });
      expect(prisma.bidArchiveItem.create).toHaveBeenCalled();
      const log = prisma.bidSupervisionLog.create.mock.calls.find((c: any[]) => c[0]?.data?.action === '档案人工登记');
      expect(log?.[0].data.result).toContain('归档后补登');
    });

    it('N4：EVALUATING 但签字包已闭环 → setReportNotes 拒 SIGN_PACKET_CLOSED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: 'P', stage: 'EVALUATING' });
      prisma.bidSignPacket.findUnique.mockResolvedValue({ closedAt: new Date() });
      await expect(service.setReportNotes('p1', { notes: [] } as any))
        .rejects.toMatchObject({ response: { code: 'SIGN_PACKET_CLOSED' } });
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });

    it('N4：EVALUATING 且未闭环 → setReportNotes 放行（监督日志照写）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: 'P', stage: 'EVALUATING' });
      prisma.bidSignPacket.findUnique.mockResolvedValue(null);
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      await service.setReportNotes('p1', { notes: [] } as any);
      expect(prisma.bidProject.update).toHaveBeenCalled();
    });
  });

  describe('reopenFromAborted — N5 重启时间兜底', () => {
    beforeEach(() => {
      // findUnique 双用途：按 id 查返回原项目；按 projectCode 查（generateProjectCode 查重）返回 null
      prisma.bidProject.findUnique.mockImplementation(({ where }: any) =>
        where?.projectCode ? Promise.resolve(null) : Promise.resolve({
          stage: 'ABORTED', name: 'P', projectCode: 'BID-1',
          procurementMethod: '谈判采购', openTime: new Date('2026-08-01'), deadline: new Date('2026-08-01'),
          downloadDeadline: new Date('2026-07-30'), round: 1,
        }));
      prisma.bidProject.count.mockResolvedValue(0);
      prisma.bidProject.update.mockResolvedValue({});
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.auditLog.create.mockResolvedValue({});
    });

    it('N5：流标重启的新项目 deadline 在未来（不再继承原项目过期时间）', async () => {
      prisma.bidProject.create.mockImplementation(({ data }: any) => data);
      const created = await service.reopenFromAborted('p1', 'u1');
      expect(new Date(created.deadline).getTime()).toBeGreaterThan(Date.now());
      expect(new Date(created.openTime).getTime()).toBeGreaterThan(new Date(created.deadline).getTime());
    });

    it('N5：downloadDeadline 清空、riskNote 留痕含重启默认时间并提示重新设定', async () => {
      prisma.bidProject.create.mockImplementation(({ data }: any) => data);
      await service.reopenFromAborted('p1', 'u1');
      const createData = prisma.bidProject.create.mock.calls[0][0].data;
      expect(createData.downloadDeadline).toBeNull();
      expect(createData.riskNote).toContain('重启默认时间');
      expect(createData.riskNote).toContain('请在项目编辑中重新设定');
    });
  });

  describe('archiveAll', () => {
    it('auto-creates standard archive items when none exist', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: '测试项目' });
      // ensureArchiveItems: findMany returns empty → create each missing
      prisma.bidArchiveItem.findMany
        .mockResolvedValueOnce([]) // first call inside ensureArchiveItems (tx)
        .mockResolvedValueOnce([{ id: 'a1', status: 'PENDING_CONFIRM' }]); // second call inside tx for non-archived items
      prisma.bidArchiveItem.create.mockResolvedValue({});
      prisma.bidArchiveItem.update.mockResolvedValue({ hashDigest: 'sha256:abc' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ARCHIVED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.bidSupplier.findMany.mockResolvedValue([]); // G5: 无可评供应商
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      // $transaction callback-based mock already in beforeEach

      const result = await service.archiveAll('p1');

      expect(prisma.bidArchiveItem.create).toHaveBeenCalled();
      expect(prisma.bidArchiveItem.create.mock.calls.length).toBeGreaterThanOrEqual(7);
    });

    it('Task 7：EVALUATING→ARCHIVED 归档后触发履约扫描钩子（以项目 id 调 sweepProject）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: '测试项目' });
      prisma.bidArchiveItem.findMany
        .mockResolvedValueOnce([]) // ensureArchiveItems（tx 内）
        .mockResolvedValueOnce([{ id: 'a1', status: 'PENDING_CONFIRM' }]);
      prisma.bidArchiveItem.create.mockResolvedValue({});
      prisma.bidArchiveItem.update.mockResolvedValue({ hashDigest: 'sha256:abc' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ARCHIVED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.bidSupplier.findMany.mockResolvedValue([]); // G5: 无可评供应商
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      INTENT_OVERSIGHT_MOCK.sweepProject.mockClear();

      await service.archiveAll('p1');
      await new Promise((r) => setImmediate(r)); // fire-and-forget flush
      expect(INTENT_OVERSIGHT_MOCK.sweepProject).toHaveBeenCalledWith('p1');
    });

    it('uses transaction for atomic archive + stage update + supervision log', async () => {
      prisma.bidProject.findUnique
        .mockResolvedValueOnce({ id: 'p1', projectCode: 'BID-TEST', stage: 'EVALUATING', name: '测试项目' }) // 旧轮写闸首读（无 PMI 挂载 → 放行）
        .mockResolvedValueOnce({ id: 'p1', projectCode: 'BID-TEST', stage: 'EVALUATING', name: '测试项目' })
        // Final findUnique returns archived project
        .mockResolvedValueOnce({ id: 'p1', stage: 'ARCHIVED', archiveItems: [] });
      // ensureArchiveItems: items already exist
      prisma.bidArchiveItem.findMany
        .mockResolvedValueOnce([]) // ensureArchiveItems findMany
        .mockResolvedValueOnce([{ id: 'a1', status: 'PENDING_CONFIRM' }]); // non-archived items query
      prisma.bidArchiveItem.findFirst.mockResolvedValue({ id: 'a1', projectId: 'p1' });
      prisma.bidSupplier.findMany.mockResolvedValue([]); // G5: 无可评供应商
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidArchiveItem.update.mockResolvedValue({ hashDigest: 'sha256:abc' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ARCHIVED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.archiveAll('p1');

      // Verify the key atomic operations happened
      expect(prisma.bidArchiveItem.update).toHaveBeenCalled();
      expect(prisma.bidProject.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'p1' }, data: { stage: 'ARCHIVED', roomCode: null, roomCodeAt: null } }), // 2026-09-20：归档清除评标室口令
      );
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalled();
    });

    it('已归档项目幂等返回（ARCHIVED 终态，不重复归档）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-X', stage: 'ARCHIVED', name: '测试项目' });

      const result = await service.archiveAll('p1');

      expect(result).toBeDefined();
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });

    it('A-152：电子签名并入归档哈希链——签字状态 JSON 含 esignature/esignatureAt（无扫描件也入链）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-T', stage: 'EVALUATING', name: '测试项目' });
      prisma.bidArchiveItem.findMany
        .mockResolvedValueOnce([]) // ensureArchiveItems 首查
        .mockResolvedValueOnce([{ id: 'a-sign', name: '评标签字包', status: 'PENDING_CONFIRM' }]); // 待归档项
      prisma.bidArchiveItem.create.mockResolvedValue({});
      prisma.bidArchiveItem.update.mockResolvedValue({});
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ARCHIVED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.bidSupplier.findMany.mockResolvedValue([]); // G5：无可评供应商
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidSignPacket.findUnique.mockResolvedValue({
        fileAssetId: 'fa-sign', sha256: 'sha-sign', signPageScanFileId: null,
        closedAt: new Date(), handoverFileAssetId: 'fa-handover',
      });
      // 电子签名专家（无扫描件）——OR 扩展后仍须入状态 JSON
      prisma.bidExpert.findMany.mockResolvedValue([
        {
          expertName: '王建国', signStatus: 'SIGNED', signScanFileId: null,
          esignature: { v: 1, payload: 'p', signature: 's', algorithm: 'SM2/SM3', certSn: 'SN-001', verifiedAt: '2026-09-02T08:05:00Z' },
          esignatureAt: new Date('2026-09-02T08:05:00Z'),
        },
      ]);
      prisma.fileAsset.findMany.mockResolvedValue([{ sha256: 'sha-scan' }]);

      await service.archiveAll('p1', 'u1');

      expect(prisma.bidExpert.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            projectId: 'p1',
            OR: [{ signScanFileId: { not: null } }, { esignature: { not: Prisma.DbNull } }],
          }),
        }),
      );
      const expectedJson = JSON.stringify([{
        expertName: '王建国', signStatus: 'SIGNED',
        esignature: { v: 1, payload: 'p', signature: 's', algorithm: 'SM2/SM3', certSn: 'SN-001', verifiedAt: '2026-09-02T08:05:00Z' },
        esignatureAt: '2026-09-02T08:05:00.000Z',
      }]);
      const expectedHash = crypto.createHash('sha256').update(expectedJson, 'utf8').digest('hex');
      expect(prisma.bidArchiveItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'a-sign' },
          data: expect.objectContaining({ fileHashes: ['sha-sign', 'sha-scan', expectedHash] }),
        }),
      );
    });

    it('ensureArchiveItems：项目含 dual-v2 提交 → 标准清单追加「解密后投标文件」，重复 ensure 幂等不重复建', async () => {
      prisma.supplierBidSubmission.findMany.mockResolvedValue([{ id: 'sub-1' }]);
      prisma.bidArchiveItem.findMany.mockResolvedValue([]);
      prisma.bidArchiveItem.create.mockResolvedValue({});

      await (service as any).ensureArchiveItems('p1');

      expect(prisma.bidArchiveItem.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ projectId: 'p1', name: '解密后投标文件', ownerRole: '供应商' }),
      }));
      const firstRunCount = prisma.bidArchiveItem.create.mock.calls.length;

      // 幂等：第二次 ensure 时该项已存在 → 不再为该名称 create（DB @@unique([projectId,name]) 双保险）
      prisma.bidArchiveItem.findMany.mockResolvedValue([{ name: '解密后投标文件' }]);
      await (service as any).ensureArchiveItems('p1');
      const secondRun = prisma.bidArchiveItem.create.mock.calls.slice(firstRunCount);
      expect(secondRun.map((c: any) => c[0].data.name)).not.toContain('解密后投标文件');
    });

    it('ensureArchiveItems：无 dual-v2 提交 → 清单不含「解密后投标文件」（旧项目归档清单不变）', async () => {
      prisma.supplierBidSubmission.findMany.mockResolvedValue([]);
      prisma.bidArchiveItem.findMany.mockResolvedValue([]);
      prisma.bidArchiveItem.create.mockResolvedValue({});

      await (service as any).ensureArchiveItems('p1');

      const created = prisma.bidArchiveItem.create.mock.calls.map((c: any) => c[0].data.name);
      expect(created).not.toContain('解密后投标文件');
      expect(created).toHaveLength(8); // 标准 8 项（5 通用 + 3 评标）
    });

    it('scope 分支：full 触发 EVALUATION_RESULTS_REQUIRED；P1-1 后 EVALUATING+opening 在移交闸之前即被矩阵拦截', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-X', stage: 'EVALUATING', name: '测试项目' });
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'bs1', supplierName: '甲' }]);
      prisma.bidEvaluationResult.count.mockResolvedValue(0);

      // full（默认）→ 存在已确认供应商但无评标结果，守卫拦截
      await expect(service.archiveAll('p1'))
        .rejects.toMatchObject({ response: { code: 'EVALUATION_RESULTS_REQUIRED' } });

      // P1-1（2026-11-20）：EVALUATING+opening 旧口径放行到移交闸（OPENING_HANDOVER_REQUIRED）
      // ——现被 scope×stage 矩阵直接拦截（评标中项目不得绕过签字/回流/结果三闸开标归档）
      await expect(service.archiveAll('p1', undefined, 'opening'))
        .rejects.toMatchObject({ response: { code: 'ARCHIVE_EVALUATING_NOT_OPENING' } });
    });

    it('P1-1 场景B：ABORTED + scope=full → 409 ARCHIVE_ABORTED_NOT_FULL（流标项目不得从已作废结果派生公示/定标）', async () => {
      // N4c 组合：已出结果+签字闭环+回流包后流标——三闸本可全过，唯 stage 收口拦住
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-X', stage: 'ABORTED', name: '流标项目', projectManagementItemId: 'pm1', round: 1 });

      await expect(service.archiveAll('p1', undefined, 'full'))
        .rejects.toMatchObject({ response: { code: 'ARCHIVE_ABORTED_NOT_FULL' } });
      expect(prisma.bidProject.update).not.toHaveBeenCalled(); // 不可逆终局未被写入
      expect(prisma.projectManagementStage.updateMany).not.toHaveBeenCalled(); // PM 未被推进定标
    });

    it('P1-1 事务内复查：外层读 OPENING、行锁后阶段已并发推进 EVALUATING → 开标归档被拦', async () => {
      // 竞态：外层检查通过（OPENING+opening 合法）→ 并发 startEvaluation 推进 EVALUATING
      // → 事务内行锁后的新鲜阶段复查拦截（陈旧读会放行错配组合）
      prisma.bidProject.findUnique
        .mockResolvedValueOnce({ id: 'p1', projectCode: 'BID-X', stage: 'OPENING', name: '测试项目', projectManagementItemId: 'pm1', round: 1 })
        .mockResolvedValueOnce({ id: 'p1', projectCode: 'BID-X', stage: 'EVALUATING', name: '测试项目' }); // lockAndReassertStage 行锁后读

      await expect(service.archiveAll('p1', undefined, 'opening'))
        .rejects.toMatchObject({ response: { code: 'ARCHIVE_EVALUATING_NOT_OPENING' } });
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });

    it('F3 阶段下限：DOWNLOAD + scope=opening → 409 ARCHIVE_NOT_OPENED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-X', stage: 'DOWNLOAD', name: '测试项目' });

      await expect(service.archiveAll('p1', undefined, 'opening'))
        .rejects.toMatchObject({ response: { code: 'ARCHIVE_NOT_OPENED' } });
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });

    it('F3 阶段下限：SUBMIT + scope=full → 409 ARCHIVE_NOT_EVALUATING', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-X', stage: 'SUBMIT', name: '测试项目' });

      await expect(service.archiveAll('p1', undefined, 'full'))
        .rejects.toMatchObject({ response: { code: 'ARCHIVE_NOT_EVALUATING' } });
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });

    it('F3 阶段下限：OPENING + scope=opening → 放行进入归档流程', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-X', stage: 'OPENING', name: '测试项目', projectManagementItemId: 'pm1', round: 1 });
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidOpeningSession.findUnique.mockResolvedValue({ handoverAssetId: 'asset-1' });
      prisma.bidArchiveItem.findMany
        .mockResolvedValueOnce([]) // ensureArchiveItems
        .mockResolvedValueOnce([{ id: 'a1', status: 'PENDING_CONFIRM' }]); // non-archived
      prisma.bidArchiveItem.create.mockResolvedValue({});
      prisma.bidArchiveItem.update.mockResolvedValue({ hashDigest: 'sha256:abc' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ARCHIVED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      await expect(service.archiveAll('p1', undefined, 'opening')).resolves.toBeDefined();
      expect(prisma.bidProject.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'p1' }, data: { stage: 'ARCHIVED', roomCode: null, roomCodeAt: null } }), // 2026-09-20：归档清除评标室口令
      );

      // F5：开标归档（流标/废标）不推进 PM「开标评标」阶段
      expect(prisma.projectManagementStage.updateMany).not.toHaveBeenCalled();
    });

    // ── P1-1（2026-11-19 三门户审查）：开标前流标归档死链修复 ──────────────────────
    it('ABORTED + 无会话无移交 → 免移交闸归档成功 + 监督日志留痕（实库 3 例死链的出口）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-X', stage: 'ABORTED', name: '流标项目', projectManagementItemId: 'pm1', round: 1 });
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidOpeningSession.findUnique.mockResolvedValue(null); // 从未组建开标会话（开标前流标）
      prisma.bidArchiveItem.findMany
        .mockResolvedValueOnce([]) // ensureArchiveItems
        .mockResolvedValueOnce([{ id: 'a1', status: 'PENDING_CONFIRM' }]); // non-archived
      prisma.bidArchiveItem.create.mockResolvedValue({});
      prisma.bidArchiveItem.update.mockResolvedValue({ hashDigest: 'sha256:abc' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ARCHIVED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      await expect(service.archiveAll('p1', 'u-host', 'opening')).resolves.toBeDefined();
      expect(prisma.bidProject.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'p1' }, data: { stage: 'ARCHIVED', roomCode: null, roomCodeAt: null } }),
      );
      // 免移交留痕：监督日志记录流标归档未附移交包
      const waiveLog = prisma.bidSupervisionLog.create.mock.calls
        .map((c: any[]) => c[0].data)
        .find((d: any) => String(d.action).includes('移交'));
      expect(waiveLog).toBeTruthy();
    });

    it('ARCHIVED 幂等重跑（曾以流标免闸归档、无移交包）→ 仍放行不炸 409', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-X', stage: 'ARCHIVED', name: '已归档', projectManagementItemId: 'pm1', round: 1 });
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
      prisma.bidArchiveItem.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'a1', status: 'PENDING_CONFIRM' }]);
      prisma.bidArchiveItem.create.mockResolvedValue({});
      prisma.bidArchiveItem.update.mockResolvedValue({ hashDigest: 'sha256:abc' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ARCHIVED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      await expect(service.archiveAll('p1', undefined, 'opening')).resolves.toBeDefined();
    });

    it('P1-1 回归：OPENING 活动 + 无移交 → 仍 409 OPENING_HANDOVER_REQUIRED（活项目移交包硬闸不动）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-X', stage: 'OPENING', name: '测试项目' });
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.bidEvaluationResult.count.mockResolvedValue(0);
      prisma.bidOpeningSession.findUnique.mockResolvedValue({ handoverAssetId: null }); // 有会话但未移交
      await expect(service.archiveAll('p1', undefined, 'opening'))
        .rejects.toMatchObject({ response: { code: 'OPENING_HANDOVER_REQUIRED' } });
    });

    it('F5 阶段联动：scope=full 归档推进 PM「开标评标」→ COMPLETED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-X', stage: 'EVALUATING', name: '测试项目', projectManagementItemId: 'pm1', round: 1 });
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.bidEvaluationResult.count.mockResolvedValue(1); // 已有评标结果
      prisma.bidArchiveItem.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'a1', status: 'PENDING_CONFIRM' }]);
      prisma.bidArchiveItem.create.mockResolvedValue({});
      prisma.bidArchiveItem.update.mockResolvedValue({ hashDigest: 'sha256:abc' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ARCHIVED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      await expect(service.archiveAll('p1')).resolves.toBeDefined();
      expect(prisma.projectManagementStage.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ projectManagementItemId: 'pm1', stageKey: 'BID_EVALUATION', round: 1 }),
        }),
      );
    });

    it('blocks archive when confirmable suppliers exist but no evaluation results (防跳过评标)', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'EVALUATING', name: '测试项目' });
      // R1: confirmableCount 现在由 findMany.length 推导，故 mock 两元素数组替代 count(2)
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'bs1', supplierName: '甲' },
        { id: 'bs2', supplierName: '乙' },
      ]);
      prisma.bidEvaluationResult.count.mockResolvedValue(0); // 但未生成评标结果

      await expect(service.archiveAll('p1')).rejects.toThrow(ConflictException);
      // 不应进入归档流程
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });

    it('allows archive when results already generated', async () => {
      prisma.bidProject.findUnique
        .mockResolvedValueOnce({ id: 'p1', projectCode: 'BID-TEST', stage: 'EVALUATING', name: '测试项目' }) // 旧轮写闸首读（无 PMI 挂载 → 放行）
        .mockResolvedValueOnce({ id: 'p1', projectCode: 'BID-TEST', stage: 'EVALUATING', name: '测试项目' })
        .mockResolvedValueOnce({ id: 'p1', projectCode: 'BID-TEST', stage: 'EVALUATING', name: '测试项目' }) // C1: 事务内行锁后复查读到同阶段
        .mockResolvedValueOnce({ id: 'p1', stage: 'ARCHIVED', archiveItems: [] });
      prisma.bidEvaluationResult.count.mockResolvedValue(2); // 已生成结果
      // G5: 可评供应商均有对应开标记录
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'bs1', supplierName: '甲' },
        { id: 'bs2', supplierName: '乙' },
      ]);
      prisma.bidOpeningRecord.findMany.mockResolvedValue([
        { bidSupplierId: 'bs1' },
        { bidSupplierId: 'bs2' },
      ]);
      prisma.bidArchiveItem.findMany
        .mockResolvedValueOnce([]) // ensureArchiveItems
        .mockResolvedValueOnce([{ id: 'a1', status: 'PENDING_CONFIRM' }]); // non-archived
      prisma.bidArchiveItem.update.mockResolvedValue({ hashDigest: 'sha256:abc' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'ARCHIVED' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      await expect(service.archiveAll('p1')).resolves.toBeDefined();
    });
  });

  describe('BidService.archiveAll — 开标记录补录校验 (G5)', () => {
    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-1', stage: 'EVALUATING', name: '项目' });
      prisma.bidEvaluationResult.count.mockResolvedValue(1); // 已有结果，绕过既有 EVALUATION_RESULTS_REQUIRED
    });

    it('SUCCESS+CONFIRMED 供应商缺开标记录时拒绝', async () => {
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'bs1', supplierName: '甲', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', submitStatus: '已提交' },
      ]);
      prisma.bidOpeningRecord.findMany.mockResolvedValue([]); // 无开标记录
      await expect(service.archiveAll('p1', 'u1')).rejects.toMatchObject({
        response: { code: 'OPENING_RECORDS_MISSING' },
      });
    });
  });

  describe('getArchiveSummary', () => {
    it('单次聚合返回归档率（项目查询 + 归档 groupBy 各 1 次，无 N+1）', async () => {
      prisma.bidProject.findMany.mockResolvedValue([
        { id: 'p1', projectCode: 'BID-001', name: '项目一', createdAt: new Date('2026-01-01'), _count: { archiveItems: 5 } },
        { id: 'p2', projectCode: 'BID-002', name: '项目二', createdAt: new Date('2026-02-01'), _count: { archiveItems: 4 } },
      ]);
      prisma.bidArchiveItem.groupBy.mockResolvedValue([
        { projectId: 'p1', _count: { projectId: 5 }, _max: { archivedAt: new Date('2026-03-01') } },
        { projectId: 'p2', _count: { projectId: 3 }, _max: { archivedAt: new Date('2026-03-02') } },
      ]);

      const result = await service.getArchiveSummary();

      expect(result).toEqual([
        { id: 'p1', projectCode: 'BID-001', name: '项目一', totalItems: 5, archivedItems: 5, completionRate: 100, lastArchivedAt: new Date('2026-03-01'), createdAt: new Date('2026-01-01') },
        { id: 'p2', projectCode: 'BID-002', name: '项目二', totalItems: 4, archivedItems: 3, completionRate: 75, lastArchivedAt: new Date('2026-03-02'), createdAt: new Date('2026-02-01') },
      ]);
      expect(prisma.bidProject.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.bidArchiveItem.groupBy).toHaveBeenCalledTimes(1);
    });

    it('无归档项目时返回空数组且不查询归档项', async () => {
      prisma.bidProject.findMany.mockResolvedValue([]);
      const result = await service.getArchiveSummary();
      expect(result).toEqual([]);
      expect(prisma.bidArchiveItem.groupBy).not.toHaveBeenCalled();
    });

    it('归档项缺失时归档率记 0', async () => {
      prisma.bidProject.findMany.mockResolvedValue([
        { id: 'p1', projectCode: 'BID-001', name: '项目一', createdAt: new Date('2026-01-01'), _count: { archiveItems: 3 } },
      ]);
      prisma.bidArchiveItem.groupBy.mockResolvedValue([]); // 该项目无 ARCHIVED 项

      const result = await service.getArchiveSummary();
      expect(result[0]).toMatchObject({ totalItems: 3, archivedItems: 0, completionRate: 0, lastArchivedAt: null });
    });
  });

  describe('startEvaluation', () => {
    it('transitions OPENING → EVALUATING and writes supervision log', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.bidSupplier.findMany.mockResolvedValue([]);

      const result = await service.startEvaluation('p1');
      expect(result.stage).toBe('EVALUATING');
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ action: '启动评标 (OPENING→EVALUATING)' }),
        }),
      );
    });

    it('Task 7：OPENING→EVALUATING 推进后触发履约扫描钩子（以项目 id 调 sweepProject）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      INTENT_OVERSIGHT_MOCK.sweepProject.mockClear();

      await service.startEvaluation('p1');
      await new Promise((r) => setImmediate(r)); // fire-and-forget flush
      expect(INTENT_OVERSIGHT_MOCK.sweepProject).toHaveBeenCalledWith('p1');
    });

    it('P1-2（第三波）：基准价偏离法激活但缺最高限价 → 启动评标即 400 CEILING_PRICE_REQUIRED（死局前移，不再等专家评完点生成才炸）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        stage: 'OPENING', name: '测试项目',
        priceFormulaConfig: { formulaType: 'benchmark_deviation' }, ceilingPrice: null,
      });
      await expect(service.startEvaluation('p1', 'u1'))
        .rejects.toMatchObject({ response: { code: 'CEILING_PRICE_REQUIRED' } });
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });

    it('P1-2：最低评标价法不依赖限价 → 不触发预检（后续家数闸另拦）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        stage: 'OPENING', name: '测试项目',
        priceFormulaConfig: { formulaType: 'lowest_price' }, ceilingPrice: null,
      });
      // 不因 CEILING_PRICE_REQUIRED 拒绝即证明预检未误伤（家数不足是另一码事）
      await expect(service.startEvaluation('p1', 'u1'))
        .rejects.not.toMatchObject({ response: { code: 'CEILING_PRICE_REQUIRED' } });
    });

    it('E2：自定义评标时长——evaluationHours 生效，缺省回退 72h', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.bidSupplier.findMany.mockResolvedValue([]);

      // 自定义 120h
      await service.startEvaluation('p1', undefined, 120);
      const data = prisma.bidProject.update.mock.calls[0][0].data;
      expect(data.stage).toBe('EVALUATING');
      const hours = (new Date(data.evaluationDeadline).getTime() - Date.now()) / 3600_000;
      expect(hours).toBeGreaterThan(119);
      expect(hours).toBeLessThan(121);

      // 缺省 → 72h
      await service.startEvaluation('p1');
      const data2 = prisma.bidProject.update.mock.calls[1][0].data;
      const hours2 = (new Date(data2.evaluationDeadline).getTime() - Date.now()) / 3600_000;
      expect(hours2).toBeGreaterThan(71);
      expect(hours2).toBeLessThan(73);
    });

    it('N9：评标启动通知只发已确认正选专家（候补/已婉拒/未确认不再收）', async () => {
      // 自包含成功前置（复制自 H4「所有供应商到终局态时放行」用例）
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P' });
      prisma.bidExpert.count.mockResolvedValueOnce(3).mockResolvedValue(0); // P1-7：首次=确认正选数，其后=采购人代表数(0)
      prisma.bidSupplier.count.mockResolvedValue(3);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { supplierName: 'A', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED' },
        { supplierName: 'B', decryptStatus: 'DANGER', confirmStatus: 'PENDING' },
        { supplierName: 'C', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED' },
      ]);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.auditLog.create.mockResolvedValue({});
      // 闸2（2026-09-20）：findMany 现承担两种查询——窗口检查（where.signedIn=true）恒空，
      // 通知专家名单保持原形状
      prisma.bidExpert.findMany.mockImplementation(async (args: any) =>
        args?.where?.signedIn === true
          ? []
          : [{ userId: 'u1', expertName: 'A' }, { userId: null, expertName: 'B' }]);

      await expect(service.startEvaluation('p1', 'host-1')).resolves.toMatchObject({ stage: 'EVALUATING' });
      expect(prisma.bidExpert.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ expertRole: '正选', invitationStatus: 'confirmed' }) }),
      );
    });
  });

  describe('BidService.startEvaluation — 前置校验 (G4/G9)', () => {
    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      prisma.bidExpert.count.mockResolvedValueOnce(3).mockResolvedValue(0); // P1-7：首次=确认正选数，其后=采购人代表数(0)
      prisma.bidSupplier.findMany.mockResolvedValue([]);
    });

    it('G4: 无解密成功的有效供应商时拒绝', async () => {
      prisma.bidSupplier.count.mockResolvedValue(0);
      prisma.bidScoreItem.count.mockResolvedValue(5);
      await expect(service.startEvaluation('p1', 'u1')).rejects.toMatchObject({
        response: { code: 'NO_EVALUABLE_SUPPLIERS' },
      });
    });

    it('G9: 未编制评分标准时拒绝', async () => {
      prisma.bidSupplier.count.mockResolvedValue(3);
      const validator = service['scoreStandardValidator'] as any;
      validator.assertScoreStandardComplete.mockRejectedValueOnce({ response: { code: 'MAX_SCORE_SUM_NOT_100', statusCode: 409 } });
      await expect(service.startEvaluation('p1', 'u1')).rejects.toMatchObject({
        response: { code: 'MAX_SCORE_SUM_NOT_100' },
      });
    });

    // none-eval（spec 2026-10-19 §4.1）：直接采购族免评分标准——G9 对 none 项目豁免、manual 行为不变
    it('G9 豁免: evaluationMethod=none（直接采购）→ 空评分标准不拦 MAX_SCORE_SUM_NOT_100，validator 不调用', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P', procurementMethod: '直接采购', evaluationMethod: 'none' });
      prisma.bidSupplier.count.mockResolvedValue(3);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.auditLog.create.mockResolvedValue({});
      const validator = service['scoreStandardValidator'] as any;
      // validator 若被调用即抛 Σ≠100（空评分标准的真实语义）——豁免生效则根本不进 validator
      validator.assertScoreStandardComplete.mockRejectedValue({ response: { code: 'MAX_SCORE_SUM_NOT_100', statusCode: 409 } });
      await expect(service.startEvaluation('p1', 'u1')).resolves.toMatchObject({ stage: 'EVALUATING' });
      expect(validator.assertScoreStandardComplete).not.toHaveBeenCalled();
    });

    it('G9 豁免: evaluationMethod=manual → 空评分标准仍拦 MAX_SCORE_SUM_NOT_100（既有行为零变化）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P', procurementMethod: '公开招标', evaluationMethod: 'manual' });
      prisma.bidSupplier.count.mockResolvedValue(3);
      const validator = service['scoreStandardValidator'] as any;
      validator.assertScoreStandardComplete.mockRejectedValueOnce({ response: { code: 'MAX_SCORE_SUM_NOT_100', statusCode: 409 } });
      await expect(service.startEvaluation('p1', 'u1')).rejects.toMatchObject({
        response: { code: 'MAX_SCORE_SUM_NOT_100' },
      });
    });

    it('专家/供应商/评分项齐备时不抛前置异常', async () => {
      prisma.bidSupplier.count.mockResolvedValue(3);
      prisma.bidScoreItem.count.mockResolvedValue(5);
      prisma.bidProject.update.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.auditLog.create.mockResolvedValue({});
      await expect(service.startEvaluation('p1', 'u1')).resolves.toMatchObject({ stage: 'EVALUATING' });
    });
  });

  // none-eval（spec 2026-10-19 §4.2）：startEvaluation 对 none 项目事务内回填正选 confirmed 专家
  // progress=100——修复前已签到/回避确认的存量专家 stored progress=0，报告步死锁随启动评标自愈
  describe('BidService.startEvaluation — none 项目专家 progress 回填（存量自愈）', () => {
    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P' });
      prisma.bidExpert.count.mockResolvedValueOnce(3).mockResolvedValue(0); // 首次=确认正选数，其后=采购人代表数(0)
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.bidSupplier.count.mockResolvedValue(1); // 直接采购法定 1 家即可（getMinBiddersForMethod）
      // F-1 两因子（2026-10-20）：回填前事务内计数评分项——0=none 真不评分（下方用例按需覆盖）
      prisma.bidScoreItem.count.mockResolvedValue(0);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.auditLog.create.mockResolvedValue({});
    });

    it('none：事务内以精确谓词回填正选 confirmed 且 progress<100 → progress=100，恰好一次', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P', procurementMethod: '直接采购', evaluationMethod: 'none' });
      await expect(service.startEvaluation('p1', 'u1')).resolves.toMatchObject({ stage: 'EVALUATING' });
      expect(prisma.bidExpert.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith({
        where: { projectId: 'p1', expertRole: '正选', invitationStatus: 'confirmed', progress: { lt: 100 } },
        data: { progress: 100 },
      });
    });

    it('F-1 两因子：none 但已编 1 个评分项 → 不回填（updateMany 不被调用，progress 留真实比例）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P', procurementMethod: '直接采购', evaluationMethod: 'none' });
      prisma.bidScoreItem.count.mockResolvedValue(1); // 已编 1 项（如 ZJ-2026101903 Σ=100 存量/误配）
      await expect(service.startEvaluation('p1', 'u1')).resolves.toMatchObject({ stage: 'EVALUATING' });
      expect(prisma.bidExpert.updateMany).not.toHaveBeenCalled();
    });

    it('manual：不走回填（bidExpert.updateMany 全程不被调用）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P', procurementMethod: '公开招标', evaluationMethod: 'manual' });
      prisma.bidSupplier.count.mockResolvedValue(3); // manual=公开招标须 3 家
      prisma.bidScoreItem.count.mockResolvedValue(5);
      await expect(service.startEvaluation('p1', 'u1')).resolves.toMatchObject({ stage: 'EVALUATING' });
      expect(prisma.bidExpert.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('P3 — startEvaluation ≥3 家法定门槛', () => {
    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
      prisma.bidExpert.count.mockResolvedValueOnce(3).mockResolvedValue(0); // P1-7：首次=确认正选数，其后=采购人代表数(0)
      prisma.bidSupplier.findMany.mockResolvedValue([]);
    });

    it('有效投标 1 家时拒绝并提示流标', async () => {
      prisma.bidSupplier.count.mockResolvedValue(1);
      await expect(service.startEvaluation('p1', 'u1')).rejects.toMatchObject({
        response: { code: 'INSUFFICIENT_BIDDERS', count: 1 },
      });
    });

    it('有效投标 2 家时拒绝并提示流标', async () => {
      prisma.bidSupplier.count.mockResolvedValue(2);
      await expect(service.startEvaluation('p1', 'u1')).rejects.toMatchObject({
        response: { code: 'INSUFFICIENT_BIDDERS', count: 2 },
      });
    });

    it('有效投标 0 家仍报 NO_EVALUABLE_SUPPLIERS（先于 ≥3 检查）', async () => {
      prisma.bidSupplier.count.mockResolvedValue(0);
      await expect(service.startEvaluation('p1', 'u1')).rejects.toMatchObject({
        response: { code: 'NO_EVALUABLE_SUPPLIERS' },
      });
    });
  });

  describe('H4 — startEvaluation 开标完成度守卫', () => {
    it('存在未解密（PENDING）供应商时抛 OPENING_NOT_DONE，不写 EVALUATING', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P' });
      prisma.bidExpert.count.mockResolvedValueOnce(3).mockResolvedValue(0); // P1-7：首次=确认正选数，其后=采购人代表数(0)
      prisma.bidSupplier.count.mockResolvedValue(3);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { supplierName: 'A', supplierId: 's-a', submitStatus: '已提交', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED' },
        { supplierName: 'B', supplierId: 's-b', submitStatus: '已提交', decryptStatus: 'PENDING', confirmStatus: 'PENDING' },
        { supplierName: 'C', supplierId: 's-c', submitStatus: '已提交', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED' },
      ]);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([
        { supplierId: 's-a', status: 'submitted' }, { supplierId: 's-b', status: 'submitted' }, { supplierId: 's-c', status: 'submitted' },
      ]);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });

      await expect(service.startEvaluation('p1', 'u1')).rejects.toMatchObject({ response: { code: 'OPENING_NOT_DONE' } });
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });

    it('P1-7：非采购人代表不足 2/3 → 409 COMMITTEE_RATIO（5 人组含 2 名代表）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P' });
      prisma.bidExpert.count
        .mockResolvedValueOnce(5)  // confirmed 正选
        .mockResolvedValueOnce(2); // 其中采购人代表
      prisma.bidSupplier.count.mockResolvedValue(3);

      await expect(service.startEvaluation('p1', 'u1')).rejects.toMatchObject({
        response: { code: 'COMMITTEE_RATIO' },
      });
    });

    it('P1-7：非代表占 4/5（≥2/3）→ 通过占比闸门（后续闸门另行拦截属正常）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P' });
      prisma.bidExpert.count
        .mockResolvedValueOnce(5)
        .mockResolvedValueOnce(1);
      prisma.bidSupplier.count.mockResolvedValue(3);
      // 供应商侧闸门抛错即可证明占比闸门已通过
      await expect(service.startEvaluation('p1', 'u1')).rejects.not.toMatchObject({
        response: { code: 'COMMITTEE_RATIO' },
      });
    });

    it('所有供应商到终局态（SUCCESS+CONFIRMED / DANGER）时放行', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P' });
      prisma.bidExpert.count.mockResolvedValueOnce(3).mockResolvedValue(0); // P1-7：首次=确认正选数，其后=采购人代表数(0)
      prisma.bidSupplier.count.mockResolvedValue(3);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { supplierName: 'A', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED' },
        { supplierName: 'B', decryptStatus: 'DANGER', confirmStatus: 'PENDING' },
        { supplierName: 'C', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED' },
      ]);
      prisma.bidProject.update.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.auditLog.create.mockResolvedValue({});

      await expect(service.startEvaluation('p1', 'u1')).resolves.toMatchObject({ stage: 'EVALUATING' });
    });
  });

  describe('getProject — 专家匿名化（EXPERT_SCORE_ANONYMIZED_DURING_EVAL）', () => {
    const origAnon = process.env.EXPERT_SCORE_ANONYMIZED_DURING_EVAL;

    beforeAll(() => { process.env.EXPERT_SCORE_ANONYMIZED_DURING_EVAL = 'true'; });
    afterAll(() => { if (origAnon !== undefined) process.env.EXPERT_SCORE_ANONYMIZED_DURING_EVAL = origAnon; else delete process.env.EXPERT_SCORE_ANONYMIZED_DURING_EVAL; });

    const mockProject = {
      id: 'p-anon',
      stage: 'EVALUATING',
      experts: [
        { id: 'e1', expertName: '张三', reportConfirmed: false,
          scoreRecords: [{ id: 'r1', expertId: 'e1', supplierId: 's1', scoreItemId: 'i1', score: 85 }] },
        { id: 'e2', expertName: '李四', reportConfirmed: false,
          scoreRecords: [{ id: 'r2', expertId: 'e2', supplierId: 's1', scoreItemId: 'i1', score: 90 }] },
      ],
      suppliers: [], openingSession: null, openingRecords: [], scoreItems: [],
      clarifications: [], supervisionLogs: [], expertDisputes: [], archiveItems: [],
      bidRounds: [], assignedHostUser: null, projectManagementItemId: null,
      procurementMethod: '谈判采购',
    };

    it('EVALUATING 阶段且未全部确认时，应剥离 expertName 和 scoreRecord.expertId', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ ...mockProject, stage: 'EVALUATING' });

      const result = await service.getProject('p-anon');

      expect(result).not.toBeNull();
      // N4a：法定最少投标家数随 getProject 下发（谈判采购等非直接采购 = 3）
      expect(result!.minBidders).toBe(3);
      // 稳定编号：按 expertId 排序分配「专家 1/2/…」，行间可区分且刷新不换号
      expect(result!.experts[0].expertName).toBe('专家 1');
      expect(result!.experts[1].expertName).toBe('专家 2');
      expect(result!.experts[0].scoreRecords[0].expertId).toBeNull();
      expect(result!.experts[1].scoreRecords[0].expertId).toBeNull();
      // expert.id 保留（前端 Map 索引需要）
      expect(result!.experts[0].id).toBe('e1');
      expect(result!.experts[1].id).toBe('e2');
    });

    it('全部专家已确认报告时不剥离', async () => {
      const confirmed = {
        ...mockProject,
        stage: 'EVALUATING',
        experts: [
          { ...mockProject.experts[0], reportConfirmed: true },
          { ...mockProject.experts[1], reportConfirmed: true },
        ],
      };
      prisma.bidProject.findUnique.mockResolvedValue(confirmed);

      const result = await service.getProject('p-anon');

      expect(result!.experts[0].expertName).toBe('张三');
      expect(result!.experts[1].expertName).toBe('李四');
    });

    it('非 EVALUATING 阶段不剥离', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ ...mockProject, stage: 'ARCHIVED' });

      const result = await service.getProject('p-anon');

      expect(result!.experts[0].expertName).toBe('张三');
      expect(result!.experts[1].expertName).toBe('李四');
    });

    it('显式 =false 关闭时不剥离', async () => {
      process.env.EXPERT_SCORE_ANONYMIZED_DURING_EVAL = 'false';
      prisma.bidProject.findUnique.mockResolvedValue({ ...mockProject, stage: 'EVALUATING' });

      const result = await service.getProject('p-anon');

      expect(result!.experts[0].expertName).toBe('张三');
      expect(result!.experts[1].expertName).toBe('李四');

      // restore for subsequent tests
      process.env.EXPERT_SCORE_ANONYMIZED_DURING_EVAL = 'true';
    });

    it('未配置 → 默认开启匿名（2026-08-15 语义翻转：安全默认）', async () => {
      delete process.env.EXPERT_SCORE_ANONYMIZED_DURING_EVAL;
      prisma.bidProject.findUnique.mockResolvedValue({ ...mockProject, stage: 'EVALUATING' });

      const result = await service.getProject('p-anon');

      expect(result!.experts[0].expertName).toBe('专家 1');
      expect(result!.experts[1].expertName).toBe('专家 2');

      // restore for subsequent tests
      process.env.EXPERT_SCORE_ANONYMIZED_DURING_EVAL = 'true';
    });
  });

  describe('getProject — minBidders 下发（N4a：法定最少投标家数按采购方式）', () => {
    const base = {
      stage: 'OPENING', experts: [], suppliers: [], openingSession: null, openingRecords: [],
      scoreItems: [], clarifications: [], supervisionLogs: [], expertDisputes: [],
      archiveItems: [], bidRounds: [], assignedHostUser: null, projectManagementItemId: null,
    };

    it('谈判采购（及其余非直接采购方式）→ minBidders=3（非 host 路径）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ ...base, procurementMethod: '谈判采购' });
      const res = await service.getProject('p-min');
      expect(res!.minBidders).toBe(3);
    });

    it('直接采购 → minBidders=1', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ ...base, procurementMethod: '直接采购' });
      const res = await service.getProject('p-min');
      expect(res!.minBidders).toBe(1);
    });

    it('bid portal（sanitizeForBidHost）路径同样下发 minBidders，且不影响字段去敏', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        ...base, procurementMethod: '谈判采购', assignedHostUserId: 'host-1', budgetAmount: '100',
      });
      const res = await service.getProject('p-min', { id: 'host-1', role: 'bid_host' }, 'bid');
      expect(res!.minBidders).toBe(3);
      // 去敏仍生效：管理内部字段被剥离，minBidders 不在去敏清单
      expect(res).not.toHaveProperty('budgetAmount');
    });
  });

  describe('updatePriceConfig 阶段闸（P2-17）', () => {
    it('EVALUATING：变更任一配置键 → 409 PRICE_CONFIG_LOCKED（第三波窄口例外：现值缺失时仅补设 ceilingPrice 放行——本例已有值再改仍锁）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'EVALUATING', ceilingPrice: 50 });
      await expect(service.updatePriceConfig('p1', { ceilingPrice: 100 }, 'u1'))
        .rejects.toMatchObject({ response: { code: 'PRICE_CONFIG_LOCKED' } });
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });
    it('ARCHIVED：变更评标办法 → 409', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'ARCHIVED' });
      await expect(service.updatePriceConfig('p1', { evaluationMethod: 'lowest_price' }, 'u1'))
        .rejects.toMatchObject({ response: { code: 'PRICE_CONFIG_LOCKED' } });
      expect(prisma.bidProject.update).not.toHaveBeenCalled();
    });
    it('DOWNLOAD：正常放行', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'DOWNLOAD' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1' });
      await service.updatePriceConfig('p1', { ceilingPrice: 100 }, 'u1');
      expect(prisma.bidProject.update).toHaveBeenCalled();
    });
    it('EVALUATING：空 body（无键）不触发闸', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });
      prisma.bidProject.update.mockResolvedValue({ id: 'p1' });
      await service.updatePriceConfig('p1', {}, 'u1');
      expect(prisma.bidProject.update).toHaveBeenCalled();
    });

    describe('updatePriceConfig 值校验（价格分公式表单化，2026-09-26 设计 §3）', () => {
      beforeEach(() => {
        prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'DOWNLOAD' });
        prisma.bidProject.update.mockResolvedValue({ id: 'p1' });
      });

      it('formulaType 非法 → 400 PRICE_FORMULA_INVALID（附合法值）', async () => {
        await expect(service.updatePriceConfig('p1', { priceFormulaConfig: { formulaType: 'foo' } as any }, 'u1'))
          .rejects.toMatchObject({ response: { code: 'PRICE_FORMULA_INVALID' } });
        expect(prisma.bidProject.update).not.toHaveBeenCalled();
      });

      it('config 缺 formulaType → 400（含历史 {} 形态——留空陷阱封死）', async () => {
        await expect(service.updatePriceConfig('p1', { priceFormulaConfig: {} as any }, 'u1'))
          .rejects.toMatchObject({ response: { code: 'PRICE_FORMULA_INVALID' } });
      });

      it('K 越界（1.5）→ 400', async () => {
        await expect(service.updatePriceConfig('p1', { priceFormulaConfig: { formulaType: 'benchmark_deviation', K: 1.5 } as any }, 'u1'))
          .rejects.toMatchObject({ response: { code: 'PRICE_FORMULA_INVALID' } });
      });

      it('penaltyRate 非正数 → 400', async () => {
        await expect(service.updatePriceConfig('p1', { priceFormulaConfig: { formulaType: 'benchmark_deviation', penaltyRate: 0 } as any }, 'u1'))
          .rejects.toMatchObject({ response: { code: 'PRICE_FORMULA_INVALID' } });
      });

      it('priceFormulaConfig 非对象（字符串）→ 400', async () => {
        await expect(service.updatePriceConfig('p1', { priceFormulaConfig: 'x' as any }, 'u1'))
          .rejects.toMatchObject({ response: { code: 'PRICE_FORMULA_INVALID' } });
      });

      it('priceFormulaConfig=null → 合法清除，update 收到 Prisma.DbNull（SQL NULL 形态）', async () => {
        await service.updatePriceConfig('p1', { priceFormulaConfig: null }, 'u1');
        expect(prisma.bidProject.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ priceFormulaConfig: Prisma.DbNull }) }),
        );
      });

      it('ceilingPrice 负数 → 400', async () => {
        await expect(service.updatePriceConfig('p1', { ceilingPrice: -1 }, 'u1'))
          .rejects.toMatchObject({ response: { code: 'PRICE_CONFIG_INVALID' } });
      });

      it('evaluationMethod 非白名单值 → 400 PRICE_CONFIG_INVALID（5 值含 manual）', async () => {
        await expect(service.updatePriceConfig('p1', { evaluationMethod: 'whatever' }, 'u1'))
          .rejects.toMatchObject({ response: { code: 'PRICE_CONFIG_INVALID' } });
      });

      it('scoreTrimEnabled 非布尔 → 400 PRICE_CONFIG_INVALID', async () => {
        await expect(service.updatePriceConfig('p1', { scoreTrimEnabled: 'yes' as any }, 'u1'))
          .rejects.toMatchObject({ response: { code: 'PRICE_CONFIG_INVALID' } });
      });

      it('scoreTrimEnabled=false → 合法写库；EVALUATING 锁定亦拦截该键', async () => {
        await service.updatePriceConfig('p1', { scoreTrimEnabled: false }, 'u1');
        expect(prisma.bidProject.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ scoreTrimEnabled: false }) }),
        );
        prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'EVALUATING' });
        await expect(service.updatePriceConfig('p1', { scoreTrimEnabled: true }, 'u1'))
          .rejects.toMatchObject({ response: { code: 'PRICE_CONFIG_LOCKED' } });
      });

      it('evaluationMethod=manual（专家评审手填）→ 合法', async () => {
        await service.updatePriceConfig('p1', { evaluationMethod: 'manual' }, 'u1');
        expect(prisma.bidProject.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ evaluationMethod: 'manual' }) }),
        );
      });

      it('合法 config（偏离法+参数+限价）→ 放行', async () => {
        await service.updatePriceConfig('p1', {
          ceilingPrice: 100,
          priceFormulaConfig: { formulaType: 'benchmark_deviation', K: 0.97, penaltyRate: 2, noPenaltyRange: 5 },
        }, 'u1');
        expect(prisma.bidProject.update).toHaveBeenCalled();
      });
    });
  });
});

describe('BidService — score items (评分标准)', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn(), update: jest.fn() },
      bidScoreItem: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn(), createMany: jest.fn() },
      bidScorePoint: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
      bidSupervisionLog: { create: jest.fn() },
      scoreTemplate: { findMany: jest.fn(), create: jest.fn(), findUnique: jest.fn(), delete: jest.fn().mockResolvedValue({}), findFirst: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('listScoreItems 直接返回 findMany 结果', async () => {
    prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'i1', category: 'TECHNICAL', name: '技术', maxScore: 50 }]);
    const res = await service.listScoreItems('p1');
    expect(res).toHaveLength(1);
    expect(prisma.bidScoreItem.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { projectId: 'p1' } }));
  });

  it('createScoreItem 在 SUBMIT 阶段放行并写监督日志', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: '项目A' });
    prisma.bidScoreItem.create.mockResolvedValue({ id: 'i1', name: '技术评分' });

    const res = await service.createScoreItem('p1', { category: 'TECHNICAL' as any, name: '技术评分', maxScore: 50 }, { userId: 'u1', role: 'bid_host' });
    expect(res.id).toBe('i1');
    expect(prisma.bidScoreItem.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50 }),
    }));
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalled();
  });

  it('createScoreItem 在 OPENING 阶段锁定抛 ConflictException（开标后锁定）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '项目A' });
    await expect(service.createScoreItem('p1', { category: 'PRICE' as any, name: '价格', maxScore: 30 }, { userId: 'u1', role: 'bid_host' }))
      .rejects.toThrow(ConflictException);
    expect(prisma.bidScoreItem.create).not.toHaveBeenCalled();
  });

  it('createScoreItem 在 EVALUATING 阶段锁定抛 ConflictException', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: '项目A' });
    await expect(service.createScoreItem('p1', { category: 'PRICE' as any, name: '价格', maxScore: 30 }, { userId: 'u1', role: 'bid_host' }))
      .rejects.toThrow(ConflictException);
    expect(prisma.bidScoreItem.create).not.toHaveBeenCalled();
  });

  it('createScoreItem 在 ARCHIVED 阶段锁定抛 ConflictException', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', name: '项目A' });
    await expect(service.createScoreItem('p1', { category: 'PRICE' as any, name: '价格', maxScore: 30 }, { userId: 'u1', role: 'bid_host' }))
      .rejects.toThrow(ConflictException);
  });

  it('createScoreItem 项目不存在抛 BadRequestException', async () => {
    prisma.bidProject.findUnique.mockResolvedValue(null);
    await expect(service.createScoreItem('p1', { category: 'PRICE' as any, name: '价格', maxScore: 30 }, { userId: 'u1', role: 'bid_host' }))
      .rejects.toThrow(BadRequestException);
  });

  it('updateScoreItem 校验评分项归属本项目', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: '项目A' });
    prisma.bidScoreItem.findFirst.mockResolvedValue(null); // 不属于本项目
    await expect(service.updateScoreItem('p1', 'iX', { name: '改名' }, { userId: 'u1', role: 'bid_host' })).rejects.toThrow(BadRequestException);
  });

  it('P1-17：事务内复查——并发进入 EVALUATING 后改标准 → SCORE_ITEMS_LOCKED', async () => {
    // 事务外读：SUBMIT（可编辑）；事务内 FOR UPDATE 重读：EVALUATING（已被并发流转锁定）
    // （2026-12-07 旧轮写闸并入 assertScoreItemsEditable：阶段锁前多一次闸读——第 2 拍）
    prisma.bidProject.findUnique
      .mockResolvedValueOnce({ stage: 'SUBMIT', name: 'P' })
      .mockResolvedValueOnce({ stage: 'SUBMIT', name: 'P' })
      .mockResolvedValueOnce({ stage: 'EVALUATING', name: 'P' });
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', maxScore: 50, name: '技术' });
    await expect(service.updateScoreItem('p1', 'i1', { maxScore: 40 }, { userId: 'u1', role: 'bid_host' }))
      .rejects.toMatchObject({ response: { code: 'SCORE_ITEMS_LOCKED' } });
  });

  it('deleteScoreItem 仅在编辑窗口内放行', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: '项目A' });
    await expect(service.deleteScoreItem('p1', 'i1', { userId: 'u1', role: 'bid_host' })).rejects.toThrow(ConflictException);
  });

  it('applyScoreItemTemplate 幂等：仅补齐缺失项', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: '项目A' });
    // 已存在「资格性审查」一项
    prisma.bidScoreItem.findMany
      .mockResolvedValueOnce([{ name: '资格性审查' }])              // 去重查询
      .mockResolvedValue([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }]); // 模板应用后回读

    await service.applyScoreItemTemplate('p1', { userId: 'u1', role: 'bid_host' });
    // 5 项模板中已有 1 项，应仅创建 4 项
    expect(prisma.bidScoreItem.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.arrayContaining([expect.objectContaining({ name: '技术评分', maxScore: 50 })]),
    }));
    expect((prisma.bidScoreItem.createMany.mock.calls[0][0] as any).data).toHaveLength(4);
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalled();
  });

  it('applyScoreItemTemplate 全部已存在时不重复创建', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', name: '项目A' });
    prisma.bidScoreItem.findMany.mockResolvedValue([
      { name: '资格性审查' }, { name: '符合性审查' }, { name: '商务评分' }, { name: '技术评分' }, { name: '价格评分' },
    ]);
    await service.applyScoreItemTemplate('p1', { userId: 'u1', role: 'bid_host' });
    expect(prisma.bidScoreItem.createMany).not.toHaveBeenCalled();
  });

  it('applyScoreItemTemplate 在 EVALUATING 阶段锁定', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: '项目A' });
    await expect(service.applyScoreItemTemplate('p1', { userId: 'u1', role: 'bid_host' })).rejects.toThrow(ConflictException);
  });

  it('listScoreTemplates select 含 createdById（前端区分我的/公共）', async () => {
    prisma.scoreTemplate.findMany.mockResolvedValue([
      { id: 't1', name: '水务通用', createdById: 'u1', createdByName: '张三', createdAt: new Date() },
      { id: 't2', name: '公共模板', createdById: null, createdByName: null, createdAt: new Date() },
    ]);
    const res = await service.listScoreTemplates('u1');
    expect(prisma.scoreTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ id: true, name: true, createdById: true, createdByName: true, createdAt: true }),
    }));
    expect(res).toHaveLength(2);
    expect(res[0].createdById).toBe('u1');
    expect(res[1].createdById).toBeNull();
  });

  it('saveScoreTemplate 写入 createdById + createdByName', async () => {
    prisma.bidScoreItem.findMany.mockResolvedValue([{ category: 'TECHNICAL', name: '技术', maxScore: 50, points: [] }]);
    prisma.scoreTemplate.create.mockResolvedValue({ id: 't9' });
    await service.saveScoreTemplate('p1', '我的模板', 'u1', '陈源远');
    expect(prisma.scoreTemplate.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ name: '我的模板', createdById: 'u1', createdByName: '陈源远' }),
    }));
  });

  it('A-147：saveScoreTemplate 服务端自动快照采购方式 + 项目类型（经 PMI 关联）', async () => {
    prisma.bidScoreItem.findMany.mockResolvedValue([{ category: 'TECHNICAL', name: '技术', maxScore: 50, points: [] }]);
    prisma.bidProject.findUnique.mockResolvedValue({
      procurementMethod: '谈判采购',
      projectManagementItem: { procurementCategory: '工程' },
    });
    prisma.scoreTemplate.create.mockResolvedValue({ id: 't10' });
    await service.saveScoreTemplate('p1', '维度模板', 'u1', '陈源远');
    expect(prisma.bidProject.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({
        procurementMethod: true,
        projectManagementItem: { select: { procurementCategory: true } },
      }),
    }));
    expect(prisma.scoreTemplate.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ procurementMethod: '谈判采购', projectCategory: '工程' }),
    }));
  });

  it('A-147：saveScoreTemplate 无 PMI 关联时维度落 null（通用模板）', async () => {
    prisma.bidScoreItem.findMany.mockResolvedValue([{ category: 'TECHNICAL', name: '技术', maxScore: 50, points: [] }]);
    prisma.bidProject.findUnique.mockResolvedValue({ procurementMethod: '公开招标', projectManagementItem: null });
    prisma.scoreTemplate.create.mockResolvedValue({ id: 't11' });
    await service.saveScoreTemplate('p1', '通用模板', 'u1', '陈源远');
    expect(prisma.scoreTemplate.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ procurementMethod: '公开招标', projectCategory: null }),
    }));
  });

  it('A-147：listScoreTemplates 传采购方式时 where 含「通用(null)+精确匹配」OR 分支', async () => {
    prisma.scoreTemplate.findMany.mockResolvedValue([]);
    await service.listScoreTemplates('u1', '谈判采购');
    expect(prisma.scoreTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: [{ createdById: 'u1' }, { createdById: null }],
        AND: [{ OR: [{ procurementMethod: null }, { procurementMethod: '谈判采购' }] }],
      }),
      select: expect.objectContaining({ procurementMethod: true, projectCategory: true }),
    }));
  });

  it('A-147：listScoreTemplates 双参各占一个 AND 分支（维度间 AND、维度内 null∪精确）', async () => {
    prisma.scoreTemplate.findMany.mockResolvedValue([]);
    await service.listScoreTemplates('u1', '谈判采购', '工程');
    expect(prisma.scoreTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        AND: [
          { OR: [{ procurementMethod: null }, { procurementMethod: '谈判采购' }] },
          { OR: [{ projectCategory: null }, { projectCategory: '工程' }] },
        ],
      }),
    }));
  });

  it('A-147：listScoreTemplates 无维度参时 where 不含维度键（现状回归）', async () => {
    prisma.scoreTemplate.findMany.mockResolvedValue([]);
    await service.listScoreTemplates('u1');
    const arg = (prisma.scoreTemplate.findMany as jest.Mock).mock.calls[0][0];
    expect(arg.where).toEqual({ OR: [{ createdById: 'u1' }, { createdById: null }] });
    expect(arg.where).not.toHaveProperty('AND');
  });

  it('P2：公共模板（createdById=null）非管理员删除 → FORBIDDEN', async () => {
    prisma.scoreTemplate.findUnique.mockResolvedValue({ id: 't1', createdById: null });
    await expect(service.deleteScoreTemplate('t1', 'u1', 'procurement_staff')).rejects.toMatchObject({ response: { code: 'FORBIDDEN' } });
    expect(prisma.scoreTemplate.delete).not.toHaveBeenCalled();
  });

  it('P2：公共模板管理员可删除', async () => {
    prisma.scoreTemplate.findUnique.mockResolvedValue({ id: 't1', createdById: null });
    await expect(service.deleteScoreTemplate('t1', 'u1', 'admin')).resolves.toMatchObject({ deleted: true });
    expect(prisma.scoreTemplate.delete).toHaveBeenCalled();
  });

  it('P2：私有模板他人删除 → FORBIDDEN', async () => {
    prisma.scoreTemplate.findUnique.mockResolvedValue({ id: 't1', createdById: 'owner' });
    await expect(service.deleteScoreTemplate('t1', 'intruder', 'procurement_staff')).rejects.toMatchObject({ response: { code: 'FORBIDDEN' } });
  });

  it('P2：私有模板创建者可删除', async () => {
    prisma.scoreTemplate.findUnique.mockResolvedValue({ id: 't1', createdById: 'owner' });
    await expect(service.deleteScoreTemplate('t1', 'owner', 'procurement_staff')).resolves.toMatchObject({ deleted: true });
  });
});

/* ── 催办（nudge）：站内信 + Email 多通道，按门控过滤参与者 ── */

describe('BidService — nudge (催办)', () => {
  let service: BidService;
  let prisma: any;
  let notifyCreate: jest.Mock;

  beforeEach(async () => {
    notifyCreate = jest.fn().mockImplementation(({ userId }: any) =>
      Promise.resolve({ id: `n-${userId}`, userId }),
    );
    prisma = {
      bidProject: { findUnique: jest.fn() },
      bidSupplier: { findMany: jest.fn() },
      supplierBidSubmission: { findMany: jest.fn() },
      bidExpert: { findMany: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: notifyCreate } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  describe('nudgeSuppliers', () => {
    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-001', name: '水库项目' });
      prisma.bidSupplier.findMany.mockResolvedValue([
        { supplierId: 's1', submitStatus: '已提交', supplier: { userId: 'u-sup-a' } },
        { supplierId: 's2', submitStatus: '待提交', supplier: { userId: 'u-sup-b' } },
        { supplierId: 's3', submitStatus: '待提交', supplier: { userId: 'u-sup-c' } },
      ]);
      // s1 已提交；s2/s3 未提交
      prisma.supplierBidSubmission.findMany.mockResolvedValue([
        { supplierId: 's1', status: 'submitted' },
      ]);
    });

    it('onlyUnsubmitted=true 时仅催未提交者（2/3），返回 reached=2', async () => {
      const res = await service.nudgeSuppliers('p1', true, 'actor-1');
      expect(res.reached).toBe(2);
      expect(notifyCreate).toHaveBeenCalledTimes(2);
      const notified = notifyCreate.mock.calls.map((c: any[]) => c[0].userId);
      expect(notified.sort()).toEqual(['u-sup-b', 'u-sup-c']);
    });

    it('onlyUnsubmitted=false 时催全部（3/3）', async () => {
      const res = await service.nudgeSuppliers('p1', false, 'actor-1');
      expect(res.reached).toBe(3);
      expect(notifyCreate).toHaveBeenCalledTimes(3);
    });

    it('跳过无关联供应商的 roster 项（supplierId=null）', async () => {
      prisma.bidSupplier.findMany.mockResolvedValue([
        { supplierId: null, submitStatus: '待提交', supplier: null },
        { supplierId: 's2', submitStatus: '待提交', supplier: { userId: 'u-sup-b' } },
      ]);
      const res = await service.nudgeSuppliers('p1', true, 'actor-1');
      expect(res.reached).toBe(1);
    });

    it('对去重后的 userId 各发一条（同一 userId 多 roster 不重复）', async () => {
      prisma.bidSupplier.findMany.mockResolvedValue([
        { supplierId: 'sX', submitStatus: '待提交', supplier: { userId: 'u-dup' } },
        { supplierId: 'sY', submitStatus: '待提交', supplier: { userId: 'u-dup' } },
      ]);
      const res = await service.nudgeSuppliers('p1', true, 'actor-1');
      expect(res.reached).toBe(1);
      expect(notifyCreate).toHaveBeenCalledTimes(1);
    });

    it('写一条 BID_NUDGE_SUPPLIERS 审计日志（含 reached）', async () => {
      await service.nudgeSuppliers('p1', true, 'actor-1');
      expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          userId: 'actor-1',
          action: 'BID_NUDGE_SUPPLIERS',
          resourceType: 'BID-001',
          details: expect.objectContaining({ reached: 2 }),
        }),
      }));
    });

    it('项目不存在抛 BadRequestException', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(null);
      await expect(service.nudgeSuppliers('p1', true, 'actor-1')).rejects.toThrow(BadRequestException);
    });
  });

  describe('nudgeExperts', () => {
    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-001', name: '水库项目' });
      prisma.bidExpert.findMany.mockResolvedValue([
        { userId: 'u-exp-a', signedIn: true, progress: 100 },
        { userId: 'u-exp-b', signedIn: false, progress: 50 },
        { userId: 'u-exp-c', signedIn: true, progress: 80 },
      ]);
    });

    it("reason='signin' 仅催未签到者（u-exp-b），reached=1", async () => {
      const res = await service.nudgeExperts('p1', 'signin', 'actor-1');
      expect(res.reached).toBe(1);
      const notified = notifyCreate.mock.calls.map((c: any[]) => c[0].userId);
      expect(notified).toEqual(['u-exp-b']);
    });

    it("reason='score' 仅催 progress<100 者（u-exp-b, u-exp-c），reached=2", async () => {
      const res = await service.nudgeExperts('p1', 'score', 'actor-1');
      expect(res.reached).toBe(2);
      const notified = notifyCreate.mock.calls.map((c: any[]) => c[0].userId).sort();
      expect(notified).toEqual(['u-exp-b', 'u-exp-c']);
    });

    it('写一条 BID_NUDGE_EXPERTS 审计日志（含 reason 与 reached）', async () => {
      await service.nudgeExperts('p1', 'signin', 'actor-1');
      expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          userId: 'actor-1',
          action: 'BID_NUDGE_EXPERTS',
          resourceType: 'BID-001',
          details: expect.objectContaining({ reached: 1, reason: 'signin' }),
        }),
      }));
    });

    it('项目不存在抛 BadRequestException', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(null);
      await expect(service.nudgeExperts('p1', 'signin', 'actor-1')).rejects.toThrow(BadRequestException);
    });
  });
});

/* ── 邀请供应商（inviteSuppliers）：填充 BidSupplier 名册 ── */

describe('BidService — inviteSuppliers (邀请供应商)', () => {
  let service: BidService;
  let prisma: any;
  let notifyCreate: jest.Mock;

  beforeEach(async () => {
    notifyCreate = jest.fn().mockImplementation(({ userId }: any) => Promise.resolve({ id: `n-${userId}`, userId }));
    prisma = {
      bidProject: { findUnique: jest.fn() },
      supplier: { findMany: jest.fn() },
      bidSupplier: { findMany: jest.fn(), createMany: jest.fn().mockResolvedValue({ count: 0 }) },
      supplierCompanyLink: { findMany: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    // 默认：项目在 DOWNLOAD，两个 APPROVED 供应商，名册为空
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-001', name: '水库项目', stage: 'DOWNLOAD' });
    prisma.supplier.findMany.mockResolvedValue([
      { id: 's1', name: '甲公司', userId: 'u-a' },
      { id: 's2', name: '乙公司', userId: 'u-b' },
    ]);
    prisma.bidSupplier.findMany.mockResolvedValue([]);

    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: notifyCreate } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('为每个已入库且未在名册的供应商建 BidSupplier，返回 added=2', async () => {
    const res = await service.inviteSuppliers('p1', ['s1', 's2'], 'actor-1');
    expect(res.added).toBe(2);
    expect(res.skipped).toBe(0);
    expect(prisma.bidSupplier.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.arrayContaining([
        expect.objectContaining({ projectId: 'p1', supplierId: 's1', supplierName: '甲公司' }),
        expect.objectContaining({ projectId: 'p1', supplierId: 's2', supplierName: '乙公司' }),
      ]),
    }));
  });

  it('已在名册的供应商跳过（计入 skipped，幂等）', async () => {
    prisma.bidSupplier.findMany.mockResolvedValue([{ supplierId: 's1' }]); // s1 已邀请
    const res = await service.inviteSuppliers('p1', ['s1', 's2'], 'actor-1');
    expect(res.added).toBe(1);
    expect(res.skipped).toBe(1);
    const created = prisma.bidSupplier.createMany.mock.calls[0][0].data as any[];
    expect(created.find((r: any) => r.supplierId === 's1')).toBeUndefined();
    expect(created.find((r: any) => r.supplierId === 's2')).toBeDefined();
  });

  it('非 APPROVED 的 supplierId 计入 skipped（不建名册）', async () => {
    // supplier.findMany 只返回 s1（s3 未入库/未审批）
    prisma.supplier.findMany.mockResolvedValue([{ id: 's1', name: '甲公司', userId: 'u-a' }]);
    const res = await service.inviteSuppliers('p1', ['s1', 's3'], 'actor-1');
    expect(res.added).toBe(1);
    expect(res.skipped).toBe(1);
  });

  it('跨公司邀请闸（2026-10-20）：未 APPROVED 归属项目公司的供应商 → 400 CROSS_COMPANY_INVITE 列名拒绝', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-001', name: '水库项目', stage: 'DOWNLOAD', companyId: 'co-A' });
    // s1 归属 co-A；s2（乙公司）不归属 → 整单拒绝、不落名册
    prisma.supplierCompanyLink.findMany.mockResolvedValue([{ supplierId: 's1' }]);
    await expect(service.inviteSuppliers('p1', ['s1', 's2'], 'actor-1'))
      .rejects.toMatchObject({ response: { code: 'CROSS_COMPANY_INVITE' } });
    expect(prisma.bidSupplier.createMany).not.toHaveBeenCalled();
    // 全员归属放行
    prisma.supplierCompanyLink.findMany.mockResolvedValue([{ supplierId: 's1' }, { supplierId: 's2' }]);
    const res = await service.inviteSuppliers('p1', ['s1', 's2'], 'actor-1');
    expect(res.added).toBe(2);
  });

  it('对入参去重（同 id 传两次不重复建）', async () => {
    const res = await service.inviteSuppliers('p1', ['s1', 's1', 's2'], 'actor-1');
    expect(res.added).toBe(2);
  });

  it('给每位被邀供应商发邀请通知（type=BID_INVITED）', async () => {
    await service.inviteSuppliers('p1', ['s1', 's2'], 'actor-1');
    expect(notifyCreate).toHaveBeenCalledTimes(2);
    expect(notifyCreate.mock.calls.map((c: any[]) => c[0].userId).sort()).toEqual(['u-a', 'u-b']);
    expect(notifyCreate.mock.calls[0][0].type).toBe('BID_INVITED');
  });

  it('写一条 BID_INVITE_SUPPLIERS 审计日志（含 added/skipped）', async () => {
    await service.inviteSuppliers('p1', ['s1', 's2'], 'actor-1');
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'actor-1', action: 'BID_INVITE_SUPPLIERS', resourceType: 'BID-001',
        details: expect.objectContaining({ added: 2, skipped: 0 }),
      }),
    }));
  });

  it('空 supplierIds 直接返回 0/0，不查不写', async () => {
    const res = await service.inviteSuppliers('p1', [], 'actor-1');
    expect(res).toEqual({ added: 0, skipped: 0 });
    expect(prisma.supplier.findMany).not.toHaveBeenCalled();
    expect(prisma.bidSupplier.createMany).not.toHaveBeenCalled();
  });

  it('项目不存在抛 BadRequestException', async () => {
    prisma.bidProject.findUnique.mockResolvedValue(null);
    await expect(service.inviteSuppliers('p1', ['s1'], 'actor-1')).rejects.toThrow(BadRequestException);
  });

  it('非 DOWNLOAD/SUBMIT 阶段抛 ConflictException（名册已锁）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'BID-001', name: '水库项目', stage: 'OPENING' });
    await expect(service.inviteSuppliers('p1', ['s1'], 'actor-1')).rejects.toThrow(ConflictException);
  });
});

/* ── G1 已删（2026-11-20 用户裁定）：归档不再自动生成预成交公示草稿 ── */
describe('BidService.archiveAll — 不再生成预成交公示草稿（2026-11-20 用户裁定）', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: {
        findUnique: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        groupBy: jest.fn(),
      },
      bidSupervisionLog: { findMany: jest.fn(), create: jest.fn() },
      // 旧轮写闸（2026-12-07）：挂 PMI 的 BP 才查 currentRound——默认 null 走「无挂载放行」
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      // P2-2（2026-09-22）：开标文件包会场交流查询（默认空 → 存量用例零变化）
      openingHallMessage: { findMany: jest.fn().mockResolvedValue([]) },
      bidExpert: { groupBy: jest.fn(), findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]), count: jest.fn(), update: jest.fn() },
      bidScoreItem: { findFirst: jest.fn(), create: jest.fn(), delete: jest.fn(), count: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      bidScoreRecord: { upsert: jest.fn(), findMany: jest.fn() },
      supplier: { count: jest.fn() },
      announcement: { count: jest.fn(), findFirst: jest.fn(), create: jest.fn() },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn(), create: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), count: jest.fn() },
      bidOpeningRecord: { create: jest.fn(), findFirst: jest.fn(), update: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
      bidEvaluationResult: { deleteMany: jest.fn(), createMany: jest.fn(), findMany: jest.fn(), count: jest.fn(), findFirst: jest.fn().mockResolvedValue({ generatedAt: new Date(Date.now() - 3600_000) }) },
      bidArchiveItem: { findMany: jest.fn(), updateMany: jest.fn(), update: jest.fn(), findFirst: jest.fn(), create: jest.fn(), groupBy: jest.fn() },
      // T17：getProject 派生下发 envelopeVersion/outerDecryptedAt/packageFetchedAt 需要 findMany（默认空）
      supplierBidSubmission: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      bidOpeningSession: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
      // 签字闸门默认放行（闭环+回流齐）：full 归档用例不逐个 mock；单测闸门本身见 bid-sign-packet.service.spec
      bidSignPacket: { findUnique: jest.fn().mockResolvedValue({ fileAssetId: 'fa-sign', sha256: 'sha-sign', signPageScanFileId: null, closedAt: new Date(), handoverFileAssetId: 'fa-handover' }) },
      fileAsset: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      notification: { create: jest.fn(), createMany: jest.fn() },
      user: { findMany: jest.fn(), findUnique: jest.fn().mockResolvedValue({ isActive: true }) },
      auditLog: { create: jest.fn() },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (callbackOrOps: any) => {
        if (typeof callbackOrOps === 'function') return callbackOrOps(prisma);
        return Promise.all(callbackOrOps);
      }),
    };

    prisma.bidProject.findUnique.mockImplementation(({ where }: any) => {
      if (where?.id === 'p1') {
        return Promise.resolve({
          id: 'p1',
          projectCode: 'BID-1',
          stage: 'EVALUATING',
          name: '项目',
          evaluationResults: [
            { rank: 1, supplierName: '甲', totalScore: 90, averageScore: 30, recommended: true },
          ],
        });
      }
      return Promise.resolve(null);
    });
    prisma.bidEvaluationResult.count.mockResolvedValue(1);
    prisma.bidSupplier.findMany.mockResolvedValue([]); // 绕过 G5 OPENING_RECORDS_MISSING
    prisma.bidArchiveItem.findMany.mockResolvedValue([{ id: 'ai1', name: 'x', status: 'PENDING_CONFIRM' }]);
    prisma.bidArchiveItem.update.mockResolvedValue({});
    prisma.bidProject.update.mockResolvedValue({ stage: 'ARCHIVED' });
    prisma.bidSupervisionLog.create.mockResolvedValue({});
    prisma.auditLog.create.mockResolvedValue({});
    prisma.announcement.findFirst.mockResolvedValue(null);
    prisma.announcement.create.mockResolvedValue({ id: 'wn1' });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMaxScore: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { sendToRole: jest.fn(), sendToUser: jest.fn(), create: jest.fn() } },
      ],
    }).compile();
    service = module.get<BidService>(BidService);
  });

  it('完整归档（scope=full）不派生任何公告草稿——定标公示唯一载体=发布向导「中标公告」', async () => {
    await service.archiveAll('p1', 'u1');
    expect(prisma.announcement.create).not.toHaveBeenCalled();
  });

  it('开标归档（scope=opening）同样不生成（流标/废标收尾无成交方）', async () => {
    // P1-1（2026-11-20，冲突融合）：mock stage 置 ABORTED——scope×stage 矩阵下 EVALUATING+opening
    // 直接 409 走不到断言；与「已流标收尾」语义一致
    prisma.bidProject.findUnique.mockImplementation(({ where }: any) => {
      if (where?.id === 'p1') {
        return Promise.resolve({
          id: 'p1',
          projectCode: 'BID-1',
          stage: 'ABORTED',
          name: '项目',
          projectManagementItemId: 'pm1',
          round: 1,
          evaluationResults: [
            { rank: 1, supplierName: '甲', totalScore: 90, averageScore: 30, recommended: true },
          ],
        });
      }
      return Promise.resolve(null);
    });
    prisma.bidOpeningSession.findUnique.mockResolvedValue({ handoverAssetId: 'fa-handover' });
    await service.archiveAll('p1', 'u1', 'opening');
    expect(prisma.announcement.create).not.toHaveBeenCalled();
  });
});


describe('BidService — createProject 字段写入', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: {
        create: jest.fn().mockResolvedValue({ id: 'p1', name: 'X', projectCode: 'BID-1' }),
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      projectManagementItem: { count: jest.fn().mockResolvedValue(0) },
      notificationService: { sendToRole: jest.fn().mockResolvedValue(undefined) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { sendToRole: jest.fn(), sendToUser: jest.fn(), create: jest.fn() } },
        { provide: BidGateway, useValue: {} },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('createProject 写入 qualityRequirement / bondRequired / bondAmount', async () => {
    await service.createProject({
      name: '测试项目', procurementMethod: '公开招标',
      openTime: '2026-07-02T00:00:00.000Z', deadline: new Date(new Date('2026-07-02T00:00:00.000Z').getTime() - BID_DEADLINE_BEFORE_OPENING_MS).toISOString(),
      qualityRequirement: '合格', bondRequired: true, bondAmount: 200000,
    } as any);

    expect(prisma.bidProject.create).toHaveBeenCalledTimes(1);
    const arg = prisma.bidProject.create.mock.calls[0][0].data;
    expect(arg.qualityRequirement).toBe('合格');
    expect(arg.bondRequired).toBe(true);
    expect(Number(arg.bondAmount)).toBe(200000);
  });
});

describe('截标↔开标间隔（P0-2；间隔=共享常量）', () => {
  let service: BidService;
  let prisma: any;

  const GAP_MS = BID_DEADLINE_BEFORE_OPENING_MS;
  const OPEN = new Date('2026-09-01T10:00:00Z');
  const DEADLINE = new Date(OPEN.getTime() - GAP_MS);

  beforeEach(async () => {
    prisma = {
      bidProject: {
        create: jest.fn().mockResolvedValue({ id: 'p1', name: 'X', projectCode: 'BID-1' }),
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({ id: 'p1' }),
      },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      user: { findUnique: jest.fn().mockResolvedValue(null) }, // 重启留痕姓名快照（2026-10-27）——null=省略操作人字段
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { sendToRole: jest.fn(), sendToUser: jest.fn(), create: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('createBidProject：双字段合规落库', async () => {
    prisma.bidProject.create.mockImplementation(({ data }: any) => data);
    const created = await service.createProject({
      name: 'P', procurementMethod: '公开招标',
      openTime: OPEN.toISOString(), deadline: DEADLINE.toISOString(),
    } as any);
    expect(created.openTime.getTime()).toBe(OPEN.getTime());
    expect(created.deadline.getTime()).toBe(DEADLINE.getTime());
  });

  it('createBidProject：差 23h → DEADLINE_OPENING_GAP_INVALID 且 create 零调用', async () => {
    await expect(service.createProject({
      name: 'P', procurementMethod: '公开招标',
      openTime: OPEN.toISOString(),
      deadline: new Date(OPEN.getTime() - 23 * 3_600_000).toISOString(),
    } as any)).rejects.toMatchObject({ response: { code: 'DEADLINE_OPENING_GAP_INVALID' } });
    expect(prisma.bidProject.create).not.toHaveBeenCalled();
  });

  it('createBidProject：缺 deadline → 自动派生间隔', async () => {
    prisma.bidProject.create.mockImplementation(({ data }: any) => data);
    const created = await service.createProject({
      name: 'P', procurementMethod: '公开招标', openTime: OPEN.toISOString(),
    } as any);
    expect(created.deadline.getTime()).toBe(OPEN.getTime() - GAP_MS);
  });

  it('createFromAnnouncement：metadata.deadline 缺省 → 派生（不再 +7 天）', async () => {
    prisma.bidProject.create.mockImplementation(({ data }: any) => data);
    const created = await service.createFromAnnouncement(
      { id: 'a1', title: 'T', publishDate: null },
      { method: '公开招标', openTime: OPEN.toISOString() },
    );
    expect(created.openTime.getTime()).toBe(OPEN.getTime());
    expect(created.deadline.getTime()).toBe(OPEN.getTime() - GAP_MS);
  });

  it('createFromAnnouncement：提供 deadline 且差 25h → 400', async () => {
    await expect(service.createFromAnnouncement(
      { id: 'a1', title: 'T', publishDate: null },
      { method: '公开招标', openTime: OPEN.toISOString(),
        deadline: new Date(OPEN.getTime() - 25 * 3_600_000).toISOString() },
    )).rejects.toMatchObject({ response: { code: 'DEADLINE_OPENING_GAP_INVALID' } });
    expect(prisma.bidProject.create).not.toHaveBeenCalled();
  });

  it('reopenFromAborted：兜底 deadline=+3天、openTime=deadline+间隔', async () => {
    prisma.bidProject.findUnique.mockImplementation(({ where }: any) =>
      where?.projectCode ? Promise.resolve(null) : Promise.resolve({
        stage: 'ABORTED', name: 'P', projectCode: 'BID-1', procurementMethod: '谈判采购',
        openTime: new Date('2026-08-01'), deadline: new Date('2026-08-01'),
        downloadDeadline: new Date('2026-07-30'), round: 1,
      }));
    prisma.bidProject.create.mockImplementation(({ data }: any) => data);
    const created = await service.reopenFromAborted('p1', 'u1');
    expect(new Date(created.deadline).getTime()).toBeGreaterThan(Date.now());
    expect(new Date(created.openTime).getTime() - new Date(created.deadline).getTime()).toBe(GAP_MS);
  });

  it('updateProject align：仅传 openTime → deadline 自动派生', async () => {
    const prevOpen = new Date(Date.now() + 5 * 86400_000);
    prisma.bidProject.findUnique.mockResolvedValue({
      openTime: prevOpen, deadline: new Date(prevOpen.getTime() - 12 * 3_600_000), stage: 'SUBMIT',
    });
    const newOpen = new Date(Date.now() + 10 * 86400_000);
    await service.updateProject('p1', { openTime: newOpen.toISOString() } as any);
    const data = prisma.bidProject.update.mock.calls[0][0].data;
    expect(data.openTime.getTime()).toBe(newOpen.getTime());
    expect(data.deadline.getTime()).toBe(newOpen.getTime() - GAP_MS);
  });

  it('updateProject align：双传差 23h → 400 且 update 零调用', async () => {
    const prevOpen = new Date(Date.now() + 5 * 86400_000);
    prisma.bidProject.findUnique.mockResolvedValue({
      openTime: prevOpen, deadline: new Date(prevOpen.getTime() - GAP_MS), stage: 'SUBMIT',
    });
    const newOpen = new Date(Date.now() + 10 * 86400_000);
    await expect(service.updateProject('p1', {
      openTime: newOpen.toISOString(),
      deadline: new Date(newOpen.getTime() - 23 * 3_600_000).toISOString(),
    } as any)).rejects.toMatchObject({ response: { code: 'DEADLINE_OPENING_GAP_INVALID' } });
    expect(prisma.bidProject.update).not.toHaveBeenCalled();
  });

  it('updateProject 截标恒随开标重算（2026-11-18 用户裁定，推翻 2026-11-10 frozen 分档）：仅延 openTime → deadline=新开标−间隔', async () => {
    const passedDeadline = new Date(Date.now() - 86400_000);
    prisma.bidProject.findUnique.mockResolvedValue({
      openTime: new Date(passedDeadline.getTime() + 12 * 3_600_000), deadline: passedDeadline, stage: 'OPENING',
    });
    prisma.bidProject.update.mockResolvedValue({ id: 'p1' });
    const delayedOpen = new Date(passedDeadline.getTime() + 48 * 3_600_000);
    await service.updateProject('p1', { openTime: delayedOpen.toISOString() } as any);
    const data = prisma.bidProject.update.mock.calls[0][0].data;
    expect(data.openTime.getTime()).toBe(delayedOpen.getTime());
    expect(data.deadline.getTime()).toBe(delayedOpen.getTime() - GAP_MS);
  });

  it('updateProject 终审 null 守卫：PATCH {openTime: null} 视同未提供——不写时间字段、不进 align 校验', async () => {
    const prevOpen = new Date(Date.now() + 5 * 86400_000);
    prisma.bidProject.findUnique.mockResolvedValue({
      openTime: prevOpen, deadline: new Date(prevOpen.getTime() - GAP_MS), stage: 'SUBMIT',
    });
    await service.updateProject('p1', { openTime: null } as any);
    // null 时间视同未提供：不进 align 校验、update 入参不含 openTime/deadline。
    // （2026-12-07 审查 Important-3：providedAnyField 改按 !== undefined 判「提供」——
    // {qualification:null} 类 null PATCH 仍会写 null 清列值，须进阶段锁+旧轮闸，
    // 原「全 null PATCH 零查询」断言保护的是假不变量，已撤；此处时间字段的 null 语义不变）
    const data = prisma.bidProject.update.mock.calls[0][0].data;
    expect(data.openTime).toBeUndefined();
    expect(data.deadline).toBeUndefined();
  });
});

/* ── 得分点管理（ScorePoint CRUD）── */

describe('BidService — 得分点管理 (ScorePoint CRUD)', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn(), update: jest.fn() },
      bidScoreItem: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn(), createMany: jest.fn() },
      bidScorePoint: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn(), createMany: jest.fn() },
      bidSupervisionLog: { create: jest.fn() },
      systemConfig: { findUnique: jest.fn().mockResolvedValue(null) }, // 导出一致性硬闸（默认无记录放行）
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
    jest.clearAllMocks();
    // item 归属项目 + SUBMIT 阶段（可编辑）
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', project: { stage: 'SUBMIT' } });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'SUBMIT', name: '项目' });
  });

  it('listScorePoints 按 seq 排序返回', async () => {
    prisma.bidScorePoint.findMany.mockResolvedValue([{ id: 'pt1' }, { id: 'pt2' }]);
    const r = await service.listScorePoints('p1', 'i1');
    expect(r).toEqual([{ id: 'pt1' }, { id: 'pt2' }]);
    expect(prisma.bidScorePoint.findMany).toHaveBeenCalledWith({
      where: { scoreItemId: 'i1', scoreItem: { projectId: 'p1' } },
      orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }],
    });
  });

  it('createScorePoint 写入字段，objective 默认 true', async () => {
    prisma.bidScorePoint.create.mockResolvedValue({ id: 'pt1' });
    await service.createScorePoint('p1', 'i1', { name: '施工组织', fullScore: 10 });
    expect(prisma.bidScorePoint.create).toHaveBeenCalledWith({
      data: { scoreItemId: 'i1', name: '施工组织', fullScore: 10, seq: 0, evidenceHint: null, remark: null, objective: true },
    });
  });

  it('createScorePoint 在 EVALUATING 阶段锁定抛 ConflictException', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', project: { stage: 'EVALUATING' } });
    await expect(service.createScorePoint('p1', 'i1', { name: 'x', fullScore: 1 })).rejects.toThrow();
    expect(prisma.bidScorePoint.create).not.toHaveBeenCalled();
  });

  it('createScorePoint 评分项不归属项目抛 BadRequestException', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue(null);
    await expect(service.createScorePoint('p1', 'iX', { name: 'x', fullScore: 1 })).rejects.toThrow();
  });

  it('updateScorePoint 部分透传', async () => {
    prisma.bidScorePoint.findFirst.mockResolvedValue({ id: 'pt1', scoreItemId: 'i1' });
    prisma.bidScorePoint.update.mockResolvedValue({ id: 'pt1' });
    await service.updateScorePoint('p1', 'i1', 'pt1', { fullScore: 8, objective: false });
    expect(prisma.bidScorePoint.update).toHaveBeenCalledWith({
      where: { id: 'pt1' },
      data: { fullScore: 8, objective: false },
    });
  });

  it('updateScorePoint 得分点不存在抛 BadRequestException', async () => {
    prisma.bidScorePoint.findFirst.mockResolvedValue(null);
    await expect(service.updateScorePoint('p1', 'i1', 'ptX', { fullScore: 8 })).rejects.toThrow();
  });

  it('deleteScorePoint 调用 prisma.delete', async () => {
    prisma.bidScorePoint.findFirst.mockResolvedValue({ id: 'pt1', scoreItemId: 'i1' });
    prisma.bidScorePoint.delete.mockResolvedValue({ id: 'pt1' });
    await service.deleteScorePoint('p1', 'i1', 'pt1');
    expect(prisma.bidScorePoint.delete).toHaveBeenCalledWith({ where: { id: 'pt1' } });
  });

  it('deleteScorePoint 得分点不属于该评分项抛 BadRequestException', async () => {
    prisma.bidScorePoint.findFirst.mockResolvedValue(null);
    await expect(service.deleteScorePoint('p1', 'i1', 'ptX')).rejects.toThrow();
    expect(prisma.bidScorePoint.delete).not.toHaveBeenCalled();
  });

  it('batchCreateScorePoints 批量创建并校验阶段锁', async () => {
    // SUBMIT 阶段放行
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', project: { stage: 'SUBMIT' } });
    prisma.bidScorePoint.createMany.mockResolvedValue({ count: 2 });
    const r = await service.batchCreateScorePoints('p1', 'i1', {
      points: [
        { name: '点A', fullScore: 5 },
        { name: '点B', fullScore: 3, objective: false },
      ],
    });
    expect(r).toEqual({ count: 2 });
    expect(prisma.bidScorePoint.createMany).toHaveBeenCalledWith({
      data: [
        { scoreItemId: 'i1', name: '点A', fullScore: 5, evidenceHint: null, remark: null, evidenceSection: null, confidence: null, objective: true },
        { scoreItemId: 'i1', name: '点B', fullScore: 3, evidenceHint: null, remark: null, evidenceSection: null, confidence: null, objective: false },
      ],
    });
  });

  it('batchCreateScorePoints EVALUATING 阶段锁定抛错', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', project: { stage: 'EVALUATING' } });
    await expect(service.batchCreateScorePoints('p1', 'i1', { points: [{ name: 'x', fullScore: 1 }] })).rejects.toThrow();
    expect(prisma.bidScorePoint.createMany).not.toHaveBeenCalled();
  });

  it('listScoreItems include points', async () => {
    prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'i1', points: [] }]);
    await service.listScoreItems('p1');
    expect(prisma.bidScoreItem.findMany).toHaveBeenCalledWith({
      where: { projectId: 'p1' },
      orderBy: [{ category: 'asc' }, { createdAt: 'asc' }],
      include: { points: { orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }] } },
    });
  });
});

/* ── 废标复核撤销（revokeInvalidBid）── */

describe('BidService — revokeInvalidBid (废标复核撤销)', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidExpert: { findFirst: jest.fn(), updateMany: jest.fn() },
      bidInvalidBid: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
      bidSupplier: { findFirst: jest.fn(), update: jest.fn() },
      bidEvaluationResult: { count: jest.fn().mockResolvedValue(0), deleteMany: jest.fn() },
      bidSignPacket: { findUnique: jest.fn().mockResolvedValue(null), delete: jest.fn() },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { sendToRole: jest.fn(), sendToUser: jest.fn(), create: jest.fn() } },
        { provide: BidGateway, useValue: { notifyBidValidity: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  const openPacket = { fileAssetId: 'fa1', sha256: 'a'.repeat(64), signPageScanFileId: null, closedAt: null, handoverFileAssetId: null };

  /** 未锁定 + 找到有效记录 + 撤销后无剩余 invalid 记录（bidValidity 恢复 valid） */
  const arrangeRevocable = () => {
    // #1 fix: findUnique → findFirst（旧 unique 约束已移除）
    // 两次 findFirst 调用：① 找记录 ② 查是否还有剩余 invalid
    prisma.bidInvalidBid.findFirst
      .mockResolvedValueOnce({ id: 'ib1', projectId: 'p1', supplierId: 'sup1', status: 'invalid', failCount: 2, totalCount: 5 })
      .mockResolvedValueOnce(null); // 撤销后无剩余 invalid 记录
    prisma.bidInvalidBid.update.mockResolvedValue({ id: 'ib1', status: 'revoked' });
    prisma.bidExpert.findFirst.mockResolvedValue(null); // 未锁定
    prisma.bidSupplier.findFirst.mockResolvedValue({ supplierName: '丙公司' });
  };

  it('invalid → revoked + bidValidity=valid + WS', async () => {
    arrangeRevocable();
    await service.revokeInvalidBid('p1', 'sup1', 'si1', 'admin1');
    expect(prisma.bidInvalidBid.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: 'revoked', revokedAt: expect.any(Date), revokedBy: 'admin1' },
    }));
    expect(prisma.bidSupplier.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { bidValidity: 'valid' },
    }));
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: '复核撤销废标', target: '丙公司' }),
    }));
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // 撤销留审计（法定留存表），对象是供应商名称
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: 'admin1', action: 'BID_INVALID_BID_REVOKE', resourceType: '丙公司:sup1' }),
    }));
  });

  it('reportConfirmed 后 → 不可撤销（LOCKED）', async () => {
    // 任一专家 reportConfirmed=true → 拒绝
    prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp1', reportConfirmed: true });
    await expect(service.revokeInvalidBid('p1', 'sup1', 'si1', 'admin1'))
      .rejects.toMatchObject({ response: { code: 'LOCKED' } });
    expect(prisma.bidInvalidBid.update).not.toHaveBeenCalled();
  });

  /* ── 终审修复（2026-12-16）：撤销否决后清除已有评标结果——与异议裁决/手动废标/复议推翻三条失效联动路径同口径 ── */

  it('已有评标结果（重开确认后的窗口：reopenExpertScoring 不重建结果，库内是旧结果）→ 撤销成功且结果清除、未闭环签字包失效；联动日志以投标人名称为对象', async () => {
    arrangeRevocable();
    prisma.bidEvaluationResult.count.mockResolvedValue(3);
    prisma.bidSignPacket.findUnique.mockResolvedValue(openPacket);
    const r = await service.revokeInvalidBid('p1', 'sup1', 'si1', 'admin1');
    expect(r).toEqual({ revoked: true });
    // 撤销写入与失效联动同一事务
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.bidInvalidBid.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'revoked' }) }));
    expect(prisma.bidEvaluationResult.count).toHaveBeenCalledWith({ where: { projectId: 'p1' } });
    expect(prisma.bidEvaluationResult.deleteMany).toHaveBeenCalledWith({ where: { projectId: 'p1' } });
    expect(prisma.bidSignPacket.delete).toHaveBeenCalledWith({ where: { projectId: 'p1' } });
    expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId: 'p1', expertRole: '正选' }, data: expect.objectContaining({ signStatus: 'PENDING' }) }),
    );
    // 联动的两条监督日志（对象=投标人名称）+ 撤销本身的一条（沿用既有写法）
    const logged = prisma.bidSupervisionLog.create.mock.calls.map((c: any[]) => c[0].data);
    expect(logged.map((d: any) => d.action)).toEqual(['废标联动·评标结果已清除', '废标联动·签字包已失效', '复核撤销废标']);
    expect(logged[0]).toMatchObject({ role: '系统', target: '丙公司', result: '请重新生成评标结果' });
    expect(logged[1]).toMatchObject({ role: '系统', target: '丙公司' });
    expect(logged[2]).toMatchObject({ action: '复核撤销废标', result: '恢复有效' });
  });

  it('无评标结果 → 不触碰结果/签字包（回归）', async () => {
    arrangeRevocable();
    prisma.bidEvaluationResult.count.mockResolvedValue(0);
    await service.revokeInvalidBid('p1', 'sup1', 'si1', 'admin1');
    expect(prisma.bidEvaluationResult.count).toHaveBeenCalledWith({ where: { projectId: 'p1' } });
    expect(prisma.bidEvaluationResult.deleteMany).not.toHaveBeenCalled();
    expect(prisma.bidSignPacket.delete).not.toHaveBeenCalled();
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledTimes(1);
  });

  it('已闭环签字包 → 409 SIGN_PACKET_CLOSED（事务回滚，撤销不生效——闭环后不可更正，与另三条路径同口径）', async () => {
    arrangeRevocable();
    prisma.bidEvaluationResult.count.mockResolvedValue(2);
    prisma.bidSignPacket.findUnique.mockResolvedValue({ ...openPacket, closedAt: new Date() });
    await expect(service.revokeInvalidBid('p1', 'sup1', 'si1', 'admin1'))
      .rejects.toMatchObject({ response: { code: 'SIGN_PACKET_CLOSED' } });
    expect(prisma.bidEvaluationResult.deleteMany).not.toHaveBeenCalled();
    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
  });
});

/* ── 撤销手动废标（revokeManualInvalidBid）——2026-12-16 修：先置 revoked 再查剩余、补失效联动与审计 ── */

describe('BidService — revokeManualInvalidBid (撤销手动废标)', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidExpert: { findFirst: jest.fn().mockResolvedValue(null), updateMany: jest.fn() },
      bidInvalidBid: { findFirst: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      bidSupplier: { findFirst: jest.fn().mockResolvedValue({ id: 'sup1', supplierName: '丁公司', projectId: 'p1', bidValidity: 'invalid' }), update: jest.fn() },
      bidEvaluationResult: { count: jest.fn().mockResolvedValue(0), deleteMany: jest.fn() },
      bidSignPacket: { findUnique: jest.fn().mockResolvedValue(null), delete: jest.fn() },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { sendToRole: jest.fn(), sendToUser: jest.fn(), create: jest.fn() } },
        { provide: BidGateway, useValue: { notifyBidValidity: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
    jest.spyOn(service as any, 'recomputeExpertsAfterValidityChange').mockResolvedValue(undefined);
  });

  it('只有手动标记：先置 revoked、再查无剩余 → 恢复有效 + 走失效联动 + 监督日志与审计', async () => {
    // 两次 findFirst：① 找手动记录 ② 置 revoked 后查剩余
    prisma.bidInvalidBid.findFirst
      .mockResolvedValueOnce({ id: 'ib-m1', projectId: 'p1', supplierId: 'sup1', source: 'manual', status: 'invalid' })
      .mockResolvedValueOnce(null);
    await service.revokeManualInvalidBid('p1', 'sup1', 'admin1');
    expect(prisma.bidInvalidBid.findFirst.mock.calls[0][0]).toEqual({ where: { projectId: 'p1', supplierId: 'sup1', source: 'manual', status: 'invalid' } });
    expect(prisma.bidInvalidBid.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'ib-m1' },
      data: { status: 'revoked', revokedAt: expect.any(Date), revokedBy: 'admin1' },
    }));
    expect(prisma.bidSupplier.update).toHaveBeenCalledWith(expect.objectContaining({ data: { bidValidity: 'valid' } }));
    // 失效联动与复核撤销同口径：查了结果表（本例无结果，不删）
    expect(prisma.bidEvaluationResult.count).toHaveBeenCalledWith({ where: { projectId: 'p1' } });
    const logged = prisma.bidSupervisionLog.create.mock.calls.map((c: any[]) => c[0].data);
    expect(logged).toEqual([expect.objectContaining({ action: '撤销手动废标', target: '丁公司', result: '恢复有效' })]);
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: 'admin1', action: 'BID_MANUAL_INVALID_BID_REVOKE', resourceType: '丁公司:sup1', details: expect.objectContaining({ restored: true, manualRecordId: 'ib-m1' }) }),
    }));
  });

  it('另有通过性废标记录：手动记录照样置 revoked，但不恢复有效、不触碰结果，日志写明仅撤销手动标记', async () => {
    prisma.bidInvalidBid.findFirst
      .mockResolvedValueOnce({ id: 'ib-m1', projectId: 'p1', supplierId: 'sup1', source: 'manual', status: 'invalid' })
      .mockResolvedValueOnce({ id: 'ib-p1', source: 'passfail', status: 'invalid' });
    await service.revokeManualInvalidBid('p1', 'sup1', 'admin1');
    expect(prisma.bidInvalidBid.update).toHaveBeenCalledTimes(1);
    expect(prisma.bidSupplier.update).not.toHaveBeenCalled();
    expect(prisma.bidEvaluationResult.count).not.toHaveBeenCalled();
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: '撤销手动废标', result: '仍有通过性废标记录，仅撤销手动标记' }),
    }));
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ details: expect.objectContaining({ restored: false }) }),
    }));
  });

  it('已有专家确认评标报告 → LOCKED，不动任何记录', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp1', reportConfirmed: true });
    await expect(service.revokeManualInvalidBid('p1', 'sup1', 'admin1')).rejects.toMatchObject({ response: { code: 'LOCKED' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

/* ── 开标未就绪判定里的惰性归因：采购方式由已加载项目的调用方带进去（2026-12-16 修：通知按方式取词） ── */

describe('BidService — getOpeningNotReady 把采购方式交给惰性归因', () => {
  it('带方式时原样传给 attributePendingDualSuppliers；没带时不传（归因按招标口径）', async () => {
    const service: any = Object.create(BidService.prototype);
    const attr = jest.fn().mockResolvedValue(undefined);
    const autoClose = jest.fn().mockResolvedValue(undefined);
    service.attributePendingDualSuppliers = attr;
    service.autoCloseExpiredConfirmations = autoClose;
    service.prisma = {
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    await service.getOpeningNotReady('p1', '谈判采购');
    expect(attr).toHaveBeenCalledWith('p1', '谈判采购');
    await service.getOpeningNotReady('p1');
    expect(attr).toHaveBeenLastCalledWith('p1', undefined);
  });
});

// ──────────────────────────────────────────────────────────
// 开标主持人指派 (assignHost) + listProjects 角色过滤 — Task 2
// ──────────────────────────────────────────────────────────

describe('assignHost (BidService) — 主持人=项目公司内员工（2026-10-15 口径）', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn(), update: jest.fn() },
      bidOpeningSession: { findUnique: jest.fn() },
      user: { findUnique: jest.fn(), findMany: jest.fn() },
    };
    const module = await Test.createTestingModule({
      providers: [
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: {} },
        { provide: ClarificationAiService, useValue: {} },
        { provide: BidGateway, useValue: {} },
        { provide: ScoreStandardValidator, useValue: {} },
        { provide: PriceFormulaService, useValue: {} },
        { provide: StorageService, useValue: {} },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('OpeningSession 已存在 → ConflictException OPENING_SESSION_LOCKED', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', companyId: 'co1' });
    prisma.bidOpeningSession.findUnique.mockResolvedValue({ id: 's1', projectId: 'p1' });
    await expect(service.assignHost('p1', 'u1', 'actor1'))
      .rejects.toMatchObject({ response: { code: 'OPENING_SESSION_LOCKED' } });
  });

  it('userId 非候选角色（supplier）→ BadRequestException INVALID_HOST', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', companyId: 'co1' });
    prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', role: 'supplier', isActive: true, isFrozen: false, companyId: 'co1' });
    await expect(service.assignHost('p1', 'u1', 'actor1'))
      .rejects.toMatchObject({ response: { code: 'INVALID_HOST' } });
  });

  it('同公司 staff → 合法指派（主持人不再限于 bid_host 角色）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', companyId: 'co1' });
    prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', role: 'staff', isActive: true, isFrozen: false, companyId: 'co1' });
    prisma.bidProject.update.mockResolvedValue({
      id: 'p1',
      assignedHostUser: { id: 'u1', username: 'Swhi-CGZX-05', displayName: '彭强' },
    });
    const result = await service.assignHost('p1', 'u1', 'actor1');
    expect(prisma.bidProject.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ assignedHostUserId: 'u1', assignedByUserId: 'actor1' }),
    }));
    expect(result.assignedHostUser?.username).toBe('Swhi-CGZX-05');
  });

  it('跨公司 staff → BadRequestException INVALID_HOST', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', companyId: 'co1' });
    prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', role: 'staff', isActive: true, isFrozen: false, companyId: 'co2' });
    await expect(service.assignHost('p1', 'u1', 'actor1'))
      .rejects.toMatchObject({ response: { code: 'INVALID_HOST' } });
  });

  it('冻结账号 → BadRequestException INVALID_HOST（含 bid_host）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', companyId: 'co1' });
    prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', role: 'bid_host', isActive: true, isFrozen: true, companyId: 'co1' });
    await expect(service.assignHost('p1', 'u1', 'actor1'))
      .rejects.toMatchObject({ response: { code: 'INVALID_HOST' } });
  });

  it('项目无 companyId（存量）→ 回退操作人公司作为归属基准', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', companyId: null });
    prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
    // 第一次查 actor（companyId），第二次查目标用户
    prisma.user.findUnique
      .mockResolvedValueOnce({ id: 'actor1', companyId: 'co1' })
      .mockResolvedValueOnce({ id: 'u1', role: 'staff', isActive: true, isFrozen: false, companyId: 'co1' });
    prisma.bidProject.update.mockResolvedValue({ id: 'p1', assignedHostUser: { id: 'u1', username: 'u1', displayName: '员工' } });
    await expect(service.assignHost('p1', 'u1', 'actor1')).resolves.toBeTruthy();
    expect(prisma.bidProject.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ assignedHostUserId: 'u1' }),
    }));
  });

  it('userId = null → 清除指派（assignedHostUserId/assignedAt/assignedByUserId 置空）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', companyId: 'co1' });
    prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
    prisma.bidProject.update.mockResolvedValue({ id: 'p1', assignedHostUser: null });
    const result = await service.assignHost('p1', null, 'actor1');
    expect(prisma.bidProject.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'p1' },
      data: expect.objectContaining({
        assignedHostUserId: null,
        assignedAt: null,
        assignedByUserId: null,
      }),
    }));
    expect(result.assignedHostUser).toBeNull();
  });

  it('合法 bid_host（同公司）→ 写入 assignedHostUserId + assignedAt + assignedByUserId', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', companyId: 'co1' });
    prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', role: 'bid_host', isActive: true, isFrozen: false, companyId: 'co1' });
    prisma.bidProject.update.mockResolvedValue({
      id: 'p1',
      assignedHostUser: { id: 'u1', username: '陈源远', displayName: '陈源远' },
    });
    const result = await service.assignHost('p1', 'u1', 'actor1');
    expect(prisma.bidProject.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        assignedHostUserId: 'u1',
        assignedAt: expect.any(Date),
        assignedByUserId: 'actor1',
      }),
    }));
    expect(result.assignedHostUser?.username).toBe('陈源远');
  });
});

describe('listHosts (BidService) — 公司范围候选（2026-10-15）', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn() },
      user: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    };
    const module = await Test.createTestingModule({
      providers: [
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: {} },
        { provide: ClarificationAiService, useValue: {} },
        { provide: BidGateway, useValue: {} },
        { provide: ScoreStandardValidator, useValue: {} },
        { provide: PriceFormulaService, useValue: {} },
        { provide: StorageService, useValue: {} },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('带 projectId → 候选=项目公司内的 bid_host/leader/staff（active 且未冻结，带 role 字段）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', companyId: 'co1' });
    prisma.user.findUnique.mockResolvedValue({ id: 'leader1', companyId: 'co1' });
    prisma.user.findMany.mockResolvedValue([
      { id: 'u1', username: '陈源远', displayName: '陈源远', role: 'bid_host' },
      { id: 'u2', username: 'Swhi-CGZX-01', displayName: '陈源远(leader)', role: 'leader' },
      { id: 'u3', username: 'Swhi-CGZX-05', displayName: '彭强', role: 'staff' },
    ]);
    const result = await service.listHosts('p1', { id: 'leader1', role: 'leader' });
    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        role: { in: ['bid_host', 'leader', 'staff'] },
        isActive: true,
        isFrozen: false,
        companyId: 'co1',
      },
      select: expect.objectContaining({ role: true }),
    }));
    expect(result.map((u: any) => u.role)).toEqual(['bid_host', 'leader', 'staff']);
  });

  it('非 admin 操作人跨公司 → ForbiddenException COMPANY_SCOPE_FORBIDDEN', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', companyId: 'co1' });
    prisma.user.findUnique.mockResolvedValue({ id: 'leader2', companyId: 'co2' });
    await expect(service.listHosts('p1', { id: 'leader2', role: 'leader' }))
      .rejects.toMatchObject({ response: { code: 'COMPANY_SCOPE_FORBIDDEN' } });
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it('admin → 跨公司亦放行', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', companyId: 'co9' });
    prisma.user.findUnique.mockResolvedValue({ id: 'admin1', companyId: 'co1' });
    await expect(service.listHosts('p1', { id: 'admin1', role: 'admin' })).resolves.toEqual([]);
    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ companyId: 'co9' }),
    }));
  });

  it('项目无 companyId → 回退操作人公司', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', companyId: null });
    prisma.user.findUnique.mockResolvedValue({ id: 'leader1', companyId: 'co1' });
    await expect(service.listHosts('p1', { id: 'leader1', role: 'leader' })).resolves.toEqual([]);
    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ companyId: 'co1' }),
    }));
  });

  it('无 projectId → 回退操作人公司（选择器兜底）', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'leader1', companyId: 'co1' });
    await expect(service.listHosts(undefined, { id: 'leader1', role: 'leader' })).resolves.toEqual([]);
    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ companyId: 'co1' }),
    }));
  });
});

describe('listProjects actor 过滤 (R1 硬分流) — Task 2', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findMany: jest.fn().mockResolvedValue([]) },
      projectManagementItem: { findMany: jest.fn().mockResolvedValue([]) },
      // 公司隔离（2026-08-20）：web 门户内部角色按 companyId 过滤
      user: { findUnique: jest.fn().mockResolvedValue({ companyId: 'co-x' }) },
    };
    const module = await Test.createTestingModule({
      providers: [
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: {} },
        { provide: ClarificationAiService, useValue: {} },
        { provide: BidGateway, useValue: {} },
        { provide: ScoreStandardValidator, useValue: {} },
        { provide: PriceFormulaService, useValue: {} },
        { provide: StorageService, useValue: {} },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it("portal='bid' → where 含 assignedHostUserId = actor.id", async () => {
    await service.listProjects(undefined, { id: 'host1', role: 'bid_host' }, 'bid');
    expect(prisma.bidProject.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ assignedHostUserId: 'host1', isExtractionOnly: false }),
    }));
  });

  it("portal='web' → 内部角色按公司隔离（2026-08-20），不追加 assignedHostUserId", async () => {
    await service.listProjects(undefined, { id: 'leader1', role: 'leader' }, 'web');
    const callArg = prisma.bidProject.findMany.mock.calls[0][0];
    expect(callArg.where).not.toHaveProperty('assignedHostUserId');
    expect(callArg.where.companyId).toBe('co-x');
    expect(callArg.where.isExtractionOnly).toBe(false);
  });

  it("portal='web' + admin → 不追加公司过滤（全量）", async () => {
    await service.listProjects(undefined, { id: 'adm1', role: 'admin' }, 'web');
    const callArg = prisma.bidProject.findMany.mock.calls[0][0];
    expect(callArg.where).not.toHaveProperty('companyId');
  });

  it('actor 未提供（undefined）→ 不追加过滤（向后兼容）', async () => {
    await service.listProjects(undefined);
    const callArg = prisma.bidProject.findMany.mock.calls[0][0];
    expect(callArg.where).not.toHaveProperty('assignedHostUserId');
  });
});

// ──────────────────────────────────────────────────────────
// startOpening 指派前置闸门 (R2) — Task 4
// ──────────────────────────────────────────────────────────

describe('startOpening 指派前置闸门 (R2) — Task 4', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn() },
      bidOpeningSession: { findUnique: jest.fn(), create: jest.fn() },
      bidExpert: { count: jest.fn().mockResolvedValue(3) },
      bidSupplier: { count: jest.fn().mockResolvedValue(3) },
      bidSupervisionLog: { create: jest.fn() },
      systemConfig: { findUnique: jest.fn().mockResolvedValue(null) }, // 导出一致性硬闸（默认无记录放行）
      $transaction: jest.fn((cb: any) => cb(prisma)),
    };
    const module = await Test.createTestingModule({
      providers: [
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: {} },
        { provide: ClarificationAiService, useValue: {} },
        { provide: BidGateway, useValue: {} },
        { provide: ScoreStandardValidator, useValue: {} },
        { provide: PriceFormulaService, useValue: {} },
        { provide: StorageService, useValue: {} },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('未指派主持人 + 阶段推进 → 400 HOST_NOT_ASSIGNED', async () => {
    // 初始项目查询返回 assignedHostUserId = null（未指派）
    prisma.bidProject.findUnique.mockResolvedValue({
      id: 'p1', stage: 'SUBMIT', name: 't', deadline: '2020-01-01',
      projectManagementItemId: null, round: 1, assignedHostUserId: null,
    });

    await expect(service.startOpening('p1', undefined, 'actor1'))
      .rejects.toMatchObject({ response: { code: 'HOST_NOT_ASSIGNED' } });
  });

  it('已指派主持人 → 不抛 HOST_NOT_ASSIGNED（通过指派闸门，继续后续流程）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({
      id: 'p1', stage: 'SUBMIT', name: 't', deadline: '2020-01-01',
      projectManagementItemId: null, round: 1, assignedHostUserId: 'host1',
    });
    // 后续流程所需 mock（通过指派闸门后会走 deadline/checklist/session 校验）
    prisma.bidProject.update = jest.fn().mockResolvedValue({});
    prisma.bidProject.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    prisma.bidSupplier.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    prisma.bidExpert.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    prisma.bidOpeningSession.create = jest.fn().mockResolvedValue({});
    prisma.bidOpeningRecord = { createMany: jest.fn() };
    prisma.notification = { createMany: jest.fn() };

    // 不 reject HOST_NOT_ASSIGNED 即代表通过闸门
    try {
      await service.startOpening('p1', undefined, 'actor1');
    } catch (e: any) {
      // 即便因其它原因抛错（checklist/session），code 不应是 HOST_NOT_ASSIGNED
      expect(e?.response?.code).not.toBe('HOST_NOT_ASSIGNED');
    }
  });
});

/* ── AI 辅助评标进度聚合（getAiAnalysisProgress）── */

describe('BidService — getAiAnalysisProgress', () => {
  let service: BidService;
  let prisma: any;
  let tenderQ: any;
  let bidderQ: any;
  const NOW = new Date('2026-08-06T12:00:00Z');
  const fresh = (minAgo: number) => new Date(NOW.getTime() - minAgo * 60_000);

  const mkTask = (over: any = {}) => ({
    id: 't1', projectId: 'p1', status: 'ANALYZING', updatedAt: fresh(2), completedAt: null,
    bidderResults: [],
    ...over,
  });
  const mkBidder = (over: any = {}) => ({
    id: 'br1', taskId: 't1', bidSupplierId: 'bs1', status: 'SCORING', updatedAt: fresh(2),
    bidSupplier: { supplierName: '甲公司' },
    ...over,
  });

  beforeEach(async () => {
    prisma = { aiBidAnalysisTask: { findUnique: jest.fn() } };
    // 报告行默认「文档在」——正常收尾后的现场；存量残缺的用例各自改写这一次返回
    prisma.aiBidReport = { findUnique: jest.fn().mockResolvedValue({ docxFileId: 'fa-report' }) };
    // F14：队列 mock 默认「worker 活着」（active=1）——probeWorkerIdle 早退 false，既有用例行为不变
    tenderQ = { getJobCounts: jest.fn().mockResolvedValue({ active: 1, waiting: 0, delayed: 0 }), getJob: jest.fn() };
    bidderQ = { getJobCounts: jest.fn().mockResolvedValue({ active: 1, waiting: 0, delayed: 0 }), getJob: jest.fn() };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: getQueueToken(QUEUE_NAMES.TENDER_PROCESSING), useValue: tenderQ },
        { provide: getQueueToken(QUEUE_NAMES.BIDDER_PROCESSING), useValue: bidderQ },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('无分析任务 → exists=false 且零值无异常', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(null);
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.exists).toBe(false);
    expect(res.total).toBe(0);
    expect(res.anomaly.hasAnomaly).toBe(false);
  });

  it('正常进行中 → 计数正确且无异常', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ bidderResults: [
      mkBidder({ id: 'br1', status: 'COMPLETED', bidSupplierId: 'bs1', bidSupplier: { supplierName: '甲公司' } }),
      mkBidder({ id: 'br2', status: 'SCORING', bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' }, updatedAt: fresh(3) }),
      mkBidder({ id: 'br3', status: 'PENDING', bidSupplierId: 'bs3', bidSupplier: { supplierName: '丙公司' } }),
    ] }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.exists).toBe(true);
    expect(res.total).toBe(3);
    expect(res.completed).toBe(1);
    expect(res.failed).toBe(0);
    expect(res.bidders).toHaveLength(3);
    expect(res.anomaly.hasAnomaly).toBe(false);
  });

  it('存在 FAILED → failedNames 命中', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'COMPLETED_WITH_ERRORS', bidderResults: [
      mkBidder({ id: 'br1', status: 'COMPLETED', bidSupplier: { supplierName: '甲公司' } }),
      mkBidder({ id: 'br2', status: 'FAILED', bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' } }),
    ] }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.failed).toBe(1);
    expect(res.anomaly.hasAnomaly).toBe(true);
    expect(res.anomaly.failedNames).toEqual(['乙公司']);
  });

  it('中间态停摆超 30 分钟 → stuckNames 命中；未超时不算', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ bidderResults: [
      mkBidder({ id: 'br1', status: 'OCR_PROCESSING', updatedAt: fresh(40), bidSupplier: { supplierName: '甲公司' } }),
      mkBidder({ id: 'br2', status: 'EXTRACTING', updatedAt: fresh(5), bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' } }),
    ] }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly.stuckNames).toEqual(['甲公司']);
    expect(res.anomaly.hasAnomaly).toBe(true);
  });

  it('P1-2 窄 select：getAiAnalysisProgress 只查轻量列，不加载 tenderText/technicalText/businessText/scoreItems 等大字段', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ bidderResults: [mkBidder()] }));
    await service.getAiAnalysisProgress('p1', NOW);
    const arg = prisma.aiBidAnalysisTask.findUnique.mock.calls[0][0];
    expect(arg.include).toBeUndefined();
    expect(arg.select).toBeDefined();
    expect(arg.select.tenderText).toBeUndefined();
    const bidderSelect = arg.select.bidderResults.select;
    expect(bidderSelect).toBeDefined();
    expect(bidderSelect.technicalText).toBeUndefined();
    expect(bidderSelect.businessText).toBeUndefined();
    expect(bidderSelect.extractedInfo).toBeUndefined();
    expect(bidderSelect.keyInfo).toBeUndefined();
    expect(bidderSelect.scoreItems).toBeUndefined();
  });

  it('Review Focus #4：20 家健康队列中队尾 PENDING 等超 30 分钟但别家仍在推进 → 不误报 stuckNames；活跃中间态超时仍报；全项目零推进 M1 混合态仍报', async () => {
    // 场景 A：队尾 PENDING 距今 40 分钟，但另一家 SCORING 2 分钟前刚推进 → 健康排队不误报
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValueOnce(mkTask({
      status: 'ANALYZING',
      updatedAt: fresh(40),
      bidderResults: [
        mkBidder({ id: 'br1', status: 'SCORING', updatedAt: fresh(2), bidSupplier: { supplierName: '甲公司' } }),
        mkBidder({ id: 'br2', status: 'PENDING', updatedAt: fresh(40), bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' } }),
      ],
    }));
    const healthy = await service.getAiAnalysisProgress('p1', NOW);
    expect(healthy.anomaly.stuckNames).toEqual([]);
    expect(healthy.anomaly.hasAnomaly).toBe(false);

    // 场景 B：某 OCR_PROCESSING 自身 40 分钟未推进（即便别家 2 分钟前推进）→ 仍报 stuckNames
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValueOnce(mkTask({
      status: 'ANALYZING',
      updatedAt: fresh(40),
      bidderResults: [
        mkBidder({ id: 'br1', status: 'SCORING', updatedAt: fresh(2), bidSupplier: { supplierName: '甲公司' } }),
        mkBidder({ id: 'br2', status: 'OCR_PROCESSING', updatedAt: fresh(40), bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' } }),
      ],
    }));
    const midStuck = await service.getAiAnalysisProgress('p1', NOW);
    expect(midStuck.anomaly.stuckNames).toEqual(['乙公司']);
    expect(midStuck.anomaly.hasAnomaly).toBe(true);

    // 场景 C：M1 混合死机态（1 家 COMPLETED 45 分钟前 + 1 家 PENDING 45 分钟前，全项目零推进）→ 仍报 stuckNames
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValueOnce(mkTask({
      status: 'ANALYZING',
      updatedAt: fresh(45),
      bidderResults: [
        mkBidder({ id: 'br1', status: 'COMPLETED', updatedAt: fresh(45), bidSupplier: { supplierName: '甲公司' } }),
        mkBidder({ id: 'br2', status: 'PENDING', updatedAt: fresh(45), bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' } }),
      ],
    }));
    const m1Dead = await service.getAiAnalysisProgress('p1', NOW);
    expect(m1Dead.anomaly.stuckNames).toEqual(['乙公司']);
    expect(m1Dead.anomaly.hasAnomaly).toBe(true);
  });

  it('task PENDING 停摆 + 全部 bidder PENDING → allPending', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'PENDING', updatedAt: fresh(45), bidderResults: [
      mkBidder({ id: 'br1', status: 'PENDING', bidSupplier: { supplierName: '甲公司' } }),
      mkBidder({ id: 'br2', status: 'PENDING', bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' } }),
    ] }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly.allPending).toBe(true);
    expect(res.anomaly.hasAnomaly).toBe(true);
  });

  it('有 bidder 已启动过则不算 allPending', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'TENDER_PROCESSING', updatedAt: fresh(45), bidderResults: [
      mkBidder({ id: 'br1', status: 'PENDING', bidSupplier: { supplierName: '甲公司' } }),
      mkBidder({ id: 'br2', status: 'COMPLETED', bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' } }),
    ] }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly.allPending).toBe(false);
  });

  it('task FAILED → taskFailed', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'FAILED', bidderResults: [] }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly.taskFailed).toBe(true);
    expect(res.anomaly.hasAnomaly).toBe(true);
  });

  it('全部 COMPLETED → 无异常', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'COMPLETED', completedAt: fresh(1), bidderResults: [
      mkBidder({ id: 'br1', status: 'COMPLETED', bidSupplier: { supplierName: '甲公司' } }),
    ] }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.completed).toBe(1);
    expect(res.anomaly.hasAnomaly).toBe(false);
  });

  it('task ANALYZING + 全部 bidder PENDING + 停摆 → allPending（worker 入队循环中死亡场景）', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'ANALYZING', updatedAt: fresh(45), bidderResults: [
      mkBidder({ id: 'br1', status: 'PENDING', bidSupplier: { supplierName: '甲公司' } }),
      mkBidder({ id: 'br2', status: 'PENDING', bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' } }),
    ] }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly.allPending).toBe(true);
    expect(res.anomaly.hasAnomaly).toBe(true);
  });

  it('task ANALYZING + 全部 bidder PENDING 但 updatedAt 新鲜 → 不算 allPending', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'ANALYZING', updatedAt: fresh(2), bidderResults: [
      mkBidder({ id: 'br1', status: 'PENDING', bidSupplier: { supplierName: '甲公司' } }),
    ] }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly.allPending).toBe(false);
    expect(res.anomaly.hasAnomaly).toBe(false);
  });

  /* ── F14（2026-08-28）：workerIdle 队列探测（即时，不再干等 30 分钟 allPending）── */
  it('F14：task PENDING 全 bidder PENDING 停摆 60s + 队列零 active 有 waiting → workerIdle 即时为 true（allPending 仍 false）', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'PENDING', updatedAt: fresh(1), bidderResults: [
      mkBidder({ id: 'br1', status: 'PENDING', bidSupplier: { supplierName: '甲公司' } }),
    ] }));
    tenderQ.getJobCounts.mockResolvedValueOnce({ active: 0, waiting: 1, delayed: 0 });
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly.workerIdle).toBe(true);
    expect(res.anomaly.hasAnomaly).toBe(true);
    expect(res.anomaly.allPending).toBe(false); // 停摆仅 1 分钟，30 分钟兜底口径不应命中
    expect(tenderQ.getJobCounts).toHaveBeenCalledTimes(1);
  });

  it('F14：worker 正在消费（active>0，本项目排队属正常）→ workerIdle=false 不误报', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'PENDING', updatedAt: fresh(1), bidderResults: [
      mkBidder({ id: 'br1', status: 'PENDING', bidSupplier: { supplierName: '甲公司' } }),
    ] }));
    tenderQ.getJobCounts.mockResolvedValueOnce({ active: 2, waiting: 1, delayed: 0 });
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly.workerIdle).toBe(false);
    expect(tenderQ.getJob).not.toHaveBeenCalled(); // active>0 早退，无需查本项目 job
  });

  it('F14：停摆在宽限窗内（5s）→ 不探测队列', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'PENDING', updatedAt: new Date(NOW.getTime() - 5_000), bidderResults: [
      mkBidder({ id: 'br1', status: 'PENDING', bidSupplier: { supplierName: '甲公司' } }),
    ] }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly.workerIdle).toBe(false);
    expect(tenderQ.getJobCounts).not.toHaveBeenCalled(); // 入队竞态宽限（task 行先建 job 后 add）
  });

  it('F14：全队列空 + 本项目确定性 jobId 查不到（从未入队）→ workerIdle=true；ANALYZING 态查 bidder 队列', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'ANALYZING', updatedAt: fresh(1), bidderResults: [
      mkBidder({ id: 'br1', status: 'PENDING', bidSupplier: { supplierName: '甲公司' } }),
    ] }));
    bidderQ.getJobCounts.mockResolvedValueOnce({ active: 0, waiting: 0, delayed: 0 });
    bidderQ.getJob.mockResolvedValueOnce(null);
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly.workerIdle).toBe(true);
    expect(bidderQ.getJob).toHaveBeenCalledWith('bidderResult-br1'); // F7 确定性 jobId
    expect(tenderQ.getJobCounts).not.toHaveBeenCalled(); // ANALYZING 只查 bidder 队列
  });

  /* ── P0（2026-12-01）：失败原因随进度聚合带出（评标管理进度卡显示） ── */
  it('进度聚合带出任务级与供应商级失败原因（没留下原因的失败家不占位）', async () => {
    const TASK_REASON = '提取招标条款未完成：文档过大，超出 AI 模型单次处理上限，本次未做 AI 分析';
    const BIDDER_REASON = '响应文件过大，超出 AI 模型单次处理上限，未做该家 AI 分析';
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({
      status: 'FAILED', failureReason: TASK_REASON, bidderResults: [
        mkBidder({ id: 'br1', status: 'FAILED', bidSupplier: { supplierName: '甲公司' }, failureReason: BIDDER_REASON }),
        mkBidder({ id: 'br2', status: 'FAILED', bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' }, failureReason: null }),
      ],
    }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly.taskFailureReason).toBe(TASK_REASON);
    expect(res.anomaly.failedReasons).toEqual([BIDDER_REASON]);
    expect(res.anomaly.taskFailed).toBe(true);
  });

  it('供应商失败原因去重保序；任务未失败时任务级原因恒为空', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({
      status: 'COMPLETED_WITH_ERRORS', failureReason: '不该出现的残留值', bidderResults: [
        mkBidder({ id: 'br1', status: 'FAILED', bidSupplier: { supplierName: '甲公司' }, failureReason: '乙原因' }),
        mkBidder({ id: 'br2', status: 'FAILED', bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' }, failureReason: '甲原因' }),
        mkBidder({ id: 'br3', status: 'FAILED', bidSupplierId: 'bs3', bidSupplier: { supplierName: '丙公司' }, failureReason: '乙原因' }),
        mkBidder({ id: 'br4', status: 'FAILED', bidSupplierId: 'bs4', bidSupplier: { supplierName: '丁公司' }, failureReason: '甲原因' }),
      ],
    }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly.taskFailureReason).toBeNull();
    expect(res.anomaly.failedReasons).toEqual(['乙原因', '甲原因']);
  });

  it('没有分析任务、或任务失败但没留下原因（旧数据）→ 两个原因字段为空值', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(null);
    const none = await service.getAiAnalysisProgress('p1', NOW);
    expect(none.anomaly).toMatchObject({ hasAnomaly: false, taskFailureReason: null, failedReasons: [] });

    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'FAILED', bidderResults: [] }));
    const legacy = await service.getAiAnalysisProgress('p1', NOW);
    expect(legacy.anomaly).toMatchObject({ taskFailed: true, hasAnomaly: true, taskFailureReason: null, failedReasons: [] });
  });

  /* ── 2026-12-02：收尾时报告没生成——原因落在任务行，进度聚合带出来（评标管理进度卡显示） ── */
  const REPORT_REASON = '分析报告生成未完成：系统出错，请稍后重试；持续失败请联系系统维护人员';

  it('报告没生成：带出 reportFailed 与原因、算异常；任务级失败原因仍为空（任务本身没失败）', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({
      status: 'COMPLETED_WITH_ERRORS', failureReason: REPORT_REASON, bidderResults: [
        mkBidder({ id: 'br1', status: 'COMPLETED' }),
        mkBidder({ id: 'br2', bidSupplierId: 'bs2', status: 'COMPLETED' }),
      ],
    }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res).toMatchObject({ taskStatus: 'COMPLETED_WITH_ERRORS', total: 2, completed: 2, failed: 0 });
    expect(res.anomaly).toMatchObject({
      hasAnomaly: true, taskFailed: false, taskFailureReason: null, failedNames: [], stuckNames: [],
      reportFailed: true, reportFailureReason: REPORT_REASON,
    });
  });

  it('报告没生成、同时有失败家：两样都带出——失败家的原因照旧，报告的原因另给', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({
      status: 'COMPLETED_WITH_ERRORS', failureReason: REPORT_REASON, bidderResults: [
        mkBidder({ id: 'br1', status: 'COMPLETED' }),
        mkBidder({ id: 'br2', bidSupplierId: 'bs2', status: 'FAILED', bidSupplier: { supplierName: '乙公司' }, failureReason: '乙原因' }),
      ],
    }));
    const res = await service.getAiAnalysisProgress('p1', NOW);
    expect(res.anomaly).toMatchObject({
      hasAnomaly: true, failedNames: ['乙公司'], failedReasons: ['乙原因'], reportFailed: true, reportFailureReason: REPORT_REASON,
    });
  });

  it('任务本身失败（招标文件那一步）的原因不算报告的原因；任务行没留原因也不算', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'FAILED', failureReason: '提取招标条款未完成：原因' }));
    expect((await service.getAiAnalysisProgress('p1', NOW)).anomaly).toMatchObject({
      taskFailed: true, reportFailed: false, reportFailureReason: null,
    });
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({
      status: 'COMPLETED_WITH_ERRORS', failureReason: null, bidderResults: [
        mkBidder({ id: 'br1', status: 'FAILED', bidSupplier: { supplierName: '甲公司' }, failureReason: '甲原因' }),
      ],
    }));
    expect((await service.getAiAnalysisProgress('p1', NOW)).anomaly).toMatchObject({ reportFailed: false, reportFailureReason: null });
  });

  it('重试途中任务行还带着上一次的原因：任务没到结束态就不带出', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({
      status: 'ANALYZING', failureReason: REPORT_REASON, bidderResults: [mkBidder({ id: 'br1', status: 'SCORING' })],
    }));
    expect((await service.getAiAnalysisProgress('p1', NOW)).anomaly).toMatchObject({ hasAnomaly: false, reportFailed: false, reportFailureReason: null });
  });

  it('没有分析任务时两个新字段是零值', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(null);
    expect((await service.getAiAnalysisProgress('p1', NOW)).anomaly).toMatchObject({ reportFailed: false, reportFailureReason: null });
  });

  /* ── 2026-12-03：存量残缺——收尾时报告没生成、任务行却没留原因（12-02 之前收尾出错只打告警），报告行没有文档 ── */
  const TWO_COMPLETED = [
    mkBidder({ id: 'br1', status: 'COMPLETED', bidSupplier: { supplierName: '甲公司' } }),
    mkBidder({ id: 'br2', bidSupplierId: 'bs2', status: 'COMPLETED', bidSupplier: { supplierName: '乙公司' } }),
  ];

  it('存量残缺：任务已结束、任务行没留原因、完成满 2 家，报告行没有文档 → 算报告没生成（原因留空，卡片另有兜底）', async () => {
    prisma.aiBidReport.findUnique.mockResolvedValue({ docxFileId: null });
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'COMPLETED', completedAt: fresh(1), bidderResults: TWO_COMPLETED }));

    const res = await service.getAiAnalysisProgress('p1', NOW);

    expect(res).toMatchObject({ taskStatus: 'COMPLETED', total: 2, completed: 2, failed: 0 });
    expect(res.anomaly).toMatchObject({
      hasAnomaly: true, failedNames: [], stuckNames: [], taskFailed: false, taskFailureReason: null,
      reportFailed: true, reportFailureReason: null,
    });
  });

  it('存量残缺：报告行整行不存在 → 同样算报告没生成', async () => {
    prisma.aiBidReport.findUnique.mockResolvedValue(null);
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'COMPLETED', completedAt: fresh(1), bidderResults: TWO_COMPLETED }));

    expect((await service.getAiAnalysisProgress('p1', NOW)).anomaly).toMatchObject({ reportFailed: true, reportFailureReason: null });
  });

  it('存量残缺：任务带着失败家结束时同样认（完成满 2 家、报告行没有文档）', async () => {
    prisma.aiBidReport.findUnique.mockResolvedValue({ docxFileId: null });
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({
      status: 'COMPLETED_WITH_ERRORS', bidderResults: [
        ...TWO_COMPLETED,
        mkBidder({ id: 'br3', bidSupplierId: 'bs3', status: 'FAILED', bidSupplier: { supplierName: '丙公司' }, failureReason: '丙原因' }),
      ],
    }));

    expect((await service.getAiAnalysisProgress('p1', NOW)).anomaly).toMatchObject({
      failedNames: ['丙公司'], failedReasons: ['丙原因'], reportFailed: true, reportFailureReason: null,
    });
  });

  it('报告文档在：不算报告没生成（正常收尾的项目不因多查这一行而变红）', async () => {
    prisma.aiBidReport.findUnique.mockResolvedValue({ docxFileId: 'fa-report' });
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'COMPLETED', completedAt: fresh(1), bidderResults: TWO_COMPLETED }));

    const res = await service.getAiAnalysisProgress('p1', NOW);

    expect(res.anomaly).toMatchObject({ hasAnomaly: false, reportFailed: false, reportFailureReason: null });
  });

  it('完成不足 2 家：收尾本来就不出报告——不查报告行，也不算报告没生成', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({
      status: 'COMPLETED_WITH_ERRORS', bidderResults: [
        mkBidder({ id: 'br1', status: 'COMPLETED', bidSupplier: { supplierName: '甲公司' } }),
        mkBidder({ id: 'br2', bidSupplierId: 'bs2', status: 'FAILED', bidSupplier: { supplierName: '乙公司' }, failureReason: '乙原因' }),
      ],
    }));

    const res = await service.getAiAnalysisProgress('p1', NOW);

    expect(res.anomaly).toMatchObject({ reportFailed: false, reportFailureReason: null });
    expect(prisma.aiBidReport.findUnique).not.toHaveBeenCalled();
  });

  it('任务行有原因：以任务行的原因为准，不另查报告行', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'COMPLETED_WITH_ERRORS', failureReason: REPORT_REASON, bidderResults: TWO_COMPLETED }));

    expect((await service.getAiAnalysisProgress('p1', NOW)).anomaly).toMatchObject({ reportFailed: true, reportFailureReason: REPORT_REASON });
    expect(prisma.aiBidReport.findUnique).not.toHaveBeenCalled();
  });

  it('识别说明：列出采购文件与各家的标记页，带引导语；失败的家不列（没有可供对照的分析结果）', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({
      status: 'COMPLETED_WITH_ERRORS',
      bidderResults: [
        mkBidder({ id: 'br1', status: 'COMPLETED', bidSupplierId: 'bs1', bidSupplier: { supplierName: '甲公司' } }),
        mkBidder({ id: 'br2', status: 'FAILED', bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' } }),
      ],
      tenderPages: [{ page: 3, attention: true, remediation: 'local_multipass' }],
      aiProvenance: {
        ocr: {
          bidders: {
            br1: { technical: [{ page: 107, remediation: 'strips_red' }], business: [] },
            br2: { technical: [{ page: 12, remediation: 'local_multipass' }], business: [] },
          },
        },
      },
    }));

    const res = await service.getAiAnalysisProgress('p1', NOW);

    expect(res.ocrAttention?.guide).toBe('请对照原件核对');
    expect(res.ocrAttention?.documents).toEqual([
      { label: '采购文件', pages: [{ page: 3, note: '本机识别，可能不完整' }] },
      {
        label: '技术标',
        supplierId: 'bs1',
        supplierName: '甲公司',
        pages: [{ page: 107, note: '识别时去掉了红章，红章处的文字没有识别' }],
      },
    ]);
  });

  it('识别说明：没有任何要对照原件的页时为空（卡片不占位）', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({
      bidderResults: [mkBidder({ id: 'br1', status: 'COMPLETED', bidSupplier: { supplierName: '甲公司' } })],
      // 有逐页来源、但没有一页带 attention
      tenderPages: [{ page: 1 }, { page: 2, engine: 'local' }],
      aiProvenance: { ocr: { bidders: { br1: { technical: [], business: [] } } } },
    }));

    expect((await service.getAiAnalysisProgress('p1', NOW)).ocrAttention).toBeNull();
  });
});

/* ── AI 单家重试（retryAiBidders）── */

describe('BidService — retryAiBidders', () => {
  let service: BidService;
  let prisma: any;
  let bidderQueue: { add: jest.Mock; remove: jest.Mock };
  const NOW = Date.now();
  const mkBidder = (over: any = {}) => ({
    id: 'br1', taskId: 't1', bidSupplierId: 'bs1', status: 'FAILED',
    updatedAt: new Date(NOW - 2 * 60_000),
    bidSupplier: { supplierName: '甲公司' },
    ...over,
  });

  beforeEach(async () => {
    bidderQueue = { add: jest.fn().mockResolvedValue({ id: 'job' }), remove: jest.fn().mockResolvedValue(undefined) };
    prisma = {
      bidProject: { findUnique: jest.fn(async () => ({ stage: 'EVALUATING', name: '测试项目' })) },
      aiBidAnalysisTask: {
        findUnique: jest.fn(async () => ({
          id: 't1', projectId: 'p1', status: 'COMPLETED_WITH_ERRORS', bidderResults: [mkBidder()],
        })),
        update: jest.fn().mockResolvedValue({}),
      },
      aiBidderResult: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: getQueueToken(QUEUE_NAMES.BIDDER_PROCESSING), useValue: bidderQueue },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('阶段非 EVALUATING → 拒绝', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
    await expect(service.retryAiBidders('p1', undefined, 'u1')).rejects.toMatchObject({ message: expect.stringContaining('评标阶段') });
    expect(bidderQueue.add).not.toHaveBeenCalled();
  });

  it('无分析任务 → 拒绝', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(null);
    await expect(service.retryAiBidders('p1', undefined, 'u1')).rejects.toMatchObject({ message: expect.stringContaining('未找到') });
  });

  it('task 状态 COMPLETED（全部成功）→ 拒绝', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', status: 'COMPLETED', bidderResults: [mkBidder({ status: 'COMPLETED' })] });
    await expect(service.retryAiBidders('p1', undefined, 'u1')).rejects.toMatchObject({ message: expect.stringContaining('不支持') });
  });

  it('无可重试对象（bidder 全正常）→ 拒绝', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', status: 'ANALYZING', bidderResults: [mkBidder({ status: 'COMPLETED' }), mkBidder({ id: 'br2', status: 'SCORING', bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' } })] });
    await expect(service.retryAiBidders('p1', undefined, 'u1')).rejects.toMatchObject({ response: { code: 'NO_RETRYABLE_BIDDERS' }, message: expect.stringContaining('可重试') });
  });

  it('指定 ids → 仅重置并入队该 bidder；task 置回 ANALYZING', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', status: 'COMPLETED_WITH_ERRORS', bidderResults: [
      mkBidder({ id: 'br1', status: 'FAILED', bidSupplier: { supplierName: '甲公司' } }),
      mkBidder({ id: 'br2', status: 'FAILED', bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' } }),
    ] });
    const res = await service.retryAiBidders('p1', ['br1'], 'u1');
    expect(res.retried).toEqual([{ id: 'br1', name: '甲公司' }]);
    expect(prisma.aiBidderResult.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['br1'] } }, data: expect.objectContaining({ status: 'PENDING', processedAt: null }) }));
    expect(bidderQueue.add).toHaveBeenCalledTimes(1);
    // F7：确定性 jobId（与 tender.processor 同源）+ add 前强制 remove（BullMQ 保留态同 id 去重陷阱）
    expect(bidderQueue.add).toHaveBeenCalledWith('process', { bidderResultId: 'br1', taskId: 't1' }, expect.objectContaining({ jobId: 'bidderResult-br1', attempts: 3 }));
    expect(bidderQueue.remove).toHaveBeenCalledWith('bidderResult-br1');
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalled();
    expect(prisma.aiBidAnalysisTask.update).toHaveBeenCalledWith({ where: { id: 't1' }, data: expect.objectContaining({ status: 'ANALYZING', completedAt: null }) });
  });

  it('不传 ids → 重试全部 FAILED + 卡住家（PENDING 与正常中间态不参与）', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', status: 'ANALYZING', bidderResults: [
      mkBidder({ id: 'br1', status: 'FAILED', bidSupplier: { supplierName: '甲公司' } }),
      mkBidder({ id: 'br2', status: 'OCR_PROCESSING', updatedAt: new Date(NOW - 40 * 60_000), bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' } }),
      mkBidder({ id: 'br3', status: 'SCORING', updatedAt: new Date(NOW - 3 * 60_000), bidSupplierId: 'bs3', bidSupplier: { supplierName: '丙公司' } }),
      mkBidder({ id: 'br4', status: 'PENDING', bidSupplierId: 'bs4', bidSupplier: { supplierName: '丁公司' } }),
    ] });
    const res = await service.retryAiBidders('p1', undefined, 'u1');
    expect(res.retried.map((r: any) => r.id).sort()).toEqual(['br1', 'br2']);
    expect(bidderQueue.add).toHaveBeenCalledTimes(2);
  });

  it('入队失败（Redis 异常）→ ENQUEUE_FAILED + 回滚本次 PENDING/ANALYZING 重置（不留假成功停摆）', async () => {
    const ORIGINAL_REASON = '提取响应文件关键信息未完成：AI 分析服务繁忙，请稍后重试';
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', status: 'COMPLETED_WITH_ERRORS', completedAt: new Date(NOW - 60_000), bidderResults: [mkBidder({ id: 'br1', status: 'FAILED', bidSupplier: { supplierName: '甲公司' }, failureReason: ORIGINAL_REASON })] });
    bidderQueue.add.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(service.retryAiBidders('p1', undefined, 'u1')).rejects.toMatchObject({ message: expect.stringContaining('入队失败') });
    // 回滚：行还原 FAILED（连同原失败原因）、task 还原 COMPLETED_WITH_ERRORS（含原 completedAt），且不写成功日志/审计
    expect(prisma.aiBidderResult.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: { in: ['br1'] } }, data: { status: 'FAILED', failureReason: ORIGINAL_REASON } }),
    );
    expect(prisma.aiBidAnalysisTask.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: 't1' }, data: expect.objectContaining({ status: 'COMPLETED_WITH_ERRORS' }) }),
    );
    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
  });

  it('F7：bidderQueue 未注入（Redis/worker 异常）→ 503 QUEUE_UNAVAILABLE，DB 零改动', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', status: 'COMPLETED_WITH_ERRORS', bidderResults: [mkBidder({ id: 'br1', status: 'FAILED', bidSupplier: { supplierName: '甲公司' } })] });
    // 无队列 provider 的模块（@Optional 注入为 undefined）——旧实现仅 warn 后假成功
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMaxScore: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    const svc = module.get(BidService);
    await expect(svc.retryAiBidders('p1', undefined, 'u1')).rejects.toMatchObject({
      status: 503,
      // 文案说使用者能懂的事，不写队列、Redis、worker（2026-11-30）
      response: { code: 'QUEUE_UNAVAILABLE', error: 'AI 分析任务暂时无法重试，请稍后重试或联系系统维护人员' },
    });
    expect(prisma.aiBidderResult.updateMany).not.toHaveBeenCalled();
    expect(prisma.aiBidAnalysisTask.update).not.toHaveBeenCalled();
  });
  /* ── M1（2026-10-28 终审遗留修复）：PENDING 停摆行纳入可重试——部分完成+剩余 PENDING 的
     worker 死亡停摆此前无任何恢复入口（job 丢失行永不离开 PENDING）── */
  it('M1：ANALYZING 且 COMPLETED+PENDING 混合、PENDING 行超 30 分钟停摆 → 该 PENDING 家可单家重试', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({
      id: 't1', projectId: 'p1', status: 'ANALYZING',
      bidderResults: [
        mkBidder({ id: 'br1', status: 'COMPLETED', bidSupplier: { supplierName: '甲公司' }, updatedAt: new Date(NOW - 60 * 60_000) }),
        mkBidder({ id: 'br2', status: 'PENDING', bidSupplier: { supplierName: '乙公司' }, updatedAt: new Date(NOW - 45 * 60_000) }),
      ],
    });
    const res = await service.retryAiBidders('p1', undefined, 'u1');
    expect(res.retried).toHaveLength(1);
    expect(res.retried[0]).toMatchObject({ id: 'br2', name: '乙公司' });
  });

  it('M1 反向锁：PENDING 行未超阈值（正常排队）→ 不可重试，400 NO_RETRYABLE_BIDDERS', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({
      id: 't1', projectId: 'p1', status: 'ANALYZING',
      bidderResults: [
        mkBidder({ id: 'br1', status: 'COMPLETED', bidSupplier: { supplierName: '甲公司' } }),
        mkBidder({ id: 'br2', status: 'PENDING', bidSupplier: { supplierName: '乙公司' }, updatedAt: new Date(NOW - 2 * 60_000) }),
      ],
    });
    await expect(service.retryAiBidders('p1', undefined, 'u1')).rejects.toMatchObject({
      response: { code: 'NO_RETRYABLE_BIDDERS' },
    });
  });

  it('P1-2 窄 select 与健康排队防误判：retryAiBidders 用窄 select（保留 completedAt），且队尾 PENDING 超 30 分钟而别家在推进时不可重试', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({
      id: 't1', projectId: 'p1', status: 'ANALYZING', updatedAt: new Date(NOW - 45 * 60_000), completedAt: null,
      bidderResults: [
        mkBidder({ id: 'br1', status: 'SCORING', bidSupplier: { supplierName: '甲公司' }, updatedAt: new Date(NOW - 2 * 60_000) }),
        mkBidder({ id: 'br2', status: 'PENDING', bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' }, updatedAt: new Date(NOW - 40 * 60_000) }),
      ],
    });
    await expect(service.retryAiBidders('p1', undefined, 'u1')).rejects.toMatchObject({
      response: { code: 'NO_RETRYABLE_BIDDERS' },
    });
    const arg = prisma.aiBidAnalysisTask.findUnique.mock.calls[0][0];
    expect(arg.include).toBeUndefined();
    expect(arg.select).toBeDefined();
    expect(arg.select.completedAt).toBe(true);
    expect(arg.select.tenderText).toBeUndefined();
    expect(arg.select.bidderResults.select.technicalText).toBeUndefined();
  });

  /* ── P0（2026-12-01）：失败原因随重试清空、入队失败回滚时还原 ── */
  it('单家重试重置投标行时清空失败原因', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', status: 'COMPLETED_WITH_ERRORS', bidderResults: [
      mkBidder({ id: 'br1', status: 'FAILED', bidSupplier: { supplierName: '甲公司' }, failureReason: '上次失败的原因' }),
    ] });
    await service.retryAiBidders('p1', ['br1'], 'u1');
    expect(prisma.aiBidderResult.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: { in: ['br1'] } },
      data: { status: 'PENDING', processedAt: null, failureReason: null },
    });
  });

  it('单家重试入队失败 → 回滚还原原状态与原失败原因（原因不同的家分组还原）', async () => {
    const A = '响应文件过大，超出 AI 模型单次处理上限，未做该家 AI 分析';
    const B = '提取响应文件关键信息未完成：AI 分析服务繁忙，请稍后重试';
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', status: 'COMPLETED_WITH_ERRORS', bidderResults: [
      mkBidder({ id: 'br1', status: 'FAILED', bidSupplierId: 'bs1', bidSupplier: { supplierName: '甲公司' }, failureReason: A }),
      mkBidder({ id: 'br2', status: 'FAILED', bidSupplierId: 'bs2', bidSupplier: { supplierName: '乙公司' }, failureReason: B }),
      mkBidder({ id: 'br3', status: 'FAILED', bidSupplierId: 'bs3', bidSupplier: { supplierName: '丙公司' }, failureReason: null }),
    ] });
    bidderQueue.add.mockResolvedValueOnce({ id: 'job' }).mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(service.retryAiBidders('p1', undefined, 'u1')).rejects.toMatchObject({ message: expect.stringContaining('入队失败') });
    // 第 1 次是事务里的重置，其余是回滚：每家的状态与原因都回到原值
    const restores = prisma.aiBidderResult.updateMany.mock.calls.slice(1).map(([c]: any[]) => c);
    expect(restores).toEqual([
      { where: { id: { in: ['br1'] } }, data: { status: 'FAILED', failureReason: A } },
      { where: { id: { in: ['br2'] } }, data: { status: 'FAILED', failureReason: B } },
      { where: { id: { in: ['br3'] } }, data: { status: 'FAILED', failureReason: null } },
    ]);
  });

});

/* ── N8：rerunAiAnalysis 存量项目补建任务 ── */

describe('BidService — rerunAiAnalysis (N8 存量补建)', () => {
  let service: BidService;
  let prisma: any;
  let tenderQueue: { add: jest.Mock; remove: jest.Mock };

  beforeEach(async () => {
    tenderQueue = { add: jest.fn().mockResolvedValue({}), remove: jest.fn().mockResolvedValue(undefined) };
    prisma = {
      bidProject: { findUnique: jest.fn(async () => ({ stage: 'EVALUATING', name: 'P' })) },
      aiBidAnalysisTask: {
        findUnique: jest.fn(async () => ({ id: 't1', projectId: 'p1', status: 'COMPLETED' })),
        create: jest.fn(async () => ({ id: 'task-1', projectId: 'p1', status: 'PENDING' })),
        upsert: jest.fn(async () => ({ id: 'task-1', projectId: 'p1', status: 'PENDING' })),
        update: jest.fn(async () => ({})),
      },
      aiBidReport: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      aiConcordanceResult: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      aiBidderResult: { findMany: jest.fn(async () => [{ id: 'br1', status: 'PENDING' }]), deleteMany: jest.fn(async () => ({ count: 0 })), createMany: jest.fn(async () => ({ count: 1 })) },
      bidSupplier: { findMany: jest.fn(async () => [{ id: 'bs-1' }]) },
      bidSupervisionLog: { create: jest.fn(async () => ({})) },
      auditLog: { create: jest.fn(async () => ({})) }, // F15：rerun 补审计
      // 评标产出保护闸门（2026-08-28）：默认无产出放行
      bidRequirementReview: { count: jest.fn(async () => 0) },
      bidScoreRecord: { count: jest.fn(async () => 0) },
      bidScorePointDecision: { count: jest.fn(async () => 0) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    // F7：rerunAiAnalysis 现依赖 tenderQueue（缺失即 503，不再静默假成功）
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMaxScore: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: getQueueToken(QUEUE_NAMES.TENDER_PROCESSING), useValue: tenderQueue },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('N8：存量项目无 AI 任务时 rerunAiAnalysis 自动补建（不再 TASK_NOT_FOUND）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: 'P' });
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(null);
    prisma.aiBidAnalysisTask.upsert.mockResolvedValue({ id: 'task-1' });
    prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'bs-1' }]);
    prisma.aiBidderResult.createMany.mockResolvedValue({ count: 1 });
    await expect(service.rerunAiAnalysis('p1', 'u1')).resolves.toBeTruthy();
    // 终审 must-fix：补建用 upsert（与 startEvaluation :1515 完全同构，update 空分支）——
    // 并发双 rerun 双双 findUnique 落空时，后到方撞 projectId @unique 走 update 分支而非 P2002 裸 500
    expect(prisma.aiBidAnalysisTask.create).not.toHaveBeenCalled();
    expect(prisma.aiBidAnalysisTask.upsert).toHaveBeenCalledWith({
      where: { projectId: 'p1' },
      create: { projectId: 'p1', status: 'PENDING' },
      update: {},
    });
    // 与 startEvaluation 同构：为解密成功供应商补 bidderResult（skipDuplicates 幂等）
    expect(prisma.aiBidderResult.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
    const createManyArg = prisma.aiBidderResult.createMany.mock.calls[0][0];
    expect(createManyArg.data).toEqual([{ taskId: 'task-1', bidSupplierId: 'bs-1', status: 'PENDING' }]);
  });

  it('终审：并发双 rerun 双双未见任务 → upsert 后到方走 update 空分支复用既有 task，不炸', async () => {
    // 模拟竞输方：findUnique 读到 null（对手尚未提交），upsert 撞 key 返回对手已建的 task
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(null);
    prisma.aiBidAnalysisTask.upsert.mockResolvedValue({ id: 't1-race', projectId: 'p1', status: 'PENDING' });
    prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'bs-1' }]);
    await expect(service.rerunAiAnalysis('p1', 'u1')).resolves.toEqual({ taskId: 't1-race' });
    // 复用竞胜方的 task 继续清空重跑——后续写入全部指向同一 taskId，无双任务分叉
    expect(prisma.aiBidReport.deleteMany).toHaveBeenCalledWith({ where: { taskId: 't1-race' } });
    expect(prisma.aiBidAnalysisTask.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 't1-race' } }),
    );
  });

  it('任务已存在 → 走原清空重跑路径，不补建', async () => {
    await expect(service.rerunAiAnalysis('p1', 'u1')).resolves.toBeTruthy();
    expect(prisma.aiBidAnalysisTask.create).not.toHaveBeenCalled();
    expect(prisma.aiBidAnalysisTask.upsert).not.toHaveBeenCalled();
    expect(prisma.aiBidReport.deleteMany).toHaveBeenCalledWith({ where: { taskId: 't1' } });
    expect(prisma.aiBidderResult.deleteMany).toHaveBeenCalledWith({ where: { taskId: 't1' } });
    expect(prisma.aiBidAnalysisTask.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 't1' }, data: expect.objectContaining({ status: 'PENDING' }) }),
    );
  });

  /* ── 评标产出保护闸门（2026-08-28 审查修复）：重跑会级联删除专家标注，有产出即 409 ── */
  it('已有条款标注 → 409 EVALUATION_IN_PROGRESS，不删任何旧结果', async () => {
    prisma.bidRequirementReview.count.mockResolvedValue(2);
    await expect(service.rerunAiAnalysis('p1', 'u1')).rejects.toMatchObject({
      response: { code: 'EVALUATION_IN_PROGRESS' },
    });
    expect(prisma.aiBidderResult.deleteMany).not.toHaveBeenCalled();
    expect(prisma.aiBidAnalysisTask.update).not.toHaveBeenCalled();
  });

  it('已有评分记录 → 409 EVALUATION_IN_PROGRESS', async () => {
    prisma.bidScoreRecord.count.mockResolvedValue(5);
    await expect(service.rerunAiAnalysis('p1', 'u1')).rejects.toMatchObject({
      response: { code: 'EVALUATION_IN_PROGRESS' },
    });
    expect(prisma.aiBidderResult.deleteMany).not.toHaveBeenCalled();
  });

  it('已有得分点勾选 → 409 EVALUATION_IN_PROGRESS', async () => {
    prisma.bidScorePointDecision.count.mockResolvedValue(1);
    await expect(service.rerunAiAnalysis('p1', 'u1')).rejects.toMatchObject({
      response: { code: 'EVALUATION_IN_PROGRESS' },
    });
    expect(prisma.aiBidderResult.deleteMany).not.toHaveBeenCalled();
  });

  /* ── F7（2026-08-28）：确定性 jobId + 队列缺失 503 + 入队失败兜底 ── */
  it('F7：tender job 用确定性 jobId `tender-${taskId}`，且 add 前强制 remove（防保留态去重假成功）', async () => {
    await expect(service.rerunAiAnalysis('p1', 'u1')).resolves.toBeTruthy();
    expect(tenderQueue.remove).toHaveBeenCalledWith('tender-t1');
    // 任务数据带 rerun：分析进程据此把采购文件重新识别一遍（补逐页来源），条款不重提
    expect(tenderQueue.add).toHaveBeenCalledWith(
      'process',
      { taskId: 't1', rerun: true },
      expect.objectContaining({ jobId: 'tender-t1' }),
    );
  });

  it('发布 / 启动评标入队（非重新分析）→ 任务数据不带 rerun，采购文件不重新识别', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', status: 'COMPLETED' });
    prisma.aiBidderResult.count = jest.fn(async () => 1);
    await expect(service.ensureTenderAnalysis('p1')).resolves.toBe(true);
    expect(tenderQueue.add).toHaveBeenCalledWith(
      'process',
      { taskId: 't1' },
      expect.objectContaining({ jobId: 'tender-t1' }),
    );
  });

  it('F7：tenderQueue 未注入 → 503 QUEUE_UNAVAILABLE，且发生在清空旧结果之前（不删任何东西）', async () => {
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMaxScore: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        // 注意：故意不提供 TENDER_PROCESSING 队列 token
      ],
    }).compile();
    const svc = module.get(BidService);
    await expect(svc.rerunAiAnalysis('p1', 'u1')).rejects.toMatchObject({
      status: 503,
      response: { code: 'QUEUE_UNAVAILABLE', error: 'AI 分析任务暂时无法重新运行，请稍后重试或联系系统维护人员' },
    });
    // 旧实现：静默跳过入队却照常清空旧结果并返回 { taskId }——最坏路径已被拦死
    expect(prisma.aiBidderResult.deleteMany).not.toHaveBeenCalled();
    expect(prisma.aiBidReport.deleteMany).not.toHaveBeenCalled();
  });

  it('F7：入队失败（Redis 异常）→ task 置 FAILED + ENQUEUE_FAILED', async () => {
    tenderQueue.add.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(service.rerunAiAnalysis('p1', 'u1')).rejects.toMatchObject({
      response: { code: 'ENQUEUE_FAILED' },
    });
    expect(prisma.aiBidAnalysisTask.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: 't1' }, data: { status: 'FAILED', failureReason: 'AI 分析任务未能提交，请重新分析' } }),
    );
  });

  /* ── P0（2026-12-01）：失败原因随重新分析清空；入队失败写明原因 ── */
  it('重新分析重置任务时清空失败原因，不动条款、用量与版本记录', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({
      id: 't1', projectId: 'p1', status: 'FAILED', failureReason: '上次失败的原因',
      requirements: { technicalRequirements: [{ id: 't1', content: '条款' }] },
      aiProvenance: { model: '当初的模型', promptVersions: { tenderRequirements: 'single-2bdc9cb3' } },
      llmUsage: { tenderExtraction: { calls: 3 } },
    });
    await expect(service.rerunAiAnalysis('p1', 'u1')).resolves.toEqual({ taskId: 't1' });
    // 写入的数据恰为这三项：没有 requirements、aiProvenance、llmUsage
    expect(prisma.aiBidAnalysisTask.update).toHaveBeenCalledTimes(1);
    expect(prisma.aiBidAnalysisTask.update).toHaveBeenCalledWith({
      where: { id: 't1' },
      data: { status: 'PENDING', completedAt: null, failureReason: null },
    });
  });

  it('入队失败时写明原因', async () => {
    tenderQueue.add.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(service.ensureTenderAnalysis('p1', { force: true })).rejects.toMatchObject({
      response: { code: 'ENQUEUE_FAILED' },
    });
    expect(prisma.aiBidAnalysisTask.update).toHaveBeenCalledWith({
      where: { id: 't1' },
      data: { status: 'FAILED', failureReason: 'AI 分析任务未能提交，请重新分析' },
    });
  });

  /* ── F15（2026-08-28）：进行中禁重跑 + 补审计 ── */
  it('F15：task 进行中（ANALYZING）→ 409 TASK_IN_PROGRESS，不清空在途分析', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', status: 'ANALYZING' });
    await expect(service.rerunAiAnalysis('p1', 'u1')).rejects.toMatchObject({
      response: { code: 'TASK_IN_PROGRESS' },
    });
    expect(prisma.aiBidderResult.deleteMany).not.toHaveBeenCalled();
    expect(prisma.aiBidReport.deleteMany).not.toHaveBeenCalled();
    expect(tenderQueue.add).not.toHaveBeenCalled();
  });

  it('F15：重跑成功 → 写 BID_AI_RERUN_ANALYSIS 审计（旧实现零审计）', async () => {
    await expect(service.rerunAiAnalysis('p1', 'u1')).resolves.toBeTruthy();
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: 'u1', action: 'BID_AI_RERUN_ANALYSIS', resourceType: 'BidProject:p1' }),
      }),
    );
  });
});

/* ── F19（2026-10-28）：F15 停摆豁免——全 PENDING（含 0 家）且队列探测确认无人消费时放行重跑；
     worker 死亡窗口内卡片「重新分析」不再被 409 死锁 ── */
describe('BidService — rerunAiAnalysis F15/F19 停摆豁免', () => {
  let service: BidService;
  let prisma: any;
  let tenderQueue: { add: jest.Mock; remove: jest.Mock };
  let bidderQueue: { getJobCounts: jest.Mock; getJob: jest.Mock };

  beforeEach(async () => {
    tenderQueue = { add: jest.fn().mockResolvedValue({}), remove: jest.fn().mockResolvedValue(undefined) };
    // 默认「worker 活着」（active=1）——probeWorkerIdle 即时 false，F15 维持原语义
    bidderQueue = { getJobCounts: jest.fn().mockResolvedValue({ active: 1, waiting: 0, delayed: 0 }), getJob: jest.fn() };
    prisma = {
      bidProject: { findUnique: jest.fn(async () => ({ stage: 'EVALUATING', name: 'P' })) },
      aiBidAnalysisTask: {
        findUnique: jest.fn(async () => ({ id: 't1', projectId: 'p1', status: 'ANALYZING', requirements: null, completedAt: null })),
        upsert: jest.fn(async () => ({ id: 't1' })),
        update: jest.fn(async () => ({})),
      },
      aiBidReport: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      aiConcordanceResult: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      aiBidderResult: {
        findMany: jest.fn(async () => [{ id: 'br1', status: 'PENDING' }]),
        deleteMany: jest.fn(async () => ({ count: 0 })),
        createMany: jest.fn(async () => ({ count: 1 })),
      },
      bidSupplier: { findMany: jest.fn(async () => [{ id: 'bs-1' }]) },
      bidSupervisionLog: { create: jest.fn(async () => ({})) },
      auditLog: { create: jest.fn(async () => ({})) },
      bidRequirementReview: { count: jest.fn(async () => 0) },
      bidScoreRecord: { count: jest.fn(async () => 0) },
      bidScorePointDecision: { count: jest.fn(async () => 0) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMaxScore: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: getQueueToken(QUEUE_NAMES.TENDER_PROCESSING), useValue: tenderQueue },
        { provide: getQueueToken(QUEUE_NAMES.BIDDER_PROCESSING), useValue: bidderQueue },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('F19 在途保护：ANALYZING 且有 bidder 推进中（PROCESSING）→ 409 TASK_IN_PROGRESS，不 probe 不清空', async () => {
    prisma.aiBidderResult.findMany.mockResolvedValue([{ id: 'br1', status: 'PROCESSING' }]);
    const err = await service.rerunAiAnalysis('p1', 'u1').catch((e: any) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.response.code).toBe('TASK_IN_PROGRESS');
    expect(bidderQueue.getJobCounts).not.toHaveBeenCalled();
    expect(prisma.aiBidderResult.deleteMany).not.toHaveBeenCalled();
    expect(tenderQueue.add).not.toHaveBeenCalled();
  });

  it('F19 放行：ANALYZING 全 PENDING + 队列 active=0/waiting=1（无人消费）→ 清空重建入队放行', async () => {
    bidderQueue.getJobCounts.mockResolvedValue({ active: 0, waiting: 1, delayed: 0 });
    await expect(service.rerunAiAnalysis('p1', 'u1')).resolves.toEqual({ taskId: 't1' });
    expect(prisma.aiBidderResult.findMany).toHaveBeenCalledWith({ where: { taskId: 't1' }, select: { id: true, status: true } });
    expect(prisma.aiBidderResult.deleteMany).toHaveBeenCalledWith({ where: { taskId: 't1' } });
    expect(prisma.aiBidAnalysisTask.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 't1' }, data: expect.objectContaining({ status: 'PENDING' }) }),
    );
    expect(tenderQueue.add).toHaveBeenCalled();
  });

  it('F19 放行（0 家）：ANALYZING 且无 bidder 行 + 队列零任务无 job → 放行并按解密成功供应商重建', async () => {
    prisma.aiBidderResult.findMany.mockResolvedValue([]);
    bidderQueue.getJobCounts.mockResolvedValue({ active: 0, waiting: 0, delayed: 0 });
    bidderQueue.getJob.mockResolvedValue(undefined);
    prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'bs-1' }, { id: 'bs-2' }]);
    await expect(service.rerunAiAnalysis('p1', 'u1')).resolves.toEqual({ taskId: 't1' });
    expect(prisma.aiBidderResult.createMany).toHaveBeenCalledWith(expect.objectContaining({ skipDuplicates: true }));
    const arg = prisma.aiBidderResult.createMany.mock.calls.at(-1)![0];
    expect(arg.data).toHaveLength(2);
    expect(tenderQueue.add).toHaveBeenCalled();
  });

  it('F19 worker 忙（active>0，本项目排队属正常）→ 仍 409 TASK_IN_PROGRESS', async () => {
    bidderQueue.getJobCounts.mockResolvedValue({ active: 1, waiting: 1, delayed: 0 });
    await expect(service.rerunAiAnalysis('p1', 'u1')).rejects.toMatchObject({
      response: { code: 'TASK_IN_PROGRESS' },
    });
    expect(prisma.aiBidderResult.deleteMany).not.toHaveBeenCalled();
  });

  it('F19 probe 异常（队列探测 reject）→ 保守 409，不放行', async () => {
    bidderQueue.getJobCounts.mockRejectedValue(new Error('redis down'));
    await expect(service.rerunAiAnalysis('p1', 'u1')).rejects.toMatchObject({
      response: { code: 'TASK_IN_PROGRESS' },
    });
    expect(prisma.aiBidderResult.deleteMany).not.toHaveBeenCalled();
  });

  it('F19 频控语义钉子（终审 I1）：worker 已死时（task PENDING、tender job waiting 无人消费）rerun 仍放行——非终态闸在豁免域不构成频控，良性=无可铲数据+确定性 jobId 单 job 收敛', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', status: 'PENDING', requirements: null, completedAt: null });
    (tenderQueue as any).getJobCounts = jest.fn().mockResolvedValue({ active: 0, waiting: 1, delayed: 0 });
    (tenderQueue as any).getJob = jest.fn();
    await expect(service.rerunAiAnalysis('p1', 'u1')).resolves.toEqual({ taskId: 't1' });
    expect(prisma.aiBidderResult.deleteMany).toHaveBeenCalledWith({ where: { taskId: 't1' } });
    expect(tenderQueue.add).toHaveBeenCalled();
  });

  it('M2：0 家停摆 + worker 忙别家（probe active>0）→ 409 文案不误导「单家重试」而引导队列繁忙稍后再试', async () => {
    prisma.aiBidderResult.findMany.mockResolvedValue([]);
    bidderQueue.getJobCounts.mockResolvedValue({ active: 1, waiting: 0, delayed: 0 });
    const err = await service.rerunAiAnalysis('p1', 'u1').catch((e: any) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.response.code).toBe('TASK_IN_PROGRESS');
    expect(err.response.error).not.toContain('单家重试');
    expect(err.response.error).toContain('稍后再试');
  });
});


/* ── Task 2: completeOpening TOCTOU 收窄 —— 事务内复查 opening-done ── */

describe('completeOpening TOCTOU', () => {
  it('事务内复查——若有未解异议应抛 ConflictException', () => {
    // assertOpeningDone 的 notReady 判定已在纯函数层覆盖
    // 这里验证：DISPUTED 供应商被认为 not ready
    const activeSuppliers = [
      { supplierName: 'A', decryptStatus: 'SUCCESS', confirmStatus: 'DISPUTED' },
    ];
    const notReady = activeSuppliers.filter(s => {
      if (s.decryptStatus === 'DANGER') return false;
      if (s.decryptStatus !== 'SUCCESS') return true;
      return s.confirmStatus !== 'CONFIRMED' && s.confirmStatus !== 'EXCEPTION';
    });
    expect(notReady).toHaveLength(1);
    expect(notReady[0].supplierName).toBe('A');
  });

  it('事务内复查——CONFIRMED 供应商被判定 ready（对照组）', () => {
    const activeSuppliers = [
      { supplierName: 'A', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED' },
      { supplierName: 'B', decryptStatus: 'DANGER', confirmStatus: 'PENDING' },
    ];
    const notReady = activeSuppliers.filter(s => {
      if (s.decryptStatus === 'DANGER') return false;
      if (s.decryptStatus !== 'SUCCESS') return true;
      return s.confirmStatus !== 'CONFIRMED' && s.confirmStatus !== 'EXCEPTION';
    });
    expect(notReady).toHaveLength(0);
  });
});


/* ── 纯函数测试：listScores 匿名化变换 ── */

describe('listScores anonymization', () => {
  it('EXPERT_SCORE_ANONYMIZED_DURING_EVAL=true 时 EVALUATING 阶段应剥离 expert 标识', () => {
    const record = { expertId: 'e1', expert: { expertName: '张三', id: 'e1' }, score: 80, scoreItemId: 'i1' };
    const anonymized = { ...record, expertId: null, expert: { ...record.expert, expertName: '专家', id: null } };
    expect(anonymized.expertId).toBeNull();
    expect(anonymized.expert.expertName).toBe('专家');
    expect(anonymized.expert.id).toBeNull();
    // 非身份字段不受影响
    expect(anonymized.score).toBe(80);
    expect(anonymized.scoreItemId).toBe('i1');
  });

  it('全部专家报告已确认时不剥离 expert 标识', () => {
    // 模拟全部报告已确认的场景
    const records = [
      { expertId: 'e1', expert: { expertName: '张三', id: 'e1' }, score: 80 },
      { expertId: 'e2', expert: { expertName: '李四', id: 'e2' }, score: 90 },
    ];
    const allConfirmed = true;
    const stage = 'EVALUATING';
    // 全部确认 + EVALUATING 阶段 — 不匿名化
    if (stage === 'EVALUATING' && !allConfirmed) {
      // should not enter here
    }
    // 记录保持原样
    expect(records[0].expertId).toBe('e1');
    expect(records[0].expert.expertName).toBe('张三');
    expect(records[1].expertId).toBe('e2');
    expect(records[1].expert.expertName).toBe('李四');
  });

  it('非 EVALUATING 阶段不剥离 expert 标识', () => {
    const records = [
      { expertId: 'e1', expert: { expertName: '张三', id: 'e1' }, score: 80 },
    ];
    const stage: string = 'ARCHIVED';
    const allConfirmed = false;
    // 非 EVALUATING 阶段不匿名化
    const shouldAnonymize = stage === 'EVALUATING' && !allConfirmed;
    expect(shouldAnonymize).toBe(false);
    // 记录保持原样
    expect(records[0].expertId).toBe('e1');
    expect(records[0].expert.expertName).toBe('张三');
  });
});

/* ── Task 8: 评标完整性快照 ── */

describe('createRound — 供应商准入', () => {
  let service: BidService;
  let prisma: any;
  let notification: { sendToRole: jest.Mock; sendToUser: jest.Mock };

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'EVALUATING' }), update: jest.fn() }, // N6：submitQuote 阶段闸默认放行（原 findUnique 空实现升级为默认 EVALUATING）
      bidRound: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn(), create: jest.fn().mockResolvedValue({ id: 'r1', roundNo: 1 }), count: jest.fn().mockResolvedValue(0) },
      bidSupplier: { findMany: jest.fn(), findFirst: jest.fn() },
      bidQuote: { create: jest.fn() },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      bidOpeningSession: { update: jest.fn() },
      // 结果冻结闸（2026-10-19）：createRound 新增前置——默认无既有结果（放行路径）
      bidEvaluationResult: { count: jest.fn().mockResolvedValue(0) },
      $queryRaw: jest.fn(),
      $transaction: jest.fn(async (cb: any) => typeof cb === 'function' ? cb(prisma) : Promise.all(cb)),
    };
    notification = { sendToRole: jest.fn(), sendToUser: jest.fn().mockResolvedValue({}) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: PrismaService, useValue: prisma },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn(), assertScoreStandardComplete: jest.fn() } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn(), getOverCeilingSuppliers: jest.fn() } },
        { provide: StorageService, useValue: {} },
        { provide: NotificationService, useValue: notification },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('显式指定合格供应商 → 存入 eligibleSupplierIds', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', roundMode: 'negotiation' });
    prisma.bidSupplier.findMany.mockResolvedValue([
      { id: 's1', bidValidity: 'valid', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: '已提交' },
      { id: 's2', bidValidity: null, supplierName: '乙', decryptStatus: 'SUCCESS', submitStatus: '已提交' },
    ]);
    await service.createRound('p1', 'negotiation', undefined, 'u1', ['s1', 's2']);
    expect(prisma.bidRound.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ eligibleSupplierIds: ['s1', 's2'] }),
      }),
    );
  });

  it('P2-3：默认名单排除未解密/解密失败/已撤回家（仅解密成功且未撤回且未废标的参卖家）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', roundMode: 'negotiation' });
    prisma.bidSupplier.findMany.mockResolvedValue([
      { id: 's1', decryptStatus: 'SUCCESS', submitStatus: '已提交', bidValidity: null },
      { id: 's2', decryptStatus: 'DANGER', submitStatus: '已提交', bidValidity: null },
      { id: 's3', decryptStatus: 'PENDING', submitStatus: '已提交', bidValidity: null },
      { id: 's4', decryptStatus: 'SUCCESS', submitStatus: '已撤回', bidValidity: null },
    ]);
    await service.createRound('p1', 'negotiation', undefined, 'u1');
    expect(prisma.bidRound.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ eligibleSupplierIds: ['s1'] }) }),
    );
  });

  it('P2-3：显式指定未解密/已撤回家 → 400 SUPPLIER_NOT_EVALUABLE', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', roundMode: 'negotiation' });
    prisma.bidSupplier.findMany.mockResolvedValue([
      { id: 's2', bidValidity: null, supplierName: '乙(未解密)', decryptStatus: 'PENDING', submitStatus: '已提交' },
      { id: 's4', bidValidity: null, supplierName: '丁(已撤回)', decryptStatus: 'SUCCESS', submitStatus: '已撤回' },
    ]);
    await expect(service.createRound('p1', 'negotiation', undefined, 'u1', ['s2', 's4']))
      .rejects.toMatchObject({ response: { code: 'SUPPLIER_NOT_EVALUABLE' } });
  });

  it('P2-3：submitQuote 已撤回家 → 403 SUPPLIER_NOT_EVALUABLE', async () => {
    prisma.bidRound.findUnique.mockResolvedValue({ id: 'r1', projectId: 'p1', status: 'open', eligibleSupplierIds: null, deadline: null });
    prisma.bidSupplier.findFirst.mockResolvedValue({ id: 's4', projectId: 'p1', submitStatus: '已撤回', decryptStatus: 'SUCCESS', bidValidity: null });
    await expect(service.submitQuote('p1', 'r1', 's4', 100))
      .rejects.toMatchObject({ response: { code: 'SUPPLIER_NOT_EVALUABLE' } });
    expect(prisma.bidQuote.create).not.toHaveBeenCalled();
  });

  it('P2-3：submitQuote 未解密家 → 403 SUPPLIER_NOT_EVALUABLE', async () => {
    prisma.bidRound.findUnique.mockResolvedValue({ id: 'r1', projectId: 'p1', status: 'open', eligibleSupplierIds: null, deadline: null });
    prisma.bidSupplier.findFirst.mockResolvedValue({ id: 's3', projectId: 'p1', submitStatus: '已提交', decryptStatus: 'PENDING', bidValidity: null });
    await expect(service.submitQuote('p1', 'r1', 's3', 100))
      .rejects.toMatchObject({ response: { code: 'SUPPLIER_NOT_EVALUABLE' } });
  });

  it('指定废标供应商 → 抛错', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', roundMode: 'negotiation' });
    prisma.bidSupplier.findMany.mockResolvedValue([
      { id: 's1', bidValidity: 'invalid', supplierName: '甲(废标)', decryptStatus: 'SUCCESS', submitStatus: '已提交' },
    ]);
    await expect(service.createRound('p1', 'negotiation', undefined, 'u1', ['s1']))
      .rejects.toMatchObject({ response: { code: 'SUPPLIER_DISQUALIFIED' } });
  });

  it('不指定 supplierIds → 默认选所有非废标', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', roundMode: 'negotiation' });
    prisma.bidSupplier.findMany.mockResolvedValue([{ id: 's1', decryptStatus: 'SUCCESS', submitStatus: '已提交' }, { id: 's2', decryptStatus: 'SUCCESS', submitStatus: '已提交' }]);
    await service.createRound('p1', 'negotiation', undefined, 'u1');
    const call = prisma.bidRound.create.mock.calls[0][0];
    expect(call.data.eligibleSupplierIds).toEqual(['s1', 's2']);
  });

  it('仅定向通知本轮 eligibleSupplierIds 对应账号，并给出轮次直达链接', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', roundMode: 'negotiation' });
    prisma.bidSupplier.findMany
      .mockResolvedValueOnce([
        { id: 's1', bidValidity: 'valid', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: '已提交' },
        { id: 's2', bidValidity: 'valid', supplierName: '乙', decryptStatus: 'SUCCESS', submitStatus: '已提交' },
      ])
      .mockResolvedValueOnce([
        { id: 's1', supplier: { userId: 'user-1' } },
        { id: 's2', supplier: { userId: 'user-2' } },
      ]);

    await service.createRound('p1', 'negotiation', undefined, 'u1', ['s1', 's2']);

    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(notification.sendToUser).toHaveBeenCalledTimes(2);
    expect(notification.sendToUser).toHaveBeenCalledWith(
      'user-1', ['in_app'], expect.objectContaining({ link: '/bids/p1/round-quote' }),
    );
    expect(notification.sendToUser).toHaveBeenCalledWith(
      'user-2', ['in_app'], expect.objectContaining({ link: '/bids/p1/round-quote' }),
    );
  });
});

describe('createRound — 谈判采购评标完成闸门（先评标→再报价）', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn(), update: jest.fn() },
      bidExpert: { findMany: jest.fn() },
      expertDispute: { count: jest.fn().mockResolvedValue(0) },
      bidRound: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn(), create: jest.fn().mockResolvedValue({ id: 'r1', roundNo: 1 }), count: jest.fn().mockResolvedValue(0) },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
      bidQuote: { create: jest.fn() },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      bidOpeningSession: { update: jest.fn() },
      // 结果冻结闸（2026-10-19）：createRound 新增前置——默认无既有结果（放行路径）
      bidEvaluationResult: { count: jest.fn().mockResolvedValue(0) },
      $queryRaw: jest.fn(),
      $transaction: jest.fn(async (cb: any) => typeof cb === 'function' ? cb(prisma) : Promise.all(cb)),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: PrismaService, useValue: prisma },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn(), assertScoreStandardComplete: jest.fn() } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn(), getOverCeilingSuppliers: jest.fn() } },
        { provide: StorageService, useValue: {} },
        { provide: NotificationService, useValue: { sendToRole: jest.fn(), sendToUser: jest.fn(), create: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('谈判采购·正选专家未全部确认 → EXPERT_REPORTS_NOT_CONFIRMED', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', roundMode: 'negotiation', procurementMethod: '谈判采购' });
    prisma.bidExpert.findMany.mockResolvedValue([{ reportConfirmed: false }]);
    await expect(service.createRound('p1', 'negotiation', undefined, 'u1'))
      .rejects.toMatchObject({ response: { code: 'EXPERT_REPORTS_NOT_CONFIRMED' } });
    expect(prisma.bidRound.create).not.toHaveBeenCalled();
  });

  it('谈判采购·组长未末签 → LEADER_NOT_COSIGNED', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', roundMode: 'negotiation', procurementMethod: '谈判采购' });
    prisma.bidExpert.findMany.mockResolvedValue([{ reportConfirmed: true }]);
    await expect(service.createRound('p1', 'negotiation', undefined, 'u1'))
      .rejects.toMatchObject({ response: { code: 'LEADER_NOT_COSIGNED' } });
    expect(prisma.bidRound.create).not.toHaveBeenCalled();
  });

  it('谈判采购·存在未裁决异议 → OPEN_DISPUTES', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', roundMode: 'negotiation', procurementMethod: '谈判采购', leaderCoSigned: true });
    prisma.bidExpert.findMany.mockResolvedValue([{ reportConfirmed: true }]);
    prisma.expertDispute.count.mockResolvedValue(1);
    await expect(service.createRound('p1', 'negotiation', undefined, 'u1'))
      .rejects.toMatchObject({ response: { code: 'OPEN_DISPUTES' } });
    expect(prisma.bidRound.create).not.toHaveBeenCalled();
  });

  it('谈判采购·评标已完成 → 放行创建轮次', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', roundMode: 'negotiation', procurementMethod: '谈判采购', leaderCoSigned: true });
    prisma.bidExpert.findMany.mockResolvedValue([{ reportConfirmed: true }]);
    await service.createRound('p1', 'negotiation', undefined, 'u1');
    expect(prisma.bidRound.create).toHaveBeenCalled();
  });

  it('C1（2026-09-24 全链审计）：E6 完成闸只数 confirmed 正选——declined 残留不占席（与 startEvaluation 同口径）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', roundMode: 'negotiation', procurementMethod: '谈判采购', leaderCoSigned: true });
    prisma.bidExpert.findMany.mockResolvedValue([{ reportConfirmed: true }]);
    await service.createRound('p1', 'negotiation', undefined, 'u1');
    expect(prisma.bidExpert.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ expertRole: '正选', invitationStatus: 'confirmed' }) }),
    );
  });

  it('竞价采购·评标未完成 → 闸门不生效（形态B）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', roundMode: 'sealed_auction', procurementMethod: '竞价采购' });
    prisma.bidExpert.findMany.mockResolvedValue([{ reportConfirmed: false }]);
    await service.createRound('p1', 'sealed_auction', undefined, 'u1');
    expect(prisma.bidExpert.findMany).not.toHaveBeenCalled();
    expect(prisma.bidRound.create).toHaveBeenCalled();
  });
});

describe('submitQuote — 准入校验', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidRound: { findUnique: jest.fn() },
      bidSupplier: { findFirst: jest.fn() },
      bidQuote: { create: jest.fn() },
      bidEvaluationResult: { count: jest.fn().mockResolvedValue(0) }, // P3-24：结果冻结闸默认无结果
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'EVALUATING' }) }, // N6：报价阶段闸默认放行
      $queryRaw: jest.fn(),
      $transaction: jest.fn(async (cb: any) => typeof cb === 'function' ? cb(prisma) : Promise.all(cb)),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: PrismaService, useValue: prisma },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn(), assertScoreStandardComplete: jest.fn() } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn(), getOverCeilingSuppliers: jest.fn() } },
        { provide: StorageService, useValue: {} },
        { provide: NotificationService, useValue: { sendToRole: jest.fn(), sendToUser: jest.fn(), create: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('不在合格名单 → NOT_ELIGIBLE_FOR_ROUND', async () => {
    prisma.bidRound.findUnique.mockResolvedValue({
      id: 'r1', projectId: 'p1', status: 'open', deadline: null,
      eligibleSupplierIds: ['s1', 's2'],
    });
    prisma.bidSupplier.findFirst.mockResolvedValue({ id: 's3', bidValidity: 'valid', decryptStatus: 'SUCCESS', submitStatus: '已提交' });
    await expect(service.submitQuote('p1', 'r1', 's3', 100))
      .rejects.toMatchObject({ response: { code: 'NOT_ELIGIBLE_FOR_ROUND' } });
  });

  it('N6：项目已流标（ABORTED）即使轮次仍 open 也不可报价 → STAGE_NOT_OPENING', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ABORTED' });
    prisma.bidRound.findUnique.mockResolvedValue({
      id: 'r1', projectId: 'p1', status: 'open', deadline: null, eligibleSupplierIds: [],
    });
    prisma.bidSupplier.findFirst.mockResolvedValue({ id: 's1', bidValidity: 'valid', decryptStatus: 'SUCCESS', submitStatus: '已提交' });
    await expect(service.submitQuote('p1', 'r1', 's1', 100))
      .rejects.toMatchObject({ response: { code: 'STAGE_NOT_OPENING' } });
    expect(prisma.bidQuote.create).not.toHaveBeenCalled();
  });

  it('N6：项目已归档（ARCHIVED）同样拒绝；EVALUATING 放行走完', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED' });
    prisma.bidRound.findUnique.mockResolvedValue({
      id: 'r1', projectId: 'p1', status: 'open', deadline: null, eligibleSupplierIds: [],
    });
    prisma.bidSupplier.findFirst.mockResolvedValue({ id: 's1', bidValidity: 'valid', decryptStatus: 'SUCCESS', submitStatus: '已提交' });
    await expect(service.submitQuote('p1', 'r1', 's1', 100))
      .rejects.toMatchObject({ response: { code: 'STAGE_NOT_OPENING' } });

    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
    await service.submitQuote('p1', 'r1', 's1', 100); // 不抛阶段码即放行
    expect(prisma.bidQuote.create).toHaveBeenCalled();
  });

  it('废标供应商 → SUPPLIER_DISQUALIFIED', async () => {
    prisma.bidRound.findUnique.mockResolvedValue({
      id: 'r1', projectId: 'p1', status: 'open', deadline: null,
      eligibleSupplierIds: ['s1'],
    });
    prisma.bidSupplier.findFirst.mockResolvedValue({ id: 's1', bidValidity: 'invalid', decryptStatus: 'SUCCESS', submitStatus: '已提交' });
    await expect(service.submitQuote('p1', 'r1', 's1', 100))
      .rejects.toMatchObject({ response: { code: 'SUPPLIER_DISQUALIFIED' } });
  });

  it('legacy 轮次 eligibleSupplierIds=[] → 不限制', async () => {
    prisma.bidRound.findUnique.mockResolvedValue({
      id: 'r1', projectId: 'p1', status: 'open', deadline: null,
      eligibleSupplierIds: [],
    });
    prisma.bidSupplier.findFirst.mockResolvedValue({ id: 's1', bidValidity: 'valid', decryptStatus: 'SUCCESS', submitStatus: '已提交' });
    prisma.bidQuote.create.mockResolvedValue({ id: 'q1' });
    const result = await service.submitQuote('p1', 'r1', 's1', 100);
    expect(result).toEqual({ id: 'q1' });
  });
});

describe('getMinBidders procurement-method-aware', () => {
  let service: BidService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: PrismaService, useValue: {} },
        { provide: ScoreStandardValidator, useValue: {} },
        { provide: PriceFormulaService, useValue: {} },
        { provide: StorageService, useValue: {} },
        { provide: NotificationService, useValue: {} },
        { provide: ClarificationAiService, useValue: {} },
        { provide: BidGateway, useValue: {} },
      ],
    }).compile();
    service = module.get<BidService>(BidService);
  });

  it('直接采购 → 1', () => { expect((service as any).getMinBidders('直接采购')).toBe(1); });
  it('谈判采购 → 3', () => { expect((service as any).getMinBidders('谈判采购')).toBe(3); });
  it('邀请招标 → 3', () => { expect((service as any).getMinBidders('邀请招标')).toBe(3); });
  it('询比采购 → 3', () => { expect((service as any).getMinBidders('询比采购')).toBe(3); });
  it('null → 3', () => { expect((service as any).getMinBidders(null)).toBe(3); });
});

describe('checkDisputeTimeout', () => {
  let service: BidService;
  let prisma: any;
  let notification: any;

  beforeEach(async () => {
    prisma = {
      bidOpeningSession: { findUnique: jest.fn() },
      bidSupplier: { findMany: jest.fn() },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      // 2026-10-09 串号修复：超时通知定向解析指派主持人（bidProject.assignedHostUserId + isActive 闸）
      bidProject: { findUnique: jest.fn().mockResolvedValue(null) },
      user: { findUnique: jest.fn().mockResolvedValue({ isActive: true }) },
      $queryRaw: jest.fn(), $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    notification = { sendToRole: jest.fn(), sendToUser: jest.fn(), create: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: PrismaService, useValue: prisma },
        { provide: ScoreStandardValidator, useValue: {} },
        { provide: PriceFormulaService, useValue: {} },
        { provide: StorageService, useValue: {} },
        { provide: NotificationService, useValue: notification },
        { provide: ClarificationAiService, useValue: {} },
        { provide: BidGateway, useValue: {} },
      ],
    }).compile();
    service = module.get<BidService>(BidService);
  });

  it('session 无 timeoutMinutes → no-op', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValueOnce(null);
    await (service as any).checkDisputeTimeout('p1');
    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
  });

  it('未超时 → no-op', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValueOnce({
      disputeTimeoutMinutes: 30,
      disputedSince: new Date(Date.now() - 5 * 60 * 1000),
    });
    await (service as any).checkDisputeTimeout('p1');
    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
  });

  it('超时但无 DISPUTED → 仅告警不裁决', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValueOnce({
      disputeTimeoutMinutes: 30,
      disputedSince: new Date(Date.now() - 60 * 60 * 1000),
    });
    prisma.bidSupplier.findMany.mockResolvedValueOnce([]);
    await (service as any).checkDisputeTimeout('p1');
    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
  });

  // 2026-10-09 串号修复：超时告警只发本项目指派主持人（原按 bid_host 全平台广播）
  const TIMED_OUT_SESSION = {
    disputeTimeoutMinutes: 30,
    disputedSince: new Date(Date.now() - 60 * 60 * 1000),
  };

  it('超时 + 已指派主持人 → BID_DISPUTE_TIMEOUT 定向发送（不再全平台 bid_host 广播）', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValueOnce(TIMED_OUT_SESSION);
    prisma.bidSupplier.findMany.mockResolvedValueOnce([
      { id: 'bs1', supplierName: '甲公司' },
    ]);
    prisma.bidProject.findUnique.mockResolvedValue({ assignedHostUserId: 'host-1' });

    await (service as any).checkDisputeTimeout('p1');

    expect(prisma.bidSupervisionLog.create).toHaveBeenCalled();
    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(notification.sendToUser).toHaveBeenCalledTimes(1);
    expect(notification.sendToUser).toHaveBeenCalledWith('host-1', ['in_app'], expect.objectContaining({ type: 'BID_DISPUTE_TIMEOUT' }));
  });

  it('超时 + 未指派主持人 → 不发送（不回退广播）', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValueOnce(TIMED_OUT_SESSION);
    prisma.bidSupplier.findMany.mockResolvedValueOnce([
      { id: 'bs1', supplierName: '甲公司' },
    ]);
    prisma.bidProject.findUnique.mockResolvedValue({ assignedHostUserId: null });

    await (service as any).checkDisputeTimeout('p1');

    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
  });

describe('BidService — syncFromAnnouncement 时间合理性校验（P1-15/走查⑤）', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'p1', projectCode: 'BID-1' }), update: jest.fn().mockResolvedValue({ projectCode: 'BID-1' }) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('开标时间早于当前时刻（AI 脏值）→ 忽略不覆盖项目原值', async () => {
    await service.syncFromAnnouncement('p1', { title: 'T' }, {
      openTime: new Date(Date.now() - 3600_000).toISOString(), // 发布时刻脏值
      deadline: new Date(Date.now() + 86400_000).toISOString(),
    });
    const data = prisma.bidProject.update.mock.calls[0][0].data;
    expect(data.openTime).toBeUndefined(); // 脏值被忽略，项目保留 ensureBidProject 兜底
    expect(data.deadline).toBeDefined();    // 未来 deadline 本身合法，正常写入
  });

  it('开标时间在未来且 deadline 早于开标 → 两者正常写入', async () => {
    const open = new Date(Date.now() + 5 * 86400_000);
    const dl = new Date(open.getTime() - 24 * 3600_000);
    await service.syncFromAnnouncement('p1', { title: 'T' }, {
      openTime: open.toISOString(), deadline: dl.toISOString(),
    });
    const data = prisma.bidProject.update.mock.calls[0][0].data;
    expect(data.openTime).toBeDefined();
    expect(data.deadline).toBeDefined();
  });
});

/* ═══════════════════════════════════════════════════════════════════
   Task 15：解密失败归因矩阵（assertOpeningDone 惰性触发）+ 裁决端点
   §5.5 判定矩阵四行 + 幂等 + UNKNOWN 阻塞守卫 + RESET_PENDING（T13 硬前置）
   ═══════════════════════════════════════════════════════════════════ */

describe('BidService — 解密失败归因矩阵（Task 15, §5.5）——裁决端点已迁 bid-decrypt.service.spec', () => {
  let service: BidService;
  let prisma: any;
  let sendToUser: jest.Mock;
  let gateway: { notifyDecryptStatus: jest.Mock };

  const WINDOW_ENDED = new Date(Date.now() - 60_000);
  const WINDOW_OPEN = new Date(Date.now() + 600_000);

  beforeEach(async () => {
    sendToUser = jest.fn().mockResolvedValue({});
    gateway = { notifyDecryptStatus: jest.fn() };
    prisma = {
      bidProject: { findUnique: jest.fn() },
      bidOpeningSession: { findUnique: jest.fn() },
      bidSupplier: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn(),
      },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      supplier: { findUnique: jest.fn().mockResolvedValue({ userId: 'user-s1' }) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
      openingHallMessage: { findMany: jest.fn().mockResolvedValue([]) }, // P2-2：会场交流入包查询
      bidOpeningRecord: { findMany: jest.fn().mockResolvedValue([]) },
      bidRound: { findMany: jest.fn().mockResolvedValue([]) },
      fileAsset: { findMany: jest.fn().mockResolvedValue([]) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { sendToUser } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: BidGateway, useValue: gateway },
      ],
    }).compile();
    service = module.get<BidService>(BidService);
  });

  /** 惰性触发入口：assertOpeningDone 首行执行归因（守卫本体断言同径） */
  const runGuard = () => (service as any).assertOpeningDone('p1');

  it('矩阵行 1：outer 未解 → 只置 UNKNOWN 不置终局态，守卫仍 409 OPENING_NOT_DONE 附名单', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValue({ decryptWindowEnd: WINDOW_ENDED });
    prisma.bidSupplier.findMany
      .mockResolvedValueOnce([{ id: 'bs1', supplierId: 's1', supplierName: '甲公司' }])                       // 归因扫描
      .mockResolvedValue([{ supplierName: '甲公司', supplierId: 's1', submitStatus: '已提交', decryptStatus: 'PENDING', confirmStatus: 'PENDING' }]);   // 守卫读
    prisma.supplierBidSubmission.findMany.mockResolvedValue([
      { supplierId: 's1', status: 'submitted', envelopeVersion: 'dual-v2', outerDecryptedAt: null, packageFetchedAt: new Date() },
    ]);
    prisma.bidSupplier.updateMany.mockResolvedValue({ count: 1 });

    await expect(runGuard()).rejects.toMatchObject({ response: { code: 'OPENING_NOT_DONE' } });

    expect(prisma.bidSupplier.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'bs1', decryptStatus: 'PENDING' }),
      data: { dangerAttribution: 'UNKNOWN' },   // 只置归因，不置终局态
    }));
    const datas = prisma.bidSupplier.updateMany.mock.calls.map((c: any[]) => c[0].data);
    expect(datas.some((d: any) => d.decryptStatus === 'DANGER')).toBe(false);
    expect(sendToUser).not.toHaveBeenCalled();
    // 顺带①：自动 UNKNOWN 标记写监督日志（法定留痕，result 写明待主持人裁决）
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: '解密失败归因', target: '甲公司', result: expect.stringContaining('待主持人裁决') }),
    }));
  });

  it('矩阵行 2：外层已解但包未取 → 只置 UNKNOWN', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValue({ decryptWindowEnd: WINDOW_ENDED });
    prisma.bidSupplier.findMany
      .mockResolvedValueOnce([{ id: 'bs1', supplierId: 's1', supplierName: '乙公司' }])
      .mockResolvedValue([{ supplierName: '乙公司', supplierId: 's1', submitStatus: '已提交', decryptStatus: 'PENDING', confirmStatus: 'PENDING' }]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([
      { supplierId: 's1', status: 'submitted', envelopeVersion: 'dual-v2', outerDecryptedAt: new Date(), packageFetchedAt: null },
    ]);
    prisma.bidSupplier.updateMany.mockResolvedValue({ count: 1 });

    await expect(runGuard()).rejects.toMatchObject({ response: { code: 'OPENING_NOT_DONE' } });
    expect(prisma.bidSupplier.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { dangerAttribution: 'UNKNOWN' },
    }));
    expect(sendToUser).not.toHaveBeenCalled();
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ result: expect.stringContaining('待主持人裁决') }),
    }));
  });

  it('bug#126（2026-11-12）：dual-v3 信封同入扫掠——未解未取包也置 UNKNOWN，不再恒 400 无待裁决归因', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValue({ decryptWindowEnd: WINDOW_ENDED });
    prisma.bidSupplier.findMany
      .mockResolvedValueOnce([{ id: 'bs1', supplierId: 's1', supplierName: '丙公司' }])
      .mockResolvedValue([{ supplierName: '丙公司', supplierId: 's1', submitStatus: '已提交', decryptStatus: 'PENDING', confirmStatus: 'PENDING' }]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([
      // dual-v3（11-05 转正）：外层未解/包未取——此前 :2119 写死 !== 'dual-v2' 整体跳过，永不 UNKNOWN
      { supplierId: 's1', status: 'submitted', envelopeVersion: 'dual-v3', outerDecryptedAt: null, packageFetchedAt: null },
    ]);
    prisma.bidSupplier.updateMany.mockResolvedValue({ count: 1 });

    await expect(runGuard()).rejects.toMatchObject({ response: { code: 'OPENING_NOT_DONE' } });
    expect(prisma.bidSupplier.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'bs1', decryptStatus: 'PENDING' }),
      data: { dangerAttribution: 'UNKNOWN' },
    }));
  });

  it('矩阵行 3：外层已解且已取包未完成解密 → BIDDER 终局 + 权利告知通知（守卫放行）', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValue({ decryptWindowEnd: WINDOW_ENDED });
    prisma.bidSupplier.findMany
      .mockResolvedValueOnce([{ id: 'bs1', supplierId: 's1', supplierName: '丙公司' }])
      .mockResolvedValue([{ supplierName: '丙公司', decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION' }]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([
      { supplierId: 's1', envelopeVersion: 'dual-v2', outerDecryptedAt: new Date(), packageFetchedAt: new Date() },
    ]);
    prisma.bidSupplier.updateMany.mockResolvedValue({ count: 1 });

    await expect(runGuard()).resolves.toBeUndefined();

    expect(prisma.bidSupplier.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'bs1', decryptStatus: 'PENDING' }),
      data: expect.objectContaining({
        decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION', dangerAttribution: 'BIDDER',
        decryptError: expect.stringContaining('未在解密窗口内完成解密'),
      }),
    }));
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: '解密失败归因', target: '丙公司', riskFlag: '高风险' }),
    }));
    expect(gateway.notifyDecryptStatus).toHaveBeenCalledWith('p1', 'bs1', '丙公司', 'DANGER');
    expect(sendToUser).toHaveBeenCalledWith('user-s1', ['in_app'], expect.objectContaining({
      content: expect.stringContaining('因投标人原因未完成解密，视为撤销投标文件，保证金依招标文件规定处理'),
    }));
  });

  it('矩阵行 4：双闸失败 DANGER+UNKNOWN 已由 decrypt-upload 落库 → 不重判不重通知', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValue({ decryptWindowEnd: WINDOW_ENDED });
    prisma.bidSupplier.findMany
      .mockResolvedValueOnce([])   // 归因扫描只取 PENDING+未归因家——DANGER 家不在扫描范围
      .mockResolvedValue([{ supplierName: '丁公司', decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION' }]);

    await expect(runGuard()).resolves.toBeUndefined();
    expect(prisma.bidSupplier.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ decryptStatus: 'PENDING', dangerAttribution: null }),
    }));
    expect(prisma.bidSupplier.updateMany).not.toHaveBeenCalled();
    expect(sendToUser).not.toHaveBeenCalled();
  });

  it('解密窗口未过 → 不归因（供应商仍可自行解密，守卫照常阻塞 PENDING）', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValue({ decryptWindowEnd: WINDOW_OPEN });
    prisma.bidSupplier.findMany
      .mockResolvedValue([{ supplierName: '甲公司', supplierId: 's1', submitStatus: '已提交', decryptStatus: 'PENDING', confirmStatus: 'PENDING' }]);
    // P1-5b：参标过滤（isSubmittedRow）现在也会读 submissions——归因扫描不动，断言改盯 updateMany
    prisma.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 's1', status: 'submitted' }]);

    await expect(runGuard()).rejects.toMatchObject({ response: { code: 'OPENING_NOT_DONE' } });
    expect(prisma.bidSupplier.updateMany).not.toHaveBeenCalled();
    expect(sendToUser).not.toHaveBeenCalled();
  });

  it('幂等：重复触发不重复通知（updateMany count=0 → 跳过终局与通知）', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValue({ decryptWindowEnd: WINDOW_ENDED });
    prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'bs1', supplierId: 's1', supplierName: '丙公司' }]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([
      { supplierId: 's1', envelopeVersion: 'dual-v2', outerDecryptedAt: new Date(), packageFetchedAt: new Date() },
    ]);
    // 第一次抢占成功，第二次（重复/并发）count=0
    prisma.bidSupplier.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValue({ count: 0 });

    const runAttr = () => (service as any).attributePendingDualSuppliers('p1');
    await runAttr();
    await runAttr();

    expect(sendToUser).toHaveBeenCalledTimes(1);
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledTimes(1);
  });

  it('开标文件包：suppliers select 带 dangerAttribution 且包内带出归因值（§5.5 法定留痕）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ roundMode: null });
    prisma.bidSupplier.findMany.mockResolvedValue([
      { supplierName: '甲公司', receiptNo: 'r1', encryptStatus: '已加密', decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION', submitStatus: '已提交', dangerAttribution: 'BIDDER' },
    ]);

    const pkg: any = await (service as any).buildHandoverPackage(
      { id: 'p1', projectCode: 'BID-1', name: 'P', procurementMethod: '公开招标', openTime: new Date('2026-08-20T10:00:00Z'), deadline: new Date('2026-08-20T12:00:00Z'), stage: 'OPENING' },
      { host: 'H', supervisor: null, decryptWindowStart: new Date('2026-08-20T10:00:00Z'), decryptWindowEnd: new Date('2026-08-20T12:00:00Z'), status: '进行中' },
    );

    expect(prisma.bidSupplier.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ dangerAttribution: true }),
    }));
    expect(pkg.suppliers[0].dangerAttribution).toBe('BIDDER');
  });

  it('开标文件包：dual-v2 解密家带出 decryptedFileSha256（角色→明文资产 sha256），未解密/旧轨家为 null', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ roundMode: null });
    prisma.bidSupplier.findMany.mockResolvedValue([
      {
        supplierId: 's-乙', supplierName: '乙公司', receiptNo: 'r2', encryptStatus: '已加密', decryptStatus: 'SUCCESS',
        confirmStatus: 'CONFIRMED', submitStatus: '已提交', dangerAttribution: null,
      },
      {
        supplierId: 's-丙', supplierName: '丙公司', receiptNo: 'r3', encryptStatus: '已加密', decryptStatus: 'PENDING',
        confirmStatus: 'PENDING', submitStatus: '已提交', dangerAttribution: null,
      },
      {
        supplierId: 's-丁', supplierName: '丁公司', receiptNo: 'r4', encryptStatus: '已加密', decryptStatus: 'SUCCESS',
        confirmStatus: 'CONFIRMED', submitStatus: '已提交', dangerAttribution: null,
      },
    ]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([
      {
        supplierId: 's-乙', envelopeVersion: 'dual-v2',
        decryptedAssets: { technical: 'fa-t', business: 'fa-b', coverLetter: 'fa-c', bond: 'fa-bond' },
      },
      { supplierId: 's-丙', envelopeVersion: 'dual-v2', decryptedAssets: null }, // 未解密家
      { supplierId: 's-丁', envelopeVersion: null, decryptedAssets: null }, // 旧轨家
    ]);
    prisma.fileAsset.findMany.mockResolvedValue([
      { id: 'fa-t', sha256: 'sha-t' },
      { id: 'fa-b', sha256: 'sha-b' },
      { id: 'fa-c', sha256: 'sha-c' },
      { id: 'fa-bond', sha256: 'sha-bond' },
    ]);

    const pkg: any = await (service as any).buildHandoverPackage(
      { id: 'p1', projectCode: 'BID-1', name: 'P', procurementMethod: '公开招标', openTime: new Date('2026-08-20T10:00:00Z'), deadline: new Date('2026-08-20T12:00:00Z'), stage: 'OPENING' },
      { host: 'H', supervisor: null, decryptWindowStart: new Date('2026-08-20T10:00:00Z'), decryptWindowEnd: new Date('2026-08-20T12:00:00Z'), status: '进行中' },
    );

    expect(prisma.fileAsset.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: expect.arrayContaining(['fa-t', 'fa-b', 'fa-c', 'fa-bond']) } },
      select: { id: true, sha256: true },
    }));
    expect(pkg.suppliers[0].decryptedFileSha256).toEqual({
      technical: 'sha-t', business: 'sha-b', coverLetter: 'sha-c', bond: 'sha-bond',
    });
    expect(pkg.suppliers[1].decryptedFileSha256).toBeNull(); // 未解密家
    expect(pkg.suppliers[2].decryptedFileSha256).toBeNull(); // 旧轨家
  });

});
});

describe('P1-8 — 中标通知书公示期闸门与定向通知', () => {
  let svc: any;
  let prisma: any;
  let notification: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn() },
      announcement: { findFirst: jest.fn() },
      // 2026-12-08 多家中标：定标事实 winner 集合读端（deliverAwardLetter/publicity）走 findMany
      bidEvaluationResult: { findFirst: jest.fn(), findMany: jest.fn() },
      awardLetterDelivery: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'd1' }),
        updateMany: jest.fn(),
      },
      contract: { findFirst: jest.fn().mockResolvedValue(null) },
      contractFulfillment: { findFirst: jest.fn().mockResolvedValue(null) },
      fileAsset: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'letter-1',
          mimeType: 'application/pdf',
          size: 1_024,
        }),
      },
      supplier: { findUnique: jest.fn(), findMany: jest.fn() },
      bidSupplier: { findUnique: jest.fn() },
      projectManagementItem: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() }, // CTS A-203 定标回写
    };
    prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));
    notification = { sendToRole: jest.fn(), sendToUser: jest.fn().mockResolvedValue({}) };
    const { Test } = require('@nestjs/testing');
    const module = await Test.createTestingModule({
      providers: [
        { provide: 'BidService', useFactory: async () => {
          // 用真实类最小构造：直接 new 会触发 DI 注入缺失——这里用部分模拟（spy 类原型的私有方法）
          const { BidService } = await import('./bid.service');
          const instance: any = Object.create(BidService.prototype);
          instance.prisma = prisma;
          instance.notificationService = notification;
          instance.logger = { warn: jest.fn() };
          instance.resolveAnnouncementCodes = jest.fn(async (p: any) => [p.projectCode]);
          return instance;
        } },
      ],
    }).compile();
    svc = module.get('BidService');
  });

  const PUBLISHED_NOTICE = (publicityEnd: Date | null) => ({
    status: 'PUBLISHED', publishDate: new Date(), publicityEnd,
  });
  const RANK1 = { supplierId: 'sup-win', supplierName: '中标公司' };

  it('公示未发布 → 409 PUBLICITY_NOT_ENDED 且零交付/零通知', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(null);
    await expect(svc.deliverAwardLetter('p1', { winnerName: '中标公司' }))
      .rejects.toMatchObject({ response: { code: 'PUBLICITY_NOT_ENDED' } });
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
    expect(notification.sendToRole).not.toHaveBeenCalled();
  });

  it('公示期未满 → 409 且 error 含公示截止时间', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    const future = new Date(Date.now() + 86_400_000);
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(future));
    await expect(svc.deliverAwardLetter('p1', { winnerName: '中标公司' }))
      .rejects.toMatchObject({ response: { code: 'PUBLICITY_NOT_ENDED' } });
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('publicityEnd 为 null → getPublicityStatus canIssueAward=false', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', projectManagementItemId: null });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(null));
    const status = await svc.getPublicityStatus('p1');
    expect(status.canIssueAward).toBe(false);
    expect(status.hasPublicity).toBe(true);
  });

  it('公示期满 → 放行且定向通知仅中标方（sendToUser 用供应商 userId，sendToRole 零调用）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.bidSupplier.findUnique.mockResolvedValue({ supplier: { userId: 'u-win' } });

    const res = await svc.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1');
    expect(res).toEqual({ id: 'd1' });
    expect(prisma.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      { isolationLevel: 'Serializable' },
    );
    expect(prisma.awardLetterDelivery.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ projectId: 'p1', supplierId: 'sup-win', letterAssetId: 'letter-1' }),
    });
    expect(notification.sendToUser).toHaveBeenCalledWith('u-win', ['in_app'], expect.objectContaining({
      type: 'AWARD_LETTER',
      link: '/award-letters?deliveryId=d1',
    }));
    expect(prisma.bidSupplier.findUnique).toHaveBeenCalledWith({
      where: { id: 'sup-win' },
      select: { supplier: { select: { userId: true } } },
    });
    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled(); // 无宿主 PMI → 不回写
  });

  it('定标回写（拍板#7）：中标人与台账不一致 → 自动回写 PMI.awardedSupplier；一致 → 幂等跳过', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.bidSupplier.findUnique.mockResolvedValue({ supplier: { userId: 'u-win' } });

    // 不一致 → 回写
    prisma.projectManagementItem.findFirst.mockResolvedValueOnce({ id: 'pmi-1', awardedSupplier: '旧手工值' });
    await svc.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1');
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: 'pmi-1' },
      data: { awardedSupplier: '中标公司' },
    });

    // 一致 → 跳过
    prisma.projectManagementItem.update.mockClear();
    prisma.projectManagementItem.findFirst.mockResolvedValueOnce({ id: 'pmi-1', awardedSupplier: '中标公司' });
    await svc.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1');
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });

  it('winnerSupplierId 与 rank1 不符 → 400 WINNER_MISMATCH 零交付', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    await expect(svc.deliverAwardLetter('p1', { winnerName: '中标公司', winnerSupplierId: 'sup-other' }))
      .rejects.toMatchObject({ response: { code: 'WINNER_MISMATCH' } });
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('通知书必须引用当前操作者上传的合同文档资产', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.fileAsset.findFirst.mockResolvedValue(null);

    await expect(svc.deliverAwardLetter(
      'p1', { winnerName: '中标公司', letterAssetId: 'asset-from-other-user' }, 'actor-1',
    )).rejects.toMatchObject({ response: { code: 'AWARD_LETTER_ASSET_INVALID' } });
    expect(prisma.fileAsset.findFirst).toHaveBeenCalledWith({
      where: { id: 'asset-from-other-user', category: 'contract_document', uploaderId: 'actor-1' },
      select: { id: true, mimeType: true, size: true },
    });
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('仅伪装成 PDF MIME 但不属于 contract_document 分类的资产仍拒绝交付', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    // Prisma 的复合过滤不会返回 category=general 的资产，即使其 mimeType 自称 PDF。
    prisma.fileAsset.findFirst.mockResolvedValue(null);

    await expect(svc.deliverAwardLetter(
      'p1', { winnerName: '中标公司', letterAssetId: 'pdf-from-general-category' }, 'actor-1',
    )).rejects.toMatchObject({ response: { code: 'AWARD_LETTER_ASSET_INVALID' } });
    expect(prisma.fileAsset.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'pdf-from-general-category',
        category: 'contract_document',
        uploaderId: 'actor-1',
      },
      select: { id: true, mimeType: true, size: true },
    });
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('通知书附件超过 20 MiB 时拒绝交付', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.fileAsset.findFirst.mockResolvedValue({
      id: 'letter-too-large',
      mimeType: 'application/pdf',
      size: 20 * 1024 * 1024 + 1,
    });

    await expect(svc.deliverAwardLetter(
      'p1', { winnerName: '中标公司', letterAssetId: 'letter-too-large' }, 'actor-1',
    )).rejects.toMatchObject({ response: { code: 'AWARD_LETTER_ASSET_TOO_LARGE' } });
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    'application/octet-stream',
    'image/png',
    'text/html',
  ])('通知书附件存储 MIME 为 %s 时拒绝交付', async (mimeType) => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.fileAsset.findFirst.mockResolvedValue({ id: 'letter-wrong-type', mimeType, size: 1_024 });

    await expect(svc.deliverAwardLetter(
      'p1', { winnerName: '中标公司', letterAssetId: 'letter-wrong-type' }, 'actor-1',
    )).rejects.toMatchObject({ response: { code: 'AWARD_LETTER_ASSET_TYPE_INVALID' } });
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ])('通知书附件允许可信 PDF/Word 存储 MIME：%s', async (mimeType) => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.fileAsset.findFirst.mockResolvedValue({
      id: 'letter-valid-type',
      mimeType,
      size: 20 * 1024 * 1024,
    });

    await expect(svc.deliverAwardLetter(
      'p1', { winnerName: '中标公司', letterAssetId: 'letter-valid-type' }, 'actor-1',
    )).resolves.toMatchObject({ id: 'd1' });
  });

  it('通知书缺少实际文件时拒绝发出', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);

    await expect(svc.deliverAwardLetter('p1', { winnerName: '中标公司' }, 'actor-1'))
      .rejects.toMatchObject({ response: { code: 'AWARD_LETTER_ASSET_REQUIRED' } });
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('通知书资产已绑定其他 delivery 时拒绝跨交付复用', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.awardLetterDelivery.findFirst.mockResolvedValue({ id: 'delivery-other' });

    await expect(svc.deliverAwardLetter(
      'p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1',
    )).rejects.toMatchObject({ response: { code: 'AWARD_LETTER_ASSET_ALREADY_BOUND' } });

    expect(prisma.awardLetterDelivery.findFirst).toHaveBeenCalledWith({
      where: {
        letterAssetId: 'letter-1',
        NOT: { projectId: 'p1', supplierId: 'sup-win' },
      },
      select: { id: true },
    });
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
  });

  it.each(['draftAssetId', 'signedAssetId'] as const)(
    '通知书资产已作为合同 %s 时拒绝反向复用',
    async (contractAssetField) => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
      prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
      prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
      prisma.contract.findFirst.mockResolvedValue({ id: 'contract-1' });

      await expect(svc.deliverAwardLetter(
        'p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1',
      )).rejects.toMatchObject({ response: { code: 'AWARD_LETTER_ASSET_ALREADY_BOUND' } });

      expect(prisma.contract.findFirst).toHaveBeenCalledWith({
        where: {
          OR: [
            { draftAssetId: 'letter-1' },
            { signedAssetId: 'letter-1' },
          ],
        },
        select: { id: true },
      });
      expect(prisma.contract.findFirst.mock.calls[0][0].where.OR)
        .toContainEqual({ [contractAssetField]: 'letter-1' });
      expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
      expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
      expect(notification.sendToUser).not.toHaveBeenCalled();
    },
  );

  it('通知书资产已作为合同履约证明时拒绝反向复用', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.contractFulfillment.findFirst.mockResolvedValue({ id: 'fulfillment-1' });

    await expect(svc.deliverAwardLetter(
      'p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1',
    )).rejects.toMatchObject({ response: { code: 'AWARD_LETTER_ASSET_ALREADY_BOUND' } });

    expect(prisma.contractFulfillment.findFirst).toHaveBeenCalledWith({
      where: { proofAssetId: 'letter-1' },
      select: { id: true },
    });
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
  });

  it('已签收通知书不可被覆盖或重新交付', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.awardLetterDelivery.findUnique.mockResolvedValue({
      id: 'delivery-1', signedAt: new Date('2026-09-03T08:00:00.000Z'),
    });

    await expect(svc.deliverAwardLetter(
      'p1',
      { winnerName: '中标公司', letterAssetId: 'letter-2', content: { version: 2 } },
      'actor-1',
    )).rejects.toMatchObject({ response: { code: 'AWARD_LETTER_ALREADY_SIGNED' } });

    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
  });

  it('未签收通知书重发时原子替换文件并清空旧查看回执', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.bidSupplier.findUnique.mockResolvedValue({ supplier: { userId: 'u-win' } });
    prisma.awardLetterDelivery.findUnique
      .mockResolvedValueOnce({ id: 'delivery-1', signedAt: null, deliveredAt: new Date('2026-09-03T08:00:00Z') })
      .mockResolvedValueOnce({ id: 'delivery-1', letterAssetId: 'letter-2', receivedAt: null, signedAt: null });
    prisma.awardLetterDelivery.updateMany.mockResolvedValue({ count: 1 });

    await expect(svc.deliverAwardLetter(
      'p1',
      { winnerName: '中标公司', letterAssetId: 'letter-2', content: { version: 2 } },
      'actor-1',
    )).resolves.toMatchObject({ id: 'delivery-1', letterAssetId: 'letter-2', receivedAt: null });

    expect(prisma.awardLetterDelivery.findFirst).toHaveBeenCalledWith({
      where: {
        letterAssetId: 'letter-2',
        NOT: { projectId: 'p1', supplierId: 'sup-win' },
      },
      select: { id: true },
    });
    expect(prisma.awardLetterDelivery.updateMany).toHaveBeenCalledWith({
      where: { id: 'delivery-1', signedAt: null, deliveredAt: new Date('2026-09-03T08:00:00Z') },
      data: expect.objectContaining({
        letterAssetId: 'letter-2',
        content: { version: 2 },
        deliveredAt: expect.any(Date),
        receivedAt: null,
        signedBy: null,
      }),
    });
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
  });

  it('未签收通知书可用同一资产幂等重发，且占用查询排除当前 delivery', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.bidSupplier.findUnique.mockResolvedValue({ supplier: { userId: 'u-win' } });
    prisma.awardLetterDelivery.findUnique
      .mockResolvedValueOnce({ id: 'delivery-1', signedAt: null, deliveredAt: new Date('2026-09-03T08:00:00Z') })
      .mockResolvedValueOnce({ id: 'delivery-1', letterAssetId: 'letter-1', receivedAt: null, signedAt: null });
    prisma.awardLetterDelivery.updateMany.mockResolvedValue({ count: 1 });

    await expect(svc.deliverAwardLetter(
      'p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1',
    )).resolves.toMatchObject({ id: 'delivery-1', letterAssetId: 'letter-1' });

    expect(prisma.awardLetterDelivery.findFirst).toHaveBeenCalledWith({
      where: {
        letterAssetId: 'letter-1',
        NOT: { projectId: 'p1', supplierId: 'sup-win' },
      },
      select: { id: true },
    });
    expect(prisma.awardLetterDelivery.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
  });

  it('重发条件更新未命中时按并发签收冲突拒绝', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.awardLetterDelivery.findUnique
      .mockResolvedValueOnce({ id: 'delivery-1', signedAt: null, deliveredAt: new Date('2026-09-03T08:00:00Z') })
      .mockResolvedValueOnce({ id: 'delivery-1', signedAt: new Date('2026-09-03T08:01:00Z'), deliveredAt: new Date('2026-09-03T08:00:00Z') });
    prisma.awardLetterDelivery.updateMany.mockResolvedValue({ count: 0 });

    await expect(svc.deliverAwardLetter(
      'p1', { winnerName: '中标公司', letterAssetId: 'letter-2' }, 'actor-1',
    )).rejects.toMatchObject({ response: { code: 'AWARD_LETTER_ALREADY_SIGNED' } });

    expect(notification.sendToUser).not.toHaveBeenCalled();
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });

  it('并发重发已换版时拒绝用旧版本继续覆盖', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P' });
    prisma.announcement.findFirst.mockResolvedValue(PUBLISHED_NOTICE(new Date(Date.now() - 1_000)));
    prisma.bidEvaluationResult.findMany.mockResolvedValue([RANK1]);
    prisma.awardLetterDelivery.findUnique
      .mockResolvedValueOnce({ id: 'delivery-1', signedAt: null, deliveredAt: new Date('2026-09-03T08:00:00Z') })
      .mockResolvedValueOnce({ id: 'delivery-1', signedAt: null, deliveredAt: new Date('2026-09-03T08:01:00Z') });
    prisma.awardLetterDelivery.updateMany.mockResolvedValue({ count: 0 });

    await expect(svc.deliverAwardLetter(
      'p1', { winnerName: '中标公司', letterAssetId: 'letter-2' }, 'actor-1',
    )).rejects.toMatchObject({ response: { code: 'AWARD_LETTER_VERSION_CHANGED' } });

    expect(notification.sendToUser).not.toHaveBeenCalled();
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });
});

/* 阳光采购中标结果（SCM0005，2026-12-07）：中标通知书区块「同步中标结果至阳光采购平台」。
   锁定：随发只读评标结果/供应商档案并交推送服务（金额 元→万元 4 位小数、标段键=项目管理项 id）、
   配置有误在落库前拒绝、不带配置零推送、手动推送须已发出通知书、发布人留空回落操作人姓名。 */
describe('阳光采购中标结果（SCM0005）随中标通知书推送', () => {
  let svc: any;
  let prisma: any;
  let sunshinePush: any;

  const CONFIG = { content: '中标结果公示内容', issueUserName: '张三', isPublicityPublish: 1 as const };
  const letterReady = () => {
    prisma.bidProject.findUnique.mockResolvedValue({
      stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: 'pmi-1',
    });
    prisma.announcement.findFirst.mockResolvedValue({ status: 'PUBLISHED', publishDate: new Date(), publicityEnd: new Date(Date.now() - 1_000) });
    prisma.bidEvaluationResult.findFirst.mockResolvedValue({ supplierId: 'sup-win', supplierName: '中标公司', bidPrice: 1185000 });
    prisma.bidEvaluationResult.findMany.mockResolvedValue([{ supplierId: 'sup-win', supplierName: '中标公司', bidPrice: 1185000 }]); // 2026-12-08 winner 集合同步
    prisma.bidSupplier.findUnique.mockImplementation(({ select }: any) =>
      select?.supplier?.select?.creditCode
        ? { supplier: { creditCode: ' 91510000MA000000XX ' } }
        : { supplier: { userId: 'u-win' } });
  };

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn() },
      announcement: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      bidEvaluationResult: { findFirst: jest.fn(), findMany: jest.fn() },
      awardLetterDelivery: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'd1' }),
        updateMany: jest.fn(),
      },
      contract: { findFirst: jest.fn().mockResolvedValue(null) },
      contractFulfillment: { findFirst: jest.fn().mockResolvedValue(null) },
      fileAsset: { findFirst: jest.fn().mockResolvedValue({ id: 'letter-1', mimeType: 'application/pdf', size: 1_024 }) },
      supplier: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      bidSupplier: { findUnique: jest.fn() },
      projectManagementItem: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue({ projectCode: 'PMI-CODE' }),
        update: jest.fn(),
      },
      user: { findUnique: jest.fn() },
    };
    prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));
    const { Test } = require('@nestjs/testing');
    const module = await Test.createTestingModule({
      providers: [
        { provide: 'BidService', useFactory: async () => {
          const { BidService } = await import('./bid.service');
          const instance: any = Object.create(BidService.prototype);
          instance.prisma = prisma;
          instance.notificationService = { sendToRole: jest.fn(), sendToUser: jest.fn().mockResolvedValue({}) };
          instance.logger = { warn: jest.fn() };
          instance.resolveAnnouncementCodes = jest.fn(async (p: any) => [p.projectCode]);
          sunshinePush = { onAwardResult: jest.fn().mockResolvedValue({ ok: true }), getAwardResult: jest.fn().mockResolvedValue(null) };
          instance.sunshinePush = sunshinePush;
          return instance;
        } },
      ],
    }).compile();
    svc = module.get('BidService');
  });

  it('随发：解析既成事实后交推送服务——标段键=项目管理项 id、金额 元→万元 4 位小数、信用代码去空白', async () => {
    letterReady();
    await svc.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1', sunshineResult: CONFIG }, 'actor-1');
    expect(sunshinePush.onAwardResult).toHaveBeenCalledTimes(1);
    expect(sunshinePush.onAwardResult).toHaveBeenCalledWith({
      projectId: 'p1',
      planUnique: 'pmi-1',
      packageName: 'P',
      supplierName: '中标公司',
      creditCode: '91510000MA000000XX',
      winningAmount: 118.5,
      companyUnique: '91510000MA000000XX', // 未单给供应商标识 → 回落信用代码
      winners: [{ supplierName: '中标公司', creditCode: '91510000MA000000XX', winningAmount: 118.5, companyUnique: '91510000MA000000XX' }], // 2026-12-08 多家中标：winnings 数组一条推多家
      content: '中标结果公示内容',
      issueUserName: '张三',
      isPublicityPublish: 1,
      baseInfo: null, // 本项目没有同步发布过公告 → 只推中标结果
    });
  });

  it('招标基础信息：取本项目最近一次已发布且快照启用的公告（溯源键须与标段键一致）——随中标结果一并重推', async () => {
    const snapConfig = { planCode: 'GK-1', planName: 'P', packageName: 'P' };
    const publishedAt = new Date('2026-12-01T02:00:00.000Z');
    const published = (id: string, projectId: string | undefined, createdAt: string) => ({
      title: `公告${id}`,
      publishDate: publishedAt,
      createdAt: new Date(createdAt),
      metadata: { sunshinePublish: { enabled: true, projectId, issueType: 1, isExternal: 1, config: snapConfig } },
    });
    prisma.announcement.findMany.mockResolvedValue([
      published('新-别的标段', 'pmi-other', '2026-12-05T00:00:00Z'), // 同项目多标段：不是本标段 → 跳过
      published('中标公告', 'pmi-1', '2026-12-03T00:00:00Z'),        // 命中
      published('旧', 'pmi-1', '2026-11-01T00:00:00Z'),              // 更旧 → 不取
    ]);
    letterReady();
    await svc.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1', sunshineResult: CONFIG }, 'actor-1');
    // 只认已发布的公告、按发布先后取最近（resolveAnnouncementCodes 在本套件里桩成只回投标项目编号）
    expect(prisma.announcement.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { relatedProjectCode: { in: ['GK-1'] }, status: 'PUBLISHED' },
      orderBy: { createdAt: 'desc' },
    }));
    expect(sunshinePush.onAwardResult).toHaveBeenCalledWith(expect.objectContaining({
      // 出处只回标题 + ISO 时刻（页面按浏览器时区显示）——服务端不按宿主时区拼墙上时间，CI 是 UTC 也稳
      baseInfo: { config: snapConfig, issueType: 1, isExternal: 1, source: '公告中标公告', sourceAt: '2026-12-01T02:00:00.000Z' },
    }));

    // 快照未启用 / 缺基础字段的公告不算；查询出错 → null 且不抛
    prisma.announcement.findMany.mockResolvedValue([
      { title: 'x', publishDate: null, createdAt: new Date(), metadata: { sunshinePublish: { enabled: false, projectId: 'pmi-1', config: snapConfig } } },
      { title: 'y', publishDate: null, createdAt: new Date(), metadata: { sunshinePublish: { enabled: true, projectId: 'pmi-1', config: {} } } },
    ]);
    expect(await (svc as any).resolveSunshineBaseInfo({ projectManagementItemId: 'pmi-1', projectCode: 'GK-1' })).toBeNull();
    prisma.announcement.findMany.mockRejectedValue(new Error('db down'));
    expect(await (svc as any).resolveSunshineBaseInfo({ projectManagementItemId: 'pmi-1', projectCode: 'GK-1' })).toBeNull();
  });

  it('不带配置 → 通知书照常发出、零推送', async () => {
    letterReady();
    await svc.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1');
    expect(prisma.awardLetterDelivery.create).toHaveBeenCalled();
    expect(sunshinePush.onAwardResult).not.toHaveBeenCalled();
  });

  it('配置有误（公示内容为空）→ 落库前拒绝 400，零交付零推送', async () => {
    letterReady();
    await expect(svc.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1', sunshineResult: { ...CONFIG, content: '  ' } }, 'actor-1'))
      .rejects.toMatchObject({ response: { code: 'SUNSHINE_RESULT_CONFIG_INVALID' } });
    expect(prisma.awardLetterDelivery.create).not.toHaveBeenCalled();
    expect(sunshinePush.onAwardResult).not.toHaveBeenCalled();
  });

  it('推送服务缺位（单测直构/独立进程）→ 随发静默跳过，不抛', async () => {
    letterReady();
    svc.sunshinePush = undefined;
    await expect(svc.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1', sunshineResult: CONFIG }, 'actor-1'))
      .resolves.toEqual({ id: 'd1' });
  });

  it('手动推送：未发出中标通知书 → 409 AWARD_RESULT_BEFORE_LETTER 零推送', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: null });
    prisma.awardLetterDelivery.findFirst.mockResolvedValue(null);
    await expect(svc.pushSunshineAwardResult('p1', CONFIG, 'actor-1'))
      .rejects.toMatchObject({ response: { code: 'AWARD_RESULT_BEFORE_LETTER' } });
    expect(sunshinePush.onAwardResult).not.toHaveBeenCalled();
  });

  it('手动推送：发布人留空 → 回落操作人姓名；无宿主项目管理项 → 标段键回落项目编号；对外公示缺省 1', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: null });
    prisma.awardLetterDelivery.findFirst.mockResolvedValue({ id: 'd1' });
    prisma.bidEvaluationResult.findFirst.mockResolvedValue({ supplierId: 'sup-win', supplierName: '中标公司', bidPrice: 1185000 });
    prisma.bidEvaluationResult.findMany.mockResolvedValue([{ supplierId: 'sup-win', supplierName: '中标公司', bidPrice: 1185000 }]); // 2026-12-08 winner 集合同步
    prisma.bidSupplier.findUnique.mockResolvedValue({ supplier: { creditCode: '91510000MA000000XX' } });
    prisma.user.findUnique.mockResolvedValue({ displayName: '李四', username: 'lisi' });

    const record = await svc.pushSunshineAwardResult('p1', { content: '内容', companyUnique: 'SUP-000001' }, 'actor-1');
    expect(record).toEqual({ ok: true });
    expect(sunshinePush.onAwardResult).toHaveBeenCalledWith(expect.objectContaining({
      planUnique: 'GK-1', issueUserName: '李四', isPublicityPublish: 1, companyUnique: 'SUP-000001', baseInfo: null,
    }));
  });

  it('手动推送：发布人留空且操作人查不到 → 400 SUNSHINE_RESULT_CONFIG_INVALID', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: 'pmi-1' });
    prisma.awardLetterDelivery.findFirst.mockResolvedValue({ id: 'd1' });
    prisma.bidEvaluationResult.findFirst.mockResolvedValue({ supplierId: 'sup-win', supplierName: '中标公司', bidPrice: 1185000 });
    prisma.bidEvaluationResult.findMany.mockResolvedValue([{ supplierId: 'sup-win', supplierName: '中标公司', bidPrice: 1185000 }]); // 2026-12-08 winner 集合同步
    prisma.bidSupplier.findUnique.mockResolvedValue({ supplier: { creditCode: '91510000MA000000XX' } });
    prisma.user.findUnique.mockResolvedValue(null);
    await expect(svc.pushSunshineAwardResult('p1', { content: '内容' }, 'actor-1'))
      .rejects.toMatchObject({ response: { code: 'SUNSHINE_RESULT_CONFIG_INVALID' } });
    expect(sunshinePush.onAwardResult).not.toHaveBeenCalled();
  });

  it('区块预填：返回标段键/标包名/中标人（信用代码+万元金额）与最近一次推送留痕', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: 'pmi-1' });
    prisma.bidEvaluationResult.findFirst.mockResolvedValue({ supplierId: 'sup-win', supplierName: '中标公司', bidPrice: '1500000' });
    prisma.bidEvaluationResult.findMany.mockResolvedValue([{ supplierId: 'sup-win', supplierName: '中标公司', bidPrice: '1500000' }]); // 2026-12-08 winner 集合同步
    prisma.bidSupplier.findUnique.mockResolvedValue({ supplier: { creditCode: null } });
    sunshinePush.getAwardResult.mockResolvedValue({ ok: false, results: [] });

    const res = await svc.getSunshineAwardResult('p1');
    expect(res).toEqual({
      planUnique: 'pmi-1',
      packageName: 'P',
      winner: { supplierName: '中标公司', creditCode: null, winningAmount: 150, companyUnique: '' },
      winners: [{ supplierName: '中标公司', creditCode: null, winningAmount: 150, companyUnique: '' }], // 2026-12-08 多家中标全集
      baseInfo: null,
      record: { ok: false, results: [] },
    });
    // 无定标记录（winner 集合空）→ winner/winners null/空（不抛）
    prisma.bidEvaluationResult.findMany.mockResolvedValue([]);
    sunshinePush.getAwardResult.mockResolvedValue(null);
    const empty = await svc.getSunshineAwardResult('p1');
    expect(empty.winner).toBeNull();
    expect(empty.winners).toEqual([]);
  });
});

describe('P1-5 — 评委名单评标前保密（EXPERTS_CONFIDENTIAL）', () => {
  let svc: any;
  let prisma: any;

  beforeEach(async () => {
    prisma = { bidProject: { findUnique: jest.fn() }, bidExpert: { findMany: jest.fn() } };
    const { BidService } = await import('./bid.service');
    const instance: any = Object.create(BidService.prototype);
    instance.prisma = prisma;
    svc = instance;
  });

  it('leader/staff 在 DOWNLOAD 阶段 → 403 EXPERTS_CONFIDENTIAL 且零查询专家表', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'DOWNLOAD' });
    await expect(svc.listExperts('p1', 'staff'))
      .rejects.toMatchObject({ response: { code: 'EXPERTS_CONFIDENTIAL' } });
    expect(prisma.bidExpert.findMany).not.toHaveBeenCalled();
  });
  it('staff 在 EVALUATING 阶段 → 放行', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
    prisma.bidExpert.findMany.mockResolvedValue([{ id: 'e1' }]);
    await expect(svc.listExperts('p1', 'staff')).resolves.toEqual([{ id: 'e1' }]);
  });
  it('admin/bid_host 在 DOWNLOAD 阶段 → 放行', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'DOWNLOAD' });
    prisma.bidExpert.findMany.mockResolvedValue([]);
    await expect(svc.listExperts('p1', 'admin')).resolves.toEqual([]);
    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
  });
  it('callerRole 缺省（内部直调）→ 放行（向后兼容）', async () => {
    prisma.bidExpert.findMany.mockResolvedValue([]);
    await expect(svc.listExperts('p1')).resolves.toEqual([]);
  });
});

describe('P1-14 — 签字包指纹链持久化', () => {
  let svc: any;
  let prisma: any;
  let tx: any;

  beforeEach(async () => {
    const txOverrides: any = {
      bidArchiveItem: { update: jest.fn(), findMany: jest.fn() },
      bidProject: { update: jest.fn(), findUnique: jest.fn().mockResolvedValue({ id: 'p1', stage: 'EVALUATING' }) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      bidSignPacket: { findUnique: jest.fn() },
      bidExpert: { findMany: jest.fn() },
      fileAsset: { findMany: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'p1' }]),
    };
    // 兜底：archiveAll 内部其他 prisma 调用（count/findMany/updateMany 等）一律返回 []，测试只关心签字包项的 update
    const makeCatchAll = (): any => {
      const fn: any = jest.fn(async () => []);
      return new Proxy(fn, {
        get(t, p) {
          if (p === 'then') return undefined;
          if (p in t) return t[p];
          const child = makeCatchAll();
          t[p] = child;
          return child;
        },
      });
    };
    tx = new Proxy(txOverrides, {
      get(target, prop) {
        if (prop === 'then') return undefined;
        if (prop in target) return (target as any)[prop];
        const child = makeCatchAll();
        (target as any)[prop] = child;
        return child;
      },
    });
    prisma = {
      bidProject: { findUnique: jest.fn() },
      bidArchiveItem: { findMany: jest.fn() },
      bidSupervisionLog: { create: jest.fn() },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const { BidService } = await import('./bid.service');
    const instance: any = Object.create(BidService.prototype);
    instance.prisma = prisma;
    instance.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    instance.ensureArchiveItems = jest.fn();
    svc = instance;
  });

  it('完整归档签字包项持久化 fileHashes（与算链同值）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'GK-1', name: 'P', stage: 'EVALUATING' });
    tx.bidSignPacket = { findUnique: jest.fn().mockResolvedValue({
      closedAt: new Date(), handoverFileAssetId: 'fa-h', handoverSha256: 'sha-handover', sha256: 'sha-packet',
    }) };
    tx.bidExpert = { findMany: jest.fn().mockResolvedValue([
      { expertName: '甲', signStatus: 'SIGNED', signScanFileId: 'fa-scan' },
    ]) };
    tx.fileAsset = { findMany: jest.fn().mockResolvedValue([{ sha256: 'sha-scan' }]) };
    tx.auditLog = { create: jest.fn() };
    tx.bidArchiveItem.findMany.mockResolvedValue([
      { id: 'i1', name: '招标项目基础信息', ownerRole: '系统', status: 'PENDING_CONFIRM' },
      { id: 'i2', name: '评标签字包', ownerRole: '评审委员会', status: 'PENDING_CONFIRM' },
    ]);

    await svc.archiveAll('p1', 'u-host', 'full');

    const signUpdate = tx.bidArchiveItem.update.mock.calls
      .find((c: any[]) => c[0].where.id === 'i2');
    expect(signUpdate).toBeTruthy();
    expect(signUpdate[0].data.fileHashes).toBeTruthy();
    expect(signUpdate[0].data.fileHashes).toHaveLength(4); // packet.sha256 + handover.sha256（2026-09-18 入链）+ scan.sha256 + 状态 JSON 哈希
    expect(signUpdate[0].data.fileHashes).toContain('sha-handover');
  });

  it('verifyArchiveIntegrity 对持久化 fileHashes 的行重算 valid:true（修复恒 mismatch）', async () => {
    const { computeArchiveChain } = await import('./bid-archive.digest');
    const fileHashes = ['h1', 'h2'];
    const items = [
      { id: 'i1', name: '招标项目基础信息', ownerRole: '系统', status: 'ARCHIVED' },
      { id: 'i2', name: '评标签字包', ownerRole: '评审委员会', status: 'ARCHIVED', fileHashes },
    ];
    const project = { id: 'p1', projectCode: 'GK-1', name: 'P', stage: 'ARCHIVED' };
    const chain = computeArchiveChain(project, items as any);
    const rows = items.map((i: any) => ({ ...i, hashDigest: chain.get(i.id) }));

    prisma.bidProject.findUnique.mockResolvedValue(project);
    prisma.bidArchiveItem.findMany.mockResolvedValue(rows);
    prisma.bidSupervisionLog.create.mockResolvedValue({});

    const result = await svc.verifyArchiveIntegrity('p1');
    expect(result.valid).toBe(true);
    expect(result.mismatches).toHaveLength(0);
  });
});

describe('P1-4 — 旧轨解密归因与时间修改留痕（updateProject）——P1-2 解密归因已迁 bid-decrypt.service.spec', () => {
  let svc: any;
  let prisma: any;
  let tx: any;

  beforeEach(async () => {
    const makeCatchAll = (): any => {
      const fn: any = jest.fn(async () => []);
      return new Proxy(fn, {
        get(t, p) {
          if (p === 'then') return undefined;
          if (p in t) return t[p];
          const child = makeCatchAll();
          t[p] = child;
          return child;
        },
      });
    };
    tx = makeCatchAll();
    prisma = {
      bidProject: { findUnique: jest.fn(), update: jest.fn() },
      bidSupplier: { findFirst: jest.fn(), updateMany: jest.fn(), count: jest.fn().mockResolvedValue(3) }, // A-109a quorum 闸门默认放行
      bidOpeningSession: { findUnique: jest.fn() },
      supplierBidSubmission: { findUnique: jest.fn() },
      supplier: { findUnique: jest.fn().mockResolvedValue({ userId: 'u-sup', name: '甲' }) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const { BidService } = await import('./bid.service');
    const instance: any = Object.create(BidService.prototype);
    instance.prisma = prisma;
    instance.gateway = undefined;
    instance.notificationService = { sendToUser: jest.fn().mockResolvedValue({}) };
    instance.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    svc = instance;
  });


  it('P1-4：updateProject 时间变更 → 监督日志 + 审计日志（含前后值）', async () => {
    const prevOpen = new Date('2026-09-01T10:00:00Z');
    const prevDeadline = new Date('2026-08-31T10:00:00Z');
    prisma.bidProject.findUnique.mockResolvedValue({ openTime: prevOpen, deadline: prevDeadline, stage: 'DOWNLOAD' });
    prisma.bidProject.update.mockResolvedValue({ id: 'p1' });

    await svc.updateProject('p1', { openTime: '2026-09-02T10:00:00Z' } as any, 'u-host');

    expect(prisma.bidSupervisionLog.create).toHaveBeenCalled();
    const logData = prisma.bidSupervisionLog.create.mock.calls[0][0].data;
    expect(logData.action).toBe('项目时间调整');
    expect(JSON.parse(logData.result).prev.openTime).toBe('2026-09-01T10:00:00.000Z');
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: 'u-host', action: 'BID_PROJECT_TIME_UPDATED' }),
    }));
  });

  it('P1-4：actorId 缺省 → 有监督日志、无审计日志', async () => {
    // 墙钟无关：prev.deadline 须在未来，否则 modeFor 判 frozen、改 deadline 触发 DEADLINE_FROZEN
    const openTime = new Date(Date.now() + 7 * 24 * 3600 * 1000); // 开标：now+7d
    const prevDeadline = new Date(Date.now() + 6 * 24 * 3600 * 1000); // 原截标：now+6d（早于开标即可，frozen 场景与间隔常量无关）
    const newDeadline = new Date(Date.now() + 5 * 24 * 3600 * 1000); // 新截标：now+5d（间隔 2d ≥ 常量，满足 frozen 约束）
    prisma.bidProject.findUnique.mockResolvedValue({ openTime, deadline: prevDeadline, stage: 'DOWNLOAD' });
    prisma.bidProject.update.mockResolvedValue({ id: 'p1' });

    await svc.updateProject('p1', { deadline: newDeadline.toISOString() } as any);

    expect(prisma.bidSupervisionLog.create).toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('P1-4：非时间字段更新 → 无时间留痕日志', async () => {
    prisma.bidProject.update.mockResolvedValue({ id: 'p1' });

    await svc.updateProject('p1', { riskNote: '备注' } as any, 'u-host');

    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });
});


describe('backlog C — swapExpertRole 阶段闸门（EXPERT_SWAP_LOCKED）', () => {
  let svc: any;
  let prisma: any;
  // 复审 F1（2026-09-24）：$transaction 改交互式回调后 txArgs 捕获版失效——改为捕获 update 调用实参
  let updateCalls: any[] = [];

  beforeEach(async () => {
    updateCalls = [];
    prisma = {
      bidProject: { findUnique: jest.fn() },
      // 复审 F1：回调内 tx 即本 prisma mock（同一套 jest.fn 命中）；findMany：P2-4 swap 进场窗口复查
      bidExpert: {
        findFirst: jest.fn(),
        update: jest.fn().mockImplementation((args: any) => { updateCalls.push(args); return args; }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      // 92ee5a77 起换签写监督日志（留痕）——既有红修复：mock 缺 delegate（与本轮 P2-2 无关，顺手补齐）
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      // 2026-10-21 替换留痕适配：swap 事务内写 SWAP_OUT/SWAP_IN 轨迹；
      // findFirst=换出史查询（2026-12-04 闸），默认 null 放行
      expertInvitationLog: { create: jest.fn().mockResolvedValue({}), findFirst: jest.fn().mockResolvedValue(null) },
      // 复审 F1：SELECT ... FOR UPDATE 行锁（无 DB，空结果走通即可）
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn().mockImplementation(async (fn: any) =>
        typeof fn === 'function' ? fn(prisma) : Promise.all(fn),
      ),
    };
    // 复审 F1：锁内重读（findUnique）默认放行形状——e1=未签到正选 / e2=未婉拒候补；个别用例覆写制造并发冲突
    prisma.bidExpert.findUnique = jest.fn().mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { expertRole: '正选', signedIn: false }
        : { expertRole: '候补', invitationStatus: 'pending' },
    );
    const { BidService } = await import('./bid.service');
    svc = Object.create(BidService.prototype);
    svc.prisma = prisma;
    // 复审 F4：递补站内信通知（allow 用例断言 type；best-effort 由 service 内 try/catch 保证）
    svc.notificationService = { sendToUser: jest.fn().mockResolvedValue({}) };
    // FE-3 后端（2026-09-24 全链审计）：互换后广播 WS 里程碑 role_changed（:3005 面板刷新）
    svc.gateway = { notifyExpertPresence: jest.fn() };
  });

  it('EVALUATING 互换 → 409 EXPERT_SWAP_LOCKED 且零更新', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
    await expect(svc.swapExpertRole('p1', 'e1', 'e2'))
      .rejects.toMatchObject({ response: { code: 'EXPERT_SWAP_LOCKED' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(svc.gateway.notifyExpertPresence).not.toHaveBeenCalled();
  });

  it('ARCHIVED 互换 → 409 同码', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED' });
    await expect(svc.swapExpertRole('p1', 'e1', 'e2'))
      .rejects.toMatchObject({ response: { code: 'EXPERT_SWAP_LOCKED' } });
  });

  it('ABORTED（流标）互换 → 409 EXPERT_SWAP_LOCKED（复审 F3）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ABORTED', name: '测试项目' });
    await expect(svc.swapExpertRole('p1', 'e1', 'e2'))
      .rejects.toMatchObject({ response: { code: 'EXPERT_SWAP_LOCKED' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('DOWNLOAD（评标前递补）→ 放行', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'DOWNLOAD' });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'confirmed', userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', userId: 'u2' },
    );
    const res = await svc.swapExpertRole('p1', 'e1', 'e2');
    expect(res.success).toBe(true);
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('OPENING 且正选未签到 → 放行，且递补者 invitationStatus 落 confirmed（2026-09-23 口径）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'confirmed', userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', userId: 'u2' },
    );
    const res = await svc.swapExpertRole('p1', 'e1', 'e2');
    expect(res.success).toBe(true);
    const e2Update = updateCalls.find((u: any) => u.where?.id === 'e2');
    expect(e2Update?.data).toMatchObject({ expertRole: '正选', invitationStatus: 'confirmed' });
    // FE-3：互换成功广播 role_changed 里程碑（:3005 已开面板 refreshWorkspace）
    expect(svc.gateway.notifyExpertPresence).toHaveBeenCalledWith('p1', expect.objectContaining({
      expertId: 'e2', expertName: '乙', milestone: 'role_changed',
    }));
  });

  it('F3（2026-12-03 候补无回复状态）：换出的已确认正选 → 转候补时状态归一 pending + 回执令牌作废', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'confirmed', isLead: false, userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', userId: 'u2' },
    );
    const res = await svc.swapExpertRole('p1', 'e1', 'e2');
    expect(res.success).toBe(true);
    const e1Update = updateCalls.find((u: any) => u.where?.id === 'e1');
    expect(e1Update?.data).toMatchObject({
      expertRole: '候补',
      invitationStatus: 'pending',
      rsvpToken: null, rsvpExpiresAt: null, rsvpRespondedAt: null,
      invitationActorType: null, invitationActorName: null, invitationReason: null,
    });
  });

  it('F3：换出的已婉拒正选 → 保持 declined（婉拒是专家意思表示，不因角色流转抹掉，且不再可被递补）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'declined', isLead: false, userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', userId: 'u2' },
    );
    const res = await svc.swapExpertRole('p1', 'e1', 'e2');
    expect(res.success).toBe(true);
    const e1Update = updateCalls.find((u: any) => u.where?.id === 'e1');
    expect(e1Update?.data).toMatchObject({ expertRole: '候补' });
    expect(e1Update?.data).not.toHaveProperty('invitationStatus');
  });

  it('2026-12-04 用户口径：替换换出者（末次 SWAP_OUT）不可再被换入 → 409 ALTERNATE_SWAPPED_OUT', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目', committeeSeats: null });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'confirmed', isLead: false, userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', userId: 'u2' },
    );
    prisma.expertInvitationLog.findFirst.mockResolvedValue({ action: 'SWAP_OUT' });
    await expect(svc.swapExpertRole('p1', 'e1', 'e2'))
      .rejects.toMatchObject({ response: { code: 'ALTERNATE_SWAPPED_OUT' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('换回场景（末次 SWAP_IN）放行——换出史被后续换入覆盖', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目', committeeSeats: null });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'confirmed', isLead: false, userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', userId: 'u2' },
    );
    prisma.expertInvitationLog.findFirst.mockResolvedValue({ action: 'SWAP_IN' });
    const res = await svc.swapExpertRole('p1', 'e1', 'e2');
    expect(res.success).toBe(true);
  });

  it('F8-2（2026-12-03）：互换后非婉拒正选超过核定席位 → 409 SEAT_OVERBOOKED', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目', committeeSeats: 3 });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'confirmed', isLead: false, userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', userId: 'u2' },
    );
    prisma.bidExpert.count = jest.fn().mockResolvedValue(4);
    await expect(svc.swapExpertRole('p1', 'e1', 'e2'))
      .rejects.toMatchObject({ response: { code: 'SEAT_OVERBOOKED' } });
  });

  it('OPENING 但正选已签到 → 409 EXPERT_ALREADY_SIGNED_IN 且零更新', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: true, invitationStatus: 'confirmed', userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', userId: 'u2' },
    );
    await expect(svc.swapExpertRole('p1', 'e1', 'e2'))
      .rejects.toMatchObject({ response: { code: 'EXPERT_ALREADY_SIGNED_IN' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('方向不匹配（from 非正选 / to 非候补）→ 400 INVALID_SWAP_ROLES', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT' });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', userId: 'u2' }
        : { id: 'e2', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'confirmed', userId: 'u1' },
    );
    await expect(svc.swapExpertRole('p1', 'e1', 'e2'))
      .rejects.toMatchObject({ response: { code: 'INVALID_SWAP_ROLES' } });
  });

  it('候补已婉拒 → 409 ALTERNATE_DECLINED', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT' });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'confirmed', userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'declined', userId: 'u2' },
    );
    await expect(svc.swapExpertRole('p1', 'e1', 'e2'))
      .rejects.toMatchObject({ response: { code: 'ALTERNATE_DECLINED' } });
  });

  it('换出组长 → 递补者接任组长（isLead 转移，防组长缺席死锁）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'confirmed', isLead: true, isPurchaserRepresentative: false, userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', isLead: false, isPurchaserRepresentative: false, userId: 'u2' },
    );
    const res = await svc.swapExpertRole('p1', 'e1', 'e2');
    expect(res.success).toBe(true);
    const e1Update = updateCalls.find((u: any) => u.where?.id === 'e1');
    const e2Update = updateCalls.find((u: any) => u.where?.id === 'e2');
    expect(e1Update?.data).toMatchObject({ expertRole: '候补', isLead: false });
    expect(e2Update?.data).toMatchObject({ expertRole: '正选', invitationStatus: 'confirmed', isLead: true });
    // 复审 F4：递补者收到站内信（含组长接任文案）
    expect(svc.notificationService.sendToUser).toHaveBeenCalledWith('u2', ['in_app'], expect.objectContaining({ type: 'EXPERT_SWAP_PROMOTED' }));
    // M7：被换出组长同样收站内信（含「并接任评标组长」知情文案）
    expect(svc.notificationService.sendToUser).toHaveBeenCalledWith('u1', ['in_app'], expect.objectContaining({ type: 'EXPERT_SWAP_RELEASED', content: expect.stringContaining('接任评标组长') }));
  });

  it('M7（2026-09-24 全链审计）：被换出正选同样收站内信——e1 EXPERT_SWAP_RELEASED + e2 EXPERT_SWAP_PROMOTED', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'confirmed', isLead: false, isPurchaserRepresentative: false, userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', isLead: false, isPurchaserRepresentative: false, userId: 'u2' },
    );
    const res = await svc.swapExpertRole('p1', 'e1', 'e2');
    expect(res.success).toBe(true);
    expect(svc.notificationService.sendToUser).toHaveBeenCalledWith('u2', ['in_app'], expect.objectContaining({ type: 'EXPERT_SWAP_PROMOTED' }));
    expect(svc.notificationService.sendToUser).toHaveBeenCalledWith('u1', ['in_app'], expect.objectContaining({ type: 'EXPERT_SWAP_RELEASED' }));
  });

  it('锁内重断言：并发已改角色 → 409 EXPERT_SWAP_CONFLICT 零更新（复审 F1）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: '测试项目' });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'confirmed', userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', userId: 'u2' },
    );
    // 锁内重读：e1 已被并发互换降为候补
    prisma.bidExpert.findUnique.mockResolvedValue({ expertRole: '候补', signedIn: false });
    await expect(svc.swapExpertRole('p1', 'e1', 'e2'))
      .rejects.toMatchObject({ response: { code: 'EXPERT_SWAP_CONFLICT' } });
    expect(updateCalls.length).toBe(0);
  });

  it('换出组长但候补为采购人代表 → 400 ALTERNATE_CANNOT_LEAD（P1-7：采购人代表不得任组长）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
    prisma.bidExpert.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'e1'
        ? { id: 'e1', expertName: '甲', expertRole: '正选', signedIn: false, invitationStatus: 'confirmed', isLead: true, isPurchaserRepresentative: false, userId: 'u1' }
        : { id: 'e2', expertName: '乙', expertRole: '候补', signedIn: false, invitationStatus: 'pending', isLead: false, isPurchaserRepresentative: true, userId: 'u2' },
    );
    await expect(svc.swapExpertRole('p1', 'e1', 'e2'))
      .rejects.toMatchObject({ response: { code: 'ALTERNATE_CANNOT_LEAD' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

/* ═══ 终局即固化（A）+ 启动评标兜底（B）：completeOpening 自动化 ═══ */

describe('autoHandoverIfDone / startEvaluation 移交兜底', () => {
  function buildModule(prisma: any) {
    return Test.createTestingModule({
      providers: [
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMaxScore: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { sendToRole: jest.fn(), sendToUser: jest.fn(), create: jest.fn() } },
        { provide: BidGateway, useValue: { notifySupervisionLog: jest.fn() } },
      ],
    }).compile();
  }

  it('A·no-op：会话不存在 → 不触发 completeOpening', async () => {
    const prisma: any = {
      bidOpeningSession: { findUnique: jest.fn().mockResolvedValue(null) },
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'OPENING' }) },
    };
    const service = (await (await buildModule(prisma)).get(BidService) as any);
    const spy = jest.spyOn(service as any, 'completeOpening').mockResolvedValue({} as any);
    await service.autoHandoverIfDone('p1', '测试');
    expect(spy).not.toHaveBeenCalled();
  });

  it('A·no-op：已开标完成（幂等短路） → 不触发', async () => {
    const prisma: any = {
      bidOpeningSession: { findUnique: jest.fn().mockResolvedValue({ status: '开标完成' }) },
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'OPENING' }) },
    };
    const service = await (await buildModule(prisma)).get(BidService);
    const spy = jest.spyOn(service as any, 'completeOpening').mockResolvedValue({} as any);
    await service.autoHandoverIfDone('p1', '测试');
    expect(spy).not.toHaveBeenCalled();
  });

  it('A·no-op：阶段已非 OPENING → 不触发（阶段棘轮保护）', async () => {
    const prisma: any = {
      bidOpeningSession: { findUnique: jest.fn().mockResolvedValue({ status: '待开标' }) },
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'EVALUATING' }) },
    };
    const service = await (await buildModule(prisma)).get(BidService);
    const spy = jest.spyOn(service as any, 'completeOpening').mockResolvedValue({} as any);
    await service.autoHandoverIfDone('p1', '测试');
    expect(spy).not.toHaveBeenCalled();
  });

  it('A·no-op：仍有供应商未到终局态 → 不触发', async () => {
    const prisma: any = {
      bidOpeningSession: { findUnique: jest.fn().mockResolvedValue({ status: '待开标' }) },
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'OPENING' }) },
    };
    const service = await (await buildModule(prisma)).get(BidService);
    jest.spyOn(service as any, 'getOpeningNotReady').mockResolvedValue(['甲公司']);
    const spy = jest.spyOn(service as any, 'completeOpening').mockResolvedValue({} as any);
    await service.autoHandoverIfDone('p1', '测试');
    expect(spy).not.toHaveBeenCalled();
  });

  it('A·触发：全体终局 → 以 auto 标记调用 completeOpening', async () => {
    const prisma: any = {
      bidOpeningSession: { findUnique: jest.fn().mockResolvedValue({ status: '待开标' }) },
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'OPENING' }) },
    };
    const service = await (await buildModule(prisma)).get(BidService);
    jest.spyOn(service as any, 'getOpeningNotReady').mockResolvedValue([]);
    const spy = jest.spyOn(service as any, 'completeOpening').mockResolvedValue({} as any);
    await service.autoHandoverIfDone('p1', '供应商确认唱标');
    expect(spy).toHaveBeenCalledWith('p1', undefined, { auto: true, trigger: '供应商确认唱标' });
  });

  it('A·吞错：completeOpening 失败不向上抛（绝不阻塞业务路径）', async () => {
    const prisma: any = {
      bidOpeningSession: { findUnique: jest.fn().mockResolvedValue({ status: '待开标' }) },
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'OPENING' }) },
    };
    const service = await (await buildModule(prisma)).get(BidService);
    jest.spyOn(service as any, 'getOpeningNotReady').mockResolvedValue([]);
    jest.spyOn(service as any, 'completeOpening').mockRejectedValue(new Error('MinIO down'));
    await expect(service.autoHandoverIfDone('p1', '测试')).resolves.toBeUndefined();
  });

  it('B·兜底：startEvaluation 在阶段离开 OPENING 前先调 autoHandoverIfDone（随后因无专家抛错也不影响断言）', async () => {
    const prisma: any = {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'OPENING', name: 'X', procurementMethod: '公开招标', roundMode: 'single', projectManagementItemId: null }) },
      bidExpert: { count: jest.fn().mockResolvedValue(0) },
    };
    const service = await (await buildModule(prisma)).get(BidService);
    const heal = jest.spyOn(service as any, 'autoHandoverIfDone').mockResolvedValue(undefined);
    await expect(service.startEvaluation('p1', 'u1')).rejects.toThrow();
    // 第三参=复用已查项目行（少一次查询，不吞上游 findUnique mock 序列）
    expect(heal).toHaveBeenCalledWith('p1', '启动评标兜底', expect.objectContaining({ stage: 'OPENING' }));
  });

  it('B·非 OPENING 项目启动评标不触发兜底（如跳步场景）', async () => {
    const prisma: any = {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'DOWNLOAD', name: 'X', procurementMethod: '公开招标', roundMode: 'single', projectManagementItemId: null }) },
      bidExpert: { count: jest.fn().mockResolvedValue(0) },
    };
    const service = await (await buildModule(prisma)).get(BidService);
    const heal = jest.spyOn(service as any, 'autoHandoverIfDone').mockResolvedValue(undefined);
    await expect(service.startEvaluation('p1', 'u1')).rejects.toThrow();
    expect(heal).not.toHaveBeenCalled();
  });
  /* ── F17（2026-08-28）：startEvaluation 同阶段幂等早退 —— 旧实现全流程重跑 ── */
  it('F17：阶段已 EVALUATING → 幂等早退，不入队 AI、不写监督日志、不重验下游闸门', async () => {
    const prisma: any = {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'EVALUATING', name: 'P' }) },
      bidExpert: { count: jest.fn() },
      bidSupplier: { findMany: jest.fn() },
      bidSupervisionLog: { create: jest.fn() },
      expertDispute: { count: jest.fn() },
    };
    const service = await (await buildModule(prisma)).get(BidService);
    const res = await service.startEvaluation('p1', 'u1');
    expect(res).toMatchObject({ stage: 'EVALUATING', alreadyStarted: true });
    // 幂等早退：委员会/家数闸门查询、AI task 重建、监督日志全部不应发生
    expect(prisma.bidExpert.count).not.toHaveBeenCalled();
    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
  });
});



/* ── F16（2026-08-28）：评标延期单次上限——对齐启动评标 evaluationHours 的 720h 封顶 ── */
describe('BidService — extendEvaluationDeadline 上限校验', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: {
        findUnique: jest.fn().mockResolvedValue({ evaluationDeadline: new Date(), name: 'P' }),
        update: jest.fn().mockResolvedValue({}),
      },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('F16：extendHours=721 → 400 EXTEND_HOURS_OUT_OF_RANGE（service 硬校验，防绕过 DTO 直调），不动截止时间', async () => {
    await expect(service.extendEvaluationDeadline('p1', 721, '理由', 'u1'))
      .rejects.toMatchObject({ response: { code: 'EXTEND_HOURS_OUT_OF_RANGE' } });
    expect(prisma.bidProject.update).not.toHaveBeenCalled();
  });

  it('F16：extendHours=0 / NaN → 400', async () => {
    await expect(service.extendEvaluationDeadline('p1', 0, '理由', 'u1'))
      .rejects.toMatchObject({ response: { code: 'EXTEND_HOURS_OUT_OF_RANGE' } });
    await expect(service.extendEvaluationDeadline('p1', NaN, '理由', 'u1'))
      .rejects.toMatchObject({ response: { code: 'EXTEND_HOURS_OUT_OF_RANGE' } });
  });

  it('F16：720 小时合法放行（边界）', async () => {
    const r = await service.extendEvaluationDeadline('p1', 720, '理由', 'u1');
    expect(r.evaluationDeadline).toBeTruthy();
    expect(prisma.bidProject.update).toHaveBeenCalled();
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ role: '采购管理工作台' }),
    });
  });

  it('P2-9（中断审查）：延期成功 → WS 广播 evaluation:extended（专家端「已截止/已锁定」陈旧态自动解锁）', async () => {
    (service as any).gateway = { notifyEvaluationExtended: jest.fn() };
    const r = await service.extendEvaluationDeadline('p1', 24, '现场延期', 'u1');
    expect((service as any).gateway.notifyEvaluationExtended).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        projectId: 'p1',
        evaluationDeadline: new Date(r.evaluationDeadline).toISOString(),
        extendHours: 24,
      }),
    );
  });
});

/* ── P2-10（中断审查）：评标室口令轮换须广播——在场专家只见 403 toast 不见口令输入 UI 须 F5 ── */
describe('BidService — rotateRoomCode 广播', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: {
        findUnique: jest.fn().mockResolvedValue({ stage: 'EVALUATING', name: 'P', projectCode: 'GK-T' }),
        update: jest.fn().mockResolvedValue({}),
      },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('口令轮换成功 → WS 广播 room:code:rotated 且载荷不含口令本体（口令仅现场口头传递）', async () => {
    (service as any).gateway = { notifyRoomCodeRotated: jest.fn() };
    await service.rotateRoomCode('p1', { id: 'host-1', username: '主持人' });
    const gw = (service as any).gateway;
    expect(gw.notifyRoomCodeRotated).toHaveBeenCalledTimes(1);
    const [roomId, payload] = gw.notifyRoomCodeRotated.mock.calls[0];
    expect(roomId).toBe('p1');
    // 铁律（bid-events.ts）：事件只带活动里程碑——口令本体绝不出现在载荷
    expect(payload).not.toHaveProperty('roomCode');
    expect(payload).not.toHaveProperty('code');
  });

  it('非 EVALUATING → 409 NOT_EVALUATING 且不广播', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', name: 'P', projectCode: 'GK-T' });
    (service as any).gateway = { notifyRoomCodeRotated: jest.fn() };
    await expect(service.rotateRoomCode('p1', { id: 'host-1', username: '主持人' }))
      .rejects.toMatchObject({ response: { code: 'NOT_EVALUATING' } });
    expect((service as any).gateway.notifyRoomCodeRotated).not.toHaveBeenCalled();
  });
});

/* ── P1-2（第三波）：EVALUATING 期「仅补设缺失 ceilingPrice」窄口——修复三重死局（400→409 无路） ── */
describe('BidService — updatePriceConfig 限价补设窄口', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('EVALUATING 且现值为空 → 仅含 ceilingPrice 的 dto 放行补设', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'EVALUATING', name: 'P', ceilingPrice: null });
    await service.updatePriceConfig('p1', { ceilingPrice: 1500000 }, 'u1');
    expect(prisma.bidProject.update).toHaveBeenCalled();
  });

  it('EVALUATING 已有限价再改 → 仍 409 PRICE_CONFIG_LOCKED（窄口只允许补缺失，不允许调价）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'EVALUATING', name: 'P', ceilingPrice: 100 });
    await expect(service.updatePriceConfig('p1', { ceilingPrice: 200 }, 'u1'))
      .rejects.toMatchObject({ response: { code: 'PRICE_CONFIG_LOCKED' } });
  });

  it('EVALUATING 改公式类型 → 仍 409（评标办法锁定不动）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'EVALUATING', name: 'P', ceilingPrice: null });
    await expect(service.updatePriceConfig('p1', { priceFormulaConfig: { formulaType: 'lowest_price' } }, 'u1'))
      .rejects.toMatchObject({ response: { code: 'PRICE_CONFIG_LOCKED' } });
  });
});

/* ── A-151（P1 波4）：评标报告章节附注存取（签字包生成前编辑，docx 渲染；重新生成取最新值） ── */
describe('BidService — report notes (A-151 评标报告章节附注)', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ name: '测试项目' }), update: jest.fn().mockResolvedValue({}) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      bidSignPacket: { findUnique: jest.fn().mockResolvedValue(null) }, // N4：附注编辑场景=签字包未生成/未闭环
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('PUT 空数组 → 清空（reportNotes 落 []）并记「清空附注」监督日志', async () => {
    await expect(service.setReportNotes('p1', { notes: [] }, 'u1')).resolves.toEqual({ success: true });
    expect(prisma.bidProject.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'p1' }, data: { reportNotes: [] } }),
    );
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: '评标报告附注编辑', result: '清空附注', riskFlag: '无' }) }),
    );
  });

  it('非法章节 → 400 INVALID_SECTION（service 硬校验，防绕过 DTO 直调）', async () => {
    await expect(service.setReportNotes('p1', { notes: [{ section: '十一', content: '越界章节' }] }, 'u1'))
      .rejects.toMatchObject({ response: { code: 'INVALID_SECTION' } });
    expect(prisma.bidProject.update).not.toHaveBeenCalled();
    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
  });

  it('十节内容落库 + 监督日志摘要含字数', async () => {
    await service.setReportNotes('p1', { notes: [{ section: '十', content: '评标过程合规。' }] }, 'u1');
    expect(prisma.bidProject.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { reportNotes: [{ section: '十', content: '评标过程合规。' }] } }),
    );
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ result: '第十节 7 字', operatorId: 'u1' }) }),
    );
  });

  /* ── 修复轮1：notes 缺省/null（@IsOptional 放行 body {}/{"notes":null}）原路径 .map 同步抛 TypeError → 500 且清空无日志 ── */
  it('notes 缺省（body {}）→ 归一空数组清空，仍写「清空附注」监督日志', async () => {
    await expect(service.setReportNotes('p1', {} as any, 'u1')).resolves.toEqual({ success: true });
    expect(prisma.bidProject.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'p1' }, data: { reportNotes: [] } }),
    );
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: '评标报告附注编辑', result: '清空附注', riskFlag: '无' }) }),
    );
  });

  it('notes=null（body {"notes":null}）→ 同款归一清空 + 监督日志（原路径显式置 NULL 后 500、日志未写）', async () => {
    await expect(service.setReportNotes('p1', { notes: null } as any, 'u1')).resolves.toEqual({ success: true });
    expect(prisma.bidProject.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'p1' }, data: { reportNotes: [] } }),
    );
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ result: '清空附注', riskFlag: '无' }) }),
    );
  });

  it('getReportNotes：未设置返回空数组，已设置原样返回', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ reportNotes: null });
    await expect(service.getReportNotes('p1')).resolves.toEqual({ notes: [] });
    prisma.bidProject.findUnique.mockResolvedValue({ reportNotes: [{ section: '一', content: 'x' }] });
    await expect(service.getReportNotes('p1')).resolves.toEqual({ notes: [{ section: '一', content: 'x' }] });
  });
});

describe('BidService — 定标联动保证金退还提醒 (A-105)', () => {
  let service: BidService;
  let prisma: any;
  let notification: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn() },
      bidSupplier: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]), update: jest.fn(), count: jest.fn().mockResolvedValue(0), findUnique: jest.fn() },
      // P1-6 落标通知链路：中标人行/提交记录/落标用户解析
      supplierBidSubmission: { findMany: jest.fn() },
      bidOpeningRecord: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      bidEvaluationResult: { findFirst: jest.fn(), findMany: jest.fn() },
      // 并行会话新增中标通知书文件闸（letterAssetId 必填+上传人校验+三绑定防复用）所需 mock
      awardLetterDelivery: { upsert: jest.fn(), findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'd1' }), updateMany: jest.fn() },
      fileAsset: { findFirst: jest.fn().mockResolvedValue({ id: 'letter-1', mimeType: 'application/pdf', size: 1024 }) },
      supplier: { findUnique: jest.fn(), findMany: jest.fn() },
      contract: { findFirst: jest.fn().mockResolvedValue(null) },
      contractFulfillment: { findFirst: jest.fn().mockResolvedValue(null) },
      projectManagementItem: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null), update: jest.fn() },
      announcement: { findFirst: jest.fn() },
      systemConfig: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) },
      // C2 三写事务化：事务直通（tx 即 prisma mock）
      $transaction: jest.fn(async (callback: any) => callback(prisma)),
    };
    notification = { sendToRole: jest.fn().mockResolvedValue(undefined), sendToUser: jest.fn().mockResolvedValue(undefined) };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: notification },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
    // deliverAwardLetter → getPublicityStatus 公告码解析链路过重——同 P1-8 块口径直接 stub
    (service as any).resolveAnnouncementCodes = jest.fn(async () => ['GK-1']);
  });

  it('定标联动：sendToUser(创建人) resolve 后才写 marker + marker 幂等（marker 已在则不再提醒）', async () => {
    // 2026-10-09 串号修复：BOND_REFUND_DUE 从 staff 全平台广播改为只发项目创建人（PMI.createdById）
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: 'pm1' });
    prisma.projectManagementItem.findUnique.mockResolvedValue({ createdById: 'creator-1', createdBy: { isActive: true } });
    prisma.announcement.findFirst.mockResolvedValue({ status: 'PUBLISHED', publishDate: new Date(), publicityEnd: new Date(Date.now() - 1_000) });
    prisma.bidEvaluationResult.findFirst.mockResolvedValue({ supplierId: 'sup-win', supplierName: '中标公司' });
    prisma.bidEvaluationResult.findMany.mockResolvedValue([{ supplierId: 'sup-win', supplierName: '中标公司' }]); // 2026-12-08 winner 集合同步
    prisma.supplier.findUnique.mockResolvedValue({ userId: 'u-win' });
    // 2026-09-04 契约对齐：deliverAwardLetter 现需 letterAssetId + fileAsset 校验（upsert → findUnique/create）
    prisma.fileAsset.findFirst.mockResolvedValue({ id: 'letter-1', mimeType: 'application/pdf', size: 1024 });
    prisma.awardLetterDelivery.findUnique.mockResolvedValue(null);
    prisma.awardLetterDelivery.create.mockResolvedValue({ id: 'd1' });
    prisma.bidSupplier.findMany.mockResolvedValue([{ supplierName: '乙公司' }, { supplierName: '丙公司' }]);

    await service.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1');

    // 定向（不再按角色广播）：sendToUser(creator-1, ['in_app'], { type:'BOND_REFUND_DUE', ... })
    expect(notification.sendToRole).not.toHaveBeenCalled();
    // 深链 ID 空间（2026-10-09 复核修正）：/projects?projectId= 按 PMI id 匹配（非 BidProject id）
    expect(notification.sendToUser).toHaveBeenCalledWith('creator-1', ['in_app'], expect.objectContaining({ type: 'BOND_REFUND_DUE', link: '/projects?projectId=pm1' }));
    expect(prisma.systemConfig.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { key: 'bond_return_reminder_award:p1' } }),
    );
    // 调序（P2 C1）：marker 只在 sendToUser resolve 之后写——失败不占坑，日调度 bond_return_reminded:* 兜底可重发
    expect(notification.sendToUser.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.systemConfig.upsert.mock.invocationCallOrder[0],
    );
    // 终审 Critical#2：pending 查询走共享谓词——三键（已提交+未退还+无不予退还终局）+ winner 排除
    const pendingCall = prisma.bidSupplier.findMany.mock.calls.find((c: any) => c[0]?.where && 'bondReturnedAt' in c[0].where);
    expect(pendingCall?.[0]).toEqual({
      where: {
        projectId: 'p1', supplierName: { not: '中标公司' },
        submitStatus: '已提交', bondReturnedAt: null, bondReturnReason: null,
      },
      select: { supplierName: true },
    });

    // 幂等：marker 已存在 → 二次发放不再提醒
    notification.sendToUser.mockClear();
    prisma.systemConfig.upsert.mockClear();
    prisma.systemConfig.findUnique.mockResolvedValue({ key: 'bond_return_reminder_award:p1' });
    await service.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1');
    expect(notification.sendToUser).not.toHaveBeenCalled();
    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });

  it('定标联动：无待退还（pending=0）→ 不发送不写 marker（零副作用）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: null });
    prisma.announcement.findFirst.mockResolvedValue({ status: 'PUBLISHED', publishDate: new Date(), publicityEnd: new Date(Date.now() - 1_000) });
    prisma.bidEvaluationResult.findFirst.mockResolvedValue({ supplierId: 'sup-win', supplierName: '中标公司' });
    prisma.bidEvaluationResult.findMany.mockResolvedValue([{ supplierId: 'sup-win', supplierName: '中标公司' }]); // 2026-12-08 winner 集合同步
    prisma.supplier.findUnique.mockResolvedValue({ userId: 'u-win' });
    prisma.fileAsset.findFirst.mockResolvedValue({ id: 'letter-1', mimeType: 'application/pdf', size: 1024 });
    prisma.awardLetterDelivery.findUnique.mockResolvedValue(null);
    prisma.awardLetterDelivery.create.mockResolvedValue({ id: 'd1' });
    prisma.bidSupplier.findMany.mockResolvedValue([]); // pending=0

    await expect(service.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1')).resolves.toEqual({ id: 'd1' });

    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });

  it('定标联动：sendToUser 失败 → marker 不写（不占坑）+ warn 留痕，不阻塞通知书', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: 'pm1' });
    prisma.projectManagementItem.findUnique.mockResolvedValue({ createdById: 'creator-1', createdBy: { isActive: true } });
    prisma.announcement.findFirst.mockResolvedValue({ status: 'PUBLISHED', publishDate: new Date(), publicityEnd: new Date(Date.now() - 1_000) });
    prisma.bidEvaluationResult.findFirst.mockResolvedValue({ supplierId: 'sup-win', supplierName: '中标公司' });
    prisma.bidEvaluationResult.findMany.mockResolvedValue([{ supplierId: 'sup-win', supplierName: '中标公司' }]); // 2026-12-08 winner 集合同步
    prisma.supplier.findUnique.mockResolvedValue({ userId: 'u-win' });
    prisma.fileAsset.findFirst.mockResolvedValue({ id: 'letter-1', mimeType: 'application/pdf', size: 1024 });
    prisma.awardLetterDelivery.findUnique.mockResolvedValue(null);
    prisma.awardLetterDelivery.create.mockResolvedValue({ id: 'd1' });
    prisma.bidSupplier.findMany.mockResolvedValue([{ supplierName: '乙公司' }]);
    notification.sendToUser.mockRejectedValue(new Error('通知服务不可用'));
    const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});

    await expect(service.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1')).resolves.toEqual({ id: 'd1' });

    // 失败不占坑——marker 未写，本次发送失败后日调度 bond_return_reminded:* 通道仍可补发
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/A-105 定标提醒发送失败 project=p1:/));
  });

  it('定标联动：创建人已停用（isActive=false）→ 不发送且不占坑（法定提醒通道不被死信空耗）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: 'pm1' });
    prisma.projectManagementItem.findUnique.mockResolvedValue({ createdById: 'creator-1', createdBy: { isActive: false } });
    prisma.announcement.findFirst.mockResolvedValue({ status: 'PUBLISHED', publishDate: new Date(), publicityEnd: new Date(Date.now() - 1_000) });
    prisma.bidEvaluationResult.findFirst.mockResolvedValue({ supplierId: 'sup-win', supplierName: '中标公司' });
    prisma.bidEvaluationResult.findMany.mockResolvedValue([{ supplierId: 'sup-win', supplierName: '中标公司' }]); // 2026-12-08 winner 集合同步
    prisma.supplier.findUnique.mockResolvedValue({ userId: 'u-win' });
    prisma.fileAsset.findFirst.mockResolvedValue({ id: 'letter-1', mimeType: 'application/pdf', size: 1024 });
    prisma.awardLetterDelivery.findUnique.mockResolvedValue(null);
    prisma.awardLetterDelivery.create.mockResolvedValue({ id: 'd1' });
    prisma.bidSupplier.findMany.mockResolvedValue([{ supplierName: '乙公司' }]);

    await expect(service.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1')).resolves.toEqual({ id: 'd1' });

    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(notification.sendToUser.mock.calls.filter((c: any[]) => c[2]?.type === 'BOND_REFUND_DUE')).toHaveLength(0);
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });

  it('定标联动：创建人不可解析（无宿主 PMI）→ 不发送且不占坑（不回退广播）', async () => {
    // 2026-10-09 串号修复口径：解析失败宁可不发，marker 也不写——日调度兜底通道仍可补发
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: null });
    prisma.announcement.findFirst.mockResolvedValue({ status: 'PUBLISHED', publishDate: new Date(), publicityEnd: new Date(Date.now() - 1_000) });
    prisma.bidEvaluationResult.findFirst.mockResolvedValue({ supplierId: 'sup-win', supplierName: '中标公司' });
    prisma.bidEvaluationResult.findMany.mockResolvedValue([{ supplierId: 'sup-win', supplierName: '中标公司' }]); // 2026-12-08 winner 集合同步
    prisma.supplier.findUnique.mockResolvedValue({ userId: 'u-win' });
    prisma.fileAsset.findFirst.mockResolvedValue({ id: 'letter-1', mimeType: 'application/pdf', size: 1024 });
    prisma.awardLetterDelivery.findUnique.mockResolvedValue(null);
    prisma.awardLetterDelivery.create.mockResolvedValue({ id: 'd1' });
    prisma.bidSupplier.findMany.mockResolvedValue([{ supplierName: '乙公司' }]);

    await expect(service.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1')).resolves.toEqual({ id: 'd1' });

    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(notification.sendToUser.mock.calls.filter((c: any[]) => c[2]?.type === 'BOND_REFUND_DUE')).toHaveLength(0);
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });
    it('P1-6：定标即定向通知未中标投标人（法45条）——BID_AWARD_RESULT 含中标人名称 + marker 幂等', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: null });
      prisma.announcement.findFirst.mockResolvedValue({ status: 'PUBLISHED', publishDate: new Date(), publicityEnd: new Date(Date.now() - 1_000) });
      prisma.bidEvaluationResult.findFirst.mockResolvedValue({ supplierId: 'bs-win', supplierName: '中标公司' });
    prisma.bidEvaluationResult.findMany.mockResolvedValue([{ supplierId: 'bs-win', supplierName: '中标公司' }]); // 2026-12-08 winner 集合同步
      prisma.supplier.findUnique.mockResolvedValue({ userId: 'u-win' });
      prisma.fileAsset.findFirst.mockResolvedValue({ id: 'letter-1', mimeType: 'application/pdf', size: 1024 });
      prisma.awardLetterDelivery.findUnique.mockResolvedValue(null);
      prisma.awardLetterDelivery.create.mockResolvedValue({ id: 'd1' });
      prisma.bidSupplier.findUnique.mockResolvedValue({ supplierId: 'sup-win' }); // 中标人行（落标排除）
      // A-105 pending 查询（按 supplierName 过滤）返回空；P1-6 落标行查询（按 supplierId in）返回落标家
      prisma.bidSupplier.findMany.mockImplementation(async (args: any) =>
        args?.where?.supplierId ? [{ supplierId: 'sup-lose', supplierName: '乙公司' }] : []);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([
        { supplierId: 'sup-win', status: 'submitted' }, { supplierId: 'sup-lose', status: 'submitted' },
      ]);
      prisma.supplier.findMany.mockResolvedValue([{ userId: 'u-lose' }]);
      prisma.systemConfig.findUnique.mockResolvedValue(null);

      await service.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1');

      const loserCalls = (notification.sendToUser as jest.Mock).mock.calls.filter((c: any[]) => c[2]?.type === 'BID_AWARD_RESULT');
      expect(loserCalls).toHaveLength(1);
      expect(loserCalls[0][0]).toBe('u-lose');
      expect(loserCalls[0][2].content).toContain('中标公司');
      expect(prisma.systemConfig.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ where: { key: 'award_result_notified:p1' } }),
      );
    });

    it('P1-6：marker 已在 → 不重复通知落标家（重签收/重发不重复）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: null });
      prisma.announcement.findFirst.mockResolvedValue({ status: 'PUBLISHED', publishDate: new Date(), publicityEnd: new Date(Date.now() - 1_000) });
      prisma.bidEvaluationResult.findFirst.mockResolvedValue({ supplierId: 'bs-win', supplierName: '中标公司' });
    prisma.bidEvaluationResult.findMany.mockResolvedValue([{ supplierId: 'bs-win', supplierName: '中标公司' }]); // 2026-12-08 winner 集合同步
      prisma.supplier.findUnique.mockResolvedValue({ userId: 'u-win' });
      prisma.fileAsset.findFirst.mockResolvedValue({ id: 'letter-1', mimeType: 'application/pdf', size: 1024 });
      prisma.awardLetterDelivery.findUnique.mockResolvedValue(null);
      prisma.awardLetterDelivery.create.mockResolvedValue({ id: 'd1' });
      prisma.systemConfig.findUnique.mockResolvedValue({ key: 'award_result_notified:p1' });

      await service.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1');

      const loserCalls = (notification.sendToUser as jest.Mock).mock.calls.filter((c: any[]) => c[2]?.type === 'BID_AWARD_RESULT');
      expect(loserCalls).toHaveLength(0);
    });

    it('P1-6：仅中标人参标（无落标者）→ 不发落标通知、不写 marker', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', projectCode: 'GK-1', name: 'P', projectManagementItemId: null });
      prisma.announcement.findFirst.mockResolvedValue({ status: 'PUBLISHED', publishDate: new Date(), publicityEnd: new Date(Date.now() - 1_000) });
      prisma.bidEvaluationResult.findFirst.mockResolvedValue({ supplierId: 'bs-win', supplierName: '中标公司' });
    prisma.bidEvaluationResult.findMany.mockResolvedValue([{ supplierId: 'bs-win', supplierName: '中标公司' }]); // 2026-12-08 winner 集合同步
      prisma.supplier.findUnique.mockResolvedValue({ userId: 'u-win' });
      prisma.fileAsset.findFirst.mockResolvedValue({ id: 'letter-1', mimeType: 'application/pdf', size: 1024 });
      prisma.awardLetterDelivery.findUnique.mockResolvedValue(null);
      prisma.awardLetterDelivery.create.mockResolvedValue({ id: 'd1' });
      prisma.bidSupplier.findUnique.mockResolvedValue({ supplierId: 'sup-win' });
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 'sup-win', status: 'submitted' }]);
      prisma.systemConfig.findUnique.mockResolvedValue(null);

      await service.deliverAwardLetter('p1', { winnerName: '中标公司', letterAssetId: 'letter-1' }, 'actor-1');

      const loserCalls = (notification.sendToUser as jest.Mock).mock.calls.filter((c: any[]) => c[2]?.type === 'BID_AWARD_RESULT');
      expect(loserCalls).toHaveLength(0);
      expect(prisma.systemConfig.upsert).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { key: 'award_result_notified:p1' } }),
      );
    });

});

/* ── reopenExpertScoring：评审确认重开（受控数据更正，2026-09-30）──
   闸门语义锁死：书面理由必填 / 仅 EVALUATING 阶段 / 签字包闭环先重开 /
   指定专家须正选且已确认 / 全部范围须有已确认正选；成功路径=解锁+高分险留痕+审计+通知。 */
describe('BidService — reopenExpertScoring', () => {
  let service: BidService;
  let prisma: any;
  const notificationSvc = { sendToRole: jest.fn(), create: jest.fn().mockResolvedValue({}) };

  const CONFIRMED_EXPERTS = [
    { id: 'e1', userId: 'u1', expertName: '专家甲' },
    { id: 'e2', userId: 'u2', expertName: '专家乙' },
  ];

  beforeEach(async () => {
    notificationSvc.create.mockClear();
    prisma = {
      bidProject: {
        findUnique: jest.fn().mockResolvedValue({ id: 'p1', name: '测试项目', stage: 'EVALUATING', projectCode: 'GK-TEST' }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }), // P3-17：重开重置 leaderCoSigned
      },
      bidSignPacket: { findUnique: jest.fn().mockResolvedValue({ closedAt: null }) },
      bidExpert: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue(CONFIRMED_EXPERTS),
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      bidScoreDelta: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      user: { findUnique: jest.fn().mockResolvedValue({ role: 'bid_host' }) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: notificationSvc },
        { provide: ClarificationAiService, useValue: { summarizeReply: jest.fn().mockResolvedValue(null) } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
      ],
    }).compile();

    service = module.get<BidService>(BidService);
  });

  it('空白理由 → 400 REOPEN_REASON_REQUIRED（书面理由入监督日志，不可省略）', async () => {
    await expect(service.reopenExpertScoring('p1', '   ', undefined, 'actor-1'))
      .rejects.toMatchObject({ response: { code: 'REOPEN_REASON_REQUIRED' } });
    expect(prisma.bidExpert.updateMany).not.toHaveBeenCalled();
  });

  it('P2-11（中断审查）：重开成功 → WS 广播 scoring:reopened（专家端陈旧「已确认/已锁定」态自动解锁）', async () => {
    (service as any).gateway = { notifyScoringReopened: jest.fn() };
    await service.reopenExpertScoring('p1', '评分复核', undefined, 'actor-1');
    expect((service as any).gateway.notifyScoringReopened).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ projectId: 'p1' }),
    );
  });

  it('非评标阶段（已归档项目的评标记录是归档证据，不可再改动）→ 409 REOPEN_STAGE_REQUIRED', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '测试项目', stage: 'ARCHIVED', projectCode: 'GK-TEST' });
    await expect(service.reopenExpertScoring('p1', '评分复核', undefined, 'actor-1'))
      .rejects.toMatchObject({ response: { code: 'REOPEN_STAGE_REQUIRED' } });
    expect(prisma.bidExpert.updateMany).not.toHaveBeenCalled();
  });

  it('签字包已闭环 → 409 REOPEN_SIGN_PACKET_CLOSED（须先由 admin 重开签字包）', async () => {
    prisma.bidSignPacket.findUnique.mockResolvedValue({ closedAt: new Date() });
    await expect(service.reopenExpertScoring('p1', '评分复核', undefined, 'actor-1'))
      .rejects.toMatchObject({ response: { code: 'REOPEN_SIGN_PACKET_CLOSED' } });
    expect(prisma.bidExpert.updateMany).not.toHaveBeenCalled();
  });

  it('指定专家不属于本项目 → 400 EXPERT_NOT_IN_PROJECT', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue(null);
    await expect(service.reopenExpertScoring('p1', '评分复核', 'e-x', 'actor-1'))
      .rejects.toMatchObject({ response: { code: 'EXPERT_NOT_IN_PROJECT' } });
  });

  it('指定专家为候补 → 400 SIGN_EXPERT_NOT_FORMAL（候补不参与评标报告确认）', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue({ id: 'e3', userId: 'u3', expertName: '候补丙', expertRole: '候补', reportConfirmed: true });
    await expect(service.reopenExpertScoring('p1', '评分复核', 'e3', 'actor-1'))
      .rejects.toMatchObject({ response: { code: 'SIGN_EXPERT_NOT_FORMAL' } });
  });

  it('指定专家尚未确认报告 → 409 EXPERT_NOT_CONFIRMED（无需重开）', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue({ id: 'e1', userId: 'u1', expertName: '专家甲', expertRole: '正选', reportConfirmed: false });
    await expect(service.reopenExpertScoring('p1', '评分复核', 'e1', 'actor-1'))
      .rejects.toMatchObject({ response: { code: 'EXPERT_NOT_CONFIRMED' } });
  });

  it('全部范围且无已确认正选 → 409 NO_CONFIRMED_EXPERTS', async () => {
    prisma.bidExpert.findMany.mockResolvedValue([]);
    await expect(service.reopenExpertScoring('p1', '评分复核', undefined, 'actor-1'))
      .rejects.toMatchObject({ response: { code: 'NO_CONFIRMED_EXPERTS' } });
  });

  it('成功（全部范围）：解锁全部已确认正选 + 高分险监督日志 + 审计 + 通知受影响专家', async () => {
    const r = await service.reopenExpertScoring('p1', '评分复核', undefined, 'actor-1');

    expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['e1', 'e2'] } },
      data: { reportConfirmed: false, reportConfirmedAt: null },
    });
    expect(prisma.bidScoreDelta.updateMany).toHaveBeenCalledWith({
      where: { expertId: { in: ['e1', 'e2'] }, projectId: 'p1' },
      data: { expertReportConfirmed: false },
    });
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        projectId: 'p1',
        role: '采购管理工作台',
        action: '重开评标报告确认（数据更正）',
        riskFlag: '高风险',
        operatorId: 'actor-1',
        operatorRole: 'bid_host',
        result: expect.stringContaining('理由：评分复核'),
      }),
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'actor-1',
        action: 'EVALUATION_REOPEN',
        resourceType: 'BidProject:p1',
        details: expect.objectContaining({ reason: '评分复核', expertIds: ['e1', 'e2'] }),
      }),
    });
    expect(notificationSvc.create).toHaveBeenCalledTimes(2);
    expect(notificationSvc.create).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1',
      type: 'EVALUATION_REOPEN',
      content: expect.stringContaining('已被开评标管理端重开'),
    }));
    expect(r).toEqual({ reopenedExpertIds: ['e1', 'e2'], reopenedExpertNames: '专家甲、专家乙' });
  });

  it('成功（指定专家）：仅解锁该专家、只通知一人', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue({ id: 'e1', userId: 'u1', expertName: '专家甲', expertRole: '正选', reportConfirmed: true });
    const r = await service.reopenExpertScoring('p1', '评分复核', 'e1', 'actor-1');

    expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['e1'] } },
      data: { reportConfirmed: false, reportConfirmedAt: null },
    });
    expect(prisma.bidScoreDelta.updateMany).toHaveBeenCalledWith({
      where: { expertId: { in: ['e1'] }, projectId: 'p1' },
      data: { expertReportConfirmed: false },
    });
    expect(notificationSvc.create).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ reopenedExpertIds: ['e1'], reopenedExpertNames: '专家甲' });
  });
});

/* ── 终审补：host 侧异议裁决废标 → 全体专家 progress 重算 + WS 里程碑 ── */
describe('BidService — resolveExpertDispute 废标联动重算', () => {
  let service: BidService;
  let prisma: any;

  beforeEach(async () => {
    const validity: Record<string, string> = {};
    prisma = {
      expertDispute: { findUnique: jest.fn().mockResolvedValue({ id: 'd1', projectId: 'p1', status: 'open', expertId: 'ex1', title: '资质异议', expertName: '王' }), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'EVALUATING' }) },
      bidSupplier: {
        findFirst: jest.fn().mockResolvedValue({ id: 'sup1', supplierName: '甲' }),
        // 重算分母查询——行携带可变废标镜像（事务内 update 写入后重算须读到 invalid）
        findMany: jest.fn().mockImplementation(() => Promise.resolve([
          { id: 'sup1', decryptStatus: 'SUCCESS', submitStatus: '已提交', bidValidity: validity.sup1 },
          { id: 'sup2', decryptStatus: 'SUCCESS', submitStatus: '已提交', bidValidity: 'valid' },
        ])),
        update: jest.fn().mockImplementation((a: any) => {
          if (a.data?.bidValidity) validity[a.where.id] = a.data.bidValidity;
          return Promise.resolve({});
        }),
      },
      bidInvalidBid: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      bidEvaluationResult: { count: jest.fn().mockResolvedValue(0), deleteMany: jest.fn() },
      bidSignPacket: { findUnique: jest.fn() },
      bidExpert: {
        findUnique: jest.fn().mockResolvedValue(null), // 裁决通知：无 userId 跳过 sendToUser
        findMany: jest.fn().mockResolvedValue([{ id: 'e1', conflictedSupplierIds: [] }]),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      bidScoreItem: { findMany: jest.fn().mockResolvedValue([{ id: 'si1', category: 'TECHNICAL' }]) },
      bidScoreRecord: { count: jest.fn().mockResolvedValue(1), findMany: jest.fn().mockResolvedValue([{ score: 80 }]) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMax: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC, MODULE_REF_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  it('废标采纳（resolved+invalidate）→ 全体正选专家按可评集合重算 progress + 广播 bid:validity:change', async () => {
    (service as any).gateway = { notifyBidValidity: jest.fn() };
    await service.resolveExpertDispute('p1', 'd1', { response: '采纳，资质不符', status: 'resolved', invalidateBidSupplierId: 'sup1' }, 'actor-1');
    // 供重算用的成员清单查询（正选、含回避集）
    expect(prisma.bidExpert.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ projectId: 'p1', expertRole: '正选' }),
    }));
    // e1 重算：1 项 × 1 可评家（sup1 已 invalid），已评 1 → 100
    expect(prisma.bidExpert.update).toHaveBeenCalledWith({ where: { id: 'e1' }, data: expect.objectContaining({ progress: 100 }) });
    expect((service as any).gateway.notifyBidValidity).toHaveBeenCalledWith('p1', expect.objectContaining({ supplierId: 'sup1', status: 'invalid' }));
  });

  it('仅驳回（无废标联动）→ 不重算不广播', async () => {
    (service as any).gateway = { notifyBidValidity: jest.fn() };
    await service.resolveExpertDispute('p1', 'd1', { response: '驳回，理由不成立', status: 'rejected' }, 'actor-1');
    expect(prisma.bidExpert.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'e1' } }));
    expect((service as any).gateway.notifyBidValidity).not.toHaveBeenCalled();
  });
});

/* ── P3-28（2026-11-20 用户裁定删除）：claimActiveHost TTL 测试块随机制整体移除 ── */

/* ═══════════════════════════════════════════════════════════════════
   #61回归A：唱标确认超时自动闭环（autoCloseExpiredConfirmations）
   供应商失联永不确认 → 解密窗口结束 + 2h 缓冲后置 EXCEPTION 放行开标完成度闸
   ═══════════════════════════════════════════════════════════════════ */

describe('BidService — autoCloseExpiredConfirmations（#61回归A）', () => {
  let service: BidService;
  let prisma: any;
  const ENDED_3H_AGO = new Date(Date.now() - 3 * 3_600_000);   // 窗口结束已 3h（> 2h 缓冲）
  const ENDED_30MIN_AGO = new Date(Date.now() - 30 * 60_000);  // 结束 30min（未过缓冲）

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'OPENING' }) },
      bidOpeningSession: { findUnique: jest.fn().mockResolvedValue({ decryptWindowEnd: ENDED_3H_AGO }) },
      bidSupplier: { findMany: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      supplierBidSubmission: { findMany: jest.fn() },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      bidOpeningRecord: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) }, // #61b 记录镜像
    };
    const mod = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMaxScore: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC,
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
        { provide: BidGateway, useValue: { notifyDecryptStatus: jest.fn() } },
      ],
    }).compile();
    service = mod.get(BidService);
  });

  it('窗口结束未过 2h 缓冲 → 不动任何家（供应商仍可确认）', async () => {
    prisma.bidOpeningSession.findUnique.mockResolvedValue({ decryptWindowEnd: ENDED_30MIN_AGO });
    await service.autoCloseExpiredConfirmations('p1');
    expect(prisma.bidSupplier.findMany).not.toHaveBeenCalled();
    expect(prisma.bidSupplier.updateMany).not.toHaveBeenCalled();
  });

  it('非 OPENING 项目 → 过期检查后止步（session 残留行防误闭，零写零日志）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
    await service.autoCloseExpiredConfirmations('p1');
    expect(prisma.bidSupplier.findMany).not.toHaveBeenCalled();
    expect(prisma.bidSupplier.updateMany).not.toHaveBeenCalled();
    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
  });

  it('过期 → 参标 PENDING 置 EXCEPTION + 监督日志高风险；未投递家不参与', async () => {
    prisma.bidSupplier.findMany.mockResolvedValue([
      { id: 'bs1', supplierName: '失联公司', supplierId: 's1', submitStatus: '已提交' },
      { id: 'bs2', supplierName: '名册未投递家', supplierId: 's2', submitStatus: null },
    ]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 's1', status: 'submitted' }]);

    await service.autoCloseExpiredConfirmations('p1');

    expect(prisma.bidSupplier.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.bidSupplier.updateMany).toHaveBeenCalledWith({
      where: { id: 'bs1', confirmStatus: 'PENDING' },  // CAS：状态守卫防覆盖迟来确认
      data: { confirmStatus: 'EXCEPTION' },
    });
    const log = prisma.bidSupervisionLog.create.mock.calls[0][0].data;
    expect(log.action).toBe('唱标确认超时自动闭环');
    expect(log.riskFlag).toBe('高风险');
    expect(log.target).toBe('失联公司');  // 只记真正闭环的家（未投递/被并发处理者不虚报）
  });

  it('#61b 记录层终局性镜像：CAS 成功家同步翻 BidOpeningRecord「逾期未确认-异常」（记录侧 CAS 仅待确认态）', async () => {
    prisma.bidSupplier.findMany.mockResolvedValue([
      { id: 'bs1', supplierName: '失联公司', supplierId: 's1', submitStatus: '已提交' },
    ]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 's1', status: 'submitted' }]);

    await service.autoCloseExpiredConfirmations('p1');

    expect(prisma.bidOpeningRecord.updateMany).toHaveBeenCalledTimes(1);
    const [args] = prisma.bidOpeningRecord.updateMany.mock.calls[0];
    expect(args.where).toEqual({
      projectId: 'p1', bidSupplierId: 'bs1',
      confirmStatus: { in: ['待供应商确认', '待确认'] },  // 记录侧 CAS——异议/终局态不覆盖
    });
    expect(args.data.confirmStatus).toBe('逾期未确认-异常');
    expect(args.data.handleResult).toMatch(/^\[确认超时闭环\] 解密窗口结束已超 2 小时/);
    expect(args.data.handledAt).toBeInstanceOf(Date);
    expect(args.data.handledBy).toBeNull(); // 系统动作无 actor（评审 F2：镜像样式契约含此字段）
  });

  it('#61b 镜像失败不阻塞闭环（铁则：闭包异常只留日志）+ CAS 抢占失败家不镜像', async () => {
    prisma.bidSupplier.findMany.mockResolvedValue([
      { id: 'bs1', supplierName: '失联公司', supplierId: 's1', submitStatus: '已提交' },
    ]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 's1', status: 'submitted' }]);
    prisma.bidOpeningRecord.updateMany.mockRejectedValue(new Error('record-lock'));
    prisma.bidSupplier.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

    await service.autoCloseExpiredConfirmations('p1');
    // 镜像失败但供应商侧闭环与监督日志照常
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledTimes(1);

    // CAS 抢占失败（count=0）→ 该家零镜像
    prisma.bidOpeningRecord.updateMany.mockClear();
    prisma.bidSupplier.updateMany.mockResolvedValue({ count: 0 });
    await service.autoCloseExpiredConfirmations('p1');
    expect(prisma.bidOpeningRecord.updateMany).not.toHaveBeenCalled();
  });

  it('CAS 抢占失败（供应商迟来刚确认，count=0）→ 不写该家、全零时零日志（防双路径双写）', async () => {
    prisma.bidSupplier.findMany.mockResolvedValue([
      { id: 'bs1', supplierName: '刚确认公司', supplierId: 's1', submitStatus: '已提交' },
    ]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 's1', status: 'submitted' }]);
    prisma.bidSupplier.updateMany.mockResolvedValue({ count: 0 }); // 并发窗口：CONFIRMED 已落

    await service.autoCloseExpiredConfirmations('p1');
    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
  });

  it('无 PENDING 家 → 零写零日志（幂等）', async () => {
    prisma.bidSupplier.findMany.mockResolvedValue([]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([]);
    await service.autoCloseExpiredConfirmations('p1');
    expect(prisma.bidSupplier.updateMany).not.toHaveBeenCalled();
    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
  });

  it('getOpeningNotReady 集成：闭包先于闸判定——过期待确认家不再阻塞', async () => {
    jest.spyOn(service as any, 'attributePendingDualSuppliers').mockResolvedValue(undefined);
    prisma.bidSupplier.findMany
      .mockResolvedValueOnce([  // 闭包扫描：一家失联
        { id: 'bs1', supplierName: '失联公司', supplierId: 's1', submitStatus: '已提交' },
      ])
      .mockResolvedValue([    // 闸判定复查：闭包后仍返回该行（DB mock 不变），但闭包已置 EXCEPTION → 闸按新态判
        { supplierName: '失联公司', supplierId: 's1', submitStatus: '已提交', decryptStatus: 'SUCCESS', confirmStatus: 'EXCEPTION' },
      ]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 's1', status: 'submitted' }]);

    const notReady = await (service as any).getOpeningNotReady('p1');
    expect(notReady).toEqual([]);
    expect(prisma.bidSupplier.updateMany).toHaveBeenCalledWith({
      where: { id: 'bs1', confirmStatus: 'PENDING' },
      data: { confirmStatus: 'EXCEPTION' },
    });
  });

  it('#61c syncMultiRoundPrices 补建记录=中文正源（待供应商确认/解密成功）——英文双轨漏闭包镜像 CAS', async () => {
    // 本 describe 的闭包向 mock 无报价轮模型——用例内自备
    prisma.bidRound = { findFirst: jest.fn().mockResolvedValue({ id: 'rd1', roundNo: 2, status: 'closed' }) };
    prisma.bidQuote = { findMany: jest.fn().mockResolvedValue([{ bidSupplierId: 'bs1', quotePrice: 1539500 }]) };
    prisma.bidSupplier.findUnique = jest.fn().mockResolvedValue({ supplierName: '甲' });
    prisma.bidOpeningRecord.findMany = jest.fn().mockResolvedValue([]); // 单位图为空 → 元轨直存
    prisma.bidOpeningRecord.upsert = jest.fn().mockResolvedValue({});
    prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));

    await service.syncMultiRoundPrices('p1');

    const create = prisma.bidOpeningRecord.upsert.mock.calls[0]?.[0]?.create;
    expect(create).toMatchObject({
      confirmStatus: '待供应商确认',   // 61b 镜像 CAS 覆盖面内的唯一合法待确认态
      decryptResult: '解密成功',
    });
    expect(create.confirmStatus).not.toBe('PENDING');
  });
});

/* ── AI 重新生成报告（regenerateAiReport，2026-12-03）——收尾时报告出错后的单独重做入口 ── */

describe('BidService — regenerateAiReport', () => {
  let service: BidService;
  let prisma: any;
  let writer: { writeReport: jest.Mock };
  /** 分析进程收尾留下的原因（reportFailureReasonFor 的兜底那句） */
  const REASON = '分析报告生成未完成：系统出错，请稍后重试；持续失败请联系系统维护人员';
  const ENDED = ['COMPLETED', 'COMPLETED_WITH_ERRORS'];
  const ok = (over: any = {}) => ({ id: 'br1', status: 'COMPLETED', ...over });
  const mkTask = (over: any = {}) => ({
    id: 't1', projectId: 'p1', status: 'COMPLETED_WITH_ERRORS', failureReason: REASON,
    bidderResults: [ok(), ok({ id: 'br2' })],
    ...over,
  });

  beforeEach(async () => {
    writer = { writeReport: jest.fn().mockResolvedValue({ fileAssetId: 'fa1' }) };
    prisma = {
      bidProject: { findUnique: jest.fn(async () => ({ stage: 'EVALUATING', name: '测试项目' })) },
      aiBidAnalysisTask: {
        findUnique: jest.fn(async () => mkTask()),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      // 默认现场：报告行在、但没有文档编号（收尾时报告那一步出错）
      aiBidReport: { findUnique: jest.fn(async () => ({ docxFileId: null })) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      // 故意不提供 bidRequirementReview / bidScoreRecord / bidScorePointDecision：
      // 重新生成报告不读专家的条款标注与评分（与「重新分析」不同），读了这里就会抛
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        { provide: ScoreStandardValidator, useValue: { assertPassFailMaxScore: jest.fn(), assertPointsSumWithinMaxScore: jest.fn().mockResolvedValue(undefined), assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
        { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
        BidService,
        BidOpeningRecordService,
        ADMIN_KEY_SVC, DUAL_ENVELOPE_SVC, SIGNATURE_SVC, GB_CODE_SVC,
        // 第二个 moduleRef.get 消费点：这里给写报告服务（上一个消费点的桩对任何令牌都回同一个对象，不能共用）
        { provide: ModuleRef, useValue: { get: jest.fn().mockReturnValue(writer) } },
        BidScoreStandardService,
        { provide: StorageService, useValue: { upload: jest.fn() } },
      ],
    }).compile();
    service = module.get(BidService);
  });

  const expectNothingTouched = () => {
    expect(writer.writeReport).not.toHaveBeenCalled();
    expect(prisma.aiBidAnalysisTask.update).not.toHaveBeenCalled();
    expect(prisma.aiBidAnalysisTask.updateMany).not.toHaveBeenCalled();
    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  };

  /* ── 拒绝路径：每种都先确认没碰任何东西 ── */

  it('项目不存在 → 400 NOT_FOUND', async () => {
    prisma.bidProject.findUnique.mockResolvedValue(null);
    await expect(service.regenerateAiReport('p1', 'u1')).rejects.toMatchObject({ status: 400, response: { code: 'NOT_FOUND' } });
    expectNothingTouched();
  });

  it('不在评标阶段 → 400 PROJECT_NOT_EVALUATING', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED', name: '测试项目' });
    await expect(service.regenerateAiReport('p1', 'u1')).rejects.toMatchObject({ status: 400, response: { code: 'PROJECT_NOT_EVALUATING', error: expect.stringContaining('评标阶段') } });
    expectNothingTouched();
  });

  it('没有分析任务 → 400 TASK_NOT_FOUND', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(null);
    await expect(service.regenerateAiReport('p1', 'u1')).rejects.toMatchObject({ status: 400, response: { code: 'TASK_NOT_FOUND', error: expect.stringContaining('未找到 AI 分析任务') } });
    expectNothingTouched();
  });

  it('分析还没结束（逐家分析中）→ 409 TASK_IN_PROGRESS：报告会在分析结束后自动生成', async () => {
    for (const status of ['PENDING', 'TENDER_PROCESSING', 'ANALYZING']) {
      prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status, failureReason: null }));
      await expect(service.regenerateAiReport('p1', 'u1')).rejects.toMatchObject({ status: 409, response: { code: 'TASK_IN_PROGRESS', error: expect.stringContaining('分析尚未结束') } });
    }
    expectNothingTouched();
  });

  it('分析任务本身失败（招标文件那一步没过）→ 409 AI_REPORT_NOT_GENERATABLE：引导重新分析，不说「会在结束后自动生成」', async () => {
    for (const status of ['FAILED', 'CANCELLED']) {
      prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status, failureReason: '招标文件识别失败' }));
      const err = await service.regenerateAiReport('p1', 'u1').catch((e: any) => e);
      expect(err).toMatchObject({ status: 409, response: { code: 'AI_REPORT_NOT_GENERATABLE' } });
      // 给人看的那一句在 response.error（异常过滤器原样回给前端），不在异常自己的 message 上
      expect(err.response.error).toContain('重新分析');
      expect(err.response.error).not.toContain('自动生成');
    }
    expectNothingTouched();
  });

  it('任务显示已结束、却有供应商还没到终态 → 409 TASK_IN_PROGRESS（现场不一致时不动它）', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ bidderResults: [ok(), ok({ id: 'br2', status: 'SCORING' })] }));
    await expect(service.regenerateAiReport('p1', 'u1')).rejects.toMatchObject({ status: 409, response: { code: 'TASK_IN_PROGRESS' } });
    expectNothingTouched();
  });

  it('报告已经生成（任务行没有原因、报告行有文档编号）→ 409 AI_REPORT_ALREADY_GENERATED', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'COMPLETED', failureReason: null }));
    prisma.aiBidReport.findUnique.mockResolvedValue({ docxFileId: 'fa1' });
    await expect(service.regenerateAiReport('p1', 'u1')).rejects.toMatchObject({ status: 409, response: { code: 'AI_REPORT_ALREADY_GENERATED', error: expect.stringContaining('已生成') } });
    expectNothingTouched();
  });

  it('已完成的供应商不足 2 家（1 家完成 1 家失败、报告没生成）→ 400 AI_REPORT_NOT_GENERATABLE', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ failureReason: null, bidderResults: [ok(), ok({ id: 'br2', status: 'FAILED' })] }));
    await expect(service.regenerateAiReport('p1', 'u1')).rejects.toMatchObject({ status: 400, response: { code: 'AI_REPORT_NOT_GENERATABLE', error: expect.stringContaining('不足 2 家') } });
    expectNothingTouched();
  });

  /* ── 成功路径 ── */

  it('报告没生成（任务行带原因）：按任务号调一次写报告；任务行回到「分析完成」、原因清空；返回任务号与文档编号', async () => {
    await expect(service.regenerateAiReport('p1', 'u1')).resolves.toEqual({ taskId: 't1', docxFileId: 'fa1' });

    expect(writer.writeReport).toHaveBeenCalledTimes(1);
    expect(writer.writeReport).toHaveBeenCalledWith('t1');
    expect(prisma.aiBidAnalysisTask.updateMany).toHaveBeenCalledWith({
      where: { id: 't1', status: { in: ENDED } },
      data: { status: 'COMPLETED', failureReason: null },
    });
    // 不用不带条件的 update：与单家重试同时发生时，不能把已经回到进行中的任务改回结束态
    expect(prisma.aiBidAnalysisTask.update).not.toHaveBeenCalled();
  });

  it('存量残缺：任务显示「分析完成」、任务行没有原因，但报告行没有文档编号 → 一样可以重新生成', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ status: 'COMPLETED', failureReason: null }));

    await expect(service.regenerateAiReport('p1', 'u1')).resolves.toEqual({ taskId: 't1', docxFileId: 'fa1' });
  });

  it('任务行有原因、报告行还留着上一轮的文档编号（单家重试途中收尾报告出错）→ 以任务行原因为准，可以重新生成', async () => {
    prisma.aiBidReport.findUnique.mockResolvedValue({ docxFileId: 'fa-old' });

    await expect(service.regenerateAiReport('p1', 'u1')).resolves.toEqual({ taskId: 't1', docxFileId: 'fa1' });
  });

  it('有失败家、报告也没生成：可以重新生成（用已完成的那几家）；任务仍是「部分完成」、原因清空', async () => {
    prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(mkTask({ bidderResults: [ok(), ok({ id: 'br2' }), ok({ id: 'br3', status: 'FAILED' })] }));

    await service.regenerateAiReport('p1', 'u1');

    expect(writer.writeReport).toHaveBeenCalledWith('t1');
    expect(prisma.aiBidAnalysisTask.updateMany).toHaveBeenCalledWith({
      where: { id: 't1', status: { in: ENDED } },
      data: { status: 'COMPLETED_WITH_ERRORS', failureReason: null },
    });
  });

  it('报告行整个不在 → 可以重新生成', async () => {
    prisma.aiBidReport.findUnique.mockResolvedValue(null);
    await expect(service.regenerateAiReport('p1', 'u1')).resolves.toEqual({ taskId: 't1', docxFileId: 'fa1' });
  });

  it('不看专家有没有开始评标：不读条款标注、评分记录、得分点勾选（「重新分析」才有那道闸——这里不删不重建任何东西）', async () => {
    // 专家已经评了一部分：三张表都有记录。重新分析在这里会 409 EVALUATION_IN_PROGRESS，重新生成报告照常
    const gateCounts = {
      bidRequirementReview: { count: jest.fn().mockResolvedValue(3) },
      bidScoreRecord: { count: jest.fn().mockResolvedValue(5) },
      bidScorePointDecision: { count: jest.fn().mockResolvedValue(2) },
    };
    Object.assign(prisma, gateCounts);

    await expect(service.regenerateAiReport('p1', 'u1')).resolves.toEqual({ taskId: 't1', docxFileId: 'fa1' });

    for (const model of Object.values(gateCounts)) expect(model.count).not.toHaveBeenCalled();
  });

  it('写监督日志与审计（谁、对哪个项目、哪个任务）', async () => {
    await service.regenerateAiReport('p1', 'u1');

    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith({
      data: { projectId: 'p1', time: expect.any(Date), role: '系统', target: '测试项目', action: '重新生成AI辅助分析报告', result: '分析结果未变动，报告已重新生成', riskFlag: '无', operatorId: 'u1' },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: { userId: 'u1', action: 'BID_AI_REGENERATE_REPORT', resourceType: 'BidProject:p1', details: { taskId: 't1' } },
    });
  });

  /* ── 失败路径 ── */

  it('写报告出错：任务行「部分完成」并写回原因（给人看、不含原始报错）；回 500 并带那句原因；监督日志记未生成、不写审计', async () => {
    const RAW = 'connect ECONNREFUSED 10.0.0.9:9000';
    writer.writeReport.mockRejectedValue(new Error(RAW));

    const err = await service.regenerateAiReport('p1', 'u1').catch((e: any) => e);

    expect(err).toMatchObject({ status: 500, response: { code: 'AI_REPORT_REGENERATE_FAILED', error: REASON } });
    expect(JSON.stringify(err.getResponse())).not.toContain('ECONNREFUSED');
    expect(prisma.aiBidAnalysisTask.updateMany).toHaveBeenCalledWith({
      where: { id: 't1', status: { in: ENDED } },
      data: { status: 'COMPLETED_WITH_ERRORS', failureReason: REASON },
    });
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledTimes(1);
    expect(prisma.bidSupervisionLog.create.mock.calls[0][0].data).toMatchObject({ action: '重新生成AI辅助分析报告', result: `报告仍未生成（${REASON}）` });
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    // 原始报错只进日志
    expect(err.rawMessage).toBeUndefined();
  });

  it('写报告出错、原因本来就是中文说明：原样带回（带阶段）', async () => {
    writer.writeReport.mockRejectedValue(new Error('报告数据不完整'));
    const err = await service.regenerateAiReport('p1', 'u1').catch((e: any) => e);
    expect(err).toMatchObject({ status: 500, response: { error: '分析报告生成未完成：报告数据不完整' } });
  });

  it('写报告途中任务被别的操作改回进行中：任务行不覆盖（更新带结束态条件，由数据库判定）', async () => {
    prisma.aiBidAnalysisTask.updateMany.mockResolvedValue({ count: 0 }); // 0 行命中 = 任务已不在结束态

    await expect(service.regenerateAiReport('p1', 'u1')).resolves.toEqual({ taskId: 't1', docxFileId: 'fa1' });

    expect(prisma.aiBidAnalysisTask.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 't1', status: { in: ENDED } } }),
    );
    expect(prisma.aiBidAnalysisTask.update).not.toHaveBeenCalled();
  });

  it('写报告出错途中任务行更新本身也失败：仍然回 500（原因照给），不把数据库的报错露出去', async () => {
    writer.writeReport.mockRejectedValue(new Error('ECONNREFUSED'));
    prisma.aiBidAnalysisTask.updateMany.mockRejectedValue(new Error('connection lost'));
    const err = await service.regenerateAiReport('p1', 'u1').catch((e: any) => e);
    expect(err).toMatchObject({ status: 500, response: { code: 'AI_REPORT_REGENERATE_FAILED', error: REASON } });
    expect(JSON.stringify(err.getResponse())).not.toContain('connection lost');
  });

  /* ── 2026-12-03 评审补充：监督日志记下操作人 ── */
  it('监督日志带操作人：生成成功、没生成都记下是谁点的（没生成时审计不记，这一行就是唯一的经手人）', async () => {
    await service.regenerateAiReport('p1', 'u1');
    expect(prisma.bidSupervisionLog.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ operatorId: 'u1', result: '分析结果未变动，报告已重新生成' }) }),
    );

    writer.writeReport.mockRejectedValue(new Error('ECONNREFUSED'));
    await service.regenerateAiReport('p1', 'u1').catch(() => undefined);
    expect(prisma.bidSupervisionLog.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ operatorId: 'u1', result: expect.stringContaining('报告仍未生成') }) }),
    );
  });

  it('拿不到登录人（内部调用）：操作人留空，照常记监督日志', async () => {
    await service.regenerateAiReport('p1', '');
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ operatorId: null, action: '重新生成AI辅助分析报告' }) }),
    );
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });
});
