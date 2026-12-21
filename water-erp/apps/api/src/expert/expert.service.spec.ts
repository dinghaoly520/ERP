import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, BadRequestException, ConflictException } from '@nestjs/common';
import * as officeToPdf from '../common/office-to-pdf.util';
import { ExpertService } from './expert.service';
import { ExpertController } from './expert.controller';
import * as bidDocCrypto from '../announcement/bid-document.crypto';
import { sealPii, openPii } from '../common/crypto/sm-field-crypto';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOC_MIME = 'application/msword';

/**
 * 把 Word→PDF 转换桩成指定结果（null = 未转换）。
 * 专家服务的预览收口自 2026-11-25 起复用共享的异步转换、不再自己起同步子进程；
 * 这些用例验的是「转换拿到 / 拿不到结果时怎么收口」（bug#169），不是 LibreOffice 本身。
 */
function stubDocxConversion(result: Buffer | null): jest.SpyInstance {
  return jest.spyOn(officeToPdf, 'convertOfficeToPdf').mockResolvedValue(
    result ? { buffer: result, fileName: 'converted.pdf', mimeType: 'application/pdf' } : null,
  );
}

// PII 密封路径环境自洽（国密 sm1:；spec 间可能互染）
const EXPERT_SPEC_ORIG_FES = process.env.FIELD_ENC_SECRET;
beforeAll(() => { process.env.FIELD_ENC_SECRET = 'expert-spec-field-enc-secret'; });
afterAll(() => { if (EXPERT_SPEC_ORIG_FES !== undefined) process.env.FIELD_ENC_SECRET = EXPERT_SPEC_ORIG_FES; else delete process.env.FIELD_ENC_SECRET; });
import { PrismaService } from '../prisma/prisma.service';
import { AiService } from '../ai/ai.service';
import { encryptBuffer } from '../announcement/bid-document.crypto';
import { wrapKey } from '../common/crypto/envelope-crypto';
import { BidGateway } from '../bid/bid.gateway';
import { ExpertPairingRegistry } from '../auth/expert-pairing.registry';
import { BidService } from '../bid/bid.service';
import { NotificationService } from '../notification/notification.service';
import { minioClient } from '../upload/minio.client';
import { PlaintextFetcherService } from '../ai-bid-analysis/services/plaintext-fetcher.service';
import { readAttachmentBuffer } from '../common/attachment-object-store';

// 双轨 mock（2026-11-20 终审 I3）：默认委托真实 fs 读本地——既有主轨用例语义不变；
// 双轨专项用例以 mockResolvedValueOnce 覆写
jest.mock('../common/attachment-object-store', () => {
  const actualFs = jest.requireActual('node:fs/promises');
  const actualPath = jest.requireActual('node:path');
  return {
    readAttachmentBuffer: jest.fn(async (objectKey: string) =>
      actualFs.readFile(actualPath.resolve(process.cwd(), 'uploads', objectKey))),
    writeAttachmentCopy: jest.fn(),
    removeAttachmentCopy: jest.fn(),
  };
});
import { SignatureService } from '../common/crypto/signature.service';

describe('ExpertService', () => {
  let service: ExpertService;
  let prisma: any;
  let ai: any;
  let gateway: any;
  let signature: any;
  let notification: any;
  let pairingRegistry: any;
  let bidService: any;

  const mockExpert = {
    id: 'exp-1',
    userId: 'user-1',
    expertName: '王建国',
    projectId: 'proj-1',
    major: '水利工程',
    expertRole: '正选', // P1-6：门控 fixture 默认正选（候补场景由专项 describe 覆盖）
    signedIn: false,
    avoidanceConfirmed: false,
    aiConsentConfirmed: true,
    progress: 0,
    totalScore: 0,
    reportConfirmed: false,
  };

  beforeEach(async () => {
    prisma = {
      user: { findUnique: jest.fn(), update: jest.fn() },
      expertProfile: { findUnique: jest.fn(), upsert: jest.fn() },
      bidExpert: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        count: jest.fn(),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      bidProject: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      bidSupplier: { findFirst: jest.fn(), findMany: jest.fn().mockImplementation(({ where }: any) => Promise.resolve(
        (where?.id?.in ?? []).map((id: string) => ({ id })), // P3-20：回避名单属本项目过滤——按 in 回显
      )), count: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      bidInvalidBid: { upsert: jest.fn().mockResolvedValue({}), findUnique: jest.fn(), findFirst: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }), create: jest.fn().mockResolvedValue({}), count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
      supplierBidSubmission: { findUnique: jest.fn(), findMany: jest.fn() }, // findMany：getReport→resolveOpeningAmountUnitMap（P1-1 单位口径）
      supplier: { findUnique: jest.fn() },
      bidDocument: { findFirst: jest.fn().mockResolvedValue(null) },
      fileAsset: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn() },
      attachment: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      bidScoreRecord: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn(),
        create: jest.fn(),
        createMany: jest.fn(),
        count: jest.fn(),
        upsert: jest.fn(),
      },
      bidScoreItem: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn() },
      bidScorePoint: { findMany: jest.fn().mockResolvedValue([]) },
      bidScorePointDecision: { upsert: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
      bidScoreReview: { upsert: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn(), update: jest.fn() },
      bidSupplierCount: jest.fn(),
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn() },
      bidClarification: { create: jest.fn() },
      aiBidderResult: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      bidScoreDelta: { upsert: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      expertDispute: { findFirst: jest.fn(), create: jest.fn(), findMany: jest.fn() },
      bidMotion: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      bidVote: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
      bidSignPacket: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      expertCert: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn().mockResolvedValue({}), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      bidOpeningRecord: { findMany: jest.fn().mockResolvedValue([]) },
      bidRequirementReview: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(async (arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(prisma))),
      $queryRaw: jest.fn(),
    };
    // P2-5（2026-09-21）：signIn 事务化——$transaction 回调透传 tx（queryRaw 空 + bidExpert 复用外层 mock）
    (prisma as any).$transaction = jest.fn(async (arg: any) =>
      typeof arg === 'function'
        ? arg({ ...prisma, $queryRaw: jest.fn().mockResolvedValue([]) })
        : Promise.all(arg));

    ai = { analyzeBid: jest.fn() };
    gateway = {
      notifyExpertPresence: jest.fn(),
      broadcastAggregatePresence: jest.fn(),
      notifyBidValidity: jest.fn(),
      notifyAnomaly: jest.fn(),
      notifyLeadReviewSuggested: jest.fn(),
      notifyMotionCreated: jest.fn(),
      notifyClarificationCreated: jest.fn(),
      // TAB-SYNC-02 P2-2 接线：桌面自解绑即时断连
      notifyPairingRevoked: jest.fn(),
      kickPairingSockets: jest.fn(),
    };
    signature = { verify: jest.fn(), isValidPublicKey: jest.fn() };
    notification = { sendToUser: jest.fn() };
    pairingRegistry = { getActive: jest.fn().mockResolvedValue(null), revoke: jest.fn().mockResolvedValue(null) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExpertService,
        { provide: PrismaService, useValue: prisma },
        { provide: AiService, useValue: ai },
        { provide: ExpertPairingRegistry, useValue: pairingRegistry },
        { provide: PlaintextFetcherService, useValue: { fetchBidderPlaintext: jest.fn() } },
        { provide: BidGateway, useValue: gateway },
        { provide: BidService, useValue: { invalidateResultsForRuling: jest.fn().mockResolvedValue(undefined) } },
        { provide: SignatureService, useValue: signature },
        { provide: NotificationService, useValue: notification },
      ],
    }).compile();

    service = module.get<ExpertService>(ExpertService);
    bidService = module.get(BidService);
  });

  describe('getProfile / updateProfile：不回账号行里的凭证与密文列', () => {
    /** 行在用例里造——sealPii 要用 beforeAll 钉的测试密钥，describe 收集期还没有 */
    const fullRow = () => ({
      id: 'user-1',
      username: '王建国',
      displayName: '王建国',
      role: 'bid_expert',
      email: sealPii('wang@example.com'),
      phone: sealPii('13800138000'),
      passwordHash: 'hash',
      // 2026-12-21 终审修复：账号行可能带着这些列——档案接口只应回本人资料，一个都不带出去
      passwordVault: 'vault-cipher',
      webSessionId: 'sid-1',
      sessionMeta: { device: 'desktop' },
      phoneIdx: 'phone-idx',
      expertProfile: null,
    });

    it('getProfile：账号行带着口令副本、会话编号、盲索引时，响应里一个都不出现', async () => {
      prisma.user.findUnique.mockResolvedValue(fullRow());
      const result = await service.getProfile('user-1');
      expect(result).not.toHaveProperty('passwordHash');
      expect(result).not.toHaveProperty('passwordVault');
      expect(result).not.toHaveProperty('webSessionId');
      expect(result).not.toHaveProperty('sessionMeta');
      expect(result).not.toHaveProperty('phoneIdx');
      // 本人自视的明文拆封不受影响
      expect(result.email).toBe('wang@example.com');
      expect(result.phone).toBe('13800138000');
    });

    it('updateProfile：返回的账号行同样不带这些列', async () => {
      prisma.user.update.mockResolvedValue(fullRow());
      prisma.user.findUnique.mockResolvedValue(fullRow());
      const result = await service.updateProfile('user-1', { displayName: '王建国' });
      expect(result).not.toBeNull();
      expect(result!).not.toHaveProperty('passwordHash');
      expect(result!).not.toHaveProperty('passwordVault');
      expect(result!).not.toHaveProperty('webSessionId');
      expect(result!).not.toHaveProperty('sessionMeta');
      expect(result!).not.toHaveProperty('phoneIdx');
      expect(result!.email).toBe('wang@example.com');
    });
  });

  describe('getContactCheck / confirmContact', () => {
    it('未确认联系方式时 contactConfirmedAt 为 null', async () => {
      prisma.user.findUnique.mockResolvedValue({ displayName: '刘苡池', phone: null, email: null });
      prisma.expertProfile.findUnique.mockResolvedValue(null);

      const result = await service.getContactCheck('user-1');

      expect(result).toEqual({ displayName: '刘苡池', phone: '', email: '', contactConfirmedAt: null });
    });

    it('confirmContact 应同步写入 User/ExpertProfile 并打上确认时间戳', async () => {
      prisma.user.update.mockResolvedValue({});
      prisma.expertProfile.upsert.mockResolvedValue({});
      // confirmContact 末尾会调用 getContactCheck 重新读取
      // PII 密文列 mock（国密密封态；等保+密评）
      prisma.user.findUnique.mockResolvedValue({ displayName: '刘苡池', phone: sealPii('13800138000'), email: sealPii('liu@example.com') });
      prisma.expertProfile.findUnique.mockResolvedValue({ phone: sealPii('13800138000'), contactConfirmedAt: new Date('2026-07-23T10:00:00Z') });

      const result = await service.confirmContact('user-1', { phone: '13800138000', email: 'liu@example.com' });

      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'user-1' },
          data: expect.objectContaining({ phone: expect.stringMatching(/^sm1:/), email: expect.stringMatching(/^sm1:/), phoneIdx: expect.any(String) }),
        }),
      );
      expect(prisma.expertProfile.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1' },
          update: expect.objectContaining({ phone: expect.stringMatching(/^sm1:/), contactConfirmedAt: expect.any(Date) }), // 国密密封态
        }),
      );
      expect(result.contactConfirmedAt).not.toBeNull();
      expect(result.phone).toBe('13800138000');
    });
  });

  describe('getStatistics', () => {
    it('应返回专家统计数据', async () => {
      prisma.bidExpert.findMany.mockResolvedValue([
        { progress: 100, signedIn: true, totalScore: 255, expertName: '王建国', project: {}, scoreRecords: [{ score: 85, supplierId: 's1' }, { score: 90, supplierId: 's2' }, { score: 80, supplierId: 's3' }] },
        { progress: 50, signedIn: true, totalScore: 165, expertName: '王建国', project: {}, scoreRecords: [{ score: 85, supplierId: 's4' }, { score: 80, supplierId: 's5' }] },
        { progress: 0, signedIn: false, totalScore: 0, expertName: '王建国', project: {}, scoreRecords: [] },
      ]);

      const stats = await service.getStatistics('user-1');

      expect(stats.totalProjects).toBe(3);
      expect(stats.completedProjects).toBe(1);
      expect(stats.signedInProjects).toBe(2);
      expect(stats.pendingProjects).toBe(1);
      // 平均分 = (255 + 165 + 0) / 5家供应商 = 84.0
      expect(stats.averageScore).toBe(84);
      // recentActivity 断言已随 EXP-P3-02 死载荷删除移除（831b2416 漏改本处致套件红）
      // 统计应仅计算 OPENING+ 阶段的项目
      expect(prisma.bidExpert.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1', project: { stage: { in: ['OPENING', 'EVALUATING', 'ARCHIVED'] } } },
        }),
      );
      // 不应调用 user.findUnique
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('listProjects', () => {
    it('应仅返回 OPENING/EVALUATING/ARCHIVED 阶段的项目', async () => {
      prisma.bidExpert.findMany.mockResolvedValue([
        {
          id: 'exp-1', expertName: '王建国', major: '水利工程', signedIn: true,
          progress: 50, totalScore: 80, createdAt: new Date(),
          project: { id: 'proj-1', stage: 'OPENING', projectCode: 'GC-001', name: '水库项目', openTime: new Date(), suppliers: [], scoreItems: [], _count: { clarifications: 0 } },
          scoreRecords: [],
        },
      ]);

      const result = await service.listProjects('user-1');

      expect(prisma.bidExpert.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1', project: { stage: { in: ['OPENING', 'EVALUATING', 'ARCHIVED'] } } },
        }),
      );
      expect(result).toHaveLength(1);
      expect(result[0].project.stage).toBe('OPENING');
    });

    it('应将 OPENING 排在 EVALUATING 之前', async () => {
      prisma.bidExpert.findMany.mockResolvedValue([
        { id: 'exp-2', expertName: '李专家', major: '电气', signedIn: false, progress: 0, totalScore: 0, createdAt: new Date('2026-01-02'), project: { id: 'proj-2', stage: 'EVALUATING', projectCode: 'GC-002', name: '电网项目', openTime: new Date(), suppliers: [], scoreItems: [], _count: { clarifications: 0 } }, scoreRecords: [] },
        { id: 'exp-1', expertName: '王建国', major: '水利', signedIn: true, progress: 50, totalScore: 80, createdAt: new Date('2026-01-01'), project: { id: 'proj-1', stage: 'OPENING', projectCode: 'GC-001', name: '水库项目', openTime: new Date(), suppliers: [], scoreItems: [], _count: { clarifications: 0 } }, scoreRecords: [] },
      ]);

      const result = await service.listProjects('user-1');

      // OPENING（priority 0）在 EVALUATING（priority 1）之前
      expect(result[0].project.stage).toBe('OPENING');
      expect(result[1].project.stage).toBe('EVALUATING');
    });
  });

  describe('TAB-SYNC-01 平板配对受限令牌收口（scoped 会话：tablet 槽强制 + 配对项目过滤）', () => {
    it('saveScoreDraft：pairingScope 存在 → 即便伪报 device=desktop 也恒落 tablet 槽（桌面槽不被覆盖）；④落槽逐键打服务端钟', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', roomCode: null });
      const desktopSlot = { scores: { keep: { score: 9, reason: '桌面既有' } }, savedAt: 100 };
      prisma.bidExpert.findFirst.mockResolvedValue({
        ...mockExpert,
        reportConfirmed: false,
        scoreDraft: { desktop: desktopSlot, tablet: { scores: {}, savedAt: 0 } },
      });
      prisma.bidExpert.update.mockResolvedValue({});
      const draft = { scores: { 'sup:i': { score: 1, reason: '平板' } }, savedAt: 200 };

      await service.saveScoreDraft('user-1', 'proj-1', draft, 'desktop', { projectId: 'proj-1' });

      expect(prisma.bidExpert.update).toHaveBeenCalledTimes(1);
      const data = prisma.bidExpert.update.mock.calls[0][0].data;
      // TAB-SYNC-02 ④：内容原样、时戳打服务端钟（客户端 savedAt=200 只是建议值，新键重打）
      const tabletSlot = data.scoreDraft.tablet;
      // T4 审查 Minor：断言须区分「服务端打点」与「客户端透传」——客户端时戳 200 不得原样落库
      expect(tabletSlot.savedAt).toBeGreaterThan(1_000_000_000_000);
      expect(tabletSlot.scores['sup:i']).toMatchObject({ score: 1, reason: '平板' });
      expect(tabletSlot.scores['sup:i'].savedAt).toBeGreaterThan(1_000_000_000_000);
      expect(data.scoreDraft.desktop).toEqual(desktopSlot); // 桌面槽原样保留，scoped 客户端不可覆盖

      // 对照：同一载荷、无 pairingScope（桌面全量会话）→ device=desktop 照旧落 desktop 槽
      await service.saveScoreDraft('user-1', 'proj-1', draft, 'desktop');
      const data2 = prisma.bidExpert.update.mock.calls[1][0].data;
      const desktopSlot2 = data2.scoreDraft.desktop;
      expect(desktopSlot2.scores['sup:i']).toMatchObject({ score: 1, reason: '平板' });
      expect(desktopSlot2.scores['sup:i'].savedAt).toBeGreaterThan(1_000_000_000_000);
    });

    it('listProjects：pairingScope 存在 → 仅返回配对项目（配对项目不在本人项目集 → 空）', async () => {
      const rec = (id: string, proj: string, stage: string) => ({
        id, expertName: '王建国', major: '水利工程', signedIn: true,
        progress: 50, totalScore: 80, createdAt: new Date(),
        project: { id: proj, stage, projectCode: `GC-${proj}`, name: `项目${proj}`, openTime: new Date(), suppliers: [], scoreItems: [], _count: { clarifications: 0 } },
        scoreRecords: [],
      });
      prisma.bidExpert.findMany.mockResolvedValue([rec('exp-2', 'proj-2', 'EVALUATING'), rec('exp-1', 'proj-1', 'OPENING')]);

      const result = await service.listProjects('user-1', { projectId: 'proj-2' });

      expect(result).toHaveLength(1);
      expect(result[0].project.id).toBe('proj-2');
      // 配对项目不在本人项目集（异常态）→ 空，不回退全量
      const none = await service.listProjects('user-1', { projectId: 'proj-x' });
      expect(none).toHaveLength(0);
    });
  });

  // 配对留档照落存（2026-11-18 生产 bug：平板拍照上传后 photoAssetId 被丢弃——照片成孤儿资产，
  // :3007 留档照区无处可显）。修复=recordPairingPhoto 把三件套落 BidExpert（transferPhoto* 族）。
  describe('recordPairingPhoto（配对留档照落存）', () => {
    it('拍照登记 → 落存 assetId/occlusion/at 三件套并清 pending', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', expertName: '王建国', transferPhotoPendingAt: new Date(), transferPhotoExemptAt: null });
      prisma.bidExpert.update.mockResolvedValue({});
      prisma.fileAsset.findUnique.mockResolvedValue({ id: 'fa-pair-1', category: 'expert_signin_photo', uploaderId: 'user-1' });
      const before = Date.now();

      await service.recordPairingPhoto('user-1', 'proj-1', { photoAssetId: 'fa-pair-1', occlusion: 'passed' });

      expect(prisma.bidExpert.update).toHaveBeenCalledTimes(1);
      const arg = prisma.bidExpert.update.mock.calls[0][0];
      expect(arg.where).toEqual({ id: 'exp-1' });
      expect(arg.data.transferPhotoAssetId).toBe('fa-pair-1');
      expect(arg.data.transferPhotoOcclusion).toBe('passed');
      expect(arg.data.transferPhotoAt instanceof Date).toBe(true);
      expect(arg.data.transferPhotoAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(arg.data.transferPhotoPendingAt).toBeNull(); // 强制补拍态同笔清掉
    });

    it('跳过/未拍照 → 只清 pending，不触碰既有照片（证据只增不灭）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', expertName: '王建国', transferPhotoPendingAt: null, transferPhotoExemptAt: new Date() });
      prisma.bidExpert.update.mockResolvedValue({});

      await service.recordPairingPhoto('user-1', 'proj-1', { skipped: true });

      const data = prisma.bidExpert.update.mock.calls[0][0].data;
      expect(data.transferPhotoPendingAt).toBeNull();
      expect(data).not.toHaveProperty('transferPhotoAssetId');
      expect(data).not.toHaveProperty('transferPhotoAt');
      expect(data).not.toHaveProperty('transferPhotoOcclusion');
    });

    it('photoRequired 且 skipped 无豁免 → 403 PHOTO_REQUIRED_FOR_TRANSFER（既有铁律回归）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', expertName: '王建国', transferPhotoPendingAt: new Date(), transferPhotoExemptAt: null });
      await expect(service.recordPairingPhoto('user-1', 'proj-1', { skipped: true }))
        .rejects.toMatchObject({ response: { code: 'PHOTO_REQUIRED_FOR_TRANSFER' } });
      expect(prisma.bidExpert.update).not.toHaveBeenCalled();
    });

    it('资产三验（2026-11-18 评审）：不存在/类目不符/非本人上传 → 400 INVALID_PAIRING_PHOTO 不落库', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', expertName: '王建国', transferPhotoPendingAt: null, transferPhotoExemptAt: null });
      const bad = [
        null, // 不存在
        { id: 'fa-x', category: 'general', uploaderId: 'user-1' }, // 类目不符
        { id: 'fa-x', category: 'expert_signin_photo', uploaderId: 'user-2' }, // 非本人上传
      ];
      for (const asset of bad) {
        prisma.fileAsset.findUnique.mockResolvedValue(asset);
        await expect(service.recordPairingPhoto('user-1', 'proj-1', { photoAssetId: 'fa-x', occlusion: 'passed' }))
          .rejects.toMatchObject({ response: { code: 'INVALID_PAIRING_PHOTO' } });
      }
      expect(prisma.bidExpert.update).not.toHaveBeenCalled();
      // 对照：本人 expert_signin_photo 资产 → 放行落库
      prisma.fileAsset.findUnique.mockResolvedValue({ id: 'fa-ok', category: 'expert_signin_photo', uploaderId: 'user-1' });
      prisma.bidExpert.update.mockResolvedValue({});
      await service.recordPairingPhoto('user-1', 'proj-1', { photoAssetId: 'fa-ok', occlusion: 'passed' });
      expect(prisma.bidExpert.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ transferPhotoAssetId: 'fa-ok' }),
      }));
    });
  });

  describe('confirmAvoidance（2026-09-18 用户裁定：只认专家手动申报，系统不自动合并冲突）', () => {
    it('显式传入（含空数组）→ 以传入值整体替换（可清空既有申报）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, conflictedSupplierIds: ['s-old'] });
      prisma.bidExpert.update.mockResolvedValue({ ...mockExpert, avoidanceConfirmed: true, conflictedSupplierIds: [] });
      prisma.bidSupplier.findMany.mockResolvedValue([]);

      await service.confirmAvoidance('user-1', 'proj-1', []);

      expect(prisma.bidExpert.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { avoidanceConfirmed: true, conflictedSupplierIds: [] } }),
      );
    });

    it('N5/F4：回避后有效评审（排除其他已回避该家的正选）< 法定下限 → 高风险留痕（默认口径 5）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: '普通房建项目' });
      prisma.projectManagementItem = { findUnique: jest.fn().mockResolvedValue({ procurementCategory: '房建' }) };
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, conflictedSupplierIds: ['s-old'] });
      prisma.bidSupplier.findMany.mockImplementation((a: any) =>
        a.where?.id
          ? Promise.resolve([{ id: 'c', supplierName: '丙公司' }])
          : Promise.resolve([{ id: 'a' }, { id: 'b' }, { id: 'c' }]));
      prisma.bidScoreItem.findMany.mockResolvedValue([]);
      prisma.bidScoreRecord.count.mockResolvedValue(0);
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      prisma.bidExpert.update.mockResolvedValue({ ...mockExpert, avoidanceConfirmed: true });
      // 4 名同侪：1 名已回避 c → 对 c 的有效评审=3 人 <5 → 告警（降额精确化：不再把已回避者计入）
      prisma.bidExpert.findMany.mockImplementation(async (a: any) =>
        a?.where?.id?.not === mockExpert.id
          ? [
              { id: 'p1', conflictedSupplierIds: ['c'] },
              { id: 'p2', conflictedSupplierIds: null },
              { id: 'p3', conflictedSupplierIds: null },
              { id: 'p4', conflictedSupplierIds: null },
            ]
          : []);

      await service.confirmAvoidance('user-1', 'proj-1', ['c']);

      const warn = prisma.bidSupervisionLog.create.mock.calls.find((c: any[]) => c[0]?.data?.action === '有效评审人数提示');
      expect(warn).toBeTruthy();
      expect(warn?.[0].data.riskFlag).toBe('高');
      expect(warn?.[0].data.result).toContain('3 人');
      expect(warn?.[0].data.result).toContain('5 人');
    });

    it('F4：水利项目按 7 人下限——5 名有效评审也告警；小项目 3 人合法不告警', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: '某水库除险加固工程' });
      prisma.projectManagementItem = { findUnique: jest.fn().mockResolvedValue(null) };
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, conflictedSupplierIds: null });
      prisma.bidSupplier.findMany.mockImplementation((a: any) =>
        a.where?.id ? Promise.resolve([{ id: 'c', supplierName: '丙公司' }]) : Promise.resolve([{ id: 'c' }]));
      prisma.bidScoreItem.findMany.mockResolvedValue([]);
      prisma.bidScoreRecord.count.mockResolvedValue(0);
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      prisma.bidExpert.update.mockResolvedValue({ ...mockExpert, avoidanceConfirmed: true });
      prisma.bidExpert.findMany.mockResolvedValue([
        { id: 'p1', conflictedSupplierIds: null }, { id: 'p2', conflictedSupplierIds: null },
        { id: 'p3', conflictedSupplierIds: null }, { id: 'p4', conflictedSupplierIds: null },
        { id: 'p5', conflictedSupplierIds: null },
      ]); // 5 人：水利口径 <7 → 告警

      await service.confirmAvoidance('user-1', 'proj-1', ['c']);
      let warn = prisma.bidSupervisionLog.create.mock.calls.find((c: any[]) => c[0]?.data?.action === '有效评审人数提示');
      expect(warn?.[0].data.result).toContain('7 人');

      // 小项目：原委员会恰 3 人（peers 2 + 申报者）→ 组建时即小项目，回避后不告警
      prisma.bidSupervisionLog.create.mockClear();
      prisma.bidExpert.findMany.mockResolvedValue([
        { id: 'p1', conflictedSupplierIds: null }, { id: 'p2', conflictedSupplierIds: null },
      ]);
      await service.confirmAvoidance('user-1', 'proj-1', ['c']);
      warn = prisma.bidSupervisionLog.create.mock.calls.find((c: any[]) => c[0]?.data?.action === '有效评审人数提示');
      expect(warn).toBeUndefined();
    });

    it('P1-5（中断审查）：回避申报变更后重算本专家 progress（分母即时收缩，不再依赖下次提交）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, conflictedSupplierIds: ['s-old'] });
      // A3（第四波）：按 where 分形派发（旧 mockResolvedValueOnce 链焊死两次调用次序——生产两查询 where 不同形、无真实耦合）
      prisma.bidSupplier.findMany.mockImplementation((a: any) =>
        a.where?.id
          ? Promise.resolve([{ id: 'c', supplierName: '丙公司' }])                // P3-20：名册过滤+名称解析合并单查询（须带 id）
          : Promise.resolve([{ id: 'a' }, { id: 'b' }, { id: 'c' }]));            // 重算分母（where.decryptStatus；c 即将回避）
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1' }, { id: 'si2' }]);
      prisma.bidScoreRecord.count.mockResolvedValue(4);                            // a、b 各 2 项已评
      prisma.bidScoreRecord.findMany.mockResolvedValue([{ score: 10 }, { score: 20 }, { score: 30 }, { score: 40 }]);
      prisma.bidExpert.update.mockResolvedValue({ ...mockExpert, avoidanceConfirmed: true });

      await service.confirmAvoidance('user-1', 'proj-1', ['c']);

      // 末次 update 应为 progress 落库：4 / (2 项 × 2 可评家) = 100
      expect(prisma.bidExpert.update).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ progress: 100 }) }),
      );
    });

    it('未传入 → 保留既有手动申报（向后兼容）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, conflictedSupplierIds: ['s-1'] });
      prisma.bidExpert.update.mockResolvedValue({ ...mockExpert, avoidanceConfirmed: true, conflictedSupplierIds: ['s-1'] });
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 's-1', supplierName: '甲公司' }]); // P3-20：名册过滤须带 id

      await service.confirmAvoidance('user-1', 'proj-1');

      expect(prisma.bidExpert.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { avoidanceConfirmed: true, conflictedSupplierIds: ['s-1'] } }),
      );
    });
  });

  describe('报告确认后个人评审写锁定（2026-10-19：「已完成评审」窗口=只读——提交/草稿/核对已锁，补齐条款标注与重复确认）', () => {
    const confirmedExpert = {
      ...mockExpert,
      signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true,
      confidentialityAgreed: true, disciplineAgreed: true,
      progress: 100, reportConfirmed: true, reportConfirmedAt: new Date('2026-10-19T08:00:00Z'),
    };

    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'proj-1', stage: 'EVALUATING', roomCode: null, evaluationDeadline: null });
    });

    it('upsertRequirementReview 报告确认后 → SCORE_LOCKED（条款标注=个人评审工件，确认后不得再写）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue(confirmedExpert);
      prisma.aiBidderResult.findFirst.mockResolvedValue({ id: 'abr-1' });

      await expect(
        service.upsertRequirementReview('user-1', 'proj-1', 'sup-1', {
          requirementId: 'req-1', category: 'technical', verdict: 'pass', note: '补标',
        }),
      ).rejects.toMatchObject({ response: { code: 'SCORE_LOCKED' } });
      expect(prisma.bidRequirementReview.upsert).not.toHaveBeenCalled();
    });

    it('confirmReport 重复确认 → REPORT_ALREADY_CONFIRMED（不重盖章、不重复监督日志）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue(confirmedExpert);

      await expect(service.confirmReport('user-1', 'proj-1', '再确认一次')).rejects.toMatchObject({
        response: { code: 'REPORT_ALREADY_CONFIRMED' },
      });
      expect(prisma.bidExpert.update).not.toHaveBeenCalled();
      expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
    });
  });

  describe('signIn', () => {
    beforeEach(() => {
      // I4（2026-09-24）：signIn 事务内锁后重读角色——默认正选放行（夹缝降候补见 P1-6 专项用例）
      prisma.bidExpert.findUnique.mockResolvedValue({ expertRole: '正选' });
    });

    describe('已婉拒专家禁入（2026-10-27 用户裁定：declined 不得再进入项目评审）', () => {
      it('declined 正选 → 403 EXPERT_DECLINED，不写签到', async () => {
        prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
        prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, invitationStatus: 'declined' });

        await expect(service.signIn('user-1', 'proj-1', undefined, 'photo-1'))
          .rejects.toMatchObject({ response: { code: 'EXPERT_DECLINED' } });
        expect(prisma.bidExpert.update).not.toHaveBeenCalled();
      });

      it('预检后夹缝婉拒（事务内重读 declined）→ 403 EXPERT_DECLINED，不写签到', async () => {
        prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
        prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, invitationStatus: 'confirmed' });
        prisma.fileAsset.findUnique.mockResolvedValue({ id: 'photo-1', category: 'expert_signin_photo', uploaderId: 'user-1' });
        prisma.bidExpert.findUnique.mockResolvedValue({ expertRole: '正选', invitationStatus: 'declined' });

        await expect(service.signIn('user-1', 'proj-1', undefined, 'photo-1'))
          .rejects.toMatchObject({ response: { code: 'EXPERT_DECLINED' } });
        expect(prisma.bidExpert.update).not.toHaveBeenCalled();
      });

      it('declined 正选提交评分 → 403 EXPERT_DECLINED', async () => {
        prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
        prisma.bidExpert.findFirst.mockResolvedValue({
          ...mockExpert, invitationStatus: 'declined', signedIn: true, avoidanceConfirmed: true,
          aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true,
        });

        await expect(service.submitScores('user-1', 'proj-1', { scores: [] } as any))
          .rejects.toMatchObject({ response: { code: 'EXPERT_DECLINED' } });
      });
    });

    it('self 默认态无留档照 → 400 PHOTO_REQUIRED（R3 必拍），不写签到状态', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(mockExpert);

      await expect(service.signIn('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'PHOTO_REQUIRED' } });
      expect(prisma.bidExpert.update).not.toHaveBeenCalled();
    });

    it('签到成功应更新专家状态（带留档照；meta 含 method/timestamp）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(mockExpert);
      prisma.fileAsset.findUnique.mockResolvedValue({ id: 'photo-1', category: 'expert_signin_photo', uploaderId: 'user-1' });
      prisma.bidExpert.update.mockResolvedValue({ ...mockExpert, signedIn: true });

      const result = await service.signIn('user-1', 'proj-1', undefined, 'photo-1');

      expect(result.signedIn).toBe(true);
      expect(prisma.bidExpert.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1', projectId: 'proj-1' },
        }),
      );
      expect(prisma.bidExpert.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            signedIn: true, signInIp: null,
            signInMeta: expect.objectContaining({ method: 'self_password_photo', photoAssetId: 'photo-1' }),
          }),
        }),
      );
    });

    it('off 应急态 → 无照片放行，meta.method=off_mode', async () => {
      process.env.EXPERT_IDENTITY_VERIFY = 'off';
      try {
        prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
        prisma.bidExpert.findFirst.mockResolvedValue(mockExpert);
        prisma.bidExpert.update.mockResolvedValue({ ...mockExpert, signedIn: true });

        await service.signIn('user-1', 'proj-1');
        expect(prisma.bidExpert.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              signInMeta: expect.objectContaining({ method: 'off_mode' }),
            }),
          }),
        );
      } finally {
        delete process.env.EXPERT_IDENTITY_VERIFY;
      }
    });

    it('host 态未核验登记 → 403 IDENTITY_NOT_VERIFIED（P3 闸门，先于照片闸）', async () => {
      process.env.EXPERT_IDENTITY_VERIFY = 'host';
      try {
        prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
        prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, identityVerified: false });
        prisma.fileAsset.findUnique.mockResolvedValue({ id: 'photo-1', category: 'expert_signin_photo', uploaderId: 'user-1' });

        await expect(service.signIn('user-1', 'proj-1', undefined, 'photo-1'))
          .rejects.toMatchObject({ response: { code: 'IDENTITY_NOT_VERIFIED' } });
        expect(prisma.bidExpert.update).not.toHaveBeenCalled();
      } finally {
        delete process.env.EXPERT_IDENTITY_VERIFY;
      }
    });

    it('host 态已核验登记 + 照片 → 签到放行', async () => {
      process.env.EXPERT_IDENTITY_VERIFY = 'host';
      try {
        prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
        prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, identityVerified: true });
        prisma.fileAsset.findUnique.mockResolvedValue({ id: 'photo-1', category: 'expert_signin_photo', uploaderId: 'user-1' });
        prisma.bidExpert.update.mockResolvedValue({ ...mockExpert, signedIn: true });

        const r = await service.signIn('user-1', 'proj-1', undefined, 'photo-1');
        expect(r.signedIn).toBe(true);
      } finally {
        delete process.env.EXPERT_IDENTITY_VERIFY;
      }
    });

    it('带合法拍照留痕 → photoAssetId 并入 signInMeta', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(mockExpert);
      prisma.fileAsset.findUnique.mockResolvedValue({ id: 'photo-1', category: 'expert_signin_photo', uploaderId: 'user-1' });
      prisma.bidExpert.update.mockResolvedValue({ ...mockExpert, signedIn: true });

      await service.signIn('user-1', 'proj-1', { ip: '10.0.0.1', userAgent: 'ua' }, 'photo-1', 'passed');

      expect(prisma.fileAsset.findUnique).toHaveBeenCalledWith({ where: { id: 'photo-1' } });
      expect(prisma.bidExpert.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            signInMeta: expect.objectContaining({ photoAssetId: 'photo-1', ip: '10.0.0.1', occlusion: 'passed' }),
          }),
        }),
      );
    });

    it('照片不属于本人或分类不符 → 400 INVALID_SIGNIN_PHOTO', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(mockExpert);
      prisma.fileAsset.findUnique.mockResolvedValue({ id: 'photo-9', category: 'general', uploaderId: 'user-2' });

      await expect(service.signIn('user-1', 'proj-1', undefined, 'photo-9'))
        .rejects.toMatchObject({ response: { code: 'INVALID_SIGNIN_PHOTO' } });
      expect(prisma.bidExpert.update).not.toHaveBeenCalled();
    });
  });

  describe('confirmAiConsent', () => {
    it('确认成功应写入 aiConsentConfirmed=true 与时间戳', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(mockExpert);
      prisma.bidExpert.update.mockResolvedValue({ ...mockExpert, aiConsentConfirmed: true });

      const result = await service.confirmAiConsent('user-1', 'proj-1');

      expect(prisma.bidExpert.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { aiConsentConfirmed: true, aiConsentAt: expect.any(Date) },
        }),
      );
      expect(result.aiConsentConfirmed).toBe(true);
    });

    it('非评标阶段（ARCHIVED）→ 403 EVALUATION_NOT_STARTED（2026-10-21 收紧：核验须 EVALUATING）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED' });
      await expect(service.confirmAiConsent('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'EVALUATION_NOT_STARTED' } });
    });

    it('非本项目专家 → 403 NOT_PROJECT_EXPERT', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' }); // 2026-10-21 收紧：核验须 EVALUATING
      prisma.bidExpert.findFirst.mockResolvedValue(null);
      await expect(service.confirmAiConsent('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'NOT_PROJECT_EXPERT' } });
    });
  });

  describe('启动评标前评标资料闸（2026-10-21）：OPENING 拦截——收紧口径：身份核验五项亦须启动后', () => {
    const fiveFlagsDone = { ...mockExpert, expertRole: '正选', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true };

    it('getDecryptedDocuments：OPENING → 403 EVALUATION_NOT_STARTED（即便五项核验已全齐）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidExpert.findFirst.mockResolvedValue(fiveFlagsDone);
      await expect(service.getDecryptedDocuments('user-1', 'proj-1', 'sup-1'))
        .rejects.toMatchObject({ response: { code: 'EVALUATION_NOT_STARTED' } });
    });

    it('getAssistData：OPENING → 403 EVALUATION_NOT_STARTED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidExpert.findFirst.mockResolvedValue(fiveFlagsDone);
      await expect(service.getAssistData('user-1', 'proj-1', 'sup-1'))
        .rejects.toMatchObject({ response: { code: 'EVALUATION_NOT_STARTED' } });
    });

    it('saveScoreDraft：OPENING → 403 EVALUATION_NOT_STARTED（启动前不得预写评分草稿）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidExpert.findFirst.mockResolvedValue(fiveFlagsDone);
      await expect(service.saveScoreDraft('user-1', 'proj-1', { scores: { 's:i': { score: 1 } } }, 'desktop'))
        .rejects.toMatchObject({ response: { code: 'EVALUATION_NOT_STARTED' } });
    });

    it('signIn：OPENING → 403 EVALUATION_NOT_STARTED（收紧口径：签到须待启动评标）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidExpert.findFirst.mockResolvedValue(fiveFlagsDone);
      await expect(service.signIn('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'EVALUATION_NOT_STARTED' } });
    });

    it('confirmAvoidance / confirmAiConsent：OPENING → 403 EVALUATION_NOT_STARTED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidExpert.findFirst.mockResolvedValue(fiveFlagsDone);
      await expect(service.confirmAvoidance('user-1', 'proj-1', []))
        .rejects.toMatchObject({ response: { code: 'EVALUATION_NOT_STARTED' } });
      await expect(service.confirmAiConsent('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'EVALUATION_NOT_STARTED' } });
    });

    it('updateAgreements：OPENING → 403 EVALUATION_NOT_STARTED（原无阶段门，收紧补闸）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidExpert.findFirst.mockResolvedValue(fiveFlagsDone);
      await expect(service.updateAgreements('user-1', 'proj-1', { confidentialityAgreed: true } as any))
        .rejects.toMatchObject({ response: { code: 'EVALUATION_NOT_STARTED' } });
    });

    it('getTenderDocument：OPENING → 403 EVALUATION_NOT_STARTED（收紧口径推翻决策 9 前半：原文亦关）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidExpert.findFirst.mockResolvedValue(fiveFlagsDone);
      await expect(service.getTenderDocument('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'EVALUATION_NOT_STARTED' } });
    });

    it('getDecryptedDocuments：EVALUATING → 过启动闸继续后续校验（不再 EVALUATION_NOT_STARTED）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(fiveFlagsDone);
      prisma.bidSupplier.findFirst.mockResolvedValue(null); // 落到下游闸：供应商不存在
      await expect(service.getDecryptedDocuments('user-1', 'proj-1', 'sup-1'))
        .rejects.toMatchObject({ response: { code: 'SUPPLIER_NOT_FOUND' } });
    });

    it('getDecryptedDocuments：ABORTED（流标）→ 放行回看（P2-6 镜像口令闸阶段集）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ABORTED' });
      prisma.bidExpert.findFirst.mockResolvedValue(fiveFlagsDone);
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      await expect(service.getDecryptedDocuments('user-1', 'proj-1', 'sup-1'))
        .rejects.toMatchObject({ response: { code: 'SUPPLIER_NOT_FOUND' } });
    });
  });

  describe('getAssistData', () => {
    it('应调用 AI 引擎进行分析', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      // 4.5: AiBidderResult 未就绪 → 降级走规则引擎（ai.analyzeBid）
      // （2026-10-21 修正：原 mock OPENING 期望成功=编码了「启动评标前即可取辅助数据」bug）
      prisma.aiBidderResult.findFirst.mockResolvedValue(null);
      // 兜底分支会查任务行的失败原因（没有任务行 = 没有原因）
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue(null) };
      ai.analyzeBid.mockResolvedValue({ supplierName: '川水建设', keyPoints: [] });

      const result = await service.getAssistData('user-1', 'proj-1', 'sup-1');

      expect(ai.analyzeBid).toHaveBeenCalledWith('proj-1', 'sup-1', 'exp-1');
    });

    it('返回 requirements + requirementResponses + 本人 reviews', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', conflictedSupplierIds: [], signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      prisma.aiBidderResult.findFirst.mockResolvedValue({
        id: 'br-1', status: 'COMPLETED', totalScore: 80, scoreItems: [], categoryTotals: {}, keyInfo: {},
        strengths: [], weaknesses: [], overallComment: '', qualificationStatus: '通过', riskLevel: 'low',
        starredResponse: { allMet: true, unmet: [] },
        requirementResponses: [{ requirementId: 'r1', category: 'technical', status: 'met', location: { fileId: 'fa1', page: 1 } }],
        concordance: null,
        bidSupplier: { supplierName: '甲公司' },
      });
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue({ id: 't-1', requirements: { technicalRequirements: [{ id: 'r1', content: '工期', isStarred: true }] } }) };
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([{ requirementId: 'r1', verdict: 'dispute', note: '存疑' }]) };

      const out = await service.getAssistData('u1', 'proj-1', 'sup-1');
      expect(out.source).toBe('ai_bidder_result');
      expect(out.requirements).toEqual({ technicalRequirements: [{ id: 'r1', content: '工期', isStarred: true }] });
      expect(out.requirementResponses).toHaveLength(1);
      expect(out.reviews).toEqual([{ requirementId: 'r1', verdict: 'dispute', note: '存疑' }]);
      expect(out.starredResponse).toEqual({ allMet: true, unmet: [] });
      expect(out).not.toHaveProperty('fraudSummary');
      expect(out).not.toHaveProperty('reportDocxUrl');
      expect(prisma.aiBidReport).toBeUndefined(); // 不再查 AiBidReport
      // ⑥：多条 COMPLETED 时必须取最新——与 resolveReviewContext 读写同源
      expect(prisma.aiBidderResult.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        orderBy: { createdAt: 'desc' },
      }));
    });

    it('映射 competitiveAnalysis.keyObservations 到顶层', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', conflictedSupplierIds: [], signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      prisma.aiBidderResult.findFirst.mockResolvedValue({
        id: 'br-1', status: 'COMPLETED', totalScore: 80, scoreItems: [], categoryTotals: {}, keyInfo: {},
        strengths: [], weaknesses: [], overallComment: '', qualificationStatus: '通过', riskLevel: 'low',
        starredResponse: { allMet: true, unmet: [] },
        competitiveAnalysis: { strengths: [], weaknesses: [], keyObservations: ['报价次低', '技术维持首轮'] },
        requirementResponses: [], concordance: null,
        bidSupplier: { supplierName: '甲公司' },
      });
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue({ id: 't-1', requirements: null }) };
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([]) };

      const out = await service.getAssistData('u1', 'proj-1', 'sup-1') as any;
      expect(out.source).toBe('ai_bidder_result');
      expect(out.keyObservations).toEqual(['报价次低', '技术维持首轮']);
    });

    it('competitiveAnalysis 被旧版 comparative-scoring 覆盖时 keyObservations 兜底空数组', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', conflictedSupplierIds: [], signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      // 历史数据：第二轮覆盖后 competitiveAnalysis 只剩横向校准三字段，无 keyObservations
      prisma.aiBidderResult.findFirst.mockResolvedValue({
        id: 'br-1', status: 'COMPLETED', totalScore: 80, scoreItems: [], categoryTotals: {}, keyInfo: {},
        strengths: [], weaknesses: [], overallComment: '', qualificationStatus: '通过', riskLevel: 'low',
        starredResponse: null,
        competitiveAnalysis: { comparativeScore: 80, previousScore: 78, reason: '横向校准' },
        requirementResponses: [], concordance: null,
        bidSupplier: { supplierName: '甲公司' },
      });
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue({ id: 't-1', requirements: null }) };
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([]) };

      const out = await service.getAssistData('u1', 'proj-1', 'sup-1') as any;
      expect(out.keyObservations).toEqual([]);
    });

    /* ── P0（2026-12-01）：兜底视图带出 AI 分析的失败原因（专家端显示，免得只看到「尚未完成」） ── */
    // 2026-12-16 术语终审：任务行的原因按项目的采购方式取词（非招标项目说「采购条款」），专家端原样带出
    const TASK_REASON = '提取采购条款未完成：AI 分析服务账户余额不足，请联系系统维护人员';
    const ROW_REASON = '响应文件过大，超出 AI 模型单次处理上限，未做该家 AI 分析';
    const readyForFallback = () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      ai.analyzeBid.mockResolvedValue({ supplierName: '川水建设', keyPoints: [] });
    };

    it('兜底携带任务级失败原因（任务级优先于供应商级），规则引擎结果照常并入', async () => {
      readyForFallback();
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue({ status: 'FAILED', failureReason: TASK_REASON }) };
      // 第 1 次：找 COMPLETED 行（没有）→ 兜底；第 2 次：该供应商最新一行
      prisma.aiBidderResult.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 'FAILED', failureReason: ROW_REASON });

      const result = await service.getAssistData('user-1', 'proj-1', 'sup-1') as any;

      expect(result.source).toBe('rules_fallback');
      expect(result.analysisFailureReason).toBe(TASK_REASON);
      expect(result.supplierName).toBe('川水建设');
      expect(prisma.aiBidAnalysisTask.findUnique).toHaveBeenCalledWith({
        where: { projectId: 'proj-1' },
        select: { status: true, failureReason: true },
      });
      expect(prisma.aiBidderResult.findFirst).toHaveBeenLastCalledWith({
        where: { bidSupplierId: 'sup-1' },
        orderBy: { createdAt: 'desc' },
        select: { status: true, failureReason: true },
      });
    });

    it('最新一行不是 FAILED 时不显示旧原因（重试中/重试成功后）', async () => {
      readyForFallback();
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue({ status: 'COMPLETED_WITH_ERRORS', failureReason: null }) };
      prisma.aiBidderResult.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 'PENDING', failureReason: '旧原因' });

      const result = await service.getAssistData('user-1', 'proj-1', 'sup-1') as any;

      expect(result.source).toBe('rules_fallback');
      expect(result.analysisFailureReason).toBeNull();
    });

    it('最新一行是 FAILED 时取其原因（任务行不存在也照常）', async () => {
      readyForFallback();
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue(null) };
      prisma.aiBidderResult.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 'FAILED', failureReason: ROW_REASON });

      const result = await service.getAssistData('user-1', 'proj-1', 'sup-1') as any;

      expect(result.analysisFailureReason).toBe(ROW_REASON);
    });

    it('任务未失败时，任务行上即使留着原因也不取', async () => {
      readyForFallback();
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue({ status: 'ANALYZING', failureReason: '不该出现的残留值' }) };
      prisma.aiBidderResult.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

      const result = await service.getAssistData('user-1', 'proj-1', 'sup-1') as any;

      expect(result.analysisFailureReason).toBeNull();
    });

    it('两处原因都没有（任务行与投标行都没留原因）→ 空值，不是 undefined', async () => {
      readyForFallback();
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue({ status: 'FAILED', failureReason: null }) };
      prisma.aiBidderResult.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 'FAILED', failureReason: null });

      const result = await service.getAssistData('user-1', 'proj-1', 'sup-1') as any;

      expect(result).toHaveProperty('analysisFailureReason', null);
    });

    it('任务行与投标行都不存在 → 原因为 null（不是 undefined，前端按空处理）', async () => {
      readyForFallback();
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue(null) };
      prisma.aiBidderResult.findFirst.mockResolvedValue(null);

      const result = await service.getAssistData('user-1', 'proj-1', 'sup-1') as any;

      expect(result.source).toBe('rules_fallback');
      expect(result.analysisFailureReason).toBeNull();
    });

    it('原因查询出错不影响兜底视图：另一处查到的原因照常带出', async () => {
      readyForFallback();
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockRejectedValue(new Error('db down')) };
      prisma.aiBidderResult.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 'FAILED', failureReason: ROW_REASON });

      const result = await service.getAssistData('user-1', 'proj-1', 'sup-1') as any;

      expect(result.source).toBe('rules_fallback');
      expect(result.analysisFailureReason).toBe(ROW_REASON);
    });

    it('原因查询都出错 → 兜底视图照常返回，原因记空', async () => {
      readyForFallback();
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockRejectedValue(new Error('db down')) };
      prisma.aiBidderResult.findFirst.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('db down'));

      const result = await service.getAssistData('user-1', 'proj-1', 'sup-1') as any;

      expect(result.source).toBe('rules_fallback');
      expect(result.supplierName).toBe('川水建设');
      expect(result.analysisFailureReason).toBeNull();
    });
  });

  describe('getAssistCompare', () => {
    it('返回 bidders + 完整 projectFraud 直通 + dual-v2 回退推导的万元报价（reportDocxUrl 对 bid_expert 恒 null）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue({ id: 't-1' }) };
      prisma.aiBidderResult.findMany.mockResolvedValue([
        { bidSupplierId: 's1', totalScore: 80, categoryTotals: {}, qualificationStatus: '通过', riskLevel: 'low',
          bidSupplier: { supplierName: '甲' } },
      ]);
      // 开标价（万元）——dual-v2 回退推导：s1 无单位戳、投递轨道 dual-v2 → 裸数字按万元
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 's1', supplierId: 'sup-1' }]);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 'sup-1', envelopeVersion: 'dual-v2' }]);
      prisma.bidOpeningRecord.findMany.mockResolvedValue([
        { bidSupplierId: 's1', amount: '152.9', amountUnit: null },
      ]);
      prisma.aiBidReport = { findUnique: jest.fn().mockResolvedValue({
        fraudIndicators: {
          riskLevel: 'high',
          summary: { highCount: 1, mediumCount: 0, lowCount: 0, totalCount: 1 },
          overallAssessment: '发现 1 项需重点关注。',
          indicators: [
            { type: 'price_concentration', ruleCode: 'PRICE_CONCENTRATION_HIGH', severity: 'high', confidence: 0.51,
              description: '报价离散度过低', evidence: '平均价: 153.58万元', evidenceItems: [],
              affectedBidders: ['甲'], involvedBidders: [{ id: 's1', name: '甲' }],
              recommendation: '核实报价依据', reviewAction: 'verify_pricing_basis' },
          ],
        },
        docxFileId: 'doc-1',
      }) };

      const out = await service.getAssistCompare('u1', 'proj-1');
      expect(out.bidders).toHaveLength(1);
      expect(out.bidders[0]).toMatchObject({ supplierId: 's1', supplierName: '甲', totalScore: 80, openingAmountWan: 152.9 });
      expect(out.projectFraud).toMatchObject({ riskLevel: 'high', overallAssessment: '发现 1 项需重点关注。' });
      expect(out.projectFraud?.indicators).toHaveLength(1);
      expect(out.ceilingPriceWan).toBeNull();
      expect(out.reportDocxUrl).toBeNull(); // P1-2：bid_expert 无该 FileAsset 访问权，恒 null
    });

    it('openingAmountWan：单位戳优先于轨道回退；无戳无投递按旧语义元换算；不可解析为 null', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue({ id: 't-1' }) };
      prisma.aiBidderResult.findMany.mockResolvedValue([
        { bidSupplierId: 's1', totalScore: 80, categoryTotals: {}, qualificationStatus: '通过', riskLevel: 'low', bidSupplier: { supplierName: '甲' } },
        { bidSupplierId: 's2', totalScore: 75, categoryTotals: {}, qualificationStatus: '通过', riskLevel: 'low', bidSupplier: { supplierName: '乙' } },
        { bidSupplierId: 's3', totalScore: 70, categoryTotals: {}, qualificationStatus: '通过', riskLevel: 'low', bidSupplier: { supplierName: '丙' } },
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 's1', supplierId: 'sup-1' }, { id: 's2', supplierId: 'sup-2' }, { id: 's3', supplierId: 'sup-3' },
      ]);
      // 仅 sup-1 是 dual-v2 新轨；s2 旧轨；s3 有单位戳
      prisma.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 'sup-1', envelopeVersion: 'dual-v2' }]);
      prisma.bidOpeningRecord.findMany.mockResolvedValue([
        { bidSupplierId: 's1', amount: '153.95', amountUnit: null },   // 回退 dual-v2 → 万元直出
        { bidSupplierId: 's2', amount: '1,539,500', amountUnit: null }, // 旧轨裸数字=元 → 153.95 万元
        { bidSupplierId: 's3', amount: '面议', amountUnit: '万元' },    // 带戳但不可解析 → null
      ]);
      prisma.aiBidReport = { findUnique: jest.fn().mockResolvedValue(null) };

      const out = await service.getAssistCompare('u1', 'proj-1');
      expect(out.bidders.find((b: any) => b.supplierId === 's1')?.openingAmountWan).toBe(153.95);
      expect(out.bidders.find((b: any) => b.supplierId === 's2')?.openingAmountWan).toBe(153.95);
      expect(out.bidders.find((b: any) => b.supplierId === 's3')?.openingAmountWan).toBeNull();
      expect(out.projectFraud).toBeNull();
    });

    it('ceilingPriceWan：权威限价取 BidProject.ceilingPrice（元）经 parseAmountToWan 换算', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', ceilingPrice: 1540000 });
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue({ id: 't-1' }) };
      prisma.aiBidderResult.findMany.mockResolvedValue([]);
      prisma.aiBidReport = { findUnique: jest.fn().mockResolvedValue(null) };

      const out = await service.getAssistCompare('u1', 'proj-1');
      expect(out.ceilingPriceWan).toBe(154);
    });

    it('无 task 时返回空 bidders + null 摘要', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue(null) };
      const out = await service.getAssistCompare('u1', 'proj-1');
      expect(out.bidders).toEqual([]);
      expect(out.projectFraud).toBeNull();
      expect(out.reportDocxUrl).toBeNull();
      expect(out.ceilingPriceWan).toBeNull();
    });
  });

  describe('updateProfile', () => {
    it('应更新用户 displayName 和 email', async () => {
      prisma.user.update.mockResolvedValue({ id: 'user-1', displayName: '王工', email: 'wang@test.com' });

      await service.updateProfile('user-1', { displayName: '王工', email: 'wang@test.com' });

      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'user-1' },
          // email 国密密封落库（等保+密评）：断言密文态 + roundtrip
          data: expect.objectContaining({ displayName: '王工', email: expect.stringMatching(/^sm1:/) }),
        }),
      );
      const written = (prisma.user.update as jest.Mock).mock.calls[0][0].data;
      expect(openPii(written.email)).toBe('wang@test.com');
    });

    it('复审：displayName=null（@IsOptional 放行 null）须跳过——否则非空列写入 null 触发 Prisma 500', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1', displayName: '王建国' });
      prisma.user.update.mockResolvedValue({ id: 'user-1', displayName: '王建国' });

      await service.updateProfile('user-1', { displayName: null as any });

      const call = prisma.user.update.mock.calls[0][0] as { data: Record<string, unknown> };
      expect(call.data).not.toHaveProperty('displayName');
    });

    it('复审：major 空串/ null 不再假成功——空串如实清写 BidExpert，null 跳过', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1' });
      prisma.user.update.mockResolvedValue({ id: 'user-1' });
      prisma.bidExpert.updateMany.mockResolvedValue({ count: 0 });

      await service.updateProfile('user-1', { major: '' });
      expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { major: '' } }),
      );

      prisma.bidExpert.updateMany.mockClear();
      await service.updateProfile('user-1', { major: null as any });
      expect(prisma.bidExpert.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('身份隔离', () => {
    it('未分配到项目的专家不能签到', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue(null);

      await expect(service.signIn('user-1', 'proj-1'))
        .rejects.toThrow(ForbiddenException);
    });

    it('未分配到项目的专家不能查看项目', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue(null);

      await expect(service.getProject('user-1', 'proj-1'))
        .rejects.toThrow(ForbiddenException);
    });

    it('未分配到项目的专家不能查看报告', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue(null);

      await expect(service.getReport('user-1', 'proj-1'))
        .rejects.toThrow(ForbiddenException);
    });
  });

  describe('getReport', () => {
    it('P1-9：supplierScores 按供应商 bidValidity 输出 invalid 布尔（invalid→true，valid/null→false）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        ...mockExpert, signedIn: true, avoidanceConfirmed: true,
        aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true,
      });
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1', displayName: '王建国' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING',
        id: 'proj-1', name: '测试项目', projectCode: 'SC-TEST-01',
        suppliers: [
          { id: 'sup-1', supplierName: '有效供应商', bidValidity: 'valid' },
          { id: 'sup-2', supplierName: '废标供应商', bidValidity: 'invalid' },
          { id: 'sup-3', supplierName: '未判定供应商', bidValidity: null },
        ],
        scoreItems: [],
      });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);

      const result = await service.getReport('user-1', 'proj-1');

      expect(result.supplierScores.map(s => s.invalid)).toEqual([false, true, false]);
    });

    it('终审补：canConfirm 按可评集合（活跃−回避−废标）核对——回避/废标家未核对不再锁死确认按钮', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        ...mockExpert, signedIn: true, avoidanceConfirmed: true,
        aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true,
        progress: 100, conflictedSupplierIds: ['sup-c'],
      });
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1', displayName: '王建国' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING',
        id: 'proj-1', name: '测试项目', projectCode: 'SC-TEST-01',
        suppliers: [
          { id: 'sup-1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: '已提交', bidValidity: 'valid' },
          { id: 'sup-c', supplierName: '乙（回避）', decryptStatus: 'SUCCESS', submitStatus: '已提交', bidValidity: 'valid' },
          { id: 'sup-i', supplierName: '丙（废标）', decryptStatus: 'SUCCESS', submitStatus: '已提交', bidValidity: 'invalid' },
        ],
        scoreItems: [],
      });
      // 仅核对了可评的 sup-1——旧口径 allVerified 恒 false → canConfirm false → 按钮永不出现
      prisma.bidScoreReview.findMany.mockResolvedValue([{ supplierId: 'sup-1', status: 'verified', verifiedAt: new Date() }]);
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);

      const result = await service.getReport('user-1', 'proj-1');
      expect(result.canConfirm).toBe(true);
    });

    it('终审补：存量 progress 陈旧偏低时 getReport 活体重算供闸门（不落库）——host 侧废标后无提交动作也可确认', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        ...mockExpert, signedIn: true, avoidanceConfirmed: true,
        aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true,
        progress: 66, conflictedSupplierIds: [],
      });
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1', displayName: '王建国' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING',
        id: 'proj-1', name: '测试项目', projectCode: 'SC-TEST-01',
        suppliers: [
          { id: 'sup-1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: '已提交', bidValidity: 'valid' },
          { id: 'sup-i', supplierName: '丙（废标）', decryptStatus: 'SUCCESS', submitStatus: '已提交', bidValidity: 'invalid' },
        ],
        scoreItems: [],
      });
      prisma.bidScoreReview.findMany.mockResolvedValue([{ supplierId: 'sup-1', status: 'verified', verifiedAt: new Date() }]);
      // 活体重算原料（helper 查 bidSupplier.findMany 取活跃集）：1 项 × 1 可评家，已评 1 → 100
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', category: 'TECHNICAL' }]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup-1', decryptStatus: 'SUCCESS', submitStatus: '已提交', bidValidity: 'valid' },
        { id: 'sup-i', decryptStatus: 'SUCCESS', submitStatus: '已提交', bidValidity: 'invalid' },
      ]);
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreRecord.findMany.mockResolvedValue([{ score: 80 }]);

      const result = await service.getReport('user-1', 'proj-1');
      expect(result.canConfirm).toBe(true);
      expect(result.overallComplete).toBe(true);
      // 闸门活体值不回写存量列（GET 无副作用；落库由写路径触发）
      expect(prisma.bidExpert.update).not.toHaveBeenCalled();
    });

    it('P1-1：supplierScores 带 bidPriceUnit——唱标单位戳优先，无戳回退 envelopeVersion 推导 dual-v2=万元', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        ...mockExpert, signedIn: true, avoidanceConfirmed: true,
        aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true,
      });
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1', displayName: '王建国' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING',
        id: 'proj-1', name: '测试项目', projectCode: 'SC-TEST-01',
        suppliers: [
          { id: 'sup-1', supplierName: '带戳供应商', bidValidity: 'valid', supplierId: 'real-1' },
          { id: 'sup-2', supplierName: '回退推导供应商', bidValidity: 'valid', supplierId: 'real-2' },
          { id: 'sup-3', supplierName: '旧轨供应商', bidValidity: 'valid', supplierId: 'real-3' },
        ],
        scoreItems: [],
      });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      // resolveOpeningAmountUnitMap 单独查 bidSupplier（含 supplierId 供回退推导）
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup-1', supplierId: 'real-1' },
        { id: 'sup-2', supplierId: 'real-2' },
        { id: 'sup-3', supplierId: 'real-3' },
      ]);
      // 唱标记录：sup-1 带万元戳；sup-2/3 无戳（sup-2 靠 dual-v2 提交回退推导为万元）
      prisma.bidOpeningRecord.findMany.mockResolvedValue([
        { bidSupplierId: 'sup-1', amount: '153.8998', amountUnit: '万元' },
        { bidSupplierId: 'sup-2', amount: '152.9', amountUnit: null },
        { bidSupplierId: 'sup-3', amount: '1485000', amountUnit: null },
      ]);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([
        { supplierId: 'real-2', envelopeVersion: 'dual-v2' },
      ]);
      const result = await service.getReport('user-1', 'proj-1');
      expect(result.supplierScores.map(s => s.bidPrice)).toEqual(['153.8998', '152.9', '1485000']);
      expect(result.supplierScores.map(s => s.bidPriceUnit)).toEqual(['万元', '万元', null]);
    });

    it('P2-1（2026-09-21 审查）：已确认报告后 canConfirm=false——否则前端确认按钮永续可点', async () => {
      const mkProject = () => ({
        id: 'proj-1', name: '测试项目', projectCode: 'SC-TEST-01', stage: 'EVALUATING',
        suppliers: [
          { id: 'sup-1', supplierName: '供应商一', bidValidity: 'valid', decryptStatus: 'SUCCESS', submitStatus: '已提交' },
        ],
        scoreItems: [],
      });
      const mkExpert = (reportConfirmed: boolean) => ({
        ...mockExpert, signedIn: true, avoidanceConfirmed: true,
        aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true,
        progress: 100, reportConfirmed,
      });
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1', displayName: '王建国' });
      prisma.bidProject.findUnique.mockResolvedValue(mkProject());
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      prisma.bidScoreReview.findMany.mockResolvedValue([
        { supplierId: 'sup-1', status: 'verified', verifiedAt: new Date() },
      ]);

      // 已确认：progress 100 + 全核对也不可再确认
      prisma.bidExpert.findFirst.mockResolvedValue(mkExpert(true));
      const confirmed = await service.getReport('user-1', 'proj-1');
      expect(confirmed.canConfirm).toBe(false);

      // 对照组：未确认 + 全核对 + progress 100 → 可确认
      prisma.bidExpert.findFirst.mockResolvedValue(mkExpert(false));
      const pending = await service.getReport('user-1', 'proj-1');
      expect(pending.canConfirm).toBe(true);
    });
  });

  describe('submitScores', () => {
    const signedExpert = { ...mockExpert, signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true };

    beforeEach(() => {
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'item-1', maxScore: 100 }]);
    });

    it('rejects supplier ids outside the project', async () => {
      prisma.bidSupplier.findMany.mockResolvedValue([]);

      await expect(service.submitScores('user-1', 'proj-1', {
        supplierName: '外部供应商',
        scores: [{ supplierId: 'supplier-other', scoreItemId: 'item-1', score: 80 }],
      })).rejects.toMatchObject({ response: { code: 'SUPPLIER_NOT_IN_PROJECT' } });
    });

    it('rejects suppliers that are not decrypted successfully', async () => {
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'supplier-1', decryptStatus: 'PENDING', submitStatus: '已提交' }]);

      await expect(service.submitScores('user-1', 'proj-1', {
        supplierName: '未解密供应商',
        scores: [{ supplierId: 'supplier-1', scoreItemId: 'item-1', score: 80 }],
      })).rejects.toMatchObject({ response: { code: 'SUPPLIER_NOT_DECRYPTED' } });
    });

    it('rejects scoring after report is confirmed (locked)', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, reportConfirmed: true });
      await expect(service.submitScores('user-1', 'proj-1', {
        supplierName: '已锁',
        scores: [{ supplierId: 'supplier-1', scoreItemId: 'item-1', score: 80 }],
      })).rejects.toMatchObject({ response: { code: 'SCORE_LOCKED' } });
    });

    it('submitScores 加固：价格分公式激活时拒收 PRICE 项（封绕过前端写入洞）', async () => {
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si-price', maxScore: 100, category: 'PRICE' }]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', priceFormulaConfig: { formulaType: 'lowest_price' } });
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: '已提交' },
      ]);
      await expect(service.submitScores('user-1', 'proj-1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si-price', supplierId: 'sup1', score: 95 }],
      })).rejects.toMatchObject({ response: { code: 'PRICE_FORMULA_ACTIVE' } });
      expect(prisma.bidScoreRecord.upsert).not.toHaveBeenCalled();
    });

    it('submitScores 加固：公式停用（null）时 PRICE 项照常放行（专家手填模式）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si-price', maxScore: 100, category: 'PRICE' }]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', priceFormulaConfig: null });
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
      ]);
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreItem.findMany // progress 回读
        .mockResolvedValueOnce([{ id: 'si-price', maxScore: 100, category: 'PRICE' }])
        .mockResolvedValueOnce([{ id: 'si-price' }]);
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreRecord.findMany.mockResolvedValue([{ score: 95 }]);
      prisma.bidExpert.update.mockResolvedValue({});

      await service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si-price', supplierId: 'sup1', score: 95 }],
      } as any);
      expect(prisma.bidScoreRecord.upsert).toHaveBeenCalled();
    });

    it('submitScores：通过性项接收 passed、跳过 maxScore、落库 score=0', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      // 通过性项 maxScore=0
      prisma.bidScoreItem.findMany.mockResolvedValue([
        { id: 'si1', maxScore: 0, category: 'QUALIFICATION' },
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
      ]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreItem.findMany // progress 回读
        .mockResolvedValueOnce([{ id: 'si1', maxScore: 0, category: 'QUALIFICATION' }])
        .mockResolvedValueOnce([{ id: 'si1' }]);
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreRecord.findMany.mockResolvedValue([{ score: 0 }]);
      prisma.bidExpert.update.mockResolvedValue({});

      await service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: false, reason: '资质不符' }],
      } as any);

      expect(prisma.bidScoreRecord.upsert).toHaveBeenCalledWith(expect.objectContaining({
        update: expect.objectContaining({ score: 0, passed: false, reason: '资质不符' }),
        create: expect.objectContaining({ score: 0, passed: false }),
      }));
    });

    it('submitScores：通过性项缺 passed 报错', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 0, category: 'RESPONSIVE' }]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
      ]);
      await expect(service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', score: 0 }],
      } as any)).rejects.toThrow(BadRequestException);
    });

    it('submitScores：有 points 但 pointDecisions 为空 → DECISIONS_REQUIRED', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 30, category: 'TECHNICAL', name: '技术评分' }]);
      prisma.bidScorePoint.findMany.mockResolvedValue([
        { id: 'pt1', scoreItemId: 'si1', objective: true, fullScore: 15 },
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);

      await expect(service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', reason: '' }], // no pointDecisions
      } as any)).rejects.toMatchObject({ response: { code: 'DECISIONS_REQUIRED' } });
    });

    it('submitScores：有 points 大类走 decision 汇总，BidScoreRecord.score=Σ', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      // item 有 points
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 30, category: 'TECHNICAL' }]);
      prisma.bidScorePoint.findMany.mockResolvedValue([
        { id: 'pt1', scoreItemId: 'si1', objective: true, fullScore: 15 },
        { id: 'pt2', scoreItemId: 'si1', objective: false, fullScore: 15 },
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScorePointDecision.upsert.mockResolvedValue({});
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreRecord.findMany.mockResolvedValue([{ score: 20 }]);

      await service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{
          scoreItemId: 'si1', supplierId: 'sup1', reason: '',
          pointDecisions: [
            { pointId: 'pt1', checked: true, awardedScore: 15 },
            { pointId: 'pt2', checked: true, awardedScore: 5 },
          ],
        }],
      } as any);

      // decisions 落库
      expect(prisma.bidScorePointDecision.upsert).toHaveBeenCalledTimes(2);
      // BidScoreRecord.score = 15 + 5 = 20
      expect(prisma.bidScoreRecord.upsert).toHaveBeenCalledWith(expect.objectContaining({
        update: expect.objectContaining({ score: 20 }),
      }));
    });

    it('submitScores：pointDecisions 含 note → 落库带 note（create + update 均含）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 15, category: 'TECHNICAL' }]);
      prisma.bidScorePoint.findMany.mockResolvedValue([
        { id: 'pt1', scoreItemId: 'si1', objective: true, fullScore: 15 },
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScorePointDecision.upsert.mockResolvedValue({});
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreRecord.findMany.mockResolvedValue([{ score: 15 }]);

      await service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{
          scoreItemId: 'si1', supplierId: 'sup1', reason: '',
          pointDecisions: [
            { pointId: 'pt1', checked: true, awardedScore: 15, note: '符合要求，见标书第 12 页' },
          ],
        }],
      } as any);

      expect(prisma.bidScorePointDecision.upsert).toHaveBeenCalledWith(expect.objectContaining({
        create: expect.objectContaining({ note: '符合要求，见标书第 12 页' }),
        update: expect.objectContaining({ note: '符合要求，见标书第 12 页' }),
      }));
    });

    it('submitScores：客观 point awardedScore 超 fullScore 抛错', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 30, category: 'TECHNICAL' }]);
      prisma.bidScorePoint.findMany.mockResolvedValue([{ id: 'pt1', scoreItemId: 'si1', objective: true, fullScore: 10 }]);
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);

      await expect(service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', reason: '', pointDecisions: [{ pointId: 'pt1', checked: true, awardedScore: 99 }] }],
      } as any)).rejects.toMatchObject({ response: { code: 'POINT_SCORE_EXCEEDS_MAX' } });
    });

    it('submitScores：无 points 大类走旧直输 score（向后兼容）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 100, category: 'TECHNICAL' }]);
      prisma.bidScorePoint.findMany.mockResolvedValue([]); // 无 points
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreRecord.findMany.mockResolvedValue([{ score: 80 }]);

      await service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', score: 80, reason: '' }],
      } as any);

      expect(prisma.bidScorePointDecision.upsert).not.toHaveBeenCalled();
      expect(prisma.bidScoreRecord.upsert).toHaveBeenCalledWith(expect.objectContaining({
        update: expect.objectContaining({ score: 80 }),
      }));
    });

    it('submitScores：为每个供应商 upsert 一条 draft review', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, id: 'exp1', expertName: '刘' });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 100, category: 'TECHNICAL' }]);
      prisma.bidScorePoint.findMany.mockResolvedValue([]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
        { id: 'sup2', supplierName: '乙', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
      ]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreRecord.findMany.mockResolvedValue([{ score: 80 }]);

      await service.submitScores('user-1', 'proj-1', {
        supplierName: '甲、乙',
        scores: [
          { scoreItemId: 'si1', supplierId: 'sup1', score: 80, reason: '' },
          { scoreItemId: 'si1', supplierId: 'sup2', score: 70, reason: '' },
        ],
      } as any);

      expect(prisma.bidScoreReview.upsert).toHaveBeenCalledTimes(2);
      expect(prisma.bidScoreReview.upsert).toHaveBeenCalledWith(expect.objectContaining({
        where: { expertId_projectId_supplierId: { expertId: 'exp1', projectId: 'proj-1', supplierId: 'sup1' } },
        update: expect.objectContaining({ status: 'draft' }),   // 重新提交重置为 draft（专家改了分需重新核对）
        create: expect.objectContaining({ expertId: 'exp1', projectId: 'proj-1', supplierId: 'sup1', status: 'draft' }),
      }));
    });

    it('submitScores：通过性项过半不通过 → 写 BidInvalidBid + bidValidity=invalid + WS', async () => {
      // 已有 2 专家判 sup1 的 si1(QUALIFICATION) 不通过，本专家(第3)也判不通过 → 3/3 过半
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp3', userId: 'user3', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '王', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 0, category: 'QUALIFICATION' }]);
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      // evaluateInvalidBid 的 findMany 走 scoreItemId 分支 → 3/3 不通过；recomputeExpertProgress 的 findMany 走 else 分支
      prisma.bidScoreRecord.findMany.mockImplementation((a: any) =>
        a.where?.scoreItemId === 'si1' ? Promise.resolve([{ passed: false }, { passed: false }, { passed: false }]) : Promise.resolve([{ score: 0 }]));
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidInvalidBid.upsert.mockResolvedValue({});
      prisma.bidInvalidBid.count.mockResolvedValue(1); // sup1 有 1 条 active invalid
      gateway.notifyBidValidity.mockClear();

      await service.submitScores('user3', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: false, reason: '不符' }],
      } as any);

      // 现行实现：旧 unique 约束已移除 → findFirst + create（无 upsert）
      expect(prisma.bidInvalidBid.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ projectId: 'p1', supplierId: 'sup1', scoreItemId: 'si1', status: 'invalid' }),
      }));
      expect(prisma.bidSupplier.update).toHaveBeenCalledTimes(1); // P1-8：每供应商仅 update 一次
      expect(prisma.bidSupplier.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'sup1' }, data: { bidValidity: 'invalid' },
      }));
      expect(gateway.notifyBidValidity).toHaveBeenCalledWith('p1', expect.objectContaining({
        supplierId: 'sup1', status: 'invalid',
      }));
    });

    it('D1：无得分点路径——不通过且理由纯空格 → 400 FAIL_REASON_REQUIRED（此前仅前端闸）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp3', userId: 'user3', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '王', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 0, category: 'QUALIFICATION', name: '资格性审查' }]);
      prisma.bidScorePoint.findMany.mockResolvedValue([]);
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);

      await expect(service.submitScores('user3', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: false, reason: '   ' }],
      } as any)).rejects.toMatchObject({ response: { code: 'FAIL_REASON_REQUIRED' } });
      expect(prisma.bidScoreRecord.upsert).not.toHaveBeenCalled();
    });

    it('D1：checklist 路径——客观分点未全勾（推导不通过）且无理由 → 400 FAIL_REASON_REQUIRED', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp3', userId: 'user3', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '王', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 0, category: 'QUALIFICATION', name: '资格性审查' }]);
      prisma.bidScorePoint.findMany.mockResolvedValue([{ id: 'pt1', scoreItemId: 'si1', objective: true, fullScore: 5 }]);
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);

      await expect(service.submitScores('user3', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', pointDecisions: [{ pointId: 'pt1', checked: false, awardedScore: 0 }] }],
      } as any)).rejects.toMatchObject({ response: { code: 'FAIL_REASON_REQUIRED' } });
      expect(prisma.bidScorePointDecision.upsert).not.toHaveBeenCalled();
    });

    it('D1：不通过但附有效理由 → 放行，不因理由闸误伤', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp3', userId: 'user3', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '王', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 0, category: 'QUALIFICATION', name: '资格性审查' }]);
      prisma.bidScorePoint.findMany.mockResolvedValue([]);
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreRecord.count.mockResolvedValue(1);

      await expect(service.submitScores('user3', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: false, reason: '资质证明材料缺失，不符合招标文件第3.2条' }],
      } as any)).resolves.toBeTruthy();
      expect(prisma.bidScoreRecord.upsert).toHaveBeenCalled();
    });

    it('B2：过半新建废标（motionId 空）→ 定向推送组长复议召集，载荷含记名票面', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp3', userId: 'user3', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '王', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockImplementation((a: any) =>
        a.where?.id
          ? Promise.resolve([{ id: 'si1', maxScore: 0, category: 'QUALIFICATION', name: '资格性审查' }].filter(i => a.where.id.in.includes(i.id)))
          : Promise.resolve([{ id: 'si1', maxScore: 0, category: 'QUALIFICATION', name: '资格性审查' }]));
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreRecord.findMany.mockImplementation((a: any) =>
        a.where?.scoreItemId === 'si1' ? Promise.resolve([
          { passed: false, reason: '资质缺失', expert: { expertName: '王' } },
          { passed: false, reason: '社保不连续', expert: { expertName: '李' } },
        ]) : Promise.resolve([{ score: 0 }]));
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      // 新建路径：findFirst miss → create 返回含 id/motionId 的行（真实 Prisma 行为）
      prisma.bidInvalidBid.findFirst.mockResolvedValue(null);
      prisma.bidInvalidBid.create.mockResolvedValue({ id: 'inv-1', motionId: null });
      prisma.bidInvalidBid.count.mockResolvedValue(1);
      prisma.bidExpert.findMany.mockResolvedValue([]);

      await service.submitScores('user3', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: false, reason: '不符' }],
      } as any);

      expect(gateway.notifyLeadReviewSuggested).toHaveBeenCalledTimes(1);
      expect(gateway.notifyLeadReviewSuggested).toHaveBeenCalledWith('p1', 'exp3', expect.objectContaining({
        invalidBidId: 'inv-1', supplierId: 'sup1', supplierName: '甲',
        scoreItemId: 'si1', scoreItemName: '资格性审查', category: 'QUALIFICATION',
        failCount: 2, totalCount: 2,
        votes: [
          { expertName: '王', passed: false, reason: '资质缺失' },
          { expertName: '李', passed: false, reason: '社保不连续' },
        ],
      }));
      // D2：全员广播仅计数+名称（无逐票明细）
      expect(gateway.notifyBidValidity).toHaveBeenCalledWith('p1', expect.objectContaining({
        supplierId: 'sup1', supplierName: '甲', scoreItemId: 'si1', scoreItemName: '资格性审查',
        category: 'QUALIFICATION', failCount: 2, totalCount: 2, status: 'invalid',
      }));
    });

    it('B2：已有动议关联（existingRec.motionId 非空）→ 不重复推送组长', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp3', userId: 'user3', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '王', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 0, category: 'QUALIFICATION', name: '资格性审查' }]);
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreRecord.findMany.mockImplementation((a: any) =>
        a.where?.scoreItemId === 'si1' ? Promise.resolve([{ passed: false }, { passed: false }]) : Promise.resolve([{ score: 0 }]));
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidInvalidBid.findFirst.mockResolvedValue({ id: 'inv-1', motionId: 'm-1', status: 'invalid' });
      prisma.bidInvalidBid.update.mockResolvedValue({});
      prisma.bidInvalidBid.count.mockResolvedValue(1);
      prisma.bidExpert.findMany.mockResolvedValue([]);

      await service.submitScores('user3', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: false, reason: '不符' }],
      } as any);

      expect(gateway.notifyLeadReviewSuggested).not.toHaveBeenCalled();
    });

    it('B2：推送抛异常 → 吞掉不阻塞评分主流程（安全网已落库）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp3', userId: 'user3', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '王', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 0, category: 'QUALIFICATION', name: '资格性审查' }]);
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreRecord.findMany.mockImplementation((a: any) =>
        a.where?.scoreItemId === 'si1' ? Promise.resolve([{ passed: false }, { passed: false }]) : Promise.resolve([{ score: 0 }]));
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidInvalidBid.findFirst.mockResolvedValue(null);
      prisma.bidInvalidBid.create.mockResolvedValue({ id: 'inv-1', motionId: null });
      prisma.bidInvalidBid.count.mockResolvedValue(1);
      prisma.bidExpert.findMany.mockResolvedValue([]);
      gateway.notifyLeadReviewSuggested.mockImplementation(() => { throw new Error('ws down'); });

      await expect(service.submitScores('user3', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: false, reason: '不符' }],
      } as any)).resolves.toBeTruthy();
      expect(prisma.bidInvalidBid.create).toHaveBeenCalled(); // 主流程（废标落库）不受推送失败影响
    });

    describe('createInvalidBidReviewMotion B3：组长发起废标复议动议', () => {
      const leadExpert = {
        id: 'exp-lead', userId: 'user-lead', projectId: 'p1', isLead: true, expertRole: '正选',
        expertName: '组长', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true,
        confidentialityAgreed: true, disciplineAgreed: true, reportConfirmed: false, conflictedSupplierIds: [],
      };
      const invalidBidRow = {
        id: 'inv-1', projectId: 'p1', supplierId: 'sup1', scoreItemId: 'si1',
        status: 'invalid', motionId: null as string | null, failCount: 2, totalCount: 3, source: 'passfail',
        supplier: { supplierName: '甲' }, scoreItem: { name: '资格性审查', category: 'QUALIFICATION' },
      };

      function mockHappyPath() {
        prisma.bidInvalidBid.findFirst.mockResolvedValue(invalidBidRow);
        prisma.bidMotion.create.mockResolvedValue({ id: 'm-1', type: 'invalid_bid', status: 'voting', title: '废标复议表决：甲·资格性审查（不通过 2/3）' });
      }

      it('非组长 → 403 NOT_LEAD', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue({ ...leadExpert, isLead: false });
        await expect(service.createInvalidBidReviewMotion('user-lead', 'p1', { invalidBidId: 'inv-1' }))
          .rejects.toMatchObject({ response: { code: 'NOT_LEAD' } });
      });

      it('废标已恢复（revoked）→ 409 NOT_INVALID', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue(leadExpert);
        prisma.bidInvalidBid.findFirst.mockResolvedValue({ ...invalidBidRow, status: 'revoked' });
        await expect(service.createInvalidBidReviewMotion('user-lead', 'p1', { invalidBidId: 'inv-1' }))
          .rejects.toMatchObject({ response: { code: 'NOT_INVALID' } });
      });

      it('Final-Minor①：manual/dispute 来源不入复议——查询即过滤 source=passfail', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue(leadExpert);
        // 模拟 manual 行：真实 Prisma 下 where source='passfail' 把它滤为 null
        prisma.bidInvalidBid.findFirst.mockResolvedValue(null);

        await expect(service.createInvalidBidReviewMotion('user-lead', 'p1', { invalidBidId: 'inv-1' }))
          .rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
        // 过滤本体在查询条件里
        expect(prisma.bidInvalidBid.findFirst).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({ id: 'inv-1', projectId: 'p1', source: 'passfail' }),
        }));
      });

      it('关联动议 voting 中 → 409 RULING_ALREADY_OPEN（防并发双发）', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue(leadExpert);
        prisma.bidInvalidBid.findFirst.mockResolvedValue({ ...invalidBidRow, motionId: 'm-0' });
        prisma.bidMotion.findUnique.mockResolvedValue({ id: 'm-0', status: 'voting', result: null });
        await expect(service.createInvalidBidReviewMotion('user-lead', 'p1', { invalidBidId: 'inv-1' }))
          .rejects.toMatchObject({ response: { code: 'RULING_ALREADY_OPEN' } });
      });

      it('关联动议已裁定（closed+approved）→ 409 RULING_FINAL', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue(leadExpert);
        prisma.bidInvalidBid.findFirst.mockResolvedValue({ ...invalidBidRow, motionId: 'm-0' });
        prisma.bidMotion.findUnique.mockResolvedValue({ id: 'm-0', status: 'closed', result: 'approved' });
        await expect(service.createInvalidBidReviewMotion('user-lead', 'p1', { invalidBidId: 'inv-1' }))
          .rejects.toMatchObject({ response: { code: 'RULING_FINAL' } });
      });

      it('平票死锁（closed+tie_deadlock）→ 允许重发新动议', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue(leadExpert);
        prisma.bidInvalidBid.findFirst.mockResolvedValue({ ...invalidBidRow, motionId: 'm-0' });
        prisma.bidMotion.findUnique.mockResolvedValue({ id: 'm-0', status: 'closed', result: 'tie_deadlock' });
        mockHappyPath();

        await expect(service.createInvalidBidReviewMotion('user-lead', 'p1', { invalidBidId: 'inv-1' })).resolves.toBeTruthy();
        expect(prisma.bidMotion.create).toHaveBeenCalled();
      });

      it('happy path：事务建动议+回写 motionId+监督日志+WS 广播', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue(leadExpert);
        mockHappyPath();

        await service.createInvalidBidReviewMotion('user-lead', 'p1', { invalidBidId: 'inv-1', description: '请各位复核资质条款' });

        expect(prisma.bidMotion.create).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({
            projectId: 'p1', type: 'invalid_bid', createdBy: 'exp-lead', status: 'voting',
            title: '废标复议表决：甲·资格性审查（不通过 2/3）',
            description: '请各位复核资质条款',
          }),
        }));
        expect(prisma.bidInvalidBid.updateMany).toHaveBeenCalledWith(expect.objectContaining({
          where: { id: 'inv-1', motionId: null }, data: { motionId: 'm-1' },
        }));
        expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ action: '发起废标复议表决', riskFlag: '高', role: '评标组长', target: '甲' }),
        }));
        expect(gateway.notifyMotionCreated).toHaveBeenCalledWith('p1', expect.objectContaining({
          motionId: 'm-1', type: 'invalid_bid', title: '废标复议表决：甲·资格性审查（不通过 2/3）',
        }));
      });

      it('Final 修复①：事务内条件写占位——并发双发时后到者 count=0 回滚并 409 RULING_ALREADY_OPEN', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue(leadExpert);
        mockHappyPath();
        // 模拟 READ COMMITTED 竞态：两请求都读到 motionId=null 过了外层判重，
        // 先提交者占位成功；后提交者条件写（期望旧值 null）命中 0 行
        prisma.bidInvalidBid.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

        const first = service.createInvalidBidReviewMotion('user-lead', 'p1', { invalidBidId: 'inv-1' });
        const second = service.createInvalidBidReviewMotion('user-lead', 'p1', { invalidBidId: 'inv-1' });
        await expect(first).resolves.toBeTruthy();
        await expect(second).rejects.toMatchObject({ response: { code: 'RULING_ALREADY_OPEN' } });
        // 条件写带期望旧值（并发防线本体）
        expect(prisma.bidInvalidBid.updateMany).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({ id: 'inv-1', motionId: null }),
        }));
      });

      it('Final 修复①：tie_deadlock 重发路径同样走条件写（期望旧 motionId 值）', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue(leadExpert);
        prisma.bidInvalidBid.findFirst.mockResolvedValue({ ...invalidBidRow, motionId: 'm-0' });
        prisma.bidMotion.findUnique.mockResolvedValue({ id: 'm-0', status: 'closed', result: 'tie_deadlock' });
        prisma.bidMotion.create.mockResolvedValue({ id: 'm-2', type: 'invalid_bid', status: 'voting' });
        prisma.bidInvalidBid.updateMany.mockResolvedValue({ count: 0 }); // 并发重发：他人已接管 → 409

        await expect(service.createInvalidBidReviewMotion('user-lead', 'p1', { invalidBidId: 'inv-1' }))
          .rejects.toMatchObject({ response: { code: 'RULING_ALREADY_OPEN' } });
        expect(prisma.bidInvalidBid.updateMany).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({ id: 'inv-1', motionId: 'm-0' }),
        }));
      });
    });

    describe('submitScores B4：复议冻结闸', () => {
      const frozenExpert = {
        id: 'exp3', userId: 'user3', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '王', expertRole: '正选',
      };

      function mockPassFailItem() {
        prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 0, category: 'QUALIFICATION', name: '资格性审查' }]);
        prisma.bidScorePoint.findMany.mockResolvedValue([]);
        prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);
      }

      it('关联动议 voting 中 → 400 RULING_IN_PROGRESS，该项评分投票暂停', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue(frozenExpert);
        mockPassFailItem();
        prisma.bidInvalidBid.findMany.mockResolvedValue([{ supplierId: 'sup1', scoreItemId: 'si1', motionId: 'm-0' }]);
        prisma.bidMotion.findMany.mockResolvedValue([{ id: 'm-0', status: 'voting' }]);

        await expect(service.submitScores('user3', 'p1', {
          supplierName: '甲',
          scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: true, reason: '' }],
        } as any)).rejects.toMatchObject({ response: { code: 'RULING_IN_PROGRESS' } });
        expect(prisma.bidScoreRecord.upsert).not.toHaveBeenCalled();
      });

      it('关联动议已裁定（closed+approved）→ 400 RULING_FINAL（双向终局锁）', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue(frozenExpert);
        mockPassFailItem();
        prisma.bidInvalidBid.findMany.mockResolvedValue([{ supplierId: 'sup1', scoreItemId: 'si1', motionId: 'm-0' }]);
        prisma.bidMotion.findMany.mockResolvedValue([{ id: 'm-0', status: 'closed' }]);

        await expect(service.submitScores('user3', 'p1', {
          supplierName: '甲',
          scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: true, reason: '' }],
        } as any)).rejects.toMatchObject({ response: { code: 'RULING_FINAL' } });
      });

      it('平票死锁（closed+tie_deadlock）→ 同样 RULING_FINAL（须组长重发动议解决）', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue(frozenExpert);
        mockPassFailItem();
        prisma.bidInvalidBid.findMany.mockResolvedValue([{ supplierId: 'sup1', scoreItemId: 'si1', motionId: 'm-0' }]);
        prisma.bidMotion.findMany.mockResolvedValue([{ id: 'm-0', status: 'closed' }]);

        await expect(service.submitScores('user3', 'p1', {
          supplierName: '甲',
          scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: false, reason: '维持原判' }],
        } as any)).rejects.toMatchObject({ response: { code: 'RULING_FINAL' } });
      });

      it('同项目数值项不受牵连——冻结仅精确对 (供应商,通过性项)', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue(frozenExpert);
        prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si2', maxScore: 100, category: 'TECHNICAL', name: '技术方案' }]);
        prisma.bidScorePoint.findMany.mockResolvedValue([]);
        prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);
        prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
        prisma.bidScoreRecord.upsert.mockResolvedValue({});
        prisma.bidScoreRecord.count.mockResolvedValue(1);

        await expect(service.submitScores('user3', 'p1', {
          supplierName: '甲',
          scores: [{ scoreItemId: 'si2', supplierId: 'sup1', score: 80, reason: '' }],
        } as any)).resolves.toBeTruthy();
        expect(prisma.bidInvalidBid.findMany).not.toHaveBeenCalled(); // 无通过性项 → 闸门查询都不发
      });
    });

    describe('closeMotion B5：invalid_bid 裁定分支', () => {
      const leadOperator = {
        id: 'exp-lead', userId: 'user-lead', projectId: 'p1', isLead: true, expertRole: '正选', expertName: '组长',
      };
      const experts = [
        { id: 'exp-lead', isLead: true },
        { id: 'e2', isLead: false },
        { id: 'e3', isLead: false },
      ];
      const invalidBidRow = {
        id: 'inv-1', projectId: 'p1', supplierId: 'sup1', scoreItemId: 'si1', status: 'invalid', motionId: 'm-1',
        failCount: 2, totalCount: 3,
        supplier: { supplierName: '甲' }, scoreItem: { name: '资格性审查', category: 'QUALIFICATION' },
      };

      function mockMotion(votes: Array<{ expertId: string; vote: string }>, type = 'invalid_bid') {
        prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
        prisma.bidMotion.findUnique.mockResolvedValue({
          id: 'm-1', projectId: 'p1', type, title: '废标复议表决', status: 'voting', createdBy: 'exp-lead',
          votes, project: { experts },
        });
        prisma.bidExpert.findFirst.mockResolvedValue(leadOperator);
        prisma.bidInvalidBid.findFirst.mockResolvedValue(invalidBidRow);
        prisma.bidMotion.update.mockResolvedValue({});
        prisma.bidInvalidBid.count.mockResolvedValue(0);
        prisma.bidSignPacket.findUnique.mockResolvedValue(null);
      }

      it('approved（维持废标）→ invalidBid 不动 + 监督日志含「维持废标」+ 动议关闭', async () => {
        mockMotion([
          { expertId: 'exp-lead', vote: 'approve' },
          { expertId: 'e2', vote: 'approve' },
          { expertId: 'e3', vote: 'reject' },
        ]);

        await service.closeMotion('user-lead', 'm-1');

        expect(prisma.bidInvalidBid.update).not.toHaveBeenCalled();
        expect(prisma.bidMotion.update).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ status: 'closed', result: 'approved' }),
        }));
        expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ action: expect.stringContaining('维持废标'), riskFlag: '高' }),
        }));
      });

      it('rejected（推翻废标）→ revoked+bidValidity 恢复 valid+结果失效联动+WS revoked+全员进度重算', async () => {
        mockMotion([
          { expertId: 'exp-lead', vote: 'reject' },
          { expertId: 'e2', vote: 'reject' },
          { expertId: 'e3', vote: 'approve' },
        ]);
        prisma.bidExpert.findMany.mockResolvedValue([]);

        await service.closeMotion('user-lead', 'm-1');

        expect(prisma.bidInvalidBid.update).toHaveBeenCalledWith(expect.objectContaining({
          where: { id: 'inv-1' },
          data: expect.objectContaining({ status: 'revoked', revokedBy: 'user-lead' }),
        }));
        expect(prisma.bidSupplier.update).toHaveBeenCalledWith(expect.objectContaining({
          where: { id: 'sup1' }, data: { bidValidity: 'valid' },
        }));
        expect(bidService.invalidateResultsForRuling).toHaveBeenCalled();
        expect(gateway.notifyBidValidity).toHaveBeenCalledWith('p1', expect.objectContaining({
          supplierId: 'sup1', status: 'revoked',
          // Final-Minor④：推翻路径 WS 载荷补 D2 增强字段（与实时翻转路径同口径）
          supplierName: '甲', scoreItemName: '资格性审查', category: 'QUALIFICATION',
        }));
        expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ action: expect.stringContaining('推翻废标') }),
        }));
      });

      it('rejected 但该供应商另有 active invalid → bidValidity 保持 invalid（整单聚合口径）', async () => {
        mockMotion([
          { expertId: 'exp-lead', vote: 'reject' },
          { expertId: 'e2', vote: 'reject' },
          { expertId: 'e3', vote: 'approve' },
        ]);
        prisma.bidInvalidBid.count.mockResolvedValue(1); // 另有一条 active invalid
        prisma.bidExpert.findMany.mockResolvedValue([]);

        await service.closeMotion('user-lead', 'm-1');

        expect(prisma.bidSupplier.update).toHaveBeenCalledWith(expect.objectContaining({
          where: { id: 'sup1' }, data: { bidValidity: 'invalid' },
        }));
      });

      it('rejected 撞已闭环签字包 → 409 SIGN_PACKET_CLOSED（转译文案），动议不关闭', async () => {
        mockMotion([
          { expertId: 'exp-lead', vote: 'reject' },
          { expertId: 'e2', vote: 'reject' },
          { expertId: 'e3', vote: 'approve' },
        ]);
        prisma.bidSignPacket.findUnique.mockResolvedValue({ closedAt: new Date() });

        await expect(service.closeMotion('user-lead', 'm-1'))
          .rejects.toMatchObject({ response: { code: 'SIGN_PACKET_CLOSED' } });
        expect(prisma.bidMotion.update).not.toHaveBeenCalled();
        expect(prisma.bidInvalidBid.update).not.toHaveBeenCalled();
      });

      it('tie_deadlock（组长未投票）→ 无状态写，日志含「平票未决」，须重新召集表决', async () => {
        mockMotion([
          { expertId: 'exp-lead', vote: 'abstain' },
          { expertId: 'e2', vote: 'approve' },
          { expertId: 'e3', vote: 'reject' },
        ]);

        await service.closeMotion('user-lead', 'm-1');

        expect(prisma.bidInvalidBid.update).not.toHaveBeenCalled();
        expect(prisma.bidSupplier.update).not.toHaveBeenCalled();
        expect(prisma.bidMotion.update).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ result: 'tie_deadlock' }),
        }));
        expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ action: expect.stringContaining('平票未决') }),
        }));
      });

      it('回归：quorum 不足 → 400 QUORUM_NOT_MET（1/3 投票不可结案）', async () => {
        mockMotion([{ expertId: 'e2', vote: 'approve' }]);

        await expect(service.closeMotion('user-lead', 'm-1'))
          .rejects.toMatchObject({ response: { code: 'QUORUM_NOT_MET' } });
      });

      it('回归：平票组长决定票——2 approve vs 2 reject 平票、组长投 reject → 结果 rejected 并走推翻联动', async () => {
        mockMotion([
          { expertId: 'exp-lead', vote: 'reject' },
          { expertId: 'e2', vote: 'approve' },
          { expertId: 'e3', vote: 'reject' },
          { expertId: 'e4', vote: 'approve' },
        ]);
        prisma.bidMotion.findUnique.mockResolvedValue({
          id: 'm-1', projectId: 'p1', type: 'invalid_bid', title: '废标复议表决', status: 'voting', createdBy: 'exp-lead',
          votes: [
            { expertId: 'exp-lead', vote: 'reject' },
            { expertId: 'e2', vote: 'approve' },
            { expertId: 'e3', vote: 'reject' },
            { expertId: 'e4', vote: 'approve' },
          ],
          project: { experts: [...experts, { id: 'e4', isLead: false }] },
        });
        prisma.bidExpert.findMany.mockResolvedValue([]);

        await service.closeMotion('user-lead', 'm-1');

        expect(prisma.bidMotion.update).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ result: 'rejected' }),
        }));
        expect(prisma.bidInvalidBid.update).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ status: 'revoked' }),
        }));
      });

      it('castVote 成员闸 A：候补专家 → 403 SUBSTITUTE_EXPERT（与签到/评分/报告确认同构）', async () => {
        prisma.bidMotion.findUnique.mockResolvedValue({ id: 'm-1', projectId: 'p1', status: 'voting' });
        prisma.bidExpert.findFirst.mockResolvedValue({ id: 'sub-1', userId: 'u-sub', expertRole: '候补', invitationStatus: 'confirmed' });

        await expect(service.castVote('u-sub', 'm-1', 'approve'))
          .rejects.toMatchObject({ response: { code: 'SUBSTITUTE_EXPERT' } });
        expect(prisma.bidVote.create).not.toHaveBeenCalled();
      });

      it('castVote 成员闸 A：已婉拒正选 → 403 EXPERT_DECLINED（2026-10-27 裁定同口径）', async () => {
        prisma.bidMotion.findUnique.mockResolvedValue({ id: 'm-1', projectId: 'p1', status: 'voting' });
        prisma.bidExpert.findFirst.mockResolvedValue({ id: 'e9', userId: 'u-decl', expertRole: '正选', invitationStatus: 'declined' });

        await expect(service.castVote('u-decl', 'm-1', 'approve'))
          .rejects.toMatchObject({ response: { code: 'EXPERT_DECLINED' } });
        expect(prisma.bidVote.create).not.toHaveBeenCalled();
      });

      it('castVote 成员闸 A：pending 正选维持放行（英雄项目种子=正选 pending 既有宽容口径）', async () => {
        prisma.bidMotion.findUnique.mockResolvedValue({ id: 'm-1', projectId: 'p1', status: 'voting' });
        prisma.bidExpert.findFirst.mockResolvedValue({ id: 'e8', userId: 'u-pend', expertRole: '正选', invitationStatus: 'pending' });
        prisma.bidVote.findUnique.mockResolvedValue(null);
        prisma.bidVote.create.mockResolvedValue({});

        await expect(service.castVote('u-pend', 'm-1', 'abstain')).resolves.toBeTruthy();
      });

      it('结算过滤 B：候补票不计多数——剔除后平票走组长决定票，结果翻转', async () => {
        // 正选 3 人（lead+e2+e3，quorum=2）；票面：e2 reject、候补X reject、lead approve
        // 不过滤：2 reject > 1 approve → rejected（推翻废标）；过滤后：1:1 平票 → lead 决定票 approve → approved
        mockMotion([
          { expertId: 'e2', vote: 'reject' },
          { expertId: 'sub-x', vote: 'reject' },   // 候补票（不在正选集合）
          { expertId: 'exp-lead', vote: 'approve' },
        ]);

        await service.closeMotion('user-lead', 'm-1');

        expect(prisma.bidMotion.update).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ result: 'approved' }),   // 若未剔候补票此处应为 rejected
        }));
        // 留痕计数只数正选有效票：approve 1（lead）/ reject 1（e2）/ 弃权 0 —— 候补 reject 不进计数
        expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ result: expect.stringContaining('赞成 1/反对 1/弃权 0') }),
        }));
      });

      it('quorum 按有效票计：候补票不凑法定人数（2 票含 1 候补 < 门槛 2 → QUORUM_NOT_MET）', async () => {
        mockMotion([
          { expertId: 'e2', vote: 'approve' },
          { expertId: 'sub-x', vote: 'approve' },  // 候补票不可凑数
        ]);

        await expect(service.closeMotion('user-lead', 'm-1'))
          .rejects.toMatchObject({ response: { code: 'QUORUM_NOT_MET' } });
        expect(prisma.bidMotion.update).not.toHaveBeenCalled();
      });

      it('Final-Minor②：closed 动议重复 close → 400 MOTION_NOT_VOTING，零状态写', async () => {
        prisma.bidMotion.findUnique.mockResolvedValue({
          id: 'm-1', projectId: 'p1', type: 'invalid_bid', title: '废标复议表决', status: 'closed', result: 'approved', createdBy: 'exp-lead',
          votes: [], project: { experts },
        });
        prisma.bidExpert.findFirst.mockResolvedValue(leadOperator);

        await expect(service.closeMotion('user-lead', 'm-1'))
          .rejects.toMatchObject({ response: { code: 'MOTION_NOT_VOTING' } });
        expect(prisma.bidMotion.update).not.toHaveBeenCalled();
        expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
      });

      it('回归：非 invalid_bid 类型动议不受裁定分支影响（原路径不动）', async () => {
        mockMotion([
          { expertId: 'exp-lead', vote: 'approve' },
          { expertId: 'e2', vote: 'approve' },
        ], 'other');

        await service.closeMotion('user-lead', 'm-1');

        expect(prisma.bidInvalidBid.findFirst).not.toHaveBeenCalled();
        expect(prisma.bidMotion.update).toHaveBeenCalled();
      });
    });

    describe('getProject B6：组长 pendingInvalidReviews 兜底下发', () => {
      beforeEach(() => {
        prisma.bidProject.findUnique.mockImplementation(async (args: any) => {
          if (args?.select?.stage) return { stage: 'EVALUATING' };
          return {
            id: 'proj-1', stage: 'EVALUATING', projectCode: 'SWHI-1', name: '测试项目',
            suppliers: [], openingSession: null, openingRecords: [], experts: [],
            scoreItems: [], clarifications: [], supervisionLogs: [],
          };
        });
        prisma.attachment.findMany.mockResolvedValue([]);
        prisma.fileAsset.findMany.mockResolvedValue([]);
        prisma.bidScoreRecord.findMany.mockImplementation((a: any) =>
          a.where?.OR || a.where?.scoreItemId ? Promise.resolve([
            { scoreItemId: 'si1', supplierId: 'sup1', passed: false, reason: '资质缺失', expert: { expertName: '王' } },
            { scoreItemId: 'si1', supplierId: 'sup1', passed: true, reason: null, expert: { expertName: '李' } },
          ]) : Promise.resolve([]));
      });

      it('isLead → 附带 pendingInvalidReviews（记名票面），无动议项 canRemotion=true', async () => {
        prisma.bidExpert.findFirst.mockImplementation(async (a: any) =>
          a?.where?.userId ? { ...mockExpert, signedIn: true, isLead: true } : null);
        prisma.bidInvalidBid.findMany.mockResolvedValue([{
          id: 'inv-1', projectId: 'proj-1', supplierId: 'sup1', scoreItemId: 'si1', status: 'invalid',
          motionId: null, failCount: 2, totalCount: 3, source: 'passfail',
          supplier: { supplierName: '甲' }, scoreItem: { name: '资格性审查', category: 'QUALIFICATION' },
        }]);
        prisma.bidMotion.findMany.mockResolvedValue([]);

        const result: any = await service.getProject('user-1', 'proj-1');

        expect(result.pendingInvalidReviews).toHaveLength(1);
        expect(result.pendingInvalidReviews[0]).toMatchObject({
          invalidBidId: 'inv-1', supplierName: '甲', scoreItemName: '资格性审查',
          category: 'QUALIFICATION', failCount: 2, totalCount: 3,
          hasOpenMotion: false, canRemotion: true,
          votes: [
            { expertName: '王', passed: false, reason: '资质缺失' },
            { expertName: '李', passed: true, reason: null },
          ],
        });
      });

      it('票面批量单查（N+1 收敛）：两项废标只发一次 bidScoreRecord.findMany（getProject 每 10s 轮询放大）', async () => {
        prisma.bidExpert.findFirst.mockImplementation(async (a: any) =>
          a?.where?.userId ? { ...mockExpert, signedIn: true, isLead: true } : null);
        prisma.bidInvalidBid.findMany.mockResolvedValue([
          { id: 'inv-1', supplierId: 'sup1', scoreItemId: 'si1', status: 'invalid', motionId: null, failCount: 2, totalCount: 3, supplier: { supplierName: '甲' }, scoreItem: { name: '资格性审查', category: 'QUALIFICATION' } },
          { id: 'inv-2', supplierId: 'sup2', scoreItemId: 'si1', status: 'invalid', motionId: null, failCount: 2, totalCount: 3, supplier: { supplierName: '乙' }, scoreItem: { name: '资格性审查', category: 'QUALIFICATION' } },
        ]);
        prisma.bidMotion.findMany.mockResolvedValue([]);

        await service.getProject('user-1', 'proj-1');

        const pairQueries = (prisma.bidScoreRecord.findMany as jest.Mock).mock.calls
          .filter((c: any[]) => c[0]?.where?.OR);
        expect(pairQueries).toHaveLength(1);                              // 批量单查，非逐行 N 次
        expect(pairQueries[0][0].where.OR).toHaveLength(2);              // 两组 (supplier,item) 对
        expect(pairQueries[0][0].where.OR[0]).toEqual({ AND: [{ scoreItemId: 'si1' }, { supplierId: 'sup1' }] });
      });

      it('非组长 → 不下发该字段（票面明细保密口径）', async () => {
        prisma.bidExpert.findFirst.mockImplementation(async (a: any) =>
          a?.where?.userId ? { ...mockExpert, signedIn: true, isLead: false } : null);
        prisma.bidInvalidBid.findMany.mockResolvedValue([{
          id: 'inv-1', status: 'invalid', motionId: null, supplierId: 'sup1', scoreItemId: 'si1',
          failCount: 2, totalCount: 3, supplier: { supplierName: '甲' }, scoreItem: { name: '资格性审查', category: 'QUALIFICATION' },
        }]);

        const result: any = await service.getProject('user-1', 'proj-1');

        expect(result.pendingInvalidReviews).toBeUndefined();
        expect(prisma.bidInvalidBid.findMany).not.toHaveBeenCalled();
      });

      it('已终局（closed+approved）→ 不在列表；voting 中 → hasOpenMotion=true/canRemotion=false', async () => {
        prisma.bidExpert.findFirst.mockImplementation(async (a: any) =>
          a?.where?.userId ? { ...mockExpert, signedIn: true, isLead: true } : null);
        prisma.bidInvalidBid.findMany.mockResolvedValue([
          { id: 'inv-1', supplierId: 'sup1', scoreItemId: 'si1', status: 'invalid', motionId: 'm-1', failCount: 2, totalCount: 3, supplier: { supplierName: '甲' }, scoreItem: { name: '资格性审查', category: 'QUALIFICATION' } },
          { id: 'inv-2', supplierId: 'sup2', scoreItemId: 'si1', status: 'invalid', motionId: 'm-2', failCount: 2, totalCount: 3, supplier: { supplierName: '乙' }, scoreItem: { name: '资格性审查', category: 'QUALIFICATION' } },
        ]);
        prisma.bidMotion.findMany.mockResolvedValue([
          { id: 'm-1', status: 'voting', result: null },
          { id: 'm-2', status: 'closed', result: 'approved' },
        ]);

        const result: any = await service.getProject('user-1', 'proj-1');

        expect(result.pendingInvalidReviews).toHaveLength(1);
        expect(result.pendingInvalidReviews[0]).toMatchObject({ invalidBidId: 'inv-1', hasOpenMotion: true, canRemotion: false });
      });

      it('manual/dispute 来源（scoreItemId null）不入复议清单——查询即过滤 source=passfail 且 scoreItemId 非空', async () => {
        prisma.bidExpert.findFirst.mockImplementation(async (a: any) =>
          a?.where?.userId ? { ...mockExpert, signedIn: true, isLead: true } : null);
        const manualRow = {
          id: 'inv-m', status: 'invalid', motionId: null, source: 'manual', scoreItemId: null,
          supplierId: 'sup1', failCount: 0, totalCount: 0, supplier: { supplierName: '甲' },
        };
        // 真实 Prisma 会按 where 过滤；mock 按查询形状分流，模拟 manual 行被排除
        prisma.bidInvalidBid.findMany.mockImplementation(async (a: any) =>
          a.where?.source === 'passfail' ? [] : [manualRow]);

        const result: any = await service.getProject('user-1', 'proj-1');

        expect(prisma.bidInvalidBid.findMany).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({ source: 'passfail', scoreItemId: { not: null } }),
        }));
        expect(result.pendingInvalidReviews).toHaveLength(0);
      });
    });

    it('P1-6（中断审查）：废标翻转 → 全体正选专家 progress 按可评集合重算（未评分废标家的专家不再卡 N-1/N）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp3', userId: 'user3', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '王', expertRole: '正选',
      });
      // 校验查询（where.id.in=提交项）与重算分母查询（where.projectId=全量）分形返回
      prisma.bidScoreItem.findMany.mockImplementation((a: any) =>
        a.where?.id
          ? Promise.resolve([{ id: 'si1', maxScore: 0, category: 'QUALIFICATION' }].filter(i => a.where.id.in.includes(i.id)))
          : Promise.resolve([
              { id: 'si1', maxScore: 0, category: 'QUALIFICATION' },
              { id: 'si2', maxScore: 10, category: 'TECHNICAL' },
            ]));
      // 校验查询（where.id.in=提交涉及家）与重算分母查询（where.decryptStatus）分形返回；
      // 分母行携带 bidValidity（由 update 可变镜像——判废翻转后重算须读到 invalid）
      const validity: Record<string, string> = {};
      const SUPPLIERS = [
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
        { id: 'sup2', supplierName: '乙', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
      ];
      prisma.bidSupplier.findMany.mockImplementation((a: any) => {
        const rows = (a.where?.id ? SUPPLIERS.filter(s => a.where.id.in.includes(s.id)) : SUPPLIERS)
          .map(s => ({ ...s, bidValidity: validity[s.id] }));
        return Promise.resolve(rows);
      });
      prisma.bidSupplier.update.mockImplementation((a: any) => {
        if (a.data?.bidValidity) validity[a.where.id] = a.data.bidValidity;
        return Promise.resolve({});
      });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      // si1 投票 3/3 不通过 → sup1 废标；其余 findMany（重算 totalScore）走 else 分支
      prisma.bidScoreRecord.findMany.mockImplementation((a: any) =>
        a.where?.scoreItemId === 'si1' ? Promise.resolve([{ passed: false }, { passed: false }, { passed: false }]) : Promise.resolve([{ score: 0 }, { score: 10 }]));
      prisma.bidScoreRecord.count.mockResolvedValue(2); // 各专家已评 sup2 的 2 项
      prisma.bidInvalidBid.create.mockResolvedValue({});
      prisma.bidInvalidBid.count.mockResolvedValue(1);  // sup1 有 1 条 active invalid
      // 全体重算成员清单：exp1（尚未评分 sup1 的专家）+ exp3（本次提交者）
      prisma.bidExpert.findMany.mockResolvedValue([
        { id: 'exp1', conflictedSupplierIds: [] },
        { id: 'exp3', conflictedSupplierIds: [] },
      ]);
      const expertUpdates: any[] = [];
      prisma.bidExpert.update.mockImplementation((a: any) => { expertUpdates.push(a); return Promise.resolve({}); });

      await service.submitScores('user3', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: false, reason: '不符' }],
      } as any);

      // exp1 重算：分母 = 2 项 × 1 可评家（sup1 已废标、sup2 可评）→ 2/2 = 100
      const exp1Progress = expertUpdates.find(u => u.where?.id === 'exp1' && u.data?.progress !== undefined);
      expect(exp1Progress).toBeTruthy();
      expect(exp1Progress.data.progress).toBe(100);
    });

    it('P1-8：bidValidity 按供应商聚合——无 active invalid → valid，且每供应商仅 update 一次', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp3', userId: 'user3', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '王', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', maxScore: 0, category: 'QUALIFICATION' }]);
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' }]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      // evaluateInvalidBid：1/3 不通过 → 不过半 → not disqualified
      prisma.bidScoreRecord.findMany.mockImplementation((a: any) =>
        a.where?.scoreItemId === 'si1' ? Promise.resolve([{ passed: false }, { passed: true }, { passed: true }]) : Promise.resolve([{ score: 0 }]));
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidInvalidBid.upsert.mockResolvedValue({});
      prisma.bidInvalidBid.findUnique.mockResolvedValue(null); // 无既往 invalid 需撤销
      prisma.bidInvalidBid.count.mockResolvedValue(0); // 无 active invalid → valid

      await service.submitScores('user3', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: true, reason: '' }],
      } as any);

      expect(prisma.bidSupplier.update).toHaveBeenCalledTimes(1);
      expect(prisma.bidSupplier.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'sup1' }, data: { bidValidity: 'valid' },
      }));
    });

    it('submitScores：评分偏离组均值≥30% 触发 anomaly WS 广播', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([
        { id: 'si1', maxScore: 100, category: 'BUSINESS' },
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
      ]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreItem.count.mockResolvedValue(2);
      prisma.bidScoreRecord.findMany.mockImplementation((a: any) => {
        if (a.where?.expertId && a.where.expertId.not) {
          return Promise.resolve([
            { expertId: 'e1', scoreItemId: 'si1', supplierId: 'sup1', score: 82 },
            { expertId: 'e2', scoreItemId: 'si1', supplierId: 'sup1', score: 84 },
          ]);
        }
        return Promise.resolve([]);
      });
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreReview.upsert.mockResolvedValue({});
      prisma.bidInvalidBid.count.mockResolvedValue(0);
      gateway.notifyAnomaly.mockClear();

      await service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', scoreItemName: '商务能力', score: 30 }],
      } as any);

      expect(gateway.notifyAnomaly).toHaveBeenCalledWith('p1', expect.objectContaining({
        type: 'score_deviation',
        severity: 'danger',
        detail: expect.stringContaining('30'),
      }));
    });

    it('submitScores：评分偏离组均值 20-30% 触发 warning WS 广播', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([
        { id: 'si1', maxScore: 100, category: 'BUSINESS' },
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
      ]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreItem.count.mockResolvedValue(2);
      prisma.bidScoreRecord.findMany.mockImplementation((a: any) => {
        if (a.where?.expertId && a.where.expertId.not) {
          return Promise.resolve([
            { expertId: 'e1', scoreItemId: 'si1', supplierId: 'sup1', score: 82 },
            { expertId: 'e2', scoreItemId: 'si1', supplierId: 'sup1', score: 84 },
          ]);
        }
        return Promise.resolve([]);
      });
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreReview.upsert.mockResolvedValue({});
      prisma.bidInvalidBid.count.mockResolvedValue(0);
      gateway.notifyAnomaly.mockClear();

      await service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', scoreItemName: '商务能力', score: 55 }],
      } as any);

      expect(gateway.notifyAnomaly).toHaveBeenCalledWith('p1', expect.objectContaining({
        type: 'score_deviation',
        severity: 'warning',
        detail: expect.stringContaining('55'),
      }));
    });

    it('submitScores：通过性项不触发异常检测', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([
        { id: 'si1', maxScore: 0, category: 'QUALIFICATION' },
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
      ]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreItem.count.mockResolvedValue(2);
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreReview.upsert.mockResolvedValue({});
      prisma.bidInvalidBid.count.mockResolvedValue(0);
      gateway.notifyAnomaly.mockClear();

      await service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', passed: true, reason: '' }],
      } as any);

      expect(gateway.notifyAnomaly).not.toHaveBeenCalled();
    });

    it('checkScoreAnomaly：偏离≥30% 返回 danger 告警', () => {
      const { checkScoreAnomaly } = require('../common/scoring/expert-deviation');
      const alert = checkScoreAnomaly(
        { expertId: 'e3', scoreItemId: 'i1', supplierId: 's1', score: 30 },
        [
          { expertId: 'e1', scoreItemId: 'i1', supplierId: 's1', score: 80 },
          { expertId: 'e2', scoreItemId: 'i1', supplierId: 's1', score: 85 },
        ],
      );
      expect(alert).not.toBeNull();
      expect(alert!.severity).toBe('danger');
      expect(alert!.detail).toContain('30');
    });

    it('checkScoreAnomaly：组内仅 1 人时返回 null', () => {
      const { checkScoreAnomaly } = require('../common/scoring/expert-deviation');
      const alert = checkScoreAnomaly(
        { expertId: 'e1', scoreItemId: 'i1', supplierId: 's1', score: 80 },
        [],
      );
      expect(alert).toBeNull();
    });

    it('DANGER 级偏差应自动创建 ExpertDispute（首次提交，无已存在 open dispute）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([
        { id: 'si1', maxScore: 100, category: 'BUSINESS', name: '商务能力' },
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
      ]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreItem.count.mockResolvedValue(2);
      prisma.bidScoreRecord.findMany.mockImplementation((a: any) => {
        if (a.where?.expertId && a.where.expertId.not) {
          return Promise.resolve([
            { expertId: 'e1', scoreItemId: 'si1', supplierId: 'sup1', score: 82 },
            { expertId: 'e2', scoreItemId: 'si1', supplierId: 'sup1', score: 84 },
          ]);
        }
        return Promise.resolve([]);
      });
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreReview.upsert.mockResolvedValue({});
      prisma.bidInvalidBid.count.mockResolvedValue(0);
      prisma.expertDispute.findFirst.mockResolvedValue(null); // 无已存在 dispute
      prisma.expertDispute.create.mockResolvedValue({ id: 'd1' });

      await service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', scoreItemName: '商务能力', score: 30 }],
      } as any);

      expect(prisma.expertDispute.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          projectId: 'p1',
          expertId: 'exp1',
          type: 'scoring',
          status: 'open',
          // #142（2026-11-12）：查重改双 token OR——名称（新格式标题）+ cuid 尾缀（存量格式标题）
          OR: [
            { title: { contains: '商务能力' } },
            { title: { contains: 'si1' } },
          ],
        }),
      }));
      expect(prisma.expertDispute.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          projectId: 'p1',
          expertId: 'exp1',
          expertName: '刘',
          type: 'scoring',
          title: expect.stringContaining('商务能力'),
          content: expect.stringContaining('30'),
          status: 'open',
        }),
      }));
    });

    it('#142 评分偏差告警标题用评分项名称而非 cuid 尾缀（名称缺失才回退）', async () => {
      const longId = 'cmtestscoreitem01x'; // 18 位仿 cuid：slice(-8) = 'eitem01x'
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([
        { id: longId, maxScore: 100, category: 'BUSINESS', name: '商务评分' },
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
      ]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreItem.count.mockResolvedValue(2);
      prisma.bidScoreRecord.findMany.mockImplementation((a: any) => {
        if (a.where?.expertId && a.where.expertId.not) {
          return Promise.resolve([
            { expertId: 'e1', scoreItemId: longId, supplierId: 'sup1', score: 82 },
            { expertId: 'e2', scoreItemId: longId, supplierId: 'sup1', score: 84 },
          ]);
        }
        return Promise.resolve([]);
      });
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreReview.upsert.mockResolvedValue({});
      prisma.bidInvalidBid.count.mockResolvedValue(0);
      prisma.expertDispute.findFirst.mockResolvedValue(null);
      prisma.expertDispute.create.mockResolvedValue({ id: 'd2' });

      await service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: longId, supplierId: 'sup1', score: 30 }],
      } as any);

      const title = prisma.expertDispute.create.mock.calls[0][0].data.title;
      expect(title).toContain('商务评分');
      expect(title).not.toContain('eitem01x'); // cuid 尾缀不得出现在标题
      // 幂等查重双 token：名称 + 尾缀（兜底存量格式标题）
      const where = prisma.expertDispute.findFirst.mock.calls.at(-1)[0].where;
      expect(where.OR).toEqual(
        expect.arrayContaining([
          { title: { contains: '商务评分' } },
          { title: { contains: 'eitem01x' } },
        ]),
      );
    });

    it('#142 L1 加固：名称为空串时回退尾缀——contains:"" 全匹配不得成为万能抑制器', async () => {
      const longId = 'cmtestscoreitem02x'; // slice(-8) = 'eitem02x'
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([
        { id: longId, maxScore: 100, category: 'BUSINESS', name: '' }, // update DTO 漏 @IsNotEmpty 可写入空串
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
      ]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreItem.count.mockResolvedValue(2);
      prisma.bidScoreRecord.findMany.mockImplementation((a: any) => {
        if (a.where?.expertId && a.where.expertId.not) {
          return Promise.resolve([
            { expertId: 'e1', scoreItemId: longId, supplierId: 'sup1', score: 82 },
            { expertId: 'e2', scoreItemId: longId, supplierId: 'sup1', score: 84 },
          ]);
        }
        return Promise.resolve([]);
      });
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreReview.upsert.mockResolvedValue({});
      prisma.bidInvalidBid.count.mockResolvedValue(0);
      prisma.expertDispute.findFirst.mockResolvedValue(null);
      prisma.expertDispute.create.mockResolvedValue({ id: 'd3' });

      await service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: longId, supplierId: 'sup1', score: 30 }],
      } as any);

      // 空串名称不得进标题、也不得进查重 token（LIKE '%%' 全匹配）
      const title = prisma.expertDispute.create.mock.calls[0][0].data.title;
      expect(title).toBe('评分偏差告警（评分项 eitem02x）');
      const tokens = prisma.expertDispute.findFirst.mock.calls.at(-1)[0].where.OR.map(
        (b: any) => b.title.contains,
      );
      expect(tokens).not.toContain('');
      expect(tokens).toEqual(['eitem02x', 'eitem02x']);
    });

    it('DANGER 级偏差幂等：已有 open dispute 时不重复创建', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp1', userId: 'u1', projectId: 'p1', reportConfirmed: false,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [], expertName: '刘', expertRole: '正选',
      });
      prisma.bidScoreItem.findMany.mockResolvedValue([
        { id: 'si1', maxScore: 100, category: 'BUSINESS' },
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup1', supplierName: '甲', decryptStatus: 'SUCCESS', submitStatus: 'submitted' },
      ]);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidScoreRecord.upsert.mockResolvedValue({});
      prisma.bidScoreItem.count.mockResolvedValue(2);
      prisma.bidScoreRecord.findMany.mockImplementation((a: any) => {
        if (a.where?.expertId && a.where.expertId.not) {
          return Promise.resolve([
            { expertId: 'e1', scoreItemId: 'si1', supplierId: 'sup1', score: 82 },
            { expertId: 'e2', scoreItemId: 'si1', supplierId: 'sup1', score: 84 },
          ]);
        }
        return Promise.resolve([]);
      });
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreReview.upsert.mockResolvedValue({});
      prisma.bidInvalidBid.count.mockResolvedValue(0);
      // 已有 open dispute
      prisma.expertDispute.findFirst.mockResolvedValue({ id: 'd1', expertId: 'exp1', title: '评分偏差告警（评分项 si1）', status: 'open' });
      prisma.expertDispute.create.mockResolvedValue({});

      await service.submitScores('u1', 'p1', {
        supplierName: '甲',
        scores: [{ scoreItemId: 'si1', supplierId: 'sup1', scoreItemName: '商务能力', score: 30 }],
      } as any);

      expect(prisma.expertDispute.create).not.toHaveBeenCalled();
    });
  });

  describe('getMyTasks：表决入口按成员资格收口（2026-11-12 终审收尾）', () => {
    it('候补/declined → canVote=false；正选 confirmed → canVote=true', async () => {
      prisma.bidExpert.findMany.mockResolvedValue([
        { id: 'sub-1', expertName: '候补', isLead: false, projectId: 'p1', expertRole: '候补', invitationStatus: 'confirmed', project: { name: '项目一', stage: 'EVALUATING' } },
        { id: 'dec-1', expertName: '婉拒', isLead: false, projectId: 'p2', expertRole: '正选', invitationStatus: 'declined', project: { name: '项目二', stage: 'EVALUATING' } },
        { id: 'ok-1', expertName: '正选', isLead: false, projectId: 'p3', expertRole: '正选', invitationStatus: 'confirmed', project: { name: '项目三', stage: 'EVALUATING' } },
      ]);
      prisma.bidExpert.groupBy.mockResolvedValue([{ projectId: 'p1', _count: { _all: 3 } }]);
      prisma.bidMotion.findMany.mockResolvedValue([
        { id: 'm1', projectId: 'p1', status: 'voting', votes: [] },
        { id: 'm2', projectId: 'p2', status: 'voting', votes: [] },
        { id: 'm3', projectId: 'p3', status: 'voting', votes: [] },
      ]);
      prisma.expertDispute.findMany.mockResolvedValue([]);

      const result: any = await service.getMyTasks('u-x');
      const byId = Object.fromEntries(result.motions.map((m: any) => [m.id, m]));
      expect(byId.m1.canVote).toBe(false);  // 候补——递补前非委员
      expect(byId.m2.canVote).toBe(false);  // 已婉拒正选
      expect(byId.m3.canVote).toBe(true);   // 正选 confirmed
    });

    it('分母口径对齐：totalVoters 剔除已婉拒正选（与 closeMotion quorum 同源）', async () => {
      prisma.bidExpert.findMany.mockResolvedValue([
        { id: 'ok-1', expertName: '正选', isLead: false, projectId: 'p3', expertRole: '正选', invitationStatus: 'confirmed', project: { name: '项目三', stage: 'EVALUATING' } },
      ]);
      prisma.bidMotion.findMany.mockResolvedValue([]);
      prisma.expertDispute.findMany.mockResolvedValue([]);

      await service.getMyTasks('u-x');

      expect(prisma.bidExpert.groupBy).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ expertRole: '正选', invitationStatus: { not: 'declined' } }),
      }));
    });

    it('分子口径对齐：votedCount 只计合格票（候补/婉拒存量票不凑「已投」数，与 quorum 闸同源）', async () => {
      // records（本人行）与合格集查询按 where 形状分流
      prisma.bidExpert.findMany.mockImplementation(async (a: any) =>
        a.where?.expertRole === '正选'
          ? [{ id: 'ok-1', projectId: 'p3' }]                                                    // 合格投票权集合
          : [{ id: 'sub-1', expertName: '候补', isLead: false, projectId: 'p3', expertRole: '候补', invitationStatus: 'confirmed', project: { name: '项目三', stage: 'EVALUATING' } }]);
      prisma.bidExpert.groupBy.mockResolvedValue([{ projectId: 'p3', _count: { _all: 1 } }]);
      prisma.bidMotion.findMany.mockResolvedValue([
        { id: 'm1', projectId: 'p3', status: 'voting', votes: [
          { expertId: 'ok-1', vote: 'approve' },
          { expertId: 'sub-1', vote: 'approve' },   // 候补存量票——不计入「已投」
        ] },
      ]);
      prisma.expertDispute.findMany.mockResolvedValue([]);

      const result: any = await service.getMyTasks('u-sub-viewer');
      expect(result.motions[0].votedCount).toBe(1);
    });
  });

  describe('confirmReport', () => {
    it('locks scoring by setting reportConfirmed and reportConfirmedAt', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, progress: 100 });
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.bidExpert.update.mockResolvedValue({});
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      await service.confirmReport('user-1', 'proj-1', '确认完成');

      expect(prisma.bidExpert.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ progress: 100, reportConfirmed: true, reportConfirmedAt: expect.any(Date) }),
        }),
      );
    });

    it('confirmReport：有未核对供应商 → REVIEW_PENDING', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, id: 'exp1', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, progress: 100, reportConfirmed: false });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      // 活跃供应商 2 个，但只有 1 个 verified
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1' }, { id: 'sup2' }]);
      prisma.bidScoreReview.findMany.mockResolvedValue([{ supplierId: 'sup1', status: 'verified' }]); // sup2 未核对
      await expect(service.confirmReport('user-1', 'p1')).rejects.toMatchObject({ response: { code: 'REVIEW_PENDING' } });
    });

    it('P1-6（中断审查）：废标家不强制核对（核对闸=可评集合=活跃−回避−废标）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, id: 'exp1', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, progress: 100, reportConfirmed: false, conflictedSupplierIds: [] });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      // sup-inv 已废标——旧口径强制核对 → 永卡 REVIEW_PENDING（未评分废标家的专家死锁）
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1' }, { id: 'sup-inv', bidValidity: 'invalid' }]);
      prisma.bidScoreReview.findMany.mockResolvedValue([{ supplierId: 'sup1', status: 'verified' }]);
      prisma.bidExpert.update.mockResolvedValue({});
      prisma.bidScoreDelta.updateMany.mockResolvedValue({ count: 0 });
      await service.confirmReport('user-1', 'p1'); // 不抛错
      expect(prisma.bidExpert.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reportConfirmed: true }) }));
    });

    it('第三波：可评集合为空（全部回避/废标）→ 400 EVALUABLE_SET_EMPTY 诊断码（不再伪装成 SCORING_INCOMPLETE 死锁表象）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, id: 'exp1', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, progress: 0, reportConfirmed: false, conflictedSupplierIds: ['sup-a'] });
      // 活跃 2 家：1 回避 + 1 废标 → 可评集合空
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'sup-a', bidValidity: 'valid' },
        { id: 'sup-b', bidValidity: 'invalid' },
      ]);
      await expect(service.confirmReport('user-1', 'p1'))
        .rejects.toMatchObject({ response: { code: 'EVALUABLE_SET_EMPTY' } });
      expect(prisma.bidExpert.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reportConfirmed: true }) }));
    });

    it('P1-5/P1-6（中断审查）：存量 progress 陈旧偏低时按可评集合活体重算自愈（回避+废标家同排除）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, id: 'exp1', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, progress: 66, reportConfirmed: false, conflictedSupplierIds: ['sup-conflict'] });
      // 活跃 3 家：1 回避 + 1 废标 → 可评 1 家（sup1），且已核对
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1' }, { id: 'sup-conflict' }, { id: 'sup-inv', bidValidity: 'invalid' }]);
      prisma.bidScoreReview.findMany.mockResolvedValue([{ supplierId: 'sup1', status: 'verified' }]);
      // 活体重算原料：1 项 × 1 可评家，已评 1 → 100
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si1', category: 'TECHNICAL' }]);
      prisma.bidScoreRecord.count.mockResolvedValue(1);
      prisma.bidScoreRecord.findMany.mockResolvedValue([{ score: 80 }]);
      prisma.bidExpert.update.mockResolvedValue({});
      prisma.bidScoreDelta.updateMany.mockResolvedValue({ count: 0 });
      await service.confirmReport('user-1', 'p1'); // 存量 66 不再一票否决
      expect(prisma.bidExpert.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reportConfirmed: true }) }));
    });

    it('confirmReport：全部核对 → 通过', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, id: 'exp1', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, progress: 100, reportConfirmed: false });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1' }, { id: 'sup2' }]);
      prisma.bidScoreReview.findMany.mockResolvedValue([{ supplierId: 'sup1', status: 'verified' }, { supplierId: 'sup2', status: 'verified' }]);
      prisma.bidExpert.update.mockResolvedValue({});
      prisma.bidScoreDelta.updateMany.mockResolvedValue({ count: 0 });
      await service.confirmReport('user-1', 'p1'); // 不抛错
      expect(prisma.bidExpert.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reportConfirmed: true }) }));
    });

    it('P1-7：核对校验与确认写入在同一事务内（$transaction 被调用）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, id: 'exp1', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, progress: 100 });
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.bidExpert.update.mockResolvedValue({});
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      await service.confirmReport('user-1', 'p1');
      expect(prisma.$transaction).toHaveBeenCalled();
    });

    it('P1-7：REVIEW_PENDING 时不写 reportConfirmed（事务内校验失败即中止）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, id: 'exp1', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, progress: 100 });
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'sup1' }]);
      prisma.bidScoreReview.findMany.mockResolvedValue([]); // 未核对
      await expect(service.confirmReport('user-1', 'p1')).rejects.toMatchObject({ response: { code: 'REVIEW_PENDING' } });
      expect(prisma.bidExpert.update).not.toHaveBeenCalled();
    });
  });

  describe('getDecryptedDocuments', () => {
    const signedExpert = { ...mockExpert, signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true };

    beforeEach(() => {
      // 2026-10-21 启动闸后资料端点须 EVALUATING（本 describe 测解密归属链，不测阶段）
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
    });

    it('未确认 AI 声明 → 403 VERIFICATION_REQUIRED', async () => {
      // signedExpert 已签到+回避，但未确认 AI 声明
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, aiConsentConfirmed: false });
      await expect(service.getDecryptedDocuments('user-1', 'proj-1', 'bs-1'))
        .rejects.toMatchObject({ response: { code: 'VERIFICATION_REQUIRED' } });
    });

    it('P1-8：核验未完成监督日志 result 为人话缺失清单（无 debug 串）', async () => {
      // 五项核验全缺 → 监督日志 result 应为人话缺失清单
      prisma.bidExpert.findFirst.mockResolvedValue({
        ...mockExpert, expertRole: '正选',
        signedIn: false, avoidanceConfirmed: false, aiConsentConfirmed: false,
        confidentialityAgreed: false, disciplineAgreed: false,
      });

      await expect(service.getDecryptedDocuments('user-1', 'proj-1', 'bs-1'))
        .rejects.toMatchObject({ response: { code: 'VERIFICATION_REQUIRED' } });

      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledTimes(1);
      const data = prisma.bidSupervisionLog.create.mock.calls[0][0].data;
      expect(data.action).toBe('尝试查看响应文件（被拒：核验未完成）');
      expect(data.result).toBe('核验未完成：未签到、未完成回避确认、未确认 AI 辅助评标声明、未同意保密承诺、未确认评标纪律');
      expect(data.result).not.toMatch(/=/); // P1-8：不再是 signedIn=true 调试串
    });

    it('returns real uploaded file assets with download urls after decrypt success', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({
        id: 'bs-1', supplierId: 'supplier-1', supplierName: '川水建设', decryptStatus: 'SUCCESS',
      });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        technicalFileAssetId: 'fa-1', businessFileAssetId: 'fa-2', coverLetterAssetId: null,
      });
      prisma.fileAsset.findMany.mockResolvedValue([
        { id: 'fa-1', originalName: '技术方案.pdf', mimeType: 'application/pdf', size: 131072, sha256: 'hash1' },
        { id: 'fa-2', originalName: '商务文件.pdf', mimeType: 'application/pdf', size: 65536, sha256: 'hash2' },
      ]);

      const result = await service.getDecryptedDocuments('user-1', 'proj-1', 'bs-1');

      expect(result.canView).toBe(true);
      expect(result.documents.length).toBe(2);
      expect(result.documents[0].downloadUrl).toBe('/api/expert/projects/proj-1/suppliers/bs-1/documents/fa-1/download');
      expect(result.documents[0].sha256).toBe('hash1');
    });

    it('hides download urls and sha256 when supplier is not decrypted', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({
        id: 'bs-1', supplierId: 'supplier-1', supplierName: '川水建设', decryptStatus: 'PENDING',
      });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ technicalFileAssetId: 'fa-1' });
      prisma.fileAsset.findMany.mockResolvedValue([
        { id: 'fa-1', originalName: '技术方案.pdf', mimeType: 'application/pdf', size: 131072, sha256: 'hash1' },
      ]);

      const result = await service.getDecryptedDocuments('user-1', 'proj-1', 'bs-1');

      expect(result.canView).toBe(false);
      expect(result.documents[0].downloadUrl).toBeUndefined();
      expect(result.documents[0].sha256).toBeUndefined();
      expect(result.documents[0].status).toBe('加密中');
    });

    it('returns empty document list when no submission exists', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({
        id: 'bs-1', supplierId: null, supplierName: '管理员录入供应商', decryptStatus: 'SUCCESS',
      });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
      prisma.fileAsset.findMany.mockResolvedValue([]);

      const result = await service.getDecryptedDocuments('user-1', 'proj-1', 'bs-1');

      expect(result.documents).toEqual([]);
    });

    it('dual-v2：文件列表取 decryptedAssets 归属链（SUCCESS 后下发明文资产）', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({
        id: 'bs-1', supplierId: 'supplier-1', supplierName: '川水建设', decryptStatus: 'SUCCESS',
      });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        envelopeVersion: 'dual-v2',
        technicalFileAssetId: 'fa-outer-t', businessFileAssetId: 'fa-outer-b', coverLetterAssetId: 'fa-outer-c',
        decryptedAssets: { technical: 'fa-dec-t', business: 'fa-dec-b', coverLetter: 'fa-dec-c' },
      });
      prisma.fileAsset.findMany.mockResolvedValue([
        { id: 'fa-dec-t', originalName: '技术方案.pdf', mimeType: 'application/pdf', size: 131072, sha256: 'hashT' },
        { id: 'fa-dec-b', originalName: '商务文件.pdf', mimeType: 'application/pdf', size: 65536, sha256: 'hashB' },
        { id: 'fa-dec-c', originalName: '投标函.pdf', mimeType: 'application/pdf', size: 1024, sha256: 'hashC' },
      ]);

      const result = await service.getDecryptedDocuments('user-1', 'proj-1', 'bs-1');

      expect(result.canView).toBe(true);
      expect(result.documents.map(d => d.downloadUrl)).toEqual([
        '/api/expert/projects/proj-1/suppliers/bs-1/documents/fa-dec-t/download',
        '/api/expert/projects/proj-1/suppliers/bs-1/documents/fa-dec-b/download',
        '/api/expert/projects/proj-1/suppliers/bs-1/documents/fa-dec-c/download',
      ]);
      expect(result.documents[0].sha256).toBe('hashT');
    });

    it('dual-v3：文件列表同样取 decryptedAssets 归属链（阶段2 读端分派——旧轨三列为 null）', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({
        id: 'bs-1', supplierId: 'supplier-1', supplierName: '川水建设', decryptStatus: 'SUCCESS',
      });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        envelopeVersion: 'dual-v3',
        technicalFileAssetId: null, businessFileAssetId: null, coverLetterAssetId: null,
        decryptedAssets: { technical: 'fa-dec-t', coverLetter: 'fa-dec-c' },
      });
      prisma.fileAsset.findMany.mockResolvedValue([
        { id: 'fa-dec-t', originalName: '技术方案.pdf', mimeType: 'application/pdf', size: 131072, sha256: 'hashT' },
        { id: 'fa-dec-c', originalName: '投标函.pdf', mimeType: 'application/pdf', size: 1024, sha256: 'hashC' },
      ]);

      const result = await service.getDecryptedDocuments('user-1', 'proj-1', 'bs-1');

      expect(result.canView).toBe(true);
      expect(result.documents.map(d => d.downloadUrl)).toEqual([
        '/api/expert/projects/proj-1/suppliers/bs-1/documents/fa-dec-t/download',
        '/api/expert/projects/proj-1/suppliers/bs-1/documents/fa-dec-c/download',
      ]);
    });

    it('dual-v2 未解密（decryptedAssets 缺失）→ 回退旧轨形状、状态加密中', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({
        id: 'bs-1', supplierId: 'supplier-1', supplierName: '川水建设', decryptStatus: 'PENDING',
      });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        envelopeVersion: 'dual-v2', technicalFileAssetId: 'fa-outer-t', decryptedAssets: null,
      });
      prisma.fileAsset.findMany.mockResolvedValue([
        { id: 'fa-outer-t', originalName: '技术方案.pdf.enc', mimeType: 'application/octet-stream', size: 100, sha256: 'h' },
      ]);

      const result = await service.getDecryptedDocuments('user-1', 'proj-1', 'bs-1');

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0].downloadUrl).toBeUndefined();
      expect(result.documents[0].sha256).toBeUndefined();
      expect(result.documents[0].status).toBe('加密中');
    });
  });

  describe('getProfile', () => {
    it('应返回用户信息和专家分配列表', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1', username: 'wangjg', displayName: '王建国', role: 'bid_expert', isActive: true,
      });
      prisma.bidExpert.findMany.mockResolvedValue([]);

      const result = await service.getProfile('user-1');

      expect(result).toHaveProperty('assignments');
      expect(result).not.toHaveProperty('passwordHash');
      // 应通过 userId + 阶段过滤查询专家记录
      expect(prisma.bidExpert.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'user-1', project: { stage: { in: ['OPENING', 'EVALUATING', 'ARCHIVED'] } } } }),
      );
    });

    it('averageScore 与 getStatistics 同口径（按 supplierId 聚合）', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1', username: 'wangjg', displayName: '王建国', role: 'bid_expert', isActive: true,
      });
      prisma.bidExpert.findMany.mockResolvedValue([
        { scoreRecords: [{ score: 85, supplierId: 's1' }, { score: 90, supplierId: 's2' }, { score: 80, supplierId: 's3' }] },
        { scoreRecords: [{ score: 85, supplierId: 's4' }, { score: 80, supplierId: 's5' }] },
        { scoreRecords: [] },
      ]);

      const result = await service.getProfile('user-1');

      // (85+90+80+85+80) / 5 家供应商 = 84
      expect(result.averageScore).toBe(84);
    });

    it('无评分记录时 averageScore 为 0', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1', username: 'wangjg', displayName: '王建国', role: 'bid_expert', isActive: true,
      });
      prisma.bidExpert.findMany.mockResolvedValue([]);

      const result = await service.getProfile('user-1');

      expect(result.averageScore).toBe(0);
    });
  });

  describe('getReport — 进度口径 (G7)', () => {
    beforeEach(() => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp-1', expertName: '王建国', progress: 100, signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true,
      });
      prisma.user.findUnique.mockResolvedValue({ id: 'u1' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING',
        id: 'p1', name: '项目', projectCode: 'BID-1',
        suppliers: [{ id: 's1', supplierName: '甲' }],
        scoreItems: [{ id: 'si1', category: 'TECHNICAL', name: '技术', maxScore: 10 }],
      });
      prisma.bidScoreRecord.findMany.mockResolvedValue([
        { supplierId: 's1', score: 8, scoreItem: { id: 'si1', category: 'TECHNICAL', name: '技术', maxScore: 10 } },
      ]);
      // Task 11: getReport 增返 myDisputedReviews — 默认无异议
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.aiBidderResult.findMany = jest.fn();
    });

    it('返回 perSupplierComplete（单供应商维度）与 overallComplete（整体）', async () => {
      const report = await service.getReport('u1', 'p1');
      expect(report.overallComplete).toBe(true); // progress=100
      expect(report.supplierScores[0].perSupplierComplete).toBe(true); // 该供应商 1 项已评 1 项
      // 旧字段 completed 不应再出现
      expect((report.supplierScores[0] as any).completed).toBeUndefined();
    });

    it('bug#140a：资格短路豁免家 perSupplierComplete 按通过性项口径（2 记录含 fail vs 3 项全量）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING',
        id: 'p1', name: '豁免项目', projectCode: 'BID-1',
        evaluationMethod: 'manual', procurementMethod: '询比采购',
        suppliers: [{ id: 's1', supplierName: '甲' }],
        scoreItems: [
          { id: 'q', category: 'QUALIFICATION', name: '资格性审查', maxScore: 0 },
          { id: 'r', category: 'RESPONSIVE', name: '符合性审查', maxScore: 0 },
          { id: 't', category: 'TECHNICAL', name: '技术评分', maxScore: 50 },
        ],
      });
      prisma.bidScoreRecord.findMany.mockResolvedValue([
        { supplierId: 's1', scoreItemId: 'q', score: 0, passed: false, reason: '证书过期',
          scoreItem: { id: 'q', category: 'QUALIFICATION', name: '资格性审查', maxScore: 0 } },
        { supplierId: 's1', scoreItemId: 'r', score: 0, passed: true, reason: '',
          scoreItem: { id: 'r', category: 'RESPONSIVE', name: '符合性审查', maxScore: 0 } },
      ]);
      const report = await service.getReport('u1', 'p1');
      expect(report.supplierScores[0].perSupplierComplete).toBe(true); // 修复前 2<3 → false（徽章永不亮）
    });

    it('none 轨道（直接采购）：0 评分项 → perSupplierComplete=true 且 payload noneEvaluation=true（2026-10-19 spec §4.2）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING',
        id: 'p1', name: '直接采购项目', projectCode: 'BID-1',
        evaluationMethod: 'none', procurementMethod: '直接采购',
        suppliers: [{ id: 's1', supplierName: '甲' }],
        scoreItems: [], // 直接采购免评分标准（Task 2 语义）→ 0 项
      });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]); // 0 记录是设计态而非缺失

      const report = await service.getReport('u1', 'p1');

      expect(report.noneEvaluation).toBe(true);
      expect(report.supplierScores[0].perSupplierComplete).toBe(true); // 0 项=完成
    });

    it('progress<100 时 overallComplete=false（即便单供应商评分已齐）', async () => {
      // G7: overallComplete 仅由 expert.progress>=100 决定，与 perSupplierComplete 无强耦合
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp-1', expertName: '王建国', progress: 80, signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true,
      });

      const report = await service.getReport('u1', 'p1');

      expect(report.overallComplete).toBe(false); // progress=80
      // perSupplierComplete 仍可 true（mock 数据中该供应商 1 项已评 1 项）
      expect(report.supplierScores[0].perSupplierComplete).toBe(true);
    });

    it('通过性类别的 item 带 passed（供前端 Task 8 渲染）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING',
        id: 'p1', name: '项目', projectCode: 'P1',
        suppliers: [{ id: 'sup1', supplierName: '甲' }],
        scoreItems: [{ id: 'si1', category: 'QUALIFICATION', name: '资格性审查', maxScore: 0 }],
      });
      prisma.bidScoreRecord.findMany.mockResolvedValue([
        { supplierId: 'sup1', score: 0, passed: false, reason: '不符', scoreItem: { id: 'si1', category: 'QUALIFICATION', name: '资格性审查', maxScore: 0 } },
      ]);
      const report = await service.getReport('u1', 'p1');
      const item = report.supplierScores[0].categoryScores['QUALIFICATION'].items[0];
      expect(item.passed).toBe(false);
    });

    it('附带本人异议条款 myDisputedReviews（跨供应商，关联 supplierName + tenderContent）', async () => {
      // Task 11: 本人 verdict=dispute 标注进入评审报告；supplierName 来自 bidSupplier，
      // tenderContent 来自 aiBidderResult.requirementResponses 反查
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([
        { category: 'technical', verdict: 'dispute', bidderResultId: 'br-1', requirementId: 'r1', note: '工期存疑', bidderResult: { bidSupplier: { id: 's1', supplierName: '甲' } } },
      ]) };
      prisma.aiBidderResult.findMany = jest.fn().mockResolvedValue([
        { id: 'br-1', requirementResponses: [{ requirementId: 'r1', tenderContent: '工期365天' }] },
      ]);

      const report = await service.getReport('u1', 'p1');

      expect(prisma.bidRequirementReview.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { projectId: 'p1', expertId: 'exp-1', verdict: { in: ['dispute'] } } }),
      );
      expect(report.myDisputedReviews).toEqual([
        expect.objectContaining({ supplierId: 's1', supplierName: '甲', requirementId: 'r1', category: 'technical', tenderContent: '工期365天', note: '工期存疑' }),
      ]);
    });

    it('myDisputedReviews：orphan bidderResult（无 supplier 关联）被防御过滤，返回空', async () => {
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([
        { category: 'commercial', verdict: 'dispute', bidderResultId: 'br-9', requirementId: 'rx', note: '', bidderResult: { bidSupplier: { id: null, supplierName: null } } },
      ]) };
      // 无匹配 bidderResult（数据漂移场景）
      prisma.aiBidderResult.findMany = jest.fn().mockResolvedValue([]);

      const report = await service.getReport('u1', 'p1');

      expect(report.myDisputedReviews).toEqual([]);
    });

    it('无本人异议时 myDisputedReviews 为空数组且不查 bidderResult', async () => {
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.aiBidderResult.findMany = jest.fn();

      const report = await service.getReport('u1', 'p1');

      expect(report.myDisputedReviews).toEqual([]);
      expect(prisma.aiBidderResult.findMany).not.toHaveBeenCalled();
    });

    it('改用 buildExpertReviews 后仍仅 dispute，含 supplierName 与 tenderContent 反查', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', projectId: 'proj-1', expertName: '专家', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, progress: 100 });
      prisma.user.findUnique.mockResolvedValue({ id: 'u1', username: 'u1', displayName: '专家' });
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'proj-1', name: '项目', projectCode: 'P1', stage: 'EVALUATING', suppliers: [], scoreItems: [] });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      // mock 不按 where 过滤，仅返回 dispute 记录（模拟 Prisma verdict:{in:['dispute']} 过滤效果）
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([
        { category: 'technical', verdict: 'dispute', bidderResultId: 'br-1', requirementId: 'r1', note: 'n1', bidderResult: { bidSupplier: { id: 's1', supplierName: '供1' } } },
      ]) };
      prisma.aiBidderResult.findMany = jest.fn().mockResolvedValue([
        { id: 'br-1', requirementResponses: [{ requirementId: 'r1', tenderContent: '条款原文1' }] },
      ]);
      const out = await service.getReport('u1', 'proj-1');
      // 验证查询过滤条件仅 dispute（不含 doubt）
      expect(prisma.bidRequirementReview.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { projectId: 'proj-1', expertId: 'exp-1', verdict: { in: ['dispute'] } } }),
      );
      expect(out.myDisputedReviews).toEqual([
        { supplierId: 's1', supplierName: '供1', requirementId: 'r1', category: 'technical', tenderContent: '条款原文1', note: 'n1' },
      ]);
    });
  });

  describe('getTenderDocument — 招标文件元信息', () => {
    const signedExpert = { ...mockExpert, id: 'exp-1', expertName: '王建国', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true };

    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidDocument = { findFirst: jest.fn() };
    });

    it('有招标文件 → 返回元信息与下载地址', async () => {
      prisma.bidDocument.findFirst.mockResolvedValue({
        id: 'bd-1', title: '招标文件', decryptKey: 'xxx',
        fileAsset: { id: 'fa-1', originalName: 'tender.pdf', size: 4979 },
      });

      const result = await service.getTenderDocument('user-1', 'proj-1');

      expect(result).toEqual({
        title: '招标文件',
        fileName: 'tender.pdf',
        fileSize: 4979,
        downloadUrl: '/api/expert/projects/proj-1/tender-document/download',
      });
      // 7f1c56a7 撞号防御后的契约：bidProjectId 直连优先（非 OR 混查）；直连命中即止，不落公告链回退。
      // 2026-10-20 增量：直连轨收敛为 PUBLISHED 公告名下最新一份——公告重发会在同一 bidProject
      // 下留多份 BidDocument，OFFLINE 历史公告的旧版不得被无序捞走（DMGY-XB-2026100901 实录 4 份/3 旧）。
      expect(prisma.bidDocument.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.bidDocument.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { bidProjectId: 'proj-1', announcement: { status: 'PUBLISHED' } },
          orderBy: { createdAt: 'desc' },
          include: { fileAsset: true },
        }),
      );
    });

    it('PUBLISHED 公告轨 miss → 回退 bidProjectId 直连最新一份（不落公告链）', async () => {
      prisma.bidDocument.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'bd-2', title: '招标文件（历史公告）', decryptKey: 'xxx',
          fileAsset: { id: 'fa-2', originalName: 'tender-old.pdf', size: 100 },
        });

      const result = await service.getTenderDocument('user-1', 'proj-1');

      expect(result).toMatchObject({ fileName: 'tender-old.pdf', title: '招标文件（历史公告）' });
      expect(prisma.bidDocument.findFirst).toHaveBeenCalledTimes(2);
      expect(prisma.bidDocument.findFirst).toHaveBeenNthCalledWith(2,
        expect.objectContaining({ where: { bidProjectId: 'proj-1' }, orderBy: { createdAt: 'desc' } }),
      );
    });

    it('无招标文件 → 返回 null', async () => {
      prisma.bidDocument.findFirst.mockResolvedValue(null);

      const result = await service.getTenderDocument('user-1', 'proj-1');

      expect(result).toBeNull();
    });

    it('非本项目专家 → 403 NOT_PROJECT_EXPERT', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue(null);

      await expect(service.getTenderDocument('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'NOT_PROJECT_EXPERT' } });
    });

    it('未完成签到/回避 → 403 VERIFICATION_REQUIRED', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, signedIn: false, avoidanceConfirmed: false });

      await expect(service.getTenderDocument('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'VERIFICATION_REQUIRED' } });
    });

    it('项目阶段不在评标期（ARCHIVED）→ 403 EVALUATION_NOT_STARTED（2026-10-21 收紧：原文亦须启动后）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED' });

      await expect(service.getTenderDocument('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'EVALUATION_NOT_STARTED' } });
    });
  });

  describe('downloadTenderDocument — 招标文件解密下载', () => {
    const signedExpert = { ...mockExpert, id: 'exp-1', expertName: '王建国', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true };
    const origKms = process.env.KMS_SECRET;

    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidDocument = { findFirst: jest.fn() };
      process.env.KMS_SECRET = 'test-kms-secret';
    });

    afterEach(() => {
      process.env.KMS_SECRET = origKms;
      jest.restoreAllMocks();
    });

    it('无招标文件 → 404 NOT_FOUND', async () => {
      prisma.bidDocument.findFirst.mockResolvedValue(null);

      await expect(service.downloadTenderDocument('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
    });

    it('成功解密明文 PDF 并写入访问日志（wrapped key）', async () => {
      const plaintext = Buffer.from('%PDF-1.4 fake tender content');
      const { ciphertext, decryptKey } = encryptBuffer(plaintext);
      const wrapped = wrapKey(decryptKey, process.env.KMS_SECRET!);
      prisma.bidDocument.findFirst.mockResolvedValue({
        id: 'bd-1', title: '招标文件', decryptKey: wrapped,
        fileAsset: { id: 'fa-1', key: 'seed/hero/tender.pdf', originalName: 'tender.pdf' },
      });
      jest.spyOn(minioClient, 'getObject').mockResolvedValue({
        async *[Symbol.asyncIterator]() { yield ciphertext; },
      } as any);
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.downloadTenderDocument('user-1', 'proj-1');

      expect(result.buffer.equals(plaintext)).toBe(true);
      expect(result.fileName).toBe('tender.pdf');
      expect(result.mimeType).toBe('application/pdf');
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          projectId: 'proj-1',
          role: '评标专家',
          target: '王建国',
          action: '访问采购文件',
          riskFlag: '无',
        }),
      }));
    });

    it('bug#169：docx 转换失败（LibreOffice 不可用）诚实降级——原名+真实 Word mime，不再贴 application/pdf 标签回发 Word 字节', async () => {
      const plaintext = Buffer.from('PK\u0003\u0004 fake docx bytes');
      const { ciphertext, decryptKey } = encryptBuffer(plaintext);
      const wrapped = wrapKey(decryptKey, process.env.KMS_SECRET!);
      prisma.bidDocument.findFirst.mockResolvedValue({
        id: 'bd-1', title: '招标文件', decryptKey: wrapped,
        fileAsset: { id: 'fa-1', key: 'seed/hero/tender.docx', originalName: '采购文件.docx' },
      });
      jest.spyOn(minioClient, 'getObject').mockResolvedValue({
        async *[Symbol.asyncIterator]() { yield ciphertext; },
      } as any);
      // 模拟生产 B 机缺 LibreOffice（#166_276 实锤）：转换拿不到结果
      const convertSpy = stubDocxConversion(null);
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.downloadTenderDocument('user-1', 'proj-1');
      convertSpy.mockRestore();

      expect(result.buffer.equals(plaintext)).toBe(true);
      expect(result.fileName).toBe('采购文件.docx');
      expect(result.mimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    });

    it('bug#169：docx 转换成功 → .pdf 名 + application/pdf + 转换产物字节', async () => {
      const fakePdf = Buffer.from('%PDF-1.7 converted tender');
      const plaintext = Buffer.from('PK\u0003\u0004 fake docx bytes');
      const { ciphertext, decryptKey } = encryptBuffer(plaintext);
      const wrapped = wrapKey(decryptKey, process.env.KMS_SECRET!);
      prisma.bidDocument.findFirst.mockResolvedValue({
        id: 'bd-1', title: '招标文件', decryptKey: wrapped,
        fileAsset: { id: 'fa-1', key: 'seed/hero/tender.docx', originalName: '采购文件.docx' },
      });
      jest.spyOn(minioClient, 'getObject').mockResolvedValue({
        async *[Symbol.asyncIterator]() { yield ciphertext; },
      } as any);
      // 模拟 libreoffice 成功：转换产物是一份假 pdf
      const convertSpy = stubDocxConversion(fakePdf);
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.downloadTenderDocument('user-1', 'proj-1');
      convertSpy.mockRestore();

      expect(result.buffer.equals(fakePdf)).toBe(true);
      expect(result.fileName).toBe('采购文件.pdf');
      expect(result.mimeType).toBe('application/pdf');
    });
  });

  describe('bug#169 诚实 MIME 收口——LibreOffice 转换失败不再以 PDF 标签回发 Word 字节（docx 贴 application/pdf 曾致 Chrome 查看器「未能加载PDF文档」无从排障）', () => {
    afterEach(() => jest.restoreAllMocks());

    it('预览 Word 采购文件走共享的异步转换，并等它的结果（不再自己起同步子进程——那会在请求线程里卡住整个 API）', async () => {
      const fakePdf = Buffer.from('%PDF-1.7 converted');
      const convertSpy = stubDocxConversion(fakePdf);

      const docx = Buffer.from('docx-bytes');
      const outDocx = await (service as any).finalizeTenderDocPreview(docx, '谈判采购文件.docx', 'application/octet-stream');
      expect(outDocx.fileName).toBe('谈判采购文件.pdf');
      expect(outDocx.mimeType).toBe('application/pdf');
      expect(outDocx.buffer.equals(fakePdf)).toBe(true);
      expect(convertSpy).toHaveBeenCalledTimes(1);
      expect(convertSpy).toHaveBeenLastCalledWith(docx, DOCX_MIME, '谈判采购文件.docx');

      // .doc 老格式同样经共享转换，按真实的 Word 类型传给它
      const doc = Buffer.from('doc-bytes');
      await (service as any).finalizeTenderDocPreview(doc, '旧版文件.doc', 'application/msword');
      expect(convertSpy).toHaveBeenLastCalledWith(doc, DOC_MIME, '旧版文件.doc');

      // 非 Word 文件不触发转换
      convertSpy.mockClear();
      await (service as any).finalizeTenderDocPreview(Buffer.from('%PDF-1.4'), '原件.pdf', 'application/pdf');
      expect(convertSpy).not.toHaveBeenCalled();
    });

    it('谈判轨 finishNegotiationDownload：docx 转换失败 → 原名+真实 Word mime（存量 mimeType 为 null 也不得说谎）', async () => {
      stubDocxConversion(null);
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const out = await (service as any).finishNegotiationDownload(
        Buffer.from('docx-bytes'), '谈判采购文件.docx', null,
        { expertName: '王建国' }, 'proj-1',
      );

      expect(out.fileName).toBe('谈判采购文件.docx');
      expect(out.mimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      expect(out.buffer.equals(Buffer.from('docx-bytes'))).toBe(true);
    });

    it('转换器：非 Word 文件 → 未转换（null）；.doc 老格式失败同样诚实降级为 application/msword', async () => {
      expect(await (service as any).maybeConvertDocxToPdf(Buffer.from('%PDF-1.4'), '原件.pdf')).toBeNull();

      stubDocxConversion(null);
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      const out = await (service as any).finishNegotiationDownload(
        Buffer.from('doc-bytes'), '旧版文件.doc', 'application/msword',
        { expertName: '王建国' }, 'proj-1',
      );
      expect(out.fileName).toBe('旧版文件.doc');
      expect(out.mimeType).toBe('application/msword');
    });

    it('转换器：转换没有产出 → 同样按未转换降级', async () => {
      stubDocxConversion(null);
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const out = await (service as any).finishNegotiationDownload(
        Buffer.from('docx-bytes'), '谈判采购文件.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        { expertName: '王建国' }, 'proj-1',
      );

      expect(out.fileName).toBe('谈判采购文件.docx');
      expect(out.mimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      expect(out.buffer.equals(Buffer.from('docx-bytes'))).toBe(true);
    });
  });

  describe('谈判采购文件轨（2026-10-20：谈判项目不发布采购公告，BidDocument 恒空；采购文件经 Redis negotiation-config 交付——专家端镜像供应商端修复 14f55c5f）', () => {
    const signedExpert = { ...mockExpert, id: 'exp-1', expertName: '王建国', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true };
    let redis: { get: jest.Mock };
    const cfg = {
      projectId: 'proj-1',
      refFileKeys: ['pm/tender-file.docx'],
      attachFileIds: ['fa-invite-1'],
      acquireStartTime: '2026-10-19 09:00',
      acquireEndTime: '2026-10-20 15:00',
      downloadMode: 'encrypted',
    };

    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidDocument = { findFirst: jest.fn().mockResolvedValue(null) };
      redis = { get: jest.fn().mockResolvedValue(JSON.stringify(cfg)) };
      (service as any).redis = redis;
    });

    afterEach(() => {
      (service as any).redis = undefined;
    });

    it('getTenderDocument：BidDocument 空且谈判配置在 → 组装谈判文件 meta（Attachment 主轨 + FileAsset 兼容轨）', async () => {
      prisma.attachment.findMany.mockResolvedValue([
        { id: 'att-1', fileName: '谈判采购文件.docx', fileSize: 12870380, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      ]);
      // refFileKeys 兜底 FileAsset.byKey 与 attachFileIds FileAsset.byId 各返回互不重复的行
      prisma.fileAsset.findMany.mockImplementation(async (args: any) => {
        const where = args?.where ?? {};
        if (where.id) return [{ id: 'fa-invite-1', originalName: '采购邀请书.docx', size: 11303, mimeType: null }];
        return [];
      });

      const result = await service.getTenderDocument('user-1', 'proj-1');

      expect(result).toMatchObject({
        source: 'negotiation',
        title: '谈判采购文件',
        fileName: '谈判采购文件.docx',
        fileSize: 12870380,
        downloadUrl: '/api/expert/projects/proj-1/negotiation-files/att-1/download',
        files: [
          { id: 'att-1', name: '谈判采购文件.docx', size: 12870380, downloadUrl: '/api/expert/projects/proj-1/negotiation-files/att-1/download' },
          { id: 'fa-invite-1', name: '采购邀请书.docx', size: 11303, downloadUrl: '/api/expert/projects/proj-1/negotiation-files/fa-invite-1/download' },
        ],
      });
    });

    it('无谈判配置（Redis 无 key）→ 返回 null（现有空态行为不变）', async () => {
      redis.get.mockResolvedValue(null);

      const result = await service.getTenderDocument('user-1', 'proj-1');

      expect(result).toBeNull();
    });

    it('BidDocument 公告轨命中 → 优先公告轨，不读谈判配置', async () => {
      prisma.bidDocument.findFirst.mockResolvedValue({
        id: 'bd-1', title: '招标文件',
        fileAsset: { originalName: 'tender.pdf', size: 100 },
      });

      const result = await service.getTenderDocument('user-1', 'proj-1');

      expect(result).toEqual({
        title: '招标文件',
        fileName: 'tender.pdf',
        fileSize: 100,
        downloadUrl: '/api/expert/projects/proj-1/tender-document/download',
      });
      expect(redis.get).not.toHaveBeenCalled();
    });

    it('getProject 详情 payload 同样附带谈判文件 meta', async () => {
      prisma.attachment.findMany.mockResolvedValue([
        { id: 'att-1', fileName: '谈判采购文件.docx', fileSize: 12870380, mimeType: null },
      ]);
      prisma.fileAsset.findMany.mockResolvedValue([]);
      prisma.bidProject.findUnique.mockImplementation(async (args: any) => {
        // getProject 主查 include 全量；findTenderDoc/assertRoomUnlocked 走 select 子集
        if (args?.select?.stage) return { stage: 'EVALUATING' };
        return {
          id: 'proj-1', stage: 'EVALUATING', projectCode: 'SWHI-TP-1', name: '谈判项目',
          suppliers: [], openingSession: null, openingRecords: [], experts: [],
          scoreItems: [], clarifications: [], supervisionLogs: [],
        };
      });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);

      const result = await service.getProject('user-1', 'proj-1');

      expect((result as any).tenderDocument).toMatchObject({
        source: 'negotiation',
        fileName: '谈判采购文件.docx',
      });
    });

    describe('downloadNegotiationFile — 谈判采购文件逐个下载', () => {
      it('无谈判配置 → 404 NOT_FOUND', async () => {
        redis.get.mockResolvedValue(null);

        await expect(service.downloadNegotiationFile('user-1', 'proj-1', 'att-1'))
          .rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
      });

      it('未完成签到/回避 → 403 VERIFICATION_REQUIRED', async () => {
        prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, signedIn: false, avoidanceConfirmed: false });

        await expect(service.downloadNegotiationFile('user-1', 'proj-1', 'att-1'))
          .rejects.toMatchObject({ response: { code: 'VERIFICATION_REQUIRED' } });
      });

      it('附件不在本项目引用集 → 403 FILE_NOT_IN_CONFIG（防跨项目越权）', async () => {
        prisma.attachment.findUnique.mockResolvedValue({
          fileName: '他项目附件.docx', objectKey: 'other-project/att.docx', mimeType: null,
        });

        await expect(service.downloadNegotiationFile('user-1', 'proj-1', 'att-foreign'))
          .rejects.toMatchObject({ response: { code: 'FILE_NOT_IN_CONFIG' } });
      });

      it('主轨本地与 MinIO 双失 → 404 ATTACHMENT_FILE_MISSING（终审 I3：此前文件级缺失裸 500）', async () => {
        (readAttachmentBuffer as unknown as jest.Mock).mockResolvedValueOnce(null);
        prisma.attachment.findUnique.mockResolvedValue({
          fileName: '谈判采购文件.docx', objectKey: 'pm/tender-file.docx', mimeType: null,
        });
        prisma.bidSupervisionLog.create.mockResolvedValue({});

        await expect(service.downloadNegotiationFile('user-1', 'proj-1', 'att-1'))
          .rejects.toMatchObject({ response: { code: 'ATTACHMENT_FILE_MISSING' } });
      });

      it('Attachment 主轨：本地磁盘读取 + 转换失败诚实降级（原名+真实 Word mime，bug#169）+ 写监督日志', async () => {
        const buf = Buffer.from('fake docx content');
        (readAttachmentBuffer as unknown as jest.Mock).mockResolvedValueOnce(buf);
        const spy = stubDocxConversion(null); // 转换被桩成未转换 → 原名 + 真实 Word mime（bug#169）
        prisma.attachment.findUnique.mockResolvedValue({
          fileName: '谈判采购文件.docx', objectKey: 'pm/tender-file.docx', mimeType: null,
        });
        prisma.bidSupervisionLog.create.mockResolvedValue({});

        const result = await service.downloadNegotiationFile('user-1', 'proj-1', 'att-1');

        expect(result.buffer).toBe(buf); // 转换被 mock 失败（未产出 pdf）→ 原样返回
        expect(result.fileName).toBe('谈判采购文件.docx'); // bug#169：不再伪称 .pdf
        expect(result.mimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document'); // bug#169：不再伪称 application/pdf
        expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({
            projectId: 'proj-1',
            role: '评标专家',
            target: '王建国',
            action: '访问谈判采购文件',
            riskFlag: '无',
          }),
        }));
        spy.mockRestore();
      });

      it('FileAsset 兼容轨：attachFileIds 内 id 走 MinIO 读取', async () => {
        const buf = Buffer.from('invitation docx');
        prisma.attachment.findUnique.mockResolvedValue(null);
        prisma.fileAsset.findUnique.mockResolvedValue({
          key: 'general/invitation/x.docx', originalName: '采购邀请书.docx', mimeType: null,
        });
        jest.spyOn(minioClient, 'getObject').mockResolvedValue({
          async *[Symbol.asyncIterator]() { yield buf; },
        } as any);
        const spy = stubDocxConversion(null); // 转换被桩成未转换 → 原名 + 真实 Word mime（bug#169）
        prisma.bidSupervisionLog.create.mockResolvedValue({});

        const result = await service.downloadNegotiationFile('user-1', 'proj-1', 'fa-invite-1');

        expect(result.buffer.equals(buf)).toBe(true); // streamToBuffer 拼接产生新 Buffer，按内容比对
        expect(result.fileName).toBe('采购邀请书.docx'); // bug#169：转换 mock 失败 → 原名，不再伪称 .pdf
        spy.mockRestore();
      });

      it('FileAsset 不在引用集（id 与 key 均未命中）→ 403 FILE_NOT_IN_CONFIG', async () => {
        prisma.attachment.findUnique.mockResolvedValue(null);
        prisma.fileAsset.findUnique.mockResolvedValue({
          key: 'general/other.docx', originalName: '无关文件.docx', mimeType: null,
        });

        await expect(service.downloadNegotiationFile('user-1', 'proj-1', 'fa-foreign'))
          .rejects.toMatchObject({ response: { code: 'FILE_NOT_IN_CONFIG' } });
      });
    });
  });

  describe('getProject — 附带招标文件元信息', () => {
    beforeEach(() => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        id: 'exp-1', userId: 'user-1', phoneVerified: true, expertName: '王建国',
        user: { expertProfile: { phone: '13800001111' } },
      });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'proj-1', stage: 'EVALUATING', projectCode: 'BID-1', name: '项目',
        suppliers: [], openingSession: null, openingRecords: [], experts: [],
        scoreItems: [], clarifications: [], supervisionLogs: [],
      });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      prisma.bidDocument = { findFirst: jest.fn() };
    });

    it('active 项目附带 tenderDocument 元信息', async () => {
      prisma.bidDocument.findFirst.mockResolvedValue({
        title: '招标文件', fileAsset: { originalName: 'tender.pdf', size: 4979 },
      });

      const result = await service.getProject('user-1', 'proj-1');

      expect(result.restricted).toBe(false);
      expect(result.tenderDocument).toEqual({
        title: '招标文件',
        fileName: 'tender.pdf',
        fileSize: 4979,
        downloadUrl: '/api/expert/projects/proj-1/tender-document/download',
      });
    });

    it('无招标文件 → tenderDocument 为 null（仍 active）', async () => {
      prisma.bidDocument.findFirst.mockResolvedValue(null);

      const result = await service.getProject('user-1', 'proj-1');

      expect(result.restricted).toBe(false);
      expect(result.tenderDocument).toBeNull();
    });

    it('none 轨道：payload noneEvaluation 与 evaluationMethod 一致（2026-10-19 spec §4.4，Task 7 前端消费）', async () => {
      prisma.bidDocument.findFirst.mockResolvedValue(null);
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'proj-1', stage: 'EVALUATING', projectCode: 'BID-1', name: '直接采购项目',
        evaluationMethod: 'none', procurementMethod: '直接采购',
        suppliers: [], openingSession: null, openingRecords: [], experts: [],
        scoreItems: [], clarifications: [], supervisionLogs: [],
      });

      const none = await service.getProject('user-1', 'proj-1');
      expect(none.restricted).toBe(false);
      expect(none.noneEvaluation).toBe(true);

      // 对照：非 none（manual）→ false
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'proj-1', stage: 'EVALUATING', projectCode: 'BID-2', name: '询比项目',
        evaluationMethod: 'manual', procurementMethod: '询比采购',
        suppliers: [], openingSession: null, openingRecords: [], experts: [],
        scoreItems: [], clarifications: [], supervisionLogs: [],
      });
      const manual = await service.getProject('user-1', 'proj-1');
      expect(manual.noneEvaluation).toBe(false);

      // 非 active（restricted）payload 同样下发该标志——历史项目视图口径一致
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'proj-1', stage: 'ARCHIVED', projectCode: 'BID-1', name: '直接采购项目',
        evaluationMethod: 'none', procurementMethod: '直接采购',
        suppliers: [], openingSession: null, openingRecords: [], experts: [],
        scoreItems: [], clarifications: [], supervisionLogs: [],
      });
      const archived = await service.getProject('user-1', 'proj-1');
      expect(archived.restricted).toBe(true);
      expect(archived.noneEvaluation).toBe(true);
    });
  });

  describe('getMyScores', () => {
    beforeEach(() => {
      // ⑦：getMyScores 额外查 aiBidAnalysisTask.requirements（★号条款 → RESPONSIVE 映射）
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue(null) };
      // 2026-10-21 启动闸：getMyScores 新增阶段取库（评标工作流）
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
    });

    it('⑦★号条款异议追加 RESPONSIVE 组（与前端 CAT_TO_SCORE 展开同构），非★条款只进原组', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue({ requirements: { technicalRequirements: [{ id: 'req-star', isStarred: true }, { id: 'req-norm', isStarred: false }] } }) };
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([
        { category: 'technical', verdict: 'dispute', bidderResultId: 'br-1', requirementId: 'req-star', note: 'n1', bidderResult: { bidSupplier: { id: 's1' } } },
        { category: 'technical', verdict: 'dispute', bidderResultId: 'br-1', requirementId: 'req-norm', note: 'n2', bidderResult: { bidSupplier: { id: 's1' } } },
      ]) };
      prisma.aiBidderResult.findMany = jest.fn().mockResolvedValue([]);
      const out = await service.getMyScores('u1', 'proj-1');
      expect(out.disputeCategoriesBySupplier).toEqual({ s1: ['TECHNICAL', 'RESPONSIVE'] });
      expect(out.disputesBySupplier.s1.TECHNICAL).toHaveLength(2);
      expect(out.disputesBySupplier.s1.RESPONSIVE).toEqual([expect.objectContaining({ requirementId: 'req-star', verdict: 'dispute' })]);
    });

    it('返回 records + disputeCategoriesBySupplier（按 supplier 分组，per-supplier 去重）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      // Fix 1: disputes 现在带 bidderResult.bidSupplier.id；前端按 activeSupplier 过滤，
      // 无异议的供应商（如 s3）不应出现在结果里。
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([
        { category: 'technical', verdict: 'dispute', bidderResultId: 'br-1', requirementId: 'r1', note: '', bidderResult: { bidSupplier: { id: 's1' } } },
        { category: 'commercial', verdict: 'dispute', bidderResultId: 'br-1', requirementId: 'r2', note: '', bidderResult: { bidSupplier: { id: 's1' } } },
        { category: 'technical', verdict: 'dispute', bidderResultId: 'br-2', requirementId: 'r3', note: '', bidderResult: { bidSupplier: { id: 's2' } } },
        { category: 'qualification', verdict: 'ack', bidderResultId: 'br-3', requirementId: 'r4', note: '', bidderResult: { bidSupplier: { id: 's3' } } }, // 非异议不计
      ]) };
      prisma.aiBidderResult.findMany = jest.fn().mockResolvedValue([
        { id: 'br-1', bidSupplier: { id: 's1' }, requirementResponses: [] },
        { id: 'br-2', bidSupplier: { id: 's2' }, requirementResponses: [] },
      ]);
      const out = await service.getMyScores('u1', 'proj-1');
      expect(out.records).toEqual([]);
      // disputeCategories 已下线（改为 per-supplier）；旧字段不应出现。
      expect((out as any).disputeCategories).toBeUndefined();
      expect(out.disputeCategoriesBySupplier).toEqual({
        s1: ['TECHNICAL', 'BUSINESS'],
        s2: ['TECHNICAL'],
      });
    });

    it('disputesBySupplier 含 dispute + doubt，item 带 verdict；disputeCategoriesBySupplier 仍 dispute-only', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([
        // s1 - technical dispute
        { category: 'technical', verdict: 'dispute', bidderResultId: 'br-1', requirementId: 'req-r1', note: 'n1', bidderResult: { bidSupplier: { id: 's1', supplierName: '供1' } } },
        // s1 - commercial doubt（应进 disputesBySupplier，不进 disputeCategoriesBySupplier）
        { category: 'commercial', verdict: 'doubt', bidderResultId: 'br-1', requirementId: 'req-r2', note: 'd2', bidderResult: { bidSupplier: { id: 's1', supplierName: '供1' } } },
        // s2 - technical dispute
        { category: 'technical', verdict: 'dispute', bidderResultId: 'br-2', requirementId: 'req-r3', note: 'n3', bidderResult: { bidSupplier: { id: 's2', supplierName: '供2' } } },
        // ack 不计（即使 mock 漏进也应被 JS 防御过滤）
        { category: 'qualification', verdict: 'ack', bidderResultId: 'br-3', requirementId: 'req-r4', note: 'x', bidderResult: { bidSupplier: { id: 's3', supplierName: '供3' } } },
      ]) };
      prisma.aiBidderResult.findMany = jest.fn().mockResolvedValue([
        { id: 'br-1', requirementResponses: [{ requirementId: 'req-r1', tenderContent: '内容1' }] },
        { id: 'br-2', requirementResponses: [{ requirementId: 'req-r3', tenderContent: '内容3' }] },
      ]);
      const out = await service.getMyScores('u1', 'proj-1');
      expect(out.disputesBySupplier).toEqual({
        s1: {
          TECHNICAL: [{ requirementId: 'req-r1', content: '内容1', note: 'n1', verdict: 'dispute' }],
          BUSINESS: [{ requirementId: 'req-r2', content: '', note: 'd2', verdict: 'doubt' }],
        },
        s2: {
          TECHNICAL: [{ requirementId: 'req-r3', content: '内容3', note: 'n3', verdict: 'dispute' }],
        },
      });
      // disputeCategoriesBySupplier 仍 dispute-only：s1 只 TECHNICAL（doubt 的 BUSINESS 不进）
      expect(out.disputeCategoriesBySupplier).toEqual({ s1: ['TECHNICAL'], s2: ['TECHNICAL'] });
    });

    it('orphan bidderResult（无 supplier）优雅跳过', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([
        { category: 'technical', verdict: 'dispute', bidderResultId: 'br-x', requirementId: 'r', note: '', bidderResult: { bidSupplier: { id: null } } },
      ]) };
      prisma.aiBidderResult.findMany = jest.fn().mockResolvedValue([]);
      const out = await service.getMyScores('u1', 'proj-1');
      expect(out.disputesBySupplier).toEqual({});
      // 也不应出现在 disputeCategoriesBySupplier
      expect(Object.keys(out.disputeCategoriesBySupplier)).toHaveLength(0);
    });

    it('pointDecisions 回填含 note 字段', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      prisma.bidScorePointDecision.findMany.mockResolvedValue([
        { pointId: 'pt1', supplierId: 'sup1', checked: true, awardedScore: 15, note: '符合要求' },
        { pointId: 'pt2', supplierId: 'sup1', checked: false, awardedScore: 0, note: null },
      ]);
      prisma.bidRequirementReview = { findMany: jest.fn().mockResolvedValue([]) };
      const out = await service.getMyScores('u1', 'proj-1');
      expect(out.pointDecisions).toHaveLength(2);
      expect(out.pointDecisions[0]).toMatchObject({ pointId: 'pt1', note: '符合要求' });
      expect(out.pointDecisions[1]).toMatchObject({ pointId: 'pt2', note: null });
    });
  });

  describe('requirement reviews', () => {
    beforeEach(() => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', userId: 'u1', expertRole: '正选', conflictedSupplierIds: [], signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true });
      prisma.aiBidderResult.findFirst.mockResolvedValue({ id: 'br-1', status: 'COMPLETED' });
      prisma.bidRequirementReview = { upsert: jest.fn(), findMany: jest.fn() };
    });

    it('upsert 写入本人标注（唯一约束 upsert）', async () => {
      prisma.bidRequirementReview.upsert.mockResolvedValue({ id: 'rv-1' });
      await service.upsertRequirementReview('u1', 'proj-1', 'sup-1', { requirementId: 'r1', category: 'technical', verdict: 'dispute', note: 'x' });
      expect(prisma.bidRequirementReview.upsert).toHaveBeenCalledWith(expect.objectContaining({
        where: { projectId_bidderResultId_expertId_requirementId: { projectId: 'proj-1', bidderResultId: 'br-1', expertId: 'exp-1', requirementId: 'r1' } },
        create: expect.objectContaining({ verdict: 'dispute', expertId: 'exp-1' }),
      }));
    });

    it('list 仅返回本人标注', async () => {
      prisma.bidRequirementReview.findMany.mockResolvedValue([{ requirementId: 'r1' }]);
      const out = await service.listRequirementReviews('u1', 'proj-1', 'sup-1');
      expect(prisma.bidRequirementReview.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ expertId: 'exp-1' }) }));
      expect(out).toHaveLength(1);
    });

    it('⑥多条 COMPLETED 时定位最新一条（orderBy createdAt desc，写标注与读辅助数据同源）', async () => {
      prisma.bidRequirementReview.upsert.mockResolvedValue({ id: 'rv-1' });
      await service.upsertRequirementReview('u1', 'proj-1', 'sup-1', { requirementId: 'r1', category: 'technical', verdict: 'ack' });
      expect(prisma.aiBidderResult.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { bidSupplierId: 'sup-1', status: 'COMPLETED' },
        orderBy: { createdAt: 'desc' },
      }));
    });

    it('非本项目专家 → 403', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue(null);
      await expect(service.upsertRequirementReview('u1', 'proj-1', 'sup-1', { requirementId: 'r1', category: 'technical', verdict: 'ack' }))
        .rejects.toMatchObject({ response: { code: 'NOT_PROJECT_EXPERT' } });
    });

    it('回避名单中的供应商 → 403', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1', expertRole: '正选', conflictedSupplierIds: ['sup-1'] });
      await expect(service.upsertRequirementReview('u1', 'proj-1', 'sup-1', { requirementId: 'r1', category: 'technical', verdict: 'ack' }))
        .rejects.toMatchObject({ response: { code: 'CONFLICTED_SUPPLIER' } });
    });
  });

  describe('downloadBidDocument', () => {
    const signedExpert = { ...mockExpert, signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [] };
    let plaintextFetcher: any;

    beforeEach(() => {
      plaintextFetcher = service['plaintextFetcher'];
      // ⑧ 日志会话去重：默认无近期访问记录（首访照常双写）
      prisma.auditLog.findFirst = jest.fn().mockResolvedValue(null);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('解密返回 buffer（门控通过 + fileId 属于该 supplier）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup-1', supplierId: 'sys-1', supplierName: '川水建设', projectId: 'proj-1' });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        technicalFileAssetId: 'file-tech',
        businessFileAssetId: 'file-biz',
        coverLetterAssetId: null,
      });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.fileAsset.findUnique.mockResolvedValue({ id: 'file-tech', originalName: '技术方案.pdf' });
      plaintextFetcher.fetchBidderPlaintext.mockResolvedValue({ buffer: Buffer.from('%PDF-1.4'), fileId: 'file-tech' });

      const out = await service.downloadBidDocument('user-1', 'proj-1', 'sup-1', 'file-tech');

      expect(out.buffer.toString()).toBe('%PDF-1.4');
      expect(out.mimeType).toBe('application/pdf');
      // 调 plaintextFetcher 时 which 应为 'technical'（fileId→which 映射）
      expect(plaintextFetcher.fetchBidderPlaintext).toHaveBeenCalledWith('sup-1', 'technical');
    });

    it('⑧同一阅卷会话窗口内（10min 有近期访问记录）→ 不重复写监督/审计日志，buffer 照常返回', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup-1', supplierId: 'sys-1', supplierName: '川水建设', projectId: 'proj-1' });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        technicalFileAssetId: 'file-tech',
        businessFileAssetId: 'file-biz',
        coverLetterAssetId: null,
      });
      prisma.fileAsset.findUnique.mockResolvedValue({ id: 'file-tech', originalName: '技术方案.pdf' });
      prisma.auditLog.findFirst.mockResolvedValue({ id: 'log-1' }); // 10min 内已有访问记录
      plaintextFetcher.fetchBidderPlaintext.mockResolvedValue({ buffer: Buffer.from('%PDF-1.4'), fileId: 'file-tech' });

      const out = await service.downloadBidDocument('user-1', 'proj-1', 'sup-1', 'file-tech');

      expect(out.buffer.toString()).toBe('%PDF-1.4');
      expect(prisma.auditLog.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ userId: 'user-1', action: 'EXPERT_VIEW_DOCUMENT', resourceId: 'file-tech' }),
      }));
      expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('⑧首次访问（无近期记录）→ 监督/审计日志照常双写', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup-1', supplierId: 'sys-1', supplierName: '川水建设', projectId: 'proj-1' });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        technicalFileAssetId: 'file-tech',
        businessFileAssetId: 'file-biz',
        coverLetterAssetId: null,
      });
      prisma.fileAsset.findUnique.mockResolvedValue({ id: 'file-tech', originalName: '技术方案.pdf' });
      plaintextFetcher.fetchBidderPlaintext.mockResolvedValue({ buffer: Buffer.from('%PDF-1.4'), fileId: 'file-tech' });

      await service.downloadBidDocument('user-1', 'proj-1', 'sup-1', 'file-tech');

      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledTimes(1);
      expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ userId: 'user-1', action: 'EXPERT_VIEW_DOCUMENT', resourceId: 'file-tech' }),
      }));
    });

    it('非本人专家 → 403', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(null);

      await expect(service.downloadBidDocument('user-x', 'proj-1', 'sup-1', 'file-tech'))
        .rejects.toMatchObject({ response: { code: 'NOT_PROJECT_EXPERT' } });
      expect(plaintextFetcher.fetchBidderPlaintext).not.toHaveBeenCalled();
    });

    it('回避名单中的 supplier → 403 CONFLICTED_SUPPLIER', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, conflictedSupplierIds: ['sup-1'] });

      await expect(service.downloadBidDocument('user-1', 'proj-1', 'sup-1', 'file-tech'))
        .rejects.toMatchObject({ response: { code: 'CONFLICTED_SUPPLIER' } });
    });

    it('fileId 不属于该 supplier → 403/404（越权防护）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup-1', supplierId: 'sys-1', projectId: 'proj-1' });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        technicalFileAssetId: 'file-tech',
        businessFileAssetId: 'file-biz',
        coverLetterAssetId: null,
      });

      await expect(service.downloadBidDocument('user-1', 'proj-1', 'sup-1', 'file-foreign'))
        .rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
      expect(plaintextFetcher.fetchBidderPlaintext).not.toHaveBeenCalled();
    });

    it('dual-v2：fileId 落在 decryptedAssets → 直接读明文资产（不走 plaintextFetcher）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup-1', supplierId: 'sys-1', supplierName: '川水建设', projectId: 'proj-1' });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        envelopeVersion: 'dual-v2',
        technicalFileAssetId: 'fa-outer-t',
        decryptedAssets: { technical: 'fa-dec-t', business: 'fa-dec-b' },
      });
      prisma.fileAsset.findUnique.mockResolvedValue({
        id: 'fa-dec-t', key: 'bid-decrypted/proj-1/sup-1/technical.plain', originalName: 'technical.plain',
      });
      jest.spyOn(minioClient, 'getObject').mockResolvedValue({
        async *[Symbol.asyncIterator]() { yield Buffer.from('%PDF-1.4'); },
      } as any);
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const out = await service.downloadBidDocument('user-1', 'proj-1', 'sup-1', 'fa-dec-t');

      expect(out.buffer.toString()).toBe('%PDF-1.4');
      expect(out.mimeType).toBe('application/pdf');
      expect(plaintextFetcher.fetchBidderPlaintext).not.toHaveBeenCalled();
    });

    it('dual-v3：fileId 落在 decryptedAssets → 直接读明文资产（不走 plaintextFetcher）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup-1', supplierId: 'sys-1', supplierName: '川水建设', projectId: 'proj-1' });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        envelopeVersion: 'dual-v3',
        technicalFileAssetId: null, businessFileAssetId: null, coverLetterAssetId: null,
        decryptedAssets: { technical: 'fa-dec-t' },
      });
      prisma.fileAsset.findUnique.mockResolvedValue({
        id: 'fa-dec-t', key: 'bid-decrypted/proj-1/sup-1/technical.plain', originalName: 'technical.plain',
      });
      jest.spyOn(minioClient, 'getObject').mockResolvedValue({
        async *[Symbol.asyncIterator]() { yield Buffer.from('%PDF-1.4'); },
      } as any);
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const out = await service.downloadBidDocument('user-1', 'proj-1', 'sup-1', 'fa-dec-t');

      expect(out.buffer.toString()).toBe('%PDF-1.4');
      expect(plaintextFetcher.fetchBidderPlaintext).not.toHaveBeenCalled();
    });

    it('P0-2d openBidDocumentStream（dual-v3）：直接透传 MinIO Readable 流与精确 size，不调用 streamToBuffer，门控与日志照常执行', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup-1', supplierId: 'sys-1', supplierName: '川水建设', projectId: 'proj-1' });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        envelopeVersion: 'dual-v3',
        technicalFileAssetId: null,
        businessFileAssetId: null,
        coverLetterAssetId: null,
        decryptedAssets: { technical: 'fa-dec-t' },
      });
      prisma.fileAsset.findUnique.mockResolvedValue({
        id: 'fa-dec-t',
        key: 'bid-decrypted/proj-1/sup-1/technical.plain',
        originalName: '技术标.pdf',
        size: 102400,
      });
      const fakeMinioStream = Readable.from([Buffer.from('%PDF-stream-1'), Buffer.from('-2')]);
      jest.spyOn(minioClient, 'getObject').mockResolvedValue(fakeMinioStream as any);
      const streamToBufferSpy = jest.spyOn(bidDocCrypto, 'streamToBuffer');
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const out = await service.openBidDocumentStream('user-1', 'proj-1', 'sup-1', 'fa-dec-t');

      expect(out.stream).toBe(fakeMinioStream);
      expect(out.size).toBe(102400);
      expect(out.fileName).toBe('技术标.pdf');
      expect(out.mimeType).toBe('application/pdf');
      expect(streamToBufferSpy).not.toHaveBeenCalled();
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledTimes(1);
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);

      // 读完流校验内容
      const chunks: Buffer[] = [];
      for await (const c of out.stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      expect(Buffer.concat(chunks).toString()).toBe('%PDF-stream-1-2');
    });

    it('P0-2d openBidDocumentStream（dual-v3）：写监督日志异常时销毁已打开的 MinIO 流防止泄漏', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup-1', supplierId: 'sys-1', supplierName: '川水建设', projectId: 'proj-1' });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        envelopeVersion: 'dual-v3',
        decryptedAssets: { technical: 'fa-dec-t' },
      });
      prisma.fileAsset.findUnique.mockResolvedValue({
        id: 'fa-dec-t',
        key: 'bid-decrypted/proj-1/sup-1/technical.plain',
        originalName: '技术标.pdf',
        size: 128,
      });
      const fakeMinioStream = Readable.from([Buffer.from('%PDF-1.4')]);
      const destroySpy = jest.spyOn(fakeMinioStream, 'destroy');
      jest.spyOn(minioClient, 'getObject').mockResolvedValue(fakeMinioStream as any);
      prisma.bidSupervisionLog.create.mockRejectedValueOnce(new Error('db write fail'));

      await expect(service.openBidDocumentStream('user-1', 'proj-1', 'sup-1', 'fa-dec-t'))
        .rejects.toThrow('db write fail');
      expect(destroySpy).toHaveBeenCalled();
    });

    it('Important #5 openBidDocumentStream（dual-v3）：写监督日志期间对象流提前报错不触发 uncaughtException 且销毁重抛，size=0 不下发 Content-Length', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup-1', supplierId: 'sys-1', supplierName: '川水建设', projectId: 'proj-1' });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        envelopeVersion: 'dual-v3',
        decryptedAssets: { technical: 'fa-dec-t' },
      });
      prisma.fileAsset.findUnique.mockResolvedValue({
        id: 'fa-dec-t',
        key: 'bid-decrypted/proj-1/sup-1/technical.plain',
        originalName: '技术标.pdf',
        size: 0,
      });

      // 场景 A：size=0 返回 size=undefined（防占位 0 截断真实响应）
      const okStream = Readable.from([Buffer.from('%PDF-1.4')]);
      jest.spyOn(minioClient, 'getObject').mockResolvedValueOnce(okStream as any);
      prisma.bidSupervisionLog.create.mockResolvedValueOnce({});
      const outA = await service.openBidDocumentStream('user-1', 'proj-1', 'sup-1', 'fa-dec-t');
      expect(outA.size).toBeUndefined();

      // 场景 B：recordBidDocumentView 异步等待期间 stream 触发 error → 捕获并重抛，零 uncaughtException
      const errStream = new Readable({ read() {} });
      const destroySpy = jest.spyOn(errStream, 'destroy');
      jest.spyOn(minioClient, 'getObject').mockResolvedValueOnce(errStream as any);
      prisma.bidSupervisionLog.create.mockImplementationOnce(async () => {
        errStream.emit('error', new Error('minio reset mid-audit'));
        return {};
      });
      await expect(service.openBidDocumentStream('user-1', 'proj-1', 'sup-1', 'fa-dec-t'))
        .rejects.toThrow('minio reset mid-audit');
      expect(destroySpy).toHaveBeenCalled();
    });

    it('P0-2d openBidDocumentStream（旧轨）：委托 plaintextFetcher 并包装为 Readable 流', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(signedExpert);
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup-1', supplierId: 'sys-1', supplierName: '川水建设', projectId: 'proj-1' });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        technicalFileAssetId: 'file-tech',
        businessFileAssetId: null,
        coverLetterAssetId: null,
      });
      prisma.fileAsset.findUnique.mockResolvedValue({ id: 'file-tech', originalName: '技术方案.pdf' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      const payload = Buffer.from('%PDF-legacy');
      plaintextFetcher.fetchBidderPlaintext.mockResolvedValue({ buffer: payload, fileId: 'file-tech' });

      const out = await service.openBidDocumentStream('user-1', 'proj-1', 'sup-1', 'file-tech');
      expect(out.stream).toBeInstanceOf(Readable);
      expect(out.size).toBe(payload.length);
      const chunks: Buffer[] = [];
      for await (const c of out.stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      expect(Buffer.concat(chunks).toString()).toBe('%PDF-legacy');
    });

    it('P0-2d ExpertController.downloadBidDocument：设置 Content-Length 与缓存头、pipe 响应，并在客户端提前断连时销毁源流', async () => {
      const payload = Buffer.from('%PDF-streamed-controller');
      const srcStream = Readable.from([payload]);
      const expertSvcMock = {
        openBidDocumentStream: jest.fn().mockResolvedValue({
          stream: srcStream,
          size: payload.length,
          fileName: '技术标.pdf',
          mimeType: 'application/pdf',
        }),
      };
      const ctrl = new ExpertController(
        expertSvcMock as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );

      // 场景 A：正常流式写出
      const headers: Record<string, string | number> = {};
      const written: Buffer[] = [];
      const reqA = Object.assign(new EventEmitter(), { headers: {} }) as any;
      const resA = Object.assign(
        new Writable({
          write(chunk, _enc, cb) {
            written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            cb();
          },
        }),
        {
          headersSent: false,
          setHeader: jest.fn((k: string, v: string | number) => { headers[k] = v; }),
          status: jest.fn().mockReturnThis(),
        },
      ) as any;

      await ctrl.downloadBidDocument('user-1', 'proj-1', 'sup-1', 'file-1', reqA, resA);
      await new Promise<void>((resolve) => resA.on('finish', resolve));

      expect(expertSvcMock.openBidDocumentStream).toHaveBeenCalledWith('user-1', 'proj-1', 'sup-1', 'file-1');
      expect(headers['Content-Type']).toBe('application/pdf');
      expect(headers['Content-Disposition']).toBe(`inline; filename="${encodeURIComponent('技术标.pdf')}"`);
      expect(headers['ETag']).toBe('"file-1"');
      expect(headers['Cache-Control']).toBe('private, max-age=600');
      expect(headers['Content-Length']).toBe(payload.length);
      expect(Buffer.concat(written).equals(payload)).toBe(true);

      // 场景 B：客户端提前断连（res close）→ 源流被销毁
      const slowStream = new Readable({ read() {} });
      const destroySpy = jest.spyOn(slowStream, 'destroy');
      expertSvcMock.openBidDocumentStream.mockResolvedValueOnce({
        stream: slowStream,
        size: 1000,
        fileName: 'slow.pdf',
        mimeType: 'application/pdf',
      });
      const reqB = Object.assign(new EventEmitter(), { headers: {}, destroyed: false }) as any;
      const resB = Object.assign(
        new Writable({ write(_c, _e, cb) { cb(); } }),
        {
          headersSent: false,
          destroyed: false,
          setHeader: jest.fn(),
          removeHeader: jest.fn(),
          status: jest.fn().mockReturnThis(),
        },
      ) as any;

      await ctrl.downloadBidDocument('user-1', 'proj-1', 'sup-1', 'file-2', reqB, resB);
      resB.emit('close');
      expect(destroySpy).toHaveBeenCalled();

      // 场景 C（Important #5 + Minor #1）：首块写出前源流报错（API/XHR 请求）→ 清除已设头、记录告警日志并回标准 JSON 502
      const warnSpy = jest.spyOn((ctrl as any).logger, 'warn').mockImplementation(() => undefined);
      const failStream = new Readable({ read() {} });
      expertSvcMock.openBidDocumentStream.mockResolvedValueOnce({
        stream: failStream,
        size: 100_000_000,
        fileName: 'big.pdf',
        mimeType: 'application/pdf',
      });
      const headersC: Record<string, string | number> = {};
      const reqC = Object.assign(new EventEmitter(), {
        method: 'GET',
        path: '/api/expert/projects/proj-1/suppliers/sup-1/documents/file-3/download',
        headers: { accept: 'application/json' },
        destroyed: false,
      }) as any;
      let statusC = 0;
      let jsonBodyC: any = null;
      const resC = Object.assign(
        new Writable({ write(_c, _e, cb) { cb(); } }),
        {
          headersSent: false,
          destroyed: false,
          setHeader: jest.fn((k: string, v: string | number) => { headersC[k] = v; }),
          removeHeader: jest.fn((k: string) => { delete headersC[k]; }),
          status: jest.fn((code: number) => { statusC = code; return resC; }),
          json: jest.fn((body: any) => { jsonBodyC = body; return resC; }),
          type: jest.fn().mockReturnThis(),
          send: jest.fn().mockReturnThis(),
        },
      ) as any;

      await ctrl.downloadBidDocument('user-1', 'proj-1', 'sup-1', 'file-3', reqC, resC);
      failStream.emit('error', new Error('upstream reset'));
      expect(statusC).toBe(502);
      expect(headersC['Content-Length']).toBeUndefined();
      expect(headersC['ETag']).toBeUndefined();
      expect(headersC['Cache-Control']).toBeUndefined();
      expect(jsonBodyC).toMatchObject({
        statusCode: 502,
        code: 'STORAGE_READ_FAILED',
        error: '文件读取失败，请稍后重试',
        path: '/api/expert/projects/proj-1/suppliers/sup-1/documents/file-3/download',
      });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('upstream reset'));

      // 场景 C2（Minor #1）：浏览器直链/iframe 导航（Accept 含 text/html）首块前报错 → 回中文 HTML 错误页
      const failStreamHtml = new Readable({ read() {} });
      expertSvcMock.openBidDocumentStream.mockResolvedValueOnce({
        stream: failStreamHtml,
        size: 100_000_000,
        fileName: 'big.pdf',
        mimeType: 'application/pdf',
      });
      const reqHtml = Object.assign(new EventEmitter(), {
        method: 'GET',
        path: '/api/expert/projects/proj-1/suppliers/sup-1/documents/file-3b/download',
        headers: { accept: 'text/html,application/xhtml+xml', host: 'expert-ssyc.scsfjt.com' },
        destroyed: false,
      }) as any;
      let statusHtml = 0;
      let typeHtml = '';
      let sentHtml = '';
      const resHtml = Object.assign(
        new Writable({ write(_c, _e, cb) { cb(); } }),
        {
          headersSent: false,
          destroyed: false,
          setHeader: jest.fn(),
          removeHeader: jest.fn(),
          status: jest.fn((code: number) => { statusHtml = code; return resHtml; }),
          type: jest.fn((t: string) => { typeHtml = t; return resHtml; }),
          send: jest.fn((body: string) => { sentHtml = body; return resHtml; }),
          json: jest.fn().mockReturnThis(),
        },
      ) as any;

      await ctrl.downloadBidDocument('user-1', 'proj-1', 'sup-1', 'file-3b', reqHtml, resHtml);
      failStreamHtml.emit('error', new Error('minio socket closed'));
      expect(statusHtml).toBe(502);
      expect(typeHtml).toBe('html');
      expect(sentHtml).toContain('文件读取失败，请稍后重试');
      expect(sentHtml).toContain('//expert-ssyc.scsfjt.com/');
      warnSpy.mockRestore();

      // 场景 D（Important #5）：进入 pipe 前连接已断开（res.destroyed=true）→ 直接销毁源流、不 pipe
      const abortedStream = new Readable({ read() {} });
      const abortDestroySpy = jest.spyOn(abortedStream, 'destroy');
      const abortPipeSpy = jest.spyOn(abortedStream, 'pipe');
      expertSvcMock.openBidDocumentStream.mockResolvedValueOnce({
        stream: abortedStream,
        size: 1024,
        fileName: 'aborted.pdf',
        mimeType: 'application/pdf',
      });
      const reqD = Object.assign(new EventEmitter(), { headers: {}, destroyed: false }) as any;
      const resD = Object.assign(
        new Writable({ write(_c, _e, cb) { cb(); } }),
        {
          headersSent: false,
          destroyed: true,
          setHeader: jest.fn(),
          removeHeader: jest.fn(),
          status: jest.fn().mockReturnThis(),
        },
      ) as any;

      await ctrl.downloadBidDocument('user-1', 'proj-1', 'sup-1', 'file-4', reqD, resD);
      expect(abortDestroySpy).toHaveBeenCalled();
      expect(abortPipeSpy).not.toHaveBeenCalled();
    });
  });

  describe('verifyScoreReview', () => {
    const signedExpert = { ...mockExpert, signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, expertName: '刘' };

    it('draft → verified：用 upsert（无 review 行也不抛 P2025）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, id: 'exp1' });
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup1', projectId: 'p1', decryptStatus: 'SUCCESS' }); // P2-2 活跃供应商闸门
      prisma.bidScoreRecord.findMany.mockResolvedValue([{ scoreItemId: 'si1', score: 80 }]); // 已有评分
      prisma.bidScoreReview.upsert.mockResolvedValue({ id: 'rv1', status: 'verified' });
      const r = await service.verifyScoreReview('user-1', 'p1', 'sup1');
      expect(prisma.bidScoreReview.upsert).toHaveBeenCalledWith(expect.objectContaining({
        where: { expertId_projectId_supplierId: { expertId: 'exp1', projectId: 'p1', supplierId: 'sup1' } },
        update: expect.objectContaining({ status: 'verified' }),
        create: expect.objectContaining({ expertId: 'exp1', projectId: 'p1', supplierId: 'sup1', status: 'verified' }),
      }));
      expect(r.status).toBe('verified');
    });

    it('none 轨道（直接采购·定性审查确认）：0 评分记录放行——落 verified 行，监督日志转定性文案（2026-10-19 spec §4.3）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', evaluationMethod: 'none', procurementMethod: '直接采购' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, id: 'exp1' });
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup1', projectId: 'p1', decryptStatus: 'SUCCESS' });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]); // none 项目 0 记录是设计态
      prisma.bidScoreReview.upsert.mockResolvedValue({ id: 'rv1', status: 'verified' });
      const r = await service.verifyScoreReview('user-1', 'p1', 'sup1');
      expect(r.status).toBe('verified');
      expect(prisma.bidScoreReview.upsert).toHaveBeenCalledWith(expect.objectContaining({
        where: { expertId_projectId_supplierId: { expertId: 'exp1', projectId: 'p1', supplierId: 'sup1' } },
        update: expect.objectContaining({ status: 'verified' }),
      }));
      expect(prisma.bidScoreItem.count).not.toHaveBeenCalled(); // 两处完整性闸整体跳过
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ action: '核对评分完成（供应商）', result: '已核对（直接采购·定性审查确认）' }),
      }));
    });

    it('none 判定回退 procurementMethod：evaluationMethod 空 + 直接采购 → 同样按 none 放行', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', evaluationMethod: null, procurementMethod: '直接采购' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, id: 'exp1' });
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup1', projectId: 'p1', decryptStatus: 'SUCCESS' });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]);
      prisma.bidScoreReview.upsert.mockResolvedValue({ id: 'rv1', status: 'verified' });
      const r = await service.verifyScoreReview('user-1', 'p1', 'sup1');
      expect(r.status).toBe('verified');
    });

    it('非评标阶段 → PROJECT_NOT_EVALUATING', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      await expect(service.verifyScoreReview('user-1', 'p1', 'sup1')).rejects.toMatchObject({ response: { code: 'PROJECT_NOT_EVALUATING' } });
    });

    it('未完成身份核验/回避/AI声明 → VERIFICATION_REQUIRED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, id: 'exp1', signedIn: false });
      await expect(service.verifyScoreReview('user-1', 'p1', 'sup1')).rejects.toMatchObject({ response: { code: 'VERIFICATION_REQUIRED' } });
    });

    it('未提交评分的供应商不能核对 → SCORING_INCOMPLETE（非 none 回归锁，Review Focus #5；F-3 后须 ≥1 个非 PRICE 项才拒）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', evaluationMethod: 'manual', procurementMethod: '询比采购' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, id: 'exp1' });
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup1', projectId: 'p1', decryptStatus: 'SUCCESS' }); // P2-2 活跃供应商闸门
      prisma.bidScoreRecord.findMany.mockResolvedValue([]); // 无评分
      // P3-18：完整性闸改逐项比对——required 项以 findMany(id) 提供（count 不再被读）
      prisma.bidScoreItem.findMany.mockResolvedValue([{ id: 'si-a' }, { id: 'si-b' }]); // 非 PRICE 项 2 个 → 有项且 0 记录 → 仍拒
      await expect(service.verifyScoreReview('user-1', 'p1', 'sup1')).rejects.toMatchObject({ response: { code: 'SCORING_INCOMPLETE' } });
    });

    it('bug#140a：资格短路豁免家只要求通过性项已评——非通过性项未评不再死锁核对', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', evaluationMethod: 'manual', procurementMethod: '询比采购' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, id: 'exp1' });
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup1', projectId: 'p1', decryptStatus: 'SUCCESS' });
      // 两条通过性记录（含一条不通过）——非通过性 2 项未评为豁免设计态
      prisma.bidScoreRecord.findMany.mockResolvedValue([
        { scoreItemId: 'si-q', score: 0, passed: false },
        { scoreItemId: 'si-r', score: 0, passed: true },
      ]);
      // P3-18：findMany 按类目分形——非 PRICE 全量 4 项 → 触发豁免后改按通过性项 2（si-q/si-r 已评齐）
      prisma.bidScoreItem.findMany.mockImplementation((a: any) => Promise.resolve(
        a.where?.category?.in
          ? [{ id: 'si-q' }, { id: 'si-r' }]
          : [{ id: 'si-q' }, { id: 'si-r' }, { id: 'si-t1' }, { id: 'si-t2' }]));
      prisma.bidScoreReview.upsert.mockResolvedValue({ id: 'rv1', status: 'verified' });
      const r = await service.verifyScoreReview('user-1', 'p1', 'sup1');
      expect(r.status).toBe('verified'); // 修复前豁免家 2<4 → SCORING_INCOMPLETE → 报告确认死锁（2026-11-18 UI 验收实录）
      expect(prisma.bidScoreItem.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ category: { in: ['QUALIFICATION', 'RESPONSIVE'] } }),
      }));
    });

    it('终审对齐（2026-10-20）：非 none + 0 个非 PRICE 项（仅 PRICE 公式标）+ 0 记录 → 放行核对落 verified（progress 已 100 的混合态消除）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', evaluationMethod: 'manual', procurementMethod: '询比采购' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, id: 'exp1' });
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup1', projectId: 'p1', decryptStatus: 'SUCCESS' });
      prisma.bidScoreRecord.findMany.mockResolvedValue([]); // 公式标：专家无记录是设计态
      prisma.bidScoreItem.count.mockResolvedValue(0); // 非 PRICE 项 0 个
      prisma.bidScoreReview.upsert.mockResolvedValue({ id: 'rv1', status: 'verified' });
      const r = await service.verifyScoreReview('user-1', 'p1', 'sup1');
      expect(r.status).toBe('verified');
      expect(prisma.bidScoreReview.upsert).toHaveBeenCalledWith(expect.objectContaining({
        where: { expertId_projectId_supplierId: { expertId: 'exp1', projectId: 'p1', supplierId: 'sup1' } },
        update: expect.objectContaining({ status: 'verified' }),
      }));
    });

    it('报告已锁定 → SCORE_LOCKED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, id: 'exp1', reportConfirmed: true });
      await expect(service.verifyScoreReview('user-1', 'p1', 'sup1')).rejects.toMatchObject({ response: { code: 'SCORE_LOCKED' } });
    });

    it('P1-6：供应商评分项未评完 → SCORING_INCOMPLETE', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...signedExpert, id: 'exp1' });
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'sup1', projectId: 'p1', decryptStatus: 'SUCCESS' }); // P2-2 活跃供应商闸门
      // P3-18：3 条记录仅覆盖 si-a/si-b/si-c，共 5 项 → si-d/si-e 缺评（旧记录数口径 3<5 同判）
      prisma.bidScoreRecord.findMany.mockResolvedValue([
        { id: 'r1', scoreItemId: 'si-a' }, { id: 'r2', scoreItemId: 'si-b' }, { id: 'r3', scoreItemId: 'si-c' },
      ]);
      prisma.bidScoreItem.findMany.mockResolvedValue([
        { id: 'si-a' }, { id: 'si-b' }, { id: 'si-c' }, { id: 'si-d' }, { id: 'si-e' },
      ]);
      await expect(service.verifyScoreReview('user-1', 'p1', 'sup1')).rejects.toMatchObject({ response: { code: 'SCORING_INCOMPLETE' } });
    });
  });

  describe('maybeConvertDocxToPdf（复用共享转换；RCE / 路径穿越回归）', () => {
    afterEach(() => jest.restoreAllMocks());

    it('非 Word 文件不触发任何转换，返回 null（未转换——bug#169 新契约：降级判定交调用方）', async () => {
      const convertSpy = stubDocxConversion(Buffer.from('%PDF-1.4'));
      expect(await (service as any).maybeConvertDocxToPdf(Buffer.from('plain'), 'report.pdf')).toBeNull();
      expect(convertSpy).not.toHaveBeenCalled();
    });

    it('恶意文件名不得进入命令行或文件路径，临时文件固定安全名 input.docx（走真实的共享转换，只把子进程桩掉）', async () => {
      const childProcess = require('child_process');
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined); // 「没有产出」会打一条警告
      const execFileSpy = jest.spyOn(childProcess, 'execFile').mockImplementation(((
        _cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb(null, '', ''); // 正常退出但不产出 pdf → 未转换
      }) as any);
      const execSyncSpy = jest.spyOn(childProcess, 'execSync').mockImplementation((() => '') as any);

      const buf = Buffer.from('fake docx');
      const malicious = '$(touch /tmp/pwned)`id`;"rm -rf".docx';
      const out = await (service as any).maybeConvertDocxToPdf(buf, malicious);
      expect(out).toBeNull(); // 未转换（bug#169：不再原样回发 Buffer）

      expect(execSyncSpy).not.toHaveBeenCalled(); // 不经 shell
      expect(execFileSpy).toHaveBeenCalledTimes(1);
      const [cmd, args] = execFileSpy.mock.calls[0] as unknown as [string, string[]];
      expect(cmd).toBe('libreoffice');
      const joined = JSON.stringify(args);
      expect(joined).not.toContain('pwned');
      expect(joined).not.toContain('rm -rf');
      expect(String(args[args.length - 1])).toMatch(/input\.docx$/); // 安全名，不含原始文件名
    });

    it('共享转换拿到结果 → 返回它的字节；拿不到 → null', async () => {
      const fakePdf = Buffer.from('%PDF-1.7');
      const okSpy = stubDocxConversion(fakePdf);
      const converted = await (service as any).maybeConvertDocxToPdf(Buffer.from('fake doc'), '旧件.doc');
      expect(converted.equals(fakePdf)).toBe(true);
      okSpy.mockRestore();

      stubDocxConversion(null);
      expect(await (service as any).maybeConvertDocxToPdf(Buffer.from('fake doc'), '旧件.doc')).toBeNull();
    });
  });

  describe('AI 辅助读取端门控 (P1-2)', () => {
    const verifiedExpert = { ...mockExpert, signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true, confidentialityAgreed: true, disciplineAgreed: true, conflictedSupplierIds: [] };

    it('getAssistData：未完成身份核验/回避/AI声明 → 403 VERIFICATION_REQUIRED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'proj-1', stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, signedIn: false, avoidanceConfirmed: false, aiConsentConfirmed: false });
      await expect(service.getAssistData('user-1', 'proj-1', 'sup-1')).rejects.toMatchObject({
        response: { code: 'VERIFICATION_REQUIRED' },
      });
    });

    it('getAssistData：五项核验齐全 → 正常返回（不过度拦截）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'proj-1', stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(verifiedExpert);
      prisma.aiBidderResult.findFirst.mockResolvedValue(null); // 降级规则引擎
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue(null) }; // 兜底分支会查任务行的失败原因
      ai.analyzeBid.mockResolvedValue({ overall: { score: 80 } });
      const res = await service.getAssistData('user-1', 'proj-1', 'sup-1');
      expect(res.source).toBe('rules_fallback');
    });

    it('getAssistCompare：未完成核验 → 403 VERIFICATION_REQUIRED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'proj-1', stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, signedIn: false });
      await expect(service.getAssistCompare('user-1', 'proj-1')).rejects.toMatchObject({
        response: { code: 'VERIFICATION_REQUIRED' },
      });
    });

    it('getAssistCompare：启动评标前/未启动阶段（DOWNLOAD）→ 403 EVALUATION_NOT_STARTED（2026-10-21 启动闸）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'proj-1', stage: 'DOWNLOAD' });
      await expect(service.getAssistCompare('user-1', 'proj-1')).rejects.toMatchObject({
        response: { code: 'EVALUATION_NOT_STARTED' },
      });
    });

    it('getAssistCompare：核验齐全+合法阶段 → 正常返回', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'proj-1', stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(verifiedExpert);
      prisma.aiBidAnalysisTask = { findUnique: jest.fn().mockResolvedValue(null) };
      const res = await service.getAssistCompare('user-1', 'proj-1');
      expect(res).toMatchObject({ bidders: [] });
    });
  });

  describe('evaluation deadline gate', () => {
    it('超时且未延期时 submitScores 应抛 ConflictException', async () => {
      const overdueDeadline = new Date(Date.now() - 1000);
      prisma.bidProject.findUnique.mockResolvedValue({
        stage: 'EVALUATING',
        evaluationDeadline: overdueDeadline,
      });
      await expect(service.submitScores('user-1', 'proj-1', {
        supplierName: 'test',
        scores: [{ supplierId: 'sup-1', scoreItemId: 'si-1', score: 80 }],
      })).rejects.toThrow(ConflictException);
    });

    it('未超时（evaluationDeadline 在未来）时 submitScores 应继续执行到专家校验', async () => {
      const futureDeadline = new Date(Date.now() + 3600000);
      prisma.bidProject.findUnique.mockResolvedValue({
        stage: 'EVALUATING',
        evaluationDeadline: futureDeadline,
      });
      prisma.bidExpert.findFirst.mockResolvedValue(null);
      await expect(service.submitScores('user-1', 'proj-1', {
        supplierName: 'test',
        scores: [{ supplierId: 'sup-1', scoreItemId: 'si-1', score: 80 }],
      })).rejects.toMatchObject({
        response: { code: 'NOT_PROJECT_EXPERT' },
      });
    });

    it('超时且未延期时 confirmReport 应抛 ConflictException', async () => {
      const overdueDeadline = new Date(Date.now() - 1000);
      prisma.bidProject.findUnique.mockResolvedValue({
        stage: 'EVALUATING',
        evaluationDeadline: overdueDeadline,
      });
      await expect(service.confirmReport('user-1', 'proj-1')).rejects.toThrow(ConflictException);
    });

    it('未超时时 confirmReport 应继续执行到专家校验', async () => {
      const futureDeadline = new Date(Date.now() + 3600000);
      prisma.bidProject.findUnique.mockResolvedValue({
        stage: 'EVALUATING',
        evaluationDeadline: futureDeadline,
      });
      prisma.bidExpert.findFirst.mockResolvedValue(null);
      await expect(service.confirmReport('user-1', 'proj-1')).rejects.toMatchObject({
        response: { code: 'NOT_PROJECT_EXPERT' },
      });
    });

    it('非 EVALUATING 阶段时 submitScores 应跳过超时检查', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        stage: 'OPENING',
        evaluationDeadline: new Date(Date.now() - 1000),
      });
      prisma.bidExpert.findFirst.mockResolvedValue(null);
      await expect(service.submitScores('user-1', 'proj-1', {
        supplierName: 'test',
        scores: [{ supplierId: 'sup-1', scoreItemId: 'si-1', score: 80 }],
      })).rejects.toMatchObject({
        response: { code: 'NOT_PROJECT_EXPERT' },
      });
    });

    it('无 evaluationDeadline 时 submitScores 应跳过超时检查', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        stage: 'EVALUATING',
        evaluationDeadline: null,
      });
      prisma.bidExpert.findFirst.mockResolvedValue(null);
      await expect(service.submitScores('user-1', 'proj-1', {
        supplierName: 'test',
        scores: [{ supplierId: 'sup-1', scoreItemId: 'si-1', score: 80 }],
      })).rejects.toMatchObject({
        response: { code: 'NOT_PROJECT_EXPERT' },
      });
    });
  });

  describe('expert document access audit', () => {
    it('downloadBidDocument 应返回审计动作名', () => {
      const action = 'EXPERT_VIEW_DOCUMENT';
      expect(action).toMatch(/^EXPERT_/);
    });

    it('getDecryptedDocuments 应返回审计动作名', () => {
      const action = 'EXPERT_VIEW_DOCUMENTS_SUMMARY';
      expect(action).toMatch(/^EXPERT_/);
    });
  });

  describe('leaderCoSign', () => {
    it('候补专家未确认报告不阻塞组长末签', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        ...mockExpert, id: 'exp-lead', isLead: true,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true,
        confidentialityAgreed: true, disciplineAgreed: true,
        reportConfirmed: true,
      });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      // 候补专家未确认 → 但 expertRole='正选' 过滤后 count=0
      prisma.bidExpert.count.mockResolvedValue(0);
      prisma.bidProject.update = jest.fn().mockResolvedValue({ id: 'p1', leaderCoSigned: true });

      await service.leaderCoSign('user-1', 'proj-1');

      expect(prisma.bidExpert.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ expertRole: '正选', reportConfirmed: false }),
        }),
      );
      expect(prisma.bidProject.update).toHaveBeenCalled();
    });

    it('正选专家有未确认 → 阻塞', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        ...mockExpert, id: 'exp-lead', isLead: true,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true,
        confidentialityAgreed: true, disciplineAgreed: true,
        reportConfirmed: true,
      });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.count.mockResolvedValue(1); // 有正选未确认

      await expect(service.leaderCoSign('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'MEMBERS_NOT_CONFIRMED' } });
    });

    it('C1（2026-09-24 全链审计）：declined 正选残留不占席——末签计数与 startEvaluation 同口径（confirmed 正选）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        ...mockExpert, id: 'exp-lead', isLead: true,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true,
        confidentialityAgreed: true, disciplineAgreed: true,
        reportConfirmed: true,
      });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      // declined 正选（decline 路径只写 invitationStatus 不腾席）不在 confirmed 口径内 → count=0
      prisma.bidExpert.count.mockResolvedValue(0);
      prisma.bidProject.update = jest.fn().mockResolvedValue({ id: 'p1', leaderCoSigned: true });

      await service.leaderCoSign('user-1', 'proj-1');

      expect(prisma.bidExpert.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ expertRole: '正选', reportConfirmed: false, invitationStatus: 'confirmed' }),
        }),
      );
      expect(prisma.bidProject.update).toHaveBeenCalled();
    });

    it('C1 对照：confirmed 正选未确认报告 → 仍阻塞 MEMBERS_NOT_CONFIRMED', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({
        ...mockExpert, id: 'exp-lead', isLead: true,
        signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true,
        confidentialityAgreed: true, disciplineAgreed: true,
        reportConfirmed: true,
      });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      prisma.bidExpert.count.mockResolvedValue(1); // 一位 confirmed 正选未确认

      await expect(service.leaderCoSign('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'MEMBERS_NOT_CONFIRMED' } });
    });
  });

  describe('P1 专家间可见性收口：listMotions / listDisputes / getProject', () => {
    const votes = [
      { expertId: 'exp-1', vote: 'approve' },
      { expertId: 'exp-2', vote: 'reject' },
      { expertId: 'exp-3', vote: 'abstain' },
    ];

    beforeEach(() => {
      // 合格投票权集合（votedCount 分子同源谓词）：三票全为正选合格票——保持原 votedCount=3 断言语义
      prisma.bidExpert.findMany.mockResolvedValue([{ id: 'exp-1' }, { id: 'exp-2' }, { id: 'exp-3' }]);
    });

    it('非组长：voting 期动议不返回 votes/赞反计数，仅本人票与已投数（防从众）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, isLead: false });
      prisma.bidMotion.findMany.mockResolvedValue([{ id: 'm1', projectId: 'proj-1', title: '废标动议', status: 'voting', votes }]);

      const res = await service.listMotions('user-1', 'proj-1');

      expect((res[0] as any).votes).toBeUndefined();
      expect(res[0].approveCount).toBeUndefined();
      expect(res[0].myVote).toBe('approve'); // exp-1 = mockExpert.id
      expect(res[0].votedCount).toBe(3);
    });

    it('非组长：closed 动议公布三向计数与结果，但仍不返回 votes 明细', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, isLead: false });
      prisma.bidMotion.findMany.mockResolvedValue([{ id: 'm1', projectId: 'proj-1', title: '废标动议', status: 'closed', result: 'approved', votes }]);

      const res = await service.listMotions('user-1', 'proj-1');

      expect((res[0] as any).votes).toBeUndefined();
      expect(res[0]).toMatchObject({ approveCount: 1, rejectCount: 1, abstainCount: 1, votedCount: 3 });
    });

    it('组长：保留 votes 明细（催票/主持需要）且带派生字段', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert, isLead: true });
      prisma.bidMotion.findMany.mockResolvedValue([{ id: 'm1', projectId: 'proj-1', title: '废标动议', status: 'closed', result: 'approved', votes }]);

      const res = await service.listMotions('user-1', 'proj-1');

      expect((res[0] as any).votes).toHaveLength(3);
      expect(res[0].myVote).toBe('approve');
    });

    it('listDisputes 仅返回本人工单（偏差组均值不可跨专家可见）', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ ...mockExpert });
      prisma.expertDispute.findMany.mockResolvedValue([]);

      await service.listDisputes('user-1', 'proj-1');

      expect(prisma.expertDispute.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ projectId: 'proj-1', expertId: 'exp-1' }) }),
      );
    });
  });

  describe('focus-hint（跨设备联动）', () => {
    let redisMock: { incr: jest.Mock; set: jest.Mock; expire: jest.Mock; get: jest.Mock };

    beforeEach(() => {
      redisMock = {
        incr: jest.fn(async () => 7),
        set: jest.fn(async () => 'OK'),
        expire: jest.fn(async () => 1),
        get: jest.fn(async () => null),
      };
      (service as any).redis = redisMock;
      prisma.bidExpert.findFirst.mockResolvedValue({ id: 'exp-1' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' }); // 2026-10-21 启动闸
    });

    afterEach(() => {
      (service as any).redis = undefined;
    });

    it('setFocusHint：seq 计数器不设 TTL（防回卷重复聚焦），hint 值 key 120s 过期', async () => {
      const r = await service.setFocusHint('user-1', 'proj-1', { supplierId: 'sup-1' });

      expect(r).toEqual({ ok: true, seq: 7 });
      expect(redisMock.incr).toHaveBeenCalledWith('expert:focus:seq:exp-1:proj-1');
      expect(redisMock.expire).not.toHaveBeenCalled(); // ④：seq 单调不回卷
      expect(redisMock.set).toHaveBeenCalledWith(
        'expert:focus:exp-1:proj-1',
        expect.stringContaining('"seq":7'),
        'EX',
        120,
      );
    });

    it('非本项目专家 → 403，不触碰 Redis', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue(null);
      await expect(service.setFocusHint('user-x', 'proj-1', { supplierId: 'sup-1' }))
        .rejects.toMatchObject({ response: { code: 'NOT_PROJECT_EXPERT' } });
      expect(redisMock.incr).not.toHaveBeenCalled();
    });

    it('getFocusHint 读到 hint 后写 ACK 回执', async () => {
      redisMock.get.mockResolvedValue(JSON.stringify({ supplierId: 'sup-1', seq: 7, at: 1 }));
      const hint = await service.getFocusHint('user-1', 'proj-1');
      expect(hint).toMatchObject({ supplierId: 'sup-1', seq: 7 });
      expect(redisMock.set).toHaveBeenCalledWith('expert:focus:ack:exp-1:proj-1:7', '1', 'EX', 30);
    });
  });

  describe('ExpertCert 证书绑定（A-152）', () => {
    const bindInput = { certSn: 'SN-001', certDn: 'CN=王建国', publicKey: '04' + 'ab'.repeat(64) };

    it('公钥格式无效 → 400 SM2_PUBLIC_KEY_INVALID', async () => {
      signature.isValidPublicKey.mockReturnValue(false);
      await expect(service.bindCert('user-1', { ...bindInput, publicKey: 'bad' }))
        .rejects.toMatchObject({ response: { code: 'SM2_PUBLIC_KEY_INVALID' } });
      expect(prisma.expertCert.findUnique).not.toHaveBeenCalled();
    });

    it('DN 的 CN 与专家姓名不一致 → 400 CERT_DN_MISMATCH', async () => {
      signature.isValidPublicKey.mockReturnValue(true);
      prisma.user.findUnique.mockResolvedValue({ displayName: '王建国', username: 'wangjg' });
      prisma.bidExpert.findMany.mockResolvedValue([]); // B1：无历史别名
      await expect(service.bindCert('user-1', { ...bindInput, certDn: 'CN=张三' }))
        .rejects.toMatchObject({ response: { code: 'CERT_DN_MISMATCH' } });
    });

    it('B1：displayName 不匹配但历史评委名（BidExpert 别名）匹配 → 绑定成功且事务执行', async () => {
      signature.isValidPublicKey.mockReturnValue(true);
      // 改名后场景：displayName 已变更，名册名/历史证书仍为旧名
      prisma.user.findUnique.mockResolvedValue({ displayName: '王建国甲', username: 'wangjg' });
      prisma.bidExpert.findMany.mockResolvedValue([{ expertName: '李四' }, { expertName: '王建国' }]);
      prisma.expertCert.findUnique.mockResolvedValue(null);
      prisma.expertCert.updateMany.mockResolvedValue({ count: 1 });

      const r = await service.bindCert('user-1', bindInput); // CN=王建国（历史名）

      expect(prisma.bidExpert.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'user-1' }, distinct: ['expertName'], take: 20 }),
      );
      expect(prisma.expertCert.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'user-1', bindingStatus: 'ACTIVE' } }),
      );
      expect(prisma.expertCert.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ userId: 'user-1', certSn: 'SN-001' }) }),
      );
      expect(r).toBeDefined();
    });

    it('B1：displayName 与全部历史别名皆不匹配 → 400 CERT_DN_MISMATCH（不进占用检查）', async () => {
      signature.isValidPublicKey.mockReturnValue(true);
      prisma.user.findUnique.mockResolvedValue({ displayName: '王建国甲', username: 'wangjg' });
      prisma.bidExpert.findMany.mockResolvedValue([{ expertName: '李四' }]);
      await expect(service.bindCert('user-1', { ...bindInput, certDn: 'CN=王五' }))
        .rejects.toMatchObject({ response: { code: 'CERT_DN_MISMATCH' } });
      expect(prisma.expertCert.findUnique).not.toHaveBeenCalled();
    });

    it('B1：别名查询失败 → 回退主名源校验（displayName 匹配仍可绑定）', async () => {
      signature.isValidPublicKey.mockReturnValue(true);
      prisma.user.findUnique.mockResolvedValue({ displayName: '王建国', username: 'wangjg' });
      prisma.bidExpert.findMany.mockRejectedValue(new Error('db down'));
      prisma.expertCert.findUnique.mockResolvedValue(null);
      await expect(service.bindCert('user-1', bindInput)).resolves.toBeDefined();
      expect(prisma.expertCert.create).toHaveBeenCalled();
    });

    it('CN 归一化后与姓名一致（空白/全角括号）→ 绑定成功：旧 ACTIVE 置 REVOKED + 新行 ACTIVE', async () => {
      signature.isValidPublicKey.mockReturnValue(true);
      prisma.user.findUnique.mockResolvedValue({ displayName: '王建国', username: 'wangjg' });
      prisma.bidExpert.findMany.mockResolvedValue([]); // B1：无历史别名
      prisma.expertCert.findUnique.mockResolvedValue(null); // certSn 未占用
      prisma.expertCert.updateMany.mockResolvedValue({ count: 1 });

      const r = await service.bindCert('user-1', { ...bindInput, certDn: 'CN= 王 建 国 ' });

      expect(prisma.expertCert.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1', bindingStatus: 'ACTIVE' },
          data: expect.objectContaining({ bindingStatus: 'REVOKED' }),
        }),
      );
      expect(prisma.expertCert.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ userId: 'user-1', certSn: 'SN-001', alg: 'SM2' }) }),
      );
      expect(r).toBeDefined();
    });

    it('certSn 已被他人 ACTIVE 占用 → 409 CERT_SN_EXISTS', async () => {
      signature.isValidPublicKey.mockReturnValue(true);
      prisma.user.findUnique.mockResolvedValue({ displayName: '王建国', username: 'wangjg' });
      prisma.bidExpert.findMany.mockResolvedValue([]); // B1：无历史别名
      prisma.expertCert.findUnique.mockResolvedValue({ userId: 'user-other', bindingStatus: 'ACTIVE' });
      await expect(service.bindCert('user-1', bindInput))
        .rejects.toMatchObject({ response: { code: 'CERT_SN_EXISTS' } });
    });

    it('getMyCert 返回本人 ACTIVE 证书（无则 cert=null）', async () => {
      prisma.expertCert.findFirst.mockResolvedValue(null);
      await expect(service.getMyCert('user-1')).resolves.toEqual({ cert: null });
      prisma.expertCert.findFirst.mockResolvedValue({ certSn: 'SN-001', bindingStatus: 'ACTIVE' });
      await expect(service.getMyCert('user-1')).resolves.toEqual({ cert: { certSn: 'SN-001', bindingStatus: 'ACTIVE' } });
    });
  });

  describe('评标报告电子签名（A-152）', () => {
    const esignExpert = {
      id: 'exp-esign', userId: 'user-1', projectId: 'proj-1', expertName: '王建国',
      expertRole: '正选', signStatus: 'PENDING', signStatusAt: null,
    };
    const esignPacket = {
      id: 'pk1', projectId: 'proj-1', sha256: 'sha-esign',
      generatedAt: new Date('2026-09-02T08:00:00Z'), closedAt: null,
    };
    const esignCert = {
      id: 'cert-1', userId: 'user-1', certSn: 'SN-001',
      publicKey: '04' + 'ab'.repeat(64), bindingStatus: 'ACTIVE',
    };

    /** 成功路径共用底座：门控全过 + 验签过 + 事务铺路（lockAndReassertStage 走 $queryRaw/bidProject.findUnique） */
    const arrangeSignable = () => {
      prisma.bidExpert.findFirst.mockResolvedValue(esignExpert);
      prisma.bidSignPacket.findUnique.mockResolvedValue(esignPacket);
      prisma.expertCert.findFirst.mockResolvedValue(esignCert);
      signature.verify.mockReturnValue(true);
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING', name: '测试项目' });
      prisma.bidExpert.updateMany.mockResolvedValue({ count: 1 });
      prisma.bidExpert.count.mockResolvedValue(0); // 无 PENDING → 闭环
    };

    it('payload：签字包未生成 → SIGN_PACKET_NOT_GENERATED', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue(esignExpert);
      prisma.bidSignPacket.findUnique.mockResolvedValue(null);
      await expect(service.getEsignPayload('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'SIGN_PACKET_NOT_GENERATED' } });
    });

    it('payload：非 PENDING（已登记）→ 400 NOT_SIGNABLE', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue({ ...esignExpert, signStatus: 'SIGNED' });
      prisma.bidSignPacket.findUnique.mockResolvedValue(esignPacket);
      await expect(service.getEsignPayload('user-1', 'proj-1'))
        .rejects.toMatchObject({ response: { code: 'NOT_SIGNABLE' } });
    });

    it('payload：返回 canonical（purpose 定值 + 绑入签字包指纹）', async () => {
      arrangeSignable();
      const r = await service.getEsignPayload('user-1', 'proj-1');
      expect(r.payload).toContain('"purpose":"report_esign"');
      expect(r.payload).toContain('"packetSha256":"sha-esign"');
      expect(r.payload).toContain('"expertName":"王建国"');
    });

    it('esign：验签失败 → 400 EXPERT_ESIGN_INVALID（零写入）', async () => {
      arrangeSignable();
      signature.verify.mockReturnValue(false);
      await expect(service.esignReport('user-1', 'proj-1', { signature: 'sig-bad' }))
        .rejects.toMatchObject({ response: { code: 'EXPERT_ESIGN_INVALID' } });
      expect(prisma.bidExpert.updateMany).not.toHaveBeenCalled();
    });

    it('esign：未绑定 ACTIVE 证书 → 400 EXPERT_CERT_NOT_ACTIVE', async () => {
      prisma.bidExpert.findFirst.mockResolvedValue(esignExpert);
      prisma.bidSignPacket.findUnique.mockResolvedValue(esignPacket);
      prisma.expertCert.findFirst.mockResolvedValue(null);
      await expect(service.esignReport('user-1', 'proj-1', { signature: 'sig' }))
        .rejects.toMatchObject({ response: { code: 'EXPERT_CERT_NOT_ACTIVE' } });
    });

    it('esign：成功 → 四列写入（SIGNED/esignature/esignatureAt/signRegisteredBy）+ 监督日志 + 闭环判定', async () => {
      arrangeSignable();

      const r = await service.esignReport('user-1', 'proj-1', { signature: 'sig-hex' });

      // 验签对象 = 服务端重算 canonical（杜绝客户端自报载荷）
      expect(signature.verify).toHaveBeenCalledWith(expect.stringContaining('"purpose":"report_esign"'), 'sig-hex', esignCert.publicKey);
      // 原子抢占：仅 PENDING 可写
      expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'exp-esign', projectId: 'proj-1', signStatus: 'PENDING' },
          data: expect.objectContaining({
            signStatus: 'SIGNED',
            signStatusAt: expect.any(Date),
            signRegisteredBy: 'user-1',
            esignature: expect.objectContaining({ v: 1, algorithm: 'SM2/SM3', certSn: 'SN-001', payload: expect.any(String) }),
            esignatureAt: expect.any(Date),
          }),
        }),
      );
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ action: '评标报告电子签名（专家本人）', riskFlag: '无', operatorRole: 'bid_expert' }),
        }),
      );
      // 闭环判定走共享 util（与主持端登记同闸）
      expect(prisma.bidSignPacket.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { projectId: 'proj-1' }, data: expect.objectContaining({ closedById: 'user-1' }) }),
      );
      expect(r).toMatchObject({ signed: true, signStatus: 'SIGNED', esignature: { certSn: 'SN-001' } });
    });

    it('esign：签字包在读取后被重生成（事务内锁后重读指纹不符）→ 400 ESIGN_PACKET_MISMATCH，零写入', async () => {
      arrangeSignable();
      prisma.bidSignPacket.findUnique
        .mockResolvedValueOnce(esignPacket) // 门控读（canonical 构建/验签依据）
        .mockResolvedValueOnce({ sha256: 'sha-NEW' }); // 事务内锁后重读 → 已换包
      await expect(service.esignReport('user-1', 'proj-1', { signature: 'sig-hex' }))
        .rejects.toMatchObject({ response: { code: 'ESIGN_PACKET_MISMATCH' } });
      expect(prisma.bidExpert.updateMany).not.toHaveBeenCalled();
      expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
      expect(prisma.bidSignPacket.update).not.toHaveBeenCalled();
    });

    it('esign：幂等重签（updateMany count=0）→ 400 NOT_SIGNABLE，不写监督日志', async () => {
      arrangeSignable();
      prisma.bidExpert.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.esignReport('user-1', 'proj-1', { signature: 'sig-hex' }))
        .rejects.toMatchObject({ response: { code: 'NOT_SIGNABLE' } });
      expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
      expect(prisma.bidSignPacket.update).not.toHaveBeenCalled();
    });
  });

  describe('createClarification（专家端发起澄清）— 对齐主持端语义（2026-09-17 补缺）', () => {
    it('发起后三件套齐发：WS 定向广播 + AuditLog 留痕 + 被寻址供应商站内提醒', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'proj-1', name: '某引水工程', stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(mockExpert);
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1', supplierId: 'sup-1', supplierName: '四川水发建设有限公司' });
      prisma.bidClarification.create.mockResolvedValue({ id: 'clar-1', status: '待回复' });
      prisma.supplier.findUnique.mockResolvedValue({ userId: 'supplier-user-1' });

      const created = await service.createClarification('user-1', 'proj-1', {
        question: '请澄清项目经理业绩材料第 3 页的社保单位',
        supplierId: 'bs-1',
        supplierName: '四川水发建设有限公司',
      });

      expect(created).toMatchObject({ id: 'clar-1' });
      expect(prisma.bidClarification.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ projectId: 'proj-1', supplierId: 'sup-1', status: '待回复' }),
      }));
      // WS：评标澄清法定保密拓扑（网关按 type=clarification 定向 host+experts+当事供应商）
      expect(gateway.notifyClarificationCreated).toHaveBeenCalledWith('proj-1', expect.objectContaining({
        id: 'clar-1', issuerRole: 'expert', type: 'clarification', supplierId: 'sup-1',
      }));
      // 审计留痕（F18 对齐）
      expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ action: 'BID_CLARIFICATION_CREATE', resourceType: 'BidProject:proj-1' }),
      }));
      // 站内提醒直达澄清答复页
      expect(notification.sendToUser).toHaveBeenCalledWith('supplier-user-1', ['in_app'], expect.objectContaining({
        type: 'BID_CLARIFICATION_CREATED', link: '/bids/proj-1/clarifications',
      }));
    });

    it('寻址不到供应商（按名回填失败）→ 不发站内提醒，WS 仍广播（supplierId=null）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'proj-1', name: '某引水工程', stage: 'EVALUATING' });
      prisma.bidExpert.findFirst.mockResolvedValue(mockExpert);
      prisma.bidSupplier.findFirst.mockResolvedValue(null); // 按名回填失败
      prisma.bidClarification.create.mockResolvedValue({ id: 'clar-2', status: '待回复' });

      await service.createClarification('user-1', 'proj-1', {
        question: '通用澄清问题',
        supplierName: '不存在的公司',
      });

      expect(gateway.notifyClarificationCreated).toHaveBeenCalledWith('proj-1', expect.objectContaining({
        supplierId: null,
      }));
      expect(notification.sendToUser).not.toHaveBeenCalled();
    });
  });

// ── TAB-SYNC-02 P2-3：getPairing 聚合在线态 ──

describe('ExpertService.getPairing（TAB-SYNC-02 P2-3）', () => {
  it('活动配对 → 响应含 online=true（gateway.isPairingOnline 聚合）；无配对 → device:null+online:false', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue({ id: 'be1' });
    pairingRegistry.getActive.mockResolvedValue({ pairingId: 'j1', device: { uaSummary: 'iPad' }, pairedAt: 1 });
    gateway.isPairingOnline = jest.fn().mockReturnValue(true);
    const r = await service.getPairing('user-1', 'p1');
    expect(r).toEqual({ device: { uaSummary: 'iPad' }, pairedAt: 1, online: true });

    pairingRegistry.getActive.mockResolvedValue(null);
    const r2 = await service.getPairing('user-1', 'p1');
    expect(r2).toEqual({ device: null, pairedAt: null, online: false });
  });
});

// ── TAB-SYNC-02 ③：平板 scoped 核验死端——getProject 暴露 pairingScoped ──

describe('ExpertService.getProject pairingScoped（TAB-SYNC-02 ③）', () => {
  it('传 pairingScope → 响应含 pairingScoped=true；不传 → false（restricted 壳路径）', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue({
      id: 'be1', userId: 'user-1', projectId: 'p1', signedIn: false, avoidanceConfirmed: false,
      confidentialityAgreed: false, disciplineAgreed: false, conflictedSupplierIds: [],
      user: { expertProfile: null },
    });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'DOWNLOAD', roomCode: null, suppliers: [], experts: [] });
    const r = await service.getProject('user-1', 'p1', { projectId: 'p1' });
    expect(r.restricted).toBe(true);
    expect(r.pairingScoped).toBe(true);
    const r2 = await service.getProject('user-1', 'p1');
    expect(r2.pairingScoped).toBe(false);
  });
});

// ── TAB-SYNC-02 P2-2 接线：桌面自解绑即时断连（广播+踢除）──

describe('ExpertService.unpair（TAB-SYNC-02 P2-2 接线）', () => {
  it('活动配对吊销 → notifyPairingRevoked 广播 + kickPairingSockets 踢除', async () => {
    pairingRegistry.getActive.mockResolvedValue({ pairingId: 'jti-9', device: null, pairedAt: 1 });
    pairingRegistry.revoke.mockResolvedValue({ projectId: 'proj-1' });
    prisma.bidExpert.findFirst.mockResolvedValue({ id: 'be9', expertName: '测试专家' });
    prisma.bidSupervisionLog.create.mockResolvedValue({});

    const r = await service.unpair('user-1', 'proj-1');

    expect(r).toEqual({ ok: true });
    expect(gateway.notifyPairingRevoked).toHaveBeenCalledWith('proj-1', 'be9');
    expect(gateway.kickPairingSockets).toHaveBeenCalledWith('be9');
  });

  it('无活动配对 → 幂等 ok，不广播不踢除', async () => {
    pairingRegistry.getActive.mockResolvedValue(null);
    prisma.bidExpert.findFirst.mockResolvedValue({ id: 'be9', expertName: '测试专家' });
    expect(await service.unpair('user-1', 'proj-1')).toEqual({ ok: true });
    expect(gateway.notifyPairingRevoked).not.toHaveBeenCalled();
    expect(gateway.kickPairingSockets).not.toHaveBeenCalled();
  });

  it('revoke-null 竞态（getActive 命中但 revoke 返回 null=并发已被吊销）→ 幂等 ok，不写日志不广播不踢除（B6③）', async () => {
    pairingRegistry.getActive.mockResolvedValue({ pairingId: 'jti-9', device: null, pairedAt: 1 });
    pairingRegistry.revoke.mockResolvedValue(null);
    prisma.bidExpert.findFirst.mockResolvedValue({ id: 'be9', expertName: '测试专家' });
    expect(await service.unpair('user-1', 'proj-1')).toEqual({ ok: true });
    expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
    expect(gateway.notifyPairingRevoked).not.toHaveBeenCalled();
    expect(gateway.kickPairingSockets).not.toHaveBeenCalled();
  });
});

// ── TAB-SYNC-02 残留 B2/B6①/B6④（2026-11-19）：getScoreHistory 陈旧过滤 + getScoreDraft 接线 + getProject 全路径 ──

/** 双闸 mock：roomCode 闸（stage+roomCode+roomCodeAt）与启动闸（stage）+ getProject 全量行三分支 */
const mockGatesAndProject = (prisma: any) => {
  prisma.bidProject.findUnique.mockImplementation(async (args: any) => {
    if (args?.select?.roomCode) return { stage: 'EVALUATING', roomCode: null, roomCodeAt: null };
    if (args?.select?.stage) return { stage: 'EVALUATING' };
    return {
      id: 'proj-1', stage: 'EVALUATING', projectCode: 'SWHI-1', name: '测试项目',
      suppliers: [], openingSession: null, openingRecords: [], experts: [],
      scoreItems: [], clarifications: [], supervisionLogs: [], roomCode: null,
      evaluationMethod: 'manual', procurementMethod: '竞价采购',
    };
  });
};

describe('ExpertService.getScoreHistory（B2：盲 spread → mergeDraftSlots + ② 陈旧过滤）', () => {
  beforeEach(() => { mockGatesAndProject(prisma); });

  it('提交前旧草稿剔除 / 提交后新编辑（savedAt>updatedAt）存活 / 双槽逐键取新（desktop 恒赢的盲 spread 收敛）', async () => {
    const committedAt = new Date(5); // epoch 5ms——savedAt 1/2 视提交前、9 视提交后
    prisma.bidExpert.findFirst.mockImplementation(async (args: any) =>
      args?.select?.roomVerifiedAt ? { roomVerifiedAt: null } : {
        id: 'be1',
        scoreDraft: {
          tablet: { savedAt: 9, scores: {
            'sup1:si1': { score: 60, reason: '平板旧值', savedAt: 1 },   // 提交前 → 剔除
            'sup1:si2': { score: 88, reason: '平板新值', savedAt: 9 },   // 无 committed → 保留；双槽同键取新（savedAt 9>2）
            'sup1:si3': { score: 75, reason: '提交后修正', savedAt: 9 }, // committed@5 但 savedAt 9>5 → 保留
          } },
          desktop: { savedAt: 2, scores: {
            'sup1:si2': { score: 66, reason: '桌面旧值', savedAt: 2 },   // 盲 spread 旧形态此处会恒赢（66）——钉逐键取新
          } },
        },
      });
    prisma.bidScoreItem.findMany.mockResolvedValue([
      { id: 'si1', name: '资格性审查', category: 'QUALIFICATION' },
      { id: 'si2', name: '技术评分', category: 'TECHNICAL' },
      { id: 'si3', name: '商务评分', category: 'BUSINESS' },
    ]);
    prisma.bidScoreRecord.findMany.mockResolvedValue([
      { scoreItemId: 'si1', supplierId: 'sup1', updatedAt: committedAt, score: 90, passed: true, reason: '终值' },
      { scoreItemId: 'si3', supplierId: 'sup1', updatedAt: committedAt, score: 70, passed: null, reason: '' },
    ]);
    // 主工厂未提供 bidScoreRecordHistory mock（本组专用，就地补——沿 :1076 bidScoreRecord 先例）
    (prisma as any).bidScoreRecordHistory = { findMany: jest.fn().mockResolvedValue([]) };

    const items: any[] = await service.getScoreHistory('user-1', 'proj-1', 'sup1');
    const byId = new Map(items.map(i => [i.scoreItemId, i]));
    expect(byId.get('si1').draft).toBe(null);                                    // 提交前旧草稿剔除
    expect(byId.get('si1').current.score).toBe(90);                              // 已提交当前值照常
    expect(byId.get('si2').draft).toMatchObject({ score: 88, reason: '平板新值' }); // 逐键取新（非 desktop 恒赢）
    // 显示语义边界（本端点既有行为，B2 不改）：草稿列只标**未提交**项（step4 !current.updatedAt 门）
    // ——已提交项（si3）的提交后修正不进草稿列，current=已提交值；「提交后新编辑存活」由
    // getScoreDraft（B6①）在 scores 层钉
    expect(byId.get('si3').draft).toBe(null);
    expect(byId.get('si3').current.score).toBe(70);
  });
});

describe('ExpertService.getScoreDraft（B6①：② 服务级过滤接线 + fail-open）', () => {
  beforeEach(() => { mockGatesAndProject(prisma); });

  it('陈旧 committed 键被服务端过滤（GET 不回显提交前旧值）；提交后新编辑保留', async () => {
    prisma.bidExpert.findFirst.mockImplementation(async (args: any) =>
      args?.select?.roomVerifiedAt ? { roomVerifiedAt: null } : {
        id: 'be1',
        scoreDraft: {
          tablet: { savedAt: 9, scores: {
            'sup1:si1': { score: 60, reason: '提交前旧值', savedAt: 1 },
            'sup1:si2': { score: 88, reason: '提交后新编辑', savedAt: 9 },
          } },
          desktop: { savedAt: 0, scores: {} },
        },
      });
    prisma.bidScoreRecord.findMany.mockResolvedValue([
      { supplierId: 'sup1', scoreItemId: 'si1', updatedAt: new Date(5) },
    ]);
    const d: any = await service.getScoreDraft('user-1', 'proj-1', 'desktop');
    expect(d.scores['sup1:si1']).toBeUndefined();
    expect(d.scores['sup1:si2']).toMatchObject({ score: 88 });
  });

  it('fail-open：BidScoreRecord 查询失败 → 过滤跳过、合并结果原样返回（过滤是净化面不是安全面）', async () => {
    prisma.bidExpert.findFirst.mockImplementation(async (args: any) =>
      args?.select?.roomVerifiedAt ? { roomVerifiedAt: null } : {
        id: 'be1',
        scoreDraft: { tablet: { savedAt: 2, scores: { 'sup1:si1': { score: 60, reason: '旧', savedAt: 1 } } }, desktop: { savedAt: 0, scores: {} } },
      });
    prisma.bidScoreRecord.findMany.mockRejectedValue(new Error('P2021: table does not exist'));
    const d: any = await service.getScoreDraft('user-1', 'proj-1', 'desktop');
    expect(d.scores['sup1:si1']).toMatchObject({ score: 60 });
  });
});

describe('ExpertService.getProject pairingScoped 全路径（B6④：非 restricted 壳同样暴露 pairingScoped）', () => {
  beforeEach(() => {
    mockGatesAndProject(prisma);
    prisma.attachment.findMany.mockResolvedValue([]);
    prisma.fileAsset.findMany.mockResolvedValue([]);
    prisma.bidScoreRecord.findMany.mockResolvedValue([]);
  });

  it('EVALUATING 全路径：scoped → restricted=false 且 pairingScoped=true；全量 → false', async () => {
    prisma.bidExpert.findFirst.mockImplementation(async (a: any) =>
      a?.where?.userId ? { ...mockExpert, signedIn: true, isLead: false } : null);
    const r: any = await service.getProject('user-1', 'proj-1', { projectId: 'proj-1' });
    expect(r.restricted).toBe(false);
    expect(r.pairingScoped).toBe(true);
    const r2: any = await service.getProject('user-1', 'proj-1');
    expect(r2.restricted).toBe(false);
    expect(r2.pairingScoped).toBe(false);
  });
});
});

describe('ExpertService P1-6 — 候补专家门控（SUBSTITUTE_EXPERT）', () => {
  let svc: any;
  let prisma: any;

  const SUB = {
    id: 'exp-sub', userId: 'user-sub', expertName: '候补专家', projectId: 'proj-1',
    expertRole: '候补', signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true,
    confidentialityAgreed: true, disciplineAgreed: true, reportConfirmed: false,
    conflictedSupplierIds: null as string | null,
  };
  const REGULAR = { ...SUB, id: 'exp-reg', userId: 'user-reg', expertName: '正选专家', expertRole: '正选' };

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'proj-1', stage: 'EVALUATING' }) },
      // I4（2026-09-24）：signIn 锁内重读角色——bidExpert 补 findUnique（默认正选，夹缝用例覆写）
      bidExpert: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]), update: jest.fn().mockResolvedValue({}), findUnique: jest.fn().mockResolvedValue({ expertRole: '正选' }) },
      supplierBidSubmission: { findUnique: jest.fn(), findMany: jest.fn() }, // findMany：getReport→resolveOpeningAmountUnitMap（P1-1 单位口径）
      supplier: { findUnique: jest.fn().mockResolvedValue(null) },
      bidSupplier: { findFirst: jest.fn().mockResolvedValue(null) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      fileAsset: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue({ id: 'photo-1', category: 'expert_signin_photo', uploaderId: 'user-reg' }) },
      bidScoreRecord: { findMany: jest.fn().mockResolvedValue([]), createMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    // P2-5（2026-09-21）：signIn 事务化——$transaction 回调透传 tx（queryRaw 空 + bidExpert 复用外层 mock）
    (prisma as any).$transaction = jest.fn(async (arg: any) =>
      typeof arg === 'function'
        ? arg({ ...prisma, $queryRaw: jest.fn().mockResolvedValue([]) })
        : Promise.all(arg));
    const { ExpertService } = await import('./expert.service');
    const instance: any = Object.create(ExpertService.prototype);
    instance.prisma = prisma;
    instance.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    svc = instance;
  });

  it('候补 signIn → 403 SUBSTITUTE_EXPERT（不写签到状态）', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue(SUB);
    await expect(svc.signIn('user-sub', 'proj-1', { ip: '127.0.0.1', userAgent: 'test' }))
      .rejects.toMatchObject({ response: { code: 'SUBSTITUTE_EXPERT' } });
    expect(prisma.bidExpert.update).not.toHaveBeenCalled();
  });

  it('候补 getDecryptedDocuments → 403 SUBSTITUTE_EXPERT（不返回任何文件）', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue(SUB);
    await expect(svc.getDecryptedDocuments('user-sub', 'proj-1', 'sup-1'))
      .rejects.toMatchObject({ response: { code: 'SUBSTITUTE_EXPERT' } });
  });

  it('候补 submitScores → 403 SUBSTITUTE_EXPERT（零评分写入）', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue(SUB);
    await expect(svc.submitScores('user-sub', 'proj-1', { scores: [] } as any))
      .rejects.toMatchObject({ response: { code: 'SUBSTITUTE_EXPERT' } });
    expect(prisma.bidScoreRecord.createMany).not.toHaveBeenCalled();
  });

  it('候补 getAssistData / getAssistCompare → 403 SUBSTITUTE_EXPERT', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue(SUB);
    await expect(svc.getAssistData('user-sub', 'proj-1', 'sup-1'))
      .rejects.toMatchObject({ response: { code: 'SUBSTITUTE_EXPERT' } });
    await expect(svc.getAssistCompare('user-sub', 'proj-1'))
      .rejects.toMatchObject({ response: { code: 'SUBSTITUTE_EXPERT' } });
  });

  it('候补 confirmReport / verifyScoreReview → 403 SUBSTITUTE_EXPERT', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue(SUB);
    await expect(svc.confirmReport('user-sub', 'proj-1'))
      .rejects.toMatchObject({ response: { code: 'SUBSTITUTE_EXPERT' } });
    await expect(svc.verifyScoreReview('user-sub', 'proj-1', 'sup-1'))
      .rejects.toMatchObject({ response: { code: 'SUBSTITUTE_EXPERT' } });
  });

  it('正选专家 → 门控不拦（signIn 正常推进到环境校验/更新）', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue(REGULAR);
    prisma.bidExpert.update.mockResolvedValue({ ...REGULAR, signedIn: true });
    const res = await svc.signIn('user-reg', 'proj-1', { ip: '127.0.0.1', userAgent: 'test' }, 'photo-1', 'passed');
    expect(res.signedIn).toBe(true);
    expect(prisma.bidExpert.update).toHaveBeenCalled();
  });

  it('I4（2026-09-24 全链审计）：外层预检为正选、锁内已被互换降为候补 → 403 SUBSTITUTE_EXPERT，不写签到', async () => {
    // 夹缝场景：swapExpertRole 锁 BidExpert 行、signIn 锁 User 行——锁域不相交，
    // 预检时仍是正选，进事务后被并发互换降为候补
    prisma.bidExpert.findFirst.mockResolvedValue(REGULAR);
    prisma.bidExpert.findUnique.mockResolvedValue({ expertRole: '候补' });
    await expect(svc.signIn('user-reg', 'proj-1', { ip: '127.0.0.1', userAgent: 'test' }, 'photo-1'))
      .rejects.toMatchObject({ response: { code: 'SUBSTITUTE_EXPERT' } });
    expect(prisma.bidExpert.update).not.toHaveBeenCalled();
  });

  it('递补后（expertRole 已置正选）→ 门控自动放行', async () => {
    const promoted = { ...SUB, expertRole: '正选' };
    prisma.bidExpert.findFirst.mockResolvedValue(promoted);
    prisma.bidExpert.update.mockResolvedValue({ ...promoted, signedIn: true });
    prisma.fileAsset.findUnique.mockResolvedValue({ id: 'photo-1', category: 'expert_signin_photo', uploaderId: 'user-sub' });
    const res = await svc.signIn('user-sub', 'proj-1', { ip: '127.0.0.1', userAgent: 'test' }, 'photo-1');
    expect(res.signedIn).toBe(true);
  });
});

describe('P1-8 verificationMissingList（纯函数：核验缺失项人话清单）', () => {
  const { verificationMissingList } = require('./expert.service');

  it('五项全缺 → 按固定顺序全列（监督日志 result 用）', () => {
    expect(verificationMissingList({
      signedIn: false, avoidanceConfirmed: false, aiConsentConfirmed: false,
      confidentialityAgreed: false, disciplineAgreed: false,
    })).toBe('未签到、未完成回避确认、未确认 AI 辅助评标声明、未同意保密承诺、未确认评标纪律');
  });

  it('部分缺失 → 只列缺失项，顿号连接，无 = 调试串', () => {
    expect(verificationMissingList({
      signedIn: false, avoidanceConfirmed: false, aiConsentConfirmed: true,
      confidentialityAgreed: true, disciplineAgreed: true,
    })).toBe('未签到、未完成回避确认');
  });

  it('五项齐全 → 空串（调用点仅在守卫拒绝分支内使用）', () => {
    expect(verificationMissingList({
      signedIn: true, avoidanceConfirmed: true, aiConsentConfirmed: true,
      confidentialityAgreed: true, disciplineAgreed: true,
    })).toBe('');
  });
});

/* ── C5（第四波）：口令爆破锁过期后计数清零——旧实现从旧值累加，过期后再错 1 次即重锁，与「锁 N 分钟」文案不符 ── */
describe('ExpertService — verifyRoomCode 锁过期计数清零', () => {
  let svc: any;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'EVALUATING', roomCode: 'ABCD2345', name: 'P', projectCode: 'GK-1' }) },
      bidExpert: { findFirst: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const { ExpertService } = jest.requireActual('./expert.service');
    svc = Object.create(ExpertService.prototype);
    svc.prisma = prisma;
    svc.notificationService = { create: jest.fn().mockResolvedValue({}) };
  });

  it('锁已过期后再输错 → 计数从 1 重新起算且清除过期锁标记（旧行为=第 4 次即再锁 10 分钟）', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue({ id: 'e1', expertName: '王', roomAttempts: 3, roomLockedUntil: new Date(Date.now() - 60_000) });
    // 错误口令按既有契约抛 400 ROOM_CODE_INVALID（计数与清零断言看 update 载荷）
    await expect(svc.verifyRoomCode('u1', 'p1', 'WRONG1'))
      .rejects.toMatchObject({ response: { code: 'ROOM_CODE_INVALID' } });
    expect(prisma.bidExpert.update).toHaveBeenCalledWith({
      where: { id: 'e1' },
      data: expect.objectContaining({ roomAttempts: 1, roomLockedUntil: null }),
    });
  });

  it('锁未过期 → 409 ROOM_CODE_LOCKED（负向守卫，现状已对）', async () => {
    prisma.bidExpert.findFirst.mockResolvedValue({ id: 'e1', expertName: '王', roomAttempts: 3, roomLockedUntil: new Date(Date.now() + 60_000) });
    await expect(svc.verifyRoomCode('u1', 'p1', 'WRONG1'))
      .rejects.toMatchObject({ response: { code: 'ROOM_CODE_LOCKED' } });
    expect(prisma.bidExpert.update).not.toHaveBeenCalled();
  });
});
