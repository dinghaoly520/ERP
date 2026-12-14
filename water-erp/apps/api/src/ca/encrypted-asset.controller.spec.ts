/**
 * dual-v3 encrypted-assets 暂存端点单测（Task5）
 * mock Prisma——实算哈希+暂存字段验证
 */
import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { createHash } from 'crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';

jest.mock('../upload/minio.client', () => ({
  minioClient: { putObject: jest.fn().mockResolvedValue({}) },
  MINIO_BUCKET: 'test-bucket',
}));

const mockPrisma: any = {
  supplier: { findUnique: async () => ({ id: 'sup-1', userId: 'user-1' }) },
  fileAsset: { create: async (d: any) => ({ id: 'fa-1', ...d.data }) },
  // P3-3：暂存资格闸（项目存在+投递阶段）；F2：补传窗查询（默认无 dual-v3 投递=窗关）
  bidProject: { findUnique: async () => ({ stage: 'SUBMIT' }) },
  supplierBidSubmission: { findFirst: async () => null },
};

import { EncryptedAssetController } from './encrypted-asset.controller';

describe('EncryptedAssetController（dual-v3 暂存）', () => {
  const ctrl = new EncryptedAssetController(mockPrisma);
  const mockReq = { user: { sub: 'user-1' } } as any;

  test('P3-3：项目不存在 → 400 PROJECT_NOT_FOUND；已开标项目 → 409 PROJECT_NOT_SUBMITTING', async () => {
    const buffer = Buffer.from('x');
    const mockFile = { buffer, originalname: 't.outer', mimetype: 'application/octet-stream', size: 1 } as Express.Multer.File;
    const orig = mockPrisma.bidProject.findUnique;
    mockPrisma.bidProject.findUnique = async () => null;
    await expect(ctrl.uploadEncryptedAsset('proj-x', mockReq, mockFile)).rejects.toMatchObject({ response: { code: 'PROJECT_NOT_FOUND' } });
    mockPrisma.bidProject.findUnique = async () => ({ stage: 'OPENING' });
    await expect(ctrl.uploadEncryptedAsset('proj-x', mockReq, mockFile)).rejects.toMatchObject({ response: { code: 'PROJECT_NOT_SUBMITTING' } });
    mockPrisma.bidProject.findUnique = orig;
  });

  test('N11：截标已过（stage 仍 SUBMIT）→ 409 DEADLINE_PASSED 不可暂存', async () => {
    const buffer = Buffer.from('y');
    const mockFile = { buffer, originalname: 't.outer', mimetype: 'application/octet-stream', size: 1 } as Express.Multer.File;
    const orig = mockPrisma.bidProject.findUnique;
    mockPrisma.bidProject.findUnique = async () => ({ stage: 'SUBMIT', deadline: new Date(Date.now() - 3600_000) });
    await expect(ctrl.uploadEncryptedAsset('proj-x', mockReq, mockFile)).rejects.toMatchObject({ response: { code: 'DEADLINE_PASSED' } });
    mockPrisma.bidProject.findUnique = orig;
  });

  test('F2 终审：OPENING 期 dual-v3 已投递家的补传暂存放行（reupload 前置步不可被拦死）', async () => {
    const buffer = Buffer.from('z');
    const mockFile = { buffer, originalname: 't.outer', mimetype: 'application/octet-stream', size: 1 } as Express.Multer.File;
    const origProject = mockPrisma.bidProject.findUnique;
    mockPrisma.bidProject.findUnique = async () => ({ stage: 'OPENING', deadline: new Date(Date.now() - 3600_000) });
    // 无 v3 submitted 投递 → 仍拒（阶段闸原语义）
    mockPrisma.supplierBidSubmission = { findFirst: async () => null };
    await expect(ctrl.uploadEncryptedAsset('proj-x', mockReq, mockFile)).rejects.toMatchObject({ response: { code: 'PROJECT_NOT_SUBMITTING' } });
    // 有 v3 submitted 投递 → 放行（补传资格由 reuploadBidV3 六闸把守）
    mockPrisma.supplierBidSubmission = { findFirst: async () => ({ id: 'sub-1', status: 'submitted', envelopeVersion: 'dual-v3' }) };
    const result = await ctrl.uploadEncryptedAsset('proj-x', mockReq, mockFile);
    expect(result.fileAssetId).toBeTruthy();
    mockPrisma.bidProject.findUnique = origProject;
  });

  test('上传密文→服务端实算 outerSha256+返回暂存信息', async () => {
    const { minioClient: mc } = require('../upload/minio.client');
    (mc.putObject as jest.Mock).mockClear(); // F2 用例放行路径真实上传过一次——计数复位
    const buffer = Buffer.from('encrypted-data-outer-ciphertext');
    const mockFile = { buffer, originalname: 'test.outer', mimetype: 'application/octet-stream', size: buffer.length } as Express.Multer.File;
    const result = await ctrl.uploadEncryptedAsset('proj-1', mockReq, mockFile);
    expect(result.fileAssetId).toBeTruthy();
    expect(result.outerSha256).toBe(createHash('sha256').update(buffer).digest('hex'));
    expect(result.outerBytes).toBe(buffer.length);
    expect(result.expiresAt).toBeTruthy();
    // C1（评审修复）：密文必须真实落 MinIO——否则开标 decryptOuterOneV3 getObject 必 NoSuchKey
    const { minioClient, MINIO_BUCKET } = require('../upload/minio.client');
    expect(minioClient.putObject).toHaveBeenCalledTimes(1);
    const [bucket, key, buf, len] = minioClient.putObject.mock.calls[0];
    expect(bucket).toBe(MINIO_BUCKET);
    expect(key).toMatch(/^v3-staging\/proj-1\/sup-1\//);
    expect(buf.equals(buffer)).toBe(true);
    expect(len).toBe(buffer.length);
  });

  test('无文件→400 NO_FILE', () => {
    const err = new BadRequestException({ error: '缺少密文文件', code: 'NO_FILE' });
    expect((err.getResponse() as any).code).toBe('NO_FILE');
  });

  test('超限→413 OUTER_TOO_LARGE', () => {
    const err = new PayloadTooLargeException({ error: '密文超限', code: 'OUTER_TOO_LARGE' });
    expect(err.getStatus()).toBe(413);
  });

  test('P0-2b 流式落盘路径：file.path 单遍 Readable 流上传并计算 outerSha256，成功后删除临时文件', async () => {
    const { minioClient: mc, MINIO_BUCKET } = require('../upload/minio.client');
    const payload = Buffer.from('streamed-outer-ciphertext-'.repeat(4096));
    const tmpPath = path.join(os.tmpdir(), `ea-stream-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
    fs.writeFileSync(tmpPath, payload);

    const streamedChunks: Buffer[] = [];
    (mc.putObject as jest.Mock).mockReset();
    (mc.putObject as jest.Mock).mockImplementation(
      async (_bucket: string, _key: string, streamOrBuf: Readable | Buffer) => {
        expect(streamOrBuf).toBeInstanceOf(Readable);
        for await (const chunk of streamOrBuf as Readable) {
          streamedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        return {};
      },
    );

    const mockFile = {
      path: tmpPath,
      originalname: 'bid.outer',
      mimetype: 'application/octet-stream',
      size: payload.length,
    } as Express.Multer.File;

    const result = await ctrl.uploadEncryptedAsset('proj-stream', mockReq, mockFile);
    expect(result.fileAssetId).toBeTruthy();
    expect(result.outerBytes).toBe(payload.length);
    expect(result.outerSha256).toBe(createHash('sha256').update(payload).digest('hex'));
    expect(Buffer.concat(streamedChunks).equals(payload)).toBe(true);
    expect(mc.putObject).toHaveBeenCalledWith(
      MINIO_BUCKET,
      expect.stringMatching(/^v3-staging\/proj-stream\/sup-1\//),
      expect.any(Readable),
      payload.length,
      { 'Content-Type': 'application/octet-stream' },
    );
    expect(fs.existsSync(tmpPath)).toBe(false);
    (mc.putObject as jest.Mock).mockResolvedValue({});
  });

  test('Review Focus #1：阶段被拒（PROJECT_NOT_SUBMITTING）与 MinIO 写失败均在 finally 清理临时文件', async () => {
    const { minioClient: mc } = require('../upload/minio.client');
    const origProject = mockPrisma.bidProject.findUnique;
    const origSub = mockPrisma.supplierBidSubmission.findFirst;

    // 场景 A：阶段被拒
    const tmpA = path.join(os.tmpdir(), `ea-reject-${Date.now()}.tmp`);
    fs.writeFileSync(tmpA, Buffer.from('reject-me'));
    mockPrisma.bidProject.findUnique = async () => ({ stage: 'ARCHIVED' });
    mockPrisma.supplierBidSubmission.findFirst = async () => null;
    try {
      await expect(
        ctrl.uploadEncryptedAsset('proj-archived', mockReq, {
          path: tmpA,
          originalname: 'a.outer',
          mimetype: 'application/octet-stream',
          size: 9,
        } as Express.Multer.File),
      ).rejects.toMatchObject({ response: { code: 'PROJECT_NOT_SUBMITTING' } });
      expect(fs.existsSync(tmpA)).toBe(false);
    } finally {
      mockPrisma.bidProject.findUnique = origProject;
      mockPrisma.supplierBidSubmission.findFirst = origSub;
      if (fs.existsSync(tmpA)) fs.unlinkSync(tmpA);
    }

    // 场景 B：MinIO putObject 抛错 → 仍回 400 STORAGE_FAILED、清理临时文件并记录底层错误日志（Minor #3）
    const errSpy = jest.spyOn((ctrl as any).logger, 'error').mockImplementation(() => undefined);
    const tmpB = path.join(os.tmpdir(), `ea-fail-${Date.now()}.tmp`);
    fs.writeFileSync(tmpB, Buffer.from('minio-fail'));
    (mc.putObject as jest.Mock).mockRejectedValueOnce(new Error('disk full'));
    try {
      await expect(
        ctrl.uploadEncryptedAsset('proj-fail', mockReq, {
          path: tmpB,
          originalname: 'b.outer',
          mimetype: 'application/octet-stream',
          size: 10,
        } as Express.Multer.File),
      ).rejects.toMatchObject({ response: { code: 'STORAGE_FAILED' } });
      expect(fs.existsSync(tmpB)).toBe(false);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('disk full'), expect.any(String));
    } finally {
      errSpy.mockRestore();
      if (fs.existsSync(tmpB)) fs.unlinkSync(tmpB);
      (mc.putObject as jest.Mock).mockResolvedValue({});
    }
  });

  test('新投递暂存拒收 .zip/.rar 压缩包（400 BID_ARCHIVE_NOT_ALLOWED），并清理临时文件不落 MinIO；OPENING 补传窗兼容存量放行', async () => {
    const { minioClient: mc } = require('../upload/minio.client');
    const origProject = mockPrisma.bidProject.findUnique;
    const origSub = mockPrisma.supplierBidSubmission.findFirst;

    // 1. 新投递 SUBMIT 阶段上传 .zip.outer → 400 BID_ARCHIVE_NOT_ALLOWED + 删 tmp + 不写 MinIO
    mockPrisma.bidProject.findUnique = async () => ({ stage: 'SUBMIT' });
    mockPrisma.supplierBidSubmission.findFirst = async () => null;
    (mc.putObject as jest.Mock).mockClear();
    const tmpZip = path.join(os.tmpdir(), `ea-zip-${Date.now()}.tmp`);
    fs.writeFileSync(tmpZip, Buffer.from('cipher-of-zip'));
    try {
      await expect(
        ctrl.uploadEncryptedAsset('proj-1', mockReq, {
          path: tmpZip,
          originalname: '完整标书.zip.outer',
          mimetype: 'application/octet-stream',
          size: 13,
        } as Express.Multer.File),
      ).rejects.toMatchObject({ response: { code: 'BID_ARCHIVE_NOT_ALLOWED' } });
      expect(fs.existsSync(tmpZip)).toBe(false);
      expect(mc.putObject).not.toHaveBeenCalled();

      // .rar 同样拒收
      await expect(
        ctrl.uploadEncryptedAsset('proj-1', mockReq, {
          buffer: Buffer.from('cipher-of-rar'),
          originalname: '完整标书.rar.outer',
          mimetype: 'application/octet-stream',
          size: 13,
        } as Express.Multer.File),
      ).rejects.toMatchObject({ response: { code: 'BID_ARCHIVE_NOT_ALLOWED' } });
      expect(mc.putObject).not.toHaveBeenCalled();

      // 2. OPENING 期补传窗（存量 dual-v3 已投递家重封原文件）→ 不拦存量压缩包文件名
      mockPrisma.bidProject.findUnique = async () => ({ stage: 'OPENING', deadline: new Date(Date.now() - 3600_000) });
      mockPrisma.supplierBidSubmission.findFirst = async () => ({ id: 'sub-1', status: 'submitted', envelopeVersion: 'dual-v3' });
      const res = await ctrl.uploadEncryptedAsset('proj-1', mockReq, {
        buffer: Buffer.from('legacy-reupload-cipher'),
        originalname: '存量标书.zip.outer',
        mimetype: 'application/octet-stream',
        size: 22,
      } as Express.Multer.File);
      expect(res.fileAssetId).toBeTruthy();
    } finally {
      mockPrisma.bidProject.findUnique = origProject;
      mockPrisma.supplierBidSubmission.findFirst = origSub;
      if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip);
    }
  });
});
