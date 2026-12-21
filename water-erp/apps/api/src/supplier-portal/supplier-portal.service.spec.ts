import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import * as crypto from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { SupplierPortalService } from './supplier-portal.service';
import { SupplierQualificationClauseService } from './qualification-clause.service';
import { SupplierPortalController } from './supplier-portal.controller';
import { stripComments } from '../../test/helpers/strip-comments';
import { BidService } from '../bid/bid.service';
import { PrismaService } from '../prisma/prisma.service';
import { BidDocumentService } from '../announcement/bid-document.service';
import { SignatureService } from '../common/crypto/signature.service';
import { DualEnvelopeService } from '../common/crypto/dual-envelope.service';
import { BidBackupService } from '../bid-backup/bid-backup.service';
import { BidGateway } from '../bid/bid.gateway';
import { LlmService } from '../local-ai/llm.service';
import { NotificationService } from '../notification/notification.service';
import {
  canonicalEnvelopeHash,
  canonicalJson,
  computeFieldsCommit,
  computeV3FieldsCommit,
  randomHex,
  sha256Hex,
  signEnvelopeMsg,
  sm2EncryptHex,
  sm4Encrypt,
  wrapDekJson,
} from '@water-erp/ukey';
import type { DualEnvelope, SealedFields } from '@water-erp/ukey';
import { sealPii } from '../common/crypto/sm-field-crypto';
import { readAttachmentBuffer } from '../common/attachment-object-store';

jest.mock('../common/attachment-object-store', () => ({
  readAttachmentBuffer: jest.fn(),
  writeAttachmentCopy: jest.fn(),
  removeAttachmentCopy: jest.fn(),
}));

jest.mock('../announcement/bid-document.crypto', () => ({
  streamToBuffer: jest.fn().mockResolvedValue(Buffer.from('plaintext')),
  decryptBuffer: jest.fn(),
}));

jest.mock('../common/crypto/envelope-crypto', () => ({
  unwrapKey: jest.fn(),
  isWrappedKey: jest.fn(),
}));

jest.mock('../upload/minio.client', () => ({
  minioClient: {
    getObject: jest.fn().mockResolvedValue({}),
    putObject: jest.fn().mockResolvedValue({}),
    removeObject: jest.fn().mockResolvedValue({}),
  },
  MINIO_BUCKET: 'test-bucket',
}));

import { minioClient, MINIO_BUCKET } from '../upload/minio.client';
import { openField, sealField } from '../common/crypto/field-crypto';

// 双信封 v2 fixture：真实 SM2 密钥对（非被测代码自证循环），口径同 dual-envelope.service.spec.ts
const ukeySm2 = require('sm-crypto').sm2;

// 提交路径 pickBidSubmissionFields 会调 sealField(plain, process.env.KMS_SECRET!)。
// KMS_SECRET 在 jest 同进程可能被其他 spec(expert.service.spec 的招标文件解密测试)污染，
// 此处显式自洽设置，确保密封路径稳定可复现。
const TEST_KMS = 'test-kms-secret-from-supplier-portal-spec';
const ORIG_KMS = process.env.KMS_SECRET;
beforeAll(() => { process.env.KMS_SECRET = TEST_KMS; });
afterAll(() => { if (ORIG_KMS !== undefined) process.env.KMS_SECRET = ORIG_KMS; else delete process.env.KMS_SECRET; });

describe('SupplierPortalService', () => {
  let service: SupplierPortalService;
  let prisma: any;
  let signature: { verify: jest.Mock; isValidPublicKey: jest.Mock };
  let bidBackup: { stageBackup: jest.Mock; persistBackup: jest.Mock; isEnabled: jest.Mock };
  // REDIS_CLIENT mock——X.509 绑定轨 PoP（nonce 存取）与既有缓存用例共用
  let redis: any;
  // 2026-12-11 资格条款流：confirm-intent 硬闸取公告条款集的协作者——默认「公告未携带条款集」
  let clauseService: { resolveClauses: jest.Mock };

  const mockSupplier = {
    id: 'supplier-1',
    userId: 'user-1',
    name: '四川川水建设工程有限公司',
    creditCode: '91510000MA62K5XX0X',
    enterpriseType: '国有企业',
    legalPerson: '张明',
    legalPersonIdCard: '510101197501011234',
    registeredAddress: '成都市高新区天府大道北段1700号',
    businessScope: '水利水电工程施工',
    status: 'APPROVED',
    classificationId: 'cls-1',
    contacts: [{ name: '张经理', phone: '13800138001', isPrimary: true }],
    qualifications: [
      { type: '营业执照', name: '企业法人营业执照', validTo: new Date('2030-12-31'), status: '有效' },
      { type: '资质证书', name: '水利水电一级', validTo: new Date('2028-06-30'), status: '有效' },
    ],
  };

  beforeEach(async () => {
    prisma = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),

      supplier: { findUnique: jest.fn(), update: jest.fn() },
      // 公司隔离（2026-10-20）：默认归属 co-mine（APPROVED）——listBidProjects 解析归属公司集
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([{ companyId: 'co-mine' }]) },
      supplierCert: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
      // Task6（dual-v3 回执）：getReceiptPayloadFor 新增查表——版本快照默认查空=旧轨回退
      submissionVersion: { findUnique: jest.fn().mockResolvedValue(null) },
      caOperation: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn() },
      adminEncryptionCert: { findFirst: jest.fn() },
      bidProject: { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn(), groupBy: jest.fn() },
      supplierEvaluation: { count: jest.fn() },
      supplierBidSubmission: {
        count: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
        delete: jest.fn(),
      },
      bidSupplier: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
        updateMany: jest.fn(),
        create: jest.fn(),
        // A-109a 签到 quorum 闸门（getOpeningPackage/decryptUpload）默认放行：已签到且已递交 3 家
        count: jest.fn().mockResolvedValue(3),
      },
      bidOpeningRecord: { findFirst: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
      bidOpeningSession: { findUnique: jest.fn(), update: jest.fn() },
      fileAsset: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
      // 136j：getBidProject 邀请书 RSVP 回退分支查表
      invitationRsvp: { findFirst: jest.fn(), findMany: jest.fn() },
      bidSupervisionLog: { create: jest.fn() },
      supplierChangeRecord: { count: jest.fn() },
      supplierQualification: { count: jest.fn() },
      notification: { count: jest.fn() },
      user: { findUnique: jest.fn() },
      announcement: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      // PMI 桥接（resolveDisplayCode/listBidProjects 经 projectManagementItemId/projectCode 关联）
      projectManagementItem: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
      bidDocument: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      // 2026-11-12 意向确认（Task 2）：confirmBidIntent 闸门走 bidDocument.findFirst + supplierBidIntent.upsert；
      // Task 3 列表/详情富化另走 findMany（列表批量）/findUnique（详情，默认未确认）；
      // 取消意向（2026-12-11：开标前 24 小时前可取消）走 deleteMany——删行即恢复未确认
      supplierBidIntent: { upsert: jest.fn(), findFirst: jest.fn(), count: jest.fn(), findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), deleteMany: jest.fn() },
      // 2026-12-11 资格条款流：确认参与意向时的逐条勾选留痕（有意向且公告带条款集才写）
      supplierIntentClauseAck: { create: jest.fn().mockResolvedValue({}) },
    };
    // G3 兜底默认放行（投递时校验已发布招标公告）；个别用例可覆盖为 null 验证拦截
    prisma.announcement.findFirst.mockResolvedValue({ id: 'notice-1' });
    clauseService = { resolveClauses: jest.fn().mockResolvedValue(null) };

    // SignatureService mock（bindCert 公钥格式校验走 isValidPublicKey；默认 true，个别用例覆写 false）
    signature = { verify: jest.fn().mockReturnValue(true), isValidPublicKey: jest.fn().mockReturnValue(true) };
    // BidBackup mock 提升为共享变量——dual-v2 用例需断言 stageBackup/persistBackup 入参
    bidBackup = { stageBackup: jest.fn().mockResolvedValue(null), persistBackup: jest.fn(), isEnabled: jest.fn().mockReturnValue(true) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SupplierPortalService,
        { provide: PrismaService, useValue: prisma },
        { provide: BidDocumentService, useValue: { getForSupplier: jest.fn() } },
        { provide: SignatureService, useValue: signature },
        // 真 DualEnvelopeService（内部依赖上面 mock 的 SignatureService）——验签走真实 ukey SM2 链路
        { provide: DualEnvelopeService, useClass: DualEnvelopeService },
        { provide: BidBackupService, useValue: bidBackup },
        { provide: NotificationService, useValue: { sendToUser: jest.fn().mockResolvedValue({}), sendToRole: jest.fn() } },
        // SupplierPortalService 构造器 @Inject('REDIS_CLIENT')（口径同 verification.service.spec.ts）
        { provide: 'REDIS_CLIENT', useValue: (redis = { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue('OK'), del: jest.fn(), incr: jest.fn(), expire: jest.fn(), ttl: jest.fn() }) },
        // 构造器第 6 参（BidGateway 为 @Optional，无需提供；本 spec 不触达 LLM）
        { provide: LlmService, useValue: {} },
        // 终局即固化（A）：BidService 仅用 autoHandoverIfDone 钩子（no-op 桩，不触达真实移交）
        { provide: BidService, useValue: { autoHandoverIfDone: jest.fn().mockResolvedValue(undefined) } },
        // 2026-12-11 资格条款流：confirm-intent 硬闸的协作者（条款服务自己的用例在 qualification-clause.service.spec）
        { provide: SupplierQualificationClauseService, useValue: clauseService },
      ],
    }).compile();

    service = module.get<SupplierPortalService>(SupplierPortalService);
  });

  describe('getDashboardStats', () => {
    it('应返回供应商仪表盘统计（包含完整度评分）', async () => {
      prisma.supplier.findUnique.mockResolvedValue(mockSupplier);
      prisma.supplierEvaluation.count.mockResolvedValue(3);
      prisma.supplierBidSubmission.count.mockResolvedValue(2);
      prisma.supplierChangeRecord.count.mockResolvedValue(1);
      prisma.notification.count.mockResolvedValue(5);
      prisma.supplierQualification.count.mockResolvedValue(2);

      const result = await service.getDashboardStats('user-1');

      expect(result).toBeDefined();
      expect(result!.supplierStatus).toBe('APPROVED');
      expect(result!.evaluationCount).toBe(3);
      expect(result!.submissionCount).toBe(2);
      expect(result!.qualificationCount).toBe(2);
      expect(result!.pendingChanges).toBe(1);
      expect(result!.unreadNotifications).toBe(5);
      expect(result!.profileCompleteness).toBeDefined();
      expect(result!.profileCompleteness.score).toBeGreaterThanOrEqual(0);
      expect(result!.profileCompleteness.score).toBeLessThanOrEqual(100);
    });

    it('无供应商记录时应返回 null', async () => {
      prisma.supplier.findUnique.mockResolvedValue(null);

      const result = await service.getDashboardStats('nonexistent');

      expect(result).toBeNull();
    });

    it('资质齐全的供应商应有较高完整度', async () => {
      // 注册 2.0 口径（45/15/10/20/10）：mock 需覆盖 17 项基本资料 + 联系人(性别/身份证/主要) + 银行 + 资质(执照/其他/附件) + 业绩
      const fullSupplier = {
        ...mockSupplier,
        logoUrl: '/api/upload/files/logo-1',
        organizationCode: '91510100MA6CJK0001',
        country: '中国',
        region: '四川省/成都市',
        detailedAddress: '高新区天府大道 1 号',
        registeredCapital: '5000 万元',
        industry: '通用设备制造业',
        legalPersonPhone: '13800138000',
        companyEmail: 'hr@company.cn',
        companyWebsite: 'https://company.cn',
        contacts: [
          { name: '张经理', gender: '男', phone: '13800138001', idCard: '510101199001011234', isPrimary: true },
          { name: '王芳', gender: '女', phone: '13800138002', idCard: '510101199202021234', isPrimary: false },
        ],
        qualifications: [
          { type: '营业执照', name: '企业法人营业执照', fileUrl: '/f1', attachments: [{ name: '副本', url: '/f1b' }], validTo: new Date('2030-12-31'), status: '有效' },
          { type: '资质证书', name: '水利水电一级', fileUrl: '/f2', attachments: [{ name: '证书', url: '/f2b' }], validTo: new Date('2028-06-30'), status: '有效' },
        ],
        bankAccounts: [
          { accountName: '某公司', bankName: '中国银行', accountNo: '1234567890', isDefault: true },
        ],
        performances: [
          { projectName: '某水库工程', proofFiles: [{ name: '合同.pdf', url: '/p1' }] },
        ],
      };
      prisma.supplier.findUnique.mockResolvedValue(fullSupplier);
      prisma.supplierEvaluation.count.mockResolvedValue(0);
      prisma.supplierBidSubmission.count.mockResolvedValue(0);
      prisma.supplierChangeRecord.count.mockResolvedValue(0);
      prisma.notification.count.mockResolvedValue(0);

      const result = await service.getDashboardStats('user-1');

      // 新口径满分 100：45 + 15 + 10 + 20 + 10
      expect(result!.profileCompleteness.score).toBe(100);
      expect(result!.profileCompleteness.missing).toEqual([]);
    });

    it('缺少基本信息的供应商应有较低完整度并包含缺失项', async () => {
      const minimal = {
        id: 'supplier-2',
        userId: 'user-2',
        name: null,
        creditCode: null,
        enterpriseType: null,
        legalPerson: null,
        registeredAddress: null,
        businessScope: null,
        status: 'PENDING',
        classificationId: null,
        contacts: [],
        qualifications: [],
      };

      prisma.supplier.findUnique.mockResolvedValue(minimal);
      prisma.supplierEvaluation.count.mockResolvedValue(0);
      prisma.supplierBidSubmission.count.mockResolvedValue(0);
      prisma.supplierChangeRecord.count.mockResolvedValue(0);
      prisma.notification.count.mockResolvedValue(0);

      const result = await service.getDashboardStats('user-2');

      // 新口径：17 项基本资料全缺（45）+联系人(15)+银行(10)+资质(20)+业绩(10) 全失 → 0 分、缺失项 ≥ 10
      expect(result!.profileCompleteness.score).toBe(0);
      expect(result!.profileCompleteness.missing.length).toBeGreaterThanOrEqual(10);
    });
  });

  describe('submitBid', () => {
    it('rejects submission when project is not in SUBMIT stage', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED' });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'project-1', stage: 'OPENING',
        deadline: new Date(Date.now() + 3600_000),
      });
      await expect(service.submitBid('supplier-1', 'project-1', { bidPrice: '100' }))
        .rejects.toMatchObject({ response: { code: 'PROJECT_NOT_SUBMITTING' } });
    });

    it('rejects submission after deadline', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED' });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'project-1', stage: 'SUBMIT',
        deadline: new Date(Date.now() - 3600_000),
      });
      await expect(service.submitBid('supplier-1', 'project-1', { bidPrice: '100' }))
        .rejects.toMatchObject({ response: { code: 'DEADLINE_PASSED' } });
    });

    it('rejects non-APPROVED supplier', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-2', name: '待审供应商', status: 'PENDING' });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'project-1', stage: 'SUBMIT',
        deadline: new Date(Date.now() + 3600_000),
      });
      await expect(service.submitBid('supplier-2', 'project-1', { bidPrice: '100' }))
        .rejects.toMatchObject({ response: { code: 'NOT_APPROVED' } });
    });

    it('旧轨投递通道已关闭（SCCA v3 · 2026-10-14 裁定）：无 envelope → 400 LEGACY_TRACK_CLOSED 零落库', async () => {
      const plainAsset = { id: 'fa-dual-1', key: 'uploads/2026-08-20/dual/couter-technical.bin', originalName: 'technical.pdf', mimeType: 'application/pdf', size: 2048, sha256: 'r1'.padEnd(64, '0'), category: 'bid_document', uploaderId: 'supplier-1', clientEncrypted: false, encrypted: false, sealedPath: null };
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'project-1', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000) });
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', userId: 'supplier-1', status: 'APPROVED' });
      prisma.fileAsset.findMany.mockResolvedValue([plainAsset]);
      prisma.fileAsset.findUnique.mockResolvedValue(plainAsset);

      await expect(service.submitBid('supplier-1', 'project-1', {
        technicalFileAssetId: 'fa-dual-1', bidPrice: '100',
      } as any)).rejects.toMatchObject({ response: { code: 'LEGACY_TRACK_CLOSED' } });
      expect(prisma.supplierBidSubmission.create).not.toHaveBeenCalled();
      expect(prisma.supplierBidSubmission.update).not.toHaveBeenCalled();
    });



    it('放宽门控：DOWNLOAD 阶段但无公告 → 400 BID_NOTICE_REQUIRED（G3 兜底）', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED' });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'project-1', projectCode: 'BID-X', stage: 'DOWNLOAD',
        deadline: new Date(Date.now() + 3600_000),
      });
      prisma.announcement.findFirst.mockResolvedValue(null);

      await expect(service.submitBid('supplier-1', 'project-1', { bidPrice: '100' }))
        .rejects.toMatchObject({ response: { code: 'BID_NOTICE_REQUIRED' } });
    });

    it('放宽门控：OPENING 阶段 → 400 PROJECT_NOT_SUBMITTING', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED' });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'project-1', projectCode: 'BID-X', stage: 'OPENING',
        deadline: new Date(Date.now() + 3600_000),
      });

      await expect(service.submitBid('supplier-1', 'project-1', { bidPrice: '100' }))
        .rejects.toMatchObject({ response: { code: 'PROJECT_NOT_SUBMITTING' } });
    });


  });

  describe('submitBid file asset ownership', () => {
    beforeEach(() => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED', userId: 'user-1' });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'project-1', stage: 'SUBMIT',
        deadline: new Date(Date.now() + 3600_000),
      });
      prisma.supplierBidSubmission.create.mockResolvedValue({ id: 'sub-1', status: 'submitted' });
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      prisma.bidSupplier.create.mockResolvedValue({ id: 'bs-1' });
    });

    it('rejects file assets uploaded by another user', async () => {
      prisma.fileAsset.findMany.mockResolvedValue([
        { id: 'fa-1', uploaderId: 'user-OTHER', category: 'bid_document' },
      ]);

      await expect(service.submitBid('supplier-1', 'project-1', { technicalFileAssetId: 'fa-1' }))
        .rejects.toMatchObject({ response: { code: 'FILE_NOT_OWNED' } });
    });

    it('rejects file assets that are not bid_document category', async () => {
      prisma.fileAsset.findMany.mockResolvedValue([
        { id: 'fa-2', uploaderId: 'user-1', category: 'qualification' },
      ]);

      await expect(service.submitBid('supplier-1', 'project-1', { technicalFileAssetId: 'fa-2' }))
        .rejects.toMatchObject({ response: { code: 'INVALID_BID_FILE' } });
    });

    it('rejects when a referenced asset does not exist', async () => {
      prisma.fileAsset.findMany.mockResolvedValue([]);

      await expect(service.submitBid('supplier-1', 'project-1', { technicalFileAssetId: 'fa-missing' }))
        .rejects.toMatchObject({ response: { code: 'FILE_NOT_FOUND' } });
    });

  });

  describe('submitBid encryption', () => {
    const mockAsset = { id: 'fa-1', key: 'uploads/2026-01-01/file.pdf', mimeType: 'application/pdf', size: 1000, sha256: 'hash', category: 'bid_document', uploaderId: 'user-1' };

    beforeEach(() => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED', userId: 'user-1' });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'project-1', stage: 'SUBMIT',
        deadline: new Date(Date.now() + 3600_000),
      });
      prisma.fileAsset.findMany.mockResolvedValue([mockAsset]);
      prisma.fileAsset.findUnique.mockResolvedValue(mockAsset);
      prisma.fileAsset.update.mockResolvedValue(mockAsset);
      prisma.supplierBidSubmission.create.mockResolvedValue({ id: 'sub-1', status: 'submitted' });
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      prisma.bidSupplier.create.mockResolvedValue({ id: 'bs-1' });
      jest.clearAllMocks();
    });




    it('saveBidDraft 同样密封 bidPrice（v1: 前缀）', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
      prisma.supplierBidSubmission.create.mockResolvedValue({ id: 'sub-draft', status: 'draft' });

      await service.saveBidDraft('supplier-1', 'project-1', { bidPrice: '12345' });

      const call = (prisma.supplierBidSubmission.create as jest.Mock).mock.calls[0][0];
      expect(call.data.bidPrice).toMatch(/^v1:/);
      expect(openField(call.data.bidPrice, TEST_KMS)).toBe('12345');
    });

  });

  describe('opening confirmation', () => {
    const decryptedSupplier = {
      id: 'bs-1', supplierId: 'supplier-1', projectId: 'project-1',
      supplierName: '测试供应商', decryptStatus: 'SUCCESS',
    };
    const pendingRecord = {
      id: 'r-1', bidSupplierId: 'bs-1', supplierName: '测试供应商',
      amount: '980000', period: '120 日历天', qualityTarget: '合格',
      bondStatus: '已缴纳', decryptResult: 'SUCCESS',
      confirmStatus: '待供应商确认', confirmSignature: null, confirmSignedAt: null,
    };
    const boundSupplierKey = { sm2PublicKey: '04' + 'ab'.repeat(64) }; // 旧列口径（存量回执复验回退用）
    // D5 口径统一（2026-09-17）：confirmOpening 验签公钥=本供应商唯一 ACTIVE SupplierCert
    const activeCert = { id: 'cert-1', supplierId: 'supplier-1', certSn: 'SN-ACTIVE', publicKey: '04' + 'ab'.repeat(64), bindingStatus: 'ACTIVE' };

    it('confirmOpening marks record and BidSupplier as confirmed', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue(pendingRecord);
      prisma.supplierCert.findFirst.mockResolvedValue(activeCert);
      prisma.bidOpeningRecord.updateMany.mockResolvedValue({ count: 1 });
      prisma.bidSupplier.update.mockResolvedValue(decryptedSupplier);
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));

      const result = await service.confirmOpening('supplier-1', 'project-1', 'sig-hex');

      expect(result.success).toBe(true);
      // A-114：状态与签名在同一事务里落库（三写之一：记录态+签名）
      expect(prisma.bidOpeningRecord.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            confirmStatus: '供应商已确认',
            confirmSignature: expect.objectContaining({
              payload: expect.objectContaining({ purpose: 'confirm' }),
              signature: 'sig-hex', algorithm: 'SM2/SM3',
            }),
            confirmSignedAt: expect.any(Date),
          }),
        }),
      );
      expect(prisma.bidSupplier.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ confirmStatus: 'CONFIRMED' }) }),
      );
      // 三写之二：监督日志 action 升级为电子签名口径
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ action: '确认唱标信息（电子签名）' }) }),
      );
      expect(signature.verify).toHaveBeenCalledWith(expect.any(String), 'sig-hex', activeCert.publicKey);
    });

    it('confirmOpening rejects when supplier not decrypted', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue({ ...decryptedSupplier, decryptStatus: 'PENDING' });

      await expect(service.confirmOpening('supplier-1', 'project-1', 'sig-hex'))
        .rejects.toMatchObject({ response: { code: 'NOT_DECRYPTED' } });
    });

    it('disputeOpening marks record disputed with reason and BidSupplier DISPUTED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({ id: 'r-1', confirmStatus: '待供应商确认' });
      prisma.bidOpeningRecord.updateMany.mockResolvedValue({ count: 1 });
      prisma.bidSupplier.update.mockResolvedValue(decryptedSupplier);
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.bidOpeningSession.findUnique = jest.fn().mockResolvedValue(null);
      prisma.bidOpeningSession.update = jest.fn().mockResolvedValue({});
      prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));

      const result = await service.disputeOpening('supplier-1', 'project-1', '报价与提交不一致');

      expect(result.success).toBe(true);
      expect(prisma.bidOpeningRecord.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ confirmStatus: '供应商提出异议', objectionReason: '报价与提交不一致' }) }),
      );
      expect(prisma.bidSupplier.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ confirmStatus: 'DISPUTED' }) }),
      );
    });

    it('disputeOpening requires a reason', async () => {
      await expect(service.disputeOpening('supplier-1', 'project-1', ''))
        .rejects.toMatchObject({ response: { code: 'MISSING_REASON' } });
    });

    // Wave 5-1：「待确认」为旧值（种子/历史数据），与「待供应商确认」同为可操作态
    it('confirmOpening 兼容旧值「待确认」态记录 → 正常确认', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({ ...pendingRecord, confirmStatus: '待确认' });
      prisma.supplierCert.findFirst.mockResolvedValue(activeCert);
      prisma.bidOpeningRecord.updateMany.mockResolvedValue({ count: 1 });
      prisma.bidSupplier.update.mockResolvedValue(decryptedSupplier);
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));

      await expect(service.confirmOpening('supplier-1', 'project-1', 'sig-hex')).resolves.toMatchObject({ success: true });
    });

    // ── A-114：签名通道 ──

    it('A-114 签名验证失败 → 400 OPENING_CONFIRM_SIGNATURE_INVALID（不写库）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue(pendingRecord);
      prisma.supplierCert.findFirst.mockResolvedValue(activeCert);
      signature.verify.mockReturnValueOnce(false);

      await expect(service.confirmOpening('supplier-1', 'project-1', 'bad-sig'))
        .rejects.toMatchObject({ response: { code: 'OPENING_CONFIRM_SIGNATURE_INVALID' } });
      expect(prisma.bidOpeningRecord.updateMany).not.toHaveBeenCalled();
      expect(prisma.bidOpeningRecord.update).not.toHaveBeenCalled();
      expect(prisma.bidSupplier.update).not.toHaveBeenCalled();
    });

    it('A-114 供应商未绑定 SM2 公钥 → 400 SM2_PUBLIC_KEY_MISSING', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue(pendingRecord);
      prisma.supplierCert.findFirst.mockResolvedValue(null); // 无 ACTIVE 绑定证书（D5：不再读旧列）

      await expect(service.confirmOpening('supplier-1', 'project-1', 'sig-hex'))
        .rejects.toMatchObject({ response: { code: 'SM2_PUBLIC_KEY_MISSING' } });
    });

    it('A-114 已确认未签名 → 补签成功：唯一键 update 仅回填签名，不改状态/不触发 WS 侧效', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({ ...pendingRecord, confirmStatus: '供应商已确认', confirmedAt: new Date() });
      prisma.supplierCert.findFirst.mockResolvedValue(activeCert);
      prisma.bidOpeningRecord.update.mockResolvedValue({ id: 'r-1' });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.confirmOpening('supplier-1', 'project-1', 'sig-hex');

      expect(result).toMatchObject({ success: true, alreadySigned: false });
      // 不进状态机：不走 updateMany（记录态）、不动 bidSupplier
      expect(prisma.bidOpeningRecord.updateMany).not.toHaveBeenCalled();
      expect(prisma.bidSupplier.update).not.toHaveBeenCalled();
      // 唯一键定点回填：只写签名两列
      expect(prisma.bidOpeningRecord.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { projectId_bidSupplierId: { projectId: 'project-1', bidSupplierId: 'bs-1' } },
          data: {
            confirmSignature: expect.objectContaining({
              payload: expect.objectContaining({ purpose: 'resign' }),
              signature: 'sig-hex', algorithm: 'SM2/SM3',
            }),
            confirmSignedAt: expect.any(Date),
          },
        }),
      );
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ action: '补签开标确认电子签名' }) }),
      );
    });

    it('A-114 补签幂等：已签名记录再签 → alreadySigned 且不写库不验签', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({
        ...pendingRecord, confirmStatus: '供应商已确认',
        confirmSignature: { payload: {}, signature: 'old', algorithm: 'SM2/SM3', verifiedAt: 'x' },
        confirmSignedAt: new Date(),
      });
      prisma.supplierCert.findFirst.mockResolvedValue(activeCert);

      const result = await service.confirmOpening('supplier-1', 'project-1', 'any-sig');

      expect(result).toMatchObject({ success: true, alreadySigned: true });
      expect(signature.verify).not.toHaveBeenCalled();
      expect(prisma.bidOpeningRecord.update).not.toHaveBeenCalled();
      expect(prisma.bidOpeningRecord.updateMany).not.toHaveBeenCalled();
      expect(prisma.bidSupervisionLog.create).not.toHaveBeenCalled();
    });

    // Wave 5-1：API 状态门（与 host 侧 R7/I1 对称；UI 已门控，此为直调防线）
    it.each([
      ['异议已处理-退回'], // EXCEPTION 供应商被主持人退回后的记录态——confirm 不得翻回 CONFIRMED 让其逃脱
      ['供应商提出异议'],
      ['异议已处理-确认'],
    ])('confirmOpening 状态门：%s 态记录确认 → 400 RECORD_NOT_CONFIRMABLE', async (confirmStatus) => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({ ...pendingRecord, confirmStatus });
      prisma.supplierCert.findFirst.mockResolvedValue(activeCert);

      await expect(service.confirmOpening('supplier-1', 'project-1', 'sig-hex'))
        .rejects.toMatchObject({ response: { code: 'RECORD_NOT_CONFIRMABLE' } });
      expect(prisma.bidOpeningRecord.updateMany).not.toHaveBeenCalled();
      expect(prisma.bidSupplier.update).not.toHaveBeenCalled();
    });

    it('confirmOpening 状态门：已确认且已签名 → POST 幂等 alreadySigned（无补签空间不写库）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({
        ...pendingRecord, confirmStatus: '供应商已确认',
        confirmSignature: { payload: {}, signature: 'old', algorithm: 'SM2/SM3', verifiedAt: 'x' },
      });
      prisma.supplierCert.findFirst.mockResolvedValue(activeCert);

      // 已签名 → 补签幂等短路（对应 payload 端点该态 400，POST 侧幂等返回）
      await expect(service.confirmOpening('supplier-1', 'project-1', 'sig-hex'))
        .resolves.toMatchObject({ success: true, alreadySigned: true });
      expect(prisma.bidOpeningRecord.updateMany).not.toHaveBeenCalled();
      expect(prisma.bidOpeningRecord.update).not.toHaveBeenCalled();
    });

    it('confirmOpening 状态门：开标记录不存在 → 400 RECORD_NOT_CONFIRMABLE', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue(null);

      await expect(service.confirmOpening('supplier-1', 'project-1', 'sig-hex'))
        .rejects.toMatchObject({ response: { code: 'RECORD_NOT_CONFIRMABLE' } });
      expect(prisma.bidSupplier.update).not.toHaveBeenCalled();
    });

    // ── A-114：待签负载端点 ──

    it('getOpeningConfirmPayload：待确认记录 → purpose=confirm 的 canonical + payload 对象', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue(pendingRecord);
      prisma.supplierCert.findFirst.mockResolvedValue(activeCert);
      // 轨道分派：dual-v3 行才返 v2（金额出签）——legacy/dual-v2 行返 v1 历史证据格式
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ envelopeVersion: 'dual-v3' });

      const result = await service.getOpeningConfirmPayload('supplier-1', 'project-1');

      // Task7（dual-v3）：canonical v2——金额明文出签，改由 openingRecordHash 钉内容
      expect(result.canonical).toContain('"purpose":"confirm"');
      // 金额不出 canonical 字符串——明文在 recordSnapshot（出签快照），由 openingRecordHash 钉内容
      expect(result.payload).toMatchObject({ version: 2, purpose: 'confirm', recordId: 'r-1' });
      expect(result.openingRecordHash).toHaveLength(64);
      expect(result.recordSnapshot).toMatchObject({ amount: '980000', amountUnit: null });
    });

    it('getOpeningConfirmPayload：已确认未签名 → purpose=resign（补签入口）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({ ...pendingRecord, confirmStatus: '供应商已确认' });
      prisma.supplierCert.findFirst.mockResolvedValue(activeCert);

      const result = await service.getOpeningConfirmPayload('supplier-1', 'project-1');

      expect(result.canonical).toContain('"purpose":"resign"');
    });

    it('getOpeningConfirmPayload：已确认且已签名 → 400 RECORD_NOT_CONFIRMABLE', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({
        ...pendingRecord, confirmStatus: '供应商已确认',
        confirmSignature: { payload: {}, signature: 'old', algorithm: 'SM2/SM3', verifiedAt: 'x' },
      });
      prisma.supplierCert.findFirst.mockResolvedValue(activeCert);

      await expect(service.getOpeningConfirmPayload('supplier-1', 'project-1'))
        .rejects.toMatchObject({ response: { code: 'RECORD_NOT_CONFIRMABLE' } });
    });

    it.each([
      ['异议已处理-退回'], // R7 闭环：退回后不可再异议（走线下/书面渠道）
      ['供应商已确认'],
      ['异议已处理-确认'],
    ])('disputeOpening 状态门：%s 态记录异议 → 400 RECORD_NOT_DISPUTABLE', async (confirmStatus) => {
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidSupplier.findFirst.mockResolvedValue(decryptedSupplier);
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({ id: 'r-1', confirmStatus });

      await expect(service.disputeOpening('supplier-1', 'project-1', '报价有误'))
        .rejects.toMatchObject({ response: { code: 'RECORD_NOT_DISPUTABLE' } });
      expect(prisma.bidOpeningRecord.updateMany).not.toHaveBeenCalled();
      expect(prisma.bidSupplier.update).not.toHaveBeenCalled();
    });
  });

  describe('getMyOpeningRecord（投递原值回显）', () => {
    it('返回唱标记录 + 本人投递原值（报价解封 + mismatch 标志）', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({
        id: 'r-1', amount: '980000', period: '120 日历天', qualityTarget: '合格', confirmStatus: '待供应商确认',
      });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        bidPrice: sealField('950000', process.env.KMS_SECRET!), deliveryPeriod: '120 日历天', qualityCommitment: '合格',
      });

      const result = await service.getMyOpeningRecord('supplier-1', 'project-1');

      expect(result).toMatchObject({ id: 'r-1', amount: '980000', confirmStatus: '待供应商确认' });
      expect(result!.submitted).toMatchObject({
        bidPrice: '950000', deliveryPeriod: '120 日历天', qualityCommitment: '合格',
        priceMismatch: true, periodMismatch: false,
      });
      // 双方均为元时归一值即原值（供前端显示「N 元」，与唱标总表单位统一）
      expect(result!.submitted!.bidPriceInYuan).toBe(950000);
    });

    it('投递价为万元时归一为元（151.2 万 → 1512000，与唱标总表单位统一）', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({
        id: 'r-1', amount: '1488000', period: '120 日历天', qualityTarget: '合格', confirmStatus: '待供应商确认',
      });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        bidPrice: sealField('151.2', process.env.KMS_SECRET!), deliveryPeriod: '120 日历天', qualityCommitment: '合格',
      });

      const result = await service.getMyOpeningRecord('supplier-1', 'project-1');

      expect(result!.submitted).toMatchObject({ bidPrice: '151.2', bidPriceInYuan: 1512000, priceMismatch: true });
    });

    it('未唱标时仍返回本人投递原值（不暴露他人数据）', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
      prisma.bidOpeningRecord.findFirst.mockResolvedValue(null);
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        bidPrice: null, deliveryPeriod: '90 日历天', qualityCommitment: null,
      });

      const result = await service.getMyOpeningRecord('supplier-1', 'project-1');

      expect(result).toBeTruthy();
      expect(result!.submitted).toMatchObject({
        bidPrice: null, deliveryPeriod: '90 日历天', priceMismatch: false, periodMismatch: false,
      });
      // 未唱标无锚点：归一值为 null（前端回落原值 + 投递表单单位）
      expect(result!.submitted!.bidPriceInYuan).toBeNull();
    });

    it('dual-v2：decryptedPrice 回显投递原值 + amountUnit=万元（bidPrice 旧列恒 null 勿读）', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({
        id: 'r-1', bidSupplierId: 'bs-1', amount: '153.95', period: '150 日历天', qualityTarget: '合格', confirmStatus: '待供应商确认',
      });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        bidPrice: null, decryptedPrice: '153.95', envelopeVersion: 'dual-v2',
        deliveryPeriod: '150 日历天', qualityCommitment: '合格',
      });
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'bs-1', supplierId: 'supplier-1' }]);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 'supplier-1', envelopeVersion: 'dual-v2' }]);

      const result = await service.getMyOpeningRecord('supplier-1', 'project-1');

      // 唱标金额单位标记（前端「153.95 万元」而非「153.95 元」）
      expect(result!.amountUnit).toBe('万元');
      // 投递原值取 dual-v2 decryptedPrice（新轨 bidPrice 列恒 null）
      expect(result!.submitted).toMatchObject({
        bidPrice: '153.95', bidPriceUnit: '万元', bidPriceInYuan: 1_539_500,
        priceMismatch: false, periodMismatch: false,
      });
    });

    it('dual-v2：唱标与投递同为万元口径比对（153.95 vs 154 ≠ 误报 mismatch）', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
      prisma.bidOpeningRecord.findFirst.mockResolvedValue({
        id: 'r-1', bidSupplierId: 'bs-1', amount: '153.95', period: '150 日历天', qualityTarget: '合格', confirmStatus: '待供应商确认',
      });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        bidPrice: null, decryptedPrice: '148.5', envelopeVersion: 'dual-v2',
        deliveryPeriod: '150 日历天', qualityCommitment: null,
      });
      prisma.bidSupplier.findMany.mockResolvedValue([{ id: 'bs-1', supplierId: 'supplier-1' }]);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 'supplier-1', envelopeVersion: 'dual-v2' }]);

      const result = await service.getMyOpeningRecord('supplier-1', 'project-1');

      // 同为万元换算到元后比对：153.95 万元 vs 148.5 万元 → 真实不一致
      expect(result!.submitted!.priceMismatch).toBe(true);
    });

    it('非本项目投标人 → null（与现状一致）', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      await expect(service.getMyOpeningRecord('supplier-1', 'project-1')).resolves.toBeNull();
    });
  });

  describe('saveBidDraft', () => {
    it('rejects draft save for non-APPROVED suppliers', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-2', name: '待审供应商', status: 'PENDING' });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'project-1', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000),
      });

      await expect(service.saveBidDraft('supplier-2', 'project-1', { bidPrice: '100' }))
        .rejects.toMatchObject({ response: { code: 'NOT_APPROVED' } });
    });

    it('rejects draft save after project leaves draftable stages', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED' });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'project-1', stage: 'OPENING', deadline: new Date(Date.now() + 3600_000),
      });

      await expect(service.saveBidDraft('supplier-1', 'project-1', { bidPrice: '100' }))
        .rejects.toMatchObject({ response: { code: 'PROJECT_NOT_DRAFTABLE' } });
    });

    // 以下三条走真实闸门（意向 → 可保存 → 文件归属）后落在「投递行状态」分支上。
    // 已撤回的行不给存草稿（2026-12-02 用户裁定）：撤回后改完直接重新投递。
    // 此前已撤回与已递交共用「标书已递交…（如需修改请先撤回）」——撤回过的人照着提示
    // 再去撤一次，无路可走。两种状态的提示要分开说。
    const passGates = () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED', userId: 'user-1' });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'project-1', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000),
      });
    };
    const catchRejection = async (run: () => Promise<unknown>) => {
      try { await run(); } catch (e) { return e as any; }
      throw new Error('应当被拒绝，却保存成功了');
    };

    it('已撤回 → 400 WITHDRAWN_NOT_DRAFT：说清不能另存草稿、改完直接重新提交，不再让人先撤回，也不写投递行', async () => {
      passGates();
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub1', status: 'withdrawn' });

      const caught = await catchRejection(() => service.saveBidDraft('supplier-1', 'project-1', { bidPrice: '100' }));

      expect(caught).toBeInstanceOf(BadRequestException);
      const body = caught.getResponse() as any;
      expect(body.code).toBe('WITHDRAWN_NOT_DRAFT');
      // 这句按 2026-12-02 用户裁定与「已递交」分开说，意思与提交页的提示条一致（页面上说「撤回后重新投递」，
      // 两句不要求逐字相同）；点过来的人刚试着存草稿，先说为什么不行。
      // 用词随术语基线（2026-12-11）：界面不写「投标文件」，拿不到采购方式时用通称「投递文件」
      expect(body.error).toBe('投递文件已撤回，不能另存草稿；修改后请直接重新投递');
      expect(prisma.supplierBidSubmission.update).not.toHaveBeenCalled();
      expect(prisma.supplierBidSubmission.create).not.toHaveBeenCalled();
    });

    it('已投递 → 400 NOT_DRAFT（与已撤回分得开）', async () => {
      passGates();
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub1', status: 'submitted' });

      const caught = await catchRejection(() => service.saveBidDraft('supplier-1', 'project-1', { bidPrice: '100' }));

      expect(caught).toBeInstanceOf(BadRequestException);
      const body = caught.getResponse() as any;
      expect(body.code).toBe('NOT_DRAFT');
      expect(body.error).toBe('投递后不可再保存草稿（如需修改请先撤回）');
      expect(prisma.supplierBidSubmission.update).not.toHaveBeenCalled();
      expect(prisma.supplierBidSubmission.create).not.toHaveBeenCalled();
    });

    it('草稿 → 照常保存：只更新这一行的文字，不改状态、不新建行、不落信封', async () => {
      passGates();
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub1', status: 'draft' });
      prisma.supplierBidSubmission.update.mockResolvedValue({ id: 'sub1', status: 'draft' });

      // 带着信封来存草稿：草稿端点不落信封（验签是正式提交专属）。不带的话下面「信封为空」的断言恒真、等于没断
      await service.saveBidDraft('supplier-1', 'project-1', {
        deliveryPeriod: '120 日历天', qualityCommitment: '合格', envelope: { version: 'dual-v3' } as any,
      });

      expect(prisma.supplierBidSubmission.update).toHaveBeenCalledTimes(1);
      const arg = prisma.supplierBidSubmission.update.mock.calls[0][0];
      expect(arg.where).toEqual({ id: 'sub1' });
      expect(arg.data).toMatchObject({ deliveryPeriod: '120 日历天', qualityCommitment: '合格' });
      expect(arg.data).not.toHaveProperty('status');
      expect(arg.data.envelope).toBeUndefined();
      expect(arg.data.envelopeVersion).toBeUndefined();
      expect(prisma.supplierBidSubmission.create).not.toHaveBeenCalled();
    });
  });

  describe('deleteBidDraft（A-88）', () => {
    // 截止/阶段闸门与保存草稿同源（assertCanSaveBidDraft）——此处 mock 放行，聚焦删除分支；
    // 闸门复用本身由成功用例的 assertSpy 断言兜底（日后误删 gate 调用会红）
    let assertSpy: jest.SpyInstance;
    beforeEach(() => {
      assertSpy = jest.spyOn(service as any, 'assertCanSaveBidDraft').mockResolvedValue({});
    });

    it('draft 草稿 → 删除成功（闸门与保存草稿同源真被调用）', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub1', status: 'draft' });
      prisma.supplierBidSubmission.delete.mockResolvedValue({ id: 'sub1' });
      await expect(service.deleteBidDraft('sup1', 'proj1')).resolves.toEqual({ deleted: true });
      expect(prisma.supplierBidSubmission.delete).toHaveBeenCalledWith({ where: { id: 'sub1' } });
      expect(assertSpy).toHaveBeenCalledWith('sup1', 'proj1');
    });
    it('不存在 → 400 DRAFT_NOT_FOUND', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
      let caught: any;
      try { await service.deleteBidDraft('sup1', 'proj1'); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(BadRequestException);
      expect((caught.getResponse() as any).code).toBe('DRAFT_NOT_FOUND');
    });
    it('已提交 → 400 DRAFT_NOT_DELETABLE（须走撤回）', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub1', status: 'submitted' });
      let caught: any;
      try { await service.deleteBidDraft('sup1', 'proj1'); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(BadRequestException);
      expect((caught.getResponse() as any).code).toBe('DRAFT_NOT_DELETABLE');
      expect((caught.getResponse() as any).error).toBe('投递后不可删除，请先撤回');
      expect(prisma.supplierBidSubmission.delete).not.toHaveBeenCalled();
    });
    it('已撤回 → 400 DRAFT_NOT_DELETABLE：提示按「已撤回」说（不再说「请使用撤回」），不删行', async () => {
      // 已撤回的行留着上一版的版本快照（整行删会连带删掉）——不可删除，只是把话说对
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub1', status: 'withdrawn' });
      let caught: any;
      try { await service.deleteBidDraft('sup1', 'proj1'); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(BadRequestException);
      const body = caught.getResponse() as any;
      expect(body.code).toBe('DRAFT_NOT_DELETABLE');
      expect(body.error).toBe('已撤回的投递文件不可删除');
      expect(prisma.supplierBidSubmission.delete).not.toHaveBeenCalled();
    });
  });

  describe('withdrawSubmission', () => {
    it('syncs linked BidSupplier status when a submitted bid is withdrawn in SUBMIT stage', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        id: 'sub-1', supplierId: 'supplier-1', projectId: 'project-1', status: 'submitted',
      });
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'project-1', stage: 'SUBMIT', name: '测试项目', deadline: new Date(Date.now() + 3600_000) });
      prisma.supplierBidSubmission.update.mockResolvedValue({
        id: 'sub-1', supplierId: 'supplier-1', projectId: 'project-1', status: 'withdrawn',
      });
      prisma.bidSupplier.updateMany.mockResolvedValue({ count: 1 });
      prisma.bidSupervisionLog.create.mockResolvedValue({});
      prisma.$transaction = jest.fn(async (callback: any) => callback(prisma));

      const result = await service.withdrawSubmission('supplier-1', 'sub-1');

      expect(result.status).toBe('withdrawn');
      expect(prisma.bidSupplier.updateMany).toHaveBeenCalledWith({
        where: { projectId: 'project-1', supplierId: 'supplier-1' },
        data: { submitStatus: '已撤回', encryptStatus: '已撤回' },
      });
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ action: '撤回投标', projectId: 'project-1' }),
        }),
      );
    });

    it('rejects withdrawal once project is OPENING or later', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        id: 'sub-1', supplierId: 'supplier-1', projectId: 'project-1', status: 'submitted',
      });
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'project-1', stage: 'OPENING', name: '测试项目', deadline: new Date(Date.now() + 3600_000) });

      await expect(service.withdrawSubmission('supplier-1', 'sub-1'))
        .rejects.toMatchObject({ response: { code: 'PROJECT_ALREADY_OPENING' } });
    });

    it('P1-2：投标截止后（stage 仍 SUBMIT）禁止撤回——DEADLINE_PASSED', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        id: 'sub-1', supplierId: 'supplier-1', projectId: 'project-1', status: 'submitted',
      });
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'project-1', stage: 'SUBMIT', name: '测试项目', deadline: new Date(Date.now() - 60_000) });

      await expect(service.withdrawSubmission('supplier-1', 'sub-1'))
        .rejects.toMatchObject({ response: { code: 'DEADLINE_PASSED' } });
    });
  });

  describe('listBidProjects', () => {
    it('D5（A-215）黑名单主体：列表空 + blacklisted 标记（展示层过滤）', async () => {
      prisma.supplier.findUnique.mockResolvedValueOnce({ status: 'BLACKLIST' });
      const result = await service.listBidProjects(1, 20, {}, 'sup-1');
      expect(result.items).toHaveLength(0);
      expect(result.blacklisted).toBe(true);
      expect(prisma.bidProject.findMany).not.toHaveBeenCalled();
    });

    it('D5 正常主体：不走黑名单短路', async () => {
      prisma.supplier.findUnique.mockResolvedValueOnce({ status: 'APPROVED' });
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.bidDocument.findMany.mockResolvedValue([]);
      prisma.announcement.findMany.mockResolvedValue([]);
      prisma.projectManagementItem.findMany.mockResolvedValue([]);
      prisma.bidProject.count.mockResolvedValue(1);
      prisma.bidProject.findMany.mockResolvedValue([{ id: 'p1', name: '项目一', stage: 'SUBMIT' }]);
      prisma.bidProject.groupBy.mockResolvedValue([]);
      const result = await service.listBidProjects(1, 20, {}, 'sup-1');
      // 无受邀/无公开可见集 → 0 项属正常；关键是未走黑名单短路（查询执行了、无 blacklisted 标记）
      expect(result.blacklisted).toBeUndefined();
      expect(prisma.supplier.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'sup-1' } }),
      );
    });

    it('公司隔离（2026-10-20）：受邀明细与公开分支收口查询均带 companyId in 归属集', async () => {
      prisma.supplier.findUnique.mockResolvedValueOnce({ status: 'APPROVED' });
      prisma.bidSupplier.findMany.mockResolvedValue([{ projectId: 'bp-inv' }]);
      prisma.bidDocument.findMany.mockResolvedValue([{ bidProjectId: 'bp-doc' }]);
      prisma.announcement.findMany.mockResolvedValue([]);
      prisma.projectManagementItem.findMany.mockResolvedValue([]);
      const queries: any[] = [];
      prisma.bidProject.findMany.mockImplementation(async ({ where }: any) => {
        queries.push(where);
        if (where?.id?.in?.includes('bp-inv')) return [{ id: 'bp-inv', procurementMethod: '邀请招标', projectManagementItemId: null, projectCode: 'BID-INV' }];
        if (where?.id?.in?.includes('bp-doc')) return [{ id: 'bp-doc', procurementMethod: '询比采购' }];
        if (where?.OR) return [{ id: 'bp-inv', projectCode: 'X', name: 'N', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000), openTime: new Date(), createdAt: new Date() }];
        return [];
      });
      prisma.bidProject.count.mockResolvedValue(1);
      prisma.bidProject.groupBy.mockResolvedValue([]);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([]);

      await service.listBidProjects(1, 20, {}, 'sup-1');

      // 受邀分支：明细查询带公司闸（不允许跨公司邀请→存量越界邀请亦不可见）
      const invitedQuery = queries.find(w => w?.id?.in?.includes('bp-inv'));
      expect(invitedQuery.companyId).toEqual({ in: ['co-mine'] });
      // 公开分支：公告桥接∪OPEN 文档统一收口过滤
      const openScopeQuery = queries.find(w => w?.id?.in?.includes('bp-doc'));
      expect(openScopeQuery.companyId).toEqual({ in: ['co-mine'] });
    });

    it('公司隔离：无 APPROVED 归属 → 公开/受邀分支皆空', async () => {
      prisma.supplier.findUnique.mockResolvedValueOnce({ status: 'APPROVED' });
      prisma.supplierCompanyLink.findMany.mockResolvedValueOnce([]);
      prisma.bidSupplier.findMany.mockResolvedValue([{ projectId: 'bp-inv' }]);
      prisma.bidDocument.findMany.mockResolvedValue([{ bidProjectId: 'bp-doc' }]);
      prisma.announcement.findMany.mockResolvedValue([]);
      prisma.projectManagementItem.findMany.mockResolvedValue([]);
      prisma.bidProject.findMany.mockResolvedValue([]);
      prisma.bidProject.count.mockResolvedValue(0);

      const result = await service.listBidProjects(1, 20, {}, 'sup-1');
      expect(result.items).toHaveLength(0);
      expect(result.total).toBe(0);
    });

    it('公司隔离读闸（2026-10-21 边界闭环）：他司项目按 id 直取 → 403；本库/受邀/投递过/无归属放行', async () => {
      const proj = { id: 'p1', name: '项目一', stage: 'SUBMIT', isExtractionOnly: false, companyId: 'co-other', clarifications: [] };
      prisma.bidProject.findUnique.mockResolvedValue(proj);
      prisma.supplierCompanyLink.findMany.mockResolvedValueOnce([]);
      await expect(service.getBidProject('p1', 'sup-1')).rejects.toMatchObject({ response: { code: 'COMPANY_SCOPE_FORBIDDEN' } });

      // 本库公司 → 放行
      prisma.supplierCompanyLink.findMany.mockResolvedValueOnce([{ companyId: 'co-mine' }]);
      await expect(service.getBidProject('p1', 'sup-1')).resolves.toBeTruthy();

      // 他司但受邀（存量跨公司邀请）→ 放行（受邀即授权）
      prisma.supplierCompanyLink.findMany.mockResolvedValueOnce([]);
      prisma.bidSupplier.findFirst.mockResolvedValueOnce({ id: 'bs1' });
      await expect(service.getBidProject('p1', 'sup-1')).resolves.toBeTruthy();

      // 他司但本人投递过 → 放行
      prisma.supplierCompanyLink.findMany.mockResolvedValueOnce([]);
      prisma.bidSupplier.findFirst.mockResolvedValueOnce(null);
      prisma.supplierBidSubmission.findFirst.mockResolvedValueOnce({ id: 'sub1' });
      await expect(service.getBidProject('p1', 'sup-1')).resolves.toBeTruthy();

      // 存量无归属（companyId null）→ 防御放行
      prisma.bidProject.findUnique.mockResolvedValue({ ...proj, companyId: null });
      await expect(service.getBidProject('p1', 'sup-1')).resolves.toBeTruthy();
    });

    it('返回招标项目列表，仅公开字段 + 投标方数量', async () => {
      prisma.bidProject.count.mockResolvedValue(1);
      prisma.bidProject.findMany.mockResolvedValue([{ id: 'p1', name: '项目一', stage: 'SUBMIT' }]);
      prisma.bidProject.groupBy.mockResolvedValue([]);

      const result = await service.listBidProjects();

      expect(result.items).toHaveLength(1);
      expect(result.total).toBe(1);
      expect(result.page).toBe(1);
      const select = prisma.bidProject.findMany.mock.calls[0][0].select;
      expect(select._count).toEqual({ select: { suppliers: true } });
      // 不得拉取其他投标方身份或评审内部数据
      for (const f of ['suppliers', 'openingRecords', 'openingSession', 'experts', 'scoreItems', 'supervisionLogs', 'archiveItems']) {
        expect(select[f]).toBeUndefined();
      }
    });

    /* ── 流程互换口径锁定（2026-11-13 漏翻转修复：91eba6fd6 翻了流程与公告闸，
       未翻 INVITATION_SCOPED_METHODS——邀请招标受邀确认后项目机会不可见）── */
    const mkInvited = (method: string) => {
      prisma.supplier.findUnique.mockResolvedValueOnce({ status: 'APPROVED' });
      prisma.bidSupplier.findMany.mockResolvedValue([{ projectId: 'bp-inv' }]);
      prisma.bidDocument.findMany.mockResolvedValue([]);
      prisma.announcement.findMany.mockResolvedValue([]);
      prisma.projectManagementItem.findMany.mockResolvedValue([]);
      prisma.bidProject.findMany.mockImplementation(async ({ where }: any) => {
        if (where?.id?.in?.includes('bp-inv')) {
          return [{ id: 'bp-inv', procurementMethod: method, projectManagementItemId: null, projectCode: 'BID-INV' }];
        }
        if (where?.OR) {
          return [{ id: 'bp-inv', projectCode: 'BID-INV', name: '邀请项目', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000), openTime: new Date(), createdAt: new Date() }];
        }
        return [];
      });
      prisma.bidProject.count.mockResolvedValue(1);
      prisma.bidProject.groupBy.mockResolvedValue([]);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([]);
    };

    it('流程互换：邀请招标·受邀确认 → 项目机会可见（确认参加即显示）', async () => {
      mkInvited('邀请招标');
      const result = await service.listBidProjects(1, 20, {}, 'sup-1');
      expect(result.items.some((i: any) => i.id === 'bp-inv')).toBe(true);
    });

    it('流程互换：直接采购·受邀确认 → 立即可见（不再等公告——互换后无采购公告可等）', async () => {
      mkInvited('直接采购');
      const result = await service.listBidProjects(1, 20, {}, 'sup-1');
      expect(result.items.some((i: any) => i.id === 'bp-inv')).toBe(true);
    });

    it('流程互换：谈判采购·存量受邀行·无公告 → 不可见（互换后为公告公开型，不经邀请可见）', async () => {
      mkInvited('谈判采购');
      // 受邀腿被方式过滤剔除、公开腿无公告 → 主查询的 OR 不含该项目
      prisma.bidProject.findMany.mockImplementation(async ({ where }: any) => {
        if (where?.id?.in?.includes('bp-inv')) {
          return [{ id: 'bp-inv', procurementMethod: '谈判采购', projectManagementItemId: null, projectCode: 'BID-INV' }];
        }
        return [];
      });
      const result = await service.listBidProjects(1, 20, {}, 'sup-1');
      expect(result.items.some((i: any) => i.id === 'bp-inv')).toBe(false);
    });

    it('流程互换：邀请招标·非受邀·OPEN 文档 → 不可见（邀请域不得经公开分支对全体开放）', async () => {
      prisma.supplier.findUnique.mockResolvedValueOnce({ status: 'APPROVED' });
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      prisma.bidDocument.findMany.mockResolvedValue([{ bidProjectId: 'bp-doc' }]);
      prisma.announcement.findMany.mockResolvedValue([]);
      prisma.projectManagementItem.findMany.mockResolvedValue([]);
      // 公开分支收口查询：bp-doc 是邀请招标 → 被方式过滤剔除
      prisma.bidProject.findMany.mockImplementation(async ({ where }: any) => {
        if (where?.id?.in?.includes('bp-doc')) return [{ id: 'bp-doc', procurementMethod: '邀请招标' }];
        return [];
      });
      prisma.bidProject.count.mockResolvedValue(0);
      prisma.bidProject.groupBy.mockResolvedValue([]);
      const result = await service.listBidProjects(1, 20, {}, 'sup-1');
      expect(result.items.some((i: any) => i.id === 'bp-doc')).toBe(false);
    });
  });

  describe('listBidProjects 意向富化（2026-11-12）', () => {
    it('公开文档项目 intentApplicable=true 并带 myIntent/intentConfirmable；谈判项目（无文档）false', async () => {
      const future = new Date(Date.now() + 3600_000);
      const openAt = new Date(Date.now() + 48 * 3600_000); // 48 小时后开标：距开标超 24 小时 → 可取消
      // 底座参 listBidProjects 既有用例 mock 形状：p-open/p-invited 走公开分支解析
      // （bidDocument.findMany 对 openIds 查询与富化查询同回两行）；p-nego 走受邀分支
      // （谈判采购=邀请制、无 BidDocument 行——谈判项目恒空见「谈判采购文件读端口径」）
      prisma.bidSupplier.findMany.mockResolvedValue([{ projectId: 'p-nego' }]);
      prisma.bidDocument.findMany.mockResolvedValue([
        { bidProjectId: 'p-open', accessScope: 'OPEN' },
        { bidProjectId: 'p-invited', accessScope: 'INVITED' },
      ]);
      prisma.announcement.findMany.mockResolvedValue([]);
      prisma.projectManagementItem.findMany.mockResolvedValue([]);
      prisma.bidProject.findMany.mockImplementation(async ({ where }: any) => {
        // 受邀明细查询（谈判采购：确认参加即显示，不入 NOTICE_GATED）
        if (where?.id?.in?.includes('p-nego')) {
          return [{ id: 'p-nego', procurementMethod: '谈判采购', projectManagementItemId: null, projectCode: 'BID-NEGO' }];
        }
        // 公开分支方式过滤查询（询比采购=公告公开型，放行）
        if (where?.id?.in) {
          return [
            { id: 'p-open', procurementMethod: '询比采购' },
            { id: 'p-invited', procurementMethod: '询比采购' },
          ].filter((p) => where.id.in.includes(p.id));
        }
        // 主列表查询（OR 分支为 id.in）
        if (where?.OR) {
          return [
            { id: 'p-open', projectCode: 'BID-1', name: '公开项目', stage: 'SUBMIT', deadline: future, openTime: openAt, createdAt: new Date() },
            { id: 'p-invited', projectCode: 'BID-2', name: '邀请文档项目', stage: 'SUBMIT', deadline: future, openTime: openAt, createdAt: new Date() },
            { id: 'p-nego', projectCode: 'BID-3', name: '谈判项目', stage: 'SUBMIT', deadline: future, openTime: openAt, createdAt: new Date() },
          ];
        }
        return [];
      });
      prisma.bidProject.count.mockResolvedValue(0);
      const confirmedAt = new Date(Date.now() - 3600_000); // 一小时前确认
      prisma.supplierBidIntent.findMany.mockResolvedValue([{ projectId: 'p-open', confirmedAt }]);
      const r = await service.listBidProjects(1, 20, {}, 's1');
      const open: any = r.items.find((i: any) => i.id === 'p-open');
      const invited: any = r.items.find((i: any) => i.id === 'p-invited');
      expect(open.intentApplicable).toBe(true);
      expect(open.myIntent).toBe(true);
      expect(open.intentConfirmable).toBe(false); // 已确认→不可再确认
      // 2026-12-11：距开标超 24 小时且未投递 → 可取消，取消截止=开标时间−24 小时（与确认时刻无关）
      expect(open.intentCancellable).toBe(true);
      expect(open.intentCancelDeadline).toBe(new Date(openAt.getTime() - 86400_000).toISOString());
      expect(invited.intentApplicable).toBe(false);
      expect(invited.myIntent).toBe(false);
      expect(invited.intentCancellable).toBe(false); // 未确认 → 无从取消
      expect(invited.intentCancelDeadline).toBeNull();
      // 谈判项目（无 BidDocument 行）：scopeMap 无键，严格判定（非展示层 || 'OPEN' 默认）→ false
      const nego: any = r.items.find((i: any) => i.id === 'p-nego');
      expect(nego.intentApplicable).toBe(false);
      expect(nego.myIntent).toBe(false);
      // 不返家数（口径裁定）：意向相关仅这几个状态字段，无任何 count
      const intentKeys = Object.keys(open).filter((k) => k.startsWith('intent') || k.startsWith('myIntent'));
      expect(intentKeys.sort()).toEqual(['intentApplicable', 'intentCancelDeadline', 'intentCancellable', 'intentConfirmable', 'myIntent']);
    });

    it('详情三态：已确认公开项目 → myIntentConfirmedAt 有值、intentConfirmable=false', async () => {
      const confirmedAt = new Date('2026-11-12T02:00:00Z');
      const openAt = new Date(Date.now() + 10 * 3600_000); // 10 小时后开标=距开标不足 24 小时
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p-open', companyId: 'co-mine', projectCode: 'BID-1', projectManagementItemId: null,
        name: '公开项目', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000),
        openTime: openAt,
        isExtractionOnly: false, clarifications: [],
      });
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      prisma.supplierBidIntent.findUnique.mockResolvedValue({ confirmedAt });
      const r: any = await service.getBidProject('p-open', 'sup-1');
      expect(r.intentApplicable).toBe(true);
      expect(r.myIntentConfirmedAt).toEqual(confirmedAt);
      expect(r.intentConfirmable).toBe(false);
      // 2026-12-11：距开标不足 24 小时 → 不可取消；取消截止时刻照常给出（=开标时间−24 小时）
      expect(r.intentCancellable).toBe(false);
      expect(r.intentCancelDeadline).toBe(new Date(openAt.getTime() - 86400_000).toISOString());
    });

    it('详情：窗口内确认且未投递 → intentCancellable=true；已投递标书 → false', async () => {
      const openAt = new Date(Date.now() + 48 * 3600_000);
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p-open', companyId: 'co-mine', projectCode: 'BID-1', projectManagementItemId: null,
        name: '公开项目', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000),
        openTime: openAt,
        isExtractionOnly: false, clarifications: [],
      });
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      prisma.supplierBidIntent.findUnique.mockResolvedValue({ confirmedAt: new Date(Date.now() - 600_000) });
      prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancellable).toBe(true);
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancelDeadline).toBe(new Date(openAt.getTime() - 86400_000).toISOString());
      prisma.supplierBidSubmission.findFirst.mockResolvedValue({ id: 'sub-1', status: 'submitted' }); // 已投递（未撤回）的标书（136u 起 submitted 由行内 status 派生）
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancellable).toBe(false);
      // 未排开标（openTime 空，2026-12-11 裁定可取消）
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p-open', companyId: 'co-mine', projectCode: 'BID-1', projectManagementItemId: null,
        name: '公开项目', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000),
        isExtractionOnly: false, clarifications: [],
      });
      prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancellable).toBe(true);
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancelDeadline).toBeNull();
      prisma.supplierBidSubmission.findFirst.mockResolvedValue({ id: 'sub-1', status: 'submitted' }); // 已投递（未撤回）的标书（136u 起 submitted 由行内 status 派生，夹具带上）
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancellable).toBe(false);
      // 非 submitted 状态（草稿/已撤回）不算已投递——行存在 ≠ submitted，仍可取消（136u 评审建议 1）
      prisma.supplierBidSubmission.findFirst.mockResolvedValue({ id: 'sub-1', status: 'draft' });
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancellable).toBe(true);
      prisma.supplierBidSubmission.findFirst.mockResolvedValue({ id: 'sub-1', status: 'withdrawn' });
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancellable).toBe(true);
    });

    it('详情三态：未确认公开项目（窗口内）→ myIntentConfirmedAt=null、intentConfirmable=true；邀请制不适用', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p-inv', companyId: 'co-mine', projectCode: 'BID-2', projectManagementItemId: null,
        name: '邀请项目', stage: 'DOWNLOAD', deadline: new Date(Date.now() + 3600_000),
        isExtractionOnly: false, clarifications: [],
      });
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'INVITED' });
      prisma.supplierBidIntent.findUnique.mockResolvedValue(null);
      const r: any = await service.getBidProject('p-inv', 'sup-1');
      expect(r.intentApplicable).toBe(false);
      expect(r.myIntentConfirmedAt).toBeNull();
      expect(r.intentConfirmable).toBe(true); // 窗口派生字段：可确认窗口仍在（applicable 另判）
      expect(r.intentCancellable).toBe(false); // 未确认 → 无从取消
      expect(r.intentCancelDeadline).toBeNull();
    });
  });

  // 2026-12-18 稳健口径：拟参与按钮的适用性与可见性同构（OPEN 文件行 ∪ 已发布采购公告），
  // 编辑面删除/更换采购文件不再踢掉唯一一条腿；指定范围（INVITED/DESIGNATED）仍不适用。
  describe('意向适用稳健口径（2026-12-18：编辑/更换采购文件不影响拟参与按钮）', () => {
    /** 公告桥接、无 BidDocument 行的底座：p-ann 挂 PMI pm-1（业务编号 TP-1），公告已发布。 */
    const bridgeMocks = () => {
      const future = new Date(Date.now() + 3600_000);
      const openAt = new Date(Date.now() + 48 * 3600_000);
      prisma.bidSupplier.findMany.mockResolvedValue([]);
      // 「断链」现状：全库查不到任何挂项目的 BidDocument 行（编辑面删过/发布时未建）
      prisma.bidDocument.findMany.mockResolvedValue([]);
      // 公告腿：已发布采购公告按业务编号桥接（可见性查询与新富化查询共用同一 mock）
      prisma.announcement.findMany.mockResolvedValue([{ relatedProjectCode: 'TP-1' }]);
      // PMI 查询两形态：可见性按 projectCode.in（pmByCode）；富化按 id.in（编号反查）
      prisma.projectManagementItem.findMany.mockImplementation(async ({ where }: any) => {
        if (where?.projectCode?.in) return [{ id: 'pm-1' }];
        if (where?.id?.in) return [{ id: 'pm-1', projectCode: 'TP-1' }];
        return [];
      });
      prisma.bidProject.findMany.mockImplementation(async ({ where }: any) => {
        // 主列表查询（OR 分支带 id.in + deadline + stage）
        if (where?.OR?.some((b: any) => b.id)) {
          return [{
            id: 'p-ann', projectCode: 'BID-9', projectManagementItemId: 'pm-1',
            name: '公告桥接无文件项目', procurementMethod: '询比采购', stage: 'SUBMIT',
            deadline: future, openTime: openAt, createdAt: new Date(),
          }];
        }
        // 可见性 byCode 桥接（OR: projectCode in / projectManagementItemId in）
        if (where?.OR) return [{ id: 'p-ann' }];
        // 公开分支公司隔离+方式过滤
        if (where?.id?.in) return [{ id: 'p-ann', procurementMethod: '询比采购' }];
        return [];
      });
      prisma.bidProject.count.mockResolvedValue(1);
      prisma.supplierBidIntent.findMany.mockResolvedValue([]);
      return { future, openAt };
    };

    it('列表：公告已发布但无 BidDocument 行 → intentApplicable=true、可确认（按钮恢复）', async () => {
      bridgeMocks();
      const r = await service.listBidProjects(1, 20, {}, 's1');
      const item: any = r.items.find((i: any) => i.id === 'p-ann');
      expect(item).toBeTruthy();
      expect(item.intentApplicable).toBe(true);
      expect(item.myIntent).toBe(false);
      expect(item.intentConfirmable).toBe(true); // 截标未到 + SUBMIT → 可确认（按钮可点）
    });

    it('scope=OPEN 筛选与可见性同构：公告桥接无文件行的项目不因筛选消失（open 计数本就含公告腿）', async () => {
      bridgeMocks();
      const r = await service.listBidProjects(1, 20, { scope: 'OPEN' }, 's1');
      expect(r.items.some((i: any) => i.id === 'p-ann')).toBe(true);
    });

    it('列表：公告已发布但文件行为 INVITED（指定范围）→ 仍不适用', async () => {
      bridgeMocks();
      // 编辑面把获取范围改成指定供应商——定向获取是业务变更，按钮照旧不显示
      prisma.bidDocument.findMany.mockResolvedValue([{ bidProjectId: 'p-ann', accessScope: 'INVITED' }]);
      const r = await service.listBidProjects(1, 20, {}, 's1');
      const item: any = r.items.find((i: any) => i.id === 'p-ann');
      expect(item.intentApplicable).toBe(false);
    });

    it('isIntentApplicable（详情/确认闸门同尺）：无文件行 → 按公告腿判定', async () => {
      // 无文件 + 已发布公告 → 适用（确认端点不再 400 INTENT_NOT_APPLICABLE）
      prisma.bidDocument.findFirst.mockResolvedValue(null);
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p-ann', projectCode: 'BID-9', projectManagementItemId: 'pm-1' });
      prisma.projectManagementItem.findMany.mockResolvedValue([{ id: 'pm-1', projectCode: 'TP-1' }]);
      prisma.announcement.findMany.mockResolvedValue([{ relatedProjectCode: 'TP-1' }]);
      await expect(service.isIntentApplicable('p-ann')).resolves.toBe(true);
      // 无文件 + 无已发布公告（存量谈判等）→ 仍不适用
      prisma.announcement.findMany.mockResolvedValue([]);
      await expect(service.isIntentApplicable('p-ann')).resolves.toBe(false);
      // 指定范围文件行 → 不适用（既有行为）
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'INVITED' });
      await expect(service.isIntentApplicable('p-ann')).resolves.toBe(false);
      // OPEN 文件行 → 适用（既有行为不回归）
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      await expect(service.isIntentApplicable('p-ann')).resolves.toBe(true);
    });
  });

  describe('getBidProject', () => {
    it('返回项目详情含澄清答疑，但不暴露投标方/开标记录/专家评分', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目一', clarifications: [] });

      const result = await service.getBidProject('p1');

      expect(result).not.toBeNull();
      expect(result!.id).toBe('p1');
      const select = prisma.bidProject.findUnique.mock.calls[0][0].select;
      expect(select.clarifications).toBeDefined();
      expect(select._count).toEqual({ select: { suppliers: true } });
      for (const f of ['suppliers', 'openingRecords', 'experts', 'scoreItems', 'supervisionLogs', 'archiveItems']) {
        expect(select[f]).toBeUndefined();
      }
      // C9（第四波验收根修）：解密窗口时点有意下发——供应商大厅倒计时数据源；
      // handoverAt（2026-11-05）随交流终局判定下发；exchangeControl（2026-11-17 禁言兜底）同窗；
      // 白名单仅限五字段，openingSession 其余字段（主持人/口令/会话元数据）仍不得暴露
      expect(select.openingSession).toEqual({ select: { decryptWindowStart: true, decryptWindowEnd: true, pausedAt: true, handoverAt: true, exchangeControl: true } });
    });

    // 136j：谈判项目详情页的采购邀请书文件预览，只挂给名册（BidSupplier）内的受邀供应商。
    // 页面侧曾对看得到项目的供应商一律挂（公司归属即可见），名册外供应商拿到一个
    // 必然 403 的 /api/upload/files/<id> 入口（下载口只放行受邀，拒绝得对）——详情页多挂了。
    describe('采购邀请书文件预览只挂名册内（136j）', () => {
      const future = new Date(Date.now() + 3600_000);
      /** 无公告的邀请型项目底座（存量谈判项目等）：已导出采购邀请书文件。 */
      const negoProject = {
        id: 'p-nego', companyId: 'co-mine', projectCode: 'SWHI-TP-1', projectManagementItemId: null,
        procurementMethod: '谈判采购', name: '谈判项目', stage: 'SUBMIT',
        deadline: future, openTime: future, downloadDeadline: future,
        isExtractionOnly: false, clarifications: [], roundMode: null, currentRoundNo: 1,
      };
      const baseMocks = () => {
        // 每条用例拿独立副本：服务把 invitationLetter 挂在 findUnique 返回的对象上，
        // 共享同一对象会把上一条用例挂上的信带进下一条（夹具污染，2026-12-10 立票当场踩到）
        prisma.bidProject.findUnique.mockResolvedValue({ ...negoProject });
        prisma.supplierCompanyLink.findMany.mockResolvedValue([{ companyId: 'co-mine' }]);
        prisma.announcement.findFirst.mockResolvedValue(null); // 无公告 → 走邀请书分支
        prisma.fileAsset.findFirst.mockResolvedValue({ id: 'fa-letter', originalName: '采购邀请书.docx' });
      };

      it('名册外（公司归属可见、非受邀）：不挂邀请书——前端落「暂无邀请书」，不再给 403 入口', async () => {
        baseMocks();
        prisma.bidSupplier.findFirst.mockResolvedValue(null); // 名册无行（可见性闸与 member 查询都问到）
        prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
        const r: any = await service.getBidProject('p-nego', 'sup-1');
        expect(r.invitationLetter).toBeUndefined();
        // 名册查询按「本项目 + 本供应商」取（136j 评审建议 1：这条查询同时守澄清剥离与邀请书）
        expect(prisma.bidSupplier.findFirst).toHaveBeenCalledWith({
          where: { projectId: 'p-nego', supplierId: 'sup-1' }, select: { id: true },
        });
      });

      it('名册内（受邀）：照挂 kind=file（预览可用；下载口放行另由 upload 侧用例钉）', async () => {
        baseMocks();
        prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
        const r: any = await service.getBidProject('p-nego', 'sup-1');
        expect(r.invitationLetter).toEqual({
          kind: 'file', fileAssetId: 'fa-letter', url: '/api/upload/files/fa-letter', fileName: '采购邀请书.docx',
        });
        expect(prisma.bidSupplier.findFirst).toHaveBeenCalledWith({
          where: { projectId: 'p-nego', supplierId: 'sup-1' }, select: { id: true },
        });
      });

      it('无 supplierId（非供应商调用路径）：member 恒 null，不挂文件邀请书（本提交收掉的行为）', async () => {
        baseMocks();
        const r: any = await service.getBidProject('p-nego');
        expect(r.invitationLetter).toBeUndefined();
      });

      it('名册外的 RSVP 回执摘要分支不受影响：本人回执照常挂 kind=rsvp（只收文件分支）', async () => {
        // RSVP 回退分支要求 projectManagementItemId 非空（双 id 空间查询）——这条用带 PMI 的底座
        baseMocks();
        prisma.bidProject.findUnique.mockResolvedValue({ ...negoProject, projectManagementItemId: 'pmi-1' });
        prisma.projectManagementItem.findUnique.mockResolvedValue({ projectCode: 'SWHI-PM-1' });
        prisma.bidSupplier.findFirst.mockResolvedValue(null);
        prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
        prisma.fileAsset.findFirst.mockResolvedValue(null); // 无邀请书文件 → 落 RSVP 回退
        prisma.invitationRsvp.findFirst.mockResolvedValue({
          title: '采购邀请书', summary: null, status: 'PENDING',
          expiresAt: future, respondedAt: null,
        });
        const r: any = await service.getBidProject('p-nego', 'sup-1');
        expect(r.invitationLetter).toMatchObject({ kind: 'rsvp', title: '采购邀请书' });
      });
    });

    describe('谈判采购文件摘要只挂名册内（136u）', () => {
      const future = new Date(Date.now() + 3600_000);
      const negoProject = {
        id: 'p-nego', companyId: 'co-mine', projectCode: 'SWHI-TP-9', projectManagementItemId: null,
        procurementMethod: '谈判采购', name: '谈判项目', stage: 'SUBMIT',
        deadline: future, openTime: future, downloadDeadline: future,
        isExtractionOnly: false, clarifications: [], roundMode: null, currentRoundNo: 1,
      };
      /** Redis 谈判配置（名册内应据此挂摘要；名册外即便有配置也不挂） */
      const cfgJson = JSON.stringify({
        acquireStartTime: '2026-12-01 09:00', acquireEndTime: '2026-12-31 18:00',
        downloadMode: 'free', refFileKeys: ['a.pdf', 'b.pdf'], attachFileIds: [],
      });
      const baseMocks = () => {
        prisma.bidProject.findUnique.mockResolvedValue({ ...negoProject });
        prisma.supplierCompanyLink.findMany.mockResolvedValue([{ companyId: 'co-mine' }]);
        prisma.announcement.findFirst.mockResolvedValue(null);
        prisma.fileAsset.findFirst.mockResolvedValue(null);
        prisma.invitationRsvp.findFirst.mockResolvedValue(null);
        (redis.get as jest.Mock).mockResolvedValue(cfgJson);
      };

      it('名册内：Redis 有配置 → 照挂摘要（窗口/模式/文件数）', async () => {
        baseMocks();
        prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
        prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
        const r: any = await service.getBidProject('p-nego', 'sup-1');
        expect(r.negotiation).toEqual({
          acquireStartTime: '2026-12-01 09:00', acquireEndTime: '2026-12-31 18:00',
          bidOpeningTime: null, downloadMode: 'free', fileCount: 2,
        });
      });

      it('名册外（公司归属可见）：即使 Redis 有配置也不挂——不再给必然 403 的下载入口', async () => {
        baseMocks();
        prisma.bidSupplier.findFirst.mockResolvedValue(null);
        prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
        const r: any = await service.getBidProject('p-nego', 'sup-1');
        expect(r.negotiation).toBeNull();
      });

      it('无 supplierId（非供应商调用路径）：不挂', async () => {
        baseMocks();
        prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' }); // 即使库里有行，无 supplierId 也查不到 member
        prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
        const r: any = await service.getBidProject('p-nego');
        expect(r.negotiation).toBeNull();
      });

      it('查询复用（136u 顺带）：getBidProject 全流程名册/投递查询各恰发一次', async () => {
        baseMocks();
        prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
        prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
        (prisma.bidSupplier.findFirst as jest.Mock).mockClear();
        (prisma.supplierBidSubmission.findFirst as jest.Mock).mockClear();
        const r: any = await service.getBidProject('p-nego', 'sup-1');
        expect(r.negotiation).toEqual(expect.objectContaining({ fileCount: 2 }));
        // 原先可见性闸与 member 各发一次名册查询、可见性闸与意向状态各发一次投递查询（共 2+2）
        expect(prisma.bidSupplier.findFirst).toHaveBeenCalledTimes(1);
        expect(prisma.supplierBidSubmission.findFirst).toHaveBeenCalledTimes(1);
      });

      it('listBidProjects：谈判行同样只对名册内挂 negotiation（136u 必改）——名册外（公开分支可见）不挂、Redis 只查名册内项目', async () => {
        // 名册外行经公开分支可见：谈判采购=公告公开型（INVITATION_SCOPED_METHODS 不含），
        // OPEN 文档腿入列——bids/page.tsx 列表行按钮同样直调名册闸下载端点，名册外不挂
        const negoRow = (id: string) => ({
          id, projectCode: `SWHI-TP-${id}`, projectManagementItemId: null,
          name: `谈判项目${id}`, procurementMethod: '谈判采购',
          openTime: future, deadline: future, downloadDeadline: future,
          stage: 'SUBMIT', riskNote: null, createdAt: new Date(), _count: { suppliers: 1 },
        });
        prisma.supplierCompanyLink.findMany.mockResolvedValue([{ companyId: 'co-mine' }]);
        prisma.bidSupplier.findMany.mockResolvedValue([{ projectId: 'p-nego-roster' }]); // 名册：仅此一行
        prisma.bidDocument.findMany.mockImplementation(async ({ where }: any) =>
          where?.accessScope === 'OPEN'
            ? [{ bidProjectId: 'p-nego-roster' }, { bidProjectId: 'p-nego-out' }] // 可见性腿
            : [], // 富化腿（谈判项目无 BidDocument 行 → intentApplicable=false）
        );
        prisma.announcement.findMany.mockResolvedValue([]);
        prisma.projectManagementItem.findMany.mockResolvedValue([]);
        prisma.bidProject.findMany.mockImplementation(async ({ where }: any) => {
          // 公开分支收口查询与受邀明细查询同形（companyId + id.in）——谈判项目两处都保留行、
          // 受邀分支再按 INVITATION_SCOPED 过滤掉（公告公开型不经邀请可见）
          if (where?.companyId && where?.id?.in) {
            return where.id.in.map((id: string) => ({ id, procurementMethod: '谈判采购', projectManagementItemId: null, projectCode: `SWHI-TP-${id}` }));
          }
          if (where?.OR) return [negoRow('p-nego-roster'), negoRow('p-nego-out')]; // 主列表查询
          return [];
        });
        prisma.bidProject.count.mockResolvedValue(2);
        prisma.supplierBidSubmission.findMany.mockResolvedValue([]);
        prisma.supplierBidIntent.findMany.mockResolvedValue([]);
        (redis.get as jest.Mock).mockClear();
        (redis.get as jest.Mock).mockResolvedValue(cfgJson); // 两项目都有 Redis 配置——名册外不挂是闸的功劳不是没数据
        const r = await service.listBidProjects(1, 20, {}, 'sup-1');
        const rosterRow: any = r.items.find((i: any) => i.id === 'p-nego-roster');
        const outRow: any = r.items.find((i: any) => i.id === 'p-nego-out');
        expect(rosterRow.negotiation).toEqual({
          acquireStartTime: '2026-12-01 09:00', acquireEndTime: '2026-12-31 18:00',
          bidOpeningTime: null, downloadMode: 'free', fileCount: 2,
        });
        expect(outRow.negotiation).toBeNull();
        // Redis 只查名册内项目（名册外不再白查、键不出现在调用面）
        const keys = (redis.get as jest.Mock).mock.calls.map((c: any) => c[0]);
        expect(keys).toContain('negotiation-config:p-nego-roster');
        expect(keys).not.toContain('negotiation-config:p-nego-out');
      });
    });
  });

  describe('本人报价回显解封（P2）', () => {
    it('getMySubmissions 返回明文 bidPrice（v1: 密封经 openField 解封）', async () => {
      prisma.supplier.findUnique.mockResolvedValue(mockSupplier);
      prisma.supplierBidSubmission.findMany = jest.fn().mockResolvedValue([
        { id: 'sub-1', supplierId: 'supplier-1', projectId: 'p1', status: 'submitted', bidPrice: sealField('45', TEST_KMS), project: {} },
      ]);
      prisma.bidSupplier.findMany = jest.fn().mockResolvedValue([]);

      const rows = await service.getMySubmissions('supplier-1');
      expect(rows[0].bidPrice).toBe('45');
    });

    it('getSubmission 回读草稿同样解封', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        id: 'sub-1', supplierId: 'supplier-1', projectId: 'p1', status: 'draft', bidPrice: sealField('39.8', TEST_KMS),
      });
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      const sub = await service.getSubmission('supplier-1', 'p1');
      expect((sub as any).bidPrice).toBe('39.8');
      expect((sub as any).receiptNo).toBeNull();
    });

    it('getSubmission 并入 BidSupplier.receiptNo（A-101 回执卡编号，本表无此列）', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        id: 'sub-2', supplierId: 'supplier-1', projectId: 'p1', status: 'submitted', bidPrice: null,
      });
      prisma.bidSupplier.findFirst.mockResolvedValue({ receiptNo: 'TB-20260828-017' });
      const sub = await service.getSubmission('supplier-1', 'p1');
      expect((sub as any).receiptNo).toBe('TB-20260828-017');
      expect(prisma.bidSupplier.findFirst).toHaveBeenCalledWith({
        where: { projectId: 'p1', supplierId: 'supplier-1' },
        select: { receiptNo: true },
      });
    });
  });

  // submittedIp（投标情况 IP，2026-12-07）是内部管理面字段，spec 裁定不对供应商透出。
  // 供应商门户凡把 SupplierBidSubmission 整行回给调用方的查询，一律在查询层 omit——本文件里
  // 供应商可见的整行返回共六处，逐条锁住：服务漏传 omit 时下面每条都会红。
  describe('submittedIp 不向供应商透出', () => {
    /** 模拟 Prisma omit 语义：查询参数带 omit.submittedIp 时把该键剔掉再返回。
     *  真实引擎在行到达服务前已剥列；纯 mockResolvedValue 不认参数，不模拟就测不出服务有没有传 omit。 */
    const omitting = (row: Record<string, any>) => async (args: any) => {
      const out = { ...row };
      if (args?.omit?.submittedIp) delete out.submittedIp;
      return out;
    };
    const withIp = {
      id: 'sub-ip', supplierId: 'supplier-1', projectId: 'p1', status: 'submitted', bidPrice: null, submittedIp: '9.9.9.9',
    };

    it('getMySubmissions：查询带 omit，返回项没有 submittedIp 键', async () => {
      prisma.supplier.findUnique.mockResolvedValue(mockSupplier);
      prisma.supplierBidSubmission.findMany = jest.fn(async (args: any) => [await omitting({ ...withIp, project: {} })(args)]);
      prisma.bidSupplier.findMany = jest.fn().mockResolvedValue([]);

      const rows = await service.getMySubmissions('supplier-1');

      expect(prisma.supplierBidSubmission.findMany).toHaveBeenCalledWith(expect.objectContaining({ omit: { submittedIp: true } }));
      expect(rows[0]).toMatchObject({ id: 'sub-ip' });
      expect(rows[0]).not.toHaveProperty('submittedIp');
    });

    it('getSubmission：回读整行（并入 receiptNo）同样不带 submittedIp', async () => {
      prisma.supplierBidSubmission.findUnique = jest.fn(omitting(withIp));
      prisma.bidSupplier.findFirst.mockResolvedValue(null);

      const sub = await service.getSubmission('supplier-1', 'p1');

      expect(prisma.supplierBidSubmission.findUnique).toHaveBeenCalledWith(expect.objectContaining({ omit: { submittedIp: true } }));
      expect(sub).toMatchObject({ id: 'sub-ip', receiptNo: null });
      expect(sub).not.toHaveProperty('submittedIp');
    });

    it('withdrawSubmission：已递交行撤回后回给供应商的行不带 submittedIp', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub-ip', supplierId: 'supplier-1', projectId: 'p1', status: 'submitted' });
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'SUBMIT', name: '测试项目', deadline: new Date(Date.now() + 3600_000) });
      prisma.supplierBidSubmission.update = jest.fn(omitting(withIp));
      prisma.bidSupplier.updateMany.mockResolvedValue({ count: 1 });
      prisma.bidSupervisionLog.create.mockResolvedValue({});

      const result = await service.withdrawSubmission('supplier-1', 'sub-ip');

      expect(prisma.supplierBidSubmission.update).toHaveBeenCalledWith(expect.objectContaining({ omit: { submittedIp: true } }));
      expect(result).not.toHaveProperty('submittedIp');
    });

    it('signSubmissionReceipt 幂等分支：已签同版直接回行，不带 submittedIp', async () => {
      prisma.supplierBidSubmission.findUnique = jest.fn(omitting({ ...withIp, revision: 1, receiptSignature: { revision: 1, signature: 'old' } }));

      const result = await service.signSubmissionReceipt('sub-ip', 'supplier-1', 'anysig');

      expect(prisma.supplierBidSubmission.findUnique).toHaveBeenCalledWith(expect.objectContaining({ omit: { submittedIp: true } }));
      expect(result).toMatchObject({ receiptSignature: { revision: 1 } });
      expect(result).not.toHaveProperty('submittedIp');
    });

    it('signSubmissionReceipt 旧轨分支：update 的返回行同样不带 submittedIp', async () => {
      prisma.supplierCert.findFirst.mockResolvedValue({ id: 'cert-ip', supplierId: 'supplier-1', certSn: 'SN-IP', publicKey: '04abcd', bindingStatus: 'ACTIVE' });
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      prisma.supplierBidSubmission.findUnique = jest.fn(omitting({ ...withIp, revision: 1, envelopeVersion: null, fileHash: 'hash-x', createdAt: new Date('2026-12-07T00:00:00Z') }));
      prisma.supplierBidSubmission.update = jest.fn(omitting(withIp));

      const result = await service.signSubmissionReceipt('sub-ip', 'supplier-1', '');

      expect(prisma.supplierBidSubmission.update).toHaveBeenCalledWith(expect.objectContaining({ omit: { submittedIp: true } }));
      expect(result).toMatchObject({ status: 'submitted' });
      expect(result).not.toHaveProperty('submittedIp');
    });

    it('saveBidDraft：保存后回给供应商的行同样不带 submittedIp（草稿行本不落 IP，预防性收口）', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED', userId: 'user-1' });
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000) });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub-ip', status: 'draft' });
      prisma.supplierBidSubmission.update = jest.fn(omitting({ id: 'sub-ip', status: 'draft', submittedIp: null }));

      const result = await service.saveBidDraft('supplier-1', 'p1', { bidPrice: '100' });

      expect(prisma.supplierBidSubmission.update).toHaveBeenCalledWith(expect.objectContaining({ omit: { submittedIp: true } }));
      expect(result).not.toHaveProperty('submittedIp');
    });
  });

  describe('投递准入「受邀即准入」+ 门户可见性（P0-2）', () => {
    const futureProject = { id: 'p1', projectCode: 'BID-1', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000), projectManagementItemId: 'pmi-1' };

    it('无公告但存在 ACCEPTED 邀请回执（projectId=PMI id）→ 放行投递', async () => {
      prisma.supplier.findUnique.mockResolvedValue(mockSupplier);
      prisma.bidProject.findUnique.mockResolvedValue(futureProject);
      prisma.announcement.findFirst.mockResolvedValue(null);
      prisma.invitationRsvp = { findFirst: jest.fn().mockResolvedValue({ id: 'rsvp-1' }) };
      prisma.bidSupplier.findFirst.mockResolvedValue(null);

      const r = await (service as any).assertCanSubmitBid('supplier-1', 'p1');
      expect(r.project.id).toBe('p1');
      expect(prisma.invitationRsvp.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { supplierId: 'supplier-1', projectId: 'pmi-1', status: 'ACCEPTED' } }),
      );
    });

    it('无公告且已在候选名单（BidSupplier 行）→ 放行投递', async () => {
      prisma.supplier.findUnique.mockResolvedValue(mockSupplier);
      prisma.bidProject.findUnique.mockResolvedValue(futureProject);
      prisma.announcement.findFirst.mockResolvedValue(null);
      prisma.invitationRsvp = { findFirst: jest.fn().mockResolvedValue(null) };
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });

      await expect((service as any).assertCanSubmitBid('supplier-1', 'p1')).resolves.toBeTruthy();
    });

    it('无公告、无回执、无候选行 → 仍拦截 BID_NOTICE_REQUIRED', async () => {
      prisma.supplier.findUnique.mockResolvedValue(mockSupplier);
      prisma.bidProject.findUnique.mockResolvedValue(futureProject);
      prisma.announcement.findFirst.mockResolvedValue(null);
      prisma.invitationRsvp = { findFirst: jest.fn().mockResolvedValue(null) };
      prisma.bidSupplier.findFirst.mockResolvedValue(null);

      await expect((service as any).assertCanSubmitBid('supplier-1', 'p1')).rejects.toMatchObject({
        response: { code: 'BID_NOTICE_REQUIRED' },
      });
    });

    it('直接采购·公告已发布·非受邀 → 拦截 INVITATION_REQUIRED（公告仅信息披露）', async () => {
      prisma.supplier.findUnique.mockResolvedValue(mockSupplier);
      prisma.bidProject.findUnique.mockResolvedValue({ ...futureProject, procurementMethod: '直接采购' });
      prisma.announcement.findFirst.mockResolvedValue({ id: 'ann-1' }); // 公告确已发布
      prisma.invitationRsvp = { findFirst: jest.fn().mockResolvedValue(null) };
      prisma.bidSupplier.findFirst.mockResolvedValue(null);

      await expect((service as any).assertCanSubmitBid('supplier-1', 'p1')).rejects.toMatchObject({
        response: { code: 'INVITATION_REQUIRED' },
      });
    });

    it('流程互换（2026-11-13）：邀请招标·非受邀 → 拦截 INVITATION_REQUIRED（互换后为邀请域）', async () => {
      prisma.supplier.findUnique.mockResolvedValue(mockSupplier);
      prisma.bidProject.findUnique.mockResolvedValue({ ...futureProject, procurementMethod: '邀请招标' });
      prisma.announcement.findFirst.mockResolvedValue({ id: 'ann-1' }); // 即使存在存量公告亦不豁免
      prisma.invitationRsvp = { findFirst: jest.fn().mockResolvedValue(null) };
      prisma.bidSupplier.findFirst.mockResolvedValue(null);

      await expect((service as any).assertCanSubmitBid('supplier-1', 'p1')).rejects.toMatchObject({
        response: { code: 'INVITATION_REQUIRED' },
      });
    });

    it('直接采购·公告已发布·受邀（候选行）→ 放行投递', async () => {
      prisma.supplier.findUnique.mockResolvedValue(mockSupplier);
      prisma.bidProject.findUnique.mockResolvedValue({ ...futureProject, procurementMethod: '直接采购' });
      prisma.announcement.findFirst.mockResolvedValue({ id: 'ann-1' });
      prisma.invitationRsvp = { findFirst: jest.fn().mockResolvedValue(null) };
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });

      await expect((service as any).assertCanSubmitBid('supplier-1', 'p1')).resolves.toBeTruthy();
    });

    it('listBidProjects：公开可见性含已发布公告解析的项目 + 阶段限定 DOWNLOAD/SUBMIT', async () => {
      const future = new Date(Date.now() + 3600_000);
      prisma.bidSupplier.findMany = jest.fn().mockResolvedValue([{ projectId: 'bp-inv' }]); // 受邀分支
      prisma.bidDocument.findMany.mockImplementation(async ({ where }: any) => {
        // openIds 查询（accessScope OPEN）与后续富化查询按 where 形状区分
        if (where?.accessScope === 'OPEN') return [{ bidProjectId: 'bp-doc' }];
        return [];
      });
      prisma.announcement.findMany = jest.fn().mockResolvedValue([{ relatedProjectCode: 'BID-ANN' }]);
      // 公告业务编号 → PMI 桥接（resolveDisplayCode/listBidProjects 均经此关联回 BidProject）
      prisma.projectManagementItem.findMany.mockImplementation(async ({ where }: any) => {
        if (where?.projectCode?.in) return [{ id: 'pmi-ann' }];
        return [];
      });
      const finalQueries: any[] = [];
      prisma.bidProject.findMany.mockImplementation(async ({ where }: any) => {
        finalQueries.push(where);
        // top-level id.in 查询：受邀明细（bp-inv=邀请招标放行——2026-11-12 互换后邀请域）
        // 与公开分支方式过滤（bp-doc/bp-ann=询比采购放行）
        if (where?.id?.in) {
          const known = [
            { id: 'bp-inv', procurementMethod: '邀请招标', projectManagementItemId: null, projectCode: 'BID-INV' },
            { id: 'bp-doc', procurementMethod: '询比采购' },
            { id: 'bp-ann', procurementMethod: '询比采购' },
          ];
          return known.filter(k => where.id.in.includes(k.id));
        }
        // 公告编号→项目桥接（OR[0].projectCode.in）→ 解析出 bp-ann
        if (where?.OR?.[0]?.projectCode?.in) return [{ id: 'bp-ann' }];
        // 主列表查询（OR 分支为 id.in）
        if (where?.OR) return [{ id: 'bp-inv', projectCode: 'X', name: 'N', stage: 'SUBMIT', deadline: future, openTime: future, createdAt: new Date() }];
        return [];                                                       // allProjectIds 计数查询
      });
      prisma.bidProject.count.mockResolvedValue(1);

      prisma.supplierBidSubmission.findMany.mockResolvedValue([{ projectId: 'bp-inv', status: 'draft' }]);
      const result = await service.listBidProjects(1, 20, {}, 'supplier-1');

      // 受邀项目查询：先按 id 取受邀项目（区分直接采购须公告发布）
      const invitedQuery = finalQueries.find(w => w?.id?.in?.includes('bp-inv'));
      expect(invitedQuery).toBeDefined();
      // 公告桥接：先按业务编号查 PMI，再 OR(内部编号, projectManagementItemId) 查 BidProject
      const bridgeQuery = finalQueries.find(w => w?.OR?.some((b: any) => b?.projectManagementItemId?.in?.includes('pmi-ann')));
      expect(bridgeQuery).toBeDefined();
      // 最终可见性 OR 分支：公开（bp-doc+bp-ann）与受邀（bp-inv）均限定 DOWNLOAD/SUBMIT
      const listWhere = finalQueries.find(w => w?.OR?.some((b: any) => b?.stage));
      expect(listWhere).toBeDefined();
      const orBranches = listWhere!.OR as any[];
      const openBranch = orBranches.find(b => b.id?.in?.includes('bp-ann'));
      expect(openBranch).toBeDefined();
      expect(openBranch!.id.in).toEqual(expect.arrayContaining(['bp-doc', 'bp-ann']));
      expect(openBranch!.deadline.gt).toBeInstanceOf(Date);
      expect(openBranch!.stage).toEqual({ in: ['DOWNLOAD', 'SUBMIT'] });
      // 受邀分支：同样限定投递阶段（OPENING+ 靠投标进展/开标大厅，不再混入可投标列表）
      const invitedBranch = orBranches.find(b => b.id?.in?.includes('bp-inv'));
      expect(invitedBranch).toBeDefined();
      expect(invitedBranch!.stage).toEqual({ in: ['DOWNLOAD', 'SUBMIT'] });
      expect(result.items[0]).toMatchObject({ id: 'bp-inv', mySubmissionStatus: 'draft' });
    });

    it('listBidProjects：直接采购公告仅信息披露——公告发布不对全体供应商开放（非受邀不可见）', async () => {
      const future = new Date(Date.now() + 3600_000);
      prisma.bidSupplier.findMany = jest.fn().mockResolvedValue([]); // 非受邀
      prisma.bidDocument.findMany.mockResolvedValue([]);
      prisma.announcement.findMany = jest.fn().mockResolvedValue([{ relatedProjectCode: 'ZJ-DIRECT-01' }]);
      prisma.projectManagementItem.findMany.mockResolvedValue([]);
      const queries: any[] = [];
      prisma.bidProject.findMany.mockImplementation(async ({ where }: any) => {
        queries.push(where);
        if (where?.OR?.[0]?.projectCode?.in) return [{ id: 'bp-direct' }]; // 公告编号直连内部编号
        if (where?.id?.in) return [{ id: 'bp-direct', procurementMethod: '直接采购' }]; // 公开分支方式过滤查询
        return [];
      });
      prisma.bidProject.count.mockResolvedValue(0);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([]);

      const result = await service.listBidProjects(1, 20, {}, 'supplier-1');
      expect(result.total).toBe(0);
      // 公开分支方式过滤确已执行（查询存在），且直接采购被排除出 openIds
      const scopeFilter = queries.find(w => w?.id?.in?.includes('bp-direct'));
      expect(scopeFilter).toBeDefined();
    });

    it('listBidProjects：直接采购受邀即显示（2026-11-12 流程互换推翻「须等公告」——互换后直接采购不发采购公告，无公告可等）', async () => {
      prisma.bidSupplier.findMany = jest.fn().mockResolvedValue([{ projectId: 'bp-direct' }]);
      prisma.bidDocument.findMany.mockResolvedValue([]);
      prisma.announcement.findMany = jest.fn().mockResolvedValue([]); // 公告未发布（互换后也不会发采购公告）
      prisma.projectManagementItem.findMany.mockResolvedValue([]);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([]);

      const listWheres: any[] = [];
      prisma.bidProject.findMany.mockImplementation(async ({ where }: any) => {
        if (where?.OR) { listWheres.push(where); return []; }
        if (where?.id?.in?.includes('bp-direct')) {
          return [{ id: 'bp-direct', procurementMethod: '直接采购', projectManagementItemId: null, projectCode: 'ZJ-DIRECT-01' }];
        }
        return [];
      });
      prisma.bidProject.count.mockResolvedValue(0);

      await service.listBidProjects(1, 20, {}, 'supplier-1');
      // 受邀分支不再被公告门控：确认参加（BidSupplier 行）即入可见集
      const invitedBranch = listWheres.flatMap(w => w.OR ?? []).find((b: any) => b?.id?.in?.includes('bp-direct'));
      expect(invitedBranch).toBeDefined();
      expect(invitedBranch!.stage).toEqual({ in: ['DOWNLOAD', 'SUBMIT'] });
    });
  });

  describe('listOpeningRecords（大厅公开视图）', () => {
    const mockRecords = [
      { id: 'r-1', bidSupplierId: 'bs-1', supplierName: '四川川水建设工程有限公司', amount: '4200000', period: '120 日历天', qualityTarget: '合格', bondStatus: '已缴纳', decryptResult: '解密成功', confirmStatus: '待供应商确认', confirmedAt: null, objectionReason: null, handleResult: null, handledBy: null, createdAt: new Date('2026-08-17T09:00:00Z') },
      { id: 'r-2', bidSupplierId: 'bs-2', supplierName: '成都华建地质工程科技有限公司', amount: '3980000', period: '110 日历天', qualityTarget: '优良', bondStatus: '保函有效', decryptResult: '解密成功', confirmStatus: '供应商已确认', confirmedAt: new Date('2026-08-17T09:05:00Z'), objectionReason: '异议已处理', handleResult: '维持原记录', handledBy: 'user-host', createdAt: new Date('2026-08-17T09:02:00Z') },
    ];

    it('OPENING 阶段返回全部记录（createdAt 升序）且剥离异议过程字段', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidOpeningRecord.findMany.mockResolvedValue(mockRecords);

      const result = await service.listOpeningRecords('supplier-1', 'project-1');

      expect(prisma.bidOpeningRecord.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { projectId: 'project-1' }, orderBy: { createdAt: 'asc' } }),
      );
      expect(result.records).toHaveLength(2);
      expect(result.records[0]).toMatchObject({ supplierName: '四川川水建设工程有限公司', amount: '4200000' });
      expect(result.records[1].confirmStatus).toBe('供应商已确认');
      // 脱敏口径：select 白名单不含异议裁决过程字段——jest mock 不过滤字段（返回原对象），
      // 故以 select 断言契约（Prisma 运行时按 select 下发，不含即不返回）。
      const select = prisma.bidOpeningRecord.findMany.mock.calls[0][0].select;
      for (const f of ['objectionReason', 'handleResult', 'handledBy', 'handledAt']) {
        expect(select[f]).toBeUndefined();
      }
      expect(select.confirmStatus).toBe(true);
      expect(select.customFields).toBe(true); // A-113：动态唱标字段值随行下发
    });

    it('A-113：项目未配置 openingFieldConfig → fieldConfig 回落默认四字段（与主持端 draft 同源）', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidOpeningRecord.findMany.mockResolvedValue(mockRecords);

      const result = await service.listOpeningRecords('supplier-1', 'project-1');

      expect(result.fieldConfig.fields.map((f: any) => f.key)).toEqual(['amount', 'period', 'qualityTarget', 'bondStatus']);
      expect(prisma.bidProject.findUnique.mock.calls[0][0].select.openingFieldConfig).toBe(true);
    });

    it('A-113：项目已配置动态字段 → fieldConfig 原样透传（两表同一 config 渲染）', async () => {
      const configured = {
        fields: [
          { key: 'amount', label: '报价', type: 'text', required: true, prefillFrom: 'amount' },
          { key: 'technicalProposal', label: '技术方案概述', type: 'text' },
          { key: 'period', label: '工期', type: 'text', required: true, prefillFrom: 'period' },
          { key: 'qualityTarget', label: '质量承诺', type: 'text', required: true, prefillFrom: 'qualityTarget' },
          { key: 'bondStatus', label: '保证金', type: 'select', options: ['已缴纳', '未缴纳'], required: true, prefillFrom: 'bondStatus' },
        ],
      };
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', openingFieldConfig: configured });
      prisma.bidOpeningRecord.findMany.mockResolvedValue(mockRecords);

      const result = await service.listOpeningRecords('supplier-1', 'project-1');

      expect(result.fieldConfig.fields).toEqual(configured.fields);
    });

    it('EVALUATING/ARCHIVED 阶段同样可见（唱标信息开标后属公开信息）', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ARCHIVED' });
      prisma.bidOpeningRecord.findMany.mockResolvedValue(mockRecords);

      const result = await service.listOpeningRecords('supplier-1', 'project-1');
      expect(result.records).toHaveLength(2);
    });

    it('dual-v2：记录附带 amountUnit=万元标记（裸数字勿按元渲染）；旧轨 → null', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING' });
      prisma.bidOpeningRecord.findMany.mockResolvedValue([
        { ...mockRecords[0], amount: '153.95' },
        { ...mockRecords[1], amount: '3980000' },
      ]);
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'bs-1', supplierId: 'supplier-1' },
        { id: 'bs-2', supplierId: 'supplier-2' },
      ]);
      prisma.supplierBidSubmission.findMany.mockResolvedValue([
        { supplierId: 'supplier-1', envelopeVersion: 'dual-v2' },
        { supplierId: 'supplier-2', envelopeVersion: 'legacy' },
      ]);

      const result = await service.listOpeningRecords('supplier-1', 'project-1');

      expect(result.records[0]).toMatchObject({ amount: '153.95', amountUnit: '万元' });
      expect(result.records[1]).toMatchObject({ amount: '3980000', amountUnit: null });
    });

    it('开标前（SUBMIT）→ 400 OPENING_NOT_STARTED', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT' });

      await expect(service.listOpeningRecords('supplier-1', 'project-1'))
        .rejects.toMatchObject({ response: { code: 'OPENING_NOT_STARTED' } });
      expect(prisma.bidOpeningRecord.findMany).not.toHaveBeenCalled();
    });

    it('非本项目投标人 → 403 NOT_PROJECT_MEMBER', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue(null);

      await expect(service.listOpeningRecords('supplier-1', 'project-1'))
        .rejects.toMatchObject({ response: { code: 'NOT_PROJECT_MEMBER' } });
      expect(prisma.bidOpeningRecord.findMany).not.toHaveBeenCalled();
    });

    it('项目不存在 → 400 NOT_FOUND', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-1' });
      prisma.bidProject.findUnique.mockResolvedValue(null);

      await expect(service.listOpeningRecords('supplier-1', 'project-1'))
        .rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
    });
  });

  describe('证书有效期时点闸门（D2，T3/T4）', () => {
    const VALID_PUBKEY = `04${'ef'.repeat(64)}`;
    const BIND_INPUT = { certSn: 'SN-V', certDn: 'CN=四川水发建设有限公司,O=测试', publicKey: VALID_PUBKEY };

    it('bindCert 携带已过期 expiresAt → 400 BIND_CERT_EXPIRED（时点闸门①）', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      await expect(service.bindCert('supplier-1', {
        ...BIND_INPUT, expiresAt: new Date(Date.now() - 86_400_000).toISOString(),
      })).rejects.toMatchObject({ response: { code: 'BIND_CERT_EXPIRED' } });
      expect(prisma.supplierCert.create).not.toHaveBeenCalled();
    });

    it('bindCert 有效期区间非法（notBefore>expiresAt）→ 400 INVALID_VALIDITY', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      await expect(service.bindCert('supplier-1', {
        ...BIND_INPUT,
        notBefore: new Date(Date.now() + 10 * 86_400_000).toISOString(),
        expiresAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      })).rejects.toMatchObject({ response: { code: 'INVALID_VALIDITY' } });
    });

    it('bindCert 非 ISO 有效期 → 400 INVALID_VALIDITY', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      await expect(service.bindCert('supplier-1', { ...BIND_INPUT, expiresAt: 'not-a-date' }))
        .rejects.toMatchObject({ response: { code: 'INVALID_VALIDITY' } });
    });

    it('bindCert 带 60 天有效期（D1v2 mock 口径）→ create data 携带 notBefore/expiresAt', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      prisma.supplierCert.findUnique.mockResolvedValue(null);
      prisma.supplierCert.updateMany.mockResolvedValue({ count: 0 });
      prisma.supplierCert.create.mockResolvedValue({ id: 'cert-v' });
      prisma.supplier.update.mockResolvedValue({});
      const expiresAt = new Date(Date.now() + 60 * 86_400_000).toISOString();
      const notBefore = new Date().toISOString();
      await service.bindCert('supplier-1', { ...BIND_INPUT, notBefore, expiresAt });
      expect(prisma.supplierCert.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ notBefore: new Date(notBefore), expiresAt: new Date(expiresAt) }),
      }));
    });

  });

  describe('投标回执签名口径统一 + 签时快照（D5/D4，T7）', () => {
    const PUB = `04${'cd'.repeat(64)}`;
    const activeCert = { id: 'cert-r', supplierId: 'supplier-1', certSn: 'SN-R', publicKey: PUB, bindingStatus: 'ACTIVE' };

    it('无 ACTIVE 证书 → 签署 400 SM2_PUBLIC_KEY_MISSING（不回退旧列）', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub-1', supplierId: 'supplier-1', createdAt: new Date() });
      prisma.supplierCert.findFirst.mockResolvedValue(null);
      prisma.supplier.findUnique.mockResolvedValue({ sm2PublicKey: PUB }); // 旧列即使有值也不放行
      await expect(service.signSubmissionReceipt('sub-1', 'supplier-1', 'sig'))
        .rejects.toMatchObject({ response: { code: 'SM2_PUBLIC_KEY_MISSING' } });
    });

    it('签署：ACTIVE 证书公钥验签 + 快照（certSn/certPublicKey）随证据落库', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        id: 'sub-1', supplierId: 'supplier-1', projectId: 'p1', createdAt: new Date(),
        envelope: null, fileHash: 'fh', receiptSignature: null,
      });
      prisma.supplierCert.findFirst.mockResolvedValue(activeCert);
      signature.verify.mockReturnValue(true);
      prisma.supplierBidSubmission.update.mockResolvedValue({ id: 'sub-1' });
      await service.signSubmissionReceipt('sub-1', 'supplier-1', 'sig-hex');
      expect(signature.verify).toHaveBeenCalledWith(expect.any(String), 'sig-hex', PUB);
      expect(prisma.supplierBidSubmission.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          receiptSignature: expect.objectContaining({ signature: 'sig-hex', certSn: 'SN-R', certPublicKey: PUB }),
        }),
      }));
    });

    it('复验：快照公钥优先——签署后撤销证书（无 ACTIVE）复验仍 verified=true', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        id: 'sub-1', supplierId: 'supplier-1',
        receiptSignature: { payload: { v: 1 }, signature: 'sig-old', algorithm: 'SM2/SM3', verifiedAt: '2026-09-17T00:00:00Z', certSn: 'SN-R', certPublicKey: PUB },
      });
      prisma.supplierCert.findFirst.mockResolvedValue(null);
      signature.verify.mockReturnValue(true);
      const r = await service.verifySubmissionReceipt('sub-1', 'supplier-1');
      expect(r).toMatchObject({ signed: true, verified: true });
      expect(signature.verify).toHaveBeenCalledWith(expect.any(String), 'sig-old', PUB);
      expect(prisma.supplier.findUnique).not.toHaveBeenCalled(); // 有快照即不查旧列
    });

    it('复验：存量记录无快照 → 回退 Supplier.sm2PublicKey 旧列（零迁移兼容）', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        id: 'sub-1', supplierId: 'supplier-1',
        receiptSignature: { payload: { v: 1 }, signature: 'sig-old', algorithm: 'SM2/SM3', verifiedAt: '2026-08-01T00:00:00Z' },
      });
      prisma.supplier.findUnique.mockResolvedValue({ sm2PublicKey: PUB });
      signature.verify.mockReturnValue(true);
      const r = await service.verifySubmissionReceipt('sub-1', 'supplier-1');
      expect(r).toMatchObject({ signed: true, verified: true, certSn: null });
    });

    it('复验：快照与旧列皆缺 → signed/verified=false + reason SM2_PUBLIC_KEY_MISSING（确定性状态）', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({
        id: 'sub-1', supplierId: 'supplier-1',
        receiptSignature: { payload: { v: 1 }, signature: 'sig-old', algorithm: 'SM2/SM3', verifiedAt: '2026-08-01T00:00:00Z' },
      });
      prisma.supplier.findUnique.mockResolvedValue({ sm2PublicKey: null });
      const r = await service.verifySubmissionReceipt('sub-1', 'supplier-1');
      expect(r).toMatchObject({ signed: true, verified: false, reason: 'SM2_PUBLIC_KEY_MISSING' });
    });
  });

  describe('bindCert / revokeCert（CA 证书绑定，双信封 v2）', () => {
    // SM2 公钥：04 + 128 hex（130 位）
    const VALID_PUBKEY = `04${'ab'.repeat(64)}`;
    const BIND_INPUT = {
      certSn: 'SN-001',
      certDn: 'CN=四川水发建设有限公司,O=测试CA中心',
      publicKey: VALID_PUBKEY,
    };

    it('绑定成功：DN 与企业名一致 → 创建 ACTIVE 证书 + 回填 sm2PublicKey + 旧 ACTIVE 证书转 REVOKED（一证一 ACTIVE）', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      prisma.supplierCert.findUnique.mockResolvedValue(null);
      prisma.supplierCert.updateMany.mockResolvedValue({ count: 1 });
      prisma.supplierCert.create.mockResolvedValue({ id: 'cert-1', supplierId: 'supplier-1', certSn: 'SN-001', bindingStatus: 'ACTIVE' });
      prisma.supplier.update.mockResolvedValue({});

      const result = await service.bindCert('supplier-1', BIND_INPUT);

      // 创建新证（bindingStatus 默认 ACTIVE）
      expect(prisma.supplierCert.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            supplierId: 'supplier-1',
            certSn: 'SN-001',
            certDn: 'CN=四川水发建设有限公司,O=测试CA中心',
            publicKey: VALID_PUBKEY,
            alg: 'SM2',
          }),
        }),
      );
      // 同供应商旧 ACTIVE 证书先 REVOKED（换证/挂失语义：一证一 ACTIVE）；只撤旧方式绑定行，CA 绑定行不在此列
      expect(prisma.supplierCert.updateMany).toHaveBeenCalledWith({
        where: { supplierId: 'supplier-1', bindingStatus: 'ACTIVE', credentialScheme: 'legacy-raw-sm2' },
        data: expect.objectContaining({ bindingStatus: 'REVOKED', revokedAt: expect.any(Date) }),
      });
      // 存量列回填：激活 SM2 验签
      expect(prisma.supplier.update).toHaveBeenCalledWith({
        where: { id: 'supplier-1' },
        data: { sm2PublicKey: VALID_PUBKEY },
      });
      expect(result.cert).toMatchObject({ id: 'cert-1', bindingStatus: 'ACTIVE' });
    });

    it('DN 不匹配：CN 为别家公司 → 400 DN_MISMATCH，不落库', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      prisma.supplierCert.findUnique.mockResolvedValue(null);

      await expect(service.bindCert('supplier-1', { ...BIND_INPUT, certDn: 'CN=别家公司,O=测试' }))
        .rejects.toMatchObject({ response: { code: 'DN_MISMATCH' } });
      expect(prisma.supplierCert.create).not.toHaveBeenCalled();
      expect(prisma.supplier.update).not.toHaveBeenCalled();
    });

    it('公钥格式非法（05 开头）→ 400 INVALID_PUBLIC_KEY（复用 SignatureService.isValidPublicKey）', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      signature.isValidPublicKey.mockReturnValueOnce(false);

      await expect(service.bindCert('supplier-1', { ...BIND_INPUT, publicKey: `05${'ab'.repeat(64)}` }))
        .rejects.toMatchObject({ response: { code: 'INVALID_PUBLIC_KEY' } });
      // 格式判定委托给注入的 SignatureService（与验签同一口径，无正则复制）
      expect(signature.isValidPublicKey).toHaveBeenCalledWith(`05${'ab'.repeat(64)}`);
      expect(prisma.supplierCert.create).not.toHaveBeenCalled();
    });

    it('certSn 已被 ACTIVE 绑定（任何供应商）→ 409 CERT_SN_EXISTS', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      prisma.supplierCert.findUnique.mockResolvedValue({ id: 'cert-other', supplierId: 'supplier-OTHER', certSn: 'SN-001', bindingStatus: 'ACTIVE' });

      await expect(service.bindCert('supplier-1', BIND_INPUT))
        .rejects.toMatchObject({ response: { code: 'CERT_SN_EXISTS' } });
      expect(prisma.supplierCert.create).not.toHaveBeenCalled();
      expect(prisma.supplier.update).not.toHaveBeenCalled();
    });

    it('certSn 被其他供应商 REVOKED 持有 → 409 CERT_SN_EXISTS（certSn 全局唯一，不转移所有权）', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      prisma.supplierCert.findUnique.mockResolvedValue({ id: 'cert-other', supplierId: 'supplier-OTHER', certSn: 'SN-001', bindingStatus: 'REVOKED' });

      await expect(service.bindCert('supplier-1', BIND_INPUT))
        .rejects.toMatchObject({ response: { code: 'CERT_SN_EXISTS' } });
      expect(prisma.supplierCert.create).not.toHaveBeenCalled();
    });

    it('并发竞态：findUnique 检查双双通过后 create 撞 certSn 唯一约束（P2002）→ 409 CERT_SN_EXISTS 而非裸 500', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      // 竞态窗口：检查时另一并发请求尚未落库 → findUnique(null)，create 时才撞唯一约束
      prisma.supplierCert.findUnique.mockResolvedValue(null);
      const p2002: any = new Error('Unique constraint failed on the fields: (`certSn`)');
      p2002.code = 'P2002';
      prisma.supplierCert.create.mockRejectedValue(p2002);

      await expect(service.bindCert('supplier-1', BIND_INPUT))
        .rejects.toMatchObject({ response: { code: 'CERT_SN_EXISTS' } });
    });

    it('同名撤销证重绑：本供应商 REVOKED 证原行复用（update 置回 ACTIVE），不新建', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      prisma.supplierCert.findUnique.mockResolvedValue({ id: 'cert-old', supplierId: 'supplier-1', certSn: 'SN-001', bindingStatus: 'REVOKED', credentialScheme: 'legacy-raw-sm2' });
      prisma.supplierCert.updateMany.mockResolvedValue({ count: 0 });
      prisma.supplierCert.update.mockResolvedValue({ id: 'cert-old', supplierId: 'supplier-1', certSn: 'SN-001', bindingStatus: 'ACTIVE' });
      prisma.supplier.update.mockResolvedValue({});

      const result = await service.bindCert('supplier-1', { ...BIND_INPUT, certDn: 'CN=四川水发建设有限公司,O=测试' });

      expect(prisma.supplierCert.create).not.toHaveBeenCalled();
      expect(prisma.supplierCert.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'cert-old' },
          data: expect.objectContaining({ bindingStatus: 'ACTIVE', revokedAt: null, publicKey: VALID_PUBKEY }),
        }),
      );
      expect(prisma.supplier.update).toHaveBeenCalledWith({
        where: { id: 'supplier-1' },
        data: { sm2PublicKey: VALID_PUBKEY },
      });
      expect(result.cert).toMatchObject({ id: 'cert-old', bindingStatus: 'ACTIVE' });
    });

    it('撤销：置 REVOKED+revokedAt，并按 envelope.certSn 统计未开标依赖提交数', async () => {
      prisma.supplierCert.findUnique.mockResolvedValue({
        id: 'cert-1', supplierId: 'supplier-1', certSn: 'SN-001', bindingStatus: 'ACTIVE', credentialScheme: 'legacy-raw-sm2',
      });
      prisma.supplierCert.update.mockResolvedValue({
        id: 'cert-1', supplierId: 'supplier-1', certSn: 'SN-001', bindingStatus: 'REVOKED', revokedAt: new Date(),
      });
      prisma.supplierBidSubmission.count.mockResolvedValue(2);

      const result = await service.revokeCert('supplier-1', 'cert-1');

      expect(prisma.supplierCert.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'cert-1' },
          data: expect.objectContaining({ bindingStatus: 'REVOKED', revokedAt: expect.any(Date) }),
        }),
      );
      // Prisma Json path 过滤：envelope->>'certSn' = certSn
      expect(prisma.supplierBidSubmission.count).toHaveBeenCalledWith({
        where: { envelope: { path: ['certSn'], equals: 'SN-001' } },
      });
      expect(result.pendingSubmissions).toBe(2);
      expect(result).toMatchObject({ id: 'cert-1', bindingStatus: 'REVOKED' });
    });

    it('撤销他人证书 → 403 FORBIDDEN', async () => {
      prisma.supplierCert.findUnique.mockResolvedValue({
        id: 'cert-other', supplierId: 'supplier-OTHER', certSn: 'SN-X', bindingStatus: 'ACTIVE', credentialScheme: 'legacy-raw-sm2',
      });

      await expect(service.revokeCert('supplier-1', 'cert-other'))
        .rejects.toMatchObject({ response: { code: 'FORBIDDEN' } });
      expect(prisma.supplierCert.update).not.toHaveBeenCalled();
    });

    // ── 2026-12-16 堵后门：这两个旧方式接口不能再撤掉、也不能复活 CA 证书绑定 ──
    // （取消 CA 绑定要验登录密码、看在途业务，走专用接口；旧接口两样都没有）

    it('撤销：CA 证书绑定行 → 400 CA_BINDING_USE_UNBIND，不写库', async () => {
      prisma.supplierCert.findUnique.mockResolvedValue({
        id: 'cert-ca', supplierId: 'supplier-1', certSn: 'ca-00000000-0000-0000-0000-000000000001',
        bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7',
      });

      await expect(service.revokeCert('supplier-1', 'cert-ca'))
        .rejects.toMatchObject({ status: 400, response: { code: 'CA_BINDING_USE_UNBIND' } });
      expect(prisma.supplierCert.update).not.toHaveBeenCalled();
    });

    it('撤销：绑定方式认不出的行同样拒绝——只放行旧方式绑定行', async () => {
      prisma.supplierCert.findUnique.mockResolvedValue({
        id: 'cert-x', supplierId: 'supplier-1', certSn: 'SN-X', bindingStatus: 'ACTIVE', credentialScheme: 'something-new',
      });

      await expect(service.revokeCert('supplier-1', 'cert-x'))
        .rejects.toMatchObject({ status: 400, response: { code: 'CA_BINDING_USE_UNBIND' } });
      expect(prisma.supplierCert.update).not.toHaveBeenCalled();
    });

    it('旧方式绑定：生效中有 CA 绑定 → 409 CA_BINDING_ACTIVE，不写库（否则事务里「旧 ACTIVE → REVOKED」会把 CA 绑定一并撤掉）', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      prisma.supplierCert.findUnique.mockResolvedValue(null);
      prisma.supplierCert.findFirst.mockResolvedValue({ id: 'cert-ca' });

      await expect(service.bindCert('supplier-1', BIND_INPUT))
        .rejects.toMatchObject({ status: 409, response: { code: 'CA_BINDING_ACTIVE' } });
      expect(prisma.supplierCert.updateMany).not.toHaveBeenCalled();
      expect(prisma.supplierCert.create).not.toHaveBeenCalled();
      expect(prisma.supplier.update).not.toHaveBeenCalled();
    });

    it('旧方式绑定：本账号已撤销的 CA 绑定行不能按同序列号「重绑」复活 → 409 CA_BINDING_ROW_PROTECTED，不写库', async () => {
      // 此前：同号的已撤销行会被「原行复用、置回生效」——CA 绑定行不验密码、不过门禁就复活了，证书引用还原样留着
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
      const caRow = {
        id: 'cert-ca-old', supplierId: 'supplier-1', certSn: 'ca-00000000-0000-0000-0000-000000000002',
        bindingStatus: 'REVOKED', credentialScheme: 'scca-pkcs7',
      };
      prisma.supplierCert.findUnique.mockResolvedValue(caRow);

      await expect(service.bindCert('supplier-1', { ...BIND_INPUT, certSn: caRow.certSn }))
        .rejects.toMatchObject({ status: 409, response: { code: 'CA_BINDING_ROW_PROTECTED' } });
      // 原行不改、不新建、旧绑定不动、验签公钥不动
      expect(prisma.supplierCert.update).not.toHaveBeenCalled();
      expect(prisma.supplierCert.updateMany).not.toHaveBeenCalled();
      expect(prisma.supplierCert.create).not.toHaveBeenCalled();
      expect(prisma.supplier.update).not.toHaveBeenCalled();
    });
  });

  describe('getActiveAdminCert（管理方公钥公开端点，双信封 v2 投递端取用）', () => {
    it('存在 active 证书 → 返回 adminCertId/publicKey/certDn 三字段（adminCertId = 证书行 id）', async () => {
      prisma.adminEncryptionCert.findFirst.mockResolvedValue({
        id: 'admin-cert-1',
        publicKey: `04${'cd'.repeat(64)}`,
        certDn: 'CN=蜀水云采平台管理方,O=四川省水利发展集团有限公司',
        active: true,
        createdAt: new Date('2026-08-20T00:00:00Z'),
      });

      const result = await service.getActiveAdminCert();

      expect(prisma.adminEncryptionCert.findFirst).toHaveBeenCalledWith({ where: { active: true } });
      expect(result).toEqual({
        adminCertId: 'admin-cert-1',
        publicKey: `04${'cd'.repeat(64)}`,
        certDn: 'CN=蜀水云采平台管理方,O=四川省水利发展集团有限公司',
      });
    });

    it('无 active 证书 → 409 ADMIN_CERT_MISSING（bootstrap 后不应发生，兜底）', async () => {
      prisma.adminEncryptionCert.findFirst.mockResolvedValue(null);

      await expect(service.getActiveAdminCert())
        .rejects.toMatchObject({ response: { code: 'ADMIN_CERT_MISSING' } });
    });
  });

  // ═══ 服务端投递入口关闭 dual-v2（本地票 136m，2026-12-04）：仅接受 SCCA dual-v3 ═══
  // fixture 用 @water-erp/ukey 生产函数构造完整合法的 dual-v2 信封（真实 SM2/SM4 密封件 + 有效双证 + 真签名），
  // 确保不是靠信封畸形撞进报错，而是服务端入口显式拒收任何非 dual-v3 投递。
  describe('submitBid 拒收 dual-v2 投递（本地票 136m，仅接受 dual-v3）', () => {
    const adminKp = ukeySm2.generateKeyPairHex();
    const supplierKp = ukeySm2.generateKeyPairHex();
    const DUAL_CERT_SN = 'MOCK-CERT-DUAL-0001';
    const FIELDS: SealedFields = { price: '980000.00', deliveryPeriod: '540', qualityCommitment: '合格' };
    const NONCE = 'n-dual-test-0001';
    const ORIG_FLAG = process.env.BID_DUAL_ENVELOPE;
    const EXPECTED_CLOSED_MSG = '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递';

    let DUAL_TECH_SHA = '';
    const dualAsset = (id = 'fa-dual-1', role = 'technical') => ({
      id, key: `uploads/2026-08-20/dual/couter-${role}.bin`, originalName: `${role}.pdf.enc`,
      mimeType: 'application/pdf', size: 2048, sha256: DUAL_TECH_SHA, category: 'bid_document',
      uploaderId: 'user-1', clientEncrypted: true, encrypted: false, sealedPath: null,
    });

    async function buildDualSubmission(overrides?: {
      envelope?: Partial<DualEnvelope>;
    }): Promise<{ envelope: DualEnvelope; signature: string }> {
      const dekF = { keyHex: randomHex(16), ivHex: randomHex(16) };
      const dekS = { keyHex: randomHex(16), ivHex: randomHex(16) };
      const dekA = { keyHex: randomHex(16), ivHex: randomHex(16) };
      const envelope: DualEnvelope = {
        version: 'dual-v2',
        certSn: DUAL_CERT_SN,
        adminCertId: 'cert-admin-1',
        files: {
          technical: {
            sha256: DUAL_TECH_SHA,
            kself: sm2EncryptHex(supplierKp.publicKey, Buffer.from(wrapDekJson(dekS), 'utf8').toString('hex')),
            kadmin: sm2EncryptHex(adminKp.publicKey, Buffer.from(wrapDekJson(dekA), 'utf8').toString('hex')),
          },
        },
        sealedFields: {
          cipher: sm4Encrypt(dekF.keyHex, dekF.ivHex, Buffer.from(canonicalJson({ fields: FIELDS, nonce: NONCE }), 'utf8').toString('hex')),
          kself: sm2EncryptHex(supplierKp.publicKey, Buffer.from(wrapDekJson(dekF), 'utf8').toString('hex')),
          fieldsSha256: await sha256Hex(canonicalJson(FIELDS)),
        },
        fieldsCommit: await computeFieldsCommit(FIELDS, NONCE),
        ...overrides?.envelope,
      };
      const signature = signEnvelopeMsg(await canonicalEnvelopeHash(envelope), supplierKp.privateKey);
      return { envelope, signature };
    }

    function expectNoSubmitSideEffects() {
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.supplierBidSubmission.create).not.toHaveBeenCalled();
      expect(prisma.supplierBidSubmission.update).not.toHaveBeenCalled();
      expect(prisma.bidSupplier.create).not.toHaveBeenCalled();
      expect(prisma.bidSupplier.update).not.toHaveBeenCalled();
      expect(prisma.fileAsset.update).not.toHaveBeenCalled();
      expect(prisma.adminEncryptionCert.findFirst).not.toHaveBeenCalled();
      expect(prisma.supplierCert.findFirst).not.toHaveBeenCalled();
      expect(bidBackup.stageBackup).not.toHaveBeenCalled();
      expect(bidBackup.persistBackup).not.toHaveBeenCalled();
      expect(minioClient.getObject).not.toHaveBeenCalled();
      expect(minioClient.putObject).not.toHaveBeenCalled();
    }

    beforeAll(async () => {
      DUAL_TECH_SHA = await sha256Hex(Buffer.from('技术标投标文件（dual-v2 拒收测试）—蜀水云采·智慧水发', 'utf8'));
    });

    afterEach(() => {
      if (ORIG_FLAG === undefined) delete process.env.BID_DUAL_ENVELOPE;
      else process.env.BID_DUAL_ENVELOPE = ORIG_FLAG;
    });

    beforeEach(() => {
      jest.clearAllMocks();
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED', userId: 'user-1' });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'project-1', projectCode: 'BID-X', stage: 'SUBMIT',
        deadline: new Date(Date.now() + 3600_000), bondRequired: false,
      });
      prisma.announcement.findFirst.mockResolvedValue({ id: 'notice-1' });
      prisma.fileAsset.findMany.mockResolvedValue([dualAsset()]);
      prisma.fileAsset.findUnique.mockResolvedValue(dualAsset());
      prisma.fileAsset.update.mockResolvedValue(dualAsset());
      prisma.adminEncryptionCert.findFirst.mockResolvedValue({ id: 'cert-admin-1', publicKey: adminKp.publicKey, active: true });
      prisma.supplierCert.findFirst.mockResolvedValue({
        id: 'sc-1', supplierId: 'supplier-1', certSn: DUAL_CERT_SN,
        publicKey: supplierKp.publicKey, bindingStatus: 'ACTIVE',
      });
      prisma.supplierBidSubmission.create.mockResolvedValue({ id: 'sub-dual-1', status: 'submitted' });
      prisma.supplierBidSubmission.update.mockResolvedValue({ id: 'sub-dual-1', status: 'draft' });
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      prisma.bidSupplier.create.mockResolvedValue({ id: 'bs-dual-1' });
    });

    it('合法且完备的 dual-v2 信封（未设 BID_DUAL_ENVELOPE）→ 400 LEGACY_TRACK_CLOSED，零落库零备份零验签', async () => {
      delete process.env.BID_DUAL_ENVELOPE;
      const { envelope, signature } = await buildDualSubmission();

      let caught: unknown;
      try {
        await service.submitBid('supplier-1', 'project-1', {
          technicalFileAssetId: 'fa-dual-1', bidPrice: '980000', envelope, signature,
        } as any);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(BadRequestException);
      const body = (caught as BadRequestException).getResponse() as { code?: string; error?: string };
      expect(body).toEqual({
        code: 'LEGACY_TRACK_CLOSED',
        error: EXPECTED_CLOSED_MSG,
      });
      expect(body.error).not.toMatch(/dual-v2|平台代解密/);
      expectNoSubmitSideEffects();
    });

    it('环境变量 BID_DUAL_ENVELOPE 已废除：设为 true 或 false 传入合法 dual-v2 均 400 LEGACY_TRACK_CLOSED 零副作用', async () => {
      const { envelope, signature } = await buildDualSubmission();

      for (const flagValue of ['true', 'false']) {
        jest.clearAllMocks();
        prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
        prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED', userId: 'user-1' });
        prisma.bidProject.findUnique.mockResolvedValue({
          id: 'project-1', projectCode: 'BID-X', stage: 'SUBMIT',
          deadline: new Date(Date.now() + 3600_000), bondRequired: false,
        });
        prisma.announcement.findFirst.mockResolvedValue({ id: 'notice-1' });
        prisma.fileAsset.findMany.mockResolvedValue([dualAsset()]);
        prisma.fileAsset.findUnique.mockResolvedValue(dualAsset());
        prisma.adminEncryptionCert.findFirst.mockResolvedValue({ id: 'cert-admin-1', publicKey: adminKp.publicKey, active: true });
        prisma.supplierCert.findFirst.mockResolvedValue({
          id: 'sc-1', supplierId: 'supplier-1', certSn: DUAL_CERT_SN,
          publicKey: supplierKp.publicKey, bindingStatus: 'ACTIVE',
        });

        process.env.BID_DUAL_ENVELOPE = flagValue;
        await expect(
          service.submitBid('supplier-1', 'project-1', {
            technicalFileAssetId: 'fa-dual-1', envelope, signature,
          } as any),
        ).rejects.toMatchObject({ response: { code: 'LEGACY_TRACK_CLOSED', error: EXPECTED_CLOSED_MSG } });
        expectNoSubmitSideEffects();
      }
    });

    it('伪造/未知 envelope.version（junk-v1、无 v3 三件套的 dual-v3）→ 400 LEGACY_TRACK_CLOSED 零副作用', async () => {
      const { envelope, signature } = await buildDualSubmission();

      for (const fakeVersion of ['junk-v1', 'dual-v3']) {
        jest.clearAllMocks();
        prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
        prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED', userId: 'user-1' });
        prisma.bidProject.findUnique.mockResolvedValue({
          id: 'project-1', projectCode: 'BID-X', stage: 'SUBMIT',
          deadline: new Date(Date.now() + 3600_000), bondRequired: false,
        });
        prisma.announcement.findFirst.mockResolvedValue({ id: 'notice-1' });
        prisma.fileAsset.findMany.mockResolvedValue([dualAsset()]);

        await expect(
          service.submitBid('supplier-1', 'project-1', {
            technicalFileAssetId: 'fa-dual-1',
            envelope: { ...envelope, version: fakeVersion },
            signature,
          } as any),
        ).rejects.toMatchObject({ response: { code: 'LEGACY_TRACK_CLOSED', error: EXPECTED_CLOSED_MSG } });
        expectNoSubmitSideEffects();
      }
    });

    it('已有 draft 或 withdrawn 行时传入合法 dual-v2 信封 → 同样 400 LEGACY_TRACK_CLOSED 零副作用', async () => {
      const { envelope, signature } = await buildDualSubmission();

      for (const existingRow of [
        { id: 'draft-1', status: 'draft' },
        { id: 'withdrawn-1', status: 'withdrawn' },
      ]) {
        jest.clearAllMocks();
        prisma.supplierBidSubmission.findUnique.mockResolvedValue(existingRow);
        prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED', userId: 'user-1' });
        prisma.bidProject.findUnique.mockResolvedValue({
          id: 'project-1', projectCode: 'BID-X', stage: 'SUBMIT',
          deadline: new Date(Date.now() + 3600_000), bondRequired: false,
        });
        prisma.announcement.findFirst.mockResolvedValue({ id: 'notice-1' });
        prisma.fileAsset.findMany.mockResolvedValue([dualAsset()]);
        prisma.fileAsset.findUnique.mockResolvedValue(dualAsset());
        prisma.adminEncryptionCert.findFirst.mockResolvedValue({ id: 'cert-admin-1', publicKey: adminKp.publicKey, active: true });
        prisma.supplierCert.findFirst.mockResolvedValue({
          id: 'sc-1', supplierId: 'supplier-1', certSn: DUAL_CERT_SN,
          publicKey: supplierKp.publicKey, bindingStatus: 'ACTIVE',
        });

        await expect(
          service.submitBid('supplier-1', 'project-1', {
            technicalFileAssetId: 'fa-dual-1', envelope, signature,
          } as any),
        ).rejects.toMatchObject({ response: { code: 'LEGACY_TRACK_CLOSED', error: EXPECTED_CLOSED_MSG } });
        expectNoSubmitSideEffects();
      }
    });

    it('仅提供部分 dual-v3 字段（即使同时携带合法 dual-v2 信封）→ 不进入 submitBidV3，400 LEGACY_TRACK_CLOSED', async () => {
      const { envelope, signature } = await buildDualSubmission();
      const v3Spy = jest.spyOn(service as any, 'submitBidV3');

      const partialPayloads = [
        { operationId: 'op-1', signatureFormat: 'scca-pkcs7-base64' }, // 缺 signP7
        { operationId: 'op-1', signP7: 'p7-base64' }, // 缺 signatureFormat
        { signatureFormat: 'scca-pkcs7-base64', signP7: 'p7-base64' }, // 缺 operationId
        { operationId: 'op-1', signatureFormat: 'raw-sm2', signP7: 'p7-base64' }, // signatureFormat 不符
      ];

      try {
        for (const partial of partialPayloads) {
          jest.clearAllMocks();
          prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
          prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED', userId: 'user-1' });
          prisma.bidProject.findUnique.mockResolvedValue({
            id: 'project-1', projectCode: 'BID-X', stage: 'SUBMIT',
            deadline: new Date(Date.now() + 3600_000), bondRequired: false,
          });
          prisma.announcement.findFirst.mockResolvedValue({ id: 'notice-1' });
          prisma.fileAsset.findMany.mockResolvedValue([dualAsset()]);

          await expect(
            service.submitBid('supplier-1', 'project-1', {
              technicalFileAssetId: 'fa-dual-1', envelope, signature, ...partial,
            } as any),
          ).rejects.toMatchObject({ response: { code: 'LEGACY_TRACK_CLOSED', error: EXPECTED_CLOSED_MSG } });
          expect(v3Spy).not.toHaveBeenCalled();
          expectNoSubmitSideEffects();
        }
      } finally {
        v3Spy.mockRestore();
      }
    });

    it('完整 dual-v3 三件套（operationId + signatureFormat + signP7）仍正常过前置闸门并分派至 submitBidV3', async () => {
      const v3Spy = jest.spyOn(service as any, 'submitBidV3').mockResolvedValue({ id: 'sub-v3-1', status: 'submitted' });
      const payload = {
        operationId: 'op-v3-1',
        signatureFormat: 'scca-pkcs7-base64',
        signP7: 'p7-signed-payload',
      };

      try {
        const res = await service.submitBid('supplier-1', 'project-1', payload as any);
        expect(res).toEqual({ id: 'sub-v3-1', status: 'submitted' });
        expect(prisma.bidProject.findUnique).toHaveBeenCalled();
        expect(v3Spy).toHaveBeenCalledTimes(1);
        // 第 4 参=供应商 IP：本用例不传，转发为 undefined（submitBidV3 落库时归一为 null）
        expect(v3Spy).toHaveBeenCalledWith('supplier-1', 'project-1', expect.objectContaining(payload), undefined);
      } finally {
        v3Spy.mockRestore();
      }
    });

    it('完整 dual-v3 三件套命中前置闸门（黑名单 / 临时过期 / 未确认意向 / 已过截止）→ 在前置闸门被拒、不进 submitBidV3', async () => {
      const v3Spy = jest.spyOn(service as any, 'submitBidV3').mockResolvedValue({ id: 'sub-v3-1', status: 'submitted' });
      const payload = {
        operationId: 'op-v3-1',
        signatureFormat: 'scca-pkcs7-base64',
        signP7: 'p7-signed-payload',
      };

      const cases: Array<{ name: string; setup: () => void; code: string }> = [
        {
          name: '黑名单',
          setup: () => {
            prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'BLACKLIST', userId: 'user-1' });
          },
          code: 'SUPPLIER_BLACKLISTED',
        },
        {
          name: '临时权限过期',
          setup: () => {
            prisma.supplier.findUnique.mockResolvedValue({
              id: 'supplier-1', name: '测试供应商', status: 'APPROVED', userId: 'user-1',
              isTemporary: true, temporaryExpiresAt: new Date(Date.now() - 60_000),
            });
          },
          code: 'TEMPORARY_EXPIRED',
        },
        {
          name: '公开项目未确认意向',
          setup: () => {
            prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
            prisma.supplierBidIntent.findUnique.mockResolvedValue(null);
          },
          code: 'INTENT_REQUIRED',
        },
        {
          name: '投递已过截止',
          setup: () => {
            prisma.bidProject.findUnique.mockResolvedValue({
              id: 'project-1', projectCode: 'BID-X', stage: 'SUBMIT',
              deadline: new Date(Date.now() - 60_000), bondRequired: false,
            });
          },
          code: 'DEADLINE_PASSED',
        },
      ];

      try {
        for (const c of cases) {
          jest.clearAllMocks();
          prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
          prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '测试供应商', status: 'APPROVED', userId: 'user-1' });
          prisma.bidProject.findUnique.mockResolvedValue({
            id: 'project-1', projectCode: 'BID-X', stage: 'SUBMIT',
            deadline: new Date(Date.now() + 3600_000), bondRequired: false,
          });
          prisma.announcement.findFirst.mockResolvedValue({ id: 'notice-1' });
          prisma.bidDocument.findFirst.mockResolvedValue(null);
          prisma.supplierBidIntent.findUnique.mockResolvedValue(null);
          c.setup();

          await expect(service.submitBid('supplier-1', 'project-1', payload as any))
            .rejects.toMatchObject({ response: { code: c.code } });
          expect(v3Spy).not.toHaveBeenCalled();
          expectNoSubmitSideEffects();
        }
      } finally {
        v3Spy.mockRestore();
      }
    });

    it('saveBidDraft 携带 envelope（新建与更新两路）→ 草稿不落信封，写入数据不含 envelope/envelopeVersion 键且不改写调用方入参', async () => {
      const { envelope, signature } = await buildDualSubmission();

      // 新建草稿
      const createPayload: any = { technicalFileAssetId: 'fa-dual-1', envelope, signature };
      await service.saveBidDraft('supplier-1', 'project-1', createPayload);
      const createCall = prisma.supplierBidSubmission.create.mock.calls[0][0];
      expect(createCall.data.envelope).toBeUndefined();
      expect(createCall.data.envelopeVersion).toBeUndefined();
      expect('envelope' in createCall.data).toBe(false);
      expect('envelopeVersion' in createCall.data).toBe(false);
      expect(createPayload.envelope).toBe(envelope);

      // 更新已有草稿
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'draft-1', status: 'draft' });
      const updatePayload: any = { technicalFileAssetId: 'fa-dual-1', envelope, signature };
      await service.saveBidDraft('supplier-1', 'project-1', updatePayload);
      const updateCall = prisma.supplierBidSubmission.update.mock.calls[0][0];
      expect(updateCall.data.envelope).toBeUndefined();
      expect(updateCall.data.envelopeVersion).toBeUndefined();
      expect('envelope' in updateCall.data).toBe(false);
      expect('envelopeVersion' in updateCall.data).toBe(false);
      expect(updatePayload.envelope).toBe(envelope);
    });

    it('源码绊线：supplier-portal.service.ts 代码里不再残留 BID_DUAL_ENVELOPE 与已退役投递分支的死符号', () => {
      const code = stripComments(readFileSync(join(__dirname, 'supplier-portal.service.ts'), 'utf8'));
      expect(code).not.toMatch(/\bBID_DUAL_ENVELOPE\b/);
      expect(code).not.toMatch(/\bBID_FILE_MUST_BE_PDF_MSG\b/);
      expect(code).not.toMatch(/\bencryptBuffer\b/);
      expect(code).not.toMatch(/\bwrapKey\b/);
    });
  });

  // ═══ Task 13：opening-package + decrypt-upload（供应商解内层，dual-v2 新轨）═══
  describe('Task 13：opening-package + decrypt-upload（供应商解内层）', () => {
    const plainT = Buffer.from('T13 技术标投标文件——智慧水发·蜀云水采', 'utf8');
    const plainB = Buffer.from('T13 商务标投标文件', 'utf8');
    const FIELDS: SealedFields = { price: '980000.00', deliveryPeriod: '540', qualityCommitment: '合格' };
    const NONCE = 'n-t13-0001';
    let plainTSha = '';
    let plainBSha = '';
    let envelope: DualEnvelope; // files[role].sha256 = 明文存证锚点；fieldsCommit = 真实承诺

    let gateway: { notifyDecryptStatus: jest.Mock; notifySupervisionLog: jest.Mock; notifyAnomaly: jest.Mock };
    let notification: { sendToUser: jest.Mock };
    let bsState: Record<string, any>;

    /** 默认 submission：外层已解（outerDecryptedAt+innerAssets）、双角色资产、envelope 落库 */
    const defaultSubmission = (overrides: Record<string, unknown> = {}) => ({
      id: 'sub-1', supplierId: 'supplier-1', projectId: 'project-1', status: 'submitted',
      envelopeVersion: 'dual-v2', envelope,
      outerDecryptedAt: new Date('2026-08-20T10:00:00Z'), packageFetchedAt: null,
      innerAssets: { technical: 'inner-t', business: 'inner-b' },
      technicalFileAssetId: 'fa-t', businessFileAssetId: 'fa-b', coverLetterAssetId: null, bidBondAssetId: null,
      ...overrides,
    });

    beforeAll(async () => {
      plainTSha = await sha256Hex(plainT);
      plainBSha = await sha256Hex(plainB);
      envelope = {
        version: 'dual-v2', certSn: 'MOCK-CERT-T13-0001', adminCertId: 'cert-admin-1',
        files: {
          technical: { sha256: plainTSha, kself: 'kself-t', kadmin: 'kadmin-t' },
          business: { sha256: plainBSha, kself: 'kself-b', kadmin: 'kadmin-b' },
        },
        sealedFields: { cipher: 'cc-sealed', kself: 'kk-sealed', fieldsSha256: 'fs-sealed' },
        fieldsCommit: await computeFieldsCommit(FIELDS, NONCE),
      };
    });

    beforeEach(async () => {
      jest.clearAllMocks();
      // BidGateway 需显式提供（外层 module 未注入——WS 断言是本 describe 的核心）
      gateway = { notifyDecryptStatus: jest.fn(), notifySupervisionLog: jest.fn(), notifyAnomaly: jest.fn() };
      notification = { sendToUser: jest.fn().mockResolvedValue({}) };
      const module = await Test.createTestingModule({
        providers: [
          SupplierPortalService,
          { provide: PrismaService, useValue: prisma },
          { provide: BidDocumentService, useValue: {} },
          { provide: SignatureService, useValue: signature },
          { provide: DualEnvelopeService, useClass: DualEnvelopeService },
          { provide: BidBackupService, useValue: bidBackup },
          { provide: NotificationService, useValue: notification },
          { provide: 'REDIS_CLIENT', useValue: {} },
          { provide: LlmService, useValue: {} },
          { provide: BidService, useValue: { autoHandoverIfDone: jest.fn().mockResolvedValue(undefined) } },
          { provide: BidGateway, useValue: gateway },
        ],
      }).compile();
      service = module.get(SupplierPortalService);

      // 补齐本 describe 需要的模型桩（外层 shared prisma mock 无这些方法）
      prisma.bidSupplier.findUnique = jest.fn();
      prisma.supplierBidSubmission.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      prisma.fileAsset.create = jest.fn(); // 存量桩保留(其他路径防御)
      // decrypt-upload 明文资产走 upsert(确定性 key 重试安全)——排队 id 断言亦挂此处
      prisma.fileAsset.upsert = jest.fn().mockImplementation(({ create }: any) => Promise.resolve({ id: `fa-${String(create.key).split('/').pop()}`, key: create.key }));
      // #150 反显名继承：外层资产名反查（findMany）——默认全 miss → 回退 role.plain（既有用例口径不变）
      prisma.fileAsset.findMany = jest.fn().mockResolvedValue([]);
      prisma.bidOpeningRecord.upsert = jest.fn().mockResolvedValue({});
      prisma.bidOpeningRecord.create = jest.fn();

      // 默认门控放行 + 双角色真实锚点（公开招标：监督日志动作名按采购方式取词为「标书解密」，见成功用例；
      // 非招标方式的取词另有用例）
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'project-1', stage: 'OPENING', procurementMethod: '公开招标' });
      prisma.bidOpeningSession.findUnique.mockResolvedValue({
        pausedAt: null,
        decryptWindowStart: new Date(Date.now() - 3600_000),
        decryptWindowEnd: new Date(Date.now() + 3600_000),
      });
      prisma.bidSupplier.findFirst.mockResolvedValue({
        id: 'bs-1', projectId: 'project-1', supplierId: 'supplier-1',
        supplierName: '四川水发建设有限公司', decryptStatus: 'PENDING',
      });
      prisma.bidSupplier.updateMany.mockResolvedValue({ count: 1 });
      bsState = { decryptStatus: 'PENDING', confirmStatus: 'PENDING' };
      prisma.bidSupplier.update.mockImplementation(async ({ data }: any) => {
        bsState = { ...bsState, ...data };
        return { id: 'bs-1', supplierName: '四川水发建设有限公司', ...bsState };
      });
      prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', userId: 'user-1' });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(defaultSubmission());
      prisma.fileAsset.findUnique.mockImplementation(async ({ where }: any) => {
        const rows: Record<string, any> = {
          'fa-t': { id: 'fa-t', sha256: plainTSha },       // 原 C_outer 资产：明文存证锚点
          'fa-b': { id: 'fa-b', sha256: plainBSha },
          'inner-t': { id: 'inner-t', sha256: 'sha-inner-t' }, // C_inner 资产：密文哈希（密封核验锚点）
          'inner-b': { id: 'inner-b', sha256: 'sha-inner-b' },
        };
        return rows[where.id] ?? null;
      });
      prisma.fileAsset.upsert.mockResolvedValueOnce({ id: 'dec-t' }).mockResolvedValueOnce({ id: 'dec-b' });
    });

    it('opening-package：成员+OPENING+窗口开+外层已解 → 文件包（ciphertextSha256/kselfByRole/sealedFields）+ 幂等写 packageFetchedAt', async () => {
      const res: any = await service.getOpeningPackage('supplier-1', 'project-1');

      expect(res.windowEnd).toEqual(expect.any(Date));
      expect(res.paused).toBe(false);
      expect(res.files).toEqual([
        { role: 'technical', assetId: 'inner-t', downloadUrl: '/api/upload/files/inner-t', ciphertextSha256: 'sha-inner-t' },
        { role: 'business', assetId: 'inner-b', downloadUrl: '/api/upload/files/inner-b', ciphertextSha256: 'sha-inner-b' },
      ]);
      expect(res.kselfByRole).toEqual({ technical: 'kself-t', business: 'kself-b' });
      expect(res.sealedFields).toEqual({ cipher: 'cc-sealed', kself: 'kk-sealed', fieldsSha256: 'fs-sealed' });
      // 归因锚点：首次取包条件写入（幂等）
      expect(prisma.supplierBidSubmission.updateMany).toHaveBeenCalledWith({
        where: { supplierId: 'supplier-1', projectId: 'project-1', packageFetchedAt: null },
        data: { packageFetchedAt: expect.any(Date) },
      });
    });

    it('opening-package：packageFetchedAt 已有 → 不重复写（归因锚点只记首取事实）', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(
        defaultSubmission({ packageFetchedAt: new Date('2026-08-20T10:05:00Z') }),
      );
      await service.getOpeningPackage('supplier-1', 'project-1');
      expect(prisma.supplierBidSubmission.updateMany).not.toHaveBeenCalled();
    });

    it('opening-package：外层未解（outerDecryptedAt null）→ 400 OUTER_NOT_DECRYPTED', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(defaultSubmission({ outerDecryptedAt: null }));
      await expect(service.getOpeningPackage('supplier-1', 'project-1')).rejects.toMatchObject({
        response: { code: 'OUTER_NOT_DECRYPTED' },
      });
      expect(prisma.supplierBidSubmission.updateMany).not.toHaveBeenCalled();
    });

    it('opening-package：非项目成员 → 403 NOT_PROJECT_MEMBER', async () => {
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      await expect(service.getOpeningPackage('supplier-1', 'project-1')).rejects.toMatchObject({
        response: { code: 'NOT_PROJECT_MEMBER' },
      });
    });

    it('opening-package：A-109a 签到 quorum 不足（公开招标已签到 2/3）→ 400 INSUFFICIENT_CHECKIN，不发解密包', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'project-1', stage: 'OPENING', name: '英雄项目', procurementMethod: '公开招标' });
      prisma.bidSupplier.count.mockResolvedValue(2);
      await expect(service.getOpeningPackage('supplier-1', 'project-1')).rejects.toMatchObject({
        response: { code: 'INSUFFICIENT_CHECKIN' },
      });
      // 取包归因锚点不写（未进入包组装）
      expect(prisma.supplierBidSubmission.updateMany).not.toHaveBeenCalled();
    });

    it('decrypt-upload：双闸通过 → 明文资产（bid_decrypted）+ decryptedAssets/decryptedPrice + 开标记录预填 + WS SUCCESS', async () => {
      const res: any = await service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT, business: plainB }, JSON.stringify(FIELDS), NONCE);

      expect(res.decryptStatus).toBe('SUCCESS');
      expect(res.confirmStatus).toBe('PENDING');

      // 明文写 MinIO（下载链路 §5.4a 依赖真实对象；绝不覆写 C_outer/C_inner 前缀）
      expect(minioClient.putObject).toHaveBeenNthCalledWith(1, MINIO_BUCKET, 'bid-decrypted/project-1/bs-1/technical.plain', plainT, plainT.length, { 'Content-Type': 'application/octet-stream' });
      expect(minioClient.putObject).toHaveBeenNthCalledWith(2, MINIO_BUCKET, 'bid-decrypted/project-1/bs-1/business.plain', plainB, plainB.length, { 'Content-Type': 'application/octet-stream' });

      expect(prisma.fileAsset.upsert).toHaveBeenNthCalledWith(1, expect.objectContaining({
        where: { key: 'bid-decrypted/project-1/bs-1/technical.plain' },
        create: expect.objectContaining({
          key: 'bid-decrypted/project-1/bs-1/technical.plain',
          category: 'bid_decrypted', clientEncrypted: false, encrypted: false,
          uploaderId: 'user-1', sha256: await sha256Hex(plainT), size: plainT.length,
        }),
      }));
      expect(prisma.fileAsset.upsert).toHaveBeenNthCalledWith(2, expect.objectContaining({
        where: { key: 'bid-decrypted/project-1/bs-1/business.plain' },
        create: expect.objectContaining({ key: 'bid-decrypted/project-1/bs-1/business.plain', sha256: await sha256Hex(plainB) }),
      }));

      expect(prisma.supplierBidSubmission.update).toHaveBeenCalledWith({
        where: { supplierId_projectId: { supplierId: 'supplier-1', projectId: 'project-1' } },
        data: { decryptedAssets: { technical: 'dec-t', business: 'dec-b' }, decryptedPrice: '980000.00', deliveryPeriod: '540', qualityCommitment: '合格' },
      });
      expect(prisma.bidSupplier.update).toHaveBeenCalledWith({ where: { id: 'bs-1' }, data: { decryptStatus: 'SUCCESS', decryptedAt: expect.any(Date) } });

      // 唱标预填（旧轨 decryptSupplier 同款 recordData 形状；bondStatus 留空由主持人判定）
      // 2026-09-14：dual-v2 预填附单位戳 amountUnit='万元'（金额自描述列）
      const recordData = {
        supplierName: '四川水发建设有限公司', amount: '980000.00', amountUnit: '万元', period: '540',
        qualityTarget: '合格', bondStatus: '', decryptResult: '解密成功', confirmStatus: '待供应商确认',
      };
      expect(prisma.bidOpeningRecord.upsert).toHaveBeenCalledWith({
        where: { projectId_bidSupplierId: { projectId: 'project-1', bidSupplierId: 'bs-1' } },
        create: { projectId: 'project-1', bidSupplierId: 'bs-1', ...recordData },
        update: recordData,
      });
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ projectId: 'project-1', action: '标书解密', riskFlag: '无' }),
      }));

      // WS 事务提交后广播（同 decryptSupplier 模式）
      expect(gateway.notifyDecryptStatus).toHaveBeenCalledWith('project-1', 'bs-1', '四川水发建设有限公司', 'SUCCESS');
      expect(gateway.notifySupervisionLog).toHaveBeenCalledWith('project-1', expect.objectContaining({ action: '标书解密' }));
      expect(gateway.notifyAnomaly).not.toHaveBeenCalled();
    });

    it('decrypt-upload：监督日志动作名按采购方式取词——谈判采购写「响应文件解密」（基线 §2，不写死「标书」）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'project-1', stage: 'OPENING', procurementMethod: '谈判采购' });

      const res: any = await service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT, business: plainB }, JSON.stringify(FIELDS), NONCE);

      expect(res.decryptStatus).toBe('SUCCESS');
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ projectId: 'project-1', action: '响应文件解密', riskFlag: '无' }),
      }));
      expect(gateway.notifySupervisionLog).toHaveBeenCalledWith('project-1', expect.objectContaining({ action: '响应文件解密' }));
    });

    it('decrypt-upload：明文与锚点不符时闸门原因同样按采购方式取词（公开招标→「标书完整性校验失败」）', async () => {
      const tampered = Buffer.from('被调包的技术标明文', 'utf8');
      const res: any = await service.decryptUpload('supplier-1', 'project-1',
        { technical: tampered, business: plainB }, JSON.stringify(FIELDS), NONCE);

      expect(res.decryptStatus).toBe('DANGER');
      const dangerUpdate = prisma.bidSupplier.update.mock.calls.find((c: any) => c[0]?.data?.decryptStatus === 'DANGER');
      expect(dangerUpdate[0].data.decryptError).toContain('标书完整性校验失败：SHA-256 不匹配');
    });

    it('decrypt-upload：#150 明文资产反显名继承投递原始名（外层资产名剥 .outer）——create/update 两分支同刷（DANGER 重置重试不复留旧错名）', async () => {
      // 外层资产名 = 原名+.outer（dual-v3-client.ts:154 上传口径）；专家端 documents-step 反显此列
      prisma.fileAsset.findMany.mockResolvedValue([
        { id: 'fa-t', originalName: '技术标书-final V2.pdf.outer' },
        { id: 'fa-b', originalName: '商务响应文件.docx.outer' },
      ]);
      const res: any = await service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT, business: plainB }, JSON.stringify(FIELDS), NONCE);

      expect(res.decryptStatus).toBe('SUCCESS');
      // 按 role 反查外层资产列（technicalFileAssetId/businessFileAssetId）
      expect(prisma.fileAsset.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['fa-t', 'fa-b'] } },
        select: { id: true, originalName: true },
      });
      expect(prisma.fileAsset.upsert).toHaveBeenNthCalledWith(1, expect.objectContaining({
        create: expect.objectContaining({ originalName: '技术标书-final V2.pdf' }),
        update: expect.objectContaining({ originalName: '技术标书-final V2.pdf' }),
      }));
      expect(prisma.fileAsset.upsert).toHaveBeenNthCalledWith(2, expect.objectContaining({
        create: expect.objectContaining({ originalName: '商务响应文件.docx' }),
        update: expect.objectContaining({ originalName: '商务响应文件.docx' }),
      }));
    });

    it('decrypt-upload：#150 外层资产名缺失（无 .outer 后缀/查无资产）→ 逐角色回退 role.plain，不炸解密链路', async () => {
      // 一个查无资产（coverLetter 场景类比）、一个名字无 .outer 后缀
      prisma.fileAsset.findMany.mockResolvedValue([{ id: 'fa-b', originalName: 'legacy-name.bin' }]);
      const res: any = await service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT, business: plainB }, JSON.stringify(FIELDS), NONCE);

      expect(res.decryptStatus).toBe('SUCCESS');
      expect(prisma.fileAsset.upsert).toHaveBeenNthCalledWith(1, expect.objectContaining({
        create: expect.objectContaining({ originalName: 'technical.plain' }),
      }));
      // 无 .outer 后缀的外层名仍优于合成名（最接近原始名的可用事实）
      expect(prisma.fileAsset.upsert).toHaveBeenNthCalledWith(2, expect.objectContaining({
        create: expect.objectContaining({ originalName: 'legacy-name.bin' }),
      }));
    });

    it('decrypt-upload：#150 dual-v3 轨——三列为空、名字源走信封 files[role].assetId（现行主轨）', async () => {
      const envelopeV3 = {
        version: 'dual-v3', certSn: 'MOCK-CERT-V3', adminCertId: 'cert-admin-1',
        files: {
          technical: { assetId: 'stg-t', innerSha256: 'sha-inner-t', plainSha256: plainTSha },
          business: { assetId: 'stg-b', innerSha256: 'sha-inner-b', plainSha256: plainBSha },
        },
        sealedFields: { cipher: 'cc-sealed', kself: 'kk-sealed' },
        fieldsCommit: await computeV3FieldsCommit(FIELDS as unknown as import('@water-erp/ukey').V3Fields, NONCE),
      };
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(defaultSubmission({
        envelopeVersion: 'dual-v3', envelope: envelopeV3,
        technicalFileAssetId: null, businessFileAssetId: null, coverLetterAssetId: null,
      }));
      // v3 快照交叉：SubmissionVersion 冻结信封须与行内一致
      prisma.submissionVersion.findUnique = jest.fn().mockResolvedValue({ envelope: envelopeV3 });
      // 信封挂的 staged C_outer 资产（上传名=原名+.outer，encrypted-asset.controller 落 file.originalname）
      prisma.fileAsset.findMany.mockResolvedValue([
        { id: 'stg-t', originalName: '技术标书-final V2.pdf.outer' },
        { id: 'stg-b', originalName: '商务响应文件.docx.outer' },
      ]);
      const res: any = await service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT, business: plainB }, JSON.stringify(FIELDS), NONCE);

      expect(res.decryptStatus).toBe('SUCCESS');
      expect(prisma.fileAsset.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['stg-t', 'stg-b'] } }, select: { id: true, originalName: true },
      });
      expect(prisma.fileAsset.upsert).toHaveBeenNthCalledWith(1, expect.objectContaining({
        create: expect.objectContaining({ originalName: '技术标书-final V2.pdf' }),
        update: expect.objectContaining({ originalName: '技术标书-final V2.pdf' }),
      }));
      expect(prisma.fileAsset.upsert).toHaveBeenNthCalledWith(2, expect.objectContaining({
        create: expect.objectContaining({ originalName: '商务响应文件.docx' }),
      }));
    });

    it('decrypt-upload：sha256 闸门失败（上传明文与存证锚点不符）→ DANGER+EXCEPTION+归因 UNKNOWN+WS DANGER，零明文落库', async () => {
      const tampered = Buffer.from('被调包的技术标明文', 'utf8');
      const res: any = await service.decryptUpload('supplier-1', 'project-1',
        { technical: tampered, business: plainB }, JSON.stringify(FIELDS), NONCE);

      expect(res.decryptStatus).toBe('DANGER');
      expect(res.confirmStatus).toBe('EXCEPTION');
      const dangerUpdate = prisma.bidSupplier.update.mock.calls.find((c: any) => c[0]?.data?.decryptStatus === 'DANGER');
      expect(dangerUpdate[0].data).toMatchObject({
        decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION', dangerAttribution: 'UNKNOWN',
        decryptError: expect.stringContaining('SHA-256'),
      });
      expect(minioClient.putObject).not.toHaveBeenCalled();
      expect(prisma.fileAsset.create).not.toHaveBeenCalled();
      expect(prisma.bidOpeningRecord.upsert).not.toHaveBeenCalled();
      expect(gateway.notifyDecryptStatus).toHaveBeenCalledWith('project-1', 'bs-1', '四川水发建设有限公司', 'DANGER');
      expect(gateway.notifyAnomaly).toHaveBeenCalled();
      expect(prisma.bidSupervisionLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ riskFlag: '高风险', result: expect.stringContaining('解密异常') }),
      }));
    });

    it('decrypt-upload：fieldsCommit 闸门失败（nonce 与承诺不符）→ DANGER+UNKNOWN（防唱标字段篡改/重放）', async () => {
      const res: any = await service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT, business: plainB }, JSON.stringify(FIELDS), 'wrong-nonce');

      expect(res.decryptStatus).toBe('DANGER');
      const dangerUpdate = prisma.bidSupplier.update.mock.calls.find((c: any) => c[0]?.data?.decryptStatus === 'DANGER');
      expect(dangerUpdate[0].data).toMatchObject({
        dangerAttribution: 'UNKNOWN',
        decryptError: expect.stringContaining('fieldsCommit'),
      });
      expect(minioClient.putObject).not.toHaveBeenCalled();
      expect(prisma.fileAsset.create).not.toHaveBeenCalled();
      expect(prisma.bidOpeningRecord.upsert).not.toHaveBeenCalled();
      expect(gateway.notifyDecryptStatus).toHaveBeenCalledWith('project-1', 'bs-1', '四川水发建设有限公司', 'DANGER');
    });

    it('decrypt-upload：DANGER 后供应商本人收到失败站内信（T15 硬前置——重试/联系主持人路径）', async () => {
      // 2026-10-29 文案治理锁定：项目名入标题与正文（此前「您在项目中的」不指名项目）
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'project-1', name: '岷江流域防洪治理工程', stage: 'OPENING' });
      const tampered = Buffer.from('被调包的技术标明文', 'utf8');
      await service.decryptUpload('supplier-1', 'project-1',
        { technical: tampered, business: plainB }, JSON.stringify(FIELDS), NONCE);
      // 通知为 fire-and-forget（不阻塞解密主流程）——刷微任务后再断言
      await new Promise(setImmediate);

      expect(notification.sendToUser).toHaveBeenCalledWith('user-1', ['in_app'], expect.objectContaining({
        type: 'BID_DECRYPT_FAILED',
        title: expect.stringContaining('岷江流域防洪治理工程'),
        content: expect.stringContaining('「岷江流域防洪治理工程」'),
        link: '/my-bids/project-1/opening-hall',
      }));
    });

    it('decrypt-upload：并发抢占 count=0 且 RUNNING 新鲜（<60s 接管）→ 409 DECRYPT_ALREADY_IN_FLIGHT', async () => {
      prisma.bidSupplier.updateMany.mockResolvedValue({ count: 0 });
      prisma.bidSupplier.findUnique.mockResolvedValue({ id: 'bs-1', decryptStatus: 'RUNNING', updatedAt: new Date() });

      await expect(service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT, business: plainB }, JSON.stringify(FIELDS), NONCE)).rejects.toMatchObject({
        response: { code: 'DECRYPT_ALREADY_IN_FLIGHT' },
      });
      expect(minioClient.putObject).not.toHaveBeenCalled();
      expect(prisma.fileAsset.create).not.toHaveBeenCalled();
    });

    it('decrypt-upload：缺任一角色明文 → claim 前 400 MISSING_FILES（不占 RUNNING，bidSupplier 零状态变更）', async () => {
      await expect(service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT }, JSON.stringify(FIELDS), NONCE)).rejects.toMatchObject({
        response: { code: 'MISSING_FILES' },
      });
      expect(prisma.bidSupplier.updateMany).not.toHaveBeenCalled();
      expect(prisma.bidSupplier.update).not.toHaveBeenCalled();
      expect(minioClient.putObject).not.toHaveBeenCalled();
    });

    it('decrypt-upload：fieldsJson 解析失败 → claim 前 400 INVALID_FIELDS（不占 RUNNING）', async () => {
      await expect(service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT, business: plainB }, 'not-json{{{', NONCE)).rejects.toMatchObject({
        response: { code: 'INVALID_FIELDS' },
      });
      expect(prisma.bidSupplier.updateMany).not.toHaveBeenCalled();
      expect(minioClient.putObject).not.toHaveBeenCalled();
    });

    it('decrypt-upload：nonce 缺失 → claim 前 400 MISSING_NONCE（不占 RUNNING）', async () => {
      await expect(service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT, business: plainB }, JSON.stringify(FIELDS), '')).rejects.toMatchObject({
        response: { code: 'MISSING_NONCE' },
      });
      expect(prisma.bidSupplier.updateMany).not.toHaveBeenCalled();
    });

    it('decrypt-upload：明文锚点与信封签名值交叉比对不符（锚点被替换）→ DANGER + 归因 UNKNOWN', async () => {
      prisma.fileAsset.findUnique.mockImplementation(async ({ where }: any) =>
        where.id === 'fa-t'
          ? { id: 'fa-t', sha256: 'deadbeef'.repeat(8) } // 与 envelope.files.technical.sha256（签名覆盖值）不符
          : { id: where.id, sha256: where.id === 'fa-b' ? plainBSha : `sha-${where.id}` });

      const res: any = await service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT, business: plainB }, JSON.stringify(FIELDS), NONCE);

      expect(res.decryptStatus).toBe('DANGER');
      const dangerUpdate = prisma.bidSupplier.update.mock.calls.find((c: any) => c[0]?.data?.decryptStatus === 'DANGER');
      expect(dangerUpdate[0].data).toMatchObject({
        dangerAttribution: 'UNKNOWN',
        decryptError: expect.stringContaining('交叉比对'),
      });
      expect(minioClient.putObject).not.toHaveBeenCalled();
    });

    it('decrypt-upload：原始文件引用缺失（平台侧）→ DANGER + 归因 PLATFORM', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(defaultSubmission({ technicalFileAssetId: null }));

      const res: any = await service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT, business: plainB }, JSON.stringify(FIELDS), NONCE);

      expect(res.decryptStatus).toBe('DANGER');
      const dangerUpdate = prisma.bidSupplier.update.mock.calls.find((c: any) => c[0]?.data?.decryptStatus === 'DANGER');
      expect(dangerUpdate[0].data).toMatchObject({ dangerAttribution: 'PLATFORM' });
      expect(minioClient.putObject).not.toHaveBeenCalled();
      expect(prisma.fileAsset.create).not.toHaveBeenCalled();
    });

    it('decrypt-upload：MinIO 存储失败（平台侧）→ DANGER + 归因 PLATFORM', async () => {
      (minioClient.putObject as jest.Mock).mockRejectedValueOnce(new Error('disk full'));

      const res: any = await service.decryptUpload('supplier-1', 'project-1',
        { technical: plainT, business: plainB }, JSON.stringify(FIELDS), NONCE);

      expect(res.decryptStatus).toBe('DANGER');
      const dangerUpdate = prisma.bidSupplier.update.mock.calls.find((c: any) => c[0]?.data?.decryptStatus === 'DANGER');
      expect(dangerUpdate[0].data).toMatchObject({
        dangerAttribution: 'PLATFORM',
        decryptError: expect.stringContaining('存储失败'),
      });
      expect(prisma.fileAsset.create).not.toHaveBeenCalled();
    });

    it('P0-2c + P0-3：decrypt-upload 磁盘流式路径——原生流式 SHA-256 + Readable 上传 + 事务内直接复用不重算', async () => {
      const tmpT = join(os.tmpdir(), `du-tech-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
      const tmpB = join(os.tmpdir(), `du-biz-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
      writeFileSync(tmpT, plainT);
      writeFileSync(tmpB, plainB);

      const uploadedBodies: Record<string, Buffer> = {};
      (minioClient.putObject as jest.Mock).mockImplementation(
        async (_bucket: string, key: string, body: Readable | Buffer, size: number) => {
          expect(body).toBeInstanceOf(Readable);
          const chunks: Buffer[] = [];
          for await (const c of body as Readable) {
            chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
          }
          const full = Buffer.concat(chunks);
          expect(full.length).toBe(size);
          uploadedBodies[key] = full;
          return {};
        },
      );
      const createHashSpy = jest.spyOn(crypto, 'createHash');

      try {
        const res: any = await service.decryptUpload(
          'supplier-1',
          'project-1',
          {
            technical: { path: tmpT, size: plainT.length, length: plainT.length } as any,
            business: { path: tmpB, size: plainB.length, length: plainB.length } as any,
          },
          JSON.stringify(FIELDS),
          NONCE,
        );

        expect(res.decryptStatus).toBe('SUCCESS');
        expect(uploadedBodies['bid-decrypted/project-1/bs-1/technical.plain'].equals(plainT)).toBe(true);
        expect(uploadedBodies['bid-decrypted/project-1/bs-1/business.plain'].equals(plainB)).toBe(true);
        // 仅 2 个文件各算 1 次原生 SHA-256（事务内 create/update 复用，绝不二次/三次计算）
        const shaCalls = createHashSpy.mock.calls.filter(([alg]) => alg === 'sha256');
        expect(shaCalls.length).toBe(2);
        expect(prisma.fileAsset.upsert).toHaveBeenNthCalledWith(1, expect.objectContaining({
          create: expect.objectContaining({ size: plainT.length, sha256: plainTSha }),
          update: expect.objectContaining({ size: plainT.length, sha256: plainTSha }),
        }));
      } finally {
        createHashSpy.mockRestore();
        (minioClient.putObject as jest.Mock).mockReset().mockResolvedValue({});
        if (existsSync(tmpT)) unlinkSync(tmpT);
        if (existsSync(tmpB)) unlinkSync(tmpB);
      }
    });

    it('P0-3：decrypt-upload Buffer 路径——事务外仅用原生 crypto.createHash 算 1 遍，事务内直接复用', async () => {
      const createHashSpy = jest.spyOn(crypto, 'createHash');
      try {
        const res: any = await service.decryptUpload(
          'supplier-1',
          'project-1',
          { technical: plainT, business: plainB },
          JSON.stringify(FIELDS),
          NONCE,
        );
        expect(res.decryptStatus).toBe('SUCCESS');
        const shaCalls = createHashSpy.mock.calls.filter(([alg]) => alg === 'sha256');
        expect(shaCalls.length).toBe(2);
        expect(prisma.fileAsset.upsert).toHaveBeenNthCalledWith(1, expect.objectContaining({
          create: expect.objectContaining({ sha256: plainTSha, size: plainT.length }),
          update: expect.objectContaining({ sha256: plainTSha, size: plainT.length }),
        }));
      } finally {
        createHashSpy.mockRestore();
      }
    });

    it('Review Focus #3：终局事务抛 P2028（<55s）回滚 RUNNING→PENDING；超时 ≥55s 不误踩 60s 接管；正常 DANGER 不回滚', async () => {
      // 场景 A：抢占后 <55s 终局事务异常 → 回滚 RUNNING→PENDING 并原样重抛
      const p2028 = Object.assign(new Error('Transaction already closed'), { code: 'P2028' });
      prisma.$transaction.mockRejectedValueOnce(p2028);
      await expect(
        service.decryptUpload('supplier-1', 'project-1', { technical: plainT, business: plainB }, JSON.stringify(FIELDS), NONCE),
      ).rejects.toThrow('Transaction already closed');
      expect(prisma.bidSupplier.updateMany).toHaveBeenCalledWith({
        where: { id: 'bs-1', decryptStatus: 'RUNNING' },
        data: { decryptStatus: 'PENDING' },
      });

      // 场景 B：耗时 >= 55s 后终局事务异常 → 不回滚（防止误踩已按 60s 接管的并发请求）
      prisma.bidSupplier.updateMany.mockClear();
      const baseNow = Date.now();
      let nowCalls = 0;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
        nowCalls += 1;
        // 首次给 claimStartMs 基准时刻，后续在 catch 检查时推进 56s
        return nowCalls <= 1 ? baseNow : baseNow + 56_000;
      });
      prisma.$transaction.mockRejectedValueOnce(p2028);
      try {
        await expect(
          service.decryptUpload('supplier-1', 'project-1', { technical: plainT, business: plainB }, JSON.stringify(FIELDS), NONCE),
        ).rejects.toThrow('Transaction already closed');
        const rollbackCall = prisma.bidSupplier.updateMany.mock.calls.find(
          (c: any) => c[0]?.where?.decryptStatus === 'RUNNING' && c[0]?.data?.decryptStatus === 'PENDING',
        );
        expect(rollbackCall).toBeUndefined();
      } finally {
        nowSpy.mockRestore();
      }

      // 场景 C：正常明文校验失败落 DANGER → 绝不回滚为 PENDING
      prisma.bidSupplier.updateMany.mockClear();
      const res: any = await service.decryptUpload(
        'supplier-1',
        'project-1',
        { technical: Buffer.from('tampered'), business: plainB },
        JSON.stringify(FIELDS),
        NONCE,
      );
      expect(res.decryptStatus).toBe('DANGER');
      const rollbackAfterDanger = prisma.bidSupplier.updateMany.mock.calls.find(
        (c: any) => c[0]?.data?.decryptStatus === 'PENDING',
      );
      expect(rollbackAfterDanger).toBeUndefined();
    });

    it('Review Focus #1：SupplierPortalController.decryptUpload 在服务抛错时也在 finally 删掉所有临时文件', async () => {
      const tmpT = join(os.tmpdir(), `du-ctrl-t-${Date.now()}.tmp`);
      const tmpB = join(os.tmpdir(), `du-ctrl-b-${Date.now()}.tmp`);
      writeFileSync(tmpT, plainT);
      writeFileSync(tmpB, plainB);

      const portalSvcMock = { decryptUpload: jest.fn().mockRejectedValue(new Error('boom')) };
      const prismaMock = { supplier: { findUnique: jest.fn().mockResolvedValue({ id: 'sup-1' }) } };
      const ctrl = new SupplierPortalController(
        portalSvcMock as any,
        prismaMock as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any, // 资格条款服务（2026-12-11 资格条款流转新增的第 12 参）——本用例只测 decryptUpload，占位即可
      );

      try {
        await expect(
          ctrl.decryptUpload(
            { user: { sub: 'u-1' } },
            'project-1',
            {
              file_technical: [{ path: tmpT, size: plainT.length } as any],
              file_business: [{ path: tmpB, size: plainB.length } as any],
            },
            { fieldsJson: '{}', nonce: 'n' },
          ),
        ).rejects.toThrow('boom');
        expect(portalSvcMock.decryptUpload).toHaveBeenCalledWith(
          'sup-1',
          'project-1',
          {
            technical: { path: tmpT, size: plainT.length, length: plainT.length },
            business: { path: tmpB, size: plainB.length, length: plainB.length },
          },
          '{}',
          'n',
          expect.any(Object),
        );
        expect(existsSync(tmpT)).toBe(false);
        expect(existsSync(tmpB)).toBe(false);
      } finally {
        if (existsSync(tmpT)) unlinkSync(tmpT);
        if (existsSync(tmpB)) unlinkSync(tmpB);
      }
    });
  });

  // A-87 getTenderRequirements 端点已删（2026-09-29 SUP-P3-03 死代码清理），spec 段随删

  describe('confirmBidIntent（2026-11-12 意向确认）', () => {
    const baseProject = { id: 'p1', companyId: 'c1', stage: 'SUBMIT', deadline: new Date(Date.now() + 86400_000), openTime: new Date(Date.now() + 48 * 3600_000), isExtractionOnly: false }; // 48 小时后开标——距开标超 24 小时，确认即可取消

    function mockVisible() {
      prisma.supplierCompanyLink.findMany.mockResolvedValue([{ companyId: 'c1' }]);
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
    }

    it('公开项目+可见+窗口内：upsert 落库并返回确认时间', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(baseProject);
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      mockVisible();
      prisma.supplier.findUnique.mockResolvedValue({ status: 'APPROVED' });
      prisma.supplierBidIntent.upsert.mockResolvedValue({ confirmedAt: new Date('2026-11-12T02:00:00Z') });
      const r = await service.confirmBidIntent('s1', 'p1');
      expect(r.confirmed).toBe(true);
      expect(prisma.supplierBidIntent.upsert).toHaveBeenCalledWith(expect.objectContaining({
        where: { projectId_supplierId: { projectId: 'p1', supplierId: 's1' } },
        update: {},
      }));
    });

    it('首次确认落 confirmedIp、重复确认不刷新（IP 与 confirmedAt 同口径，2026-12-07）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(baseProject);
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      mockVisible();
      prisma.supplier.findUnique.mockResolvedValue({ status: 'APPROVED' });
      prisma.supplierBidIntent.upsert.mockResolvedValue({ confirmedAt: new Date('2026-12-07T01:00:00Z') });
      await service.confirmBidIntent('s1', 'p1', '198.51.100.7');
      expect(prisma.supplierBidIntent.upsert).toHaveBeenCalledWith(expect.objectContaining({
        create: expect.objectContaining({ projectId: 'p1', supplierId: 's1', confirmedIp: '198.51.100.7' }),
        update: {}, // 幂等：重复确认不刷新首次 IP
      }));
    });

    it('幂等：重复确认 update:{} 不刷新首次时间', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(baseProject);
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      mockVisible();
      prisma.supplier.findUnique.mockResolvedValue({ status: 'APPROVED' });
      const first = new Date('2026-11-11T01:00:00Z');
      prisma.supplierBidIntent.upsert.mockResolvedValue({ confirmedAt: first });
      const r = await service.confirmBidIntent('s1', 'p1');
      expect(r.confirmedAt).toBe(first);
    });

    it('邀请制项目（INVITED）拒绝 INTENT_NOT_APPLICABLE', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(baseProject);
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'INVITED' });
      await expect(service.confirmBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_NOT_APPLICABLE' },
      });
    });

    it('谈判项目（无 BidDocument）拒绝 INTENT_NOT_APPLICABLE', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(baseProject);
      prisma.bidDocument.findFirst.mockResolvedValue(null);
      await expect(service.confirmBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_NOT_APPLICABLE' },
      });
    });

    it('黑名单供应商 403 SUPPLIER_BLACKLISTED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(baseProject);
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      mockVisible();
      prisma.supplier.findUnique.mockResolvedValue({ status: 'BLACKLIST' });
      await expect(service.confirmBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'SUPPLIER_BLACKLISTED' },
      });
    });

    it('阶段已过 SUBMIT 拒绝 INTENT_STAGE_CLOSED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ ...baseProject, stage: 'OPENING' });
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      mockVisible();
      prisma.supplier.findUnique.mockResolvedValue({ status: 'APPROVED' });
      await expect(service.confirmBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_STAGE_CLOSED' },
      });
    });

    it('截标已过拒绝 INTENT_DEADLINE_PASSED', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ ...baseProject, deadline: new Date(Date.now() - 1000) });
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      mockVisible();
      prisma.supplier.findUnique.mockResolvedValue({ status: 'APPROVED' });
      await expect(service.confirmBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_DEADLINE_PASSED' },
      });
    });

    it('非可见供应商 403 COMPANY_SCOPE_FORBIDDEN', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(baseProject);
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      prisma.supplierCompanyLink.findMany.mockResolvedValue([]);
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
      await expect(service.confirmBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'COMPANY_SCOPE_FORBIDDEN' },
      });
    });

    it('确认响应带取消窗口（2026-12-11）：未投递 → intentCancellable=true，intentCancelDeadline=开标时间−24 小时', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(baseProject);
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      mockVisible();
      prisma.supplier.findUnique.mockResolvedValue({ status: 'APPROVED' });
      const confirmedAt = new Date(Date.now() - 60_000);
      prisma.supplierBidIntent.upsert.mockResolvedValue({ confirmedAt });
      prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
      const r = await service.confirmBidIntent('s1', 'p1');
      expect(r).toMatchObject({ confirmed: true, intentConfirmable: false, intentCancellable: true });
      expect(r.intentCancelDeadline).toBe(new Date((baseProject.openTime as Date).getTime() - 86400_000).toISOString());
      // 存量已投递者补确认：标书在，不能取消
      prisma.supplierBidSubmission.findFirst.mockResolvedValue({ id: 'sub-1' });
      expect((await service.confirmBidIntent('s1', 'p1')).intentCancellable).toBe(false);
    });

    // ── 资格条款硬闸（2026-12-11 资格条款流转）：公告带资格条款集时，首次确认须逐条勾选 ──
    const clauseSet = {
      announcementId: 'ann-1',
      clauses: [
        { id: 'q1', content: '具有独立法人资格。', orderIndex: 0 },
        { id: 'q2', content: '具有二级资质。', orderIndex: 1 },
      ],
    };
    const acks = [
      { clauseId: 'q1', checked: true, aiStatus: '符合' },
      { clauseId: 'q2', checked: true },
    ];
    /** 业务闸全过（公开项目、可见、未黑名单、窗口内）；条款服务按参数回条款集 */
    function passBusinessGates(clauses: typeof clauseSet | null = clauseSet) {
      prisma.bidProject.findUnique.mockResolvedValue(baseProject);
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      mockVisible();
      prisma.supplier.findUnique.mockResolvedValue({ status: 'APPROVED' });
      prisma.supplierBidIntent.upsert.mockResolvedValue({ confirmedAt: new Date('2026-12-11T02:00:00Z') });
      clauseService.resolveClauses.mockResolvedValue(clauses);
    }

    it('公告带资格条款集 + 首次确认 + 未带勾选 → 400 CLAUSE_ACK_REQUIRED，意向不落库', async () => {
      passBusinessGates();
      prisma.supplierBidIntent.findUnique.mockResolvedValue(null);
      await expect(service.confirmBidIntent('s1', 'p1')).rejects.toMatchObject({ response: { code: 'CLAUSE_ACK_REQUIRED' } });
      expect(prisma.supplierBidIntent.upsert).not.toHaveBeenCalled();
      expect(prisma.supplierIntentClauseAck.create).not.toHaveBeenCalled();
    });

    it('带不全 / 含未勾 → 400 CLAUSE_ACK_INCOMPLETE；越界 → 400 CLAUSE_ACK_MISMATCH；意向不落库', async () => {
      passBusinessGates();
      prisma.supplierBidIntent.findUnique.mockResolvedValue(null);
      await expect(service.confirmBidIntent('s1', 'p1', null, [{ clauseId: 'q1', checked: true }]))
        .rejects.toMatchObject({ response: { code: 'CLAUSE_ACK_INCOMPLETE' } });
      await expect(service.confirmBidIntent('s1', 'p1', null, [{ clauseId: 'q1', checked: true }, { clauseId: 'q2', checked: false }]))
        .rejects.toMatchObject({ response: { code: 'CLAUSE_ACK_INCOMPLETE' } });
      await expect(service.confirmBidIntent('s1', 'p1', null, [{ clauseId: 'q1', checked: true }, { clauseId: 'q9', checked: true }]))
        .rejects.toMatchObject({ response: { code: 'CLAUSE_ACK_INCOMPLETE' } });
      await expect(service.confirmBidIntent('s1', 'p1', null, [...acks, { clauseId: 'q9', checked: true }]))
        .rejects.toMatchObject({ response: { code: 'CLAUSE_ACK_MISMATCH' } });
      expect(prisma.supplierBidIntent.upsert).not.toHaveBeenCalled();
      expect(prisma.supplierIntentClauseAck.create).not.toHaveBeenCalled();
    });

    it('全勾 → 意向落库并落勾选快照（条款正文取服务端条款集、带 IP 与勾选时刻）', async () => {
      passBusinessGates();
      prisma.supplierBidIntent.findUnique.mockResolvedValue(null);
      const r = await service.confirmBidIntent('s1', 'p1', '198.51.100.7', acks);
      expect(r).toMatchObject({ confirmed: true, intentCancellable: true });
      expect(prisma.supplierBidIntent.upsert).toHaveBeenCalledTimes(1);
      expect(prisma.supplierIntentClauseAck.create).toHaveBeenCalledTimes(1);
      const data = prisma.supplierIntentClauseAck.create.mock.calls[0][0].data;
      expect(data).toMatchObject({ supplierId: 's1', announcementId: 'ann-1', confirmedIp: '198.51.100.7' });
      expect(data.acks).toEqual([
        { clauseId: 'q1', content: '具有独立法人资格。', aiStatus: '符合', checkedAt: expect.any(String) },
        { clauseId: 'q2', content: '具有二级资质。', aiStatus: undefined, checkedAt: expect.any(String) },
      ]);
    });

    it('意向已在（幂等重认）+ 未带勾选 → 照常成功，不写留痕', async () => {
      passBusinessGates();
      prisma.supplierBidIntent.findUnique.mockResolvedValue({ id: 'intent-1' });
      await expect(service.confirmBidIntent('s1', 'p1')).resolves.toMatchObject({ confirmed: true });
      expect(prisma.supplierBidIntent.upsert).toHaveBeenCalledTimes(1);
      expect(prisma.supplierIntentClauseAck.create).not.toHaveBeenCalled();
    });

    it('意向已在 + 带了合法勾选 → 另落一行留痕', async () => {
      passBusinessGates();
      prisma.supplierBidIntent.findUnique.mockResolvedValue({ id: 'intent-1' });
      await service.confirmBidIntent('s1', 'p1', null, acks);
      expect(prisma.supplierBidIntent.upsert).toHaveBeenCalledTimes(1);
      expect(prisma.supplierIntentClauseAck.create).toHaveBeenCalledTimes(1);
    });

    it('意向已在 + 带了不全的勾选 → 400（带了就须合法），什么都不写', async () => {
      passBusinessGates();
      prisma.supplierBidIntent.findUnique.mockResolvedValue({ id: 'intent-1' });
      await expect(service.confirmBidIntent('s1', 'p1', null, [{ clauseId: 'q1', checked: true }]))
        .rejects.toMatchObject({ response: { code: 'CLAUSE_ACK_INCOMPLETE' } });
      expect(prisma.supplierBidIntent.upsert).not.toHaveBeenCalled();
      expect(prisma.supplierIntentClauseAck.create).not.toHaveBeenCalled();
    });

    it('业务闸先于勾选闸：截标已过 + 未带勾选 → 409 INTENT_DEADLINE_PASSED，不取条款集', async () => {
      passBusinessGates();
      prisma.bidProject.findUnique.mockResolvedValue({ ...baseProject, deadline: new Date(Date.now() - 1000) });
      await expect(service.confirmBidIntent('s1', 'p1')).rejects.toMatchObject({ response: { code: 'INTENT_DEADLINE_PASSED' } });
      expect(clauseService.resolveClauses).not.toHaveBeenCalled();
      expect(prisma.supplierBidIntent.upsert).not.toHaveBeenCalled();
    });

    it('公告未携带资格条款集 → 既有行为不变：不带勾选照常确认、不写留痕', async () => {
      passBusinessGates(null);
      await expect(service.confirmBidIntent('s1', 'p1')).resolves.toMatchObject({ confirmed: true });
      expect(prisma.supplierBidIntent.upsert).toHaveBeenCalledTimes(1);
      expect(prisma.supplierIntentClauseAck.create).not.toHaveBeenCalled();
    });

    it('意向与勾选留痕走同一事务——留痕写不进去时整笔确认失败', async () => {
      passBusinessGates();
      prisma.supplierBidIntent.findUnique.mockResolvedValue(null);
      // 事务回调拿到的是另一个句柄：两笔写都须经它发出，才算在同一事务里
      const tx: any = {
        supplierBidIntent: { upsert: jest.fn().mockResolvedValue({ confirmedAt: new Date('2026-12-11T02:00:00Z') }) },
        supplierIntentClauseAck: { create: jest.fn().mockRejectedValue(new Error('db down')) },
      };
      prisma.$transaction = jest.fn(async (cb: any) => cb(tx));
      await expect(service.confirmBidIntent('s1', 'p1', null, acks)).rejects.toThrow('db down');
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.supplierBidIntent.upsert).toHaveBeenCalledTimes(1);
      expect(tx.supplierIntentClauseAck.create).toHaveBeenCalledTimes(1);
      expect(prisma.supplierBidIntent.upsert).not.toHaveBeenCalled();
      expect(prisma.supplierIntentClauseAck.create).not.toHaveBeenCalled();
    });

    it('条款服务未接线（可选注入缺席）→ 硬闸抛错、意向不落库（不得改成静默放行）', async () => {
      passBusinessGates();
      const bare = new SupplierPortalService(
        prisma as any, ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), undefined,
      );
      await expect(bare.confirmBidIntent('s1', 'p1')).rejects.toThrow(TypeError);
      expect(prisma.supplierBidIntent.upsert).not.toHaveBeenCalled();
      expect(prisma.supplierIntentClauseAck.create).not.toHaveBeenCalled();
    });
  });

  describe('cancelBidIntent（2026-12-11：开标前 24 小时前可取消，窗口与确认时刻无关）', () => {
    const live = {
      id: 'p1', companyId: 'c1', stage: 'SUBMIT', deadline: new Date(Date.now() + 86400_000),
      openTime: new Date(Date.now() + 48 * 3600_000), isExtractionOnly: false, // 48 小时后开标：距开标超 24 小时 → 可取消
    };

    // project 放宽为 Partial：未排开标用例传去掉 openTime 的对象（默认参数按 live 推断会把 openTime 定成必填）
    function mockIntent(confirmedAt: Date | null, project: Partial<typeof live> = live) {
      prisma.bidProject.findUnique.mockResolvedValue(project);
      prisma.supplierBidIntent.findUnique.mockResolvedValue(confirmedAt ? { confirmedAt } : null);
      prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
      prisma.supplierBidIntent.deleteMany.mockResolvedValue({ count: 1 });
    }

    it('距开标超 24 小时、未投递：删除意向行，回到未确认态（截标前可重新确认）——确认多久了无关', async () => {
      mockIntent(new Date('2026-11-01T00:00:00Z')); // 40 天前确认：窗口只看开标时间（2026-12-11）
      const r = await service.cancelBidIntent('s1', 'p1');
      expect(prisma.supplierBidIntent.deleteMany).toHaveBeenCalledWith({ where: { projectId: 'p1', supplierId: 's1' } });
      expect(r).toMatchObject({ cancelled: true, intentConfirmable: true, intentCancellable: false, intentCancelDeadline: null });
    });

    it('未排开标（openTime 空）→ 照样可取消（2026-12-11 裁定）', async () => {
      const { openTime: _omit, ...noOpen } = live;
      mockIntent(new Date('2026-11-01T00:00:00Z'), noOpen);
      await expect(service.cancelBidIntent('s1', 'p1')).resolves.toMatchObject({ cancelled: true });
      expect(prisma.supplierBidIntent.deleteMany).toHaveBeenCalled();
    });

    it('距开标不足 24 小时 → 409 INTENT_CANCEL_WINDOW_CLOSED，不删行', async () => {
      mockIntent(new Date(Date.now() - 3600_000), { ...live, openTime: new Date(Date.now() + 10 * 3600_000) });
      await expect(service.cancelBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_CANCEL_WINDOW_CLOSED' },
      });
      expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    });

    it('恰满开标前 24 小时 → 已不可取消（边界含）', async () => {
      mockIntent(new Date(Date.now() - 3600_000), { ...live, openTime: new Date(Date.now() + 24 * 3600_000) });
      await expect(service.cancelBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_CANCEL_WINDOW_CLOSED' },
      });
      expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    });

    it('已开标 → 409 INTENT_CANCEL_STAGE_CLOSED（距开标再远也不可取消：开标后承诺进入履约计数）', async () => {
      mockIntent(new Date(Date.now() - 3600_000), { ...live, stage: 'OPENING' });
      await expect(service.cancelBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_CANCEL_STAGE_CLOSED' },
      });
      expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    });

    it('已投递标书 → 409 INTENT_CANCEL_SUBMITTED，不删行（先撤回标书再取消）', async () => {
      mockIntent(new Date(Date.now() - 3600_000));
      prisma.supplierBidSubmission.findFirst.mockResolvedValue({ id: 'sub-1' });
      await expect(service.cancelBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_CANCEL_SUBMITTED' },
      });
      expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    });

    it('无意向 → 幂等成功（不抛、不删行），返回未确认态', async () => {
      mockIntent(null);
      await expect(service.cancelBidIntent('s1', 'p1')).resolves.toMatchObject({
        cancelled: true, intentConfirmable: true, intentCancellable: false, intentCancelDeadline: null,
      });
      expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    });

    it('截标已过且距开标不足 24 小时 → 409（旧口径「截标后 24 小时内仍可取消」作废）', async () => {
      mockIntent(new Date(Date.now() - 3600_000), {
        ...live, deadline: new Date(Date.now() - 60_000), openTime: new Date(Date.now() + 10 * 3600_000),
      });
      await expect(service.cancelBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_CANCEL_WINDOW_CLOSED' },
      });
      expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    });

    it('项目不存在 → 404 NOT_FOUND', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(null);
      await expect(service.cancelBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'NOT_FOUND' },
      });
    });
  });

  describe('投递前置意向闸（2026-11-12）', () => {
    // saveBidDraft 成功链路最小 mock（assertCanSaveBidDraft 放行 + 无既有草稿 → create 新建；
    // 空资产 {} 经 normalize 后全 undefined，assertBidFileAssetsOwnedByUser 空集早退，无需 fileAsset mock）
    function mockDraftPass() {
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p1', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000),
      });
      prisma.supplier.findUnique.mockResolvedValue({ id: 's1', userId: 'u1', status: 'APPROVED', name: '测试供应商' });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
      prisma.supplierBidSubmission.create.mockResolvedValue({ id: 'sub1', status: 'draft' });
    }

    it('公开项目且无意向：保存草稿 400 INTENT_REQUIRED', async () => {
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      prisma.supplierBidIntent.findUnique.mockResolvedValue(null);
      await expect(service.saveBidDraft('s1', 'p1', {} as any)).rejects.toMatchObject({
        response: { code: 'INTENT_REQUIRED' },
      });
    });

    it('邀请制项目豁免（不抛 INTENT_REQUIRED——由后续既有闸门接管）', async () => {
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'INVITED' });
      mockDraftPass();
      await expect(service.saveBidDraft('s1', 'p1', {} as any)).resolves.toBeTruthy();
      expect(prisma.supplierBidIntent.findUnique).not.toHaveBeenCalled();
    });

    it('公开项目且已有意向：放行（后续链路接管）', async () => {
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      prisma.supplierBidIntent.findUnique.mockResolvedValue({ id: 'i1' });
      mockDraftPass();
      await expect(service.saveBidDraft('s1', 'p1', {} as any)).resolves.toBeTruthy();
    });

    it('公开项目且无意向：投递 submitBid 同闸 400 INTENT_REQUIRED（临时过期闸之后）', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
      // submitBid 前置两闸放行：非黑名单、非临时过期
      prisma.supplier.findUnique.mockResolvedValue({ id: 's1', status: 'APPROVED', isTemporary: false, temporaryExpiresAt: null });
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      prisma.supplierBidIntent.findUnique.mockResolvedValue(null);
      await expect(service.submitBid('s1', 'p1', {} as any)).rejects.toMatchObject({
        response: { code: 'INTENT_REQUIRED' },
      });
      expect(prisma.supplierBidSubmission.create).not.toHaveBeenCalled();
    });
  });
});

describe('SupplierPortalService P1-7 — 澄清答疑仅本项目成员可见', () => {
  let svc: any;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn() },
      bidSupplier: { findFirst: jest.fn() },
      announcement: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      // 2026-12-18 公告腿（isIntentApplicable 无文件行时反查）：默认无 PMI 行、无已发布公告
      projectManagementItem: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
      fileAsset: { findFirst: jest.fn().mockResolvedValue(null) },
      invitationRsvp: { findFirst: jest.fn().mockResolvedValue(null) },
      // 意向富化（2026-11-12）：getBidProject 读闸后追加三查（默认无文档 → 走公告腿=不适用、未确认、未投递；测试只断言澄清口径）
      bidDocument: { findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidIntent: { findUnique: jest.fn().mockResolvedValue(null) },
      supplierBidSubmission: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const { SupplierPortalService } = await import('./supplier-portal.service');
    const instance: any = Object.create(SupplierPortalService.prototype);
    instance.prisma = prisma;
    instance.resolveAnnouncementCodes = jest.fn(async (p: any) => [p.projectCode]);
    instance.resolveDisplayCode = jest.fn(async (p: any) => p);
    svc = instance;
  });

  const PROJECT = (clarifications: any[]) => ({
    id: 'p1', projectCode: 'GK-1', name: 'P', stage: 'EVALUATING', isExtractionOnly: false,
    clarifications,
  });

  it('本项目投标成员 → 澄清记录保留（issuer 脱敏照旧）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue(PROJECT([
      { id: 'c1', type: 'question', issuer: '竞争对手公司', reply: '答复', createdAt: new Date() },
    ]));
    prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs1' });

    const result = await svc.getBidProject('p1', 'sup-1');
    expect(result.clarifications).toHaveLength(1);
    expect(result.clarifications[0].issuer).toBe('供应商');
  });

  it('非本项目成员（浏览机会的供应商）→ 澄清记录剥离为空数组，其余字段保留', async () => {
    prisma.bidProject.findUnique.mockResolvedValue(PROJECT([
      { id: 'c1', type: 'clarification', issuer: '主持人', reply: '含他方商务信息', createdAt: new Date() },
    ]));
    prisma.bidSupplier.findFirst.mockResolvedValue(null);

    const result = await svc.getBidProject('p1', 'sup-other');
    expect(result.clarifications).toEqual([]);
    expect(result.name).toBe('P');
  });

  it('supplierId 缺省（内部兼容调用）→ 澄清保留', async () => {
    prisma.bidProject.findUnique.mockResolvedValue(PROJECT([
      { id: 'c1', type: 'clarification', issuer: '主持人', reply: 'x', createdAt: new Date() },
    ]));

    const result = await svc.getBidProject('p1');
    expect(result.clarifications).toHaveLength(1);
  });
});

/* ── W11-① 投标回执 SM2 签名（CTS A-101）── */
import * as smcrypto from 'sm-crypto';
const sm2: any = (smcrypto as any).sm2;

describe('投标回执签名（A-101）', () => {
  const sub = { id: 'sb-1', supplierId: 'sup-1', projectId: 'p1', status: 'submitted', createdAt: new Date('2026-08-26T00:00:00Z'), fileHash: 'hash-x', envelope: null };
  const mkReceipt = (over: Record<string, any> = {}) => ({
    supplierBidSubmission: {
      findUnique: jest.fn().mockResolvedValue({ ...sub, ...over.sub }),
      update: jest.fn().mockResolvedValue({ id: 'sb-1' }),
    },
    supplier: { findUnique: jest.fn().mockResolvedValue(over.supplier ?? { sm2PublicKey: null }) },
    // D5 口径统一（2026-09-17）：签署守卫读 ACTIVE SupplierCert——未显式给 cert 时由 supplier.sm2PublicKey 派生，
    // 既有用例（给 supplier.sm2PublicKey 的）零改动即在新口径下工作
    supplierCert: {
      findFirst: jest.fn().mockResolvedValue(
        over.cert ??
          (over.supplier?.sm2PublicKey
            ? { id: 'cert-a101', supplierId: 'sup-1', certSn: 'SN-A101', publicKey: over.supplier.sm2PublicKey, bindingStatus: 'ACTIVE' }
            : null),
      ),
    },
    // Task6（dual-v3 回执）：getReceiptPayloadFor 新增查表——默认查空（receiptNo null=旧轨回退）
    bidSupplier: { findFirst: jest.fn().mockResolvedValue(null) },
    submissionVersion: { findUnique: jest.fn().mockResolvedValue(null) },
    caOperation: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn() },
    ...over.prisma,
  });

  it('未绑定 SM2 公钥 → 400 SM2_PUBLIC_KEY_MISSING', async () => {
    const svcA = new SupplierPortalService(mkReceipt() as any, ({} as any), new SignatureService(), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), undefined);
    await expect(svcA.getReceiptPayloadFor('sb-1', 'sup-1')).rejects.toMatchObject({ response: { code: 'SM2_PUBLIC_KEY_MISSING' } });
  });

  // P1-6：核验（取负载）与签署两入口的守卫文案分离——展开核验面板不得再弹「无法签署回执」
  it('未绑定 SM2 公钥：核验路径文案含「回执核验失败」且不含「签署」，签署路径保留「无法签署回执」', async () => {
    const mk = () => new SupplierPortalService(mkReceipt() as any, ({} as any), new SignatureService(), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), undefined);
    const verifyErr: any = await mk().getReceiptPayloadFor('sb-1', 'sup-1').catch((e) => e);
    // D5（2026-09-17）：守卫与开标确认共用，措辞通用化——核验路径仍不得出现「签署」（P1-6 意图不变）
    expect(verifyErr.response).toMatchObject({ code: 'SM2_PUBLIC_KEY_MISSING', error: expect.stringContaining('核验失败') });
    expect(verifyErr.response.error).toContain('绑定');
    expect(verifyErr.response.error).not.toContain('签署');

    const signErr: any = await mk().signSubmissionReceipt('sb-1', 'sup-1', 'sig-hex').catch((e) => e);
    expect(signErr.response).toMatchObject({ code: 'SM2_PUBLIC_KEY_MISSING', error: expect.stringContaining('绑定') });
  });

  it('非本人提交 → 403', async () => {
    const svcB = new SupplierPortalService(mkReceipt() as any, ({} as any), new SignatureService(), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), undefined);
    await expect(svcB.getReceiptPayloadFor('sb-1', 'sup-other')).rejects.toMatchObject({ status: 403 });
  });

  it('真实 SM2 签名闭环：取 canonical → 私钥签名 → 验签入库（幂等）', async () => {
    // 生成密钥对（ uncompressed 公钥 04 开头，与 SignatureService 口径一致）
    const kp = sm2.generateKeyPairHex();
    const privKey = kp.privateKey;
    const pubKey = '04' + kp.publicKey.replace(/^04/, '');
    const prisma = mkReceipt({ supplier: { sm2PublicKey: pubKey } });
    // 用独立实例（绕过共享 service 的注入 mock）
    const svc2 = new SupplierPortalService(prisma as any, ({} as any), new SignatureService(), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), undefined);
    const { payload, canonical } = await svc2.getReceiptPayloadFor('sb-1', 'sup-1');
    expect(payload).toMatchObject({ submissionId: 'sb-1', projectId: 'p1', filesCommit: 'hash-x' });
    const signature = sm2.doSignature(canonical, privKey, { hash: true, pubKey: pubKey });
    const r = await svc2.signSubmissionReceipt('sb-1', 'sup-1', signature);
    expect(prisma.supplierBidSubmission.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ receiptSignature: expect.objectContaining({ algorithm: 'SM2/SM3' }) }) }),
    );
    // 幂等：已签名再签 → 直接返回现存
    const prisma2 = mkReceipt({ supplier: { sm2PublicKey: pubKey }, sub: { receiptSignature: { already: true }, receiptSignedAt: new Date() } });
    const svc3 = new SupplierPortalService(prisma2 as any, ({} as any), new SignatureService(), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), undefined);
    await expect(svc3.signSubmissionReceipt('sb-1', 'sup-1', 'anysig')).resolves.toMatchObject({ receiptSignature: { already: true } });
  });

  it('签名不匹配 → 400 RECEIPT_SIGNATURE_INVALID', async () => {
    const kp = sm2.generateKeyPairHex();
    const prisma = mkReceipt({ supplier: { sm2PublicKey: '04' + kp.publicKey.replace(/^04/, '') } });
    const svc2 = new SupplierPortalService(prisma as any, ({} as any), new SignatureService(), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), undefined);
    await expect(svc2.signSubmissionReceipt('sb-1', 'sup-1', 'deadbeef')).rejects.toMatchObject({
      response: { code: 'RECEIPT_SIGNATURE_INVALID' },
    });
  });

  // ── 核验面板重验签（verifySubmissionReceipt：对存档签名只读复验，不落库）──
  const mkSvc = (prisma: any) =>
    new SupplierPortalService(prisma as any, ({} as any), new SignatureService(), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), ({} as any), undefined);

  it('重验签：未签署 → { signed: false }', async () => {
    await expect(mkSvc(mkReceipt()).verifySubmissionReceipt('sb-1', 'sup-1')).resolves.toMatchObject({ signed: false });
  });

  it('重验签：非本人提交 → 403', async () => {
    await expect(mkSvc(mkReceipt()).verifySubmissionReceipt('sb-1', 'sup-other')).rejects.toMatchObject({ status: 403 });
  });

  it('重验签闭环：存档 payload+签名 → verified: true；payload 被篡改 → verified: false', async () => {
    const kp = sm2.generateKeyPairHex();
    const pubKey = '04' + kp.publicKey.replace(/^04/, '');
    // 取真实 canonical 并签名（与签署通道同一口径）
    const { payload, canonical } = await mkSvc(mkReceipt({ supplier: { sm2PublicKey: pubKey } })).getReceiptPayloadFor('sb-1', 'sup-1');
    const signature = sm2.doSignature(canonical, kp.privateKey, { hash: true, pubKey });
    const mkSigned = (storedPayload: Record<string, unknown>) =>
      mkSvc(mkReceipt({
        supplier: { sm2PublicKey: pubKey },
        sub: { receiptSignature: { payload: storedPayload, signature, algorithm: 'SM2/SM3', verifiedAt: '2026-09-14T00:00:00.000Z' } },
      }));
    await expect(mkSigned(payload).verifySubmissionReceipt('sb-1', 'sup-1')).resolves.toMatchObject({
      signed: true, verified: true, algorithm: 'SM2/SM3', archivedVerifiedAt: '2026-09-14T00:00:00.000Z',
    });
    await expect(mkSigned({ ...payload, filesCommit: 'tampered' }).verifySubmissionReceipt('sb-1', 'sup-1')).resolves.toMatchObject({
      signed: true, verified: false,
    });
  });

  it('重验签：签署后证书已解绑/换绑（无公钥）→ verified: false + reason，不抛错', async () => {
    const kp = sm2.generateKeyPairHex();
    const pubKey = '04' + kp.publicKey.replace(/^04/, '');
    const { payload, canonical } = await mkSvc(mkReceipt({ supplier: { sm2PublicKey: pubKey } })).getReceiptPayloadFor('sb-1', 'sup-1');
    const signature = sm2.doSignature(canonical, kp.privateKey, { hash: true, pubKey });
    const svc = mkSvc(mkReceipt({
      supplier: { sm2PublicKey: null },
      sub: { receiptSignature: { payload, signature, algorithm: 'SM2/SM3' } },
    }));
    await expect(svc.verifySubmissionReceipt('sb-1', 'sup-1')).resolves.toMatchObject({
      signed: true, verified: false, reason: 'SM2_PUBLIC_KEY_MISSING',
    });
  });
});

describe('SupplierPortalService — 合同履约证明归属校验', () => {
  const createSubject = (overrides: Record<string, any> = {}) => {
    const prisma = {
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      supplier: { findUnique: jest.fn().mockResolvedValue({ id: 'supplier-1' }) },
      contract: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'contract-1', status: 'performing', signedAssetId: 'signed-contract-asset',
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      contractFulfillment: {
        findFirst: jest.fn().mockResolvedValue({ id: 'fulfillment-1', contractId: 'contract-1', status: 'pending', proofAssetId: null }),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({ id: 'fulfillment-1', proofAssetId: 'asset-1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'fulfillment-1', proofAssetId: 'asset-1' }),
      },
      fileAsset: {
        findUnique: jest.fn().mockResolvedValue({ id: 'asset-1', uploaderId: 'user-1', category: 'contract_document' }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'audit-1' }) },
      ...overrides,
    };
    const subject = Object.create(SupplierPortalService.prototype) as SupplierPortalService;
    (subject as any).prisma = prisma;
    return { subject, prisma };
  };

  it('仅在供应商、合同、履约节点和文件资产同时匹配时挂接并留痕', async () => {
    const { subject, prisma } = createSubject();

    await expect(subject.attachContractFulfillmentProof(
      'user-1', 'contract-1', 'fulfillment-1', 'asset-1',
    )).resolves.toMatchObject({ id: 'fulfillment-1', proofAssetId: 'asset-1' });

    expect(prisma.contract.findFirst).toHaveBeenCalledWith({
      where: { id: 'contract-1', supplierId: 'supplier-1' },
      select: { id: true, status: true, signedAssetId: true },
    });
    expect(prisma.contractFulfillment.findFirst).toHaveBeenCalledWith({
      where: { id: 'fulfillment-1', contractId: 'contract-1' },
      select: { id: true, contractId: true, status: true, proofAssetId: true },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'user-1',
        action: 'CONTRACT_FULFILLMENT_PROOF_ATTACHED',
        resourceId: 'fulfillment-1',
      }),
    });
    expect(prisma.contractFulfillment.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'fulfillment-1',
        contractId: 'contract-1',
        status: { not: 'done' },
        proofAssetId: null,
        contract: {
          supplierId: 'supplier-1',
          status: { in: ['signed', 'performing'] },
          signedAssetId: { not: null },
        },
      },
      data: { proofAssetId: 'asset-1' },
    });
  });

  it('拒绝向只有已签状态但没有签署版文件的历史合同挂接证明', async () => {
    const { subject, prisma } = createSubject();
    prisma.contract.findFirst.mockResolvedValue({
      id: 'contract-1', status: 'performing', signedAssetId: null,
    });

    await expect(subject.attachContractFulfillmentProof(
      'user-1', 'contract-1', 'fulfillment-1', 'asset-1',
    )).rejects.toMatchObject({ response: { code: 'CONTRACT_SIGNED_ASSET_REQUIRED' } });
    expect(prisma.contractFulfillment.updateMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('拒绝访问其他供应商的合同', async () => {
    const { subject, prisma } = createSubject();
    prisma.contract.findFirst.mockResolvedValue(null);

    await expect(subject.attachContractFulfillmentProof(
      'user-1', 'contract-other', 'fulfillment-1', 'asset-1',
    )).rejects.toMatchObject({ response: { code: 'CONTRACT_NOT_FOUND' } });
    expect(prisma.contractFulfillment.update).not.toHaveBeenCalled();
  });

  it('拒绝把其他合同的履约节点挂到当前合同', async () => {
    const { subject, prisma } = createSubject();
    prisma.contractFulfillment.findFirst.mockResolvedValue(null);

    await expect(subject.attachContractFulfillmentProof(
      'user-1', 'contract-1', 'fulfillment-other', 'asset-1',
    )).rejects.toMatchObject({ response: { code: 'FULFILLMENT_NOT_FOUND' } });
    expect(prisma.contractFulfillment.update).not.toHaveBeenCalled();
  });

  it.each([
    ['accepted', 'pending'],
    ['terminated', 'exception'],
  ])('拒绝向 %s 合同挂接或替换履约证明', async (contractStatus, fulfillmentStatus) => {
    const { subject, prisma } = createSubject();
    prisma.contract.findFirst.mockResolvedValue({
      id: 'contract-1', status: contractStatus, signedAssetId: 'signed-contract-asset',
    });
    prisma.contractFulfillment.findFirst.mockResolvedValue({
      id: 'fulfillment-1', contractId: 'contract-1', status: fulfillmentStatus,
    });

    await expect(subject.attachContractFulfillmentProof(
      'user-1', 'contract-1', 'fulfillment-1', 'asset-1',
    )).rejects.toMatchObject({ response: { code: 'PROOF_ATTACHMENT_LOCKED' } });
    expect(prisma.contractFulfillment.update).not.toHaveBeenCalled();
  });

  it('拒绝替换已经完成节点的履约证明', async () => {
    const { subject, prisma } = createSubject();
    prisma.contract.findFirst.mockResolvedValue({
      id: 'contract-1', status: 'performing', signedAssetId: 'signed-contract-asset',
    });
    prisma.contractFulfillment.findFirst.mockResolvedValue({
      id: 'fulfillment-1', contractId: 'contract-1', status: 'done', proofAssetId: 'asset-old',
    });

    await expect(subject.attachContractFulfillmentProof(
      'user-1', 'contract-1', 'fulfillment-1', 'asset-new',
    )).rejects.toMatchObject({ response: { code: 'PROOF_ATTACHMENT_LOCKED' } });
    expect(prisma.contractFulfillment.update).not.toHaveBeenCalled();
  });

  it.each([
    [{ id: 'asset-1', uploaderId: 'user-other', category: 'contract_document' }, 'PROOF_ASSET_FORBIDDEN'],
    [{ id: 'asset-1', uploaderId: 'user-1', category: 'bid_document' }, 'PROOF_ASSET_CATEGORY_INVALID'],
    [null, 'PROOF_ASSET_NOT_FOUND'],
  ])('拒绝不安全的证明资产 %#', async (asset, code) => {
    const { subject, prisma } = createSubject();
    prisma.fileAsset.findUnique.mockResolvedValue(asset);

    await expect(subject.attachContractFulfillmentProof(
      'user-1', 'contract-1', 'fulfillment-1', 'asset-1',
    )).rejects.toMatchObject({ response: { code } });
    expect(prisma.contractFulfillment.update).not.toHaveBeenCalled();
  });

  it.each([
    ['合同正文/签署件', 'contract'],
    ['其他合同履约节点', 'contractFulfillment'],
  ])('拒绝把已用于其他%s的证明资产再次挂接', async (_label, model) => {
    const { subject, prisma } = createSubject();
    prisma[model].findMany.mockResolvedValue([{ id: 'foreign-ref', contractId: 'contract-other' }]);

    await expect(subject.attachContractFulfillmentProof(
      'user-1', 'contract-1', 'fulfillment-1', 'asset-1',
    )).rejects.toMatchObject({ response: { code: 'PROOF_ASSET_ALREADY_BOUND' } });
    expect(prisma.contractFulfillment.updateMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('SupplierPortalService — 成交通知书签收闭环', () => {
  const DELIVERY_VERSION = '2026-09-03T07:00:00.000Z';

  const createSubject = () => {
    const notificationService = {
      resolveActionableForUser: jest.fn().mockResolvedValue({ count: 1 }),
    };
    const prisma = {
      supplier: { findUnique: jest.fn().mockResolvedValue({ id: 'supplier-1' }) },
      bidSupplier: {
        findMany: jest.fn().mockResolvedValue([{ id: 'bid-supplier-1' }]),
        findFirst: jest.fn().mockResolvedValue({ id: 'bid-supplier-1' }),
      },
      awardLetterDelivery: {
        findMany: jest.fn().mockResolvedValue([{ id: 'delivery-abcdef123456', letterAssetId: 'asset-1', signedAt: null }]),
        findUnique: jest.fn().mockResolvedValue({
          id: 'delivery-abcdef123456', supplierId: 'bid-supplier-1', letterAssetId: 'asset-1',
          deliveredAt: new Date(DELIVERY_VERSION), receivedAt: new Date('2026-09-03T08:00:00.000Z'), signedAt: null,
        }),
        findFirst: jest.fn().mockResolvedValue({ id: 'delivery-abcdef123456', supplierId: 'bid-supplier-1', receivedAt: null }),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'delivery-abcdef123456', ...data })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      fileAsset: {
        findMany: jest.fn().mockResolvedValue([{
          id: 'asset-1', originalName: '成交通知书.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          size: 2048, sha256: 'sha',
        }]),
      },
    };
    const subject = Object.create(SupplierPortalService.prototype) as SupplierPortalService;
    (subject as any).prisma = prisma;
    (subject as any).notificationService = notificationService;
    return { subject, prisma, notificationService };
  };

  it('列表仅返回本企业通知书并附安全文件元数据和回执编号', async () => {
    const { subject } = createSubject();

    await expect(subject.listMyAwardLetters('user-1')).resolves.toEqual([
      expect.objectContaining({
        id: 'delivery-abcdef123456',
        receiptNo: expect.stringMatching(/^AL-/),
        letterAsset: expect.objectContaining({ id: 'asset-1', originalName: '成交通知书.docx' }),
      }),
    ]);
  });

  it('签收前校验 delivery 对应的 BidSupplier 属于当前供应商', async () => {
    const { subject, prisma, notificationService } = createSubject();

    await subject.signAwardLetter('user-1', 'delivery-abcdef123456', 'asset-1', DELIVERY_VERSION);

    expect(prisma.bidSupplier.findFirst).toHaveBeenCalledWith({
      where: { id: 'bid-supplier-1', supplierId: 'supplier-1' },
      select: { id: true },
    });
    expect(prisma.awardLetterDelivery.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'delivery-abcdef123456', letterAssetId: 'asset-1',
        deliveredAt: new Date(DELIVERY_VERSION), signedAt: null, receivedAt: { not: null },
      },
      data: expect.objectContaining({ signedBy: 'user-1', signedAt: expect.any(Date) }),
    });
    expect(notificationService.resolveActionableForUser).toHaveBeenCalledWith(
      'user-1', 'AWARD_LETTER', '/award-letters?deliveryId=delivery-abcdef123456',
    );
  });

  it('拒绝签收没有实际文件的遗留通知书记录', async () => {
    const { subject, prisma, notificationService } = createSubject();
    prisma.awardLetterDelivery.findUnique.mockResolvedValue({
      id: 'delivery-abcdef123456', supplierId: 'bid-supplier-1', letterAssetId: null,
      deliveredAt: new Date(DELIVERY_VERSION), receivedAt: new Date('2026-09-03T08:00:00.000Z'), signedAt: null,
    });

    await expect(subject.signAwardLetter('user-1', 'delivery-abcdef123456', 'asset-1', DELIVERY_VERSION))
      .rejects.toMatchObject({ response: { code: 'AWARD_LETTER_ASSET_REQUIRED' } });

    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
    expect(notificationService.resolveActionableForUser).not.toHaveBeenCalled();
  });

  it('拒绝在明确查看通知书文件之前签收', async () => {
    const { subject, prisma, notificationService } = createSubject();
    prisma.awardLetterDelivery.findUnique.mockResolvedValue({
      id: 'delivery-abcdef123456', supplierId: 'bid-supplier-1', letterAssetId: 'asset-1',
      deliveredAt: new Date(DELIVERY_VERSION), receivedAt: null, signedAt: null,
    });

    await expect(subject.signAwardLetter('user-1', 'delivery-abcdef123456', 'asset-1', DELIVERY_VERSION))
      .rejects.toMatchObject({ response: { code: 'AWARD_LETTER_NOT_RECEIVED' } });

    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
    expect(notificationService.resolveActionableForUser).not.toHaveBeenCalled();
  });

  it('拒绝签收其他供应商的通知书', async () => {
    const { subject, prisma } = createSubject();
    prisma.bidSupplier.findFirst.mockResolvedValue(null);

    await expect(subject.signAwardLetter('user-1', 'delivery-abcdef123456', 'asset-1', DELIVERY_VERSION))
      .rejects.toMatchObject({ response: { code: 'AWARD_LETTER_FORBIDDEN' } });
    expect(prisma.awardLetterDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('并发签收只有首个请求能落签，随后返回数据库中的同一签收结果', async () => {
    const { subject, prisma } = createSubject();
    const persisted = {
      id: 'delivery-abcdef123456', supplierId: 'bid-supplier-1', letterAssetId: 'asset-1',
      deliveredAt: new Date(DELIVERY_VERSION), receivedAt: new Date('2026-09-03T08:00:00Z'),
      signedAt: new Date('2026-09-03T08:00:00Z'), signedBy: 'user-1',
    };
    prisma.awardLetterDelivery.updateMany.mockResolvedValue({ count: 0 });
    prisma.awardLetterDelivery.findUnique
      .mockResolvedValueOnce({
        id: 'delivery-abcdef123456', supplierId: 'bid-supplier-1', letterAssetId: 'asset-1',
        deliveredAt: new Date(DELIVERY_VERSION), receivedAt: new Date('2026-09-03T08:00:00Z'), signedAt: null,
      })
      .mockResolvedValueOnce(persisted);

    await expect(subject.signAwardLetter('user-1', 'delivery-abcdef123456', 'asset-1', DELIVERY_VERSION))
      .resolves.toMatchObject({ ...persisted, receiptNo: expect.stringMatching(/^AL-/) });
  });

  it('查看回执只能写入客户端实际打开的通知书版本', async () => {
    const { subject, prisma } = createSubject();
    prisma.awardLetterDelivery.findUnique
      .mockResolvedValueOnce({
        id: 'delivery-abcdef123456', supplierId: 'bid-supplier-1', letterAssetId: 'asset-1',
        deliveredAt: new Date(DELIVERY_VERSION), receivedAt: null, signedAt: null,
      })
      .mockResolvedValueOnce({
        id: 'delivery-abcdef123456', supplierId: 'bid-supplier-1', letterAssetId: 'asset-2',
        deliveredAt: new Date('2026-09-03T09:00:00.000Z'), receivedAt: null, signedAt: null,
      });
    prisma.awardLetterDelivery.updateMany.mockResolvedValue({ count: 0 });

    await expect(subject.markAwardLetterReceived(
      'user-1', 'delivery-abcdef123456', 'asset-1', DELIVERY_VERSION,
    )).rejects.toMatchObject({ response: { code: 'AWARD_LETTER_VERSION_CHANGED' } });

    expect(prisma.awardLetterDelivery.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'delivery-abcdef123456', letterAssetId: 'asset-1',
        deliveredAt: new Date(DELIVERY_VERSION), receivedAt: null,
      },
      data: { receivedAt: expect.any(Date) },
    });
  });

  it('签收更新未命中且文件已重发时拒绝旧版本回调', async () => {
    const { subject, prisma, notificationService } = createSubject();
    prisma.awardLetterDelivery.updateMany.mockResolvedValue({ count: 0 });
    prisma.awardLetterDelivery.findUnique
      .mockResolvedValueOnce({
        id: 'delivery-abcdef123456', supplierId: 'bid-supplier-1', letterAssetId: 'asset-1',
        deliveredAt: new Date(DELIVERY_VERSION), receivedAt: new Date('2026-09-03T08:00:00Z'), signedAt: null,
      })
      .mockResolvedValueOnce({
        id: 'delivery-abcdef123456', supplierId: 'bid-supplier-1', letterAssetId: 'asset-2',
        deliveredAt: new Date('2026-09-03T09:00:00.000Z'), receivedAt: null, signedAt: null,
      });

    await expect(subject.signAwardLetter(
      'user-1', 'delivery-abcdef123456', 'asset-1', DELIVERY_VERSION,
    )).rejects.toMatchObject({ response: { code: 'AWARD_LETTER_VERSION_CHANGED' } });

    expect(notificationService.resolveActionableForUser).not.toHaveBeenCalled();
  });
});

/* ==========================================================   X.509 真证书绑定轨（rawCert 唯一事实源 + 链闸 + PoP）——真 CA 接入阶段1
   夹具：test/fixtures/ca-chain（gen-test-ca-chain.sh 生成的 SM2 真链）
   自包含 harness（Object.create 模式，同 P1-7 describe）——bindCert 触达面小
   ================================================================= */
describe('X.509 真证书绑定轨（rawCert+链闸+PoP）', () => {
  const pathx = require('path');
  const FX = pathx.resolve(__dirname, '../../test/fixtures/ca-chain');
  const fsx = require('fs');
  const osx = require('os');
  const { parseCertificate } = require('../common/crypto/x509/x509-cert');
  const leafDer = fsx.readFileSync(pathx.join(FX, 'leaf.der'));
  const leaf = parseCertificate(leafDer);
  const rawCertB64 = leafDer.toString('base64');
  const POP_INPUT = { popNonce: 'a'.repeat(64), popSignature: 'b'.repeat(128) };

  let svc: any;
  let prisma: any;
  let signature: any;
  let redis: any;

  const mkStoreDir = (files: string[]): string => {
    const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'bind-trust-'));
    for (const f of files) fsx.copyFileSync(pathx.join(FX, f), pathx.join(dir, f));
    return dir;
  };
  const mockHappyPath = () => {
    prisma.supplier.findUnique.mockResolvedValue({ id: 'supplier-1', name: '四川水发建设有限公司' });
    prisma.supplierCert.findUnique.mockResolvedValue(null);
    prisma.supplierCert.updateMany.mockResolvedValue({ count: 0 });
    prisma.supplierCert.create.mockResolvedValue({ id: 'cert-x' });
    prisma.supplier.update.mockResolvedValue({});
  };

  beforeEach(() => {
    prisma = {
      supplier: { findUnique: jest.fn(), update: jest.fn() },
      supplierCert: { findUnique: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn(), create: jest.fn(), update: jest.fn() },
      $transaction: jest.fn((fn: any) => fn(prisma)),
    };
    signature = { verify: jest.fn().mockReturnValue(true), isValidPublicKey: jest.fn().mockReturnValue(true) };
    redis = { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue('OK'), del: jest.fn().mockResolvedValue(1) };
    const instance: any = Object.create(SupplierPortalService.prototype);
    instance.prisma = prisma;
    instance.signatureService = signature;
    instance.redis = redis;
    instance.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    svc = instance;
  });

  afterEach(() => {
    delete process.env.TRUSTED_CA_DIR;
    delete process.env.CERT_CHAIN_ENFORCE;
  });

  it('rawCert happy path：DER 为唯一事实源入库（serial/DN/公钥/有效期取自证书），PoP 通过', async () => {
    process.env.TRUSTED_CA_DIR = mkStoreDir(['root.pem', 'inter.pem']);
    mockHappyPath();
    (redis.get as jest.Mock).mockResolvedValue('1');
    await svc.bindCert('supplier-1', { rawCert: rawCertB64, ...POP_INPUT });
    expect(prisma.supplierCert.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        certSn: leaf.serialHex,
        certDn: leaf.subjectDn,
        publicKey: leaf.publicKeyHex,
        rawCert: rawCertB64,
        issuerDn: leaf.issuerDn,
        certSource: 'x509',
        notBefore: leaf.notBefore,
        expiresAt: leaf.notAfter,
      }),
    }));
  });

  it('声明字段与 DER 不一致 → 400 CERT_FIELDS_MISMATCH（防前端谎报）', async () => {
    mockHappyPath();
    await expect(svc.bindCert('supplier-1', {
      certSn: 'NOT-THE-SERIAL', certDn: leaf.subjectDn, publicKey: leaf.publicKeyHex, rawCert: rawCertB64, ...POP_INPUT,
    })).rejects.toMatchObject({ response: { code: 'CERT_FIELDS_MISMATCH' } });
    expect(prisma.supplierCert.create).not.toHaveBeenCalled();
  });

  it('链闸：锚目录只有错根 → 400 CERT_UNTRUSTED', async () => {
    process.env.TRUSTED_CA_DIR = mkStoreDir(['wrong-root.pem']);
    mockHappyPath();
    await expect(svc.bindCert('supplier-1', { rawCert: rawCertB64, ...POP_INPUT }))
      .rejects.toMatchObject({ response: { code: 'CERT_UNTRUSTED' } });
  });

  it('CERT_CHAIN_ENFORCE=false → 错根降级告警放行（灰度开关）', async () => {
    process.env.TRUSTED_CA_DIR = mkStoreDir(['wrong-root.pem']);
    process.env.CERT_CHAIN_ENFORCE = 'false';
    mockHappyPath();
    (redis.get as jest.Mock).mockResolvedValue('1');
    await expect(svc.bindCert('supplier-1', { rawCert: rawCertB64, ...POP_INPUT })).resolves.toBeDefined();
    expect(prisma.supplierCert.create).toHaveBeenCalled();
  });

  it('无锚目录 → 链闸跳过，rawCert 轨仍可绑定（mock 兼容期）', async () => {
    mockHappyPath();
    (redis.get as jest.Mock).mockResolvedValue('1');
    await expect(svc.bindCert('supplier-1', { rawCert: rawCertB64, ...POP_INPUT })).resolves.toBeDefined();
  });

  it('PoP：rawCert 轨缺 nonce → POP_REQUIRED；nonce 不存在/已用 → POP_NONCE_INVALID；验签失败 → CERT_POP_FAILED', async () => {
    mockHappyPath();
    await expect(svc.bindCert('supplier-1', { rawCert: rawCertB64 }))
      .rejects.toMatchObject({ response: { code: 'POP_REQUIRED' } });
    (redis.get as jest.Mock).mockResolvedValue(null);
    await expect(svc.bindCert('supplier-1', { rawCert: rawCertB64, ...POP_INPUT }))
      .rejects.toMatchObject({ response: { code: 'POP_NONCE_INVALID' } });
    (redis.get as jest.Mock).mockResolvedValue('1');
    signature.verify.mockReturnValueOnce(false);
    await expect(svc.bindCert('supplier-1', { rawCert: rawCertB64, ...POP_INPUT }))
      .rejects.toMatchObject({ response: { code: 'CERT_POP_FAILED' } });
    expect(prisma.supplierCert.create).not.toHaveBeenCalled();
  });

  it('非法 DER → 400 INVALID_CERT；挑战端点下发 nonce 并写 Redis 300s', async () => {
    mockHappyPath();
    await expect(svc.bindCert('supplier-1', { rawCert: Buffer.from('not-a-cert').toString('base64'), ...POP_INPUT }))
      .rejects.toMatchObject({ response: { code: 'INVALID_CERT' } });
    const ch = await svc.issueCertBindChallenge('supplier-1');
    expect(ch.nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(ch.expiresIn).toBe(300);
    expect(redis.set).toHaveBeenCalledWith(
      expect.stringContaining(`ukey:pop:supplier-1:${ch.nonce}`), '1', 'EX', 300,
    );
  });

  it('mock 轨（无 rawCert）行为不变：不带 PoP 可绑定，不触发链闸', async () => {
    mockHappyPath();
    await expect(svc.bindCert('supplier-1', {
      certSn: 'SN-MOCK', certDn: 'CN=四川水发建设有限公司,O=蜀水云采模拟CA,C=CN', publicKey: `04${'ef'.repeat(64)}`,
    })).resolves.toBeDefined();
    expect(prisma.supplierCert.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ certSource: 'mock' }),
    }));
  });
});

/* ══ 谈判采购适应性（2026-10-19 用户裁定）：详情页采购文件正常显示下载 + 公告位显示采购邀请书 ══
 * 根因①：getBidProject 邀请书 RSVP 回退按 PMI id 查 invitationRsvp.projectId，而生成端
 *         （ai.generateNotificationContent，2026-10-16）已把该列规范化为 BidProject id——
 *         新轨回执恒漏查 → invitationLetter null（旧文「曾经正确改过」即此处回归）。
 * 根因②：getBidProject 不富化 negotiation（仅列表接口做）——详情页拿不到谈判配置，
 *         采购文件卡片无数据可渲染（谈判项目无 BidDocument → 恒「暂无采购文件」）。 */
describe('SupplierPortalService — getBidProject 谈判采购适应性', () => {
  let svc: any;
  let prisma: any;
  let redis: any;

  const project = {
    id: 'bp-1', projectCode: 'SWHI-TP-2026101902', projectManagementItemId: 'pmi-1',
    name: '便携式全液压岩心钻机采购', procurementMethod: '谈判采购', roundMode: 'negotiation',
    stage: 'SUBMIT', openTime: new Date(), deadline: new Date(Date.now() + 86400_000),
    downloadDeadline: null, riskNote: null, isExtractionOnly: false,
    bondRequired: false, bondAmount: null, scope: null, qualification: null,
    contact: null, qualityRequirement: null, clarifications: [], currentRoundNo: 1,
    _count: { suppliers: 3 }, openingSession: null,
  };

  beforeEach(() => {
    prisma = {
      // 每次深克隆 fixture：getBidProject 会原位写入 invitationLetter/negotiation/announcement——
      // 复用同一对象会让先跑用例的写入短路后续用例的 !invitationLetter 守卫（跨测试污染）
      bidProject: { findUnique: jest.fn().mockResolvedValue(structuredClone(project)) },
      // 本人为投标成员（澄清记录不剥离）
      bidSupplier: { findFirst: jest.fn().mockResolvedValue({ id: 'member-1' }) },
      // PMI 编号查询与 resolveDisplayCode 均查 projectManagementItem.findUnique → 无 PMI 行则原样返回；
      // findMany 为 2026-12-18 公告腿（isIntentApplicable 无文件行反查）——默认无 PMI 行/无已发布公告
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      announcement: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      fileAsset: { findFirst: jest.fn().mockResolvedValue(null) },
      invitationRsvp: { findFirst: jest.fn().mockResolvedValue(null) },
      // 意向富化（2026-11-12）：谈判项目无 BidDocument 行 → findFirst(null)=不适用（真实口径）；
      // 未确认、未投递两查同批（2026-12-09 取消窗口派生）
      bidDocument: { findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidIntent: { findUnique: jest.fn().mockResolvedValue(null) },
      supplierBidSubmission: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    redis = { get: jest.fn().mockResolvedValue(null), set: jest.fn(), del: jest.fn() };
    const instance: any = Object.create(SupplierPortalService.prototype);
    instance.prisma = prisma;
    instance.redis = redis;
    instance.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    svc = instance;
  });

  it('Redis 有谈判配置 → 详情下发 negotiation 摘要（窗口/下载模式/文件数）', async () => {
    redis.get.mockResolvedValue(JSON.stringify({
      projectId: 'bp-1',
      acquireStartTime: '2026-10-20 09:00', acquireEndTime: '2026-10-25 15:00',
      bidOpeningTime: '2026-10-26 14:00', downloadMode: 'free',
      refFileKeys: ['project-management/xxx-谈判采购文件.docx'], attachFileIds: [],
    }));
    const res = await svc.getBidProject('bp-1', 'supplier-1');
    expect((res as any).negotiation).toMatchObject({
      acquireStartTime: '2026-10-20 09:00',
      acquireEndTime: '2026-10-25 15:00',
      downloadMode: 'free',
      fileCount: 1,
    });
  });

  it('无谈判配置 → negotiation 为 null（非谈判项目不受影响）', async () => {
    const res = await svc.getBidProject('bp-1', 'supplier-1');
    expect((res as any).negotiation).toBeNull();
  });

  it('RSVP 行 projectId 为 BidProject id（2026-10-16 新轨）→ invitationLetter 命中 kind rsvp', async () => {
    prisma.invitationRsvp.findFirst.mockImplementation(({ where }: any) => {
      // 查询须覆盖双 id 空间（in 数组含 BidProject id）——按 PMI id 单查即漏（本缺陷）
      const ids: string[] = where?.projectId?.in ?? [where?.projectId].filter(Boolean);
      expect(ids).toEqual(expect.arrayContaining(['bp-1']));
      return {
        title: '关于便携式全液压岩心钻机采购采购项目候选供应商邀请的通知',
        summary: '{"采购方式":"谈判采购","预算金额":"87.3 万元"}',
        status: 'ACCEPTED', expiresAt: null, respondedAt: new Date(),
      };
    });
    const res = await svc.getBidProject('bp-1', 'supplier-1');
    const letter = (res as any).invitationLetter;
    expect(letter).toMatchObject({ kind: 'rsvp', status: 'ACCEPTED' });
    expect(letter.summaryFields).toMatchObject({ 采购方式: '谈判采购' });
  });

  it('旧轨 RSVP 行 projectId 为 PMI id → 同样命中（双 id 兼容，回归不破）', async () => {
    prisma.invitationRsvp.findFirst.mockImplementation(({ where }: any) => {
      const ids: string[] = where?.projectId?.in ?? [where?.projectId].filter(Boolean);
      return ids.includes('pmi-1')
        ? { title: '旧轨邀请通知', summary: null, status: 'PENDING', expiresAt: new Date(), respondedAt: null }
        : null;
    });
    const res = await svc.getBidProject('bp-1', 'supplier-1');
    expect((res as any).invitationLetter).toMatchObject({ kind: 'rsvp', title: '旧轨邀请通知' });
  });

  it('无公告、无邀请书文件、无 RSVP → invitationLetter 无值（前端按谈判项目渲染「暂无邀请书」）', async () => {
    const res = await svc.getBidProject('bp-1', 'supplier-1');
    expect((res as any).invitationLetter).toBeFalsy();
    expect((res as any).announcement).toBeNull();
  });
});

/* ══ 谈判采购文件解析与下载（2026-10-19 修复主根因）：
 * :3005「引用采购文件」勾选的是 PMI 阶段附件（Attachment.objectKey，本地 uploads/ 磁盘），
 * 旧实现按 FileAsset.key 解析恒空 → 供应商端 files:[] = 「无法看到采购文件」。
 * 新口径：Attachment 主轨 + FileAsset 兼容轨；逐文件下载走专用端点（受邀+窗口+清单内三闸）。 */
describe('SupplierPortalService — getNegotiationFiles / downloadNegotiationFile', () => {
  let svc: any;
  let prisma: any;
  let redis: any;
  let res: { setHeader: jest.Mock; end: jest.Mock };

  const CFG = {
    projectId: 'bp-1', supplierIds: ['sup-1'],
    acquireStartTime: '2026-10-19 00:00', acquireEndTime: '2026-12-31 23:59',
    bidOpeningTime: '2027-01-10 14:00',
    refFileKeys: ['project-management/1-pmi-1-tender_document-谈判采购文件.docx'],
    attachFileIds: [],
    downloadMode: 'free',
  };

  beforeEach(async () => {
    // 四个下载用例往 uploads/ 写临时文件。那是运行期目录（不入库）：本机开着接口所以一直存在，
    // 干净检出（CI、新建 worktree）里要等别的用例顺带建出来才有——先建，别让这几条看调度运气
    const { mkdir } = require('node:fs/promises');
    await mkdir(require('node:path').resolve(process.cwd(), 'uploads'), { recursive: true });
    prisma = {
      supplier: { findUnique: jest.fn().mockResolvedValue({ id: 'sup-1', name: '腾威达液压设备（成都）有限公司' }) },
      bidSupplier: { findUnique: jest.fn().mockResolvedValue({ id: 'roster-1' }), findFirst: jest.fn().mockResolvedValue({ id: 'roster-1' }), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      fileAsset: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
      attachment: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
    };
    redis = { get: jest.fn().mockResolvedValue(JSON.stringify(CFG)) };
    // 双轨 mock 默认（2026-11-20）：委托真实 fs 读本地——既有下载用例的字节断言语义原样保留；
    // 双轨专项用例自行覆写 null/Buffer
    const readBufferMock = readAttachmentBuffer as unknown as jest.Mock;
    const realFs = jest.requireActual('node:fs/promises') as typeof import('node:fs/promises');
    const realPath = jest.requireActual('node:path') as typeof import('node:path');
    readBufferMock.mockReset();
    readBufferMock.mockImplementation(async (objectKey: string) =>
      realFs.readFile(realPath.resolve(process.cwd(), 'uploads', objectKey)),
    );
    const instance: any = Object.create(SupplierPortalService.prototype);
    instance.prisma = prisma;
    instance.redis = redis;
    instance.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    svc = instance;
    res = { setHeader: jest.fn(), end: jest.fn() };
  });

  it('refFileKeys 命中 PMI 阶段附件（Attachment.objectKey）→ files 非空且走门户专用下载 URL', async () => {
    prisma.attachment.findMany.mockResolvedValue([
      { id: 'att-1', fileName: 'SWHI-TP-2026101901-谈判采购文件.docx', fileSize: 12345, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    ]);
    const r = await svc.getNegotiationFiles('bp-1', 'sup-1');
    expect(r.files).toHaveLength(1);
    expect(r.files[0]).toMatchObject({ id: 'att-1', name: 'SWHI-TP-2026101901-谈判采购文件.docx' });
    expect(r.files[0].url).toBe('/api/supplier-portal/bid-projects/bp-1/negotiation-files/att-1/download');
  });

  it('历史 FileAsset.key 兼容轨保留（统一走门户专用下载端点，2026-11-05 下载方式治理）', async () => {
    prisma.fileAsset.findMany.mockImplementation(({ where }: any) =>
      where?.key ? [{ id: 'fa-1', originalName: 'legacy.docx', size: 9, mimeType: 'application/msword' }] : [],
    );
    const r = await svc.getNegotiationFiles('bp-1', 'sup-1');
    expect(r.files).toHaveLength(1);
    expect(r.files[0].url).toBe('/api/supplier-portal/bid-projects/bp-1/negotiation-files/fa-1/download');
  });

  it('未受邀 → 403 NOT_INVITED（136x：闸按 supplierId 判——名册无本供应商行即拒）', async () => {
    prisma.bidSupplier.findFirst.mockResolvedValue(null);
    await expect(svc.getNegotiationFiles('bp-1', 'sup-1')).rejects.toMatchObject({ status: 403 });
  });

  it('名册残行名旧（供应商改名后快照未及同步）→ 按 supplierId 放行，不再按 name 键误拦（136x）', async () => {
    prisma.attachment.findMany.mockResolvedValue([
      { id: 'att-1', fileName: '谈判文件.docx', fileSize: 99, mimeType: 'application/pdf' },
    ]);
    const r = await svc.getNegotiationFiles('bp-1', 'sup-1');
    expect(r.files).toHaveLength(1);
    // 闸不再走 [projectId, supplierName] 唯一键查询（与详情页 member 同键 supplierId）
    expect(prisma.bidSupplier.findUnique).not.toHaveBeenCalled();
  });

  it('下载：附件不在配置引用集 → 403 FILE_NOT_IN_CONFIG（防跨项目附件越权）', async () => {
    prisma.attachment.findUnique.mockResolvedValue({ fileName: 'x.docx', objectKey: 'other/key.docx', mimeType: 'a/b' });
    await expect(svc.downloadNegotiationFile('bp-1', 'att-x', 'sup-1', res)).rejects.toMatchObject({
      status: 403,
      response: { code: 'FILE_NOT_IN_CONFIG' },
    });
  });

  it('下载：受邀 + 窗口内 + 清单内 → 流式输出（header + buffer）', async () => {
    const { writeFile, rm } = require('node:fs/promises');
    const path = require('node:path');
    const tmpKey = 'nego-spec-tmp.docx';
    // 本用例的配置引用集指向临时 key（与磁盘临时文件对应）
    redis.get.mockResolvedValue(JSON.stringify({ ...CFG, refFileKeys: [tmpKey] }));
    const abs = path.resolve(process.cwd(), 'uploads', tmpKey);
    await writeFile(abs, Buffer.from('PK-fake-docx'));
    try {
      prisma.attachment.findUnique.mockResolvedValue({ fileName: '谈判采购文件.docx', objectKey: tmpKey, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
      await svc.downloadNegotiationFile('bp-1', 'att-1', 'sup-1', res);
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', expect.stringContaining(encodeURIComponent('谈判采购文件.docx')));
      expect(res.end).toHaveBeenCalledWith(Buffer.from('PK-fake-docx'));
    } finally {
      await rm(abs, { force: true });
    }
  });

  it('下载：窗口未开始 → 400 ACQUIRE_NOT_STARTED', async () => {
    redis.get.mockResolvedValue(JSON.stringify({ ...CFG, acquireStartTime: '2099-01-01 09:00', acquireEndTime: '2099-01-02 15:00' }));
    await expect(svc.downloadNegotiationFile('bp-1', 'att-1', 'sup-1', res)).rejects.toMatchObject({
      status: 400,
      response: { code: 'ACQUIRE_NOT_STARTED' },
    });
  });

  /* ── 下载方式治理（2026-11-05）：解密下载必须输入密码，密码不下发供应商端 ── */

  const CFG_ENC = { ...CFG, downloadMode: 'encrypted', downloadPassword: '285913' };

  it('encrypted 配置：文件清单不回传密码（旧实现明文下发 → 闸门形同虚设）', async () => {
    redis.get.mockResolvedValue(JSON.stringify(CFG_ENC));
    prisma.attachment.findMany.mockResolvedValue([
      { id: 'att-1', fileName: 'a.docx', fileSize: 1, mimeType: 'a/b' },
    ]);
    const r = await svc.getNegotiationFiles('bp-1', 'sup-1');
    expect(r.downloadMode).toBe('encrypted');
    expect(JSON.stringify(r)).not.toContain('285913');
    expect(JSON.stringify(r)).not.toContain('password');
  });

  it('旧 paid 配置：归一为 free（付费暂不支持，无闸门语义一致）', async () => {
    redis.get.mockResolvedValue(JSON.stringify({ ...CFG, downloadMode: 'paid', paidAmount: '500' }));
    const r = await svc.getNegotiationFiles('bp-1', 'sup-1');
    expect(r.downloadMode).toBe('free');
  });

  it('坏配置 encrypted-缺密码（旧 DTO 允许）：读侧归一 free + 下载不设闸——防下载端恒 403 卡死', async () => {
    const { writeFile, rm } = require('node:fs/promises');
    const path = require('node:path');
    redis.get.mockResolvedValue(JSON.stringify({ ...CFG, downloadMode: 'encrypted', refFileKeys: ['nego-spec-bad.docx'] }));
    const r = await svc.getNegotiationFiles('bp-1', 'sup-1');
    expect(r.downloadMode).toBe('free');
    const abs = path.resolve(process.cwd(), 'uploads', 'nego-spec-bad.docx');
    await writeFile(abs, Buffer.from('BAD-CFG-PLAIN'));
    prisma.attachment.findUnique.mockResolvedValue({ fileName: 'bad.docx', objectKey: 'nego-spec-bad.docx', mimeType: 'a/b' });
    try {
      await svc.downloadNegotiationFile('bp-1', 'att-1', 'sup-1', res); // 无密码直接放行
      expect(res.end).toHaveBeenCalledWith(Buffer.from('BAD-CFG-PLAIN'));
    } finally {
      await rm(abs, { force: true });
    }
  });

  it('encrypted 下载：未携带密码 → 403 WRONG_PASSWORD', async () => {
    redis.get.mockResolvedValue(JSON.stringify(CFG_ENC));
    await expect(svc.downloadNegotiationFile('bp-1', 'att-1', 'sup-1', res)).rejects.toMatchObject({
      status: 403,
      response: { code: 'WRONG_PASSWORD' },
    });
  });

  it('encrypted 下载：密码错误 → 403 WRONG_PASSWORD（与未传同码，不泄露差异）', async () => {
    redis.get.mockResolvedValue(JSON.stringify(CFG_ENC));
    await expect(svc.downloadNegotiationFile('bp-1', 'att-1', 'sup-1', res, '000000')).rejects.toMatchObject({
      status: 403,
      response: { code: 'WRONG_PASSWORD' },
    });
  });

  it('encrypted 下载：密码正确 + 清单内 → 流式输出（主轨附件）', async () => {
    const { writeFile, rm } = require('node:fs/promises');
    const path = require('node:path');
    redis.get.mockResolvedValue(JSON.stringify({ ...CFG_ENC, refFileKeys: ['nego-spec-enc.docx'] }));
    const abs = path.resolve(process.cwd(), 'uploads', 'nego-spec-enc.docx');
    await writeFile(abs, Buffer.from('ENC-PLAIN'));
    prisma.attachment.findUnique.mockResolvedValue({ fileName: 'enc.docx', objectKey: 'nego-spec-enc.docx', mimeType: 'a/b' });
    try {
      await svc.downloadNegotiationFile('bp-1', 'att-1', 'sup-1', res, '285913');
      expect(res.end).toHaveBeenCalledWith(Buffer.from('ENC-PLAIN'));
    } finally {
      await rm(abs, { force: true });
    }
  });

  it('free 下载：多余 password 参数被忽略（免费模式不设闸）', async () => {
    const { writeFile, rm } = require('node:fs/promises');
    const path = require('node:path');
    const tmpKey = 'nego-spec-free.docx';
    redis.get.mockResolvedValue(JSON.stringify({ ...CFG, refFileKeys: [tmpKey] }));
    const abs = path.resolve(process.cwd(), 'uploads', tmpKey);
    await writeFile(abs, Buffer.from('FREE-PLAIN'));
    prisma.attachment.findUnique.mockResolvedValue({ fileName: 'free.docx', objectKey: tmpKey, mimeType: 'a/b' });
    try {
      await svc.downloadNegotiationFile('bp-1', 'att-1', 'sup-1', res, 'whatever');
      expect(res.end).toHaveBeenCalledWith(Buffer.from('FREE-PLAIN'));
    } finally {
      await rm(abs, { force: true });
    }
  });

  it('FileAsset 兼容轨下载（MinIO + 非密封）：id ∈ attachFileIds + 密码正确 → 流式输出；密码闸同样生效', async () => {
    // 文件顶部对 bid-document.crypto / minio.client 有全局 mock（streamToBuffer 恒返 'plaintext'），
    // 本用例覆写 streamToBuffer 模块属性以验证真实数据链（service 经属性访问调用，spy 生效）
    const cryptoMod = require('../announcement/bid-document.crypto');
    const stbSpy = jest.spyOn(cryptoMod, 'streamToBuffer').mockResolvedValue(Buffer.from('FA-PLAIN'));
    redis.get.mockResolvedValue(JSON.stringify({ ...CFG_ENC, refFileKeys: [], attachFileIds: ['fa-9'] }));
    prisma.attachment.findUnique.mockResolvedValue(null);
    prisma.fileAsset.findUnique.mockResolvedValue({ key: 'general/x.bin', sealedPath: null, sealedKey: null, clientEncrypted: false, originalName: 'x.bin', mimeType: 'application/octet-stream' });
    try {
      await svc.downloadNegotiationFile('bp-1', 'fa-9', 'sup-1', res, '285913');
      expect(res.end).toHaveBeenCalledWith(Buffer.from('FA-PLAIN'));
      expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', expect.stringContaining(encodeURIComponent('x.bin')));
      await expect(svc.downloadNegotiationFile('bp-1', 'fa-9', 'sup-1', res)).rejects.toMatchObject({
        status: 403, response: { code: 'WRONG_PASSWORD' },
      });
    } finally {
      stbSpy.mockRestore();
    }
  });

  it('FileAsset 兼容轨：既不在 attachFileIds 也不在 refFileKeys → 403 FILE_NOT_IN_CONFIG', async () => {
    redis.get.mockResolvedValue(JSON.stringify({ ...CFG_ENC, refFileKeys: [], attachFileIds: ['fa-9'] }));
    prisma.attachment.findUnique.mockResolvedValue(null);
    prisma.fileAsset.findUnique.mockResolvedValue({ key: 'general/other.bin', sealedPath: null, sealedKey: null, clientEncrypted: false, originalName: 'other.bin', mimeType: 'application/octet-stream' });
    await expect(svc.downloadNegotiationFile('bp-1', 'fa-x', 'sup-1', res, '285913')).rejects.toMatchObject({
      status: 403,
      response: { code: 'FILE_NOT_IN_CONFIG' },
    });
  });

  /* ── 谈判下载留痕（2026-11-12）：谈判轨此前零记录——下载后回写名册，
   * 公告「投标情况」/开标确认面板的下载列对谈判项目不再失真。
   * 留痕时点=下载成功（res.end 送出后）——授权尝试/失败出口不写 ── */
  describe('谈判下载留痕（2026-11-12）', () => {
    it('下载成功后回写名册 downloadStatus/lastDownloadAt', async () => {
      // FileAsset 兼容轨（免真实磁盘临时文件）。streamToBuffer 走 spyOn 覆写：
      // 既有 FileAsset 用例的 mockRestore 会清掉文件顶部工厂 mock 的实现
      //（本用例排其后，裸依赖全局 mock 恒拿 undefined）——桩形状与其对齐
      const cryptoMod = require('../announcement/bid-document.crypto');
      const stbSpy = jest.spyOn(cryptoMod, 'streamToBuffer').mockResolvedValue(Buffer.from('DL-PLAIN'));
      redis.get.mockResolvedValue(JSON.stringify({ ...CFG, refFileKeys: ['general/k1.pdf'] }));
      prisma.attachment.findUnique.mockResolvedValue(null);
      prisma.fileAsset.findUnique.mockResolvedValue({ key: 'general/k1.pdf', sealedPath: null, sealedKey: null, clientEncrypted: false, originalName: 'f.pdf', mimeType: 'application/pdf' });
      try {
        await svc.downloadNegotiationFile('bp-1', 'fa-1', 'sup-1', res);
        expect(res.end).toHaveBeenCalledWith(Buffer.from('DL-PLAIN'));
        expect(prisma.bidSupplier.updateMany).toHaveBeenCalledWith(expect.objectContaining({
          where: { projectId: 'bp-1', supplierName: '腾威达液压设备（成都）有限公司' },
          data: expect.objectContaining({ downloadStatus: '已下载', lastDownloadAt: expect.any(Date) }),
        }));
      } finally {
        stbSpy.mockRestore();
      }
    });

    it('失败出口不写名册：encrypted 错密码（403 WRONG_PASSWORD）→ updateMany 未被调用', async () => {
      redis.get.mockResolvedValue(JSON.stringify(CFG_ENC));
      await expect(svc.downloadNegotiationFile('bp-1', 'att-1', 'sup-1', res, '000000')).rejects.toMatchObject({
        status: 403,
        response: { code: 'WRONG_PASSWORD' },
      });
      expect(prisma.bidSupplier.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('updateContact 空 DTO 显性拒绝（2026-10-28 联系人「假成功」纵深）', () => {
    // 根因是供应商门户 api.put 漏 Content-Type → 后端收空 DTO → 条件更新全跳过 →
    // 200「成功」零字段落库。前端已修（jsonWriteInit）；此处把空 DTO 从静默无操作
    // 改为显性 400，未来任何同类客户端缺陷立即显形而非假成功。
    let ctSvc: any;
    let ctPrisma: any;

    beforeEach(() => {
      ctPrisma = {
        supplier: { findUnique: jest.fn().mockResolvedValue({ id: 'supplier-1' }) },
        supplierContact: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'ct-1', supplierId: 'supplier-1', isPrimary: false,
            phone: sealPii('13800138001') as string,
          }),
          update: jest.fn(),
        },
      };
      ctSvc = Object.create(SupplierPortalService.prototype) as any;
      ctSvc.prisma = ctPrisma;
      ctSvc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    });

    it('空对象 → 400 EMPTY_UPDATE，不触达 prisma.update', async () => {
      await expect(ctSvc.updateContact('supplier-1', 'ct-1', {})).rejects.toMatchObject({
        status: 400,
        response: { code: 'EMPTY_UPDATE' },
      });
      expect(ctPrisma.supplierContact.update).not.toHaveBeenCalled();
    });

    it('仅含 undefined 字段的对象 → 同样 400 EMPTY_UPDATE', async () => {
      await expect(
        ctSvc.updateContact('supplier-1', 'ct-1', { name: undefined, phone: undefined }),
      ).rejects.toMatchObject({ status: 400, response: { code: 'EMPTY_UPDATE' } });
    });

    it('任一字段有值 → 正常放行（回归保护）', async () => {
      ctPrisma.supplierContact.update.mockResolvedValue({
        id: 'ct-1', supplierId: 'supplier-1', name: '张三', isPrimary: false,
        phone: sealPii('13800138001') as string,
      });
      const r = await ctSvc.updateContact('supplier-1', 'ct-1', { name: '张三' });
      expect(ctPrisma.supplierContact.update).toHaveBeenCalled();
      expect(r.name).toBe('张三');
    });
  });

  it('downloadNegotiationFile 主轨双失 → 404 ATTACHMENT_FILE_MISSING（不再裸 500，2026-11-20 双轨）', async () => {
    const readBufferMock = readAttachmentBuffer as unknown as jest.Mock;
    readBufferMock.mockReset();
    readBufferMock.mockResolvedValue(null);
    prisma.attachment.findUnique.mockResolvedValue({
      fileName: '谈判采购文件.docx',
      objectKey: CFG.refFileKeys[0],
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });

    await expect(
      svc.downloadNegotiationFile('bp-1', 'att-9', 'sup-1', res),
    ).rejects.toMatchObject({ response: { code: 'ATTACHMENT_FILE_MISSING' } });
  });

  it('downloadNegotiationFile 主轨本地 miss + MinIO 副本命中 → 返 buffer 并设置下载头', async () => {
    const readBufferMock = readAttachmentBuffer as unknown as jest.Mock;
    readBufferMock.mockReset();
    readBufferMock.mockResolvedValue(Buffer.from('negotiation-pdf'));
    prisma.attachment.findUnique.mockResolvedValue({
      fileName: '谈判采购文件.docx',
      objectKey: CFG.refFileKeys[0],
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });

    await svc.downloadNegotiationFile('bp-1', 'att-9', 'sup-1', res);

    expect(res.end).toHaveBeenCalledWith(Buffer.from('negotiation-pdf'));
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', expect.stringContaining(encodeURIComponent('谈判采购文件.docx')));
  });
});

/** 谈判配置 DTO（2026-11-05 下载方式治理）：付费暂不支持——downloadMode 白名单只剩 free/encrypted */
describe('NegotiationConfigDto — 下载方式白名单', () => {
  const { plainToInstance } = require('class-transformer');
  const { validateSync } = require('class-validator');
  const { NegotiationConfigDto } = require('../supplier/dto/negotiation-config.dto');

  const base = {
    projectId: 'bp-1', supplierIds: ['sup-1'],
    acquireStartTime: '2026-11-05 09:00', acquireEndTime: '2026-11-20 17:00', bidOpeningTime: '2026-11-21 14:00',
    refFileKeys: [], attachFileIds: [],
  };

  it("downloadMode='paid' → 校验拒绝（付费暂不支持）", () => {
    const dto = plainToInstance(NegotiationConfigDto, { ...base, downloadMode: 'paid' });
    const errors = validateSync(dto);
    expect(errors.some((e: any) => e.property === 'downloadMode')).toBe(true);
  });

  it("downloadMode='encrypted' 缺密码 → 校验拒绝（密码必填）", () => {
    const dto = plainToInstance(NegotiationConfigDto, { ...base, downloadMode: 'encrypted' });
    const errors = validateSync(dto);
    expect(errors.some((e: any) => e.property === 'downloadPassword')).toBe(true);
  });

  it("downloadMode='encrypted' 带密码 → 通过；'free' → 通过", () => {
    expect(validateSync(plainToInstance(NegotiationConfigDto, { ...base, downloadMode: 'encrypted', downloadPassword: '285913' }))).toHaveLength(0);
    expect(validateSync(plainToInstance(NegotiationConfigDto, { ...base, downloadMode: 'free' }))).toHaveLength(0);
  });
});

describe('供应商侧唱标字段配置下发与草稿 customFields（2026-12-14）', () => {
  const { Prisma } = require('@prisma/client');
  const { DEFAULT_OPENING_FIELDS, computeOpeningFieldConfigHash } = require('../bid/opening-field-config.util');
  const CONFIG_WITH_DYN = {
    fields: [
      ...DEFAULT_OPENING_FIELDS,
      { key: 'projectManager', label: '项目经理', type: 'text', required: true },
      { key: 'warrantyMonths', label: '质保月数', type: 'number', required: false },
    ],
  };

  const buildSvc = (prismaOverrides: Record<string, any> = {}) => {
    const p: any = {
      bidProject: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'bp-1',
          companyId: null,
          projectCode: 'BID-001',
          projectManagementItemId: null,
          name: '测试项目',
          procurementMethod: '公开招标',
          openTime: new Date(Date.now() + 86400_000),
          deadline: new Date(Date.now() + 86400_000),
          downloadDeadline: new Date(Date.now() + 86400_000),
          stage: 'SUBMIT',
          isExtractionOnly: false,
          bondRequired: false,
          clarifications: [],
          openingFieldConfig: CONFIG_WITH_DYN,
          openingSession: null,
          _count: { suppliers: 0 },
        }),
      },
      bidSupplier: { findFirst: jest.fn().mockResolvedValue({ id: 'bs-1' }) },
      supplierBidSubmission: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'sub-1', ...data })),
        update: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'sub-1', ...data })),
      },
      supplierBidIntent: { findUnique: jest.fn().mockResolvedValue({ confirmedAt: new Date() }) },
      supplier: {
        findUnique: jest.fn().mockResolvedValue({ id: 'sup-1', userId: 'u-1', status: 'APPROVED', isTemporary: false }),
      },
      bidDocument: { findFirst: jest.fn().mockResolvedValue(null) },
      announcement: { findFirst: jest.fn().mockResolvedValue({ id: 'ann-1', title: '招标公告' }), findMany: jest.fn().mockResolvedValue([]) },
      // 2026-12-18 公告腿（isIntentApplicable 无文件行反查）：默认无 PMI 行、无已发布公告
      projectManagementItem: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
      fileAsset: { findMany: jest.fn().mockResolvedValue([]) },
      ...prismaOverrides,
    };
    const svc = new SupplierPortalService(
      p, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    return { svc, p };
  };

  it('getBidProject 返回 resolved openingFieldConfig 与对应 openingFieldConfigHash', async () => {
    const { svc, p } = buildSvc();
    const res: any = await svc.getBidProject('bp-1', 'sup-1');
    expect(res.openingFieldConfig).toEqual(CONFIG_WITH_DYN);
    expect(res.openingFieldConfigHash).toBe(computeOpeningFieldConfigHash({ openingFieldConfig: CONFIG_WITH_DYN }));
    // select 必须显式包含 openingFieldConfig
    expect(p.bidProject.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ openingFieldConfig: true }),
    }));
  });

  it('saveBidDraft 仅留项目配置非固定键（trim/截断），全空清洗后落 Prisma.JsonNull', async () => {
    const { svc, p } = buildSvc();
    await svc.saveBidDraft('sup-1', 'bp-1', {
      bidPrice: '100',
      customFields: {
        amount: '不应进入',
        projectManager: '  王五  ',
        warrantyMonths: '12',
        rogue: '剥离',
      },
    } as any);
    expect(p.supplierBidSubmission.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        customFields: { projectManager: '王五', warrantyMonths: '12' },
      }),
    }));

    // 已有草稿更新为空对象 → 写 Prisma.JsonNull
    p.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub-1', status: 'draft' });
    await svc.saveBidDraft('sup-1', 'bp-1', {
      customFields: { projectManager: '   ', rogue: '剥离' },
    } as any);
    expect(p.supplierBidSubmission.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        customFields: Prisma.JsonNull,
      }),
    }));
  });
});
