import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { BidBackupService, StagedBackup } from './bid-backup.service';
import { minioClient } from '../upload/minio.client';
import * as crypto from 'crypto';

jest.mock('../upload/minio.client', () => ({
  minioClient: { putObject: jest.fn(), getObject: jest.fn(), removeObject: jest.fn(), copyObject: jest.fn() },
  MINIO_BUCKET: 'test-bucket',
}));

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

/** 构造一个 streamToBuffer 可消费的异步可迭代对象 */
function fakeStream(buf: Buffer): any {
  return { async *[Symbol.asyncIterator]() { yield buf; } };
}

describe('BidBackupService', () => {
  let service: BidBackupService;
  let prisma: any;

  beforeEach(async () => {
    jest.clearAllMocks();
    delete process.env.BID_BACKUP_ENABLED;
    prisma = {
      bidFileBackup: { upsert: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
      supplierBidSubmission: { findUnique: jest.fn(), findMany: jest.fn() },
      fileAsset: { findUnique: jest.fn() },
      bidSupplier: { findFirst: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [BidBackupService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = module.get(BidBackupService);
  });

  describe('buildBackupKey / computeSha256', () => {
    it('buildBackupKey 生成独立前缀路径', () => {
      expect(service.buildBackupKey('p1', 's1', 'technical', 'sealed/p1/s1/bid.pdf.enc'))
        .toBe('sealed-backup/p1/s1/technical/bid.pdf.enc');
    });
    it('computeSha256 与 node crypto 一致', () => {
      const buf = Buffer.from('hello');
      expect(service.computeSha256(buf)).toBe(sha(buf));
    });
  });

  describe('stageBackup', () => {
    const input = {
      projectId: 'p1', supplierId: 's1', fileRole: 'technical' as const,
      fileAssetId: 'a1', sealedPath: 'sealed/p1/s1/bid.pdf.enc',
      ciphertext: Buffer.from('cipher-bytes'), wrappedDek: 'wrapped==', plaintextSha256: 'plainsha',
    };

    it('成功：putObject 后返回 StagedBackup，含正确 ciphertextSha256', async () => {
      (minioClient.putObject as jest.Mock).mockResolvedValue({});
      const staged = await service.stageBackup(input);
      expect(minioClient.putObject).toHaveBeenCalledWith(
        'test-bucket', 'sealed-backup/p1/s1/technical/bid.pdf.enc',
        input.ciphertext, input.ciphertext.length, { 'Content-Type': 'application/octet-stream' },
      );
      expect(staged).toMatchObject({
        fileRole: 'technical', backupKey: 'sealed-backup/p1/s1/technical/bid.pdf.enc',
        sealedPath: input.sealedPath, wrappedDek: 'wrapped==',
        ciphertextSha256: sha(input.ciphertext), size: input.ciphertext.length,
      });
    });

    it('putObject 失败：返回 null 且不抛（不阻断提交）', async () => {
      (minioClient.putObject as jest.Mock).mockRejectedValue(new Error('minio down'));
      await expect(service.stageBackup(input)).resolves.toBeNull();
    });

    it('功能关闭（BID_BACKUP_ENABLED=false）：返回 null 且不写 MinIO', async () => {
      process.env.BID_BACKUP_ENABLED = 'false';
      const module: TestingModule = await Test.createTestingModule({
        providers: [BidBackupService, { provide: PrismaService, useValue: prisma }],
      }).compile();
      const disabled = module.get(BidBackupService);
      expect(disabled.isEnabled()).toBe(false);
      await expect(disabled.stageBackup(input)).resolves.toBeNull();
      expect(minioClient.putObject).not.toHaveBeenCalled();
    });

    it('P0-2b sourceCopy：走服务端 copyObject（不预做 encodeURI、不调 putObject）并返回正确元数据', async () => {
      (minioClient.copyObject as jest.Mock).mockResolvedValue({});
      const sourceKey = 'v3-staging/p1/s1/1700000000000-ab12cd34 中文.outer';
      const staged = await service.stageBackup({
        projectId: 'p1',
        supplierId: 's1',
        fileRole: 'technical',
        fileAssetId: 'a1',
        sealedPath: sourceKey,
        sourceCopy: { sourceKey, sha256: 'c'.repeat(64), size: 2048 },
        wrappedDek: 'wrapped==',
        plaintextSha256: 'plainsha',
      } as any);
      expect(minioClient.putObject).not.toHaveBeenCalled();
      expect(minioClient.copyObject).toHaveBeenCalledWith(
        'test-bucket',
        'sealed-backup/p1/s1/technical/1700000000000-ab12cd34 中文.outer',
        `/test-bucket/${sourceKey}`,
      );
      expect(staged).toEqual({
        fileAssetId: 'a1',
        fileRole: 'technical',
        backupKey: 'sealed-backup/p1/s1/technical/1700000000000-ab12cd34 中文.outer',
        sealedPath: sourceKey,
        wrappedDek: 'wrapped==',
        ciphertextSha256: 'c'.repeat(64),
        plaintextSha256: 'plainsha',
        size: 2048,
      });
    });

    it('P0-2b sourceCopy：copyObject 失败返回 null 且不抛', async () => {
      (minioClient.copyObject as jest.Mock).mockRejectedValue(new Error('copy fail'));
      const staged = await service.stageBackup({
        projectId: 'p1',
        supplierId: 's1',
        fileRole: 'technical',
        fileAssetId: 'a1',
        sealedPath: 'v3-staging/p1/s1/x.outer',
        sourceCopy: { sourceKey: 'v3-staging/p1/s1/x.outer', sha256: 'c'.repeat(64), size: 10 },
        wrappedDek: 'wrapped==',
        plaintextSha256: 'plainsha',
      } as any);
      expect(staged).toBeNull();
    });
  });

  describe('persistBackup', () => {
    it('以 [supplierId,projectId,fileRole] 幂等 upsert，create/update 含 wrappedDek 与哈希', async () => {
      prisma.bidFileBackup.upsert.mockResolvedValue({});
      const staged: StagedBackup = {
        fileAssetId: 'a1', fileRole: 'technical', backupKey: 'bk', sealedPath: 'sp',
        wrappedDek: 'wd', ciphertextSha256: 'csha', plaintextSha256: 'psha', size: 5,
      };
      await service.persistBackup(prisma, staged, {
        projectId: 'p1', supplierId: 's1', receiptNo: 'TB-1', submittedAt: new Date('2026-01-01'), backupSource: 'submission',
      });
      expect(prisma.bidFileBackup.upsert).toHaveBeenCalledWith({
        where: { projectId_supplierId_fileRole_revision: { supplierId: 's1', projectId: 'p1', fileRole: 'technical', revision: 0 } },
        update: expect.objectContaining({ backupKey: 'bk', wrappedDek: 'wd', ciphertextSha256: 'csha', backupSource: 'submission', cryptoVersion: 'envelope-v1' }),
        create: expect.objectContaining({ projectId: 'p1', supplierId: 's1', fileRole: 'technical', backupKey: 'bk', wrappedDek: 'wd' }),
      });
    });
  });

  describe('reconcileMissing', () => {
    it('功能关闭：直接返回 0，不查询', async () => {
      process.env.BID_BACKUP_ENABLED = 'false';
      const module: TestingModule = await Test.createTestingModule({
        providers: [BidBackupService, { provide: PrismaService, useValue: prisma }],
      }).compile();
      const disabled = module.get(BidBackupService);
      await expect(disabled.reconcileMissing()).resolves.toBe(0);
      expect(prisma.supplierBidSubmission.findMany).not.toHaveBeenCalled();
    });

    it('缺失的从 sealedPath 读密文补齐（backupSource=reconcile）', async () => {
      const ciphertext = Buffer.from('sealed-cipher');
      prisma.supplierBidSubmission.findMany.mockResolvedValue([{
        id: 'sub1', supplierId: 's1', projectId: 'p1', submittedAt: new Date('2026-01-01'),
        technicalFileAssetId: 'a1', businessFileAssetId: null, coverLetterAssetId: null,
        technicalSealedKey: 'wd', businessSealedKey: null, coverLetterSealedKey: null,
      }]);
      prisma.bidFileBackup.findFirst.mockResolvedValue(null); // 无备份（T0 起核验走 findFirst 最新版）
      prisma.fileAsset.findUnique.mockResolvedValue({ id: 'a1', sealedPath: 'sealed/p1/s1/bid.enc', sha256: 'psha' });
      (minioClient.getObject as jest.Mock).mockResolvedValue(fakeStream(ciphertext));
      (minioClient.putObject as jest.Mock).mockResolvedValue({});
      prisma.bidSupplier.findFirst.mockResolvedValue({ receiptNo: 'TB-9' });
      prisma.bidFileBackup.upsert.mockResolvedValue({});

      const n = await service.reconcileMissing();
      expect(n).toBe(1);
      expect(minioClient.getObject).toHaveBeenCalledWith('test-bucket', 'sealed/p1/s1/bid.enc');
      expect(prisma.bidFileBackup.upsert).toHaveBeenCalledWith(expect.objectContaining({
        update: expect.objectContaining({ backupSource: 'reconcile', ciphertextSha256: sha(ciphertext), receiptNo: 'TB-9' }),
      }));
    });

    it('已存在备份 → 跳过不补', async () => {
      prisma.supplierBidSubmission.findMany.mockResolvedValue([{
        id: 'sub1', supplierId: 's1', projectId: 'p1', submittedAt: new Date(),
        technicalFileAssetId: 'a1', businessFileAssetId: null, coverLetterAssetId: null,
        technicalSealedKey: 'wd', businessSealedKey: null, coverLetterSealedKey: null,
      }]);
      prisma.bidFileBackup.findFirst.mockResolvedValue({ id: 'b1' }); // 已有（T0 起存在性查 findFirst）
      await expect(service.reconcileMissing()).resolves.toBe(0);
      expect(minioClient.getObject).not.toHaveBeenCalled();
    });

    it('单条补备失败不中断整体', async () => {
      prisma.supplierBidSubmission.findMany.mockResolvedValue([{
        id: 'sub1', supplierId: 's1', projectId: 'p1', submittedAt: new Date(),
        technicalFileAssetId: 'a1', businessFileAssetId: null, coverLetterAssetId: null,
        technicalSealedKey: 'wd', businessSealedKey: null, coverLetterSealedKey: null,
      }]);
      prisma.bidFileBackup.findFirst.mockResolvedValue(null);
      prisma.fileAsset.findUnique.mockResolvedValue({ id: 'a1', sealedPath: 'sealed/x.enc', sha256: 'p' });
      (minioClient.getObject as jest.Mock).mockRejectedValue(new Error('read fail'));
      await expect(service.reconcileMissing()).resolves.toBe(0);
    });
  });

  describe('verify', () => {
    it('无提交记录 → overall=missing，perFile 为空', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue(null);
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      const r = await service.verify('p1', 's1');
      expect(r.overall).toBe('missing');
      expect(r.perFile).toEqual([]);
    });

    it('备份与 sealed 密文一致 → consistent，且写审计', async () => {
      const cipher = Buffer.from('same-cipher');
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ technicalFileAssetId: 'a1', businessFileAssetId: null, coverLetterAssetId: null });
      prisma.bidSupplier.findFirst.mockResolvedValue({ receiptNo: 'TB-1' });
      prisma.bidFileBackup.findFirst.mockResolvedValue({ ciphertextSha256: sha(cipher), backupKey: 'bk', sealedPath: 'sp', backupSource: 'submission', submittedAt: new Date() });
      (minioClient.getObject as jest.Mock).mockResolvedValue(fakeStream(cipher));
      const r = await service.verify('p1', 's1', 'actor1');
      expect(r.overall).toBe('consistent');
      expect(r.perFile[0]).toMatchObject({ fileRole: 'technical', status: 'consistent', backupIntact: true, sealedMatchesBackup: true });
      expect(prisma.auditLog.create).toHaveBeenCalled();
    });

    it('sealed 密文与备份不一致 → tampered', async () => {
      const backupBuf = Buffer.from('backup-cipher');
      const sealedBuf = Buffer.from('TAMPERED');
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ technicalFileAssetId: 'a1', businessFileAssetId: null, coverLetterAssetId: null });
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      prisma.bidFileBackup.findFirst.mockResolvedValue({ ciphertextSha256: sha(backupBuf), backupKey: 'bk', sealedPath: 'sp', backupSource: 'submission', submittedAt: new Date() });
      (minioClient.getObject as jest.Mock)
        .mockResolvedValueOnce(fakeStream(backupBuf))
        .mockResolvedValueOnce(fakeStream(sealedBuf));
      const r = await service.verify('p1', 's1');
      expect(r.overall).toBe('tampered');
      expect(r.perFile[0].sealedMatchesBackup).toBe(false);
    });

    it('期望文件缺备份行 → 该文件 missing，overall=missing', async () => {
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ technicalFileAssetId: 'a1', businessFileAssetId: null, coverLetterAssetId: null });
      prisma.bidSupplier.findFirst.mockResolvedValue(null);
      prisma.bidFileBackup.findFirst.mockResolvedValue(null);
      const r = await service.verify('p1', 's1');
      expect(r.overall).toBe('missing');
      expect(r.perFile[0].status).toBe('missing');
    });

    it('P0-2b：verify 流式计算多块哈希（不依赖 streamToBuffer 整文件缓冲）', async () => {
      const part1 = Buffer.from('chunk-1-');
      const part2 = Buffer.from('chunk-2');
      const combinedSha = sha(Buffer.concat([part1, part2]));
      const multiChunkStream = () => ({
        async *[Symbol.asyncIterator]() {
          yield part1;
          yield part2;
        },
      });
      prisma.supplierBidSubmission.findUnique.mockResolvedValue({ technicalFileAssetId: 'a1', businessFileAssetId: null, coverLetterAssetId: null });
      prisma.bidSupplier.findFirst.mockResolvedValue({ receiptNo: 'TB-1' });
      prisma.bidFileBackup.findFirst.mockResolvedValue({ ciphertextSha256: combinedSha, backupKey: 'bk', sealedPath: 'sp', backupSource: 'submission', submittedAt: new Date() });
      (minioClient.getObject as jest.Mock)
        .mockResolvedValueOnce(multiChunkStream())
        .mockResolvedValueOnce(multiChunkStream());

      const r = await service.verify('p1', 's1');
      expect(r.overall).toBe('consistent');
      expect(r.perFile[0].backupSha256).toBe(combinedSha);
      expect(r.perFile[0].sealedSha256).toBe(combinedSha);
    });
  });
});

describe('verify v3 分派（阶段2.5 T5）', () => {
  const V3_ENV = { files: { technical: { assetId: 'fa-1', plainSha256: 'p'.repeat(64) } } };
  const mkV3 = (over: any = {}) => ({
    prisma: {
      supplierBidSubmission: { findUnique: jest.fn().mockResolvedValue(over.sub ?? { id: 's1', envelopeVersion: 'dual-v3', envelope: V3_ENV }) },
      submissionVersion: { findUnique: jest.fn().mockResolvedValue(over.snapshot ?? { envelope: V3_ENV }) },
      bidFileBackup: { findFirst: jest.fn().mockResolvedValue(over.backup ?? { ciphertextSha256: 'CS', plaintextSha256: 'p'.repeat(64), backupKey: 'bk', sealedPath: 'sp', backupSource: 'submission', submittedAt: new Date() }) },
      bidSupplier: { findFirst: jest.fn().mockResolvedValue(null) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    },
    svc: null as any,
  });
  const boot = (m: any) => {
    const { BidBackupService } = require('./bid-backup.service');
    m.svc = new BidBackupService(m.prisma) as any;
    // getObject 双读（backupKey/sealedPath 同字节）——哈希自证闭环
    const crypto = require('crypto');
    const buf = Buffer.from('mirror-cipher');
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    m.prisma.bidFileBackup.findFirst.mockImplementation(async () => null);
    (minioClient.getObject as jest.Mock).mockImplementation(async () => require('stream').Readable.from([buf]));
    m._sha = sha;
    return m;
  };

  test('v3：expected 角色来自信封快照（资产列全 null 不再恒 missing）+ 哈希一致 → consistent', async () => {
    const m = boot(mkV3());
    m.prisma.bidFileBackup.findFirst.mockResolvedValue({ ciphertextSha256: m._sha, plaintextSha256: 'p'.repeat(64), backupKey: 'bk', sealedPath: 'sp', backupSource: 'submission', submittedAt: new Date() });
    const r = await m.svc.verify('p1', 's1');
    expect(r.overall).toBe('consistent');
    expect(m.prisma.submissionVersion.findUnique).toHaveBeenCalled();
    expect(r.perFile).toEqual([expect.objectContaining({ fileRole: 'technical', status: 'consistent' })]);
  });

  test('v3：备份 plaintextSha256 与快照锚点不符 → tampered', async () => {
    const m = boot(mkV3({ backup: null }));
    m.prisma.bidFileBackup.findFirst.mockResolvedValue({ ciphertextSha256: m._sha, plaintextSha256: 'x'.repeat(64), backupKey: 'bk', sealedPath: 'sp', backupSource: 'submission', submittedAt: new Date() });
    const r = await m.svc.verify('p1', 's1');
    expect(r.overall).toBe('tampered');
  });

  test('v3：快照缺失 → 该文件 missing（不误判 consistent）', async () => {
    const m = boot(mkV3({ snapshot: null }));
    const r = await m.svc.verify('p1', 's1');
    expect(r.overall).toBe('missing');
  });
});
